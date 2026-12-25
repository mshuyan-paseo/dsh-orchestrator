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
import {
  deleteSupplier,
  exportSuppliersJson,
  exportToLocalDsh,
  fetchSupplierModels,
  getSnapshot,
  getSupplierRegistry,
  importSuppliersJson,
  reorderSupplier,
  updateRoutingRoles,
  upsertSupplier,
  type JobSummary,
  type Snapshot,
  type SupplierStatus,
} from "../shared/contracts.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, type OrchestratorSettingsValues } from "../shared/settings.ts";

installClientTestHooks();
const { OrchestratorSettingsScreen } = (await import("../client/settings-screen.tsx")) as {
  OrchestratorSettingsScreen: (props: any) => unknown;
};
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
    targetModel: DEFAULT_TARGET_MODEL,
    nextResetAt: 2_000_000,
    canDispatch: true,
    availabilityReason: "available",
    availableCount: 1,
    availableSuppliers: ["tp1"],
    effectiveThinkingOptionId: "xhigh",
    availableModels: [
      { modelName: DEFAULT_TARGET_MODEL, suppliers: ["tp1"], thinkingOptionIds: ["off", "low", "high", "xhigh"], highestThinkingOptionId: "xhigh" },
      { modelName: "glm-5.3", suppliers: ["tp2", "tp3"], thinkingOptionIds: ["low", "high", "max"], highestThinkingOptionId: "max" },
    ],
    suppliers: [supplierStatus("tp1", DEFAULT_TARGET_MODEL)],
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
    modelId: JSON.stringify(["tp1", DEFAULT_TARGET_MODEL]),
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
  // 240-O R106 D7: scheduling model is program-locked DeepSeek; the main agent only chooses the
  // reasoning level (with program-verified escalation), never the model.
  assert.ok(text.includes("调度默认由程序固定为 DeepSeek，主会话只按任务复杂度选择推理等级；高难度任务经程序核验后可升级到千问 max，按供应商健康度自动切源，额度耗尽后在次月 1 日 00:00 自动恢复。"));
  assert.equal(text.includes("自动决策模型"), false, "the old model-auto-decision wording must be gone");
  // The old four-line parenthetical description is gone.
  assert.ok(!text.includes("自动为主会话注入"));
  assert.ok(!text.includes("全耗尽后立即交回主代理自行完成"));

  const toggle = findByTestId(handle.tree, "dsh-orchestrator-enabled")!;
  assert.equal(toggle.props.label, "启用 DSH 自动调度");
  assert.equal(toggle.props.hint, "总开关：开启后主会话自动挂载 DSH 调度工具；关闭仅暂停编排与守护，dsh-managed 执行基座不受影响");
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
    "dsh-auto-model-policy",
    "dsh-auto-accept",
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

test("B-DSH-2: usage panel switch defaults to false, carries the honest hint and saves toggles", async () => {
  const { saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const toggle = findByTestId(handle.tree, "dsh-usage-panel-enabled");
  assert.ok(toggle, "usage panel switch must render");
  assert.equal(toggle!.props.value, false, "强制默认不启用");
  assert.equal(toggle!.props.label, "在原生「用量」面板显示 DSH 池状态");
  assert.equal(
    toggle!.props.hint,
    "在 Paseo 原生「用量」面板中显示 DSH 供应商池健康与熔断状态（默认关闭；当前供应商接口不提供数值剩余额度，开启后仅显示可用与熔断概况）",
  );
  (toggle!.props.onValueChange as (value: boolean) => void)(true);
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.values.usagePanelEnabled, true);
  handle.instance.unmount();
});

test("B-DSH-2: usage panel switch stays reachable while orchestration is paused", async () => {
  setupScreen({ enabled: false });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const toggle = findByTestId(handle.tree, "dsh-usage-panel-enabled");
  assert.ok(toggle, "池状态源独立于编排总开关，暂停时仍可配置");
  assert.equal(toggle!.props.value, false);
  handle.instance.unmount();
});

/* ------------------------------ strategy section: auto-decision only ------------------------------ */

const REMOVED_MANUAL_TEST_IDS = [
  "dsh-model-selection-mode",
  "dsh-target-model-select",
  "dsh-target-model-input",
  "dsh-save-target-model",
  "dsh-thinking-level",
  "dsh-fallback-model-select",
  "dsh-fallback-thinking-level",
];

test("strategy section renders auto-decision policy row and hides all manual model/thinking controls", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const section = findSection(handle.tree, "调度策略");
  assert.ok(section, "strategy section must exist");
  assert.deepEqual(collectTestIds(section).sort(), ["dsh-auto-accept", "dsh-auto-model-policy", "dsh-delegation-enabled", "dsh-delegation-mode"]);

  for (const testID of REMOVED_MANUAL_TEST_IDS) {
    assert.equal(findByTestId(handle.tree, testID), null, `${testID} must never render`);
  }
  assert.equal(findSection(handle.tree, "模型与执行约束"), null, "the old stacked section is gone");

  const policyRow = findByTestId(handle.tree, "dsh-auto-model-policy")!;
  assert.equal(policyRow.props.label, "调度模型与推理等级");
  assert.equal(policyRow.props.hint, "调度模型由程序固定为 DeepSeek（高难度仅经程序核验升级千问 max），主会话只按任务复杂度选择推理等级，不自由选型");
  assert.ok(textContent(policyRow).includes("程序锁定 DeepSeek"));
  assert.equal(textContent(policyRow).includes("自动决策"), false, "the status pill must not claim automatic model decisions");

  const autoAccept = findByTestId(handle.tree, "dsh-auto-accept")!;
  assert.equal(autoAccept.props.label, "自动批准子代理权限");
  assert.equal(
    autoAccept.props.hint,
    "派发给 DSH 的子代理自动批准读写与命令请求。新会话即时采用；已有会话运行时按最新设置生效，开场注入提示词不追溯改写。",
  );
  handle.instance.unmount();
});

