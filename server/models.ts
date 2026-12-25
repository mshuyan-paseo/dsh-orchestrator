import { resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { AvailableModel } from "../shared/contracts.ts";
import { DEFAULT_TARGET_MODEL, LEGACY_MANUAL_DEFAULT_MODEL, MODEL_THINKING_ORDER } from "../shared/settings.ts";
import { compareDeepSeekModelNames, isDeepSeekModelName, isQwenMaxModelName } from "../shared/suppliers.ts";
import { redactAbsolutePaths as redactPathSegmentsOnly, sanitizeLogText } from "./log-sanitize.ts";
import { sanitizeDisplayText } from "./rpc-boundary.ts";

/**
 * 240-DO-r116 F-02: catalog error display funnel. Keeps the historical path-masking call shape
 * for existing wiring checks while delegating to the shared mode=all private-text redaction
 * (credentials sk-/Bearer/URL userinfo, email, absolute paths) used by every error exit.
 */
const redactAbsolutePaths = (text: string): string => sanitizeDisplayText(redactPathSegmentsOnly(text));

export interface RawProviderModel {
  id: string;
  label?: string | null;
  description?: string | null;
  isDefault?: boolean;
  metadata?: Record<string, unknown> | null;
  thinkingOptions?: readonly { id: string; label?: string | null }[];
  defaultThinkingOptionId?: string | null;
  /**
   * 派单 143-A DSH06：显式能力声明。仅当真实供应商目录明确知道该模型不提供可选推理档位
   * （管理供应商 `reasoningEfforts: false`）时为 false；缺省表示能力未知（外部宿主目录可能
   * 只是未广告 thinkingOptions），不得与“声明的空档位”混为一谈。
   */
  thinkingSupported?: boolean;
}

export const DSH_PROVIDER_ID = "dsh";
export const MANAGED_DSH_PROVIDER_ID = "dsh-managed";

export function isDshProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  return [DSH_PROVIDER_ID, MANAGED_DSH_PROVIDER_ID].some((id) => provider === id || provider.startsWith(`${id}/`));
}

export interface DshModelCandidate {
  modelId: string;
  supplier: string;
  modelName: string;
  label: string;
  thinkingOptionIds: string[];
  defaultThinkingOptionId?: string | null;
  /** false = 明确声明不支持推理（无档位）；缺省/true = 支持或能力未知。 */
  thinkingSupported?: boolean;
}

/** Resolves the highest official reasoning level a model advertises, from max down to off. */
export function resolveHighestThinkingOption(
  candidate?: Pick<DshModelCandidate, "thinkingOptionIds" | "defaultThinkingOptionId">,
): string {
  const supported = candidate?.thinkingOptionIds;
  if (supported?.length) {
    for (let index = MODEL_THINKING_ORDER.length - 1; index >= 0; index -= 1) {
      const level = MODEL_THINKING_ORDER[index]!;
      if (supported.includes(level)) return level;
    }
    const lastKnownId = [...supported].reverse().find((id) => typeof id === "string" && id.trim().length > 0);
    if (lastKnownId) return lastKnownId;
  }
  return candidate?.defaultThinkingOptionId?.trim() || "max";
}

/**
 * Resolves a configured thinking level to a concrete level the selected model supports.
 * `auto` always maps to the highest official level; an unsupported explicit level safely falls
 * back to that same highest level instead of being sent to a provider that cannot honor it.
 */
export function resolveThinkingOptionForCandidate(
  requested: string,
  candidate?: Pick<DshModelCandidate, "supplier" | "modelName" | "thinkingOptionIds" | "defaultThinkingOptionId">,
): string {
  if (!requested || requested === "auto") return resolveHighestThinkingOption(candidate);
  const supported = candidate?.thinkingOptionIds;
  if (supported?.length) {
    if (supported.includes(requested)) return requested;
    const fallback = resolveHighestThinkingOption(candidate);
    console.warn(
      `[dsh-orchestrator] Model ${candidate!.supplier}/${candidate!.modelName} does not list thinkingOptionId="${requested}", falling back to "${fallback}".`,
    );
    return fallback;
  }
  // "auto"/empty already returned above; an explicit level on a model without advertised ids is kept.
  return requested;
}

