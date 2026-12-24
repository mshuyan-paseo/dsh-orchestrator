// ---------------------------------------------------------------------------
// 派单 J2（TASK-J2）BLOCKER-1 回归：真实 SDK env 合并链路
//
// 为什么需要这个文件：TASK-J 的 Layer A 测试全部经过 fake inner，只断言 provider
// 发出的 config.env；launcher E2E 直接给 launcher 注 env。两者都绕过了真实 SDK
// 的会话进程启动合并 `env: { ...launch.env, ...options.env }`
// （node_modules/@getpaseo/plugin/dist/server/acp-internal/connection.js，
// AcpRuntime.start 内 spawnProcess 调用点）。在 spread 合并语义下，会话级 env
// “删除键”不能移除连接级 wrappedEnv 的 DSH_ORCH_EPHEMERAL_PROBE="1"，只有显式
// 键值才能覆盖它——这正是 472 个测试没拦住 BLOCKER-1 的结构性盲区。
//
// 本文件用 真实 createManagedDshProvider + 真实 runAcpProvider SDK + 真实
// DSH_LAUNCHER_SOURCE launcher + 假 ACP agent + 隔离 DSH_HOME 固化该链路：
//   1. 持久化（有补丁）会话、未发 prompt、自然退出 → 必须保留（修复前失败）
//   2. 持久化会话、发过 prompt → 保留
//   3. 恢复会话（persist:true / persist:false 两种）→ 保留
//   4. 无补丁直连 fallback 持久化、无 prompt、自然退出 → 保留（修复前失败）
//   5. 临时会话（persist:false 且非恢复）→ 删除
//   6. 连接级 catalog 探测进程的 header-only 残留 → 删除
//   7. PROBE=1 进程内通过 session/load 出现的已有会话 → 保留（只删本进程
//      session/new 创建的会话，派单 J2 修复要求 3）
//   8. launcher 级混合流量：session/load(已有) + session/new(新建) → 只删新建
//   9. SDK 合并契约钉子：launch.env 注入会话子进程；显式键值覆盖（停止条件金丝雀）
//  10. 宿主在 config.env 里携带陈旧 PROBE/SESSION 标志的持久化 fallback → 保留
//
// 所有夹具都在系统临时目录的隔离 DSH_HOME 内，绝不触碰真实 ~/.dsh；
// workspace.json 只做字节级比对，从不读写锁。
// ---------------------------------------------------------------------------
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { ensureLauncherFile } from "../server/dsh-launcher.ts";

const NATIVE_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeffff0001";
const EXISTING_ID = "99999999-8888-7777-6666-555555555555";
const SURVIVOR_ID = "11111111-2222-3333-4444-555555555555";
const WORKSPACE_BYTES = Buffer.from('{"workspaces":[{"id":"ws-j2"}],"version":1}\n', "utf8");

/**
 * Minimal fake ACP agent. argv: <logPath> <nativeSessionId> <mode>.
 * Modes: exit-after-new | exit-after-prompt | exit-after-resume | stay.
 * “自然退出”模拟 dsh 在 session/new、prompt 或 resume 之后自行结束进程——
 * 这是 Windows 上唯一能让 launcher 退出清理真正执行的时机（SDK 主动关闭走
 * taskkill /T /F 强杀，launcher 来不及清理）。
 */
