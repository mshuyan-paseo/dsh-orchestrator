// 派单 166（R65）：默认 DeepSeek、最高档连续两轮未完成后的程序核验升级链。
// 先红后绿：本文件先在 dev b605563 上落盘并跑出红基线，再实施实现。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { DispatchInput, DispatchResult, FollowupResult } from "../server/engine.ts";
import { DshOrchestrator } from "../server/engine.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";
import { buildDispatchToolDescription, buildFollowupToolDescription, buildOrchestratorPrompt } from "../server/prompt.ts";
import { StateStore, type JobPhase, type ManagedJob } from "../server/state-store.ts";
import { SnapshotSchema } from "../shared/contracts.ts";
import { DEFAULT_SETTINGS, SCHEDULING_DISPATCH_DEFAULT_SEMANTICS, SCHEDULING_THINKING_TIERS } from "../shared/settings.ts";
import { waitFor, createEngineHarness, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const DS_NEW = "deepseek-v4.1-flash-1214";
const DS_NEXT = "deepseek-v5.0-pro-20270101";
const DS_LEVELS = ["low", "high", "max"];
const DS_HIGHEST = "max";
const QWEN_OLD = "qwen3-max";
const QWEN_NEW = "qwen4-max";
const QWEN_NEXT = "qwen5-max";
const QWEN_LEVELS = ["off", "low", "high", "xhigh", "max"];
const GLM = "glm-5.4";
const VALID_REASON = "最高档连续两轮仍未完成主体，需换新会话并升级千问 max";
const DSH_THINKING_TIERS_SHA256 = "ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e";

function entry(supplier: string, modelName: string, levels: readonly string[] = DS_LEVELS): RawProviderModel {
  return {
    id: JSON.stringify([supplier, modelName]),
    label: modelName,
    metadata: { group: supplier },
    thinkingOptions: levels.map((id) => ({ id })),
  };
}

const modelId = (supplier: string, modelName: string) => JSON.stringify([supplier, modelName]);

function baseModels(): RawProviderModel[] {
  return [
    entry("tp1", DS_NEW, DS_LEVELS),
    entry("tp2", DS_NEW, DS_LEVELS),
    entry("qw-old", QWEN_OLD, QWEN_LEVELS),
    entry("qw-new", QWEN_NEW, QWEN_LEVELS),
    entry("qw-new-2", QWEN_NEW, QWEN_LEVELS),
    entry("glm1", GLM, ["low", "high", "max"]),
  ];
}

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

let turnCounter = 0;
function turnTimeline(promptMessageId: string, turnId: string, text: string) {
  return [
    { turnId, seqEnd: 1, item: { type: "user_message", messageId: promptMessageId } },
    { turnId, seqEnd: 2, item: { type: "assistant_message", text } },
  ];
}

type TurnOutcomeInput =
  | { kind: "completed" }
  | { kind: "canceled" }
  | { kind: "failed"; error: { message: string; code?: string } };

/** Drives one turn hook for the running job. Completed turns get a real assistant timeline entry. */
async function triggerTurn(
  harness: EngineHarness,
  jobId: string,
  outcome: TurnOutcomeInput,
  engine: DshOrchestrator = harness.engine,
): Promise<ManagedJob> {
  const store = engine.store;
  const job = store.getJob(jobId)!;
  assert.equal(job.phase.kind, "running", `job ${jobId} must be running to trigger a turn`);
  const phase = job.phase as Extract<JobPhase, { kind: "running" }>;
  const childId = phase.runtime.childAgentId;
  const child = harness.paseo.agents.get(childId)!;
  assert.ok(child);
  const turnId = `r65-turn-${++turnCounter}`;
  // Completed turns expose their final assistant text; failure/cancel outcomes are driven by the
  // hook payload and must not accidentally reuse a previous completed turn's timeline.
  child.timeline = outcome.kind === "completed"
    ? turnTimeline(phase.activeAttempt.promptMessageId, turnId, `completed-${turnCounter}`)
    : [];
  child.status = "idle";
  child.activeTurn = null;
  await engine.handleTurnAfter(
    { agent: hookAgent(child), turnId, outcome: outcome as never },
    { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
    harness.settings,
  );
  return store.getJob(jobId)!;
}

function terminalStatus(job: ManagedJob): string {
  assert.equal(job.phase.kind, "terminal", `job ${job.phase.kind} is not terminal`);
  return (job.phase as Extract<JobPhase, { kind: "terminal" }>).status;
}

async function dispatchAndComplete(
  harness: EngineHarness,
  input: Omit<DispatchInput, "title" | "prompt"> & { title?: string; prompt?: string } = {},
): Promise<string> {
  const result = await harness.engine.dispatchJob(
    { title: "source", prompt: "完成主体任务", ...input },
    toolContext(harness.paseo),
    harness.settings,
  );
  assert.equal(result.status, "dispatched", `dispatch failed: ${JSON.stringify(result)}`);
  if (result.status !== "dispatched") throw new Error("unreachable");
  const job = await triggerTurn(harness, result.jobId, { kind: "completed" });
  assert.equal(terminalStatus(job), "completed");
  return result.jobId;
}

/** Original DeepSeek job that normally ended two rounds at the declared highest tier (max). */
async function prepareEscalationSource(harness: EngineHarness, initial: "high" | "max" = "max"): Promise<string> {
  const jobId = await dispatchAndComplete(harness, { thinkingOptionId: initial });
  const followup = await harness.engine.followupJob(
    { jobId, prompt: "验收返工：仍不达标" },
    toolContext(harness.paseo),
    harness.settings,
  );
  assert.equal(followup.status, "dispatched", `followup failed: ${JSON.stringify(followup)}`);
  const job = await triggerTurn(harness, jobId, { kind: "completed" });
  assert.equal(terminalStatus(job), "completed");
  return jobId;
}

function escalationInput(overrides: Record<string, unknown> = {}): DispatchInput {
  return { title: "升级千问", prompt: "接续现场并完成主体", ...overrides } as unknown as DispatchInput;
}

async function requestEscalation(
  harness: EngineHarness,
  sourceJobId: string,
  reason?: string,
  extra: Record<string, unknown> = {},
  context = toolContext(harness.paseo),
): Promise<DispatchResult> {
  // 显式传入 undefined 表示“缺省原因”；两参数调用才默认使用合法原因。
  const effectiveReason = arguments.length >= 3 ? reason : VALID_REASON;
  return harness.engine.dispatchJob(
    escalationInput({
      escalateFromJobId: sourceJobId,
      ...(effectiveReason === undefined ? {} : { escalationReason: effectiveReason }),
      ...extra,
    }),
    context,
    harness.settings,
  );
}

/** Valid source -> successfully dispatched qwen escalation job (running on qwen4-max/qw-new). */
async function prepareEscalatedJob(
  harness: EngineHarness,
  extra: Record<string, unknown> = {},
): Promise<{ sourceJobId: string; result: Extract<DispatchResult, { status: "dispatched" }>; escJobId: string }> {
  const sourceJobId = await prepareEscalationSource(harness);
  const result = await requestEscalation(harness, sourceJobId, VALID_REASON, extra);
  assert.equal(result.status, "dispatched", `escalation failed: ${JSON.stringify(result)}`);
  if (result.status !== "dispatched") throw new Error("unreachable");
  return { sourceJobId, result, escJobId: result.jobId };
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

test("R65: 默认调度仍锁定最新 DeepSeek，旧 model 入参继续忽略", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "默认仍是 DeepSeek", prompt: "p", model: "qwen4-max", thinkingOptionId: "high", escalationReason: "只传原因不传原任务" } as unknown as DispatchInput,
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status !== "dispatched") return;
    assert.equal(result.model, DS_NEW, "普通派发仍自动取最新 DeepSeek");
    assert.equal(result.modelId, modelId("tp1", DS_NEW));
    assert.equal(result.targetModel, DS_NEW);
    assert.equal(result.thinkingOptionId, "high");
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, DS_NEW);
    assert.equal(job.escalation, undefined, "普通派发不得带升级标记");
    assert.deepEqual(job.rounds, [], "新任务从空逐轮记录开始");
    assert.equal(harness.paseo.created.length, 1);
    const config = harness.paseo.created[0]?.config as { provider?: string };
    assert.ok(config.provider?.startsWith("dsh-managed/"));
    assert.ok(config.provider?.includes(DS_NEW));
    assert.ok(!config.provider?.toLowerCase().includes("qwen"));
  } finally {
    await harness.cleanup();
  }
});

