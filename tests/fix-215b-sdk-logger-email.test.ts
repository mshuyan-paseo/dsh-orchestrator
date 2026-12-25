// 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：DSH 默认注入的共享 SDK logger（默认 console sink）
// 在邮箱与截断边界上必须零明文/片段泄漏；只依赖共享母版，不另写本地正则。
// 229-1 U1：ASCII "." "-" "*" 与紧贴右侧中文不在固定闭集，随地址跨度吞并；cap 由母版 maxLength
// 完成，边界落入占位符/P2 坐标时回退到安全边界，行长可短于预算但仍计入 …[truncated]。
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
        assert.ok(line.includes("SMTP rejected [邮箱已隐藏]"), `prefix=${length}: redacted reason expected: ${line}`);
      }
    }
    // Minimal Z1 reproduction through the default sink.
    const minimal: string[] = [];
    console.error = (...args: unknown[]) => { minimal.push(args.map(String).join(" ")); };
    logger.reset();
    logger.error({ err: new Error("SMTP rejected alice@example.com.") }, "notify");
    assert.equal(minimal.length, 1);
    assert.ok(minimal[0]!.includes("SMTP rejected [邮箱已隐藏]"), `minimal sentence-final email masked: ${minimal[0]}`);
    assert.ok(!minimal[0]!.includes("SMTP rejected [邮箱已隐藏]."), "old trailing-period expectation is gone");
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
  ["SMTP rejected alice@example.com-please", "SMTP rejected [邮箱已隐藏]", ["alice", "example.com", "example", "-please"]],
  ["alice@example.中国", "[邮箱已隐藏]", ["alice", "example", "中国"]],
  ["alice&bob@example.com", "[邮箱已隐藏]", ["alice", "bob", "example.com", "example", "&bob"]],
  ['"alice ops"@example.com', "[邮箱已隐藏]", ["alice", "ops", "example.com", "example"]],
  ["联系 alice@例子.公司失败", "联系 [邮箱已隐藏]", ["alice", "例子", "公司", "失败"]],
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
    // 派单 220-B（219-Z1-06）：默认构造的真实行上限是 800 字（200 是 reporter 等显式注入的配置，不是默认值）。
    assert.ok(line.length <= 800, `default SDK logger stays within the real default 800-char cap: ${line.length}`);
    assert.ok(line.includes(expected), `default SDK logger carries the exact redacted text for ${input}: ${line}`);
    for (const token of forbidden) {
      assert.ok(!line.toLowerCase().includes(token.toLowerCase()), `default SDK logger does not leak ${token} for ${input}: ${line}`);
    }
  }
  // 229-1 U1 category C4: leading Chinese reason stays; glued CJK suffix is swallowed.
  const cjkTail = sanitizeLogText("联系 alice@例子.公司失败");
  assert.equal(cjkTail, "联系 [邮箱已隐藏]", "glued CJK suffix is swallowed with the address span");
  assert.ok(cjkTail.startsWith("联系 "), "leading Chinese reason remains readable");
  assert.ok(!cjkTail.includes("失败"), "old glued tail cannot survive");
  assert.equal(redactAndCapLog("联系 alice@例子.公司失败", 800, HOME_218B), "联系 [邮箱已隐藏]");
  assert.equal(captureDefaultSdkError(new Error("联系 alice@例子.公司失败"), "notify")[0]!.includes("联系 [邮箱已隐藏]"), true);
});

