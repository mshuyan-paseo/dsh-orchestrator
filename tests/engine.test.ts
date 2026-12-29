import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { PaseoApi } from "../server/paseo-types.ts";
import { buildChildPrompt, DshOrchestrator } from "../server/engine.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { ModelCatalogCache } from "../server/models.ts";
import { ACTIVE_JOB_WATCHDOG_MS, DEFAULT_PROBE_LEASE_TTL_MS, QUOTA_RESET_POLICY, StateStore, type ManagedJob } from "../server/state-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, DEFAULT_THINKING_OPTION } from "../shared/settings.ts";
import {
  FakeDaemon,
  FakePaseo,
  assistantTimeline,
  createEngineHarness,
  toolContext,
  waitFor,
  waitForJob,
  type EngineHarness,
  type FakeAgentState,
} from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const TARGET_MODEL = DEFAULT_TARGET_MODEL;

/** Composite DSH model id for the default target model on a given supplier. */
function targetModelId(supplier: string) {
  return JSON.stringify([supplier, TARGET_MODEL]);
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

/** Wraps a live API so only the parent notification send rejects with a stale-handle error. */
function parentSendFailingApi(paseo: FakePaseo, onAttempt: () => void): PaseoApi {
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
            onAttempt();
            throw new Error("stale handle closed by host");
          },
        };
      },
    },
  } as unknown as PaseoApi;
}

function makeTerminalJob(jobId: string, overrides: Partial<ManagedJob> = {}): ManagedJob {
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
    ...overrides,
  };
}

function modelEntry(supplier: string) {
  return {
    id: JSON.stringify([supplier, TARGET_MODEL]),
    label: TARGET_MODEL,
    metadata: { group: supplier },
  };
}

