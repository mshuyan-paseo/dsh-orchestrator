import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installClientTestHooks } from "./client-harness/register.ts";
import {
  clientMocks,
  findAllByType,
  findByTestId,
  renderComponent,
  textContent,
  walkElements,
  type RenderHandle,
  type TestElement,
} from "./client-harness/runtime.ts";
import {
  getSupplierRegistry,
  toggleSupplier,
  upsertSupplier,
  type SupplierRegistryState,
} from "../shared/contracts.ts";
import { REDACTED_SECRET_PLACEHOLDER } from "../shared/suppliers.ts";
import { SupplierStore } from "../server/supplier-store.ts";

/**
 * fix-r6-20261211 UI contract behavior tests (COMMON-R6 §3):
 * UI-1 supplier card header uses react-native Switch with a flex text column;
 * UI-2 the add-supplier action lives in the section body with a single visible entry;
 * DSH-L2 clear-saved-key affordance with mutual exclusion and lifecycle resets;
 * DSH-L1 editor faithfully shows [REDACTED] placeholders for secret headers.
 */

installClientTestHooks();
const { SupplierManagerSection } = (await import("../client/supplier-manager.tsx")) as {
  SupplierManagerSection: (props: any) => unknown;
};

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

function makeSupplierView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "tp1",
    displayName: "TokenPlan 一号供应商",
    enabled: true,
    api: "openai-completions",
    baseURL: "https://tokenplan.example.com/v1",
    compatPreset: "qwen_compat",
    compat: {},
    headers: {},
    models: [
      { id: "qwen4-max", name: "qwen4-max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text", "image"], reasoningEfforts: { off: null, high: "high" } },
    ],
    hasApiKey: true,
    apiKeyMasked: "sk-1****abcd",
    ...overrides,
  };
}

function makeRegistry(suppliers: Record<string, unknown>[], extra: Record<string, unknown> = {}): SupplierRegistryState {
  return {
    document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: suppliers as any },
    suppliers: suppliers as any,
    hasActiveManagedSuppliers: suppliers.some((s) => s.enabled && (s.models as unknown[]).length > 0),
    legacyFallbackActive: suppliers.length === 0,
    ...extra,
  } as SupplierRegistryState;
}

function setup(suppliers: Record<string, unknown>[], extra: Record<string, unknown> = {}): void {
  clientMocks.rpcCalls.length = 0;
  clientMocks.toasts.length = 0;
  clientMocks.rpcImpls.clear();
  clientMocks.subscriptionStatus = "live";
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => makeRegistry(suppliers, extra));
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

function countAddEntries(tree: unknown): number {
  let count = 0;
  walkElements(tree, (element) => {
    if (element.props.label === "添加供应商" || element.props.accessibilityLabel === "添加供应商") count += 1;
  });
  return count;
}

/* ------------------------------ UI-1 card header ------------------------------ */

