// R219 R2: M2 (waitForFileRemoved Windows transient lock/delete-pending errno retry) and
// S2 (idle reconcile must not mark a truncated slice completed while its tail still has a running tool).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { waitForFileRemoved } from "./r138-harness.ts";
import { createEngineHarness, toolContext } from "./helpers.ts";

const errnoError = (code: string, errno: number, filePath: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: simulated Windows transient file-removal error, open '${filePath}'`), {
    code,
    errno,
  });

test("R219 R2 M2 positive: waitForFileRemoved retries transient EPERM until ENOENT is observed within timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r219-r2-m2-ok-"));
  const filePath = join(dir, "patch-delete-pending.yml");
  try {
    // A real existing file ensures the old implementation cannot pass by accidentally seeing ENOENT.
    await writeFile(filePath, "patch still present\n", "utf8");
    let calls = 0;
    const probe = async (): Promise<string> => {
      calls += 1;
      if (calls <= 2) throw errnoError("EPERM", -4048, filePath);
      throw errnoError("ENOENT", -4058, filePath);
    };
    const started = Date.now();
    await waitForFileRemoved(filePath, 800, probe);
    const elapsed = Date.now() - started;
    assert.equal(calls, 3, "two transient EPERM observations followed by the final ENOENT proof");
    assert.ok(elapsed < 800, `must return inside the timeout window, took ${elapsed}ms`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("R219 R2 M2 negative: persistent EPERM through the whole timeout rejects with last errno code and path, never false green", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r219-r2-m2-stuck-"));
  const filePath = join(dir, "patch-stuck-locked.yml");
  try {
    await writeFile(filePath, "patch locked\n", "utf8");
    let calls = 0;
    const probe = async (): Promise<string> => {
      calls += 1;
      throw errnoError("EPERM", -4048, filePath);
    };
    let caught: unknown;
    try {
      await waitForFileRemoved(filePath, 60, probe);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error, "persistent EPERM must reject on timeout, not resolve");
    assert.ok(calls >= 2, `transient probe must be retried within the timeout window, calls=${calls}`);
    const message = caught.message;
    assert.match(message, /timed?\s*out|timeout|not removed/i, `timeout wording expected: ${message}`);
    assert.ok(message.includes("EPERM"), `timeout failure must include the last error code EPERM: ${message}`);
    assert.ok(message.includes(filePath), `timeout failure must include the target path: ${message}`);
    assert.ok(message.includes("EPERM"), "must not report success or swallow the persistent lock");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("R219 R2 S2: idle reconcile with a truncated tail that still has a running tool call defers pending verification instead of completing", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "s2-truncated-running-tool", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;
    child.status = "idle";
    child.activeTurn = null;
    child.lastError = "";
    child.updatedAt = new Date(currentNow).toISOString();

    // One host page of exactly maxEntries (2000) rows with hasOlder=true triggers the explicit
    // maxEntries protection bound (truncated=true) and the newest tail row is a running tool call.
    const entries = Array.from({ length: 2_000 }, (_, index) => ({
      turnId: "turn-s2-running",
      seqStart: index + 1,
      seqEnd: index + 1,
      item:
        index === 1_999
          ? { type: "tool_call", status: "running", name: "bash" }
          : { type: "tool_call", status: "completed", name: "read", text: "ok" },
    }));
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const timeline = handle.timeline as unknown as {
          pages?: (options?: { signal?: AbortSignal }) => AsyncIterable<Record<string, unknown>>;
        };
        timeline.pages = (options?: { signal?: AbortSignal }) =>
          (async function* () {
            if (options?.signal?.aborted) {
              const error = new Error("aborted");
              error.name = "AbortError";
              throw error;
            }
            yield {
              entries,
              hasOlder: true,
              startCursor: { epoch: "epoch-s2", seq: 1 },
              endCursor: null,
              epoch: "epoch-s2",
            };
          })();
      }
      return handle;
    };

    // Let the idle grace window elapse so reconcile reaches the timeline inspection/completion logic.
    currentNow += 120_000;
    await harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId: dispatched.jobId });
    const settled = harness.store.getJob(dispatched.jobId)!;
    assert.equal(
      settled.phase.kind,
      "running",
      "a truncated tail with a running tool call must stay pending verification, never be marked completed or failed",
    );
    if (settled.phase.kind === "running") {
      assert.ok(
        typeof settled.phase.recheckAt === "number" && settled.phase.recheckAt > currentNow,
        "pending verification must arm a future recheck instead of terminating",
      );
    }
    assert.equal(
      harness.paseo.sends.some((send) => send.agentId === "parent-1" && send.text.includes("DSH 子任务已完成")),
      false,
      "no completion notification may be delivered for a pending running tool call",
    );
  } finally {
    await harness.cleanup();
  }
});
