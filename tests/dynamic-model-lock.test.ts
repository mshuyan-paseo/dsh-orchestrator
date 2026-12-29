import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchInput } from "../server/engine.ts";
import { buildDispatchToolDescription, buildFollowupToolDescription, buildOrchestratorPrompt } from "../server/prompt.ts";
import { DEFAULT_SETTINGS, orchestratorSettingsSchema } from "../shared/settings.ts";
import * as schedulingSettings from "../shared/settings.ts";
import { assistantTimeline, createEngineHarness, toolContext, type EngineHarness } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

// 派单 141：调度固定 DeepSeek，只按任务选推理等级。旧 dynamic-model-lock 中“AI 自选模型/
// 三角色推荐”的断言按新契约改写；手动新建会话的自由选型与最高档默认逻辑仍由本文件保护。
const DEEPSEEK_OLD = "deepseek-v4.1-flash-1017";
const DEEPSEEK_NEW = "deepseek-v4.1-flash-1214";
const DEEPSEEK_LEVELS = ["low", "high", "max"];
const dsId = (supplier: string, model = DEEPSEEK_NEW) => JSON.stringify([supplier, model]);

function thinkingModelEntry(supplier: string, modelName: string, thinkingOptionIds: readonly string[]) {
  return {
    id: JSON.stringify([supplier, modelName]),
    label: modelName,
    metadata: { group: supplier },
    thinkingOptions: thinkingOptionIds.map((id) => ({ id })),
  };
}

function hookAgent(state: { id: string; metadata: Record<string, unknown> }) {
  return {
    id: state.id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: `dsh-managed/${DEEPSEEK_NEW}`,
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: state.metadata as never,
  };
}

/** Dispatches a job, completes it through the turn hook, and idles the child for follow-up reuse. */
async function dispatchAndComplete(harness: EngineHarness, input: DispatchInput) {
  const dispatched = await harness.engine.dispatchJob(input, toolContext(harness.paseo), harness.settings);
  assert.equal(dispatched.status, "dispatched");
  const jobId = dispatched.jobId;
  const job = harness.store.getJob(jobId)!;
  const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
  const child = harness.paseo.agents.get(childId)!;
  child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "done");
  await harness.engine.handleTurnAfter(
    { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
    { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
    harness.settings,
  );
  assert.equal(harness.store.getJob(jobId)?.phase.kind, "terminal");
  child.status = "idle";
  child.activeTurn = null;
  return { jobId, childId };
}

test("orchestratorSettingsSchema accepts and strips legacy manual model/thinking fields", () => {
  const parsed = orchestratorSettingsSchema.parse({
    enabled: true,
    delegationMode: "balanced",
    targetModel: "glm-5.3",
    thinkingOptionId: "low",
    allowDynamicModelSelection: false,
    autoAccept: false,
    enforceManualDeepSeekHigh: false,
    supplierPriority: "tp2,tp1",
  });
  assert.deepEqual(parsed, {
    enabled: true,
    delegationEnabled: true,
    createGuardEnabled: true,
    delegationMode: "balanced",
    autoAccept: false,
    enforceManualDeepSeekHigh: false,
    supplierPriority: "tp2,tp1",
    // B-DSH-2：新增用量面板开关强制默认 false；旧持久化文档未设置时按默认解析。
    usagePanelEnabled: false,
  });
  assert.equal("targetModel" in parsed, false);
  assert.equal("thinkingOptionId" in parsed, false);
  assert.equal("allowDynamicModelSelection" in parsed, false);
});

test("legacy settings documents keep the enabled semantics with the v0.7.2 sub-switches", () => {
  // Old persisted documents never set delegationEnabled / createGuardEnabled: both default to
  // true, so the master switch alone reproduces the historical behavior in both directions.
  const legacyOff = orchestratorSettingsSchema.parse({ enabled: false });
  assert.equal(legacyOff.delegationEnabled, true);
  assert.equal(legacyOff.createGuardEnabled, true);
  assert.equal(legacyOff.enabled && legacyOff.delegationEnabled, false);
  assert.equal(legacyOff.enabled && legacyOff.createGuardEnabled, false);
  const legacyOn = orchestratorSettingsSchema.parse({ enabled: true });
  assert.equal(legacyOn.enabled && legacyOn.delegationEnabled, true);
  assert.equal(legacyOn.enabled && legacyOn.createGuardEnabled, true);
  // The new sub-switches can independently disable their gate while the master stays on.
  const slave = orchestratorSettingsSchema.parse({ enabled: true, delegationEnabled: false });
  assert.equal(slave.enabled && slave.delegationEnabled, false);
  assert.equal(slave.enabled && slave.createGuardEnabled, true);
});

test("dispatchJob ignores a legacy model argument, locks the newest DeepSeek and only honors thinkingOptionId", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", "glm-5.4", ["low", "high", "max"]),
      thinkingModelEntry("tp1", DEEPSEEK_OLD, ["low", "high", "max"]),
      thinkingModelEntry("tp2", DEEPSEEK_NEW, ["low", "high", "max"]),
    ],
  });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "deepseek-locked", prompt: "p", model: "qwen4-max", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") {
      assert.equal(result.modelId, dsId("tp2", DEEPSEEK_NEW));
      assert.equal(result.model, DEEPSEEK_NEW);
      assert.equal(result.modelName, DEEPSEEK_NEW);
      assert.equal(result.targetModel, DEEPSEEK_NEW);
      assert.equal(result.thinkingOptionId, "max");
    }
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, DEEPSEEK_NEW);
    assert.equal(job.requestedThinkingOptionId, "max");
    assert.equal((harness.paseo.created[0]?.config as { thinkingOptionId?: string }).thinkingOptionId, "max");
  } finally {
    await harness.cleanup();
  }
});