export interface SchedulingModelResolution {
  /** The single DeepSeek model name chosen from the live catalog, or null when none is available. */
  modelName: string | null;
  /** Raw preferred value from settings (trimmed; may be empty or an unavailable/non-DeepSeek name). */
  requested: string;
  /** All DeepSeek model names present in the live catalog, newest first (diagnostics / UI). */
  availableDeepSeekModels: string[];
  /** 派单 166（R65）：family=qwen-max 时实时目录中的千问 max 型号，按同一比较器最新在前。 */
  availableQwenMaxModels?: string[];
  /**
   * 派单 143-A DSH02：当调用方为既有 DeepSeek 任务钉定 currentModel 且该型号在实时目录中
   * 精确/大小写不敏感命中时，记录规范化后的钉定名；命中失败时 modelName 为 null 且
   * pinnedUnavailable=true，调用方必须明确失败而不是回落到目录里其他 DeepSeek。
   */
  pinnedModel?: string | null;
  pinnedUnavailable?: boolean;
}

/**
 * 派单 141 的唯一“调度模型”解析函数：调度只能使用实时目录中的 DeepSeek 系列。
 * 1. 设置中指定了 DeepSeek 且该模型当前可用（精确名优先、大小写不敏感兜底）→ 使用它；
 * 2. 否则从实时目录全部 DeepSeek 模型中按确定规则取最新（见 compareDeepSeekModelNames）；
 * 3. 目录没有任何 DeepSeek → modelName = null，调用方必须返回 no_models / all_exhausted，
 *    绝不回退到 qwen/glm 等其他模型。
 * 这里只决定“用哪个 DeepSeek 模型名”；同一模型下按供应商优先级、熔断、半开探测与切源
 * 仍复用现有 filterMatchingCandidates + StateStore 选源规则。
 */
export function resolveSchedulingModel(
  rawModels: readonly RawProviderModel[],
  options?: { preferred?: string | null },
): SchedulingModelResolution {
  const requested = typeof options?.preferred === "string" ? options.preferred.trim() : "";
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawModels ?? []) {
    if (!raw || typeof raw.id !== "string") continue;
    const { modelName } = parseDshModelEntry(raw);
    if (!modelName || seen.has(modelName) || !isDeepSeekModelName(modelName)) continue;
    seen.add(modelName);
    names.push(modelName);
  }
  names.sort(compareDeepSeekModelNames);
  if (names.length === 0) return { modelName: null, requested, availableDeepSeekModels: [] };
  if (requested && isDeepSeekModelName(requested)) {
    const exact = names.find((name) => name === requested);
    if (exact) return { modelName: exact, requested, availableDeepSeekModels: names };
    const folded = names.find((name) => name.toLowerCase() === requested.toLowerCase());
    if (folded) return { modelName: folded, requested, availableDeepSeekModels: names };
  }
  return { modelName: names[0]!, requested, availableDeepSeekModels: names };
}

export interface EscalationModelResolution {
  /** 实时目录中最新的 qwen<版本>-max 型号；目录没有任何千问 max 时为 null。 */
  modelName: string | null;
  /** 目录中全部千问 max 型号，按与 DeepSeek 相同的自然版本比较器降序（更新者优先）。 */
  availableQwenMaxModels: string[];
}

/**
 * 派单 166（R65）难题升级目标解析：只从实时目录识别千问 max（`isQwenMaxModelName`），
 * 多个版本复用与 DeepSeek 完全相同的 `compareDeepSeekModelNames` 自然版本比较器取最新，
 * 结果确定且与目录顺序无关，不写死带日期的版本名，也绝不把 qwen-plus / glm / DeepSeek 当作升级目标。
 */