function thinkingModelEntry(supplier: string, modelName: string, thinkingOptionIds: readonly string[]) {
  return {
    id: JSON.stringify([supplier, modelName]),
    label: modelName,
    metadata: { group: supplier },
    thinkingOptions: thinkingOptionIds.map((id) => ({ id })),
  };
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

async function startUpstream(onRequest: () => void): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    request.resume();
    onRequest();
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/v1` };
}

test("dispatch uses workspace-root creation for the root and cwd creation for a verified subdirectory", async () => {
  const harness = await createEngineHarness();
  const root = await mkdtemp(join(tmpdir(), "dsh-ws-root-"));
  const sub = join(root, "packages", "child");
  await mkdir(sub, { recursive: true });
  try {
    harness.paseo.workspaceDirectories.set("ws-1", root);
    const rootResult = await harness.engine.dispatchJob(
      { title: "root", prompt: "do root" },
      toolContext(harness.paseo, { workspaceId: "ws-1", cwd: root }),
      harness.settings,
    );
    assert.equal(rootResult.status, "dispatched");
    assert.equal(harness.paseo.workspaceCreated.length, 1);
    assert.equal(harness.paseo.created.length, 0);

    const subResult = await harness.engine.dispatchJob(
      { title: "sub", prompt: "do sub", cwd: sub },
      toolContext(harness.paseo, { workspaceId: "ws-1", cwd: root }),
      harness.settings,
    );
    assert.equal(subResult.status, "dispatched");
    assert.equal(harness.paseo.workspaceCreated.length, 1);
    assert.equal(harness.paseo.created.length, 1);
    assert.equal(harness.paseo.created[0]?.cwd, sub);

    // 根目录派发：传给子代理的 prompt 原文一字不改，不含目标工作目录提示
    assert.equal(harness.paseo.workspaceCreated[0]?.prompt, "do root");
    assert.equal(String(harness.paseo.workspaceCreated[0]?.prompt).includes("[目标工作目录提示]"), false);
    // 子目录派发：prompt 开头注入提示且包含子目录绝对路径，原任务正文保留在末尾
    const subPrompt = String(harness.paseo.created[0]?.prompt);
    assert.ok(subPrompt.startsWith("[目标工作目录提示]"));
    assert.ok(subPrompt.includes(sub));
    assert.ok(subPrompt.endsWith("do sub"));
  } finally {
    await harness.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("buildChildPrompt injects the target-directory hint once and is idempotent", async () => {
  const cwd = join(tmpdir(), "dsh-child-cwd", "packages", "child");
  const base = { cwd, workspaceId: "ws-1", useWorkspace: false };
  const injected = buildChildPrompt({ ...base, prompt: "do work" });
  assert.ok(injected.startsWith("[目标工作目录提示]"));
  assert.ok(injected.includes(cwd));
  assert.ok(injected.endsWith("do work"));
  // 幂等：prompt 已含提示前缀时不重复拼接
  assert.equal(buildChildPrompt({ ...base, prompt: injected }), injected);
  // 工作区根目录派发 / 无 workspaceId / 空 cwd：原文一字不改
  assert.equal(buildChildPrompt({ prompt: "do work", cwd, workspaceId: "ws-1", useWorkspace: true }), "do work");
  assert.equal(buildChildPrompt({ prompt: "do work", cwd, workspaceId: null, useWorkspace: false }), "do work");
  assert.equal(buildChildPrompt({ prompt: "do work", cwd: "   ", workspaceId: "ws-1", useWorkspace: false }), "do work");
  // 正文中间提及提示关键词但不是以它开头时，仍正常注入前缀
  const midMention = '请检查用户输入：\n"说明你是否看到了 [目标工作目录提示]"\n然后继续任务';
  const midInjected = buildChildPrompt({ ...base, prompt: midMention });
  assert.ok(midInjected.startsWith("[目标工作目录提示]"));
  assert.ok(midInjected.includes(midMention));
  assert.equal(buildChildPrompt({ ...base, prompt: midInjected }), midInjected);
});

test("dispatch rejects recursion, cross-workspace requests and out-of-root cwd", async () => {
  const harness = await createEngineHarness();
  const root = await mkdtemp(join(tmpdir(), "dsh-ws-safe-"));
  const outside = await mkdtemp(join(tmpdir(), "dsh-ws-outside-"));
  try {
    harness.paseo.workspaceDirectories.set("ws-1", root);
    assert.equal(
      (await harness.engine.dispatchJob({ title: "r", prompt: "p" }, toolContext(harness.paseo, { parentAgentId: "ancestor" }), harness.settings)).status,
      "rejected",
    );
    assert.equal(
      (
        await harness.engine.dispatchJob(
          { title: "r", prompt: "p", workspaceId: "ws-2" },
          toolContext(harness.paseo, { workspaceId: "ws-1", cwd: root }),
          harness.settings,
        )
      ).status,
      "rejected",
    );
    assert.equal(
      (
        await harness.engine.dispatchJob(
          { title: "r", prompt: "p", cwd: outside },
          toolContext(harness.paseo, { workspaceId: "ws-1", cwd: root }),
          harness.settings,
        )
      ).status,
      "rejected",
    );
    assert.equal(harness.paseo.created.length, 0);
  } finally {
    await harness.cleanup();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a 429 turn failure trips the source, switches model in place and retries the next supplier", async () => {
  const harness = await createEngineHarness();
  try {
    const result = await harness.engine.dispatchJob(
      { title: "failover", prompt: "original task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;

    await harness.engine.handleTurnAfter(
      {
        agent: hookAgent(child),
        turnId: "turn-2",
        outcome: { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } },
      },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    const updated = harness.store.getJob(result.jobId)!;
    assert.equal(updated.phase.kind, "running");
    if (updated.phase.kind === "running") {
      assert.equal(updated.phase.runtime.supplier, "tp2");
      assert.equal(updated.phase.runtime.modelId, targetModelId("tp2"));
      assert.match(updated.phase.resumeMessageId ?? "", /^dsh-orch:resume:/);
    }
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, targetModelId("tp2"));
    assert.ok(harness.paseo.sends.some((send) => send.agentId === childId && /备用供应商/.test(send.text)));
  } finally {
    await harness.cleanup();
  }
});

test("half-open probes are claimed once, report probe_in_flight, and can be reclaimed after lease expiry", async () => {
  const now = Date.now();
  const modelId = targetModelId("tp1");
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp1", TARGET_MODEL, ["off", "low", "high", "xhigh"])],
  });
  try {
    harness.store.current.breakers[modelId] = {
      modelId,
      supplier: "tp1",
      modelName: TARGET_MODEL,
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

    const first = await harness.engine.dispatchJob({ title: "probe", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(first.status, "dispatched");
    assert.equal(first.status === "dispatched" ? first.isProbe : false, true);

    const second = await harness.engine.dispatchJob({ title: "probe", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(second.status, "probe_in_flight");

    harness.store.current.breakers[modelId]!.probeLeaseExpiresAt = Date.now() - 1;
    const third = await harness.engine.dispatchJob({ title: "probe", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(third.status, "dispatched");
    assert.equal(third.status === "dispatched" ? third.isProbe : false, true);
  } finally {
    await harness.cleanup();
  }
});

test("six in-flight jobs are allowed per parent and the seventh is rate limited", async () => {
  let releaseSpawn!: () => void;
  const spawnGate = new Promise<void>((resolve) => {
    releaseSpawn = resolve;
  });
  const harness = await createEngineHarness({ spawnGate });
  try {
    const calls = Array.from({ length: 7 }, (_, index) =>
      harness.engine.dispatchJob(
        { title: `job-${index}`, prompt: `prompt-${index}` },
        toolContext(harness.paseo),
        harness.settings,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseSpawn();
    const results = await Promise.all(calls);
    assert.equal(results.filter((result) => result.status === "dispatched").length, 6);
    assert.equal(results.filter((result) => result.status === "rate_limited").length, 1);
    assert.equal(harness.store.listJobs().filter((job) => job.phase.kind === "running").length, 6);
  } finally {
    await harness.cleanup();
  }
});

test("terminal write-ahead failure rolls the job back and a later reconcile completes it", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "write-ahead", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "final answer");
    const modelId = job.phase.kind === "running" ? job.phase.activeAttempt.modelId : "";
    harness.store.current.breakers[modelId] = {
      modelId,
      supplier: "tp1",
      modelName: DEFAULT_TARGET_MODEL,
      state: "open",
      tripKind: "rate_limit",
      trippedAt: Date.now() - 1_000,
      resetAt: Date.now() + 120_000,
      lastError: "burst",
      tripCount: 0,
      consecutiveBurstTrips: 1,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };

    const originalSave = harness.store.save.bind(harness.store);
    let failTerminalOnce = true;
    (harness.store as unknown as { save: typeof harness.store.save }).save = async (...args) => {
      const current = harness.store.getJob(jobId);
      if (failTerminalOnce && current?.phase.kind === "terminal") {
        failTerminalOnce = false;
        throw new Error("disk full");
      }
      return originalSave(...args);
    };

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const rolledBack = harness.store.getJob(jobId)!;
    assert.equal(rolledBack.phase.kind, "running");
    if (rolledBack.phase.kind === "running") {
      assert.equal(rolledBack.phase.pendingTimelineCheck, true);
      assert.ok((rolledBack.phase.recheckAt ?? 0) > Date.now() - 1_000);
    }
    // recordSuccess closed the breaker before the failed save; CAS must restore the pre-save open entry.
    assert.equal(harness.store.current.breakers[modelId]?.state, "open");
    assert.equal(harness.store.current.breakers[modelId]?.tripKind, "rate_limit");

    (harness.store as unknown as { save: typeof harness.store.save }).save = originalSave;
    child.status = "idle";
    child.activeTurn = null;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const completed = harness.store.getJob(jobId)!;
    assert.equal(completed.phase.kind, "terminal");
    if (completed.phase.kind === "terminal") assert.equal(completed.phase.status, "completed");
  } finally {
    await harness.cleanup();
  }
});

test("clearBreaker and dispatch stay stable under Promise.all", async () => {
  const harness = await createEngineHarness();
  try {
    const [snapshot, dispatched] = await Promise.all([
      harness.engine.clearBreaker(harness.api, harness.settings),
      harness.engine.dispatchJob({ title: "concurrent", prompt: "p" }, toolContext(harness.paseo), harness.settings),
    ]);
    assert.equal(snapshot.targetModel, DEFAULT_TARGET_MODEL);
    assert.equal(dispatched.status, "dispatched");
    assert.equal(harness.store.listJobs().length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("clearBreaker rejects when breaker persistence fails instead of swallowing the error", async () => {
  const harness = await createEngineHarness();
  const originalSave = harness.store.saveBreakerMutation.bind(harness.store);
  try {
    harness.store.saveBreakerMutation = async () => {
      throw new Error("breaker persist failed");
    };
    await assert.rejects(
      harness.engine.clearBreaker(harness.api, harness.settings),
      /breaker persist failed/,
    );
  } finally {
    harness.store.saveBreakerMutation = originalSave;
    await harness.cleanup();
  }
});

test("R200-A3 clearBreaker supplierId only clears matching supplier; other suppliers and intersection stay untouched", async () => {
  const harness = await createEngineHarness();
  try {
    const makeOpen = (modelId: string, supplier: string, modelName: string) => ({
      modelId, supplier, modelName, state: "open" as const, tripKind: "rate_limit" as const, trippedAt: 100, resetAt: 200, lastError: "quota", tripCount: 1,
      consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
    });
    Object.assign(harness.store.current.breakers, {
      "tp-model": makeOpen("tp-model", "tokenplan", "DS"),
      "tp-model-2": makeOpen("tp-model-2", " TokenPlan ", "DS2"),
      "other-model": makeOpen("other-model", "deepseek", "DS"),
    });
    // supplier only: canonical match clears both tokenplan entries, other supplier stays open.
    await harness.engine.clearBreaker(harness.api, harness.settings, undefined, undefined, "tokenplan");
    assert.equal(harness.store.current.breakers["tp-model"].state, "closed");
    assert.equal(harness.store.current.breakers["tp-model-2"].state, "closed");
    assert.equal(harness.store.current.breakers["other-model"].state, "open");
    assert.equal(harness.store.current.breakers["other-model"].tripKind, "rate_limit");
    // intersection: tokenplan + a deepseek modelId clears nothing.
    Object.assign(harness.store.current.breakers["tp-model"], makeOpen("tp-model", "tokenplan", "DS"));
    await harness.engine.clearBreaker(harness.api, harness.settings, "other-model", undefined, "tokenplan");
    assert.equal(harness.store.current.breakers["other-model"].state, "open");
    assert.equal(harness.store.current.breakers["tp-model"].state, "open");
    // both matching modelId and supplier clears only that key.
    await harness.engine.clearBreaker(harness.api, harness.settings, "tp-model", undefined, "tokenplan");
    assert.equal(harness.store.current.breakers["tp-model"].state, "closed");
    assert.equal(harness.store.current.breakers["other-model"].state, "open");
    assert.deepEqual((await import("../shared/contracts.ts")).getCapabilities.output.parse({ clearBreakerBySupplier: true }), { clearBreakerBySupplier: true });
  } finally {
    await harness.cleanup();
  }
});

test("completion delivers one idempotent notification and followup reuses the same child", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "notify", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "finished");

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const completed = harness.store.getJob(jobId)!;
    assert.equal(completed.phase.kind, "terminal");
    const notification = harness.paseo.sends.find((send) => send.agentId === "parent-1");
    assert.ok(notification);
    assert.match(String(notification?.options?.messageId), new RegExp(`^dsh-orch:terminal:${jobId}:r0:completed$`));

    child.status = "idle";
    child.activeTurn = null;
    const followup = await harness.engine.followupJob({ jobId, prompt: "please fix the remaining issue" }, toolContext(harness.paseo), harness.settings);
    assert.equal(followup.status, "dispatched");
    assert.equal(followup.status === "dispatched" ? followup.followupCount : 0, 1);
    assert.equal(followup.status === "dispatched" ? followup.reusedChild : false, true);
    assert.equal(harness.store.getJob(jobId)?.followupCount, 1);
    assert.ok(harness.paseo.sends.some((send) => send.agentId === childId && /验收返工/.test(send.text)));
  } finally {
    await harness.cleanup();
  }
});

test("a late turn event from the replaced child cannot settle the new child", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "late", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    assert.equal(job.phase.kind, "running");
    const oldChild = harness.paseo.addAgent({
      id: "old-child",
      status: "idle",
      metadata: { "dsh-orchestrator.jobId": dispatched.jobId },
    });

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(oldChild), turnId: "late-turn", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const current = harness.store.getJob(dispatched.jobId)!;
    assert.equal(current.phase.kind, "running");
    assert.equal(harness.daemon.switched.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("an early turn event during spawn is re-checked after binding and can complete the job", async () => {
  let releaseSpawn!: () => void;
  const spawnGate = new Promise<void>((resolve) => {
    releaseSpawn = resolve;
  });
  const harness = await createEngineHarness({ spawnGate });
  try {
    const dispatchPromise = harness.engine.dispatchJob({ title: "early", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    let jobId = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = harness.store.listJobs().find((job) => job.phase.kind === "spawning");
      if (candidate) {
        jobId = candidate.jobId;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(jobId);

    const earlyAgent = harness.paseo.addAgent({
      id: "early-child",
      status: "idle",
      metadata: { "dsh-orchestrator.jobId": jobId },
    });
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(earlyAgent), turnId: "early-turn", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    releaseSpawn();
    const dispatched = await dispatchPromise;
    assert.equal(dispatched.status, "dispatched");
    const bound = harness.store.getJob(jobId)!;
    assert.equal(bound.phase.kind, "running");
    if (bound.phase.kind === "running") {
      assert.equal(bound.phase.pendingTimelineCheck, true);
      assert.ok((bound.phase.recheckAt ?? 0) > Date.now());
    }

    const child = harness.paseo.agents.get(dispatched.status === "dispatched" ? dispatched.agentId : "")!;
    child.status = "idle";
    child.activeTurn = null;
    child.timeline = assistantTimeline(bound.phase.kind === "running" ? bound.phase.activeAttempt.promptMessageId : "", "early recovered");
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "completed");
  } finally {
    releaseSpawn();
    await harness.cleanup();
  }
});

test("buildSnapshot nextResetAt scopes to targetModel open breakers and ignores expired or unrelated models", async () => {
  const harness = await createEngineHarness();
  try {
    const now = Date.now();
    const rateModelId = targetModelId("tp1");
    const quotaModelId = targetModelId("tp2");
    const expiredModelId = targetModelId("tp3");
    // 派单 141 后 deepseek-chat 属于 DeepSeek 族会参与自动选型；这里要测的是无关模型，改用非 DeepSeek。
    const otherModelId = '["tp4","other-model"]';

    harness.paseo.models = [
      { id: rateModelId, label: TARGET_MODEL, metadata: { group: "tp1" } },
      { id: quotaModelId, label: TARGET_MODEL, metadata: { group: "tp2" } },
      { id: expiredModelId, label: TARGET_MODEL, metadata: { group: "tp3" } },
      { id: otherModelId, label: "other-model", metadata: { group: "tp4" } },
    ];

    const rateReset = now + 120_000;
    const quotaReset = QUOTA_RESET_POLICY.nextResetAt(now);
    const otherEarlierReset = now + 30_000;
    const baseEntry = {
      state: "open" as const,
      trippedAt: now - 10_000,
      lastError: "err",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };

    harness.store.current.breakers[otherModelId] = {
      ...baseEntry, modelId: otherModelId, supplier: "tp4", modelName: "other-model",
      tripKind: "quota", resetAt: otherEarlierReset,
    };
    harness.store.current.breakers[expiredModelId] = {
      ...baseEntry, modelId: expiredModelId, supplier: "tp3", modelName: TARGET_MODEL,
      tripKind: "rate_limit", resetAt: now - 1_000,
    };
    harness.store.current.breakers[rateModelId] = {
      ...baseEntry, modelId: rateModelId, supplier: "tp1", modelName: TARGET_MODEL,
      tripKind: "rate_limit", resetAt: rateReset, consecutiveBurstTrips: 1,
    };
    harness.store.current.breakers[quotaModelId] = {
      ...baseEntry, modelId: quotaModelId, supplier: "tp2", modelName: TARGET_MODEL,
      tripKind: "quota", resetAt: quotaReset,
    };

    // Returns earliest open targetModel resetAt (rate_limit), ignoring otherModelId and expired half-open entry.
    const snap1 = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap1.nextResetAt, rateReset);

    // Clearing the short rate_limit exposes the active quota breaker's monthly resetAt.
    delete harness.store.current.breakers[rateModelId];
    const snap2 = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap2.nextResetAt, quotaReset);

    // Clearing all targetModel open breakers falls back to QUOTA_RESET_POLICY.nextResetAt(now).
    delete harness.store.current.breakers[quotaModelId];
    const beforeFallback = Date.now();
    const snap3 = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap3.nextResetAt, QUOTA_RESET_POLICY.nextResetAt(beforeFallback));
  } finally {
    await harness.cleanup();
  }
});

test("followup is rate limited at six in-flight jobs and never pollutes the original job on exhaustion", async () => {
  const harness = await createEngineHarness();
  try {
    for (let index = 0; index < 6; index += 1) {
      const result = await harness.engine.dispatchJob({ title: `inflight-${index}`, prompt: "p" }, toolContext(harness.paseo), harness.settings);
      assert.equal(result.status, "dispatched");
    }
    const terminal = makeTerminalJob("terminal-followup");
    harness.store.upsertJob(terminal);
    await harness.store.save();
    const limited = await harness.engine.followupJob({ jobId: terminal.jobId, prompt: "fix" }, toolContext(harness.paseo), harness.settings);
    assert.equal(limited.status, "rate_limited");
  } finally {
    await harness.cleanup();
  }

  const exhaustedHarness = await createEngineHarness();
  try {
    const terminal = makeTerminalJob("exhausted-followup");
    exhaustedHarness.store.upsertJob(terminal);
    const now = Date.now();
    for (const modelId of [targetModelId("tp1"), targetModelId("tp2")]) {
      exhaustedHarness.store.current.breakers[modelId] = {
        modelId,
        supplier: modelId.includes("tp2") ? "tp2" : "tp1",
        modelName: TARGET_MODEL,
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
    }
    await exhaustedHarness.store.save();
    const exhausted = await exhaustedHarness.engine.followupJob({ jobId: terminal.jobId, prompt: "fix" }, toolContext(exhaustedHarness.paseo), exhaustedHarness.settings);
    assert.equal(exhausted.status, "all_exhausted");
    const unchanged = exhaustedHarness.store.getJob(terminal.jobId)!;
    assert.equal(unchanged.followupCount, 0);
    assert.equal(unchanged.prompt, "original prompt");
    assert.deepEqual(unchanged.followupHistory, []);
  } finally {
    await exhaustedHarness.cleanup();
  }
});

test("followup failure rolls back the original prompt/counter", async () => {
  const harness = await createEngineHarness();
  try {
    const terminal = makeTerminalJob("failed-followup");
    harness.store.upsertJob(terminal);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-terminal", status: "idle", archivedAt: new Date().toISOString() });
    harness.paseo.spawnError = new Error("definite spawn rejection");

    await assert.rejects(
      () => harness.engine.followupJob({ jobId: terminal.jobId, prompt: "fix this" }, toolContext(harness.paseo), harness.settings),
      /definite spawn rejection/,
    );
    const unchanged = harness.store.getJob(terminal.jobId)!;
    assert.equal(unchanged.followupCount, 0);
    assert.equal(unchanged.prompt, "original prompt");
    assert.deepEqual(unchanged.followupHistory, []);
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("recheckAt silences recovery and full reconcile delivers each notification once", async () => {
  const harness = await createEngineHarness();
  try {
    const running = makeTerminalJob("recheck-job");
    running.phase = {
      kind: "running",
      runtime: { childAgentId: "child-recheck", providerId: "dsh-managed", modelId: targetModelId("tp1"), supplier: "tp1" },
      activeAttempt: { providerId: "dsh-managed", modelId: targetModelId("tp1"), supplier: "tp1", promptMessageId: "pm", attempt: 1, breakerTripCount: 0, isProbe: false, startedAt: Date.now() },
      resumeMessageId: null,
      afterSeq: null,
      priorTurnIds: [],
      pendingTimelineCheck: true,
      recheckAt: Date.now() + 10_000,
    };
    running.updatedAt = Date.now();
    harness.store.upsertJob(running);
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }), "");

    const notifyJob = makeTerminalJob("notify-once");
    notifyJob.phase = {
      kind: "terminal",
      status: "completed",
      runtime: notifyJob.phase.kind === "terminal" ? notifyJob.phase.runtime : null,
      finishedAt: Date.now(),
      notification: {
        parentAgentId: "parent-1",
        sourceAgentId: "child-terminal",
        text: "notify once",
        messageId: "msg-once",
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
      },
      notificationFailedAt: null,
      notificationError: null,
    };
    harness.store.upsertJob(notifyJob);
    await harness.store.save();

    await harness.engine.reconcile(harness.api, harness.settings, { force: true });
    const first = harness.paseo.sends.filter((send) => send.options?.messageId === "msg-once").length;
    assert.equal(first, 1);
    await harness.engine.reconcile(harness.api, harness.settings, { force: true });
    const second = harness.paseo.sends.filter((send) => send.options?.messageId === "msg-once").length;
    assert.equal(second, 1);
  } finally {
    await harness.cleanup();
  }
});

test("real LocalUpstreamProxy routes the post-failover request to the second supplier", async () => {
  let tp1Hits = 0;
  let tp2Hits = 0;
  const tp1 = await startUpstream(() => {
    tp1Hits += 1;
  });
  const tp2 = await startUpstream(() => {
    tp2Hits += 1;
  });
  const proxy = new LocalUpstreamProxy();
  const harness = await createEngineHarness();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok", "session-1", new Map([
      ["tp1", tp1.url],
      ["tp2", tp2.url],
    ]));

    // The real managed provider is constructed against the same real proxy.
    const provider = createManagedDshProvider({
      proxy,
      patchDir: join(harness.dir, "patches"),
      createBaseProvider: (() => ({ id: "dsh-managed", label: "x", description: "x", command: [] })) as never,
    });
    assert.equal(provider.id, "dsh-managed");

    harness.daemon.onSwitch = async (modelId) => {
      const supplier = modelId.includes("tp2") ? "tp2" : "tp1";
      const response = await fetch(`${baseUrl}/s/tok/${supplier}/chat/completions`, { method: "POST", body: "{}" });
      await response.text();
    };

    const dispatched = await harness.engine.dispatchJob({ title: "cross", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-x", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    assert.equal(tp1Hits, 0);
    assert.equal(tp2Hits, 1);
  } finally {
    await harness.cleanup();
    await proxy.close();
    await new Promise<void>((resolve) => tp1.server.close(() => resolve()));
    await new Promise<void>((resolve) => tp2.server.close(() => resolve()));
  }
});

test("buildSnapshot and failover fall back to LKG cache when forceRefresh times out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-catalog-timeout-"));
  const store = new StateStore(join(dir, "state.json"));
  await store.load();
  const paseo = new FakePaseo();
  paseo.addAgent({ id: "parent-1", status: "idle" });
  paseo.models = [modelEntry("tp1"), modelEntry("tp2")];
  const daemon = new FakeDaemon();
  const catalog = new ModelCatalogCache(0);
  const originalGetModels = catalog.getModels.bind(catalog);
  catalog.getModels = async (api, options) => {
    if (options?.forceRefresh) {
      throw Object.assign(new Error("模型目录查询超时（25000ms）"), { name: "TimeoutError", code: "ETIMEDOUT" });
    }
    return originalGetModels(api, options);
  };

  const engine = new DshOrchestrator({ store, catalog, daemon: daemon as never });
  try {
    const api = paseo.asApi();
    const dispatched = await engine.dispatchJob({ title: "lkg", prompt: "task" }, toolContext(paseo), DEFAULT_SETTINGS);
    assert.equal(dispatched.status, "dispatched");

    const snapshot = await engine.buildSnapshot(api, DEFAULT_SETTINGS, { refreshModels: true, cwd: process.cwd() });
    assert.equal(snapshot.suppliers.length, 2);
    assert.match(snapshot.discoveryError ?? "", /超时/);

    const job = store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = paseo.agents.get(childId)!;
    await engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-lkg", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      DEFAULT_SETTINGS,
    );

    const switched = store.getJob(dispatched.jobId)!;
    assert.equal(switched.phase.kind, "running");
    if (switched.phase.kind === "running") {
      assert.equal(switched.phase.runtime.supplier, "tp2");
    }
  } finally {
    await engine.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-persistent closed child converges immediately and future recheckAt resists watchdog", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "non-persist", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;

    // Even past the 3m watchdog, an active future recheckAt must hold off signature spin and own nextWakeAt.
    if (job.phase.kind === "running") {
      job.phase.recheckAt = currentNow + 30_000;
      job.updatedAt = currentNow - 5 * 60_000;
    }
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true, nowMs: currentNow }), "");
    assert.equal(harness.engine.nextWakeAt({ allowFailover: true, nowMs: currentNow }), currentNow + 30_000);

    child.status = "closed";
    child.activeTurn = null;
    child.updatedAt = new Date(currentNow - 40_000).toISOString();
    child.lastError = "";
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        handle.timeline.refetch = async () => {
          throw new Error("Provider does not support session.persistence");
        };
      }
      return handle;
    };

    currentNow += 31_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const settled = harness.store.getJob(dispatched.jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "failed");
      assert.match(settled.lastError ?? "", /session\.persistence/);
    }
    assert.ok(harness.paseo.sends.some((s) => s.agentId === "parent-1" && /历史不可恢复/.test(s.text)));
  } finally {
    await harness.cleanup();
  }
});

test("closed child with temporary unreadable timeline converges after two minutes", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "unreadable-cap", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "closed";
    child.activeTurn = null;
    child.updatedAt = new Date(currentNow).toISOString();
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        handle.timeline.refetch = async () => {
          throw new Error("transient transport glitch");
        };
      }
      return handle;
    };

    currentNow += 130_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const settled = harness.store.getJob(dispatched.jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "failed");
      assert.match(settled.lastError ?? "", /连续不可读超过 2 分钟/);
    }
  } finally {
    await harness.cleanup();
  }
});

test("half-open probe lease stays held across in-place send rejection into replacement and releases on cancel", async () => {
  const now = 1_795_844_000_000;
  const modelId = targetModelId("tp1");
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp1", TARGET_MODEL, ["off", "low", "high", "xhigh"])],
    now: () => now,
  });
  try {
    harness.store.current.breakers[modelId] = {
      modelId, supplier: "tp1", modelName: TARGET_MODEL, state: "open",
      tripKind: "quota", trippedAt: now - 10_000, resetAt: now - 1, lastError: "quota",
      tripCount: 1, consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
    };

    const seed = makeTerminalJob("probe-followup-job");
    harness.store.upsertJob(seed);
    harness.paseo.addAgent({ id: "child-terminal", status: "idle" });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "child-terminal") {
        handle.send = async () => { throw new Error("agent rejected message"); };
      }
      return handle;
    };

    const waitForCreatedCount = async (target: number) => {
      for (let i = 0; i < 100 && harness.paseo.created.length < target; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(harness.paseo.created.length >= target, `expected at least ${target} created spawn(s)`);
    };

    let releaseSpawn!: () => void;
    harness.paseo.spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
    const followupPromise = harness.engine.followupJob(
      { jobId: seed.jobId, prompt: "retry work" },
      toolContext(harness.paseo),
      harness.settings,
    );
    await waitForCreatedCount(1);

    // While replacement is spawning, the probe lease must still belong to this job.
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, seed.jobId);
    const concurrent = await harness.engine.dispatchJob({ title: "competing", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(concurrent.status, "probe_in_flight");

    releaseSpawn();
    const followed = await followupPromise;
    assert.equal(followed.status, "dispatched");
    assert.equal(followed.status === "dispatched" ? followed.isProbe : false, true);

    // Cancel path during replacement must release the probe lease immediately.
    harness.store.releaseProbe(modelId, seed.jobId);
    const cancelSeed = makeTerminalJob("probe-cancel-job");
    harness.store.upsertJob(cancelSeed);
    harness.paseo.addAgent({ id: "child-cancel", status: "idle", archivedAt: new Date(now).toISOString() });
    if (cancelSeed.phase.kind === "terminal" && cancelSeed.phase.runtime) {
      cancelSeed.phase.runtime.childAgentId = "child-cancel";
    }
    const abortController = new AbortController();
    harness.paseo.spawnGate = new Promise<void>((_resolve, reject) => {
      abortController.signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" })),
        { once: true },
      );
    });
    harness.paseo.spawnGate.catch(() => undefined);
    const canceledPromise = harness.engine.followupJob(
      { jobId: cancelSeed.jobId, prompt: "cancel me" },
      toolContext(harness.paseo, {}, abortController.signal),
      harness.settings,
    );
    await waitForCreatedCount(2);
    abortController.abort();
    const canceledResult = await canceledPromise;
    assert.equal(canceledResult.status, "canceled");
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, null);
  } finally {
    await harness.cleanup();
  }
});

test("active running job past watchdog defers next recheck by a full watchdog window", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "long-active", prompt: "work" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const initialUpdatedAt = job.updatedAt;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";
    child.activeTurn = { turnId: "active-1" };

    currentNow += ACTIVE_JOB_WATCHDOG_MS + 10_000;
    assert.notEqual(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true, nowMs: currentNow }), "");

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const deferred = harness.store.getJob(dispatched.jobId)!;
    assert.equal(deferred.phase.kind, "running");
    assert.equal(deferred.updatedAt, initialUpdatedAt);
    if (deferred.phase.kind === "running") {
      assert.equal(deferred.phase.recheckAt, currentNow + ACTIVE_JOB_WATCHDOG_MS);
    }
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true, nowMs: currentNow }), "");
    assert.equal(harness.engine.nextWakeAt({ allowFailover: true, nowMs: currentNow }), currentNow + ACTIVE_JOB_WATCHDOG_MS);
  } finally {
    await harness.cleanup();
  }
});

test("dispatch releases a half-open probe immediately when the spawn is canceled or uncertain", async () => {
  const modelId = targetModelId("tp1");
  const now = Date.now();
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp1", TARGET_MODEL, ["off", "low", "high", "xhigh"])],
  });
  const seedProbe = () => {
    harness.store.current.breakers[modelId] = {
      modelId,
      supplier: "tp1",
      modelName: TARGET_MODEL,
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
  };
  try {
    // Cancellation while the create RPC is still in flight.
    seedProbe();
    const controller = new AbortController();
    const spawnGate = new Promise<void>((_resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" })),
        { once: true },
      );
    });
    // The create RPC may not have attached its `await` yet when the job record appears;
    // keep the rejection handled until it does.
    spawnGate.catch(() => undefined);
    harness.paseo.spawnGate = spawnGate;
    const canceledPromise = harness.engine.dispatchJob(
      { title: "abort-probe", prompt: "p" },
      toolContext(harness.paseo, {}, controller.signal),
      harness.settings,
    );
    const spawning = await waitForJob(harness.store, (job) => job.phase.kind === "spawning");
    await waitFor(() => harness.paseo.created.length >= 1);
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, spawning.jobId);
    controller.abort();
    const canceled = await canceledPromise;
    assert.equal(canceled.status, "canceled");
    assert.equal(canceled.status === "canceled" ? canceled.archivePending : false, true);
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, null);
    assert.equal(harness.store.current.breakers[modelId]?.probeLeaseExpiresAt, null);
    assert.equal(harness.store.getJob(spawning.jobId)?.phase.kind, "canceling");

    // An uncertain transport error keeps a canceling record and must release immediately too.
    seedProbe();
    harness.paseo.spawnGate = null;
    harness.paseo.spawnError = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    await assert.rejects(
      () => harness.engine.dispatchJob({ title: "uncertain-probe", prompt: "p" }, toolContext(harness.paseo), harness.settings),
      /socket hang up/,
    );
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, null);
    assert.equal(harness.store.current.breakers[modelId]?.probeLeaseExpiresAt, null);
    const retained = harness.store.listJobs().find((job) => job.lastError?.includes("socket hang up"));
    assert.equal(retained?.phase.kind, "canceling");
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("terminating a runtime-less canceling job releases every probe owned by its jobId", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "cancel-no-runtime";
    const modelId = targetModelId("tp9");
    harness.store.current.breakers[modelId] = {
      modelId,
      supplier: "tp9",
      modelName: TARGET_MODEL,
      state: "open",
      tripKind: "quota",
      trippedAt: now - 10_000,
      resetAt: now - 1,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: jobId,
      probeLeaseExpiresAt: now + 60_000,
      lastSuccessAt: null,
    };
    const seed = makeTerminalJob(jobId, {
      phase: { kind: "canceling", childAgentId: null, runtime: null, pendingArchiveChildIds: [], recheckAt: now + 1_000 },
    });
    seed.triedModelIds = [];
    seed.triedSuppliers = [];
    harness.store.upsertJob(seed);

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "canceled");
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, null);
    assert.equal(harness.store.current.breakers[modelId]?.probeLeaseExpiresAt, null);
  } finally {
    await harness.cleanup();
  }
});

test("a failed terminal save restores a jobId-only probe lease via CAS rollback", async () => {
  const now = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const jobId = "cancel-rollback";
    const modelId = targetModelId("tp9");
    const lease = now + DEFAULT_PROBE_LEASE_TTL_MS;
    harness.store.current.breakers[modelId] = {
      modelId,
      supplier: "tp9",
      modelName: TARGET_MODEL,
      state: "open",
      tripKind: "quota",
      trippedAt: now - 10_000,
      resetAt: now - 1,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: jobId,
      probeLeaseExpiresAt: lease,
      lastSuccessAt: null,
    };
    const seed = makeTerminalJob(jobId, {
      phase: { kind: "canceling", childAgentId: null, runtime: null, pendingArchiveChildIds: [], recheckAt: now + 1_000 },
    });
    seed.triedModelIds = [];
    seed.triedSuppliers = [];
    harness.store.upsertJob(seed);

    const originalSave = harness.store.save.bind(harness.store);
    let failTerminalOnce = true;
    (harness.store as unknown as { save: typeof harness.store.save }).save = async (...args) => {
      const current = harness.store.getJob(jobId);
      if (failTerminalOnce && current?.phase.kind === "terminal") {
        failTerminalOnce = false;
        throw new Error("disk full");
      }
      return originalSave(...args);
    };

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const rolledBack = harness.store.getJob(jobId)!;
    assert.equal(rolledBack.phase.kind, "canceling");
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, jobId);
    assert.equal(harness.store.current.breakers[modelId]?.probeLeaseExpiresAt, lease);
  } finally {
    await harness.cleanup();
  }
});

test("a single unreadable snapshot never kills an active job past six minutes", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "unreadable-once", prompt: "work" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";
    child.activeTurn = { turnId: "active-1" };
    // Make the id-scoped recovery scan unable to find it: only the streak rule protects it now.
    child.labels = {};
    child.metadata = {};
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) handle.refresh = async () => { throw new Error("transient unreadable"); };
      return handle;
    };

    currentNow += 6 * 60_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const still = harness.store.getJob(dispatched.jobId)!;
    assert.equal(still.phase.kind, "running");
    if (still.phase.kind === "running") assert.equal(still.phase.recheckAt, currentNow + 30_000);
    assert.equal(harness.paseo.sends.some((send) => send.agentId === "parent-1"), false);
  } finally {
    await harness.cleanup();
  }
});

test("five unreadable minutes with an incomplete child scan still defers", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "unreadable-scan", prompt: "work" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";
    child.activeTurn = { turnId: "active-2" };
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) handle.refresh = async () => { throw new Error("transient unreadable"); };
      return handle;
    };

    // Start the continuous-unreadable clock at t0.
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    assert.equal(harness.store.getJob(dispatched.jobId)?.phase.kind, "running");

    currentNow += 5 * 60_000;
    harness.paseo.agentsApi.list = async () => {
      throw new Error("agents.list unavailable");
    };
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const still = harness.store.getJob(dispatched.jobId)!;
    assert.equal(still.phase.kind, "running");
    if (still.phase.kind === "running") assert.equal(still.phase.recheckAt, currentNow + 30_000);
    assert.equal(harness.paseo.sends.some((send) => send.agentId === "parent-1"), false);
  } finally {
    await harness.cleanup();
  }
});

test("five unreadable minutes with a complete empty scan terminates as failed", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "unreadable-gone", prompt: "work" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";
    child.activeTurn = { turnId: "active-3" };
    child.labels = {};
    child.metadata = {};
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) handle.refresh = async () => { throw new Error("transient unreadable"); };
      return handle;
    };

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    assert.equal(harness.store.getJob(dispatched.jobId)?.phase.kind, "running");

    currentNow += 5 * 60_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const settled = harness.store.getJob(dispatched.jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "failed");
      assert.match(settled.lastError ?? "", /连续不可读/);
    }
    assert.ok(harness.paseo.sends.some((send) => send.agentId === "parent-1" && /DSH 子任务丢失/.test(send.text)));
  } finally {
    await harness.cleanup();
  }
});

test("notification retry prefers a fresh withPaseoApi handle and stays silent while the local timer is armed", async () => {
  const harness = await createEngineHarness({ notifyRetryDelaysMs: [150] });
  try {
    let staleSends = 0;
    const staleApi = parentSendFailingApi(harness.paseo, () => { staleSends += 1; });
    let freshCalls = 0;
    const freshApi = harness.paseo.asApi();
    harness.daemon.withPaseoApi = async (run) => {
      freshCalls += 1;
      return run(freshApi, new AbortController().signal);
    };

    const dispatched = await harness.engine.dispatchJob({ title: "notify-fresh", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "finished");

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: staleApi, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const terminal = harness.store.getJob(jobId)!;
    assert.equal(terminal.phase.kind, "terminal");
    let messageId = "";
    if (terminal.phase.kind === "terminal") {
      assert.equal(terminal.phase.notification?.attempts, 1);
      messageId = terminal.phase.notification?.messageId ?? "";
    }
    assert.equal(staleSends, 1);
    // While the local retry timer is armed, neither the recovery signature nor a full reconcile
    // may race it on the stale handle.
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }), "");
    const sendsBefore = harness.paseo.sends.length;
    await harness.engine.reconcile(harness.paseo.asApi(), harness.settings, { force: true });
    assert.equal(harness.paseo.sends.length, sendsBefore);

    await waitFor(() => {
      const current = harness.store.getJob(jobId);
      return current?.phase.kind === "terminal" && !current.phase.notification;
    });
    assert.equal(freshCalls, 1);
    assert.equal(staleSends, 1);
    assert.equal(harness.paseo.sends.filter((send) => send.options?.messageId === messageId).length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("exhausted local notification backoff yields a stable attempts-free recovery signature", async () => {
  let onChangedCount = 0;
  const harness = await createEngineHarness({
    notifyRetryDelaysMs: [80],
    onChanged: () => {
      onChangedCount += 1;
    },
  });
  try {
    let failingSends = 0;
    const failingApi = parentSendFailingApi(harness.paseo, () => { failingSends += 1; });
    harness.daemon.withPaseoApi = async (run) => run(failingApi, new AbortController().signal);

    const dispatched = await harness.engine.dispatchJob({ title: "notify-exhausted", prompt: "task" }, toolContext(harness.paseo), harness.settings);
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
    assert.equal(failingSends, 1);
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }), "");
    const changedAfterTerminate = onChangedCount;

    await waitFor(() => {
      const current = harness.store.getJob(jobId);
      return current?.phase.kind === "terminal" && current.phase.notification?.attempts === 2;
    });
    await waitFor(() => onChangedCount > changedAfterTerminate);
    assert.equal(failingSends, 2);
    // The local queue is exhausted, so the engine hands the long tail back to the outer scheduler.
    assert.ok(onChangedCount > changedAfterTerminate);

    const signature = harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true });
    assert.ok(signature.includes(`${jobId}|terminal`));
    assert.equal(signature.includes("|terminal|"), false);
    const stable = signature;
    const current = harness.store.getJob(jobId)!;
    if (current.phase.kind === "terminal" && current.phase.notification) current.phase.notification.attempts = 9;
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }), stable);
  } finally {
    await harness.cleanup();
  }
});

test("active half-open probe past the watchdog renews its lease by a full TTL", async () => {
  let currentNow = 1_795_844_000_000;
  const modelId = targetModelId("tp1");
  const harness = await createEngineHarness({
    now: () => currentNow,
    models: [thinkingModelEntry("tp1", TARGET_MODEL, ["off", "low", "high", "xhigh"])],
  });
  try {
    harness.store.current.breakers[modelId] = {
      modelId,
      supplier: "tp1",
      modelName: TARGET_MODEL,
      state: "open",
      tripKind: "quota",
      trippedAt: currentNow - 10_000,
      resetAt: currentNow - 1,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };

    const dispatched = await harness.engine.dispatchJob({ title: "probe-renew", prompt: "work" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    assert.equal(dispatched.status === "dispatched" ? dispatched.isProbe : false, true);
    const jobId = dispatched.jobId;
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, jobId);
    assert.equal(harness.store.current.breakers[modelId]?.probeLeaseExpiresAt, currentNow + DEFAULT_PROBE_LEASE_TTL_MS);
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";
    child.activeTurn = { turnId: "probe-active" };

    currentNow += ACTIVE_JOB_WATCHDOG_MS + 10_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    assert.equal(harness.store.getJob(jobId)?.phase.kind, "running");
    assert.equal(harness.store.current.breakers[modelId]?.probeInFlightJobId, jobId);
    assert.equal(harness.store.current.breakers[modelId]?.probeLeaseExpiresAt, currentNow + DEFAULT_PROBE_LEASE_TTL_MS);
  } finally {
    await harness.cleanup();
  }
});

test("buildSnapshot exposes authoritative availability fields from live candidates", async () => {
  const harness = await createEngineHarness({
    models: [modelEntry("tp1"), modelEntry("tp2")],
  });
  try {
    const now = Date.now();
    const tp1 = modelEntry("tp1").id;
    const tp2 = modelEntry("tp2").id;

    let snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.canDispatch, true);
    assert.equal(snap.availabilityReason, "available");
    assert.equal(snap.availableCount, 2);
    assert.deepEqual([...snap.availableSuppliers].sort(), ["tp1", "tp2"]);

    // A closed source plus a half-open source whose probe lease is free is still dispatchable.
    harness.store.current.breakers[tp1] = {
      modelId: tp1,
      supplier: "tp1",
      modelName: TARGET_MODEL,
      state: "open",
      tripKind: "quota",
      trippedAt: now - 10_000,
      resetAt: now - 1_000,
      lastError: "quota",
      tripCount: 1,
      consecutiveBurstTrips: 0,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
      lastSuccessAt: null,
    };
    snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.canDispatch, true);
    assert.equal(snap.availabilityReason, "available");
    assert.equal(snap.availableCount, 2);
    assert.deepEqual([...snap.availableSuppliers].sort(), ["tp1", "tp2"]);

    // An active probe on the only half-open source is reported as probe_in_flight.
    harness.store.current.breakers[tp1]!.probeInFlightJobId = "probe-job";
    harness.store.current.breakers[tp1]!.probeLeaseExpiresAt = now + DEFAULT_PROBE_LEASE_TTL_MS;
    tripBreaker(harness.store, "tp2", now);
    snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.canDispatch, false);
    assert.equal(snap.availabilityReason, "probe_in_flight");
    assert.equal(snap.availableCount, 0);
    assert.deepEqual(snap.availableSuppliers, []);

    // With the probe lease gone, every live source being open means all_exhausted.
    harness.store.current.breakers[tp1]!.probeInFlightJobId = null;
    harness.store.current.breakers[tp1]!.probeLeaseExpiresAt = null;
    harness.store.current.breakers[tp1]!.resetAt = now + 120_000;
    snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.canDispatch, false);
    assert.equal(snap.availabilityReason, "all_exhausted");
    assert.equal(snap.availableCount, 0);
    assert.deepEqual(snap.availableSuppliers, []);

    // A removed historical open breaker remains visible in suppliers but is not a live candidate.
    harness.paseo.models = [modelEntry("tp1")];
    delete harness.store.current.breakers[tp1];
    delete harness.store.current.breakers[tp2];
    const removedId = tripBreaker(harness.store, "tp3", now);
    snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.canDispatch, true);
    assert.equal(snap.availabilityReason, "available");
    assert.equal(snap.availableCount, 1);
    assert.deepEqual(snap.availableSuppliers, ["tp1"]);
    assert.ok(snap.suppliers.some((status) => status.modelId === removedId && status.state === "open"));

    // Explicitly requesting an unlisted model means no_models; automatic resolution is DeepSeek-only,
    // so a catalog holding only qwen/glm-style unrelated models also yields no_models (never falls back).
    harness.paseo.models = [{ id: '["tp9","other-model"]', label: "other-model", metadata: { group: "tp9" } }];
    snap = await harness.engine.buildSnapshot(harness.api, harness.settings, { model: TARGET_MODEL });
    assert.equal(snap.canDispatch, false);
    assert.equal(snap.availabilityReason, "no_models");
    assert.equal(snap.availableCount, 0);
    assert.deepEqual(snap.availableSuppliers, []);

    snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.targetModel, TARGET_MODEL, "自动目标仍是 DeepSeek 族标识，不落 other-model");
    assert.equal(snap.canDispatch, false);
    assert.equal(snap.availabilityReason, "no_models");
    assert.deepEqual(snap.availableSuppliers, []);
  } finally {
    await harness.cleanup();
  }

  const emptyHarness = await createEngineHarness({ models: [] });
  try {
    const emptySnap = await emptyHarness.engine.buildSnapshot(emptyHarness.api, emptyHarness.settings);
    assert.equal(emptySnap.canDispatch, false);
    assert.equal(emptySnap.availabilityReason, "no_models");
    assert.equal(emptySnap.availableCount, 0);
    assert.deepEqual(emptySnap.availableSuppliers, []);
  } finally {
    await emptyHarness.cleanup();
  }
});

test("buildSnapshot reports degraded availability while persistence is blocked", async () => {
  const harness = await createEngineHarness({ models: [modelEntry("tp1")], corruptState: true });
  try {
    assert.equal(harness.store.isDegraded, true);
    const snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snap.canDispatch, false);
    assert.equal(snap.availabilityReason, "degraded");
    assert.equal(snap.availableCount, 0);
    assert.deepEqual(snap.availableSuppliers, []);
  } finally {
    await harness.cleanup();
  }
});

test("dispatch force-refreshes a stale catalog once and picks a supplier added while cached sources were open", async () => {
  const harness = await createEngineHarness({
    models: [modelEntry("tp1"), modelEntry("tp2")],
    catalogTtlMs: 30_000,
  });
  try {
    await harness.catalog.getModels(harness.api, { cwd: process.cwd() });
    const now = Date.now();
    tripBreaker(harness.store, "tp1", now);
    tripBreaker(harness.store, "tp2", now);
    harness.paseo.models = [modelEntry("tp1"), modelEntry("tp2"), modelEntry("tp3")];

    const result = await harness.engine.dispatchJob({ title: "refresh-new", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "dispatched");
    assert.equal(result.status === "dispatched" ? result.supplier : "", "tp3");
    assert.equal(harness.paseo.refreshCalls, 1);
  } finally {
    await harness.cleanup();
  }
});

test("dispatch force-refreshes once and returns all_exhausted when the refreshed catalog adds nothing", async () => {
  const harness = await createEngineHarness({
    models: [modelEntry("tp1"), modelEntry("tp2")],
    catalogTtlMs: 30_000,
  });
  try {
    await harness.catalog.getModels(harness.api, { cwd: process.cwd() });
    const now = Date.now();
    tripBreaker(harness.store, "tp1", now);
    tripBreaker(harness.store, "tp2", now);

    const result = await harness.engine.dispatchJob({ title: "refresh-none", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "all_exhausted");
    assert.equal(harness.paseo.refreshCalls, 1);
  } finally {
    await harness.cleanup();
  }
});

test("dispatch force-refreshes an initially empty catalog once and dispatches to a newly added supplier", async () => {
  const harness = await createEngineHarness({ models: [], catalogTtlMs: 30_000 });
  try {
    harness.paseo.onRefresh = () => {
      harness.paseo.models = [modelEntry("tp1")];
    };

    const result = await harness.engine.dispatchJob({ title: "refresh-empty", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "dispatched");
    assert.equal(result.status === "dispatched" ? result.supplier : "", "tp1");
    assert.equal(harness.paseo.refreshCalls, 1);
  } finally {
    await harness.cleanup();
  }
});

test("followup force-refreshes a stale catalog once and dispatches to a supplier added while cached sources were open", async () => {
  const harness = await createEngineHarness({
    models: [modelEntry("tp1"), modelEntry("tp2")],
    catalogTtlMs: 30_000,
  });
  try {
    await harness.catalog.getModels(harness.api, { cwd: process.cwd() });
    const now = Date.now();
    tripBreaker(harness.store, "tp1", now);
    tripBreaker(harness.store, "tp2", now);
    harness.paseo.models = [modelEntry("tp1"), modelEntry("tp2"), modelEntry("tp3")];

    const terminal = makeTerminalJob("followup-refresh");
    harness.store.upsertJob(terminal);
    await harness.store.save();

    const result = await harness.engine.followupJob({ jobId: terminal.jobId, prompt: "fix" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "dispatched");
    assert.equal(result.status === "dispatched" ? result.supplier : "", "tp3");
    assert.equal(result.status === "dispatched" ? result.followupCount : 0, 1);
    assert.equal(harness.paseo.refreshCalls, 1);
  } finally {
    await harness.cleanup();
  }
});

test("dispatchJob locks DeepSeek even when legacy qwen/glm models are requested, and omitted thinking defaults to high", async () => {
  const newestDeepSeek = "deepseek-v4.1-flash-1214";
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp3", newestDeepSeek, ["low", "high", "max"]),
    ],
  });
  try {
    const createdConfig = (index: number) =>
      (harness.paseo.created[index] as { config?: { thinkingOptionId?: string } } | undefined)?.config;

    const first = await harness.engine.dispatchJob(
      { title: "legacy-qwen-arg", prompt: "p", model: "qwen4-max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(first.status, "dispatched");
    if (first.status === "dispatched") {
      assert.equal(first.modelId, JSON.stringify(["tp3", newestDeepSeek]));
      assert.equal(first.thinkingOptionId, "high");
    }
    assert.equal(createdConfig(0)?.thinkingOptionId, "high");

    const second = await harness.engine.dispatchJob(
      { title: "legacy-glm-arg-auto", prompt: "p", model: "glm-5.3", thinkingOptionId: "auto" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(second.status, "dispatched");
    if (second.status === "dispatched") {
      assert.equal(second.modelId, JSON.stringify(["tp3", newestDeepSeek]));
      assert.equal(second.thinkingOptionId, "high");
    }
    assert.equal(createdConfig(1)?.thinkingOptionId, "high");

    assert.equal(harness.paseo.created.length, 2);
    assert.equal(
      harness.paseo.created.some((entry) => (entry as { config?: { thinkingOptionId?: string } }).config?.thinkingOptionId === "auto"),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

test("buildSnapshot returns every available model, default-high effective thinking and deduped DeepSeek suppliers", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", TARGET_MODEL, ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", TARGET_MODEL, ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp1", "deepseek-v4.1-flash-1017", ["off", "low", "high", "max"]),
      // A second target-model entry from tp1 must not duplicate the live supplier list.
      { id: "tp1-alt", label: TARGET_MODEL, metadata: { group: "tp1" } },
    ],
  });
  try {
    const snapshot = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(snapshot.availableModels.length, 3);
    assert.deepEqual(
      snapshot.availableModels.map((model) => model.modelName),
      [TARGET_MODEL, "glm-5.3", "deepseek-v4.1-flash-1017"],
    );
    const target = snapshot.availableModels.find((model) => model.modelName === TARGET_MODEL);
    assert.deepEqual(target?.suppliers, ["tp1", "tp2"]);
    assert.deepEqual(target?.thinkingOptionIds, ["off", "low", "high", "xhigh"]);
    assert.equal(target?.highestThinkingOptionId, "xhigh");
    // 自动目标只解析 DeepSeek：带版本的 deepseek-v4.1-flash-1017 比裸族标识更新，成为唯一 DeepSeek 目标。
    assert.equal(snapshot.targetModel, "deepseek-v4.1-flash-1017");
    assert.equal(snapshot.effectiveThinkingOptionId, "high", "省略默认 high，不再自动用最高档 max/xhigh");
    assert.deepEqual(snapshot.availableSuppliers, ["tp1"]);

    const qwenSnapshot = await harness.engine.buildSnapshot(harness.api, harness.settings, { model: "qwen4-max" });
    assert.equal(qwenSnapshot.effectiveThinkingOptionId, "high");
    const glmSnapshot = await harness.engine.buildSnapshot(harness.api, harness.settings, { model: "glm-5.3" });
    assert.equal(glmSnapshot.effectiveThinkingOptionId, "high");
    const deepseekSnapshot = await harness.engine.buildSnapshot(harness.api, harness.settings, { model: "deepseek-v4.1-flash-1017" });
    assert.equal(deepseekSnapshot.effectiveThinkingOptionId, "high");
    // No catalog match with auto still resolves to a concrete level, never the literal "auto".
    const missingSnapshot = await harness.engine.buildSnapshot(harness.api, harness.settings, { model: "not-in-catalog" });
    assert.equal(missingSnapshot.effectiveThinkingOptionId, "high");
    assert.equal(missingSnapshot.availableModels.length, 3);
  } finally {
    await harness.cleanup();
  }
});

test("handleBeforeAgentCreate locks the highest level for any manually created DSH model", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
    ],
  });
  const request = (provider: string, model: string) =>
    ({ config: { provider, cwd: process.cwd(), model }, metadata: {} }) as never;
  try {
    const qwen = await harness.engine.handleBeforeAgentCreate(
      request("dsh-managed", '["tp1","qwen4-max"]'),
      harness.api,
      harness.settings,
    );
    assert.equal(qwen?.config.thinkingOptionId, "xhigh");

    const glm = await harness.engine.handleBeforeAgentCreate(
      request("dsh", '["tp2","glm-5.3"]'),
      harness.api,
      harness.settings,
    );
    assert.equal(glm?.config.thinkingOptionId, "max");

    // Disabling enforceManualDeepSeekHigh skips locking manual sessions.
    const unenforced = await harness.engine.handleBeforeAgentCreate(
      request("dsh-managed", '["tp2","glm-5.3"]'),
      harness.api,
      { ...harness.settings, enforceManualDeepSeekHigh: false },
    );
    assert.equal(unenforced, undefined);

    // Auto with no catalog match falls back to the concrete max level.
    const missing = await harness.engine.handleBeforeAgentCreate(
      request("dsh-managed", "not-in-catalog"),
      harness.api,
      harness.settings,
    );
    assert.equal(missing?.config.thinkingOptionId, "max");

    const foreign = await harness.engine.handleBeforeAgentCreate(
      request("claude", "not-a-dsh-model"),
      harness.api,
      harness.settings,
    );
    assert.equal(foreign, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("B-P2-3: handleBeforeAgentCreate never injects max into manual dsh sessions when the catalog is unavailable", async () => {
  const harness = await createEngineHarness({ models: [] });
  const request = (config: Record<string, unknown>, metadata: Record<string, unknown> = {}) =>
    ({ config: { provider: "dsh", cwd: process.cwd(), ...config }, metadata }) as never;
  try {
    // Omitted thinking + empty catalog: leave thinkingOptionId to the inner dsh default (no "max").
    const omitted = await harness.engine.handleBeforeAgentCreate(
      request({ model: "deepseek-v4.1-flash-1017" }),
      harness.api,
      harness.settings,
    );
    assert.equal(omitted, undefined);

    // Explicit "auto" is likewise not resolved to a concrete level without a confirmed catalog.
    const auto = await harness.engine.handleBeforeAgentCreate(
      request({ model: "deepseek-v4.1-flash-1017", thinkingOptionId: "auto" }),
      harness.api,
      harness.settings,
    );
    assert.equal(auto, undefined);

    // A user's explicit concrete level survives untouched (no validation possible, no override).
    const explicit = await harness.engine.handleBeforeAgentCreate(
      request({ model: "deepseek-v4.1-flash-1017", thinkingOptionId: "high" }),
      harness.api,
      harness.settings,
    );
    assert.equal(explicit, undefined);

    // Probe failure (listModels throws) is the same unavailable-catalog boundary.
    harness.paseo.providersApi.listModels = async () => {
      throw new Error("probe failed");
    };
    harness.catalog.invalidate();
    const probeFailed = await harness.engine.handleBeforeAgentCreate(
      request({ model: "deepseek-v4.1-flash-1017" }),
      harness.api,
      harness.settings,
    );
    assert.equal(probeFailed, undefined);

    // Managed children keep their job-pinned/default resolution even with an empty catalog
    // (the guard is manual-session-only; managed supplier catalogs are authoritative elsewhere).
    const managed = await harness.engine.handleBeforeAgentCreate(
      request({ model: "deepseek-v4.1-flash-1017" }, { "dsh-orchestrator.managed": true }),
      harness.api,
      harness.settings,
    );
    // 托管/调度子代理走派单 141 新默认：缺失档位归一为 high（手动空目录仍保持 undefined 不注入）。
    assert.equal(managed?.config.thinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

const FLASH_MODEL = "deepseek-v4.1-flash-1017";
const flashId = (supplier: string) => JSON.stringify([supplier, FLASH_MODEL]);

test("dispatch honors an explicit model and thinkingOptionId and pins them on the job", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp3", "glm-5.3", ["low", "high", "max"]),
    ],
  });
  try {
    const result = await harness.engine.dispatchJob(
      { title: "flash", prompt: "p", model: FLASH_MODEL, thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") {
      assert.equal(result.modelId, flashId("tp2"));
      assert.equal(result.thinkingOptionId, "high");
    }
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, FLASH_MODEL);
    assert.equal(job.requestedThinkingOptionId, "high");
    const created = harness.paseo.created[0] as { config?: { provider?: string; thinkingOptionId?: string } };
    assert.equal(created.config?.provider, `dsh-managed/${flashId("tp2")}`);
    assert.equal(created.config?.thinkingOptionId, "high");
    if (job.phase.kind === "running") assert.equal(job.phase.runtime.thinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

test("dispatch maps an unsupported thinking level to the nearest declared DeepSeek level", async () => {
  const newestDeepSeek = "deepseek-v4.1-flash-1214";
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp2", newestDeepSeek, ["low", "high", "max"]),
    ],
  });
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    // DeepSeek declares low/high/max only: xhigh is equidistant to high/max, safely maps to higher max；
    // legacy model argument naming glm must not steer dispatch away from DeepSeek.
    const result = await harness.engine.dispatchJob(
      { title: "deepseek-xhigh", prompt: "p", model: "glm-5.3", thinkingOptionId: "xhigh" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") {
      assert.equal(result.modelId, JSON.stringify(["tp2", newestDeepSeek]));
      assert.equal(result.thinkingOptionId, "max");
    }
    assert.equal((harness.paseo.created[0] as { config?: { thinkingOptionId?: string } }).config?.thinkingOptionId, "max");
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, newestDeepSeek);
    // The requested level is pinned as asked; only the concrete delivery is mapped to a declared level.
    assert.equal(job.requestedThinkingOptionId, "xhigh");
  } finally {
    console.warn = originalWarn;
    await harness.cleanup();
  }
});

test("dispatch with omitted model/thinking pins the settings defaults onto the job", async () => {
  const harness = await createEngineHarness();
  try {
    const result = await harness.engine.dispatchJob({ title: "default", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(result.status, "dispatched");
    if (result.status === "dispatched") assert.equal(result.thinkingOptionId, DEFAULT_THINKING_OPTION);
    const job = harness.store.getJob(result.jobId)!;
    assert.equal(job.targetModel, DEFAULT_TARGET_MODEL);
    assert.equal(job.requestedThinkingOptionId, DEFAULT_THINKING_OPTION);
    assert.equal(DEFAULT_THINKING_OPTION, "high");
  } finally {
    await harness.cleanup();
  }
});

test("429 failover keeps the job's pinned model and thinking instead of the settings default", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp3", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
  });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "pin", prompt: "task", model: FLASH_MODEL, thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-2", outcome: { kind: "failed", error: { message: "429 rate limit exceeded" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const updated = harness.store.getJob(dispatched.jobId)!;
    assert.equal(updated.phase.kind, "running");
    assert.equal(updated.targetModel, FLASH_MODEL);
    assert.equal(updated.requestedThinkingOptionId, "high");
    if (updated.phase.kind === "running") {
      assert.equal(updated.phase.runtime.modelId, flashId("tp2"));
      assert.equal(updated.phase.runtime.thinkingOptionId, "high");
    }
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, flashId("tp2"));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

test("background reconcile failover keeps the job's pinned model and thinking", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp3", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
  });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "reconcile-pin", prompt: "task", model: FLASH_MODEL, thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId, reconcileFresh: true });
    const updated = harness.store.getJob(dispatched.jobId)!;
    assert.equal(updated.phase.kind, "running");
    assert.equal(updated.targetModel, FLASH_MODEL);
    assert.equal(updated.requestedThinkingOptionId, "high");
    if (updated.phase.kind === "running") assert.equal(updated.phase.runtime.modelId, flashId("tp2"));
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, flashId("tp2"));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

/** Dispatches a flash/high job, completes it, and idles the child so a follow-up can reuse it. */
async function completedFlashJob(harness: EngineHarness, thinking: "high" | "max" = "high") {
  const dispatched = await harness.engine.dispatchJob(
    { title: "followup-base", prompt: "task", model: FLASH_MODEL, thinkingOptionId: thinking },
    toolContext(harness.paseo),
    harness.settings,
  );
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
  assert.equal(harness.store.getJob(jobId)?.phase.kind, "terminal");
  child.status = "idle";
  child.activeTurn = null;
  return { jobId, childId };
}

test("followup without model/thinking inherits the job's pinned selection and does not re-switch", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
  });
  try {
    const { jobId } = await completedFlashJob(harness);
    const followup = await harness.engine.followupJob({ jobId, prompt: "please refine" }, toolContext(harness.paseo), harness.settings);
    assert.equal(followup.status, "dispatched");
    if (followup.status === "dispatched") {
      assert.equal(followup.reusedChild, true);
      assert.equal(followup.modelId, flashId("tp1"));
      assert.equal(followup.thinkingOptionId, "high");
    }
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, FLASH_MODEL);
    assert.equal(after.requestedThinkingOptionId, "high");
    assert.equal(harness.daemon.switched.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("followup thinking-only change on the same model really applies to the reused child", async () => {
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"])],
  });
  try {
    const { jobId, childId } = await completedFlashJob(harness);
    const followup = await harness.engine.followupJob(
      { jobId, prompt: "deepen the analysis", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(followup.status, "dispatched");
    if (followup.status === "dispatched") {
      assert.equal(followup.reusedChild, true);
      assert.equal(followup.switchedSupplier, false);
      assert.equal(followup.thinkingOptionId, "max");
    }
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.agentId, childId);
    assert.equal(harness.daemon.switched[0]?.modelId, flashId("tp1"));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "max");
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, FLASH_MODEL);
    assert.equal(after.requestedThinkingOptionId, "max");
    if (after.phase.kind === "running") assert.equal(after.phase.runtime.thinkingOptionId, "max");
  } finally {
    await harness.cleanup();
  }
});

test("followup ignores a legacy model switch request and keeps the fixed DeepSeek model with inherited thinking", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", "qwen4-max", ["off", "low", "high", "xhigh"]),
    ],
  });
  try {
    const { jobId, childId } = await completedFlashJob(harness);
    const followup = await harness.engine.followupJob(
      { jobId, prompt: "legacy model arg must be ignored", model: "qwen4-max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(followup.status, "dispatched");
    if (followup.status === "dispatched") {
      assert.equal(followup.modelId, flashId("tp1"));
      assert.equal(followup.model, FLASH_MODEL);
      assert.equal(followup.thinkingOptionId, "high");
      assert.equal(followup.switchedSupplier, false, "同一模型同一来源无需切换");
    }
    assert.equal(harness.daemon.switched.length, 0);
    assert.equal(harness.paseo.sends.at(-1)?.agentId, childId, "复用原 DeepSeek 子会话");
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, FLASH_MODEL);
    assert.equal(after.requestedThinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

test("a failed followup rolls back the resolved DeepSeek target and thinking switch", async () => {
  const newestDeepSeek = "deepseek-v4.1-flash-1214";
  // 派单 143-A DSH02：既有 DeepSeek 任务不可再被解析到另一型号；用仍受支持的旧 qwen 任务走
  // 迁移到 DeepSeek 的路径，继续验证失败返工对目标/等级/计数的完整回滚。
  const legacyModel = "qwen4-max";
  const legacyId = JSON.stringify(["tp1", legacyModel]);
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp2", newestDeepSeek, ["low", "high", "max"])],
  });
  try {
    const terminal = makeTerminalJob("rollback-selection", { targetModel: legacyModel, requestedThinkingOptionId: "high" });
    if (terminal.phase.kind === "terminal" && terminal.phase.runtime) {
      terminal.phase.runtime.modelId = legacyId;
      terminal.phase.runtime.supplier = "tp1";
    }
    terminal.triedModelIds = [legacyId];
    terminal.triedSuppliers = ["tp1"];
    harness.store.upsertJob(terminal);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-terminal", status: "idle", archivedAt: new Date().toISOString() });
    harness.paseo.spawnError = new Error("definite spawn rejection");
    await assert.rejects(
      () => harness.engine.followupJob(
        { jobId: terminal.jobId, prompt: "migrate and raise thinking, then fail", model: "qwen4-max", thinkingOptionId: "xhigh" },
        toolContext(harness.paseo),
        harness.settings,
      ),
      /definite spawn rejection/,
    );
    const unchanged = harness.store.getJob(terminal.jobId)!;
    assert.equal(unchanged.targetModel, legacyModel);
    assert.equal(unchanged.requestedThinkingOptionId, "high");
    assert.equal(unchanged.followupCount, 0);
    assert.equal(unchanged.prompt, "original prompt");
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("handleBeforeAgentCreate keeps a managed child's job-pinned thinking instead of the settings default", async () => {
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp1", "glm-5.3", ["low", "high", "max"])],
  });
  try {
    const seeded = makeTerminalJob("managed-thinking", { targetModel: "glm-5.3", requestedThinkingOptionId: "high" });
    harness.store.upsertJob(seeded);
    const glmId = JSON.stringify(["tp1", "glm-5.3"]);
    const request = {
      config: { provider: "dsh-managed", cwd: process.cwd(), model: glmId, thinkingOptionId: "high" },
      metadata: { "dsh-orchestrator.managed": true, "dsh-orchestrator.jobId": seeded.jobId },
    } as never;
    const result = await harness.engine.handleBeforeAgentCreate(request, harness.api, harness.settings);
    // Default "auto" would resolve glm to max; the job-pinned high must win.
    assert.equal(result?.config.thinkingOptionId, "high");
  } finally {
    await harness.cleanup();
  }
});

test("buildSnapshot queries a specific model's availability while returning the full model list", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", "qwen4-max", ["off", "low", "high", "xhigh"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
      thinkingModelEntry("tp3", FLASH_MODEL, ["off", "low", "high", "max"]),
    ],
  });
  try {
    const now = Date.now();
    const glmId = JSON.stringify(["tp2", "glm-5.3"]);
    harness.store.current.breakers[glmId] = {
      modelId: glmId, supplier: "tp2", modelName: "glm-5.3", state: "open", tripKind: "quota",
      trippedAt: now - 1_000, resetAt: now + 120_000, lastError: "quota", tripCount: 1,
      consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
    };
    const defaultSnap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    assert.equal(defaultSnap.targetModel, FLASH_MODEL, "自动目标只解析 DeepSeek，不选 qwen4-max");
    assert.equal(defaultSnap.canDispatch, true);

    const glmSnap = await harness.engine.buildSnapshot(harness.api, harness.settings, { model: "glm-5.3" });
    assert.equal(glmSnap.targetModel, "glm-5.3");
    assert.equal(glmSnap.canDispatch, false);
    assert.equal(glmSnap.availabilityReason, "all_exhausted");
    assert.equal(glmSnap.effectiveThinkingOptionId, "high", "显式查看其他模型时默认档位仍为 high（该模型已声明）");
    assert.equal(glmSnap.availableModels.length, 3);
    assert.deepEqual(glmSnap.availableModels.map((model) => model.modelName), ["qwen4-max", "glm-5.3", FLASH_MODEL]);
  } finally {
    await harness.cleanup();
  }
});

test("spawnChild sends auto_accept via the authoritative providerOptions field", async () => {
  const harness = await createEngineHarness();
  try {
    const accepted = await harness.engine.dispatchJob({ title: "accept", prompt: "p" }, toolContext(harness.paseo), harness.settings);
    assert.equal(accepted.status, "dispatched");
    const created = harness.paseo.created[0] as { config?: { providerOptions?: { auto_accept?: boolean }; options?: unknown } };
    assert.equal(created.config?.providerOptions?.auto_accept, true);
    // The legacy non-authoritative `options` field must no longer be emitted.
    assert.equal(created.config?.options, undefined);

    const manual = await harness.engine.dispatchJob(
      { title: "manual", prompt: "p" },
      toolContext(harness.paseo),
      { ...harness.settings, autoAccept: false },
    );
    assert.equal(manual.status, "dispatched");
    const second = harness.paseo.created[1] as { config?: { providerOptions?: { auto_accept?: boolean } } };
    assert.equal(second.config?.providerOptions?.auto_accept, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("handleBeforeAgentCreate preserves an explicit manual thinking level under enforceManualDeepSeekHigh", async () => {
  const harness = await createEngineHarness({
    models: [thinkingModelEntry("tp1", "glm-5.3", ["low", "high", "max"])],
  });
  try {
    const glmId = JSON.stringify(["tp1", "glm-5.3"]);
    const request = (thinkingOptionId?: string) =>
      ({ config: { provider: "dsh-managed", cwd: process.cwd(), model: glmId, ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}) }, metadata: {} }) as never;

    // Explicit supported level: the hook keeps the request untouched (undefined = no rewrite).
    const explicitLow = await harness.engine.handleBeforeAgentCreate(request("low"), harness.api, harness.settings);
    assert.equal(explicitLow, undefined);

    // "auto" and omitted both lock to the model's highest level while enforce is on.
    const auto = await harness.engine.handleBeforeAgentCreate(request("auto"), harness.api, harness.settings);
    assert.equal(auto?.config.thinkingOptionId, "max");
    const omitted = await harness.engine.handleBeforeAgentCreate(request(), harness.api, harness.settings);
    assert.equal(omitted?.config.thinkingOptionId, "max");

    // An explicit unsupported level is still validated against the model's advertised range.
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      const unsupported = await harness.engine.handleBeforeAgentCreate(request("xhigh"), harness.api, harness.settings);
      assert.equal(unsupported?.config.thinkingOptionId, "max");
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    await harness.cleanup();
  }
});

test("followup first hop resets triedModelIds so a recovered source is failover-eligible again", async () => {
  const harness = await createEngineHarness();
  try {
    const tp1 = targetModelId("tp1");
    const tp2 = targetModelId("tp2");
    const dispatched = await harness.engine.dispatchJob({ title: "reset-tried", prompt: "task" }, toolContext(harness.paseo), harness.settings);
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
    child.status = "idle";
    child.activeTurn = null;
    assert.deepEqual(harness.store.getJob(jobId)!.triedModelIds, [tp1]);

    // Round 1: tp1 is open, so the first hop switches to tp2 in place and resets the tried history.
    tripBreaker(harness.store, "tp1");
    const round1 = await harness.engine.followupJob({ jobId, prompt: "polish" }, toolContext(harness.paseo), harness.settings);
    assert.equal(round1.status, "dispatched");
    if (round1.status === "dispatched") {
      assert.equal(round1.modelId, tp2);
      assert.equal(round1.reusedChild, true);
    }
    const afterRound1 = harness.store.getJob(jobId)!;
    assert.deepEqual(afterRound1.triedModelIds, [tp2]);
    assert.deepEqual(afterRound1.triedSuppliers, ["tp2"]);

    // Complete round 1 on tp2.
    const running1 = harness.store.getJob(jobId)!;
    child.timeline = assistantTimeline(running1.phase.kind === "running" ? running1.phase.activeAttempt.promptMessageId : "", "done-2");
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-2", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    child.status = "idle";
    child.activeTurn = null;

    // tp1 recovers to closed; round 2 stays on tp2 and must not keep tp1 permanently excluded.
    delete harness.store.current.breakers[tp1];
    const round2 = await harness.engine.followupJob({ jobId, prompt: "again" }, toolContext(harness.paseo), harness.settings);
    assert.equal(round2.status, "dispatched");
    assert.deepEqual(harness.store.getJob(jobId)!.triedModelIds, [tp2]);

    // A 429 on tp2 now fails over to the recovered tp1 instead of reporting all_exhausted.
    const running2 = harness.store.getJob(jobId)!;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-3", outcome: { kind: "failed", error: { message: "429 rate limit exceeded" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "running");
    if (final.phase.kind === "running") {
      assert.equal(final.phase.runtime.supplier, "tp1");
      assert.equal(final.phase.runtime.modelId, tp1);
    }
  } finally {
    await harness.cleanup();
  }
});

test("in-place switch then definite send rejection keeps the actually-applied runtime on the terminal record", async () => {
  const newestDeepSeek = "deepseek-v4.1-flash-1214";
  const newestId = (supplier: string) => JSON.stringify([supplier, newestDeepSeek]);
  // 派单 143-A DSH02：旧 qwen 任务返工仍原地迁移到 DeepSeek，借此继续验证已应用运行时在发送拒绝后的保留。
  const legacyModel = "qwen4-max";
  const legacyId = JSON.stringify(["tp1", legacyModel]);
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", newestDeepSeek, ["low", "high", "max"]),
    ],
  });
  try {
    const terminal = makeTerminalJob("applied-runtime-send", { targetModel: legacyModel, requestedThinkingOptionId: "high" });
    if (terminal.phase.kind === "terminal" && terminal.phase.runtime) {
      terminal.phase.runtime.modelId = legacyId;
      terminal.phase.runtime.supplier = "tp1";
    }
    terminal.triedModelIds = [legacyId];
    terminal.triedSuppliers = ["tp1"];
    harness.store.upsertJob(terminal);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-terminal", status: "idle" });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "child-terminal") {
        handle.send = async () => { throw new Error("agent rejected message"); };
      }
      return handle;
    };
    // The replacement must also fail definitely so the rolled-back terminal record stays observable.
    harness.paseo.spawnError = new Error("definite spawn rejection");

    await assert.rejects(
      () => harness.engine.followupJob(
        { jobId: terminal.jobId, prompt: "switch and fail", model: TARGET_MODEL },
        toolContext(harness.paseo),
        harness.settings,
      ),
      /definite spawn rejection/,
    );
    // The daemon really applied the new model to the reused child before the send rejection.
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.agentId, "child-terminal");
    assert.equal(harness.daemon.switched[0]?.modelId, newestId("tp2"));
    const after = harness.store.getJob(terminal.jobId)!;
    assert.equal(after.phase.kind, "terminal");
    if (after.phase.kind === "terminal") {
      assert.equal(after.phase.runtime?.childAgentId, "child-terminal");
      assert.equal(after.phase.runtime?.modelId, newestId("tp2"));
      assert.equal(after.phase.runtime?.supplier, "tp2");
      assert.equal(after.phase.runtime?.thinkingOptionId, "high");
    }
    assert.equal(after.followupCount, 0);
    assert.equal(after.prompt, "original prompt");
  } finally {
    harness.paseo.spawnError = null;
    await harness.cleanup();
  }
});

test("in-place switch then write-ahead save failure keeps the actually-applied runtime on the terminal record", async () => {
  const newestDeepSeek = "deepseek-v4.1-flash-1214";
  const newestId = (supplier: string) => JSON.stringify([supplier, newestDeepSeek]);
  // 派单 143-A DSH02：旧 qwen 任务返工仍原地迁移到 DeepSeek，借此继续验证写前落盘失败时保留已应用运行时。
  const legacyModel = "qwen4-max";
  const legacyId = JSON.stringify(["tp1", legacyModel]);
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("tp1", FLASH_MODEL, ["off", "low", "high", "max"]),
      thinkingModelEntry("tp2", newestDeepSeek, ["low", "high", "max"]),
    ],
  });
  try {
    const terminal = makeTerminalJob("applied-runtime-save", { targetModel: legacyModel, requestedThinkingOptionId: "high" });
    if (terminal.phase.kind === "terminal" && terminal.phase.runtime) {
      terminal.phase.runtime.modelId = legacyId;
      terminal.phase.runtime.supplier = "tp1";
    }
    terminal.triedModelIds = [legacyId];
    terminal.triedSuppliers = ["tp1"];
    harness.store.upsertJob(terminal);
    await harness.store.save();
    harness.paseo.addAgent({ id: "child-terminal", status: "idle" });

    const originalSave = harness.store.save.bind(harness.store);
    let failWriteAheadOnce = true;
    (harness.store as unknown as { save: typeof harness.store.save }).save = async (...args) => {
      if (failWriteAheadOnce) {
        failWriteAheadOnce = false;
        throw new Error("disk full");
      }
      return originalSave(...args);
    };

    await assert.rejects(
      () => harness.engine.followupJob(
        { jobId: terminal.jobId, prompt: "switch and fail", model: TARGET_MODEL },
        toolContext(harness.paseo),
        harness.settings,
      ),
      /disk full/,
    );
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal(harness.daemon.switched[0]?.modelId, newestId("tp2"));
    const after = harness.store.getJob(terminal.jobId)!;
    assert.equal(after.phase.kind, "terminal");
    if (after.phase.kind === "terminal") {
      assert.equal(after.phase.runtime?.childAgentId, "child-terminal");
      assert.equal(after.phase.runtime?.modelId, newestId("tp2"));
      assert.equal(after.phase.runtime?.supplier, "tp2");
      assert.equal(after.phase.runtime?.thinkingOptionId, "high");
    }
    assert.equal(after.followupCount, 0);
  } finally {
    await harness.cleanup();
  }
});

test("handleAgentCloseAfter reconciles on a fresh withPaseoApi handle instead of the stale captured one", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "close-fresh", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "closed";
    child.activeTurn = null;
    child.archivedAt = new Date().toISOString();

    // The captured handle is stale: any ref access through it throws, so a reconcile using it
    // could never converge the job.
    const baseApi = harness.api as unknown as { agents: Record<string, unknown> };
    const staleApi = {
      ...(harness.api as unknown as Record<string, unknown>),
      agents: {
        ...baseApi.agents,
        ref: () => { throw new Error("stale handle closed by host"); },
      },
    } as unknown as PaseoApi;
    let freshCalls = 0;
    harness.daemon.withPaseoApi = async (run) => {
      freshCalls += 1;
      return run(harness.api, new AbortController().signal);
    };

    harness.engine.handleAgentCloseAfter(hookAgent(child), staleApi, () => harness.settings, 10);
    await waitFor(() => harness.store.getJob(jobId)?.phase.kind === "terminal");
    assert.equal(freshCalls, 1);
    const settled = harness.store.getJob(jobId)!;
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "canceled");
  } finally {
    await harness.cleanup();
  }
});

test("handleAgentCloseAfter falls back to the captured handle without withPaseoApi or when acquisition fails", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "close-fallback", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "closed";
    child.activeTurn = null;
    child.archivedAt = new Date().toISOString();

    // Pure stub daemon without withPaseoApi: the captured handle is the only path.
    harness.engine.handleAgentCloseAfter(hookAgent(child), harness.api, () => harness.settings, 10);
    await waitFor(() => harness.store.getJob(jobId)?.phase.kind === "terminal");
    const settled = harness.store.getJob(jobId)!;
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "canceled");
  } finally {
    await harness.cleanup();
  }

  const failingHarness = await createEngineHarness();
  try {
    const dispatched = await failingHarness.engine.dispatchJob({ title: "close-acquire-fail", prompt: "task" }, toolContext(failingHarness.paseo), failingHarness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = failingHarness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = failingHarness.paseo.agents.get(childId)!;
    child.status = "closed";
    child.activeTurn = null;
    child.archivedAt = new Date().toISOString();

    let acquireAttempts = 0;
    failingHarness.daemon.withPaseoApi = async () => {
      acquireAttempts += 1;
      throw new Error("daemon connect failed");
    };
    failingHarness.engine.handleAgentCloseAfter(hookAgent(child), failingHarness.api, () => failingHarness.settings, 10);
    await waitFor(() => failingHarness.store.getJob(jobId)?.phase.kind === "terminal");
    assert.equal(acquireAttempts, 1);
    const settled = failingHarness.store.getJob(jobId)!;
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "canceled");
  } finally {
    await failingHarness.cleanup();
  }
});

test("background recovery budget expiry during replacement spawn keeps spawning and never cancels the job", async () => {
  const harness = await createEngineHarness();
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "budget-spawn", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();

    // Force the replacement path (in-place switch fails) and hold the create RPC until the
    // background recovery budget aborts it.
    harness.daemon.failSwitch = true;
    const spawnGate = new Promise<void>((_resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("recovery budget expired"), { name: "AbortError", code: "ABORT_ERR" })),
        { once: true },
      );
    });
    spawnGate.catch(() => undefined);
    harness.paseo.spawnGate = spawnGate;

    const reconciling = harness.engine.reconcile(harness.api, harness.settings, {
      force: true, jobId, reconcileFresh: true, signal: controller.signal,
    });
    // The initial dispatch already created one child; the replacement spawn is the second create.
    await waitFor(() => harness.paseo.created.length >= 2);
    controller.abort();
    await reconciling;

    // The job must stay tracked as spawning with a short recheck — never canceling/terminal.
    // R224: the write-ahead spawning phase already carried recheckAt; after the recovery budget
    // aborts, no stale post-abort mutation (e.g. lastError) is committed.
    const retained = harness.store.getJob(jobId)!;
    assert.equal(retained.phase.kind, "spawning");
    assert.equal(retained.lastError, null, "no stale post-abort commit may mutate the job after the recovery budget expired");
    if (retained.phase.kind === "spawning") {
      assert.ok(typeof retained.phase.recheckAt === "number");
      assert.ok(retained.phase.recheckAt! <= Date.now() + 5_500);
      assert.ok(retained.phase.recheckAt! > Date.now() - 1_000);
    }
    assert.equal(retained.attempts, 2);

    // The daemon may really have created the child before the budget expired: the next reconcile
    // pass must bind it instead of losing the task.
    harness.paseo.spawnGate = null;
    harness.paseo.addAgent({
      id: "late-budget-child",
      status: "running",
      labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": jobId, "dsh-orchestrator.attempt": "2" },
      metadata: { "dsh-orchestrator.jobId": jobId, "dsh-orchestrator.attempt": "2" },
    });
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const bound = harness.store.getJob(jobId)!;
    assert.equal(bound.phase.kind, "running");
    if (bound.phase.kind === "running") assert.equal(bound.phase.runtime.childAgentId, "late-budget-child");
  } finally {
    harness.daemon.failSwitch = false;
    harness.paseo.spawnGate = null;
    await harness.cleanup();
  }
});

test("background recovery budget expiry during resume send leaves the persisted write-ahead running state untouched without a stale commit", async () => {
  const harness = await createEngineHarness();
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "budget-send", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();

    // The in-place switch succeeds; the resume send then hangs until the budget aborts it.
    let sendCalls = 0;
    const sendGate = new Promise<void>((_resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("recovery budget expired"), { name: "AbortError", code: "ABORT_ERR" })),
        { once: true },
      );
    });
    sendGate.catch(() => undefined);
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        handle.send = async () => {
          sendCalls += 1;
          await sendGate;
        };
      }
      return handle;
    };

    const reconciling = harness.engine.reconcile(harness.api, harness.settings, {
      force: true, jobId, reconcileFresh: true, signal: controller.signal,
    });
    await waitFor(() => sendCalls >= 1);
    controller.abort();
    await reconciling;

    // R224: the write-ahead running state (new supplier, pendingTimelineCheck, recheckAt) survives
    // untouched. The abort handler must not commit a stale lastError or any other post-abort mutation.
    const retained = harness.store.getJob(jobId)!;
    assert.equal(retained.phase.kind, "running");
    assert.equal(retained.lastError, null, "no stale post-abort commit may record an error after the recovery budget expired");
    if (retained.phase.kind === "running") {
      assert.equal(retained.phase.runtime.supplier, "tp2");
      assert.equal(retained.phase.pendingTimelineCheck, true);
      assert.ok(typeof retained.phase.recheckAt === "number");
    }

    // The next recovery pass settles the job normally once the child's real output is readable.
    child.status = "idle";
    child.activeTurn = null;
    child.lastError = "";
    const resumeMessageId = retained.phase.kind === "running" ? retained.phase.resumeMessageId : null;
    assert.ok(resumeMessageId);
    child.timeline = assistantTimeline(resumeMessageId!, "recovered final answer");
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "completed");
  } finally {
    await harness.cleanup();
  }
});

test("notification retry entering the job lock with an aborted signal consumes no attempts", async () => {
  let onChangedCount = 0;
  const harness = await createEngineHarness({
    notifyRetryDelaysMs: [30],
    onChanged: () => { onChangedCount += 1; },
  });
  try {
    let staleSends = 0;
    const staleApi = parentSendFailingApi(harness.paseo, () => { staleSends += 1; });
    const freshApi = harness.paseo.asApi();
    // The fresh connection's budget is already expired when the retry timer fires.
    harness.daemon.withPaseoApi = async (run) => {
      const expired = new AbortController();
      expired.abort();
      return run(freshApi, expired.signal);
    };

    const dispatched = await harness.engine.dispatchJob({ title: "notify-aborted", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "finished");
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: staleApi, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const terminal = harness.store.getJob(jobId)!;
    assert.equal(terminal.phase.kind, "terminal");
    if (terminal.phase.kind === "terminal") assert.equal(terminal.phase.notification?.attempts, 1);
    assert.equal(staleSends, 1);
    const changedBeforeRetry = onChangedCount;

    // The aborted retry must hand the long tail back to the recovery scheduler without burning
    // an attempt on the dead handle.
    await waitFor(() => onChangedCount > changedBeforeRetry);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "terminal");
    if (after.phase.kind === "terminal") {
      assert.equal(after.phase.notification?.attempts, 1);
      assert.equal(after.phase.notificationFailedAt, null);
    }
    assert.equal(staleSends, 1);
    assert.equal(harness.paseo.sends.some((send) => send.agentId === "parent-1"), false);
    assert.ok(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }).includes(`${jobId}|terminal`));
  } finally {
    await harness.cleanup();
  }
});

test("clearTransientStateForReset disarms notify timers and re-exposes pending notifications to recovery", async () => {
  let onChangedCount = 0;
  const harness = await createEngineHarness({
    notifyRetryDelaysMs: [5_000],
    onChanged: () => { onChangedCount += 1; },
  });
  try {
    const staleApi = parentSendFailingApi(harness.paseo, () => undefined);
    const dispatched = await harness.engine.dispatchJob({ title: "reset-timers", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "finished");
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: staleApi, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    // The armed local retry timer shields the job from the recovery signature.
    assert.equal(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }), "");
    const changedBeforeReset = onChangedCount;

    harness.engine.clearTransientStateForReset();

    assert.ok(onChangedCount > changedBeforeReset);
    assert.ok(harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true }).includes(`${jobId}|terminal`));
  } finally {
    await harness.cleanup();
  }
});

test("resetEpoch: a reconcile suspended on the child probe never resurrects the job after reset", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "reset-reconcile", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;

    // Suspend the reconcile inside the child probe RPC.
    let probeStarted = false;
    let releaseProbe!: (snapshot: { agent: FakeAgentState; project: null }) => void;
    const probeGate = new Promise<{ agent: FakeAgentState; project: null }>((resolve) => { releaseProbe = resolve; });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        handle.refresh = () => { probeStarted = true; return probeGate; };
      }
      return handle;
    };

    const reconcilePromise = harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    await waitFor(() => probeStarted);

    // The reset lands while the reconcile is suspended: epoch bump + store wipe.
    harness.engine.clearTransientStateForReset();
    await harness.store.resetAfterCorruption();

    // This snapshot would normally terminate the job (archived child). After the reset the
    // resumed coroutine must drop it instead of writing the pre-reset job back into the store.
    child.archivedAt = new Date().toISOString();
    releaseProbe({ agent: child, project: null });
    const changed = await reconcilePromise;
    assert.equal(changed, 0);
    assert.equal(harness.store.getJob(jobId), undefined);
    assert.deepEqual(harness.store.listJobs(), []);
  } finally {
    await harness.cleanup();
  }
});

test("resetEpoch: a failover suspended on the in-place switch never resurrects the job after reset", async () => {
  let switchStarted = false;
  let releaseSwitch!: () => void;
  const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
  const harness = await createEngineHarness();
  try {
    harness.daemon.onSwitch = async () => { switchStarted = true; await switchGate; };
    const dispatched = await harness.engine.dispatchJob({ title: "reset-failover", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;

    // A 429 turn failure drives the failover into the gated in-place switch.
    const turnPromise = harness.engine.handleTurnAfter(
      {
        agent: hookAgent(child),
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } },
      },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    await waitFor(() => switchStarted);

    harness.engine.clearTransientStateForReset();
    await harness.store.resetAfterCorruption();
    releaseSwitch();
    await turnPromise;

    // Neither the write-ahead running phase nor a terminal settlement may reappear in the store.
    assert.equal(harness.store.getJob(jobId), undefined);
    assert.deepEqual(harness.store.listJobs(), []);
  } finally {
    releaseSwitch();
    await harness.cleanup();
  }
});

test("archiveAgent returns false when both archive and refresh time out, and true when refresh confirms archival", async () => {
  const harness = await createEngineHarness();
  try {
    const jobId = "archive-double-timeout";
    const seed = makeTerminalJob(jobId, {
      phase: { kind: "canceling", childAgentId: "child-archive-hang", runtime: null, pendingArchiveChildIds: [], recheckAt: null },
    });
    harness.store.upsertJob(seed);
    const hangAgent = harness.paseo.addAgent({ id: "child-archive-hang", status: "idle" });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "child-archive-hang") {
        // Both RPCs hang past their race budgets: archive 5s, refresh 3s.
        handle.archive = () => new Promise<never>(() => {});
        handle.refresh = () => new Promise<never>(() => {});
      }
      return handle;
    };

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const retained = harness.store.getJob(jobId)!;
    // Missing evidence must never be reported as "archived": the job stays canceling with a defer.
    assert.equal(retained.phase.kind, "canceling");
    if (retained.phase.kind === "canceling") {
      assert.ok(typeof retained.phase.recheckAt === "number");
      assert.ok(retained.phase.recheckAt! > Date.now() + 10_000);
    }

    // Positive control: archive fails fast but refresh confirms archivedAt -> terminal canceled.
    hangAgent.archivedAt = new Date().toISOString();
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "child-archive-hang") {
        handle.archive = async () => { throw new Error("archive rpc failed"); };
      }
      return handle;
    };
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "canceled");
  } finally {
    await harness.cleanup();
  }
});

test("a turn ending on a failed tool call without a final reply settles as failed, not completed", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "tool-failure", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    const promptMessageId = job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "";
    child.timeline = [
      { turnId: "turn-1", seqEnd: 1, item: { type: "user_message", messageId: promptMessageId } },
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "failed", name: "bash", error: "ENOENT: no such file or directory" } },
    ];
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "failed");
      assert.match(settled.lastError ?? "", /ENOENT/);
    }
  } finally {
    await harness.cleanup();
  }
});

test("resetEpoch: handleTurnAfter suspended on timeline inspection never resurrects the job after reset", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "reset-turn-after", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    const promptMessageId = job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "";
    child.timeline = assistantTimeline(promptMessageId, "completed answer before reset");

    // Suspend handleTurnAfter inside inspectAttemptTimeline's timeline fetch.
    let timelineStarted = false;
    let releaseTimeline!: (entries: FakeAgentState["timeline"]) => void;
    const timelineGate = new Promise<FakeAgentState["timeline"]>((resolve) => { releaseTimeline = resolve; });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        handle.timeline.refetch = () => {
          timelineStarted = true;
          return timelineGate.then((entries) => ({ entries }));
        };
      }
      return handle;
    };

    const turnPromise = harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    await waitFor(() => timelineStarted);

    harness.engine.clearTransientStateForReset();
    await harness.store.resetAfterCorruption();

    releaseTimeline(child.timeline);
    await turnPromise;

    assert.equal(harness.store.getJob(jobId), undefined);
    assert.deepEqual(harness.store.listJobs(), []);
    assert.equal(harness.paseo.sends.some((send) => send.agentId === "parent-1"), false);
  } finally {
    await harness.cleanup();
  }
});

test("resetEpoch: dispatch suspended on child spawn cancels, never resurrects the job, and archives the orphan", async () => {
  let releaseSpawn!: () => void;
  const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  const harness = await createEngineHarness({ spawnGate });
  try {
    // Record every archive RPC while delegating to the fake's real archive implementation.
    const archivedIds: string[] = [];
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      const original = handle.archive as unknown as (() => Promise<unknown>) | undefined;
      handle.archive = (async () => {
        archivedIds.push(id);
        return original ? original.call(handle) : true;
      }) as typeof handle.archive;
      return handle;
    };
    const beforeIds = new Set(harness.paseo.agents.keys());

    const dispatchPromise = harness.engine.dispatchJob(
      { title: "reset-spawn", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    await waitFor(() => harness.paseo.created.length >= 1);

    // The reset lands while the create RPC is suspended: epoch bump + store wipe.
    harness.engine.clearTransientStateForReset();
    await harness.store.resetAfterCorruption();
    releaseSpawn();
    const result = await dispatchPromise;

    assert.equal(result.status, "canceled");
    assert.equal(result.status === "canceled" ? result.message : "", "任务在创建子代理期间因状态重置已取消。");
    // The pre-reset spawning job must not be written back into the freshly cleared store.
    assert.deepEqual(harness.store.listJobs(), []);
    // The child really was created while the spawn was suspended: it must be archived as an orphan.
    const newIds = [...harness.paseo.agents.keys()].filter((id) => !beforeIds.has(id));
    assert.equal(newIds.length, 1);
    assert.ok(archivedIds.includes(newIds[0]!), "the orphaned child agent must be archived");
  } finally {
    releaseSpawn();
    await harness.cleanup();
  }
});

test("resetEpoch: flushNotifications suspended on the parent send never resurrects the terminal job or re-arms the retry timer", async () => {
  const harness = await createEngineHarness({ notifyRetryDelaysMs: [30] });
  let sendAttempts = 0;
  let releaseSend: (() => void) | undefined;
  try {
    const seed = makeTerminalJob("reset-flush-job");
    if (seed.phase.kind === "terminal") {
      seed.phase.notification = {
        parentAgentId: "parent-1",
        sourceAgentId: "child-terminal",
        text: "notify after reset",
        messageId: "msg-reset-flush",
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
      };
    }
    harness.store.upsertJob(seed);
    await harness.store.save();

    // Suspend the flush delivery inside the parent notification send RPC.
    const sendGate = new Promise<void>((_resolve, reject) => {
      releaseSend = () => reject(new Error("stale handle closed by host"));
    });
    sendGate.catch(() => undefined);
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === "parent-1") {
        handle.send = async () => {
          sendAttempts += 1;
          await sendGate;
        };
      }
      return handle;
    };

    const reconcilePromise = harness.engine.reconcile(harness.api, harness.settings, { force: true });
    await waitFor(() => sendAttempts >= 1);

    // The reset lands while the send is suspended; the late rejection must not burn an attempt,
    // commit the pre-reset terminal job back into the cleared store, or arm a retry timer for it.
    harness.engine.clearTransientStateForReset();
    await harness.store.resetAfterCorruption();
    releaseSend!();
    const changed = await reconcilePromise;

    assert.equal(changed, 0);
    assert.equal(sendAttempts, 1);
    assert.equal(harness.store.getJob(seed.jobId), undefined);
    assert.deepEqual(harness.store.listJobs(), []);
    assert.equal(harness.paseo.sends.some((send) => send.agentId === "parent-1"), false);

    // Past the retry delay nothing may fire again for the wiped job.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(sendAttempts, 1);
    assert.deepEqual(harness.store.listJobs(), []);
  } finally {
    releaseSend?.();
    await harness.cleanup();
  }
});

test("an early turn recorded during spawn is discarded on cancel-terminate; a reused jobId dispatches without a stale recheck", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-early-cancel-"));
  const store = new StateStore(join(dir, "state.json"));
  await store.load();
  const paseo = new FakePaseo();
  paseo.addAgent({ id: "parent-1", status: "idle" });
  paseo.models = [modelEntry("tp1"), modelEntry("tp2")];
  let rejectSpawn!: (error: Error) => void;
  paseo.spawnGate = new Promise<void>((_resolve, reject) => { rejectSpawn = reject; });
  // 与 :1008/:1090/:2486 同款防护：waitForJob 以 5ms 轮询内存状态，spawning 可见时真实 fs 落盘
  // （engine.ts:860）可能尚未完成、create 还未 await spawnGate（helpers.ts:92）；此时 rejectSpawn
  // 会让 gate promise 以无处理器状态拒绝，被 node:test 记为未处理拒绝而误杀测试。no-op catch 不改变
  // 引擎对拒绝的消费与任何断言。
  paseo.spawnGate.catch(() => undefined);
  const daemon = new FakeDaemon();
  const catalog = new ModelCatalogCache(0);
  const engine = new DshOrchestrator({
    store, catalog, daemon: daemon as never,
    randomId: () => "job-reused",
    notifyRetryDelaysMs: [5, 5],
    rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
  });
  try {
    const api = paseo.asApi();
    const controller = new AbortController();
    const dispatchPromise = engine.dispatchJob(
      { title: "early-cancel", prompt: "task" },
      toolContext(paseo, {}, controller.signal),
      DEFAULT_SETTINGS,
    );
    await waitForJob(store, (job) => job.jobId === "job-reused" && job.phase.kind === "spawning");

    // An early turn lands while the create RPC is suspended: it is remembered for the post-bind recheck.
    const earlyAgent = paseo.addAgent({ id: "early-child", status: "idle", metadata: { "dsh-orchestrator.jobId": "job-reused" } });
    await engine.handleTurnAfter(
      { agent: hookAgent(earlyAgent), turnId: "early-turn", outcome: { kind: "completed" } },
      { paseo: api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      DEFAULT_SETTINGS,
    );

    // User cancel during spawn retains a canceling record; reconcile then terminates it. The
    // terminate path must drop the pending early-turn record together with the job.
    controller.abort();
    rejectSpawn(new Error("spawn rejected after cancel"));
    const canceled = await dispatchPromise;
    assert.equal(canceled.status, "canceled");
    assert.equal(store.getJob("job-reused")?.phase.kind, "canceling");
    await engine.reconcile(api, DEFAULT_SETTINGS, { force: true, jobId: "job-reused" });
    const settled = store.getJob("job-reused")!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "canceled");

    // A brand-new dispatch reusing the same jobId must not inherit the stale early-turn flag.
    paseo.spawnGate = null;
    const redispatched = await engine.dispatchJob({ title: "reuse", prompt: "task again" }, toolContext(paseo), DEFAULT_SETTINGS);
    assert.equal(redispatched.status, "dispatched");
    assert.equal(redispatched.jobId, "job-reused");
    const bound = store.getJob("job-reused")!;
    assert.equal(bound.phase.kind, "running");
    if (bound.phase.kind === "running") {
      assert.equal(bound.phase.pendingTimelineCheck, false);
      assert.equal(bound.phase.recheckAt, null);
    }
  } finally {
    await engine.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("clearTransientStateForReset discards pending early-turn records: a post-reset dispatch with the same jobId binds cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-early-reset-"));
  const store = new StateStore(join(dir, "state.json"));
  await store.load();
  const paseo = new FakePaseo();
  paseo.addAgent({ id: "parent-1", status: "idle" });
  paseo.models = [modelEntry("tp1"), modelEntry("tp2")];
  let releaseSpawn!: () => void;
  const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  paseo.spawnGate = spawnGate;
  const daemon = new FakeDaemon();
  const catalog = new ModelCatalogCache(0);
  const engine = new DshOrchestrator({
    store, catalog, daemon: daemon as never,
    randomId: () => "job-reused",
    notifyRetryDelaysMs: [5, 5],
    rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
  });
  try {
    const api = paseo.asApi();
    const dispatchPromise = engine.dispatchJob({ title: "early-reset", prompt: "task" }, toolContext(paseo), DEFAULT_SETTINGS);
    await waitFor(() => paseo.created.length >= 1);
    const earlyAgent = paseo.addAgent({ id: "early-child", status: "idle", metadata: { "dsh-orchestrator.jobId": "job-reused" } });
    await engine.handleTurnAfter(
      { agent: hookAgent(earlyAgent), turnId: "early-turn", outcome: { kind: "completed" } },
      { paseo: api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      DEFAULT_SETTINGS,
    );

    // The reset lands while the spawn is suspended and an early-turn record is pending.
    engine.clearTransientStateForReset();
    await store.resetAfterCorruption();
    releaseSpawn();
    const result = await dispatchPromise;
    assert.equal(result.status, "canceled");
    assert.deepEqual(store.listJobs(), []);

    // The next dispatch reuses the same jobId: the cleared record must not flag a stale recheck.
    paseo.spawnGate = null;
    const dispatched = await engine.dispatchJob({ title: "after-reset", prompt: "task" }, toolContext(paseo), DEFAULT_SETTINGS);
    assert.equal(dispatched.status, "dispatched");
    assert.equal(dispatched.jobId, "job-reused");
    const bound = store.getJob("job-reused")!;
    assert.equal(bound.phase.kind, "running");
    if (bound.phase.kind === "running") {
      assert.equal(bound.phase.pendingTimelineCheck, false);
      assert.equal(bound.phase.recheckAt, null);
    }
  } finally {
    releaseSpawn();
    await engine.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a #resolveDirectory throw during replacement spawn never leaks #spawning: recovery sees and settles the job again", async () => {
  let currentNow = 1_800_000_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  const root = await mkdtemp(join(tmpdir(), "dsh-ws-resolve-"));
  try {
    harness.paseo.workspaceDirectories.set("ws-1", root);
    const dispatched = await harness.engine.dispatchJob(
      { title: "resolve-throw", prompt: "task" },
      toolContext(harness.paseo, { workspaceId: "ws-1", cwd: root }),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.workspaceId, "ws-1");
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    harness.daemon.failSwitch = true;

    // Sabotage the workspace ref AFTER dispatch: #resolveDirectory inside #spawnReplacement throws
    // an uncertain transport error before the replacement child is created.
    const originalRef = harness.paseo.workspacesApi.ref;
    harness.paseo.workspacesApi.ref = () => {
      throw Object.assign(new Error("workspace probe connection reset"), { code: "ECONNRESET" });
    };

    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    // The uncertain branch retains the spawning phase (recheckAt stays null: the recovery
    // scheduler owns the next wake-up) instead of leaking the #spawning guard on the throw path.
    const retained = harness.store.getJob(jobId)!;
    assert.equal(retained.phase.kind, "spawning");
    if (retained.phase.kind === "spawning") {
      assert.equal(retained.phase.recheckAt, null);
    }

    // The job must appear in the recovery signature immediately: a leaked #spawning entry would
    // shield it from every future reconcile and recovery wake-up.
    const signature = harness.engine.recoveryWorkSignature({ includeAllRunning: false, allowFailover: true, nowMs: currentNow });
    assert.ok(signature.includes(`${jobId}|spawning|`), `recovery must see the job again, got: ${signature}`);

    // And reconcile settles it end-to-end once the 60s bind window expires.
    harness.paseo.workspacesApi.ref = originalRef;
    currentNow += 61_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });
    const settled = harness.store.getJob(jobId)!;
    assert.equal(settled.phase.kind, "terminal");
    if (settled.phase.kind === "terminal") assert.equal(settled.phase.status, "failed");
  } finally {
    await harness.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("resetEpoch: dispatch suspended during initial store.save cancels cleanly without surfacing generation-changed abort", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-save-reset-"));
  let releaseFirstSave!: () => void;
  let markFirstSaveEntered!: () => void;
  const firstSaveEntered = new Promise<void>((resolve) => { markFirstSaveEntered = resolve; });
  const firstSaveGate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
  let blockedOnce = false;
  const store = new StateStore(join(dir, "state.json"), {
    writeFile: async (path, data, encoding) => {
      if (!blockedOnce && path.endsWith(".tmp")) {
        blockedOnce = true;
        markFirstSaveEntered();
        await firstSaveGate;
      }
      await writeFile(path, data, encoding);
    },
  });
  await store.load();
  const paseo = new FakePaseo();
  paseo.addAgent({ id: "parent-1", status: "idle" });
  paseo.models = [modelEntry("tp1")];
  const daemon = new FakeDaemon();
  const catalog = new ModelCatalogCache(0);
  const engine = new DshOrchestrator({
    store, catalog, daemon: daemon as never,
    randomId: () => "job-save-reset",
    notifyRetryDelaysMs: [5, 5],
    rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
  });
  try {
    const dispatchPromise = engine.dispatchJob({ title: "save-reset", prompt: "task" }, toolContext(paseo), DEFAULT_SETTINGS);
    await firstSaveEntered;

    // Trigger reset while the initial save is mid-flight so beforeRename throws generation-changed.
    engine.clearTransientStateForReset();
    const resetPromise = store.resetAfterCorruption();
    releaseFirstSave();

    const [result] = await Promise.all([dispatchPromise, resetPromise]);
    assert.equal(result.status, "canceled");
    assert.equal(result.status === "canceled" ? result.message : "", "任务在派发落盘期间因状态重置已取消。");
    assert.deepEqual(store.listJobs(), []);
    assert.equal(paseo.created.length, 0);

    // Subsequent dispatch after reset succeeds cleanly without leaking #spawning.
    const next = await engine.dispatchJob({ title: "after-save-reset", prompt: "task" }, toolContext(paseo), DEFAULT_SETTINGS);
    assert.equal(next.status, "dispatched");
  } finally {
    releaseFirstSave();
    await engine.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("E1 failover keeps full followup execution prompt across both in-place resume and replacement spawn", async () => {
  const harness = await createEngineHarness({
    models: [modelEntry("tp1"), modelEntry("tp2"), modelEntry("tp3")],
  });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "e1-task", prompt: "初始核心需求" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const firstChildId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const firstChild = harness.paseo.agents.get(firstChildId)!;
    firstChild.timeline = assistantTimeline(
      job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "",
      "initial done",
    );
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(firstChild), turnId: "turn-1", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    firstChild.status = "idle";
    firstChild.activeTurn = null;

    // Follow-up round 1 completes normally.
    const round1 = await harness.engine.followupJob(
      { jobId, prompt: "第1轮验收返工：补充边界检查" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(round1.status, "dispatched");
    const r1Job = harness.store.getJob(jobId)!;
    firstChild.timeline = assistantTimeline(
      r1Job.phase.kind === "running" ? r1Job.phase.activeAttempt.promptMessageId : "",
      "round1 done",
    );
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(firstChild), turnId: "turn-2", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    firstChild.status = "idle";
    firstChild.activeTurn = null;

    // Follow-up round 2 encounters 429 and fails over IN PLACE to tp2.
    const round2 = await harness.engine.followupJob(
      { jobId, prompt: "第2轮验收返工：修正错误码格式" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(round2.status, "dispatched");
    const sendsBeforeResume = harness.paseo.sends.length;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(firstChild), turnId: "turn-3", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const resumeSend = harness.paseo.sends.slice(sendsBeforeResume).find((entry) => entry.agentId === firstChildId);
    assert.ok(resumeSend, "in-place failover must send resume prompt");
    assert.match(resumeSend.text, /初始核心需求/);
    assert.match(resumeSend.text, /第1轮验收返工：补充边界检查/);
    assert.match(resumeSend.text, /第2轮验收返工：修正错误码格式/);

    // Next 429 fails in-place switch and spawns a REPLACEMENT child on tp3: replacement prompt must keep all follow-ups.
    harness.daemon.failSwitch = true;
    const createdBeforeReplacement = harness.paseo.created.length;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(firstChild), turnId: "turn-4", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const replacementCreated = harness.paseo.created[createdBeforeReplacement];
    assert.ok(replacementCreated, "replacement failover must spawn a new child");
    const replacementPrompt = String(replacementCreated.prompt ?? "");
    assert.match(replacementPrompt, /初始核心需求/);
    assert.match(replacementPrompt, /第1轮验收返工：补充边界检查/);
    assert.match(replacementPrompt, /第2轮验收返工：修正错误码格式/);
  } finally {
    await harness.cleanup();
  }
});

test("E2 followup only consumes firstHop reset on actual bind success: second-hop success resets triedModelIds", async () => {
  const harness = await createEngineHarness({
    models: [modelEntry("tp1"), modelEntry("tp2"), modelEntry("tp3")],
  });
  try {
    const tp1 = targetModelId("tp1");
    const tp2 = targetModelId("tp2");
    const tp3 = targetModelId("tp3");

    // Seed a terminal job whose prior round failed over from tp1 -> tp2; both are in triedModelIds.
    const seed = makeTerminalJob("e2-job", {
      triedModelIds: [tp1, tp2],
      triedSuppliers: ["tp1", "tp2"],
      phase: {
        kind: "terminal",
        status: "completed",
        runtime: { childAgentId: "child-e2", providerId: "dsh-managed", modelId: tp2, supplier: "tp2" },
        finishedAt: Date.now() - 10_000,
        notification: null,
        notificationFailedAt: null,
        notificationError: null,
      },
    });
    harness.paseo.addAgent({ id: "child-e2", status: "idle" });
    tripBreaker(harness.store, "tp1");
    harness.store.upsertJob(seed);
    await harness.store.save();

    // Force hop 1 (preferred tp2) to fail both in-place send AND replacement spawn with 429.
    const origRef = harness.paseo.agentsApi.ref.bind(harness.paseo.agentsApi);
    harness.paseo.agentsApi.ref = (agentId: string) => {
      const handle = origRef(agentId);
      if (agentId !== "child-e2") return handle;
      return {
        ...handle,
        send: async () => {
          throw new Error("429 upstream overloaded on tp2");
        },
      };
    };
    const origCreate = harness.paseo.agentsApi.create.bind(harness.paseo.agentsApi);
    let rejectFirstReplacement = true;
    harness.paseo.agentsApi.create = async (opts: Record<string, unknown>) => {
      if (rejectFirstReplacement) {
        rejectFirstReplacement = false;
        throw new Error("429 quota exceeded on tp2");
      }
      return origCreate(opts);
    };

    const res = await harness.engine.followupJob(
      { jobId: "e2-job", prompt: "second hop should still reset" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(res.status, "dispatched");
    if (res.status === "dispatched") {
      assert.equal(res.modelId, tp3);
    }

    // Because hop 1 (tp2) rolled back, firstHop stayed true and hop 2 (tp3) cleared stale tp1 from triedModelIds.
    const bound = harness.store.getJob("e2-job")!;
    assert.deepEqual(bound.triedModelIds, [tp3]);

    // After tp1 recovers to closed, a subsequent 429 on tp3 fails over back to tp1.
    delete harness.store.current.breakers[tp1];
    const child3Id = bound.phase.kind === "running" ? bound.phase.runtime.childAgentId : "";
    const child3 = harness.paseo.agents.get(child3Id)!;
    harness.daemon.failSwitch = false;
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child3), turnId: "turn-e2-3", outcome: { kind: "failed", error: { message: "429 too many requests" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const failedOver = harness.store.getJob("e2-job")!;
    assert.equal(failedOver.phase.kind, "running");
    if (failedOver.phase.kind === "running") {
      assert.equal(failedOver.phase.runtime.modelId, tp1);
    }
  } finally {
    await harness.cleanup();
  }
});

test("E3 shared #admit enforces MAX_INFLIGHT atomically across interleaved dispatchJob and followupJob calls", async () => {
  const harness = await createEngineHarness();
  try {
    const tp1 = targetModelId("tp1");
    // Seed 3 active jobs + 4 completed terminal jobs (7 total, 3 currently in-flight -> 3 slots remaining).
    for (let i = 1; i <= 3; i += 1) {
      harness.store.upsertJob(
        makeTerminalJob(`active-${i}`, {
          phase: {
            kind: "running",
            runtime: { childAgentId: `child-a-${i}`, providerId: "dsh-managed", modelId: tp1, supplier: "tp1" },
            activeAttempt: {
              attempt: 1,
              modelId: tp1,
              supplier: "tp1",
              providerId: "dsh-managed",
              promptMessageId: `msg-a-${i}`,
              startedAt: Date.now(),
              breakerTripCount: 0,
              isProbe: false,
            },
            resumeMessageId: null,
            afterSeq: null,
            priorTurnIds: [],
            pendingTimelineCheck: false,
            recheckAt: null,
          },
        }),
      );
      harness.paseo.addAgent({ id: `child-a-${i}`, status: "running" });
    }
    for (let i = 1; i <= 4; i += 1) {
      const cid = `child-f-${i}`;
      harness.paseo.addAgent({ id: cid, status: "idle" });
      harness.store.upsertJob(
        makeTerminalJob(`follow-${i}`, {
          phase: {
            kind: "terminal",
            status: "completed",
            runtime: { childAgentId: cid, providerId: "dsh-managed", modelId: tp1, supplier: "tp1" },
            finishedAt: Date.now() - 5_000,
            notification: null,
            notificationFailedAt: null,
            notificationError: null,
          },
        }),
      );
    }
    await harness.store.save();

    // Pause both catalog lookup and in-place switch with deferred promises (no sleep) to create exact overlap.
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>((resolve) => { releaseCatalog = resolve; });
    const origListModels = harness.paseo.providersApi.listModels.bind(harness.paseo.providersApi);
    harness.paseo.providersApi.listModels = async () => {
      await catalogGate;
      return origListModels();
    };

    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    harness.daemon.onSwitch = () => switchGate;

    // Peak tracker checks durable inflight jobs never exceed MAX_INFLIGHT (6) at any microtask point.
    let maxObservedDurable = 0;
    const recordPeak = () => {
      const count = harness.store.listJobs().filter((j) => j.phase.kind === "running" || j.phase.kind === "spawning").length;
      if (count > maxObservedDurable) maxObservedDurable = count;
    };

    const promises = [
      harness.engine.followupJob({ jobId: "follow-1", prompt: "r1" }, toolContext(harness.paseo), harness.settings),
      harness.engine.dispatchJob({ title: "d1", prompt: "t1" }, toolContext(harness.paseo), harness.settings),
      harness.engine.followupJob({ jobId: "follow-2", prompt: "r2" }, toolContext(harness.paseo), harness.settings),
      harness.engine.dispatchJob({ title: "d2", prompt: "t2" }, toolContext(harness.paseo), harness.settings),
      harness.engine.followupJob({ jobId: "follow-3", prompt: "r3" }, toolContext(harness.paseo), harness.settings),
      harness.engine.followupJob({ jobId: "follow-4", prompt: "r4" }, toolContext(harness.paseo), harness.settings),
    ];

    // Flush microtasks so all followups settle past refresh/timelineTail and wait on catalogGate alongside dispatches.
    await Promise.resolve();
    await Promise.resolve();
    releaseCatalog();
    await Promise.resolve();
    await Promise.resolve();
    recordPeak();
    releaseSwitch();

    const results = await Promise.all(promises);
    recordPeak();

    const dispatchedCount = results.filter((r) => r.status === "dispatched").length;
    const rateLimitedCount = results.filter((r) => r.status === "rate_limited").length;
    assert.equal(dispatchedCount, 3, `expected exactly 3 admitted slots, results=${JSON.stringify(results.map((r) => r.status))}`);
    assert.equal(rateLimitedCount, 3, `expected exactly 3 rate-limited calls, results=${JSON.stringify(results.map((r) => r.status))}`);
    assert.ok(maxObservedDurable <= 6, `durable in-flight peaked at ${maxObservedDurable} > 6`);
  } finally {
    await harness.cleanup();
  }
});

test("修复5: onAdmitted failure releases the admission slot — MAX_INFLIGHT never fills with phantom jobs", async () => {
  const harness = await createEngineHarness();
  try {
    // Simulate the durable upsert inside #admit's onAdmitted callback throwing. Before the fix,
    // every such failure leaked one permanent #admitted entry; six failures would phantom-fill
    // MAX_INFLIGHT (6) and rate-limit every later dispatch forever.
    const originalUpsert = harness.store.upsertJob.bind(harness.store);
    let failUpsert = true;
    harness.store.upsertJob = (job) => {
      if (failUpsert) throw new Error("simulated durable upsert failure");
      originalUpsert(job);
    };

    for (let i = 0; i < 6; i += 1) {
      await assert.rejects(
        () =>
          harness.engine.dispatchJob(
            { title: `admit-fail-${i}`, prompt: "do work" },
            toolContext(harness.paseo),
            harness.settings,
          ),
        /simulated durable upsert failure/,
      );
    }
    assert.equal(harness.store.listJobs().length, 0, "failed admissions must not leave durable jobs");

    // Restore the store: a fresh dispatch must still be admitted (no phantom slot occupied).
    failUpsert = false;
    const result = await harness.engine.dispatchJob(
      { title: "after-failures", prompt: "do work" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(
      result.status,
      "dispatched",
      `admission leaked after onAdmitted failures: ${JSON.stringify(result)}`,
    );
  } finally {
    await harness.cleanup();
  }
});

test("handleBeforeAgentCreate remaps a model whose supplier left the catalog to the same model of another supplier", async () => {
  const harness = await createEngineHarness({
    models: [
      thinkingModelEntry("ali2", "qwen4-max", ["low", "high"]),
      thinkingModelEntry("tp2", "glm-5.3", ["low", "high", "max"]),
    ],
  });
  const request = (provider: string, model?: string) =>
    ({ config: { provider, cwd: process.cwd(), ...(model !== undefined ? { model } : {}) }, metadata: {} }) as never;
  try {
    const stale = await harness.engine.handleBeforeAgentCreate(request("dsh-managed", '["ali1","qwen4-max"]'), harness.api, harness.settings);
    assert.equal(stale?.config.model, '["ali2","qwen4-max"]');
    assert.equal(stale?.config.thinkingOptionId, "high");

    const inline = await harness.engine.handleBeforeAgentCreate(request('dsh-managed/["ali1","qwen4-max"]'), harness.api, harness.settings);
    assert.equal(inline?.config.provider, 'dsh-managed/["ali2","qwen4-max"]');

    // The remap is a correctness fix, independent of the manual create guard.
    const unguarded = await harness.engine.handleBeforeAgentCreate(
      request("dsh-managed", '["ali1","qwen4-max"]'),
      harness.api,
      { ...harness.settings, createGuardEnabled: false },
    );
    assert.equal(unguarded?.config.model, '["ali2","qwen4-max"]');

    // A model no supplier offers any more is left for the provider's fail-fast check.
    const gone = await harness.engine.handleBeforeAgentCreate(
      request("dsh-managed", '["ali1","gone-model"]'),
      harness.api,
      { ...harness.settings, enforceManualDeepSeekHigh: false },
    );
    assert.equal(gone, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("DSH-01: upstream_proxy_error 502 ETIMEDOUT short-cools tp1 (no monthly lock) and fails over to tp2", async () => {
  const now = 1_795_900_000_000;
  const harness = await createEngineHarness({ now: () => now });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "proxy-502-failover", prompt: "original task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    const errText = "[HTTP 502 upstream_proxy_error] connect ETIMEDOUT 203.0.113.10:443";

    await harness.engine.handleTurnAfter(
      {
        agent: hookAgent(child),
        turnId: "turn-502",
        outcome: { kind: "failed", error: { message: errText } },
      },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    const breaker = harness.store.current.breakers[targetModelId("tp1")];
    assert.ok(breaker, "tp1 breaker entry must be recorded");
    assert.equal(breaker.state, "open");
    assert.equal(breaker.tripKind, "supplier_unavailable");
    assert.equal(breaker.resetAt, now + 120_000, "must apply 2-minute short cooldown, never monthly quota");
    assert.equal(breaker.lastError, errText);

    const updated = harness.store.getJob(dispatched.jobId)!;
    assert.equal(updated.phase.kind, "running");
    if (updated.phase.kind === "running") {
      assert.equal(updated.phase.runtime.supplier, "tp2");
      assert.equal(updated.phase.runtime.modelId, targetModelId("tp2"));
    }

    const snap = await harness.engine.buildSnapshot(harness.api, harness.settings);
    const tp1 = snap.suppliers.find((item) => item.supplier === "tp1");
    assert.equal(tp1?.state, "open");
    assert.equal(tp1?.tripKind, "supplier_unavailable");
    assert.equal(tp1?.lastError, errText);
    assert.equal(tp1?.resetAt, now + 120_000);
  } finally {
    await harness.cleanup();
  }
});
