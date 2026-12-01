import assert from "node:assert/strict";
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
import type { JobSummary, Snapshot, SupplierStatus } from "../shared/contracts.ts";
import { DEFAULT_SETTINGS, type OrchestratorSettingsValues } from "../shared/settings.ts";

installClientTestHooks();
const { OrchestratorSettingsScreen } = (await import("../client/settings-screen.tsx")) as {
  OrchestratorSettingsScreen: (props: any) => unknown;
};

const fakeTheme = {
  colors: {
    foreground: "#000000",
    foregroundMuted: "#666666",
    statusDanger: "#ff0000",
    statusWarning: "#ffaa00",
    statusSuccess: "#00aa00",
    surface0: "#ffffff",
    surface2: "#eeeeee",
  },
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Local-time construction keeps formatted expectations timezone-independent. */
const SAMPLE_TS = new Date(2026, 0, 5, 8, 30).getTime();

function supplierStatus(supplier: string, modelName: string, state: "closed" | "open" | "half-open" = "closed"): SupplierStatus {
  return {
    modelId: JSON.stringify([supplier, modelName]),
    supplier,
    modelName,
    state,
    tripKind: state === "open" ? "quota" : null,
    trippedAt: state === "open" ? 1_000 : null,
    resetAt: state === "open" ? 9_000_000 : null,
    lastError: null,
    tripCount: state === "open" ? 1 : 0,
    probeInFlightJobId: null,
    lastSuccessAt: null,
  };
}

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    updatedAt: 1_000,
    targetModel: DEFAULT_SETTINGS.targetModel,
    nextResetAt: 2_000_000,
    canDispatch: true,
    availabilityReason: "available",
    availableCount: 1,
    availableSuppliers: ["tp1"],
    effectiveThinkingOptionId: "xhigh",
    availableModels: [
      { modelName: DEFAULT_SETTINGS.targetModel, suppliers: ["tp1"], thinkingOptionIds: ["off", "low", "high", "xhigh"], highestThinkingOptionId: "xhigh" },
      { modelName: "glm-5.3", suppliers: ["tp2", "tp3"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
    ],
    suppliers: [supplierStatus("tp1", DEFAULT_SETTINGS.targetModel)],
    recentJobs: [],
    discoveryError: null,
    ...overrides,
  };
}

function makeJob(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    jobId: "job-1",
    title: "任务",
    parentAgentId: "parent-1",
    childAgentId: "child-1",
    supplier: "tp1",
    modelId: JSON.stringify(["tp1", DEFAULT_SETTINGS.targetModel]),
    status: "completed",
    attempts: 1,
    triedSuppliers: ["tp1"],
    createdAt: 1_000,
    updatedAt: 2_000,
    lastError: null,
    ...overrides,
  };
}

function setupScreen(values: Partial<OrchestratorSettingsValues> = {}) {
  clientMocks.rpcCalls.length = 0;
  clientMocks.subscriptionInputs.length = 0;
  clientMocks.toasts.length = 0;
  clientMocks.subscriptionCallbacks.clear();
  clientMocks.subscriptionStatus = "live";
  clientMocks.subscriptionError = null;
  const settingsState = {
    status: "ready" as const,
    values: { ...DEFAULT_SETTINGS, ...values },
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    save: async (next: any, revision: string) => {
      saves.push({ values: next, revision });
      return true;
    },
    reset: async () => true,
    reload: async () => undefined,
  };
  const saves: Array<{ values: any; revision: string }> = [];
  clientMocks.settings = settingsState;
  return { settingsState, saves };
}

function mockSnapshotRpc(snapshot: Snapshot): void {
  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", async () => snapshot);
  clientMocks.rpcImpls.set("dsh-orchestrator.clear-breaker", async () => snapshot);
}

async function renderReady(): Promise<RenderHandle> {
  const handle = renderComponent(OrchestratorSettingsScreen, { theme: fakeTheme, layout: { compact: false } });
  await flush();
  handle.tree = handle.rerender();
  return handle;
}

function selectFilter(handle: RenderHandle, model: string): void {
  const filter = findByTestId(handle.tree, "dsh-breaker-model-filter");
  assert.ok(filter, "breaker model filter should be visible");
  (filter!.props.onValueChange as (value: string) => void)(model);
  handle.tree = handle.rerender();
}

function findSection(tree: unknown, title: string): TestElement | null {
  return findAllByType(tree, "SettingsSection").find((section) => section.props.title === title) ?? null;
}

function collectTestIds(node: unknown): string[] {
  const ids: string[] = [];
  walkElements(node, (element) => {
    if (typeof element.props.testID === "string") ids.push(element.props.testID);
  });
  return ids;
}

function press(handle: RenderHandle, testID: string): void {
  const element = findByTestId(handle.tree, testID);
  assert.ok(element, `missing pressable ${testID}`);
  (element!.props.onPress as () => void)();
  handle.tree = handle.rerender();
}

function changeSelect(handle: RenderHandle, testID: string, value: string): void {
  const element = findByTestId(handle.tree, testID);
  assert.ok(element, `missing select ${testID}`);
  (element!.props.onValueChange as (value: string) => void)(value);
  handle.tree = handle.rerender();
}

/* ------------------------------ top level & master switch ------------------------------ */

