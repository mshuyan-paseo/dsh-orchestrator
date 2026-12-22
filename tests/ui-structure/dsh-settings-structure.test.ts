/**
 * canonical-v3 G2 runtime structure scenarios for dsh-orchestrator (COMMON §6, ADOPTION §6/§8).
 * Renders the REAL screens through the faithful host doubles (SettingsCard Children.toArray
 * wrapping) and asserts the rendered host tree is structurally clean (U1-U5). Covers both
 * settings-component screen files: client/settings-screen.tsx (whole screen) and
 * client/supplier-manager.tsx (mounted inside the screen AND rendered directly).
 *
 * Minimum scenario set per ADOPTION §6: loading / empty / full / error / every collapsible
 * region expanded+collapsed / disabled-locked / compact. Data is built with the repo's real zod
 * schemas. Interactions use act()-wrapped presses; deferred promises drive in-flight states.
 *
 * P5 red→green: before the fix these scenarios report the routing-role block U5×1 + U2×3
 * (ADOPTION §8) plus the editor CompatPresetSelect U2 and the JSON-panel IncludeSecretsExportSwitch
 * U2 (controller §10.7). After the fix every scenario is clean.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { act, type ReactTestRenderer } from "react-test-renderer";
import { createElement as h } from "react";
import { assertCleanStructure, checkStructure, renderStructure, unmountStructure, ROW_TYPES } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { OrchestratorSettingsScreen } from "../../client/settings-screen.tsx";
import { SupplierManagerSection } from "../../client/supplier-manager.tsx";
import { SnapshotSchema, SupplierRegistryStateSchema } from "../../shared/contracts.ts";
import { DEFAULT_SETTINGS } from "../../shared/settings.ts";

const theme = {
  colors: {
    accent: "#00aa66", accentForeground: "#ffffff", border: "#333333",
    foreground: "#000000", foregroundMuted: "#666666", statusDanger: "#ff0000",
    statusSuccess: "#00aa00", statusWarning: "#ffaa00", surface0: "#ffffff",
    surface1: "#f5f5f5", surface2: "#eeeeee",
  },
} as any;

const supplierConfig = {
  id: "s1", displayName: "Supplier One", enabled: true,
  baseURL: "https://api.example.com/v1",
  models: [{ id: "qwen4-max", name: "Qwen4 Max" }, { id: "glm-5.3", name: "GLM 5.3" }],
};

function makeRegistry(overrides: Record<string, unknown> = {}) {
  return SupplierRegistryStateSchema.parse({
    document: { suppliers: [supplierConfig] },
    suppliers: [{ ...supplierConfig, hasApiKey: true, apiKeyMasked: "sk-***" }],
    hasActiveManagedSuppliers: true, legacyFallbackActive: false, loadError: null,
    ...overrides,
  });
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return SnapshotSchema.parse({
    updatedAt: 1765000000000, targetModel: "qwen4-max", nextResetAt: 1767000000000,
    canDispatch: true, availabilityReason: "available", availableCount: 1, availableSuppliers: ["s1"],
    effectiveThinkingOptionId: "auto",
    availableModels: [{ modelName: "qwen4-max", suppliers: ["s1"], thinkingOptionIds: ["auto", "high"], highestThinkingOptionId: "high" }],
    suppliers: [{
      modelId: "qwen4-max", supplier: "s1", modelName: "qwen4-max", state: "closed",
      tripKind: null, trippedAt: null, resetAt: null, lastError: null, tripCount: 0,
      probeInFlightJobId: null, lastSuccessAt: 1765000000000,
    }],
    recentJobs: [{
      jobId: "j1", title: "示例任务", parentAgentId: "p", childAgentId: "c", supplier: "s1",
      modelId: "qwen4-max", status: "completed", attempts: 1, triedSuppliers: ["s1"],
      createdAt: 1765000000000, updatedAt: 1765000000000, lastError: null,
    }],
    discoveryError: null, persistenceError: null,
    ...overrides,
  });
}

function stubLoads(registry: any = makeRegistry(), snapshot: any = makeSnapshot()) {
  harness.rpcImpls["dsh-orchestrator.suppliers.get"] = async () => registry;
  harness.rpcImpls["dsh-orchestrator.snapshot"] = async () => snapshot;
}

async function renderScreen(layout: any = { compact: false, platform: "web" }) {
  return renderStructure(h(OrchestratorSettingsScreen, { theme, host: { id: "host", label: "Host" }, layout }));
}

async function renderManager() {
  return renderStructure(h(SupplierManagerSection, { theme, onRegistryChanged: () => {} }));
}

async function press(renderer: ReactTestRenderer, testID: string) {
  const node = renderer.root.findByProps({ testID });
  await act(async () => { node.props.onPress(); });
}

async function changeText(renderer: ReactTestRenderer, testID: string, text: string) {
  const node = renderer.root.findByProps({ testID });
  await act(async () => { node.props.onChangeText(text); });
}

async function selectValue(renderer: ReactTestRenderer, testID: string, value: string) {
  const node = renderer.root.findByProps({ testID });
  await act(async () => { node.props.onValueChange(value); });
}

function clean(renderer: ReactTestRenderer, scenario: string) {
  const result = checkStructure(renderer.toJSON());
  console.log(`[dsh:${scenario}] cards=${result.stats.cards} slots=${result.stats.slots} rows=${result.stats.rows} sections=${result.stats.sections} zeroRowSlots=${result.stats.zeroRowSlots.length} violations=${result.violations.length}`);
  return assertCleanStructure(renderer.toJSON());
}

/** Nearest enclosing SettingsCard direct-child slot (host divider container) of an instance. */
function nearestCardSlot(instance: any): any | null {
  let cur = instance.parent;
  while (cur) {
    if (cur.props?.["data-spike"] === "card-slot") return cur;
    cur = cur.parent;
  }
  return null;
}