test("R65: 最高档正常结束两轮后程序核验放行，新建会话升级到实时目录最新千问 max 并记录来源原因", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const source = harness.store.getJob(sourceJobId)!;
    assert.equal(source.targetModel, DS_NEW);
    assert.equal(source.rounds?.length, 2);
    assert.deepEqual(source.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"], ["max", "completed"]]);
    assert.equal(harness.paseo.created.length, 1);
    const before = Date.now();
    // 旧调用夹带的 model 即使在升级请求里也必须忽略；旧 GLM 不得进入升级链。
    const result = await requestEscalation(harness, sourceJobId, VALID_REASON, { model: "glm-5.4" });
    const after = Date.now();
    assert.equal(result.status, "dispatched", `expected escalated dispatch, got ${JSON.stringify(result)}`);
    if (result.status !== "dispatched") return;
    assert.equal(result.model, QWEN_NEW, "必须取目录内最新千问 max（qwen4-max 新于 qwen3-max），不写死日期版本");
    assert.equal(result.modelName, QWEN_NEW);
    assert.equal(result.targetModel, QWEN_NEW);
    assert.equal(result.modelId, modelId("qw-new", QWEN_NEW));
    assert.equal(result.supplier, "qw-new");
    assert.equal(result.thinkingOptionId, "high", "省略推理档沿用现有映射默认 high");
    assert.equal(result.thinkingEnabled, true);
    assert.notEqual(result.jobId, sourceJobId, "升级必须换新会话/新任务，不复用原 DeepSeek 子会话");
    assert.equal(harness.paseo.created.length, 2);
    const config = harness.paseo.created[1]?.config as { provider?: string; thinkingOptionId?: string };
    assert.equal(config.provider, `dsh-managed/${modelId("qw-new", QWEN_NEW)}`);
    assert.equal(config.thinkingOptionId, "high");
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, QWEN_NEW);
    assert.equal(job.requestedThinkingOptionId, "high");
    assert.ok(job.escalation, "升级任务必须记录 escalation");
    assert.equal(job.escalation.fromJobId, sourceJobId);
    assert.equal(job.escalation.fromModel, DS_NEW);
    assert.equal(job.escalation.reason, VALID_REASON);
    assert.ok(Number.isFinite(job.escalation.at));
    assert.ok(job.escalation.at >= before && job.escalation.at <= after);
    const sourceAfter = harness.store.getJob(sourceJobId)!;
    assert.equal(sourceAfter.targetModel, DS_NEW, "原任务记录不被改写");
    assert.equal(sourceAfter.escalation, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("R65-a: 原任务不存在或不属于当前父会话时拒绝且不创建任务不回落", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const missing = await requestEscalation(harness, "no-such-job");
    assert.equal(missing.status, "escalation_rejected");
    if (missing.status === "escalation_rejected") {
      assert.ok(missing.missingConditions.includes("a"));
      assert.match(missing.message, /不存在|不属于当前父会话/);
      assert.match(missing.message, /未创建/);
      assert.match(missing.message, /不会回落 DeepSeek|不回落/);
    }
    assert.equal(harness.paseo.created.length, 0, "条件不满足不得回落 DeepSeek 建任务");
    assert.equal(harness.store.listJobs().length, 0);

    const sourceJobId = await prepareEscalationSource(harness);
    assert.equal(harness.paseo.created.length, 1);
    const foreign = await requestEscalation(
      harness,
      sourceJobId,
      VALID_REASON,
      {},
      toolContext(harness.paseo, { id: "parent-other" }),
    );
    assert.equal(foreign.status, "escalation_rejected");
    if (foreign.status === "escalation_rejected") {
      assert.deepEqual(foreign.missingConditions, ["a"], "只缺父会话归属一条");
      assert.match(foreign.message, /不属于当前父会话/);
    }
    assert.equal(harness.paseo.created.length, 1, "跨父会话请求不得创建任何子代理");
    assert.equal(harness.store.listJobs().length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("R65-b: 原任务仍在运行或未结束时拒绝升级", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    // 前两轮 max 已正常结束；第三轮返工正在运行（尚未结束）——只缺 b。
    const jobId = await prepareEscalationSource(harness, "max");
    const running = await harness.engine.followupJob(
      { jobId, prompt: "第三轮 max 返工仍在运行" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(running.status, "dispatched");
    assert.equal(running.status === "dispatched" ? running.reusedChild : false, true);
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    assert.equal(job.rounds?.length, 2, "已正常结束的两轮最高档记录仍在，第三轮尚未结算");
    const result = await requestEscalation(harness, jobId);
    assert.equal(result.status, "escalation_rejected");
    if (result.status === "escalation_rejected") {
      assert.deepEqual(result.missingConditions, ["b"], `expected only b missing: ${JSON.stringify(result)}`);
      assert.match(result.message, /尚未结束|仍在运行/);
    }
    assert.equal(harness.store.listJobs().length, 1, "拒绝后不存在升级任务");
    assert.equal(harness.paseo.created.length, 1, "拒绝后没有新建任何子代理");
  } finally {
    await harness.cleanup();
  }
});

test("R65-c: 原任务目标不是 DeepSeek 时拒绝升级", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const { escJobId } = await prepareEscalatedJob(harness);
    const finished = await triggerTurn(harness, escJobId, { kind: "completed" });
    assert.equal(terminalStatus(finished), "completed");
    assert.equal(finished.targetModel, QWEN_NEW);
    assert.ok(typeof finished.escalation?.fromJobId === "string" && finished.escalation.fromJobId.length > 0);
    const before = harness.store.listJobs().length;
    // 升级后的千问任务即使正常结束也不得再升级出第三个 DSH 模型。
    const result = await requestEscalation(harness, escJobId, "千问仍不满意，试图继续升级");
    assert.equal(result.status, "escalation_rejected");
    if (result.status === "escalation_rejected") {
      assert.deepEqual(result.missingConditions, ["c"], `expected only c missing: ${JSON.stringify(result)}`);
      assert.match(result.message, /不是 DeepSeek|只有 DeepSeek/);
      assert.match(result.message, new RegExp(QWEN_NEW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.equal(harness.store.listJobs().length, before);
    assert.equal(harness.paseo.created.length, 2, "不得创建第三个 DSH 子代理");
    // 旧的 GLM 任务没有 escalation 标记也不是 DeepSeek 目标，同样不得升级。
    harness.store.upsertJob(legacyTerminalJob("legacy-glm", "legacy-glm-child", GLM));
    const glm = await requestEscalation(harness, "legacy-glm");
    assert.equal(glm.status, "escalation_rejected");
    if (glm.status === "escalation_rejected") assert.deepEqual(glm.missingConditions, ["c"]);
    assert.equal(harness.paseo.created.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("R65-d: 非最高档轮次不计，最高档正常结束不足两轮时拒绝", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    // DeepSeek 实际声明 low/high/max，最高档是 max；两轮都在 high 正常结束不算最高档。
    const jobId = await prepareEscalationSource(harness, "high");
    const highOnly = harness.store.getJob(jobId)!;
    assert.deepEqual(highOnly.rounds?.map((round) => round.thinkingOptionId), ["high", "high"]);
    const rejectedAtZero = await requestEscalation(harness, jobId);
    assert.equal(rejectedAtZero.status, "escalation_rejected");
    if (rejectedAtZero.status === "escalation_rejected") {
      assert.deepEqual(rejectedAtZero.missingConditions, ["d"]);
      assert.match(rejectedAtZero.message, new RegExp(`最高档 ${DS_HIGHEST}`));
      assert.match(rejectedAtZero.message, /正常结束 0 轮/);
      assert.match(rejectedAtZero.message, /至少 2 轮|至少两轮/);
    }
    // 第三轮（返工）提高到 max 并正常结束：最高档只有 1 轮，仍不足两轮。
    const raised = await harness.engine.followupJob(
      { jobId, prompt: "提高到 max 再返工一轮", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(raised.status, "dispatched");
    const done = await triggerTurn(harness, jobId, { kind: "completed" });
    assert.equal(terminalStatus(done), "completed");
    assert.deepEqual(done.rounds?.map((round) => round.thinkingOptionId), ["high", "high", "max"]);
    const rejectedAtOne = await requestEscalation(harness, jobId);
    assert.equal(rejectedAtOne.status, "escalation_rejected");
    if (rejectedAtOne.status === "escalation_rejected") {
      assert.deepEqual(rejectedAtOne.missingConditions, ["d"]);
      assert.match(rejectedAtOne.message, /正常结束 1 轮/);
    }
    assert.equal(harness.store.listJobs().length, 1);
    assert.equal(harness.paseo.created.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("R65-d: 限流、断网、取消、报错轮次不计入最高档正常结束", async () => {
  const variants: Array<{ name: string; outcome: TurnOutcomeInput }> = [
    { name: "限流", outcome: { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } } },
    { name: "断网", outcome: { kind: "failed", error: { message: "upstream network error: ETIMEDOUT ECONNRESET" } } },
    { name: "取消", outcome: { kind: "canceled" } },
    { name: "报错", outcome: { kind: "failed", error: { message: "子代理回合报错：工具参数解析失败，无法继续" } } },
  ];
  for (const variant of variants) {
    const harness = await createEngineHarness({
      models: [entry("tp1", DS_NEW, DS_LEVELS), entry("qw-new", QWEN_NEW, QWEN_LEVELS), entry("qw-new-2", QWEN_NEW, QWEN_LEVELS)],
    });
    try {
      // 第 1 轮 max 正常结束（唯一有效轮次）。
      const jobId = await dispatchAndComplete(harness, { thinkingOptionId: "max" });
      // 第 2 轮 max 返工遇到限流/断网/取消/报错：无论终态是 all_exhausted/failed/canceled 都不算正常结束。
      const next = await harness.engine.followupJob(
        { jobId, prompt: `第 2 轮 max 返工（${variant.name}）`, thinkingOptionId: "max" },
        toolContext(harness.paseo),
        harness.settings,
      );
      assert.equal(next.status, "dispatched", variant.name);
      const ended = await triggerTurn(harness, jobId, variant.outcome);
      assert.equal(ended.phase.kind, "terminal", `${variant.name}: 异常轮次应结算为终态`);
      const status = terminalStatus(ended);
      assert.notEqual(status, "completed", `${variant.name}: 不得被当作正常完成`);
      assert.deepEqual(
        ended.rounds?.map((round) => [round.thinkingOptionId, round.outcome]),
        [["max", "completed"], ["max", status]],
        `${variant.name}: 逐轮记录必须保留实际等级与真实结局`,
      );
      const result = await requestEscalation(harness, jobId);
      assert.equal(result.status, "escalation_rejected", variant.name);
      if (result.status === "escalation_rejected") {
        assert.deepEqual(result.missingConditions, ["d"], variant.name);
        assert.match(result.message, /正常结束 1 轮/, variant.name);
        assert.match(result.message, /限流、断网、取消、报错轮次不计/);
      }
      assert.equal(harness.store.listJobs().length, 1, `${variant.name}: 不得创建升级任务`);
      assert.equal(harness.paseo.created.length, 1, `${variant.name}: 不得新建子代理`);
    } finally {
      await harness.cleanup();
    }
  }
});

test("R65-d: 旧记录缺少逐轮等级与结局时按无法证明拒绝，不猜测", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const legacy = legacyTerminalJob("legacy-ds-no-rounds", "legacy-ds-child", DS_NEW);
    assert.equal(legacy.rounds, undefined);
    harness.store.upsertJob(legacy);
    const result = await requestEscalation(harness, legacy.jobId);
    assert.equal(result.status, "escalation_rejected");
    if (result.status === "escalation_rejected") {
      assert.deepEqual(result.missingConditions, ["d"]);
      assert.match(result.message, /缺少逐轮推理等级与结局|旧记录/);
      assert.match(result.message, /无法证明/);
      assert.match(result.message, /不猜测/);
    }
    assert.equal(harness.paseo.created.length, 0);
    assert.equal(harness.store.listJobs().length, 1);
    // 该旧任务即便再次正常结束，也只能从新的可证明轮次开始累计，不能凭猜测追认旧轮次。
    const childId = "legacy-ds-child";
    harness.paseo.addAgent({ id: childId, status: "idle", metadata: { "dsh-orchestrator.jobId": legacy.jobId, "dsh-orchestrator.managed": true } });
    const reworked = await harness.engine.followupJob({ jobId: legacy.jobId, prompt: "新的一轮", thinkingOptionId: "max" }, toolContext(harness.paseo), harness.settings);
    assert.equal(reworked.status, "dispatched");
    const done = await triggerTurn(harness, legacy.jobId, { kind: "completed" });
    assert.deepEqual(done.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"]]);
    const still = await requestEscalation(harness, legacy.jobId);
    assert.equal(still.status, "escalation_rejected");
    if (still.status === "escalation_rejected") assert.match(still.message, /正常结束 1 轮/);
  } finally {
    await harness.cleanup();
  }
});

test("R65-e: 原任务已升级过时拒绝重复请求", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const { sourceJobId, escJobId } = await prepareEscalatedJob(harness);
    const replay = await requestEscalation(harness, sourceJobId, "换个原因再次请求升级");
    assert.equal(replay.status, "escalation_rejected");
    if (replay.status === "escalation_rejected") {
      assert.deepEqual(replay.missingConditions, ["e"]);
      assert.match(replay.message, /已经升级过|已升级过|不能重复/);
    }
    const targets = harness.store.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId);
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.jobId, escJobId);
    assert.equal(harness.store.listJobs().length, 2);
    assert.equal(harness.paseo.created.length, 2, "重复请求不得建出第二个升级任务");
  } finally {
    await harness.cleanup();
  }
});

test("R65-e: 并发两次升级只创建一个升级任务", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  let release!: () => void;
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const gate = new Promise<void>((resolve) => { release = resolve; });
    harness.paseo.spawnGate = gate;
    const first = requestEscalation(harness, sourceJobId, "并发请求甲");
    const second = requestEscalation(harness, sourceJobId, "并发请求乙");
    try {
      // 新实现里第一条请求在准入临界区内落任务后才停在 spawnGate；给第二条足够时间撞上互斥。
      await waitFor(() => harness.store.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId).length >= 1, 1_500);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch {
      // 红基线旧代码没有升级任务标记：不阻塞，释放闸门让两条旧行为请求结束并如实断言失败。
    } finally {
      release();
      harness.paseo.spawnGate = null;
    }
    const results = await Promise.all([first, second]);
    const statuses = results.map((result) => result.status).sort();
    assert.deepEqual(statuses, ["dispatched", "escalation_rejected"], `并发结果必须一条成功一条拒绝：${JSON.stringify(results)}`);
    const rejected = results.find((result) => result.status === "escalation_rejected");
    assert.ok(rejected && rejected.status === "escalation_rejected");
    if (rejected?.status === "escalation_rejected") {
      assert.deepEqual(rejected.missingConditions, ["e"]);
    }
    const targets = harness.store.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId);
    assert.equal(targets.length, 1, "并发时也必须只存在一个升级任务");
    assert.equal(targets[0]?.targetModel, QWEN_NEW);
    assert.equal(harness.paseo.created.length, 2, "原 DeepSeek 子代理 + 唯一升级子代理");
  } finally {
    release?.();
    harness.paseo.spawnGate = null;
    await harness.cleanup();
  }
});

test("R65: 原因必填且 1～500 字，落盘与近期记录走脱敏与长度限制", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const invalidReasons: Array<{ label: string; reason: string | undefined }> = [
      { label: "缺失", reason: undefined },
      { label: "空串", reason: "" },
      { label: "全空白", reason: "   \t  " },
      { label: "501 字", reason: "长".repeat(501) },
    ];
    for (const item of invalidReasons) {
      const result = await requestEscalation(harness, sourceJobId, item.reason);
      assert.equal(result.status, "escalation_rejected", item.label);
      if (result.status === "escalation_rejected") {
        assert.ok(result.missingConditions.includes("reason"), item.label);
        assert.match(result.message, /escalationReason/);
        assert.match(result.message, /1～500 字|1~500/);
      }
    }
    assert.equal(harness.store.listJobs().length, 1, "无效原因不得创建升级任务");
    assert.equal(harness.paseo.created.length, 1);
    // 恰好 500 字合法放行，且存储保持 500 字上限。
    const exactly500 = "升".repeat(500);
    const allowed = await requestEscalation(harness, sourceJobId, exactly500);
    assert.equal(allowed.status, "dispatched");
    if (allowed.status !== "dispatched") return;
    assert.equal(harness.store.getJob(allowed.jobId)?.escalation?.reason.length, 500);
  } finally {
    await harness.cleanup();
  }

  const redactHarness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(redactHarness);
    const rawReason = "最高档两轮未完成：参考 C:\\Users\\SecretOwnerXYZ\\proj\\plan.md，Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789，联系 owner-secret@example.com";
    const result = await requestEscalation(redactHarness, sourceJobId, rawReason);
    assert.equal(result.status, "dispatched");
    if (result.status !== "dispatched") return;
    const job = redactHarness.store.getJob(result.jobId)!;
    const stored = job.escalation?.reason ?? "";
    assert.ok(stored.length > 0 && stored.length <= 500, "原因经脱敏后仍保留且不超过 500 字");
    for (const secret of ["SecretOwnerXYZ", "sk-abcdefghijklmnopqrstuvwxyz0123456789", "owner-secret@example.com"]) {
      assert.ok(!stored.includes(secret), `persisted reason leaked ${secret}: ${stored}`);
    }
    assert.match(stored, /最高档两轮未完成/);
    await redactHarness.store.flush();
    const onDisk = await readFile(redactHarness.store.filePath, "utf8");
    for (const secret of ["SecretOwnerXYZ", "sk-abcdefghijklmnopqrstuvwxyz0123456789", "owner-secret@example.com"]) {
      assert.ok(!onDisk.includes(secret), `state.json leaked ${secret}`);
    }
    const snapshot = await redactHarness.engine.buildSnapshot(redactHarness.api, redactHarness.settings, { refreshModels: false });
    const summary = snapshot.recentJobs.find((item) => item.jobId === result.jobId);
    assert.ok(summary?.escalation);
    assert.equal(summary.escalation.reason, stored);
    for (const secret of ["SecretOwnerXYZ", "sk-abcdefghijklmnopqrstuvwxyz0123456789", "owner-secret@example.com"]) {
      assert.ok(!summary.escalation.reason.includes(secret));
    }
  } finally {
    await redactHarness.cleanup();
  }
});

test("R65: 目录没有千问 max 返回 escalation_unavailable 并提示主会话接手，不回落 DeepSeek", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", DS_NEW, DS_LEVELS),
      entry("glm1", GLM, ["low", "high", "max"]),
      entry("q-plus", "qwen-plus", QWEN_LEVELS),
      entry("q-not", "notqwen4-max", QWEN_LEVELS),
      entry("q-maxi", "qwen4-maxi", QWEN_LEVELS),
      entry("q-nover", "qwen-max", QWEN_LEVELS),
      entry("q-preview", "qwen4-max-preview", QWEN_LEVELS),
    ],
  });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const before = harness.store.listJobs().length;
    const result = await requestEscalation(harness, sourceJobId);
    assert.equal(result.status, "escalation_unavailable", `got ${JSON.stringify(result)}`);
    if (result.status === "escalation_unavailable") {
      assert.match(result.message, /千问 max|qwen<版本>-max/);
      assert.match(result.message, /主会话/);
      assert.match(result.message, /未创建/);
      assert.match(result.message, /不会回落 DeepSeek|不回落/);
    }
    assert.equal(harness.store.listJobs().length, before, "目录无千问 max 不得创建任务（更不得回落 DeepSeek）");
    assert.equal(harness.paseo.created.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("R65: 升级任务钉定同一千问型号，返工只调档位不漂移，旧 qwen 任务仍迁移 DeepSeek", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const { sourceJobId, escJobId } = await prepareEscalatedJob(harness);
    const initial = harness.store.getJob(escJobId)!;
    assert.equal(initial.targetModel, QWEN_NEW);
    assert.equal(initial.escalation?.fromJobId, sourceJobId);
    const childId = initial.phase.kind === "running" ? initial.phase.runtime.childAgentId : "";
    assert.equal(initial.phase.kind === "running" ? initial.phase.runtime.modelId : "", modelId("qw-new", QWEN_NEW));
    // 初始升级回合正常结束，记录 qwen 首轮。
    const finished = await triggerTurn(harness, escJobId, { kind: "completed" });
    assert.equal(terminalStatus(finished), "completed");
    assert.deepEqual(finished.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "completed"]]);
    const marker = structuredClone(finished.escalation);
    // 任务期间目录出现更新的千问 max 与更新的 DeepSeek：返工必须仍钉定原 qwen4-max。
    harness.paseo.models = [
      ...baseModels(),
      entry("qw-next", QWEN_NEXT, QWEN_LEVELS),
      entry("tp-next", DS_NEXT, DS_LEVELS),
    ];
    const reworked = await harness.engine.followupJob(
      { jobId: escJobId, prompt: "千问返工：只提高推理档", thinkingOptionId: "max", model: "glm-5.4" } as never,
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(reworked.status, "dispatched", `followup failed: ${JSON.stringify(reworked)}`);
    if (reworked.status !== "dispatched") return;
    assert.equal(reworked.model, QWEN_NEW, "返工不得漂移到更新千问或 DeepSeek");
    assert.equal(reworked.modelName, QWEN_NEW);
    assert.equal(reworked.targetModel, QWEN_NEW);
    assert.equal(reworked.modelId, modelId("qw-new", QWEN_NEW));
    assert.equal(reworked.reusedChild, true, "千问返工复用原升级子会话");
    assert.equal(reworked.switchedSupplier, false);
    assert.equal(reworked.thinkingOptionId, "max");
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.agentId, childId);
    assert.equal(harness.daemon.switched[0]?.modelId, modelId("qw-new", QWEN_NEW));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "max");
    assert.equal(harness.paseo.created.length, 2, "返工不新建子代理，更不新建第三个 DSH 模型");
    const after = harness.store.getJob(escJobId)!;
    assert.equal(after.targetModel, QWEN_NEW);
    assert.deepEqual(after.escalation, marker, "返工不得丢失或改写 escalation 来源记录");
    assert.equal(after.followupCount, 1);
    assert.equal(after.requestedThinkingOptionId, "max");
    const completedAgain = await triggerTurn(harness, escJobId, { kind: "completed" });
    assert.deepEqual(completedAgain.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "completed"], ["max", "completed"]]);

    // 旧的无 escalation 标记 qwen 任务仍按既有规则迁移到最新 DeepSeek（同子会话原地切换）。
    const legacyId = "legacy-qwen";
    const legacyChild = "legacy-qwen-child";
    harness.store.upsertJob(legacyTerminalJob(legacyId, legacyChild, QWEN_NEW));
    harness.paseo.addAgent({ id: legacyChild, status: "idle", metadata: { "dsh-orchestrator.jobId": legacyId, "dsh-orchestrator.managed": true } });
    const migrated = await harness.engine.followupJob({ jobId: legacyId, prompt: "旧千问任务返工", model: "qwen4-max" } as never, toolContext(harness.paseo), harness.settings);
    assert.equal(migrated.status, "dispatched");
    if (migrated.status !== "dispatched") return;
    assert.equal(migrated.model, DS_NEXT, "旧千问任务必须迁移到实时目录最新 DeepSeek");
    assert.equal(migrated.modelId, modelId("tp-next", DS_NEXT));
    assert.equal(migrated.reusedChild, true);
    const migratedJob = harness.store.getJob(legacyId)!;
    assert.equal(migratedJob.targetModel, DS_NEXT);
    assert.equal(migratedJob.escalation, undefined);
    assert.equal(harness.daemon.switched.at(-1)?.modelId, modelId("tp-next", DS_NEXT));
  } finally {
    await harness.cleanup();
  }
});