test("top description is a single sentence and the master switch keeps its contract", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const text = textContent(handle.tree);
  assert.ok(text.includes("自动调度 DSH 子代理并按供应商健康度切源，额度耗尽自动切换并在次月 1 日 00:00 恢复。"));
  // The old four-line parenthetical description is gone.
  assert.ok(!text.includes("自动为主会话注入"));
  assert.ok(!text.includes("全耗尽后立即交回主代理自行完成"));

  const toggle = findByTestId(handle.tree, "dsh-orchestrator-enabled")!;
  assert.equal(toggle.props.label, "启用 DSH 自动调度");
  assert.equal(toggle.props.hint, "开启后主会话自动挂载 DSH 调度工具");
  assert.equal(toggle.props.value, true);
  handle.instance.unmount();
});

test("disabling the orchestrator collapses strategy/supplier/advanced sections into a pause notice", async () => {
  setupScreen({ enabled: false });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const tree = handle.tree;

  const notice = findByTestId(tree, "dsh-paused-notice");
  assert.ok(notice);
  assert.equal(notice!.props.label, "已暂停自动调度");
  assert.equal(notice!.props.hint, "开启上方开关后可配置调度策略与查看供应商状态");

  for (const testID of [
    "dsh-delegation-mode",
    "dsh-model-selection-mode",
    "dsh-auto-accept",
    "dsh-target-model-select",
    "dsh-thinking-level",
    "dsh-breaker-model-filter",
    "dsh-refresh-models",
    "dsh-supplier-tp1",
    "dsh-clear-all-breakers",
    "dsh-advanced-toggle",
    "dsh-reset-defaults",
  ]) {
    assert.equal(findByTestId(tree, testID), null, `${testID} must be hidden while disabled`);
  }
  const text = textContent(tree);
  assert.ok(!text.includes("调度策略"));
  assert.ok(!text.includes("供应商状态"));
  assert.ok(!text.includes("高级选项"));
  assert.ok(!text.includes("最近调度记录"), "no history means no jobs section while disabled");
  // No greyed-out disabled rows are rendered instead.
  assert.equal(findAllByType(tree, "SettingsSelect").length, 0);
  handle.instance.unmount();
});

test("disabling keeps historical recent jobs but still hides configuration", async () => {
  setupScreen({ enabled: false });
  mockSnapshotRpc(makeSnapshot({ recentJobs: [makeJob({ jobId: "j1", title: "历史任务" })] }));
  const handle = await renderReady();
  assert.ok(findSection(handle.tree, "最近调度记录"));
  const rows = findAllByType(handle.tree, "SettingsRow");
  assert.ok(rows.some((row) => row.props.label === "历史任务"));
  assert.equal(findByTestId(handle.tree, "dsh-delegation-mode"), null);
  assert.equal(findByTestId(handle.tree, "dsh-advanced-toggle"), null);
  handle.instance.unmount();
});

test("master switch saves the enabled flag", async () => {
  const { saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  (findByTestId(handle.tree, "dsh-orchestrator-enabled")!.props.onValueChange as (value: boolean) => void)(false);
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.values.enabled, false);
  handle.instance.unmount();
});

/* ------------------------------ strategy section: mutual exclusion rule A ------------------------------ */

test("dynamic mode renders exactly three strategy rows and hides every locked-mode control", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const section = findSection(handle.tree, "调度策略");
  assert.ok(section, "strategy section must exist");
  assert.deepEqual(collectTestIds(section).sort(), ["dsh-auto-accept", "dsh-delegation-mode", "dsh-model-selection-mode"]);

  for (const testID of ["dsh-target-model-select", "dsh-target-model-input", "dsh-save-target-model", "dsh-thinking-level"]) {
    assert.equal(findByTestId(handle.tree, testID), null, `${testID} must not render in dynamic mode`);
  }
  // Advanced stays collapsed, so fallback controls are absent too.
  assert.equal(findByTestId(handle.tree, "dsh-fallback-model-select"), null);
  assert.equal(findByTestId(handle.tree, "dsh-fallback-thinking-level"), null);
  assert.equal(findSection(handle.tree, "模型与执行约束"), null, "the old stacked section is gone");

  const autoAccept = findByTestId(handle.tree, "dsh-auto-accept")!;
  assert.equal(autoAccept.props.label, "自动批准子代理权限");
  assert.equal(autoAccept.props.hint, "派发给 DSH 的子代理自动批准读写与命令请求");
  handle.instance.unmount();
});