test("dispatchJob without thinking uses high (not the model's highest level); unsupported levels map to declared ones", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", DEEPSEEK_NEW, DEEPSEEK_LEVELS),
    ],
  });
  try {
    const omitted = await harness.engine.dispatchJob({ title: "default-thinking", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(omitted.status, "dispatched");
    if (omitted.status === "dispatched") {
      assert.equal(omitted.modelId, dsId("tp2", DEEPSEEK_NEW), "qwen 仍可出现在目录中，但调度绝不落到它");
      assert.equal(omitted.thinkingOptionId, "high");
    }
    assert.equal(harness.store.getJob(omitted.jobId)?.requestedThinkingOptionId, "high");
    for (const [requested, expected] of [["low", "low"], ["max", "max"], ["medium", "high"], ["xhigh", "max"]] as const) {
      const result = await harness.engine.dispatchJob(
        { title: `thinking-${requested}`, prompt: "p", thinkingOptionId: requested },
        toolContext(harness.paseo, { id: `parent-${requested}` }),
        harness.settings,
      );
      assert.equal(result.status, "dispatched");
      if (result.status === "dispatched") assert.equal(result.thinkingOptionId, expected);
    }
  } finally {
    await harness.cleanup();
  }
});

test("followupJob only adjusts reasoning level on the fixed DeepSeek model and keeps original job pin when omitted", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", DEEPSEEK_NEW, DEEPSEEK_LEVELS),
      thinkingModelEntry("tp2", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
  });
  try {
    const { jobId, childId } = await dispatchAndComplete(harness, {
      title: "base",
      prompt: "task",
      thinkingOptionId: "high",
    });

    const inherited = await harness.engine.followupJob(
      { jobId, prompt: "first polish" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(inherited.status, "dispatched");
    if (inherited.status === "dispatched") {
      assert.equal(inherited.reusedChild, true);
      assert.equal(inherited.modelId, dsId("tp1", DEEPSEEK_NEW));
      assert.equal(inherited.thinkingOptionId, "high");
    }
    assert.equal(harness.daemon.switched.length, 0);

    // Complete first follow-up; second follow-up tries a legacy model switch and raises thinking.
    const child = harness.paseo.agents.get(childId)!;
    const running = harness.store.getJob(jobId)!;
    child.timeline = assistantTimeline(running.phase.kind === "running" ? running.phase.activeAttempt.promptMessageId : "", "done-2");
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-2", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    child.status = "idle";
    child.activeTurn = null;

    const raised = await harness.engine.followupJob(
      { jobId, prompt: "escalate thinking only", model: "qwen4-max", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(raised.status, "dispatched");
    if (raised.status === "dispatched") {
      assert.equal(raised.reusedChild, true);
      assert.equal(raised.modelId, dsId("tp1", DEEPSEEK_NEW), "旧 model 入参不得把任务切回 qwen");
      assert.equal(raised.model, DEEPSEEK_NEW);
      assert.equal(raised.thinkingOptionId, "max");
      assert.equal(raised.switchedSupplier, false, "同一模型同一供应商只调整推理等级");
    }
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, dsId("tp1", DEEPSEEK_NEW));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "max");
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, DEEPSEEK_NEW);
    assert.equal(after.requestedThinkingOptionId, "max");
  } finally {
    await harness.cleanup();
  }
});

