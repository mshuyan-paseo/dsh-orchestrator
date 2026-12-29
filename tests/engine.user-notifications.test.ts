import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types.ts";
import type { PluginNotificationSendInput, PluginNotificationSendResult, PluginNotifications } from "@getpaseo/plugin/server";
import { DEFAULT_TARGET_MODEL } from "../shared/settings.ts";
import type { ManagedJob, StateStore } from "../server/state-store.ts";
import {
  assistantTimeline,
  createEngineHarness,
  toolContext,
  waitFor,
  FakePaseo,
  type FakeAgentState,
} from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

/**
 * v0.6.0 item 3: dead-letter and all-suppliers-exhausted events reach the user through the
 * official `server.notifications.send` channel (stable key, `open` targets the parent agent).
 * The parent-agent outbox stays the orchestration wake-up path; these pushes are additive and
 * must never block or roll back the durable job transition.
 */

const TARGET_MODEL = DEFAULT_TARGET_MODEL;

class FakeNotifier implements PluginNotifications {
  readonly calls: PluginNotificationSendInput[] = [];
  fail = false;
  async send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult> {
    this.calls.push(input);
    if (this.fail) throw new Error("notification plan unavailable");
    return { status: "sent", notificationId: `n-${this.calls.length}` };
  }
}

function hookAgent(state: FakeAgentState) {
  return {
    id: state.id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: `dsh-managed/${TARGET_MODEL}`,
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: state.metadata as never,
  };
}

/** Only the parent notification send rejects; everything else stays live. */
function parentSendFailingApi(paseo: FakePaseo): PaseoApi {
  const base = paseo.asApi() as unknown as { agents: { ref: (id: string) => Record<string, unknown> } };
  const baseRef = base.agents.ref.bind(base.agents);
  return {
    ...(base as unknown as Record<string, unknown>),
    agents: {
      ...(base.agents as unknown as Record<string, unknown>),
      ref: (agentId: string) => {
        const handle = baseRef(agentId);
        if (agentId !== "parent-1") return handle;
        return {
          ...handle,
          send: async () => {
            throw new Error("stale handle closed by host");
          },
        };
      },
    },
  } as unknown as PaseoApi;
}

function tripBreaker(store: StateStore, supplier: string, now = Date.now()): string {
  const modelId = JSON.stringify([supplier, TARGET_MODEL]);
  store.current.breakers[modelId] = {
    modelId,
    supplier,
    modelName: TARGET_MODEL,
    state: "open",
    tripKind: "quota",
    trippedAt: now - 1_000,
    resetAt: now + 120_000,
    lastError: "quota exhausted",
    tripCount: 1,
    consecutiveBurstTrips: 0,
    probeInFlightJobId: null,
    probeLeaseExpiresAt: null,
    lastSuccessAt: null,
  };
  return modelId;
}

test("dead-lettered parent notification pushes one official user notification with a stable key", async () => {
  const notifier = new FakeNotifier();
  const harness = await createEngineHarness({ notifyRetryDelaysMs: [5, 5], userNotifications: notifier });
  try {
    const failingApi = parentSendFailingApi(harness.paseo);
    const dispatched = await harness.engine.dispatchJob({ title: "dead-letter-push", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "finished");

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: failingApi, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    // Local backoff queue ([5,5]) exhausts after attempt 3 with no armed timer; retries alone
    // must never push a user notification.
    await waitFor(() => {
      const current = harness.store.getJob(jobId);
      return current?.phase.kind === "terminal" && (current.phase.notification?.attempts ?? 0) >= 3;
    });
    assert.equal(notifier.calls.length, 0);

    const current = harness.store.getJob(jobId)!;
    if (current.phase.kind === "terminal" && current.phase.notification) current.phase.notification.attempts = 19;
    await harness.engine.reconcile(failingApi, harness.settings, { force: true });

    const dead = harness.store.getJob(jobId)!;
    assert.equal(dead.phase.kind, "terminal");
    if (dead.phase.kind !== "terminal") return;
    assert.ok(dead.phase.notificationFailedAt !== null);
    assert.equal(dead.phase.notification, null);
    assert.equal(notifier.calls.length, 1);
    const call = notifier.calls[0]!;
    assert.equal(call.key, `dsh-orch:dead-letter:${jobId}:r0`);
    assert.deepEqual(call.open, { type: "agent", agentId: "parent-1" });
    assert.match(call.title, /投递失败/);
    assert.match(call.body, /dead-letter-push/);
  } finally {
    await harness.cleanup();
  }
});

test("all-suppliers-exhausted terminal pushes the user while the parent outbox still delivers", async () => {
  const notifier = new FakeNotifier();
  const harness = await createEngineHarness({ userNotifications: notifier });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "exhausted-push", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    tripBreaker(harness.store, "tp1");
    tripBreaker(harness.store, "tp2");

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "failed", error: { message: "429 insufficient_quota" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "terminal");
    if (final.phase.kind !== "terminal") return;
    assert.equal(final.phase.status, "all_exhausted");
    assert.equal(notifier.calls.length, 1);
    const call = notifier.calls[0]!;
    assert.equal(call.key, `dsh-orch:all-exhausted:${jobId}:r0`);
    assert.deepEqual(call.open, { type: "agent", agentId: "parent-1" });
    assert.match(call.title, /全源耗尽/);
    assert.match(call.body, /exhausted-push/);
    // The orchestration wake-up outbox is untouched: the parent agent still receives its callback.
    assert.ok(harness.paseo.sends.some((send) => send.agentId === "parent-1"));
  } finally {
    await harness.cleanup();
  }
});