test("delegation strategy hints describe the tier boundary in one line", async () => {
  const { settingsState, saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const select = findByTestId(handle.tree, "dsh-delegation-mode")!;
  assert.equal(select.props.hint, "仅问答或约15行内小改自理；读≥3文件/中等改造/跑测试交 DSH");

  (select.props.onValueChange as (value: string) => void)("balanced");
  assert.equal(saves.at(-1)!.values.delegationMode, "balanced");
  settingsState.values = { ...settingsState.values, delegationMode: "balanced" };
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-delegation-mode")!.props.hint, "约30~50行内或读1~4文件自理；多文件开发与测试交 DSH");

  settingsState.values = { ...settingsState.values, delegationMode: "heavy_only" };
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-delegation-mode")!.props.hint, "仅大范围审计、独立模块开发与多路并行交 DSH 拆单");
  handle.instance.unmount();
});

test("model selection select maps onto allowDynamicModelSelection and swaps hints", async () => {
  const { settingsState, saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  const select = findByTestId(handle.tree, "dsh-model-selection-mode")!;
  assert.equal(select.props.label, "模型选型方式");
  assert.equal(select.props.value, "dynamic");
  assert.deepEqual(select.props.options, [
    { value: "dynamic", label: "自动按任务选型（推荐）" },
    { value: "locked", label: "固定模型与推理强度" },
  ]);
  assert.equal(select.props.hint, "按任务复杂度自动选型：检索用快模型，编码用 qwen4-max (high)，难题用 xhigh");

  (select.props.onValueChange as (value: string) => void)("locked");
  await flush();
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.values.allowDynamicModelSelection, false);

  settingsState.values = { ...settingsState.values, allowDynamicModelSelection: false };
  handle.tree = handle.rerender();
  const lockedSelect = findByTestId(handle.tree, "dsh-model-selection-mode")!;
  assert.equal(lockedSelect.props.value, "locked");
  assert.equal(lockedSelect.props.hint, "所有派发任务统一锁定下方指定的模型与推理档位");
  assert.equal(findByTestId(handle.tree, "dsh-target-model-select")!.props.label, "锁定模型");
  assert.equal(findByTestId(handle.tree, "dsh-thinking-level")!.props.label, "推理强度");

  // Switching back to dynamic collapses the locked rows again.
  (lockedSelect.props.onValueChange as (value: string) => void)("dynamic");
  await flush();
  assert.equal(saves.at(-1)!.values.allowDynamicModelSelection, true);
  settingsState.values = { ...settingsState.values, allowDynamicModelSelection: true };
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-target-model-select"), null);
  assert.equal(findByTestId(handle.tree, "dsh-thinking-level"), null);
  handle.instance.unmount();
});

/* ------------------------------ locked mode: mutual exclusion rule B ------------------------------ */

test("locked mode lists catalog models plus __custom__ and hides the input for a listed model", async () => {
  setupScreen({ allowDynamicModelSelection: false });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  const select = findByTestId(handle.tree, "dsh-target-model-select")!;
  assert.equal(select.props.value, DEFAULT_SETTINGS.targetModel);
  const options = select.props.options as Array<{ value: string; label: string }>;
  assert.deepEqual(options.at(-1), { value: "__custom__", label: "自定义模型名…" });
  assert.ok(options.some((option) => option.value === "glm-5.3"));
  assert.ok(!options.some((option) => option.label.includes("未在当前模型目录中")));
  assert.equal(findByTestId(handle.tree, "dsh-target-model-input"), null);
  assert.equal(findByTestId(handle.tree, "dsh-save-target-model"), null);
  handle.instance.unmount();
});

test("choosing __custom__ reveals the input; picking a catalog model hides it immediately", async () => {
  const { settingsState, saves } = setupScreen({ allowDynamicModelSelection: false });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  changeSelect(handle, "dsh-target-model-select", "__custom__");
  const input = findByTestId(handle.tree, "dsh-target-model-input");
  assert.ok(input, "active __custom__ choice must reveal the input");
  assert.equal(input!.props.initialValue, DEFAULT_SETTINGS.targetModel);
  assert.ok(findByTestId(handle.tree, "dsh-save-target-model"));

  changeSelect(handle, "dsh-target-model-select", "glm-5.3");
  assert.equal(findByTestId(handle.tree, "dsh-target-model-input"), null, "input must hide immediately");
  assert.equal(findByTestId(handle.tree, "dsh-save-target-model"), null);
  await flush();
  assert.equal(saves.at(-1)!.values.targetModel, "glm-5.3");
  assert.equal(saves.at(-1)!.values.thinkingOptionId, "auto");

  settingsState.values = { ...settingsState.values, targetModel: "glm-5.3", thinkingOptionId: "auto" };
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-target-model-select")!.props.value, "glm-5.3");
  handle.instance.unmount();
});

test("an unlisted saved model or an empty/unloaded catalog auto-reveals the custom input", async () => {
  // Saved model missing from the catalog.
  setupScreen({ allowDynamicModelSelection: false, targetModel: "custom-x" });
  mockSnapshotRpc(makeSnapshot());
  let handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-target-model-select")!.props.value, "__custom__");
  assert.ok(findByTestId(handle.tree, "dsh-target-model-input"));
  assert.ok(findByTestId(handle.tree, "dsh-save-target-model"));
  handle.instance.unmount();

  // Empty catalog.
  setupScreen({ allowDynamicModelSelection: false });
  mockSnapshotRpc(makeSnapshot({ availableModels: [], suppliers: [] }));
  handle = await renderReady();
  assert.ok(findByTestId(handle.tree, "dsh-target-model-input"));
  assert.deepEqual(
    (findByTestId(handle.tree, "dsh-target-model-select")!.props.options as Array<{ value: string }>).map((option) => option.value),
    ["__custom__"],
  );
  handle.instance.unmount();

  // Catalog not loaded yet (read stays pending).
  setupScreen({ allowDynamicModelSelection: false });
  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", () => new Promise<Snapshot>(() => undefined));
  handle = await renderReady();
  assert.ok(findByTestId(handle.tree, "dsh-target-model-input"));
  assert.equal(findByTestId(handle.tree, "dsh-target-model-select")!.props.value, "__custom__");
  handle.instance.unmount();
});

test("saving a custom model optimistically updates the expected view model", async () => {
  const { settingsState, saves } = setupScreen({ allowDynamicModelSelection: false });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  assert.ok(findByTestId(handle.tree, "dsh-supplier-tp1"));

  changeSelect(handle, "dsh-target-model-select", "__custom__");
  (findByTestId(handle.tree, "dsh-target-model-input")!.props.onChangeText as (text: string) => void)("custom-new");
  handle.tree = handle.rerender();
  press(handle, "dsh-save-target-model");
  await flush();
  assert.equal(saves.at(-1)!.values.targetModel, "custom-new");
  assert.equal(saves.at(-1)!.values.thinkingOptionId, "auto");

  settingsState.values = { ...settingsState.values, targetModel: "custom-new", thinkingOptionId: "auto" };
  handle.tree = handle.rerender();
  const loading = findByTestId(handle.tree, "dsh-suppliers-loading");
  assert.ok(loading, "the viewer must wait for the new model's snapshot");
  assert.equal(loading!.props.hint, "目标模型：custom-new");
  assert.equal(findByTestId(handle.tree, "dsh-supplier-tp1"), null);

  // Late pushes for the OLD model are discarded even with a newer timestamp.
  const push = clientMocks.subscriptionCallbacks.get("dsh-orchestrator.updates")!;
  push(makeSnapshot({ updatedAt: 99_999, targetModel: DEFAULT_SETTINGS.targetModel }));
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-supplier-tp1"), null);

  // The new model's snapshot applies.
  push(makeSnapshot({ targetModel: "custom-new", updatedAt: 2_000, suppliers: [supplierStatus("tpX", "custom-new")] }));
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-supplier-tpX"));
  handle.instance.unmount();
});

/* ------------------------------ supplier section ------------------------------ */

test("refresh lives in the section trailing slot as a compact icon button", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  const refresh = findByTestId(handle.tree, "dsh-refresh-models");
  assert.ok(refresh);
  assert.equal(refresh!.type, "Pressable", "refresh must no longer be a full SettingsAction row");
  assert.equal(textContent(refresh), "刷新");
  const icons: TestElement[] = [];
  walkElements(refresh, (element) => {
    if (element.type === "Icon") icons.push(element);
  });
  assert.equal(icons.length, 1);
  assert.equal(icons[0]!.props.name, "RefreshCw");
  assert.equal(icons[0]!.props.size, 14);

  const section = findSection(handle.tree, "供应商状态")!;
  assert.ok(section.props.trailing, "refresh button must sit in the trailing slot");
  assert.equal(textContent(section.props.info), "1/1 可用 · 每月 1 日 00:00 重置");

  (refresh!.props.onPress as () => void)();
  await flush();
  const refreshCall = clientMocks.rpcCalls.filter((call) => call.name === "dsh-orchestrator.snapshot").at(-1)!;
  assert.equal(refreshCall.input.refreshModels, true);
  handle.instance.unmount();
});