const FAKE_REGRESSION_AGENT_SCRIPT = `
import { appendFileSync } from "node:fs";
const [logPath, nativeId, mode] = process.argv.slice(2);
appendFileSync(logPath, "ENV:" + JSON.stringify({
  probe: process.env.DSH_ORCH_EPHEMERAL_PROBE ?? null,
  session: process.env.DSH_ORCH_EPHEMERAL_SESSION ?? null,
  dshHome: process.env.DSH_HOME ?? null,
  marker: process.env.REPRO_MARKER ?? null,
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
        sessionCapabilities: { close: {}, resume: {} },
      },
    } });
    return;
  }
  if (msg.method === "session/new") {
    // 只有会话级子进程会收到 session/new；连接级探测只做 initialize。
    appendFileSync(logPath, "SESSION-ENV:" + JSON.stringify({
      probe: process.env.DSH_ORCH_EPHEMERAL_PROBE ?? null,
      session: process.env.DSH_ORCH_EPHEMERAL_SESSION ?? null,
      marker: process.env.REPRO_MARKER ?? null,
    }) + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: nativeId } });
    if (mode === "exit-after-new") setTimeout(() => process.exit(0), 50);
    return;
  }
  if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (mode === "exit-after-resume") setTimeout(() => process.exit(0), 50);
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    if (mode === "exit-after-prompt") setTimeout(() => process.exit(0), 50);
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
}
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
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

interface RegressionFixture {
  dshHome: string;
  victimDir: string;
  survivorDir: string;
  projcacheJson: string;
  projcacheTmp: string;
  workspaceJsonPath: string;
}

async function makeFixture(root: string, id: string = NATIVE_ID): Promise<RegressionFixture> {
  const dshHome = join(root, ".dsh");
  const victimDir = join(dshHome, "sessions", "--j2-regress-slug--", id);
  await mkdir(victimDir, { recursive: true });
  await writeFile(join(victimDir, "session.v4.jsonl.zstd"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
  const survivorDir = join(dshHome, "sessions", "--j2-regress-slug--", SURVIVOR_ID);
  await mkdir(survivorDir, { recursive: true });
  await writeFile(join(survivorDir, "session.v4.jsonl.zstd"), "keep-me");
  const projcacheDir = join(dshHome, "storages", "session_projcache", "sessions");
  await mkdir(projcacheDir, { recursive: true });
  const projcacheJson = join(projcacheDir, `${id}.json`);
  const projcacheTmp = join(projcacheDir, `.${id}.tmp`);
  await writeFile(projcacheJson, '{"headerOnly":true}');
  await writeFile(projcacheTmp, '{"headerOnly":true}');
  const workspaceJsonPath = join(dshHome, "storages", "workspace.json");
  await writeFile(workspaceJsonPath, WORKSPACE_BYTES);
  return { dshHome, victimDir, survivorDir, projcacheJson, projcacheTmp, workspaceJsonPath };
}

async function assertFixtureIntact(fx: RegressionFixture): Promise<void> {
  assert.ok(existsSync(join(fx.victimDir, "session.v4.jsonl.zstd")), "victim transcript must survive");
  assert.ok(existsSync(fx.projcacheJson), "projcache json must survive");
  assert.ok(existsSync(fx.projcacheTmp), "projcache tmp must survive");
  assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")), "unrelated session must survive");
  assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_BYTES), 0, "workspace.json bytes must be identical");
}

async function waitForPathRemoved(target: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (existsSync(target)) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitForPathRemoved: still exists: ${target}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function assertFixtureCleaned(fx: RegressionFixture): Promise<void> {
  await waitForPathRemoved(fx.victimDir);
  await waitForPathRemoved(fx.projcacheJson);
  await waitForPathRemoved(fx.projcacheTmp);
  assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")), "unrelated session must survive");
  assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_BYTES), 0, "workspace.json bytes must be identical");
}

/** Controlled launch env: never merge the ambient process.env (it may carry a real DSH_HOME). */
function minimalEnv(dshHome: string): Record<string, string> {
  return {
    DSH_HOME: dshHome,
    PATH: process.env.PATH ?? "",
    PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    ComSpec: process.env.ComSpec ?? "C:\\Windows\\system32\\cmd.exe",
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
  };
}

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 15_000,
): Promise<ProviderEvent> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const match = events.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for event. Seen: ${events.map((e) => e.type).join(", ")}`);
}

const openInput = (
  cwd: string,
  options: {
    persist: boolean;
    persistence?: { version: number; data: { sessionId: string } };
    env?: Record<string, string>;
    requestId?: string;
    sessionId?: string;
  },
): ProviderInput => ({
  type: "session.open",
  requestId: options.requestId ?? "open-j2",
  sessionId: options.sessionId ?? "host-j2",
  history: "skip",
  ...(options.persistence ? { persistence: options.persistence } : {}),
  config: {
    cwd,
    env: options.env ?? {},
    mcpServers: {},
    settings: {},
    persist: options.persist,
  },
});

