import assert from "node:assert/strict";
import test from "node:test";
import { installClientTestHooks } from "./client-harness/register.ts";
import {
  clientMocks,
  findAllByType,
  findByTestId,
  renderComponent,
  textContent,
  type RenderHandle,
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
  },
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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

test("settings screen renders the dynamic-selection switch and toggles all related wording", async () => {
  const { settingsState, saves } = setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  let tree = handle.tree;

  const toggle = findByTestId(tree, "dsh-allow-dynamic-model");
  assert.ok(toggle);
  assert.equal(toggle!.props.label, "允许主会话按任务自动选模型与推理等级");
  assert.equal(toggle!.props.value, true);
  assert.equal(toggle!.props.hint, "允许主会话按任务复杂度自选模型与推理档位；未指定时回退下方默认配置");
  assert.ok(textContent(tree).includes("允许主会话按任务复杂度自选模型与推理等级，未指定时默认使用下方配置（当前默认模型的最高官方档位）"));
  assert.equal(findByTestId(tree, "dsh-target-model-select")!.props.label, "默认目标模型");
  assert.equal(findByTestId(tree, "dsh-thinking-level")!.props.label, "默认推理强度");
  assert.ok(String(findByTestId(tree, "dsh-thinking-level")!.props.hint).includes("任务未指定推理等级时默认采用"));

  (toggle!.props.onValueChange as (value: boolean) => void)(false);
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.values.allowDynamicModelSelection, false);

  settingsState.values = { ...settingsState.values, allowDynamicModelSelection: false };
  tree = handle.rerender();
  const lockedToggle = findByTestId(tree, "dsh-allow-dynamic-model")!;
  assert.equal(lockedToggle.props.value, false);
  assert.equal(lockedToggle.props.hint, "所有经插件派发的任务统一锁定下方模型与推理强度，忽略工具入参覆盖");
  assert.ok(textContent(tree).includes("按插件设置的模型与推理强度统一锁定派发"));
  assert.equal(findByTestId(tree, "dsh-target-model-select")!.props.label, "锁定目标模型");
  assert.ok(String(findByTestId(tree, "dsh-target-model-select")!.props.hint).includes("忽略工具入参覆盖"));
  assert.equal(findByTestId(tree, "dsh-thinking-level")!.props.label, "锁定推理强度");
  assert.ok(String(findByTestId(tree, "dsh-thinking-level")!.props.hint).includes("统一锁定"));

  // Existing testIDs must keep working.
  for (const testID of ["dsh-orchestrator-enabled", "dsh-delegation-mode", "dsh-target-model-input", "dsh-thinking-level", "dsh-auto-accept", "dsh-enforce-manual", "dsh-clear-all-breakers", "dsh-refresh-models", "dsh-reset-defaults"]) {
    assert.ok(findByTestId(tree, testID), `missing legacy testID ${testID}`);
  }
  handle.instance.unmount();
});

test("breaker model filter lists catalog models and scopes reads and subscriptions to the inspected model", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot());
  const handle = await renderReady();
  let tree = handle.tree;

  const filter = findByTestId(tree, "dsh-breaker-model-filter");
  assert.ok(filter);
  assert.equal(filter!.props.label, "查看模型");
  assert.equal(filter!.props.hint, "切换查看不同 DSH 模型对应的供应商健康与熔断状态（不影响下方默认模型配置）");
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

  // The default-model configuration below is untouched by the viewer.
  assert.equal(findByTestId(tree, "dsh-target-model-select")!.props.value, DEFAULT_SETTINGS.targetModel);

  // An inspected model missing from the catalog keeps a fallback option.
  selectFilter(handle, "custom-x");
  const fallbackOptions = findByTestId(handle.tree, "dsh-breaker-model-filter")!.props.options as Array<{ value: string; label: string }>;
  assert.ok(fallbackOptions.some((option) => option.value === "custom-x" && option.label === "custom-x（未在当前模型目录中）"));
  handle.instance.unmount();
});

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

test("recent jobs show the actually used model and thinking level ahead of the supplier", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot({
    recentJobs: [
      makeJob({ jobId: "j1", title: "任务一", targetModel: "glm-5.3", requestedThinkingOptionId: "high", supplier: "tp2", triedSuppliers: ["tp2"], attempts: 2, followupCount: 1 }),
      makeJob({ jobId: "j2", title: "任务二", targetModel: undefined, modelId: JSON.stringify(["tp1", "qwen4-max"]) }),
      makeJob({ jobId: "j3", title: "任务三", targetModel: undefined, modelId: "plain-model-id" }),
    ],
  }));
  const handle = await renderReady();
  const rows = findAllByType(handle.tree, "SettingsRow");
  const hintOf = (title: string): string => {
    const row = rows.find((item) => item.props.label === title);
    assert.ok(row, `missing job row ${title}`);
    return String(row!.props.hint);
  };
  assert.ok(hintOf("任务一").startsWith("模型：glm-5.3（high） · 供应商：tp2 · 尝试 2 次 · 返工 1 轮"));
  assert.ok(hintOf("任务二").startsWith("模型：qwen4-max · 供应商：tp1"));
  // Unparseable legacy modelId falls back to the snapshot's target model.
  assert.ok(hintOf("任务三").startsWith("模型：qwen4-max · 供应商：tp1"));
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
  assert.ok(clearOne, "open glm supplier should expose its clear action");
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

test("breaker model filter stays hidden while the catalog is empty and the empty text follows the viewed model", async () => {
  setupScreen();
  mockSnapshotRpc(makeSnapshot({ availableModels: [], suppliers: [] }));
  const handle = await renderReady();
  assert.equal(findByTestId(handle.tree, "dsh-breaker-model-filter"), null);
  const rows = findAllByType(handle.tree, "SettingsRow");
  assert.ok(rows.some((row) => row.props.label === `未发现匹配模型 ${DEFAULT_SETTINGS.targetModel} 的供应商`));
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
