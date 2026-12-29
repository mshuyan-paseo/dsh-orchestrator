import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchInput, DispatchResult, FollowupResult } from "../server/engine.ts";
import { DshOrchestrator } from "../server/engine.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";
import { StateStore, type JobPhase, type ManagedJob } from "../server/state-store.ts";
import { createEngineHarness, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

/** 240-O R106 D6：升级重试成功后，被替换且从未运行的旧任务持久标记 replacedBy 并拒绝 followup。 */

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
  const turnId = `r106-d6-turn-${++turnCounter}`;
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

function restartedEngine(harness: EngineHarness, store: StateStore): DshOrchestrator {
  return new DshOrchestrator({
    store,
    catalog: new ModelCatalogCache(0),
    daemon: harness.daemon as never,
    now: () => Date.now(),
    rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
  });
}

async function createCanceledNeverRunAttempt(harness: EngineHarness, sourceJobId: string): Promise<{ failedAttempt: ManagedJob; createdBefore: number }> {
  const createdBefore = harness.paseo.created.length;
  harness.paseo.spawnError = Object.assign(new Error("socket hang up: transport connection reset"), { code: "ECONNRESET" });
  await assert.rejects(() => requestEscalation(harness, sourceJobId, "首次升级遇不确定传输错误，子会话可能未创建"), /socket hang up|transport|connection reset/i);
  harness.paseo.spawnError = null;
  const failedAttempt = harness.store.listJobs().find((job) => job.jobId !== sourceJobId && job.escalation?.fromJobId === sourceJobId)!;
  assert.equal(failedAttempt.phase.kind, "canceling");
  await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: failedAttempt.jobId });
  const settled = harness.store.getJob(failedAttempt.jobId)!;
  assert.equal(settled.phase.kind === "terminal" && settled.phase.status, "canceled");
  assert.equal(settled.firstPromptDelivered, undefined);
  return { failedAttempt: settled, createdBefore };
}

test("240-O R106 D6: a never-run escalation attempt replaced by a successful retry is persistently marked replacedBy and followup is rejected naming the new task even after restart", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const { failedAttempt } = await createCanceledNeverRunAttempt(harness, sourceJobId);
    const createdBeforeRetry = harness.paseo.created.length;
    assert.equal(failedAttempt.replacedBy, undefined, "no replacement exists yet");

    const retry = await requestEscalation(harness, sourceJobId, "确认千问从未运行，重新升级");
    assert.equal(retry.status, "dispatched", JSON.stringify(retry));
    if (retry.status !== "dispatched") return;
    const replaced = harness.store.getJob(failedAttempt.jobId)!;
    assert.equal(replaced.replacedBy, retry.jobId, "old never-run attempt must be durably marked with the new task id");
    assert.equal(replaced.phase.kind === "terminal" && replaced.phase.status, "canceled", "old record stays terminal for audit");
    const createdAfterRetry = harness.paseo.created.length;
    assert.equal(createdAfterRetry, createdBeforeRetry + 1, "retry created exactly one replacement task");

    // Persisted on disk, not only in memory.
    await harness.store.flush();
    const reloaded = new StateStore(harness.store.filePath);
    await reloaded.load();
    try {
      const persistedOld = reloaded.getJob(failedAttempt.jobId)!;
      assert.equal(persistedOld.replacedBy, retry.jobId, "replacedBy must survive disk round-trip");
      assert.equal(JSON.stringify(JSON.parse(await readStateRaw(harness.store.filePath)).jobs[failedAttempt.jobId]).includes(`"replacedBy":"${retry.jobId}"`), true);
    } finally {
      reloaded.dispose();
    }

    // followup on the superseded never-run attempt must be rejected and name the new task.
    const revived: FollowupResult = await harness.engine.followupJob(
      { jobId: failedAttempt.jobId, prompt: "尝试复活被替换的旧升级尝试" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(revived.status, "job_replaced", `old replaced attempt must be rejected: ${JSON.stringify(revived)}`);
    if (revived.status === "job_replaced") {
      assert.equal(revived.jobId, failedAttempt.jobId);
      assert.equal(revived.replacedBy, retry.jobId);
      assert.ok(revived.message.includes(retry.jobId), `error must point at the new task ${retry.jobId}: ${revived.message}`);
      assert.match(revived.message, /替换|新任务/);
    }
    assert.equal(harness.paseo.created.length, createdAfterRetry, "rejected followup must not create or revive any child");
    const oldAfter = harness.store.getJob(failedAttempt.jobId)!;
    assert.equal(oldAfter.phase.kind === "terminal" && oldAfter.phase.status, "canceled");
    assert.equal(oldAfter.followupCount, 0);
    const newJob = harness.store.getJob(retry.jobId)!;
    assert.equal(newJob.phase.kind, "running", "the successful retry keeps running alone");
    assert.equal(harness.paseo.agents.size, 3, "only parent, source child and the single running qwen child exist");

    // Restart: the persistent marker still refuses followup and names the same new task.
    store2 = new StateStore(harness.store.filePath);
    await store2.load();
    engine2 = restartedEngine(harness, store2);
    const afterRestart: FollowupResult = await engine2.followupJob(
      { jobId: failedAttempt.jobId, prompt: "重启后仍尝试复活旧升级尝试" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(afterRestart.status, "job_replaced", `replaced marker must survive restart: ${JSON.stringify(afterRestart)}`);
    if (afterRestart.status === "job_replaced") {
      assert.equal(afterRestart.replacedBy, retry.jobId);
      assert.ok(afterRestart.message.includes(retry.jobId));
    }
    assert.equal(store2.listJobs().filter((job) => job.phase.kind === "running").length, 1, "only the new escalation task runs");
    assert.equal(harness.paseo.created.length, createdAfterRetry, "restart followup rejection never invokes create");
  } finally {
    harness.paseo.spawnError = null;
    await engine2?.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("240-O R106 D6: a definite retry failure that is removed rolls back the replacedBy marker so the old audit record is not left pointing at a missing task", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const sourceJobId = await prepareEscalationSource(harness);
    const { failedAttempt } = await createCanceledNeverRunAttempt(harness, sourceJobId);
    const jobsBefore = harness.store.listJobs().length;
    const createdBefore = harness.paseo.created.length;

    harness.paseo.spawnError = new Error("invalid_request_error: bad parameters");
    await assert.rejects(() => requestEscalation(harness, sourceJobId, "重试遇确定性创建失败"));
    harness.paseo.spawnError = null;
    const afterFailedRetry = harness.store.getJob(failedAttempt.jobId)!;
    assert.equal(afterFailedRetry.replacedBy, undefined, "a removed retry task must not leave a dangling replacedBy marker");
    assert.equal(harness.store.listJobs().length, jobsBefore, "definite failure removed the failed retry job");
    assert.equal(harness.paseo.created.length, createdBefore + 1);

    // The old never-run attempt is still followable (not replaced) because no new task exists; a
    // fresh retry then succeeds and marks it as replaced by that task.
    const retry = await requestEscalation(harness, sourceJobId, "再次重试升级成功");
    assert.equal(retry.status, "dispatched", JSON.stringify(retry));
    if (retry.status !== "dispatched") return;
    assert.equal(harness.store.getJob(failedAttempt.jobId)!.replacedBy, retry.jobId);
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

async function readStateRaw(filePath: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(filePath, "utf8");
}