test("delegation strategy hints describe the tier boundary in one line", async () => {
  const { settingsState, saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  const select = findByTestId(handle.tree, "dsh-delegation-mode")!;
  assert.equal(
    select.props.hint,
    "仅问答或约15行内小改自理；读≥3文件/中等改造/跑测试交 DSH 新会话即时采用；已有会话运行时按最新设置生效，开场注入提示词不追溯改写。",
  );

  (select.props.onValueChange as (value: string) => void)("balanced");
  assert.equal(saves.at(-1)!.values.delegationMode, "balanced");
  settingsState.values = { ...settingsState.values, delegationMode: "balanced" };
  handle.tree = handle.rerender();
  assert.equal(
    findByTestId(handle.tree, "dsh-delegation-mode")!.props.hint,
    "约30~50行内或读1~4文件自理；多文件开发与测试交 DSH 新会话即时采用；已有会话运行时按最新设置生效，开场注入提示词不追溯改写。",
  );

  settingsState.values = { ...settingsState.values, delegationMode: "heavy_only" };
  handle.tree = handle.rerender();
  assert.equal(
    findByTestId(handle.tree, "dsh-delegation-mode")!.props.hint,
    "仅大范围审计、独立模块开发与多路并行交 DSH 拆单 新会话即时采用；已有会话运行时按最新设置生效，开场注入提示词不追溯改写。",
  );
  handle.instance.unmount();
});

test("legacy persisted model/thinking fields still load cleanly in auto-decision mode", async () => {
  setupScreen({
    enabled: true,
    allowDynamicModelSelection: false,
    targetModel: "glm-5.3",
    thinkingOptionId: "high",
  } as unknown as Partial<OrchestratorSettingsValues>);
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  assert.ok(findByTestId(handle.tree, "dsh-auto-model-policy"));
  for (const testID of REMOVED_MANUAL_TEST_IDS) {
    assert.equal(findByTestId(handle.tree, testID), null, `${testID} must not render for legacy values`);
  }
  assert.ok(findByTestId(handle.tree, "dsh-supplier-tp1"));
  handle.instance.unmount();
});

/* ------------------------------ supplier section ------------------------------ */

test("refresh lives in the section body as a compact action row, never in the trailing slot (U1)", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  const refresh = findByTestId(handle.tree, "dsh-refresh-models");
  assert.ok(refresh);
  assert.equal(refresh!.type, "Pressable", "refresh stays a compact button, not a full SettingsAction row");
  assert.equal(textContent(refresh), "刷新");
  assert.equal(refresh!.props.style.flexShrink, 0, "refresh button must not shrink in the action row");
  const icons: TestElement[] = [];
  walkElements(refresh, (element) => {
    if (element.type === "Icon") icons.push(element);
  });
  assert.equal(icons.length, 1);
  assert.equal(icons[0]!.props.name, "RefreshCw");
  assert.equal(icons[0]!.props.size, 14);

  const section = findSection(handle.tree, "供应商状态")!;
  assert.equal(section.props.trailing, undefined, "SettingsSection.trailing must not be used (U1)");
  assert.equal(textContent(section.props.info), "1/1 可用 · 每月 1 日 00:00 重置");
  // The refresh action row is the first direct child of the section's SettingsCard.
  const card = findAllByType(section, "SettingsCard")[0]!;
  assert.ok(card, "supplier status section keeps its card");
  const firstChild = Array.isArray(card.props.children) ? card.props.children[0] : card.props.children;
  assert.ok(firstChild && typeof firstChild === "object" && "props" in (firstChild as object), "first card child is the action row");
  assert.equal((firstChild as TestElement).props.style.flexDirection, "row");
  assert.equal((firstChild as TestElement).props.style.flexWrap, "wrap");
  let refreshInRow = false;
  walkElements(firstChild, (element) => {
    if (element.props.testID === "dsh-refresh-models") refreshInRow = true;
  });
  assert.ok(refreshInRow, "refresh must sit inside the body action row");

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
      supplierStatus("tp1", DEFAULT_TARGET_MODEL),
      supplierStatus("tp2", DEFAULT_TARGET_MODEL),
      { ...supplierStatus("tp3", DEFAULT_TARGET_MODEL, "open"), resetAt: SAMPLE_TS },
      supplierStatus("tp4", DEFAULT_TARGET_MODEL, "half-open"),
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
      { ...supplierStatus("tp1", DEFAULT_TARGET_MODEL), lastSuccessAt: SAMPLE_TS },
      { ...supplierStatus("tp2", DEFAULT_TARGET_MODEL, "open"), resetAt: SAMPLE_TS, tripCount: 2, lastError: "额度耗尽" },
      supplierStatus("tp3", DEFAULT_TARGET_MODEL, "half-open"),
      supplierStatus("tp4", DEFAULT_TARGET_MODEL),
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
  assert.deepEqual(call.input, { modelId: JSON.stringify(["tp2", DEFAULT_TARGET_MODEL]), viewModel: undefined });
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
  mockSnapshotRpc(makeSnapshot({ suppliers: [supplierStatus("tp1", DEFAULT_TARGET_MODEL, "open")] }));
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
  assert.deepEqual(options[0], { value: "", label: `自动默认（${DEFAULT_TARGET_MODEL}）` });
  assert.ok(options.some((option) => option.value === "glm-5.3" && option.label === "glm-5.3（2 个供应商）"));

  // Initial read and subscription follow the automatic default model.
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

test("breaker filter stays hidden for a single model unless a custom filter is active", async () => {
  // Single catalog model: nothing to choose between.
  setupScreen();
  mockSnapshotRpc(makeSnapshot({
    availableModels: [{ modelName: DEFAULT_TARGET_MODEL, suppliers: ["tp1"], thinkingOptionIds: ["high"], highestThinkingOptionId: "high" }],
  }));
  let handle = await renderReady();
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

test("breaker model filter stays hidden while the catalog is empty and the empty text follows the viewed model", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot({ availableModels: [], suppliers: [] }));
  const handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-breaker-model-filter"), null);
  const rows = findAllByType(handle.tree, "SettingsRow");
  assert.ok(rows.some((row) => row.props.label === `未发现匹配模型 ${DEFAULT_TARGET_MODEL} 的供应商`));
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
  push(makeSnapshot({ updatedAt: 9_000, targetModel: DEFAULT_TARGET_MODEL }));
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

  for (const testID of ["dsh-enforce-manual", "dsh-create-guard-enabled", "dsh-supplier-priority-input", "dsh-save-priority", "dsh-reset-defaults", ...REMOVED_MANUAL_TEST_IDS]) {
    assert.equal(findByTestId(handle.tree, testID), null, `${testID} must stay hidden while collapsed`);
  }

  press(handle, "dsh-advanced-toggle");
  assert.equal(chevron()!.props.name, "ChevronUp");
  assert.ok(findByTestId(handle.tree, "dsh-enforce-manual"));
  assert.ok(findByTestId(handle.tree, "dsh-create-guard-enabled"));
  assert.ok(findByTestId(handle.tree, "dsh-supplier-priority-input"));
  assert.ok(findByTestId(handle.tree, "dsh-reset-defaults"));

  press(handle, "dsh-advanced-toggle");
  assert.equal(chevron()!.props.name, "ChevronDown");
  assert.equal(findByTestId(handle.tree, "dsh-enforce-manual"), null);
  assert.equal(findByTestId(handle.tree, "dsh-create-guard-enabled"), null);
  handle.instance.unmount();
});

test("advanced section only exposes manual session enforcement, supplier priority, and reset", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle");

  const enforceManual = findByTestId(handle.tree, "dsh-enforce-manual");
  assert.ok(enforceManual);
  assert.equal(enforceManual!.props.label, "手动新建 DSH 会话未指定推理档时自动使用最高档");
  assert.equal(
    enforceManual!.props.hint,
    "手动在界面新建 DSH 会话时，保留显式选择的推理档；未指定时自动锁定该模型支持的最高推理档",
  );
  assert.ok(findByTestId(handle.tree, "dsh-supplier-priority-input"));
  assert.ok(findByTestId(handle.tree, "dsh-reset-defaults"));

  const createGuard = findByTestId(handle.tree, "dsh-create-guard-enabled");
  assert.ok(createGuard);
  assert.equal(createGuard!.props.label, "新建 DSH 会话守护（熔断切换与推理档守护）");
  assert.equal(createGuard!.props.value, true);

  for (const testID of REMOVED_MANUAL_TEST_IDS) {
    assert.equal(findByTestId(handle.tree, testID), null, `${testID} must not render in expanded advanced section`);
  }
  handle.instance.unmount();
});

test("delegation sub-switch saves independently and shows a pause notice while off (v0.7.2)", async () => {
  const { settingsState, saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();

  const delegation = findByTestId(handle.tree, "dsh-delegation-enabled")!;
  assert.equal(delegation.props.label, "本机自动委派编排");
  assert.equal(delegation.props.value, true);
  assert.equal(findByTestId(handle.tree, "dsh-delegation-paused-notice"), null);

  (delegation.props.onValueChange as (value: boolean) => void)(false);
  await flush();
  assert.equal(saves.at(-1)!.values.delegationEnabled, false);
  assert.equal(saves.at(-1)!.values.enabled, true, "the master switch stays untouched");

  settingsState.values = { ...settingsState.values, delegationEnabled: false };
  handle.tree = handle.rerender();
  const notice = findByTestId(handle.tree, "dsh-delegation-paused-notice");
  assert.ok(notice, "a dedicated notice explains the independently paused delegation");
  assert.equal(notice!.props.label, "本机委派编排已单独关闭");
  // The rest of the strategy section stays configurable while only delegation is off.
  assert.ok(findByTestId(handle.tree, "dsh-delegation-mode"));
  assert.ok(findByTestId(handle.tree, "dsh-auto-accept"));
  handle.instance.unmount();
});

test("create-guard sub-switch saves independently from the advanced section (v0.7.2)", async () => {
  const { saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle");

  const createGuard = findByTestId(handle.tree, "dsh-create-guard-enabled")!;
  (createGuard.props.onValueChange as (value: boolean) => void)(false);
  await flush();
  assert.equal(saves.at(-1)!.values.createGuardEnabled, false);
  assert.equal(saves.at(-1)!.values.enabled, true);
  assert.equal(saves.at(-1)!.values.delegationEnabled, true);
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

test("collapsing and re-expanding advanced options keeps the unsaved supplier priority draft (v0.7.3)", async () => {
  setupScreen({ supplierPriority: "tp1" });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle"); // expand

  const input = findByTestId(handle.tree, "dsh-supplier-priority-input")!;
  assert.equal(input.props.initialValue, "tp1", "first expand shows the saved value");
  (input.props.onChangeText as (text: string) => void)("tp2,tp1");
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-save-priority"), "the draft is dirty");

  press(handle, "dsh-advanced-toggle"); // collapse unmounts the input
  assert.equal(findByTestId(handle.tree, "dsh-supplier-priority-input"), null);
  press(handle, "dsh-advanced-toggle"); // re-expand remounts it

  const reopened = findByTestId(handle.tree, "dsh-supplier-priority-input")!;
  assert.equal(reopened.props.initialValue, "tp2,tp1",
    "the remounted input must show the real unsaved draft, not the stale saved value");
  assert.ok(findByTestId(handle.tree, "dsh-save-priority"), "the dirty draft still offers saving");
  handle.instance.unmount();
});

test("reset defaults clears unsaved supplier priority draft and refreshes the viewed snapshot", async () => {
  const { settingsState } = setupScreen({ supplierPriority: "tp9" });
  mockSnapshotRpc(makeSnapshot());
  let resets = 0;
  settingsState.reset = async () => {
    resets += 1;
    return true;
  };
  const handle = await renderReady();
  selectFilter(handle, "glm-5.3");
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-advanced-toggle");
  (findByTestId(handle.tree, "dsh-supplier-priority-input")!.props.onChangeText as (text: string) => void)("tp2");
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-save-priority"));

  press(handle, "dsh-reset-defaults");
  await flush();
  assert.equal(resets, 1);
  assert.ok(clientMocks.toasts.some((toast) => toast.message === "已恢复默认设置"));
  assert.equal(clientMocks.rpcCalls.at(-1)!.name, "dsh-orchestrator.snapshot");
  assert.deepEqual(clientMocks.rpcCalls.at(-1)!.input, { refreshModels: true, model: "glm-5.3" });

  settingsState.values = { ...DEFAULT_SETTINGS };
  handle.tree = handle.rerender();
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-save-priority"), null);

  // Late pushes for another model are discarded while inspecting glm-5.3.
  const push = clientMocks.subscriptionCallbacks.get("dsh-orchestrator.updates")!;
  push(makeSnapshot({ targetModel: "custom-x", updatedAt: 99_999, suppliers: [supplierStatus("tpX", "custom-x")] }));
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-supplier-tpX"), null);
  handle.instance.unmount();
});

test("OrchestratorSettingsScreen mounts SupplierManagerSection in both enabled and disabled states", async () => {
  for (const enabled of [true, false]) {
    setupScreen({ enabled });
    mockSnapshotRpc(makeSnapshot());
    const handle = await renderReady();
    const managers = findAllByType(handle.tree, SupplierManagerSection as any);
    assert.equal(managers.length, 1, `expected SupplierManagerSection when enabled=${enabled}`);
    handle.instance.unmount();
  }
});

test("SupplierManagerSection supports add, fetch models, select, save, role routing, manual export confirm, and delete", async () => {
  setupScreen();
  const emptyReg = {
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  };
  const savedSupplier = {
    id: "tp-ui",
    displayName: "UI Supplier",
    enabled: true,
    api: "openai-completions" as const,
    baseURL: "https://ui.example.com/v1",
    compatPreset: "qwen_compat" as const,
    compat: { supportsDeveloperRole: false, supportsStore: false, supportsStrictMode: false },
    headers: {},
    models: [
      { id: "qwen4-max", name: "qwen4-max", contextWindow: 1_000_000, maxTokens: 262_144, input: ["text", "image"] as ("text" | "image")[], reasoningEfforts: { off: null, high: "high", xhigh: "xhigh" } },
      { id: "deepseek-v4.1-flash-1017", name: "deepseek-v4.1-flash-1017", contextWindow: 1_000_000, maxTokens: 384_000, input: ["text", "image"] as ("text" | "image")[], reasoningEfforts: { off: null, high: "high", max: "max" } },
    ],
    hasApiKey: true,
    apiKeyMasked: "sk-12...34",
  };
  let currentRegistry: any = emptyReg;
  const registryCallbacks: Array<{ active: boolean; mutated: boolean }> = [];

  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => currentRegistry);
  clientMocks.rpcImpls.set(fetchSupplierModels.name, async () => ({
    latencyMs: 42,
    models: savedSupplier.models.map((m) => ({ ...m, presetMatched: true })),
  }));
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => {
    const view = { ...input.supplier, hasApiKey: Boolean(input.apiKey), apiKeyMasked: "sk-12...34" };
    currentRegistry = {
      document: {
        version: 1,
        routingRoles: currentRegistry.document.routingRoles,
        suppliers: [input.supplier],
      },
      suppliers: [view],
      hasActiveManagedSuppliers: input.supplier.enabled && input.supplier.models.length > 0,
      legacyFallbackActive: false,
    };
    return { registry: currentRegistry, catalogRefreshed: true, warning: null };
  });
  clientMocks.rpcImpls.set(updateRoutingRoles.name, async (input: any) => {
    currentRegistry = {
      ...currentRegistry,
      document: { ...currentRegistry.document, routingRoles: input.routingRoles },
    };
    return { registry: currentRegistry, catalogRefreshed: true };
  });
  clientMocks.rpcImpls.set(exportToLocalDsh.name, async () => ({
    backupDir: "C:/Users/test/.dsh/backups/export-1",
    updatedProfiles: ["web", "desktop", "acp"],
    exportedSuppliers: 1,
    exportedModels: 2,
  }));
  clientMocks.rpcImpls.set(deleteSupplier.name, async () => {
    currentRegistry = emptyReg;
    return { registry: currentRegistry, catalogRefreshed: true };
  });

  const handle = renderComponent(SupplierManagerSection, {
    theme: fakeTheme,
    onRegistryChanged: (state: any, meta: { mutated: boolean }) => {
      registryCallbacks.push({ active: state.hasActiveManagedSuppliers, mutated: meta.mutated });
    },
  });
  await flush();
  handle.tree = handle.rerender();

  assert.equal(registryCallbacks[0]?.mutated, false);
  assert.ok(findByTestId(handle.tree, "dsh-supplier-empty"));

  // Open editor from empty CTA
  press(handle, "dsh-add-supplier-btn");
  assert.ok(findByTestId(handle.tree, "dsh-supplier-editor"));

  (findByTestId(handle.tree, "dsh-editor-display-name")!.props.onChangeText as (t: string) => void)("UI Supplier");
  handle.tree = handle.rerender();
  (findByTestId(handle.tree, "dsh-editor-id")!.props.onChangeText as (t: string) => void)("tp-ui");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://ui.example.com/v1");
  (findByTestId(handle.tree, "dsh-editor-api-key")!.props.onChangeText as (t: string) => void)("sk-ui-secret-1234");
  handle.tree = handle.rerender();

  // Fetch /models then select both models
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-model-check-qwen4-max"));
  press(handle, "dsh-editor-select-all-models");
  assert.ok(textContent(handle.tree).includes("当前已勾选 2 个模型"));

  // Expand qwen4-max parameters -> shows official supported levels -> custom toggle -> no-thinking -> reset default
  press(handle, "dsh-model-config-toggle-qwen4-max");
  for (const level of ["off", "low", "medium", "high", "xhigh", "max"]) {
    assert.ok(findByTestId(handle.tree, `dsh-model-thinking-qwen4-max-${level}`), `missing thinking chip ${level}`);
  }
  assert.equal(findByTestId(handle.tree, "dsh-model-thinking-qwen4-max-minimal"), null);
  press(handle, "dsh-model-thinking-qwen4-max-medium");
  assert.ok(textContent(handle.tree).includes("medium"));
  press(handle, "dsh-model-no-thinking-qwen4-max");
  assert.ok(textContent(handle.tree).includes("无思考"));
  press(handle, "dsh-model-reset-thinking-qwen4-max");

  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();

  const upsertCall = clientMocks.rpcCalls.find((c) => c.name === upsertSupplier.name);
  const upsertedQwen = (upsertCall?.input as { supplier: { models: Array<{ id: string; reasoningEfforts: Record<string, string | null> | false }> } })
    ?.supplier?.models?.find((m) => m.id === "qwen4-max");
  assert.deepEqual(upsertedQwen?.reasoningEfforts, { off: null, low: "low", high: "high", xhigh: "xhigh" });

  assert.equal(findByTestId(handle.tree, "dsh-supplier-editor"), null);
  assert.ok(findByTestId(handle.tree, "dsh-managed-supplier-tp-ui"));
  assert.equal(registryCallbacks.at(-1)?.mutated, true);
  assert.equal(registryCallbacks.at(-1)?.active, true);

  // 派单 141：三个旧角色合并为一个只列 DeepSeek + 自动的“调度模型（DeepSeek）”选择。
  for (const legacyRole of ["defaultModel", "fastModel", "complexModel"]) {
    assert.equal(findByTestId(handle.tree, `dsh-role-${legacyRole}`), null, `legacy role selector ${legacyRole} must be gone`);
  }
  const schedulingSelect = findByTestId(handle.tree, "dsh-role-schedulingModel")!;
  assert.equal(schedulingSelect.props.label, "调度模型（DeepSeek）");
  assert.deepEqual(schedulingSelect.props.options, [
    { value: "", label: "自动（DeepSeek 最新版本）" },
    { value: "deepseek-v4.1-flash-1017", label: "deepseek-v4.1-flash-1017" },
  ], "只列已启用的 DeepSeek 模型，qwen 不得进入选项");
  changeSelect(handle, "dsh-role-schedulingModel", "deepseek-v4.1-flash-1017");
  await flush();
  handle.tree = handle.rerender();
  const roleCall = clientMocks.rpcCalls.find((c) => c.name === updateRoutingRoles.name);
  assert.ok(roleCall);
  assert.equal((roleCall?.input as { routingRoles: { schedulingModel?: string; defaultModel?: string } }).routingRoles.schedulingModel, "deepseek-v4.1-flash-1017");
  assert.equal((roleCall?.input as { routingRoles: { defaultModel?: string } }).routingRoles.defaultModel, "", "保存调度模型不得改写旧 defaultModel");

  // Manual export requires explicit confirmation before calling export-to-local-dsh RPC
  press(handle, "dsh-supplier-tools-toggle");
  press(handle, "dsh-tools-export-dsh");
  assert.ok(findByTestId(handle.tree, "dsh-export-dsh-confirm"));
  assert.equal(clientMocks.rpcCalls.some((c) => c.name === exportToLocalDsh.name), false);
  press(handle, "dsh-confirm-export-dsh-btn");
  await flush();
  handle.tree = handle.rerender();
  assert.ok(clientMocks.rpcCalls.some((c) => c.name === exportToLocalDsh.name));

  // Delete supplier via two-step confirm
  press(handle, "dsh-delete-supplier-tp-ui");
  press(handle, "dsh-confirm-delete-tp-ui");
  await flush();
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-supplier-empty"));
  handle.instance.unmount();
});

test("numeric inputs for contextWindow/maxTokens allow free editing and save valid values", async () => {
  setupScreen();
  const savedModels: any[] = [];
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => {
    savedModels.push(...input.supplier.models);
    return { registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [input.supplier] }, suppliers: [input.supplier], hasActiveManagedSuppliers: input.supplier.enabled && input.supplier.models.length > 0, legacyFallbackActive: false }, catalogRefreshed: true, warning: null };
  });
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  (findByTestId(handle.tree, "dsh-editor-display-name")!.props.onChangeText as (t: string) => void)("Num Supplier");
  (findByTestId(handle.tree, "dsh-editor-id")!.props.onChangeText as (t: string) => void)("tp-num");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://num.example.com/v1");
  handle.tree = handle.rerender();

  // Add a model so the editor has something to configure.
  clientMocks.rpcImpls.set(fetchSupplierModels.name, async () => ({
    latencyMs: 10,
    models: [{ id: "num-model", name: "num-model", contextWindow: 128_000, maxTokens: 16_384, input: ["text"], reasoningEfforts: { off: null, high: "high" } }],
  }));
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-model-check-num-model");
  handle.tree = handle.rerender();
  press(handle, "dsh-model-config-toggle-num-model");
  handle.tree = handle.rerender();

  const contextInput = findByTestId(handle.tree, "dsh-model-context-window-num-model")!;
  (contextInput.props.onChangeText as (t: string) => void)("1");
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-model-context-window-num-model")!.props.value, "1", "typing 1 should not snap back");

  // Clear and type a valid value, then blur.
  (contextInput.props.onChangeText as (t: string) => void)("");
  handle.tree = handle.rerender();
  (findByTestId(handle.tree, "dsh-model-context-window-num-model")!.props.onChangeText as (t: string) => void)("65536");
  handle.tree = handle.rerender();
  (findByTestId(handle.tree, "dsh-model-context-window-num-model")!.props.onBlur as () => void)?.();
  handle.tree = handle.rerender();

  press(handle, "dsh-editor-save");
  await flush();
  handle.tree = handle.rerender();

  const saved = savedModels.find((m) => m.id === "num-model");
  assert.ok(saved, "model should have been saved");
  assert.equal(saved.contextWindow, 65536, "contextWindow should persist valid edit");
  handle.instance.unmount();
});

