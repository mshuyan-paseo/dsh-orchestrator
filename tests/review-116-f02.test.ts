// 240-DO-r116 F-02（先红后绿）：引擎与状态层的全部错误出口（job.lastError / 父会话通知 /
// 用户通知 / 快照 / 熔断账本 / 重启加载）统一走共享凭据脱敏漏斗，sk-/Bearer/URL userinfo/
// 邮箱/路径零明文泄露。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginNotificationSendInput, PluginNotificationSendResult, PluginNotifications } from "@getpaseo/plugin/server";
import { DshOrchestrator } from "../server/engine.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";
import { StateStore, type JobPhase, type ManagedJob } from "../server/state-store.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { createEngineHarness, FakePaseo, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const DS_NEW = "deepseek-v4.1-flash-1214";
const SK_KEY = "sk-live-AUDITPROBE1234567890";
const BEARER_TOKEN = "eyJhbGciOiJIUzI1NiJ9.r116auditBearerPayload0123456789";
const URL_PASSWORD = "r116UrlPassw0rd";
const EMAIL = "owner.audit116@example.invalid";
const HOME_MARKER = "AuditR116Private";
const WIN_PATH = `C:\\Users\\${HOME_MARKER}\\secret-folder\\notes.txt`;
const RAW_CREDENTIALS = [
  `upstream echoed ${SK_KEY}`,
  `Authorization: Bearer ${BEARER_TOKEN}`,
  `via https://alice:${URL_PASSWORD}@proxy.invalid:8080/v1`,
  `contact ${EMAIL}`,
  `file ${WIN_PATH}`,
].join(" ");
const LEAK_TOKENS = [SK_KEY, BEARER_TOKEN, URL_PASSWORD, EMAIL, HOME_MARKER];

function assertNoLeak(text: string, label: string): void {
  for (const token of LEAK_TOKENS) {
    assert.equal(text.includes(token), false, `${label} leaked ${token}: ${text.slice(0, 600)}`);
  }
}

function entry(supplier: string, modelName: string, levels: readonly string[]): RawProviderModel {
  return { id: JSON.stringify([supplier, modelName]), label: modelName, metadata: { group: supplier }, thinkingOptions: levels.map((id) => ({ id })) };
}

function baseModels(): RawProviderModel[] {
  return [
    entry("tp1", DS_NEW, ["low", "high", "max"]),
    entry("tp2", DS_NEW, ["low", "high", "max"]),
  ];
}

const targetModelId = (supplier: string, modelName = DS_NEW): string => JSON.stringify([supplier, modelName]);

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

class FakeNotifier implements PluginNotifications {
  readonly calls: PluginNotificationSendInput[] = [];
  async send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult> {
    this.calls.push(input);
    return { status: "sent", notificationId: `n-${this.calls.length}` };
  }
}

