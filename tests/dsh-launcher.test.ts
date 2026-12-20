/**
 * v0.4.0 归零修复 1 / 修复 3 回归测试（DISPATCH §一.1 / §一.3）。
 *
 * 覆盖：
 * - ACP `session/load ↔ session/resume` 桥接纯函数（initialize id 追踪、能力对齐、probe image 门控、
 *   非目标行/解析失败行原样透传、失败诚实不降级）；
 * - 字节级 NDJSON 分割（跨 chunk 多字节 UTF-8、CRLF、末尾残留 flush）；
 * - `resolveNpmCmdShim` 严格标准 npm cmd-shim 解析与拒绝边界；
 * - cmd.exe 兜底 `%__DSH_ORCH_PCT__%` 防展开；
 * - 生成版 dsh-launcher.mjs 的端到端 wire 行为（假 ACP agent，隔离临时目录，无外部网络）。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import test from "node:test";
import { waitFor } from "./helpers.ts";
import {
  createDshBridgeState,
  createEphemeralSessionTrackingState,
  createLinePipe,
  createNdJsonLineSplitter,
  DSH_LAUNCHER_SOURCE,
  ensureLauncherFile,
  escapeCmdPercentArg,
  getEnvCaseInsensitive,
  initializeIdKey,
  quoteWindowsCmdArg,
  resolveCommandOnWindowsPath,
  resolveNpmCmdShim,
  rewriteClientLineForDsh,
  rewriteDshLineForClient,
  trackEphemeralClientLine,
  trackEphemeralDshLine,
} from "../server/dsh-launcher.ts";
import { DSH_SESSION_ID_SHAPE, isSafeDshSessionId } from "../server/dsh-ephemeral-cleanup.ts";

// ---------------------------------------------------------------------------
// 纯函数：Client → DSH 改写
// ---------------------------------------------------------------------------

test("rewriteClientLineForDsh tracks initialize ids (string/number typed keys) and passes the message through", () => {
  const pending = new Set<string>();
  const numeric = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  assert.equal(rewriteClientLineForDsh(numeric, pending), null);
  assert.ok(pending.has("number:1"));
  const textual = JSON.stringify({ jsonrpc: "2.0", id: "1", method: "initialize", params: {} });
  assert.equal(rewriteClientLineForDsh(textual, pending), null);
  assert.ok(pending.has("string:1"));
  assert.equal(pending.size, 2, "string:1 and number:1 must never collide");
  assert.equal(initializeIdKey(1), "number:1");
  assert.equal(initializeIdKey("1"), "string:1");
});

test("rewriteClientLineForDsh rewrites ONLY session/load requests to session/resume preserving every other field", () => {
  const pending = new Set<string>();
  const load = JSON.stringify({
    jsonrpc: "2.0",
    id: 42,
    method: "session/load",
    params: { sessionId: "native-abc", cwd: "E:\\work\\中文", mcpServers: [] },
  });
  const rewritten = rewriteClientLineForDsh(load, pending);
  assert.ok(rewritten);
  const parsed = JSON.parse(rewritten!) as Record<string, unknown>;
  assert.equal(parsed.method, "session/resume");
  assert.equal(parsed.id, 42);
  assert.equal(parsed.jsonrpc, "2.0");
  assert.deepEqual(parsed.params, { sessionId: "native-abc", cwd: "E:\\work\\中文", mcpServers: [] });

  // Notification (no id) is not a request: passthrough.
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "session/load", params: {} });
  assert.equal(rewriteClientLineForDsh(notification, pending), null);

  // Non-target methods and lines without the quick-filter substrings pass through untouched.
  assert.equal(rewriteClientLineForDsh(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} }), pending), null);
  assert.equal(rewriteClientLineForDsh(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: {} }), pending), null);
  // Contains "initialize" as a substring but a different method: parse succeeds, passthrough.
  assert.equal(rewriteClientLineForDsh(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "custom/initialize_hint" }), pending), null);
  // Parse failure containing the trigger substring: passthrough (never corrupt other formats).
  assert.equal(rewriteClientLineForDsh('{"method":"initialize", broken', pending), null);
  assert.equal(pending.size, 0, "failed parses must not register ids");
});

// ---------------------------------------------------------------------------
// 纯函数：DSH → Client 能力对齐
// ---------------------------------------------------------------------------

const DSH_INITIALIZE_RESULT = {
  protocolVersion: 1,
  agentCapabilities: {
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    sessionCapabilities: { close: {}, list: {}, resume: {} },
  },
};

test("rewriteDshLineForClient injects loadSession=true only for tracked initialize responses advertising resume", () => {
  const pending = new Set<string>(["number:7"]);
  const line = JSON.stringify({ jsonrpc: "2.0", id: 7, result: DSH_INITIALIZE_RESULT });
  const rewritten = rewriteDshLineForClient(line, pending, { probeLaunch: false, allowProbeImage: false });
  assert.ok(rewritten);
  const parsed = JSON.parse(rewritten!) as { result: { agentCapabilities: Record<string, unknown> } };
  assert.equal(parsed.result.agentCapabilities.loadSession, true);
  assert.deepEqual(parsed.result.agentCapabilities.promptCapabilities, { image: false, audio: false, embeddedContext: false });
  assert.equal(pending.size, 0, "tracked id must be consumed immediately");
  // A second response with the same id is no longer tracked: passthrough.
  assert.equal(rewriteDshLineForClient(line, pending, { probeLaunch: false, allowProbeImage: false }), null);
});

test("rewriteDshLineForClient leaves non-resume agents, untracked ids, and non-object results untouched", () => {
  const pending = new Set<string>(["number:1"]);
  // No resume capability: no loadSession injection.
  const noResume = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { sessionCapabilities: { list: {} } } } });
  assert.equal(rewriteDshLineForClient(noResume, pending, { probeLaunch: false, allowProbeImage: false }), null);
  assert.equal(pending.size, 0, "id consumed even when nothing changed");
  // Untracked id.
  const pending2 = new Set<string>(["number:1"]);
  const other = JSON.stringify({ jsonrpc: "2.0", id: 2, result: DSH_INITIALIZE_RESULT });
  assert.equal(rewriteDshLineForClient(other, pending2, { probeLaunch: false, allowProbeImage: false }), null);
  assert.equal(pending2.size, 1);
  // Error response / non-object result: consumed but passthrough.
  const errLine = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } });
  assert.equal(rewriteDshLineForClient(errLine, pending2, { probeLaunch: false, allowProbeImage: false }), null);
  assert.equal(pending2.size, 0);
  // Empty pending set: never parses.
  assert.equal(rewriteDshLineForClient(JSON.stringify({ jsonrpc: "2.0", id: 9, result: DSH_INITIALIZE_RESULT }), new Set(), { probeLaunch: true, allowProbeImage: true }), null);
  // loadSession already true: no rewrite needed.
  const pending3 = new Set<string>(["number:3"]);
  const already = JSON.stringify({ jsonrpc: "2.0", id: 3, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  assert.equal(rewriteDshLineForClient(already, pending3, { probeLaunch: false, allowProbeImage: false }), null);
});

test("rewriteDshLineForClient probe image boost is gated on probe launch AND allow flag; patched sessions never tampered", () => {
  const mkPending = () => new Set<string>(["number:5"]);
  const line = JSON.stringify({ jsonrpc: "2.0", id: 5, result: DSH_INITIALIZE_RESULT });
  // probe + allow: image forced true, other prompt capabilities preserved.
  const boosted = rewriteDshLineForClient(line, mkPending(), { probeLaunch: true, allowProbeImage: true });
  assert.ok(boosted);
  const boostedCaps = (JSON.parse(boosted!) as { result: { agentCapabilities: { promptCapabilities: Record<string, unknown>; loadSession: boolean } } }).result.agentCapabilities;
  assert.equal(boostedCaps.promptCapabilities.image, true);
  assert.equal(boostedCaps.promptCapabilities.audio, false);
  assert.equal(boostedCaps.loadSession, true);
  // probe without allow: image stays false (only loadSession aligned).
  const unboosted = rewriteDshLineForClient(line, mkPending(), { probeLaunch: true, allowProbeImage: false });
  assert.ok(unboosted);
  assert.equal((JSON.parse(unboosted!) as { result: { agentCapabilities: { promptCapabilities: { image: boolean } } } }).result.agentCapabilities.promptCapabilities.image, false);
  // Real --patch session (probeLaunch=false) with allow flag: image MUST stay false.
  const patched = rewriteDshLineForClient(line, mkPending(), { probeLaunch: false, allowProbeImage: true });
  assert.ok(patched);
  assert.equal((JSON.parse(patched!) as { result: { agentCapabilities: { promptCapabilities: { image: boolean } } } }).result.agentCapabilities.promptCapabilities.image, false);
  // Missing promptCapabilities object on probe+allow: created with image true.
  const pending = new Set<string>(["number:6"]);
  const bare = JSON.stringify({ jsonrpc: "2.0", id: 6, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  const created = rewriteDshLineForClient(bare, pending, { probeLaunch: true, allowProbeImage: true });
  assert.ok(created);
  assert.deepEqual((JSON.parse(created!) as { result: { agentCapabilities: { promptCapabilities: unknown } } }).result.agentCapabilities.promptCapabilities, { image: true });
});

// ---------------------------------------------------------------------------
// 字节级 NDJSON 分割
// ---------------------------------------------------------------------------

test("createNdJsonLineSplitter splits on 0x0a only: multi-byte UTF-8 across chunk boundaries stays intact", () => {
  const splitter = createNdJsonLineSplitter();
  const text = JSON.stringify({ text: "中文🚀测试" });
  const bytes = Buffer.from(text + "\n", "utf8");
  // Feed one byte at a time: every multi-byte sequence is split across chunks.
  const lines: Buffer[] = [];
  for (const byte of bytes) {
    lines.push(...splitter.push(Buffer.from([byte])));
  }
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.toString("utf8"), text);
  assert.equal(splitter.flush(), null);
});

test("createNdJsonLineSplitter keeps optional trailing CR in raw payload and flushes unterminated residue", () => {
  const splitter = createNdJsonLineSplitter();
  const lines = splitter.push(Buffer.from('{"a":1}\r\n{"b":2}\nleftover', "utf8"));
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.toString("utf8"), '{"a":1}\r');
  assert.equal(lines[1]!.toString("utf8"), '{"b":2}');
  const rest = splitter.flush();
  assert.ok(rest);
  assert.equal(rest!.toString("utf8"), "leftover");
  assert.equal(splitter.flush(), null);
});

// ---------------------------------------------------------------------------
// resolveNpmCmdShim
// ---------------------------------------------------------------------------

const STANDARD_SHIM_TEMPLATE = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*',
  "",
].join("\r\n");

async function writeShimFixture(dir: string, options?: { template?: string; scriptRel?: string; createScript?: boolean }): Promise<string> {
  // Each fixture gets its own isolated directory so scripts from earlier cases never leak in.
  const caseDir = await mkdtemp(join(dir, "case-"));
  const cmdPath = join(caseDir, "dsh.cmd");
  const scriptRel = options?.scriptRel ?? "node_modules\\@deepseek-ai\\dsh\\lib\\bin.js";
  const template = options?.template ?? STANDARD_SHIM_TEMPLATE;
  await writeFile(cmdPath, template, "utf8");
  if (options?.createScript !== false) {
    const scriptPath = join(caseDir, scriptRel);
    await mkdir(join(scriptPath, ".."), { recursive: true });
    await writeFile(scriptPath, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");
  }
  return cmdPath;
}

test("resolveNpmCmdShim parses the strict standard npm cmd-shim template and prefers a local node.exe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-shim-parse-"));
  try {
    const cmdPath = await writeShimFixture(dir);
    const shimDir = join(cmdPath, "..");
    const resolved = resolveNpmCmdShim(cmdPath);
    assert.ok(resolved);
    assert.equal(resolved!.nodeCmd, "node");
    assert.deepEqual(resolved!.shimArgs, []);
    assert.equal(resolved!.scriptPath, join(shimDir, "node_modules\\@deepseek-ai\\dsh\\lib\\bin.js"));

    // Injected existence probe: a node.exe next to the shim wins over PATH node.
    const withLocalNode = resolveNpmCmdShim(
      cmdPath,
      (p) => p.toLowerCase().endsWith("node.exe") || p.toLowerCase().endsWith("bin.js"),
    );
    assert.ok(withLocalNode);
    assert.equal(withLocalNode!.nodeCmd, join(shimDir, "node.exe"));

    // Safe node flags in the tail are parsed into shimArgs.
    const flaggedTemplate = STANDARD_SHIM_TEMPLATE.replace(
      '"%_prog%"  "%dp0%',
      '"%_prog%" --no-warnings "%dp0%',
    );
    const flaggedPath = await writeShimFixture(dir, { template: flaggedTemplate });
    const flagged = resolveNpmCmdShim(flaggedPath);
    assert.ok(flagged);
    assert.deepEqual(flagged!.shimArgs, ["--no-warnings"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveNpmCmdShim rejects non-standard scripts, missing targets, traversal, and unsafe tails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-shim-reject-"));
  try {
    // Missing SET dp0=%~dp0 marker.
    const noMarker = await writeShimFixture(dir, { template: STANDARD_SHIM_TEMPLATE.replace("SET dp0=%~dp0", "SET other=%~dp0") });
    assert.equal(resolveNpmCmdShim(noMarker), null);
    // Target script does not exist.
    const missingScript = await writeShimFixture(dir, { createScript: false });
    assert.equal(resolveNpmCmdShim(missingScript), null);
    // Parent traversal outside dp0.
    const traversal = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace("node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", "..\\evil.js"),
      createScript: false,
    });
    assert.equal(resolveNpmCmdShim(traversal), null);
    // Wrong script extension.
    const wrongExt = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace("bin.js", "bin.txt"),
      scriptRel: "node_modules\\@deepseek-ai\\dsh\\lib\\bin.txt",
    });
    assert.equal(resolveNpmCmdShim(wrongExt), null);
    // Shell metacharacter in the optional node-args slot.
    const unsafeArgs = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace('"%_prog%"  "%dp0%', '"%_prog%" --ok & calc "%dp0%'),
    });
    assert.equal(resolveNpmCmdShim(unsafeArgs), null);
    // Tail command is not the final line.
    const notLast = await writeShimFixture(dir, { template: STANDARD_SHIM_TEMPLATE + "\r\necho afterwards\r\n" });
    assert.equal(resolveNpmCmdShim(notLast), null);
    // Non-.cmd/.bat extension and unreadable file.
    assert.equal(resolveNpmCmdShim(join(dir, "dsh.exe")), null);
    assert.equal(resolveNpmCmdShim(join(dir, "does-not-exist.cmd")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("escapeCmdPercentArg replaces every literal % and quoteWindowsCmdArg force-quotes % values", () => {
  assert.equal(escapeCmdPercentArg("%OS%"), "%__DSH_ORCH_PCT__%OS%__DSH_ORCH_PCT__%");
  assert.equal(escapeCmdPercentArg("a%b%c"), "a%__DSH_ORCH_PCT__%b%__DSH_ORCH_PCT__%c");
  assert.equal(escapeCmdPercentArg("no-percent"), "no-percent");
  if (process.platform === "win32") {
    const quoted = quoteWindowsCmdArg(escapeCmdPercentArg("%OS%"));
    assert.ok(quoted.startsWith('"') && quoted.endsWith('"'), "% must force double quotes");
    assert.equal(quoted, '"%__DSH_ORCH_PCT__%OS%__DSH_ORCH_PCT__%"');
  }
});

// ---------------------------------------------------------------------------
// 生成版 launcher 端到端（假 ACP agent）
// ---------------------------------------------------------------------------

const FAKE_BRIDGE_AGENT_SCRIPT = `
import { appendFileSync } from "node:fs";
const logPath = process.argv[2];
const rawLogPath = process.argv[3];
appendFileSync(logPath, "ENV:" + JSON.stringify({
  allowProbeImage: process.env.DSH_ORCH_ALLOW_PROBE_IMAGE ?? null,
  patchFile: process.env.DSH_ORCH_PATCH_FILE ?? null,
  pct: process.env.__DSH_ORCH_PCT__ ?? null,
  ephemeralProbe: process.env.DSH_ORCH_EPHEMERAL_PROBE ?? null,
  ephemeralSession: process.env.DSH_ORCH_EPHEMERAL_SESSION ?? null,
}) + "\\n");
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
function handleLine(line) {
  appendFileSync(logPath, line + "\\n");
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
    } });
    return;
  }
  if (msg.method === "session/resume") {
    if (String(msg.params?.cwd ?? "").includes("bad-cwd")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "session cwd does not match: " + msg.params.cwd } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [], resumedSessionId: msg.params.sessionId } });
    }
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "UNEXPECTED session/load reached the agent" } });
    return;
  }
  if (msg.method === "session/new") {
    // Test-controlled native sessionId (real DSH generates it); defaults to a safe UUID.
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? "2c376bd9-d367-491b-b22e-5d7171f0424c" } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "echo/params") {
    send({ jsonrpc: "2.0", id: msg.id, result: { params: msg.params } });
    return;
  }
  if (msg.method === "echo/flood") {
    for (let i = 0; i < 3000; i += 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id + "-" + i, result: { seq: i } }) + "\\n");
    }
    return;
  }
  if (msg.method === "echo/last") {
    // Final response deliberately WITHOUT a trailing newline: launcher must flush residue.
    // Exit only from the write callback so the pipe handoff completes before exit.
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { last: true } }), () => process.exit(0));
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, method: msg.method } });
}
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  appendFileSync(rawLogPath, chunk);
  const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      handleLine(buf.subarray(start, i).toString("utf8").replace(/\\r$/, ""));
      start = i + 1;
    }
  }
  pending = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
});
process.stdin.on("end", () => process.exit(0));
`;

interface LauncherHarness {
  child: ChildProcessWithoutNullStreams;
  responses: Map<string, Record<string, unknown>>;
  waitForResponse(id: string | number, timeoutMs?: number): Promise<Record<string, unknown>>;
  sendRaw(bytes: Buffer): void;
  sendLine(value: unknown): void;
  close(): Promise<void>;
  logPath: string;
  rawLogPath: string;
}

async function startLauncherHarness(
  dir: string,
  env: Record<string, string>,
  extraArgs: string[] = [],
  /** Full env override (no process.env merge) — mirrors runLauncherForArgv's fullEnv contract. */
  fullEnv?: Record<string, string>,
  /** Agent script override (default: resume-only fake bridge agent). */
  agentScript: string = FAKE_BRIDGE_AGENT_SCRIPT,
): Promise<LauncherHarness> {
  const launcherPath = join(dir, "dsh-launcher.mjs");
  await ensureLauncherFile(launcherPath);
  const agentPath = join(dir, "fake-bridge-agent.mjs");
  await writeFile(agentPath, agentScript, "utf8");
  const logPath = join(dir, "agent-lines.log");
  const rawLogPath = join(dir, "agent-raw.log");
  await writeFile(logPath, "", "utf8");
  await writeFile(rawLogPath, "", "utf8");
  const child = spawn(process.execPath, [launcherPath, process.execPath, agentPath, logPath, rawLogPath, ...extraArgs], {
    env: fullEnv ?? { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  const responses = new Map<string, Record<string, unknown>>();
  let stdoutPending: Buffer = Buffer.alloc(0);
  let stderrText = "";
  child.stdout.on("data", (chunk: Buffer) => {
    const buf = stdoutPending.length > 0 ? Buffer.concat([stdoutPending, chunk]) : chunk;
    let start = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0a) {
        const line = buf.subarray(start, i).toString("utf8").replace(/\r$/, "");
        start = i + 1;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.id !== undefined) responses.set(`${typeof msg.id}:${String(msg.id)}`, msg);
        } catch {
          // non-JSON stdout line: ignore
        }
      }
    }
    stdoutPending = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  const exited = new Promise<void>((resolve) =>
    child.on("close", () => {
      // The launcher flushes unterminated final residue verbatim (no trailing \n):
      // parse whatever remains in the stdout buffer once the process has exited.
      if (stdoutPending.length > 0) {
        const line = stdoutPending.toString("utf8").replace(/\r$/, "");
        stdoutPending = Buffer.alloc(0);
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.id !== undefined) responses.set(`${typeof msg.id}:${String(msg.id)}`, msg);
        } catch {
          // non-JSON residue: ignore
        }
      }
      resolve();
    }),
  );
  return {
    child,
    responses,
    async waitForResponse(id, timeoutMs = 10_000) {
      const key = `${typeof id}:${String(id)}`;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = responses.get(key);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`timed out waiting for response ${key}; stderr=${stderrText}`);
    },
    sendRaw(bytes) {
      child.stdin.write(bytes);
    },
    sendLine(value) {
      child.stdin.write(JSON.stringify(value) + "\n");
    },
    async close() {
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      timer.unref?.();
      await exited;
      clearTimeout(timer);
    },
    logPath,
    rawLogPath,
  };
}

