import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { PaseoApi } from "../server/paseo-types.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createServerContribution } from "../index.server.ts";
import { buildOrchestratorPrompt } from "../server/prompt.ts";
import { StateStore } from "../server/state-store.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { exportSuppliersJson, exportToLocalDsh, fetchSupplierModels, getSnapshot, getSupplierRegistry, importSuppliersJson, testSupplierConnection, updateRoutingRoles, upsertSupplier } from "../shared/contracts.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, type OrchestratorSettingsValues } from "../shared/settings.ts";
import * as schedulingSettings from "../shared/settings.ts";
import { FakePaseo, waitFor } from "./helpers.ts";

// Keep entry tests hermetic: never scan/probe the real system temp dir.
const noopAclCleanupScheduler = () => ({
  schedule: () => undefined,
  runNow: async () => ({ removed: 0, skipped: 0, probeOk: true }),
  dispose: () => undefined,
});

type Handler = (...args: any[]) => any;

function fakeServer(initial: OrchestratorSettingsValues = DEFAULT_SETTINGS) {
  let settingsState:
    | { status: "ready"; revision: string; values: OrchestratorSettingsValues }
    | { status: "invalid"; revision: string; error: string } = {
    status: "ready",
    revision: "1",
    values: { ...initial },
  };
  const hooks = new Map<string, Handler>();
  const rpcs = new Map<string, Handler>();
  const subscriptions = new Map<string, Handler>();
  const cleanups: Array<() => void> = [];
  const notificationCalls: Array<Record<string, unknown>> = [];
  let provider: unknown;
  let usageSource: unknown;

  const server = {
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: (listener: (state: typeof settingsState) => void) => {
        cleanups.push(() => undefined);
        return () => undefined;
      },
    }),
    addHook: (name: string, handler: Handler) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle: (contract: { name: string; event?: unknown }, handler: Handler) => {
      if (contract.event) subscriptions.set(contract.name, handler);
      else rpcs.set(contract.name, handler);
    },
    registerProvider: (value: unknown) => {
      provider = value;
    },
    registerUsageSource: (value: unknown) => {
      usageSource = value;
    },
    notifications: {
      send: async (input: Record<string, unknown>) => {
        notificationCalls.push(input);
        return { status: "sent", notificationId: `n-${notificationCalls.length}` };
      },
    },
  } as unknown as PluginServerContext;

  return {
    server,
    hooks,
    rpcs,
    subscriptions,
    cleanups,
    notificationCalls,
    getProvider: () => provider,
    getUsageSource: () => usageSource,
    setReady(values: Partial<OrchestratorSettingsValues>) {
      settingsState = { status: "ready", revision: String(Date.now()), values: { ...DEFAULT_SETTINGS, ...values } };
    },
    setInvalid(error: string) {
      settingsState = { status: "invalid", revision: String(Date.now()), error };
    },
  };
}

const parentAgent = {
  id: "parent-1",
  workspaceId: null,
  parentAgentId: null,
  provider: "claude",
  cwd: process.cwd(),
  title: "Parent",
  background: false,
  metadata: {},
};