export function resolveEscalationModel(rawModels: readonly RawProviderModel[]): EscalationModelResolution {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawModels ?? []) {
    if (!raw || typeof raw.id !== "string") continue;
    const { modelName } = parseDshModelEntry(raw);
    if (!modelName || seen.has(modelName) || !isQwenMaxModelName(modelName)) continue;
    seen.add(modelName);
    names.push(modelName);
  }
  names.sort(compareDeepSeekModelNames);
  return { modelName: names[0] ?? null, availableQwenMaxModels: names };
}

/**
 * 调度专用推理等级解析（派单 141 §3.1.6）。与旧的手动/托管会话解析器
 * `resolveThinkingOptionForCandidate` 分离，确保手动会话“auto=最高档”的旧行为不变：
 * - 省略 / 空 / auto → 目标 high；
 * - 目标档位由模型实际声明 → 直接使用；
 * - 未声明 → 在已声明且属于官方顺序的档位中取与目标距离最近的一档，等距时取更高档
 *   （例如仅 low/high/max 的 DeepSeek：medium→high、xhigh→max、off/minimal→low）；
 * - 明确声明不支持推理（`thinkingSupported === false`，对应真实 store 的
 *   `reasoningEfforts: false`）→ 返回 null，表示推理未启用；不得伪造 `high`/任何名义档位；
 * - 能力未知（未带声明）且没有任何可识别档位时：优先其声明的默认档，否则保留规范化后的请求档
 *   （保持 R51 对外部宿主持有未知空档位目录的旧语义）。
 */
export function resolveSchedulingThinkingOption(
  requested: string | null | undefined,
  candidate?: Pick<DshModelCandidate, "modelName" | "thinkingOptionIds" | "defaultThinkingOptionId" | "thinkingSupported">,
): string | null {
  if (candidate?.thinkingSupported === false) return null;
  const trimmed = typeof requested === "string" ? requested.trim() : "";
  const target = !trimmed || trimmed === "auto" ? "high" : trimmed;
  const supported = Array.isArray(candidate?.thinkingOptionIds)
    ? [...new Set(candidate.thinkingOptionIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))]
    : [];
  const declaredDefault = candidate?.defaultThinkingOptionId?.trim() || "";
  if (supported.length === 0) {
    return declaredDefault || target;
  }
  if (supported.includes(target)) return target;
  const targetRank = (MODEL_THINKING_ORDER as readonly string[]).indexOf(target);
  const effectiveTargetRank = targetRank === -1 ? (MODEL_THINKING_ORDER as readonly string[]).indexOf("high") : targetRank;
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestRank = -1;
  for (const id of supported) {
    const rank = (MODEL_THINKING_ORDER as readonly string[]).indexOf(id);
    if (rank === -1) continue;
    const distance = Math.abs(rank - effectiveTargetRank);
    // 等距时取更高档（rank 更大），偏保守地保留推理深度。
    if (distance < bestDistance || (distance === bestDistance && rank > bestRank)) {
      best = id;
      bestDistance = distance;
      bestRank = rank;
    }
  }
  if (best !== null) return best;
  if (declaredDefault && supported.includes(declaredDefault)) return declaredDefault;
  return resolveHighestThinkingOption({
    thinkingOptionIds: supported,
    ...(candidate?.defaultThinkingOptionId !== undefined ? { defaultThinkingOptionId: candidate.defaultThinkingOptionId } : {}),
  });
}

