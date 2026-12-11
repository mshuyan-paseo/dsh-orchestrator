/**
 * fix-r4 F3 评审意见处理（发现 3，C3/C4，基线既有缺陷）：
 * 端到端预算在"已派发、尚未收到 session.opened"时到点结算（deferEphemeralCleanup=true）后，
 * 晚到的 session.opened 必须仍把原生会话 id 记入该代次记录，使其 Layer A 清理经已有统一收尾路径
 * （confirmGenerationClosed / close() 扫尾）被调度；不向宿主发任何新事件。
 *
 * 修复前：晚到 opened 命中 phase!=="opening" 早退分支被吞，ephemeralNativeSessionId 一直为空，
 * scheduleEphemeralSessionCleanup 空转，ephemeral 原生残留在 close() 后仍留在磁盘。
 *
 * 确定性：预算到期由注入小预算 + waitFor 观测 failed 事件确定；晚到 opened 在观测到预算结算后手动 emit；
 * close() 后轮询残留是否被删。不以 sleep 赌时序。替身贴合 SDK 契约（session.close 未登记抛 Unknown session）。
 */
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const waitFor = async (predicate: () => boolean, timeoutMs = 6000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};
const exists = async (p: string): Promise<boolean> => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};
const waitRemoved = async (paths: string[], timeoutMs = 6000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const stillThere = await Promise.all(paths.map((p) => exists(p)));
    if (!stillThere.some(Boolean)) return;
    if (Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 10));
  }
};

const makeManagedStore = async (dir: string): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, "tp-ff-providers.json"),
    secretsFilePath: join(dir, "tp-ff-secrets.json"),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: "tp-ff",
      displayName: "Managed LateOpened",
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

const ephemeralOpen = (requestId: string, sessionId: string, cwd: string): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: { cwd, env: {}, mcpServers: {}, model: '["tp-ff","deepseek-v4.1-flash-1017"]', settings: {}, persist: false },
});

const makeInner = (closeBehavior: "unknown-session" | "generic" | "ok") => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const registered = new Set<string>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      if (input.type === "session.close") {
        if (closeBehavior === "generic") throw new Error("transport broken (simulated)");
        if (closeBehavior === "unknown-session" && !registered.has(input.sessionId)) {
          throw new Error(`Unknown session ${input.sessionId}`);
        }
      }
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };
  return { inner, sent, registered, emit: (event: ProviderEvent) => { for (const l of listeners) l(event); } };
};

const setupNativeArtifacts = async (dshHome: string, uuid: string) => {
  const transcript = join(dshHome, "sessions", "proj-slug", uuid);
  const projcache = join(dshHome, "storages", "session_projcache", "sessions", `${uuid}.json`);
  await mkdir(transcript, { recursive: true });
  await mkdir(dirname(projcache), { recursive: true });
  await writeFile(join(transcript, "session.v4.jsonl.zstd"), "dummy-header");
  await writeFile(projcache, "{}");
  return { transcript, projcache };
};

const failedCount = (events: ProviderEvent[], requestId: string): number =>
  events.filter((e) => e.type === "request.failed" && e.requestId === requestId).length;

/** 预算在已派发、未 opened 时到点；返回夹具与 conn。closeBehavior 决定 auto-close 走向。 */
async function setupBudgetBeforeOpened(closeBehavior: "unknown-session" | "generic" | "ok") {
  const dir = await mkdtemp(join(tmpdir(), "dsh-late-opened-"));
  const dshHome = join(dir, "dshhome");
  const uuid = randomUUID();
  const { transcript, projcache } = await setupNativeArtifacts(dshHome, uuid);
  const proxy = new LocalUpstreamProxy();
  await proxy.ensureStarted();
  const store = await makeManagedStore(dir);
  const fake = makeInner(closeBehavior);
  const provider = createManagedDshProvider({
    proxy,
    supplierStore: store,
    dshHome,
    patchDir: join(dir, "patches"),
    launcherPath: join(dir, "unused-launcher.mjs"),
    activePatchFiles: new Set<string>(),
    openSetupTimeoutMs: 300,
    createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
  });
  const conn = await provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure"],
  });
  const events: ProviderEvent[] = [];
  conn.onEvent((e) => events.push(e));
  await conn.send(ephemeralOpen("open-late", "sess-late", dir));
  await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-late"));
  // 永不先 emit opened：预算在已派发后到点（deferEphemeralCleanup=true）→ startAutoClose。
  await waitFor(() => failedCount(events, "open-late") >= 1);
  return { dir, dshHome, uuid, transcript, projcache, proxy, conn, fake, events };
}

