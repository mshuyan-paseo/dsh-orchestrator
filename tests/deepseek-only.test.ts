import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DshOrchestrator } from "../server/engine.ts";
import { ModelCatalogCache } from "../server/models.ts";
import { buildDispatchToolDescription, buildFollowupToolDescription, buildOrchestratorPrompt } from "../server/prompt.ts";
import { StateStore, type ManagedJob } from "../server/state-store.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, DEFAULT_THINKING_OPTION } from "../shared/settings.ts";
import * as schedulingSettings from "../shared/settings.ts";
import { inferModelDefaults } from "../shared/suppliers.ts";
import { createEngineHarness, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const DS_OLD = "deepseek-v4.1-flash-1017";
const DS_NEW = "deepseek-v4.1-flash-1214";
const DS_DECLARED = ["low", "high", "max"];
interface RolesView {
  defaultModel: string;
  fastModel: string;
  complexModel: string;
  schedulingModel?: string;
}

/** 两仓唯一共用分级文字的固定 SHA-256（派单 154-A）；不在测试里抄写文案。 */
const DSH_THINKING_TIERS_SHA256 = "ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e";

function entry(supplier: string, modelName: string, levels: readonly string[] = DS_DECLARED) {
  return {
    id: JSON.stringify([supplier, modelName]),
    label: modelName,
    metadata: { group: supplier },
    thinkingOptions: levels.map((id) => ({ id })),
  };
}

const modelId = (supplier: string, modelName: string) => JSON.stringify([supplier, modelName]);

function hookAgent(state: Pick<FakeAgentState, "id" | "metadata">) {
  return {
    id: state.id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: "dsh-managed/deepseek",
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: state.metadata as never,
  };
}

function tripAll(harness: EngineHarness, ids: readonly string[], tripKind: "quota" | "rate_limit" = "quota") {
  const now = Date.now();
  for (const id of ids) {
    const parsed = JSON.parse(id) as [string, string];
    harness.store.current.breakers[id] = {
      modelId: id,
      supplier: parsed[0],
      modelName: parsed[1],
      state: "open",
      tripKind,
      trippedAt: now - 1_000,
      resetAt: now + 120_000,
      lastError: "quota exhausted",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
  }
}

async function withSupplierStore<T>(
  fn: (store: SupplierStore, dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-deepseek-store-"));
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  try {
    return await fn(store, dir);
  } finally {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

function legacyTerminalJob(jobId: string, childId: string, modelName: string): ManagedJob {
  const now = Date.now();
  return {
    jobId,
    title: "legacy job",
    prompt: "original task",
    originalPrompt: "original task",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent-1",
    workspaceId: null,
    cwd: process.cwd(),
    targetModel: modelName,
    requestedThinkingOptionId: "high",
    attempts: 1,
    triedModelIds: [modelId("tp1", modelName)],
    triedSuppliers: ["tp1"],
    lastError: null,
    createdAt: now,
    updatedAt: now,
    phase: {
      kind: "terminal",
      status: "completed",
      runtime: { childAgentId: childId, providerId: "dsh-managed", modelId: modelId("tp1", modelName), supplier: "tp1", thinkingOptionId: "high" },
      finishedAt: now,
      notification: null,
      notificationFailedAt: null,
      notificationError: null,
    },
  };
}

function legacyRunningJob(jobId: string, childId: string, modelName: string): ManagedJob {
  const now = Date.now();
  const runtime = { childAgentId: childId, providerId: "dsh-managed", modelId: modelId("tp1", modelName), supplier: "tp1", thinkingOptionId: "high" };
  const attempt = {
    providerId: "dsh-managed",
    modelId: modelId("tp1", modelName),
    supplier: "tp1",
    promptMessageId: `dsh-orch:prompt:${jobId}:1`,
    attempt: 1,
    breakerTripCount: 0,
    isProbe: false,
    startedAt: now - 10_000,
  };
  return {
    jobId,
    title: "legacy running job",
    prompt: "original task",
    originalPrompt: "original task",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent-1",
    workspaceId: null,
    cwd: process.cwd(),
    targetModel: modelName,
    requestedThinkingOptionId: "high",
    attempts: 1,
    triedModelIds: [attempt.modelId],
    triedSuppliers: ["tp1"],
    lastError: null,
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
    phase: {
      kind: "running",
      runtime,
      activeAttempt: attempt,
      resumeMessageId: null,
      afterSeq: null,
      priorTurnIds: [],
      pendingTimelineCheck: false,
      recheckAt: null,
    },
  };
}

test("派发固定选 DeepSeek：目录含 qwen/glm/deepseek 时传旧 model 不改变结果、不报错且返回实际模型", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      entry("tp2", "glm-5.4", ["low", "high", "max"]),
      entry("tp1", DS_NEW),
    ],
  });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "deepseek-only", prompt: "do work", model: "qwen4-max", thinkingOptionId: "high" } as never,
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status !== "dispatched") return;
    const actual = result as { modelId: string; supplier: string; model?: string; modelName?: string };
    assert.equal(result.modelId, modelId("tp1", DS_NEW));
    assert.equal(actual.model, DS_NEW, "返回体必须写明实际使用的模型名");
    assert.equal(actual.modelName, DS_NEW);
    assert.equal(actual.supplier, "tp1");
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, DS_NEW);
    assert.equal(harness.paseo.created.length, 1);
    const config = harness.paseo.created[0]?.config as { provider?: string; thinkingOptionId?: string };
    assert.equal(config.provider, `dsh-managed/${modelId("tp1", DS_NEW)}`);
    assert.equal(config.thinkingOptionId, "high");
    assert.equal(DEFAULT_TARGET_MODEL, "deepseek");
  } finally {
    await harness.cleanup();
  }
});

