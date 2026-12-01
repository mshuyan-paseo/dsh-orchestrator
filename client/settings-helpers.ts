import type { AvailableModel, JobSummary, Snapshot, SupplierStatus } from "../shared/contracts.ts";
import { QUOTA_RESET_POLICY } from "../shared/reset-policy.ts";
import type { DelegationMode } from "../shared/settings.ts";

/**
 * Shared time formatting for supplier/job rows; kept pure so node tests can exercise it.
 * Deterministic local-time `MM-DD HH:MM` (no ICU locale drift between runtimes).
 */
export function formatTime(ts: number | null): string {
  if (!ts) return "未知";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "未知";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

/**
 * Compact one-line recent-job hint: `model (thinking) · supplier chain · MM-DD HH:MM`.
 * Retry and rework counters only appear when they actually happened, so healthy jobs stay short.
 */
export function buildJobHint(job: JobSummary, snapshot?: Snapshot | null): string {
  const model = resolveJobDisplayModel(job, snapshot);
  const thinking = job.requestedThinkingOptionId;
  const parts: string[] = [thinking ? `${model} (${thinking})` : model];
  parts.push(job.triedSuppliers.join(" -> ") || job.supplier);
  parts.push(formatTime(job.updatedAt));
  if (job.attempts > 1) parts.push(`重试 ${job.attempts} 次`);
  if ((job.followupCount ?? 0) > 0) parts.push(`返工 ${job.followupCount} 轮`);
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

/* ------------------------------ delegation mode ------------------------------ */

/** One-line boundary description for each delegation tier; no long parentheticals. */
export function delegationModeHint(mode: DelegationMode): string {
  switch (mode) {
    case "cost_first":
      return "仅问答或约15行内小改自理；读≥3文件/中等改造/跑测试交 DSH";
    case "balanced":
      return "约30~50行内或读1~4文件自理；多文件开发与测试交 DSH";
    case "heavy_only":
      return "仅大范围审计、独立模块开发与多路并行交 DSH 拆单";
  }
}

/* --------------------------- model selection mode --------------------------- */

/** UI-facing selection mode; maps 1:1 onto the persisted `allowDynamicModelSelection` boolean. */
export type ModelSelectionMode = "dynamic" | "locked";

export const MODEL_SELECTION_OPTIONS: readonly { value: ModelSelectionMode; label: string }[] = [
  { value: "dynamic", label: "自动按任务选型（推荐）" },
  { value: "locked", label: "固定模型与推理强度" },
];

export function modelSelectionHint(mode: ModelSelectionMode): string {
  return mode === "dynamic"
    ? "按任务复杂度自动选型：检索用快模型，编码用 qwen4-max (high)，难题用 xhigh"
    : "所有派发任务统一锁定下方指定的模型与推理档位";
}

/** Sentinel select value that reveals the custom-model input instead of picking a catalog entry. */
export const CUSTOM_MODEL_VALUE = "__custom__";

/** Catalog entries plus the trailing custom-model escape hatch. */
export function buildModelSelectOptions(availableModels: readonly AvailableModel[]): { value: string; label: string }[] {
  const options = availableModels.map((model) => ({
    value: model.modelName,
    label: `${model.modelName}（${model.suppliers.length} 个供应商 · 最高 ${model.highestThinkingOptionId}）`,
  }));
  options.push({ value: CUSTOM_MODEL_VALUE, label: "自定义模型名…" });
  return options;
}

/** A saved model outside the catalog (or an empty/unloaded catalog) selects the custom entry. */
export function resolveModelSelectValue(targetModel: string, availableModels: readonly AvailableModel[]): string {
  return availableModels.some((model) => model.modelName === targetModel) ? targetModel : CUSTOM_MODEL_VALUE;
}

/**
 * Mutual exclusion rule B: the custom-model input + save button render only when the user actively
 * picked `__custom__`, the saved model is missing from the catalog, or the catalog is empty/unloaded.
 * Selecting a catalog model again hides them immediately.
 */
export function shouldShowCustomModelInput(params: {
  customRequested: boolean;
  targetModel: string;
  availableModels: readonly AvailableModel[] | null | undefined;
}): boolean {
  if (params.customRequested) return true;
  const models = params.availableModels ?? [];
  if (models.length === 0) return true;
  return !models.some((model) => model.modelName === params.targetModel);
}

/* --------------------------------- status pills --------------------------------- */

export type BadgeTone = "success" | "warning" | "danger" | "muted";

/** Compact supplier badge: one short state word, colored by tone on a soft pill background. */
export function supplierStateBadge(item: SupplierStatus): { label: string; tone: BadgeTone } {
  if (item.state === "open") {
    if (item.tripKind === "rate_limit") return { label: "限流中", tone: "warning" };
    if (item.tripKind === "supplier_unavailable") return { label: "冷却中", tone: "warning" };
    return { label: "已熔断", tone: "danger" };
  }
  if (item.state === "half-open") return { label: "待试探", tone: "warning" };
  return { label: "正常", tone: "success" };
}

/**
 * Supplier hint without the repetitive `模型名：xxx` prefix: only information worth showing.
 * Fresh idle suppliers get `undefined` so the row renders without a hint line at all.
 */
export function buildSupplierHint(item: SupplierStatus): string | undefined {
  if (item.state === "closed") {
    if (item.lastSuccessAt) return `最近成功 ${formatTime(item.lastSuccessAt)}`;
    if (item.tripCount > 0) return `累计熔断 ${item.tripCount} 次`;
    return undefined;
  }
  const parts: string[] = [];
  if (item.state === "half-open") {
    parts.push(item.probeInFlightJobId ? "探测任务运行中" : "待试探恢复");
  } else if (item.resetAt) {
    parts.push(`预计 ${formatTime(item.resetAt)} 恢复`);
  }
  if (item.tripCount > 0) parts.push(`累计熔断 ${item.tripCount} 次`);
  if (item.lastError) parts.push(item.lastError.slice(0, 120));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Soft status pill for a recent job row. */
export function jobStatusBadge(job: JobSummary): { label: string; tone: BadgeTone } {
  switch (job.status) {
    case "completed":
      return { label: "已完成", tone: "success" };
    case "running":
      return { label: "运行中", tone: "warning" };
    case "all_exhausted":
      return { label: "全源耗尽", tone: "danger" };
    case "canceled":
      return { label: "已取消", tone: "muted" };
    case "failed":
    default:
      return { label: "失败", tone: "danger" };
  }
}

/* ------------------------------- supplier summary ------------------------------- */

/** Earliest automatic recovery among open breakers; falls back to the snapshot-wide reset time. */
export function earliestSupplierResetAt(snapshot: Snapshot): number {
  let earliest = snapshot.nextResetAt;
  for (const item of snapshot.suppliers) {
    if (item.state === "open" && item.resetAt !== null && item.resetAt < earliest) {
      earliest = item.resetAt;
    }
  }
  return earliest;
}

/** One-line section summary: `4/4 可用 · 每月 1 日 00:00 重置` or the tripped variant. */
export function buildSupplierSummary(params: {
  status: "loading" | "ready" | "error";
  snapshot: Snapshot | null;
  matchesView: boolean;
  trippedCount: number;
  disconnected: boolean;
}): string {
  const { status, snapshot, matchesView, trippedCount, disconnected } = params;
  let summary: string;
  if (status === "error") {
    summary = "实时供应商状态读取失败，请点击重试";
  } else if (status !== "ready" || !snapshot || !matchesView) {
    summary = "正在加载实时供应商状态…";
  } else {
    const parts = [`${snapshot.availableCount}/${snapshot.suppliers.length} 可用`];
    if (trippedCount > 0) {
      parts.push(`${trippedCount} 个熔断`);
      parts.push(`最早恢复 ${formatTime(earliestSupplierResetAt(snapshot))}`);
    } else {
      parts.push(QUOTA_RESET_POLICY.shortLabel);
    }
    summary = parts.join(" · ");
  }
  return disconnected ? `${summary} · 实时推送已断开` : summary;
}