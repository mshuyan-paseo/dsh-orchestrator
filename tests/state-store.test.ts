import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_PROBE_LEASE_TTL_MS,
  MAX_RETRY_AFTER_COOLDOWN_MS,
  MIN_RETRY_AFTER_COOLDOWN_MS,
  QUOTA_RESET_POLICY,
  QUOTA_RESET_POLICY_ID,
  RATE_LIMIT_BACKOFF_SCHEDULE_MS,
  StateStore,
  computeBurstCooldownMs,
  computeNextMonthlyResetAt,
  isProbeLeaseActive,
  sanitizeJob,
} from "../server/state-store.ts";
import { orchestratorSettingsSchema } from "../shared/settings.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dsh-state-test-"));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for state-store write window");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("isProbeLeaseActive expires a historical null lease from a deterministic baseline", () => {
  const entry = { probeInFlightJobId: "job-1", probeLeaseExpiresAt: null, trippedAt: 1_000, resetAt: 2_000 };
  assert.equal(isProbeLeaseActive(entry, 2_000 + DEFAULT_PROBE_LEASE_TTL_MS - 1), true);
  assert.equal(isProbeLeaseActive(entry, 2_000 + DEFAULT_PROBE_LEASE_TTL_MS), false);
  assert.equal(isProbeLeaseActive({ probeInFlightJobId: "job-1", probeLeaseExpiresAt: null }, 1), false);
  assert.equal(isProbeLeaseActive({ probeInFlightJobId: null, probeLeaseExpiresAt: null, trippedAt: 1 }, 1), false);
});

test("legacy flat state migrates into JobPhase and trims follow-up history", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const history = Array.from({ length: 8 }, (_, index) => ({
    round: index + 1,
    prompt: `feedback-${index + 1}`,
    createdAt: index,
  }));
  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        "legacy-1": {
          jobId: "legacy-1",
          title: "Legacy job",
          prompt: "original prompt",
          parentAgentId: "parent-1",
          childAgentId: "child-1",
          workspaceId: "ws-1",
          cwd: "C:/work",
          currentModelId: '["tp1","deepseek-v4.1-flash-1017"]',
          currentSupplier: "tp1",
          providerId: "dsh-managed",
          attempts: 2,
          status: "running",
          promptMessageId: "prompt-1",
          resumeAfterSeq: 7,
          createdAt: 10,
          updatedAt: 20,
          triedModelIds: ["m1"],
          triedSuppliers: ["tp1"],
          followupHistory: history,
        },
      },
    }),
    "utf8",
  );

  const store = new StateStore(filePath);
  const state = await store.load();
  const job = state.jobs["legacy-1"];
  assert.ok(job);
  assert.equal(job.phase.kind, "running");
  if (job.phase.kind === "running") {
    assert.equal(job.phase.runtime.childAgentId, "child-1");
    assert.equal(job.phase.runtime.supplier, "tp1");
    assert.equal(job.phase.afterSeq, 7);
  }
  assert.equal(job.followupHistory.length, 6);
  assert.equal(job.followupHistory[0]?.round, 1);
  assert.equal(job.followupHistory.at(-1)?.round, 8);
  assert.equal(job.followupCount, 8);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("sanitizeJob drops entries that cannot produce a valid phase", () => {
  assert.equal(sanitizeJob({ jobId: "x", parentAgentId: "p" }), null);
  assert.equal(
    sanitizeJob({ jobId: "x", parentAgentId: "p", phase: { kind: "running", runtime: null, activeAttempt: null } }),
    null,
  );
});