test("JSON replace import requires explicit confirmation before calling import-json RPC", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(importSuppliersJson.name, async () => ({ registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false, legacyFallbackActive: true }, importedCount: 0, catalogRefreshed: true }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  press(handle, "dsh-supplier-tools-toggle");
  press(handle, "dsh-tools-json-toggle");
  handle.tree = handle.rerender();

  (findByTestId(handle.tree, "dsh-json-textarea")!.props.onChangeText as (t: string) => void)("{}")
  handle.tree = handle.rerender();

  press(handle, "dsh-json-import-replace-btn");
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-json-replace-confirm"), "replace confirmation should appear");
  assert.equal(clientMocks.rpcCalls.some((c) => c.name === importSuppliersJson.name && c.input.mode === "replace"), false, "replace import should not be called yet");

  press(handle, "dsh-confirm-json-replace-btn");
  await flush();
  assert.ok(clientMocks.rpcCalls.some((c) => c.name === importSuppliersJson.name && c.input.mode === "replace"), "replace import should be called after confirm");
  handle.instance.unmount();
});

test("saving an enabled supplier with no models is rejected", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(upsertSupplier.name, async () => { throw new Error("should not be called"); });
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  (findByTestId(handle.tree, "dsh-editor-display-name")!.props.onChangeText as (t: string) => void)("Empty Supplier");
  (findByTestId(handle.tree, "dsh-editor-id")!.props.onChangeText as (t: string) => void)("tp-empty");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://empty.example.com/v1");
  handle.tree = handle.rerender();

  press(handle, "dsh-editor-save");
  await flush();
  assert.ok(clientMocks.toasts.some((t) => t.variant === "error" && t.message.includes("至少选择")));
  assert.equal(clientMocks.rpcCalls.some((c) => c.name === upsertSupplier.name), false);
  handle.instance.unmount();
});