test("UI-1: card header uses react-native Switch with accessibilityLabel, flex text column and preserved toggle semantics", async () => {
  const longName = "超长供应商名称用于验证窄屏换行可见性 TokenPlan Long Name";
  const longBaseUrl = "https://tokenplan-long-base-url.example.com/compatible-mode/v1";
  const view = makeSupplierView({
    displayName: longName,
    baseURL: longBaseUrl,
    models: [
      { id: "qwen4-max", name: "qwen4-max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text", "image"], reasoningEfforts: { off: null, high: "high" } },
      { id: "deepseek-v4.1-flash-1017", name: "deepseek-v4.1-flash-1017", contextWindow: 1_000_000, maxTokens: 384_000, input: ["text", "image"], reasoningEfforts: { off: null, high: "high" } },
      { id: "glm-5.3", name: "glm-5.3", contextWindow: 1_000_000, maxTokens: 131_072, input: ["text"], reasoningEfforts: { low: "low", high: "high" } },
    ],
  });
  setup([view]);
  const handle = await renderManager();

  const toggle = findByTestId(handle.tree, "dsh-toggle-supplier-tp1");
  assert.ok(toggle, "supplier toggle must keep its testID");
  assert.equal(toggle!.type, "Switch", "header switch must be react-native Switch, not the host SettingsSwitch row");
  assert.equal(toggle!.props.accessibilityLabel, `启用供应商 ${longName}`);
  assert.equal(toggle!.props.value, true);
  assert.equal(toggle!.props.disabled, false);
  assert.equal(toggle!.props.style?.flexShrink, 0, "switch must not shrink");

  const card = findByTestId(handle.tree, "dsh-managed-supplier-tp1")!;
  let textColumn: TestElement | null = null;
  walkElements(card, (element) => {
    const style = element.props.style as { flex?: number; minWidth?: number } | undefined;
    if (element.type === "View" && style?.flex === 1 && style?.minWidth === 0) textColumn = element;
  });
  assert.ok(textColumn, "text column must use flex:1 + minWidth:0 to keep positive width");
  const text = textContent(card);
  assert.ok(text.includes(longName), "long displayName must stay visible");
  assert.ok(text.includes("(tp1)"), "supplier id must stay visible");
  assert.ok(text.includes(longBaseUrl), "baseURL must stay visible (single-line ellipsis)");
  assert.ok(text.includes("已配置密钥"), "key status must stay visible");
  assert.ok(text.includes("qwen4-max") && text.includes("deepseek-v4.1-flash-1017") && text.includes("glm-5.3"), "model list must not be squeezed away");
  const baseUrlText = findAllByType(card, "Text").find((element) => textContent(element) === longBaseUrl);
  assert.equal(baseUrlText?.props.numberOfLines, 1, "baseURL keeps single-line ellipsis");

  // No empty-label host switch remains anywhere in the manager.
  for (const row of findAllByType(handle.tree, "SettingsSwitch")) {
    assert.notEqual(row.props.label, "", "host SettingsSwitch must never carry an empty label");
  }

  // Toggle semantics preserved: RPC payload + save-lock while in flight.
  let resolveToggle!: (value: unknown) => void;
  let toggleInput: unknown = null;
  clientMocks.rpcImpls.set(toggleSupplier.name, (input: unknown) => {
    toggleInput = input;
    return new Promise((resolve) => { resolveToggle = resolve; });
  });
  (toggle!.props.onValueChange as (value: boolean) => void)(false);
  await flush();
  handle.tree = handle.rerender();
  assert.deepEqual(toggleInput, { supplierId: "tp1", enabled: false });
  assert.equal(findByTestId(handle.tree, "dsh-edit-supplier-tp1")?.props.disabled, true, "toggle keeps the save lock while in flight");
  resolveToggle({ registry: makeRegistry([{ ...view, enabled: false }]), catalogRefreshed: true });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-edit-supplier-tp1")?.props.disabled, false);
  assert.equal(findByTestId(handle.tree, "dsh-toggle-supplier-tp1")?.props.value, false);
  handle.instance.unmount();
});

/* ------------------------------ UI-2 trailing removal ------------------------------ */

