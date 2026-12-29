import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchResult } from "../server/engine.ts";
import { DshOrchestrator } from "../server/engine.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";
import { StateStore, type JobPhase, type ManagedJob } from "../server/state-store.ts";
import { waitFor, createEngineHarness, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

/** 240-O R106 D5：每次尝试的实际推理等级持久化，重启对账/早到回合恢复时还原；旧数据缺失如实标未知。 */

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
async function completeTurn(
  harness: EngineHarness,
  engine: DshOrchestrator,
  store: StateStore,
  jobId: string,
): Promise<ManagedJob> {
  const job = store.getJob(jobId)!;
  assert.equal(job.phase.kind, "running", `job ${jobId} must be running`);
  const phase = job.phase as Extract<JobPhase, { kind: "running" }>;
  const child = harness.paseo.agents.get(phase.runtime.childAgentId)!;
  const turnId = `r106-d5-turn-${++turnCounter}`;
  child.timeline = [
    { turnId, seqEnd: 1, item: { type: "user_message", messageId: phase.activeAttempt.promptMessageId } },
    { turnId, seqEnd: 2, item: { type: "assistant_message", text: `completed-${turnCounter}` } },
  ];
  child.status = "idle";
  child.activeTurn = null;
  await engine.handleTurnAfter(
    { agent: hookAgent(child), turnId, outcome: { kind: "completed" } as never },
    { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
    harness.settings,
  );
  return store.getJob(jobId)!;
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

function addRecoveredChild(harness: EngineHarness, jobId: string, childId: string): FakeAgentState {
  return harness.paseo.addAgent({
    id: childId,
    status: "running",
    metadata: {
      "dsh-orchestrator.managed": true,
      "dsh-orchestrator.jobId": jobId,
      "dsh-orchestrator.attempt": "1",
      "dsh-orchestrator.supplier": "tp1",
    },
    labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": jobId, "dsh-orchestrator.attempt": "1" },
  });
}

function gatedHarness() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release: () => release() };
}

test("240-O R106 D5: per-attempt actual thinking level is persisted and restored by reconcile after restart, so two max rounds still allow escalation", async () => {
  const { gate, release } = gatedHarness();
  const harness = await createEngineHarness({ models: baseModels(), spawnGate: gate });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  let pending: Promise<DispatchResult> | undefined;
  try {
    pending = harness.engine.dispatchJob(
      { title: "source", prompt: "完成主体任务", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    await waitFor(() => harness.paseo.created.length === 1 && harness.store.listJobs().some((job) => job.phase.kind === "spawning"));
    const spawning = harness.store.listJobs().find((job) => job.phase.kind === "spawning")!;
    assert.equal(spawning.phase.kind, "spawning");
    assert.equal(spawning.phase.attempt.thinkingOptionId, "max", "the actual resolved level is stored on the attempt");

    // Simulate a crash between persisting the spawning job and receiving the create handle: reload
    // the durable state from disk and reconcile against a daemon that already has the child.
    store2 = new StateStore(harness.store.filePath);
    await store2.load();
    const reloaded = store2.getJob(spawning.jobId)!;
    assert.equal(reloaded.phase.kind, "spawning");
    assert.equal(reloaded.phase.attempt.thinkingOptionId, "max", "per-attempt actual level must survive disk round-trip");
    addRecoveredChild(harness, spawning.jobId, "recovered-agent-d5-1");
    // End the crashed old engine's in-flight spawn deterministically and stop its gate from
    // blocking the restarted engine's later escalation create call.
    harness.paseo.spawnGate = null;
    await harness.engine.dispose();
    release();
    await pending.catch(() => undefined);
    pending = undefined;
    engine2 = restartedEngine(harness, store2);
    await engine2.reconcile(harness.api, harness.settings, { force: true, jobId: spawning.jobId });
    let current = store2.getJob(spawning.jobId)!;
    assert.equal(current.phase.kind, "running");
    assert.equal(current.phase.runtime.thinkingOptionId, "max", "reconcile must restore the attempt's actual thinking level");
    assert.equal(current.phase.runtime.thinkingEnabled, true);

    current = await completeTurn(harness, engine2, store2, spawning.jobId);
    assert.equal(current.phase.kind === "terminal" && current.phase.status, "completed");
    assert.deepEqual(current.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"]], "recovered round keeps max, never empty");

    const followup = await engine2.followupJob({ jobId: spawning.jobId, prompt: "验收返工：仍不达标" }, toolContext(harness.paseo), harness.settings);
    assert.equal(followup.status, "dispatched", JSON.stringify(followup));
    current = await completeTurn(harness, engine2, store2, spawning.jobId);
    assert.deepEqual(current.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"], ["max", "completed"]]);

    const escalation = await engine2.dispatchJob(
      { title: "升级千问", prompt: "接续现场并完成主体", escalateFromJobId: spawning.jobId, escalationReason: VALID_REASON } as never,
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(escalation.status, "dispatched", `two max rounds after restart recovery must allow legal escalation: ${JSON.stringify(escalation)}`);
  } finally {
    release();
    await pending?.catch(() => undefined);
    await engine2?.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("240-O R106 D5: an early turn binding a persisted spawning attempt restores the actual max level instead of recording null", async () => {
  const { gate, release } = gatedHarness();
  const harness = await createEngineHarness({ models: baseModels(), spawnGate: gate });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  let pending: Promise<DispatchResult> | undefined;
  try {
    pending = harness.engine.dispatchJob(
      { title: "source", prompt: "完成主体任务", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    await waitFor(() => harness.paseo.created.length === 1 && harness.store.listJobs().some((job) => job.phase.kind === "spawning"));
    const spawning = harness.store.listJobs().find((job) => job.phase.kind === "spawning")!;
    store2 = new StateStore(harness.store.filePath);
    await store2.load();
    const child = addRecoveredChild(harness, spawning.jobId, "recovered-agent-d5-2");
    const attempt = (store2.getJob(spawning.jobId)!.phase as Extract<JobPhase, { kind: "spawning" }>).attempt;
    const turnId = `r106-d5-early-${++turnCounter}`;
    child.timeline = [
      { turnId, seqEnd: 1, item: { type: "user_message", messageId: attempt.promptMessageId } },
      { turnId, seqEnd: 2, item: { type: "assistant_message", text: "done early" } },
    ];
    child.status = "idle";
    child.activeTurn = null;
    engine2 = restartedEngine(harness, store2);
    await engine2.handleTurnAfter(
      { agent: hookAgent(child), turnId, outcome: { kind: "completed" } as never },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const ended = store2.getJob(spawning.jobId)!;
    assert.equal(ended.phase.kind === "terminal" && ended.phase.status, "completed");
    assert.deepEqual(ended.rounds?.map((round) => [round.thinkingOptionId, round.outcome]), [["max", "completed"]], "turn hook spawning recovery restores max");
  } finally {
    release();
    await pending?.catch(() => undefined);
    await engine2?.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("240-O R106 D5: legacy attempts without a persisted level are recorded as unknown and never counted as the highest tier", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  let store3: StateStore | undefined;
  try {
    const now = Date.now();
    const legacyJobId = "legacy-unknown-d5-job";
    const legacyJob: ManagedJob = {
      jobId: legacyJobId,
      title: "legacy source",
      prompt: "完成主体任务",
      originalPrompt: "完成主体任务",
      followupHistory: [],
      followupCount: 0,
      parentAgentId: "parent-1",
      workspaceId: null,
      cwd: process.cwd(),
      targetModel: DS_NEW,
      requestedThinkingOptionId: "max",
      attempts: 1,
      triedModelIds: [JSON.stringify(["tp1", DS_NEW])],
      triedSuppliers: ["tp1"],
      lastError: null,
      createdAt: now,
      updatedAt: now,
      phase: {
        kind: "spawning",
        reason: "initial",
        recheckAt: null,
        // Old-format attempt: no thinkingOptionId was persisted (missing means unknown, not max/high).
        attempt: {
          providerId: "dsh-managed",
          modelId: JSON.stringify(["tp1", DS_NEW]),
          supplier: "tp1",
          promptMessageId: "legacy-prompt-d5",
          attempt: 1,
          breakerTripCount: 0,
          isProbe: false,
          startedAt: now,
        },
      },
    };
    harness.store.upsertJob(legacyJob);
    await harness.store.save(now);
    store2 = new StateStore(harness.store.filePath);
    await store2.load();
    addRecoveredChild(harness, legacyJobId, "legacy-agent-d5-3");
    engine2 = restartedEngine(harness, store2);
    await engine2.reconcile(harness.api, harness.settings, { force: true, jobId: legacyJobId });
    let current = store2.getJob(legacyJobId)!;
    assert.equal(current.phase.kind, "running");
    assert.equal(current.phase.runtime.thinkingOptionId, undefined, "legacy missing level must stay unknown, not guessed");
    assert.equal(current.phase.runtime.thinkingEnabled, undefined);
    current = await completeTurn(harness, engine2, store2, legacyJobId);
    assert.equal(current.rounds?.length, 1);
    assert.equal(current.rounds![0]!.thinkingOptionId, null, "unknown is never fabricated as max/high");
    assert.equal(current.rounds![0]!.thinkingUnknown, true, "the round must be explicitly marked unknown");
    const summary = store2.listRecentJobs(10).find((job) => job.jobId === legacyJobId)!;
    assert.equal(summary.rounds?.[0]?.thinkingUnknown, true, "snapshot summary keeps the unknown marker");
    const escalation = await engine2.dispatchJob(
      { title: "升级千问", prompt: "接续现场", escalateFromJobId: legacyJobId, escalationReason: VALID_REASON } as never,
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(escalation.status, "escalation_rejected");
    if (escalation.status === "escalation_rejected") {
      assert.ok(escalation.missingConditions.includes("d"));
      assert.match(escalation.message, /未知|无法证明/);
    }
    // The unknown marker survives another disk round-trip.
    await store2.flush();
    store3 = new StateStore(harness.store.filePath);
    await store3.load();
    assert.equal(store3.getJob(legacyJobId)!.rounds?.[0]?.thinkingUnknown, true);
  } finally {
    await engine2?.dispose();
    store2?.dispose();
    store3?.dispose();
    await harness.cleanup();
  }
});