test("supplier summary shows tripped counts and the earliest recovery, plus disconnect suffix", async () => {
  setupScreen();
  const tripped = makeSnapshot({
    availableCount: 2,
    nextResetAt: SAMPLE_TS + 86_400_000,
    suppliers: [
      supplierStatus("tp1", DEFAULT_SETTINGS.targetModel),
      supplierStatus("tp2", DEFAULT_SETTINGS.targetModel),
      { ...supplierStatus("tp3", DEFAULT_SETTINGS.targetModel, "open"), resetAt: SAMPLE_TS },
      supplierStatus("tp4", DEFAULT_SETTINGS.targetModel, "half-open"),
    ],
  });
  mockSnapshotRpc(tripped);
  const handle = await renderReady();
  const section = findSection(handle.tree, "供应商状态")!;
  assert.equal(textContent(section.props.info), "2/4 可用 · 2 个熔断 · 最早恢复 01-05 08:30");

  clientMocks.subscriptionStatus = "closed";
  handle.tree = handle.rerender();
  const disconnectedInfo = textContent(findSection(handle.tree, "供应商状态")!.props.info);
  assert.ok(disconnectedInfo.endsWith(" · 实时推送已断开"));
  handle.instance.unmount();
});

test("supplier rows are single compact rows with pills and conditional clear buttons", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot({
    availableCount: 2,
    suppliers: [
      { ...supplierStatus("tp1", DEFAULT_SETTINGS.targetModel), lastSuccessAt: SAMPLE_TS },
      { ...supplierStatus("tp2", DEFAULT_SETTINGS.targetModel, "open"), resetAt: SAMPLE_TS, tripCount: 2, lastError: "额度耗尽" },
      supplierStatus("tp3", DEFAULT_SETTINGS.targetModel, "half-open"),
      supplierStatus("tp4", DEFAULT_SETTINGS.targetModel),
    ],
  }));
  const handle = await renderReady();
  const tree = handle.tree;

  const supplierRows = findAllByType(tree, "SettingsRow").filter((row) => String(row.props.testID ?? "").startsWith("dsh-supplier-"));
  assert.equal(supplierRows.length, 4, "each supplier occupies exactly one row");
  // No per-supplier SettingsAction rows remain (the conditional clear-all action is separate).
  assert.equal(
    findAllByType(tree, "SettingsAction").filter((action) => {
      const id = String(action.props.testID ?? "");
      return id.startsWith("dsh-clear-") && id !== "dsh-clear-all-breakers";
    }).length,
    0,
  );

  const rowOf = (suffix: string): TestElement => findByTestId(tree, `dsh-supplier-${suffix}`)!;
  assert.equal(rowOf("tp1").props.hint, "最近成功 01-05 08:30");
  assert.ok(textContent(rowOf("tp1")).includes("正常"));
  assert.equal(findByTestId(tree, "dsh-clear-tp1"), null, "healthy suppliers get no clear button");

  assert.equal(rowOf("tp2").props.hint, "预计 01-05 08:30 恢复 · 累计熔断 2 次 · 额度耗尽");
  assert.ok(textContent(rowOf("tp2")).includes("已熔断"));
  const clearTp2 = findByTestId(tree, "dsh-clear-tp2")!;
  assert.equal(clearTp2.type, "Pressable");
  assert.equal(textContent(clearTp2), "清除");

  assert.ok(textContent(rowOf("tp3")).includes("待试探"));
  assert.ok(findByTestId(tree, "dsh-clear-tp3"));

  assert.equal(rowOf("tp4").props.hint, undefined, "fresh idle suppliers render without a hint");
  assert.ok(textContent(rowOf("tp4")).includes("正常"));
  assert.equal(findByTestId(tree, "dsh-clear-tp4"), null);

  // Pills use the soft surface2 capsule background.
  const pills = findAllByType(tree, "View").filter((view) => {
    const style = view.props.style as { backgroundColor?: string; borderRadius?: number } | undefined;
    return style?.backgroundColor === fakeTheme.colors.surface2 && style?.borderRadius === 999;
  });
  assert.ok(pills.length >= 4, "status pills must use the surface2 capsule background");

  (clearTp2.props.onPress as () => void)();
  await flush();
  const call = clientMocks.rpcCalls.find((rpc) => rpc.name === "dsh-orchestrator.clear-breaker")!;
  assert.deepEqual(call.input, { modelId: JSON.stringify(["tp2", DEFAULT_SETTINGS.targetModel]), viewModel: undefined });
  handle.instance.unmount();
});