/** Count host Settings* row nodes in an instance subtree. */
function countHostRows(instance: any): number {
  let n = ROW_TYPES.has(instance.type) ? 1 : 0;
  for (const child of instance.children ?? []) {
    if (child && typeof child === "object") n += countHostRows(child);
  }
  return n;
}

/* ------------------------------ settings-screen.tsx ------------------------------ */

test("screen: settings loading renders plain text with no cards", async () => {
  resetHarness();
  harness.settingsOverride = { status: "loading" };
  stubLoads();
  const r = await renderScreen();
  const result = clean(r, "settings-loading");
  assert.equal(result.stats.cards, 0);
  await unmountStructure(r);
});

test("screen: settings invalid recovery card has two direct action rows", async () => {
  resetHarness();
  harness.settingsOverride = { status: "invalid", reload: async () => {}, reset: async () => true };
  stubLoads();
  const r = await renderScreen();
  const result = clean(r, "settings-invalid");
  assert.equal(result.stats.rows, 2);
  await unmountStructure(r);
});

test("screen: registry loading then resolved stays structurally clean", async () => {
  resetHarness();
  let resolveRegistry!: (value: any) => void;
  harness.rpcImpls["dsh-orchestrator.suppliers.get"] = () => new Promise((resolve) => { resolveRegistry = resolve; });
  harness.rpcImpls["dsh-orchestrator.snapshot"] = async () => makeSnapshot();
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-manager-loading" }));
  clean(r, "registry-loading");
  await act(async () => { resolveRegistry(makeRegistry()); });
  assert.ok(r.root.findByProps({ testID: "dsh-managed-supplier-s1" }));
  clean(r, "registry-resolved");
  await unmountStructure(r);
});