test("switching viewed model shows error and retry when snapshot RPC fails", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  clientMocks.rpcImpls.set(getSnapshot.name, async () => { throw new Error("snapshot gone"); });

  // Change the filter to a different model, which should trigger a failing snapshot read.
  selectFilter(handle, "glm-5.3");
  await flush();
  handle.tree = handle.rerender();

  assert.ok(findByTestId(handle.tree, "dsh-suppliers-error"), "error row should be visible");
  assert.ok(findByTestId(handle.tree, "dsh-retry-snapshot"), "retry button should be visible");
  assert.equal(findByTestId(handle.tree, "dsh-suppliers-loading"), null, "should not stay loading forever");
  handle.instance.unmount();
});

test("supplier priority draft is not overwritten by external settings refresh", async () => {
  setupScreen({ supplierPriority: "tp1" });
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle");

  const input = findByTestId(handle.tree, "dsh-supplier-priority-input")!;
  (input.props.onChangeText as (t: string) => void)("tp2,tp1");
  handle.tree = handle.rerender();

  // Simulate an external settings update by mutating the settings state and rerendering.
  clientMocks.settings.values = { ...clientMocks.settings.values, supplierPriority: "tp3" };
  handle.tree = handle.rerender();

  // The save button should remain visible because the draft was preserved.
  assert.ok(findByTestId(handle.tree, "dsh-save-priority"), "draft should remain dirty and save button visible");
  handle.instance.unmount();
});