/** Groups every catalog model by model name, merging suppliers and thinking levels in stable order. */
export function summarizeAvailableModels(rawModels: readonly RawProviderModel[]): AvailableModel[] {
  interface ModelGroup {
    suppliers: string[];
    supplierSeen: Set<string>;
    thinkingOptionIds: string[];
    thinkingSeen: Set<string>;
    defaultThinkingOptionId: string | null;
  }
  const groups = new Map<string, ModelGroup>();
  const modelOrder: string[] = [];
  for (const raw of rawModels) {
    if (!raw || typeof raw.id !== "string") continue;
    const candidate = parseDshModelEntry(raw);
    let group = groups.get(candidate.modelName);
    if (!group) {
      group = { suppliers: [], supplierSeen: new Set(), thinkingOptionIds: [], thinkingSeen: new Set(), defaultThinkingOptionId: null };
      groups.set(candidate.modelName, group);
      modelOrder.push(candidate.modelName);
    }
    if (candidate.supplier && !group.supplierSeen.has(candidate.supplier)) {
      group.supplierSeen.add(candidate.supplier);
      group.suppliers.push(candidate.supplier);
    }
    for (const optionId of candidate.thinkingOptionIds) {
      const clean = optionId.trim();
      if (!clean || group.thinkingSeen.has(clean)) continue;
      group.thinkingSeen.add(clean);
      group.thinkingOptionIds.push(clean);
    }
    const declaredDefault = candidate.defaultThinkingOptionId?.trim();
    if (!group.defaultThinkingOptionId && declaredDefault) group.defaultThinkingOptionId = declaredDefault;
  }

  return modelOrder.map((modelName) => {
    const group = groups.get(modelName)!;
    const firstSeen = new Map(group.thinkingOptionIds.map((id, index) => [id, index]));
    const thinkingOptionIds = [...group.thinkingOptionIds].sort((a, b) => {
      const rankA = (MODEL_THINKING_ORDER as readonly string[]).indexOf(a);
      const rankB = (MODEL_THINKING_ORDER as readonly string[]).indexOf(b);
      if (rankA === -1 && rankB === -1) return (firstSeen.get(a) ?? 0) - (firstSeen.get(b) ?? 0);
      if (rankA === -1) return 1;
      if (rankB === -1) return -1;
      return rankA - rankB;
    });
    return {
      modelName,
      suppliers: [...group.suppliers],
      thinkingOptionIds,
      highestThinkingOptionId: resolveHighestThinkingOption({
        thinkingOptionIds,
        defaultThinkingOptionId: group.defaultThinkingOptionId,
      }),
    };
  });
}

export function parseDshModelEntry(entry: RawProviderModel): DshModelCandidate {
  const modelId = entry.id;
  let supplier = "";
  let modelName = "";
  try {
    const parsed: unknown = JSON.parse(modelId);
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      supplier = parsed[0].trim();
      modelName = parsed[1].trim();
    }
  } catch {
    // Plain model ids are expected; metadata or the label supplies the supplier.
  }
  if (!supplier) {
    const group = entry.metadata?.group;
    supplier = typeof group === "string" && group.trim() ? group.trim() : "default";
  }
  if (!modelName) modelName = (typeof entry.label === "string" && entry.label.trim()) || modelId;
  const thinkingOptionIds = Array.isArray(entry.thinkingOptions)
    ? entry.thinkingOptions.map((option) => option.id).filter((id): id is string => typeof id === "string")
    : [];
  return {
    modelId,
    supplier,
    modelName,
    label: (typeof entry.label === "string" && entry.label.trim()) || modelName,
    thinkingOptionIds,
    thinkingSupported: entry.thinkingSupported !== false,
    ...(entry.defaultThinkingOptionId !== undefined ? { defaultThinkingOptionId: entry.defaultThinkingOptionId } : {}),
  };
}

export function parseSupplierPriority(csv: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const part of csv.split(/[\s,，]+/)) {
    const clean = part.trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    ordered.push(clean);
  }
  return ordered;
}

/**
 * Backward-compatible name for the automatic scheduling target. It now delegates to the single
 * DeepSeek-only resolver: preferred is honored only when it is an available DeepSeek model, and
 * when no DeepSeek exists the stable family sentinel (never another vendor's model) is returned.
 */
export function resolveDefaultTargetModel(rawModels: readonly RawProviderModel[], preferredDefaultModel?: string): string {
  const resolved = resolveSchedulingModel(rawModels, { preferred: preferredDefaultModel });
  return resolved.modelName ?? DEFAULT_TARGET_MODEL;
}

/**
 * 手动新建 DSH 会话沿用的历史默认解析（派单 141 明确手动行为不变）：旧
 * `routingRoles.defaultModel` 优先，其次 `qwen4-max`，其次目录标记的默认项，最后第一个模型。
 * 调度路径绝不调用本函数。
 */