test("screen: empty registry and empty snapshot", async () => {
  resetHarness();
  stubLoads(
    makeRegistry({ document: { suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false }),
    makeSnapshot({ availableModels: [], suppliers: [], recentJobs: [], availableCount: 0, availableSuppliers: [], canDispatch: false, availabilityReason: "no_models" }),
  );
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-empty" }));
  clean(r, "empty");
  await unmountStructure(r);
});

test("screen: full data with advanced options collapsed then expanded", async () => {
  resetHarness();
  stubLoads();
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-managed-supplier-s1" }));
  clean(r, "full-collapsed");
  await press(r, "dsh-advanced-toggle");
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-priority-input" }));
  assert.ok(r.root.findByProps({ testID: "dsh-reset-defaults" }));
  clean(r, "full-expanded");
  await press(r, "dsh-advanced-toggle");
  clean(r, "full-recollapsed");
  await unmountStructure(r);
});

test("screen: snapshot RPC failure shows error and retry rows", async () => {
  resetHarness();
  harness.rpcImpls["dsh-orchestrator.suppliers.get"] = async () => makeRegistry();
  harness.rpcImpls["dsh-orchestrator.snapshot"] = async () => { throw new Error("daemon offline"); };
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-suppliers-error" }));
  assert.ok(r.root.findByProps({ testID: "dsh-retry-snapshot" }));
  clean(r, "snapshot-error");
  await unmountStructure(r);
});

test("screen: registry loadError read-only protection block", async () => {
  resetHarness();
  stubLoads(makeRegistry({ loadError: "disk corrupt" }));
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-registry-load-error" }));
  clean(r, "registry-load-error");
  await unmountStructure(r);
});

test("screen: registry RPC failure shows retry action row", async () => {
  resetHarness();
  harness.rpcImpls["dsh-orchestrator.suppliers.get"] = async () => { throw new Error("registry unavailable"); };
  harness.rpcImpls["dsh-orchestrator.snapshot"] = async () => makeSnapshot();
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-manager-error" }));
  clean(r, "registry-rpc-error");
  await unmountStructure(r);
});

test("screen: subscription disconnected warning and reconnect rows", async () => {
  resetHarness();
  stubLoads();
  harness.subscriptionState = { status: "closed", error: null };
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-subscription-disconnected" }));
  assert.ok(r.root.findByProps({ testID: "dsh-reconnect-subscription" }));
  clean(r, "subscription-closed");
  await unmountStructure(r);
});

test("screen: compact ios layout with full data, advanced expanded", async () => {
  resetHarness();
  stubLoads();
  const r = await renderScreen({ compact: true, platform: "ios" });
  assert.ok(r.root.findByProps({ testID: "dsh-managed-supplier-s1" }));
  clean(r, "compact-ios");
  await press(r, "dsh-advanced-toggle");
  clean(r, "compact-ios-expanded");
  await unmountStructure(r);
});

test("screen: disabled orchestration shows paused notice", async () => {
  resetHarness();
  harness.settingsOverride = {
    status: "ready", values: { ...DEFAULT_SETTINGS, enabled: false }, saving: false,
    saveError: null, revision: "1", save: async () => true, reload: async () => {}, reset: async () => true,
  };
  stubLoads();
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-paused-notice" }));
  clean(r, "disabled");
  await unmountStructure(r);
});

test("screen: delegation independently disabled shows its notice and stays structurally clean (v0.7.2)", async () => {
  resetHarness();
  harness.settingsOverride = {
    status: "ready", values: { ...DEFAULT_SETTINGS, delegationEnabled: false }, saving: false,
    saveError: null, revision: "1", save: async () => true, reload: async () => {}, reset: async () => true,
  };
  stubLoads();
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-delegation-paused-notice" }));
  assert.ok(r.root.findByProps({ testID: "dsh-delegation-enabled" }));
  clean(r, "delegation-disabled");
  await unmountStructure(r);
});

test("screen: persistence degraded warning and reset confirmation block", async () => {
  resetHarness();
  stubLoads(makeRegistry(), makeSnapshot({ persistenceError: "disk full" }));
  const r = await renderScreen();
  assert.ok(r.root.findByProps({ testID: "dsh-persistence-degraded" }));
  clean(r, "persistence-degraded");
  await press(r, "dsh-reset-state-btn");
  assert.ok(r.root.findByProps({ testID: "dsh-reset-state-confirm" }));
  clean(r, "persistence-confirm");
  await unmountStructure(r);
});

/* ------------------------------ supplier-manager.tsx (direct) ------------------------------ */

test("manager: full list with tools panel collapsed", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  assert.ok(r.root.findByProps({ testID: "dsh-managed-supplier-s1" }));
  clean(r, "manager-full-collapsed");
  await unmountStructure(r);
});

test("manager: the single scheduling-model select occupies one divided card slot; legacy role selects are gone (R51)", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  // 派单 141：旧默认/快速/复杂三角色合并为唯一“调度模型（DeepSeek）”选择；即使当前只有非
  // DeepSeek 模型也保留该控件并给出明确提示（本夹具仅含 qwen/glm，故显示无 DeepSeek 提示）。
  const fields = ["schedulingModel"];
  const roleSelects = r.root.findAll(
    (n) => String(n.type) === "SettingsSelect" && typeof n.props.testID === "string" && (n.props.testID as string).startsWith("dsh-role-"),
  );
  assert.equal(roleSelects.length, fields.length, "exactly one scheduling-model select renders");
  const byTestID = new Map(roleSelects.map((n) => [n.props.testID as string, n]));
  const slots: any[] = [];
  for (const field of fields) {
    const node = byTestID.get(`dsh-role-${field}`);
    assert.ok(node, `dsh-role-${field} must render exactly once in full data`);
    const slot = nearestCardSlot(node);
    assert.ok(slot, `dsh-role-${field} must sit in a SettingsCard direct-child slot`);
    assert.equal(slot.props.style?.borderTopWidth, 1, `dsh-role-${field} slot must carry a divider (rowBorder)`);
    assert.equal(countHostRows(slot), 1, `dsh-role-${field} slot must hold exactly one host row`);
    slots.push(slot);
  }
  assert.equal(new Set(slots).size, fields.length, "each role select occupies a DISTINCT card slot (not shared)");
  const scheduling = byTestID.get("dsh-role-schedulingModel")!;
  assert.equal(scheduling.props.label, "调度模型（DeepSeek）");
  assert.deepEqual(scheduling.props.options, [{ value: "", label: "自动（DeepSeek 最新版本）" }], "无 DeepSeek 时仅保留自动项，绝不列 qwen/glm");
  assert.ok(String(scheduling.props.hint).includes("未发现可用的 DeepSeek 模型"));
  for (const legacy of ["defaultModel", "fastModel", "complexModel"]) {
    assert.equal(byTestID.has(`dsh-role-${legacy}`), false, `legacy role ${legacy} must not render`);
  }
  clean(r, "manager-routing-roles");
  await unmountStructure(r);
});