test("R65: 升级任务遇供应商故障先换同一千问型号的其他供应商，全部耗尽交回主会话且不换第三个模型", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const { sourceJobId, escJobId } = await prepareEscalatedJob(harness);
    const before = harness.store.getJob(escJobId)!;
    assert.equal(before.phase.kind === "running" ? before.phase.runtime.supplier : "", "qw-new");
    // 第一次供应商故障：仍钉定 qwen4-max，只换到同型号另一供应商 qw-new-2。
    const failedOnce = await triggerTurn(harness, escJobId, { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } });
    assert.equal(failedOnce.phase.kind, "running", "同型号还有可用供应商时应切源续跑");
    if (failedOnce.phase.kind === "running") {
      assert.equal(failedOnce.phase.runtime.supplier, "qw-new-2");
      assert.equal(failedOnce.phase.runtime.modelId, modelId("qw-new-2", QWEN_NEW));
      assert.equal(failedOnce.phase.runtime.thinkingOptionId, "high");
    }
    assert.equal(failedOnce.targetModel, QWEN_NEW);
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, modelId("qw-new-2", QWEN_NEW));
    assert.equal(harness.paseo.created.length, 2);
    // 第二次同型号供应商也故障：全部供应商耗尽，终态交由主会话，不再换第三个 DSH 模型。
    const failedTwice = await triggerTurn(harness, escJobId, { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } });
    assert.equal(failedTwice.phase.kind, "terminal");
    assert.equal(terminalStatus(failedTwice), "all_exhausted");
    assert.equal(failedTwice.targetModel, QWEN_NEW, "耗尽后仍保留钉定千问型号");
    assert.equal(failedTwice.escalation?.fromJobId, sourceJobId);
    assert.deepEqual(failedTwice.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "all_exhausted"]]);
    assert.equal(harness.paseo.created.length, 2, "不得自动降级出第三个 DSH 模型子代理");
    assert.equal(harness.store.listJobs().length, 2);
    assert.ok(harness.daemon.switched.every((item) => item.modelId.includes(QWEN_NEW)));
    const notification = [...harness.paseo.sends].reverse().find((item) => item.agentId === "parent-1");
    assert.ok(notification, "必须通知主会话/父会话接管");
    assert.match(notification.text, /全部|耗尽/);
    assert.match(notification.text, /主/);
    assert.match(notification.text, /第三个 DSH 模型/);
    assert.match(notification.text, /Gemini Neon/);
  } finally {
    await harness.cleanup();
  }
});