test("handleBeforeAgentCreate fails over manual sessions per opened model and respects explicit thinking", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
    ],
  });
  try {
    const glm1 = JSON.stringify(["tp1", "glm-5.3"]);
    const glm2 = JSON.stringify(["tp2", "glm-5.3"]);
    const now = Date.now();
    harness.store.current.breakers[glm1] = {
      modelId: glm1,
      supplier: "tp1",
      modelName: "glm-5.3",
      state: "open",
      tripKind: "quota",
      trippedAt: now - 1_000,
      resetAt: now + 120_000,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
    // An explicit concrete level is the user's deliberate choice: even with
    // enforceManualDeepSeekHigh=true (the default) it must survive the open-source failover.
    const explicitLow = await harness.engine.handleBeforeAgentCreate(
      {
        config: { provider: "dsh-managed", cwd: process.cwd(), model: glm1, thinkingOptionId: "low" },
        metadata: {},
      } as never,
      harness.api,
      harness.settings,
    );
    assert.equal(explicitLow?.config.model, glm2);
    assert.equal(explicitLow?.config.thinkingOptionId, "low");

    // Manual new session omitted or "auto" thinking still locks to the selected model's highest level.
    const omitted = await harness.engine.handleBeforeAgentCreate(
      {
        config: { provider: "dsh-managed", cwd: process.cwd(), model: glm1 },
        metadata: {},
      } as never,
      harness.api,
      harness.settings,
    );
    assert.equal(omitted?.config.model, glm2);
    assert.equal(omitted?.config.thinkingOptionId, "max");

    const auto = await harness.engine.handleBeforeAgentCreate(
      {
        config: { provider: "dsh-managed", cwd: process.cwd(), model: glm1, thinkingOptionId: "auto" },
        metadata: {},
      } as never,
      harness.api,
      harness.settings,
    );
    assert.equal(auto?.config.model, glm2);
    assert.equal(auto?.config.thinkingOptionId, "max");
  } finally {
    await harness.cleanup();
  }
});