test("clear-all breakers only renders when something is tripped or the snapshot failed", async () => {
  // Healthy: completely hidden.
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  let handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-clear-all-breakers"), null);
  handle.instance.unmount();

  // Tripped: visible and functional.
  setupScreen();
  mockSnapshotRpc(makeSnapshot({ suppliers: [supplierStatus("tp1", DEFAULT_SETTINGS.targetModel, "open")] }));
  handle = await renderReady();
  const clearAll = findByTestId(handle.tree, "dsh-clear-all-breakers");
  assert.ok(clearAll);
  (clearAll!.props.onPress as () => void)();
  await flush();
  const call = clientMocks.rpcCalls.find((rpc) => rpc.name === "dsh-orchestrator.clear-breaker")!;
  assert.deepEqual(call.input, { modelId: undefined, viewModel: undefined });
  handle.instance.unmount();

  // Snapshot error: still offered as a recovery path.
  setupScreen();
  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", async () => {
    throw new Error("boom");
  });
  handle = await renderReady();
  assert.ok(findByTestId(handle.tree, "dsh-suppliers-error"));
  assert.ok(findByTestId(handle.tree, "dsh-clear-all-breakers"));
  handle.instance.unmount();
});

/* ------------------------------ breaker viewer: mutual exclusion rule C ------------------------------ */

test("breaker model filter lists catalog models and scopes reads and subscriptions to the inspected model", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  let tree = handle.tree;

  const filter = findByTestId(tree, "dsh-breaker-model-filter");
  assert.ok(filter);
  assert.equal(filter!.props.label, "查看模型");
  const options = filter!.props.options as Array<{ value: string; label: string }>;
  assert.deepEqual(options[0], { value: "", label: `默认目标模型（${DEFAULT_SETTINGS.targetModel}）` });
  assert.ok(options.some((option) => option.value === "glm-5.3" && option.label === "glm-5.3（2 个供应商）"));

  // Initial read and subscription follow the plugin default model.
  assert.deepEqual(clientMocks.rpcCalls[0]!.input, { model: undefined });
  assert.deepEqual(clientMocks.subscriptionInputs.at(-1)!.input, {});

  selectFilter(handle, "glm-5.3");
  await flush();
  tree = handle.rerender();
  const lastRead = clientMocks.rpcCalls.at(-1)!;
  assert.equal(lastRead.name, "dsh-orchestrator.snapshot");
  assert.equal(lastRead.input.model, "glm-5.3");
  assert.deepEqual(clientMocks.subscriptionInputs.at(-1)!.input, { model: "glm-5.3" });

  // An inspected model missing from the catalog keeps a fallback option.
  selectFilter(handle, "custom-x");
  const fallbackOptions = findByTestId(handle.tree, "dsh-breaker-model-filter")!.props.options as Array<{ value: string; label: string }>;
  assert.ok(fallbackOptions.some((option) => option.value === "custom-x" && option.label === "custom-x（未在当前模型目录中）"));
  handle.instance.unmount();
});