test("root corruption is quarantined and blocks all writes until reload", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  await writeFile(filePath, "{ not json", "utf8");

  const store = new StateStore(filePath, { retryDelaysMs: [0] });
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    await store.load();
  } finally {
    console.warn = originalWarn;
  }
  assert.match(store.loadBlockedError ?? "", /Refusing to overwrite corrupted state file/);
  assert.equal(store.isDegraded, true);
  await assert.rejects(() => store.save(), /Refusing to overwrite corrupted state file/);
  await assert.rejects(() => store.save(undefined, { allowRuntimeDegradedRetry: true }), /Refusing to overwrite/);

  const backups = (await readdir(dir)).filter((name) => name.includes(".corrupt-") && name.endsWith(".bak"));
  assert.equal(backups.length, 1);
  assert.match(await readFile(join(dir, backups[0]!), "utf8"), /not json/);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("three consecutive runtime write failures enter degraded mode", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const store = new StateStore(filePath, { retryDelaysMs: [0] });
  await store.load();
  // A directory at the target path makes every atomic rename fail deterministically.
  await mkdir(filePath);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await assert.rejects(() => store.save());
  }
  assert.equal(store.isDegraded, true);
  assert.match(store.runtimeWriteDegradedError ?? "", /degraded after 3/);
  await assert.rejects(() => store.save(), /degraded after 3/);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("concurrent saves are serialized and never drop another job's mutation", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const written: string[] = [];
  let releaseFirstWrite!: () => void;
  const firstWriteGate = new Promise<void>((resolve) => {
    releaseFirstWrite = resolve;
  });
  let holdingWrite = false;
  const store = new StateStore(filePath, {
    writeFile: async (path, data, encoding) => {
      written.push(data);
      if (!holdingWrite) {
        holdingWrite = true;
        await firstWriteGate;
      }
      await writeFile(path, data, encoding);
    },
  });
  await store.load();
  const now = Date.now();
  const base = {
    title: "job",
    prompt: "p",
    originalPrompt: "p",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent",
    workspaceId: null,
    cwd: dir,
    targetModel: "deepseek-v4.1-flash-1017",
    attempts: 1,
    triedModelIds: [],
    triedSuppliers: [],
    lastError: null,
    createdAt: now,
    updatedAt: now,
    phase: {
      kind: "running" as const,
      runtime: { childAgentId: "c", providerId: "p", modelId: "m", supplier: "s" },
      activeAttempt: {
        providerId: "p",
        modelId: "m",
        supplier: "s",
        promptMessageId: "pm",
        attempt: 1,
        breakerTripCount: 0,
        isProbe: false,
        startedAt: now,
      },
      resumeMessageId: null,
      afterSeq: null,
      priorTurnIds: [],
      pendingTimelineCheck: false,
      recheckAt: null,
    },
  };
  store.upsertJob({ ...base, jobId: "a" });
  // The first save has already cloned {a} and is blocked inside its atomic write.
  const firstSave = store.save();
  await waitUntil(() => holdingWrite);
  store.upsertJob({ ...base, jobId: "b" });
  const secondSave = store.save();
  releaseFirstWrite();
  await Promise.all([firstSave, secondSave]);

  assert.ok(written.length >= 2);
  assert.deepEqual(Object.keys((JSON.parse(written[0]!) as { jobs: Record<string, unknown> }).jobs), ["a"]);
  const reloaded = new StateStore(filePath);
  const state = await reloaded.load();
  assert.deepEqual(Object.keys(state.jobs).sort(), ["a", "b"]);
  store.dispose();
  reloaded.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("breaker mutation CAS never erases a concurrent trip", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  let releaseMutationWrite!: () => void;
  const mutationWriteGate = new Promise<void>((resolve) => {
    releaseMutationWrite = resolve;
  });
  let holdingMutationWrite = false;
  const store = new StateStore(filePath, {
    writeFile: async (path, data, encoding) => {
      if (!holdingMutationWrite) {
        holdingMutationWrite = true;
        await mutationWriteGate;
      }
      await writeFile(path, data, encoding);
    },
  });
  await store.load();
  const now = Date.now();
  const candidate = { modelId: "m", supplier: "s", modelName: "deepseek-v4.1-flash-1017" };
  store.recordFailure(candidate, "rate_limit_burst", "rate limited", now);
  assert.equal(store.current.breakers.m?.tripKind, "rate_limit");

  const mutation = store.saveBreakerMutation(
    (draft) => {
      const entry = draft.m;
      if (!entry) return;
      Object.assign(entry, {
        state: "closed",
        tripKind: null,
        trippedAt: null,
        resetAt: null,
        lastError: null,
        consecutiveBurstTrips: 0,
        probeInFlightJobId: null,
        probeLeaseExpiresAt: null,
      });
    },
    { allowRuntimeDegradedRetry: true },
  );
  // The clear draft is cloned and now blocked in the atomic write; trip concurrently.
  await waitUntil(() => holdingMutationWrite);
  store.recordFailure(candidate, "quota_exhausted", "concurrent quota exhausted", now + 1);
  releaseMutationWrite();
  await mutation;

  // Memory CAS must keep the concurrent quota trip rather than replaying the stale clear draft.
  assert.equal(store.current.breakers.m?.state, "open");
  assert.equal(store.current.breakers.m?.tripKind, "quota");
  await store.save();
  const reloaded = new StateStore(filePath);
  const state = await reloaded.load();
  assert.equal(state.breakers.m?.tripKind, "quota");
  assert.equal(state.breakers.m?.state, "open");
  store.dispose();
  reloaded.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("new-format canceling/terminal jobs without runtime are valid, not corruption", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const modelId = '["tp1","deepseek-v4.1-flash-1017"]';
  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        cancelling: {
          jobId: "cancelling",
          parentAgentId: "parent-1",
          cwd: "C:/work",
          triedModelIds: [modelId],
          phase: {
            kind: "canceling",
            childAgentId: null,
            runtime: null,
            pendingArchiveChildIds: [],
            recheckAt: 123,
          },
        },
        terminal: {
          jobId: "terminal",
          parentAgentId: "parent-1",
          cwd: "C:/work",
          triedModelIds: [modelId],
          targetModel: "explicit-target",
          phase: {
            kind: "terminal",
            status: "failed",
            runtime: null,
            finishedAt: 456,
            notification: null,
            notificationFailedAt: null,
            notificationError: null,
          },
        },
      },
    }),
    "utf8",
  );
  const store = new StateStore(filePath);
  const state = await store.load();
  assert.equal(store.loadBlockedError, null);
  assert.equal(state.jobs.cancelling?.phase.kind, "canceling");
  assert.equal(state.jobs.terminal?.phase.kind, "terminal");
  assert.equal(state.jobs.cancelling?.targetModel, "deepseek-v4.1-flash-1017");
  assert.equal(state.jobs.terminal?.targetModel, "explicit-target");
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("supplier_unavailable failure clears any stale probe lease", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const store = new StateStore(filePath);
  await store.load();
  const now = Date.now();
  const modelId = "m";
  store.current.breakers[modelId] = {
    modelId,
    supplier: "s",
    modelName: "deepseek-v4.1-flash-1017",
    state: "open",
    tripKind: "rate_limit",
    trippedAt: now - 1_000,
    resetAt: now + 60_000,
    lastError: "burst",
    tripCount: 1,
    consecutiveBurstTrips: 1,
    probeInFlightJobId: "job-1",
    probeLeaseExpiresAt: now + 60_000,
    lastSuccessAt: null,
  };

  store.recordFailure(
    { modelId, supplier: "s", modelName: "deepseek-v4.1-flash-1017" },
    "supplier_unavailable",
    "503 unavailable",
    now,
  );
  assert.equal(store.current.breakers[modelId]?.tripKind, "supplier_unavailable");
  assert.equal(store.current.breakers[modelId]?.probeInFlightJobId, null);
  assert.equal(store.current.breakers[modelId]?.probeLeaseExpiresAt, null);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("computeNextMonthlyResetAt targets next 1st-of-month 00:00:00 and quota_exhausted uses it", async () => {
  assert.equal(
    computeNextMonthlyResetAt(new Date(2026, 10, 29, 22, 30, 0, 0).getTime()),
    new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
  );
  assert.equal(
    computeNextMonthlyResetAt(new Date(2026, 11, 1, 0, 0, 0, 0).getTime()),
    new Date(2027, 0, 1, 0, 0, 0, 0).getTime(),
  );
  assert.equal(
    computeNextMonthlyResetAt(new Date(2026, 11, 31, 23, 59, 59, 999).getTime()),
    new Date(2027, 0, 1, 0, 0, 0, 0).getTime(),
  );
  assert.equal(
    computeNextMonthlyResetAt(new Date(2028, 1, 29, 12, 0, 0, 0).getTime()),
    new Date(2028, 2, 1, 0, 0, 0, 0).getTime(),
  );

  const dir = await tempDir();
  const store = new StateStore(join(dir, "state.json"));
  await store.load();
  const trippedAt = new Date(2026, 10, 29, 22, 30, 0, 0).getTime();
  const candidate = { modelId: "m-quota", supplier: "tp", modelName: "deepseek-v4.1-flash-1017" };
  const resetAt = store.recordFailure(candidate, "quota_exhausted", "quota exhausted", trippedAt);
  assert.equal(resetAt, computeNextMonthlyResetAt(trippedAt));
  assert.equal(store.current.breakers[candidate.modelId]?.resetAt, resetAt);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("orchestratorSettingsSchema ignores legacy resetHour setting cleanly", () => {
  const parsed = orchestratorSettingsSchema.parse({ resetHour: 8 });
  assert.equal(parsed.enabled, true);
  assert.equal("resetHour" in parsed, false);
});

test("rate_limit_burst backs off with cap and never escalates to monthly quota lock", async () => {
  assert.equal(computeBurstCooldownMs(1), RATE_LIMIT_BACKOFF_SCHEDULE_MS[0]);
  assert.equal(computeBurstCooldownMs(2), RATE_LIMIT_BACKOFF_SCHEDULE_MS[1]);
  assert.equal(computeBurstCooldownMs(3), RATE_LIMIT_BACKOFF_SCHEDULE_MS[2]);
  assert.equal(computeBurstCooldownMs(4), RATE_LIMIT_BACKOFF_SCHEDULE_MS[3]);
  assert.equal(computeBurstCooldownMs(8), RATE_LIMIT_BACKOFF_SCHEDULE_MS[3]);
  assert.equal(computeBurstCooldownMs(1, 5_000), MIN_RETRY_AFTER_COOLDOWN_MS);
  assert.equal(computeBurstCooldownMs(1, 90_000), 90_000);
  assert.equal(computeBurstCooldownMs(1, 999_999_999), MAX_RETRY_AFTER_COOLDOWN_MS);
  assert.equal(computeBurstCooldownMs(2, 40_000), RATE_LIMIT_BACKOFF_SCHEDULE_MS[1]);
  assert.equal(computeBurstCooldownMs(2, 600_000), 600_000);

  const dir = await tempDir();
  const store = new StateStore(join(dir, "state.json"));
  await store.load();
  const candidate = { modelId: "m-burst", supplier: "tp-burst", modelName: "deepseek-v4.1-flash-1017" };
  const baseNow = new Date(2026, 10, 15, 10, 0, 0, 0).getTime();

  for (let burst = 1; burst <= 5; burst += 1) {
    const t = baseNow + burst * 1_000;
    const expectedCooldown = computeBurstCooldownMs(burst);
    const resetAt = store.recordFailure(candidate, "rate_limit_burst", `429 burst #${burst}`, t);
    const entry = store.current.breakers[candidate.modelId];
    assert.ok(entry);
    assert.equal(entry.tripKind, "rate_limit");
    assert.equal(entry.consecutiveBurstTrips, burst);
    assert.equal(resetAt, t + expectedCooldown);
    assert.ok(resetAt <= t + MAX_RETRY_AFTER_COOLDOWN_MS);
    assert.ok(resetAt < computeNextMonthlyResetAt(t));
  }

  // Active hard quota lock must still dominate any later burst failure.
  const quotaNow = baseNow + 10_000;
  const quotaReset = store.recordFailure(candidate, "quota_exhausted", "402 quota exhausted", quotaNow);
  assert.equal(quotaReset, computeNextMonthlyResetAt(quotaNow));
  const afterBurst = store.recordFailure(candidate, "rate_limit_burst", "late 429", quotaNow + 1_000);
  assert.equal(afterBurst, quotaReset);
  assert.equal(store.current.breakers[candidate.modelId]?.tripKind, "quota");

  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("StateStore.load migrates legacy daily quota breakers once to monthly policy and leaves short cooldowns untouched", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const writes: string[] = [];
  const trippedAt = new Date(2026, 10, 29, 22, 0, 0, 0).getTime();
  const oldDailyReset = new Date(2026, 10, 30, 8, 0, 0, 0).getTime();
  const rateReset = trippedAt + 120_000;
  const unavailableReset = trippedAt + 120_000;

  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      breakers: {
        q1: {
          modelId: "q1", supplier: "s1", modelName: "deepseek-v4.1-flash-1017",
          state: "open", tripKind: "quota", trippedAt, resetAt: oldDailyReset, lastError: "quota",
          tripCount: 1, consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
        },
        r1: {
          modelId: "r1", supplier: "s2", modelName: "deepseek-v4.1-flash-1017",
          state: "open", tripKind: "rate_limit", trippedAt, resetAt: rateReset, lastError: "429",
          tripCount: 1, consecutiveBurstTrips: 1, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
        },
        u1: {
          modelId: "u1", supplier: "s3", modelName: "deepseek-v4.1-flash-1017",
          state: "open", tripKind: "supplier_unavailable", trippedAt, resetAt: unavailableReset, lastError: "503",
          tripCount: 1, consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
        },
      },
      jobs: {},
    }),
    "utf8",
  );

  const trackedWrite = async (path: string, data: string, encoding: "utf8") => {
    writes.push(data);
    await writeFile(path, data, encoding);
  };

  const firstStore = new StateStore(filePath, { writeFile: trackedWrite });
  const loaded = await firstStore.load();
  assert.equal(writes.length, 1);
  assert.equal(loaded.quotaResetPolicy, QUOTA_RESET_POLICY_ID);
  assert.equal(loaded.breakers.q1?.resetAt, QUOTA_RESET_POLICY.nextResetAt(trippedAt));
  assert.equal(loaded.breakers.r1?.resetAt, rateReset);
  assert.equal(loaded.breakers.u1?.resetAt, unavailableReset);

  const persisted = JSON.parse(await readFile(filePath, "utf8")) as { quotaResetPolicy?: string; breakers: Record<string, { resetAt: number }> };
  assert.equal(persisted.quotaResetPolicy, QUOTA_RESET_POLICY_ID);
  assert.equal(persisted.breakers.q1?.resetAt, QUOTA_RESET_POLICY.nextResetAt(trippedAt));
  firstStore.dispose();

  // Second load already matches policy, so it must not rewrite disk.
  const secondStore = new StateStore(filePath, { writeFile: trackedWrite });
  await secondStore.load();
  assert.equal(writes.length, 1);
  secondStore.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("old state missing targetModel/requestedThinkingOptionId deserializes cleanly with safe fallbacks", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const modelId = '["tp1","glm-5.3"]';
  const now = Date.now();
  const baseJob = (jobId: string, extra: Record<string, unknown> = {}) => ({
    jobId,
    parentAgentId: "parent-1",
    cwd: "C:/work",
    prompt: "p",
    originalPrompt: "p",
    followupHistory: [],
    followupCount: 0,
    attempts: 1,
    triedModelIds: [modelId],
    triedSuppliers: ["tp1"],
    lastError: null,
    createdAt: now,
    updatedAt: now,
    phase: {
      kind: "running",
      runtime: { childAgentId: "c", providerId: "dsh-managed", modelId, supplier: "tp1" },
      activeAttempt: { providerId: "dsh-managed", modelId, supplier: "tp1", promptMessageId: "pm", attempt: 1, breakerTripCount: 0, isProbe: false, startedAt: now },
      resumeMessageId: null,
      afterSeq: null,
      priorTurnIds: [],
      pendingTimelineCheck: false,
      recheckAt: null,
    },
    ...extra,
  });
  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      breakers: {},
      jobs: {
        "old-no-fields": baseJob("old-no-fields"),
        "old-valid-thinking": baseJob("old-valid-thinking", { targetModel: "glm-5.3", requestedThinkingOptionId: "high" }),
        "old-bad-thinking": baseJob("old-bad-thinking", { requestedThinkingOptionId: "bogus" }),
      },
    }),
    "utf8",
  );
  const store = new StateStore(filePath);
  const state = await store.load();
  assert.equal(store.loadBlockedError, null);
  assert.equal(store.isDegraded, false);

  const noFields = state.jobs["old-no-fields"];
  assert.ok(noFields);
  assert.equal(noFields.phase.kind, "running");
  // targetModel is derived from the runtime model for old records; thinking stays absent so the
  // engine falls back to the live settings default at runtime.
  assert.equal(noFields.targetModel, "glm-5.3");
  assert.equal(noFields.requestedThinkingOptionId, undefined);
  if (noFields.phase.kind === "running") assert.equal(noFields.phase.runtime.thinkingOptionId, undefined);

  assert.equal(state.jobs["old-valid-thinking"]?.targetModel, "glm-5.3");
  assert.equal(state.jobs["old-valid-thinking"]?.requestedThinkingOptionId, "high");
  // An unknown level is dropped rather than persisted, so it cannot drift to an invalid value.
  assert.equal(state.jobs["old-bad-thinking"]?.requestedThinkingOptionId, undefined);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("sanitizeJob leaves requestedThinkingOptionId absent for legacy flat records", () => {
  const now = Date.now();
  const legacy = sanitizeJob({
    jobId: "legacy-selection",
    parentAgentId: "parent-1",
    currentModelId: '["tp1","glm-5.3"]',
    currentSupplier: "tp1",
    childAgentId: "c",
    status: "running",
    attempts: 1,
    createdAt: now,
    updatedAt: now,
  });
  assert.ok(legacy);
  assert.equal(legacy.targetModel, "glm-5.3");
  assert.equal(legacy.requestedThinkingOptionId, undefined);
});

test("load drops individual invalid entries but keeps the valid rest without quarantine", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const now = Date.now();
  const modelId = '["tp1","deepseek-v4.1-flash-1017"]';
  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      breakers: {
        good: {
          modelId: "good", supplier: "s1", modelName: "deepseek-v4.1-flash-1017",
          state: "open", tripKind: "rate_limit", trippedAt: now - 1_000, resetAt: now + 60_000, lastError: "429",
          tripCount: 1, consecutiveBurstTrips: 1, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
        },
        // Structurally invalid: no modelId, so sanitizeBreakerEntry must drop it.
        bad: { supplier: "s2", state: "open" },
      },
      jobs: {
        good: {
          jobId: "good",
          parentAgentId: "parent-1",
          cwd: "C:/work",
          prompt: "p",
          originalPrompt: "p",
          followupHistory: [],
          followupCount: 0,
          attempts: 1,
          triedModelIds: [modelId],
          triedSuppliers: ["tp1"],
          lastError: null,
          createdAt: now,
          updatedAt: now,
          phase: {
            kind: "running",
            runtime: { childAgentId: "c", providerId: "dsh-managed", modelId, supplier: "tp1" },
            activeAttempt: { providerId: "dsh-managed", modelId, supplier: "tp1", promptMessageId: "pm", attempt: 1, breakerTripCount: 0, isProbe: false, startedAt: now },
            resumeMessageId: null,
            afterSeq: null,
            priorTurnIds: [],
            pendingTimelineCheck: false,
            recheckAt: null,
          },
        },
        // Structurally invalid: a running phase without runtime/activeAttempt cannot be normalized.
        bad: { jobId: "bad", parentAgentId: "parent-1", phase: { kind: "running", runtime: null, activeAttempt: null } },
      },
    }),
    "utf8",
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => { warnings.push(String(message)); };
  const store = new StateStore(filePath);
  try {
    const state = await store.load();
    assert.equal(store.loadBlockedError, null);
    assert.equal(store.isDegraded, false);
    assert.ok(state.breakers.good);
    assert.equal(state.breakers.bad, undefined);
    assert.ok(state.jobs.good);
    assert.equal(state.jobs.bad, undefined);
    assert.ok(warnings.some((warning) => /dropped 1 breaker\(s\)/.test(warning) && /and 1 job\(s\)/.test(warning)));

    // No quarantine happened: writes stay allowed and no corrupt backup is created.
    await store.save();
    const files = await readdir(dir);
    assert.equal(files.some((name) => name.includes(".corrupt-")), false);
  } finally {
    console.warn = originalWarn;
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resetAfterCorruption archives the corrupt file, clears degradation and writes a clean empty state", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  await writeFile(filePath, "{ not json", "utf8");
  const store = new StateStore(filePath, { retryDelaysMs: [0] });
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    await store.load();
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(store.isDegraded, true);
  await assert.rejects(() => store.save(), /Refusing to overwrite/);

  const reset = await store.resetAfterCorruption();
  assert.deepEqual(reset.breakers, {});
  assert.deepEqual(reset.jobs, {});
  assert.equal(store.isDegraded, false);
  assert.equal(store.loadBlockedError, null);
  assert.equal(store.runtimeWriteDegradedError, null);

  const files = await readdir(dir);
  const resetBackups = files.filter((name) => name.includes(".corrupt-reset-") && name.endsWith(".bak"));
  assert.equal(resetBackups.length, 1);
  assert.match(await readFile(join(dir, resetBackups[0]!), "utf8"), /not json/);
  const persisted = JSON.parse(await readFile(filePath, "utf8")) as { version: number; breakers: Record<string, unknown>; jobs: Record<string, unknown> };
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.breakers, {});
  assert.deepEqual(persisted.jobs, {});

  // The store accepts new mutations and persists them after the reset.
  store.recordFailure({ modelId: "m", supplier: "s", modelName: "deepseek-v4.1-flash-1017" }, "rate_limit_burst", "429", Date.now());
  await store.save();
  const reloaded = new StateStore(filePath);
  const state = await reloaded.load();
  assert.ok(state.breakers.m);
  reloaded.dispose();
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("resetAfterCorruption works without an existing file and archives a healthy store's data before resetting", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "state.json");
  const store = new StateStore(filePath);
  await store.load();

  // No file on disk: reset writes a clean empty state without creating a backup.
  const first = await store.resetAfterCorruption();
  assert.deepEqual(first.jobs, {});
  assert.equal((await readdir(dir)).some((name) => name.includes(".corrupt-reset-")), false);
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).version, 1);

  // Healthy store with data: the previous content is archived before the reset.
  store.recordFailure({ modelId: "m", supplier: "s", modelName: "deepseek-v4.1-flash-1017" }, "quota_exhausted", "quota", Date.now());
  await store.save();
  const second = await store.resetAfterCorruption();
  assert.deepEqual(second.breakers, {});
  assert.equal(store.isDegraded, false);
  const backups = (await readdir(dir)).filter((name) => name.includes(".corrupt-reset-") && name.endsWith(".bak"));
  assert.equal(backups.length, 1);
  assert.match(await readFile(join(dir, backups[0]!), "utf8"), /"m"/);
  store.dispose();
  await rm(dir, { recursive: true, force: true });
});