export function resolveManualDefaultModel(rawModels: readonly RawProviderModel[], preferredDefaultModel?: string): string {
  const candidates: DshModelCandidate[] = [];
  for (const raw of rawModels) {
    if (!raw || typeof raw.id !== "string") continue;
    candidates.push(parseDshModelEntry(raw));
  }
  const preferred = preferredDefaultModel?.trim() || "";
  if (preferred) {
    const exactPreferred = candidates.find((c) => c.modelName === preferred);
    if (exactPreferred) return exactPreferred.modelName;
    const preferredLower = preferred.toLowerCase();
    const foldedPreferred = candidates.find((c) => c.modelName.toLowerCase() === preferredLower);
    if (foldedPreferred) return foldedPreferred.modelName;
  }
  const exact = candidates.find((c) => c.modelName === LEGACY_MANUAL_DEFAULT_MODEL);
  if (exact) return exact.modelName;
  const targetLower = LEGACY_MANUAL_DEFAULT_MODEL.toLowerCase();
  const folded = candidates.find((c) => c.modelName.toLowerCase() === targetLower);
  if (folded) return folded.modelName;
  const flaggedDefault = rawModels.find((raw) => raw && typeof raw.id === "string" && raw.isDefault === true);
  if (flaggedDefault) return parseDshModelEntry(flaggedDefault).modelName;
  if (candidates.length > 0) return candidates[0]!.modelName;
  return preferred || LEGACY_MANUAL_DEFAULT_MODEL;
}

/** Exact trimmed match first; only a miss falls back to case-insensitive matching. */
export function filterMatchingCandidates(rawModels: readonly RawProviderModel[], targetModel: string, supplierPriorityCsv = ""): DshModelCandidate[] {
  const target = targetModel.trim();
  if (!target) return [];
  const targetLower = target.toLowerCase();
  const exact: DshModelCandidate[] = [];
  const folded: DshModelCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of rawModels) {
    if (!raw || typeof raw.id !== "string" || seen.has(raw.id)) continue;
    const candidate = parseDshModelEntry(raw);
    if (candidate.modelName === target) exact.push(candidate);
    else if (candidate.modelName.toLowerCase() === targetLower) folded.push(candidate);
    else continue;
    seen.add(raw.id);
  }
  const matched = exact.length > 0 ? exact : folded;
  const priority = parseSupplierPriority(supplierPriorityCsv);
  if (!priority.length) return matched;
  const rank = new Map<string, number>();
  priority.forEach((supplier, index) => {
    const key = supplier.toLowerCase();
    if (!rank.has(key)) rank.set(key, index);
  });
  return matched
    .map((candidate, originalIndex) => ({ candidate, originalIndex, rank: rank.get(candidate.supplier.toLowerCase()) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.originalIndex - b.originalIndex))
    .map((entry) => entry.candidate);
}

export interface CatalogFetchResult {
  models: RawProviderModel[];
  providerId: string;
  error: string | null;
}

export interface CatalogFetchOptions {
  cwd?: string;
  forceRefresh?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface CatalogBucket {
  cached: RawProviderModel[];
  providerId: string;
  fetchedAt: number;
  lastError: string | null;
  inFlight: Promise<CatalogFetchResult> | null;
  inFlightForce: boolean;
  lastAccessedAt: number;
}

const DEFAULT_BUCKET_KEY = "__default__";
const MAX_BUCKETS = 32;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_FORCE_REFRESH_TIMEOUT_MS = 25_000;

function bucketKey(cwd?: string): string {
  const trimmed = typeof cwd === "string" ? cwd.trim() : "";
  if (!trimmed) return DEFAULT_BUCKET_KEY;
  const resolved = resolve(trimmed);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const abortError = (): Error => Object.assign(new Error("模型目录查询已中止"), { name: "AbortError", code: "ABORT_ERR" });
const timeoutError = (timeoutMs: number): Error => Object.assign(new Error(`模型目录查询超时（${timeoutMs}ms）`), { name: "TimeoutError", code: "ETIMEDOUT" });

/** Races only this caller's wait; the shared in-flight fetch keeps running untouched. */
async function waitForCaller<T>(promise: Promise<T>, signal?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  if (signal?.aborted) throw abortError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const racers: Promise<T>[] = [promise];
    if (timeoutMs > 0) racers.push(new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs); }));
    if (signal) racers.push(new Promise<T>((_resolve, reject) => { onAbort = () => reject(abortError()); signal.addEventListener("abort", onAbort, { once: true }); }));
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Per-cwd catalog with last-known-good protection. A successful empty page never erases a
 * non-empty cache, and every caller waits on the shared fetch with its own timeout/abort budget.
 */