test("breaker filter visibility follows rule C: dynamic mode plus a meaningful choice", async () => {
  // Single catalog model in dynamic mode: nothing to choose between.
  setupScreen();
  mockSnapshotRpc(makeSnapshot({
    availableModels: [{ modelName: DEFAULT_SETTINGS.targetModel, suppliers: ["tp1"], thinkingOptionIds: ["high"], highestThinkingOptionId: "high" }],
  }));
  let handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-breaker-model-filter"), null);
  handle.instance.unmount();

  // Locked mode hides the filter even with a full catalog.
  setupScreen({ allowDynamicModelSelection: false });
  mockSnapshotRpc(makeSnapshot());
  handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-breaker-model-filter"), null);
  handle.instance.unmount();

  // An active inspectModel keeps the filter alive even if the catalog empties afterwards.
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  handle = await renderReady();
  selectFilter(handle, "custom-x");
  const push = clientMocks.subscriptionCallbacks.get("dsh-orchestrator.updates")!;
  push(makeSnapshot({ targetModel: "custom-x", availableModels: [], suppliers: [] }));
  handle.tree = handle.rerender();
  const filter = findByTestId(handle.tree, "dsh-breaker-model-filter");
  assert.ok(filter, "inspectModel !== '' keeps the filter visible");
  assert.equal(filter!.props.value, "custom-x");
  handle.instance.unmount();
});

test("switching to locked mode resets inspectModel and re-scopes reads to the locked model", async () => {
  const { settingsState } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  selectFilter(handle, "glm-5.3");
  await flush();
  assert.equal(clientMocks.rpcCalls.at(-1)!.input.model, "glm-5.3");

  changeSelect(handle, "dsh-model-selection-mode", "locked");
  await flush();
  settingsState.values = { ...settingsState.values, allowDynamicModelSelection: false };
  handle.tree = handle.rerender();
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-breaker-model-filter"), null);
  assert.equal(clientMocks.rpcCalls.at(-1)!.input.model, undefined, "reads must follow the locked model again");
  assert.deepEqual(clientMocks.subscriptionInputs.at(-1)!.input, {});
  handle.instance.unmount();
});

test("breaker model filter stays hidden while the catalog is empty and the empty text follows the viewed model", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot({ availableModels: [], suppliers: [] }));
  const handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-breaker-model-filter"), null);
  const rows = findAllByType(handle.tree, "SettingsRow");
  assert.ok(rows.some((row) => row.props.label === `未发现匹配模型 ${DEFAULT_SETTINGS.targetModel} 的供应商`));
  handle.instance.unmount();
});

/* ------------------------------ race protection ------------------------------ */

test("switching the inspected model drops late old-model pushes and never discards cross-model snapshots by timestamp", async () => {
  setupScreen();
  const base = makeSnapshot({ updatedAt: 5_000 });
  let impl: (input: any) => Promise<Snapshot> = async () => base;
  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", (input) => impl(input));
  clientMocks.rpcImpls.set("dsh-orchestrator.clear-breaker", async () => base);
  const handle = await renderReady();
  assert.ok(findByTestId(handle.tree, "dsh-supplier-tp1"));

  // Switch to glm while the read stays pending.
  let resolveRead!: (snapshot: Snapshot) => void;
  impl = () => new Promise<Snapshot>((resolve) => { resolveRead = resolve; });
  selectFilter(handle, "glm-5.3");

  // A late push for the OLD model must be discarded even with a newer timestamp.
  const push = clientMocks.subscriptionCallbacks.get("dsh-orchestrator.updates")!;
  push(makeSnapshot({ updatedAt: 9_000, targetModel: DEFAULT_SETTINGS.targetModel }));
  let tree = handle.rerender();
  const loading = findByTestId(tree, "dsh-suppliers-loading");
  assert.ok(loading, "the viewer should show loading for the newly inspected model");
  assert.equal(loading!.props.hint, "目标模型：glm-5.3");
  assert.equal(findByTestId(tree, "dsh-supplier-tp1"), null);

  // The glm snapshot arrives with an OLDER updatedAt than the cached qwen one: it must still apply.
  resolveRead(makeSnapshot({
    targetModel: "glm-5.3",
    updatedAt: 1_000,
    suppliers: [supplierStatus("tp2", "glm-5.3")],
    availableSuppliers: ["tp2"],
  }));
  await flush();
  tree = handle.rerender();
  assert.ok(findByTestId(tree, "dsh-supplier-tp2"), "cross-model snapshot must not be dropped by timestamp comparison");
  assert.equal(findByTestId(tree, "dsh-suppliers-loading"), null);

  // Same-model older pushes are still deduped.
  push(makeSnapshot({ targetModel: "glm-5.3", updatedAt: 500, suppliers: [supplierStatus("tp9", "glm-5.3")] }));
  tree = handle.rerender();
  assert.ok(findByTestId(tree, "dsh-supplier-tp2"));
  assert.equal(findByTestId(tree, "dsh-supplier-tp9"), null);

  // Same-model newer pushes replace the cache.
  push(makeSnapshot({ targetModel: "glm-5.3", updatedAt: 2_000, suppliers: [supplierStatus("tp3", "glm-5.3")] }));
  tree = handle.rerender();
  assert.ok(findByTestId(tree, "dsh-supplier-tp3"));
  assert.equal(findByTestId(tree, "dsh-supplier-tp2"), null);
  handle.instance.unmount();
});

