// 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：DSH 默认注入的共享 SDK logger（默认 console sink）
// 在句末句点邮箱与截断边界上必须零明文/片段泄漏；只依赖 213-M 共享母版，不另写本地正则。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalDaemonClient } from "../server/local-daemon.ts";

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
