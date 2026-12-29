// 240-DO-r116 F-01（先红后绿）：升级重试标记旧尝试 replacedBy 与旧尝试 followup 复活必须在同一
// 并发互斥域内；任何 await 之后、真正准入/置 running 之前都要复验 replacedBy 与终态。
import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchInput, DispatchResult, FollowupResult } from "../server/engine.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";
import { StateStore, type JobPhase, type ManagedJob } from "../server/state-store.ts";
import { createEngineHarness, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const DS_NEW = "deepseek-v4.1-flash-1214";
const QWEN_NEW = "qwen4-max";
const VALID_REASON = "最高档连续两轮仍未完成主体，需换新会话并升级千问 max";

function entry(supplier: string, modelName: string, levels: readonly string[]): RawProviderModel {
  return { id: JSON.stringify([supplier, modelName]), label: modelName, metadata: { group: supplier }, thinkingOptions: levels.map((id) => ({ id })) };
}

function baseModels(): RawProviderModel[] {
  return [
    entry("tp1", DS_NEW, ["low", "high", "max"]),
    entry("tp2", DS_NEW, ["low", "high", "max"]),
    entry("qw-new", QWEN_NEW, ["off", "low", "high", "xhigh", "max"]),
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
async function triggerCompletedTurn(harness: EngineHarness, jobId: string): Promise<ManagedJob> {
  const job = harness.store.getJob(jobId)!;
  assert.equal(job.phase.kind, "running", `job ${jobId} must be running`);
  const phase = job.phase as Extract<JobPhase, { kind: "running" }>;
  const child = harness.paseo.agents.get(phase.runtime.childAgentId)!;
  const turnId = `r116-f01-turn-${++turnCounter}`;
  child.timeline = [
    { turnId, seqEnd: 1, item: { type: "user_message", messageId: phase.activeAttempt.promptMessageId } },
    { turnId, seqEnd: 2, item: { type: "assistant_message", text: `completed-${turnCounter}` } },
  ];
  child.status = "idle";
  child.activeTurn = null;
  await harness.engine.handleTurnAfter(
    { agent: hookAgent(child), turnId, outcome: { kind: "completed" } as never },
    { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
    harness.settings,
  );
  return harness.store.getJob(jobId)!;
}

async function prepareEscalationSource(harness: EngineHarness): Promise<string> {
  const dispatched = await harness.engine.dispatchJob(
    { title: "source", prompt: "完成主体任务", thinkingOptionId: "max" },
    toolContext(harness.paseo),
    harness.settings,
  );
  assert.equal(dispatched.status, "dispatched", JSON.stringify(dispatched));
  if (dispatched.status !== "dispatched") throw new Error("unreachable");
  const jobId = dispatched.jobId;
  assert.equal((await triggerCompletedTurn(harness, jobId)).phase.kind, "terminal");
  const followup = await harness.engine.followupJob({ jobId, prompt: "验收返工：仍不达标" }, toolContext(harness.paseo), harness.settings);
  assert.equal(followup.status, "dispatched", JSON.stringify(followup));
  assert.equal((await triggerCompletedTurn(harness, jobId)).phase.kind, "terminal");
  return jobId;
}

function requestEscalation(harness: EngineHarness, sourceJobId: string, reason = VALID_REASON): Promise<DispatchResult> {
  return harness.engine.dispatchJob(
    { title: "升级千问", prompt: "接续现场并完成主体", escalateFromJobId: sourceJobId, escalationReason: reason } as unknown as DispatchInput,
    toolContext(harness.paseo),
    harness.settings,
  );
}

async function createCanceledNeverRunAttempt(harness: EngineHarness, sourceJobId: string): Promise<ManagedJob> {
  harness.paseo.spawnError = Object.assign(new Error("socket hang up: transport connection reset"), { code: "ECONNRESET" });
  await assert.rejects(() => requestEscalation(harness, sourceJobId, "首次升级遇不确定传输错误，子会话可能未创建"), /socket hang up|transport|connection reset/i);
  harness.paseo.spawnError = null;
  const failedAttempt = harness.store.listJobs().find((job) => job.jobId !== sourceJobId && job.escalation?.fromJobId === sourceJobId)!;
  assert.equal(failedAttempt.phase.kind, "canceling");
  await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: failedAttempt.jobId });
  const settled = harness.store.getJob(failedAttempt.jobId)!;
  assert.equal(settled.phase.kind === "terminal" && settled.phase.status, "canceled");
  assert.equal(settled.firstPromptDelivered, undefined);
  return settled;
}

test("240-DO-r116 F-01: concurrent followup on a never-run old attempt and escalation retry keep a single running escalation and never tear running+replacedBy", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const failedAttempt = await createCanceledNeverRunAttempt(harness, sourceJobId);
    const oldJobId = failedAttempt.jobId;
    assert.equal(failedAttempt.phase.kind, "terminal");
    assert.equal(failedAttempt.replacedBy, undefined, "no replacement exists before the concurrent retry");

    // External-boundary probe (FakePaseo/catalog only): suspend followup A at its first catalog
    // await after it already passed the initial replacedBy check. Retry B runs while A is parked.
    const originalGetModels = harness.catalog.getModels.bind(harness.catalog);
    let releaseFollowupCatalog!: () => void;
    const followupCatalogGate = new Promise<void>((resolve) => { releaseFollowupCatalog = resolve; });
    let noteFollowupCatalogStarted!: () => void;
    const followupCatalogStarted = new Promise<void>((resolve) => { noteFollowupCatalogStarted = resolve; });
    let catalogCalls = 0;
    harness.catalog.getModels = (async (...args: Parameters<typeof originalGetModels>) => {
      const call = ++catalogCalls;
      if (call === 1) {
        noteFollowupCatalogStarted();
        await followupCatalogGate;
      }
      return originalGetModels(...args);
    }) as typeof harness.catalog.getModels;

    let followupSettled = false;
    const followupPromise: Promise<FollowupResult> = harness.engine
      .followupJob({ jobId: oldJobId, prompt: "并发复活旧升级尝试" }, toolContext(harness.paseo), harness.settings)
      .finally(() => { followupSettled = true; });
    await followupCatalogStarted;
    assert.equal(followupSettled, false, "followup A must be suspended inside its catalog await");
    assert.equal(harness.store.getJob(oldJobId)?.replacedBy, undefined);

    let retryResult!: DispatchResult;
    try {
      retryResult = await requestEscalation(harness, sourceJobId, "并发重试升级千问");
    } finally {
      releaseFollowupCatalog();
    }
    const followupResult = await followupPromise;

    const jobs = harness.store.listJobs();
    const attempts = jobs.filter((job) => job.escalation?.fromJobId === sourceJobId);
    const runningEscalations = attempts.filter((job) => job.phase.kind === "running");
    const oldNow = harness.store.getJob(oldJobId)!;
    const torn = jobs.filter((job) => Boolean(job.replacedBy) && (job.phase.kind === "running" || job.phase.kind === "spawning"));
    const dispatched = [retryResult, followupResult].filter((result) => result.status === "dispatched");
    const summary = `retry=${retryResult.status} followup=${followupResult.status} runningEscalations=${runningEscalations.length} oldPhase=${oldNow.phase.kind} oldReplacedBy=${oldNow.replacedBy ?? "none"} torn=${torn.length} created=${harness.paseo.created.length}`;

    assert.equal(runningEscalations.length <= 1, true, `single-flight escalation violated: ${summary}`);
    assert.equal(torn.length, 0, `running/spawning job still carries replacedBy: ${summary}`);
    assert.equal(dispatched.length, 1, `exactly one side may be admitted: ${summary}`);
    if (retryResult.status === "dispatched") {
      assert.equal(followupResult.status, "job_replaced", `retry won, followup must be rejected as replaced: ${summary}`);
      assert.equal(oldNow.phase.kind, "terminal", `old attempt stays terminal: ${summary}`);
      assert.equal(oldNow.phase.kind === "terminal" && oldNow.phase.status, "canceled", summary);
      assert.equal(oldNow.replacedBy, retryResult.jobId, summary);
      assert.equal(oldNow.followupCount, 0, summary);
    } else if (followupResult.status === "dispatched") {
      assert.equal(retryResult.status, "escalation_rejected", `followup won, retry must be rejected: ${summary}`);
      assert.equal(oldNow.phase.kind, "running", `old attempt is the single runner: ${summary}`);
      assert.equal(oldNow.replacedBy, undefined, `running old attempt must not carry replacedBy: ${summary}`);
    } else {
      assert.fail(`neither side was admitted: ${summary}`);
    }
    assert.equal(harness.paseo.created.length, 3, `only one extra child may be created after the failed attempt: ${summary}`);
    assert.equal(harness.store.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId && (job.phase.kind === "canceling" || job.phase.kind === "spawning")).length, 0, summary);
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("240-DO-r116 F-01: when followup on the never-run old attempt commits first it runs unmarked and a later escalation retry is rejected by condition e", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const failedAttempt = await createCanceledNeverRunAttempt(harness, sourceJobId);
    const followup = await harness.engine.followupJob(
      { jobId: failedAttempt.jobId, prompt: "先让旧尝试真正运行起来" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(followup.status, "dispatched", `followup should revive the never-run attempt: ${JSON.stringify(followup)}`);
    const oldNow = harness.store.getJob(failedAttempt.jobId)!;
    assert.equal(oldNow.phase.kind, "running");
    assert.equal(oldNow.replacedBy, undefined, "a revived running job must never be marked replaced");
    assert.equal(oldNow.followupCount, 1);

    const retry = await requestEscalation(harness, sourceJobId, "旧尝试已复活运行，重试必须被拒");
    assert.equal(retry.status, "escalation_rejected", `retying a now-running escalation must be rejected: ${JSON.stringify(retry)}`);
    if (retry.status === "escalation_rejected") assert.deepEqual(retry.missingConditions, ["e"]);
    assert.equal(harness.store.getJob(failedAttempt.jobId)?.replacedBy, undefined);
    const attempts = harness.store.listJobs().filter((job) => job.escalation?.fromJobId === sourceJobId);
    assert.equal(attempts.filter((job) => job.phase.kind === "running").length, 1);
    assert.equal(harness.paseo.created.length, 3, "source child + successful followup child + failed-attempt create call only");
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

// Keep imports used for the restarted-store invariant assertion in this file's companion checks.
void ModelCatalogCache;
void StateStore;