test("generated launcher bridges initialize capabilities and session/load→session/resume end-to-end, errors pass through honestly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-bridge-"));
  let harness: LauncherHarness | null = null;
  try {
    harness = await startLauncherHarness(dir, { DSH_ORCH_ALLOW_PROBE_IMAGE: "1" });
    // initialize: agent advertises resume but NOT loadSession; launcher must inject loadSession=true
    // and (probe + allow) image=true.
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    const init = await harness.waitForResponse(1);
    const caps = (init.result as { agentCapabilities: Record<string, unknown> }).agentCapabilities;
    assert.equal(caps.loadSession, true);
    assert.equal((caps.promptCapabilities as { image: boolean }).image, true);

    // session/load must arrive at the agent as session/resume with identical id/params.
    harness.sendLine({
      jsonrpc: "2.0",
      id: "load-2",
      method: "session/load",
      params: { sessionId: "native-xyz", cwd: join(dir, "workspace"), mcpServers: [] },
    });
    const resumed = await harness.waitForResponse("load-2");
    assert.deepEqual(resumed.result, { configOptions: [], resumedSessionId: "native-xyz" });

    // Honest failure: a resume rejection is forwarded untouched, never downgraded to session/new.
    harness.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/load",
      params: { sessionId: "native-xyz", cwd: join(dir, "bad-cwd"), mcpServers: [] },
    });
    const failed = await harness.waitForResponse(3);
    assert.equal((failed.error as { code: number }).code, -32602);
    assert.match((failed.error as { message: string }).message, /session cwd does not match/);

    await harness.close();
    harness = null;

    const agentLines = (await readFile(join(dir, "agent-lines.log"), "utf8")).split("\n").filter(Boolean);
    const envLine = agentLines.find((l) => l.startsWith("ENV:"));
    assert.ok(envLine);
    const envSeen = JSON.parse(envLine!.slice(4)) as { allowProbeImage: string | null; patchFile: string | null };
    assert.equal(envSeen.allowProbeImage, null, "DSH_ORCH_ALLOW_PROBE_IMAGE must not leak to dsh");
    assert.equal(envSeen.patchFile, null, "DSH_ORCH_PATCH_FILE must not leak to dsh");
    const methods = agentLines
      .filter((l) => !l.startsWith("ENV:"))
      .map((l) => (JSON.parse(l) as { method?: string }).method);
    assert.ok(methods.includes("session/resume"));
    assert.equal(methods.includes("session/load"), false, "agent must never see session/load");
    assert.equal(methods.includes("session/new"), false, "no silent session/new fallback");
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S4 P2-1：session/load 按对端 initialize 能力条件改写（前向兼容加固）
// ---------------------------------------------------------------------------