function openRequest(provider = "claude") {
  return {
    agentId: "parent-1",
    workspaceId: null,
    provider,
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
}

test("entry registers tools with validation, injects the prompt and exposes snapshots", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [{ id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    disposed = false;
    calls = 0;
    signals: AbortSignal[] = [];
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      this.calls += 1;
      const controller = new AbortController();
      this.signals.push(controller.signal);
      return fn(api, controller.signal);
    }
    async dispose(): Promise<void> {
      this.disposed = true;
    }
  }
  const daemon = new EntryDaemon();
  const fake = fakeServer();

  // Seed a spawning job that startup recovery must bind and whose old child must be archived.
  const now = Date.now();
  const modelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        seeded: {
          jobId: "seeded",
          title: "seeded",
          prompt: "seeded prompt",
          originalPrompt: "seeded prompt",
          followupHistory: [],
          followupCount: 0,
          parentAgentId: "parent-1",
          workspaceId: null,
          cwd: process.cwd(),
          targetModel: DEFAULT_TARGET_MODEL,
          attempts: 1,
          triedModelIds: [modelId],
          triedSuppliers: ["tp1"],
          lastError: null,
          createdAt: now,
          updatedAt: now - 1_000,
          phase: {
            kind: "spawning",
            reason: "failover",
            replacingChildId: "old-child",
            attempt: {
              providerId: "dsh-managed",
              modelId,
              supplier: "tp1",
              promptMessageId: "dsh-orch:prompt:seeded:1",
              attempt: 1,
              breakerTripCount: 0,
              isProbe: false,
              startedAt: now,
            },
          },
        },
      },
    }),
    "utf8",
  );
  paseo.addAgent({
    id: "recovered-child",
    status: "running",
    updatedAt: new Date().toISOString(),
    labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": "seeded", "dsh-orchestrator.attempt": "1" },
    metadata: { "dsh-orchestrator.jobId": "seeded", "dsh-orchestrator.attempt": "1" },
  });
  paseo.addAgent({ id: "old-child", status: "idle" });

  const contribute = createServerContribution({
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10, 20],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  });
  const cleanup = contribute(fake.server);

  try {
    const opened = (await fake.hooks.get("agent.open.before")!({ request: openRequest() }, { paseo: api, signal: new AbortController().signal })) as {
      tools: Array<{ name: string; input: { safeParse: (value: unknown) => { success: boolean } }; execute: Handler }>;
      appendSystemPrompt: string[];
    };
    assert.deepEqual(opened.tools.map((tool) => tool.name), ["dsh_dispatch", "dsh_followup", "dsh_pool_status"]);
    assert.match(opened.appendSystemPrompt.at(-1) ?? "", /DSH 多 Agent 协作规范/);

    const dispatch = opened.tools[0]!;
    assert.equal(dispatch.input.safeParse({ title: "", prompt: "x" }).success, false);
    assert.equal(dispatch.input.safeParse({ title: "ok", prompt: "" }).success, false);
    assert.equal(dispatch.input.safeParse({ title: "ok", prompt: "x".repeat(100_001) }).success, false);
    assert.equal(dispatch.input.safeParse({ title: "ok", prompt: "do work" }).success, true);

    const dispatched = (await dispatch.execute({ title: "task", prompt: "do work" }, { agent: parentAgent, paseo: api, signal: new AbortController().signal })) as {
      structuredContent: { status: string; jobId: string; agentId: string };
    };
    assert.equal(dispatched.structuredContent.status, "dispatched");
    const jobId = dispatched.structuredContent.jobId;

    const status = (await opened.tools[2]!.execute({}, { agent: parentAgent, paseo: api, signal: new AbortController().signal })) as {
      structuredContent: { targetModel: string; suppliers: unknown[] };
    };
    assert.equal(status.structuredContent.targetModel, DEFAULT_TARGET_MODEL);
    assert.ok(status.structuredContent.suppliers.length >= 1);

    const snapshot = await fake.rpcs.get("dsh-orchestrator.snapshot")!({}, { paseo: api });
    assert.equal((snapshot as { targetModel: string }).targetModel, DEFAULT_TARGET_MODEL);

    const cleared = await fake.rpcs.get("dsh-orchestrator.clear-breaker")!({}, { paseo: api });
    assert.equal((cleared as { targetModel: string }).targetModel, DEFAULT_TARGET_MODEL);

    // Startup recovery is driven by the single scheduler and passes a real signal through withPaseoApi.
    await waitFor(() => daemon.calls >= 1 && paseo.archives.includes("old-child"));
    assert.ok(daemon.calls >= 1);
    assert.ok(daemon.signals.every((signal) => signal instanceof AbortSignal));
    assert.ok(paseo.archives.includes("old-child"));

    fake.setInvalid("bad config");
    const invalid = (await dispatch.execute({ title: "task", prompt: "do work" }, { agent: parentAgent, paseo: api, signal: new AbortController().signal })) as {
      structuredContent: { status: string; error: string | null };
    };
    assert.equal(invalid.structuredContent.status, "invalid_settings");
    assert.equal(invalid.structuredContent.error, "bad config");

    fake.setReady({ enabled: false });
    const disabled = (await dispatch.execute({ title: "task", prompt: "do work" }, { agent: parentAgent, paseo: api, signal: new AbortController().signal })) as {
      text: string;
    };
    assert.equal(JSON.parse(disabled.text).status, "disabled");

    assert.equal((fake.getProvider() as { id: string }).id, "dsh-managed");
  } finally {
    await cleanup();
    assert.equal(daemon.disposed, true);
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("agent.open.before injects provider-specific native subagent guidance", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-provider-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    const open = async (provider: string) =>
      (await fake.hooks.get("agent.open.before")!(
        { request: openRequest(provider) },
        { paseo: api, signal: new AbortController().signal },
      )) as { appendSystemPrompt: string[] };

    const codex = await open("codex");
    assert.match(
      codex.appendSystemPrompt.at(-1) ?? "",
      /当前端内置的 `spawn_agent` 等消耗主会话额度的 Codex 原生子代理工具/,
    );

    const claude = await open("claude");
    assert.match(
      claude.appendSystemPrompt.at(-1) ?? "",
      /当前端内置的 `Agent` \/ `Task` 等消耗主会话额度的 Claude 原生子代理工具/,
    );
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("agent.open.before attaches only capability-allowed tools and describes only those", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-capabilities-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    type Opened = { tools: Array<{ name: string; description: string }>; appendSystemPrompt?: string[] };
    const open = async (capabilities: Record<string, unknown>, base: Record<string, unknown> = openRequest()) =>
      (await fake.hooks.get("agent.open.before")!(
        { request: { ...base, capabilities } },
        { paseo: api, signal: new AbortController().signal },
      )) as Opened | undefined;
    const names = (opened: Opened | undefined) => opened?.tools.map((tool) => tool.name);
    const lastPrompt = (opened: Opened | undefined) => opened?.appendSystemPrompt?.at(-1) ?? "";
    const full = { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false };
    const all = ["dsh_dispatch", "dsh_followup", "dsh_pool_status"];

    const everything = await open(full);
    assert.deepEqual(names(everything), all);
    assert.equal(lastPrompt(everything), buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude"));

    // tools: false, or every orchestrator tool blocked, leaves the open untouched.
    assert.equal(await open({ ...full, tools: false }), undefined);
    assert.equal(await open({ ...full, disabledTools: all }), undefined);

    // Partially blocked opens keep only the allowed tools; neither the prompt nor a tool
    // description may name a tool the session cannot call.
    const noPool = await open({ ...full, disabledTools: ["dsh_pool_status"] });
    assert.deepEqual(names(noPool), ["dsh_dispatch", "dsh_followup"]);
    assert.doesNotMatch(lastPrompt(noPool), /dsh_pool_status/);
    assert.match(lastPrompt(noPool), /dsh_dispatch/);
    assert.match(lastPrompt(noPool), /dsh_followup/);
    assert.doesNotMatch(noPool!.tools[0]!.description, /dsh_pool_status/);
    const noFollowup = await open({ ...full, disabledTools: ["dsh_followup"] });
    assert.deepEqual(names(noFollowup), ["dsh_dispatch", "dsh_pool_status"]);
    assert.doesNotMatch(lastPrompt(noFollowup), /dsh_followup/);
    assert.match(lastPrompt(noFollowup), /dsh_pool_status/);
    // Without the delegation tool the remaining tools are still attached, but the prompt must
    // tell the model to work directly instead of delegating.
    const noDispatch = await open({ ...full, disabledTools: ["dsh_dispatch"] });
    assert.deepEqual(names(noDispatch), ["dsh_followup", "dsh_pool_status"]);
    assert.doesNotMatch(lastPrompt(noDispatch), /dsh_dispatch/);
    assert.match(lastPrompt(noDispatch), /无法委派新的 DSH 子任务/);
    assert.match(lastPrompt(noDispatch), /dsh_followup/);
    assert.match(lastPrompt(noDispatch), /dsh_pool_status/);

    // appendSystemPrompt: false keeps the tools but never adds a prompt.
    const noPrompt = await open({ ...full, appendSystemPrompt: false });
    assert.deepEqual(names(noPrompt), all);
    assert.equal(noPrompt?.appendSystemPrompt, undefined);
    const noPromptExisting = await open({ ...full, appendSystemPrompt: false }, { ...openRequest(), appendSystemPrompt: ["existing"] });
    assert.deepEqual(noPromptExisting?.appendSystemPrompt, ["existing"]);

    // Tools already on the request stay ahead of the orchestrator ones.
    const existing = { name: "other_plugin_tool", description: "kept", input: {}, execute: () => undefined };
    const withExisting = await open(full, { ...openRequest(), tools: [existing] });
    assert.deepEqual(names(withExisting), ["other_plugin_tool", ...all]);
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("dsh_pool_status refreshes the catalog by default and reuses cache when disabled", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-status-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [{ id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    const opened = (await fake.hooks.get("agent.open.before")!({ request: openRequest() }, { paseo: api, signal: new AbortController().signal })) as {
      tools: Array<{ name: string; execute: Handler }>;
    };
    const statusTool = opened.tools.find((tool) => tool.name === "dsh_pool_status")!;
    const context = { agent: parentAgent, paseo: api, signal: new AbortController().signal };

    const forced = (await statusTool.execute({}, context)) as {
      structuredContent: {
        canDispatch: boolean;
        availabilityReason: string;
        availableCount: number;
        availableSuppliers: string[];
      };
    };
    assert.equal(paseo.refreshCalls, 1);
    assert.equal(forced.structuredContent.canDispatch, true);
    assert.equal(forced.structuredContent.availabilityReason, "available");
    assert.ok(forced.structuredContent.availableCount >= 1);
    assert.ok(forced.structuredContent.availableSuppliers.includes("tp1"));

    const cached = (await statusTool.execute({ refreshModels: false }, context)) as {
      structuredContent: { availabilityReason: string };
    };
    assert.equal(paseo.refreshCalls, 1);
    assert.equal(cached.structuredContent.availabilityReason, "available");

    // The UI RPC keeps its cached default and must not force another refresh.
    await fake.rpcs.get("dsh-orchestrator.snapshot")!({}, { paseo: api });
    assert.equal(paseo.refreshCalls, 1);
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("dispatch/followup drop legacy model and keep only thinkingOptionId; pool_status can still query a specific model", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-selection-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [
    { id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] },
    { id: JSON.stringify(["tp2", "glm-5.3"]), label: "glm-5.3", metadata: { group: "tp2" }, thinkingOptions: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  ];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    const opened = (await fake.hooks.get("agent.open.before")!({ request: openRequest() }, { paseo: api, signal: new AbortController().signal })) as {
      tools: Array<{ name: string; input: { safeParse: (value: unknown) => { success: boolean } }; execute: Handler }>;
    };
    const dispatch = opened.tools.find((tool) => tool.name === "dsh_dispatch")!;
    const followup = opened.tools.find((tool) => tool.name === "dsh_followup")!;
    const statusTool = opened.tools.find((tool) => tool.name === "dsh_pool_status")!;

    const legacyDispatch = dispatch.input.safeParse({ title: "t", prompt: "p", model: "glm-5.3", thinkingOptionId: "high" });
    assert.equal(legacyDispatch.success, true, "旧调用夹带 model 不得报错中断");
    assert.equal("model" in (legacyDispatch as { data?: Record<string, unknown> }).data!, false, "公开入参不再暴露/保留 model");
    assert.equal((legacyDispatch as { data?: { thinkingOptionId?: string } }).data?.thinkingOptionId, "high");
    assert.equal(dispatch.input.safeParse({ title: "t", prompt: "p", thinkingOptionId: "bogus" }).success, false);
    assert.equal(dispatch.input.safeParse({ title: "t", prompt: "p" }).success, true);
    assert.equal("model" in (dispatch.input as unknown as { shape: Record<string, unknown> }).shape, false);
    const legacyFollowup = followup.input.safeParse({ jobId: "j", prompt: "p", model: "glm-5.3", thinkingOptionId: "max" });
    assert.equal(legacyFollowup.success, true);
    assert.equal("model" in (legacyFollowup as { data?: Record<string, unknown> }).data!, false);
    assert.equal("model" in (followup.input as unknown as { shape: Record<string, unknown> }).shape, false);
    assert.equal(followup.input.safeParse({ jobId: "j", prompt: "p", thinkingOptionId: "nope" }).success, false);
    assert.equal(statusTool.input.safeParse({ model: "glm-5.3" }).success, true);

    const context = { agent: parentAgent, paseo: api, signal: new AbortController().signal };
    const glmStatus = (await statusTool.execute({ model: "glm-5.3" }, context)) as {
      structuredContent: { targetModel: string; canDispatch: boolean; effectiveThinkingOptionId: string; availableModels: unknown[] };
    };
    assert.equal(glmStatus.structuredContent.targetModel, "glm-5.3");
    assert.equal(glmStatus.structuredContent.canDispatch, true);
    assert.equal(glmStatus.structuredContent.effectiveThinkingOptionId, "high", "默认档位改为 high，不再自动选最高档");
    assert.equal(glmStatus.structuredContent.availableModels.length, 2);

    const defaultStatus = (await statusTool.execute({}, context)) as { structuredContent: { targetModel: string } };
    assert.equal(defaultStatus.structuredContent.targetModel, DEFAULT_TARGET_MODEL);

    // End-to-end: a legacy explicit glm model is ignored; dispatch locks DeepSeek and reports the actual model.
    const dispatched = (await dispatch.execute(
      { title: "glm task", prompt: "do work", model: "glm-5.3", thinkingOptionId: "high" },
      context,
    )) as { structuredContent: { status: string; jobId: string; modelId: string; model: string; modelName: string; targetModel: string; thinkingOptionId: string } };
    assert.equal(dispatched.structuredContent.status, "dispatched");
    assert.equal(dispatched.structuredContent.modelId, JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]));
    assert.equal(dispatched.structuredContent.model, DEFAULT_TARGET_MODEL);
    assert.equal(dispatched.structuredContent.modelName, DEFAULT_TARGET_MODEL);
    assert.equal(dispatched.structuredContent.targetModel, DEFAULT_TARGET_MODEL);
    assert.equal(dispatched.structuredContent.thinkingOptionId, "high");
    const created = paseo.created[0] as { config?: { provider?: string; thinkingOptionId?: string } };
    assert.equal(created.config?.provider, `dsh-managed/${JSON.stringify(["tp1", DEFAULT_TARGET_MODEL])}`);
    assert.equal(created.config?.thinkingOptionId, "high");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("entry status subscription pushes snapshots and releases on abort", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-sub-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [{ id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(
    fake.server,
  );
  const controller = new AbortController();
  const events: unknown[] = [];
  try {
    const subscription = fake.subscriptions.get("dsh-orchestrator.updates")!(
      {},
      {
        paseo: api,
        push: async (event: unknown) => {
          events.push(event);
        },
        signal: controller.signal,
      } as never,
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await subscription;
    assert.ok(events.length >= 1);
    assert.equal((events[0] as { targetModel: string }).targetModel, DEFAULT_TARGET_MODEL);
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("startup full reconcile resets after one pass and does not re-poll a healthy running job", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-startup-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const modelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  paseo.models = [{ id: modelId, label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    calls = 0;
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      this.calls += 1;
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }
  const daemon = new EntryDaemon();
  const now = Date.now();
  const jobId = "healthy-running";
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        [jobId]: {
          jobId,
          title: "healthy running",
          prompt: "long task",
          originalPrompt: "long task",
          followupHistory: [],
          followupCount: 0,
          parentAgentId: "parent-1",
          workspaceId: null,
          cwd: process.cwd(),
          targetModel: DEFAULT_TARGET_MODEL,
          attempts: 1,
          triedModelIds: [modelId],
          triedSuppliers: ["tp1"],
          lastError: null,
          createdAt: now,
          updatedAt: now,
          phase: {
            kind: "running",
            runtime: { childAgentId: "healthy-child", providerId: "dsh-managed", modelId, supplier: "tp1" },
            activeAttempt: {
              providerId: "dsh-managed",
              modelId,
              supplier: "tp1",
              promptMessageId: `dsh-orch:prompt:${jobId}:1`,
              attempt: 1,
              breakerTripCount: 0,
              isProbe: false,
              startedAt: now,
            },
            resumeMessageId: null,
            afterSeq: null,
            priorTurnIds: [],
            pendingTimelineCheck: false,
            recheckAt: null,
          },
        },
      },
    }),
    "utf8",
  );
  paseo.addAgent({ id: "parent-1", status: "idle" });
  paseo.addAgent({
    id: "healthy-child",
    status: "running",
    activeTurn: { turnId: "healthy-turn" },
    updatedAt: new Date(now).toISOString(),
    labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": jobId, "dsh-orchestrator.attempt": "1" },
    metadata: { "dsh-orchestrator.jobId": jobId, "dsh-orchestrator.attempt": "1" },
  });
  const fake = fakeServer();
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10, 10],
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    await waitFor(() => daemon.calls >= 1);
    // Leave room for a buggy scheduler to re-arm at 10ms cadence before sampling.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const settledCalls = daemon.calls;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(settledCalls >= 1);
    assert.equal(daemon.calls, settledCalls);

    const written = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as {
      jobs: Record<string, { phase: { kind: string } }>;
    };
    assert.equal(written.jobs[jobId]?.phase.kind, "running");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("Layer 1 supplier RPCs remain active while auto-dispatch is disabled, refresh catalog, and drive dynamic prompt injection", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-layer1-"));
  const dshHome = await mkdtemp(join(tmpdir(), "dsh-entry-dshhome-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const api = paseo.asApi();

  const fake = fakeServer({ ...DEFAULT_SETTINGS, enabled: false });
  const daemon = {
    async switchAgentModelInPlace() {},
    async withPaseoApi<T>(fn: (paseoApi: PaseoApi, signal: AbortSignal) => Promise<T>) {
      return fn(api, new AbortController().signal);
    },
    async dispose() {},
  };
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    dshHome,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    // 1. Even when auto-dispatch is disabled (enabled: false), supplier RPCs succeed and agent.open.before injects nothing
    const disabledOpen = await fake.hooks.get("agent.open.before")!({ request: openRequest("claude") });
    assert.equal(disabledOpen, undefined);

    const modelA = inferModelDefaults("custom-fast-1");
    const modelB = inferModelDefaults("qwen4-max");
    const modelC = inferModelDefaults("deepseek-v4.1-flash-1214");
    const upsertRpc = fake.rpcs.get(upsertSupplier.name)!;
    const upsertRes = await upsertRpc(
      {
        supplier: {
          id: "tp-layer1",
          displayName: "Layer 1 Source",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://layer1.example.com/v1",
          compatPreset: "qwen_compat",
          compat: compatForPreset("qwen_compat"),
          headers: {},
          models: [
            { id: modelA.id, name: modelA.name, contextWindow: modelA.contextWindow, maxTokens: modelA.maxTokens, input: modelA.input, reasoningEfforts: modelA.reasoningEfforts },
            { id: modelB.id, name: modelB.name, contextWindow: modelB.contextWindow, maxTokens: modelB.maxTokens, input: modelB.input, reasoningEfforts: modelB.reasoningEfforts },
            { id: modelC.id, name: modelC.name, contextWindow: modelC.contextWindow, maxTokens: modelC.maxTokens, input: modelC.input, reasoningEfforts: modelC.reasoningEfforts },
          ],
        },
        apiKey: "sk-layer1-secret",
      },
      { paseo: api },
    );
    assert.equal(upsertRes.catalogRefreshed, true);
    assert.equal(upsertRes.registry.hasActiveManagedSuppliers, true);
    assert.equal(upsertRes.registry.suppliers[0]?.hasApiKey, true);
    assert.equal(paseo.refreshCalls, 1);

    await fake.rpcs.get(updateRoutingRoles.name)!(
      { routingRoles: { defaultModel: "qwen4-max", fastModel: "custom-fast-1", complexModel: "qwen4-max", schedulingModel: modelC.id } },
      { paseo: api },
    );

    const exportedJson = await fake.rpcs.get(exportSuppliersJson.name)!({ includeSecrets: false }, { paseo: api });
    assert.equal(exportedJson.supplierCount, 1);
    assert.equal((exportedJson.json as string).includes("sk-layer1-secret"), false);

    // 2. Manual export writes to isolated test dshHome only when explicitly called
    const exportRes = await fake.rpcs.get(exportToLocalDsh.name)!({}, { paseo: api });
    assert.equal(exportRes.exportedSuppliers, 1);
    const acpWritten = await readFile(join(dshHome, "profiles", "acp", "cordis.patch.yml"), "utf8");
    assert.ok(acpWritten.includes("tp-layer1"));

    // 3. Re-enable orchestration -> next agent.open.before injects only the fixed DeepSeek scheduling
    //    model and its declared thinking levels; legacy roles remain persisted but stop steering prompts.
    fake.setReady({ enabled: true });
    await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api });
    const registryAfterRoles = await fake.rpcs.get(getSupplierRegistry.name)!({}, { paseo: api });
    assert.equal(registryAfterRoles.document.routingRoles.schedulingModel, modelC.id);
    assert.equal(registryAfterRoles.document.routingRoles.defaultModel, "qwen4-max");
    assert.equal(registryAfterRoles.document.routingRoles.fastModel, "custom-fast-1");
    const enabledOpen = await fake.hooks.get("agent.open.before")!({ request: openRequest("claude") });
    assert.ok(enabledOpen);
    const joinedPrompt = (enabledOpen.appendSystemPrompt as string[]).join("\n");
    assert.ok(joinedPrompt.includes(modelC.id));
    assert.ok(joinedPrompt.includes("推理等级自主决策（仅适用于本机、经本插件 `dsh_dispatch` 派发的本机任务（含其返工）；调度模型默认固定为 DeepSeek，只按任务选档位；唯一换模型例外是程序核验的难题升级）："));
    assert.ok(joinedPrompt.includes("仅适用于本机"), "item 7 must carry the host-local scope approved by the controller");
    assert.ok(joinedPrompt.includes("调度模型固定为 DeepSeek（默认"), "prompt must keep DeepSeek as the default while documenting the program-verified escalation exception");
    assert.ok(joinedPrompt.includes("escalateFromJobId") && joinedPrompt.includes("escalationReason"));
    assert.ok(joinedPrompt.includes("escalation_rejected") && joinedPrompt.includes("escalation_unavailable"));
    assert.ok(joinedPrompt.includes("已采用设置指定的可用 DeepSeek"));
    assert.ok(!joinedPrompt.includes("custom-fast-1"));
    assert.ok(!joinedPrompt.includes("qwen4-max"));
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
    await rm(dshHome, { recursive: true, force: true });
  }
});

test("delegationEnabled=false blocks prompt/tool injection and gates already-attached tools without touching the provider (v0.7.2)", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-delegation-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer({ ...DEFAULT_SETTINGS, delegationEnabled: false });
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    // The execution base stays registered regardless of the delegation sub-switch.
    assert.ok(fake.getProvider(), "dsh-managed provider registration is not gated by delegationEnabled");

    // 1. No prompt injection and no dsh_* tools while delegation is independently disabled.
    const disabledOpen = await fake.hooks.get("agent.open.before")!({ request: openRequest("claude") });
    assert.equal(disabledOpen, undefined);

    // 2. Re-enabling delegation restores the full injection (refresh the settings gate through
    //    an RPC first, exactly like the Layer 1 test does).
    fake.setReady({ delegationEnabled: true });
    await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api });
    const enabledOpen = (await fake.hooks.get("agent.open.before")!({ request: openRequest("claude") })) as {
      tools: Array<{ name: string; execute: Handler }>;
      appendSystemPrompt?: string[];
    };
    assert.deepEqual(enabledOpen.tools.map((tool) => tool.name), ["dsh_dispatch", "dsh_followup", "dsh_pool_status"]);
    assert.ok((enabledOpen.appendSystemPrompt ?? []).length > 0);

    // 3. Tools attached to an already-open session are gated at call time when the user turns
    //    delegation off mid-session: the dispatch tool answers "disabled" instead of dispatching.
    fake.setReady({ delegationEnabled: false });
    const dispatchTool = enabledOpen.tools.find((tool) => tool.name === "dsh_dispatch")!;
    const result = (await dispatchTool.execute(
      { title: " gated", prompt: "p" },
      { agent: parentAgent, paseo: api, signal: new AbortController().signal },
    )) as { text: string };
    assert.equal((JSON.parse(result.text) as { status: string }).status, "disabled");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("resetState RPC archives corrupt state, clears degradation and returns a healthy snapshot", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-reset-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [{ id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  // Seed a corrupt root so startup load quarantines it into write-protected degradation.
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "state.json"), "{ corrupt reset seed", "utf8");

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  const resetRpc = fake.rpcs.get("dsh-orchestrator.reset-state");
  try {
    assert.ok(resetRpc, "resetState RPC must be registered");
    const snapshot = (await resetRpc!({}, { paseo: api })) as {
      canDispatch: boolean;
      availabilityReason: string;
      persistenceError?: string | null;
      recentJobs: unknown[];
    };
    assert.equal(snapshot.persistenceError ?? null, null);
    assert.equal(snapshot.canDispatch, true);
    assert.equal(snapshot.availabilityReason, "available");
    assert.deepEqual(snapshot.recentJobs, []);

    // The original corrupt file is archived under the reset-specific backup name.
    const files = await readdir(stateDir);
    const resetBackups = files.filter((name) => name.includes(".corrupt-reset-") && name.endsWith(".bak"));
    assert.equal(resetBackups.length, 1);
    assert.match(await readFile(join(stateDir, resetBackups[0]!), "utf8"), /corrupt reset seed/);
    const written = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as { version: number; jobs: Record<string, unknown>; breakers: Record<string, unknown> };
    assert.equal(written.version, 1);
    assert.deepEqual(written.jobs, {});
    assert.deepEqual(written.breakers, {});

    // After the reset the store is writable again and normal RPCs see a healthy pool.
    const after = (await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api })) as { canDispatch: boolean; persistenceError?: string | null };
    assert.equal(after.canDispatch, true);
    assert.equal(after.persistenceError ?? null, null);
  } finally {
    await cleanup();
    await assert.rejects(() => resetRpc!({}, { paseo: api }), /disposed/);
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("background recovery passes the 90s connection budget to withPaseoApi", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-budget-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const modelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  paseo.models = [{ id: modelId, label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    budgets: Array<number | undefined> = [];
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>, options?: { timeoutMs?: number }): Promise<T> {
      this.budgets.push(options?.timeoutMs);
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }
  const daemon = new EntryDaemon();

  // Seed a spawning job that startup recovery must bind, so a real recovery pass runs.
  const now = Date.now();
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        seeded: {
          jobId: "seeded",
          title: "seeded",
          prompt: "seeded prompt",
          originalPrompt: "seeded prompt",
          followupHistory: [],
          followupCount: 0,
          parentAgentId: "parent-1",
          workspaceId: null,
          cwd: process.cwd(),
          targetModel: DEFAULT_TARGET_MODEL,
          attempts: 1,
          triedModelIds: [modelId],
          triedSuppliers: ["tp1"],
          lastError: null,
          createdAt: now,
          updatedAt: now - 1_000,
          phase: {
            kind: "spawning",
            reason: "failover",
            replacingChildId: "old-child",
            attempt: {
              providerId: "dsh-managed",
              modelId,
              supplier: "tp1",
              promptMessageId: "dsh-orch:prompt:seeded:1",
              attempt: 1,
              breakerTripCount: 0,
              isProbe: false,
              startedAt: now,
            },
          },
        },
      },
    }),
    "utf8",
  );
  paseo.addAgent({
    id: "recovered-child",
    status: "running",
    updatedAt: new Date().toISOString(),
    labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": "seeded", "dsh-orchestrator.attempt": "1" },
    metadata: { "dsh-orchestrator.jobId": "seeded", "dsh-orchestrator.attempt": "1" },
  });
  paseo.addAgent({ id: "old-child", status: "idle" });
  paseo.addAgent({ id: "parent-1", status: "idle" });

  const fake = fakeServer();
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10, 20],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  try {
    await waitFor(() => daemon.budgets.length >= 1);
    // One full probe + timeline + catalog refresh + create must fit in the recovery budget.
    assert.ok(daemon.budgets.includes(90_000));
    await waitFor(() => paseo.archives.includes("old-child"));
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("resetState RPC serializes concurrent resets without losing backups", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-reset-concurrent-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [{ id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "state.json"), "{ concurrent corrupt seed", "utf8");

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  const resetRpc = fake.rpcs.get("dsh-orchestrator.reset-state")!;
  try {
    const [first, second] = (await Promise.all([resetRpc({}, { paseo: api }), resetRpc({}, { paseo: api })])) as Array<{
      canDispatch: boolean;
      persistenceError?: string | null;
      recentJobs: unknown[];
    }>;
    for (const snapshot of [first, second]) {
      assert.equal(snapshot.canDispatch, true);
      assert.equal(snapshot.persistenceError ?? null, null);
      assert.deepEqual(snapshot.recentJobs, []);
    }
    // Both resets archived their input: the corrupt seed and the clean state written by the first.
    const files = await readdir(stateDir);
    const resetBackups = files.filter((name) => name.includes(".corrupt-reset-") && name.endsWith(".bak"));
    assert.equal(resetBackups.length, 2);
    const contents = await Promise.all(resetBackups.map((name) => readFile(join(stateDir, name), "utf8")));
    assert.ok(contents.some((content) => /concurrent corrupt seed/.test(content)));
    const written = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as { jobs: Record<string, unknown>; breakers: Record<string, unknown> };
    assert.deepEqual(written.jobs, {});
    assert.deepEqual(written.breakers, {});
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("resetState RPC invalidates an in-flight recovery reconcile so the cleared job never returns", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-reset-inflight-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const modelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  paseo.models = [{ id: modelId, label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  // Seed a running job whose startup recovery reconcile will suspend on the gated child probe.
  const now = Date.now();
  const jobId = "inflight-reset";
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        [jobId]: {
          jobId,
          title: "inflight reset",
          prompt: "long task",
          originalPrompt: "long task",
          followupHistory: [],
          followupCount: 0,
          parentAgentId: "parent-1",
          workspaceId: null,
          cwd: process.cwd(),
          targetModel: DEFAULT_TARGET_MODEL,
          attempts: 1,
          triedModelIds: [modelId],
          triedSuppliers: ["tp1"],
          lastError: null,
          createdAt: now,
          updatedAt: now,
          phase: {
            kind: "running",
            runtime: { childAgentId: "inflight-child", providerId: "dsh-managed", modelId, supplier: "tp1" },
            activeAttempt: {
              providerId: "dsh-managed",
              modelId,
              supplier: "tp1",
              promptMessageId: `dsh-orch:prompt:${jobId}:1`,
              attempt: 1,
              breakerTripCount: 0,
              isProbe: false,
              startedAt: now,
            },
            resumeMessageId: null,
            afterSeq: null,
            priorTurnIds: [],
            pendingTimelineCheck: false,
            recheckAt: null,
          },
        },
      },
    }),
    "utf8",
  );
  paseo.addAgent({ id: "parent-1", status: "idle" });
  const child = paseo.addAgent({
    id: "inflight-child",
    status: "running",
    activeTurn: { turnId: "inflight-turn" },
    updatedAt: new Date(now).toISOString(),
    labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": jobId, "dsh-orchestrator.attempt": "1" },
    metadata: { "dsh-orchestrator.jobId": jobId, "dsh-orchestrator.attempt": "1" },
  });

  let probeStarted = false;
  let releaseProbe!: (snapshot: { agent: typeof child; project: null }) => void;
  const probeGate = new Promise<{ agent: typeof child; project: null }>((resolve) => { releaseProbe = resolve; });
  const baseRef = paseo.ref.bind(paseo);
  paseo.ref = (id: string) => {
    const handle = baseRef(id);
    if (id === "inflight-child") {
      handle.refresh = () => { probeStarted = true; return probeGate; };
    }
    return handle;
  };

  const fake = fakeServer();
  const cleanup = createServerContribution({
    createDaemonClient: () => new EntryDaemon() as never,
    recoveryDelaysMs: [10, 20],
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  const resetRpc = fake.rpcs.get("dsh-orchestrator.reset-state")!;
  try {
    await waitFor(() => probeStarted);

    // Reset while the recovery reconcile is suspended inside the probe RPC.
    const snapshot = (await resetRpc({}, { paseo: api })) as { canDispatch: boolean; recentJobs: unknown[] };
    assert.equal(snapshot.canDispatch, true);
    assert.deepEqual(snapshot.recentJobs, []);

    // Resume the old coroutine with a snapshot that would normally terminate the job (archived
    // child). The epoch bump must make it drop the pre-reset job instead of writing it back.
    child.archivedAt = new Date().toISOString();
    releaseProbe({ agent: child, project: null });
    await new Promise((resolve) => setTimeout(resolve, 150));

    const written = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as { jobs: Record<string, unknown> };
    assert.deepEqual(written.jobs, {});
    const after = (await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api })) as { recentJobs: unknown[] };
    assert.deepEqual(after.recentJobs, []);
  } finally {
    releaseProbe({ agent: child, project: null });
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("corrupt providers.json startup allows recovery and auto-reload after repair", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-corrupt-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [{ id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] }];
  const api = paseo.asApi();

  class EntryDaemon {
    disposed = false;
    calls = 0;
    signals: AbortSignal[] = [];
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      this.calls += 1;
      const controller = new AbortController();
      this.signals.push(controller.signal);
      return fn(api, controller.signal);
    }
    async dispose(): Promise<void> {
      this.disposed = true;
    }
  }
  const daemon = new EntryDaemon();
  const fake = fakeServer();

  const now = Date.now();
  const modelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        seeded: {
          jobId: "seeded",
          title: "seeded",
          prompt: "seeded prompt",
          originalPrompt: "seeded prompt",
          followupHistory: [],
          followupCount: 0,
          parentAgentId: "parent-1",
          workspaceId: null,
          cwd: process.cwd(),
          targetModel: DEFAULT_TARGET_MODEL,
          attempts: 1,
          triedModelIds: [modelId],
          triedSuppliers: ["tp1"],
          lastError: null,
          createdAt: now,
          updatedAt: now - 1_000,
          phase: {
            kind: "spawning",
            reason: "failover",
            replacingChildId: "old-child",
            attempt: {
              providerId: "dsh-managed",
              modelId,
              supplier: "tp1",
              promptMessageId: "dsh-orch:prompt:seeded:1",
              attempt: 1,
              breakerTripCount: 0,
              isProbe: false,
              startedAt: now,
            },
          },
        },
      },
    }),
    "utf8",
  );
  paseo.addAgent({
    id: "recovered-child",
    status: "running",
    updatedAt: new Date().toISOString(),
    labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": "seeded", "dsh-orchestrator.attempt": "1" },
    metadata: { "dsh-orchestrator.jobId": "seeded", "dsh-orchestrator.attempt": "1" },
  });
  paseo.addAgent({ id: "old-child", status: "idle" });

  const providersFilePath = join(stateDir, "providers.json");
  const secretsFilePath = join(stateDir, "secrets.json");
  await writeFile(providersFilePath, "{ not json", "utf8");
  await writeFile(secretsFilePath, "{}", "utf8");

  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10, 20],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    await waitFor(() => daemon.calls >= 1 && paseo.archives.includes("old-child"));
    assert.ok(daemon.calls >= 1, "recovery watchdog should run with corrupt providers.json");
    assert.ok(paseo.archives.includes("old-child"), "old child should be archived during recovery");

    const registry = (await fake.rpcs.get("dsh-orchestrator.suppliers.get")!({}, { paseo: api })) as {
      loadError: string | null;
      suppliers: unknown[];
    };
    assert.ok(registry.loadError, "getSupplierRegistry should report loadError when providers.json is corrupt");
    assert.equal(registry.suppliers.length, 0, "suppliers should be empty when providers.json is corrupt");

    await assert.rejects(
      () => fake.rpcs.get("dsh-orchestrator.suppliers.export-json")!({ includeSecrets: false }, { paseo: api }),
      /读取供应商配置失败/,
      "exportSuppliersJson should reject while providers.json is corrupt",
    );

    const validDoc = {
      version: 1,
      suppliers: [
        {
          id: "tp1",
          displayName: "Test Provider",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://tp1.example.com/v1",
          compatPreset: "qwen_compat",
          compat: {},
          headers: {},
          models: [{ id: "qwen4-max", name: "Qwen 4 Max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text"], reasoningEfforts: false }],
        },
      ],
      routingRoles: { defaultModel: "qwen4-max", fastModel: "", complexModel: "" },
    };
    await writeFile(providersFilePath, JSON.stringify(validDoc), "utf8");

    const registryAfter = (await fake.rpcs.get("dsh-orchestrator.suppliers.get")!({}, { paseo: api })) as {
      loadError: string | null;
      suppliers: { id: string }[];
      hasActiveManagedSuppliers: boolean;
    };
    assert.equal(registryAfter.loadError, null, "loadError should be cleared after repair");
    assert.equal(registryAfter.suppliers.length, 1, "repaired supplier should be returned");
    assert.equal(registryAfter.suppliers[0]!.id, "tp1");
    assert.equal(registryAfter.hasActiveManagedSuppliers, true);

    const upsertRes = (await fake.rpcs.get("dsh-orchestrator.suppliers.upsert")!(
      {
        supplier: {
          id: "tp2",
          displayName: "Second Provider",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://tp2.example.com/v1",
          compatPreset: "qwen_compat",
          compat: {},
          headers: {},
          models: [{ id: "qwen4-max", name: "Qwen 4 Max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text"], reasoningEfforts: false }],
        },
        apiKey: "sk-test",
      },
      { paseo: api },
    )) as { registry: { suppliers: unknown[] } };
    assert.equal(upsertRes.registry.suppliers.length, 2, "upsertSupplier should add a new supplier after repair");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

