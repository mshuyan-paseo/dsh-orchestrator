import assert from "node:assert/strict";
import test from "node:test";
import { installClientTestHooks } from "./client-harness/register.ts";
import {
  clientMocks,
  findByTestId,
  renderComponent,
  textContent,
  type RenderHandle,
} from "./client-harness/runtime.ts";
import {
  fetchSupplierModels,
  getSupplierRegistry,
  testSupplierConnection,
  type SupplierRegistryState,
} from "../shared/contracts.ts";

/**
 * DSH-L3 (fix-r6-20261211): fetch-models / test-connection results arriving after the draft's
 * normalized request parameters (baseURL / apiKey / headersText / clearApiKey) changed must be
 * discarded, in addition to the existing draft-session generation guard. All interleavings are
 * driven by manually resolved deferred promises — no sleeps.
 */

installClientTestHooks();
const supplierManagerModule = (await import("../client/supplier-manager.tsx")) as Record<string, unknown>;
const { SupplierManagerSection } = supplierManagerModule as { SupplierManagerSection: (props: any) => unknown };

const fakeTheme = {
  colors: {
    accent: "#00aa66",
    accentForeground: "#ffffff",
    border: "#333333",
    foreground: "#000000",
    foregroundMuted: "#666666",
    statusDanger: "#ff0000",
    statusWarning: "#ffaa00",
    statusSuccess: "#00aa00",
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#eeeeee",
  },
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const STALE_MODEL = {
  id: "stale-model",
  name: "stale-model",
  contextWindow: 128_000,
  maxTokens: 16_384,
  input: ["text"],
  reasoningEfforts: { off: null, high: "high" },
  presetMatched: true,
};

function makeSupplierView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "tp1",
    displayName: "TokenPlan",
    enabled: true,
    api: "openai-completions",
    baseURL: "https://tokenplan.example.com/v1",
    compatPreset: "qwen_compat",
    compat: {},
    headers: {},
    models: [{ id: "qwen4-max", name: "qwen4-max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text", "image"], reasoningEfforts: { off: null, high: "high" } }],
    hasApiKey: true,
    apiKeyMasked: "sk-1****abcd",
    ...overrides,
  };
}

function makeRegistry(suppliers: Record<string, unknown>[]): SupplierRegistryState {
  return {
    document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: suppliers as any },
    suppliers: suppliers as any,
    hasActiveManagedSuppliers: suppliers.some((s) => s.enabled && (s.models as unknown[]).length > 0),
    legacyFallbackActive: suppliers.length === 0,
  } as SupplierRegistryState;
}

function setup(suppliers: Record<string, unknown>[] = []): void {
  clientMocks.rpcCalls.length = 0;
  clientMocks.toasts.length = 0;
  clientMocks.rpcImpls.clear();
  clientMocks.subscriptionStatus = "live";
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => makeRegistry(suppliers));
}

async function renderManager(): Promise<RenderHandle> {
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();
  return handle;
}

function press(handle: RenderHandle, testID: string): void {
  const element = findByTestId(handle.tree, testID);
  assert.ok(element, `missing pressable ${testID}`);
  (element!.props.onPress as () => void)();
  handle.tree = handle.rerender();
}

function changeText(handle: RenderHandle, testID: string, text: string): void {
  const element = findByTestId(handle.tree, testID);
  assert.ok(element, `missing input ${testID}`);
  (element!.props.onChangeText as (value: string) => void)(text);
  handle.tree = handle.rerender();
}

async function openAddDraft(handle: RenderHandle, baseURL: string): Promise<void> {
  press(handle, "dsh-add-supplier-btn");
  changeText(handle, "dsh-editor-display-name", "Snapshot Supplier");
  changeText(handle, "dsh-editor-id", "tp-snap");
  changeText(handle, "dsh-editor-base-url", baseURL);
}

/* ------------------------------ pure snapshot functions ------------------------------ */

