// 240-DO-r116-r2 M3 变异击杀（先红后绿）：链锁本身必须真实串行同根异步临界区，且引擎的
// 升级重试准入与 followup 复活提交确实经过链锁观察点（旁路链锁的变异 M3 会使本文件变红）。
import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchInput, DispatchResult, FollowupResult } from "../server/engine.ts";
import type { RawProviderModel } from "../server/models.ts";
import type { JobPhase, ManagedJob } from "../server/state-store.ts";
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
  const phase = job.phase as Extract<JobPhase, { kind: "running" }>;
  const child = harness.paseo.agents.get(phase.runtime.childAgentId)!;
  const turnId = `r116-r2-turn-${++turnCounter}`;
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
  const dispatched = await harness.engine.dispatchJob({ title: "source", prompt: "完成主体任务", thinkingOptionId: "max" }, toolContext(harness.paseo), harness.settings);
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
  return settled;
}

type ChainEvent = { rootJobId: string; phase: "enter" | "exit" };

test("240-DO-r116-r2 M3 wiring: escalation retry admission and followup revival commit both pass through the escalation-chain lock observer", async () => {
  // Retry path: the retry's onAdmitted/replacedBy marking must execute inside the chain lock.
  const retryEvents: ChainEvent[] = [];
  const retryHarness = await createEngineHarness({ models: baseModels(), chainLockObserver: (event: ChainEvent) => retryEvents.push(event) } as never);
  try {
    const sourceJobId = await prepareEscalationSource(retryHarness);
    const failedAttempt = await createCanceledNeverRunAttempt(retryHarness, sourceJobId);
    retryEvents.length = 0;
    const retry = await requestEscalation(retryHarness, sourceJobId, "并发前重试升级，必须经过链锁");
    assert.equal(retry.status, "dispatched", JSON.stringify(retry));
    assert.ok(retryEvents.some((event) => event.rootJobId === sourceJobId && event.phase === "enter"), `retry admission must enter the chain lock: ${JSON.stringify(retryEvents)}`);
    assert.ok(retryEvents.some((event) => event.rootJobId === sourceJobId && event.phase === "exit"), `retry admission must release the chain lock: ${JSON.stringify(retryEvents)}`);
    assert.equal(retryHarness.store.getJob(failedAttempt.jobId)?.replacedBy, retry.jobId);
  } finally {
    retryHarness.paseo.spawnError = null;
    await retryHarness.cleanup();
  }

  // Followup revival path: terminal → spawning commit must execute inside the same chain lock.
  const followEvents: ChainEvent[] = [];
  const followHarness = await createEngineHarness({ models: baseModels(), chainLockObserver: (event: ChainEvent) => followEvents.push(event) } as never);
  try {
    const sourceJobId = await prepareEscalationSource(followHarness);
    const failedAttempt = await createCanceledNeverRunAttempt(followHarness, sourceJobId);
    followEvents.length = 0;
    const followup: FollowupResult = await followHarness.engine.followupJob({ jobId: failedAttempt.jobId, prompt: "让旧尝试正常复活" }, toolContext(followHarness.paseo), followHarness.settings);
    assert.equal(followup.status, "dispatched", JSON.stringify(followup));
    assert.ok(followEvents.some((event) => event.rootJobId === sourceJobId && event.phase === "enter"), `followup revival commit must enter the chain lock: ${JSON.stringify(followEvents)}`);
    assert.ok(followEvents.some((event) => event.rootJobId === sourceJobId && event.phase === "exit"), `followup revival commit must release the chain lock: ${JSON.stringify(followEvents)}`);
    assert.equal(followHarness.store.getJob(failedAttempt.jobId)?.phase.kind, "running");
  } finally {
    followHarness.paseo.spawnError = null;
    await followHarness.cleanup();
  }
});

test("240-DO-r116-r2 M3 primitive: KeyedSerialLock strictly serializes same-key async critical sections in FIFO order", async () => {
  const mod = (await import("../server/engine.ts")) as unknown as Record<string, unknown>;
  const LockCtor = mod.KeyedSerialLock as (new () => { run<T>(key: string, run: () => T | Promise<T>): Promise<T> }) | undefined;
  assert.equal(typeof LockCtor, "function", "engine must export the reusable KeyedSerialLock primitive");
  const lock = new LockCtor!();
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = lock.run("root-escalation", async () => {
    order.push("first:enter");
    await firstGate;
    order.push("first:exit");
    return "one";
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["first:enter"], "first same-key critical section must be running and suspended at its await");

  const second = lock.run("root-escalation", async () => {
    order.push("second:enter");
    order.push("second:exit");
    return "two";
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(order, ["first:enter"], `second same-key section must wait while first holds the lock: ${JSON.stringify(order)}`);

  let otherFinished = false;
  const other = lock.run("other-escalation", async () => {
    otherFinished = true;
    return "other";
  });
  assert.equal(await other, "other");
  assert.equal(otherFinished, true, "a different root key must not be blocked by the suspended first key");

  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), ["one", "two"]);
  assert.deepEqual(order, ["first:enter", "first:exit", "second:enter", "second:exit"], "same-key critical sections are mutually exclusive and FIFO");

  // A throwing critical section must release the queue for the next waiter.
  const failure = lock.run("root-escalation", async () => {
    throw new Error("synthetic critical section failure");
  });
  await assert.rejects(() => failure, /synthetic critical section failure/);
  assert.equal(await lock.run("root-escalation", async () => "after-failure"), "after-failure");
});