test("rewriteClientLineForDsh passes session/load through once the peer advertises native loadSession (S4 P2-1)", () => {
  const pending = new Set<string>();
  const bridgeState = createDshBridgeState();
  const load = JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/load", params: { sessionId: "native-abc", cwd: "E:\\work", mcpServers: [] } });

  // 未知对端能力（默认 false）：保持既有 resume 改写。
  const rewritten = rewriteClientLineForDsh(load, pending, bridgeState);
  assert.ok(rewritten);
  assert.equal((JSON.parse(rewritten!) as { method: string }).method, "session/resume");

  // 对端 initialize 响应原生广告 loadSession:true → 记录状态。
  const initResponse = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, list: {} } } },
  });
  pending.add("number:1");
  const aligned = rewriteDshLineForClient(initResponse, pending, { probeLaunch: false, allowProbeImage: false, bridgeState });
  assert.equal(aligned, null, "native loadSession needs no injection");
  assert.equal(bridgeState.nativeLoadSupported, true);

  // 此后 session/load 必须原样透传。
  assert.equal(rewriteClientLineForDsh(load, pending, bridgeState), null);

  // 仅广告 resume（当前 dsh）：状态保持 false，改写继续。
  const resumeState = createDshBridgeState();
  const resumeInit = JSON.stringify({ jsonrpc: "2.0", id: 2, result: DSH_INITIALIZE_RESULT });
  const pending2 = new Set<string>(["number:2"]);
  rewriteDshLineForClient(resumeInit, pending2, { probeLaunch: false, allowProbeImage: false, bridgeState: resumeState });
  assert.equal(resumeState.nativeLoadSupported, false);
  const rewritten2 = rewriteClientLineForDsh(load, pending2, resumeState);
  assert.ok(rewritten2);
  assert.equal((JSON.parse(rewritten2!) as { method: string }).method, "session/resume");

  // 不传 bridgeState 的旧调用方式：行为与修复前一致（改写）。
  const rewritten3 = rewriteClientLineForDsh(load, new Set<string>());
  assert.ok(rewritten3);
  assert.equal((JSON.parse(rewritten3!) as { method: string }).method, "session/resume");
});

const FAKE_NATIVE_LOAD_AGENT_SCRIPT = `
import { appendFileSync } from "node:fs";
const logPath = process.argv[2];
const rawLogPath = process.argv[3];
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
function handleLine(line) {
  appendFileSync(logPath, line + "\\n");
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {} },
      },
    } });
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [], loadedSessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "UNEXPECTED session/resume reached a native-load agent" } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, method: msg.method } });
}
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  appendFileSync(rawLogPath, chunk);
  const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      handleLine(buf.subarray(start, i).toString("utf8").replace(/\\r$/, ""));
      start = i + 1;
    }
  }
  pending = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
});
process.stdin.on("end", () => process.exit(0));
`;

test("generated launcher passes session/load through untouched when the peer advertises native loadSession (S4 P2-1 E2E)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-native-load-"));
  let harness: LauncherHarness | null = null;
  try {
    harness = await startLauncherHarness(dir, {}, [], undefined, FAKE_NATIVE_LOAD_AGENT_SCRIPT);
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    const init = await harness.waitForResponse(1);
    const caps = (init.result as { agentCapabilities: Record<string, unknown> }).agentCapabilities;
    assert.equal(caps.loadSession, true, "native capability must survive untouched");

    harness.sendLine({
      jsonrpc: "2.0",
      id: "load-2",
      method: "session/load",
      params: { sessionId: "native-xyz", cwd: join(dir, "workspace"), mcpServers: [] },
    });
    const loaded = await harness.waitForResponse("load-2");
    assert.deepEqual(loaded.result, { configOptions: [], loadedSessionId: "native-xyz" }, "native session/load must reach the agent and succeed");

    await harness.close();
    harness = null;

    const agentLines = (await readFile(join(dir, "agent-lines.log"), "utf8")).split("\n").filter(Boolean);
    const methods = agentLines.map((l) => (JSON.parse(l) as { method?: string }).method);
    assert.ok(methods.includes("session/load"), "native-load agent must receive session/load");
    assert.equal(methods.includes("session/resume"), false, "bridge must NOT rename to resume for a native-load peer");
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("generated launcher never tampers promptCapabilities.image of a real --patch session process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-patch-"));
  let harness: LauncherHarness | null = null;
  try {
    const patchPath = join(dir, "overlay.yml");
    await writeFile(patchPath, "[]", "utf8");
    harness = await startLauncherHarness(dir, {
      DSH_ORCH_ALLOW_PROBE_IMAGE: "1",
      DSH_ORCH_PATCH_FILE: patchPath,
    });
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const init = await harness.waitForResponse(1);
    const caps = (init.result as { agentCapabilities: Record<string, unknown> }).agentCapabilities;
    assert.equal(caps.loadSession, true, "loadSession alignment still applies to patched sessions");
    assert.equal((caps.promptCapabilities as { image: boolean }).image, false, "patched session image capability must stay honest");
    await harness.close();
    harness = null;
    const agentLines = (await readFile(join(dir, "agent-lines.log"), "utf8")).split("\n").filter(Boolean);
    const initLine = agentLines.find((l) => !l.startsWith("ENV:") && l.includes('"initialize"'));
    assert.ok(initLine);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("generated launcher forwards byte-split multi-byte NDJSON intact and flushes unterminated final residue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-bytes-"));
  let harness: LauncherHarness | null = null;
  try {
    harness = await startLauncherHarness(dir, {});
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await harness.waitForResponse(1);

    // Split an echo request (with Chinese + emoji) at EVERY byte offset across two writes.
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "echo/params", params: { text: "中文🚀边界测试" } }) + "\n";
    const bytes = Buffer.from(payload, "utf8");
    for (let splitAt = 1; splitAt < bytes.length; splitAt += 7) {
      harness.sendRaw(bytes.subarray(0, splitAt));
      await new Promise((r) => setTimeout(r, 1));
      harness.sendRaw(bytes.subarray(splitAt));
      const echoed = await harness.waitForResponse(2);
      assert.deepEqual(echoed.result, { params: { text: "中文🚀边界测试" } });
      harness.responses.delete("number:2");
    }

    // CRLF line endings pass through and are parsed by the agent.
    harness.sendRaw(Buffer.from('{"jsonrpc":"2.0","id":9,"method":"echo/params","params":{"crlf":true}}\r\n', "utf8"));
    const crlfEcho = await harness.waitForResponse(9);
    assert.deepEqual(crlfEcho.result, { params: { crlf: true } });

    // Final response without trailing \n must still reach the client (flush on stdout end).
    harness.sendLine({ jsonrpc: "2.0", id: 10, method: "echo/last" });
    const last = await harness.waitForResponse(10);
    assert.deepEqual(last.result, { last: true });
    await harness.close();
    harness = null;
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Windows % 防展开端到端（标准 npm shim 直解 + 非标准 cmd 兜底）
// ---------------------------------------------------------------------------

const ARGV_PROBE_SCRIPT = `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), pctEnv: process.env.__DSH_ORCH_PCT__ ?? null }));\n`;