async function dispatchRunning(harness: EngineHarness, title: string): Promise<{ jobId: string; child: FakeAgentState; job: ManagedJob }> {
  const dispatched = await harness.engine.dispatchJob({ title, prompt: "task" }, toolContext(harness.paseo), harness.settings);
  assert.equal(dispatched.status, "dispatched", JSON.stringify(dispatched));
  if (dispatched.status !== "dispatched") throw new Error("unreachable");
  const job = harness.store.getJob(dispatched.jobId)!;
  assert.equal(job.phase.kind, "running");
  const phase = job.phase as Extract<JobPhase, { kind: "running" }>;
  return { jobId: dispatched.jobId, child: harness.paseo.agents.get(phase.runtime.childAgentId)!, job };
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

test("240-DO-r116 F-02: non-quota runtime/timeline error with sk-/Bearer/URL userinfo/email/path is redacted in job.lastError, delivered parent notification, snapshot and persisted state", async () => {
  const harness = await createEngineHarness({ models: baseModels() });
  try {
    const { jobId, child } = await dispatchRunning(harness, "f02-runtime-error");
    const rawError = `upstream request failed and echoed ${RAW_CREDENTIALS}`;
    child.timeline = [
      { turnId: "f02-turn-1", seqEnd: 1, item: { type: "user_message", messageId: (harness.store.getJob(jobId)!.phase as Extract<JobPhase, { kind: "running" }>).activeAttempt.promptMessageId } },
      { turnId: "f02-turn-1", seqEnd: 2, item: { type: "error", message: rawError } },
    ];
    child.status = "idle";
    child.activeTurn = null;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "f02-turn-1", outcome: { kind: "completed" } as never },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "terminal", "raw timeline error must settle as terminal failure");
    assert.equal(final.phase.kind === "terminal" && final.phase.status, "failed");
    assert.ok(final.lastError && final.lastError.length > 0, "job.lastError must be recorded");
    assertNoLeak(final.lastError ?? "", "job.lastError");
    assert.ok(final.lastError!.includes("[REDACTED]"), `job.lastError must use the shared credential placeholder: ${final.lastError}`);
    assert.match(final.lastError!, /upstream request failed/);

    const parentSends = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.ok(parentSends.length > 0, "terminal failure must notify the parent agent");
    const sentText = parentSends.map((send) => send.text).join("\n");
    assert.match(sentText, /DSH 子任务执行失败/);
    assertNoLeak(sentText, "delivered parent notification");
    assert.ok(sentText.includes("[REDACTED]"), "parent notification must carry the redaction placeholder");

    const snapshot = await harness.engine.buildSnapshot(harness.api, harness.settings);
    const recent = snapshot.recentJobs.find((job) => job.jobId === jobId);
    assert.ok(recent, "recent job must be present in snapshot");
    assert.ok(recent!.lastError && recent!.lastError.length > 0);
    assertNoLeak(recent!.lastError ?? "", "snapshot.recentJobs.lastError");
    assertNoLeak(JSON.stringify(snapshot), "snapshot JSON");

    const rawState = await readFile(harness.store.filePath, "utf8");
    assertNoLeak(rawState, "persisted state.json");
    const persistedJob = JSON.parse(rawState).jobs[jobId] as ManagedJob;
    assertNoLeak(persistedJob.lastError ?? "", "persisted state.json job.lastError");
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116 F-02: quota/rate-limit breaker path redacts breaker.lastError, exhausted job.lastError, parent/user notifications, snapshot and reload", async () => {
  const notifier = new FakeNotifier();
  const harness = await createEngineHarness({ models: [entry("tp1", DS_NEW, ["low", "high", "max"])], userNotifications: notifier });
  let store2: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  try {
    const { jobId, child } = await dispatchRunning(harness, "f02-breaker-error");
    const rawError = `HTTP 429 rate limit exceeded: upstream echoed ${RAW_CREDENTIALS}`;
    child.timeline = [
      { turnId: "f02-turn-2", seqEnd: 1, item: { type: "user_message", messageId: (harness.store.getJob(jobId)!.phase as Extract<JobPhase, { kind: "running" }>).activeAttempt.promptMessageId } },
      { turnId: "f02-turn-2", seqEnd: 2, item: { type: "error", message: rawError } },
    ];
    child.status = "idle";
    child.activeTurn = null;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "f02-turn-2", outcome: { kind: "completed" } as never },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    const breaker = harness.store.current.breakers[targetModelId("tp1")];
    assert.ok(breaker, "tp1 breaker entry must exist");
    assert.equal(breaker!.state, "open");
    assert.equal(breaker!.tripKind, "rate_limit");
    assert.ok(breaker!.lastError && breaker!.lastError.length > 0);
    assertNoLeak(breaker!.lastError ?? "", "breaker.lastError");
    assert.ok(breaker!.lastError!.includes("[REDACTED]"), `breaker.lastError must use placeholder: ${breaker!.lastError}`);
    assert.match(breaker!.lastError!, /429|rate limit/);
    assert.ok(breaker!.lastError!.length <= 500, "breaker.lastError keeps the 500-char cap after redaction");

    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "terminal");
    if (final.phase.kind !== "terminal") return;
    assert.equal(final.phase.status, "all_exhausted", `single exhausted supplier must end all_exhausted, got ${final.phase.status}`);
    assert.ok(final.lastError && final.lastError.length > 0);
    assertNoLeak(final.lastError ?? "", "exhausted job.lastError");
    assert.ok(final.lastError!.includes("[REDACTED]"));
    assert.ok(final.lastError!.length <= 500, "job.lastError keeps the 500-char cap after redaction");

    const sentText = harness.paseo.sends.filter((send) => send.agentId === "parent-1").map((send) => send.text).join("\n");
    assert.ok(sentText.length > 0, "exhausted terminal must deliver the parent notification");
    assertNoLeak(sentText, "parent notification");
    assert.ok(sentText.includes("[REDACTED]"));

    assert.equal(notifier.calls.length, 1, "all-exhausted terminal pushes one official user notification");
    const userCall = notifier.calls[0]!;
    assertNoLeak(userCall.title, "user notification title");
    assertNoLeak(userCall.body, "user notification body");
    assert.ok(userCall.body.includes("[REDACTED]"), `user notification body must use placeholder: ${userCall.body}`);

    const snapshot = await harness.engine.buildSnapshot(harness.api, harness.settings);
    const tp1 = snapshot.suppliers.find((item) => item.supplier === "tp1");
    assert.ok(tp1, "tp1 supplier status must exist");
    assert.ok(tp1!.lastError && tp1!.lastError.length > 0);
    assertNoLeak(tp1!.lastError ?? "", "snapshot.suppliers.lastError");
    const recent = snapshot.recentJobs.find((job) => job.jobId === jobId);
    assert.ok(recent?.lastError);
    assertNoLeak(recent!.lastError ?? "", "snapshot.recentJobs.lastError");
    assertNoLeak(JSON.stringify(snapshot), "snapshot JSON");

    const rawState = await readFile(harness.store.filePath, "utf8");
    assertNoLeak(rawState, "persisted state.json");
    const persisted = JSON.parse(rawState) as { breakers: Record<string, { lastError: string | null }>; jobs: Record<string, ManagedJob> };
    assertNoLeak(persisted.breakers[targetModelId("tp1")]?.lastError ?? "", "persisted breaker.lastError");
    assertNoLeak(persisted.jobs[jobId]?.lastError ?? "", "persisted job.lastError");

    // Restart from the durable state: neither snapshot nor loaded records may resurrect credentials.
    await harness.store.flush();
    store2 = new StateStore(harness.store.filePath);
    await store2.load();
    assertNoLeak(JSON.stringify(store2.current), "reloaded state");
    engine2 = restartedEngine(harness, store2);
    const snapshot2 = await engine2.buildSnapshot(harness.api, harness.settings);
    assertNoLeak(JSON.stringify(snapshot2), "reloaded snapshot");
    assert.ok(snapshot2.suppliers.find((item) => item.supplier === "tp1")?.lastError);
    assert.ok(snapshot2.recentJobs.find((job) => job.jobId === jobId)?.lastError);
  } finally {
    if (engine2) await engine2.dispose();
    store2?.dispose();
    await harness.cleanup();
  }
});