test("R65: 钉定的千问型号下架时返工明确失败，切源终态失败不回落 DeepSeek", async () => {
  // 返工路径：已完成的首个千问任务，原钉定型号下架，目录只剩更新千问/旧千问/DeepSeek。
  const reworkHarness = await createEngineHarness({ models: baseModels() });
  try {
    const { escJobId } = await prepareEscalatedJob(reworkHarness);
    const finished = await triggerTurn(reworkHarness, escJobId, { kind: "completed" });
    assert.equal(terminalStatus(finished), "completed");
    reworkHarness.paseo.models = [
      entry("tp1", DS_NEW, DS_LEVELS),
      entry("qw-old", QWEN_OLD, QWEN_LEVELS),
      entry("qw-next", QWEN_NEXT, QWEN_LEVELS),
    ];
    const switchedBefore = reworkHarness.daemon.switched.length;
    const result = await reworkHarness.engine.followupJob({ jobId: escJobId, prompt: "下架后返工" }, toolContext(reworkHarness.paseo), reworkHarness.settings);
    assert.equal(result.status, "pinned_model_unavailable", `got ${JSON.stringify(result)}`);
    if (result.status === "pinned_model_unavailable") {
      assert.equal(result.targetModel, QWEN_NEW);
      assert.match(result.message, /千问 max/);
      assert.match(result.message, new RegExp(QWEN_NEW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(result.message, /不会静默更换|不会换|不会回落/);
      assert.match(result.message, /DeepSeek/);
      assert.deepEqual(result.availableDeepSeekModels, [], "千问任务的可用型号列表不得混入 DeepSeek");
    }
    const after = reworkHarness.store.getJob(escJobId)!;
    assert.equal(after.targetModel, QWEN_NEW);
    assert.equal(after.followupCount, 0, "失败返工不得改写任务");
    assert.equal(after.rounds?.length, 1);
    assert.equal(reworkHarness.daemon.switched.length, switchedBefore);
    assert.equal(reworkHarness.paseo.created.length, 2);
  } finally {
    await reworkHarness.cleanup();
  }

  // 切源路径：运行中的升级任务，原钉定型号下架后遇供应商故障，明确终态失败而非迁移 DeepSeek。
  const failoverHarness = await createEngineHarness({ models: baseModels() });
  try {
    const { escJobId } = await prepareEscalatedJob(failoverHarness);
    failoverHarness.paseo.models = [
      entry("tp1", DS_NEW, DS_LEVELS),
      entry("tp2", DS_NEW, DS_LEVELS),
      entry("qw-old", QWEN_OLD, QWEN_LEVELS),
      entry("qw-next", QWEN_NEXT, QWEN_LEVELS),
    ];
    const ended = await triggerTurn(failoverHarness, escJobId, { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } });
    assert.equal(ended.phase.kind, "terminal");
    assert.equal(terminalStatus(ended), "failed", "钉定型号下架必须终态 failed，而非切换到其他模型续跑");
    assert.equal(ended.targetModel, QWEN_NEW, "终态仍保留原钉定千问型号，不得改成 DeepSeek 或更新千问");
    assert.match(ended.lastError ?? "", /千问 max/);
    assert.match(ended.lastError ?? "", new RegExp(QWEN_NEW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(ended.lastError ?? "", /不可用|不在 DSH 实时模型目录/);
    assert.equal(failoverHarness.paseo.created.length, 2, "不得创建其他模型的替换子代理");
    assert.equal(failoverHarness.daemon.switched.length, 0, "不得原地切到其他模型");
    assert.ok(typeof ended.escalation?.fromJobId === "string" && ended.escalation.fromJobId.length > 0);
    assert.deepEqual(ended.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "failed"]]);
    const notification = [...failoverHarness.paseo.sends].reverse().find((item) => item.agentId === "parent-1");
    assert.ok(notification);
    assert.match(notification.text, /千问 max|钉定的/);
    assert.match(notification.text, /DeepSeek/);
  } finally {
    await failoverHarness.cleanup();
  }
});

test("R65: 重启后仍可升级并钉定千问，旧状态文件兼容且未知字段不丢", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  let store3: StateStore | undefined;
  let engine3: DshOrchestrator | undefined;
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    await harness.store.flush();
    const rawPath = harness.store.filePath;
    const raw = JSON.parse(await readFile(rawPath, "utf8")) as { jobs: Record<string, Record<string, unknown>>; [key: string]: unknown };
    assert.equal(Array.isArray(raw.jobs[sourceJobId]?.rounds), true);
    assert.equal((raw.jobs[sourceJobId]?.rounds as unknown[]).length, 2);
    // 模拟未来版本写入的未知顶层/任务级字段，以及升级前旧版本写下的无新字段任务记录。
    raw.futureTopLevelField = { keep: true, note: "unknown-fields-must-survive" };
    raw.jobs[sourceJobId]!.futureJobField = { keep: "job-level" };
    const legacyRaw = structuredClone(raw.jobs[sourceJobId]!);
    delete legacyRaw.rounds;
    delete legacyRaw.escalation;
    delete legacyRaw.futureJobField;
    legacyRaw.jobId = "legacy-old-state-job";
    legacyRaw.parentAgentId = "parent-old-version";
    raw.jobs["legacy-old-state-job"] = legacyRaw;
    await writeFile(rawPath, JSON.stringify(raw, null, 2), "utf8");

    // 第一次重启：旧字段缺失可加载，未知字段不丢。
    store2 = new StateStore(rawPath);
    const loaded = await store2.load();
    assert.deepEqual((loaded as unknown as Record<string, unknown>).futureTopLevelField, { keep: true, note: "unknown-fields-must-survive" });
    assert.deepEqual((loaded.jobs[sourceJobId] as unknown as Record<string, unknown>).futureJobField, { keep: "job-level" });
    assert.equal(loaded.jobs["legacy-old-state-job"]?.rounds, undefined, "旧记录缺 rounds 保持缺失，不伪造");
    assert.equal(loaded.jobs["legacy-old-state-job"]?.escalation, undefined);
    assert.deepEqual(loaded.jobs[sourceJobId]?.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"], ["max", "completed"]]);
    assert.equal(loaded.jobs[sourceJobId]?.phase.kind, "terminal");
    const makeEngine = (store: StateStore): DshOrchestrator =>
      new DshOrchestrator({
        store,
        catalog: new ModelCatalogCache(0),
        daemon: harness.daemon as never,
        now: () => Date.now(),
        rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
      });
    engine2 = makeEngine(store2);
    const result = await engine2.dispatchJob(escalationInput({ escalateFromJobId: sourceJobId, escalationReason: "重启后仍满足条件，升级千问" }), toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "dispatched", `restart escalation failed: ${JSON.stringify(result)}`);
    if (result.status !== "dispatched") return;
    assert.equal(result.model, QWEN_NEW);
    const escJobId = result.jobId;
    await store2.flush();
    const saved = JSON.parse(await readFile(rawPath, "utf8")) as { jobs: Record<string, Record<string, unknown>>; [key: string]: unknown };
    assert.deepEqual(saved.futureTopLevelField, { keep: true, note: "unknown-fields-must-survive" }, "保存后未知顶层字段不丢");
    assert.deepEqual(saved.jobs[sourceJobId]?.futureJobField, { keep: "job-level" }, "保存后未知任务字段不丢");
    assert.equal((saved.jobs[escJobId]?.escalation as { fromJobId?: string } | undefined)?.fromJobId, sourceJobId);
    assert.equal(saved.jobs[escJobId]?.targetModel, QWEN_NEW);
    await engine2.dispose();
    engine2 = undefined;
    store2.dispose();
    store2 = undefined;

    // 第二次重启：目录已有更新千问，升级任务仍钉定原千问型号；重复升级仍被拒绝。
    harness.paseo.models = [...baseModels(), entry("qw-next", QWEN_NEXT, QWEN_LEVELS)];
    store3 = new StateStore(rawPath);
    await store3.load();
    engine3 = makeEngine(store3);
    const restored = store3.getJob(escJobId)!;
    assert.equal(restored.escalation?.fromJobId, sourceJobId);
    assert.equal(restored.targetModel, QWEN_NEW);
    const round = await triggerTurn(harness, escJobId, { kind: "completed" }, engine3);
    assert.equal(terminalStatus(round), "completed");
    const rework = await engine3.followupJob({ jobId: escJobId, prompt: "重启后返工", thinkingOptionId: "max" }, toolContext(harness.paseo), harness.settings);
    assert.equal(rework.status, "dispatched");
    if (rework.status === "dispatched") {
      assert.equal(rework.model, QWEN_NEW, "重启后仍钉定原 qwen4-max，不漂移到 qwen5-max");
      assert.equal(rework.targetModel, QWEN_NEW);
      assert.equal(rework.modelId, modelId("qw-new", QWEN_NEW));
      assert.equal(rework.thinkingOptionId, "max");
      assert.equal(rework.reusedChild, true);
    }
    assert.equal(harness.daemon.switched.at(-1)?.modelId, modelId("qw-new", QWEN_NEW));
    const persistedAfter = store3.getJob(escJobId)!;
    assert.equal(persistedAfter.escalation?.fromJobId, sourceJobId);
    assert.equal(persistedAfter.targetModel, QWEN_NEW);
    assert.equal((persistedAfter as unknown as Record<string, unknown>).futureJobField, undefined, "新任务不凭空带旧任务的未知字段");
    const duplicate = await engine3.dispatchJob(escalationInput({ escalateFromJobId: sourceJobId, escalationReason: "重启后重复请求" }), toolContext(harness.paseo), harness.settings);
    assert.equal(duplicate.status, "escalation_rejected");
    if (duplicate.status === "escalation_rejected") assert.deepEqual(duplicate.missingConditions, ["e"]);
    assert.equal(store3.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId).length, 1);
  } finally {
    if (engine3) await engine3.dispose();
    store3?.dispose();
    if (engine2) await engine2.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("R65: dsh_pool_status 近期记录显示升级来源、原因与结局", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const { sourceJobId, escJobId } = await prepareEscalatedJob(harness);
    const first = SnapshotSchema.parse(await harness.engine.buildSnapshot(harness.api, harness.settings, { refreshModels: false }));
    const running = first.recentJobs.find((item) => item.jobId === escJobId);
    assert.ok(running, "近期记录必须包含升级任务");
    assert.equal(running.status, "running");
    assert.equal(running.targetModel, QWEN_NEW);
    assert.equal(running.escalation?.fromJobId, sourceJobId);
    assert.equal(running.escalation?.fromModel, DS_NEW);
    assert.equal(running.escalation?.reason, VALID_REASON);
    assert.ok(Number.isFinite(running.escalation?.at));
    const sourceSummary = first.recentJobs.find((item) => item.jobId === sourceJobId);
    assert.ok(sourceSummary);
    assert.equal(sourceSummary.status, "completed");
    assert.deepEqual(sourceSummary.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"], ["max", "completed"]]);

    // 升级任务正常结束：结局可见。
    await triggerTurn(harness, escJobId, { kind: "completed" });
    // 千问返工 1 轮后仍正常结束（是否达标由主控判断），返工轮数与逐轮结局可见。
    const rework = await harness.engine.followupJob({ jobId: escJobId, prompt: "千问第 1 轮返工", thinkingOptionId: "high" }, toolContext(harness.paseo), harness.settings);
    assert.equal(rework.status, "dispatched");
    await triggerTurn(harness, escJobId, { kind: "completed" });
    const second = SnapshotSchema.parse(await harness.engine.buildSnapshot(harness.api, harness.settings, { refreshModels: false }));
    const done = second.recentJobs.find((item) => item.jobId === escJobId);
    assert.ok(done);
    assert.equal(done.status, "completed");
    assert.equal(done.followupCount, 1);
    assert.equal(done.targetModel, QWEN_NEW);
    assert.equal(done.escalation?.fromJobId, sourceJobId);
    assert.equal(done.escalation?.reason, VALID_REASON);
    assert.deepEqual(done.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "completed"], ["high", "completed"]]);
    const serialized = JSON.stringify(second);
    assert.ok(serialized.includes('"escalation"') && serialized.includes('"fromJobId"') && serialized.includes('"reason"'));
  } finally {
    await harness.cleanup();
  }
});

