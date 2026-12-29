import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createServerContribution } from "../index.server.ts";
import { clearBreaker, getSnapshot, statusUpdates } from "../shared/contracts.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, type OrchestratorSettingsValues } from "../shared/settings.ts";
import { createEngineHarness, FakePaseo, waitFor } from "./helpers.ts";

const noopAclCleanupScheduler = () => ({
  schedule: () => undefined,
  runNow: async () => ({ removed: 0, skipped: 0, probeOk: true }),
  dispose: () => undefined,
});

type Handler = (...args: any[]) => any;

function fakeServer(initial: OrchestratorSettingsValues = DEFAULT_SETTINGS) {
  let settingsState:
    | { status: "ready"; revision: string; values: OrchestratorSettingsValues }
    | { status: "invalid"; revision: string; error: string } = {
    status: "ready",
    revision: "1",
    values: { ...initial },
  };
  const hooks = new Map<string, Handler>();
  const rpcs = new Map<string, Handler>();
  const subscriptions = new Map<string, Handler>();
  const server = {
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: () => () => undefined,
    }),
    addHook: (name: string, handler: Handler) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle: (contract: { name: string; event?: unknown }, handler: Handler) => {
      if (contract.event) subscriptions.set(contract.name, handler);
      else rpcs.set(contract.name, handler);
    },
    registerProvider: () => undefined,
    // DSH-03（派单 134-C）：server 替身忠实提供底线 >=0.22.0 内必然在位的全部三个 API
    // （registerProvider / registerUsageSource / notifications），入口直调 fail-fast。
    registerUsageSource: () => undefined,
    notifications: {
      send: async () => ({ status: "sent", notificationId: "n-view-model" }),
    },
  } as unknown as PluginServerContext;
  return { server, hooks, rpcs, subscriptions };
}

class EntryDaemon {
  async switchAgentModelInPlace(): Promise<void> {}
  async withPaseoApi<T>(fn: (api: PaseoApi, signal: AbortSignal) => Promise<T>): Promise<T> {
    return fn(this.api!, new AbortController().signal);
  }
  api: PaseoApi | null = null;
  async dispose(): Promise<void> {}
}

function twoModelCatalog() {
  return [
    { id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] },
    { id: JSON.stringify(["tp2", "glm-5.3"]), label: "glm-5.3", metadata: { group: "tp2" }, thinkingOptions: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  ];
}

test("snapshot/clear-breaker/updates contracts validate the optional model and viewModel fields", () => {
  assert.equal(getSnapshot.input.safeParse({}).success, true);
  assert.equal(getSnapshot.input.safeParse({ refreshModels: false, model: "glm-5.3" }).success, true);
  assert.equal(getSnapshot.input.safeParse({ model: "" }).success, false);
  assert.equal(getSnapshot.input.safeParse({ model: "   " }).success, false);

  assert.equal(clearBreaker.input.safeParse({}).success, true);
  assert.equal(clearBreaker.input.safeParse({ modelId: "m", viewModel: "glm-5.3" }).success, true);
  assert.equal(clearBreaker.input.safeParse({ viewModel: "" }).success, false);
  assert.equal(clearBreaker.input.safeParse({ viewModel: "  " }).success, false);

  assert.equal(statusUpdates.input.safeParse({}).success, true);
  assert.equal(statusUpdates.input.safeParse({ reconnectSeq: 2, model: "glm-5.3" }).success, true);
  assert.equal(statusUpdates.input.safeParse({ model: "" }).success, false);
  assert.equal(statusUpdates.input.safeParse({ model: "   " }).success, false);
});

