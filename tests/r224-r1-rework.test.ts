// R224 r1 cross-machine review rework regressions:
// - mandatory-1: late in-place switch success after recovery-budget abort must write zero stale state;
// - mandatory-2: real 0.23.0 DaemonConnectionError transient transport failures stay recoverable;
// - suggestion-1: deferred close reconcile receives/uses the per-call withPaseoApi signal;
// - suggestion-2: R219 S4 observation/notice stays strictly inside real truncated===true slices;
// - suggestion-3: migrated redactAndCapLog direct behavior (paths/emails/credentials/length cap).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { isUncertainTransportError } from "../server/errors.ts";
import { redactAndCapLog } from "../server/log-sanitize.ts";
import { sanitizeJob } from "../server/state-codec.ts";
import type { ManagedJob } from "../server/state-store.ts";
import { DEFAULT_TARGET_MODEL } from "../shared/settings.ts";
import { TEST_HOOK_CALLER, assistantTimeline, createEngineHarness, toolContext, waitFor, type FakeAgentState } from "./helpers.ts";

const tick = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function hookAgent(state: FakeAgentState) {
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

function targetModelId(supplier: string): string {
  return JSON.stringify([supplier, DEFAULT_TARGET_MODEL]);
}

function openHalfOpenBreaker(supplier: string, now: number) {
  const modelId = targetModelId(supplier);
  return {
    modelId,
    supplier,
    modelName: DEFAULT_TARGET_MODEL,
    state: "open" as const,
    tripKind: "quota" as const,
    trippedAt: now - 10_000,
    resetAt: now - 1,
    lastError: "quota exhausted",
    tripCount: 1,
    consecutiveBurstTrips: 0,
    probeInFlightJobId: null,
    probeLeaseExpiresAt: null,
    lastSuccessAt: null,
  };
}

function makeTerminalJob(jobId: string): ManagedJob {
  const now = Date.now();
  return {
    jobId,
    title: jobId,
    prompt: "original prompt",
    originalPrompt: "original prompt",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent-1",
    workspaceId: null,
    cwd: process.cwd(),
    targetModel: DEFAULT_TARGET_MODEL,
    attempts: 1,
    triedModelIds: [targetModelId("tp1")],
    triedSuppliers: ["tp1"],
    lastError: null,
    createdAt: now,
    updatedAt: now,
    phase: {
      kind: "terminal",
      status: "completed",
      runtime: { childAgentId: "child-terminal", providerId: "dsh-managed", modelId: targetModelId("tp1"), supplier: "tp1" },
      finishedAt: now,
      notification: null,
      notificationFailedAt: null,
      notificationError: null,
    },
  };
}

function makeUnconfirmedResumeJob(jobId: string, now: number, resumeMessageId: string, overrides: Partial<ManagedJob> = {}): ManagedJob {
  return {
    jobId,
    title: jobId,
    prompt: "original prompt",
    originalPrompt: "original prompt",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent-1",
    workspaceId: null,
    cwd: process.cwd(),
    targetModel: DEFAULT_TARGET_MODEL,
    requestedThinkingOptionId: "high",
    attempts: 2,
    triedModelIds: [targetModelId("tp1"), targetModelId("tp2")],
    triedSuppliers: ["tp1", "tp2"],
    lastError: null,
    createdAt: now,
    updatedAt: now,
    phase: {
      kind: "running",
      runtime: {
        childAgentId: "child-resume",
        providerId: "dsh-managed",
        modelId: targetModelId("tp2"),
        supplier: "tp2",
        thinkingOptionId: "high",
      },
      activeAttempt: {
        providerId: "dsh-managed",
        modelId: targetModelId("tp2"),
        supplier: "tp2",
        promptMessageId: resumeMessageId,
        attempt: 2,
        breakerTripCount: 0,
        isProbe: false,
        startedAt: now,
        thinkingOptionId: "high",
      },
      resumeMessageId,
      resumeSendUnconfirmed: true,
      afterSeq: 2,
      priorTurnIds: ["turn-old-429"],
      pendingTimelineCheck: true,
      recheckAt: now + 5_000,
    },
    ...overrides,
  };
}

test("R224 r1 mandatory-1: a late in-place switch success after the recovery signal aborts writes zero stale tp2 state or resume message", async () => {
  const harness = await createEngineHarness();
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "late-switch-after-abort", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const childId = before.phase.runtime.childAgentId;
    const initialSupplier = before.phase.runtime.supplier;
    const initialModelId = before.phase.runtime.modelId;
    const beforeAttempts = before.attempts;
    const beforeTriedModels = [...before.triedModelIds];
    const beforeTriedSuppliers = [...before.triedSuppliers];
    const beforeTargetModel = before.targetModel;
    const beforeRequestedThinking = before.requestedThinkingOptionId;
    assert.notEqual(initialSupplier, "tp2", "fixture sanity: initial supplier must not be tp2");

    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();

    let releaseSwitch: (() => void) | undefined;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    let switchCalls = 0;
    harness.daemon.onSwitch = async () => {
      switchCalls += 1;
      await switchGate;
    };

    const reconciling = harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: controller.signal,
    });
    await waitFor(() => switchCalls >= 1);
    controller.abort();
    // The already in-flight switch RPC succeeds only AFTER the recovery budget aborted the call.
    releaseSwitch?.();
    await reconciling;

    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running", "the pre-switch running phase must stay intact");
    if (after.phase.kind === "running") {
      assert.equal(after.phase.runtime.supplier, initialSupplier, "abort must not attribute the old failure to tp2");
      assert.equal(after.phase.runtime.modelId, initialModelId);
      assert.equal(after.phase.runtime.childAgentId, childId);
      assert.equal(after.phase.resumeMessageId, null, "no resumeMessageId may be written after abort");
      assert.equal(after.phase.pendingTimelineCheck, false, "no pending timeline write-ahead may be committed after abort");
      assert.equal(after.phase.recheckAt, null);
    }
    assert.equal(after.attempts, beforeAttempts, "an aborted attempt must not be counted as a tp2 attempt");
    assert.deepEqual(after.triedModelIds, beforeTriedModels);
    assert.deepEqual(after.triedSuppliers, beforeTriedSuppliers);
    assert.equal(after.targetModel, beforeTargetModel);
    assert.equal(after.requestedThinkingOptionId, beforeRequestedThinking);
    assert.equal(
      harness.paseo.sends.filter((send) => send.agentId === childId).length,
      0,
      "no resume prompt may be sent after the budget aborted",
    );
    // Persisted store must agree with memory: the aborted late switch never wrote tp2 to disk.
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string; runtime?: { supplier?: string; modelId?: string }; resumeMessageId?: string | null } }>;
      state?: { jobs?: Record<string, { phase?: { kind?: string; runtime?: { supplier?: string; modelId?: string }; resumeMessageId?: string | null } }> };
    };
    const savedJob = persisted.jobs?.[jobId] ?? persisted.state?.jobs?.[jobId];
    assert.ok(savedJob, "the pre-switch running job must stay durably persisted");
    assert.equal(savedJob.phase?.kind, "running", "persisted state must stay in the pre-switch running phase");
    assert.equal(savedJob.phase.runtime?.supplier, initialSupplier, "persisted state must not attribute the old 429 to tp2");
    assert.equal(savedJob.phase.runtime?.modelId, initialModelId);
    assert.equal(savedJob.phase.resumeMessageId ?? null, null);
  } finally {
    await harness.cleanup();
  }
});

