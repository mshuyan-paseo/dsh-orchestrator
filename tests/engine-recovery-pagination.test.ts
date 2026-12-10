/**
 * S4 P1-B 回归：子代理找回的多页游标契约。
 *
 * 修复前缺陷（两处）：
 * 1. tests/helpers.ts 的 FakePaseo.agentsApi.list 永远 hasMore:false 且忽略分页/归档参数，
 *    引擎 #findChildAgentByJobId 的多页分支零覆盖（审计 group1 §一 P1）。
 * 2. 引擎扫描在「首个含匹配的页」即返回：当更新的 attempt/副本落在后续页时，找回会绑定
 *    陈旧子代理（canceling 路径会归档错误的代）。本文件的跨页最新用例修复前失败。
 *
 * 真实契约依据（0.20.3）：@getpaseo/protocol messages.js FetchAgentsRequestMessageSchema /
 * AgentDirectoryFilterSchema / AgentDirectoryPageInfoSchema —— filter.labels /
 * filter.includeArchived / includeBackground / page:{limit<=200,cursor} /
 * pageInfo:{hasMore,nextCursor,prevCursor}。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ManagedJob } from "../server/state-store.ts";
import { DEFAULT_TARGET_MODEL } from "../shared/settings.ts";
import { createEngineHarness, FakePaseo } from "./helpers.ts";

const NOW = 1_795_844_000_000;
const TARGET_MODEL = DEFAULT_TARGET_MODEL;
const modelId = JSON.stringify(["tp1", TARGET_MODEL]);
const OLD = new Date(NOW - 60_000).toISOString();
const NEW = new Date(NOW - 1_000).toISOString();

function workerLabels(jobId: string, attempt: string): Record<string, string> {
  return {
    "dsh-orchestrator.role": "worker",
    "dsh-orchestrator.job-id": jobId,
    "dsh-orchestrator.attempt": attempt,
  };
}

function makeJob(jobId: string, phase: ManagedJob["phase"]): ManagedJob {
  return {
    jobId,
    title: jobId,
    prompt: "p",
    originalPrompt: "p",
    followupHistory: [],
    followupCount: 0,
    parentAgentId: "parent-1",
    workspaceId: null,
    cwd: process.cwd(),
    targetModel: TARGET_MODEL,
    attempts: 1,
    triedModelIds: [modelId],
    triedSuppliers: ["tp1"],
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    phase,
  };
}

function spawningPhase(attempt: number): ManagedJob["phase"] {
  return {
    kind: "spawning",
    attempt: {
      providerId: "dsh-managed",
      modelId,
      supplier: "tp1",
      promptMessageId: "pm-1",
      attempt,
      breakerTripCount: 0,
      isProbe: false,
      startedAt: NOW - 5_000,
    },
    reason: "initial",
    recheckAt: null,
  };
}

/* ------------------------- fake 契约自检 ------------------------- */

test("FakePaseo.list honors page.limit/cursor with opaque cursors and terminal pageInfo", async () => {
  const paseo = new FakePaseo();
  for (let i = 0; i < 250; i += 1) {
    paseo.addAgent({ id: `w-${i}`, labels: { "dsh-orchestrator.role": "worker" } });
  }
  paseo.addAgent({ id: "outsider", labels: {} });

  const page1 = await paseo.agentsApi.list({ filter: { labels: { "dsh-orchestrator.role": "worker" } }, page: { limit: 100 } });
  assert.equal(page1.entries.length, 100);
  assert.equal(page1.pageInfo.hasMore, true);
  assert.equal(typeof page1.pageInfo.nextCursor, "string");

  const page2 = await paseo.agentsApi.list({ filter: { labels: { "dsh-orchestrator.role": "worker" } }, page: { limit: 100, cursor: page1.pageInfo.nextCursor! } });
  assert.equal(page2.entries.length, 100);
  assert.equal(page2.entries[0]!.agent.id, "w-100");
  assert.equal(page2.pageInfo.hasMore, true);

  const page3 = await paseo.agentsApi.list({ filter: { labels: { "dsh-orchestrator.role": "worker" } }, page: { limit: 100, cursor: page2.pageInfo.nextCursor! } });
  assert.equal(page3.entries.length, 50);
  assert.equal(page3.pageInfo.hasMore, false);
  assert.equal(page3.pageInfo.nextCursor, null);

  // limit 上限 200（真实 schema 约束）。
  const big = await paseo.agentsApi.list({ filter: { labels: { "dsh-orchestrator.role": "worker" } }, page: { limit: 500 } });
  assert.equal(big.entries.length, 200);
  assert.equal(big.pageInfo.hasMore, true);

  // 无 page 参数：保持单页全量（既有测试依赖的旧行为）。
  const all = await paseo.agentsApi.list({ filter: { labels: { "dsh-orchestrator.role": "worker" } } });
  assert.equal(all.entries.length, 250);
  assert.equal(all.pageInfo.hasMore, false);
});