export interface ModelCatalogCacheOptions {
  providerId?: string;
  fallbackProviderId?: string | null;
  localCatalogProvider?: () => { models: RawProviderModel[]; defaultModel?: string } | null;
  /** Called after a successful non-empty remote/daemon catalog refresh. */
  onCatalogRefreshed?: (models: readonly RawProviderModel[]) => void;
  /** Upper bound on a shared in-flight fetch; a hung listModels can never poison the bucket forever. */
  inFlightTimeoutMs?: number;
}

const DEFAULT_IN_FLIGHT_TIMEOUT_MS = 60_000;

export class ModelCatalogCache {
  readonly #ttlMs: number;
  readonly #providerId: string;
  readonly #fallbackProviderId: string | null;
  readonly #localCatalogProvider?: () => { models: RawProviderModel[]; defaultModel?: string } | null;
  readonly #onCatalogRefreshed?: (models: readonly RawProviderModel[]) => void;
  readonly #inFlightTimeoutMs: number;
  readonly #buckets = new Map<string, CatalogBucket>();
  #accessSeq = 0;
  /** B1-3: consecutive synchronous throws of the refresh callback; throttles its log. */
  #catalogCallbackFailures = 0;

  constructor(ttlMs = 30_000, options?: ModelCatalogCacheOptions) {
    this.#ttlMs = ttlMs;
    this.#providerId = options?.providerId ?? MANAGED_DSH_PROVIDER_ID;
    this.#fallbackProviderId = options?.fallbackProviderId !== undefined
      ? options.fallbackProviderId
      : this.#providerId === MANAGED_DSH_PROVIDER_ID ? DSH_PROVIDER_ID : null;
    this.#localCatalogProvider = options?.localCatalogProvider;
    this.#onCatalogRefreshed = options?.onCatalogRefreshed;
    this.#inFlightTimeoutMs = options?.inFlightTimeoutMs ?? DEFAULT_IN_FLIGHT_TIMEOUT_MS;
  }

  invalidate(): void {
    this.#buckets.clear();
  }