test("persistence error offers reset-state with confirmation and refreshes snapshot", async () => {
  setupScreen();
  const snapshot = makeSnapshot({ persistenceError: "bad file" });
  mockSnapshotRpc(snapshot);
  clientMocks.rpcImpls.set("dsh-orchestrator.reset-state", async (input: any) => makeSnapshot({ persistenceError: null, targetModel: input.viewModel ?? DEFAULT_TARGET_MODEL }));
  const handle = await renderReady();

  assert.ok(findByTestId(handle.tree, "dsh-reset-state-btn"));
  press(handle, "dsh-reset-state-btn");
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-reset-state-confirm"));

  press(handle, "dsh-reset-state-confirm-yes");
  await flush();
  handle.tree = handle.rerender();
  assert.ok(clientMocks.rpcCalls.some((c) => c.name === "dsh-orchestrator.reset-state"), "reset-state RPC should be called");
  assert.equal(findByTestId(handle.tree, "dsh-persistence-degraded"), null, "persistence error should be cleared after reset");
  handle.instance.unmount();
});

test("applySnapshot clears model switch error when snapshot is accepted", async () => {
  setupScreen();
  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", async (input: any) => {
    if (input.model === "unavailable-model") {
      throw new Error("目标模型不可用");
    }
    return makeSnapshot({ targetModel: input.model ?? DEFAULT_TARGET_MODEL });
  });
  const handle = await renderReady();

  changeSelect(handle, "dsh-breaker-model-filter", "unavailable-model");
  await flush();
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-suppliers-error"), "model switch error should be shown");

  clientMocks.rpcImpls.set("dsh-orchestrator.snapshot", async (input: any) =>
    makeSnapshot({ targetModel: input.model ?? DEFAULT_TARGET_MODEL }),
  );
  press(handle, "dsh-retry-snapshot");
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-suppliers-error"), null, "model switch error should be cleared after accepted snapshot");
  handle.instance.unmount();
});