test("manager: tools panel expanded then collapsed (JSON closed)", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-supplier-tools-toggle");
  assert.ok(r.root.findByProps({ testID: "dsh-tools-import-dsh" }));
  clean(r, "manager-tools-expanded");
  await press(r, "dsh-supplier-tools-toggle");
  clean(r, "manager-tools-collapsed");
  await unmountStructure(r);
});

test("manager: tools and JSON panel expanded", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-supplier-tools-toggle");
  await press(r, "dsh-tools-json-toggle");
  assert.ok(r.root.findByProps({ testID: "dsh-json-textarea" }));
  clean(r, "manager-json-expanded");
  await unmountStructure(r);
});

test("manager: add draft editor open on empty registry", async () => {
  resetHarness();
  stubLoads(makeRegistry({ document: { suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false }));
  const r = await renderManager();
  await press(r, "dsh-add-supplier-btn");
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-editor" }));
  clean(r, "manager-add-draft");
  await unmountStructure(r);
});

test("manager: edit draft editor open on full registry", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-edit-supplier-s1");
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-editor" }));
  // R4 S3: the routing-role block must be present (regression guard for the P5 keyed-array fix).
  assert.ok(r.root.findAllByProps({ testID: "dsh-role-schedulingModel" }).length > 0, "scheduling-model select must render in the editor scenario");
  clean(r, "manager-edit-draft");
  await unmountStructure(r);
});

test("manager: edit draft with custom preset compat switches expanded", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-edit-supplier-s1");
  await selectValue(r, "dsh-editor-compat-preset", "custom");
  assert.ok(r.root.findByProps({ accessibilityLabel: "supportsReasoningEffort" }));
  clean(r, "manager-custom-preset");
  await unmountStructure(r);
});

test("manager: per-model configuration expanded", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-edit-supplier-s1");
  await press(r, "dsh-model-config-toggle-qwen4-max");
  assert.ok(r.root.findByProps({ testID: "dsh-model-context-window-qwen4-max" }));
  clean(r, "manager-model-config");
  await unmountStructure(r);
});

test("manager: delete confirmation block", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-delete-supplier-s1");
  assert.ok(r.root.findByProps({ testID: "dsh-confirm-delete-s1" }));
  clean(r, "manager-delete-confirm");
  await unmountStructure(r);
});

test("manager: export-to-dsh confirmation block", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-supplier-tools-toggle");
  await press(r, "dsh-tools-export-dsh");
  assert.ok(r.root.findByProps({ testID: "dsh-export-dsh-confirm" }));
  clean(r, "manager-export-confirm");
  await unmountStructure(r);
});

test("manager: JSON replace confirmation block", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-supplier-tools-toggle");
  await press(r, "dsh-tools-json-toggle");
  await changeText(r, "dsh-json-textarea", "{}");
  await press(r, "dsh-json-import-replace-btn");
  assert.ok(r.root.findByProps({ testID: "dsh-json-replace-confirm" }));
  clean(r, "manager-json-replace-confirm");
  await unmountStructure(r);
});

test("manager: locked while a save is in flight (editor open)", async () => {
  resetHarness();
  stubLoads();
  harness.rpcImpls["dsh-orchestrator.suppliers.upsert"] = () => new Promise(() => {});
  const r = await renderManager();
  await press(r, "dsh-edit-supplier-s1");
  await press(r, "dsh-editor-save");
  assert.ok(r.root.findByProps({ testID: "dsh-supplier-editor" }));
  clean(r, "manager-locked");
  await unmountStructure(r);
});

test("manager: editor cancel returns to the list", async () => {
  resetHarness();
  stubLoads();
  const r = await renderManager();
  await press(r, "dsh-edit-supplier-s1");
  await press(r, "dsh-editor-cancel");
  assert.equal(r.root.findAllByProps({ testID: "dsh-supplier-editor" }).length, 0);
  clean(r, "manager-editor-cancel");
  await unmountStructure(r);
});