const lateOpened = (s: ReturnType<typeof makeInner>, dir: string, uuid: string): ProviderEvent => ({
  type: "session.opened",
  requestId: "open-late",
  sessionId: "sess-late",
  capabilities: ["prompt.message"],
  restoration: "core",
  cwd: dir,
  persistence: { version: 1, data: { sessionId: uuid } },
});

test(
  "late session.opened after budget settlement (auto-close awaiting) records native id; close() sweeps residue, no new host event",
  { timeout: 20_000 },
  async () => {
    const s = await setupBudgetBeforeOpened("unknown-session");
    try {
      assert.equal(failedCount(s.events, "open-late"), 1);
      const hostEventsBefore = s.events.length;
      // 预算已结算、auto-close 处于 waitReady（未登记）；晚到 opened 携带原生 id。
      s.fake.emit(lateOpened(s.fake, s.dir, s.uuid));
      // 不向宿主发任何新事件（opened 不外发）。
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(s.events.length, hostEventsBefore, "late opened must not forward any host event");
      assert.equal(await exists(s.transcript), true, "residue remains before close (deferred)");
      await s.conn.close();
      await waitRemoved([s.transcript, s.projcache]);
      assert.equal(await exists(s.transcript), false, "close() must sweep residue via late-opened native id");
      assert.equal(await exists(s.projcache), false, "close() must sweep projcache via late-opened native id");
      assert.equal(failedCount(s.events, "open-late"), 1);
    } finally {
      await s.conn.close().catch(() => undefined);
      await s.proxy.close().catch(() => undefined);
      await rm(s.dir, { recursive: true, force: true });
    }
  },
);

test(
  "late session.opened after the record was retired to pendingTerminalCleanups still records native id; close() sweeps residue",
  { timeout: 20_000 },
  async () => {
    const s = await setupBudgetBeforeOpened("ok");
    try {
      // auto-close 已派发 close（ok 行为记录到 sent）；以通用错误使其 retire 到 pendingTerminalCleanups。
      await waitFor(() => s.fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-late"));
      const autoClose = s.fake.sent.find((i) => i.type === "session.close" && i.sessionId === "sess-late");
      assert.ok(autoClose && autoClose.type === "session.close");
      s.fake.emit({ type: "request.failed", requestId: autoClose.requestId, error: { message: "transport broken (simulated)" } });
      await new Promise((r) => setTimeout(r, 60));
      const hostEventsBefore = s.events.length;
      // 记录已 retire（不在 sessionsById/awaitingCloseById）；晚到 opened 仍须记入原生 id。
      s.fake.emit(lateOpened(s.fake, s.dir, s.uuid));
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(s.events.length, hostEventsBefore, "late opened must not forward any host event");
      await s.conn.close();
      await waitRemoved([s.transcript, s.projcache]);
      assert.equal(await exists(s.transcript), false, "close() must sweep residue for retired record via late-opened native id");
      assert.equal(await exists(s.projcache), false, "close() must sweep projcache for retired record via late-opened native id");
      assert.equal(failedCount(s.events, "open-late"), 1);
    } finally {
      await s.conn.close().catch(() => undefined);
      await s.proxy.close().catch(() => undefined);
      await rm(s.dir, { recursive: true, force: true });
    }
  },
);