test("R224 r2 mandatory-1: an aborted half-open probe in #resumeInPlace releases its lease so the next recovery resumes on tp2", async () => {
  const now = 1_795_844_000_000;
  const tp1Id = targetModelId("tp1");
  const tp2Id = targetModelId("tp2");
  const harness = await createEngineHarness({ now: () => now });
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "half-open-abort-resume", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const beforeAttempts = before.attempts;
    const childId = before.phase.runtime.childAgentId;
    assert.equal(before.phase.runtime.supplier, "tp1");
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(now - 60_000).toISOString();

    // tp2 is the only remaining candidate and is half-open with no active lease: picking it claims
    // a probe lease that must be released when the in-place resume aborts before committing.
    harness.store.current.breakers[tp2Id] = openHalfOpenBreaker("tp2", now);

    let releaseSwitch: (() => void) | undefined;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    let switchCalls = 0;
    harness.daemon.onSwitch = async () => {
      switchCalls += 1;
      if (switchCalls === 1) await switchGate;
    };

    const first = harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: controller.signal,
    });
    await waitFor(() => switchCalls >= 1);
    // While the switch RPC is in flight the half-open probe lease is claimed by this job.
    assert.equal(harness.store.current.breakers[tp2Id]?.probeInFlightJobId, jobId);
    assert.ok(typeof harness.store.current.breakers[tp2Id]?.probeLeaseExpiresAt === "number");
    controller.abort();
    // The already in-flight switch succeeds only after the recovery budget aborted the attempt.
    releaseSwitch?.();
    await first;

    // Invariant 1: any abort/fallback exit from the attempt scope releases an uncommitted lease.
    assert.equal(
      harness.store.current.breakers[tp2Id]?.probeInFlightJobId,
      null,
      "an aborted half-open probe attempt must release its lease deterministically",
    );
    assert.equal(harness.store.current.breakers[tp2Id]?.probeLeaseExpiresAt, null);
    const afterAborted = harness.store.getJob(jobId)!;
    assert.equal(afterAborted.phase.kind, "running");
    if (afterAborted.phase.kind === "running") {
      assert.equal(afterAborted.phase.runtime.supplier, "tp1");
      assert.equal(afterAborted.phase.runtime.childAgentId, childId);
      assert.equal(afterAborted.phase.resumeMessageId, null);
      assert.equal(afterAborted.phase.pendingTimelineCheck, false);
      assert.equal(afterAborted.phase.recheckAt, null);
    }
    assert.equal(afterAborted.attempts, beforeAttempts);
    assert.deepEqual(afterAborted.triedModelIds, [tp1Id]);
    assert.deepEqual(afterAborted.triedSuppliers, ["tp1"]);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 0);

    // Next recovery round: the job itself must be able to reclaim its probe and switch to tp2.
    const second = new AbortController();
    await harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: second.signal,
    });
    const resumed = harness.store.getJob(jobId)!;
    assert.equal(
      resumed.phase.kind,
      "running",
      `next recovery must resume on tp2 instead of failing as probe_in_flight; lastError=${resumed.lastError}`,
    );
    if (resumed.phase.kind === "running") {
      assert.equal(resumed.phase.runtime.supplier, "tp2");
      assert.equal(resumed.phase.runtime.modelId, tp2Id);
      assert.equal(resumed.phase.runtime.childAgentId, childId);
      assert.ok(resumed.phase.resumeMessageId);
      assert.equal(resumed.phase.pendingTimelineCheck, true);
      assert.ok(typeof resumed.phase.recheckAt === "number");
      assert.equal(resumed.phase.activeAttempt.isProbe, true);
      assert.equal(resumed.phase.activeAttempt.attempt, beforeAttempts + 1);
    }
    assert.equal(resumed.attempts, beforeAttempts + 1);
    assert.deepEqual(resumed.triedModelIds, [tp1Id, tp2Id]);
    assert.deepEqual(resumed.triedSuppliers, ["tp1", "tp2"]);
    // The committed resume now owns the half-open probe lease.
    assert.equal(harness.store.current.breakers[tp2Id]?.probeInFlightJobId, jobId);
    assert.ok(typeof harness.store.current.breakers[tp2Id]?.probeLeaseExpiresAt === "number");
    const resumeSends = harness.paseo.sends.filter((send) => send.agentId === childId);
    assert.equal(resumeSends.length, 1, "the next recovery must deliver the tp2 resume prompt");
    assert.equal(resumeSends[0]?.options?.messageId, `dsh-orch:resume:${jobId}:${beforeAttempts + 1}`);
    assert.equal(
      harness.paseo.sends.some((send) => send.text.includes("正处于半开恢复探测中")),
      false,
      "a released probe lease must never trigger the probe_in_flight failure notice",
    );
  } finally {
    harness.daemon.onSwitch = undefined;
    await harness.cleanup();
  }
});

test("R224 r2 mandatory-2 / r3 mandatory-1 pre-send abort: a lock-exit abort rolls the unsent tp2 write-ahead back to disk and the next recovery switches to tp2 with a real send", async () => {
  const now = 1_795_844_000_000;
  const tp1Id = targetModelId("tp1");
  const tp2Id = targetModelId("tp2");
  const controller = new AbortController();
  let armed = false;
  let fired = false;
  const events: Array<{ rootJobId: string; phase: "enter" | "exit" }> = [];
  const harness = await createEngineHarness({
    now: () => now,
    chainLockObserver: (event) => {
      events.push(event);
      if (armed && !fired && event.phase === "exit") {
        fired = true;
        controller.abort();
      }
    },
  });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "commit-boundary-abort", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const beforeAttempts = before.attempts;
    const childId = before.phase.runtime.childAgentId;
    const oldPromptId = before.phase.activeAttempt.promptMessageId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(now - 60_000).toISOString();
    // Realistic old failed turn: it stays on the child timeline throughout the abort/rollback and
    // the next recovery; no fabricated resumeMessageId assistant answer is ever injected.
    child.timeline = [
      { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: oldPromptId, clientMessageId: oldPromptId, text: "task" } },
      { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
    ];
    harness.store.current.breakers[tp2Id] = openHalfOpenBreaker("tp2", now);

    // Fire the recovery-budget abort synchronously when the resume commit critical section
    // leaves the escalation-chain lock: store.save() completed but send() has not been initiated.
    armed = true;
    await harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: controller.signal,
    });
    armed = false;
    assert.equal(fired, true, "the chainLockObserver must have fired a synchronous abort at the exit boundary");
    assert.ok(events.some((event) => event.rootJobId === jobId && event.phase === "enter"));
    assert.ok(events.some((event) => event.rootJobId === jobId && event.phase === "exit"));

    const after = harness.store.getJob(jobId)!;
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, Record<string, unknown>>;
      breakers?: Record<string, { probeInFlightJobId?: string | null; probeLeaseExpiresAt?: number | null }>;
      state?: { jobs?: Record<string, Record<string, unknown>>; breakers?: Record<string, { probeInFlightJobId?: string | null; probeLeaseExpiresAt?: number | null }> };
    };
    const savedJobs = persisted.jobs ?? persisted.state?.jobs;
    const savedBreakers = persisted.breakers ?? persisted.state?.breakers;
    const saved = savedJobs?.[jobId] as
      | {
          phase?: { kind?: string; runtime?: { supplier?: string; modelId?: string; childAgentId?: string }; activeAttempt?: { attempt?: number; isProbe?: boolean }; resumeMessageId?: string | null; pendingTimelineCheck?: boolean; recheckAt?: number | null; resumeSendUnconfirmed?: boolean };
          attempts?: number;
          triedModelIds?: string[];
          triedSuppliers?: string[];
          lastError?: string | null;
          targetModel?: string;
          requestedThinkingOptionId?: string;
          followupCount?: number;
        }
      | undefined;
    assert.ok(saved, "the job must be durably persisted");

    // Scenario 1: zero send happened, so the unsent write-ahead MUST be rolled back to the
    // pre-attempt tp1 snapshot in both memory and disk, with the probe lease released.
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 0, "pre-send abort must have sent nothing");
    assert.equal(after.phase.kind, "running");
    if (after.phase.kind === "running") {
      assert.equal(after.phase.runtime.supplier, "tp1", "unsent tp2 running/resume state must be rolled back");
      assert.equal(after.phase.runtime.modelId, tp1Id);
      assert.equal(after.phase.runtime.childAgentId, childId);
      assert.equal(after.phase.resumeMessageId, null);
      assert.equal(after.phase.pendingTimelineCheck, false);
      assert.equal(after.phase.recheckAt, null);
      assert.notEqual(after.phase.resumeSendUnconfirmed, true, "rolled back snapshot must not keep a pending resume-send marker");
      assert.equal(after.phase.activeAttempt.attempt, beforeAttempts);
      assert.equal(after.phase.activeAttempt.isProbe, false);
    }
    assert.equal(after.attempts, beforeAttempts);
    assert.deepEqual(after.triedModelIds, [tp1Id]);
    assert.deepEqual(after.triedSuppliers, ["tp1"]);
    assert.equal(after.lastError, null);
    const memoryProjection = {
      phaseKind: after.phase.kind,
      supplier: after.phase.kind === "running" ? after.phase.runtime.supplier : null,
      modelId: after.phase.kind === "running" ? after.phase.runtime.modelId : null,
      childAgentId: after.phase.kind === "running" ? after.phase.runtime.childAgentId : null,
      resumeMessageId: after.phase.kind === "running" ? after.phase.resumeMessageId : null,
      pendingTimelineCheck: after.phase.kind === "running" ? after.phase.pendingTimelineCheck : null,
      recheckAt: after.phase.kind === "running" ? after.phase.recheckAt : null,
      attempt: after.phase.kind === "running" ? after.phase.activeAttempt.attempt : null,
      attempts: after.attempts,
      triedModelIds: after.triedModelIds,
      triedSuppliers: after.triedSuppliers,
      lastError: after.lastError,
      targetModel: after.targetModel ?? null,
      requestedThinkingOptionId: after.requestedThinkingOptionId ?? null,
      followupCount: after.followupCount,
    };
    const diskProjection = {
      phaseKind: saved!.phase?.kind ?? null,
      supplier: saved!.phase?.runtime?.supplier ?? null,
      modelId: saved!.phase?.runtime?.modelId ?? null,
      childAgentId: saved!.phase?.runtime?.childAgentId ?? null,
      resumeMessageId: saved!.phase?.resumeMessageId ?? null,
      pendingTimelineCheck: saved!.phase?.pendingTimelineCheck ?? null,
      recheckAt: saved!.phase?.recheckAt ?? null,
      attempt: saved!.phase?.activeAttempt?.attempt ?? null,
      attempts: saved!.attempts ?? null,
      triedModelIds: saved!.triedModelIds ?? null,
      triedSuppliers: saved!.triedSuppliers ?? null,
      lastError: saved!.lastError ?? null,
      targetModel: saved!.targetModel ?? null,
      requestedThinkingOptionId: saved!.requestedThinkingOptionId ?? null,
      followupCount: saved!.followupCount ?? null,
    };
    assert.deepEqual(memoryProjection, diskProjection, "memory and persisted disk state must stay atomically identical");
    assert.equal(harness.store.current.breakers[tp2Id]?.probeInFlightJobId, null, "rolled-back attempt must release the half-open probe lease");
    assert.equal(harness.store.current.breakers[tp2Id]?.probeLeaseExpiresAt, null);
    assert.equal(savedBreakers?.[tp2Id]?.probeInFlightJobId ?? null, null, "persisted breaker state must not keep the rolled-back lease");

    // Real next recovery against the still-undelivered old 429 timeline (no resume M user message):
    // it must reclaim tp2, deliver exactly one resume prompt, and persist the confirmed state.
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const resumed = harness.store.getJob(jobId)!;
    assert.equal(resumed.phase.kind, "running", `next recovery must resume on tp2 cleanly; lastError=${resumed.lastError}`);
    const resumeMessageId = `dsh-orch:resume:${jobId}:${beforeAttempts + 1}`;
    if (resumed.phase.kind === "running") {
      assert.equal(resumed.phase.runtime.supplier, "tp2");
      assert.equal(resumed.phase.runtime.modelId, tp2Id);
      assert.equal(resumed.phase.runtime.childAgentId, childId);
      assert.equal(resumed.phase.resumeMessageId, resumeMessageId);
      assert.equal(resumed.phase.resumeSendUnconfirmed, false, "an explicit send success must clear the unconfirmed flag");
      assert.equal(resumed.phase.pendingTimelineCheck, true);
      assert.ok(typeof resumed.phase.recheckAt === "number");
      assert.equal(resumed.phase.activeAttempt.attempt, beforeAttempts + 1);
      assert.equal(resumed.phase.activeAttempt.isProbe, true);
    }
    assert.equal(resumed.attempts, beforeAttempts + 1);
    assert.deepEqual(resumed.triedModelIds, [tp1Id, tp2Id]);
    assert.deepEqual(resumed.triedSuppliers, ["tp1", "tp2"]);
    assert.equal(resumed.lastError, null);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 1);
    assert.equal(harness.paseo.sends.find((send) => send.agentId === childId)?.options?.messageId, resumeMessageId);
    assert.equal(harness.store.current.breakers[tp2Id]?.probeInFlightJobId, jobId);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "parent-1").length, 0);
    const persistedResumed = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { resumeSendUnconfirmed?: boolean; resumeMessageId?: string | null; runtime?: { supplier?: string } } }>;
    };
    assert.equal(persistedResumed.jobs?.[jobId]?.phase?.runtime?.supplier, "tp2");
    assert.equal(persistedResumed.jobs?.[jobId]?.phase?.resumeSendUnconfirmed, false);
    assert.equal(persistedResumed.jobs?.[jobId]?.phase?.resumeMessageId, resumeMessageId);
    // The old failed timeline was never rewritten into a fake answer: no fabricated M assistant exists.
    assert.equal(
      child.timeline.some((entry) => entry.item?.messageId === resumeMessageId || entry.item?.clientMessageId === resumeMessageId),
      false,
      "the test must not inject a fabricated resumeMessageId timeline answer after a zero-send abort",
    );
  } finally {
    armed = false;
    await harness.cleanup();
  }
});