test("a failing notification channel never blocks or rolls back the terminal transition", async () => {
  const notifier = new FakeNotifier();
  notifier.fail = true;
  const harness = await createEngineHarness({ userNotifications: notifier });
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "notifier-down", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    tripBreaker(harness.store, "tp1");
    tripBreaker(harness.store, "tp2");

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "failed", error: { message: "429 insufficient_quota" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    // The fire-and-forget send rejects on a microtask; give it one turn before asserting.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "terminal");
    if (final.phase.kind !== "terminal") return;
    assert.equal(final.phase.status, "all_exhausted");
    assert.equal(notifier.calls.length, 1);
    assert.ok(harness.paseo.sends.some((send) => send.agentId === "parent-1"));
  } finally {
    console.warn = originalWarn;
    await harness.cleanup();
  }
});

test("ordinary completed jobs do not push user notifications", async () => {
  const notifier = new FakeNotifier();
  const harness = await createEngineHarness({ userNotifications: notifier });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "quiet-completion", prompt: "task" }, toolContext(harness.paseo), harness.settings);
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
    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "terminal");
    if (final.phase.kind !== "terminal") return;
    assert.equal(final.phase.status, "completed");
    assert.equal(notifier.calls.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("dead-letter key carries the followup round so a later round is a distinct event", async () => {
  const notifier = new FakeNotifier();
  const harness = await createEngineHarness({ userNotifications: notifier });
  try {
    const now = Date.now();
    const job: ManagedJob = {
      jobId: "job-round-1",
      title: "round-one",
      prompt: "p",
      originalPrompt: "p",
      followupHistory: [],
      followupCount: 1,
      parentAgentId: "parent-1",
      workspaceId: null,
      cwd: process.cwd(),
      targetModel: TARGET_MODEL,
      attempts: 1,
      triedModelIds: [JSON.stringify(["tp1", TARGET_MODEL])],
      triedSuppliers: ["tp1"],
      lastError: null,
      createdAt: now,
      updatedAt: now,
      phase: {
        kind: "terminal",
        status: "completed",
        runtime: { childAgentId: "child-round-1", providerId: "dsh-managed", modelId: JSON.stringify(["tp1", TARGET_MODEL]), supplier: "tp1" },
        finishedAt: now,
        notification: {
          parentAgentId: "parent-1",
          sourceAgentId: "child-round-1",
          text: "callback",
          messageId: "m-round-1",
          attempts: 19,
          lastAttemptAt: null,
          lastError: null,
        },
        notificationFailedAt: null,
        notificationError: null,
      },
    };
    harness.store.upsertJob(job);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-round-1", status: "idle" });

    await harness.engine.reconcile(parentSendFailingApi(harness.paseo), harness.settings, { force: true });

    const dead = harness.store.getJob("job-round-1")!;
    assert.equal(dead.phase.kind, "terminal");
    if (dead.phase.kind !== "terminal") return;
    assert.ok(dead.phase.notificationFailedAt !== null);
    assert.equal(notifier.calls.length, 1);
    assert.equal(notifier.calls[0]!.key, "dsh-orch:dead-letter:job-round-1:r1");
  } finally {
    await harness.cleanup();
  }
});