function minimalStateJson(breakers: Record<string, unknown>) {
  return JSON.stringify({ version: 1, breakers, jobs: {} });
}

function makeBreakerEntry(modelId: string, supplier: string, modelName: string): Record<string, unknown> {
  return {
    modelId,
    supplier,
    modelName,
    state: "open",
    tripKind: "quota",
    trippedAt: 1000,
    resetAt: 2000,
    lastError: "quota",
    tripCount: 1,
    consecutiveBurstTrips: 0,
    probeInFlightJobId: null,
    probeLeaseExpiresAt: null,
    lastSuccessAt: null,
  };
}

function createEntryTestDeps(home: string) {
  const paseo = new FakePaseo();
  const api = paseo.asApi();
  const fake = fakeServer();
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  return { paseo, api, fake, stateDir };
}

test("getSnapshot in legacy mode prunes stale breakers after a successful catalog refresh", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-prune-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { paseo, api, fake, stateDir } = createEntryTestDeps(home);

  const activeModelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  const staleModelId = JSON.stringify(["tp1", "gone-model"]);
  paseo.models = [
    { id: activeModelId, label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }] },
  ];

  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    minimalStateJson({
      [activeModelId]: makeBreakerEntry(activeModelId, "tp1", DEFAULT_TARGET_MODEL),
      [staleModelId]: makeBreakerEntry(staleModelId, "tp1", "gone-model"),
    }),
    "utf8",
  );

  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const stateStore = new StateStore(join(stateDir, "state.json"));
  const cleanup = createServerContribution({
    stateStore,
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    const snapshot = (await fake.rpcs.get(getSnapshot.name)!({ refreshModels: true }, { paseo: api })) as Record<string, unknown>;
    assert.ok((snapshot.availableModels as unknown[]).length > 0, "catalog should contain active model");

    // 派单 154-A：等待 StateStore 写队列的明确完成信号，不靠每 10ms 轮询读 state.json。
    // Windows 上轮询读会与原子替换 rename 冲突（EPERM），测试自身会制造原本要观测的写盘失败。
    await stateStore.flush();
    const state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    assert.ok(state.breakers[activeModelId], "active model breaker should be kept");
    assert.equal(state.breakers[staleModelId], undefined, "stale model breaker should be pruned");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("154-A: catalog-refresh prune waits for a delayed state load and never runs against the unloaded empty store", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-delayed-load-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { paseo, api, fake, stateDir } = createEntryTestDeps(home);
  const statePath = join(stateDir, "state.json");
  const activeModelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  const staleModelId = JSON.stringify(["tp1", "gone-model"]);
  paseo.models = [{ id: activeModelId, label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }] }];
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    statePath,
    JSON.stringify({
      version: 1,
      quotaResetPolicy: "monthly_day1_00",
      breakers: {
        [activeModelId]: makeBreakerEntry(activeModelId, "tp1", DEFAULT_TARGET_MODEL),
        [staleModelId]: makeBreakerEntry(staleModelId, "tp1", "gone-model"),
      },
      jobs: {},
    }),
    "utf8",
  );
  let releaseLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  let loadResolved = false;
  let pruneWrites = 0;
  let pruneWriteBeforeLoadResolved = false;
  const stateStore = new StateStore(statePath, {
    readFile: async (path, encoding) => {
      await loadGate;
      const value = await readFile(path, encoding);
      loadResolved = true;
      return value;
    },
    writeFile: async (targetPath, data, encoding) => {
      pruneWrites += 1;
      if (!loadResolved) pruneWriteBeforeLoadResolved = true;
      return writeFile(targetPath, data, encoding);
    },
  });
  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const cleanup = createServerContribution({
    stateStore,
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  try {
    const pending = fake.rpcs.get(getSnapshot.name)!({ refreshModels: true }, { paseo: api }) as Promise<Record<string, unknown>>;
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(loadResolved, false, "state load is still deliberately held by the test gate");
    assert.equal(pruneWrites, 0, "no prune persistence may start while state load is pending");
    releaseLoad();
    const snapshot = await pending;
    await stateStore.flush();
    assert.ok((snapshot.availableModels as unknown[]).length > 0, "catalog should contain active model");
    assert.equal(loadResolved, true, "state load must have completed before getSnapshot resolved");
    assert.equal(pruneWriteBeforeLoadResolved, false, "prune must never write against the pre-load empty state");
    assert.equal(pruneWrites, 1, "catalog-refresh prune should persist exactly once after the delayed load");
    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    assert.ok(persisted.breakers[activeModelId], "active model breaker should be kept");
    assert.equal(persisted.breakers[staleModelId], undefined, "stale model breaker should be pruned after delayed load");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("154-A: transient prune persist failure logs a throttled sanitized warning, keeps durable state, and the next refresh retries and resets the streak", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-prune-write-fail-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { paseo, api, fake, stateDir } = createEntryTestDeps(home);
  const statePath = join(stateDir, "state.json");
  const activeModelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  const staleModelId = JSON.stringify(["tp1", "gone-model"]);
  paseo.models = [{ id: activeModelId, label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }] }];
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    statePath,
    JSON.stringify({
      version: 1,
      quotaResetPolicy: "monthly_day1_00",
      breakers: {
        [activeModelId]: makeBreakerEntry(activeModelId, "tp1", DEFAULT_TARGET_MODEL),
        [staleModelId]: makeBreakerEntry(staleModelId, "tp1", "gone-model"),
      },
      jobs: {},
    }),
    "utf8",
  );
  let failWritesRemaining = 0;
  let writeAttempts = 0;
  const stateStore = new StateStore(statePath, {
    retryDelaysMs: [0, 0, 0],
    writeFile: async (targetPath, data, encoding) => {
      writeAttempts += 1;
      if (failWritesRemaining > 0) {
        failWritesRemaining -= 1;
        throw Object.assign(new Error("EPERM: injected transient rename lock at C:\\Users\\synthetic-154a\\AppData\\Local\\Temp\\state.tmp"), { code: "EPERM" });
      }
      return writeFile(targetPath, data, encoding);
    },
  });
  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const cleanup = createServerContribution({
    stateStore,
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((value) => (typeof value === "string" ? value : String(value))).join(" "));
  };
  const pruneWarnings = () => warnings.filter((line) => line.includes("Stale breaker prune persist failed"));
  const refresh = async (): Promise<void> => {
    await fake.rpcs.get(getSnapshot.name)!({ refreshModels: true }, { paseo: api });
    await stateStore.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  try {
    failWritesRemaining = 4; // 1 initial write + 3 bounded retries, all hit the injected transient lock.
    await refresh();
    assert.equal(writeAttempts, 4, "one prune persist should consume the initial attempt plus three retries");
    const failedState = JSON.parse(await readFile(statePath, "utf8"));
    assert.ok(failedState.breakers[activeModelId], "active model breaker must survive a failed prune");
    assert.ok(failedState.breakers[staleModelId], "failed prune must leave durable state untouched");
    assert.equal(Object.hasOwn(stateStore.current.breakers, staleModelId), true, "failed prune must leave in-memory state untouched");
    assert.equal(stateStore.isDegraded, false, "one transient failure must not trip runtime degradation");
    assert.equal(pruneWarnings().length, 1, "first prune persist failure must be logged once, not swallowed");
    assert.ok(pruneWarnings()[0]!.includes("[dsh-orchestrator] Stale breaker prune persist failed (x1):"), "warning carries module prefix and failure count");
    assert.ok(pruneWarnings()[0]!.includes("EPERM"), "warning keeps the transient failure reason");
    assert.ok(!pruneWarnings()[0]!.includes("synthetic-154a"), "warning must sanitize private paths");
    assert.ok(pruneWarnings()[0]!.length <= 320, "warning must be length-capped");

    failWritesRemaining = 0;
    await refresh();
    const retriedState = JSON.parse(await readFile(statePath, "utf8"));
    assert.ok(retriedState.breakers[activeModelId], "active model breaker should be kept after retry");
    assert.equal(retriedState.breakers[staleModelId], undefined, "next catalog refresh must retry and persist the prune");
    assert.equal(pruneWarnings().length, 1, "successful retry must not emit another failure warning");
    assert.equal(stateStore.isDegraded, false, "successful retry keeps store healthy");

    // 成功清理后旧 stale key 已不存在；经公开写入口重新放入一个 stale breaker，才能再次触发 prune 写盘失败以验证成功已重置连续失败计数。
    await stateStore.saveBreakerMutation((draft) => {
      draft[staleModelId] = makeBreakerEntry(staleModelId, "tp1", "gone-model") as never;
    });
    failWritesRemaining = 4;
    await refresh();
    assert.equal(pruneWarnings().length, 2, "a failure after a success is logged again as a new streak");
    assert.ok(pruneWarnings()[1]!.includes("(x1)"), "successful retry resets the throttled failure streak to x1");
  } finally {
    console.warn = originalWarn;
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("getSnapshot does not prune breakers when catalog refresh errors or returns empty", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-no-prune-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { paseo, api, fake, stateDir } = createEntryTestDeps(home);

  const activeModelId = JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]);
  const staleModelId = JSON.stringify(["tp1", "gone-model"]);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    minimalStateJson({
      [activeModelId]: makeBreakerEntry(activeModelId, "tp1", DEFAULT_TARGET_MODEL),
      [staleModelId]: makeBreakerEntry(staleModelId, "tp1", "gone-model"),
    }),
    "utf8",
  );

  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    paseo.catalogError = "catalog failed";
    let snapshot = (await fake.rpcs.get(getSnapshot.name)!({ refreshModels: true }, { paseo: api })) as Record<string, unknown>;
    assert.equal((snapshot.availableModels as unknown[]).length, 0, "catalog should be empty on error");

    await new Promise((resolve) => setTimeout(resolve, 50));
    let state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    assert.ok(state.breakers[activeModelId], "breakers should be preserved on catalog error");
    assert.ok(state.breakers[staleModelId], "stale breakers should be preserved on catalog error");

    paseo.catalogError = null;
    paseo.models = [];
    snapshot = (await fake.rpcs.get(getSnapshot.name)!({ refreshModels: true }, { paseo: api })) as Record<string, unknown>;
    assert.equal((snapshot.availableModels as unknown[]).length, 0, "catalog should be empty when provider returns empty list");

    await new Promise((resolve) => setTimeout(resolve, 50));
    state = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8"));
    assert.ok(state.breakers[activeModelId], "breakers should be preserved on empty catalog");
    assert.ok(state.breakers[staleModelId], "stale breakers should be preserved on empty catalog");
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("importSuppliersJson RPC returns strippedApiKeyEnvCount for external bundles", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-import-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { paseo, api, fake } = createEntryTestDeps(home);

  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    const bundle = {
      version: 1,
      exportedAt: 1,
      includeSecrets: false,
      suppliers: [
        {
          id: "ext",
          displayName: "External",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://ext.example.com/v1",
          compatPreset: "qwen_compat",
          compat: {},
          headers: {},
          models: [{ id: "qwen4-max", name: "Qwen 4 Max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text"], reasoningEfforts: false }],
          apiKeyEnv: "DSH_EXT_KEY",
        },
      ],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };
    const res = (await fake.rpcs.get(importSuppliersJson.name)!({ json: JSON.stringify(bundle), mode: "merge" }, { paseo: api })) as { importedCount: number; strippedApiKeyEnvCount: number; registry: { suppliers: { apiKeyEnv?: string }[] } };
    assert.equal(res.importedCount, 1);
    assert.equal(res.strippedApiKeyEnvCount, 1);
    assert.equal(res.registry.suppliers[0]!.apiKeyEnv, undefined);
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("testSupplierConnection/fetchSupplierModels enforce same-origin saved-key reuse; dispose drains supplierStore", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-origin-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { api, fake } = createEntryTestDeps(home);

  const seenAuthA: Array<string | undefined> = [];
  const seenAuthB: Array<string | undefined> = [];
  const makeModelsServer = (seen: Array<string | undefined>) =>
    createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      seen.push(typeof req.headers.authorization === "string" ? req.headers.authorization : undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-a" }] }));
    });
  const serverA = makeModelsServer(seenAuthA);
  const serverB = makeModelsServer(seenAuthB);
  await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", () => resolve()));
  await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", () => resolve()));
  const portA = (serverA.address() as AddressInfo).port;
  const portB = (serverB.address() as AddressInfo).port;

  const supplierStore = new SupplierStore({
    providersFilePath: join(home, "providers.json"),
    secretsFilePath: join(home, "secrets.json"),
  });
  await supplierStore.load();
  const makeOriginSupplier = (id: string, baseURL: string): ManagedSupplierConfig => ({
    id,
    displayName: id,
    enabled: true,
    api: "openai-completions" as const,
    baseURL,
    compatPreset: "qwen_compat" as const,
    compat: {},
    headers: {},
    models: [{ id: "qwen4-max", name: "Qwen 4 Max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text"], reasoningEfforts: false }],
  });
  await supplierStore.upsertSupplier({
    supplier: makeOriginSupplier("tp-origin", `http://127.0.0.1:${portA}/v1`),
    apiKey: "sk-saved-origin-secret",
  });

  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    supplierStore,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  let cleanedUp = false;
  const runCleanup = async () => {
    if (!cleanedUp) {
      cleanedUp = true;
      await cleanup();
    }
  };

  try {
    const testRpc = fake.rpcs.get(testSupplierConnection.name)!;
    const fetchRpc = fake.rpcs.get(fetchSupplierModels.name)!;

    // 同 origin 改路径：沿用本机已存密钥。
    const same = (await testRpc({ baseURL: `http://127.0.0.1:${portA}/alt/v1`, supplierId: "tp-origin" }, { paseo: api })) as { ok: boolean; error: string | null };
    assert.equal(same.ok, true);
    assert.equal(seenAuthA.at(-1), "Bearer sk-saved-origin-secret");

    // 跨 origin 且未提供新密钥：拒绝测试，旧密钥绝不发往新地址。
    const cross = (await testRpc({ baseURL: `http://127.0.0.1:${portB}/v1`, supplierId: "tp-origin" }, { paseo: api })) as { ok: boolean; error: string | null };
    assert.equal(cross.ok, false);
    assert.match(cross.error ?? "", /修改服务器地址后请重新填写 API Key 再测试/);
    assert.equal(seenAuthB.length, 0);
    await assert.rejects(
      fetchRpc({ baseURL: `http://127.0.0.1:${portB}/v1`, supplierId: "tp-origin" }, { paseo: api }),
      /修改服务器地址后请重新填写 API Key 再测试/,
    );
    assert.equal(seenAuthB.length, 0);

    // 显式传入新密钥：允许跨 origin 测试。
    const crossNew = (await testRpc({ baseURL: `http://127.0.0.1:${portB}/v1`, supplierId: "tp-origin", apiKey: "sk-explicit-new-key" }, { paseo: api })) as { ok: boolean };
    assert.equal(crossNew.ok, true);
    assert.equal(seenAuthB.at(-1), "Bearer sk-explicit-new-key");

    // fetchSupplierModels 同 origin 同样沿用已存密钥。
    const fetched = (await fetchRpc({ baseURL: `http://127.0.0.1:${portA}/v1`, supplierId: "tp-origin" }, { paseo: api })) as { models: unknown[] };
    assert.equal(fetched.models.length, 1);
    assert.equal(seenAuthA.at(-1), "Bearer sk-saved-origin-secret");

    // 卸载清理必须排空并密封注入的 supplierStore。
    // 立即挂捕获：在途写可能被停机守卫拒绝，拒绝必须同步有 handler，避免 unhandledRejection。
    const pending = supplierStore.upsertSupplier({
      supplier: makeOriginSupplier("tp-drain", `http://127.0.0.1:${portA}/v1`),
    }).catch(() => undefined);
    await runCleanup();
    assert.equal(supplierStore.isDisposed, true);
    await pending;
    await assert.rejects(
      supplierStore.upsertSupplier({ supplier: makeOriginSupplier("tp-after", `http://127.0.0.1:${portA}/v1`) }),
      /disposed/,
    );
  } finally {
    await runCleanup().catch(() => undefined);
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
    await new Promise<void>((resolve) => serverA.close(() => resolve()));
    await new Promise<void>((resolve) => serverB.close(() => resolve()));
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("testSupplierConnection/fetchSupplierModels backfill [REDACTED] header placeholders same-origin and never send them literally", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-redacted-headers-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const { api, fake } = createEntryTestDeps(home);

  type SeenHeaders = Record<string, string | string[] | undefined>;
  const seenA: SeenHeaders[] = [];
  const seenB: SeenHeaders[] = [];
  const makeModelsServer = (seen: SeenHeaders[]) =>
    createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      seen.push({ ...req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-a" }] }));
    });
  const serverA = makeModelsServer(seenA);
  const serverB = makeModelsServer(seenB);
  await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", () => resolve()));
  await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", () => resolve()));
  const portA = (serverA.address() as AddressInfo).port;
  const portB = (serverB.address() as AddressInfo).port;

  const supplierStore = new SupplierStore({
    providersFilePath: join(home, "providers.json"),
    secretsFilePath: join(home, "secrets.json"),
  });
  await supplierStore.load();
  await supplierStore.upsertSupplier({
    supplier: {
      id: "tp-headers",
      displayName: "tp-headers",
      enabled: true,
      api: "openai-completions" as const,
      baseURL: `http://127.0.0.1:${portA}/v1`,
      compatPreset: "qwen_compat" as const,
      compat: {},
      headers: { "x-api-key": "sk-header-secret-origin", "X-Trace": "stored-trace" },
      models: [{ id: "qwen4-max", name: "Qwen 4 Max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text"], reasoningEfforts: false }],
    },
    apiKey: "sk-saved-key",
  });

  const daemon = { switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} };
  const cleanup = createServerContribution({
    createDaemonClient: () => daemon as never,
    supplierStore,
    recoveryDelaysMs: [10_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);

  try {
    const testRpc = fake.rpcs.get(testSupplierConnection.name)!;
    const fetchRpc = fake.rpcs.get(fetchSupplierModels.name)!;

    // 同 origin：占位符回填本机已存敏感头原值；非占位头照常透传。
    const same = (await testRpc(
      { baseURL: `http://127.0.0.1:${portA}/v1`, supplierId: "tp-headers", headers: { "x-api-key": "[REDACTED]", "X-Trace": "t1" } },
      { paseo: api },
    )) as { ok: boolean; error: string | null };
    assert.equal(same.ok, true, same.error ?? undefined);
    assert.equal(seenA.at(-1)!["x-api-key"], "sk-header-secret-origin", "same-origin placeholder must backfill the stored header");
    assert.equal(seenA.at(-1)!["x-trace"], "t1");

    const fetched = (await fetchRpc(
      { baseURL: `http://127.0.0.1:${portA}/v1`, supplierId: "tp-headers", headers: { "x-api-key": "[REDACTED]" } },
      { paseo: api },
    )) as { models: unknown[] };
    assert.equal(fetched.models.length, 1);
    assert.equal(seenA.at(-1)!["x-api-key"], "sk-header-secret-origin");

    // 跨 origin（显式新密钥）：占位符绝不回填本机敏感头，也绝不字面发送。
    const cross = (await testRpc(
      { baseURL: `http://127.0.0.1:${portB}/v1`, supplierId: "tp-headers", apiKey: "sk-explicit-new-key", headers: { "x-api-key": "[REDACTED]" } },
      { paseo: api },
    )) as { ok: boolean };
    assert.equal(cross.ok, true);
    assert.equal(seenB.at(-1)!["x-api-key"], undefined, "cross-origin placeholder must be dropped, not backfilled");

    // fetchSupplierModels 跨 origin 同样丢弃占位符（显式新密钥允许请求本身）。
    const crossFetch = (await fetchRpc(
      { baseURL: `http://127.0.0.1:${portB}/v1`, supplierId: "tp-headers", apiKey: "sk-explicit-new-key", headers: { "x-api-key": "[REDACTED]" } },
      { paseo: api },
    )) as { models: unknown[] };
    assert.equal(crossFetch.models.length, 1);
    assert.equal(seenB.at(-1)!["x-api-key"], undefined, "cross-origin fetch must drop the placeholder, not backfill");

    // 无 supplierId（新建草稿）：占位符同样丢弃。
    const anonymous = (await testRpc(
      { baseURL: `http://127.0.0.1:${portB}/v1`, headers: { "x-api-key": "[REDACTED]" } },
      { paseo: api },
    )) as { ok: boolean };
    assert.equal(anonymous.ok, true);
    assert.equal(seenB.at(-1)!["x-api-key"], undefined);

    for (const headers of [...seenA, ...seenB]) {
      assert.notEqual(headers["x-api-key"], "[REDACTED]", "the literal placeholder must never reach an upstream");
    }
    assert.equal(seenB.some((headers) => headers["x-api-key"] === "sk-header-secret-origin"), false, "stored secret must never reach the cross-origin server");
  } finally {
    await cleanup().catch(() => undefined);
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
    await new Promise<void>((resolve) => serverA.close(() => resolve()));
    await new Promise<void>((resolve) => serverB.close(() => resolve()));
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("entry wires server.notifications into the engine: failover exhaustion pushes the user", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-notify-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [
    { id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] },
    { id: JSON.stringify(["tp2", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp2" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] },
  ];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    const opened = (await fake.hooks.get("agent.open.before")!({ request: openRequest() }, { paseo: api, signal: new AbortController().signal })) as {
      tools: Array<{ name: string; execute: Handler }>;
    };
    const dispatch = opened.tools.find((tool) => tool.name === "dsh_dispatch")!;
    const context = { agent: parentAgent, paseo: api, signal: new AbortController().signal };
    const dispatched = (await dispatch.execute({ title: "entry exhaustion", prompt: "do work" }, context)) as { structuredContent: { status: string; jobId: string } };
    assert.equal(dispatched.structuredContent.status, "dispatched");
    const jobId = dispatched.structuredContent.jobId;
    const childId = [...paseo.agents.keys()].find((id) => id !== "parent-1")!;
    const child = paseo.agents.get(childId)!;
    const turnAfter = fake.hooks.get("agent.turn.after")!;
    const hookPayload = (turnId: string) => ({
      agent: {
        id: childId,
        workspaceId: null,
        parentAgentId: "parent-1",
        provider: "dsh-managed",
        cwd: process.cwd(),
        title: "worker",
        background: false,
        metadata: child.metadata,
      },
      turnId,
      outcome: { kind: "failed", error: { message: "429 insufficient_quota" } },
    });

    // Turn 1 trips tp1 and fails over to tp2 in place; no user push yet.
    await turnAfter(hookPayload("turn-1"), { paseo: api, signal: new AbortController().signal });
    assert.equal(fake.notificationCalls.length, 0);
    // Turn 2 trips tp2; every supplier is open -> all_exhausted terminal -> official user push.
    await turnAfter(hookPayload("turn-2"), { paseo: api, signal: new AbortController().signal });
    await waitFor(() => fake.notificationCalls.length > 0);
    assert.equal(fake.notificationCalls.length, 1);
    const call = fake.notificationCalls[0]!;
    assert.equal(call.key, `dsh-orch:all-exhausted:${jobId}:r0`);
    assert.deepEqual(call.open, { type: "agent", agentId: "parent-1" });
    assert.match(String(call.title), /全源耗尽/);
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("B-DSH-2: entry registers the pool usage source default-off and the settings gate toggles it dynamically", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-usage-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  const api = paseo.asApi();
  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (paseoApi: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }
  const fake = fakeServer();
  const cleanup = createServerContribution({
    createDaemonClient: () => new EntryDaemon() as never,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  try {
    const source = fake.getUsageSource() as {
      id: string;
      label: string;
      provider: string;
      providers: string[];
      refresh: string;
      cacheTtlMs: number;
      discover: (scope: { kind: "global" }) => Promise<Array<{ key: string }>>;
      fetch: (input: { mode: "pool" }) => Promise<{ status: string; windows?: unknown[] }>;
    };
    assert.ok(source, "registerUsageSource must be called at entry");
    assert.equal(source.id, "dsh-orchestrator-pool");
    assert.equal(source.label, "DeepSeek Harness (DSH)");
    assert.equal(source.provider, "dsh-managed");
    assert.deepEqual(source.providers, ["dsh-managed"]);
    assert.equal(source.refresh, "automatic");
    assert.equal(source.cacheTtlMs, 60_000);

    // 默认态（usagePanelEnabled=false）：零条目、零拉取。
    assert.deepEqual(await source.discover({ kind: "global" }), []);

    // 打开开关并经 RPC 刷新设置门：同一注册实例动态生效，无需重启插件。
    fake.setReady({ usagePanelEnabled: true });
    await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api });
    const accounts = await source.discover({ kind: "global" });
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]!.key, "dsh-pool");
    const report = await source.fetch({ mode: "pool" });
    assert.equal(report.status, "available");
    assert.deepEqual(report.windows, [], "无数值余量：windows 恒为空");

    // 关闭开关：立即回到零条目。
    fake.setReady({ usagePanelEnabled: false });
    await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api });
    assert.deepEqual(await source.discover({ kind: "global" }), []);
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

// 派单 143-A DSH03：原生用量面板“当前活跃路由”必须报告实际调度模型（唯一 resolveSchedulingModel
// 产出的 DeepSeek），而不是供应商设置里保留给手动新会话的旧 defaultModel=qwen4-max。
test("DSH03: 旧 defaultModel=qwen4-max 时用量面板活跃路由报告实际调度 DeepSeek，指定旧版 DeepSeek 时跟随指定", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-usage-route-"));
  assert.ok(home.startsWith(tmpdir()), "测试临时目录必须位于系统临时目录下");
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const supplierStore = new SupplierStore({
    providersFilePath: join(home, "providers.json"),
    secretsFilePath: join(home, "secrets.json"),
  });
  try {
    await supplierStore.load();
    const modelIds = ["qwen4-max", "glm-5.3", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214"];
    await supplierStore.upsertSupplier({
      supplier: {
        id: "tp-a",
        displayName: "TP A",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://tp-a.invalid/v1",
        compatPreset: "deepseek_official",
        compat: compatForPreset("deepseek_official"),
        headers: {},
        models: modelIds.map((modelId) => {
          const model = inferModelDefaults(modelId);
          return {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            reasoningEfforts: model.reasoningEfforts,
          };
        }),
      },
      apiKey: "sk-entry-usage-route-test",
    });
    await supplierStore.updateRoutingRoles({
      defaultModel: "qwen4-max",
      fastModel: "qwen4-max",
      complexModel: "qwen4-max",
      schedulingModel: "",
    } as never);
    assert.equal(supplierStore.resolveEffectiveDefaultModelName(), "qwen4-max", "手动默认仍为旧 qwen4-max");

    const paseo = new FakePaseo();
    const api = paseo.asApi();
    class EntryDaemon {
      async switchAgentModelInPlace(): Promise<void> {}
      async withPaseoApi<T>(fn: (paseoApi: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
        return fn(api, new AbortController().signal);
      }
      async dispose(): Promise<void> {}
    }
    const fake = fakeServer();
    const cleanup = createServerContribution({
      createDaemonClient: () => new EntryDaemon() as never,
      createAclCleanupScheduler: noopAclCleanupScheduler,
      supplierStore,
    })(fake.server);
    try {
      fake.setReady({ usagePanelEnabled: true });
      await fake.rpcs.get(getSnapshot.name)!({}, { paseo: api });
      const source = fake.getUsageSource() as {
        fetch: (input: { mode: "pool" }) => Promise<{ status: string; details?: Array<{ id: string; label?: string; value: string }> }>;
      };
      const routeValue = async (): Promise<string> => {
        const report = await source.fetch({ mode: "pool" });
        assert.equal(report.status, "available");
        const route = (report.details ?? []).find((detail) => detail.id === "pool_route");
        assert.equal(route?.label, "当前活跃路由");
        return route?.value ?? "";
      };

      // 自动调度：目录现有最新 DeepSeek 为 1214；旧 defaultModel=qwen4-max 不得出现在活跃路由。
      const autoRoute = await routeValue();
      assert.match(autoRoute, /deepseek-v4\.1-flash-1214/);
      assert.match(autoRoute, /可用 1\/1 供应商/);
      assert.equal(autoRoute.includes("qwen"), false, `活跃路由误报旧手动默认：${autoRoute}`);
      assert.equal(autoRoute.includes("glm"), false);
      assert.equal(supplierStore.resolveEffectiveDefaultModelName(), "qwen4-max", "报告不得改写手动默认");

      // 设置显式指定可用旧版 DeepSeek：面板随真实调度解析报告 1017，而不是最新的 1214。
      await supplierStore.updateRoutingRoles({
        defaultModel: "qwen4-max",
        fastModel: "qwen4-max",
        complexModel: "qwen4-max",
        schedulingModel: "deepseek-v4.1-flash-1017",
      } as never);
      const specifiedRoute = await routeValue();
      assert.match(specifiedRoute, /deepseek-v4\.1-flash-1017/);
      assert.equal(specifiedRoute.includes("1214"), false, `指定旧版 DeepSeek 未生效：${specifiedRoute}`);
      assert.equal(supplierStore.resolveEffectiveDefaultModelName(), "qwen4-max");
    } finally {
      await cleanup();
    }
  } finally {
    await supplierStore.dispose();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    const realHome = join(home);
    assert.ok(realHome.startsWith(tmpdir()));
    await rm(realHome, { recursive: true, force: true });
  }
});

// 派单 141：dsh_dispatch / dsh_followup 不再暴露 model 入参（旧调用多余键被剥离且不报错）；
// 描述只保留 DeepSeek 固定模型 + 推理等级决策，不写死带日期的模型名。覆盖池状态工具可用/禁用两态。
test("dsh_dispatch/followup schemas drop model and descriptions carry only fixed-DeepSeek thinking guidance", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-desc-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = [
    { id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] },
  ];
  const api = paseo.asApi();

  class EntryDaemon {
    async switchAgentModelInPlace(): Promise<void> {}
    async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
      return fn(api, new AbortController().signal);
    }
    async dispose(): Promise<void> {}
  }

  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => new EntryDaemon() as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    const toolDescriptions = async (disabledTools: string[] = []) => {
      const request = { ...openRequest(), capabilities: { tools: true, disabledTools, appendSystemPrompt: true, mcpServers: false } };
      const opened = (await fake.hooks.get("agent.open.before")!({ request }, { paseo: api, signal: new AbortController().signal })) as {
        tools: Array<{ name: string; description?: string; input: unknown }>;
      };
      const dispatch = opened.tools.find((tool) => tool.name === "dsh_dispatch")!;
      const followup = opened.tools.find((tool) => tool.name === "dsh_followup")!;
      return {
        dispatch,
        followup,
        dispatchShape: (dispatch.input as { shape: Record<string, unknown> }).shape,
        followupShape: (followup.input as { shape: Record<string, unknown> }).shape,
      };
    };

    for (const disabled of [[], ["dsh_pool_status"]]) {
      const { dispatch, followup, dispatchShape, followupShape } = await toolDescriptions(disabled);
      assert.equal("model" in dispatchShape, false, "dsh_dispatch must not expose model");
      assert.equal("model" in followupShape, false, "dsh_followup must not expose model");
      assert.ok("thinkingOptionId" in dispatchShape && "thinkingOptionId" in followupShape);
      assert.ok("escalateFromJobId" in dispatchShape && "escalationReason" in dispatchShape, "dsh_dispatch exposes the opt-in program-verified escalation fields");
      assert.equal("escalateFromJobId" in followupShape, false, "dsh_followup cannot switch models or start an escalation");
      assert.equal("escalationReason" in followupShape, false);
      const dispatchSchema = dispatch.input as { safeParse: (value: unknown) => { success: boolean } };
      assert.equal(dispatchSchema.safeParse({ title: "t", prompt: "p", escalateFromJobId: "job-1" }).success, false, "escalateFromJobId requires escalationReason");
      assert.equal(dispatchSchema.safeParse({ title: "t", prompt: "p", escalateFromJobId: "job-1", escalationReason: "两轮未完成主体，升级千问" }).success, true);
      assert.equal(dispatchSchema.safeParse({ title: "t", prompt: "p", escalateFromJobId: "job-1", escalationReason: "长".repeat(501) }).success, false, "reason is capped at 500 chars");
      assert.equal(dispatchSchema.safeParse({ title: "t", prompt: "p", escalateFromJobId: "job-1", escalationReason: "   " }).success, false, "blank reason is rejected");
      const description = dispatch.description ?? "";
      const followupDescription = followup.description ?? "";
      assert.ok(description.includes("调度模型固定为 DeepSeek"));
      assert.ok(description.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
      assert.ok(description.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
      assert.ok(!description.includes("省略时默认 high"));
      assert.ok(description.includes("旧调用若传入 model 会被忽略且不会报错"));
      assert.ok(!/1017|1214|kimi-k2\.7-code|glm-5\.4|qwen4-max/.test(description), "no hardcoded/stale model names");
      assert.ok(!description.includes("可选 model") && !description.includes("自主选择"));
      assert.ok(description.includes("escalateFromJobId") && description.includes("escalationReason"));
      assert.ok(description.includes("escalation_rejected") && description.includes("escalation_unavailable"));
      assert.ok(description.includes("千问 max") && description.includes("qwen<版本>-max") && description.includes("第三个 DSH 模型"));
      assert.ok(followupDescription.includes("调度模型同样固定为 DeepSeek"));
      assert.ok(followupDescription.includes("只提高推理等级、不更换模型"));
      assert.ok(followupDescription.includes("钉定同一千问型号") && followupDescription.includes("escalateFromJobId"));
      assert.ok(followupDescription.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
      assert.ok(!followupDescription.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
      assert.ok(!followupDescription.includes("省略时默认 high"));
      assert.ok(!followupDescription.includes("可选 model") && !followupDescription.includes("更擅长"));
      if (disabled.includes("dsh_pool_status")) {
        assert.ok(!description.includes("dsh_pool_status"), "no pointer to a tool the session cannot call");
      } else {
        assert.ok(description.includes("dsh_pool_status") && description.includes("effectiveThinkingOptionId"), "points at the authoritative live DeepSeek status");
      }
    }
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

// DSH-03（派单 134-C，audit-133-g1 旧宿主兼容精简）：registerProvider / registerUsageSource /
// notifications 在声明底线 >=0.22.0 内必然在位（notifications 至迟 0.21.3、usage-sources v0.11.0、
// registerProvider 为 dsh-managed 核心能力），入口必须直调——缺失底线内必有 API 的宿主/替身
// 加载即失败（fail-fast），绝不 ?. 静默跳过掩盖契约违规。旧代码 ?. 静默吞掉 → 红。
test("DSH-03: a server missing registerProvider fails the load instead of silently skipping", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-dsh03-provider-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const fake = fakeServer();
    const broken = { ...(fake.server as object), registerProvider: undefined } as unknown as PluginServerContext;
    const daemon = {
      async switchAgentModelInPlace() {},
      async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>) {
        return fn(new FakePaseo().asApi(), new AbortController().signal);
      },
      async dispose() {},
    };
    assert.throws(
      () => createServerContribution({ createDaemonClient: () => daemon as never, createAclCleanupScheduler: noopAclCleanupScheduler })(broken),
      /registerProvider/,
      "缺失底线内必有的 registerProvider 必须加载即失败，不得静默跳过",
    );
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("DSH-03: a server missing registerUsageSource fails the load instead of silently skipping", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-entry-dsh03-usage-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const fake = fakeServer();
    const broken = { ...(fake.server as object), registerUsageSource: undefined } as unknown as PluginServerContext;
    const daemon = {
      async switchAgentModelInPlace() {},
      async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>) {
        return fn(new FakePaseo().asApi(), new AbortController().signal);
      },
      async dispose() {},
    };
    assert.throws(
      () => createServerContribution({ createDaemonClient: () => daemon as never, createAclCleanupScheduler: noopAclCleanupScheduler })(broken),
      /registerUsageSource/,
      "缺失底线内必有的 registerUsageSource 必须加载即失败，不得静默跳过",
    );
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("DSH-03 wiring: index.server.ts calls the three baseline APIs directly (no optional-chain/ternary degradation)", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.ok(!source.includes("registerProvider?."), "registerProvider 必须直调（底线 >=0.22.0 内必然在位）");
  assert.ok(!source.includes("registerUsageSource?."), "registerUsageSource 必须直调（底线内必然在位）");
  assert.ok(!source.includes("server.notifications ?"), "notifications 不得三元降级（至迟 0.21.3 已在位）");
  assert.ok(/userNotifications: server\.notifications/.test(source), "notifications 直读透传");
});
