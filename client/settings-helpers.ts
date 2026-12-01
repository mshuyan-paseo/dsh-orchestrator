import type { AvailableModel, JobSummary, Snapshot } from "../shared/contracts.ts";

/** Shared time formatting for supplier/job rows; kept pure so node tests can exercise it. */
export function formatTime(ts: number | null): string {
  if (!ts) return "未知";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "未知";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** Extracts the model name from a composite DSH model id like `["supplier","modelName"]`. */
export function modelNameFromModelId(modelId: string): string {
  try {
    const parsed: unknown = JSON.parse(modelId);
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[1] === "string") {
      return parsed[1].trim();
    }
  } catch {
    // Plain model ids are expected; there is nothing to parse.
  }
  return "";
}

/**
 * Display model for a recent job: the job's pinned targetModel wins, then a parseable composite
 * modelId, then the snapshot's target model. Older records without any of these fall back to the
 * raw modelId so the row still shows something meaningful.
 */
export function resolveJobDisplayModel(job: JobSummary, snapshot?: Snapshot | null): string {
  const pinned = job.targetModel?.trim();
  if (pinned) return pinned;
  const parsed = modelNameFromModelId(job.modelId);
  if (parsed) return parsed;
  const snapshotModel = snapshot?.targetModel?.trim();
  if (snapshotModel) return snapshotModel;
  return job.modelId?.trim() || "未知模型";
}

/** Recent-job hint: the actually used model (and pinned thinking level) leads, then supplier etc. */
export function buildJobHint(job: JobSummary, snapshot?: Snapshot | null): string {
  const model = resolveJobDisplayModel(job, snapshot);
  const thinking = job.requestedThinkingOptionId;
  const parts: string[] = [
    thinking ? `模型：${model}（${thinking}）` : `模型：${model}`,
    `供应商：${job.triedSuppliers.join(" -> ") || job.supplier}`,
    `尝试 ${job.attempts} 次`,
  ];
  if ((job.followupCount ?? 0) > 0) parts.push(`返工 ${job.followupCount} 轮`);
  parts.push(formatTime(job.updatedAt));
  if (job.lastError) parts.push(job.lastError.slice(0, 80));
  return parts.join(" · ");
}

/**
 * Race guard for the per-model breaker viewer: a snapshot only applies when it describes the model
 * the user currently expects to see. An empty expectation (settings not ready yet) accepts anything.
 */
export function acceptsSnapshotModel(next: Snapshot, expectedViewModel: string): boolean {
  return !expectedViewModel || next.targetModel === expectedViewModel;
}

/**
 * Timestamp de-duplication applies only within the same viewed model. After switching the inspected
 * model, a fresh snapshot with an older updatedAt must still replace the previous model's cache.
 */
export function mergeSnapshot(prev: Snapshot | null, next: Snapshot): Snapshot {
  if (prev && prev.targetModel === next.targetModel && next.updatedAt < prev.updatedAt) return prev;
  return next;
}

export interface BreakerFilterOption {
  value: string;
  label: string;
}

/** Options for the breaker viewer's model filter: default entry first, catalog models, plus a fallback. */
export function buildBreakerFilterOptions(params: {
  availableModels: readonly AvailableModel[];
  inspectModel: string;
  targetModel: string;
}): BreakerFilterOption[] {
  const options: BreakerFilterOption[] = [
    { value: "", label: `默认目标模型（${params.targetModel}）` },
  ];
  for (const model of params.availableModels) {
    options.push({ value: model.modelName, label: `${model.modelName}（${model.suppliers.length} 个供应商）` });
  }
  // Keep an escape hatch so a selected model missing from the catalog still renders as selected.
  if (params.inspectModel && !params.availableModels.some((model) => model.modelName === params.inspectModel)) {
    options.push({ value: params.inspectModel, label: `${params.inspectModel}（未在当前模型目录中）` });
  }
  return options;
}