/**
 * Terminal inner event for a generation. The SDK emits `session.runtime_failed`
 * when the process dies with work pending or the session cannot reopen, and
 * `session.closed` (idle retirement) when a reopenable persisted session exits
 * cleanly (connection.js handleUnexpectedExit). Both arrive only AFTER the
 * launcher process exited, i.e. after any Layer B exit cleanup ran.
 */
const isTerminalFor = (event: ProviderEvent, sessionId: string): boolean =>
  (event.type === "session.runtime_failed" || event.type === "session.closed") && event.sessionId === sessionId;

const promptInput: ProviderInput = {
  type: "session.prompt",
  sessionId: "host-j2",
  prompt: {
    clientMessageId: "cm-j2",
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "hi" }] },
  },
};

/** Bounded rm retry for Windows transient locks; exhausted or non-retryable failures must fail the test. */
async function rmWithRetry(target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY") && attempt < 3) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      // 220-B (219-Z1-03 sweep): never swallow cleanup failures — a leftover fixture must turn the test red.
      throw err;
    }
  }
}

interface ManagedContext {
  dir: string;
  fx: RegressionFixture;
  logPath: string;
  proxy: LocalUpstreamProxy;
  conn: ProviderConnection;
  events: ProviderEvent[];
}

/**
 * Real managed-provider → real SDK runAcpProvider → real launcher → fake agent.
 * fallback=true closes the proxy first so openSetup takes the no-patch direct path.
 */
async function startManaged(options: { mode: string; fallback?: boolean; nativeId?: string }): Promise<ManagedContext> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-j2-regress-"));
  const fx = await makeFixture(dir);
  const logPath = join(dir, "agent.log");
  await writeFile(logPath, "", "utf8");
  const agentPath = join(dir, "fake-agent.mjs");
  await writeFile(agentPath, FAKE_REGRESSION_AGENT_SCRIPT, "utf8");
  const proxy = new LocalUpstreamProxy();
  if (options.fallback) {
    await proxy.close();
  } else {
    // Patched path: a real proxy + a user-profile patch overlay (no supplier store).
    await mkdir(join(fx.dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(fx.dshHome, "profiles", "acp", "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      tp1:\n        baseURL: http://127.0.0.1:9/v1\n",
      "utf8",
    );
  }
  const provider = createManagedDshProvider({ proxy, dshHome: fx.dshHome, patchDir: join(dir, "patches") });
  const conn = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
    launch: {
      command: process.execPath,
      args: [agentPath, logPath, options.nativeId ?? NATIVE_ID, options.mode],
      env: minimalEnv(fx.dshHome),
    },
  });
  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));
  return { dir, fx, logPath, proxy, conn, events };
}

async function teardownManaged(ctx: ManagedContext): Promise<void> {
  await ctx.conn.close().catch(() => undefined);
  await ctx.proxy.close().catch(() => undefined);
  await rmWithRetry(ctx.dir);
}