test("R224 r2 mandatory-3: foreground user abort during #spawnReplacement persists canceling, settles canceled and never reports creation failure", async () => {
  const now = 1_795_844_000_000;
  let currentNow = now;
  const harness = await createEngineHarness({ now: () => currentNow });
  const controller = new AbortController();
  try {
    const jobId = "r2-user-abort-followup";
    const seed = makeTerminalJob(jobId);
    harness.store.upsertJob(seed);
    await harness.store.save();
    // An archived previous child forces the follow-up onto the replacement-spawn path.
    harness.paseo.addAgent({ id: "child-terminal", status: "idle", archivedAt: new Date(now - 1_000).toISOString() });

    let rejectSpawn: ((error: Error) => void) | undefined;
    const spawnGate = new Promise<void>((_resolve, reject) => {
      rejectSpawn = reject;
    });
    spawnGate.catch(() => undefined);
    harness.paseo.spawnGate = spawnGate;

    const following = harness.engine.followupJob(
      { jobId, prompt: "retry after foreground cancel" },
      toolContext(harness.paseo, {}, controller.signal),
      harness.settings,
    );
    await waitFor(() => harness.paseo.created.length >= 1);
    // The spawning write-ahead is already durably committed while create is in flight.
    assert.equal(harness.store.getJob(jobId)?.phase.kind, "spawning");
    controller.abort();
    rejectSpawn?.(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" }));
    const result = await following;
    assert.equal(result.status, "canceled");

    // Invariant 3: a foreground userAborted must perform the durable userAborted -> canceling
    // transition (rolling back follow-up pollution), never leave a stale spawning record behind.
    const afterAbort = harness.store.getJob(jobId)!;
    assert.equal(
      afterAbort.phase.kind,
      "canceling",
      `foreground user abort must persist canceling instead of leaving ${afterAbort.phase.kind}`,
    );
    if (afterAbort.phase.kind === "canceling") {
      assert.equal(afterAbort.phase.childAgentId, null);
      assert.deepEqual(afterAbort.phase.pendingArchiveChildIds, ["child-terminal"]);
      assert.ok(typeof afterAbort.phase.recheckAt === "number" && afterAbort.phase.recheckAt > currentNow);
    }
    assert.equal(afterAbort.followupCount, 0, "a canceled follow-up must not pollute counters/prompts");
    assert.equal(afterAbort.prompt, "original prompt");
    assert.equal(afterAbort.followupHistory.length, 0);
    assert.equal(afterAbort.attempts, seed.attempts);
    assert.ok(typeof afterAbort.lastError === "string" && afterAbort.lastError.length > 0);
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string } }>;
      state?: { jobs?: Record<string, { phase?: { kind?: string } }> };
    };
    const savedJob = persisted.jobs?.[jobId] ?? persisted.state?.jobs?.[jobId];
    assert.ok(savedJob, "the canceled job must be durably persisted");
    assert.equal(savedJob.phase?.kind, "canceling", "persisted state must agree with memory: canceling, not spawning");

    // A later recovery pass must converge to canceled, never failed, and never tell the parent the
    // child creation failed or was interrupted.
    currentNow += 61_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "canceled");
      assert.equal(settled.phase.notification, null);
    }
    assert.equal(settled.lastError, afterAbort.lastError, "recovery must not overwrite the cancel reason with a creation failure");
    const parentSends = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(
      parentSends.some((send) => send.text.includes("子代理创建失败或中断") || send.text.includes("DSH 子任务创建失败")),
      false,
      "a user-canceled replacement must never emit the creation-failure notification",
    );
    assert.equal(parentSends.length, 0);
  } finally {
    harness.paseo.spawnGate = null;
    await harness.cleanup();
  }
});

