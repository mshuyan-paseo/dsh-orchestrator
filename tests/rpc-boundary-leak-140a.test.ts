// 派单 140-A（DSH-F1/F2）：RPC/工具边界的主目录路径泄漏契约测试。
// 红基线：未修复代码上，下列注入会把私有路径标记原样带出 RPC reject / 成功返回展示文本 /
// 工具返回；修复后全部断言转绿。结构性「新增 RPC 必须走包装」断言随修复一并加入。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createServerContribution } from "../index.server.ts";
import { RPC_BOUNDARY_MARKER, isCancellationError, sanitizeDisplayText, sanitizeRpcError } from "../server/rpc-boundary.ts";
import { redactHomePath, sanitizeLogText } from "../server/log-sanitize.ts";
import { QUOTA_RESET_POLICY, StateStore } from "../server/state-store.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import * as contracts from "../shared/contracts.ts";
import { DEFAULT_SETTINGS, type OrchestratorSettingsValues } from "../shared/settings.ts";
import type { ManagedSupplierConfig } from "../shared/suppliers.ts";
import { FakePaseo, toolContext } from "./helpers.ts";

const PROBE_USER = "leakprobe140a";
const WIN_MARKER_PATH = `C:\\Users\\${PROBE_USER}\\.paseo\\plugin-data\\dsh-orchestrator\\state.json`;
const REAL_HOME_PATH = join(homedir(), ".paseo", "plugin-data", "dsh-orchestrator", "state.json");

const fsMarkerError = (path: string = WIN_MARKER_PATH): Error =>
  Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });

/** 私有路径标记不得出现在任何对外文本；错误码等可读诊断信息必须保留。 */
function assertNoPrivatePath(text: string, label: string): void {
  assert.ok(!text.includes(PROBE_USER), `${label}: 探针用户名泄漏 -> ${text}`);
  assert.ok(!text.includes(homedir()), `${label}: 真实主目录泄漏 -> ${text}`);
}

const noopAclCleanupScheduler = () => ({
  schedule: () => undefined,
  runNow: async () => ({ removed: 0, skipped: 0, probeOk: true }),
  dispose: () => undefined,
});

type Handler = (...args: any[]) => any;

function fakeServer() {
  let settingsState:
    | { status: "ready"; revision: string; values: OrchestratorSettingsValues }
    | { status: "invalid"; revision: string; error: string } = {
    status: "ready",
    revision: "1",
    values: { ...DEFAULT_SETTINGS },
  };
  let readThrow: Error | null = null;
  const hooks = new Map<string, Handler>();
  const rpcs = new Map<string, Handler>();
  const subscriptions = new Map<string, Handler>();
  const server = {
    registerSettings: () => ({
      read: async () => {
        if (readThrow) throw readThrow;
        return settingsState;
      },
      subscribe: () => () => undefined,
    }),
    addHook: (name: string, handler: Handler) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle: (contract: { name: string; event?: unknown }, handler: Handler) => {
      if (contract.event) subscriptions.set(contract.name, handler);
      else rpcs.set(contract.name, handler);
    },
    registerProvider: () => undefined,
    registerUsageSource: () => undefined,
    notifications: { send: async () => ({ status: "sent", notificationId: "n-1" }) },
  } as unknown as PluginServerContext;
  return {
    server,
    hooks,
    rpcs,
    subscriptions,
    setInvalid(error: string) {
      settingsState = { status: "invalid", revision: String(Date.now()), error };
    },
    setReadThrow(error: Error | null) {
      readThrow = error;
    },
  };
}