test("多个 DeepSeek 版本按确定规则取最新：语义版本优先、同版本较新日期胜出且与目录顺序无关", async () => {
  const models = [
    entry("tp1", DS_NEW),
    entry("tp1", "deepseek-v4.0-pro-1231"),
    entry("tp1", DS_OLD),
    entry("tp2", "qwen4-max", ["off", "low", "high", "xhigh"]),
  ];
  for (const order of [models, [...models].reverse()]) {
    const harness = await createEngineHarness({ models: order });
    try {
      const result = await harness.engine.dispatchJob({ title: "latest", prompt: "p" }, toolContext(harness.paseo), harness.settings);
      assert.equal(result.status, "dispatched");
      if (result.status === "dispatched") {
        assert.equal(result.modelId, modelId("tp1", DS_NEW));
        assert.equal(harness.store.getJob(result.jobId)?.targetModel, DS_NEW);
      }
    } finally {
      await harness.cleanup();
    }
  }
});

test("用户在设置中指定可用 DeepSeek 时生效，否则自动取最新；调度选择不占用手动默认字段", async () => {
  await withSupplierStore(async (store) => {
    await store.upsertSupplier({
      supplier: {
        id: "tp1",
        displayName: "TP1",
        enabled: true,
        baseURL: "https://ds.example.invalid/v1",
        models: [inferModelDefaults(DS_OLD), inferModelDefaults(DS_NEW), inferModelDefaults("qwen4-max")],
      } as never,
    });
    await store.updateRoutingRoles({
      defaultModel: "qwen4-max",
      fastModel: "qwen4-max",
      complexModel: "qwen4-max",
      schedulingModel: DS_OLD,
    } as never);
    const roles = store.getDocument().routingRoles as RolesView;
    assert.equal(roles.schedulingModel, DS_OLD);
    assert.equal(roles.defaultModel, "qwen4-max", "旧 defaultModel 保留给手动新会话默认值");
    assert.equal(store.resolveEffectiveDefaultModelName(), "qwen4-max");

    const harness = await createEngineHarness({
      models: [entry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]), entry("tp1", DS_OLD), entry("tp1", DS_NEW)],
      supplierStore: store,
    });
    try {
      const specified = await harness.engine.dispatchJob({ title: "specified", prompt: "p" }, toolContext(harness.paseo), harness.settings);
      assert.equal(specified.status, "dispatched");
      if (specified.status === "dispatched") {
        assert.equal(specified.modelId, modelId("tp1", DS_OLD));
        assert.equal(harness.store.getJob(specified.jobId)?.targetModel, DS_OLD);
      }
      // 指定的 DeepSeek 被移除/不可用时自动回到最新版本。
      await store.updateRoutingRoles({
        defaultModel: "qwen4-max",
        fastModel: "qwen4-max",
        complexModel: "qwen4-max",
        schedulingModel: "deepseek-v9.9-not-installed",
      } as never);
      const fallbackLatest = await harness.engine.dispatchJob({ title: "auto-latest", prompt: "p" }, toolContext(harness.paseo), harness.settings);
      assert.equal(fallbackLatest.status, "dispatched");
      if (fallbackLatest.status === "dispatched") assert.equal(fallbackLatest.modelId, modelId("tp1", DS_NEW));
      // 非 DeepSeek 永远不能写入调度模型选择。
      await store.updateRoutingRoles({
        defaultModel: "qwen4-max",
        fastModel: "qwen4-max",
        complexModel: "qwen4-max",
        schedulingModel: "qwen4-max",
      } as never);
      assert.equal((store.getDocument().routingRoles as { schedulingModel?: string }).schedulingModel, "");
      assert.equal(store.getDocument().routingRoles.defaultModel, "qwen4-max");
    } finally {
      await harness.cleanup();
    }
  });
});