test("R224 r3 mandatory-1 in-flight abort: resumeSendUnconfirmed survives a mid-send abort and the next reconcile redelivers the undelivered tp2 resume instead of blaming the old 429 on tp2", async () => {
  const now = 1_795_844_000_000;
  const tp1Id = targetModelId("tp1");
  const tp2Id = targetModelId("tp2");
  const harness = await createEngineHarness({ now: () => now });
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "inflight-resume-abort", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const beforeAttempts = before.attempts;
    const childId = before.phase.runtime.childAgentId;
    const oldPromptId = before.phase.activeAttempt.promptMessageId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(now - 60_000).toISOString();
    child.timeline = [
      { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: oldPromptId, clientMessageId: oldPromptId, text: "task" } },
      { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
    ];

    let sendCalls = 0;
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const originalSend = handle.send;
        handle.send = async (text: string, options?: Record<string, unknown>) => {
          sendCalls += 1;
          if (sendCalls === 1) {
            // First resume send is genuinely in flight when the background recovery budget aborts.
            await new Promise<void>((_resolve, reject) => {
              controller.signal.addEventListener(
                "abort",
                () => reject(Object.assign(new Error("recovery budget expired"), { name: "AbortError", code: "ABORT_ERR" })),
                { once: true },
              );
            });
          }
          return originalSend(text, options);
        };
      }
      return handle;
    };

    const first = harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: controller.signal,
    });
    await waitFor(() => sendCalls >= 1);
    const resumeMessageId = `dsh-orch:resume:${jobId}:${beforeAttempts + 1}`;
    // The durable write-ahead must mark the send as unconfirmed while the send is in flight.
    const inFlight = harness.store.getJob(jobId)!;
    assert.equal(inFlight.phase.kind, "running");
    if (inFlight.phase.kind === "running") {
      assert.equal(inFlight.phase.runtime.supplier, "tp2");
      assert.equal(inFlight.phase.resumeMessageId, resumeMessageId);
      assert.equal(inFlight.phase.pendingTimelineCheck, true);
      assert.ok(typeof inFlight.phase.recheckAt === "number");
    }
    controller.abort();
    await first;

    const afterAbort = harness.store.getJob(jobId)!;
    assert.equal(afterAbort.phase.kind, "running");
    if (afterAbort.phase.kind === "running") {
      assert.equal(afterAbort.phase.runtime.supplier, "tp2");
      assert.equal(afterAbort.phase.resumeMessageId, resumeMessageId);
      assert.equal(afterAbort.phase.resumeSendUnconfirmed, true, "in-flight abort must retain the unconfirmed delivery marker");
      assert.equal(afterAbort.phase.pendingTimelineCheck, true);
      assert.ok(typeof afterAbort.phase.recheckAt === "number");
    }
    assert.equal(afterAbort.lastError, null, "in-flight abort must not commit a stale lastError");
    assert.equal(afterAbort.attempts, beforeAttempts + 1);
    assert.deepEqual(afterAbort.triedSuppliers, ["tp1", "tp2"]);
    // Real undelivered state: zero recorded sends, timeline still carries only the old 429 turn and
    // contains no resumeMessageId user message.
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 0);
    assert.equal(
      child.timeline.some((entry) => entry.item?.messageId === resumeMessageId || entry.item?.clientMessageId === resumeMessageId),
      false,
    );
    const persistedAbort = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { resumeSendUnconfirmed?: boolean; resumeMessageId?: string | null } }>;
    };
    assert.equal(persistedAbort.jobs?.[jobId]?.phase?.resumeSendUnconfirmed, true);
    assert.equal(persistedAbort.jobs?.[jobId]?.phase?.resumeMessageId, resumeMessageId);

    // Next real reconcile: child is idle with the stale 429 still on its timeline and no M user
    // message. It must re-send the same idempotent resumeMessageId and never attribute old 429 to
    // tp2 or terminate as all_exhausted.
    child.status = "idle";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(now - 60_000).toISOString();
    const changed = await harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
    });
    assert.equal(changed, 1);
    const afterRedelivery = harness.store.getJob(jobId)!;
    assert.equal(
      afterRedelivery.phase.kind,
      "running",
      `old 429 must not be attributed to tp2 or settle the job; phase=${afterRedelivery.phase.kind} lastError=${afterRedelivery.lastError}`,
    );
    if (afterRedelivery.phase.kind === "running") {
      assert.equal(afterRedelivery.phase.runtime.supplier, "tp2");
      assert.equal(afterRedelivery.phase.resumeMessageId, resumeMessageId);
      assert.equal(afterRedelivery.phase.resumeSendUnconfirmed, false, "confirmed compensating resend must clear the unconfirmed flag");
      assert.equal(afterRedelivery.phase.pendingTimelineCheck, true);
    }
    assert.equal(afterRedelivery.lastError, null);
    assert.equal(afterRedelivery.attempts, beforeAttempts + 1);
    const redelivered = harness.paseo.sends.filter((send) => send.agentId === childId);
    assert.equal(redelivered.length, 1, "exactly one compensating resend must be recorded");
    assert.equal(redelivered[0]?.options?.messageId, resumeMessageId, "redelivery must reuse the same idempotent resumeMessageId");
    assert.ok(redelivered[0]?.text.includes("备用供应商（tp2）"));
    assert.equal(harness.store.current.breakers[tp2Id]?.state ?? "closed", "closed", "old 429 must not trip the current tp2 breaker");
    assert.equal(afterRedelivery.triedModelIds.includes(tp1Id), true);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "parent-1").length, 0, "no all_exhausted/failed notification may be sent");
    const persistedAfter = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { resumeSendUnconfirmed?: boolean } }>;
    };
    assert.equal(persistedAfter.jobs?.[jobId]?.phase?.resumeSendUnconfirmed, false);

    // Only after the real redelivery does the child produce its new turn; the normal reconcile then
    // converges completed from the timeline that now carries the resumeMessageId anchor.
    child.lastError = "";
    child.updatedAt = new Date(now).toISOString();
    child.timeline = [
      ...child.timeline,
      { turnId: "turn-resume", seqStart: 3, seqEnd: 3, item: { type: "user_message", messageId: resumeMessageId, clientMessageId: resumeMessageId, text: "resume" } },
      { turnId: "turn-resume", seqStart: 4, seqEnd: 4, item: { type: "assistant_message", text: "redelivered tp2 final answer" } },
    ];
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "completed");
  } finally {
    if (!controller.signal.aborted) controller.abort();
    await harness.cleanup();
  }
});

test("R224 r3 mandatory-2 foreground cancel: a userAborted during an in-flight in-place resume send returns canceled, persists canceling and settles canceled without any failure notice", async () => {
  const now = 1_795_844_000_000;
  let currentNow = now;
  const harness = await createEngineHarness({ now: () => currentNow });
  const controller = new AbortController();
  try {
    const jobId = "r3-foreground-inplace-cancel";
    const seed = makeTerminalJob(jobId);
    const seedAttempts = seed.attempts;
    harness.store.upsertJob(seed);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-terminal", status: "idle" });
    let sendCalls = 0;
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "child-terminal") {
        const originalSend = handle.send;
        handle.send = async (text: string, options?: Record<string, unknown>) => {
          sendCalls += 1;
          await new Promise<void>((_resolve, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("user aborted"), { name: "AbortError", code: "ABORT_ERR" })),
              { once: true },
            );
          });
          return originalSend(text, options);
        };
      }
      return handle;
    };

    const following = harness.engine.followupJob(
      { jobId, prompt: "cancel in-place resume" },
      toolContext(harness.paseo, {}, controller.signal),
      harness.settings,
    );
    await waitFor(() => sendCalls >= 1);
    const inFlight = harness.store.getJob(jobId)!;
    assert.equal(inFlight.phase.kind, "running");
    if (inFlight.phase.kind === "running") {
      assert.equal(inFlight.phase.runtime.childAgentId, "child-terminal");
      assert.ok(inFlight.phase.resumeMessageId?.startsWith(`dsh-orch:followup:${jobId}:1:`));
    }
    assert.equal(harness.paseo.sends.length, 0, "the in-flight send has not actually delivered anything yet");
    controller.abort();
    const result = await following;
    assert.equal(result.status, "canceled", `foreground abort during in-place send must not report ${result.status}`);

    const afterCancel = harness.store.getJob(jobId)!;
    assert.equal(afterCancel.phase.kind, "canceling", "foreground in-place abort must persist canceling, not stay running");
    if (afterCancel.phase.kind === "canceling") {
      assert.equal(afterCancel.phase.childAgentId, "child-terminal");
      assert.ok(typeof afterCancel.phase.recheckAt === "number" && afterCancel.phase.recheckAt > currentNow);
    }
    assert.equal(afterCancel.followupCount, 0, "cancel must restore follow-up counters/prompt/history");
    assert.equal(afterCancel.prompt, "original prompt");
    assert.equal(afterCancel.followupHistory.length, 0);
    assert.equal(afterCancel.attempts, seedAttempts);
    assert.ok(typeof afterCancel.lastError === "string" && afterCancel.lastError.length > 0);
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string; childAgentId?: string | null } }>;
      breakers?: Record<string, { probeInFlightJobId?: string | null }>;
    };
    assert.equal(persisted.jobs?.[jobId]?.phase?.kind, "canceling");
    assert.equal(persisted.jobs?.[jobId]?.phase?.childAgentId, "child-terminal");

    currentNow += 6_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "canceled");
      assert.equal(settled.phase.notification, null);
    }
    assert.ok(harness.paseo.archives.includes("child-terminal"), "the canceling reconcile must archive the child");
    const parentSends = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(parentSends.length, 0, "a user-canceled in-place resume must never notify the parent of a failure");
    assert.equal(parentSends.some((send) => send.text.includes("DSH 子任务未产出最终结果")), false);
  } finally {
    if (!controller.signal.aborted) controller.abort();
    await harness.cleanup();
  }
});

