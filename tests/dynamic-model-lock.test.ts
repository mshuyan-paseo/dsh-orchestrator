import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchInput } from "../server/engine.ts";
import { buildDispatchToolDescription, buildFollowupToolDescription, buildOrchestratorPrompt, inferModelSpecialty } from "../server/prompt.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, orchestratorSettingsSchema } from "../shared/settings.ts";
import { assistantTimeline, createEngineHarness, toolContext, type EngineHarness } from "./helpers.ts";

const FLASH_MODEL = "deepseek-v4.1-flash-1017";
const flashId = (supplier: string) => JSON.stringify([supplier, FLASH_MODEL]);
const targetModelId = (supplier: string) => JSON.stringify([supplier, DEFAULT_TARGET_MODEL]);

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
    provider: `dsh-managed/${DEFAULT_TARGET_MODEL}`,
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
    { paseo: harness.api, signal: new AbortController().signal },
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

test("dispatchJob always honors per-task model and thinkingOptionId", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
    ],
  });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "dynamic", prompt: "p", model: FLASH_MODEL, thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") {
      assert.equal(result.modelId, flashId("tp2"));
      assert.equal(result.thinkingOptionId, "max");
    }
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, FLASH_MODEL);
    assert.equal(job.requestedThinkingOptionId, "max");
  } finally {
    await harness.cleanup();
  }
});

test("dispatchJob falls back automatically to the live catalog when qwen4-max is absent", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
    ],
  });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "auto-catalog", prompt: "p" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") {
      assert.equal(result.modelId, JSON.stringify(["tp1", "glm-5.3"]));
      assert.equal(result.thinkingOptionId, "max");
    }
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, "glm-5.3");
    assert.equal(job.requestedThinkingOptionId, "auto");
  } finally {
    await harness.cleanup();
  }
});