test("DSH-L3 pure: snapshot normalizes request params and matches only unchanged drafts", () => {
  const snapshotFn = supplierManagerModule.snapshotDraftRequestParams as
    | ((draft: { baseURL: string; apiKey: string; headersText: string; clearApiKey: boolean }) => unknown)
    | undefined;
  const matchesFn = supplierManagerModule.draftRequestSnapshotMatches as
    | ((snapshot: unknown, draft: { baseURL: string; apiKey: string; headersText: string; clearApiKey: boolean } | null) => boolean)
    | undefined;
  assert.equal(typeof snapshotFn, "function", "supplier-manager must export snapshotDraftRequestParams");
  assert.equal(typeof matchesFn, "function", "supplier-manager must export draftRequestSnapshotMatches");

  const draft = {
    baseURL: "  https://a.example.com/v1  ",
    apiKey: "  sk-key  ",
    headersText: "X-A: 1\r\n\r\n  X-B: 2  \n",
    clearApiKey: false,
  };
  const snapshot = snapshotFn!(draft);
  assert.deepEqual(snapshot, {
    baseURL: "https://a.example.com/v1",
    apiKey: "sk-key",
    headersText: "X-A: 1\nX-B: 2",
    clearApiKey: false,
  });
  assert.equal(matchesFn!(snapshot, draft), true);
  assert.equal(matchesFn!(snapshot, { ...draft, baseURL: "https://a.example.com/v1" }), true, "trim-equivalent baseURL still matches");
  assert.equal(matchesFn!(snapshot, { ...draft, headersText: "X-A: 1\nX-B: 2\n" }), true, "whitespace-only headersText edits still match");
  assert.equal(matchesFn!(snapshot, { ...draft, baseURL: "https://b.example.com/v1" }), false);
  assert.equal(matchesFn!(snapshot, { ...draft, apiKey: "sk-other" }), false);
  assert.equal(matchesFn!(snapshot, { ...draft, headersText: "X-A: 9" }), false);
  assert.equal(matchesFn!(snapshot, { ...draft, clearApiKey: true }), false);
  assert.equal(matchesFn!(snapshot, null), false, "a closed draft never matches");
});

/* ------------------------------ fetch-models late results ------------------------------ */

test("DSH-L3: late fetch-models result is discarded when baseURL changed mid-flight", async () => {
  setup();
  let resolveFetch!: (value: unknown) => void;
  clientMocks.rpcImpls.set(fetchSupplierModels.name, () => new Promise((resolve) => { resolveFetch = resolve; }));
  const handle = await renderManager();
  await openAddDraft(handle, "https://old.example.com/v1");

  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  changeText(handle, "dsh-editor-base-url", "https://new.example.com/v1");

  resolveFetch({ models: [STALE_MODEL], latencyMs: 5 });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-model-check-stale-model"), null, "old-endpoint models must not enter the new draft");
  assert.equal(clientMocks.toasts.some((toast) => toast.message.includes("获取到")), false, "no misleading success toast");

  // The fetch lock is released even though the result was discarded.
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  assert.equal(clientMocks.rpcCalls.filter((call) => call.name === fetchSupplierModels.name).length, 2, "a fresh fetch can start after a discarded one");
  resolveFetch({ models: [], latencyMs: 1 });
  await flush();
  handle.instance.unmount();
});

test("DSH-L3: fetch-models result still applies when the draft parameters are unchanged", async () => {
  setup();
  let resolveFetch!: (value: unknown) => void;
  clientMocks.rpcImpls.set(fetchSupplierModels.name, () => new Promise((resolve) => { resolveFetch = resolve; }));
  const handle = await renderManager();
  await openAddDraft(handle, "https://same.example.com/v1");

  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  // Whitespace-only edits do not change the normalized request parameters.
  changeText(handle, "dsh-editor-base-url", "https://same.example.com/v1  ");

  resolveFetch({ models: [STALE_MODEL], latencyMs: 5 });
  await flush();
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-model-check-stale-model"), "matching snapshot keeps the result");
  assert.ok(clientMocks.toasts.some((toast) => toast.message.includes("获取到 1 个模型")));
  handle.instance.unmount();
});