test("SupplierManagerSection renders red loadError banner when registry.loadError is set", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
    loadError: "读取供应商配置失败，已禁止覆盖写入",
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  const banner = findByTestId(handle.tree, "dsh-registry-load-error");
  assert.ok(banner, "load error banner should be rendered");
  assert.ok(banner!.props.style.borderColor === fakeTheme.colors.statusDanger, "banner border should be statusDanger");
  const text = textContent(banner);
  assert.ok(text.includes("只读保护"));
  assert.ok(text.includes("读取供应商配置失败"));
  handle.instance.unmount();
});

test("SupplierManagerSection renders orphan-secret loadWarnings in warning tone without read-only protection", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
    loadError: null,
    loadWarnings: ["供应商 \"ghost\" 的密钥存在于 secrets.json，但 providers.json 中没有该供应商（孤儿密钥）；未自动删除，请重新绑定或清理。"],
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  const banner = findByTestId(handle.tree, "dsh-registry-load-warnings");
  assert.ok(banner, "load warnings banner should be rendered");
  assert.equal(banner!.props.style.borderColor, fakeTheme.colors.statusWarning, "warnings must use the warning tone, not the error tone");
  const text = textContent(banner);
  assert.ok(text.includes("ghost"), "warning text should name the orphan supplier id");
  assert.equal(findByTestId(handle.tree, "dsh-registry-load-error"), null, "warnings must not render as a load error");
  const addBtn = findByTestId(handle.tree, "dsh-add-supplier-btn");
  assert.ok(addBtn, "add button should still render");
  assert.equal(addBtn!.props.disabled, false, "warnings must not put the registry into read-only protection");
  handle.instance.unmount();
});

test("SupplierManagerSection renders no warning banner when loadWarnings is absent or empty", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
    loadError: null,
    loadWarnings: [],
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-registry-load-warnings"), null);
  handle.instance.unmount();
});

test("JSON merge import toast includes refill reminder when strippedRedactedHeaderCount is returned", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(importSuppliersJson.name, async () => ({
    registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false, legacyFallbackActive: true },
    importedCount: 2,
    catalogRefreshed: true,
    strippedRedactedHeaderCount: 2,
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  press(handle, "dsh-supplier-tools-toggle");
  press(handle, "dsh-tools-json-toggle");
  handle.tree = handle.rerender();

  (findByTestId(handle.tree, "dsh-json-textarea")!.props.onChangeText as (t: string) => void)("{}")
  handle.tree = handle.rerender();

  press(handle, "dsh-json-import-merge-btn");
  await flush();
  const successToast = clientMocks.toasts.find((t) => t.variant === "success");
  assert.ok(successToast, "success toast should be shown");
  assert.ok(successToast!.message.includes("已合并导入 2 个供应商"));
  assert.ok(successToast!.message.includes("已忽略 2 个脱敏占位敏感头"));
  handle.instance.unmount();
});

test("JSON merge import toast shows apiKeyEnv stripping and combined sensitive header reminder", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(importSuppliersJson.name, async () => ({
    registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false, legacyFallbackActive: true },
    importedCount: 2,
    catalogRefreshed: true,
    strippedRedactedHeaderCount: 2,
    strippedApiKeyEnvCount: 1,
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  press(handle, "dsh-supplier-tools-toggle");
  press(handle, "dsh-tools-json-toggle");
  handle.tree = handle.rerender();

  (findByTestId(handle.tree, "dsh-json-textarea")!.props.onChangeText as (t: string) => void)("{}")
  handle.tree = handle.rerender();

  press(handle, "dsh-json-import-merge-btn");
  await flush();
  const successToast = clientMocks.toasts.find((t) => t.variant === "success");
  assert.ok(successToast, "success toast should be shown");
  assert.ok(successToast!.message.includes("已合并导入 2 个供应商"));
  assert.ok(successToast!.message.includes("已忽略 2 个脱敏占位敏感头"));
  assert.ok(successToast!.message.includes("已剥离 1 个外部环境变量绑定"));
  handle.instance.unmount();
});

test("handleResetState closes confirmation dialog even on error", async () => {
  setupScreen();
  const snapshot = makeSnapshot({ persistenceError: "bad file" });
  mockSnapshotRpc(snapshot);
  clientMocks.rpcImpls.set("dsh-orchestrator.reset-state", async () => {
    throw new Error("reset boom");
  });
  const handle = await renderReady();

  press(handle, "dsh-reset-state-btn");
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-reset-state-confirm"));

  press(handle, "dsh-reset-state-confirm-yes");
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-reset-state-confirm"), null, "confirmation dialog should be closed in finally");
  handle.instance.unmount();
});

test("SupplierManagerSection resets numeric drafts and stale sessions when opening/closing drafts", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(fetchSupplierModels.name, async () => ({
    latencyMs: 10,
    models: [
      { id: "draft-model", name: "draft-model", contextWindow: 128_000, maxTokens: 16_384, input: ["text"], reasoningEfforts: { off: null, high: "high" } },
    ],
  }));
  clientMocks.rpcImpls.set(upsertSupplier.name, async (input: any) => ({
    registry: {
      document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [input.supplier] },
      suppliers: [input.supplier],
      hasActiveManagedSuppliers: input.supplier.enabled && input.supplier.models.length > 0,
      legacyFallbackActive: false,
    },
    catalogRefreshed: true,
    warning: null,
  }));

  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://draft.example.com/v1");
  handle.tree = handle.rerender();

  // Fetch and select a model to make its numeric input appear.
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-model-check-draft-model");
  handle.tree = handle.rerender();
  press(handle, "dsh-model-config-toggle-draft-model");
  handle.tree = handle.rerender();

  // Type a custom value into the numeric draft input.
  const contextInput = findByTestId(handle.tree, "dsh-model-context-window-draft-model")!;
  (contextInput.props.onChangeText as (t: string) => void)("99999");
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-model-context-window-draft-model")!.props.value, "99999");

  // Cancel the draft and reopen add: the numeric draft should be gone.
  press(handle, "dsh-editor-cancel");
  handle.tree = handle.rerender();
  press(handle, "dsh-add-supplier-btn");
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-model-context-window-draft-model"), null, "numeric draft should be cleared after cancel");

  handle.instance.unmount();
});