test("R65: 工具说明、系统提示与设置说明同步默认 DeepSeek 与程序化升级例外", async () => {
  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude");
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  // 两仓共用分级文字及固定哈希绝不能被本次改动漂移。
  const tiersSha = createHash("sha256").update(SCHEDULING_THINKING_TIERS, "utf8").digest("hex");
  assert.equal(tiersSha, DSH_THINKING_TIERS_SHA256);
  for (const [label, text] of [["prompt", prompt], ["dispatch", dispatch], ["followup", followup]] as const) {
    assert.ok(text.includes(SCHEDULING_THINKING_TIERS), `${label} 必须逐字包含共用分级文字`);
    assert.ok(!text.includes("省略时默认 high"), `${label} 不得出现旧的省略时默认 high`);
  }
  // 默认仍是固定 DeepSeek，只保留程序核验的升级例外，而不是 AI 自由选择模型。
  assert.ok(prompt.includes("调度模型固定为 DeepSeek（默认"));
  assert.ok(prompt.includes("escalateFromJobId"));
  assert.ok(prompt.includes("escalationReason"));
  assert.ok(prompt.includes("escalation_rejected"));
  assert.ok(prompt.includes("escalation_unavailable"));
  assert.ok(prompt.includes("程序核验"));
  assert.ok(prompt.includes("最高档"));
  assert.ok(prompt.includes("两轮"));
  assert.ok(prompt.includes("千问 max"));
  assert.ok(prompt.includes("qwen<版本>-max"));
  assert.ok(prompt.includes("第三个 DSH 模型"));
  assert.ok(prompt.includes("Gemini Neon"));
  assert.ok(prompt.includes("GLM"));
  assert.ok(!prompt.includes("返工升级只提高 `thinkingOptionId`，不更换模型；已是该模型最高档仍不达标时，立即由主会话重审方案或直接接手。"), "系统提示不得残留与新升级链矛盾的旧返工止损表述");
  assert.ok(!prompt.includes("返工升级只提高推理等级，不更换 DSH 模型"), "系统提示不得残留不更换 DSH 模型表述");
  assert.ok(!prompt.includes("qwen4-max") && !prompt.includes("1214") && !prompt.includes("2026"), "提示词不得写死带日期的具体型号");
  // 工具说明同步，且仍不暴露 model 选择。
  assert.ok(dispatch.includes("escalateFromJobId") && dispatch.includes("escalationReason"));
  assert.ok(dispatch.includes("1～500"));
  assert.ok(dispatch.includes("escalation_rejected") && dispatch.includes("escalation_unavailable"));
  assert.ok(dispatch.includes("千问 max") && dispatch.includes("qwen<版本>-max"));
  assert.ok(dispatch.includes("第三个 DSH 模型"));
  assert.ok(dispatch.includes("旧调用若传入 model 会被忽略且不会报错"));
  assert.ok(dispatch.includes(SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!/可选 model|自主选择|自选/.test(dispatch));
  assert.ok(!/qwen4-max|glm-5\.4|1214/.test(dispatch));
  assert.ok(followup.includes("千问"));
  assert.ok(followup.includes("escalateFromJobId"));
  assert.ok(followup.includes("钉定同一千问型号") || followup.includes("钉定原千问型号"));
  assert.ok(followup.includes("只提高推理等级、不更换模型"), "dsh_followup 自身仍只调档位，升级须走 dsh_dispatch 新会话");
  assert.ok(followup.includes("只提高推理等级、不更换模型"));
  assert.ok(!followup.includes(SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  // 设置页说明同步（真实浏览器渲染断言见 verify-ui「派单 166」检查）。
  const managerSource = await readFile(fileURLToPath(new URL("../client/supplier-manager.tsx", import.meta.url).href), "utf8");
  assert.ok(!managerSource.includes("调度固定使用 DeepSeek"), "设置页不得再写固定使用 DeepSeek");
  assert.ok(managerSource.includes("默认固定使用 DeepSeek"));
  assert.ok(managerSource.includes("千问 max"));
  assert.ok(managerSource.includes("程序核验"));
  assert.ok(managerSource.includes("最高档连续两轮") || managerSource.includes("最高档连续两轮未完成主体"));
  assert.ok(managerSource.includes("不会改用其他模型（程序核验的难题升级除外）") || managerSource.includes("程序核验的难题升级除外"));
});

// ---------------------------------------------------------------------------
// 派单 166 发版前补丁：创建阶段不确定传输错误 → 对账取消且从未绑定的升级尝试不能永久占用名额。
// 先红后绿：这些用例先在 2877dbe 上跑出红基线，再实现可靠字段与占用判定。
// ---------------------------------------------------------------------------

test("R65补丁: 不确定传输错误后对账取消且从未运行的升级尝试不占用名额，可再次升级且只建一个", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    assert.equal(harness.paseo.created.length, 1);
    harness.paseo.spawnError = Object.assign(new Error("socket hang up: transport connection reset"), { code: "ECONNRESET" });
    await assert.rejects(
      () => requestEscalation(harness, sourceJobId, "首次升级遇不确定传输错误，子会话可能未创建"),
      /socket hang up|transport|connection reset/i,
    );
    harness.paseo.spawnError = null;
    const failedAttempt = harness.store.listJobs().find((job) => job.jobId !== sourceJobId && job.escalation?.fromJobId === sourceJobId);
    assert.ok(failedAttempt, "不确定错误必须保留带 escalation 标记的 canceling 记录交给对账");
    assert.equal(failedAttempt.phase.kind, "canceling");
    assert.equal(failedAttempt.targetModel, QWEN_NEW);
    assert.equal(harness.paseo.created.length, 2, "FakePaseo 记录到一次失败的建会话调用，但没有生成子代理");
    assert.equal(harness.paseo.agents.size, 2, "只有父会话与已结束的原 DeepSeek 任务子会话；失败的升级调用从未绑定千问子会话");

    // canceling（对账尚未终结）期间仍视为占用：再次请求被拒且不发起新的建会话。
    const duringReconcile = await requestEscalation(harness, sourceJobId, "对账期间再次请求升级");
    assert.equal(duringReconcile.status, "escalation_rejected");
    if (duringReconcile.status === "escalation_rejected") {
      assert.deepEqual(duringReconcile.missingConditions, ["e"]);
      assert.match(duringReconcile.message, /已经升级过|已升级过|只允许一个/);
    }
    assert.equal(harness.paseo.created.length, 2, "canceling 期间被拒不得再建会话");
    assert.equal(harness.store.listJobs().length, 2);

    // 对账确认守护进程里没有对应子会话：终结为 terminal/canceled。
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: failedAttempt.jobId });
    const settled = harness.store.getJob(failedAttempt.jobId)!;
    assert.equal(terminalStatus(settled), "canceled");
    assert.equal(settled.phase.kind === "terminal" ? settled.phase.runtime : "not-terminal", null, "终态没有 runtime");
    // 核对 #terminateJob（终结器）实际写入的 rounds：即使从未运行，也会写一条 canceled/null 的结算记录。
    // 因此绝不能把 rounds.length > 0 当作“千问运行过”的依据。
    assert.deepEqual(settled.rounds, [{ round: 1, thinkingOptionId: null, outcome: "canceled" }]);
    assert.equal(settled.escalation?.fromJobId, sourceJobId, "审计记录与 escalation 标记原样保留");

    // 从未绑定且从未运行的终态取消尝试不算已升级过：重试必须放行，并真的新建唯一一个千问任务。
    const retry = await requestEscalation(harness, sourceJobId, "确认千问从未运行，重新升级");
    assert.equal(retry.status, "dispatched", `从未运行的取消尝试不得永久占用名额：${JSON.stringify(retry)}`);
    if (retry.status !== "dispatched") return;
    assert.notEqual(retry.jobId, failedAttempt.jobId, "重试应创建新任务；旧取消记录只保留作审计");
    assert.equal(retry.model, QWEN_NEW);
    assert.equal(retry.thinkingOptionId, "high");
    const retryJob = harness.store.getJob(retry.jobId)!;
    assert.equal(retryJob.escalation?.fromJobId, sourceJobId);
    assert.equal(retryJob.phase.kind, "running");
    assert.equal(harness.paseo.created.length, 3, "只新增一次建会话调用");
    assert.equal(harness.paseo.agents.size, 3, "只有父会话、原 DeepSeek 子会话与唯一新千问子会话");
    // 审计记录仍在，但占用中的升级任务只有新创建的一个。
    const allAttempts = harness.store.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId);
    assert.equal(allAttempts.length, 2);
    assert.equal(allAttempts.filter((job) => job.phase.kind !== "terminal").length, 1);
    // 新任务正在运行后，再次请求必须被拒，证明重试也只建出一个可用升级任务。
    const again = await requestEscalation(harness, sourceJobId, "再次请求不得建第二个升级任务");
    assert.equal(again.status, "escalation_rejected");
    if (again.status === "escalation_rejected") assert.deepEqual(again.missingConditions, ["e"]);
    assert.equal(harness.store.listJobs().length, 3);
    assert.equal(harness.paseo.created.length, 3);
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("R65补丁: 不确定错误后对账找回已绑定子会话并归档取消的千问任务仍算已运行过", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    harness.paseo.spawnError = new Error("socket hang up: transport connection reset");
    await assert.rejects(() => requestEscalation(harness, sourceJobId, "不确定错误，但守护进程实际已创建子会话"), /socket hang up|transport/i);
    harness.paseo.spawnError = null;
    const attempt = harness.store.listJobs().find((job) => job.jobId !== sourceJobId && job.escalation?.fromJobId === sourceJobId)!;
    assert.equal(attempt.phase.kind, "canceling");
    // 模拟宿主其实已创建子会话、只是创建响应丢失：对账会按 jobId 找回并归档。
    harness.paseo.addAgent({
      id: "late-qwen-child",
      status: "running",
      labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": attempt.jobId, "dsh-orchestrator.attempt": "1" },
      metadata: {
        "dsh-orchestrator.managed": true,
        "dsh-orchestrator.jobId": attempt.jobId,
        "dsh-orchestrator.attempt": "1",
        "dsh-orchestrator.supplier": "qw-new",
      },
    });
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: attempt.jobId });
    const settled = harness.store.getJob(attempt.jobId)!;
    assert.equal(terminalStatus(settled), "canceled");
    assert.ok(harness.paseo.archives.includes("late-qwen-child"), "找回的子会话应被归档");
    assert.equal(settled.phase.kind === "terminal" ? settled.phase.runtime : "not-terminal", null);
    assert.equal((settled as unknown as { firstPromptDelivered?: boolean }).firstPromptDelivered, true, "首个提示已随已绑定子会话送达的可靠证据必须持久化");
    assert.deepEqual(settled.rounds, [{ round: 1, thinkingOptionId: null, outcome: "canceled" }], "终态 rounds 仍是取消结算，不靠它猜测是否运行");
    const retry = await requestEscalation(harness, sourceJobId, "已绑定过子会话不得再次升级");
    assert.equal(retry.status, "escalation_rejected", "已绑定子会话并归档取消的千问任务仍占用升级名额");
    if (retry.status === "escalation_rejected") assert.deepEqual(retry.missingConditions, ["e"]);
    assert.equal(harness.store.listJobs().length, 2);
    assert.equal(harness.paseo.created.length, 2);
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("R65补丁: 千问真正运行过（完成、失败或取消）后仍算已升级，不得再次升级", async () => {
  const variants: Array<{ name: string; outcome: TurnOutcomeInput }> = [
    { name: "完成", outcome: { kind: "completed" } },
    { name: "失败", outcome: { kind: "failed", error: { message: "子代理回合报错：工具参数解析失败，无法继续" } } },
    { name: "取消", outcome: { kind: "canceled" } },
  ];
  for (const variant of variants) {
    const harness = await createEngineHarness({ models: baseModels() });
    try {
      const { sourceJobId, escJobId } = await prepareEscalatedJob(harness);
      const ended = await triggerTurn(harness, escJobId, variant.outcome);
      assert.equal(ended.phase.kind, "terminal", variant.name);
      const status = terminalStatus(ended);
      if (variant.name === "完成") assert.equal(status, "completed");
      if (variant.name === "取消") assert.equal(status, "canceled");
      if (variant.name === "失败") assert.notEqual(status, "completed");
      assert.equal(ended.phase.kind === "terminal" ? ended.phase.runtime?.modelId : "", modelId("qw-new", QWEN_NEW), `${variant.name}: 千问真实运行过，runtime 有绑定证据`);
      assert.deepEqual(ended.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", status]], `${variant.name}: 千问实际跑过一轮`);
      const retry = await requestEscalation(harness, sourceJobId, `千问已运行并${variant.name}，不得重新升级`);
      assert.equal(retry.status, "escalation_rejected", variant.name);
      if (retry.status === "escalation_rejected") {
        assert.deepEqual(retry.missingConditions, ["e"], variant.name);
        assert.match(retry.message, /已经升级过/);
      }
      assert.equal(harness.store.listJobs().length, 2, `${variant.name}: 不得建第二个升级任务`);
      assert.equal(harness.paseo.created.length, 2, `${variant.name}: 不得再建千问子会话`);
    } finally {
      await harness.cleanup();
    }
  }
});

test("R65补丁: 重启后从未运行的取消尝试仍可升级，千问已运行后取消仍被拒的结论不变", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  let store3: StateStore | undefined;
  let engine3: DshOrchestrator | undefined;
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    harness.paseo.spawnError = new Error("socket hang up: transport connection reset");
    await assert.rejects(() => requestEscalation(harness, sourceJobId, "重启前的不确定错误"), /socket hang up|transport/i);
    harness.paseo.spawnError = null;
    const failedAttempt = harness.store.listJobs().find((job) => job.jobId !== sourceJobId && job.escalation?.fromJobId === sourceJobId)!;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: failedAttempt.jobId });
    assert.equal(terminalStatus(harness.store.getJob(failedAttempt.jobId)!), "canceled");
    await harness.store.flush();
    const rawPath = harness.store.filePath;
    const makeEngine = (store: StateStore): DshOrchestrator =>
      new DshOrchestrator({
        store,
        catalog: new ModelCatalogCache(0),
        daemon: harness.daemon as never,
        now: () => Date.now(),
        rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
      });

    // 第一次重启：读取持久化状态后，从未运行的取消尝试仍应被识别为不占用名额。
    store2 = new StateStore(rawPath);
    await store2.load();
    const restoredNeverRan = store2.getJob(failedAttempt.jobId)!;
    assert.equal(terminalStatus(restoredNeverRan), "canceled");
    assert.deepEqual(restoredNeverRan.rounds, [{ round: 1, thinkingOptionId: null, outcome: "canceled" }]);
    assert.notEqual((restoredNeverRan as unknown as { firstPromptDelivered?: boolean }).firstPromptDelivered, true);
    engine2 = makeEngine(store2);
    const retry = await engine2.dispatchJob(
      escalationInput({ escalateFromJobId: sourceJobId, escalationReason: "重启后确认千问从未运行，重试升级" }),
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(retry.status, "dispatched", `重启后从未运行的取消尝试仍可升级：${JSON.stringify(retry)}`);
    if (retry.status !== "dispatched") return;
    assert.notEqual(retry.jobId, failedAttempt.jobId);
    assert.equal(retry.model, QWEN_NEW);
    // 让重试出来的千问真正跑起来，然后在运行中被取消。
    const canceled = await triggerTurn(harness, retry.jobId, { kind: "canceled" }, engine2);
    assert.equal(terminalStatus(canceled), "canceled");
    assert.equal((canceled as unknown as { firstPromptDelivered?: boolean }).firstPromptDelivered, true);
    assert.deepEqual(canceled.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "canceled"]]);
    const deniedBeforeRestart = await engine2.dispatchJob(
      escalationInput({ escalateFromJobId: sourceJobId, escalationReason: "千问已运行并取消，不得再次升级" }),
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(deniedBeforeRestart.status, "escalation_rejected");
    if (deniedBeforeRestart.status === "escalation_rejected") assert.deepEqual(deniedBeforeRestart.missingConditions, ["e"]);
    await store2.flush();
    await engine2.dispose();
    engine2 = undefined;
    store2.dispose();
    store2 = undefined;

    // 第二次重启：两类取消记录的持久化证据都能还原，结论与重启前一致。
    store3 = new StateStore(rawPath);
    await store3.load();
    engine3 = makeEngine(store3);
    const oldNeverRan = store3.getJob(failedAttempt.jobId)!;
    const ranThenCanceled = store3.getJob(retry.jobId)!;
    assert.equal(terminalStatus(oldNeverRan), "canceled");
    assert.equal(terminalStatus(ranThenCanceled), "canceled");
    assert.equal((ranThenCanceled as unknown as { firstPromptDelivered?: boolean }).firstPromptDelivered, true, "运行过的可靠证据必须跨重启保留");
    assert.ok(ranThenCanceled.phase.kind === "terminal" && ranThenCanceled.phase.runtime !== null, "运行过的取消任务保留 runtime");
    assert.deepEqual(ranThenCanceled.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["high", "canceled"]]);
    const deniedAfterRestart = await engine3.dispatchJob(
      escalationInput({ escalateFromJobId: sourceJobId, escalationReason: "重启后千问已运行取消仍不得再次升级" }),
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(deniedAfterRestart.status, "escalation_rejected", "千问真正运行过并取消，重启后仍算已升级");
    if (deniedAfterRestart.status === "escalation_rejected") assert.deepEqual(deniedAfterRestart.missingConditions, ["e"]);
    assert.equal(store3.listJobs().length, 3, "审计记录：原任务 + 从未运行的取消尝试 + 运行后取消的千问任务");
    assert.equal(harness.paseo.created.length, 3, "没有建出额外升级任务");
  } finally {
    harness.paseo.spawnError = null;
    if (engine3) await engine3.dispose();
    store3?.dispose();
    if (engine2) await engine2.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("DSH-05: escalated qianwen job hard-stops at two followups — third is rejected with limit 2 and handoff wording, and stays rejected after restart", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  try {
    const { escJobId } = await prepareEscalatedJob(harness);
    let job = await triggerTurn(harness, escJobId, { kind: "completed" });
    assert.equal(terminalStatus(job), "completed");
    for (const round of [1, 2]) {
      const rework = await harness.engine.followupJob(
        { jobId: escJobId, prompt: `千问第 ${round} 轮返工` },
        toolContext(harness.paseo),
        harness.settings,
      );
      assert.equal(rework.status, "dispatched", `followup round ${round} must still be allowed: ${JSON.stringify(rework)}`);
      job = await triggerTurn(harness, escJobId, { kind: "completed" });
      assert.equal(terminalStatus(job), "completed");
      assert.equal(job.followupCount, round);
    }
    const createdBeforeThird = harness.paseo.created.length;
    const switchedBeforeThird = harness.daemon.switched.length;
    const third = await harness.engine.followupJob(
      { jobId: escJobId, prompt: "千问第 3 轮返工必须被程序硬止损拒绝" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(third.status, "followup_limit_reached", `third escalated followup must be rejected, got ${JSON.stringify(third)}`);
    if (third.status === "followup_limit_reached") {
      assert.equal(third.limit, 2, "escalated qianwen job's reported limit is two followups");
      assert.match(third.message, /主会话/);
      assert.match(third.message, /Gemini Neon/, "handoff wording must mention cross-host fallback channel");
    }
    assert.equal(harness.store.getJob(escJobId)?.followupCount, 2, "rejected followup must not increment count");
    assert.equal(harness.store.getJob(escJobId)?.followupHistory.length, 2, "rejected followup must not mutate history");
    assert.equal(harness.paseo.created.length, createdBeforeThird, "rejected followup must not spawn a replacement child");
    assert.equal(harness.daemon.switched.length, switchedBeforeThird, "rejected followup must not switch models");

    // Restart from the durable state: the escalation marker still drives limit 2.
    await harness.store.flush();
    store2 = new StateStore(harness.store.filePath);
    await store2.load();
    engine2 = new DshOrchestrator({
      store: store2,
      catalog: new ModelCatalogCache(0),
      daemon: harness.daemon as never,
      now: () => Date.now(),
      rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
    });
    const afterRestart = await engine2.followupJob(
      { jobId: escJobId, prompt: "重启后第 3 轮返工仍必须被拒" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(afterRestart.status, "followup_limit_reached", `after restart got ${JSON.stringify(afterRestart)}`);
    if (afterRestart.status === "followup_limit_reached") {
      assert.equal(afterRestart.limit, 2);
      assert.match(afterRestart.message, /Gemini Neon/);
    }
    assert.equal(store2.getJob(escJobId)?.followupCount, 2);
  } finally {
    if (engine2) await engine2.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("DSH-05 regression: old DeepSeek jobs still keep the three-followup limit", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness); // initial round + 1 followup -> followupCount 1
    for (const expected of [2, 3]) {
      const rework = await harness.engine.followupJob(
        { jobId: sourceJobId, prompt: `DeepSeek 第 ${expected} 轮返工` },
        toolContext(harness.paseo),
        harness.settings,
      );
      assert.equal(rework.status, "dispatched", `DeepSeek followup round ${expected} must remain allowed: ${JSON.stringify(rework)}`);
      const job = await triggerTurn(harness, sourceJobId, { kind: "completed" });
      assert.equal(terminalStatus(job), "completed");
      assert.equal(job.followupCount, expected);
      assert.equal(job.escalation, undefined);
    }
    const fourth = await harness.engine.followupJob(
      { jobId: sourceJobId, prompt: "第 4 轮应被旧的 3 次上限拒绝" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(fourth.status, "followup_limit_reached", `got ${JSON.stringify(fourth)}`);
    if (fourth.status === "followup_limit_reached") {
      assert.equal(fourth.limit, 3, "old DeepSeek jobs keep limit 3");
      assert.equal(fourth.message.includes("Gemini Neon"), false, "legacy DeepSeek limit message keeps its original handoff wording");
    }
    assert.equal(harness.store.getJob(sourceJobId)?.followupCount, 3);
  } finally {
    await harness.cleanup();
  }
});

test("DSH-06: half-open escalation probe lease is rolled back when a concurrent followup makes the source non-terminal — worst-case interleaving", async () => {
  const now = 1_800_000_000_000;
  const harness = await createEngineHarness({ models: baseModels(), now: () => now, catalogTtlMs: 60_000 });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    // Only one qwen4-max candidate (qw-new); remove the qwen4-max peer so it is the only selectable candidate.
    harness.paseo.models = [
      entry("tp1", DS_NEW, DS_LEVELS),
      entry("tp2", DS_NEW, DS_LEVELS),
      entry("qw-old", QWEN_OLD, QWEN_LEVELS),
      entry("qw-new", QWEN_NEW, QWEN_LEVELS),
      entry("glm1", GLM, ["low", "high", "max"]),
    ];
    const qwenCandidate = modelId("qw-new", QWEN_NEW);
    harness.store.current.breakers[qwenCandidate] = {
      modelId: qwenCandidate,
      supplier: "qw-new",
      modelName: QWEN_NEW,
      state: "open",
      tripKind: "quota",
      trippedAt: now - 10_000,
      resetAt: now - 1, // effectiveState(now) === "half-open" with an expired/absent probe lease
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
    harness.catalog.invalidate();
    const originalListModels = harness.paseo.providersApi.listModels;
    let releaseSecondRefresh!: () => void;
    const secondRefreshGate = new Promise<void>((resolve) => { releaseSecondRefresh = resolve; });
    let noteSecondRefreshStarted!: () => void;
    const secondRefreshStarted = new Promise<void>((resolve) => { noteSecondRefreshStarted = resolve; });
    let listCalls = 0;
    harness.paseo.providersApi.listModels = async () => {
      listCalls += 1;
      if (listCalls === 1) {
        // Pre-validation sees a valid DeepSeek-only catalog; no qwen max yet, so dispatch must force-refresh.
        return { models: [entry("tp1", DS_NEW, DS_LEVELS), entry("tp2", DS_NEW, DS_LEVELS)], error: null };
      }
      if (listCalls === 2) {
        noteSecondRefreshStarted();
        await secondRefreshGate;
        return { models: harness.paseo.models, error: null };
      }
      return { models: harness.paseo.models, error: null };
    };

    // 1) Dispatch passes read-only escalation validation, then hangs on its forced catalog refresh.
    const pendingEscalation = requestEscalation(harness, sourceJobId);
    await secondRefreshStarted;

    // 2) While dispatch is suspended after validation, a concurrent followup reworks the same DeepSeek
    // source and makes it non-terminal (running). It uses the fresh catalog cache (no deadlock with refresh).
    const concurrentFollowup = await harness.engine.followupJob(
      { jobId: sourceJobId, prompt: "并发返工先改变原任务状态" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(concurrentFollowup.status, "dispatched", `concurrent followup failed: ${JSON.stringify(concurrentFollowup)}`);
    assert.equal(harness.store.getJob(sourceJobId)?.phase.kind, "running");
    assert.equal(listCalls, 2, "followup reuses the TTL-fresh catalog cache while the forced refresh is gated");

    // 3) Release catalog refresh with qwen max available: old code claimed the half-open qwen probe and
    // then onAdmitted threw EscalationConflictError (source now running), leaking the 10-minute lease.
    releaseSecondRefresh();
    const rejected = await pendingEscalation;
    assert.equal(rejected.status, "escalation_rejected", `must reject because source is no longer terminal: ${JSON.stringify(rejected)}`);
    if (rejected.status === "escalation_rejected") {
      assert.deepEqual(rejected.missingConditions, ["b"]);
      assert.match(rejected.message, /未创建任何任务/);
    }
    const breakerAfterReject = harness.store.current.breakers[qwenCandidate];
    assert.equal(breakerAfterReject?.probeInFlightJobId, null, "rejected escalation must not leave a phantom probe lease");
    assert.equal(breakerAfterReject?.probeLeaseExpiresAt, null, "rejected escalation must not leave a probe lease deadline");
    assert.equal(harness.store.listJobs().length, 1, "rejected escalation creates no job");

    // 4) Finish the concurrent DeepSeek followup, then the immediately retried legal escalation must be
    // able to claim the same half-open qwen candidate instead of receiving probe_in_flight for 10 minutes.
    harness.paseo.providersApi.listModels = originalListModels;
    const finishedSource = await triggerTurn(harness, sourceJobId, { kind: "completed" });
    assert.equal(terminalStatus(finishedSource), "completed");
    assert.equal(finishedSource.followupCount, 2);
    const retried = await requestEscalation(harness, sourceJobId);
    assert.equal(retried.status, "dispatched", `next legal escalation must be admitted immediately, got ${JSON.stringify(retried)}`);
    if (retried.status === "dispatched") {
      assert.equal(retried.isProbe, true, "the half-open qwen candidate is selected as a probe");
      assert.equal(retried.model, QWEN_NEW);
      assert.equal(harness.store.current.breakers[qwenCandidate]?.probeInFlightJobId, retried.jobId);
    }
    assert.equal(harness.store.listJobs().length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("DSH-06: onAdmitted throwing after a half-open probe claim releases the probe lease and admissions slot", async () => {
  const now = 1_800_100_000_000;
  const harness = await createEngineHarness({ models: [entry("tp1", DS_NEW, DS_LEVELS)], now: () => now });
  try {
    const probeCandidate = modelId("tp1", DS_NEW);
    harness.store.current.breakers[probeCandidate] = {
      modelId: probeCandidate,
      supplier: "tp1",
      modelName: DS_NEW,
      state: "open",
      tripKind: "quota",
      trippedAt: now - 10_000,
      resetAt: now - 1,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
    const originalUpsert = harness.store.upsertJob.bind(harness.store);
    let failFirstAdmission = true;
    harness.store.upsertJob = (job) => {
      if (failFirstAdmission) {
        failFirstAdmission = false;
        throw new Error("simulated onAdmitted upsert failure");
      }
      originalUpsert(job);
    };
    await assert.rejects(
      () => harness.engine.dispatchJob({ title: "half-open-admit-fail", prompt: "p" }, toolContext(harness.paseo), harness.settings),
      /simulated onAdmitted upsert failure/,
    );
    assert.equal(harness.store.listJobs().length, 0);
    assert.equal(harness.store.current.breakers[probeCandidate]?.probeInFlightJobId, null, "onAdmitted failure must release the claimed half-open probe");
    assert.equal(harness.store.current.breakers[probeCandidate]?.probeLeaseExpiresAt, null, "probe lease deadline must be cleared");

    const next = await harness.engine.dispatchJob({ title: "half-open-after-failure", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(next.status, "dispatched", `next dispatch must be admitted with the released probe lease: ${JSON.stringify(next)}`);
    if (next.status === "dispatched") {
      assert.equal(next.isProbe, true);
      assert.equal(harness.store.current.breakers[probeCandidate]?.probeInFlightJobId, next.jobId);
    }
  } finally {
    await harness.cleanup();
  }
});