test("DSH-L3: late fetch-models result is discarded when headersText or apiKey changed mid-flight", async () => {
  setup();
  let resolveFetch!: (value: unknown) => void;
  clientMocks.rpcImpls.set(fetchSupplierModels.name, () => new Promise((resolve) => { resolveFetch = resolve; }));
  const handle = await renderManager();
  await openAddDraft(handle, "https://old.example.com/v1");
  changeText(handle, "dsh-editor-headers", "X-Trace: 1");

  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  changeText(handle, "dsh-editor-headers", "X-Trace: 2");
  resolveFetch({ models: [STALE_MODEL], latencyMs: 5 });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-model-check-stale-model"), null, "headers edit discards the late result");
  handle.instance.unmount();

  setup();
  clientMocks.rpcImpls.set(fetchSupplierModels.name, () => new Promise((resolve) => { resolveFetch = resolve; }));
  const handle2 = await renderManager();
  await openAddDraft(handle2, "https://old.example.com/v1");
  press(handle2, "dsh-editor-fetch-models");
  await flush();
  handle2.tree = handle2.rerender();
  changeText(handle2, "dsh-editor-api-key", "sk-typed-mid-flight");
  resolveFetch({ models: [STALE_MODEL], latencyMs: 5 });
  await flush();
  handle2.tree = handle2.rerender();
  assert.equal(findByTestId(handle2.tree, "dsh-model-check-stale-model"), null, "apiKey edit discards the late result");
  handle2.instance.unmount();
});

test("DSH-L3: late fetch-models result is discarded when clearApiKey is toggled mid-flight", async () => {
  setup([makeSupplierView()]);
  let resolveFetch!: (value: unknown) => void;
  clientMocks.rpcImpls.set(fetchSupplierModels.name, () => new Promise((resolve) => { resolveFetch = resolve; }));
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");

  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-editor-clear-api-key");
  resolveFetch({ models: [STALE_MODEL], latencyMs: 5 });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-model-check-stale-model"), null, "clearApiKey toggle discards the late result");
  handle.instance.unmount();
});

test("DSH-L3: draft-session generation guard still discards results after cancel", async () => {
  setup();
  let resolveFetch!: (value: unknown) => void;
  clientMocks.rpcImpls.set(fetchSupplierModels.name, () => new Promise((resolve) => { resolveFetch = resolve; }));
  const handle = await renderManager();
  await openAddDraft(handle, "https://old.example.com/v1");

  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-editor-cancel");
  resolveFetch({ models: [STALE_MODEL], latencyMs: 5 });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(clientMocks.toasts.some((toast) => toast.message.includes("获取到")), false, "cancelled draft never receives late results");
  assert.equal(findByTestId(handle.tree, "dsh-supplier-editor"), null);
  handle.instance.unmount();
});

/* ------------------------------ test-connection late results ------------------------------ */

test("DSH-L3: late test-connection success is discarded when headers changed mid-flight", async () => {
  setup();
  let resolveTest!: (value: unknown) => void;
  clientMocks.rpcImpls.set(testSupplierConnection.name, () => new Promise((resolve) => { resolveTest = resolve; }));
  const handle = await renderManager();
  await openAddDraft(handle, "https://old.example.com/v1");
  changeText(handle, "dsh-editor-headers", "X-Trace: 1");

  press(handle, "dsh-editor-test-conn");
  await flush();
  handle.tree = handle.rerender();
  changeText(handle, "dsh-editor-headers", "X-Trace: 2");
  resolveTest({ ok: true, latencyMs: 7, modelCount: 3, error: null });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(textContent(handle.tree).includes("连通正常"), false, "stale success must not render");
  handle.instance.unmount();
});

test("DSH-L3: late test-connection failure is discarded when baseURL changed mid-flight, and applies when unchanged", async () => {
  setup();
  let rejectTest!: (reason?: unknown) => void;
  clientMocks.rpcImpls.set(testSupplierConnection.name, () => new Promise((_resolve, reject) => { rejectTest = reject; }));
  const handle = await renderManager();
  await openAddDraft(handle, "https://old.example.com/v1");

  press(handle, "dsh-editor-test-conn");
  await flush();
  handle.tree = handle.rerender();
  changeText(handle, "dsh-editor-base-url", "https://new.example.com/v1");
  rejectTest(new Error("old-endpoint boom"));
  await flush();
  handle.tree = handle.rerender();
  assert.equal(textContent(handle.tree).includes("old-endpoint boom"), false, "stale failure must not render for the new endpoint");

  // Unchanged parameters: the failure still surfaces.
  press(handle, "dsh-editor-test-conn");
  await flush();
  handle.tree = handle.rerender();
  rejectTest(new Error("current-endpoint boom"));
  await flush();
  handle.tree = handle.rerender();
  assert.ok(textContent(handle.tree).includes("current-endpoint boom"), "matching snapshot keeps the failure visible");
  handle.instance.unmount();
});