test("UI-2: add-supplier action sits in the card body (never trailing) with exactly one visible entry in every state", async () => {
  // Empty registry: the old empty-state duplicate add button must be gone.
  setup([]);
  let handle = await renderManager();
  let section = findAllByType(handle.tree, "SettingsSection").find((s) => s.props.testID === "dsh-supplier-manager-section")!;
  assert.ok(section);
  assert.equal(section.props.trailing, undefined, "SettingsSection.trailing must not be used");
  assert.ok(findByTestId(handle.tree, "dsh-add-supplier-btn"), "add action must render in the body");
  assert.equal(findByTestId(handle.tree, "dsh-empty-add-btn"), null, "the duplicate empty-state add entry must be unified");
  assert.equal(countAddEntries(handle.tree), 1, "exactly one add-supplier entry while empty");
  assert.ok(findByTestId(handle.tree, "dsh-empty-import-dsh-btn"), "empty-state import entry stays");
  press(handle, "dsh-add-supplier-btn");
  assert.ok(findByTestId(handle.tree, "dsh-supplier-editor"), "add action opens the editor");
  handle.instance.unmount();

  // Populated registry: still exactly one entry, still no trailing.
  setup([makeSupplierView()]);
  handle = await renderManager();
  section = findAllByType(handle.tree, "SettingsSection").find((s) => s.props.testID === "dsh-supplier-manager-section")!;
  assert.equal(section.props.trailing, undefined);
  assert.equal(countAddEntries(handle.tree), 1, "exactly one add-supplier entry with suppliers");
  assert.ok(findByTestId(handle.tree, "dsh-add-supplier-btn"));
  handle.instance.unmount();

  // Registry load error: entry stays visible but disabled (read-only protection).
  setup([], { loadError: "读取供应商配置失败，已禁止覆盖写入" });
  handle = await renderManager();
  const addBtn = findByTestId(handle.tree, "dsh-add-supplier-btn");
  assert.ok(addBtn);
  assert.equal(addBtn!.props.disabled, true);
  handle.instance.unmount();
});

/* ------------------------------ DSH-L2 clear saved key ------------------------------ */

test("DSH-L2: clear-saved-key button renders only when a key is stored", async () => {
  setup([makeSupplierView({ hasApiKey: true })]);
  let handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  assert.ok(findByTestId(handle.tree, "dsh-editor-clear-api-key"), "stored key offers the clear action");
  handle.instance.unmount();

  setup([makeSupplierView({ hasApiKey: false, apiKeyMasked: null })]);
  handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key"), null, "no stored key means no clear action");
  handle.instance.unmount();
});

test("DSH-L2: marking clear sends clearApiKey on save, and the marker resets after save/reopen", async () => {
  setup([makeSupplierView()]);
  let upsertInput: any = null;
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => {
    upsertInput = input;
    return {
      registry: makeRegistry([makeSupplierView({ hasApiKey: !input.clearApiKey, apiKeyMasked: input.clearApiKey ? null : "sk-1****abcd" })]),
      catalogRefreshed: true,
      warning: null,
    };
  });
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  press(handle, "dsh-editor-clear-api-key");
  assert.ok(findByTestId(handle.tree, "dsh-editor-clear-api-key-pending"), "pending clear must be announced");
  assert.ok(findByTestId(handle.tree, "dsh-editor-undo-clear-api-key"), "pending clear can be undone");
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key"), null, "clear and pending-clear are mutually exclusive");

  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();
  assert.equal(upsertInput?.clearApiKey, true, "save must transmit clearApiKey");
  assert.equal(upsertInput?.apiKey, undefined, "no new key is sent when clearing");

  // Reopen the draft after the clear: no stored key, no clear affordance, no stale marker.
  press(handle, "dsh-edit-supplier-tp1");
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key"), null);
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key-pending"), null);
  handle.instance.unmount();
});

test("DSH-L2: typing a new key cancels a pending clear (mutual exclusion)", async () => {
  setup([makeSupplierView()]);
  let upsertInput: any = null;
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => {
    upsertInput = input;
    return { registry: makeRegistry([makeSupplierView()]), catalogRefreshed: true, warning: null };
  });
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  press(handle, "dsh-editor-clear-api-key");
  assert.ok(findByTestId(handle.tree, "dsh-editor-clear-api-key-pending"));
  changeText(handle, "dsh-editor-api-key", "sk-brand-new-key");
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key-pending"), null, "typing resets the clear marker");
  assert.ok(findByTestId(handle.tree, "dsh-editor-clear-api-key"), "clear action returns after typing");
  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();
  assert.equal(upsertInput?.apiKey, "sk-brand-new-key");
  assert.equal(upsertInput?.clearApiKey, undefined, "clearApiKey must not accompany a new key");
  handle.instance.unmount();
});