test("createGuardEnabled=false skips the manual-session guard but keeps managed-child execution intact (v0.7.2)", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp1", DEEPSEEK_NEW, DEEPSEEK_LEVELS),
    ],
  });
  try {
    const glm1 = JSON.stringify(["tp1", "glm-5.3"]);
    const glm2 = JSON.stringify(["tp2", "glm-5.3"]);
    const now = Date.now();
    harness.store.current.breakers[glm1] = {
      modelId: glm1,
      supplier: "tp1",
      modelName: "glm-5.3",
      state: "open",
      tripKind: "quota",
      trippedAt: now - 1_000,
      resetAt: now + 120_000,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
    const guardOff = { ...harness.settings, createGuardEnabled: false, delegationEnabled: false };

    // Manual session on a breaker-open model: no failover rewrite and no thinking auto-fill.
    const manual = await harness.engine.handleBeforeAgentCreate(
      { config: { provider: "dsh-managed", cwd: process.cwd(), model: glm1 }, metadata: {} } as never,
      harness.api,
      guardOff,
    );
    assert.equal(manual, undefined);

    // An explicit unsupported manual level also passes through untouched while the guard is off.
    const explicitUnsupported = await harness.engine.handleBeforeAgentCreate(
      { config: { provider: "dsh-managed", cwd: process.cwd(), model: glm1, thinkingOptionId: "xhigh" }, metadata: {} } as never,
      harness.api,
      guardOff,
    );
    assert.equal(explicitUnsupported, undefined);

    // Managed children (the execution base of dispatched jobs) keep job-pinned thinking and
    // auto_accept injection even with BOTH sub-switches off. Scheduling ignores the legacy glm model.
    const dispatched = await harness.engine.dispatchJob(
      { title: "guard-off", prompt: "p", model: "glm-5.3", thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    if (dispatched.status !== "dispatched") return;
    assert.equal(dispatched.model, DEEPSEEK_NEW);
    const managed = await harness.engine.handleBeforeAgentCreate(
      {
        config: { provider: "dsh-managed", cwd: process.cwd(), model: glm2, thinkingOptionId: "high" },
        metadata: { "dsh-orchestrator.managed": true, "dsh-orchestrator.jobId": dispatched.jobId },
      } as never,
      harness.api,
      guardOff,
    );
    assert.equal(managed?.config.thinkingOptionId, "high");
    assert.equal((managed?.config.providerOptions as { auto_accept?: boolean } | undefined)?.auto_accept, true);

    // With the guard back on, the same manual request fails over and locks the highest level.
    const guardOn = await harness.engine.handleBeforeAgentCreate(
      { config: { provider: "dsh-managed", cwd: process.cwd(), model: glm1 }, metadata: {} } as never,
      harness.api,
      harness.settings,
    );
    assert.equal(guardOn?.config.model, glm2);
    assert.equal(guardOn?.config.thinkingOptionId, "max");
  } finally {
    await harness.cleanup();
  }
});

test("tool descriptions and orchestrator prompt expose DeepSeek lock and thinking-only decisions", () => {
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  assert.ok(dispatch.includes("调度模型固定为 DeepSeek"));
  assert.ok(dispatch.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
  assert.ok(dispatch.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!dispatch.includes("省略时默认 high"));
  assert.ok(!dispatch.includes("可选 model"));
  assert.ok(!dispatch.includes("自选"));
  assert.ok(!dispatch.includes("deepseek-v4.1-flash-1017"));
  assert.ok(!dispatch.includes("qwen4-max"));

  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  assert.ok(followup.includes("调度模型同样固定为 DeepSeek"));
  assert.ok(followup.includes("只提高推理等级"));
  assert.ok(followup.includes("忽略且不会报错"));
  assert.ok(followup.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
  assert.ok(!followup.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!followup.includes("省略时默认 high"));
  assert.ok(followup.includes("省略则沿用原任务等级"));
  assert.ok(!followup.includes("更擅长该任务的模型"));

  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude");
  assert.ok(prompt.includes("推理等级自主决策（仅适用于本机、经本插件 `dsh_dispatch` 派发的本机任务（含其返工）"));
  assert.ok(prompt.includes("调度模型默认固定为 DeepSeek，只按任务选档位；唯一换模型例外是程序核验的难题升级）："), "item 7 title keeps default DeepSeek while naming the program-verified escalation exception");
  assert.ok(prompt.includes("调度模型固定为 DeepSeek（默认"));
  assert.ok(prompt.includes("escalateFromJobId") && prompt.includes("escalationReason"));
  assert.ok(prompt.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
  assert.ok(prompt.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!prompt.includes("省略时默认 high"));
  assert.ok(!prompt.includes("自主决策 `model`"));
  assert.ok(!prompt.includes("其他已启用的编程/通用模型可作备选"));
  assert.ok(!prompt.includes("deepseek-v4.1-flash-1017"));
});

test("dynamic prompt context shows only DeepSeek resolution and its declared thinking levels; legacy roles stop steering scheduling", () => {
  const ctx = {
    availableModels: [
      { modelName: "custom-fast", suppliers: ["tp1"], thinkingOptionIds: ["off", "high"], highestThinkingOptionId: "high" },
      { modelName: DEEPSEEK_OLD, suppliers: ["tp1"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
      { modelName: DEEPSEEK_NEW, suppliers: ["tp1", "tp2"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
      { modelName: "custom-pro", suppliers: ["tp2"], thinkingOptionIds: ["off", "high", "xhigh"], highestThinkingOptionId: "xhigh" },
    ],
    routingRoles: { defaultModel: "custom-pro", fastModel: "custom-fast", complexModel: "custom-pro" },
  };
  const desc = buildDispatchToolDescription(DEFAULT_SETTINGS, ctx);
  assert.ok(desc.includes(DEEPSEEK_NEW), "实时目录中最新的 DeepSeek 必须被解析进说明");
  assert.ok(desc.includes("low/high/max"));
  assert.ok(!desc.includes("custom-fast"));
  assert.ok(!desc.includes("custom-pro"));
  assert.ok(!desc.includes(DEEPSEEK_OLD), "自动模式只展示当前最新 DeepSeek，不罗列其他版本供自选");

  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", ctx);
  assert.ok(prompt.includes(DEEPSEEK_NEW));
  assert.ok(prompt.includes("推理等级自主决策"));
  assert.ok(!prompt.includes("擅长:"));
  assert.ok(!prompt.includes("custom-fast"));
  assert.ok(!prompt.includes("custom-pro"));

  // 设置指定可用 DeepSeek 后，提示词展示该模型；若指定非 DeepSeek 或不可用则仍取最新。
  const specified = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", { ...ctx, routingRoles: { ...ctx.routingRoles, schedulingModel: DEEPSEEK_OLD } });
  assert.ok(specified.includes(DEEPSEEK_OLD));
  assert.ok(specified.includes("已采用设置指定的可用 DeepSeek"));
  const ignored = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", { ...ctx, routingRoles: { ...ctx.routingRoles, schedulingModel: "custom-pro" } });
  assert.ok(ignored.includes(DEEPSEEK_NEW));
});