test("followupJob honors per-followup changes and keeps original job pin when omitted", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
  });
  try {
    const { jobId, childId } = await dispatchAndComplete(harness, {
      title: "base",
      prompt: "task",
      model: FLASH_MODEL,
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
      assert.equal(inherited.modelId, flashId("tp1"));
      assert.equal(inherited.thinkingOptionId, "high");
    }
    assert.equal(harness.daemon.switched.length, 0);

    // Complete first follow-up and switch model/thinking on second follow-up.
    const child = harness.paseo.agents.get(childId)!;
    const running = harness.store.getJob(jobId)!;
    child.timeline = assistantTimeline(running.phase.kind === "running" ? running.phase.activeAttempt.promptMessageId : "", "done-2");
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-2", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal },
      harness.settings,
    );
    child.status = "idle";
    child.activeTurn = null;

    const switched = await harness.engine.followupJob(
      { jobId, prompt: "escalate", model: DEFAULT_TARGET_MODEL, thinkingOptionId: "xhigh" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(switched.status, "dispatched");
    if (switched.status === "dispatched") {
      assert.equal(switched.reusedChild, true);
      assert.equal(switched.modelId, targetModelId("tp2"));
      assert.equal(switched.thinkingOptionId, "xhigh");
    }
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, targetModelId("tp2"));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "xhigh");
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

    // Omitted or "auto" thinking still locks to the selected model's highest level.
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
    // auto_accept injection even with BOTH sub-switches off.
    const dispatched = await harness.engine.dispatchJob(
      { title: "guard-off", prompt: "p", model: "glm-5.3", thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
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

test("tool descriptions and orchestrator prompt expose automatic decision wording only", () => {
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  assert.ok(dispatch.includes("分级选型参考"));
  assert.ok(dispatch.includes("自主传入可选 model 与 thinkingOptionId"));
  assert.ok(!dispatch.includes("设置页切换"));
  assert.ok(!dispatch.includes("将被忽略"));

  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  assert.ok(followup.includes("可按需传入可选 model / thinkingOptionId"));
  assert.ok(!followup.includes("将被忽略"));

  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude");
  assert.ok(prompt.includes("模型与推理等级自动决策"));
  assert.ok(prompt.includes("分级选型参考"));
  assert.ok(!prompt.includes("模型与推理等级锁定"));
  assert.ok(!prompt.includes("可在设置页切换目标模型"));
});

test("dynamic prompt context reflects managed supplier models and routing roles without breaking legacy fallback", () => {
  const ctx = {
    availableModels: [
      { modelName: "custom-fast", suppliers: ["tp1"], thinkingOptionIds: ["off", "high"], highestThinkingOptionId: "high" },
      { modelName: "custom-pro", suppliers: ["tp1", "tp2"], thinkingOptionIds: ["off", "high", "xhigh"], highestThinkingOptionId: "xhigh" },
    ],
    routingRoles: {
      defaultModel: "custom-pro",
      fastModel: "custom-fast",
      complexModel: "custom-pro",
    },
  };
  const desc = buildDispatchToolDescription(DEFAULT_SETTINGS, ctx);
  assert.ok(desc.includes('model: "custom-fast", thinkingOptionId: "high"'));
  assert.ok(desc.includes('model: "custom-pro", thinkingOptionId: "xhigh"'));
  assert.ok(desc.includes("`custom-pro`（2 源，最高 `xhigh`）"));
  assert.ok(desc.includes("`custom-fast`（1 源，最高 `high`）"));

  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", ctx);
  assert.ok(prompt.includes("custom-fast"));
  assert.ok(prompt.includes("custom-pro"));
});

test("quality-first dynamic model selection with inferred specialties", () => {
  const ctx = {
    availableModels: [
      { modelName: "deepseek-v4.1-flash-1017", suppliers: ["tp1"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
      { modelName: "kimi-k2.7-code", suppliers: ["tp2"], thinkingOptionIds: ["low", "medium", "high", "max"], highestThinkingOptionId: "max" },
      { modelName: "qwen4-max", suppliers: ["tp3"], thinkingOptionIds: ["minimal", "low", "medium", "high", "xhigh", "max"], highestThinkingOptionId: "max" },
      { modelName: "glm-5.4", suppliers: ["tp4"], thinkingOptionIds: ["low", "medium", "high", "max"], highestThinkingOptionId: "max" },
    ],
    routingRoles: {},
  };

  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS, ctx);
  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  const orchestrator = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", ctx);

  for (const text of [dispatch, followup, orchestrator]) {
    assert.ok(text.includes("优先保证质量，其次保证速度"), `expected quality-first wording in ${text.slice(0, 80)}`);
    assert.ok(text.includes("无需顾虑调用费用"), `expected ample-quota wording in ${text.slice(0, 80)}`);
  }

  // 每个模型的完整档位与特长均展示
  for (const model of ctx.availableModels) {
    assert.ok(orchestrator.includes(`[档位: ${model.thinkingOptionIds.join("/")}`));
    assert.ok(orchestrator.includes(`擅长: ${inferModelSpecialty(model.modelName)}`));
  }

  // 留空 routingRoles 时的推荐
  assert.ok(dispatch.includes('model: "kimi-k2.7-code", thinkingOptionId: "max"'));
  assert.ok(dispatch.includes('model: "qwen4-max", thinkingOptionId: "max"'));
  assert.ok(dispatch.includes('model: "deepseek-v4.1-flash-1017", thinkingOptionId: "high"'));

  // 显式 defaultModel 指向 glm-5.4 时，中等任务应尊重用户选择
  const customCtx = {
    ...ctx,
    routingRoles: { defaultModel: "glm-5.4" },
  };
  const customDispatch = buildDispatchToolDescription(DEFAULT_SETTINGS, customCtx);
  assert.ok(customDispatch.includes('model: "glm-5.4", thinkingOptionId: "max"'));
  assert.ok(!customDispatch.includes('model: "kimi-k2.7-code"'));
});