const makeSupplier = (id: string, baseURL: string): ManagedSupplierConfig => ({
  id,
  displayName: id,
  enabled: true,
  api: "openai-completions" as const,
  baseURL,
  compatPreset: "qwen_compat" as const,
  compat: {},
  headers: {},
  // 派单 141：新任务的调度夹具必须是实时目录中的 DeepSeek，才能走到 spawn 失败/超时出口。
  models: [{ id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash", contextWindow: 1_000_000, maxTokens: 384_000, input: ["text"], reasoningEfforts: { low: "low", high: "high", max: "max" } }],
});

const daemonStub = () => ({ switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} });

interface FixtureOptions {
  stateStore?: StateStore;
  supplierStore?: SupplierStore;
  dshHome?: string;
}

function makeFixture(options: FixtureOptions = {}) {
  const fake = fakeServer();
  const paseo = new FakePaseo();
  // 隔离硬约束：未注入的 store 一律落临时目录，绝不读写真实 ~/.paseo 生产数据。
  const isolatedDir = mkdtempSync(join(tmpdir(), "dsh-140a-fixture-"));
  const stateStore = options.stateStore ?? new StateStore(join(isolatedDir, "state.json"));
  const supplierStore = options.supplierStore ?? new SupplierStore({
    providersFilePath: join(isolatedDir, "providers.json"),
    secretsFilePath: join(isolatedDir, "secrets.json"),
  });
  const dispose = createServerContribution({
    createDaemonClient: daemonStub as never,
    supplierStore,
    stateStore,
    dshHome: options.dshHome ?? isolatedDir,
    recoveryDelaysMs: [60_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  let cleaned = false;
  const cleanup = async () => {
    if (!cleaned) {
      cleaned = true;
      await dispose();
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  };
  return { fake, paseo, api: paseo.asApi(), cleanup };
}

async function tempRoot(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-140a-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

const emptyStateJson = () => JSON.stringify({ version: 1, quotaResetPolicy: QUOTA_RESET_POLICY.id, breakers: {}, jobs: {} });

async function seededSupplierStore(dir: string): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  return store;
}

/** 打开 open.before 钩子取回真实注册的工具集合。 */
async function attachedTools(fake: ReturnType<typeof fakeServer>, api: unknown) {
  const hook = fake.hooks.get("agent.open.before")!;
  const request = {
    agentId: "parent-1",
    workspaceId: null,
    provider: "claude",
    cwd: process.cwd(),
    reason: "create",
    purpose: "interactive",
    title: "Parent",
    background: false,
    labels: {},
    metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    tools: [],
    env: {},
    mcpServers: {},
  };
  const result = (await hook({ request }, { paseo: api })) as { tools: Array<{ name: string; execute: Handler }> };
  return result.tools;
}

test("DSH-F1 resetState：重建状态 fs 错误的 home 路径不得进入 RPC reject 文本", async (t) => {
  const dir = await tempRoot(t);
  const statePath = join(dir, "state.json");
  await writeFile(statePath, emptyStateJson(), "utf8");
  const stateStore = new StateStore(statePath, {
    writeFile: async () => {
      throw fsMarkerError();
    },
    retryDelaysMs: [1, 1, 1],
  });
  const { fake, api, cleanup } = makeFixture({ stateStore });
  t.after(cleanup);
  const handler = fake.rpcs.get(contracts.resetState.name)!;
  await assert.rejects(
    handler({}, { paseo: api }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assertNoPrivatePath(message, "resetState");
      assert.match(message, /EACCES/, "错误码须保留可读");
      return true;
    },
  );
});

test("DSH-F1 clearBreaker：清除熔断 fs 错误的 home 路径不得进入 RPC reject 文本", async (t) => {
  const dir = await tempRoot(t);
  const statePath = join(dir, "state.json");
  const seed = new StateStore(statePath);
  await seed.load();
  seed.recordFailure({ modelId: '["tp","qwen4-max"]', supplier: "tp", modelName: "qwen4-max" }, "quota_exhausted", "seed quota exhausted");
  await seed.save();
  await seed.dispose();
  const stateStore = new StateStore(statePath, {
    writeFile: async () => {
      throw fsMarkerError(REAL_HOME_PATH);
    },
    retryDelaysMs: [1, 1, 1],
  });
  const { fake, api, cleanup } = makeFixture({ stateStore });
  t.after(cleanup);
  const handler = fake.rpcs.get(contracts.clearBreaker.name)!;
  await assert.rejects(
    handler({}, { paseo: api }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assertNoPrivatePath(message, "clearBreaker");
      assert.match(message, /EACCES/, "错误码须保留可读");
      return true;
    },
  );
});

// 供应商族 RPC：方法级 fs 错误注入，逐个断言 reject 文本已脱敏。
const supplierRpcInjections: Array<{ name: string; input: unknown; patch: (store: SupplierStore) => void }> = [
  { name: contracts.getSupplierRegistry.name, input: {}, patch: (s) => { s.getRegistryState = () => { throw fsMarkerError(); }; } },
  {
    name: contracts.upsertSupplier.name,
    input: { supplier: makeSupplier("tp-x", "http://127.0.0.1:1/v1"), apiKey: "sk-test-140a" },
    patch: (s) => { s.upsertSupplier = async () => { throw fsMarkerError(); }; },
  },
  { name: contracts.deleteSupplier.name, input: { supplierId: "tp-x" }, patch: (s) => { s.deleteSupplier = async () => { throw fsMarkerError(); }; } },
  { name: contracts.toggleSupplier.name, input: { supplierId: "tp-x", enabled: false }, patch: (s) => { s.toggleSupplier = async () => { throw fsMarkerError(); }; } },
  { name: contracts.reorderSupplier.name, input: { supplierId: "tp-x", direction: "up" }, patch: (s) => { s.reorderSupplier = async () => { throw fsMarkerError(); }; } },
  {
    name: contracts.updateRoutingRoles.name,
    input: { routingRoles: { defaultModel: "qwen4-max" } },
    patch: (s) => { s.updateRoutingRoles = async () => { throw fsMarkerError(); }; },
  },
  {
    name: contracts.importSuppliersJson.name,
    input: { json: JSON.stringify({ version: 1, suppliers: [] }), mode: "merge" },
    patch: (s) => { s.importBundleJson = async () => { throw fsMarkerError(); }; },
  },
  { name: contracts.exportSuppliersJson.name, input: { includeSecrets: false }, patch: (s) => { s.exportBundle = () => { throw fsMarkerError(); }; } },
  { name: contracts.exportToLocalDsh.name, input: {}, patch: (s) => { s.getSecretsSnapshot = () => { throw fsMarkerError(); }; } },
];

for (const injection of supplierRpcInjections) {
  test(`DSH-F1 ${injection.name}：方法级 fs 错误的 home 路径不得进入 RPC reject 文本`, async (t) => {
    const dir = await tempRoot(t);
    const supplierStore = await seededSupplierStore(dir);
    injection.patch(supplierStore);
    const { fake, api, cleanup } = makeFixture({ supplierStore, dshHome: dir });
    t.after(cleanup);
    const handler = fake.rpcs.get(injection.name)!;
    await assert.rejects(
      handler(injection.input, { paseo: api }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assertNoPrivatePath(message, injection.name);
        assert.match(message, /EACCES/, "错误码须保留可读");
        return true;
      },
    );
  });
}

test("DSH-F1 importFromLocalDsh：导入落盘失败的 home 路径不得进入 RPC reject 文本", async (t) => {
  const dir = await tempRoot(t);
  const dshHome = join(dir, "dsh-home");
  const webDir = join(dshHome, "profiles", "web");
  await mkdir(webDir, { recursive: true });
  await writeFile(
    join(webDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      tokenplan1:",
      "        displayName: TokenPlan 1",
      "        baseURL: https://example.com/v1",
      "        apiKeyEnv: DSH_TP1_KEY",
      "        models:",
      "          - id: qwen4-max",
      "            name: Qwen 4 Max",
      "            contextWindow: 1000000",
      "            maxTokens: 262144",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(dshHome, ".credentials.yaml"), "version: 1\nrefs:\n  DSH_TP1_KEY: sk-imported-secret-123\n", "utf8");
  const supplierStore = await seededSupplierStore(dir);
  supplierStore.importSuppliers = async () => {
    throw fsMarkerError();
  };
  const { fake, api, cleanup } = makeFixture({ supplierStore, dshHome });
  t.after(cleanup);
  const handler = fake.rpcs.get(contracts.importFromLocalDsh.name)!;
  await assert.rejects(
    handler({ mode: "merge" }, { paseo: api }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assertNoPrivatePath(message, "importFromLocalDsh");
      assert.match(message, /EACCES/, "错误码须保留可读");
      return true;
    },
  );
});

test("DSH-F1 fetchSupplierModels/testSupplierConnection：上游 500 响应体中的 home 路径须脱敏（抛错与展示文本两条出口）", async (t) => {
  const dir = await tempRoot(t);
  const markerBody = `upstream internal failure at ${WIN_MARKER_PATH}`;
  const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: markerBody } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const port = (upstream.address() as AddressInfo).port;
  const supplierStore = await seededSupplierStore(dir);
  const { fake, api, cleanup } = makeFixture({ supplierStore });
  t.after(cleanup);
  const input = { baseURL: `http://127.0.0.1:${port}/v1` };
  await assert.rejects(
    fake.rpcs.get(contracts.fetchSupplierModels.name)!(input, { paseo: api }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assertNoPrivatePath(message, "fetchSupplierModels");
      return true;
    },
  );
  const tested = (await fake.rpcs.get(contracts.testSupplierConnection.name)!(input, { paseo: api })) as { ok: boolean; error: string | null };
  assert.equal(tested.ok, false);
  assertNoPrivatePath(tested.error ?? "", "testSupplierConnection.error");
});

test("DSH-F1 getSnapshot/statusUpdates：熔断 lastError 展示文本不得携带 home 路径（成功返回出口）", async (t) => {
  const dir = await tempRoot(t);
  const statePath = join(dir, "state.json");
  await writeFile(statePath, emptyStateJson(), "utf8");
  const stateStore = new StateStore(statePath);
  const supplierStore = await seededSupplierStore(dir);
  await supplierStore.upsertSupplier({ supplier: makeSupplier("tp", "http://127.0.0.1:1/v1"), apiKey: "sk-test-140a" });
  const { fake, api, cleanup } = makeFixture({ stateStore, supplierStore });
  t.after(cleanup);
  // 先等 readyPromise 的 store.load() 落定，再注入熔断，避免被加载覆盖。
  await fake.rpcs.get(contracts.getSupplierRegistry.name)!({}, { paseo: api });
  stateStore.recordFailure(
    { modelId: JSON.stringify(["tp", "deepseek-v4.1-flash-1214"]), supplier: "tp", modelName: "deepseek-v4.1-flash-1214" },
    "quota_exhausted",
    `quota exhausted while reading ${WIN_MARKER_PATH}`,
  );
  const snapshot = (await fake.rpcs.get(contracts.getSnapshot.name)!({ refreshModels: true }, { paseo: api })) as {
    suppliers: Array<{ lastError: string | null }>;
  };
  const lastErrors = snapshot.suppliers.map((s) => s.lastError ?? "").join("\n");
  assert.ok(lastErrors.includes("quota exhausted"), "lastError 诊断内容须保留");
  assertNoPrivatePath(lastErrors, "getSnapshot.suppliers.lastError");

  const controller = new AbortController();
  const pushed: Array<{ suppliers: Array<{ lastError: string | null }> }> = [];
  const subscription = fake.subscriptions.get(contracts.statusUpdates.name)!;
  const settled = subscription({}, {
    paseo: api,
    signal: controller.signal,
    push: async (event: unknown) => {
      pushed.push(event as { suppliers: Array<{ lastError: string | null }> });
    },
  });
  const deadline = Date.now() + 5_000;
  while (pushed.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await settled;
  assert.ok(pushed.length > 0, "statusUpdates 应至少推送一次快照");
  const pushedErrors = pushed.flatMap((p) => p.suppliers.map((s) => s.lastError ?? "")).join("\n");
  assertNoPrivatePath(pushedErrors, "statusUpdates.push.suppliers.lastError");
});

test("DSH-F2 dsh_dispatch：spawn 失败（含 home 路径）经工具边界的 reject 文本须脱敏且保留取消语义", async (t) => {
  const dir = await tempRoot(t);
  const supplierStore = await seededSupplierStore(dir);
  await supplierStore.upsertSupplier({ supplier: makeSupplier("tp", "http://127.0.0.1:1/v1"), apiKey: "sk-test-140a" });
  const { fake, paseo, api, cleanup } = makeFixture({ supplierStore });
  t.after(cleanup);
  const tools = await attachedTools(fake, api);
  const dispatch = tools.find((tool) => tool.name === "dsh_dispatch")!;
  // F2 真实触发形状：launcher spawn ENOENT（launcherPath 位于 home 内），分类为 none → 原样上抛。
  paseo.spawnError = Object.assign(new Error(`spawn C:\\Users\\${PROBE_USER}\\.dsh\\bin\\dsh.cmd ENOENT`), { code: "ENOENT" });
  await assert.rejects(
    dispatch.execute({ title: "泄漏探针", prompt: "probe" }, toolContext(paseo)),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assertNoPrivatePath(message, "dsh_dispatch");
      assert.match(message, /ENOENT/, "错误码须保留可读");
      return true;
    },
  );
  // 取消类错误不得被包装成普通失败：AbortError 原样透传。
  const abortError = Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
  paseo.spawnError = abortError;
  await assert.rejects(
    dispatch.execute({ title: "取消探针", prompt: "probe" }, toolContext(paseo)),
    (error: unknown) => {
      assert.equal(error, abortError, "AbortError 必须原样透传，不得变成普通失败");
      return true;
    },
  );
});

test("DSH-F2 dsh_dispatch：不确定传输错误保留的 job.lastError 展示文本不得携带 home 路径", async (t) => {
  const dir = await tempRoot(t);
  const supplierStore = await seededSupplierStore(dir);
  await supplierStore.upsertSupplier({ supplier: makeSupplier("tp", "http://127.0.0.1:1/v1"), apiKey: "sk-test-140a" });
  const { fake, paseo, api, cleanup } = makeFixture({ supplierStore });
  t.after(cleanup);
  const tools = await attachedTools(fake, api);
  const dispatch = tools.find((tool) => tool.name === "dsh_dispatch")!;
  paseo.spawnError = Object.assign(new Error(`ETIMEDOUT while spawning launcher at ${WIN_MARKER_PATH}`), { code: "ETIMEDOUT" });
  // 不确定传输错误：未取消时原样上抛（交对账），同时保留 canceling 任务及其 lastError。
  await assert.rejects(
    dispatch.execute({ title: "保留探针", prompt: "probe" }, toolContext(paseo)),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assertNoPrivatePath(message, "dsh_dispatch uncertain");
      return true;
    },
  );
  const snapshot = (await fake.rpcs.get(contracts.getSnapshot.name)!({ refreshModels: true }, { paseo: api })) as {
    recentJobs: Array<{ lastError: string | null }>;
  };
  const jobErrors = snapshot.recentJobs.map((j) => j.lastError ?? "").join("\n");
  assert.ok(jobErrors.length > 0, "应保留 canceling 任务的 lastError");
  assertNoPrivatePath(jobErrors, "recentJobs.lastError");
});

test("DSH-F1 dsh_pool_status：工具返回的快照展示文本不得携带 home 路径", async (t) => {
  const dir = await tempRoot(t);
  const statePath = join(dir, "state.json");
  await writeFile(statePath, emptyStateJson(), "utf8");
  const stateStore = new StateStore(statePath);
  const supplierStore = await seededSupplierStore(dir);
  await supplierStore.upsertSupplier({ supplier: makeSupplier("tp", "http://127.0.0.1:1/v1"), apiKey: "sk-test-140a" });
  const { fake, paseo, api, cleanup } = makeFixture({ stateStore, supplierStore });
  t.after(cleanup);
  await fake.rpcs.get(contracts.getSupplierRegistry.name)!({}, { paseo: api });
  stateStore.recordFailure(
    { modelId: JSON.stringify(["tp", "deepseek-v4.1-flash-1214"]), supplier: "tp", modelName: "deepseek-v4.1-flash-1214" },
    "quota_exhausted",
    `quota exhausted while reading ${WIN_MARKER_PATH}`,
  );
  const tools = await attachedTools(fake, api);
  const status = tools.find((tool) => tool.name === "dsh_pool_status")!;
  const result = (await status.execute({ refreshModels: true }, toolContext(paseo))) as { text: string };
  assertNoPrivatePath(result.text, "dsh_pool_status.text");
  assert.ok(result.text.includes("quota exhausted"), "诊断内容须保留");
});

test("DSH-F1 设置无效/读取失败：工具 gate 提示文本不得携带 home 路径", async (t) => {
  const dir = await tempRoot(t);
  const supplierStore = await seededSupplierStore(dir);
  const { fake, paseo, api, cleanup } = makeFixture({ supplierStore });
  t.after(cleanup);
  const tools = await attachedTools(fake, api);
  const dispatch = tools.find((tool) => tool.name === "dsh_dispatch")!;

  fake.setInvalid(`设置校验失败：${WIN_MARKER_PATH}`);
  const invalid = (await dispatch.execute({ title: "无效设置", prompt: "probe" }, toolContext(paseo))) as { text: string };
  assertNoPrivatePath(invalid.text, "invalid_settings");

  fake.setReadThrow(fsMarkerError(REAL_HOME_PATH));
  const readError = (await dispatch.execute({ title: "读取失败", prompt: "probe" }, toolContext(paseo))) as { text: string };
  assertNoPrivatePath(readError.text, "read_error");
});

test("DSH-F1 固定文案与功能数据不被包装改变：disposed/ID 冲突/跨 origin 文案原样保留", async (t) => {
  const dir = await tempRoot(t);
  const supplierStore = await seededSupplierStore(dir);
  await supplierStore.upsertSupplier({ supplier: makeSupplier("tp", "http://127.0.0.1:1/v1"), apiKey: "sk-test-140a" });
  const { fake, api, cleanup } = makeFixture({ supplierStore });
  const handler = fake.rpcs.get(contracts.upsertSupplier.name)!;
  await assert.rejects(
    handler({ supplier: makeSupplier("tp", "http://127.0.0.1:1/v1"), apiKey: "sk-other", previousId: "tp-renamed" }, { paseo: api }),
    /供应商 ID "tp" 已存在，请更换其他 ID/,
  );
  await cleanup();
  await assert.rejects(
    fake.rpcs.get(contracts.getSnapshot.name)!({}, { paseo: api }),
    /dsh-orchestrator has been disposed\./,
  );
});

test("DSH-F1 结构性：全部契约（含订阅）在注册边界走统一脱敏包装——新增未包装自动变红", async (t) => {
  const dir = await tempRoot(t);
  const { fake, cleanup } = makeFixture({ dshHome: dir });
  t.after(cleanup);
  const allContracts = Object.values(contracts as Record<string, unknown>).filter(
    (value): value is { name: string; input: unknown; event?: unknown } =>
      value !== null && typeof value === "object" && "name" in value && "input" in value && typeof (value as { name: unknown }).name === "string",
  );
  assert.ok(allContracts.length >= 16, `契约枚举应覆盖全部 RPC/订阅，实得 ${allContracts.length}`);
  for (const contract of allContracts) {
    const isSubscription = "event" in contract && contract.event !== undefined;
    const registry = isSubscription ? fake.subscriptions : fake.rpcs;
    const handler = registry.get(contract.name);
    assert.ok(handler, `契约 ${contract.name} 未注册`);
    assert.equal(
      (handler as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER],
      true,
      `契约 ${contract.name} 的 handler 未走统一脱敏包装（wrapPluginHandler）`,
    );
  }
});

test("DSH-F1 sanitizeRpcError：主目录变体/大小写/混合斜杠/非 home 路径不误伤/类型码保留/原对象不改", () => {
  const variants = [
    WIN_MARKER_PATH,
    `C:/Users/${PROBE_USER}/.paseo/state.json`,
    `c:\\users\\${PROBE_USER.toUpperCase()}\\.paseo\\state.json`,
    `/home/${PROBE_USER}/.paseo/state.json`,
    `/Users/${PROBE_USER}/.paseo/state.json`,
    REAL_HOME_PATH,
    REAL_HOME_PATH.replace(/\\/g, "/"),
  ];
  for (const path of variants) {
    const original = Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
    const originalMessage = original.message;
    const cleaned = sanitizeRpcError(original) as Error;
    assertNoPrivatePath(cleaned.message, `variant ${path}`);
    assert.match(cleaned.message, /EACCES/, "错误码文本须保留可读");
    assert.equal(cleaned.name, "Error");
    assert.equal((cleaned as NodeJS.ErrnoException).code, "EACCES");
    assert.equal(original.message, originalMessage, "store 内部原始错误不得被改写");
  }
  // 140-A 补充契约：显示级对非主目录绝对路径同样整段遮罩（界面不得出现任何私有绝对路径）。
  const nonHome = new Error("ENOENT: no such file, open 'D:\\data\\workspace\\project\\state.json'");
  const cleanedNonHome = sanitizeRpcError(nonHome) as Error;
  assert.ok(!cleanedNonHome.message.includes("workspace"), "非主目录绝对路径也须遮罩");
  assert.match(cleanedNonHome.message, /ENOENT/, "错误码保留");
  assert.equal(nonHome.message, "ENOENT: no such file, open 'D:\\data\\workspace\\project\\state.json'", "原对象不改写");
  // 非路径文本（URL/MIME/散文）不误伤，原样返回保留错误类身份。
  const functional = new Error("fetch https://api.example.test/v1/models failed (audio/mpeg)");
  assert.equal(sanitizeRpcError(functional), functional, "无路径/凭据的文本应原样返回（保留错误类身份）");
  // 自定义错误类 name 保留。
  class CustomFailure extends Error {
    override name = "CustomFailure";
  }
  const custom = new CustomFailure(`failed at ${WIN_MARKER_PATH}`);
  const cleanedCustom = sanitizeRpcError(custom) as Error;
  assert.equal(cleanedCustom.name, "CustomFailure");
  assertNoPrivatePath(cleanedCustom.message, "custom name");
  // 非 Error 抛出值。
  const fromString = sanitizeRpcError(`raw failure ${WIN_MARKER_PATH}`) as Error;
  assert.ok(fromString instanceof Error);
  assertNoPrivatePath(fromString.message, "non-error");
});

test("DSH-F1 取消类错误原样透传：AbortError/CanceledError/ABORT_ERR 不得变成普通失败", () => {
  const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  const canceled = Object.assign(new Error("request canceled"), { name: "CanceledError" });
  const abortCode = Object.assign(new Error("aborted"), { code: "ABORT_ERR" });
  for (const error of [abort, canceled, abortCode]) {
    assert.equal(isCancellationError(error), true);
    assert.equal(sanitizeRpcError(error), error, "取消类错误必须保留对象身份原样透传");
  }
  assert.equal(isCancellationError(new Error("EACCES")), false);
  assert.equal(isCancellationError(null), false);
  assert.equal(isCancellationError("AbortError"), false);
});

test("DSH-F1 先脱敏后截断：主目录跨 200 字截断边界不泄漏用户名残片（M1 顺序回归）", () => {
  const longPrefix = "diagnostic ".repeat(20); // >200 字符前缀
  const text = `${longPrefix} open '${REAL_HOME_PATH}' failed`;
  const capped = sanitizeLogText(redactHomePath(text));
  assert.ok(capped.length <= 201, "截断帽生效");
  assertNoPrivatePath(capped, "cross-cap home");
  const probeText = `${longPrefix} open '${WIN_MARKER_PATH}' failed`;
  assertNoPrivatePath(sanitizeLogText(redactHomePath(probeText)), "cross-cap probe");
  // 展示文本漏斗不截断（保留完整可读诊断），但仍脱敏。
  const display = sanitizeDisplayText(`warning at ${WIN_MARKER_PATH}`);
  assertNoPrivatePath(display, "display");
  assert.ok(display.includes("warning at"), "展示文本诊断内容保留");
});