test("240-DO-r116 F-02: legacy persisted plaintext errors are sanitized on load, re-saved clean, and redacted on snapshot and resumed notification", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r116-f02-legacy-"));
  const statePath = join(dir, "state.json");
  let store: StateStore | undefined;
  let engine: DshOrchestrator | undefined;
  try {
    const now = Date.now();
    const jobId = "job-legacy-f02";
    const modelId = targetModelId("tp1");
    const legacyJob = {
      jobId,
      title: "legacy-plaintext",
      prompt: "task",
      originalPrompt: "task",
      followupHistory: [],
      followupCount: 0,
      parentAgentId: "parent-1",
      workspaceId: null,
      cwd: process.cwd(),
      targetModel: DS_NEW,
      attempts: 1,
      triedModelIds: [modelId],
      triedSuppliers: ["tp1"],
      lastError: `legacy job error ${RAW_CREDENTIALS}`,
      createdAt: now,
      updatedAt: now,
      phase: {
        kind: "terminal",
        status: "failed",
        runtime: null,
        finishedAt: now,
        notification: {
          parentAgentId: "parent-1",
          sourceAgentId: "child-legacy",
          text: `[dsh-orchestrator] legacy pending notification ${RAW_CREDENTIALS}`,
          messageId: "legacy-message-1",
          attempts: 0,
          lastAttemptAt: null,
          lastError: `legacy notify error ${RAW_CREDENTIALS}`,
        },
        notificationFailedAt: null,
        notificationError: `legacy dead letter ${RAW_CREDENTIALS}`,
      },
    };
    const legacyState = {
      version: 1,
      breakers: {
        [modelId]: {
          modelId,
          supplier: "tp1",
          modelName: DS_NEW,
          state: "open",
          tripKind: "quota",
          trippedAt: now - 1_000,
          resetAt: now + 120_000,
          lastError: `legacy breaker error ${RAW_CREDENTIALS}`,
          tripCount: 1,
          consecutiveBurstTrips: 0,
          probeInFlightJobId: null,
          probeLeaseExpiresAt: null,
          lastSuccessAt: null,
        },
      },
      jobs: { [jobId]: legacyJob },
    };
    await writeFile(statePath, JSON.stringify(legacyState, null, 2), "utf8");

    store = new StateStore(statePath);
    await store.load();
    await store.flush();

    const loadedJob = store.getJob(jobId)!;
    assert.ok(loadedJob.lastError);
    assertNoLeak(loadedJob.lastError ?? "", "loaded job.lastError");
    assert.ok(loadedJob.lastError!.includes("[REDACTED]"));
    assert.equal(loadedJob.phase.kind, "terminal");
    if (loadedJob.phase.kind !== "terminal") return;
    assert.ok(loadedJob.phase.notification, "pending notification must survive load");
    assertNoLeak(loadedJob.phase.notification!.text, "loaded pending notification.text");
    assert.ok(loadedJob.phase.notification!.text.includes("[REDACTED]"));
    assertNoLeak(loadedJob.phase.notification!.lastError ?? "", "loaded pending notification.lastError");
    assertNoLeak(loadedJob.phase.notificationError ?? "", "loaded phase.notificationError");
    assert.ok((loadedJob.phase.notificationError ?? "").includes("[REDACTED]"));
    const loadedBreaker = store.current.breakers[modelId]!;
    assertNoLeak(loadedBreaker.lastError ?? "", "loaded breaker.lastError");
    assert.ok((loadedBreaker.lastError ?? "").includes("[REDACTED]"));

    const onDisk = await readFile(statePath, "utf8");
    assertNoLeak(onDisk, "re-saved state.json after load");

    const candidate = { modelId, supplier: "tp1", modelName: DS_NEW };
    const statuses = store.buildSupplierStatuses([candidate], now);
    assertNoLeak(statuses[0]!.lastError ?? "", "buildSupplierStatuses.lastError");
    const recent = store.listRecentJobs(10).find((job) => job.jobId === jobId)!;
    assertNoLeak(recent.lastError ?? "", "listRecentJobs.lastError");
    assertNoLeak(recent.notificationError ?? "", "listRecentJobs.notificationError");

    // A resumed engine must deliver the pending parent notification through the same sanitized copy.
    const paseo = new FakePaseo();
    paseo.addAgent({ id: "parent-1", status: "idle" });
    engine = new DshOrchestrator({
      store,
      catalog: new ModelCatalogCache(0),
      daemon: {} as never,
      now: () => Date.now(),
      rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
    });
    await engine.reconcile(paseo.asApi(), DEFAULT_SETTINGS, { force: true });
    const delivered = paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(delivered.length, 1, "legacy pending notification must be delivered once");
    assertNoLeak(delivered[0]!.text, "resumed parent notification");
    assert.ok(delivered[0]!.text.includes("[REDACTED]"));
    await engine.dispose();
    engine = undefined;
    store = undefined;
  } finally {
    if (engine) await engine.dispose();
    store?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("240-DO-r116 F-02: StateStore.recordFailure and display summaries run the shared credential funnel even for raw injected values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r116-f02-store-"));
  const store = new StateStore(join(dir, "state.json"));
  try {
    await store.load();
    const now = Date.now();
    const candidate = { modelId: targetModelId("tp1"), supplier: "tp1", modelName: DS_NEW };
    store.recordFailure(candidate, "quota_exhausted", `quota exhausted ${RAW_CREDENTIALS}`, now);
    const entry = store.current.breakers[candidate.modelId]!;
    assert.ok(entry.lastError);
    assertNoLeak(entry.lastError ?? "", "recordFailure breaker.lastError");
    assert.ok(entry.lastError!.includes("[REDACTED]"), "recordFailure must persist placeholders");
    assert.match(entry.lastError!, /quota exhausted/);
    assert.ok(entry.lastError!.length <= 500, "recordFailure cap 500 preserved");

    // Defense in depth: even values injected directly into memory (simulating legacy/raw state)
    // must be redacted again at every display/snapshot boundary.
    entry.lastError = `raw injected breaker ${RAW_CREDENTIALS}`;
    const status = store.buildSupplierStatuses([candidate], now).find((item) => item.modelId === candidate.modelId)!;
    assertNoLeak(status.lastError ?? "", "buildSupplierStatuses display funnel");
    assert.ok((status.lastError ?? "").includes("[REDACTED]"));

    const rawJob: ManagedJob = {
      jobId: "job-injected-f02",
      title: "injected",
      prompt: "task",
      originalPrompt: "task",
      followupHistory: [],
      followupCount: 0,
      parentAgentId: "parent-1",
      workspaceId: null,
      cwd: process.cwd(),
      targetModel: DS_NEW,
      attempts: 1,
      triedModelIds: [candidate.modelId],
      triedSuppliers: ["tp1"],
      lastError: `raw injected job ${RAW_CREDENTIALS}`,
      createdAt: now,
      updatedAt: now,
      phase: {
        kind: "terminal",
        status: "failed",
        runtime: null,
        finishedAt: now,
        notification: null,
        notificationFailedAt: now,
        notificationError: `raw injected notification error ${RAW_CREDENTIALS}`,
      },
    };
    store.upsertJob(rawJob);
    const recent = store.listRecentJobs(10).find((job) => job.jobId === rawJob.jobId)!;
    assertNoLeak(recent.lastError ?? "", "listRecentJobs display funnel lastError");
    assert.ok((recent.lastError ?? "").includes("[REDACTED]"));
    assertNoLeak(recent.notificationError ?? "", "listRecentJobs display funnel notificationError");
    assert.ok((recent.notificationError ?? "").includes("[REDACTED]"));
  } finally {
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
