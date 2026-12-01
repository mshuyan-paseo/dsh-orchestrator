import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchInput } from "../server/engine.ts";
import { buildDispatchToolDescription, buildFollowupToolDescription, buildOrchestratorPrompt } from "../server/prompt.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { assistantTimeline, createEngineHarness, toolContext, type EngineHarness } from "./helpers.ts";

const FLASH_MODEL = "deepseek-v4.1-flash-1017";
const flashId = (supplier: string) => JSON.stringify([supplier, FLASH_MODEL]);
const targetModelId = (supplier: string) => JSON.stringify([supplier, DEFAULT_SETTINGS.targetModel]);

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
    provider: `dsh-managed/${DEFAULT_SETTINGS.targetModel}`,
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

test("allowDynamicModelSelection defaults to true in the settings schema", () => {
  assert.equal(DEFAULT_SETTINGS.allowDynamicModelSelection, true);
});

test("dispatchJob ignores model/thinkingOptionId inputs when allowDynamicModelSelection is false", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp3", "glm-5.3", ["low", "high", "max"]),
    ],
    settings: { targetModel: "qwen4-max", thinkingOptionId: "high", allowDynamicModelSelection: false },
  });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "locked", prompt: "p", model: FLASH_MODEL, thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") {
      assert.equal(result.modelId, targetModelId("tp1"));
      assert.equal(result.thinkingOptionId, "high");
    }
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, "qwen4-max");
    assert.equal(job.requestedThinkingOptionId, "high");
    const created = harness.paseo.created[0] as { config?: { provider?: string; thinkingOptionId?: string } };
    assert.equal(created.config?.provider, `dsh-managed/${targetModelId("tp1")}`);
    assert.equal(created.config?.thinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

test("dispatchJob keeps per-task dynamic selection when allowDynamicModelSelection is true", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
    ],
    settings: { targetModel: "qwen4-max", thinkingOptionId: "high", allowDynamicModelSelection: true },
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

test("followupJob ignores inputs and re-pins the job to the settings lock when dynamic selection is off", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
    settings: { targetModel: "qwen4-max", thinkingOptionId: "auto", allowDynamicModelSelection: true },
  });
  try {
    // The job was dispatched while dynamic selection was still allowed: pinned flash/high.
    const { jobId, childId } = await dispatchAndComplete(harness, { title: "base", prompt: "task", model: FLASH_MODEL, thinkingOptionId: "high" });
    assert.equal(harness.store.getJob(jobId)?.targetModel, FLASH_MODEL);

    // The user then locks selection to qwen4-max/xhigh in the plugin settings.
    harness.settings.allowDynamicModelSelection = false;
    harness.settings.thinkingOptionId = "xhigh";

    const followup = await harness.engine.followupJob(
      { jobId, prompt: "please refine", model: FLASH_MODEL, thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(followup.status, "dispatched");
    if (followup.status === "dispatched") {
      assert.equal(followup.reusedChild, true);
      assert.equal(followup.modelId, targetModelId("tp2"));
      assert.equal(followup.thinkingOptionId, "xhigh");
      assert.equal(followup.followupCount, 1);
    }
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, "qwen4-max");
    assert.equal(after.requestedThinkingOptionId, "xhigh");
    // The locked config must really be applied to the reused child, not silently ignored.
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.agentId, childId);
    assert.equal(harness.daemon.switched[0]?.modelId, targetModelId("tp2"));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "xhigh");
  } finally {
    await harness.cleanup();
  }
});

test("followupJob under a stable lock keeps the settings selection without re-applying config", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
    ],
    settings: { targetModel: "qwen4-max", thinkingOptionId: "high", allowDynamicModelSelection: false },
  });
  try {
    const { jobId } = await dispatchAndComplete(harness, { title: "locked-base", prompt: "task", model: FLASH_MODEL, thinkingOptionId: "max" });
    const pinned = harness.store.getJob(jobId)!;
    assert.equal(pinned.targetModel, "qwen4-max");
    assert.equal(pinned.requestedThinkingOptionId, "high");

    const followup = await harness.engine.followupJob({ jobId, prompt: "refine again" }, toolContext(harness.paseo), harness.settings);
    assert.equal(followup.status, "dispatched");
    if (followup.status === "dispatched") {
      assert.equal(followup.reusedChild, true);
      assert.equal(followup.modelId, targetModelId("tp1"));
      assert.equal(followup.thinkingOptionId, "high");
    }
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, "qwen4-max");
    assert.equal(after.requestedThinkingOptionId, "high");
    assert.equal(harness.daemon.switched.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("tool descriptions and orchestrator prompt switch wording with allowDynamicModelSelection", () => {
  const locked = { ...DEFAULT_SETTINGS, allowDynamicModelSelection: false, thinkingOptionId: "high" as const };
  const lockedAuto = { ...DEFAULT_SETTINGS, allowDynamicModelSelection: false };
  const dynamic = { ...DEFAULT_SETTINGS };

  const lockedDispatch = buildDispatchToolDescription(locked);
  assert.ok(lockedDispatch.includes("已在插件设置中锁定为 qwen4-max / 锁定 thinkingOptionId=high"));
  assert.ok(lockedDispatch.includes("将被忽略"));
  assert.ok(!lockedDispatch.includes("分级选型参考"));

  const dynamicDispatch = buildDispatchToolDescription(dynamic);
  assert.ok(dynamicDispatch.includes("分级选型参考"));
  assert.ok(dynamicDispatch.includes("自主传入可选 model 与 thinkingOptionId"));
  assert.ok(!dynamicDispatch.includes("将被忽略"));

  const lockedFollowup = buildFollowupToolDescription(lockedAuto);
  assert.ok(lockedFollowup.includes("已在插件设置中锁定为 qwen4-max / 自动锁定所选模型的最高推理等级"));
  assert.ok(lockedFollowup.includes("将被忽略"));
  assert.ok(!lockedFollowup.includes("可按需传入可选 model"));

  const dynamicFollowup = buildFollowupToolDescription(dynamic);
  assert.ok(dynamicFollowup.includes("可按需传入可选 model / thinkingOptionId"));
  assert.ok(!dynamicFollowup.includes("将被忽略"));

  const lockedPrompt = buildOrchestratorPrompt(lockedAuto, "claude");
  assert.ok(lockedPrompt.includes("模型与推理等级锁定"));
  assert.ok(lockedPrompt.includes("已在插件设置中锁定为 qwen4-max / 自动锁定所选模型的最高推理等级"));
  assert.ok(lockedPrompt.includes("将被忽略"));
  assert.ok(!lockedPrompt.includes("分级选型参考"));

  const dynamicPrompt = buildOrchestratorPrompt(dynamic, "claude");
  assert.ok(dynamicPrompt.includes("模型与推理等级自主选择"));
  assert.ok(dynamicPrompt.includes("分级选型参考"));
  assert.ok(!dynamicPrompt.includes("模型与推理等级锁定"));
});
