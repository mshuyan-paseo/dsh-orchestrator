/**
 * R3 F5 回归（先红后绿）：
 *  条目 1（G1-1）会话 open 端到端时间预算加固：
 *   - 同 sessionId 重开等待上一代次 closeWaiters 必须有界超时（注入 closeWaiterTimeoutMs）；
 *   - openSetup 从派发前（路由/patch 激活前）到 ready 必须有端到端预算（DSH-04 起默认
 *     2×resolved startupTimeoutMs + 45s 有界 setup，覆盖 SDK 两阶段串行 initialize；测试可注入
 *     openSetupTimeoutMs）；超时走 cleanupOpenFailure + startAutoClose 诚实失败、释放资源，
 *     晚到 inner 终态按 I3 安全吞掉。
 *  条目 2（G1-2）open/close 生命周期结构化脱敏单行日志：
 *   - open 派发 / ready 成功 / open 失败 / 终态关闭各一条 `[dsh-orchestrator] session ...`；
 *   - 成功与常规周期 info、失败 warn；严禁密钥 / token / prompt 原文。
 *
 * 替身对齐真实 SDK 契约（@getpaseo/plugin 0.20.3 acp-internal/connection.js）：
 *   - send() 准入后立即返回（fire-and-forget），open 经 session.opened→session.ready 事件结算；
 *   - session.close 准入要求会话已登记（未登记同步抛 Unknown session），登记完成于 ready 前后；
 *   - open 失败时 SDK 先 runtime.close() 再 emit request.failed(openRequestId)。
 * 修复前：注入的小预算选项被忽略 → 挂死（waitFor 超时红）；生命周期日志缺失 → 断言红。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { patchRouteProfile } from "./helpers.ts";

const waitFor = async (predicate: () => boolean, timeoutMs = 1500, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};

const waitForFileRemoved = async (filePath: string, timeoutMs = 4000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await readFile(filePath, "utf8");
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitForFileRemoved: file still exists: ${filePath}`);
};

const makeManagedStore = async (dir: string, supplierId = "tp-ff"): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed Budget",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://ff.invalid/v1",
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: {},
      models: [
        {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoningEfforts: model.reasoningEfforts,
        },
      ],
    },
    apiKey: "sk-ff-test",
  });
  return store;
};

const openInput = (requestId: string, sessionId: string, cwd: string): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model: '["tp-ff","deepseek-v4.1-flash-1017"]',
    settings: {},
    persist: true,
  },
});

interface StrictFake {
  inner: ProviderConnection;
  sent: ProviderInput[];
  closeAttempts: Map<string, number>;
  registered: Set<string>;
  emit: (event: ProviderEvent) => void;
}

/** 真实 SDK 准入契约替身：session.close 未登记即同步抛 Unknown session；send  fire-and-forget。 */
const makeStrictFake = (): StrictFake => {
  const sent: ProviderInput[] = [];
  const closeAttempts = new Map<string, number>();
  const registered = new Set<string>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      if (input.type === "session.close") {
        closeAttempts.set(input.sessionId, (closeAttempts.get(input.sessionId) ?? 0) + 1);
        if (!registered.has(input.sessionId)) throw new Error(`Unknown session ${input.sessionId}`);
      }
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };
  return {
    inner,
    sent,
    closeAttempts,
    registered,
    emit: (event) => {
      for (const l of listeners) l(event);
    },
  };
};

const connectManaged = async (
  provider: ReturnType<typeof createManagedDshProvider>,
): Promise<ProviderConnection> =>
  provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure"],
  });