test("无可用 DeepSeek 返回 no_models 并说明原因，有 qwen/glm 也不改用其他模型", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      entry("tp2", "glm-5.4", ["low", "high", "max"]),
    ],
  });
  try {
    const result = await harness.engine.dispatchJob({ title: "none", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "no_models");
    if (result.status === "no_models") {
      assert.match(result.message, /DeepSeek/);
      assert.match(result.message, /不会改用其他模型/);
      assert.match(result.message, /主.?Agent|主会话|你自己/);
    }
    assert.equal(harness.paseo.created.length, 0);
    assert.equal(harness.store.listJobs().length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("DeepSeek 全部供应商耗尽返回 all_exhausted，不落到仍可用的 qwen/glm", async () => {
  const ds1 = modelId("tp1", DS_NEW);
  const ds2 = modelId("tp2", DS_NEW);
  const harness = await createEngineHarness({
    models: [
      entry("tp3", "qwen4-max", ["off", "low", "high", "xhigh"]),
      entry("tp4", "glm-5.4", ["low", "high", "max"]),
      entry("tp1", DS_NEW),
      entry("tp2", DS_NEW),
    ],
  });
  try {
    tripAll(harness, [ds1, ds2]);
    const result = await harness.engine.dispatchJob({ title: "exhausted", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "all_exhausted");
    if (result.status === "all_exhausted") {
      assert.equal(result.targetModel, DS_NEW);
      assert.deepEqual([...result.exhaustedSuppliers].sort(), ["tp1", "tp2"]);
      assert.match(result.message, /DeepSeek|deepseek-v4/);
    }
    assert.equal(harness.paseo.created.length, 0);
    // 池状态也只按 DeepSeek 评估 canDispatch。
    const snapshot = await harness.engine.buildSnapshot(harness.api, harness.settings, { refreshModels: false });
    assert.equal(snapshot.targetModel, DS_NEW);
    assert.equal(snapshot.availabilityReason, "all_exhausted");
    assert.equal(snapshot.canDispatch, false);
  } finally {
    await harness.cleanup();
  }
});

test("推理等级按入参生效、省略为 high、auto 归一到 high、未声明档位按最近已声明档安全映射", async () => {
  const harness = await createEngineHarness({ models: [entry("tp1", DS_NEW)] });
  try {
    const omitted = await harness.engine.dispatchJob({ title: "omitted", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(omitted.status, "dispatched");
    if (omitted.status === "dispatched") {
      assert.equal(omitted.thinkingOptionId, "high");
      assert.equal(harness.store.getJob(omitted.jobId)?.requestedThinkingOptionId, "high");
      assert.equal(DEFAULT_THINKING_OPTION, "high");
    }
    const auto = await harness.engine.dispatchJob(
      { title: "auto", prompt: "p", thinkingOptionId: "auto" },
      toolContext(harness.paseo, { id: "parent-auto" }),
      harness.settings,
    );
    assert.equal(auto.status, "dispatched");
    if (auto.status === "dispatched") assert.equal(auto.thinkingOptionId, "high");
    for (const [requested, expected] of [
      ["low", "low"],
      ["high", "high"],
      ["max", "max"],
      // low/high/max 三档：medium 距 low/high 等距取更高档 high；xhigh 距 high/max 等距取更高档 max；
      // off/minimal 不能关闭思考时取最近的 low。
      ["medium", "high"],
      ["xhigh", "max"],
      ["minimal", "low"],
      ["off", "low"],
    ] as const) {
      const result = await harness.engine.dispatchJob(
        { title: requested, prompt: "p", thinkingOptionId: requested },
        toolContext(harness.paseo, { id: `parent-${requested}` }),
        harness.settings,
      );
      assert.equal(result.status, "dispatched", requested);
      if (result.status === "dispatched") {
        assert.equal(result.thinkingOptionId, expected, `requested=${requested}`);
        const job = harness.store.getJob(result.jobId)!;
        const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
        assert.equal(harness.paseo.agents.get(childId)?.metadata["dsh-orchestrator.jobId"], result.jobId);
        assert.equal((harness.paseo.created.at(-1)?.config as { thinkingOptionId?: string }).thinkingOptionId, expected, `spawned=${requested}`);
      }
    }
  } finally {
    await harness.cleanup();
  }
});

test("旧 qwen/glm 任务下次返工切到 DeepSeek，保留子会话并只按推理等级升级", async () => {
  for (const [legacyModel, legacyLevels] of [
    ["qwen4-max", ["off", "low", "high", "xhigh"]],
    ["glm-5.4", ["low", "high", "max"]],
  ] as const) {
    const harness = await createEngineHarness({
      models: [entry("tp1", legacyModel, legacyLevels), entry("tp1", DS_NEW), entry("tp2", DS_NEW)],
    });
    try {
      const jobId = `legacy-${legacyModel}`;
      const childId = `child-${legacyModel}`;
      harness.store.upsertJob(legacyTerminalJob(jobId, childId, legacyModel));
      await harness.store.save(Date.now());
      harness.paseo.addAgent({ id: childId, status: "idle", metadata: { "dsh-orchestrator.jobId": jobId, "dsh-orchestrator.managed": true } });
      const result = await harness.engine.followupJob(
        { jobId, prompt: "请返工", model: legacyModel, thinkingOptionId: "max" } as never,
        toolContext(harness.paseo),
        harness.settings,
      );
      assert.equal(result.status, "dispatched", legacyModel);
      if (result.status !== "dispatched") continue;
      assert.equal(result.modelId, modelId("tp1", DS_NEW));
      assert.equal((result as { model?: string }).model, DS_NEW);
      assert.equal(result.reusedChild, true, "应复用原会话并在原地切换模型，不中断上下文");
      assert.equal(result.thinkingOptionId, "max");
      assert.equal(harness.daemon.switched.length, 1);
      assert.equal(harness.daemon.switched[0]?.agentId, childId);
      assert.equal(harness.daemon.switched[0]?.modelId, modelId("tp1", DS_NEW));
      assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "max");
      const updated = harness.store.getJob(jobId)!;
      assert.equal(updated.targetModel, DS_NEW);
      assert.equal(updated.requestedThinkingOptionId, "max");
      assert.equal(updated.phase.kind === "running" ? updated.phase.runtime.modelId : "", modelId("tp1", DS_NEW));
    } finally {
      await harness.cleanup();
    }
  }
});

test("插件重启后从磁盘恢复旧 qwen 任务：健康运行中的回合不被打断，下次返工才切到 DeepSeek", async () => {
  const harness = await createEngineHarness({
    models: [entry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]), entry("tp1", DS_NEW), entry("tp2", DS_NEW)],
  });
  try {
    const runningId = "legacy-running";
    const runningChild = "legacy-running-child";
    harness.store.upsertJob(legacyRunningJob(runningId, runningChild, "qwen4-max"));
    const terminalId = "legacy-terminal";
    const terminalChild = "legacy-terminal-child";
    harness.store.upsertJob(legacyTerminalJob(terminalId, terminalChild, "qwen4-max"));
    await harness.store.save(Date.now());
    harness.paseo.addAgent({
      id: runningChild,
      status: "running",
      activeTurn: { turnId: "turn-running" },
      metadata: { "dsh-orchestrator.jobId": runningId, "dsh-orchestrator.managed": true },
    });
    harness.paseo.addAgent({
      id: terminalChild,
      status: "idle",
      metadata: { "dsh-orchestrator.jobId": terminalId, "dsh-orchestrator.managed": true },
    });

    // 模拟插件重启：新的 StateStore、目录缓存与引擎从同一状态文件恢复。
    const store2 = new StateStore(harness.store.filePath);
    await store2.load();
    const engine2 = new DshOrchestrator({
      store: store2,
      catalog: new ModelCatalogCache(0),
      daemon: harness.daemon as never,
      now: () => Date.now(),
      randomId: () => "job-recovered",
      rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
    });
    try {
      await engine2.reconcile(harness.api, harness.settings, { force: true, allowFailover: true });
      const stillRunning = store2.getJob(runningId)!;
      assert.equal(stillRunning.targetModel, "qwen4-max", "运行中的旧回合不得被迁移或打断");
      assert.equal(stillRunning.phase.kind === "running" ? stillRunning.phase.runtime.modelId : "", modelId("tp1", "qwen4-max"));
      assert.equal(harness.daemon.switched.length, 0);
      assert.equal(harness.paseo.archives.length, 0);
      const blocked = await engine2.followupJob({ jobId: runningId, prompt: "还在跑" }, toolContext(harness.paseo), harness.settings);
      assert.equal(blocked.status, "job_running");
      assert.equal(harness.daemon.switched.length, 0);

      // 已结束的旧任务在重启后返工：走统一解析切到 DeepSeek。
      const reworked = await engine2.followupJob({ jobId: terminalId, prompt: "重启后返工" }, toolContext(harness.paseo), harness.settings);
      assert.equal(reworked.status, "dispatched");
      if (reworked.status === "dispatched") {
        assert.equal(reworked.modelId, modelId("tp1", DS_NEW));
        assert.equal(reworked.reusedChild, true);
        assert.equal(reworked.thinkingOptionId, "high");
      }
      assert.equal(store2.getJob(terminalId)?.targetModel, DS_NEW);
      assert.equal(harness.daemon.switched.length, 1);
      assert.equal(harness.daemon.switched[0]?.modelId, modelId("tp1", DS_NEW));
    } finally {
      await engine2.dispose();
      await store2.dispose();
    }
  } finally {
    await harness.cleanup();
  }
});

test("重启恢复遇旧 qwen 任务额度失败时切源到 DeepSeek；正常运行中的 DeepSeek 只在同模型供应商间切源", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      entry("tp1", DS_NEW),
      entry("tp2", DS_NEW),
      entry("tp3", "glm-5.4", ["low", "high", "max"]),
    ],
  });
  try {
    const jobId = "legacy-failover";
    const childId = "legacy-failover-child";
    harness.store.upsertJob(legacyRunningJob(jobId, childId, "qwen4-max"));
    await harness.store.save(Date.now());
    const child = harness.paseo.addAgent({
      id: childId,
      status: "error",
      lastError: "429 rate limit exceeded",
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      metadata: { "dsh-orchestrator.jobId": jobId, "dsh-orchestrator.managed": true },
    });
    assert.ok(child);
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true, allowFailover: true });
    const migrated = harness.store.getJob(jobId)!;
    assert.equal(migrated.targetModel, DS_NEW);
    assert.equal(migrated.phase.kind, "running");
    if (migrated.phase.kind === "running") {
      assert.equal(JSON.parse(migrated.phase.runtime.modelId)[1], DS_NEW);
      assert.equal(migrated.phase.runtime.supplier, "tp1");
    }
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(JSON.parse(harness.daemon.switched[0]!.modelId)[1], DS_NEW);

    // 新的 DeepSeek 任务遇 429：只换同模型供应商 tp1 -> tp2，不会跑到 glm tp3。
    const dispatched = await harness.engine.dispatchJob(
      { title: "ds-failover", prompt: "p", thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    if (dispatched.status !== "dispatched") return;
    assert.equal(dispatched.modelId, modelId("tp1", DS_NEW), "应从优先级最高的 DeepSeek 供应商 tp1 开始");
    const current = harness.store.getJob(dispatched.jobId)!;
    const runningChildId = current.phase.kind === "running" ? current.phase.runtime.childAgentId : "";
    const runningChild = harness.paseo.agents.get(runningChildId)!;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(runningChild), turnId: "turn-2", outcome: { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const updated = harness.store.getJob(dispatched.jobId)!;
    assert.equal(updated.phase.kind, "running");
    assert.equal(updated.targetModel, DS_NEW);
    if (updated.phase.kind === "running") {
      assert.equal(updated.phase.runtime.supplier, "tp2");
      assert.equal(updated.phase.runtime.modelId, modelId("tp2", DS_NEW), "只能切到同模型 DeepSeek 的下一个供应商");
      assert.equal(updated.phase.runtime.thinkingOptionId, "high");
    }
    assert.equal(harness.daemon.switched.at(-1)?.modelId, modelId("tp2", DS_NEW));
    assert.ok(!harness.daemon.switched.some((item) => item.modelId.includes("qwen") || item.modelId.includes("glm")));
  } finally {
    await harness.cleanup();
  }
});

