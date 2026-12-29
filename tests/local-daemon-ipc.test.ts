// R224 S-A5: entry fail-closed, explicit daemon.manage permissions, and no stale reconcile
// commit after the per-call withPaseoApi timeout aborts the callback signal.
import assert from "node:assert/strict";
import test from "node:test";
import { createServerContribution } from "../index.server.ts";
import { ServicePaseoAdapter, requireServicePaseo } from "../server/service-paseo-adapter.ts";
import type { PaseoApi } from "../server/paseo-types.ts";
import * as contractExports from "../shared/contracts.ts";
import { createEngineHarness, toolContext } from "./helpers.ts";

const tick = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("R224 S-A5: contribution entry fails closed without the host-provided server.paseo", () => {
  assert.throws(() => requireServicePaseo({}), /requires the host-provided server\.paseo/);
  assert.throws(() => requireServicePaseo({ paseo: null }), /requires the host-provided server\.paseo/);
  assert.throws(() => requireServicePaseo({ paseo: { agents: { ref: () => ({}) } } }), /requires the host-provided server\.paseo/);
  assert.throws(() => createServerContribution()({} as never), /requires the host-provided server\.paseo/);
  assert.throws(() => createServerContribution()({ paseo: null } as never), /requires the host-provided server\.paseo/);
  assert.throws(
    () => createServerContribution()({ paseo: { agents: { ref: () => ({}) } } } as never),
    /requires the host-provided server\.paseo/,
  );
});

test("R224: every RPC and subscription contract explicitly declares permissions [daemon.manage]", () => {
  const expected = [
    "getSnapshot", "clearBreaker", "getCapabilities", "resetState", "statusUpdates",
    "getSupplierRegistry", "upsertSupplier", "deleteSupplier", "toggleSupplier", "reorderSupplier",
    "updateRoutingRoles", "fetchSupplierModels", "testSupplierConnection", "importFromLocalDsh",
    "exportToLocalDsh", "exportSuppliersJson", "importSuppliersJson", "getSupplierFailureFacts", "probeSupplierHealth",
  ].sort();
  const values = contractExports as unknown as Record<string, unknown>;
  const found: string[] = [];
  for (const [exportName, value] of Object.entries(values)) {
    if (!value || typeof value !== "object") continue;
    const contract = value as { name?: unknown; input?: unknown; output?: unknown; event?: unknown; permissions?: unknown };
    if (typeof contract.name !== "string" || !contract.input || (!contract.output && !contract.event)) continue;
    found.push(exportName);
    assert.deepEqual(
      contract.permissions,
      ["daemon.manage"],
      `${exportName} (${contract.name}) must explicitly declare the owner-only daemon.manage permission`,
    );
  }
  assert.deepEqual(found.sort(), expected, "all 19 management RPC/subscription contracts must be checked");
});

test("R224 S-A5: withPaseoApi timeout aborts reconcile and no stale completion is committed when the late timeline response arrives", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "stale-reconcile-after-timeout", prompt: "task" },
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
    child.updatedAt = new Date(Date.now() - 120_000).toISOString();

    let releasePages: (() => void) | undefined;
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
            await pagesGate;
            if (options?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
            yield {
              entries: [
                {
                  turnId: "turn-stale",
                  seqStart: 1,
                  seqEnd: 1,
                  item: { type: "user_message", messageId: promptMessageId, clientMessageId: promptMessageId, text: "task" },
                },
                {
                  turnId: "turn-stale",
                  seqStart: 2,
                  seqEnd: 2,
                  item: { type: "assistant_message", text: "late answer that must never be committed after timeout" },
                },
              ],
              hasOlder: false,
              startCursor: { epoch: "epoch-stale", seq: 1 },
              endCursor: { epoch: "epoch-stale", seq: 2 },
              epoch: "epoch-stale",
            };
          })();
      }
      return handle;
    };

    const baseApi = harness.paseo.asApi();
    let disposeCalls = 0;
    let closeCalls = 0;
    const sharedApi = {
      ...baseApi,
      dispose: async () => {
        disposeCalls += 1;
      },
      close: async () => {
        closeCalls += 1;
      },
    } as unknown as PaseoApi;
    const adapter = new ServicePaseoAdapter(sharedApi);
    await assert.rejects(
      () =>
        adapter.withPaseoApi(
          (paseo, signal) =>
            harness.engine.reconcile(paseo, harness.settings, {
              force: true,
              jobId,
              reconcileFresh: true,
              signal,
            }),
          { timeoutMs: 50 },
        ),
      /withPaseoApi timed out after 50ms/,
    );

    // The daemon RPC answers late, after the call budget expired and the signal was aborted.
    releasePages?.();
    await tick(80);
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running", "an aborted reconcile must not commit a stale terminal/completed phase");
    assert.equal(
      harness.paseo.sends.some((send) => send.agentId === "parent-1" && send.text.includes("DSH 子任务已完成")),
      false,
      "an aborted reconcile must not deliver a stale completion notification",
    );
    assert.equal(disposeCalls, 0, "withPaseoApi timeout must not dispose the shared service API");
    assert.equal(closeCalls, 0, "withPaseoApi timeout must not close the shared service API");
    await adapter.dispose();
    assert.equal(harness.store.getJob(jobId)!.phase.kind, "running");
    assert.equal(disposeCalls, 0);
  } finally {
    await harness.cleanup();
  }
});