test(
  "reopen waits for previous generation close with a bounded timeout: honest failure, no dispatch, no waiter leak",
  { timeout: 15_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-open-budget-waiter-"));
    const proxy = new LocalUpstreamProxy();
    const activePatchFiles = new Set<string>();
    try {
      const store = await makeManagedStore(dir);
      const fake = makeStrictFake();
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        // 注入小预算：上一代次 close 确认永不到达时必须在 ~80ms 内诚实失败。
        closeWaiterTimeoutMs: 80,
        createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      // S1 打开并 ready，随后宿主 close：上一代次进入 awaitingClose，但 fake 永不 emit session.closed。
      await conn.send(openInput("open-s1", "sess-w", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-s1"));
      fake.registered.add("sess-w");
      fake.emit({ type: "session.opened", requestId: "open-s1", sessionId: "sess-w", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-s1", sessionId: "sess-w" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-s1"));
      await conn.send({ type: "session.close", requestId: "close-s1", sessionId: "sess-w" });
      await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-w"));

      // S2 同 id 重开：必须等待上一代次 close 确认；注入超时后在预算内诚实失败。
      const startedAt = Date.now();
      const s2Promise = conn.send(openInput("open-s2", "sess-w", dir));
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-s2"));
      await s2Promise;
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 1500, `reopen must fail within the injected close-waiter budget, took ${elapsed}ms`);
      const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-s2");
      assert.ok(failed && failed.type === "request.failed");
      assert.match(failed.error.message, /超时/);
      assert.match(failed.error.message, /上一代次/);
      assert.match(failed.error.message, /sess-w/);
      // 未向下层派发 S2 的 open；S2 未占用 patch 资源（S1 的仍保留）。
      assert.equal(fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-s2"), false);
      assert.equal(activePatchFiles.size, 1);

      // 上一代次迟到的 session.closed 到达：不得二次结算 S2（waiter 已在超时时移除）。
      fake.emit({ type: "session.closed", sessionId: "sess-w" });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(received.filter((e) => e.type === "request.failed" && e.requestId === "open-s2").length, 1);

      // 关闭确认后同 id 可立即重开并 ready（无卡死 waiter / 无残留 awaitingClose）。
      await conn.send(openInput("open-s3", "sess-w", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-s3"));
      fake.emit({ type: "session.ready", requestId: "open-s3", sessionId: "sess-w" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-s3"));

      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "open has an end-to-end budget: unresponsive inner fails within budget, releases routes/patch, auto-closes, and swallows late terminals (I3)",
  { timeout: 15_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-open-budget-e2e-"));
    const proxy = new LocalUpstreamProxy();
    const activePatchFiles = new Set<string>();
    try {
      const store = await makeManagedStore(dir);
      const fake = makeStrictFake();
      // 预启动代理：把服务器 listen 延迟移出 open 预算窗口。注入预算需容纳 setup（代理/补丁 fs 写入）
      // 在并行高负载下的耗时，故取 3000ms（仍远小于生产 60s），精确复现“派发后 inner 对 session/new
      // 永不响应”的挂死场景：修复前无预算 → 永久挂起；修复后在预算内诚实失败。
      await proxy.ensureStarted();
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        // 注入小预算：inner 对 session/new 永不响应（alive-but-unresponsive）。
        openSetupTimeoutMs: 3000,
        createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      const startedAt = Date.now();
      await conn.send(openInput("open-budget", "sess-b", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-budget"), 8000);
      const dispatched = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-budget");
      assert.ok(dispatched && dispatched.type === "session.open");
      const patchPath = dispatched.config.env.DSH_ORCH_PATCH_FILE!;
      assert.ok(patchPath);
      const patchJson = JSON.parse(await readFile(patchPath, "utf8")) as Array<{ config?: { providers?: Record<string, { baseURL?: string }> } }>;
      const routeUrl = patchRouteProfile(patchJson, "tp-ff")?.baseURL ?? "";
      assert.ok(routeUrl);

      // 永不 emit opened/ready：预算耗尽后必须诚实失败。
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-budget"), 8000);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 8000, `open must fail within the injected end-to-end budget, took ${elapsed}ms`);
      const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-budget");
      assert.ok(failed && failed.type === "request.failed");
      assert.match(failed.error.message, /超时/);
      assert.match(failed.error.message, /sess-b/);

      // 资源释放：patch 文件删除、activePatchFiles 清空、proxy 路由注销（404）。
      await waitForFileRemoved(patchPath);
      assert.equal(activePatchFiles.size, 0);
      const routeRes = await fetch(`${routeUrl}/chat/completions`, { method: "POST", body: "{}" });
      assert.equal(routeRes.status, 404);
      await routeRes.text();

      // 触发 auto-close：会话未登记 → Unknown session → waitReady（不消耗重试）。
      await waitFor(() => (fake.closeAttempts.get("sess-b") ?? 0) >= 1);

      // 晚到的 inner 终态必须被 I3 吞掉：不得外发 opened/ready/completed，不得二次结算 open。
      fake.registered.add("sess-b");
      fake.emit({ type: "session.opened", requestId: "open-budget", sessionId: "sess-b", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-budget", sessionId: "sess-b" });
      fake.emit({ type: "request.completed", requestId: "open-budget" });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(received.some((e) => e.type === "session.opened" && e.requestId === "open-budget"), false);
      assert.equal(received.some((e) => e.type === "session.ready" && e.requestId === "open-budget"), false);
      assert.equal(received.some((e) => e.type === "request.completed" && e.requestId === "open-budget"), false);
      assert.equal(received.filter((e) => e.type === "request.failed" && e.requestId === "open-budget").length, 1);
      // 晚到 ready 重新派发 auto-close（此时已登记，准入通过）。
      await waitFor(() => (fake.closeAttempts.get("sess-b") ?? 0) >= 2);

      // inner 确认关闭：吞掉 closed 事件（suppress），唤醒重开 waiter。
      fake.emit({ type: "session.closed", sessionId: "sess-b" });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(received.some((e) => e.type === "session.closed" && e.sessionId === "sess-b"), false);

      // 同 id 立即可重开并 ready。
      await conn.send(openInput("open-b2", "sess-b", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-b2"));
      fake.emit({ type: "session.ready", requestId: "open-b2", sessionId: "sess-b" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-b2"));

      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "open budget covers the pre-dispatch phase: a hung proxy startup fails within budget without dispatching or auto-closing",
  { timeout: 15_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-open-budget-predispatch-"));
    const activePatchFiles = new Set<string>();
    class HungProxy extends LocalUpstreamProxy {
      override ensureStarted(): Promise<{ port: number; baseUrl: string }> {
        return new Promise<{ port: number; baseUrl: string }>(() => undefined);
      }
    }
    const proxy = new HungProxy();
    try {
      const store = await makeManagedStore(dir);
      const fake = makeStrictFake();
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        openSetupTimeoutMs: 80,
        createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      const startedAt = Date.now();
      await conn.send(openInput("open-hung", "sess-h", dir));
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-hung"));
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 1500, `pre-dispatch hang must fail within budget, took ${elapsed}ms`);
      const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-hung");
      assert.ok(failed && failed.type === "request.failed");
      assert.match(failed.error.message, /超时/);
      // 未派发 open，也未 auto-close（下层从未收到该会话）。
      assert.equal(fake.sent.length, 0);
      assert.equal(fake.closeAttempts.size, 0);
      assert.equal(activePatchFiles.size, 0);
      const leftover = await readdir(join(dir, "patches")).catch(() => [] as string[]);
      assert.equal(leftover.filter((f) => f.endsWith(".yml")).length, 0);

      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "DSH-04: default open budget covers SDK's two serial initialize phases when each is near its single-phase budget and their sum exceeds the old 60s-equivalent budget",
  { timeout: 15_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-open-budget-two-phase-"));
    const proxy = new LocalUpstreamProxy();
    const activePatchFiles = new Set<string>();
    try {
      const mod = await import("../server/managed-provider.ts");
      const startupTimeoutMs = 300;
      const phaseMs = 200; // each phase < 300ms; phase1 + phase2 > old default open budget (300ms)
      await proxy.ensureStarted();
      const store = await makeManagedStore(dir);
      const fake = makeStrictFake();
      let connectCalls = 0;
      const originalSend = fake.inner.send.bind(fake.inner);
      // Faithful two-stage shape: base connect does the SDK probe initialize (phase 1), then the
      // real session.open discards the probe and does another initialize before ready (phase 2).
      fake.inner.send = async (input: ProviderInput) => {
        await originalSend(input);
        if (input.type === "session.open") {
          await new Promise((resolve) => setTimeout(resolve, phaseMs));
          fake.registered.add(input.sessionId);
          fake.emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId, capabilities: ["prompt.message"], restoration: "core", cwd: dir });
          fake.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        }
      };
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        startupTimeoutMs,
        // Deliberately no openSetupTimeoutMs: production default must scale to two serial phases.
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: async () => {
            connectCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, phaseMs));
            return fake.inner;
          },
        }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      const startedAt = Date.now();
      await conn.send(openInput("open-two-phase", "sess-two-phase", dir));
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-two-phase"), 5000);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed > startupTimeoutMs, `test must exceed the old single-phase default (took ${elapsed}ms)`);
      assert.equal(received.filter((e) => e.type === "session.ready" && e.requestId === "open-two-phase").length, 1);
      assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "open-two-phase"), false);
      assert.equal(connectCalls, 1, "shared base connect runs once for the open");
      // Production: 2 serial SDK initialize budgets + bounded setup allowance (close-wait/proxy/patch).
      const constant = (mod as unknown as { MANAGED_DSH_OPEN_SETUP_TIMEOUT_MS?: number }).MANAGED_DSH_OPEN_SETUP_TIMEOUT_MS;
      assert.equal(typeof constant, "number", "production open setup budget must be exported for lock-step documentation/tests");
      assert.ok(
        (constant as number) >= 2 * mod.MANAGED_DSH_STARTUP_TIMEOUT_MS + mod.CLOSE_WAITER_TIMEOUT_MS,
        `open budget ${String(constant)} must cover two serial ${mod.MANAGED_DSH_STARTUP_TIMEOUT_MS}ms initialize phases plus bounded close-wait/setup`,
      );
      assert.equal(mod.MANAGED_DSH_STARTUP_TIMEOUT_MS, 60_000, "single SDK initialize budget stays 60s");
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "session lifecycle emits structured redacted single-line logs for open dispatch, ready, failure and close",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-open-budget-logs-"));
    const proxy = new LocalUpstreamProxy();
    const activePatchFiles = new Set<string>();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    const origInfo = console.info;
    const origWarn = console.warn;
    console.info = (...args: unknown[]) => { infoLines.push(args.map((a) => String(a)).join(" ")); };
    console.warn = (...args: unknown[]) => { warnLines.push(args.map((a) => String(a)).join(" ")); };
    try {
      const store = await makeManagedStore(dir);
      const fake = makeStrictFake();
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      // 成功 open + prompt + 正常 close。
      await conn.send(openInput("open-log", "sess-log", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-log"));
      fake.registered.add("sess-log");
      fake.emit({ type: "session.opened", requestId: "open-log", sessionId: "sess-log", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-log", sessionId: "sess-log" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-log"));
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-log",
        prompt: { clientMessageId: "cm-log", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "SECRET-PROMPT-TEXT-DO-NOT-LOG" }] } },
      });
      await conn.send({ type: "session.close", requestId: "close-log", sessionId: "sess-log" });
      fake.emit({ type: "session.closed", sessionId: "sess-log" });
      await waitFor(() => received.some((e) => e.type === "session.closed" && e.sessionId === "sess-log"));

      const all = () => [...infoLines, ...warnLines];
      const started = infoLines.find((l) => l.includes("[dsh-orchestrator] session open started") && l.includes("sessionId=sess-log"));
      assert.ok(started, "expected an open-dispatch info log");
      assert.match(started!, /supplier=tp-ff/);
      assert.match(started!, /model=/);
      const ready = infoLines.find((l) => l.includes("[dsh-orchestrator] session open ready") && l.includes("sessionId=sess-log"));
      assert.ok(ready, "expected a ready-success info log");
      assert.match(ready!, /elapsedMs=\d+/);
      const closed = infoLines.find((l) => l.includes("[dsh-orchestrator] session closed") && l.includes("sessionId=sess-log"));
      assert.ok(closed, "expected a terminal-close info log");
      assert.match(closed!, /elapsedMs=\d+/);

      // 失败路径（超时）：warn + elapsedMs + 原因摘要。
      const fake2 = makeStrictFake();
      const provider2 = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches2"),
        launcherPath: join(dir, "unused-launcher2.mjs"),
        activePatchFiles,
        openSetupTimeoutMs: 60,
        createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake2.inner }),
      });
      const conn2 = await connectManaged(provider2);
      const received2: ProviderEvent[] = [];
      conn2.onEvent((event) => received2.push(event));
      await conn2.send(openInput("open-t", "sess-t", dir));
      await waitFor(() => received2.some((e) => e.type === "request.failed" && e.requestId === "open-t"));
      const failedLog = warnLines.find((l) => l.includes("[dsh-orchestrator] session open failed") && l.includes("sessionId=sess-t"));
      assert.ok(failedLog, "expected an open-failure warn log");
      assert.match(failedLog!, /elapsedMs=\d+/);
      assert.match(failedLog!, /reason=/);
      await conn2.close();

      // 脱敏：failManagedOpen 的 cause 文本携带密钥与 Bearer token，日志必须 redact。
      class KeyLeakProxy extends LocalUpstreamProxy {
        override ensureStarted(): Promise<{ port: number; baseUrl: string }> {
          return Promise.reject(new Error("upstream auth failed sk-ff-test Bearer abc123token"));
        }
      }
      const leakProxy = new KeyLeakProxy();
      try {
        const fake3 = makeStrictFake();
        const provider3 = createManagedDshProvider({
          proxy: leakProxy,
          supplierStore: store,
          patchDir: join(dir, "patches3"),
          launcherPath: join(dir, "unused-launcher3.mjs"),
          activePatchFiles,
          createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake3.inner }),
        });
        const conn3 = await connectManaged(provider3);
        const received3: ProviderEvent[] = [];
        conn3.onEvent((event) => received3.push(event));
        await conn3.send(openInput("open-leak", "sess-leak", dir));
        await waitFor(() => received3.some((e) => e.type === "request.failed" && e.requestId === "open-leak"));
        const leakLog = warnLines.find((l) => l.includes("[dsh-orchestrator] session open failed") && l.includes("sessionId=sess-leak"));
        assert.ok(leakLog, "expected a failManagedOpen warn log");
        assert.match(leakLog!, /本地上游代理启动失败/);
        assert.match(leakLog!, /\[REDACTED\]/);
        await conn3.close();
      } finally {
        await leakProxy.close().catch(() => undefined);
      }

      // 全局脱敏断言：任何日志行不得含供应商密钥、Bearer token 原文或 prompt 原文；且均为单行。
      for (const line of all()) {
        assert.equal(line.includes("sk-ff-test"), false, `log leaked supplier api key: ${line}`);
        assert.equal(line.includes("abc123token"), false, `log leaked bearer token: ${line}`);
        assert.equal(line.includes("SECRET-PROMPT-TEXT-DO-NOT-LOG"), false, `log leaked prompt text: ${line}`);
        assert.equal(/[\r\n]/.test(line), false, `log must be single-line: ${line}`);
      }

      await conn.close();
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