test("提示词、工具描述与状态说明只保留 DeepSeek 推理等级决策，不再要求 AI 自选或改选模型", () => {
  const ctx = {
    availableModels: [
      { modelName: DS_NEW, suppliers: ["tp1", "tp2"], thinkingOptionIds: DS_DECLARED, highestThinkingOptionId: "max" },
      { modelName: "qwen4-max", suppliers: ["tp1"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
      { modelName: "glm-5.4", suppliers: ["tp2"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
    ],
    routingRoles: { defaultModel: "qwen4-max", fastModel: "qwen4-max", complexModel: "qwen4-max" },
  };
  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", ctx);
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS, ctx);
  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  for (const [label, text] of [["prompt", prompt], ["dispatch", dispatch], ["followup", followup]] as const) {
    assert.ok(text.includes(schedulingSettings.SCHEDULING_THINKING_TIERS), `${label} 必须渲染实际导出的共用分级文字`);
    assert.ok(text.includes("DeepSeek"), `${label} 必须说明固定 DeepSeek`);
    assert.ok(!text.includes("1017"), `${label} 不得写死带日期的模型名`);
    for (const old of [
      "其他已启用的编程/通用模型可作备选",
      "可改选其他可用模型",
      "切换更擅长该任务的模型",
      "自主传入可选 model",
      "自主决策 `model`",
      "按需传入可选 model",
      "可选 model",
      "其他能满足任务质量要求的可用模型",
    ]) {
      assert.ok(!text.includes(old), `${label} 仍残留旧口径: ${old}`);
    }
  }
  assert.ok(prompt.includes(DS_NEW), "动态上下文应解析出最新 DeepSeek 模型");
  assert.ok(prompt.includes("low/high/max") || prompt.includes("low/high/max") || prompt.includes("low/high/max"));
  assert.ok(!prompt.includes("qwen4-max"), "提示词不得再列其他模型或其中等/复杂档位推荐");
  assert.ok(!prompt.includes("glm-5.4"), "提示词不得再列其他模型擅长项");
  assert.ok(!dispatch.includes("qwen4-max"));
  assert.ok(!dispatch.includes("glm-5.4"));
  assert.ok(prompt.includes("旧调用") || prompt.includes("忽略"), "应说明旧 model 参数被忽略且不报错");
});

test("R51-drift: actual exported tier wording matches the fixed cross-repo SHA-256 and dispatch-only default stays out of followup", () => {
  const tiers = schedulingSettings.SCHEDULING_THINKING_TIERS;
  const dispatchDefault = schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS;
  assert.equal(typeof tiers, "string");
  assert.equal(createHash("sha256").update(tiers, "utf8").digest("hex"), DSH_THINKING_TIERS_SHA256, "actual exported tier wording must match the shared cross-repo hash");
  assert.equal(dispatchDefault, "通过 dsh_dispatch 派发时省略则默认 high。", "dispatch-only omission semantics must be its own constant");
  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude");
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  for (const [label, text] of [["prompt", prompt], ["dispatch", dispatch], ["followup", followup]] as const) {
    assert.ok(text.includes(tiers), `${label} 必须原样包含实际导出的共用分级文字`);
    assert.ok(!text.includes("省略时默认 high"), `${label} 不得再出现旧的省略时默认 high 措辞`);
  }
  for (const [label, text] of [["prompt", prompt], ["dispatch", dispatch]] as const) {
    assert.ok(text.includes(dispatchDefault), `${label} 属于派发入口，必须写明 dsh_dispatch 省略默认 high`);
  }
  assert.ok(!followup.includes(dispatchDefault), "返工入口不得携带仅属于 dsh_dispatch 的省略默认语义");
  assert.ok(followup.includes("省略则沿用原任务等级"), "返工必须保留省略沿用原任务等级");
  assert.ok(followup.includes("（旧任务缺失/auto 时默认 high）"), "返工旧任务缺失/auto 的默认仍如实说明");
});

test("F-154A-02: DSH prompt scopes local-only constraints to this host's dsh_dispatch tasks and defers cross-host create_agent/fallback to cross-host controller rules", () => {
  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude");
  const start6 = prompt.indexOf("6. 池状态与可用性检查");
  const start7 = prompt.indexOf("7. 推理等级自主决策");
  assert.ok(start6 >= 0 && start7 > start6, "items 6 and 7 must both be rendered in order");
  const item6 = prompt.slice(start6, start7);
  const item7 = prompt.slice(start7);
  assert.ok(item6.includes("只针对本机、经本插件 `dsh_dispatch` 派发的本机任务（含其返工）"));
  assert.ok(item6.includes("在本机经本插件调度 DSH 的任务中，严禁对 `dsh` / `dsh-managed` 手动调用 `create_agent`"));
  assert.ok(item6.includes("若当前会话同时带有跨主机主控规则，本插件的本机约束不覆盖跨主机主控"));
  assert.ok(item6.includes("主控用 `create_agent` 派往其他主机的 `dsh-managed` 执行会话，以及本机 DSH 不可用/无可用 DeepSeek/全部供应商耗尽后的降级，均按跨主机主控规则执行"));
  assert.ok(item6.includes("降级到其指定的备选执行器"));
  assert.ok(item7.includes("推理等级自主决策（仅适用于本机、经本插件 `dsh_dispatch` 派发的本机任务（含其返工）"));
  assert.ok(item7.includes("若当前会话同时带有跨主机主控规则，本插件的约束不覆盖跨主机主控"));
  assert.ok(item7.includes("用 `create_agent` 派往其他主机的 `dsh-managed` 执行会话及其推理等级按跨主机主控规则执行"));
  assert.ok(item7.includes("本机 DSH 不可用/该 DeepSeek 全部供应商耗尽后的降级也按跨主机主控规则执行"));
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  assert.ok(dispatch.includes("若当前会话同时带有跨主机主控规则，跨主机主控用 create_agent 派往其他主机的会话及全部耗尽后的降级按跨主机主控规则执行"));
});

test("旧设置文档与导出包兼容：旧三字段与自定义数据不丢，缺失新字段时读取/合并导入均安全", async () => {
  await withSupplierStore(async (store, dir) => {
    const legacyDoc = {
      version: 1,
      suppliers: [
        {
          id: "legacy-sup",
          displayName: "Legacy",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://legacy.example.invalid/v1",
          compatPreset: "qwen_compat",
          compat: { supportsDeveloperRole: false, supportsStore: false, supportsStrictMode: true, supportsReasoningEffort: true, thinkingFormat: "qwen" },
          headers: {},
          models: [inferModelDefaults("qwen4-max"), inferModelDefaults("glm-5.3"), inferModelDefaults("kimi-k2.7-code")],
        },
      ],
      routingRoles: { defaultModel: "qwen4-max", fastModel: "glm-5.3", complexModel: "kimi-k2.7-code" },
      customTopLevel: { keep: true },
    };
    await writeFile(join(dir, "providers.json"), JSON.stringify(legacyDoc, null, 2), "utf8");
    await store.load();
    const loadedRoles = store.getDocument().routingRoles as RolesView;
    assert.equal(loadedRoles.defaultModel, "qwen4-max");
    assert.equal(loadedRoles.fastModel, "glm-5.3");
    assert.equal(loadedRoles.complexModel, "kimi-k2.7-code");
    assert.equal(loadedRoles.schedulingModel, "");
    assert.equal(store.resolveEffectiveDefaultModelName(), "qwen4-max");

    // 旧客户端只提交旧三字段时，不得清空已选的调度模型。
    await store.updateRoutingRoles({
      defaultModel: "qwen4-max",
      fastModel: "glm-5.3",
      complexModel: "kimi-k2.7-code",
      schedulingModel: DS_NEW,
    } as never);
    await store.updateRoutingRoles({ defaultModel: "qwen4-max", fastModel: "glm-5.3", complexModel: "kimi-k2.7-code" });
    const afterLegacyUpdate = store.getDocument().routingRoles as RolesView;
    assert.equal(afterLegacyUpdate.schedulingModel, DS_NEW, "旧三字段更新不得覆盖调度模型");
    assert.equal(afterLegacyUpdate.fastModel, "glm-5.3");
    assert.equal(afterLegacyUpdate.complexModel, "kimi-k2.7-code");

    const bundle = store.exportBundle(false) as { routingRoles: RolesView };
    assert.equal(bundle.routingRoles.defaultModel, "qwen4-max");
    assert.equal(bundle.routingRoles.fastModel, "glm-5.3");
    assert.equal(bundle.routingRoles.complexModel, "kimi-k2.7-code");
    assert.equal(bundle.routingRoles.schedulingModel, DS_NEW);
    await store.upsertSupplier({
      supplier: {
        id: "ds-sup",
        displayName: "DS",
        enabled: true,
        baseURL: "https://ds.example.invalid/v1",
        models: [inferModelDefaults(DS_NEW), inferModelDefaults(DS_OLD)],
      } as never,
    });

    // 旧版本导出的 JSON 没有 schedulingModel：合并导入不能用空值覆盖现有选择。
    const legacyBundle = {
      version: 1,
      exportedAt: Date.now(),
      includeSecrets: false,
      suppliers: legacyDoc.suppliers,
      routingRoles: { defaultModel: "qwen4-max", fastModel: "glm-5.3", complexModel: "kimi-k2.7-code" },
    };
    await store.importBundleJson(JSON.stringify(legacyBundle), "merge");
    const afterImport = store.getDocument().routingRoles as RolesView;
    assert.equal(afterImport.schedulingModel, DS_NEW, "旧导出包缺少新字段时 merge 导入应保留已有调度选择");
    assert.equal(afterImport.defaultModel, "qwen4-max");
    assert.equal(afterImport.fastModel, "glm-5.3");
    assert.equal(afterImport.complexModel, "kimi-k2.7-code");
  });
});