async function runLauncherForArgv(
  dir: string,
  targetCmd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  fullEnv?: Record<string, string>,
): Promise<{ argv: string[]; pctEnv: string | null }> {
  const launcherPath = join(dir, "dsh-launcher.mjs");
  await ensureLauncherFile(launcherPath);
  const child = spawn(process.execPath, [launcherPath, targetCmd, ...args], {
    env: fullEnv ?? { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
  child.stderr!.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
  const code = await new Promise<number | null>((resolve) => child.on("close", (c) => resolve(c)));
  assert.equal(code, 0, `launcher exited ${code}; stderr=${stderr}`);
  return JSON.parse(stdout) as { argv: string[]; pctEnv: string | null };
}

test("Windows: standard npm .cmd shim bypasses cmd.exe entirely — %OS% args reach argv literally", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-shim-pct-"));
  try {
    const shimDir = join(dir, "shim");
    await mkdir(shimDir, { recursive: true });
    const scriptRel = "node_modules\\probe\\bin.js";
    const scriptPath = join(shimDir, scriptRel);
    await mkdir(join(scriptPath, ".."), { recursive: true });
    await writeFile(scriptPath, ARGV_PROBE_SCRIPT, "utf8");
    const shimPath = join(shimDir, "probe.cmd");
    await writeFile(
      shimPath,
      STANDARD_SHIM_TEMPLATE.replace("node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", scriptRel),
      "utf8",
    );
    const percentArgs = ["--tag=%OS%", "C:\\fake\\%OS%\\path", "--percent=100%"];
    const result = await runLauncherForArgv(dir, shimPath, percentArgs);
    assert.deepEqual(result.argv, percentArgs, "shim direct-spawn must deliver literal % args");
    assert.equal(result.pctEnv, null, "no placeholder env needed on the shim path");

    // Shim with a safe node flag: flag consumed by node, args still literal.
    const flaggedShim = join(shimDir, "flagged.cmd");
    await writeFile(
      flaggedShim,
      STANDARD_SHIM_TEMPLATE
        .replace("node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", scriptRel)
        .replace('"%_prog%"  "%dp0%', '"%_prog%" --no-warnings "%dp0%'),
      "utf8",
    );
    const flagged = await runLauncherForArgv(dir, flaggedShim, ["%OS%"]);
    assert.deepEqual(flagged.argv, ["%OS%"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows: non-npm .cmd fallback restores literal %OS% via %__DSH_ORCH_PCT__% and cleans the placeholder when unused", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-cmd-pct-"));
  try {
    const probePath = join(dir, "argv-probe.mjs");
    await writeFile(probePath, ARGV_PROBE_SCRIPT, "utf8");
    const wrapperPath = join(dir, "wrapper.cmd");
    await writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${probePath}" %*\r\n`, "utf8");

    const percentArgs = ["--tag=%OS%", "C:\\fake\\%OS%\\path"];
    const result = await runLauncherForArgv(dir, wrapperPath, percentArgs);
    assert.deepEqual(result.argv, percentArgs, "cmd.exe fallback must restore literal % args exactly once");
    assert.equal(result.pctEnv, "%", "placeholder env injected when args contain %");

    const clean = await runLauncherForArgv(dir, wrapperPath, ["--profile", "acp"]);
    assert.deepEqual(clean.argv, ["--profile", "acp"]);
    assert.equal(clean.pctEnv, null, "placeholder env must be absent when no arg contains %");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DSH_LAUNCHER_SOURCE still passes node --check after the bridge rewrite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-check-"));
  try {
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await writeFile(launcherPath, DSH_LAUNCHER_SOURCE, "utf8");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    await promisify(execFile)(process.execPath, ["--check", launcherPath]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 第 2 轮精修 1：真流背压（pause/resume）+ 零解码快速路径 + 退出 flush
// ---------------------------------------------------------------------------

test("精修1: createLinePipe truly pauses the source on backpressure and resumes after drain, preserving order", async () => {
  const src = new PassThrough({ highWaterMark: 64 });
  const dst = new PassThrough({ highWaterMark: 64 });
  const pipe = createLinePipe(src, dst, createNdJsonLineSplitter(), (line) => Buffer.concat([line, Buffer.from("\n")]));

  const total = 200;
  for (let i = 0; i < total; i += 1) {
    src.write(`line-${i}-` + "x".repeat(30) + "\n");
  }
  await waitFor(() => src.isPaused());
  assert.equal(src.isPaused(), true, "source must be genuinely paused while destination is full");

  // Slow reader finally consumes: drain must resume the source and deliver every line in order.
  const chunks: Buffer[] = [];
  dst.on("data", (chunk: Buffer) => chunks.push(chunk));
  src.end();
  await pipe.done;
  assert.equal(src.isPaused(), false, "source must be resumed after drain");
  const text = Buffer.concat(chunks).toString("utf8");
  const lines = text.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, total);
  for (let i = 0; i < total; i += 1) {
    assert.equal(lines[i], `line-${i}-` + "x".repeat(30));
  }
});

test("精修1: createLinePipe flushes unterminated residue via restToChunk (or raw) exactly once", async () => {
  const src = new PassThrough();
  const dst = new PassThrough();
  const chunks: Buffer[] = [];
  dst.on("data", (c: Buffer) => chunks.push(c));
  const pipe = createLinePipe(
    src,
    dst,
    createNdJsonLineSplitter(),
    (line) => Buffer.concat([line, Buffer.from("\n")]),
    (rest) => Buffer.concat([Buffer.from("REST:"), rest]),
  );
  src.write('{"a":1}\n');
  src.write("tail-no-newline");
  src.end();
  await pipe.done;
  assert.equal(Buffer.concat(chunks).toString("utf8"), '{"a":1}\nREST:tail-no-newline');

  // Default residue handling: raw passthrough without adding a newline.
  const src2 = new PassThrough();
  const dst2 = new PassThrough();
  const chunks2: Buffer[] = [];
  dst2.on("data", (c: Buffer) => chunks2.push(c));
  const pipe2 = createLinePipe(src2, dst2, createNdJsonLineSplitter(), (line) => Buffer.concat([line, Buffer.from("\n")]));
  src2.write("raw-tail");
  src2.end();
  await pipe2.done;
  assert.equal(Buffer.concat(chunks2).toString("utf8"), "raw-tail");
});

test("精修1: generated launcher passes multi-MB non-target messages through byte-intact in both directions (zero-decode fast path)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-big-"));
  let harness: LauncherHarness | null = null;
  try {
    harness = await startLauncherHarness(dir, {});
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await harness.waitForResponse(1);

    // Client → DSH: 1MB payload without trigger substrings must arrive byte-intact.
    const bigText = "B".repeat(1_000_000);
    harness.sendLine({ jsonrpc: "2.0", id: 2, method: "echo/params", params: { text: bigText } });
    const echoed = await harness.waitForResponse(2, 20_000);
    assert.deepEqual(echoed.result, { params: { text: bigText } });

    // A line CONTAINING the trigger substrings only inside payload (different method) is parsed
    // but never rewritten: byte-intact passthrough.
    const tricky = "initialize session/load " + "C".repeat(500_000);
    harness.sendLine({ jsonrpc: "2.0", id: 3, method: "echo/params", params: { text: tricky } });
    const trickyEcho = await harness.waitForResponse(3, 20_000);
    assert.deepEqual(trickyEcho.result, { params: { text: tricky } });

    // DSH → Client: 2MB response with no pending initialize ids passes through untouched.
    harness.sendLine({ jsonrpc: "2.0", id: 4, method: "echo/params", params: { text: "D".repeat(2_000_000) } });
    const bigBack = await harness.waitForResponse(4, 20_000);
    assert.equal((bigBack.result as { params: { text: string } }).params.text.length, 2_000_000);
    await harness.close();
    harness = null;
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("精修1: generated launcher delivers a 3000-line burst to a slow client intact and in order (true backpressure E2E)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-flood-"));
  const launcherPath = join(dir, "dsh-launcher.mjs");
  await ensureLauncherFile(launcherPath);
  const agentPath = join(dir, "fake-bridge-agent.mjs");
  await writeFile(agentPath, FAKE_BRIDGE_AGENT_SCRIPT, "utf8");
  const logPath = join(dir, "agent-lines.log");
  const rawLogPath = join(dir, "agent-raw.log");
  await writeFile(logPath, "", "utf8");
  await writeFile(rawLogPath, "", "utf8");
  const child = spawn(process.execPath, [launcherPath, process.execPath, agentPath, logPath, rawLogPath], {
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  try {
    // Slow client: keep launcher stdout paused so its writes back up and it must pause child.stdout.
    child.stdout!.pause();
    const seqs: number[] = [];
    let pending: Buffer = Buffer.alloc(0);
    child.stdout!.on("data", (chunk: Buffer) => {
      const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 0x0a) {
          const line = buf.subarray(start, i).toString("utf8");
          start = i + 1;
          try {
            const msg = JSON.parse(line) as { id?: string; result?: { seq?: number } };
            if (typeof msg.id === "string" && msg.id.startsWith("flood-") && typeof msg.result?.seq === "number") {
              seqs.push(msg.result.seq);
            }
          } catch { /* ignore */ }
        }
      }
      pending = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "flood", method: "echo/flood" }) + "\n");
    await new Promise((r) => setTimeout(r, 300));
    child.stdout!.resume();
    const deadline = Date.now() + 20_000;
    while (seqs.length < 3000 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(seqs.length, 3000, `expected 3000 flood lines, got ${seqs.length}`);
    for (let i = 0; i < 3000; i += 1) assert.equal(seqs[i], i, "burst order must be preserved");
  } finally {
    try { child.stdin.end(); } catch { /* closed */ }
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    killTimer.unref?.();
    await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(killTimer);
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 第 2 轮精修 2：shim 整文件白名单 + PATH 裸命令直解
// ---------------------------------------------------------------------------

test("精修2: resolveNpmCmdShim rejects any custom SET or pre-command line (whole-file whitelist)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-shim-whitelist-"));
  try {
    const customSet = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace("SETLOCAL", "SETLOCAL\r\nSET CUSTOM=1"),
    });
    assert.equal(resolveNpmCmdShim(customSet), null, "extra custom SET must reject the shim");

    const preCommand = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace("@ECHO off", "@ECHO off\r\necho pre-run-side-effect"),
    });
    assert.equal(resolveNpmCmdShim(preCommand), null, "pre-command must reject the shim");

    const tamperedTailPrefix = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace(
        "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% &",
        "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & echo injected &",
      ),
    });
    assert.equal(resolveNpmCmdShim(tamperedTailPrefix), null, "injected command in the tail prefix must reject");

    // The untouched standard template (and the direct \"%_prog%\" tail form) remain accepted.
    const standard = await writeShimFixture(dir);
    assert.ok(resolveNpmCmdShim(standard));
    const directTail = await writeShimFixture(dir, {
      template: STANDARD_SHIM_TEMPLATE.replace(
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"',
        '"%_prog%"',
      ),
    });
    assert.ok(resolveNpmCmdShim(directTail), "direct %_prog% tail without the endLocal prefix is standard");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("精修2: resolveCommandOnWindowsPath honors PATH x PATHEXT order and never skips an exe for a later cmd", { skip: process.platform !== "win32" }, () => {
  const mkExists = (files: string[]) => {
    const set = new Set(files.map((f) => f.toLowerCase()));
    return (p: string) => set.has(p.toLowerCase());
  };
  const path = "C:\\a;C:\\b";
  const pathext = ".COM;.EXE;.BAT;.CMD";
  // The candidate preserves the PATHEXT extension casing exactly as cmd.exe would build it;
  // existence matching itself is case-insensitive on Windows.

  // exe in the first dir wins over cmd in a later dir.
  assert.equal(
    resolveCommandOnWindowsPath("dsh", path, pathext, mkExists(["C:\\a\\dsh.exe", "C:\\b\\dsh.cmd"])),
    "C:\\a\\dsh.EXE",
  );
  // Same directory: PATHEXT order decides (.EXE before .CMD).
  assert.equal(
    resolveCommandOnWindowsPath("dsh", path, pathext, mkExists(["C:\\a\\dsh.cmd", "C:\\a\\dsh.exe"])),
    "C:\\a\\dsh.EXE",
  );
  // .COM precedes .EXE per PATHEXT.
  assert.equal(
    resolveCommandOnWindowsPath("dsh", path, pathext, mkExists(["C:\\a\\dsh.com", "C:\\a\\dsh.exe"])),
    "C:\\a\\dsh.COM",
  );
  // No exe anywhere: the cmd hit is returned for shim parsing.
  assert.equal(
    resolveCommandOnWindowsPath("dsh", path, pathext, mkExists(["C:\\b\\dsh.cmd"])),
    "C:\\b\\dsh.CMD",
  );
  // Explicit extension: as-is lookup per PATH dir.
  assert.equal(
    resolveCommandOnWindowsPath("dsh.cmd", path, pathext, mkExists(["C:\\b\\dsh.cmd"])),
    "C:\\b\\dsh.cmd",
  );
  // Custom PATHEXT order is respected.
  assert.equal(
    resolveCommandOnWindowsPath("dsh", path, ".CMD;.EXE", mkExists(["C:\\a\\dsh.cmd", "C:\\a\\dsh.exe"])),
    "C:\\a\\dsh.CMD",
  );
  // Defaults when PATHEXT is undefined.
  assert.equal(
    resolveCommandOnWindowsPath("dsh", path, undefined, mkExists(["C:\\a\\dsh.exe"])),
    "C:\\a\\dsh.EXE",
  );
  // Misses and path-bearing commands return null.
  assert.equal(resolveCommandOnWindowsPath("dsh", path, pathext, mkExists([])), null);
  assert.equal(resolveCommandOnWindowsPath("C:\\a\\dsh", path, pathext, mkExists(["C:\\a\\dsh.exe"])), null);
  assert.equal(resolveCommandOnWindowsPath("", path, pathext, mkExists([])), null);
});

test("精修2: Windows bare command on PATH takes the shim direct-spawn path; custom-SET .cmd falls back to cmd.exe", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-path-"));
  try {
    const argvProbeSrc = "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), pctEnv: process.env.__DSH_ORCH_PCT__ ?? null }));\n";
    // A standard npm shim named dsh.cmd on a private PATH dir.
    const pathDir = join(dir, "pathbin");
    const scriptRel = "probe\\bin.js";
    const scriptPath = join(pathDir, scriptRel);
    await mkdir(join(scriptPath, ".."), { recursive: true });
    await writeFile(scriptPath, argvProbeSrc, "utf8");
    await writeFile(
      join(pathDir, "dsh.cmd"),
      STANDARD_SHIM_TEMPLATE.replace("node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", scriptRel),
      "utf8",
    );
    const percentArgs = ["--tag=%OS%", "C:\\fake\\%OS%\\dir"];
    const bare = await runLauncherForArgv(dir, "dsh", percentArgs, { PATH: `${pathDir};${process.env.PATH ?? ""}` });
    assert.deepEqual(bare.argv, percentArgs, "bare command must resolve via PATH and deliver literal % args");
    assert.equal(bare.pctEnv, null, "PATH-resolved standard shim must bypass cmd.exe (no placeholder env)");

    // A .cmd with the standard structure PLUS a custom SET line: the whole-file whitelist
    // rejects it, so the hardened cmd.exe fallback executes it (custom SET runs) and still
    // restores literal % args. The tail is a plain node invocation of the argv probe.
    const customDir = join(dir, "custom");
    await mkdir(customDir, { recursive: true });
    const customProbe = join(customDir, "argv-probe.mjs");
    await writeFile(customProbe, argvProbeSrc, "utf8");
    const customCmd = join(customDir, "custom.cmd");
    await writeFile(
      customCmd,
      STANDARD_SHIM_TEMPLATE
        .replace("SETLOCAL", "SETLOCAL\r\nSET CUSTOM=1")
        .replace(/endLocal[^\n]*%\*/, `"${process.execPath}" "${customProbe}" %*`),
      "utf8",
    );
    const custom = await runLauncherForArgv(dir, customCmd, percentArgs);
    assert.deepEqual(custom.argv, percentArgs, "custom-SET .cmd must go through cmd.exe fallback with literal % args");
    assert.equal(custom.pctEnv, "%", "fallback path injects the placeholder env");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 深度缺陷 B：settle 先排空积压队列，仅在无新背压时恢复上游
// ---------------------------------------------------------------------------

test("深度缺陷B: queue 积压且排空途中再次背压时 src 保持 paused，直到队列彻底排空才 resume", async () => {
  const src = new PassThrough({ highWaterMark: 1024 });
  const written: string[] = [];
  // Scripted destination: write#1 ok, write#2 backpressure, write#3 (drain 途中) backpressure again.
  const writeResults = [true, false, false];
  let writeIndex = 0;
  const dstEmitter = new EventEmitter();
  const dst = Object.assign(dstEmitter, {
    destroyed: false,
    writableEnded: false,
    write(chunk: Buffer): boolean {
      written.push(chunk.toString("utf8"));
      const ok = writeResults[writeIndex] ?? true;
      writeIndex += 1;
      return ok;
    },
  });
  const pipe = createLinePipe(
    src,
    dst as unknown as Writable,
    createNdJsonLineSplitter(),
    (line) => Buffer.concat([line, Buffer.from("\n")]),
  );
  const tick = () => new Promise((r) => setTimeout(r, 20));

  // One chunk with three complete lines: after write#2 fails, line 3 stays queued.
  src.write("l1\nl2\nl3\n");
  await tick();
  assert.equal(src.isPaused(), true, "source must pause on the first backpressure");
  assert.deepEqual(written, ["l1\n", "l2\n"]);

  // First drain: settle pumps the backlog; write#3 hits backpressure AGAIN. The source must
  // stay paused — the pre-fix order (resume before pump) would flip isPaused() to false here.
  dstEmitter.emit("drain");
  assert.equal(src.isPaused(), true, "src must NOT resume while the re-full destination still has queued backlog");
  assert.deepEqual(written, ["l1\n", "l2\n", "l3\n"]);
  assert.equal(dstEmitter.listenerCount("drain"), 1, "a fresh settle must be registered for the new backpressure");

  // Second drain: queue fully empty, no fresh backpressure → only now the source resumes.
  dstEmitter.emit("drain");
  assert.equal(src.isPaused(), false, "src resumes only after the whole queue drained without backpressure");
  assert.equal(dstEmitter.listenerCount("drain"), 0, "settle listeners must be removed");

  src.end();
  await pipe.done;
  assert.deepEqual(written, ["l1\n", "l2\n", "l3\n"], "every line delivered exactly once in order");
});

// ---------------------------------------------------------------------------
// 深度缺陷 C：生成版 launcher 退出 flush 的有界僵尸保护
// ---------------------------------------------------------------------------

function raceLauncherExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(
      () => reject(new Error(`launcher still alive after ${timeoutMs}ms (zombie hang)`)),
      timeoutMs,
    );
    timer.unref?.();
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

test("深度缺陷C: 生成版 launcher 正常退出在有界时间内干净完成并 flush 末尾残留", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-exit-normal-"));
  let harness: LauncherHarness | null = null;
  try {
    harness = await startLauncherHarness(dir, {});
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await harness.waitForResponse(1);
    // The agent writes its final response WITHOUT a trailing newline and exits from the write
    // callback; the launcher must flush the residue and exit on its own within the bound.
    harness.sendLine({ jsonrpc: "2.0", id: 2, method: "echo/last" });
    const exitInfo = await raceLauncherExit(harness.child, 4_000);
    assert.equal(exitInfo.code, 0, `launcher exit code ${exitInfo.code}`);
    assert.equal(exitInfo.signal, null, "launcher must exit on its own, not be killed");
    assert.deepEqual(harness.responses.get("number:2")?.result, { last: true }, "unterminated residue must arrive before exit");
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("深度缺陷C: 父进程提前毁掉 stdout 读取端（EPIPE/close）时 launcher 仍在有界时间内退出不挂死", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-exit-epipe-"));
  let harness: LauncherHarness | null = null;
  try {
    harness = await startLauncherHarness(dir, {});
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await harness.waitForResponse(1);
    // Parent destroys the read end of the launcher's stdout: further writes hit EPIPE and the
    // flush write callback may never fire. The error/close listeners + 1s bounded timer must
    // still produce a clean exit.
    harness.child.stdout.destroy();
    harness.child.stdin.end(); // fake agent exits on stdin end → launcher child close → flush guard
    const exitInfo = await raceLauncherExit(harness.child, 4_000);
    assert.ok(exitInfo.code === 0 || exitInfo.code === null, `unexpected launcher exit ${JSON.stringify(exitInfo)}`);
    assert.equal(exitInfo.signal, null, "launcher must exit on its own, not be killed");
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 深度缺陷 D：Windows PATH 引号目录 / 真实文件判定 / 大小写不敏感 env
// ---------------------------------------------------------------------------

test("深度缺陷D: resolveCommandOnWindowsPath 剥离 PATH 条目首尾引号并过滤空串", { skip: process.platform !== "win32" }, () => {
  const mkExists = (files: string[]) => {
    const set = new Set(files.map((f) => f.toLowerCase()));
    return (p: string) => set.has(p.toLowerCase());
  };
  assert.equal(
    resolveCommandOnWindowsPath("dsh", '"C:\\a";"C:\\b"', ".COM;.EXE;.BAT;.CMD", mkExists(["C:\\b\\dsh.cmd"])),
    "C:\\b\\dsh.CMD",
  );
  assert.equal(
    resolveCommandOnWindowsPath("dsh", ' "C:\\Program Files\\nodejs" ;C:\\b', undefined, mkExists(["C:\\Program Files\\nodejs\\dsh.exe"])),
    "C:\\Program Files\\nodejs\\dsh.EXE",
  );
  // Quote-only entries become empty and are filtered; later dirs still resolve.
  assert.equal(
    resolveCommandOnWindowsPath("dsh", '"";"C:\\a"', undefined, mkExists(["C:\\a\\dsh.exe"])),
    "C:\\a\\dsh.EXE",
  );
  // Explicit-extension lookup also honors quoted dirs.
  assert.equal(
    resolveCommandOnWindowsPath("dsh.cmd", '"C:\\b"', undefined, mkExists(["C:\\b\\dsh.cmd"])),
    "C:\\b\\dsh.cmd",
  );
});

test("深度缺陷D: 默认检查器只命中真实文件，同名子目录不被误判；自定义检查器保持向后兼容", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-path-isfile-"));
  try {
    const dirA = join(dir, "a");
    const dirB = join(dir, "b");
    // A DIRECTORY named dsh.cmd in the first PATH dir must never count as a hit.
    await mkdir(join(dirA, "dsh.cmd"), { recursive: true });
    await mkdir(dirB, { recursive: true });
    await writeFile(join(dirB, "dsh.cmd"), "@echo off\r\n", "utf8");
    const path = `${dirA};${dirB}`;
    assert.equal(resolveCommandOnWindowsPath("dsh", path, ".CMD"), join(dirB, "dsh.CMD"));
    assert.equal(resolveCommandOnWindowsPath("dsh.cmd", path, undefined), join(dirB, "dsh.cmd"));
    // Only the directory exists anywhere → null (caller keeps the cmd.exe fallback).
    assert.equal(resolveCommandOnWindowsPath("dsh", dirA, ".CMD"), null);
    // Quoted real directory entry resolves with the default (statSync) checker.
    assert.equal(resolveCommandOnWindowsPath("dsh", `"${dirB}"`, ".CMD"), join(dirB, "dsh.CMD"));
    // Custom existsSyncFn keeps its legacy contract: the caller owns existence semantics.
    assert.equal(resolveCommandOnWindowsPath("dsh", dirA, ".CMD", () => true), join(dirA, "dsh.CMD"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("深度缺陷D: getEnvCaseInsensitive 匹配任意大小写并跳过空串/非字符串值", () => {
  assert.equal(getEnvCaseInsensitive({ PaTh: "C:\\a;C:\\b" }, "path"), "C:\\a;C:\\b");
  assert.equal(getEnvCaseInsensitive({ PATH: "", Path: "C:\\x" }, "path"), "C:\\x");
  assert.equal(getEnvCaseInsensitive({ PathExt: ".CMD;.EXE" }, "pathext"), ".CMD;.EXE");
  assert.equal(getEnvCaseInsensitive({ pathext: "" }, "pathext"), undefined);
  assert.equal(getEnvCaseInsensitive({ PaTh: undefined }, "path"), undefined);
  assert.equal(getEnvCaseInsensitive({}, "path"), undefined);
});

test("深度缺陷D: 生成版 launcher 用混合大小写 PaTh/PathExt 解析裸命令并走 shim 直解", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-case-env-"));
  try {
    const pathDir = join(dir, "pathbin");
    const scriptRel = "probe\\bin.js";
    const scriptPath = join(pathDir, scriptRel);
    await mkdir(join(scriptPath, ".."), { recursive: true });
    await writeFile(scriptPath, ARGV_PROBE_SCRIPT, "utf8");
    await writeFile(
      join(pathDir, "dsh.cmd"),
      STANDARD_SHIM_TEMPLATE.replace("node_modules\\@deepseek-ai\\dsh\\lib\\bin.js", scriptRel),
      "utf8",
    );
    // Local node.exe next to the shim (hardlink, copy fallback) so the child env needs no PATH
    // at all for node resolution — the ONLY path-like keys are the mixed-case PaTh/PathExt.
    const localNode = join(pathDir, "node.exe");
    try {
      await link(process.execPath, localNode);
    } catch {
      await copyFile(process.execPath, localNode);
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string" && k.toLowerCase() !== "path" && k.toLowerCase() !== "pathext") env[k] = v;
    }
    env.PaTh = pathDir;
    env.PathExt = ".CMD;.EXE";
    const result = await runLauncherForArgv(dir, "dsh", ["--tag=%OS%"], {}, env);
    assert.deepEqual(result.argv, ["--tag=%OS%"], "mixed-case env must still deliver literal % args");
    assert.equal(
      result.pctEnv,
      null,
      "mixed-case PaTh must resolve the standard shim for direct spawn (cmd.exe fallback would inject the placeholder)",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 深度审计：TS 导出 ↔ LAUNCHER_BODY 镜像同步守卫（防止单侧修改漂移）
// ---------------------------------------------------------------------------

test("深度审计: Windows 混合大小写 DSH_ORCH_* env 被视为同一变量，剥离后绝不泄漏给子进程", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-env-case-"));
  let harness: LauncherHarness | null = null;
  try {
    const patchPath = join(dir, "overlay.yml");
    await writeFile(patchPath, "[]", "utf8");
    // Mixed-case variants: on Windows these ARE the contract variables (case-insensitive env).
    harness = await startLauncherHarness(dir, {
      Dsh_Orch_Patch_File: patchPath,
      Dsh_Orch_Allow_Probe_Image: "1",
    });
    harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const init = await harness.waitForResponse(1);
    const caps = (init.result as { agentCapabilities: Record<string, unknown> }).agentCapabilities;
    // The mixed-case patch flag must be RECOGNIZED (patched session: image never boosted)...
    assert.equal((caps.promptCapabilities as { image: boolean }).image, false, "mixed-case patch flag must select the patched-session path");
    assert.equal(caps.loadSession, true);
    await harness.close();
    harness = null;
    // ...and every casing must be STRIPPED from the child env.
    const agentLines = (await readFile(join(dir, "agent-lines.log"), "utf8")).split("\n").filter(Boolean);
    const envLine = agentLines.find((l) => l.startsWith("ENV:"));
    assert.ok(envLine);
    const envSeen = JSON.parse(envLine!.slice(4)) as { allowProbeImage: string | null; patchFile: string | null; pct: string | null };
    assert.equal(envSeen.patchFile, null, "mixed-case DSH_ORCH_PATCH_FILE must not leak to dsh");
    assert.equal(envSeen.allowProbeImage, null, "mixed-case DSH_ORCH_ALLOW_PROBE_IMAGE must not leak to dsh");
    assert.equal(envSeen.pct, null);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("深度审计: LAUNCHER_BODY 镜像包含本轮全部修复的关键结构（settle 顺序/退出守卫/PATH 引号/大小写 env）", () => {
  const body = DSH_LAUNCHER_SOURCE;
  const settleStart = body.indexOf("const settle = () => {");
  assert.ok(settleStart >= 0, "body must contain the createLinePipe settle closure");
  const settleEnd = body.indexOf("};", settleStart);
  const settleText = body.slice(settleStart, settleEnd);
  const pumpIdx = settleText.indexOf("pump();");
  const resumeIdx = settleText.indexOf("if (!waitingDrain && !srcEnded) src.resume();");
  assert.ok(pumpIdx >= 0, "settle must pump the queued backlog");
  assert.ok(resumeIdx > pumpIdx, "settle must resume only AFTER pumping, gated on !waitingDrain && !srcEnded");
  // Defect C: idempotent exit guard + bounded flush fallback with listener cleanup.
  assert.ok(body.includes("let exited = false;"), "idempotent exit guard missing");
  assert.ok(body.includes("if (exited) return;"), "exit guard check missing");
  assert.ok(body.includes('process.stdout.once("error", finish)'));
  assert.ok(body.includes('process.stdout.once("close", finish)'));
  assert.ok(body.includes('process.stdout.off("error", finish)'));
  assert.ok(body.includes('process.stdout.off("close", finish)'));
  assert.ok(body.includes("const flushTimer = setTimeout(finish, 1000);"));
  assert.ok(body.includes("flushTimer.unref?.();"));
  assert.ok(body.includes("clearTimeout(flushTimer);"));
  // Defect D: quoted PATH stripping, real-file default checker, case-insensitive env reads.
  assert.ok(body.includes('dir.trim().replace(/^"+|"+$/g, "").trim()'), "quoted PATH stripping missing in body");
  assert.ok(body.includes("statSync(candidate).isFile()"), "real-file default checker missing in body");
  assert.ok(body.includes("function getEnvCaseInsensitive(env, lowerKey)"));
  assert.ok(body.includes('getEnvCaseInsensitive(childEnv, "path")'));
  assert.ok(body.includes('getEnvCaseInsensitive(childEnv, "pathext")'));
  assert.ok(body.includes('import { existsSync, readFileSync, statSync } from "node:fs";'));
});

// ---------------------------------------------------------------------------
// 派单 J（TASK-J）Layer B：探测/临时会话自清理
// ---------------------------------------------------------------------------

const EPHEMERAL_NATIVE_ID = "2c376bd9-d367-491b-b22e-5d7171f0424c";
const EPHEMERAL_OTHER_ID = "04e0dc44-58c4-4a95-93ba-98d4350d2be4";
const EPHEMERAL_WORKSPACE_BYTES = Buffer.from('{"workspaces":[{"id":"ws-1"}],"version":3}\n', "utf8");

test("trackEphemeralClientLine tracks session/new ids with typed keys and flags any session/prompt", () => {
  const state = createEphemeralSessionTrackingState();
  trackEphemeralClientLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/new", params: {} }), state);
  assert.ok(state.pendingNewSessionIds.has("number:7"));
  trackEphemeralClientLine(JSON.stringify({ jsonrpc: "2.0", id: "7", method: "session/new", params: {} }), state);
  assert.ok(state.pendingNewSessionIds.has("string:7"));
  assert.equal(state.pendingNewSessionIds.size, 2, "string:7 and number:7 must never collide");
  assert.equal(state.sawPrompt, false);
  trackEphemeralClientLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: {} }), state);
  assert.equal(state.sawPrompt, true);
  // Malformed lines, non-target methods, and id-less notifications are ignored.
  trackEphemeralClientLine('{"method":"session/new", broken', state);
  trackEphemeralClientLine(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "echo/params" }), state);
  trackEphemeralClientLine(JSON.stringify({ jsonrpc: "2.0", method: "session/new" }), state);
  assert.equal(state.pendingNewSessionIds.size, 2);
});

test("trackEphemeralDshLine captures only tracked safe sessionIds, consumes ids once, rejects traversal", () => {
  const state = createEphemeralSessionTrackingState();
  state.pendingNewSessionIds.add("number:2");
  trackEphemeralDshLine(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: EPHEMERAL_NATIVE_ID } }), state);
  assert.ok(state.capturedEphemeralSessionIds.has(EPHEMERAL_NATIVE_ID));
  assert.equal(state.pendingNewSessionIds.size, 0);
  // Unsafe sessionId: id consumed, nothing captured.
  state.pendingNewSessionIds.add("number:3");
  trackEphemeralDshLine(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { sessionId: "../../evil" } }), state);
  assert.equal(state.capturedEphemeralSessionIds.size, 1);
  assert.equal(state.pendingNewSessionIds.size, 0);
  // Untracked id: untouched. Error response: consumed, nothing captured.
  trackEphemeralDshLine(JSON.stringify({ jsonrpc: "2.0", id: 99, result: { sessionId: EPHEMERAL_OTHER_ID } }), state);
  state.pendingNewSessionIds.add("number:4");
  trackEphemeralDshLine(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: -1, message: "x" } }), state);
  assert.equal(state.capturedEphemeralSessionIds.size, 1);
  assert.equal(state.pendingNewSessionIds.size, 0);
  // Empty pending set: never parses (zero-overhead guard).
  trackEphemeralDshLine(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { sessionId: EPHEMERAL_OTHER_ID } }), state);
  assert.equal(state.capturedEphemeralSessionIds.size, 1);
});

interface EphemeralDshHomeFixture {
  dshHome: string;
  victimDir: string;
  victimProjcache: string[];
  survivorDir: string;
  survivorProjcache: string;
  workspaceJsonPath: string;
}

async function makeEphemeralDshHome(root: string, id: string = EPHEMERAL_NATIVE_ID): Promise<EphemeralDshHomeFixture> {
  const dshHome = join(root, ".dsh");
  const victimDir = join(dshHome, "sessions", "--E-work-proj--", id);
  await mkdir(victimDir, { recursive: true });
  await writeFile(join(victimDir, "session.v4.jsonl.zstd"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x09, 0x00, 0x00]));
  const survivorDir = join(dshHome, "sessions", "--E-work-proj--", EPHEMERAL_OTHER_ID);
  await mkdir(survivorDir, { recursive: true });
  await writeFile(join(survivorDir, "session.v4.jsonl.zstd"), "keep-me");
  const projcacheDir = join(dshHome, "storages", "session_projcache", "sessions");
  await mkdir(projcacheDir, { recursive: true });
  const victimProjcache = [join(projcacheDir, `${id}.json`), join(projcacheDir, `.${id}.tmp`)];
  for (const file of victimProjcache) await writeFile(file, '{"headerOnly":true}');
  const survivorProjcache = join(projcacheDir, `${EPHEMERAL_OTHER_ID}.json`);
  await writeFile(survivorProjcache, '{"keep":true}');
  const workspaceJsonPath = join(dshHome, "storages", "workspace.json");
  await writeFile(workspaceJsonPath, EPHEMERAL_WORKSPACE_BYTES);
  return { dshHome, victimDir, victimProjcache, survivorDir, survivorProjcache, workspaceJsonPath };
}

