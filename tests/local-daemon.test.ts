// R224 S-A5: the retired self-managed LocalDaemonClient is replaced by ServicePaseoAdapter over
// the host's shared server.paseo. These tests lock the per-call timeout/dispose guards without
// ever disposing the shared API.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SWITCH_TIMEOUT_MS,
  DEFAULT_WITH_PASEO_TIMEOUT_MS,
  ServicePaseoAdapter,
} from "../server/service-paseo-adapter.ts";
import type { PaseoApi } from "../server/paseo-types.ts";

interface ApplyCall {
  agentId: string;
  patch: Record<string, unknown>;
  options: Record<string, unknown> | undefined;
}

function makeSharedPaseo(options: { applyConfig?: (agentId: string, patch: Record<string, unknown>, opts: Record<string, unknown> | undefined) => Promise<unknown> } = {}) {
  const applyCalls: ApplyCall[] = [];
  let disposeCalls = 0;
  let closeCalls = 0;
  const api = {
    agents: {
      ref: (agentId: string) => ({
        applyConfig: async (patch: Record<string, unknown>, opts?: Record<string, unknown>) => {
          applyCalls.push({ agentId, patch, options: opts });
          if (options.applyConfig) return options.applyConfig(agentId, patch, opts);
          return { notice: null };
        },
      }),
      create: async () => ({ id: "unused" }),
      list: async () => ({ entries: [] }),
    },
    workspaces: { ref: () => ({}) },
    providers: {},
    dispose: async () => {
      disposeCalls += 1;
    },
    close: async () => {
      closeCalls += 1;
    },
  } as unknown as PaseoApi;
  return {
    api,
    applyCalls,
    get disposeCalls() {
      return disposeCalls;
    },
    get closeCalls() {
      return closeCalls;
    },
  };
}

const tick = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("R224 S-A5: withPaseoApi hands the shared server.paseo to the callback and never disposes/closes it on success or timeout", async () => {
  assert.equal(DEFAULT_WITH_PASEO_TIMEOUT_MS, 90_000);
  const shared = makeSharedPaseo();
  const adapter = new ServicePaseoAdapter(shared.api);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const value = await adapter.withPaseoApi(async (paseo, signal) => {
      assert.equal(paseo, shared.api, "callback must receive the host's exact shared service API");
      assert.equal(signal.aborted, false);
      return 7;
    });
    assert.equal(value, 7);
    assert.equal(shared.disposeCalls, 0);
    assert.equal(shared.closeCalls, 0);
    // Even after normal completion there is no adapter-owned connection to close/dispose.
    await tick(20);
    assert.equal(shared.disposeCalls, 0);
    assert.equal(shared.closeCalls, 0);

    let timedOutSignal: AbortSignal | undefined;
    await assert.rejects(
      () =>
        adapter.withPaseoApi(
          async (_paseo, signal) => {
            timedOutSignal = signal;
            await new Promise<void>((_resolve, reject) => {
              setTimeout(() => reject(new Error("late callback rejection after timeout")), 80);
            });
          },
          { timeoutMs: 30 },
        ),
      /withPaseoApi timed out after 30ms/,
    );
    assert.equal(timedOutSignal?.aborted, true, "timeout aborts this call's private signal");
    assert.equal(shared.disposeCalls, 0, "timeout must never dispose the shared server.paseo");
    assert.equal(shared.closeCalls, 0, "timeout must never close the shared server.paseo");
    await tick(120);
    assert.deepEqual(unhandled, [], "late rejection of an abandoned callback must be swallowed");
    assert.equal(shared.disposeCalls, 0);
    assert.equal(shared.closeCalls, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await adapter.dispose();
  }
  assert.equal(shared.disposeCalls, 0, "adapter.dispose() must not dispose the host-owned shared API");
  assert.equal(shared.closeCalls, 0);
});

test("R224 S-A5: adapter.dispose aborts only active plugin calls and rejects them, leaving the shared server.paseo untouched", async () => {
  const shared = makeSharedPaseo();
  const adapter = new ServicePaseoAdapter(shared.api);
  let activeSignal: AbortSignal | undefined;
  const pending = adapter.withPaseoApi(
    async (_paseo, signal) => {
      activeSignal = signal;
      await new Promise<void>(() => undefined);
      return "never";
    },
    { timeoutMs: 5_000 },
  );
  await tick();
  await adapter.dispose();
  await assert.rejects(pending, /ServicePaseoAdapter has been disposed\./);
  assert.equal(activeSignal?.aborted, true);
  await assert.rejects(() => adapter.withPaseoApi(async () => 1), /ServicePaseoAdapter has been disposed\./);
  await assert.rejects(() => adapter.switchAgentModelInPlace("agent-1", "m1", "high"), /ServicePaseoAdapter has been disposed\./);
  assert.equal(shared.disposeCalls, 0);
  assert.equal(shared.closeCalls, 0);
  // Disposing twice is idempotent.
  await adapter.dispose();
});