test("FakePaseo.list excludes archived/background agents unless the real filter flags opt in", async () => {
  const paseo = new FakePaseo();
  paseo.addAgent({ id: "live", labels: { r: "w" } });
  paseo.addAgent({ id: "archived", labels: { r: "w" }, archivedAt: new Date(NOW).toISOString() });
  paseo.addAgent({ id: "bg", labels: { r: "w" }, background: true });

  const defaultList = await paseo.agentsApi.list({ filter: { labels: { r: "w" } } });
  assert.deepEqual(defaultList.entries.map((e) => e.agent.id), ["live"]);

  const withArchived = await paseo.agentsApi.list({ filter: { labels: { r: "w" }, includeArchived: true } });
  assert.deepEqual(withArchived.entries.map((e) => e.agent.id).sort(), ["archived", "live"]);

  const withBackgroundTop = await paseo.agentsApi.list({ includeBackground: true, filter: { labels: { r: "w" } } });
  assert.deepEqual(withBackgroundTop.entries.map((e) => e.agent.id).sort(), ["bg", "live"]);

  const withBackgroundFilter = await paseo.agentsApi.list({ filter: { labels: { r: "w" }, includeBackground: true } });
  assert.deepEqual(withBackgroundFilter.entries.map((e) => e.agent.id).sort(), ["bg", "live"]);
});

/* ------------------------- 引擎多页找回 ------------------------- */

test("spawning recovery scans past page 1 and binds the newest same-attempt duplicate (修复前失败)", async () => {
  const harness = await createEngineHarness({ now: () => NOW });
  try {
    const jobId = "job-multipage";
    // 120 个同 job/attempt 的陈旧副本占满第一页；最新副本落在第二页。
    for (let i = 0; i < 120; i += 1) {
      harness.paseo.addAgent({ id: `dup-${i}`, labels: workerLabels(jobId, "1"), updatedAt: OLD });
    }
    harness.paseo.addAgent({ id: "child-newest", labels: workerLabels(jobId, "1"), updatedAt: NEW });
    harness.store.upsertJob(makeJob(jobId, spawningPhase(1)));

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });

    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    if (job.phase.kind === "running") {
      assert.equal(job.phase.runtime.childAgentId, "child-newest", "must bind the newest duplicate across pages, not the first-page best");
    }
    assert.ok(harness.paseo.listCalls.length >= 2, "scan must advance past page 1");
    const second = harness.paseo.listCalls[1] as { page?: { cursor?: string }; filter?: { includeArchived?: boolean } };
    assert.equal(typeof second.page?.cursor, "string", "second call must carry the server cursor");
    for (const call of harness.paseo.listCalls) {
      const typed = call as { includeBackground?: boolean; filter?: { includeArchived?: boolean; includeBackground?: boolean } };
      assert.equal(typed.filter?.includeArchived, true, "recovery must request archived agents");
      assert.equal(typed.includeBackground, true, "recovery must request background agents");
    }
  } finally {
    await harness.cleanup();
  }
});