test("SupplierManagerSection shows toast when rpcReorderSupplier fails", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [
      { id: "reorder-a", displayName: "A", enabled: true, baseURL: "https://a.example.com/v1", apiKeyEnv: "", api: "openai-completions" as const, compatPreset: "qwen_compat" as const, compat: {}, headers: {}, models: [] },
      { id: "reorder-b", displayName: "B", enabled: true, baseURL: "https://b.example.com/v1", apiKeyEnv: "", api: "openai-completions" as const, compatPreset: "qwen_compat" as const, compat: {}, headers: {}, models: [] },
    ],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(reorderSupplier.name, async () => {
    throw new Error("reorder boom");
  });

  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-move-down-reorder-a");
  await flush();
  handle.tree = handle.rerender();
  handle.instance.unmount();

  assert.ok(clientMocks.toasts.some((t) => t.variant === "error" && t.message === "reorder boom"));
});

test("SupplierManagerSection disables model controls while locked", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(fetchSupplierModels.name, async () => ({
    latencyMs: 10,
    models: [{ id: "lock-model", name: "lock-model", contextWindow: 128_000, maxTokens: 16_384, input: ["text"], reasoningEfforts: { off: null, high: "high" } }],
  }));

  const saveResolveRef = { current: null as (() => void) | null };
  clientMocks.rpcImpls.set(upsertSupplier.name, async () => {
    await new Promise<void>((resolve) => { saveResolveRef.current = resolve; });
    return {
      registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false, legacyFallbackActive: true },
      catalogRefreshed: true,
      warning: null,
    };
  });

  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  (findByTestId(handle.tree, "dsh-editor-display-name")!.props.onChangeText as (t: string) => void)("Lock Supplier");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://lock.example.com/v1");
  handle.tree = handle.rerender();
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-model-check-lock-model");
  handle.tree = handle.rerender();
  press(handle, "dsh-model-config-toggle-lock-model");
  handle.tree = handle.rerender();

  // Start save so controls become locked
  (findByTestId(handle.tree, "dsh-editor-save")!.props.onPress as () => void)();
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-model-check-lock-model")?.props.disabled, true);
  assert.equal(findByTestId(handle.tree, "dsh-model-config-toggle-lock-model")?.props.disabled, true);
  assert.equal(findByTestId(handle.tree, "dsh-model-context-window-lock-model")?.props.editable, false);
  assert.equal(findByTestId(handle.tree, "dsh-model-max-tokens-lock-model")?.props.editable, false);
  assert.equal(findByTestId(handle.tree, "dsh-model-thinking-lock-model-high")?.props.disabled, true);
  assert.equal(findByTestId(handle.tree, "dsh-model-no-thinking-lock-model")?.props.disabled, true);

  saveResolveRef.current?.();
  handle.instance.unmount();
});

test("SupplierManagerSection save debounces a double click so upsertSupplier is called once", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(fetchSupplierModels.name, async () => ({
    latencyMs: 10,
    models: [{ id: "dbl-model", name: "dbl-model", contextWindow: 128_000, maxTokens: 16_384, input: ["text"], reasoningEfforts: { off: null, high: "high" } }],
  }));
  let callCount = 0;
  clientMocks.rpcImpls.set(upsertSupplier.name, async () => {
    callCount += 1;
    return {
      registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false, legacyFallbackActive: true },
      catalogRefreshed: true,
      warning: null,
    };
  });

  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  (findByTestId(handle.tree, "dsh-editor-display-name")!.props.onChangeText as (t: string) => void)("Double Click");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://dbl.example.com/v1");
  handle.tree = handle.rerender();
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-model-check-dbl-model");
  handle.tree = handle.rerender();

  // Double-click save synchronously within the same synchronous batch.
  const saveBtn = findByTestId(handle.tree, "dsh-editor-save")!;
  (saveBtn.props.onPress as () => void)();
  (saveBtn.props.onPress as () => void)();
  handle.tree = handle.rerender();

  await flush();
  assert.equal(callCount, 1, "upsertSupplier should only be called once after a double click");
  handle.instance.unmount();
});

test("settings-screen clear breaker and reset state debounce double clicks", async () => {
  setupScreen();
  const snapshot = makeSnapshot({
    persistenceError: "bad file",
    suppliers: [supplierStatus("tp1", DEFAULT_TARGET_MODEL, "open")],
  });
  mockSnapshotRpc(snapshot);
  let clearCount = 0;
  let resetCount = 0;
  clientMocks.rpcImpls.set("dsh-orchestrator.clear-breaker", async () => {
    clearCount += 1;
    return snapshot;
  });
  clientMocks.rpcImpls.set("dsh-orchestrator.reset-state", async () => {
    resetCount += 1;
    return snapshot;
  });

  const handle = await renderReady();

  // Double-click clear-all-breakers synchronously.
  const clearAllBtn = findByTestId(handle.tree, "dsh-clear-all-breakers")!;
  (clearAllBtn.props.onPress as () => void)();
  (clearAllBtn.props.onPress as () => void)();
  await flush();
  handle.tree = handle.rerender();
  assert.equal(clearCount, 1, "clear-breaker should only be called once after a double click");

  // Double-click reset-state confirmation.
  press(handle, "dsh-reset-state-btn");
  handle.tree = handle.rerender();
  const confirmBtn = findByTestId(handle.tree, "dsh-reset-state-confirm-yes")!;
  (confirmBtn.props.onPress as () => void)();
  (confirmBtn.props.onPress as () => void)();
  await flush();
  handle.tree = handle.rerender();
  assert.equal(resetCount, 1, "reset-state should only be called once after a double click");

  handle.instance.unmount();
});

test("SupplierManagerSection does not close a new draft started while a slow save is in flight", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(fetchSupplierModels.name, async () => ({
    latencyMs: 10,
    models: [{ id: "slow-model", name: "slow-model", contextWindow: 128_000, maxTokens: 16_384, input: ["text"], reasoningEfforts: { off: null, high: "high" } }],
  }));

  const saveResolveRef = { current: null as (() => void) | null };
  clientMocks.rpcImpls.set(upsertSupplier.name, async () => {
    await new Promise<void>((resolve) => { saveResolveRef.current = resolve; });
    return {
      registry: { document: { version: 1, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] }, suppliers: [], hasActiveManagedSuppliers: false, legacyFallbackActive: true },
      catalogRefreshed: true,
      warning: null,
    };
  });

  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-add-supplier-btn");
  (findByTestId(handle.tree, "dsh-editor-display-name")!.props.onChangeText as (t: string) => void)("Slow Supplier");
  (findByTestId(handle.tree, "dsh-editor-base-url")!.props.onChangeText as (t: string) => void)("https://slow.example.com/v1");
  handle.tree = handle.rerender();
  press(handle, "dsh-editor-fetch-models");
  await flush();
  handle.tree = handle.rerender();
  press(handle, "dsh-model-check-slow-model");
  handle.tree = handle.rerender();

  // Start save but do not let it finish
  (findByTestId(handle.tree, "dsh-editor-save")!.props.onPress as () => void)();
  await flush();
  handle.tree = handle.rerender();
  assert.equal(findByTestId(handle.tree, "dsh-supplier-editor") ? true : false, true);

  // Cancel and open a new draft while save is still pending
  (findByTestId(handle.tree, "dsh-editor-cancel")!.props.onPress as () => void)();
  handle.tree = handle.rerender();
  press(handle, "dsh-add-supplier-btn");
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-supplier-editor"));

  // Save resolves late; the new draft should remain open
  saveResolveRef.current?.();
  await flush();
  handle.tree = handle.rerender();
  assert.ok(findByTestId(handle.tree, "dsh-supplier-editor"));

  handle.instance.unmount();
});