test("R224 S-A5: switchAgentModelInPlace uses one atomic applyConfig with 8s default timeout and DSH06 omits null/blank thinking options", async () => {
  assert.equal(DEFAULT_SWITCH_TIMEOUT_MS, 8_000);
  const shared = makeSharedPaseo();
  const adapter = new ServicePaseoAdapter(shared.api);
  try {
    await adapter.switchAgentModelInPlace("agent-1", "model-a", " high ");
    assert.equal(shared.applyCalls.length, 1);
    assert.equal(shared.applyCalls[0]!.agentId, "agent-1");
    assert.deepEqual(shared.applyCalls[0]!.patch, { model: "model-a", thinkingOptionId: "high" });
    assert.deepEqual(shared.applyCalls[0]!.options, { timeoutMs: 8_000 });

    await adapter.switchAgentModelInPlace("agent-1", "model-b", null);
    assert.deepEqual(shared.applyCalls[1]!.patch, { model: "model-b" });
    assert.equal(Object.hasOwn(shared.applyCalls[1]!.patch, "thinkingOptionId"), false, "DSH06: null thinking option must not be sent");
    assert.deepEqual(shared.applyCalls[1]!.options, { timeoutMs: 8_000 });

    await adapter.switchAgentModelInPlace("agent-1", "model-c", "");
    assert.deepEqual(shared.applyCalls[2]!.patch, { model: "model-c" });
    assert.equal(Object.hasOwn(shared.applyCalls[2]!.patch, "thinkingOptionId"), false, "DSH06: blank thinking option must not be sent");

    await adapter.switchAgentModelInPlace("agent-1", "model-d", "   ");
    assert.deepEqual(shared.applyCalls[3]!.patch, { model: "model-d" });
    assert.equal(Object.hasOwn(shared.applyCalls[3]!.patch, "thinkingOptionId"), false);

    await adapter.switchAgentModelInPlace("agent-1", "model-e", "max", { timeoutMs: 1_234 });
    assert.deepEqual(shared.applyCalls[4]!.options, { timeoutMs: 1_234 });
    assert.equal(shared.disposeCalls, 0);
    assert.equal(shared.closeCalls, 0);
  } finally {
    await adapter.dispose();
  }
});

test("R224 S-A5: switchAgentModelInPlace enforces its timeout/dispose guards without disposing the shared service API", async () => {
  let mode: "hang" | "ok" = "hang";
  const shared = makeSharedPaseo({
    applyConfig: () => (mode === "hang" ? new Promise<never>(() => undefined) : Promise.resolve({ notice: null })),
  });
  const adapter = new ServicePaseoAdapter(shared.api);
  let timedOutSignal: AbortSignal | undefined;
  // Capture the private signal via a callback-visible side channel: the adapter only exposes
  // timeout rejection, so assert the observable contract (error text, shared API untouched).
  await assert.rejects(
    () => adapter.withPaseoApi(async (_paseo, signal) => {
      timedOutSignal = signal;
      await new Promise<void>(() => undefined);
    }, { timeoutMs: 25 }),
    /withPaseoApi timed out after 25ms/,
  );
  assert.equal(timedOutSignal?.aborted, true);

  await assert.rejects(
    () => adapter.switchAgentModelInPlace("agent-timeout", "model-x", "max", { timeoutMs: 25 }),
    /switchAgentModelInPlace timed out after 25ms/,
  );
  assert.equal(shared.applyCalls.at(-1)?.options?.timeoutMs, 25);
  assert.equal(shared.disposeCalls, 0, "switch timeout must not dispose the shared server.paseo");
  assert.equal(shared.closeCalls, 0);

  const pendingSwitch = adapter.switchAgentModelInPlace("agent-dispose", "model-y", null);
  await tick();
  await adapter.dispose();
  await assert.rejects(pendingSwitch, /ServicePaseoAdapter has been disposed\./);
  assert.equal(shared.disposeCalls, 0);
  assert.equal(shared.closeCalls, 0);
  mode = "ok";
});