test("R224 r3 suggestion-1: a failed cancel-state save rolls back and surfaces an explicit persistence failure instead of lying canceled", async () => {
  const now = 1_795_844_000_000;
  let currentNow = now;
  const harness = await createEngineHarness({ now: () => currentNow });
  const controller = new AbortController();
  try {
    const jobId = "r3-cancel-save-failure";
    const seed = makeTerminalJob(jobId);
    harness.store.upsertJob(seed);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-terminal", status: "idle", archivedAt: new Date(now - 1_000).toISOString() });

    let rejectSpawn: ((error: Error) => void) | undefined;
    const spawnGate = new Promise<void>((_resolve, reject) => {
      rejectSpawn = reject;
    });
    spawnGate.catch(() => undefined);
    harness.paseo.spawnGate = spawnGate;

    const originalSave = harness.store.save.bind(harness.store);
    let cancelSaveFailed = false;
    (harness.store as unknown as { save: typeof harness.store.save }).save = async (...args) => {
      if (!cancelSaveFailed && harness.store.getJob(jobId)?.phase.kind === "canceling") {
        cancelSaveFailed = true;
        throw new Error("disk full on canceling save");
      }
      return originalSave(...args);
    };

    const following = harness.engine.followupJob(
      { jobId, prompt: "cancel but persistence fails" },
      toolContext(harness.paseo, {}, controller.signal),
      harness.settings,
    );
    await waitFor(() => harness.paseo.created.length >= 1);
    assert.equal(harness.store.getJob(jobId)?.phase.kind, "spawning");
    controller.abort();
    rejectSpawn?.(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" }));
    await assert.rejects(
      () => following,
      /failed to persist user cancellation.*disk full on canceling save/i,
      "a failed cancel-state save must be surfaced, never reported as a successful cancel",
    );
    assert.equal(cancelSaveFailed, true, "the canceling save must have been attempted and failed");
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "spawning", "failed cancel save must restore memory to the previous spawning snapshot");
    assert.notEqual(after.phase.kind, "terminal");
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string } }>;
    };
    assert.equal(persisted.jobs?.[jobId]?.phase?.kind, "spawning", "disk must not claim a canceled state that was never persisted");
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "parent-1").length, 0);
  } finally {
    harness.paseo.spawnGate = null;
    await harness.cleanup();
  }
});

test("R224 r4 mandatory-1 status-error resend: a real status=error child with the old 429 lastError but no resumeMessageId is redelivered immediately with the same idempotent id", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "r4-status-error-resend", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const beforeAttempts = before.attempts;
    const childId = before.phase.runtime.childAgentId;
    const oldPromptId = before.phase.activeAttempt.promptMessageId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(now - 60_000).toISOString();
    child.timeline = [
      { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: oldPromptId, clientMessageId: oldPromptId, text: "task" } },
      { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
    ];
    const resumeMessageId = `dsh-orch:resume:${jobId}:${beforeAttempts + 1}`;

    let sendCalls = 0;
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const originalSend = handle.send;
        handle.send = async (text: string, options?: Record<string, unknown>) => {
          sendCalls += 1;
          if (sendCalls === 1) {
            await new Promise<void>((_resolve, reject) => {
              controller.signal.addEventListener(
                "abort",
                () => reject(Object.assign(new Error("recovery budget expired"), { name: "AbortError", code: "ABORT_ERR" })),
                { once: true },
              );
            });
          }
          return originalSend(text, options);
        };
      }
      return handle;
    };

    const first = harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: controller.signal,
    });
    await waitFor(() => sendCalls >= 1);
    controller.abort();
    await first;
    const afterAbort = harness.store.getJob(jobId)!;
    assert.equal(afterAbort.phase.kind, "running");
    if (afterAbort.phase.kind === "running") {
      assert.equal(afterAbort.phase.resumeMessageId, resumeMessageId);
      assert.equal(afterAbort.phase.resumeSendUnconfirmed, true);
    }
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 0);
    // Real 0.23.0 host still reports the old failed turn: status error carries the old 429 lastError.
    assert.equal(child.status, "error");
    assert.equal(child.activeTurn, null);
    assert.equal(child.lastError, "429 rate limit exceeded");
    assert.equal(
      child.timeline.some((entry) => entry.item?.messageId === resumeMessageId || entry.item?.clientMessageId === resumeMessageId),
      false,
    );

    const changed = await harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
    });
    assert.equal(changed, 1, "status=error without activeTurn must resend immediately, never defer forever");
    const afterResend = harness.store.getJob(jobId)!;
    assert.equal(afterResend.phase.kind, "running");
    if (afterResend.phase.kind === "running") {
      assert.equal(afterResend.phase.runtime.supplier, "tp2");
      assert.equal(afterResend.phase.resumeMessageId, resumeMessageId);
      assert.equal(afterResend.phase.resumeSendUnconfirmed, false);
      assert.equal(afterResend.phase.pendingTimelineCheck, true);
      assert.ok(typeof afterResend.phase.recheckAt === "number" && afterResend.phase.recheckAt > now);
    }
    assert.equal(afterResend.lastError, null);
    const recordedChildSends = harness.paseo.sends.filter((send) => send.agentId === childId);
    assert.equal(recordedChildSends.length, 1);
    assert.equal(recordedChildSends[0]?.options?.messageId, resumeMessageId);
    assert.equal(harness.store.current.breakers[targetModelId("tp2")]?.state ?? "closed", "closed");
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "parent-1").length, 0);
  } finally {
    if (!controller.signal.aborted) controller.abort();
    await harness.cleanup();
  }
});

test("R224 r4 mandatory-1 stale-error guard: after the resume send RPC confirms, a reconcile before the new turn writes resumeMessageId defers without blaming tp2 or settling all_exhausted, then real output completes", async () => {
  const now = 1_795_844_000_000;
  let currentNow = now;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "r4-stale-error-guard", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const beforeAttempts = before.attempts;
    const childId = before.phase.runtime.childAgentId;
    const oldPromptId = before.phase.activeAttempt.promptMessageId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(now - 60_000).toISOString();
    child.timeline = [
      { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: oldPromptId, clientMessageId: oldPromptId, text: "task" } },
      { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
    ];

    // First recovery switches to tp2 and the resume send RPC explicitly succeeds. The fake host
    // snapshot intentionally keeps the real 0.23.0 old failed-turn shape until the new turn starts.
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const resumeMessageId = `dsh-orch:resume:${jobId}:${beforeAttempts + 1}`;
    const afterSend = harness.store.getJob(jobId)!;
    assert.equal(afterSend.phase.kind, "running");
    if (afterSend.phase.kind === "running") {
      assert.equal(afterSend.phase.runtime.supplier, "tp2");
      assert.equal(afterSend.phase.resumeMessageId, resumeMessageId);
      assert.equal(afterSend.phase.resumeSendUnconfirmed, false);
    }
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 1);
    assert.equal(child.status, "error");
    assert.equal(child.lastError, "429 rate limit exceeded");
    assert.equal(
      child.timeline.some((entry) => entry.item?.messageId === resumeMessageId || entry.item?.clientMessageId === resumeMessageId),
      false,
    );

    // Next beat: RPC returned and flag is false, but the new turn has not started/written M yet.
    // The stale lastError/status error must not be attributed to tp2 or trip all_exhausted.
    const nextBeat = await harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
    });
    assert.equal(nextBeat, 0, "stale-error guard must only defer within the bounded first-turn window");
    const deferred = harness.store.getJob(jobId)!;
    assert.equal(
      deferred.phase.kind,
      "running",
      `old lastError must not be attributed to tp2 before resumeMessageId appears: phase=${deferred.phase.kind} lastError=${deferred.lastError}`,
    );
    if (deferred.phase.kind === "running") {
      assert.equal(deferred.phase.runtime.supplier, "tp2");
      assert.equal(deferred.phase.resumeMessageId, resumeMessageId);
      assert.equal(deferred.phase.resumeSendUnconfirmed, false);
      assert.equal(deferred.phase.pendingTimelineCheck, true);
      assert.ok(typeof deferred.phase.recheckAt === "number" && deferred.phase.recheckAt > currentNow);
    }
    assert.equal(deferred.lastError, null);
    assert.equal(deferred.attempts, beforeAttempts + 1);
    assert.deepEqual(deferred.triedSuppliers, ["tp1", "tp2"]);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === childId).length, 1, "guard must not duplicate the confirmed send");
    assert.equal(harness.store.current.breakers[targetModelId("tp2")]?.state ?? "closed", "closed", "stale old 429 must never trip tp2");
    const parentSendsBeforeOutput = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(parentSendsBeforeOutput.length, 0, "no all_exhausted / failure notice may be sent for the old 429");

    // Real new turn output enters the timeline; the host also clears lastError as the new turn starts.
    child.status = "idle";
    child.activeTurn = null;
    child.lastError = "";
    child.updatedAt = new Date(currentNow).toISOString();
    child.timeline = [
      ...child.timeline,
      { turnId: "turn-resume", seqStart: 3, seqEnd: 3, item: { type: "user_message", messageId: resumeMessageId, clientMessageId: resumeMessageId, text: "resume" } },
      { turnId: "turn-resume", seqStart: 4, seqEnd: 4, item: { type: "assistant_message", text: "final answer after resume" } },
    ];
    currentNow += 6_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "completed");
  } finally {
    await harness.cleanup();
  }
});