test("clearing breakers passes the inspected model as viewModel", async () => {
  setupScreen();
  const glmSnapshot = makeSnapshot({
    targetModel: "glm-5.3",
    suppliers: [supplierStatus("tp2", "glm-5.3", "open")],
    availableSuppliers: [],
    canDispatch: false,
    availabilityReason: "all_exhausted",
  });
  let current = makeSnapshot();
  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", async () => current);
  clientMocks.rpcImpls.set("dsh-orchestrator.clear-breaker", async () => glmSnapshot);
  const handle = await renderReady();

  current = glmSnapshot;
  selectFilter(handle, "glm-5.3");
  await flush();
  handle.tree = handle.rerender();

  const clearOne = findByTestId(handle.tree, "dsh-clear-tp2");
  assert.ok(clearOne, "open glm supplier should expose its compact clear button");
  (clearOne!.props.onPress as () => void)();
  await flush();
  await flush();
  const scopedCall = clientMocks.rpcCalls.find((call) => call.name === "dsh-orchestrator.clear-breaker");
  assert.ok(scopedCall);
  assert.deepEqual(scopedCall!.input, { modelId: JSON.stringify(["tp2", "glm-5.3"]), viewModel: "glm-5.3" });

  (findByTestId(handle.tree, "dsh-clear-all-breakers")!.props.onPress as () => void)();
  await flush();
  await flush();
  const allCall = clientMocks.rpcCalls.filter((call) => call.name === "dsh-orchestrator.clear-breaker").at(-1)!;
  assert.deepEqual(allCall.input, { modelId: undefined, viewModel: "glm-5.3" });
  handle.instance.unmount();
});

test("reconnecting the subscription keeps the inspected model parameter", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  selectFilter(handle, "glm-5.3");
  await flush();
  handle.tree = handle.rerender();

  clientMocks.subscriptionStatus = "closed";
  handle.tree = handle.rerender();
  const reconnect = findByTestId(handle.tree, "dsh-reconnect-subscription");
  assert.ok(reconnect);
  (reconnect!.props.onPress as () => void)();
  handle.tree = handle.rerender();
  const input = clientMocks.subscriptionInputs.at(-1)!.input as { reconnectSeq?: number; model?: string };
  assert.equal(input.model, "glm-5.3");
  assert.ok((input.reconnectSeq ?? 0) >= 1);
  handle.instance.unmount();
});

/* ------------------------------ recent jobs ------------------------------ */

test("recent jobs cap at five rows with compact hints and soft status pills", async () => {
  setupScreen();
  const statuses = ["completed", "running", "failed", "all_exhausted", "canceled", "completed"] as const;
  mockSnapshotRpc(makeSnapshot({
    recentJobs: statuses.map((status, index) => makeJob({
      jobId: `j${index + 1}`,
      title: `任务${index + 1}`,
      status,
      updatedAt: SAMPLE_TS,
      ...(index === 0
        ? { targetModel: "glm-5.3", requestedThinkingOptionId: "high", supplier: "tp2", triedSuppliers: ["tp2"], attempts: 2, followupCount: 1 }
        : {}),
    })),
  }));
  const handle = await renderReady();
  const rows = findAllByType(handle.tree, "SettingsRow");
  const jobRows = rows.filter((row) => String(row.props.label ?? "").startsWith("任务"));
  assert.equal(jobRows.length, 5, "at most five jobs render");
  assert.ok(!rows.some((row) => row.props.label === "任务6"));

  const first = jobRows.find((row) => row.props.label === "任务1")!;
  assert.equal(first.props.hint, "glm-5.3 (high) · tp2 · 01-05 08:30 · 重试 2 次 · 返工 1 轮");
  assert.equal(textContent(first), "已完成");

  const pillOf = (title: string): string => textContent(jobRows.find((row) => row.props.label === title)!);
  assert.equal(pillOf("任务2"), "运行中");
  assert.equal(pillOf("任务3"), "失败");
  assert.equal(pillOf("任务4"), "全源耗尽");
  assert.equal(pillOf("任务5"), "已取消");
  handle.instance.unmount();
});

test("recent jobs show an empty state when nothing was dispatched", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const rows = findAllByType(handle.tree, "SettingsRow");
  assert.ok(rows.some((row) => row.props.label === "暂无调度记录"));
  handle.instance.unmount();
});

/* ------------------------------ advanced options ------------------------------ */

test("advanced options are collapsed by default and toggle with a chevron", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  const toggle = findByTestId(handle.tree, "dsh-advanced-toggle");
  assert.ok(toggle);
  assert.equal(toggle!.type, "Pressable");
  assert.ok(textContent(toggle).includes("高级选项"));
  const chevron = (): TestElement | undefined => {
    let icon: TestElement | undefined;
    walkElements(findByTestId(handle.tree, "dsh-advanced-toggle"), (element) => {
      if (element.type === "Icon") icon = element;
    });
    return icon;
  };
  assert.equal(chevron()!.props.name, "ChevronDown");

  for (const testID of ["dsh-enforce-manual", "dsh-supplier-priority-input", "dsh-save-priority", "dsh-reset-defaults", "dsh-fallback-model-select", "dsh-fallback-thinking-level"]) {
    assert.equal(findByTestId(handle.tree, testID), null, `${testID} must stay hidden while collapsed`);
  }

  press(handle, "dsh-advanced-toggle");
  assert.equal(chevron()!.props.name, "ChevronUp");
  assert.ok(findByTestId(handle.tree, "dsh-enforce-manual"));
  assert.ok(findByTestId(handle.tree, "dsh-supplier-priority-input"));
  assert.ok(findByTestId(handle.tree, "dsh-reset-defaults"));

  press(handle, "dsh-advanced-toggle");
  assert.equal(chevron()!.props.name, "ChevronDown");
  assert.equal(findByTestId(handle.tree, "dsh-enforce-manual"), null);
  handle.instance.unmount();
});