test("registry loadError disables add button, hides empty state, reload button clears banner and toasts success", async () => {
  setupScreen();
  let loadError: string | null = "读取供应商配置失败，已禁止覆盖写入";
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
    loadError,
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-supplier-empty"), null, "empty state should be hidden when loadError is present");
  const addBtn = findByTestId(handle.tree, "dsh-add-supplier-btn");
  assert.ok(addBtn, "add supplier button should render");
  assert.equal(addBtn!.props.disabled, true, "add supplier button should be disabled when loadError is present");
  const reloadBtn = findByTestId(handle.tree, "dsh-registry-reload-btn");
  assert.ok(reloadBtn, "reload button should render when loadError is present");

  loadError = null;
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));

  press(handle, "dsh-registry-reload-btn");
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-registry-load-error"), null, "load error banner should be cleared after reload");
  assert.ok(
    clientMocks.toasts.some((t) => t.message === "供应商配置已重新加载" && t.variant === "success"),
    "success toast should be shown after reload",
  );
  handle.instance.unmount();
});

/* ------------------------------ v0.3.8 Track 2 regression tests ------------------------------ */

test("handleRefreshCatalog race: old model refresh failure does not overwrite new model view", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  let rejectRefresh!: (reason?: any) => void;
  clientMocks.rpcImpls.set(getSnapshot.name, async (input: any) => {
    if (input.refreshModels) {
      return new Promise<Snapshot>((_resolve, reject) => {
        rejectRefresh = reject;
      });
    }
    return makeSnapshot({ targetModel: input.model ?? DEFAULT_TARGET_MODEL });
  });
  const handle = await renderReady();

  // Start a refresh for the default model.
  press(handle, "dsh-refresh-models");
  await flush();

  // Switch to another model while the refresh is still pending.
  selectFilter(handle, "glm-5.3");
  await flush();
  handle.tree = handle.rerender();

  // The old refresh now fails.
  rejectRefresh!(new Error("old model refresh failed"));
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-suppliers-error"), null, "old refresh failure should not overwrite new model view");
  assert.ok(!clientMocks.toasts.some((t) => t.variant === "error" && String(t.message).includes("old model refresh failed")), "no misleading toast from old refresh failure");
  handle.instance.unmount();
});

test("settings save priority debounces double click within the same event loop", async () => {
  const { saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  press(handle, "dsh-advanced-toggle");

  const input = findByTestId(handle.tree, "dsh-supplier-priority-input")!;
  (input.props.onChangeText as (text: string) => void)("tp2,tp1");
  handle.tree = handle.rerender();

  const saveBtn = findByTestId(handle.tree, "dsh-save-priority")!;
  (saveBtn.props.onPress as () => void)();
  (saveBtn.props.onPress as () => void)();
  await flush();

  assert.equal(saves.length, 1, "priority save should only be sent once when double-clicked");
  handle.instance.unmount();
});

test("write controls and role selectors are disabled when registry has loadError", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [
      { id: "tp-a", displayName: "A", enabled: true, baseURL: "https://a.example.com/v1", apiKeyEnv: "", api: "openai-completions" as const, compatPreset: "qwen_compat" as const, compat: {}, headers: {}, models: [{ id: "model-a", name: "Model A", contextWindow: 128000, maxTokens: 16384, input: ["text"], reasoningEfforts: { off: null, high: "high" } }] },
      { id: "tp-b", displayName: "B", enabled: true, baseURL: "https://b.example.com/v1", apiKeyEnv: "", api: "openai-completions" as const, compatPreset: "qwen_compat" as const, compat: {}, headers: {}, models: [{ id: "model-b", name: "Model B", contextWindow: 128000, maxTokens: 16384, input: ["text"], reasoningEfforts: { off: null, high: "high" } }] },
    ],
    hasActiveManagedSuppliers: true,
    legacyFallbackActive: false,
    loadError: "registry load failed",
  }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  assert.equal(findByTestId(handle.tree, "dsh-toggle-supplier-tp-a")?.props.disabled, true, "toggle should be disabled");
  assert.equal(findByTestId(handle.tree, "dsh-edit-supplier-tp-a")?.props.disabled, true, "edit should be disabled");
  assert.equal(findByTestId(handle.tree, "dsh-move-up-tp-b")?.props.disabled, true, "move up should be disabled");
  assert.equal(findByTestId(handle.tree, "dsh-move-down-tp-a")?.props.disabled, true, "move down should be disabled");
  assert.equal(findByTestId(handle.tree, "dsh-delete-supplier-tp-a")?.props.disabled, true, "delete should be disabled");
  const schedulingSelect = findByTestId(handle.tree, "dsh-role-schedulingModel");
  assert.equal(schedulingSelect?.props.disabled, true, "scheduling-model selector should be disabled");
  assert.equal(findByTestId(handle.tree, "dsh-role-defaultModel"), null);
  assert.ok(String(schedulingSelect?.props.hint).includes("未发现可用的 DeepSeek 模型"), "无 DeepSeek 时必须给出清楚提示");
  assert.ok(String(schedulingSelect?.props.hint).includes("不会改用其他模型"));
  handle.instance.unmount();
});

test("export JSON does not toast after the component unmounts", async () => {
  setupScreen();
  clientMocks.rpcImpls.set(getSupplierRegistry.name, async () => ({
    document: { version: 1 as const, routingRoles: { defaultModel: "", fastModel: "", complexModel: "" }, suppliers: [] },
    suppliers: [],
    hasActiveManagedSuppliers: false,
    legacyFallbackActive: true,
  }));
  clientMocks.rpcImpls.set(exportSuppliersJson.name, async () => ({ json: "{}", supplierCount: 1 }));
  const handle = renderComponent(SupplierManagerSection, { theme: fakeTheme, onRegistryChanged: () => undefined });
  await flush();
  handle.tree = handle.rerender();

  press(handle, "dsh-supplier-tools-toggle");
  press(handle, "dsh-tools-json-toggle");
  handle.tree = handle.rerender();

  const exportBtn = findByTestId(handle.tree, "dsh-json-export-btn")!;
  (exportBtn.props.onPress as () => void)();

  handle.instance.unmount();
  await flush();

  assert.ok(!clientMocks.toasts.some((t) => t.message.includes("已生成并复制")), "no toast should be shown after unmount");
});