async function assertEphemeralFixtureIntact(fx: EphemeralDshHomeFixture): Promise<void> {
  assert.ok(existsSync(join(fx.victimDir, "session.v4.jsonl.zstd")), "victim transcript must survive");
  for (const file of fx.victimProjcache) assert.ok(existsSync(file), `projcache must survive: ${file}`);
  assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")));
  assert.ok(existsSync(fx.survivorProjcache));
  assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), EPHEMERAL_WORKSPACE_BYTES), 0);
}

async function assertEphemeralVictimCleaned(fx: EphemeralDshHomeFixture): Promise<void> {
  assert.equal(existsSync(fx.victimDir), false, "victim transcript dir must be removed");
  for (const file of fx.victimProjcache) assert.equal(existsSync(file), false, `projcache must be removed: ${file}`);
  // Unrelated persisted artifacts and workspace.json are never touched.
  assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")));
  assert.ok(existsSync(fx.survivorProjcache));
  assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), EPHEMERAL_WORKSPACE_BYTES), 0, "workspace.json bytes must be identical");
}

/** Runs initialize + session/new (test-controlled native id) and optionally a real prompt. */
async function driveEphemeralLauncher(
  harness: LauncherHarness,
  options: { nativeSessionId?: string; sendPrompt?: boolean } = {},
): Promise<void> {
  harness.sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await harness.waitForResponse(1);
  harness.sendLine({
    jsonrpc: "2.0",
    id: 2,
    method: "session/new",
    params: { cwd: "E:\\work", mcpServers: [], sessionId: options.nativeSessionId ?? EPHEMERAL_NATIVE_ID },
  });
  const created = await harness.waitForResponse(2);
  assert.equal((created.result as { sessionId: string }).sessionId, options.nativeSessionId ?? EPHEMERAL_NATIVE_ID);
  if (options.sendPrompt) {
    harness.sendLine({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: options.nativeSessionId ?? EPHEMERAL_NATIVE_ID, prompt: [{ type: "text", text: "hi" }] } });
    await harness.waitForResponse(3);
  }
}

