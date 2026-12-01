import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptsSnapshotModel,
  buildBreakerFilterOptions,
  buildJobHint,
  formatTime,
  mergeSnapshot,
  modelNameFromModelId,
  resolveJobDisplayModel,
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
    ],
    suppliers: [supplierStatus("tp1", DEFAULT_SETTINGS.targetModel)],
    recentJobs: [],
    discoveryError: null,
    ...overrides,
  };
}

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

test("buildJobHint leads with the actual model and thinking level", () => {
  const withThinking = makeJob({
    targetModel: "glm-5.3",
    requestedThinkingOptionId: "high",
    supplier: "tp2",
    triedSuppliers: ["tp2"],
    attempts: 2,
    followupCount: 1,
  });
  const hint = buildJobHint(withThinking, makeSnapshot());
  assert.ok(hint.startsWith("模型：glm-5.3（high） · 供应商：tp2 · 尝试 2 次 · 返工 1 轮 · "));
  assert.ok(hint.includes(formatTime(withThinking.updatedAt)));

  // Historical records without a pinned thinking level show the model only.
  const legacy = makeJob({ targetModel: undefined, modelId: JSON.stringify(["tp1", "qwen4-max"]) });
  const legacyHint = buildJobHint(legacy, makeSnapshot());
  assert.ok(legacyHint.startsWith("模型：qwen4-max · 供应商：tp1 · 尝试 1 次 · "));
  assert.ok(!legacyHint.startsWith("模型：qwen4-max（"));

  // Supplier failover chain and truncated errors stay after the model prefix.
  const failed = makeJob({ triedSuppliers: ["tp1", "tp2"], supplier: "tp2", lastError: "x".repeat(120) });
  const failedHint = buildJobHint(failed, makeSnapshot());
  assert.ok(failedHint.includes("供应商：tp1 -> tp2"));
  assert.ok(failedHint.endsWith("x".repeat(80)));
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
  const availableModels = [
    { modelName: "qwen4-max", suppliers: ["tp1"], thinkingOptionIds: ["high"], highestThinkingOptionId: "high" },
    { modelName: "glm-5.3", suppliers: ["tp2", "tp3"], thinkingOptionIds: ["max"], highestThinkingOptionId: "max" },
  ];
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