// ---------------------------------------------------------------------------
// 1. BLOCKER-1 核心回归：持久化（有补丁）+ 无 prompt + 自然退出 → 保留
//    修复前：PROBE=1 经 SDK 合并泄漏 → Layer B 误删 → 本用例失败。
// ---------------------------------------------------------------------------
test("J2 regression: patched persistent session, no prompt, natural exit → transcript + projcache preserved", { timeout: 30_000 }, async () => {
  const ctx = await startManaged({ mode: "exit-after-new" });
  try {
    await ctx.conn.send(openInput(ctx.dir, { persist: true }));
    await waitForEvent(ctx.events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
    await waitForEvent(ctx.events, (e) => isTerminalFor(e, "host-j2"));
    await assertFixtureIntact(ctx.fx);
  } finally {
    await teardownManaged(ctx);
  }
});

// ---------------------------------------------------------------------------
// 2. 持久化 + 发过 prompt → 保留（修复前靠双重保险，修复后靠显式 PROBE=0）
// ---------------------------------------------------------------------------
test("J2 regression: persistent session with a real prompt → preserved", { timeout: 30_000 }, async () => {
  const ctx = await startManaged({ mode: "exit-after-prompt" });
  try {
    await ctx.conn.send(openInput(ctx.dir, { persist: true }));
    await waitForEvent(ctx.events, (e) => e.type === "session.ready" && e.sessionId === "host-j2");
    await ctx.conn.send(promptInput);
    await waitForEvent(ctx.events, (e) => isTerminalFor(e, "host-j2"));
    await assertFixtureIntact(ctx.fx);
  } finally {
    await teardownManaged(ctx);
  }
});

// ---------------------------------------------------------------------------
// 3. 恢复会话 → 保留（即使 persist:false 也绝不视为临时）
// ---------------------------------------------------------------------------
test("J2 regression: resumed session (persist:true and persist:false) → preserved", { timeout: 60_000 }, async () => {
  for (const persist of [true, false] as const) {
    const ctx = await startManaged({ mode: "exit-after-resume" });
    try {
      await ctx.conn.send(
        openInput(ctx.dir, {
          persist,
          persistence: { version: 1, data: { sessionId: NATIVE_ID } },
        }),
      );
      await waitForEvent(ctx.events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
      await waitForEvent(ctx.events, (e) => isTerminalFor(e, "host-j2"));
      await assertFixtureIntact(ctx.fx);
    } finally {
      await teardownManaged(ctx);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. 无补丁直连 fallback + 持久化 + 无 prompt + 自然退出 → 保留
//    （evidence-L 复现案例 A 的固化；修复前失败）
// ---------------------------------------------------------------------------
test("J2 regression: no-patch direct fallback persistent session, no prompt, natural exit → preserved", { timeout: 30_000 }, async () => {
  const ctx = await startManaged({ mode: "exit-after-new", fallback: true });
  try {
    await ctx.conn.send(openInput(ctx.dir, { persist: true }));
    await waitForEvent(ctx.events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
    await waitForEvent(ctx.events, (e) => isTerminalFor(e, "host-j2"));
    await assertFixtureIntact(ctx.fx);
  } finally {
    await teardownManaged(ctx);
  }
});

// ---------------------------------------------------------------------------
// 5. 临时会话（persist:false 且非恢复）→ 删除（设计内清理必须继续工作）
// ---------------------------------------------------------------------------
test("J2 regression: ephemeral session (persist:false, not a resume) → transcript + projcache deleted", { timeout: 30_000 }, async () => {
  const ctx = await startManaged({ mode: "exit-after-new" });
  try {
    await ctx.conn.send(openInput(ctx.dir, { persist: false }));
    await waitForEvent(ctx.events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
    await waitForEvent(ctx.events, (e) => isTerminalFor(e, "host-j2"));
    await assertFixtureCleaned(ctx.fx);
  } finally {
    await teardownManaged(ctx);
  }
});

// ---------------------------------------------------------------------------
// 6. 连接级 catalog 探测：header-only 残留 → 删除（wrappedEnv PROBE=1 的设计内意图）
//    catalog 复用 connect 的 warm probe 进程，discover 发 session/new，
//    假 agent 随后自然退出 → launcher 清理本进程创建的会话。
// ---------------------------------------------------------------------------
test("J2 regression: connection-level catalog probe header-only residue → deleted", { timeout: 30_000 }, async () => {
  const ctx = await startManaged({ mode: "exit-after-new" });
  try {
    await ctx.conn.send({ type: "catalog", requestId: "cat-j2" });
    await waitForEvent(ctx.events, (e) => e.type === "catalog" && e.requestId === "cat-j2");
    await assertFixtureCleaned(ctx.fx);
  } finally {
    await teardownManaged(ctx);
  }
});

// ---------------------------------------------------------------------------
// 7. PROBE=1 的进程内通过 session/load 出现的已有会话 → 保留。
//    真实 SDK + 真实 launcher，launch.env 显式携带 PROBE=1（模拟连接级探测
//    环境），会话走 persistence → session/load → session/resume 改写。
//    清理只允许命中本进程 session/new 响应返回的 ID（派单 J2 要求 3）。
// ---------------------------------------------------------------------------
test("J2 regression: existing session surfaced via session/load inside a PROBE=1 process → preserved", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-j2-probe-load-"));
  const fx = await makeFixture(dir);
  const logPath = join(dir, "agent.log");
  await writeFile(logPath, "", "utf8");
  const agentPath = join(dir, "fake-agent.mjs");
  await writeFile(agentPath, FAKE_REGRESSION_AGENT_SCRIPT, "utf8");
  const launcherPath = join(dir, "dsh-launcher.mjs");
  await ensureLauncherFile(launcherPath);
  const provider = runAcpProvider({ id: "j2-probe-load", label: "J2 probe load", command: [process.execPath, agentPath] });
  let conn: ProviderConnection | null = null;
  try {
    conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: process.execPath,
        args: [launcherPath, process.execPath, agentPath, logPath, NATIVE_ID, "exit-after-resume"],
        env: { ...minimalEnv(fx.dshHome), DSH_ORCH_EPHEMERAL_PROBE: "1" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send(
      openInput(dir, { persist: true, persistence: { version: 1, data: { sessionId: NATIVE_ID } } }),
    );
    await waitForEvent(events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
    await waitForEvent(events, (e) => isTerminalFor(e, "host-j2"));
    await assertFixtureIntact(fx);
  } finally {
    await conn?.close().catch(() => undefined);
    await rmWithRetry(dir);
  }
});

// ---------------------------------------------------------------------------
// 8. launcher 级混合流量：PROBE=1 进程先 session/load 已有会话，再 session/new
//    新建会话 → 退出时只删新建的，已有会话与无关会话分毫不动。
// ---------------------------------------------------------------------------
test("J2 regression: PROBE=1 launcher with session/load(existing) + session/new(fresh) deletes ONLY the fresh session", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-j2-mixed-load-new-"));
  const fxFresh = await makeFixture(dir, NATIVE_ID);
  const fxExisting = await makeFixture(dir, EXISTING_ID);
  const logPath = join(dir, "agent.log");
  await writeFile(logPath, "", "utf8");
  const agentPath = join(dir, "fake-agent.mjs");
  await writeFile(agentPath, FAKE_REGRESSION_AGENT_SCRIPT, "utf8");
  const launcherPath = join(dir, "dsh-launcher.mjs");
  await ensureLauncherFile(launcherPath);
  // fullEnv 完全受控：避免宿主进程自身 DSH_HOME 的大小写变体混入。
  const child = spawn(process.execPath, [launcherPath, process.execPath, agentPath, logPath, NATIVE_ID, "stay"], {
    env: { ...minimalEnv(fxFresh.dshHome), DSH_ORCH_EPHEMERAL_PROBE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const responses = new Map<string, Record<string, unknown>>();
  let stdoutPending: Buffer = Buffer.alloc(0);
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
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const sendLine = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
  const waitForResponse = async (id: number, timeoutMs = 10_000): Promise<Record<string, unknown>> => {
    const key = `number:${id}`;
    const start = Date.now();
    while (!responses.has(key)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for response ${id}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    return responses.get(key)!;
  };
  try {
    sendLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await waitForResponse(1);
    // 已有会话经 session/load（launcher 改写为 session/resume）出现。
    sendLine({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: EXISTING_ID, cwd: dir, mcpServers: [] } });
    await waitForResponse(2);
    // 本进程真正新建的会话。
    sendLine({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: dir, mcpServers: [] } });
    const created = await waitForResponse(3);
    assert.equal((created.result as { sessionId: string }).sessionId, NATIVE_ID);
    // stdin 关闭 → 假 agent 自然退出 → launcher 退出清理。
    child.stdin.end();
    await exited;
    assert.equal(child.exitCode, 0, "cleanup must never change the exit code");
    await assertFixtureCleaned(fxFresh);
    await assertFixtureIntact(fxExisting);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await exited;
    }
    await rmWithRetry(dir);
  }
});

// ---------------------------------------------------------------------------
// 9. SDK 合并契约钉子（停止条件金丝雀）：
//    a) config.env 缺键 → launch.env 的 PROBE=1 注入会话子进程；
//    b) config.env 显式 PROBE=0 → 覆盖 launch.env。
//    若未来 SDK 改变合并语义，这两个用例会第一时间失败。
// ---------------------------------------------------------------------------
test("J2 regression: SDK session-spawn env merge contract — absent key inherits launch.env, explicit value overrides", { timeout: 30_000 }, async () => {
  const sessionEnvVariants: Record<string, string>[] = [{}, { DSH_ORCH_EPHEMERAL_PROBE: "0" }];
  for (const sessionEnv of sessionEnvVariants) {
    const dir = await mkdtemp(join(tmpdir(), "dsh-j2-merge-contract-"));
    const fx = await makeFixture(dir);
    const logPath = join(dir, "agent.log");
    await writeFile(logPath, "", "utf8");
    const agentPath = join(dir, "fake-agent.mjs");
    await writeFile(agentPath, FAKE_REGRESSION_AGENT_SCRIPT, "utf8");
    // 无 launcher：直接观察 SDK 合并后会话子进程拿到的 env。
    const provider = runAcpProvider({ id: "j2-merge", label: "J2 merge", command: [process.execPath, agentPath] });
    let conn: ProviderConnection | null = null;
    try {
      conn = await provider.connect({
        versions: [1],
        capabilities: ["prompt.message"],
        launch: {
          command: process.execPath,
          args: [agentPath, logPath, NATIVE_ID, "stay"],
          env: { ...minimalEnv(fx.dshHome), DSH_ORCH_EPHEMERAL_PROBE: "1", REPRO_MARKER: "from-launch" },
        },
      });
      const events: ProviderEvent[] = [];
      conn.onEvent((event) => events.push(event));
      await conn.send(openInput(dir, { persist: true, env: { ...sessionEnv } }));
      await waitForEvent(events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
      const lines = (await readFile(logPath, "utf8")).split("\n").filter(Boolean);
      const sessionLine = lines.find((l) => l.startsWith("SESSION-ENV:"));
      assert.ok(sessionLine, "session child must log its env on session/new");
      const seen = JSON.parse(sessionLine!.slice("SESSION-ENV:".length)) as { probe: string | null; marker: string | null };
      const expected = "DSH_ORCH_EPHEMERAL_PROBE" in sessionEnv ? "0" : "1";
      assert.equal(seen.probe, expected, `SDK merge must ${expected === "1" ? "inherit" : "override"} the launch-level probe flag`);
      assert.equal(seen.marker, "from-launch", "launch.env keys absent from config.env must reach the session child");
    } finally {
      await conn?.close().catch(() => undefined);
      await rmWithRetry(dir);
    }
  }
});

// ---------------------------------------------------------------------------
// 10. 宿主在 config.env 携带陈旧 PROBE/SESSION 标志（含混合大小写）的持久化
//     fallback 会话 → 单一入口剥离 + 显式覆盖后仍然保留（修复前失败）。
// ---------------------------------------------------------------------------
test("J2 regression: stale host-provided ephemeral flags in config.env never delete a persistent fallback session", { timeout: 30_000 }, async () => {
  const ctx = await startManaged({ mode: "exit-after-new", fallback: true });
  try {
    const staleEnv: Record<string, string> = {
      DSH_ORCH_EPHEMERAL_PROBE: "1",
      DSH_ORCH_EPHEMERAL_SESSION: "1",
      KEEP_ME: "1",
    };
    if (process.platform === "win32") staleEnv.Dsh_Orch_Ephemeral_Session = "1";
    await ctx.conn.send(openInput(ctx.dir, { persist: true, env: staleEnv }));
    await waitForEvent(ctx.events, (e) => e.type === "session.opened" && e.sessionId === "host-j2");
    await waitForEvent(ctx.events, (e) => isTerminalFor(e, "host-j2"));
    await assertFixtureIntact(ctx.fx);
  } finally {
    await teardownManaged(ctx);
  }
});