test("218-B DSH (229-1 U2): log-sanitize funnels and SDK logger mask asset multipliers; exact P2 left-pad@1.3.0-rc stays readable", () => {
  const masks = ["[邮箱已隐藏]", "<REDACTED_EMAIL>", "[REDACTED]", "[redacted]"];
  for (const [input, expected] of [
    ["icon@2x.webp", "[邮箱已隐藏]"],
    ["Cannot decode icon@2x.webp", "Cannot decode [邮箱已隐藏]"],
    ["left-pad@1.3.0-rc", "left-pad@1.3.0-rc"],
    ["Cannot resolve package left-pad@1.3.0-rc from registry", "Cannot resolve package left-pad@1.3.0-rc from registry"],
  ]) {
    assert.equal(redactLogSecrets(input), expected, `redactLogSecrets exact output for ${input}`);
    assert.equal(sanitizeLogText(input), expected, `sanitizeLogText exact output for ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_218B), expected, `redactAndCapLog exact output for ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.equal(lines.length, 1, `default SDK logger emits exactly one line for ${input}`);
    assert.equal(lines[0], `[sdk:error] notify {"err":{"name":"Error","message":${JSON.stringify(expected)}}}`, `default SDK logger exact line for ${input}`);
    if (expected.includes("[邮箱已隐藏]")) {
      assert.ok(!expected.includes(input) && !expected.includes("icon@2x") && !lines[0]!.includes("icon@2x"), `U2 masks asset multiplier ${input}`);
    } else {
      for (const mask of masks) assert.ok(!lines[0]!.includes(mask), `default SDK logger no mask ${mask} for ${input}: ${lines[0]}`);
    }
  }
});

// 派单 220-B（219-Z1-06）：旧断言只对 5 个短输入检查 <= 200，从未接近默认上限，因此从未真正验证截断。
// 本条用远超 800 字的输入直接走到真实默认上限：整行恰为 800 字并以截断标记收尾。
// 派单 220-B 补充：把邮箱横跨 800 字截断边界扫描前缀长度，真正验证“先脱敏后截断”。
test("220-B DSH: default shared SDK logger enforces the real default 800-char cap on overlong input with redaction before truncation", () => {
  const lines = captureDefaultSdkError(new Error("boom"), "notify " + "word ".repeat(400));
  assert.equal(lines.length, 1, "default SDK logger emits exactly one line for overlong input");
  const line = lines[0]!;
  assert.match(line, /^\[sdk:error\] notify /, `default SDK logger keeps prefix/format for overlong input: ${line.slice(0, 40)}`);
  assert.ok(line.length > 200, `overlong input must actually exceed the old nominal 200-char assertion: ${line.length}`);
  assert.equal(line.length, 800, `default SDK logger caps overlong input at the real default 800 chars: ${line.length}`);
  assert.ok(line.endsWith("…[truncated]"), `default SDK logger marks the truncated tail: ${line.slice(-24)}`);

  // 默认事件行 = "[sdk:error] " + 正文（首条无节流后缀）；正文预算 788，先红敏再限长且截断标记 …[truncated]（12 字）计入预算，
  // 因此红敏后的正文最多保留前 776 字。若错误地先截断后脱敏，原始正文同样会先保留前 776 字。
  // 令原始邮箱 alice@example.com 的起始位置满足：776 - 邮箱起点 = keep，则原始邮箱前 keep 个字被保留、后面被截掉。
  // keep=2..5：截断点落在本地部（"al" → "alice"，keep=5 整个本地部保留、@ 是下一个被截掉的字符）；
  // keep=6：保留到 "alice@"，截断点跨过 @ 进入域名起点；keep=7..15：截断点依次落在域名标签、点与 TLD 首字母之间。
  // 不取 keep=16：截断后 "alice@example.co" 已是语法完整、以真实 .co 结尾的邮箱，先截断后脱敏也会把它整封遮掉，无法判别顺序。
  const TRUNCATION_MARKER = "…[truncated]";
  const RAW_BODY_KEPT = 800 - "[sdk:error] ".length - TRUNCATION_MARKER.length; // 776
  const BOUNDARY_EMAIL = "alice@example.com";
  // 普通可读填充（不是 ≥32 字连续秘密串、不含邮箱/路径字符），按需精确截到指定长度。
  const filler = (length: number): string => "xy ".repeat(Math.ceil(length / 3)).slice(0, length);
  for (let keep = 2; keep <= 15; keep += 1) {
    const zone = keep <= 5 ? "local part" : keep === 6 ? "@ / domain start" : "domain interior";
    const beforeEmail = "notify " + filler(RAW_BODY_KEPT - "notify ".length - keep);
    assert.equal(beforeEmail.length + keep, RAW_BODY_KEPT, `boundary prefix length sanity for keep=${keep}`);
    const boundaryLines = captureDefaultSdkError(new Error("boom"), beforeEmail + BOUNDARY_EMAIL + " " + filler(120));
    assert.equal(boundaryLines.length, 1, `keep=${keep}: default SDK logger emits exactly one line for boundary-straddling email`);
    const boundaryLine = boundaryLines[0]!;
    assert.match(boundaryLine, /^\[sdk:error\] notify /, `keep=${keep}: prefix/format kept for boundary-straddling email`);
    // 229-1: the master never cuts a rendered placeholder in half. When the budget boundary
    // falls inside [邮箱已隐藏] it backs off to the placeholder start and drops the whole token,
    // so keep=2..7 legitimately end at 793/796 chars instead of filling every byte to 800.
    assert.ok(boundaryLine.length <= 800, `keep=${keep}: boundary-straddling email never exceeds the real default 800-char cap: ${boundaryLine.length}`);
    assert.ok(boundaryLine.length > 700, `keep=${keep}: real cap region still exercised: ${boundaryLine.length}`);
    assert.ok(boundaryLine.endsWith(TRUNCATION_MARKER), `keep=${keep}: truncated tail marker present`);
    // 先截断后脱敏会在这里留下原始邮箱的前 keep 个字符；先脱敏后截断则整封邮箱已被替换为占位符，绝不出现该原始片段。
    const rawFragmentWouldSurvive = BOUNDARY_EMAIL.slice(0, keep);
    assert.equal(rawFragmentWouldSurvive.length, keep);
    assert.ok(!boundaryLine.includes(rawFragmentWouldSurvive), `keep=${keep} (${zone}): raw email fragment "${rawFragmentWouldSurvive}" must not survive truncation; got: ${boundaryLine}`);
    if (keep >= 6) assert.ok(!boundaryLine.includes("@"), `keep=${keep} (${zone}): no raw @ may survive the boundary`);
    if (keep >= 8) assert.ok(boundaryLine.includes("[邮箱已隐藏]"), `keep=${keep} (${zone}): the complete redaction placeholder precedes the boundary`);
  }
});

// 派单 220-B 阶段二（220-M 定稿母版）：引号内含 @ 本地部、RFC 域字面量、新增已委派中文 TLD 尾词保留、
// 真实 .mov TLD 与 @2x 资源乘数区分；DSH 本地日志漏斗与真实默认共享 SDK logger 精确输出并幂等。
const HOME_220M = "C:/Users/synthetic-220m-home";
const EMAIL_CASES_220M: Array<[string, string]> = [
  ['"alice@example.com"@example.org', "[邮箱已隐藏]"],
  ["user@[192.168.1.1]", "[邮箱已隐藏]"],
  ["alice@example.网站优化", "[邮箱已隐藏]"],
  ["alice@example.mov", "[邮箱已隐藏]"],
];
const defaultSdkLine220M = (expected: string): string =>
  `[sdk:error] notify {"err":{"name":"Error","message":${JSON.stringify(expected)}}}`;

test("220-M DSH: default shared SDK logger and log-sanitize funnels mask quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD exactly and idempotently", () => {
  for (const [input, expected] of EMAIL_CASES_220M) {
    assert.equal(redactLogSecrets(input), expected, `220-M redactLogSecrets exact output for ${input}`);
    assert.equal(sanitizeLogText(input), expected, `220-M sanitizeLogText(default) exact output for ${input}`);
    assert.equal(sanitizeLogText(input, 200), expected, `220-M sanitizeLogText(cap=200) exact output for ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_220M), expected, `220-M redactAndCapLog exact output for ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.deepEqual(lines, [defaultSdkLine220M(expected)], `220-M default shared SDK logger exact single line for ${input}`);
    assert.equal(redactLogSecrets(expected), expected, `220-M redactLogSecrets idempotent for ${input}`);
    assert.equal(sanitizeLogText(expected), expected, `220-M sanitizeLogText idempotent for ${input}`);
    assert.equal(sanitizeLogText(expected, 200), expected, `220-M sanitizeLogText(cap=200) idempotent for ${input}`);
    assert.equal(redactAndCapLog(expected, 800, HOME_220M), expected, `220-M redactAndCapLog idempotent for ${input}`);
    assert.deepEqual(captureDefaultSdkError(new Error(expected), "notify"), lines, `220-M default shared SDK logger idempotent for ${input}`);
  }
  // 229-1 U1 category C4: old CJK TLD tail exception is gone; glued 优化 is swallowed.
  assert.equal(sanitizeLogText("alice@example.网站优化"), "[邮箱已隐藏]");
  assert.ok(!sanitizeLogText("alice@example.网站优化").includes("优化"));
});

test("220-M DSH (229-1 U2): clip@2x.mov resource multiplier is masked and idempotent through log-sanitize funnels and SDK logger", () => {
  const asset = "clip@2x.mov";
  const masked = "[邮箱已隐藏]";
  assert.equal(redactLogSecrets(asset), masked, "229-1 U2 redactLogSecrets masks clip@2x.mov");
  assert.equal(sanitizeLogText(asset), masked, "229-1 U2 sanitizeLogText masks clip@2x.mov");
  assert.equal(sanitizeLogText(asset, 200), masked, "229-1 U2 sanitizeLogText(cap=200) masks clip@2x.mov");
  assert.equal(redactAndCapLog(asset, 800, HOME_220M), masked, "229-1 U2 redactAndCapLog masks clip@2x.mov");
  const lines = captureDefaultSdkError(new Error(asset), "notify");
  assert.deepEqual(lines, [defaultSdkLine220M(masked)], "229-1 U2 default shared SDK logger masks clip@2x.mov");
  assert.equal(redactLogSecrets(masked), masked, "redactLogSecrets idempotent on masked clip");
  assert.equal(sanitizeLogText(masked), masked, "sanitizeLogText idempotent on masked clip");
  assert.equal(redactAndCapLog(masked, 800, HOME_220M), masked, "redactAndCapLog idempotent on masked clip");
  assert.deepEqual(captureDefaultSdkError(new Error(masked), "notify"), lines, "default shared SDK logger idempotent on masked clip");
  assert.ok(lines[0]!.includes("[邮箱已隐藏]"), "U2 masks clip@2x.mov as non-P2 asset");
  for (const leak of ["clip", "@2x", "mov"]) assert.ok(!lines[0]!.includes(leak), `clip asset fragment leaked: ${leak}`);
});

// 派单 224-M（共享母版邮箱脱敏默认遮蔽 + 三类整域名例外）：混写变音符 IDN、版本前缀真实 TLD、
// 预发布词表外的真实 TLD、com1 类数字尾标签一律整封遮蔽；完整版本、资源扩展名、数字密度资源名
// 与非邮箱令牌保持原样。DSH 本地日志漏斗与真实默认共享 SDK logger 精确输出并幂等。
const HOME_224M = "C:/Users/synthetic-224m-home";
const EMAIL_CASES_224M: Array<[string, string]> = [
  ["alice@example.vermögensberater", "[邮箱已隐藏]"],
  ["alice@example.vermögensberatung.", "[邮箱已隐藏]"],
  ["alice@v1.2.3-rc.example.com", "[邮箱已隐藏]"],
  ["SMTP rejected alice@v2.0.0-beta.example.com.", "SMTP rejected [邮箱已隐藏]"],
  ["pkg@1.2.3-rc.dev", "[邮箱已隐藏]"],
  ["pkg@1.2.3-rc.next", "[邮箱已隐藏]"],
  ["alice@v1.2.3-rc.example.zip", "[邮箱已隐藏]"],
  ["alice@example.com1", "[邮箱已隐藏]"],
  ["SMTP rejected alice@example.com1.", "SMTP rejected [邮箱已隐藏]"],
  ["contact alice@example.co1m now", "contact [邮箱已隐藏] now"],
  ["contact alice@example.com2024年", "contact [邮箱已隐藏]"],
  ["alice@example.com1-please", "[邮箱已隐藏]"],
];
const defaultSdkLine224M = (expected: string): string =>
  `[sdk:error] notify {"err":{"name":"Error","message":${JSON.stringify(expected)}}}`;

test("224-M DSH: default shared SDK logger and log-sanitize funnels mask mixed IDN, version-prefixed real TLD and digit-suffix labels exactly and idempotently", () => {
  for (const [input, expected] of EMAIL_CASES_224M) {
    assert.equal(redactLogSecrets(input), expected, `224-M redactLogSecrets exact output for ${input}`);
    assert.equal(sanitizeLogText(input), expected, `224-M sanitizeLogText(default) exact output for ${input}`);
    assert.equal(sanitizeLogText(input, 200), expected, `224-M sanitizeLogText(cap=200) exact output for ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_224M), expected, `224-M redactAndCapLog exact output for ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.deepEqual(lines, [defaultSdkLine224M(expected)], `224-M default shared SDK logger exact single line for ${input}`);
    assert.ok(!expected.includes(input), `224-M no raw address survives for ${input}: ${expected}`);
    assert.equal(redactLogSecrets(expected), expected, `224-M redactLogSecrets idempotent for ${input}`);
    assert.equal(sanitizeLogText(expected), expected, `224-M sanitizeLogText idempotent for ${input}`);
    assert.equal(sanitizeLogText(expected, 200), expected, `224-M sanitizeLogText(cap=200) idempotent for ${input}`);
    assert.equal(redactAndCapLog(expected, 800, HOME_224M), expected, `224-M redactAndCapLog idempotent for ${input}`);
    assert.deepEqual(captureDefaultSdkError(new Error(expected), "notify"), lines, `224-M default shared SDK logger idempotent for ${input}`);
  }
});

test("224-M DSH (229-1 U2): asset/non-P2 forms are masked; exact P2 versions and coordinates stay verbatim", () => {
  const masks = ["[邮箱已隐藏]", "<REDACTED_EMAIL>", "[REDACTED]", "[redacted]"];
  for (const input of [
    "report@example.docx",
    "photo@1.5x.png",
    "clip@2x.mov",
    "data@2x.map",
    "icon@example.woff2",
    "actions/checkout@v4.1.1",
    "alice@example.c",
    "alice@example.com1.2",
  ]) {
    const masked = "[邮箱已隐藏]";
    assert.equal(redactLogSecrets(input), masked, `229-1 U2 redactLogSecrets masks ${input}`);
    assert.equal(sanitizeLogText(input), masked, `229-1 U2 sanitizeLogText masks ${input}`);
    assert.equal(sanitizeLogText(input, 200), masked, `229-1 U2 sanitizeLogText(cap=200) masks ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_224M), masked, `229-1 U2 redactAndCapLog masks ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.equal(lines.length, 1, `229-1 U2 default SDK logger emits exactly one line for ${input}`);
    assert.deepEqual(lines, [defaultSdkLine224M(masked)], `229-1 U2 default SDK logger exact masked line for ${input}`);
    assert.ok(!lines[0]!.includes(input) && !lines[0]!.includes(input.split("@")[0]), `229-1 U2 no local prefix leak for ${input}: ${lines[0]}`);
    assert.equal(redactLogSecrets(masked), masked, `229-1 U2 redactLogSecrets idempotent on masked ${input}`);
    assert.equal(sanitizeLogText(masked), masked, `229-1 U2 sanitizeLogText idempotent on masked ${input}`);
  }
  for (const input of [
    "pkg@2.0.0-beta.1",
    "pkg@1.3.0-rc",
    "pkg@1.2.3",
    "left-pad@1.3.0-rc",
  ]) {
    assert.equal(redactLogSecrets(input), input, `224-M redactLogSecrets keeps ${input}`);
    assert.equal(sanitizeLogText(input), input, `224-M sanitizeLogText keeps ${input}`);
    assert.equal(sanitizeLogText(input, 200), input, `224-M sanitizeLogText(cap=200) keeps ${input}`);
    assert.equal(redactAndCapLog(input, 800, HOME_224M), input, `224-M redactAndCapLog keeps ${input}`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.equal(lines.length, 1, `224-M default SDK logger emits exactly one line for ${input}`);
    assert.ok(lines[0]!.includes(input), `224-M default SDK logger keeps ${input}: ${lines[0]}`);
    for (const mask of masks) {
      assert.ok(!lines[0]!.includes(mask), `224-M default SDK logger does not emit ${mask} for ${input}: ${lines[0]}`);
    }
    assert.equal(redactLogSecrets(input), input, `224-M redactLogSecrets idempotent on ${input}`);
    assert.equal(sanitizeLogText(input), input, `224-M sanitizeLogText idempotent on ${input}`);
  }
});

// 派单 228-M（PEM 私钥整块脱敏）：合成假 PEM（非真实密钥），末行 LU07IE5PVCA= 不足 32 字；
// 闭合块整体替换为单个占位符（log-sanitize [REDACTED]、连接漏斗/SDK logger <REDACTED>），
// 未闭合截断态 fail-closed；DSH 日志漏斗与真实默认共享 SDK logger 精确断言并幂等。
const HOME_228M = "C:/Users/synthetic-228m-home";
const PEM_CLOSED_228M = [
  "key dump follows:",
  "-----BEGIN PRIVATE KEY-----",
  "U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtTTsgTk9UIGEg",
  "LU07IE5PVCA=",
  "-----END PRIVATE KEY-----",
  "after kept",
].join("\n");
const PEM_UNCLOSED_228M = [
  "upload interrupted: -----BEGIN RSA PRIVATE KEY-----",
  "U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtTTsgTk9UIGEg",
  "LU07IE5PVCA=",
].join("\n");
const PEM_LEAK_TOKENS_228M = ["-----BEGIN", "-----END", "PRIVATE KEY", "U3ludGhldGlj", "LU07IE5PVCA="];
const defaultSdkLine228M = (expected: string): string =>
  `[sdk:error] notify {"err":{"name":"Error","message":${JSON.stringify(expected)}}}`;

test("228-M DSH: log-sanitize funnels and default shared SDK logger mask whole PEM private-key blocks including short final lines and truncated tails", () => {
  const closedStructured = "key dump follows:\n[REDACTED]\nafter kept";
  const closedCap = "key dump follows: <REDACTED> after kept";
  const unclosedStructured = "upload interrupted: [REDACTED]";
  const unclosedCap = "upload interrupted: <REDACTED>";
  for (const [label, input, structured, capText] of [
    ["closed", PEM_CLOSED_228M, closedStructured, closedCap],
    ["unclosed", PEM_UNCLOSED_228M, unclosedStructured, unclosedCap],
  ] as Array<[string, string, string, string]>) {
    assert.equal(redactLogSecrets(input), structured, `228-M ${label}: redactLogSecrets exact output`);
    assert.equal(sanitizeLogText(input), structured, `228-M ${label}: sanitizeLogText default exact output`);
    assert.equal(sanitizeLogText(input, 2000), structured, `228-M ${label}: sanitizeLogText large cap exact output`);
    assert.equal(redactAndCapLog(input, 800, HOME_228M), capText, `228-M ${label}: redactAndCapLog folds lines and masks the whole block`);
    const lines = captureDefaultSdkError(new Error(input), "notify");
    assert.deepEqual(lines, [defaultSdkLine228M(capText)], `228-M ${label}: default shared SDK logger exact single line`);
    for (const [lane, out] of [
      ["redactLogSecrets", structured],
      ["sanitizeLogText", structured],
      ["redactAndCapLog", capText],
      ["default shared SDK logger", lines[0]!],
    ] as Array<[string, string]>) {
      for (const token of PEM_LEAK_TOKENS_228M) {
        assert.ok(!out.includes(token), `228-M ${label}: ${lane} must not leak ${token}: ${out}`);
      }
    }
    assert.equal(redactLogSecrets(structured), structured, `228-M ${label}: redactLogSecrets idempotent`);
    assert.equal(sanitizeLogText(structured), structured, `228-M ${label}: sanitizeLogText idempotent`);
    assert.equal(redactAndCapLog(capText, 800, HOME_228M), capText, `228-M ${label}: redactAndCapLog idempotent`);
  }
});

// 派单 228-M（SDK 诊断日志默认 pathMode "all"）：对象值预脱敏与 msg 整行终脱敏均隐藏非主目录
// 绝对路径（POSIX /etc /opt /var、C:\ProgramData、自定义盘符 D:\、UNC）；主目录归一 `~`，普通诊断文本保留。
const SDK_HOME_228M = "C:\\Users\\synthetic-228m-home";
const SDK_PATH_CASES_228M: Array<[string, string, string, string[]]> = [
  ["home", "C:\\Users\\synthetic-228m-home\\cache\\state.json", "~", ["synthetic-228m-home", "cache", "state.json"]],
  ["posix-etc", "/etc/synthetic-service.conf", "[路径已隐藏]", ["/etc/", "synthetic-service.conf"]],
  ["posix-opt", "/opt/synthetic-agent/config.yml", "[路径已隐藏]", ["/opt/", "synthetic-agent", "config.yml"]],
  ["posix-var", "/var/lib/synthetic-cache/index.db", "[路径已隐藏]", ["/var/", "synthetic-cache", "index.db"]],
  ["windows-program-data", "C:\\ProgramData\\SyntheticVendor\\agent.cfg", "[路径已隐藏]", ["ProgramData", "SyntheticVendor", "agent.cfg"]],
  ["custom-drive", "D:\\CorpSecrets\\synthetic-deploy.txt", "[路径已隐藏]", ["CorpSecrets", "synthetic-deploy.txt"]],
  ["unc", "\\\\fileserver\\synthetic-share\\notes.txt", "[路径已隐藏]", ["fileserver", "synthetic-share", "notes.txt"]],
];

test("228-M DSH: default shared SDK logger hides non-home absolute paths while keeping home as ~ and plain prose", () => {
  for (const [label, rawPath, expected, forbidden] of SDK_PATH_CASES_228M) {
    const options = { homeDir: SDK_HOME_228M, now: () => 1_000_000, heartbeatMs: 0 };
    const objectLines: string[] = [];
    createSanitizedSdkLogger({ ...options, sink: (line: string) => objectLines.push(line) }).error({ probe: rawPath }, "diagnostic probe");
    assert.deepEqual(objectLines, [`[sdk:error] diagnostic probe {"probe":${JSON.stringify(expected)}}`], `228-M ${label}: object value path hidden by default`);
    const messageLines: string[] = [];
    createSanitizedSdkLogger({ ...options, sink: (line: string) => messageLines.push(line) }).error({}, `diagnostic probe ${rawPath} tail-marker`);
    // R98 新契约：{} 纳入合法路径字符集，纯消息模式尾部 `{}` 被并入路径占位符（实际显示 `~`）；对象参数模式与隐私零泄露断言保持不变。
    assert.deepEqual(messageLines, [`[sdk:error] diagnostic probe ${expected}`], `228-M ${label}: message raw path hidden by default`);
    for (const line of [...objectLines, ...messageLines]) {
      for (const marker of forbidden) {
        assert.ok(!line.toLowerCase().includes(marker.toLowerCase()), `228-M ${label}: must not leak ${marker}: ${line}`);
      }
    }
  }
});