test("R224 r4 delivered-anchor: when the timeline already contains resumeMessageId, reconcile clears resumeSendUnconfirmed without resending", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "r4-delivered-anchor";
    const resumeMessageId = `dsh-orch:resume:${jobId}:2`;
    harness.store.upsertJob(makeUnconfirmedResumeJob(jobId, now, resumeMessageId));
    await harness.store.save();
    const child = harness.paseo.addAgent({
      id: "child-resume",
      status: "idle",
      activeTurn: null,
      lastError: "",
      updatedAt: new Date(now).toISOString(),
      timeline: [
        { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: "dsh-orch:prompt:old:1", clientMessageId: "dsh-orch:prompt:old:1", text: "task" } },
        { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
        { turnId: "turn-resume", seqStart: 3, seqEnd: 3, item: { type: "user_message", messageId: resumeMessageId, clientMessageId: resumeMessageId, text: "resume" } },
      ],
    });
    assert.ok(child.timeline.some((entry) => entry.item?.messageId === resumeMessageId));
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running");
    if (after.phase.kind === "running") {
      assert.equal(after.phase.runtime.supplier, "tp2");
      assert.equal(after.phase.resumeMessageId, resumeMessageId);
      assert.equal(after.phase.resumeSendUnconfirmed, false, "an already-delivered resumeMessageId must clear the unconfirmed flag");
      assert.equal(after.phase.pendingTimelineCheck, true);
    }
    assert.equal(after.lastError, null);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "child-resume").length, 0, "already-delivered resume must never be sent again");
    assert.equal(harness.store.current.breakers[targetModelId("tp2")]?.state ?? "closed", "closed");
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { resumeSendUnconfirmed?: boolean; resumeMessageId?: string | null } }>;
    };
    assert.equal(persisted.jobs?.[jobId]?.phase?.resumeSendUnconfirmed, false);
    assert.equal(persisted.jobs?.[jobId]?.phase?.resumeMessageId, resumeMessageId);
  } finally {
    await harness.cleanup();
  }
});

test("R224 r4 defer unreadable: an unreadable timeline defers 30s while keeping resumeSendUnconfirmed true and never resends or misattributes", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "r4-unreadable-timeline";
    const resumeMessageId = `dsh-orch:resume:${jobId}:2`;
    harness.store.upsertJob(makeUnconfirmedResumeJob(jobId, now, resumeMessageId));
    await harness.store.save();
    harness.paseo.addAgent({
      id: "child-resume",
      status: "error",
      activeTurn: null,
      lastError: "429 rate limit exceeded",
      updatedAt: new Date(now - 60_000).toISOString(),
      timeline: [
        { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: "dsh-orch:prompt:old:1", clientMessageId: "dsh-orch:prompt:old:1", text: "task" } },
        { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
      ],
    });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "child-resume") {
        handle.timeline = { refetch: async () => { throw new Error("timeline unavailable"); } };
      }
      return handle;
    };
    const changed = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(changed, 0);
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running");
    if (after.phase.kind === "running") {
      assert.equal(after.phase.resumeSendUnconfirmed, true);
      assert.equal(after.phase.resumeMessageId, resumeMessageId);
      assert.ok(typeof after.phase.recheckAt === "number" && after.phase.recheckAt >= now + 30_000, "unreadable timeline must defer ~30s");
    }
    assert.equal(after.lastError, null);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "child-resume").length, 0);
    assert.equal(harness.store.current.breakers[targetModelId("tp2")]?.state ?? "closed", "closed");
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "parent-1").length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("R224 r4 defer active: a running child with an activeTurn defers 5s while keeping resumeSendUnconfirmed true and never resends or misattributes", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "r4-running-active-turn";
    const resumeMessageId = `dsh-orch:resume:${jobId}:2`;
    harness.store.upsertJob(makeUnconfirmedResumeJob(jobId, now, resumeMessageId));
    await harness.store.save();
    harness.paseo.addAgent({
      id: "child-resume",
      status: "running",
      activeTurn: { turnId: "turn-active" },
      lastError: "429 rate limit exceeded",
      updatedAt: new Date(now).toISOString(),
      timeline: [
        { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: "dsh-orch:prompt:old:1", clientMessageId: "dsh-orch:prompt:old:1", text: "task" } },
        { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
      ],
    });
    const changed = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(changed, 0);
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running");
    if (after.phase.kind === "running") {
      assert.equal(after.phase.resumeSendUnconfirmed, true);
      assert.equal(after.phase.resumeMessageId, resumeMessageId);
      assert.equal(after.phase.pendingTimelineCheck, true);
      assert.ok(typeof after.phase.recheckAt === "number" && after.phase.recheckAt >= now + 5_000, "running/active child must defer ~5s");
    }
    assert.equal(after.lastError, null);
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "child-resume").length, 0);
    assert.equal(harness.store.current.breakers[targetModelId("tp2")]?.state ?? "closed", "closed");
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "parent-1").length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("R224 r4 old snapshot compatibility: state-codec decodes a running phase without resumeSendUnconfirmed as false", () => {
  const now = 1_795_844_000_000;
  const tp2Id = targetModelId("tp2");
  const raw = {
    jobId: "r4-old-snapshot",
    title: "old snapshot",
    prompt: "original prompt",
    originalPrompt: "original prompt",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent-1",
    workspaceId: null,
    cwd: process.cwd(),
    targetModel: DEFAULT_TARGET_MODEL,
    attempts: 2,
    triedModelIds: [targetModelId("tp1"), tp2Id],
    triedSuppliers: ["tp1", "tp2"],
    lastError: null,
    createdAt: now,
    updatedAt: now,
    phase: {
      kind: "running",
      runtime: { childAgentId: "child-legacy", providerId: "dsh-managed", modelId: tp2Id, supplier: "tp2" },
      activeAttempt: {
        providerId: "dsh-managed",
        modelId: tp2Id,
        supplier: "tp2",
        promptMessageId: "dsh-orch:resume:r4-old-snapshot:2",
        attempt: 2,
        breakerTripCount: 0,
        isProbe: false,
        startedAt: now,
      },
      resumeMessageId: "dsh-orch:resume:r4-old-snapshot:2",
      afterSeq: 2,
      priorTurnIds: ["turn-old"],
      pendingTimelineCheck: true,
      recheckAt: now + 5_000,
      // deliberately omits resumeSendUnconfirmed, as persisted by R3 and earlier builds
    },
  };
  const decoded = sanitizeJob(raw, now);
  assert.ok(decoded, "an old running snapshot without resumeSendUnconfirmed must remain valid");
  assert.equal(decoded.phase.kind, "running");
  if (decoded.phase.kind === "running") {
    assert.equal(decoded.phase.resumeSendUnconfirmed, false, "missing field must default to false");
    assert.equal(decoded.phase.resumeMessageId, "dsh-orch:resume:r4-old-snapshot:2");
    assert.equal(decoded.phase.pendingTimelineCheck, true);
  }
  const decodedUnconfirmed = sanitizeJob({ ...raw, phase: { ...raw.phase, resumeSendUnconfirmed: true } }, now);
  assert.ok(decodedUnconfirmed);
  if (decodedUnconfirmed.phase.kind === "running") {
    assert.equal(decodedUnconfirmed.phase.resumeSendUnconfirmed, true, "explicit true must round-trip through the codec");
  }
});

test("R224 r5 mandatory closed stop: a non-archived status=closed child with resumeSendUnconfirmed settles terminal/failed with a parent notice instead of deferring forever", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "r5-closed-unconfirmed";
    const tp2Id = targetModelId("tp2");
    const resumeMessageId = `dsh-orch:resume:${jobId}:2`;
    harness.store.upsertJob(makeUnconfirmedResumeJob(jobId, now, resumeMessageId));
    await harness.store.save();
    harness.paseo.addAgent({
      id: "child-resume",
      status: "closed",
      activeTurn: null,
      archivedAt: null,
      lastError: "429 rate limit exceeded",
      updatedAt: new Date(now - 60_000).toISOString(),
      timeline: [
        { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: "dsh-orch:prompt:old:1", clientMessageId: "dsh-orch:prompt:old:1", text: "task" } },
        { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
      ],
    });
    const changed = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(changed, 1, "a non-archived closed unconfirmed child must terminate on the first reconcile, never defer forever");
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "terminal");
    if (after.phase.kind === "terminal") {
      assert.equal(after.phase.status, "failed");
    }
    assert.ok(typeof after.lastError === "string" && after.lastError.includes("续跑消息尚未送达前子会话已关闭"));
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string; status?: string } }>;
    };
    assert.equal(persisted.jobs?.[jobId]?.phase?.kind, "terminal");
    assert.equal(persisted.jobs?.[jobId]?.phase?.status, "failed");
    assert.equal(harness.paseo.sends.filter((send) => send.agentId === "child-resume").length, 0, "a closed child must never be resent");
    const parentSends = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(parentSends.length, 1, "terminal/failed must deliver the parent notification");
    assert.ok(parentSends[0]?.text.includes("续跑消息尚未送达前子会话已关闭"));
    assert.equal(harness.store.current.breakers[tp2Id]?.state ?? "closed", "closed", "stopping an undelivered closed child must not trip the tp2 breaker");
    assert.equal(harness.store.current.breakers[tp2Id]?.probeInFlightJobId ?? null, null);
  } finally {
    await harness.cleanup();
  }
});