test("entry handlers pass model/viewModel through to snapshot, clear-breaker and status updates", async () => {
  const home = await mkdtemp(join(tmpdir(), "dsh-view-model-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const paseo = new FakePaseo();
  paseo.models = twoModelCatalog();
  const api = paseo.asApi();

  // Seed an open glm breaker so the clear-breaker call has something to clear.
  const glmId = JSON.stringify(["tp2", "glm-5.3"]);
  const now = Date.now();
  const stateDir = join(home, "plugin-data", "dsh-orchestrator");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "state.json"),
    JSON.stringify({
      version: 1,
      breakers: {
        [glmId]: {
          modelId: glmId, supplier: "tp2", modelName: "glm-5.3", state: "open", tripKind: "quota",
          trippedAt: now - 1_000, resetAt: now + 120_000, lastError: "quota", tripCount: 1,
          consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
        },
      },
      jobs: {},
    }),
    "utf8",
  );

  const daemon = new EntryDaemon();
  daemon.api = api;
  const fake = fakeServer();
  const cleanup = createServerContribution({ createDaemonClient: () => daemon as never, createAclCleanupScheduler: noopAclCleanupScheduler })(fake.server);
  try {
    // getSnapshot: default view vs explicit model view.
    const defaultSnap = await fake.rpcs.get("dsh-orchestrator.snapshot")!({}, { paseo: api }) as { targetModel: string; canDispatch: boolean };
    assert.equal(defaultSnap.targetModel, DEFAULT_TARGET_MODEL);
    assert.equal(defaultSnap.canDispatch, true);

    const glmSnap = await fake.rpcs.get("dsh-orchestrator.snapshot")!({ model: "glm-5.3" }, { paseo: api }) as { targetModel: string; canDispatch: boolean; availabilityReason: string };
    assert.equal(glmSnap.targetModel, "glm-5.3");
    assert.equal(glmSnap.canDispatch, false);
    assert.equal(glmSnap.availabilityReason, "all_exhausted");

    // clearBreaker: viewModel selects the returned view without changing what gets cleared.
    const clearedDefault = await fake.rpcs.get("dsh-orchestrator.clear-breaker")!({ modelId: glmId }, { paseo: api }) as { targetModel: string };
    assert.equal(clearedDefault.targetModel, DEFAULT_TARGET_MODEL);

    // Re-trip via a fresh seeded state is unnecessary: clearing all with a glm view still returns glm.
    const clearedGlmsView = await fake.rpcs.get("dsh-orchestrator.clear-breaker")!({ viewModel: "glm-5.3" }, { paseo: api }) as { targetModel: string; canDispatch: boolean; suppliers: Array<{ modelId: string; state: string }> };
    assert.equal(clearedGlmsView.targetModel, "glm-5.3");
    assert.equal(clearedGlmsView.canDispatch, true);
    assert.ok(clearedGlmsView.suppliers.every((supplier) => supplier.state === "closed"));

    // statusUpdates: the subscription input model scopes every pushed snapshot.
    const events: Array<{ targetModel: string }> = [];
    const controller = new AbortController();
    const subscription = fake.subscriptions.get("dsh-orchestrator.updates")!(
      { model: "glm-5.3" },
      { paseo: api, push: async (event: unknown) => { events.push(event as { targetModel: string }); }, signal: controller.signal } as never,
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await subscription;
    assert.ok(events.length >= 1);
    assert.ok(events.every((event) => event.targetModel === "glm-5.3"));

    const defaultEvents: Array<{ targetModel: string }> = [];
    const defaultController = new AbortController();
    const defaultSubscription = fake.subscriptions.get("dsh-orchestrator.updates")!(
      {},
      { paseo: api, push: async (event: unknown) => { defaultEvents.push(event as { targetModel: string }); }, signal: defaultController.signal } as never,
    );
    await waitFor(() => defaultEvents.length >= 1);
    defaultController.abort();
    await defaultSubscription;
    assert.ok(defaultEvents.length >= 1);
    assert.ok(defaultEvents.every((event) => event.targetModel === DEFAULT_TARGET_MODEL));
  } finally {
    await cleanup();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("engine.clearBreaker returns the requested viewModel snapshot after clearing", async () => {
  const harness = await createEngineHarness({
    models: [
      { id: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]), label: DEFAULT_TARGET_MODEL, metadata: { group: "tp1" }, thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }] },
      { id: JSON.stringify(["tp2", "glm-5.3"]), label: "glm-5.3", metadata: { group: "tp2" }, thinkingOptions: [{ id: "low" }, { id: "high" }, { id: "max" }] },
    ],
  });
  try {
    const glmId = JSON.stringify(["tp2", "glm-5.3"]);
    const now = Date.now();
    harness.store.current.breakers[glmId] = {
      modelId: glmId, supplier: "tp2", modelName: "glm-5.3", state: "open", tripKind: "quota",
      trippedAt: now - 1_000, resetAt: now + 120_000, lastError: "quota", tripCount: 1,
      consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
    };

    const scoped = await harness.engine.clearBreaker(harness.api, harness.settings, glmId, "glm-5.3");
    assert.equal(scoped.targetModel, "glm-5.3");
    assert.equal(scoped.canDispatch, true);
    assert.ok(scoped.suppliers.every((supplier) => supplier.state === "closed"));

    // Without a viewModel the returned snapshot keeps following the automatic catalog default.
    const defaultView = await harness.engine.clearBreaker(harness.api, harness.settings);
    assert.equal(defaultView.targetModel, DEFAULT_TARGET_MODEL);
  } finally {
    await harness.cleanup();
  }
});
