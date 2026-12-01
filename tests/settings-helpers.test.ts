import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptsSnapshotModel,
  buildBreakerFilterOptions,
  buildJobHint,
  buildModelSelectOptions,
  buildSupplierHint,
  buildSupplierSummary,
  CUSTOM_MODEL_VALUE,
  delegationModeHint,
  earliestSupplierResetAt,
  formatTime,
  jobStatusBadge,
  mergeSnapshot,
  modelNameFromModelId,
  MODEL_SELECTION_OPTIONS,
  modelSelectionHint,
  resolveJobDisplayModel,
  resolveModelSelectValue,
  shouldShowCustomModelInput,
  supplierStateBadge,
} from "../client/settings-helpers.ts";
import type { JobSummary, Snapshot, SupplierStatus } from "../shared/contracts.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";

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

function supplierStatus(supplier: string, modelName: string): SupplierStatus {
  return {
    modelId: JSON.stringify([supplier, modelName]),
    supplier,
    modelName,
    state: "closed",
    tripKind: null,
    trippedAt: null,
    resetAt: null,
    lastError: null,
    tripCount: 0,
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

/** Local-time construction keeps the formatted expectation timezone-independent. */
const SAMPLE_TS = new Date(2026, 0, 5, 8, 30).getTime();

test("formatTime renders deterministic local MM-DD HH:MM and tolerates bad input", () => {
  assert.equal(formatTime(SAMPLE_TS), "01-05 08:30");
  assert.equal(formatTime(new Date(2026, 10, 15, 0, 0).getTime()), "11-15 00:00");
  assert.equal(formatTime(null), "未知");
  assert.equal(formatTime(0), "未知");
  assert.equal(formatTime(Number.NaN), "未知");
});

test("modelNameFromModelId parses composite ids and ignores everything else", () => {
  assert.equal(modelNameFromModelId(JSON.stringify(["tp1", "glm-5.3"])), "glm-5.3");
  assert.equal(modelNameFromModelId(JSON.stringify(["tp1", "  glm-5.3  "])), "glm-5.3");
  assert.equal(modelNameFromModelId("plain-model-id"), "");
  assert.equal(modelNameFromModelId("{ not json"), "");
  assert.equal(modelNameFromModelId(JSON.stringify(["tp1"])), "");
  assert.equal(modelNameFromModelId(JSON.stringify(["tp1", 42])), "");
});

test("resolveJobDisplayModel prefers pinned targetModel, then parsed modelId, then snapshot default", () => {
  const snapshot = makeSnapshot({ targetModel: "snapshot-model" });
  assert.equal(
    resolveJobDisplayModel(makeJob({ targetModel: "glm-5.3", modelId: JSON.stringify(["tp1", "qwen4-max"]) }), snapshot),
    "glm-5.3",
  );
  assert.equal(
    resolveJobDisplayModel(makeJob({ targetModel: undefined, modelId: JSON.stringify(["tp2", "glm-5.3"]) }), snapshot),
    "glm-5.3",
  );
  assert.equal(
    resolveJobDisplayModel(makeJob({ targetModel: "   ", modelId: "plain-id" }), snapshot),
    "snapshot-model",
  );
  // Without any snapshot the raw modelId is the last meaningful fallback.
  assert.equal(resolveJobDisplayModel(makeJob({ targetModel: undefined, modelId: "plain-id" }), null), "plain-id");
  assert.equal(resolveJobDisplayModel(makeJob({ targetModel: undefined, modelId: "" }), null), "未知模型");
});

test("buildJobHint is one compact line: model (thinking) · supplier · time", () => {
  const withThinking = makeJob({
    targetModel: "glm-5.3",
    requestedThinkingOptionId: "high",
    supplier: "tp2",
    triedSuppliers: ["tp2"],
    attempts: 2,
    followupCount: 1,
    updatedAt: SAMPLE_TS,
  });
  assert.equal(
    buildJobHint(withThinking, makeSnapshot()),
    "glm-5.3 (high) · tp2 · 01-05 08:30 · 重试 2 次 · 返工 1 轮",
  );

  // A single-attempt job without rework stays minimal: no retry/rework noise.
  const simple = makeJob({ targetModel: undefined, modelId: JSON.stringify(["tp1", "qwen4-max"]), updatedAt: SAMPLE_TS });
  assert.equal(buildJobHint(simple, makeSnapshot()), "qwen4-max · tp1 · 01-05 08:30");

  // Unparseable legacy modelId falls back to the snapshot's target model.
  const legacy = makeJob({ targetModel: undefined, modelId: "plain-model-id", updatedAt: SAMPLE_TS });
  assert.equal(buildJobHint(legacy, makeSnapshot()), "qwen4-max · tp1 · 01-05 08:30");

  // Historical records without a pinned thinking level show the model only.
  assert.ok(!buildJobHint(simple, makeSnapshot()).includes("("));

  // Supplier failover chain survives; long errors no longer inflate the one-line hint.
  const failed = makeJob({ triedSuppliers: ["tp1", "tp2"], supplier: "tp2", attempts: 3, lastError: "x".repeat(120), updatedAt: SAMPLE_TS });
  const failedHint = buildJobHint(failed, makeSnapshot());
  assert.ok(failedHint.includes("tp1 -> tp2"));
  assert.ok(failedHint.includes("重试 3 次"));
  assert.ok(!failedHint.includes("xxx"));
});

test("acceptsSnapshotModel only accepts the currently expected view model", () => {
  const glm = makeSnapshot({ targetModel: "glm-5.3" });
  assert.equal(acceptsSnapshotModel(glm, "glm-5.3"), true);
  assert.equal(acceptsSnapshotModel(glm, "qwen4-max"), false);
  // Settings not ready yet: no expectation, accept anything.
  assert.equal(acceptsSnapshotModel(glm, ""), true);
});

test("mergeSnapshot dedupes timestamps only within the same model", () => {
  const qwenNew = makeSnapshot({ targetModel: "qwen4-max", updatedAt: 5_000 });
  const qwenOld = makeSnapshot({ targetModel: "qwen4-max", updatedAt: 1_000 });
  const glmOld = makeSnapshot({ targetModel: "glm-5.3", updatedAt: 1_000 });
  const glmNew = makeSnapshot({ targetModel: "glm-5.3", updatedAt: 9_000 });

  assert.equal(mergeSnapshot(null, qwenNew), qwenNew);
  // Same model: an older push must not overwrite the newer cache.
  assert.equal(mergeSnapshot(qwenNew, qwenOld), qwenNew);
  assert.equal(mergeSnapshot(qwenOld, qwenNew), qwenNew);
  assert.equal(mergeSnapshot(qwenNew, makeSnapshot({ targetModel: "qwen4-max", updatedAt: 5_000 })).updatedAt, 5_000);
  // Cross-model switch: the new model's snapshot applies even with an older updatedAt.
  assert.equal(mergeSnapshot(qwenNew, glmOld), glmOld);
  assert.equal(mergeSnapshot(glmOld, glmNew), glmNew);
  assert.equal(mergeSnapshot(glmNew, qwenOld), qwenOld);
});

test("buildBreakerFilterOptions lists the default entry, catalog models and an unlisted fallback", () => {
  const availableModels = makeSnapshot().availableModels;
  const options = buildBreakerFilterOptions({ availableModels, inspectModel: "", targetModel: "qwen4-max" });
  assert.deepEqual(options, [
    { value: "", label: "默认目标模型（qwen4-max）" },
    { value: "qwen4-max", label: "qwen4-max（1 个供应商）" },
    { value: "glm-5.3", label: "glm-5.3（2 个供应商）" },
  ]);

  const withFallback = buildBreakerFilterOptions({ availableModels, inspectModel: "custom-x", targetModel: "qwen4-max" });
  assert.deepEqual(withFallback.at(-1), { value: "custom-x", label: "custom-x（未在当前模型目录中）" });

  // A listed inspectModel must not duplicate the fallback entry.
  const listed = buildBreakerFilterOptions({ availableModels, inspectModel: "glm-5.3", targetModel: "qwen4-max" });
  assert.equal(listed.length, 3);

  const emptyCatalog = buildBreakerFilterOptions({ availableModels: [], inspectModel: "", targetModel: "qwen4-max" });
  assert.deepEqual(emptyCatalog, [{ value: "", label: "默认目标模型（qwen4-max）" }]);
});

test("delegationModeHint gives the one-line boundary for each tier", () => {
  assert.equal(delegationModeHint("cost_first"), "仅问答或约15行内小改自理；读≥3文件/中等改造/跑测试交 DSH");
  assert.equal(delegationModeHint("balanced"), "约30~50行内或读1~4文件自理；多文件开发与测试交 DSH");
  assert.equal(delegationModeHint("heavy_only"), "仅大范围审计、独立模块开发与多路并行交 DSH 拆单");
});

test("model selection options and hints map the dynamic/locked boolean", () => {
  assert.deepEqual(MODEL_SELECTION_OPTIONS, [
    { value: "dynamic", label: "自动按任务选型（推荐）" },
    { value: "locked", label: "固定模型与推理强度" },
  ]);
  assert.equal(modelSelectionHint("dynamic"), "按任务复杂度自动选型：检索用快模型，编码用 qwen4-max (high)，难题用 xhigh");
  assert.equal(modelSelectionHint("locked"), "所有派发任务统一锁定下方指定的模型与推理档位");
});

test("buildModelSelectOptions appends the custom escape entry after catalog models", () => {
  const options = buildModelSelectOptions(makeSnapshot().availableModels);
  assert.equal(options.length, 3);
  assert.equal(options[0]!.value, "qwen4-max");
  assert.equal(options[0]!.label, "qwen4-max（1 个供应商 · 最高 xhigh）");
  assert.deepEqual(options.at(-1), { value: CUSTOM_MODEL_VALUE, label: "自定义模型名…" });
  // Empty catalog still offers the custom entry.
  assert.deepEqual(buildModelSelectOptions([]), [{ value: CUSTOM_MODEL_VALUE, label: "自定义模型名…" }]);
});

test("resolveModelSelectValue maps unlisted models and empty catalogs to __custom__", () => {
  const models = makeSnapshot().availableModels;
  assert.equal(resolveModelSelectValue("qwen4-max", models), "qwen4-max");
  assert.equal(resolveModelSelectValue("glm-5.3", models), "glm-5.3");
  assert.equal(resolveModelSelectValue("custom-x", models), CUSTOM_MODEL_VALUE);
  assert.equal(resolveModelSelectValue("qwen4-max", []), CUSTOM_MODEL_VALUE);
});

test("shouldShowCustomModelInput implements mutual exclusion rule B", () => {
  const availableModels = makeSnapshot().availableModels;
  // Listed model without an explicit custom request: input stays hidden.
  assert.equal(shouldShowCustomModelInput({ customRequested: false, targetModel: "qwen4-max", availableModels }), false);
  // Active __custom__ choice reveals the input even for a listed model.
  assert.equal(shouldShowCustomModelInput({ customRequested: true, targetModel: "qwen4-max", availableModels }), true);
  // Saved model missing from the catalog reveals the input automatically.
  assert.equal(shouldShowCustomModelInput({ customRequested: false, targetModel: "custom-x", availableModels }), true);
  // Empty or not-yet-loaded catalog reveals the input automatically.
  assert.equal(shouldShowCustomModelInput({ customRequested: false, targetModel: "qwen4-max", availableModels: [] }), true);
  assert.equal(shouldShowCustomModelInput({ customRequested: false, targetModel: "qwen4-max", availableModels: null }), true);
  assert.equal(shouldShowCustomModelInput({ customRequested: false, targetModel: "qwen4-max", availableModels: undefined }), true);
});

test("supplierStateBadge maps breaker states to compact pills", () => {
  assert.deepEqual(supplierStateBadge(supplierStatus("tp1", "m")), { label: "正常", tone: "success" });
  const base = supplierStatus("tp1", "m");
  assert.deepEqual(supplierStateBadge({ ...base, state: "open", tripKind: "quota" }), { label: "已熔断", tone: "danger" });
  assert.deepEqual(supplierStateBadge({ ...base, state: "open", tripKind: "rate_limit" }), { label: "限流中", tone: "warning" });
  assert.deepEqual(supplierStateBadge({ ...base, state: "open", tripKind: "supplier_unavailable" }), { label: "冷却中", tone: "warning" });
  assert.deepEqual(supplierStateBadge({ ...base, state: "half-open" }), { label: "待试探", tone: "warning" });
});

test("buildSupplierHint only carries information worth showing", () => {
  const base = supplierStatus("tp1", "m");
  // Fresh idle supplier: no hint line at all.
  assert.equal(buildSupplierHint(base), undefined);
  // Closed with a success record: just the last success time.
  assert.equal(buildSupplierHint({ ...base, lastSuccessAt: SAMPLE_TS }), "最近成功 01-05 08:30");
  // Closed but with trip history: the count is still informative.
  assert.equal(buildSupplierHint({ ...base, tripCount: 2 }), "累计熔断 2 次");
  // Open breaker: recovery estimate + trip count + error.
  const open: SupplierStatus = { ...base, state: "open", tripKind: "quota", resetAt: SAMPLE_TS, tripCount: 3, lastError: "额度耗尽" };
  assert.equal(buildSupplierHint(open), "预计 01-05 08:30 恢复 · 累计熔断 3 次 · 额度耗尽");
  // Half-open without a reset time: probe wording instead of a bogus timestamp.
  assert.equal(buildSupplierHint({ ...base, state: "half-open", tripCount: 1 }), "待试探恢复 · 累计熔断 1 次");
  assert.equal(
    buildSupplierHint({ ...base, state: "half-open", probeInFlightJobId: "job-9" }),
    "探测任务运行中",
  );
  // Long errors are truncated to keep the row compact.
  const noisy: SupplierStatus = { ...base, state: "open", resetAt: SAMPLE_TS, tripCount: 1, lastError: "x".repeat(200) };
  assert.ok(buildSupplierHint(noisy)!.endsWith("x".repeat(120)));
  // The repetitive model-name prefix is gone.
  assert.ok(!String(buildSupplierHint(open)).includes("模型名"));
});

test("jobStatusBadge maps every job status to a soft pill", () => {
  assert.deepEqual(jobStatusBadge(makeJob({ status: "completed" })), { label: "已完成", tone: "success" });
  assert.deepEqual(jobStatusBadge(makeJob({ status: "running" })), { label: "运行中", tone: "warning" });
  assert.deepEqual(jobStatusBadge(makeJob({ status: "failed" })), { label: "失败", tone: "danger" });
  assert.deepEqual(jobStatusBadge(makeJob({ status: "all_exhausted" })), { label: "全源耗尽", tone: "danger" });
  assert.deepEqual(jobStatusBadge(makeJob({ status: "canceled" })), { label: "已取消", tone: "muted" });
});

test("earliestSupplierResetAt picks the soonest open-breaker recovery", () => {
  const base = supplierStatus("tp1", "m");
  const snapshot = makeSnapshot({
    nextResetAt: 9_000_000,
    suppliers: [
      { ...base, supplier: "tp1", state: "open", resetAt: 5_000_000 },
      { ...base, supplier: "tp2", modelId: "m2", state: "open", resetAt: 3_000_000 },
      { ...base, supplier: "tp3", modelId: "m3", state: "half-open", resetAt: null },
      { ...base, supplier: "tp4", modelId: "m4" },
    ],
  });
  assert.equal(earliestSupplierResetAt(snapshot), 3_000_000);
  // No open breaker timestamps: fall back to the snapshot-wide reset.
  assert.equal(earliestSupplierResetAt(makeSnapshot({ nextResetAt: 7_000_000 })), 7_000_000);
});

test("buildSupplierSummary condenses supplier health into one line", () => {
  const closed = (name: string): SupplierStatus => ({ ...supplierStatus(name, "m"), modelId: name });
  const healthy = makeSnapshot({
    availableCount: 4,
    suppliers: [closed("tp1"), closed("tp2"), closed("tp3"), closed("tp4")],
  });
  assert.equal(
    buildSupplierSummary({ status: "ready", snapshot: healthy, matchesView: true, trippedCount: 0, disconnected: false }),
    "4/4 可用 · 每月 1 日 00:00 重置",
  );

  const tripped = makeSnapshot({
    availableCount: 2,
    nextResetAt: SAMPLE_TS + 86_400_000,
    suppliers: [
      closed("tp1"),
      closed("tp2"),
      { ...closed("tp3"), state: "open", tripKind: "quota", resetAt: SAMPLE_TS },
      { ...closed("tp4"), state: "half-open" },
    ],
  });
  assert.equal(
    buildSupplierSummary({ status: "ready", snapshot: tripped, matchesView: true, trippedCount: 2, disconnected: false }),
    "2/4 可用 · 2 个熔断 · 最早恢复 01-05 08:30",
  );
  assert.ok(
    buildSupplierSummary({ status: "ready", snapshot: tripped, matchesView: true, trippedCount: 2, disconnected: true })
      .endsWith(" · 实时推送已断开"),
  );

  // Loading, error and cross-model mismatch states stay short.
  assert.equal(
    buildSupplierSummary({ status: "loading", snapshot: null, matchesView: false, trippedCount: 0, disconnected: false }),
    "正在加载实时供应商状态…",
  );
  assert.equal(
    buildSupplierSummary({ status: "error", snapshot: null, matchesView: false, trippedCount: 0, disconnected: false }),
    "实时供应商状态读取失败，请点击重试",
  );
  assert.equal(
    buildSupplierSummary({ status: "ready", snapshot: healthy, matchesView: false, trippedCount: 0, disconnected: false }),
    "正在加载实时供应商状态…",
  );
});