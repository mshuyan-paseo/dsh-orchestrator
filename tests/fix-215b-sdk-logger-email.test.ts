// 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：DSH 默认注入的共享 SDK logger（默认 console sink）
// 在句末句点邮箱与截断边界上必须零明文/片段泄漏；只依赖 213-M 共享母版，不另写本地正则。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalDaemonClient } from "../server/local-daemon.ts";
import { createSanitizedSdkLogger, redactAndCapLog } from "../server/local-daemon-connection.ts";
import { redactLogSecrets, sanitizeLogText } from "../server/log-sanitize.ts";

const TOKENS = ["alice", "example", "@example", "alice@"];

function assertNoEmailFragment(text: string, label: string): void {
  for (const token of TOKENS) {
    assert.ok(!text.toLowerCase().includes(token), `${label}: leaked "${token}" -> ${text}`);
  }
}

function prefixOf(length: number): string {
  return "delivery detail ".repeat(60).slice(0, length);
}

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-215b-sdk-logger-"));
  await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767" } }), "utf8");
  return dir;
}

test("215-B DSH: shared SDK logger default sink masks SMTP rejected alice@example.com. across the 0–220 prefix scan", async () => {
  const dir = await makeHome();
  const captured: Array<Record<string, unknown>> = [];
  const client = new LocalDaemonClient({
    home: dir,
    createClient: ((endpoint: string, options: Record<string, unknown>) => {
      assert.ok(endpoint.length > 0);
      captured.push(options);
      return {
        getConnectionState: () => ({ status: "connected" }),
        connect: async () => undefined,
        close: async () => undefined,
      };
    }) as never,
    createApi: (() => ({ dispose: async () => undefined })) as never,
  });
  const original = { error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  try {
    await client.connect();
    assert.equal(captured.length, 1);
    const logger = captured[0]!.logger as {
      error(obj: object, msg?: string): void;
      warn(obj: object, msg?: string): void;
      reset(): void;
    };
    assert.ok(logger, "LocalDaemonClient must inject its default shared sanitized SDK logger");
    assert.equal(typeof logger.reset, "function");
    for (let length = 0; length <= 220; length += 1) {
      const lines: string[] = [];
      console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      console.info = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      console.debug = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
      logger.reset();
      logger.error({ err: new Error(`${prefixOf(length)}SMTP rejected alice@example.com.`) }, "notify");
      assert.equal(lines.length, 1, `prefix=${length}: default sink emits exactly one sanitized line`);
      const line = lines[0]!;
      assert.match(line, /^\[sdk:error\] notify /, `prefix=${length}: default sink prefix/format kept`);
      assertNoEmailFragment(line, `default SDK sink prefix=${length}`);
      if (length <= 220) {
        assert.ok(line.includes("SMTP rejected [邮箱已隐藏]."), `prefix=${length}: redacted reason with preserved sentence period expected: ${line}`);
      }
    }
    // Minimal Z1 reproduction through the default sink.
    const minimal: string[] = [];
    console.error = (...args: unknown[]) => { minimal.push(args.map(String).join(" ")); };
    logger.reset();
    logger.error({ err: new Error("SMTP rejected alice@example.com.") }, "notify");
    assert.equal(minimal.length, 1);
    assert.ok(minimal[0]!.includes("SMTP rejected [邮箱已隐藏]."), `minimal sentence-final email masked: ${minimal[0]}`);
  } finally {
    console.error = original.error;
    console.warn = original.warn;
    console.info = original.info;
    console.debug = original.debug;
    await client.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

// 派单 218-B：217-M 母版根治连字符后缀 / IDN / atext 特殊字符 / 带引号 local-part
// 与 CJK TLD 尾词吞并；DSH 默认共享 SDK logger（默认 console sink）与 log-sanitize 出口逐一锁定。
function captureDefaultSdkError(err: Error, msg: string): string[] {
  const lines: string[] = [];
  const original = { error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  try {
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    console.info = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    console.debug = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    const logger = createSanitizedSdkLogger();
    logger.error({ err }, msg);
  } finally {
    console.error = original.error;
    console.warn = original.warn;
    console.info = original.info;
    console.debug = original.debug;
  }
  return lines;
}

const EMAIL_CASES_218B: Array<[string, string, string[]]> = [
  ["SMTP rejected alice@example.com-please", "SMTP rejected [邮箱已隐藏]-please", ["alice", "example.com", "example"]],
  ["alice@example.中国", "[邮箱已隐藏]", ["alice", "example", "中国"]],
  ["alice&bob@example.com", "[邮箱已隐藏]", ["alice", "bob", "example.com", "example", "&bob"]],
  ['"alice ops"@example.com', "[邮箱已隐藏]", ["alice", "ops", "example.com", "example"]],
  ["联系 alice@例子.公司失败", "联系 [邮箱已隐藏]失败", ["alice", "例子", "公司"]],
];
const HOME_218B = "C:/Users/synthetic-218b-home";

test("218-B DSH: default shared SDK logger and log-sanitize funnels mask hyphen-suffix, IDN, ampersand and quoted-local emails exactly", () => {
  for (const [input, expected, forbidden] of EMAIL_CASES_218B) {
    assert.equal(redactLogSecrets(input), expected, `redactLogSecrets exact output for ${input}`);
    assert.equal(sanitizeLogText(input), expected, `sanitizeLogText exact output for ${input}`);
    assert.equal(sanitizeLogText(input, 200), expected, `sanitizeLogText(cap=200) exact output for ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_218B), expected, `redactAndCapLog exact output for ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.equal(lines.length, 1, `default SDK logger emits exactly one line for ${input}`);
    const line = lines[0]!;
    assert.match(line, /^\[sdk:error\] notify /, `default SDK logger keeps prefix/format for ${input}: ${line}`);
    assert.ok(line.length <= 200, `default SDK logger stays within the 200-char cap: ${line.length}`);
    assert.ok(line.includes(expected), `default SDK logger carries the exact redacted text for ${input}: ${line}`);
    for (const token of forbidden) {
      assert.ok(!line.toLowerCase().includes(token.toLowerCase()), `default SDK logger does not leak ${token} for ${input}: ${line}`);
    }
  }
  const cjkTail = sanitizeLogText("联系 alice@例子.公司失败");
  assert.equal(cjkTail, "联系 [邮箱已隐藏]失败", "CJK TLD boundary keeps the trailing prose word 失败");
  assert.ok(cjkTail.endsWith("失败"), "the failure reason after the address is never swallowed");
  assert.equal(redactAndCapLog("联系 alice@例子.公司失败", 800, HOME_218B).endsWith("失败"), true);
  assert.equal(captureDefaultSdkError(new Error("联系 alice@例子.公司失败"), "notify")[0]!.includes("联系 [邮箱已隐藏]失败"), true);
});

test("218-B DSH: log-sanitize funnels and default SDK logger keep icon@2x.webp and left-pad@1.3.0-rc readable", () => {
  const masks = ["[邮箱已隐藏]", "<REDACTED_EMAIL>", "[REDACTED]", "[redacted]"];
  for (const input of [
    "icon@2x.webp",
    "Cannot decode icon@2x.webp",
    "left-pad@1.3.0-rc",
    "Cannot resolve package left-pad@1.3.0-rc from registry",
  ]) {
    assert.equal(redactLogSecrets(input), input, `redactLogSecrets keeps ${input}`);
    assert.equal(sanitizeLogText(input), input, `sanitizeLogText keeps ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_218B), input, `redactAndCapLog keeps ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.equal(lines.length, 1, `default SDK logger emits exactly one line for ${input}`);
    assert.ok(lines[0]!.includes(input), `default SDK logger keeps ${input}: ${lines[0]}`);
    for (const mask of masks) {
      assert.ok(!lines[0]!.includes(mask), `default SDK logger does not emit ${mask} for ${input}: ${lines[0]}`);
    }
  }
});