async function readAgentEnvSeen(dir: string): Promise<Record<string, string | null>> {
  const agentLines = (await readFile(join(dir, "agent-lines.log"), "utf8")).split("\n").filter(Boolean);
  const envLine = agentLines.find((l) => l.startsWith("ENV:"));
  assert.ok(envLine, "agent must log its env");
  return JSON.parse(envLine!.slice(4)) as Record<string, string | null>;
}

test("Layer B E2E: ephemeralProbe=1 without session/prompt cleans transcript + projcache on exit, strips flags, keeps exit code 0", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-probe-"));
  let harness: LauncherHarness | null = null;
  try {
    const fx = await makeEphemeralDshHome(dir);
    harness = await startLauncherHarness(dir, { DSH_ORCH_EPHEMERAL_PROBE: "1", DSH_HOME: fx.dshHome });
    await driveEphemeralLauncher(harness);
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0, "cleanup must never change the exit code");
    await assertEphemeralVictimCleaned(fx);
    const envSeen = await readAgentEnvSeen(dir);
    assert.equal(envSeen.ephemeralProbe, null, "DSH_ORCH_EPHEMERAL_PROBE must not leak to dsh");
    assert.equal(envSeen.ephemeralSession, null, "DSH_ORCH_EPHEMERAL_SESSION must not leak to dsh");
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer B E2E: ephemeralProbe=1 but a real session/prompt was sent → double insurance, NEVER cleans", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-prompt-"));
  let harness: LauncherHarness | null = null;
  try {
    const fx = await makeEphemeralDshHome(dir);
    harness = await startLauncherHarness(dir, { DSH_ORCH_EPHEMERAL_PROBE: "1", DSH_HOME: fx.dshHome });
    await driveEphemeralLauncher(harness, { sendPrompt: true });
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0);
    await assertEphemeralFixtureIntact(fx);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer B E2E: ephemeralSession=1 cleans on exit even after a real session/prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-session-"));
  let harness: LauncherHarness | null = null;
  try {
    const fx = await makeEphemeralDshHome(dir);
    harness = await startLauncherHarness(dir, { DSH_ORCH_EPHEMERAL_SESSION: "1", DSH_HOME: fx.dshHome });
    await driveEphemeralLauncher(harness, { sendPrompt: true });
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0);
    await assertEphemeralVictimCleaned(fx);
    const envSeen = await readAgentEnvSeen(dir);
    assert.equal(envSeen.ephemeralSession, null);
    assert.equal(envSeen.ephemeralProbe, null);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer B E2E: no flags (ordinary persistent launch) → zero touch, session/new passes through intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-none-"));
  let harness: LauncherHarness | null = null;
  try {
    const fx = await makeEphemeralDshHome(dir);
    harness = await startLauncherHarness(dir, { DSH_HOME: fx.dshHome });
    await driveEphemeralLauncher(harness, { sendPrompt: true });
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0);
    await assertEphemeralFixtureIntact(fx);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer B E2E: malicious sessionId (../../evil) is rejected — nothing outside the validated shape is ever deleted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-evil-"));
  let harness: LauncherHarness | null = null;
  try {
    const fx = await makeEphemeralDshHome(dir);
    // A real directory outside dshHome that a traversal payload would target.
    const evilTarget = join(dir, "evil-target");
    await mkdir(evilTarget, { recursive: true });
    await writeFile(join(evilTarget, "precious.txt"), "do-not-delete");
    harness = await startLauncherHarness(dir, { DSH_ORCH_EPHEMERAL_PROBE: "1", DSH_HOME: fx.dshHome });
    await driveEphemeralLauncher(harness, { nativeSessionId: "../../evil" });
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0);
    assert.ok(existsSync(join(evilTarget, "precious.txt")), "traversal target must survive");
    // Nothing was captured, so even the safe fixture stays untouched.
    await assertEphemeralFixtureIntact(fx);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer B E2E: session- prefixed native id cleans the stripped on-disk candidate; DSH_HOME is respected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-prefix-"));
  let harness: LauncherHarness | null = null;
  try {
    // On-disk artifacts WITHOUT the prefix; the wire handle carries session-<uuid>.
    const fx = await makeEphemeralDshHome(dir, EPHEMERAL_NATIVE_ID);
    harness = await startLauncherHarness(dir, {
      DSH_ORCH_EPHEMERAL_SESSION: "1",
      DSH_HOME: fx.dshHome,
    });
    await driveEphemeralLauncher(harness, { nativeSessionId: `session-${EPHEMERAL_NATIVE_ID}` });
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0);
    await assertEphemeralVictimCleaned(fx);
    // The real ~/.dsh must never be touched: everything lived under the isolated DSH_HOME.
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer B E2E: Windows mixed-case Dsh_Orch_Ephemeral_Probe / Dsh_Home are recognized AND stripped", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-eph-case-"));
  let harness: LauncherHarness | null = null;
  try {
    const fx = await makeEphemeralDshHome(dir);
    // Build an env whose ONLY dsh_home / ephemeral keys are the mixed-case variants.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v !== "string") continue;
      const lower = k.toLowerCase();
      if (lower === "dsh_home" || lower === "dsh_orch_ephemeral_probe" || lower === "dsh_orch_ephemeral_session") continue;
      env[k] = v;
    }
    env.Dsh_Home = fx.dshHome;
    env.Dsh_Orch_Ephemeral_Probe = "1";
    // fullEnv override: the ambient process may itself run inside a DSH session with an exact
    // DSH_HOME key; merging would leave two casings pointing at different homes.
    harness = await startLauncherHarness(dir, {}, [], env);
    await driveEphemeralLauncher(harness);
    const child = harness.child;
    await harness.close();
    harness = null;
    assert.equal(child.exitCode, 0);
    await assertEphemeralVictimCleaned(fx);
    const envSeen = await readAgentEnvSeen(dir);
    assert.equal(envSeen.ephemeralProbe, null, "mixed-case probe flag must be stripped from the child env");
    assert.equal(envSeen.ephemeralSession, null);
  } finally {
    if (harness) await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("深度审计: LAUNCHER_BODY 镜像 Layer B 清理契约（ID 正则一致/标志剥离/双重保险/限时预算/零触碰 workspace.json）", () => {
  const body = DSH_LAUNCHER_SOURCE;
  // The zero-dependency body must carry the EXACT canonical ID shape regex.
  assert.ok(body.includes(DSH_SESSION_ID_SHAPE.source), "body ID shape regex drifted from dsh-ephemeral-cleanup.ts");
  assert.ok(body.includes('const ephemeralProbe = process.env.DSH_ORCH_EPHEMERAL_PROBE === "1";'));
  assert.ok(body.includes('const ephemeralSession = process.env.DSH_ORCH_EPHEMERAL_SESSION === "1";'));
  assert.ok(body.includes("const cleanupOnExit = ephemeralProbe || ephemeralSession;"));
  assert.ok(body.includes('deleteEnvKey(childEnv, "DSH_ORCH_EPHEMERAL_PROBE");'));
  assert.ok(body.includes('deleteEnvKey(childEnv, "DSH_ORCH_EPHEMERAL_SESSION");'));
  // Fast paths stay gated on cleanupOnExit: persistent launches never parse session/new|prompt.
  assert.ok(body.includes("const ephemeralTarget = cleanupOnExit && (line.includes(NEW_SESSION_MARKER) || line.includes(PROMPT_MARKER));"));
  assert.ok(body.includes("if (cleanupOnExit) trackEphemeralClientLine(text, ephemeralTracking);"));
  assert.ok(body.includes("const ephemeralTarget = cleanupOnExit && ephemeralTracking.pendingNewSessionIds.size > 0;"));
  // Double insurance + bounded budget + retries + DSH_HOME resolution.
  assert.ok(body.includes("(ephemeralSession || (ephemeralProbe && !ephemeralTracking.sawPrompt))"));
  assert.ok(body.includes("const EPHEMERAL_CLEANUP_BUDGET_MS = 1500;"));
  assert.ok(body.includes("const EPHEMERAL_RETRY_DELAYS_MS = [50, 150, 300];"));
  assert.ok(body.includes('getEnvCaseInsensitive(childEnv, "dsh_home")'));
  assert.ok(body.includes("function trackEphemeralClientLine(text, state)"));
  assert.ok(body.includes("function trackEphemeralDshLine(text, state)"));
  assert.ok(body.includes("function isSafeDshSessionId(id)"));
  // workspace.json is never a cleanup target (no quoted literal anywhere in the body).
  assert.equal(body.includes('"workspace.json"'), false, "body must never reference workspace.json as a path");
  // Cleanup runs after dshPipe.done and before doExit inside child.on("close").
  const closeIdx = body.indexOf('child.on("close", (code, signal) => {');
  const pipeDoneIdx = body.indexOf("void dshPipe.done.then(async () => {", closeIdx);
  const shouldCleanIdx = body.indexOf("const shouldClean =", pipeDoneIdx);
  const doExitIdx = body.indexOf("const doExit = () => {", pipeDoneIdx);
  assert.ok(closeIdx >= 0 && pipeDoneIdx > closeIdx && shouldCleanIdx > pipeDoneIdx && doExitIdx > shouldCleanIdx);
});

// ---------------------------------------------------------------------------
// TASK-J2 N2 采纳：镜像守卫从“关键行字符串包含”升级为行为级对照。
// 把 body 的自包含纯函数块作为真实模块加载，与 TS 助手跑同一组向量，
// 逐步断言状态完全一致（含 128/129 长度上限、typed id、一次性消费、
// 非 session/new 响应永不捕获）。任何一侧行为漂移都会在此失败。
// ---------------------------------------------------------------------------
interface BodyTrackingState {
  pendingNewSessionIds: Set<string>;
  capturedEphemeralSessionIds: Set<string>;
  sawPrompt: boolean;
}

test("N2 加固: LAUNCHER_BODY Layer B 纯函数与 TS 助手行为级一致（真实加载 body 函数块跑同一向量）", async () => {
  const body = DSH_LAUNCHER_SOURCE;
  const startMarker = "function isPlainObject(value) {";
  const endMarker = "function rewriteClientLineForDsh(text, pendingInitializeIds, bridgeState) {";
  const start = body.indexOf(startMarker);
  const end = body.indexOf(endMarker);
  assert.ok(start >= 0 && end > start, "body pure-function block markers must exist");
  const snippet = body.slice(start, end);
  const moduleUrl =
    "data:text/javascript," +
    encodeURIComponent(
      snippet +
        "\nexport { isPlainObject, initializeIdKey, DSH_SESSION_ID_SHAPE, isSafeDshSessionId, createEphemeralSessionTrackingState, trackEphemeralClientLine, trackEphemeralDshLine };\n",
    );
  const bodyFns = (await import(moduleUrl)) as {
    isPlainObject(value: unknown): boolean;
    initializeIdKey(id: unknown): string;
    DSH_SESSION_ID_SHAPE: RegExp;
    isSafeDshSessionId(id: unknown): boolean;
    createEphemeralSessionTrackingState(): BodyTrackingState;
    trackEphemeralClientLine(text: string, state: BodyTrackingState): void;
    trackEphemeralDshLine(text: string, state: BodyTrackingState): void;
  };
  assert.equal(bodyFns.DSH_SESSION_ID_SHAPE.source, DSH_SESSION_ID_SHAPE.source, "body regex source must match");

  const snapshot = (state: BodyTrackingState) => ({
    pending: [...state.pendingNewSessionIds].sort(),
    captured: [...state.capturedEphemeralSessionIds].sort(),
    sawPrompt: state.sawPrompt,
  });

  // initializeIdKey parity (string/number typed keys never collide).
  for (const id of [7, "7", 0, "0", 123456789, "123456789"]) {
    assert.equal(bodyFns.initializeIdKey(id), initializeIdKey(id), `initializeIdKey parity for ${JSON.stringify(id)}`);
  }

  // Client-line tracking parity: identical state after every line.
  const clientLines = [
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/new", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: "7", method: "session/new", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", method: "session/prompt" }),
    '{"method":"session/new", broken',
    JSON.stringify({ jsonrpc: "2.0", id: 10, method: "echo/params", params: { note: "session/new session/prompt" } }),
    JSON.stringify({ jsonrpc: "2.0", method: "session/new" }),
    "not json at all",
    JSON.stringify({ jsonrpc: "2.0", id: 0, method: "session/new", params: {} }),
  ];
  const tsClient = createEphemeralSessionTrackingState();
  const bodyClient = bodyFns.createEphemeralSessionTrackingState();
  for (const line of clientLines) {
    trackEphemeralClientLine(line, tsClient);
    bodyFns.trackEphemeralClientLine(line, bodyClient);
    assert.deepEqual(snapshot(bodyClient), snapshot(tsClient), `client-line parity: ${line}`);
  }

  // DSH-line capture parity: seed the same pending ids, then feed identical responses.
  const uuid = "2c376bd9-d367-491b-b22e-5d7171f0424c";
  const longId128 = "a".repeat(91) + "-" + uuid; // 91 + 1 + 36 = 128 (accepted)
  const longId129 = "a".repeat(92) + "-" + uuid; // 129 (rejected by the length cap)
  const tsDsh = createEphemeralSessionTrackingState();
  const bodyDsh = bodyFns.createEphemeralSessionTrackingState();
  for (const key of ["number:7", "string:7", "number:9", "number:0", "number:11", "number:12", "number:13"]) {
    tsDsh.pendingNewSessionIds.add(key);
    bodyDsh.pendingNewSessionIds.add(key);
  }
  const dshLines = [
    JSON.stringify({ jsonrpc: "2.0", id: 7, result: { sessionId: uuid } }),
    JSON.stringify({ jsonrpc: "2.0", id: "7", result: { sessionId: "../../evil" } }),
    JSON.stringify({ jsonrpc: "2.0", id: 99, result: { sessionId: uuid } }),
    JSON.stringify({ jsonrpc: "2.0", id: 9, error: { code: -1, message: "x" } }),
    JSON.stringify({ jsonrpc: "2.0", id: 0, result: { sessionId: longId128 } }),
    JSON.stringify({ jsonrpc: "2.0", id: 11, result: { sessionId: longId129 } }),
    JSON.stringify({ jsonrpc: "2.0", id: 12, result: { sessionId: 123 } }),
    '{"id":',
    JSON.stringify({ jsonrpc: "2.0", id: 13 }),
    JSON.stringify({ jsonrpc: "2.0", id: 7, result: { sessionId: uuid } }),
  ];
  for (const line of dshLines) {
    trackEphemeralDshLine(line, tsDsh);
    bodyFns.trackEphemeralDshLine(line, bodyDsh);
    assert.deepEqual(snapshot(bodyDsh), snapshot(tsDsh), `dsh-line parity: ${line}`);
  }
  assert.ok(tsDsh.capturedEphemeralSessionIds.has(longId128), "128-char prefixed id must be captured");
  assert.equal(tsDsh.capturedEphemeralSessionIds.has(longId129), false, "129-char id must be rejected");

  // isSafeDshSessionId parity across shapes, traversal, whitespace, types, and the length cap.
  const idVectors: unknown[] = [
    uuid,
    `session-${uuid}`,
    "orchestrator-" + "ab".repeat(16),
    "worker-" + "0123456789abcdef".repeat(2),
    "../../evil",
    "a/b",
    "a\\b",
    "",
    " ",
    uuid + "\n",
    longId128,
    longId129,
    123,
    null,
    undefined,
    { sessionId: uuid },
    "orchestrator-" + "ab".repeat(15) + "g",
  ];
  for (const vector of idVectors) {
    assert.equal(
      bodyFns.isSafeDshSessionId(vector),
      isSafeDshSessionId(vector),
      `isSafeDshSessionId parity for ${JSON.stringify(vector)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 派单 100-C DSH-2（新门禁 G1-12 检出的 6 处真实未脱敏 process.stderr.write 根治）
// ---------------------------------------------------------------------------

test("DSH-2: launcher body defines a self-contained sanitizeLogText that redacts email/Bearer/secrets and caps length", async () => {
  const body = DSH_LAUNCHER_SOURCE;
  const startMarker = "function sanitizeLogText(text, cap = 200) {";
  const start = body.indexOf(startMarker);
  assert.ok(start >= 0, "launcher body must define the self-contained sanitizeLogText（修复前不存在 → 红）");
  const end = body.indexOf("\n}", start);
  assert.ok(end > start);
  const snippet = body.slice(start, end + 2);
  const moduleUrl = "data:text/javascript," + encodeURIComponent(snippet + "\nexport { sanitizeLogText };\n");
  const { sanitizeLogText } = (await import(moduleUrl)) as { sanitizeLogText(text: string, cap?: number): string };
  const secret = "spawn failed for user@example.test Bearer shorttok123 api_key=KEYVALUE999 " + "Z".repeat(40);
  const clean = sanitizeLogText(secret);
  assert.ok(!clean.includes("user@example.test"), "email must be redacted");
  assert.ok(!clean.includes("shorttok123"), "Bearer token must be redacted");
  assert.ok(!clean.includes("KEYVALUE999"), "secret param value must be redacted");
  assert.ok(!/Z{40}/.test(clean), "long secret-like run must be redacted");
  assert.match(clean, /REDACTED|<email>/);
  assert.ok(clean.length <= 201, `must be length-capped, got ${clean.length}`);
  // 先脱敏再限长：跨截断边界的长令牌绝不泄漏部分片段。
  const straddle = "x".repeat(190) + " Bearer " + "t".repeat(60);
  assert.ok(!sanitizeLogText(straddle).includes("t".repeat(20)));
  // 正常中文诊断不被误脱敏。
  assert.equal(sanitizeLogText("托管供应商配置加载失败"), "托管供应商配置加载失败");
});

test("DSH-2: every error-bearing stderr write in the launcher body is wrapped by sanitizeLogText (full-file sweep)", () => {
  const body = DSH_LAUNCHER_SOURCE;
  const writes = [...body.matchAll(/process\.stderr\.write\((.*)\);/g)].map((m) => m[1]!);
  assert.ok(writes.length >= 9, "expected the known stderr diagnostic sites");
  const errorWrites = writes.filter((w) => /\berr\b/.test(w));
  assert.equal(errorWrites.length, 6, "the six error-callback writes must all be present");
  for (const w of errorWrites) {
    assert.ok(w.includes("sanitizeLogText("), `unwrapped stderr error write: ${w}`);
  }
  // 纯固定文案/信号编号出口不含错误对象，保持原样（零误报）。
  assert.ok(writes.some((w) => w.includes("missing target executable argument")));
  assert.ok(writes.some((w) => w.includes("ephemeral cleanup budget exhausted")));
});

test("DSH-2: real launcher spawn-failure stderr is sanitized end-to-end (email/Bearer/secrets never leak)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-sanitize-"));
  try {
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await ensureLauncherFile(launcherPath);
    // 不存在的目标可执行文件（带路径分隔符 → 直接 spawn → ENOENT → child.on("error") 出口）；
    // 文件名注入邮箱/Bearer/密钥参数，验证整段诊断（含 targetCmd 本身）经脱敏漏斗。
    const secretTarget = join(dir, "missing user@example.test Bearer shorttok123 api_key=KEYVALUE999.exe");
    const child = spawn(process.execPath, [launcherPath, secretTarget], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderrText = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderrText += chunk; });
    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 1);
    assert.match(stderrText, /failed to spawn/, "the actionable diagnostic must survive sanitization");
    assert.doesNotMatch(stderrText, /user@example\.test/, "email must be redacted");
    assert.doesNotMatch(stderrText, /shorttok123/, "Bearer token must be redacted");
    assert.doesNotMatch(stderrText, /KEYVALUE999/, "secret param value must be redacted");
    assert.match(stderrText, /REDACTED|<email>/);
    for (const line of stderrText.split("\n").filter(Boolean)) {
      assert.ok(line.length <= 201, `sanitized stderr line must be length-capped, got ${line.length}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