test("canceling recovery binds the newest attempt across pages and archives it, never the stale page-1 generation (修复前失败)", async () => {
  const harness = await createEngineHarness({ now: () => NOW });
  try {
    const jobId = "job-cancel-crosspage";
    for (let i = 0; i < 120; i += 1) {
      harness.paseo.addAgent({ id: `old-${i}`, labels: workerLabels(jobId, "1"), updatedAt: OLD });
    }
    harness.paseo.addAgent({ id: "child-attempt2", labels: workerLabels(jobId, "2"), updatedAt: NEW });
    harness.store.upsertJob(makeJob(jobId, { kind: "canceling", childAgentId: null, runtime: null, pendingArchiveChildIds: [], recheckAt: null }));

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });

    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "terminal");
    if (job.phase.kind === "terminal") assert.equal(job.phase.status, "canceled");
    assert.deepEqual(harness.paseo.archives, ["child-attempt2"], "must archive the newest attempt found on page 2");
  } finally {
    await harness.cleanup();
  }
});

test("a repeated server cursor terminates the scan incomplete and defers instead of terminating the job", async () => {
  const harness = await createEngineHarness({ now: () => NOW });
  try {
    const jobId = "job-repeat-cursor";
    harness.paseo.addAgent({ id: "filler", labels: workerLabels("job-other", "1"), updatedAt: OLD });
    harness.paseo.listInterceptor = (_options, computed) => ({
      entries: computed.entries,
      pageInfo: { hasMore: true, nextCursor: "fake-cursor:100", prevCursor: null },
    });
    harness.store.upsertJob(makeJob(jobId, spawningPhase(1)));

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });

    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "spawning", "an incomplete scan proves nothing; the job must stay spawning");
    if (job.phase.kind === "spawning") assert.equal(job.phase.recheckAt, NOW + 15_000);
    assert.equal(harness.paseo.listCalls.length, 2, "page0 + one repeated-cursor page, then stop");
  } finally {
    await harness.cleanup();
  }
});

test("endless fresh cursors stop at the 20-page cap and defer without a false terminal", async () => {
  const harness = await createEngineHarness({ now: () => NOW });
  try {
    const jobId = "job-page-cap";
    harness.paseo.addAgent({ id: "filler", labels: workerLabels("job-other", "1"), updatedAt: OLD });
    let calls = 0;
    harness.paseo.listInterceptor = (_options, computed) => {
      calls += 1;
      return {
        entries: computed.entries,
        pageInfo: { hasMore: true, nextCursor: `fake-cursor:${calls * 100}`, prevCursor: null },
      };
    };
    harness.store.upsertJob(makeJob(jobId, spawningPhase(1)));

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });

    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "spawning");
    assert.equal(harness.paseo.listCalls.length, 20, "MAX_LIST_PAGES bounds the scan");
  } finally {
    await harness.cleanup();
  }
});

test("an archived child is recoverable because the engine requests includeArchived", async () => {
  const harness = await createEngineHarness({ now: () => NOW });
  try {
    const jobId = "job-archived-child";
    harness.paseo.addAgent({ id: "dup-old", labels: workerLabels(jobId, "1"), updatedAt: OLD });
    harness.paseo.addAgent({ id: "child-archived", labels: workerLabels(jobId, "1"), updatedAt: NEW, archivedAt: new Date(NOW - 500).toISOString() });
    harness.store.upsertJob(makeJob(jobId, spawningPhase(1)));

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });

    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    if (job.phase.kind === "running") assert.equal(job.phase.runtime.childAgentId, "child-archived");
  } finally {
    await harness.cleanup();
  }
});

test("equal updatedAt ties resolve to the later entry within a page (pinned existing behavior)", async () => {
  const harness = await createEngineHarness({ now: () => NOW });
  try {
    const jobId = "job-tie";
    const same = new Date(NOW - 10_000).toISOString();
    harness.paseo.addAgent({ id: "child-a", labels: workerLabels(jobId, "1"), updatedAt: same });
    harness.paseo.addAgent({ id: "child-b", labels: workerLabels(jobId, "2"), updatedAt: same });
    harness.store.upsertJob(makeJob(jobId, { kind: "canceling", childAgentId: null, runtime: null, pendingArchiveChildIds: [], recheckAt: null }));

    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId });

    assert.deepEqual(harness.paseo.archives, ["child-b"]);
  } finally {
    await harness.cleanup();
  }
});