test("R224 r5 grace expiry: the first-turn stale-error grace keeps running below 60s and settles terminal/failed at >=60s with tp2 breaker still closed and no all_exhausted notice", async () => {
  const now = 1_795_844_000_000;
  let currentNow = now;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const jobId = "r5-grace-expiry";
    const tp2Id = targetModelId("tp2");
    const resumeMessageId = `dsh-orch:resume:${jobId}:2`;
    const seeded = makeUnconfirmedResumeJob(jobId, now, resumeMessageId);
    if (seeded.phase.kind === "running") seeded.phase.resumeSendUnconfirmed = false;
    seeded.updatedAt = now;
    harness.store.upsertJob(seeded);
    await harness.store.save();
    harness.paseo.addAgent({
      id: "child-resume",
      status: "error",
      activeTurn: null,
      lastError: "429 rate limit exceeded",
      updatedAt: new Date(now - 60_000).toISOString(),
      timeline: [
        { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: "dsh-orch:prompt:old:1", clientMessageId: "dsh-orch:prompt:old:1", text: "task" } },
        { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
      ],
    });

    const below = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(below, 0);
    const stillWaiting = harness.store.getJob(jobId)!;
    assert.equal(stillWaiting.phase.kind, "running");
    if (stillWaiting.phase.kind === "running") {
      assert.equal(stillWaiting.phase.pendingTimelineCheck, true);
      assert.ok(typeof stillWaiting.phase.recheckAt === "number" && stillWaiting.phase.recheckAt > currentNow);
    }
    assert.equal(stillWaiting.lastError, null);
    assert.equal(harness.paseo.sends.length, 0);

    currentNow = now + 59_999;
    const almost = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(almost, 0, "59,999ms is still inside the 60s first-turn grace");
    const almostJob = harness.store.getJob(jobId)!;
    assert.equal(almostJob.phase.kind, "running");
    assert.equal(almostJob.lastError, null);
    assert.equal(harness.store.current.breakers[tp2Id]?.state ?? "closed", "closed");
    assert.equal(harness.paseo.sends.length, 0);

    currentNow = now + 60_000;
    const expired = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(expired, 1, "at >=60s with no resumeMessageId anchor the bounded fallback must settle terminal/failed");
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "failed");
    }
    assert.ok(typeof settled.lastError === "string" && settled.lastError.includes("未产生任何新时间线条目"));
    assert.ok(!/均已熔断|全源耗尽|熔断或限流/.test(settled.lastError ?? ""), "fallback must not attribute a breaker trip");
    assert.equal(harness.store.current.breakers[tp2Id]?.state ?? "closed", "closed", "grace-expiry fallback must keep tp2 breaker closed (zero recordFailure)");
    assert.equal(harness.store.current.breakers[tp2Id]?.probeInFlightJobId ?? null, null);
    const parentSends = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(parentSends.length, 1);
    assert.ok(parentSends[0]?.text.includes("未产出最终结果"));
    assert.equal(parentSends.some((send) => send.text.includes("均已熔断")), false, "no all_exhausted notice may be emitted");
    assert.equal(parentSends.some((send) => send.text.includes("全源耗尽")), false);
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string; status?: string } }>;
      breakers?: Record<string, { state?: string }>;
    };
    assert.equal(persisted.jobs?.[jobId]?.phase?.kind, "terminal");
    assert.equal(persisted.jobs?.[jobId]?.phase?.status, "failed");
    assert.notEqual(persisted.breakers?.[tp2Id]?.state, "open");
  } finally {
    await harness.cleanup();
  }
});

test("R224 r5 anchored real error: once the timeline contains the resumeMessageId anchor, a real 429 after it still trips the tp2 breaker and settles all_exhausted", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "r5-anchored-real-429";
    const tp1Id = targetModelId("tp1");
    const tp2Id = targetModelId("tp2");
    const resumeMessageId = `dsh-orch:resume:${jobId}:2`;
    const seeded = makeUnconfirmedResumeJob(jobId, now, resumeMessageId);
    if (seeded.phase.kind === "running") seeded.phase.resumeSendUnconfirmed = false;
    seeded.updatedAt = now;
    harness.store.upsertJob(seeded);
    await harness.store.save();
    harness.store.current.breakers[tp1Id] = {
      modelId: tp1Id,
      supplier: "tp1",
      modelName: DEFAULT_TARGET_MODEL,
      state: "open",
      tripKind: "rate_limit",
      trippedAt: now - 1_000,
      resetAt: now + 120_000,
      lastError: "429 rate limit exceeded",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
    harness.paseo.addAgent({
      id: "child-resume",
      status: "error",
      activeTurn: null,
      lastError: "429 rate limit exceeded",
      updatedAt: new Date(now).toISOString(),
      timeline: [
        { turnId: "turn-old-429", seqStart: 1, seqEnd: 1, item: { type: "user_message", messageId: "dsh-orch:prompt:old:1", clientMessageId: "dsh-orch:prompt:old:1", text: "task" } },
        { turnId: "turn-old-429", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
        { turnId: "turn-resume", seqStart: 3, seqEnd: 3, item: { type: "user_message", messageId: resumeMessageId, clientMessageId: resumeMessageId, text: "resume" } },
        { turnId: "turn-resume", seqStart: 4, seqEnd: 4, item: { type: "assistant_message", text: "[System Error] 429 rate limit exceeded" } },
      ],
    });
    const changed = await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    assert.equal(changed, 1);
    const tp2Breaker = harness.store.current.breakers[tp2Id];
    assert.equal(tp2Breaker?.state, "open", "a real 429 observed after the resumeMessageId anchor must trip the current tp2 breaker");
    assert.ok(tp2Breaker?.tripCount && tp2Breaker.tripCount >= 1);
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "all_exhausted");
    }
    assert.match(settled.lastError ?? "", /429 rate limit exceeded/);
    const parentSends = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(parentSends.length, 1);
    assert.ok(parentSends[0]?.text.includes("均已熔断") || parentSends[0]?.text.includes("限流冷却"));
  } finally {
    await harness.cleanup();
  }
});