  #trimIdleBuckets(protectedKey?: string): void {
    while (this.#buckets.size > MAX_BUCKETS) {
      let evictKey: string | null = null;
      let oldest = Number.POSITIVE_INFINITY;
      for (const protectDefault of [true, false]) {
        for (const [key, bucket] of this.#buckets) {
          if (key === protectedKey || bucket.inFlight !== null || (protectDefault && key === DEFAULT_BUCKET_KEY)) continue;
          if (bucket.lastAccessedAt < oldest) {
            oldest = bucket.lastAccessedAt;
            evictKey = key;
          }
        }
        if (evictKey) break;
      }
      if (!evictKey) break;
      this.#buckets.delete(evictKey);
    }
  }

  #bucket(cwd?: string): CatalogBucket {
    const key = bucketKey(cwd);
    const existing = this.#buckets.get(key);
    if (existing) {
      existing.lastAccessedAt = ++this.#accessSeq;
      return existing;
    }
    const created: CatalogBucket = { cached: [], providerId: this.#providerId, fetchedAt: 0, lastError: null, inFlight: null, inFlightForce: false, lastAccessedAt: ++this.#accessSeq };
    this.#buckets.set(key, created);
    this.#trimIdleBuckets(key);
    return created;
  }

  peek(cwd?: string): { models: RawProviderModel[]; providerId: string; fetchedAt: number; error: string | null } {
    const bucket = this.#buckets.get(bucketKey(cwd));
    if (!bucket) return { models: [], providerId: this.#providerId, fetchedAt: 0, error: null };
    return { models: [...bucket.cached], providerId: bucket.providerId, fetchedAt: bucket.fetchedAt, error: bucket.lastError };
  }

  async getModels(paseo: PaseoApi, options?: CatalogFetchOptions): Promise<CatalogFetchResult> {
    const localSnapshot = this.#localCatalogProvider?.() ?? null;
    if (localSnapshot) {
      const bucket = this.#bucket(options?.cwd);
      bucket.cached = [...localSnapshot.models];
      bucket.providerId = this.#providerId;
      bucket.fetchedAt = Date.now();
      bucket.lastError = null;
      if (options?.forceRefresh) {
        const cwd = typeof options?.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : undefined;
        // The local snapshot is authoritative; the daemon refresh is best-effort. Bound the
        // wait with the same caller budget as the remote path so a hung providers.refresh
        // RPC can never wedge dispatchJob's catalog fetch. Timeout/abort/errors are swallowed
        // exactly like the refresh rejection itself: the snapshot below is still returned.
        const refreshBudgetMs = options?.timeoutMs ?? DEFAULT_FORCE_REFRESH_TIMEOUT_MS;
        await waitForCaller(
          (async () => {
            await paseo.providers
              .refresh?.({ providers: [this.#providerId as never], ...(cwd ? { cwd } : {}) })
              .catch(() => undefined);
          })(),
          options?.signal,
          refreshBudgetMs,
        ).catch(() => undefined);
      }
      return { models: [...localSnapshot.models], providerId: this.#providerId, error: null };
    }

    const key = bucketKey(options?.cwd);
    const bucket = this.#bucket(options?.cwd);
    const timeoutMs = options?.timeoutMs ?? (options?.forceRefresh ? DEFAULT_FORCE_REFRESH_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const signal = options?.signal;

    if (options?.forceRefresh && bucket.inFlight && !bucket.inFlightForce) {
      // A force refresh still lets an already-running non-forced fetch settle, but never kills it.
      await waitForCaller(bucket.inFlight, signal, timeoutMs).catch((error: unknown) => {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
      });
    }
    if (!options?.forceRefresh && bucket.cached.length > 0 && Date.now() - bucket.fetchedAt < this.#ttlMs) {
      return { models: [...bucket.cached], providerId: bucket.providerId, error: bucket.lastError };
    }

    if (!bucket.inFlight) {
      const force = Boolean(options?.forceRefresh);
      const cwd = typeof options?.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : undefined;
      bucket.inFlightForce = force;
      // Once the watchdog expires, the detached worker must no longer mutate bucket state.
      let expired = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const worker = (async (): Promise<CatalogFetchResult> => {
        const query = async (providerId: string): Promise<{ list: RawProviderModel[]; error: string | null }> => {
          try {
            if (force) await paseo.providers.refresh?.({ providers: [providerId as never], ...(cwd ? { cwd } : {}) }).catch(() => undefined);
            const result = await paseo.providers.listModels(providerId, cwd ? { cwd } : undefined);
            return {
              list: Array.isArray(result?.models) ? (result.models as RawProviderModel[]) : [],
              // M1（派单 137-A）：catalog.error → discoveryError → 设置屏 hint 原样渲染，
              // 错误文本内 home 路径必须在源头归一 ~（UI 展示边界）。
              // 240-DO-r116 F-02: catalog.error feeds snapshot.discoveryError / tool diagnostics;
              // redactAbsolutePaths here is the full shared credential funnel (see top of file).
              error: typeof result?.error === "string" && result.error.trim() ? redactAbsolutePaths(result.error.trim()) : null,
            };
          } catch (error) {
            return { list: [], error: redactAbsolutePaths(error instanceof Error ? error.message : String(error)) };
          }
        };
        let chosen = await query(this.#providerId);
        let chosenProviderId = this.#providerId;
        if (chosen.list.length === 0 && this.#fallbackProviderId && this.#fallbackProviderId !== this.#providerId
          && (!chosen.error || /unknown provider|not found|not registered|unavailable/i.test(chosen.error))) {
          const fallback = await query(this.#fallbackProviderId);
          if (fallback.list.length > 0) {
            chosen = fallback;
            chosenProviderId = this.#fallbackProviderId;
          }
        }
        if (expired) return { models: [...bucket.cached], providerId: bucket.providerId, error: bucket.lastError };
        if (chosen.list.length === 0) {
          if (chosen.error) {
            bucket.lastError = chosen.error;
            if (bucket.cached.length === 0) bucket.providerId = chosenProviderId;
          } else if (bucket.cached.length > 0) {
            // A successful empty page must never erase a non-empty last-known-good catalog.
            bucket.lastError = `模型目录返回空列表，已保留上次成功缓存的 ${bucket.cached.length} 个模型`;
          } else {
            bucket.lastError = null;
            bucket.providerId = chosenProviderId;
          }
          return { models: [...bucket.cached], providerId: bucket.providerId, error: bucket.lastError };
        }
        bucket.cached = chosen.list;
        bucket.providerId = chosenProviderId;
        bucket.fetchedAt = Date.now();
        bucket.lastError = null;
        if (this.#onCatalogRefreshed && !chosen.error) {
          const merged = new Map<string, RawProviderModel>();
          for (const b of this.#buckets.values()) {
            if (b.cached.length === 0) continue;
            for (const m of b.cached) {
              if (m && typeof m.id === "string" && !merged.has(m.id)) {
                merged.set(m.id, m);
              }
            }
          }
          const mergedModels = [...merged.values()];
          if (mergedModels.length > 0) {
            try {
              this.#onCatalogRefreshed(mergedModels);
              this.#catalogCallbackFailures = 0;
            } catch (error) {
              // B1-3 (dispatch 44-Y): never silently swallow the callback throw. Log a
              // redacted, length-capped message throttled by failure count (first, then
              // every 10th); a successful callback resets the streak. The catalog result
              // itself is unaffected — pruning stale breakers stays best-effort.
              this.#catalogCallbackFailures += 1;
              const count = this.#catalogCallbackFailures;
              if (count === 1 || count % 10 === 0) {
                const message = error instanceof Error ? error.message : String(error);
                // G2-3 (dispatch 51-B): unified redact-then-cap helper (Bearer + URL userinfo +
                // key=value + long secret runs), redacting BEFORE the 200-char cap.
                const capped = sanitizeLogText(message);
                console.warn(`[dsh-orchestrator] catalog refresh callback failed (x${count}): ${capped}`);
              }
            }
          }
        }
        return { models: [...bucket.cached], providerId: bucket.providerId, error: null };
      })();
      // A hung listModels must never poison the bucket forever: race the shared fetch against a
      // watchdog that records the error, clears inFlight, and keeps the last-known-good cache.
      const inFlightTimeoutMs = this.#inFlightTimeoutMs;
      const flight: Promise<CatalogFetchResult> = inFlightTimeoutMs > 0
        ? Promise.race([
            worker,
            new Promise<CatalogFetchResult>((_resolve, reject) => {
              watchdog = setTimeout(() => {
                expired = true;
                bucket.lastError = `模型目录查询挂起超过 ${inFlightTimeoutMs}ms，已清理在途请求并保留上次成功缓存`;
                reject(timeoutError(inFlightTimeoutMs));
              }, inFlightTimeoutMs);
              watchdog.unref?.();
            }),
          ])
        : worker;
      bucket.inFlight = flight;
      const settle = (): void => {
        if (watchdog) clearTimeout(watchdog);
        // Identity guard: a late-settling expired worker must not clear a newer in-flight fetch.
        if (bucket.inFlight === flight) {
          bucket.inFlight = null;
          bucket.inFlightForce = false;
        }
        this.#trimIdleBuckets(key);
      };
      void flight.then(settle, settle);
    }
    return waitForCaller(bucket.inFlight, signal, timeoutMs);
  }
}