test("DSH-L2: undo and cancel/reopen reset the clear marker", async () => {
  setup([makeSupplierView()]);
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  press(handle, "dsh-editor-clear-api-key");
  press(handle, "dsh-editor-undo-clear-api-key");
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key-pending"), null);
  assert.ok(findByTestId(handle.tree, "dsh-editor-clear-api-key"));

  press(handle, "dsh-editor-clear-api-key");
  press(handle, "dsh-editor-cancel");
  press(handle, "dsh-edit-supplier-tp1");
  assert.equal(findByTestId(handle.tree, "dsh-editor-clear-api-key-pending"), null, "cancel/reopen must reset the marker");
  assert.ok(findByTestId(handle.tree, "dsh-editor-clear-api-key"));
  handle.instance.unmount();
});

/* ------------------------------ DSH-L1 editor placeholders ------------------------------ */

test("DSH-L1: editor shows [REDACTED] placeholders for secret headers and saves them unchanged for server backfill", async () => {
  setup([
    makeSupplierView({
      headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, "X-Trace-Id": "trace-visible-001" },
    }),
  ]);
  let upsertInput: any = null;
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => {
    upsertInput = input;
    return { registry: makeRegistry([makeSupplierView()]), catalogRefreshed: true, warning: null };
  });
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  const headersValue = findByTestId(handle.tree, "dsh-editor-headers")!.props.value as string;
  assert.ok(headersValue.includes(`x-api-key: ${REDACTED_SECRET_PLACEHOLDER}`), "secret header shows the placeholder");
  assert.ok(headersValue.includes("X-Trace-Id: trace-visible-001"), "non-secret header stays readable");

  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();
  assert.equal(upsertInput?.supplier?.headers?.["x-api-key"], REDACTED_SECRET_PLACEHOLDER, "unchanged placeholder is sent back for server-side backfill");
  assert.equal(upsertInput?.supplier?.headers?.["X-Trace-Id"], "trace-visible-001");
  handle.instance.unmount();
});

/* ------------------------------ P4-10 cross-origin save rejection ------------------------------ */

test("P4-10: cross-origin save rejection surfaces the real server error naming the headers and keeps the editor open", async () => {
  // Produce the authoritative rejection with a real SupplierStore (no mock wording).
  const dir = await mkdtemp(join(tmpdir(), "dsh-p4-ui-cross-origin-"));
  let serverError: Error | null = null;
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    const baseSupplier = {
      id: "tp1",
      displayName: "TokenPlan",
      enabled: true,
      api: "openai-completions" as const,
      baseURL: "https://a.example.com/v1",
      compatPreset: "qwen_compat" as const,
      compat: {},
      headers: { "x-api-key": "sk-stored-secret-123" },
      models: [{ id: "qwen4-max", name: "qwen4-max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text", "image"] as ("text" | "image")[], reasoningEfforts: { off: null, high: "high" } }],
    };
    await store.upsertSupplier({ supplier: baseSupplier });
    try {
      await store.upsertSupplier({
        previousId: "tp1",
        supplier: { ...baseSupplier, baseURL: "https://evil.example.net/v1", headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER } },
      });
    } catch (err) {
      serverError = err instanceof Error ? err : new Error(String(err));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.ok(serverError, "the store must reject a cross-origin save that still carries placeholders");
  assert.match(serverError!.message, /x-api-key/);

  // Drive the UI with that exact server error: the user must see it, and the draft must stay open.
  setup([makeSupplierView({ headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER } })]);
  clientMocks.rpcImpls.set(upsertSupplier.name, async () => {
    throw serverError;
  });
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  changeText(handle, "dsh-editor-base-url", "https://evil.example.net/v1");
  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();
  const errorToast = clientMocks.toasts.find((toast) => toast.variant === "error");
  assert.ok(errorToast, "the rejection must surface as an error toast");
  assert.ok(errorToast!.message.includes("x-api-key"), "the toast must name the header that needs re-entry");
  assert.ok(findByTestId(handle.tree, "dsh-supplier-editor"), "a rejected save keeps the editor open for correction");
  handle.instance.unmount();
});

