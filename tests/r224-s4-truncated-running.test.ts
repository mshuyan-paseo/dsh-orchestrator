// R224 S4: extreme-row truncation whose anchor was trimmed but whose newest raw tail still
// carries a running tool call must never be marked completed; the conservative pending rechecks
// are bounded and end in an auditable terminal notice instead of polling forever.
import assert from "node:assert/strict";
import test from "node:test";
import { createEngineHarness, toolContext } from "./helpers.ts";

async function setupExtremeTruncatedRunningTurn() {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  const dispatched = await harness.engine.dispatchJob(
    { title: "s4-extreme-row-running-tool", prompt: "task" },
    toolContext(harness.paseo),
    harness.settings,
  );
  assert.equal(dispatched.status, "dispatched");
  const jobId = dispatched.jobId;
  const job = harness.store.getJob(jobId)!;
  assert.equal(job.phase.kind, "running");
  const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
  const promptMessageId = job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "";
  const child = harness.paseo.agents.get(childId)!;
  child.status = "idle";
  child.activeTurn = null;
  child.lastError = "";
  child.updatedAt = new Date(currentNow).toISOString();

  // 42 rows of ~200KB each (anchor + 40 completed tool rows + newest running tool row). The
  // 8MiB byte budget trims the oldest row — the anchor itself — leaving 41 retained rows (<80),
  // so sliceAttempt yields scoped=[] while the raw newest tail still ends in a running tool call.
  const bigText = "x".repeat(200_000);
  const entries: Array<Record<string, unknown>> = [
    {
      turnId: "turn-extreme",
      seqStart: 1,
      seqEnd: 1,
      item: { type: "user_message", messageId: promptMessageId, clientMessageId: promptMessageId, text: bigText },
    },
  ];
  for (let index = 2; index <= 41; index += 1) {
    entries.push({
      turnId: "turn-extreme",
      seqStart: index,
      seqEnd: index,
      item: { type: "tool_call", status: "completed", name: "read", text: bigText },
    });
  }
  entries.push({
    turnId: "turn-extreme",
    seqStart: 42,
    seqEnd: 42,
    item: { type: "tool_call", status: "running", name: "bash", text: bigText },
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
          if (options?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          yield {
            entries,
            hasOlder: true,
            startCursor: { epoch: "epoch-s4", seq: 1 },
            endCursor: { epoch: "epoch-s4", seq: 42 },
            epoch: "epoch-s4",
          };
        })();
    }
    return handle;
  };

  return {
    harness,
    jobId,
    childId,
    advance(ms: number) {
      currentNow += ms;
    },
    now: () => currentNow,
  };
}

test("R224 S4: idle reconcile never completes when maxBytes drops the anchor but the newest raw tail still has a running tool call", async () => {
  const ctx = await setupExtremeTruncatedRunningTurn();
  try {
    ctx.advance(120_000); // pass the idle grace window
    await ctx.harness.engine.reconcile(ctx.harness.api, ctx.harness.settings, { force: true, jobId: ctx.jobId });
    const afterFirst = ctx.harness.store.getJob(ctx.jobId)!;
    assert.equal(
      afterFirst.phase.kind,
      "running",
      "a truncated raw tail whose newest row is a running tool call must stay pending, never be marked completed",
    );
    if (afterFirst.phase.kind === "running") {
      assert.equal(afterFirst.phase.truncatedRunningSince, ctx.now());
      assert.equal(afterFirst.phase.truncatedRunningRechecks, 1);
      assert.ok(typeof afterFirst.phase.recheckAt === "number" && afterFirst.phase.recheckAt > ctx.now());
    }
    assert.equal(
      ctx.harness.paseo.sends.some((send) => send.agentId === "parent-1" && send.text.includes("DSH 子任务已完成")),
      false,
      "no completion notification may be delivered while the raw running tool call is conservatively pending",
    );
  } finally {
    await ctx.harness.cleanup();
  }
});

test("R224 S4: a running tool call that never leaves running reaches a bounded audited terminal instead of polling every 60s forever", async () => {
  const ctx = await setupExtremeTruncatedRunningTurn();
  try {
    ctx.advance(120_000);
    let reconciles = 0;
    let settled = ctx.harness.store.getJob(ctx.jobId)!;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await ctx.harness.engine.reconcile(ctx.harness.api, ctx.harness.settings, { force: true, jobId: ctx.jobId });
      reconciles += 1;
      settled = ctx.harness.store.getJob(ctx.jobId)!;
      if (settled.phase.kind === "terminal") break;
      ctx.advance(60_001);
    }
    assert.equal(settled.phase.kind, "terminal", "bounded pending rechecks must eventually settle instead of polling forever");
    assert.ok(reconciles >= 2 && reconciles <= 8, `expected a bounded number of conservative reconciles, got ${reconciles}`);
    if (settled.phase.kind === "terminal") {
      assert.equal(settled.phase.status, "completed");
    }
    const notice = ctx.harness.paseo.sends.find((send) => send.agentId === "parent-1" && send.text.includes("DSH 子任务已完成"));
    assert.ok(notice, "terminal completion still notifies the parent with the audited summary");
    assert.match(notice!.text, /持续显示 running/);
    assert.match(notice!.text, /有界重检上限/);
    assert.match(notice!.text, /时间线读取已超出保护上限/);
  } finally {
    await ctx.harness.cleanup();
  }
});