test("R224 r1 mandatory-2 unit: isUncertainTransportError recognizes real 0.23.0 DaemonConnectionError codes/messages and rejects business errors", () => {
  const transient = [
    new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST", { serverId: "srv-test", outcome: "unknown" }),
    new DaemonConnectionError("Daemon client is disposed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("Daemon client is closed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("Daemon client closed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("Connection changed during file upload", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("No response to file.upload.request after 60000ms", "DAEMON_REQUEST_TIMEOUT"),
    new DaemonConnectionError("Connection lost before message could be sent", "DAEMON_CONNECTION_LOST"),
    Object.assign(new Error("opaque transport outage"), { name: "DaemonConnectionError", code: "DAEMON_CONNECTION_LOST" }),
    Object.assign(new Error("opaque request timeout"), { name: "DaemonConnectionError", code: "DAEMON_REQUEST_TIMEOUT" }),
    Object.assign(new Error("opaque not connected"), { name: "Error", code: "DAEMON_NOT_CONNECTED" }),
  ];
  for (const error of transient) {
    assert.equal(isUncertainTransportError(error), true, `transient daemon error must be uncertain: ${error.name}/${(error as { code?: string }).code}/${error.message}`);
  }
  const business = [
    new Error("400 Bad Request"),
    new Error("401 Unauthorized"),
    new Error("403 Forbidden"),
    new Error("429 Too Many Requests"),
    new Error("model not found: deepseek-v4.1-flash"),
    new Error("invalid request body"),
    Object.assign(new Error("invalid_api_key"), { code: "invalid_api_key" }),
    Object.assign(new Error("insufficient_quota"), { code: "insufficient_quota" }),
    Object.assign(new Error("quota exceeded"), { code: "429" }),
    new DaemonConnectionError("Daemon public key mismatch", "DAEMON_IDENTITY_MISMATCH"),
  ];
  for (const error of business) {
    assert.equal(isUncertainTransportError(error), false, `business/auth error must stay definite: ${error.name}/${(error as { code?: string }).code}/${error.message}`);
  }
});

async function runUncertainSpawnError(error: Error): Promise<{ phaseKind: string; terminalStatus: string | null }> {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "uncertain-transport-spawn", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.runtime.childAgentId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();

    harness.daemon.failSwitch = true;
    let rejectGate: ((reason?: unknown) => void) | undefined;
    const gate = new Promise<void>((_resolve, reject) => {
      rejectGate = reject;
    });
    gate.catch(() => undefined);
    harness.paseo.spawnGate = gate;
    const reconciling = harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    await waitFor(() => harness.paseo.created.length >= 2);
    rejectGate?.(error);
    await reconciling;
    const after = harness.store.getJob(jobId)!;
    return { phaseKind: after.phase.kind, terminalStatus: after.phase.kind === "terminal" ? after.phase.status : null };
  } finally {
    harness.daemon.failSwitch = false;
    harness.paseo.spawnGate = null;
    await harness.cleanup();
  }
}

test("R224 r1 mandatory-2 engine: transient transport failures during replacement spawn keep spawning for recovery instead of terminal failed", async () => {
  for (const error of [
    new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST", { serverId: "srv-test", outcome: "unknown" }),
    new DaemonConnectionError("Daemon client is disposed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("No response to file.upload.request after 60000ms", "DAEMON_REQUEST_TIMEOUT"),
  ]) {
    const outcome = await runUncertainSpawnError(error);
    assert.equal(
      outcome.phaseKind,
      "spawning",
      `transient ${error.code} "${error.message}" must retain the spawning phase for recovery, got ${outcome.phaseKind}/${outcome.terminalStatus}`,
    );
    assert.notEqual(outcome.terminalStatus, "failed");
  }
});

test("R224 r1 mandatory-2 engine: genuine business failures (400/401/403/429/model) still settle through normal terminal fail/failover instead of being misclassified as uncertain transport", async () => {
  for (const error of [
    Object.assign(new Error("400 Bad Request: invalid model"), { code: "400" }),
    Object.assign(new Error("401 Unauthorized: invalid_api_key"), { code: "401" }),
    Object.assign(new Error("403 Forbidden: permission denied"), { code: "403" }),
    Object.assign(new Error("429 Too Many Requests: rate_limit_exceeded"), { code: "429" }),
    new Error("model not found: deepseek-v4.1-flash"),
  ]) {
    const outcome = await runUncertainSpawnError(error);
    assert.equal(
      outcome.phaseKind,
      "terminal",
      `definite business error "${error.message}" must not be treated as uncertain transport`,
    );
    assert.ok(
      outcome.terminalStatus === "failed" || outcome.terminalStatus === "all_exhausted",
      `business error "${error.message}" must follow the normal definite fail/failover settlement, got ${outcome.terminalStatus}`,
    );
  }
});

test("R224 r1 suggestion-1: deferred close reconcile forwards the withPaseoApi signal, so abort stops late completion commits", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "close-reconcile-signal", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.runtime.childAgentId;
    const promptMessageId = job.phase.activeAttempt.promptMessageId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "idle";
    child.activeTurn = null;
    child.lastError = "";
    child.updatedAt = new Date(Date.now() - 120_000).toISOString();

    let releasePages: (() => void) | undefined;
    let pagesRequested = false;
    const pagesGate = new Promise<void>((resolve) => {
      releasePages = resolve;
    });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const timeline = handle.timeline as unknown as {
          pages?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => AsyncIterable<Record<string, unknown>>;
        };
        timeline.pages = (options?: { signal?: AbortSignal; timeoutMs?: number }) =>
          (async function* () {
            pagesRequested = true;
            await pagesGate;
            if (options?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
            yield {
              entries: [
                {
                  turnId: "turn-close",
                  seqStart: 1,
                  seqEnd: 1,
                  item: { type: "user_message", messageId: promptMessageId, clientMessageId: promptMessageId, text: "task" },
                },
                {
                  turnId: "turn-close",
                  seqStart: 2,
                  seqEnd: 2,
                  item: { type: "assistant_message", text: "late close-reconcile answer" },
                },
              ],
              hasOlder: false,
              startCursor: { epoch: "epoch-close", seq: 1 },
              endCursor: { epoch: "epoch-close", seq: 2 },
              epoch: "epoch-close",
            };
          })();
      }
      return handle;
    };

    let abortCloseCall: (() => void) | undefined;
    harness.daemon.withPaseoApi = (async <T>(
      run: (api: Awaited<ReturnType<typeof harness.paseo.asApi>>, signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const controller = new AbortController();
      abortCloseCall = () => controller.abort();
      return run(harness.api, controller.signal);
    }) as NonNullable<typeof harness.daemon.withPaseoApi>;

    const originalError = console.error;
    console.error = () => undefined;
    try {
      harness.engine.handleAgentCloseAfter(hookAgent(child), harness.api, () => harness.settings, 5);
      await waitFor(() => pagesRequested);
      abortCloseCall?.();
      releasePages?.();
      await tick(100);
    } finally {
      console.error = originalError;
    }

    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running", "aborted close reconcile must not commit a stale completion");
    assert.equal(
      harness.paseo.sends.some((send) => send.agentId === "parent-1" && send.text.includes("DSH 子任务已完成")),
      false,
      "aborted close reconcile must not deliver a stale completion notification",
    );
  } finally {
    await harness.cleanup();
  }
});

test("R224 r1 suggestion-2: a non-truncated empty defer slice never records S4 truncated-running state or emits the S4 timeout notice", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "non-truncated-empty-defer", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.runtime.childAgentId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";

    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const timeline = handle.timeline as unknown as {
          pages?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => AsyncIterable<Record<string, unknown>>;
        };
        timeline.pages = (options?: { signal?: AbortSignal; timeoutMs?: number }) =>
          (async function* () {
            if (options?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
            // Small, non-truncated page with no anchor for this attempt -> scoped=[] but truncated=false.
            yield {
              entries: [
                {
                  turnId: "unrelated-turn",
                  seqStart: 1,
                  seqEnd: 1,
                  item: { type: "user_message", messageId: "dsh-orch:prompt:someone-else", clientMessageId: "dsh-orch:prompt:someone-else", text: "other task" },
                },
                { turnId: "unrelated-turn", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "other answer" } },
              ],
              hasOlder: false,
              startCursor: { epoch: "epoch-unrelated", seq: 1 },
              endCursor: { epoch: "epoch-unrelated", seq: 2 },
              epoch: "epoch-unrelated",
            };
          })();
      }
      return handle;
    };

    for (let round = 0; round < 7; round += 1) {
      await harness.engine.handleTurnAfter(
        { agent: hookAgent(child), turnId: null, outcome: { kind: "completed" } },
        { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
        harness.settings,
      );
      const after = harness.store.getJob(jobId)!;
      assert.equal(after.phase.kind, "running", `round ${round + 1}: non-truncated empty defer must stay running`);
      if (after.phase.kind === "running") {
        assert.equal(after.phase.truncatedRunningSince ?? null, null, `round ${round + 1}: non-truncated slice must not write truncatedRunningSince`);
        assert.equal(after.phase.truncatedRunningRechecks ?? 0, 0, `round ${round + 1}: non-truncated slice must not write truncatedRunningRechecks`);
        assert.equal(after.phase.pendingTimelineCheck, true, "ordinary pending-timeline defer still arms its normal recheck");
        assert.ok(typeof after.phase.recheckAt === "number" && after.phase.recheckAt > currentNow);
      }
      currentNow += 5_000;
    }
    assert.equal(
      harness.paseo.sends.some((send) => send.text.includes("持续显示 running") || send.text.includes("有界重检上限")),
      false,
      "non-truncated empty defer must never trigger the S4 truncated-running timeout notice",
    );
  } finally {
    await harness.cleanup();
  }
});

test("R224 r1 suggestion-3: migrated redactAndCapLog directly redacts paths/emails/credentials and enforces the length cap before truncation", () => {
  const home = "C:\\Users\\Sentinel User";
  assert.equal(redactAndCapLog("联系 alice@例子.公司失败", 800, home), "联系 [邮箱已隐藏]");
  const pathOut = redactAndCapLog(`open ${home}\\secrets\\token.txt failed`, 800, home);
  assert.equal(pathOut.includes(home), false, "home directory path must be redacted");
  assert.equal(pathOut.includes("Sentinel User"), false);
  assert.ok(pathOut.includes("~"), `home path should be normalized to ~: ${pathOut}`);

  const credentialOut = redactAndCapLog(
    "Authorization: Bearer sk-live-secret-token-1234567890 password=hunter2 api_key=sk-abc123456789 keyboard alice@example.com",
    800,
    home,
  );
  for (const forbidden of ["sk-live-secret-token-1234567890", "hunter2", "sk-abc123456789", "alice@example.com"]) {
    assert.equal(credentialOut.includes(forbidden), false, `credential/email leaked: ${forbidden} in ${credentialOut}`);
  }
  assert.ok(credentialOut.includes("<REDACTED>"), `credential placeholder expected: ${credentialOut}`);

  const longTail = `Bearer sk-critical-secret-abcdefghijklmnopqrstuvwxyz ${"日志条目 ".repeat(300)}`;
  const capped = redactAndCapLog(longTail, 96, home);
  assert.ok(capped.length <= 96, `explicit maxLen must bound output, got ${capped.length}`);
  assert.ok(capped.endsWith("…[truncated]"), `truncation marker must be present: ${capped}`);
  assert.equal(capped.includes("sk-critical-secret-abcdefghijklmnopqrstuvwxyz"), false, "redaction must precede truncation");

  const defaultCapped = redactAndCapLog(`prefix ${"日志条目 ".repeat(300)}`, undefined, home);
  assert.ok(defaultCapped.length <= 800, `default cap must be 800, got ${defaultCapped.length}`);
  assert.ok(defaultCapped.endsWith("…[truncated]"));

  const errorOut = redactAndCapLog(new Error(`line1 ${home}\\a\nline2 alice@example.com`), 800, home);
  assert.equal(errorOut.includes("\n"), false, "newlines must fold to a single log line");
  assert.equal(errorOut.includes("alice@example.com"), false);
  assert.equal(errorOut.includes(home), false);
});