/* ------------------------------ P4-11 compat switch behavior ------------------------------ */

function findCompatSwitch(tree: unknown, label: string): TestElement | undefined {
  return findAllByType(tree, "Switch").find((element) => element.props.accessibilityLabel === label);
}

test("P4-11: custom preset compat switches write the three compat fields into the save payload", async () => {
  setup([makeSupplierView()]);
  let upsertInput: any = null;
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => {
    upsertInput = input;
    return { registry: makeRegistry([makeSupplierView()]), catalogRefreshed: true, warning: null };
  });
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");

  // Select the custom preset through the real select callback.
  const preset = findByTestId(handle.tree, "dsh-editor-compat-preset");
  assert.ok(preset, "compat preset select must exist");
  (preset!.props.onValueChange as (value: string) => void)("custom");
  handle.tree = handle.rerender();

  const reasoning = findCompatSwitch(handle.tree, "supportsReasoningEffort");
  const developer = findCompatSwitch(handle.tree, "supportsDeveloperRole");
  const strict = findCompatSwitch(handle.tree, "supportsStrictMode");
  assert.ok(reasoning, "supportsReasoningEffort switch must render for custom preset");
  assert.ok(developer, "supportsDeveloperRole switch must render for custom preset");
  assert.ok(strict, "supportsStrictMode switch must render for custom preset");
  assert.equal(reasoning!.props.disabled, false);
  assert.equal(developer!.props.disabled, false);
  assert.equal(strict!.props.disabled, false);

  // Flip all three away from the qwen defaults (true/false/true) and verify the value round-trip.
  (reasoning!.props.onValueChange as (value: boolean) => void)(false);
  handle.tree = handle.rerender();
  (findCompatSwitch(handle.tree, "supportsDeveloperRole")!.props.onValueChange as (value: boolean) => void)(true);
  handle.tree = handle.rerender();
  (findCompatSwitch(handle.tree, "supportsStrictMode")!.props.onValueChange as (value: boolean) => void)(false);
  handle.tree = handle.rerender();
  assert.equal(findCompatSwitch(handle.tree, "supportsReasoningEffort")!.props.value, false);
  assert.equal(findCompatSwitch(handle.tree, "supportsDeveloperRole")!.props.value, true);
  assert.equal(findCompatSwitch(handle.tree, "supportsStrictMode")!.props.value, false);

  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();
  assert.ok(upsertInput, "save must transmit the draft");
  assert.equal(upsertInput.supplier.compatPreset, "custom");
  assert.equal(upsertInput.supplier.compat.supportsReasoningEffort, false);
  assert.equal(upsertInput.supplier.compat.supportsDeveloperRole, true);
  assert.equal(upsertInput.supplier.compat.supportsStrictMode, false);
  handle.instance.unmount();
});

test("P4-11: compat switches are disabled while the editor is locked by an in-flight save", async () => {
  setup([makeSupplierView()]);
  let resolveSave!: (value: unknown) => void;
  clientMocks.rpcImpls.set(upsertSupplier.name, () => new Promise((resolve) => { resolveSave = resolve; }));
  const handle = await renderManager();
  press(handle, "dsh-edit-supplier-tp1");
  (findByTestId(handle.tree, "dsh-editor-compat-preset")!.props.onValueChange as (value: string) => void)("custom");
  handle.tree = handle.rerender();

  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();
  for (const label of ["supportsReasoningEffort", "supportsDeveloperRole", "supportsStrictMode"]) {
    const element = findCompatSwitch(handle.tree, label);
    assert.ok(element, `${label} switch must stay mounted while locked`);
    assert.equal(element!.props.disabled, true, `${label} must be disabled while isLocked`);
  }

  resolveSave({ registry: makeRegistry([makeSupplierView()]), catalogRefreshed: true, warning: null });
  await flush();
  handle.tree = handle.rerender();
  handle.instance.unmount();
});