test("advanced fallback model and thinking only render in dynamic mode", async () => {
  // Dynamic mode: fallback controls exist and mirror the persisted values.
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  let handle = await renderReady();
  press(handle, "dsh-advanced-toggle");
  const fallback = findByTestId(handle.tree, "dsh-fallback-model-select");
  assert.ok(fallback);
  assert.equal(fallback!.props.label, "未指定时的兜底模型");
  assert.equal(fallback!.props.value, DEFAULT_SETTINGS.targetModel);
  assert.deepEqual((fallback!.props.options as Array<{ value: string }>).at(-1), { value: "__custom__", label: "自定义模型名…" });
  assert.ok(findByTestId(handle.tree, "dsh-fallback-thinking-level"));
  assert.equal(findByTestId(handle.tree, "dsh-fallback-thinking-level")!.props.label, "兜底推理强度");
  // Listed fallback model: no custom input noise.
  assert.equal(findByTestId(handle.tree, "dsh-target-model-input"), null);
  assert.equal(findByTestId(handle.tree, "dsh-enforce-manual")!.props.hint, "手动在界面新建 DSH 会话时，默认锁定最高推理档");

  // __custom__ in the fallback select reveals the shared custom input + save pair.
  changeSelect(handle, "dsh-fallback-model-select", "__custom__");
  assert.ok(findByTestId(handle.tree, "dsh-target-model-input"));
  assert.ok(findByTestId(handle.tree, "dsh-save-target-model"));
  changeSelect(handle, "dsh-fallback-model-select", "glm-5.3");
  assert.equal(findByTestId(handle.tree, "dsh-target-model-input"), null);
  handle.instance.unmount();

  // Locked mode: fallback controls must not duplicate the main card.
  setupScreen({ allowDynamicModelSelection: false });
  mockSnapshotRpc(makeSnapshot());
  handle = await renderReady();
  press(handle, "dsh-advanced-toggle");
  assert.equal(findByTestId(handle.tree, "dsh-fallback-model-select"), null);
  assert.equal(findByTestId(handle.tree, "dsh-fallback-thinking-level"), null);
  assert.equal(findByTestId(handle.tree, "dsh-enforce-manual")!.props.hint, "手动在界面新建 DSH 会话时，同步锁定上方推理强度");
  handle.instance.unmount();
});

test("supplier priority save button only appears with unsaved changes", async () => {
  const { settingsState, saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle");
  assert.equal(findByTestId(handle.tree, "dsh-save-priority"), null, "no draft difference means no save button");

  const input = findByTestId(handle.tree, "dsh-supplier-priority-input")!;
  (input.props.onChangeText as (text: string) => void)("tp2,tp1");
  handle.tree = handle.rerender();
  const save = findByTestId(handle.tree, "dsh-save-priority");
  assert.ok(save, "unsaved draft must reveal the save button");

  (save!.props.onPress as () => void)();
  await flush();
  assert.equal(saves.at(-1)!.values.supplierPriority, "tp2,tp1");
  settingsState.values = { ...settingsState.values, supplierPriority: "tp2,tp1" };
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-save-priority"), null, "saved draft hides the button again");

  // Whitespace-only edits are not a meaningful change.
  (findByTestId(handle.tree, "dsh-supplier-priority-input")!.props.onChangeText as (text: string) => void)("tp2,tp1   ");
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-save-priority"), null);
  handle.instance.unmount();
});

test("reset defaults restores drafts and optimistically expects the default model", async () => {
  const { settingsState } = setupScreen({ allowDynamicModelSelection: false, targetModel: "custom-x", supplierPriority: "tp9" });
  mockSnapshotRpc(makeSnapshot());
  let resets = 0;
  settingsState.reset = async () => {
    resets += 1;
    return true;
  };
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle");
  press(handle, "dsh-reset-defaults");
  await flush();
  assert.equal(resets, 1);
  assert.ok(clientMocks.toasts.some((toast) => toast.message === "已恢复默认设置"));

  // The real SDK would now surface default values; simulate that.
  settingsState.values = { ...DEFAULT_SETTINGS, allowDynamicModelSelection: false };
  handle.tree = handle.rerender();
  await flush();
  handle.tree = handle.rerender();
  // The refreshed default-model snapshot was accepted thanks to the optimistic ref update.
  assert.ok(findByTestId(handle.tree, "dsh-supplier-tp1"));

  // Late pushes for the previous custom model are still discarded.
  const push = clientMocks.subscriptionCallbacks.get("dsh-orchestrator.updates")!;
  push(makeSnapshot({ targetModel: "custom-x", updatedAt: 99_999, suppliers: [supplierStatus("tpX", "custom-x")] }));
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-supplier-tpX"), null);
  assert.ok(findByTestId(handle.tree, "dsh-supplier-tp1"));
  handle.instance.unmount();
});