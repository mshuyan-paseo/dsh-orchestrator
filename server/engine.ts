import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { PaseoApi } from "./paseo-types.ts";
import type { AgentToolContext, PluginHookAgent, PluginHookContext, PluginHookRequests, PluginNotifications, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AvailabilityReason, JobStatus, Snapshot } from "../shared/contracts.ts";
import { QUOTA_RESET_POLICY } from "../shared/reset-policy.ts";
import {
  DEFAULT_MANUAL_THINKING_OPTION,
  DEFAULT_TARGET_MODEL,
  DEFAULT_THINKING_OPTION,
  type OrchestratorSettingsValues,
  type ThinkingLevel,
} from "../shared/settings.ts";
import { isDeepSeekModelName } from "../shared/suppliers.ts";
import { classifySupplierFailure, classifyTurnFailure, extractRetryAfterMsFromText, isUncertainTransportError, type FailureKind } from "./errors.ts";
import type { ServicePaseoAdapter } from "./service-paseo-adapter.ts";
import {
  MANAGED_DSH_PROVIDER_ID,
  filterMatchingCandidates,
  parseDshModelEntry,
  resolveManualDefaultModel,
  resolveEscalationModel,
  resolveHighestThinkingOption,
  resolveSchedulingModel,
  resolveSchedulingThinkingOption,
  resolveThinkingOptionForCandidate,
  summarizeAvailableModels,
  type CatalogFetchResult,
  type DshModelCandidate,
  type ModelCatalogCache,
  type SchedulingModelResolution,
} from "./models.ts";
import { buildCompletionNotificationBody, sanitizePromptConfigText } from "./prompt.ts";
import { createFailureThrottle, redactAbsolutePaths, redactHomePath, sanitizeLogText } from "./log-sanitize.ts";
import { sanitizeDisplayText } from "./rpc-boundary.ts";
import type { SupplierStore } from "./supplier-store.ts";
import {
  ACTIVE_JOB_WATCHDOG_MS,
  isProbeLeaseActive,
  jobProbeModelIds,
  trimFollowupHistory,
  type AttemptSpec,
  type BreakerEntry,
  type FollowupEntry,
  type JobEscalation,
  type JobPhase,
  type JobRoundRecord,
  type ManagedJob,
  type RuntimeBinding,
  type StateStore,
} from "./state-store.ts";
import { inspectAttemptTimeline, maxEntrySeq, readLatestTimelineTailPage } from "./timeline.ts";

/**
 * 240-DO-r116-r2 S-01/M3: FIFO keyed async mutex used by the escalation chain. Same-key critical
 * sections are strictly serialized (including across awaits); different keys run independently.
 * A throwing critical section still releases the queue for the next waiter.
 */
export class KeyedSerialLock {
  readonly #queues = new Map<string, Promise<void>>();

  async run<T>(key: string, run: () => T | Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const tail = previous.then(() => gate, () => gate);
    this.#queues.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await run();
    } finally {
      release();
      if (this.#queues.get(key) === tail) this.#queues.delete(key);
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.#queues.values()]);
  }
}

export interface DispatchInput {
  title: string;
  prompt: string;
  cwd?: string;
  workspaceId?: string;
  /**
   * @deprecated 派单 141：调度模型由程序锁定为 DeepSeek，此字段仅为旧调用兼容保留并被忽略。
   * 传入任何模型名都不会改变实际模型，也不会报错。
   */
  model?: string;
  /** Optional reasoning level; omitted/auto defaults to high (nearest declared level when unsupported). */
  thinkingOptionId?: ThinkingLevel;
  /**
   * 派单 166（R65）：唯一程序化换模型通道——传入原 DeepSeek 任务 jobId 请求难题升级。
   * 由程序核验 a～e 全部条件后新建会话到实时目录最新千问 max；任一条件不满足返回
   * escalation_rejected，不创建任务、不回落 DeepSeek。不提供 model 选择。
   */
  escalateFromJobId?: string;
  /** 派单 166（R65）：换模型原因；传入 escalateFromJobId 时必填，1～500 字。 */
  escalationReason?: string;
}
export interface FollowupInput {
  jobId: string;
  prompt: string;
  /** @deprecated 同上：返工也固定走 DeepSeek 调度解析，旧 model 入参被忽略且不报错。 */
  model?: string;
  /** Optional reasoning level to raise/adjust; omitted keeps the job's pinned level (missing/auto → high). */
  thinkingOptionId?: ThinkingLevel;
}

export type DispatchResult =
  | {
      status: "dispatched";
      jobId: string;
      agentId: string;
      supplier: string;
      /** Composite provider/catalog model id (legacy consumers); see `model` for the actual model name. */
      modelId: string;
      /** Actual DeepSeek model name used for this dispatch/follow-up (派单 141). */
      model: string;
      modelName: string;
      targetModel: string;
      /** 实际应用/映射后的推理档位；模型明确不支持推理时为 null（不再名义写 high）。 */
      thinkingOptionId: string | null;
      /** 派单 143-A DSH06：推理是否启用。明确不支持推理的模型为 false，其余为 true。 */
      thinkingEnabled: boolean;
      autoAccept: boolean;
      isProbe: boolean;
      /** 派单 166（R65）：本次确为难题升级时附带记录的来源与原因。 */
      escalation?: JobEscalation;
    }
  | { status: "all_exhausted"; targetModel: string; exhaustedSuppliers: string[]; nextResetAt: number; message: string }
  | { status: "probe_in_flight"; targetModel: string; probingSuppliers: string[]; message: string }
  | { status: "canceled"; archivePending?: boolean; message: string }
  | { status: "no_models"; targetModel: string; discoveryError: string | null; message: string }
  | { status: "persistence_degraded"; error: string; message: string }
  | { status: "rate_limited"; limit: number; message: string }
  | {
      /** 派单 166（R65）：程序核验未通过（缺项见 missingConditions：a/b/c/d/e/reason）。 */
      status: "escalation_rejected";
      fromJobId: string;
      missingConditions: string[];
      message: string;
    }
  | {
      /** 派单 166（R65）：实时目录没有任何千问 max 型号，无法升级，请主会话接手。 */
      status: "escalation_unavailable";
      fromJobId: string;
      message: string;
    }
  | { status: "rejected"; message: string };

export type FollowupResult =
  | {
      status: "dispatched";
      jobId: string;
      agentId: string;
      supplier: string;
      modelId: string;
      /** Actual DeepSeek model name used for this follow-up (派单 141). */
      model: string;
      modelName: string;
      targetModel: string;
      /** 实际应用/映射后的推理档位；模型明确不支持推理时为 null（不再名义写 high）。 */
      thinkingOptionId: string | null;
      /** 派单 143-A DSH06：推理是否启用。明确不支持推理的模型为 false，其余为 true。 */
      thinkingEnabled: boolean;
      autoAccept: boolean;
      isProbe: boolean;
      followupCount: number;
      reusedChild: boolean;
      switchedSupplier: boolean;
    }
  | { status: "invalid_job"; jobId: string; message: string }
  | { status: "job_running"; jobId: string; agentId: string; message: string }
  | { status: "all_exhausted"; targetModel: string; exhaustedSuppliers: string[]; nextResetAt: number; message: string }
  | { status: "probe_in_flight"; targetModel: string; probingSuppliers: string[]; message: string }
  | { status: "canceled"; archivePending?: boolean; message: string }
  | { status: "no_models"; targetModel: string; discoveryError: string | null; message: string }
  | { status: "persistence_degraded"; error: string; message: string }
  | { status: "followup_limit_reached"; jobId: string; limit: number; message: string }
  | {
      /** 240-O R106 D6：该升级尝试从未运行且已被重试成功的新任务替换，不能返工复活。 */
      status: "job_replaced";
      jobId: string;
      replacedBy: string;
      message: string;
    }
  | {
      /** 派单 143-A DSH02：既有 DeepSeek 任务钉定的原型号已不在实时目录，明确失败且不换型号。 */
      status: "pinned_model_unavailable";
      jobId: string;
      targetModel: string;
      availableDeepSeekModels: string[];
      /** 派单 166：升级任务钉定的千问 max 型号下架时，列出目录中其他千问 max 供诊断（仍不会自动切换）。 */
      availableQwenMaxModels?: string[];
      message: string;
    }
  | { status: "rate_limited"; limit: number; message: string };

export interface EngineDeps {
  store: StateStore;
  catalog: ModelCatalogCache;
      daemon: Pick<ServicePaseoAdapter, "switchAgentModelInPlace"> & Partial<Pick<ServicePaseoAdapter, "withPaseoApi">>;
  supplierStore?: SupplierStore;
  managedProviderId?: string;
  now?: () => number;
  randomId?: () => string;
  onChanged?: () => void;
  notifyRetryDelaysMs?: readonly number[];
  /**
   * Official user-facing notification channel (`server.notifications`). Used only for events the
   * user must know about even when no agent turn is watching: dead-lettered parent notifications
   * and all-suppliers-exhausted terminals. Optional so unit harnesses and older hosts stay valid.
   */
  userNotifications?: PluginNotifications;
  rpcTimeoutMs?: Partial<RpcTimeouts>;
  activeWatchdogMs?: number;
  /**
   * Diagnostic/test observer for escalation-chain lock critical sections. Receives only the chain
   * root jobId and enter/exit phase — never job payloads or credentials.
   */
  chainLockObserver?: (event: { rootJobId: string; phase: "enter" | "exit" }) => void;
}

export interface RpcTimeouts { create: number; send: number; timeline: number; probe: number }

interface FollowupUpdate {
  followupCount: number;
  followupHistory: FollowupEntry[];
  prompt: string;
  /** Present only when the caller explicitly switched the job's model on this follow-up. */
  targetModel?: string;
  /**
   * Present only when the caller explicitly adjusted the job's reasoning level on this follow-up.
   * null clears a stale nominal request when the chosen model explicitly does not support reasoning.
   */
  requestedThinkingOptionId?: ThinkingLevel | null;
}

/**
 * 240-DO-r116 F-01: atomic recheck evaluated inside the selection lock before an admission may
 * reserve a slot/probe. Followup passes this so a concurrent escalation retry that marked the old
 * attempt `replacedBy` is observed before any dispatch-side state can change.
 */
type AdmitRecheck =
  | { kind: "ok" }
  | { kind: "replaced"; replacedBy: string }
  | { kind: "invalid"; reason: "missing" | "not_terminal" };

type JobRollback = Pick<
  ManagedJob,
  | "phase" | "attempts" | "triedModelIds" | "triedSuppliers" | "followupCount" | "followupHistory" | "prompt"
  | "targetModel" | "requestedThinkingOptionId" | "updatedAt" | "lastError" | "firstPromptDelivered"
>;

const DEFAULT_RPC_TIMEOUTS: RpcTimeouts = { create: 30_000, send: 15_000, timeline: 10_000, probe: 3_000 };
const NOTIFY_RETRY_DELAYS: readonly number[] = [5_000, 15_000, 30_000];
const SAVE_BACKOFF_MS: readonly number[] = [5_000, 15_000, 45_000];
const TURN_RECHECK_MS = 5_000;
/**
 * R224 r4: bounded grace for an in-place resume's first new turn to enter the child timeline after
 * send() confirmed. Until the resumeMessageId user message is observed, the host may still expose
 * the previous failed turn (status:"error" + old lastError); never attribute that stale error to
 * the current supplier. The window is anchored on job.updatedAt (set at send confirmation).
 */
const RESUME_FIRST_TURN_GRACE_MS = 60_000;
/** R224 S4: bounded conservative pending window for a truncated tail that still shows a running tool call. */
export const TRUNCATED_RUNNING_PENDING_MAX_MS = 5 * 60_000;
/** R224 S4: bounded number of conservative pending rechecks for the same truncated running tail. */
export const TRUNCATED_RUNNING_PENDING_MAX_RECHECKS = 5;

/**
 * R219 D-A9: a truncated timeline slice is never silently presented as "no text summary" nor
 * converted into a failure when the provider already reported normal completion and the newest
 * suffix shows no unrecovered error. Make the truncation explicit in the completion summary.
 */
function withTimelineTruncationNotice<T extends { truncated?: boolean; truncationReason?: string | null; summary: string }>(inspection: T): T {
  if (!inspection.truncated) return inspection;
  const reason = inspection.truncationReason ?? "budget";
  const notice = `[时间线读取已超出保护上限（${reason}），未覆盖完整回合；以上为已读取到的最新尾部内容，可能缺少较早的助手文本摘要。]`;
  return { ...inspection, summary: inspection.summary ? `${inspection.summary}\n\n${notice}` : notice };
}

/**
 * R224 S4: when the bounded pending window for a truncated+running tail is exhausted, close the
 * turn with an explicit auditable notice instead of polling every interval forever. The parent
 * still receives the normal completion callback, with this warning appended to its summary.
 */
function withTruncatedRunningTimeoutNotice<T extends { truncated?: boolean; truncationReason?: string | null; summary: string }>(
  inspection: T,
  details: { since: number; rechecks: number; now: number },
): T {
  const base = withTimelineTruncationNotice(inspection);
  const waitedSeconds = Math.max(0, Math.round((details.now - details.since) / 1000));
  const notice = `[时间线保护上限：最新尾部工具调用持续显示 running，已等待 ${waitedSeconds} 秒并完成 ${details.rechecks} 次保守重检仍未观察到终态；按有界重检上限收口，请主代理核对工具实际结果后再采用本摘要。]`;
  return { ...base, summary: base.summary ? `${base.summary}\n\n${notice}` : notice };
}

/**
 * Run one timeline read bound to both the plugin-dispose signal and the optional per-call
 * recovery-budget signal, cleaning up both listeners when the read settles.
 */
async function withCombinedAbortSignal<T>(
  disposeSignal: AbortSignal,
  callSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!callSignal || callSignal === disposeSignal) return run(disposeSignal);
  const controller = new AbortController();
  const forward = (): void => controller.abort();
  const cleanup = (): void => {
    disposeSignal.removeEventListener("abort", forward);
    callSignal.removeEventListener("abort", forward);
  };
  if (disposeSignal.aborted || callSignal.aborted) forward();
  else {
    disposeSignal.addEventListener("abort", forward, { once: true });
    callSignal.addEventListener("abort", forward, { once: true });
  }
  try {
    return await run(controller.signal);
  } finally {
    cleanup();
  }
}
const MAX_NOTIFY_ATTEMPTS = 20;
const MAX_FOLLOWUPS = 3;
/** 派单 207-C DSH-05：升级后的千问 max 任务只允许两轮返工，之后必须交回主会话/跨主机降级。 */
const MAX_ESCALATED_FOLLOWUPS = 2;

/** Single source of truth for followup budgets: upgraded qianwen jobs stop at 2, legacy DeepSeek jobs keep 3. */
function maxFollowups(job: Pick<ManagedJob, "escalation">): number {
  return job.escalation ? MAX_ESCALATED_FOLLOWUPS : MAX_FOLLOWUPS;
}

/** 派单 166（R65）：升到千问 max 前，原 DeepSeek 任务须在最高档正常结束的最少轮数。 */
const ESCALATION_REQUIRED_COMPLETED_ROUNDS = 2;
const ESCALATION_REASON_MAX_LENGTH = 500;

interface EscalationRequestInfo {
  fromJobId: string;
  fromModel: string;
  reason: string;
}

interface EscalationMissingCondition {
  code: "a" | "b" | "c" | "d" | "e" | "reason";
  detail: string;
}

/** 准入临界区内发现并发/竞态升级时抛出，由 dispatchJob 统一转成 escalation_rejected。 */
class EscalationConflictError extends Error {
  readonly condition: EscalationMissingCondition;
  constructor(condition: EscalationMissingCondition) {
    super(condition.detail);
    this.name = "EscalationConflictError";
    this.condition = condition;
  }
}

/** 换模型原因走现有显示级脱敏（路径/凭据/邮箱）后截到 500 字；验证长度用原始 trimmed 文本。 */
function sanitizeEscalationReason(reason: string): string {
  return sanitizeDisplayText(reason).slice(0, ESCALATION_REASON_MAX_LENGTH);
}

/**
 * 派单 143-A DSH06：运行时/落盘记录的真实推理状态。明确不支持推理（resolve 返回 null）时
 * 省略 thinkingOptionId 并写 thinkingEnabled=false，绝不写名义 high；其余保持具体档位。
 */
function thinkingRuntimeFields(resolved: string | null): { thinkingOptionId?: string; thinkingEnabled: boolean } {
  return resolved === null ? { thinkingEnabled: false } : { thinkingOptionId: resolved, thinkingEnabled: true };
}

/**
 * 240-O R106 D5: recover the applied reasoning fields from a persisted AttemptSpec.
 * - concrete level → thinkingOptionId + thinkingEnabled:true
 * - explicit null → model does not support reasoning: thinkingEnabled:false (no level)
 * - legacy missing field → unknown: omit both instead of guessing the highest/default level
 */
function runtimeThinkingFieldsFromAttempt(attempt: Pick<AttemptSpec, "thinkingOptionId">): { thinkingOptionId?: string; thinkingEnabled?: boolean } {
  if (typeof attempt.thinkingOptionId === "string" && attempt.thinkingOptionId.trim()) {
    return { thinkingOptionId: attempt.thinkingOptionId.trim(), thinkingEnabled: true };
  }
  if (attempt.thinkingOptionId === null) return { thinkingEnabled: false };
  return {};
}

/** Preserve an existing runtime binding's thinking knowledge (including legacy "unknown"). */
function preservedRuntimeThinkingFields(runtime: RuntimeBinding | null): { thinkingOptionId?: string; thinkingEnabled?: boolean } {
  if (!runtime) return {};
  const id = typeof runtime.thinkingOptionId === "string" && runtime.thinkingOptionId.trim() ? runtime.thinkingOptionId.trim() : undefined;
  return {
    ...(id ? { thinkingOptionId: id } : {}),
    ...(typeof runtime.thinkingEnabled === "boolean" ? { thinkingEnabled: runtime.thinkingEnabled } : {}),
  };
}

/** Round settlement record for the runtime that actually ran; unknown legacy data stays unknown. */
function roundThinkingFields(previousRuntime: RuntimeBinding | null): { thinkingOptionId: string | null; thinkingUnknown?: true } {
  if (!previousRuntime) return { thinkingOptionId: null };
  const id = typeof previousRuntime.thinkingOptionId === "string" ? previousRuntime.thinkingOptionId.trim() : "";
  if (id) return { thinkingOptionId: id };
  if (previousRuntime.thinkingEnabled === false) return { thinkingOptionId: null };
  return { thinkingOptionId: null, thinkingUnknown: true };
}
const MAX_INFLIGHT = 6;
const MAX_LIST_PAGES = 20;

interface PickedAttempt { candidate: DshModelCandidate; isProbe: boolean; now: number; breakerTripCount: number }

// 240-DO-r116 F-02: error text has two distinct funnels.
// - `rawErrorMessage` / `classifyErrorMessage` are INTERNAL classification inputs only and are
//   never persisted or displayed.
// - `errorMessage` / `sanitizeStoredErrorText` are the single display/persistence funnel: the shared
//   private-text-redaction mode=all (credentials sk-/Bearer/URL userinfo, emails, absolute paths)
//   runs BEFORE the 500-char cap, so no raw fragment can survive truncation.
const ERROR_DISPLAY_MAX_LENGTH = 500;
const rawErrorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const classifyErrorMessage = (error: unknown): string => redactHomePath(rawErrorMessage(error));
const errorMessage = (error: unknown): string => sanitizeLogText(rawErrorMessage(error), ERROR_DISPLAY_MAX_LENGTH - 1);
const sanitizeStoredErrorText = (text: unknown): string => sanitizeLogText(text, ERROR_DISPLAY_MAX_LENGTH - 1);
const isAbortError = (error: unknown): boolean =>
  Boolean(error) && typeof error === "object" && ((error as { code?: unknown }).code === "ABORT_ERR" || (error as Error).name === "AbortError");
const isWithin = (root: string, target: string): boolean => {
  const rel = relative(resolve(root), resolve(target));
  return !rel || (!rel.startsWith("..") && !isAbsolute(rel));
};
const sameDirectory = (a: string, b: string): boolean =>
  process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/** 调度任务省略/传 auto 时统一落为默认 high；旧任务缺失等级也由同一规则归一。 */
function normalizeSchedulingRequestedThinking(value?: ThinkingLevel | null): ThinkingLevel {
  return !value || value === "auto" ? DEFAULT_THINKING_OPTION : value;
}

function dshProviderSpec(provider: string | null | undefined): { providerId: string; inlineModel: string | null } | null {
  if (typeof provider !== "string") return null;
  for (const providerId of [MANAGED_DSH_PROVIDER_ID, "dsh"]) {
    if (provider === providerId) return { providerId, inlineModel: null };
    if (provider.startsWith(`${providerId}/`)) return { providerId, inlineModel: provider.slice(providerId.length + 1) || null };
  }
  return null;
}

async function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((done) => { timer = setTimeout(() => done(null), timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const activeAttemptOf = (job: ManagedJob): AttemptSpec | null =>
  job.phase.kind === "spawning" ? job.phase.attempt : job.phase.kind === "running" ? job.phase.activeAttempt : null;
const runtimeOf = (job: ManagedJob) => (job.phase.kind === "spawning" ? null : job.phase.runtime);
const currentModelId = (job: ManagedJob): string => runtimeOf(job)?.modelId ?? activeAttemptOf(job)?.modelId ?? "";
const currentSupplier = (job: ManagedJob): string => runtimeOf(job)?.supplier ?? activeAttemptOf(job)?.supplier ?? "";
const safeSupplier = (job: ManagedJob): string => sanitizePromptConfigText(currentSupplier(job));
const terminalMessageId = (job: ManagedJob, status: string): string => `dsh-orch:terminal:${job.jobId}:r${job.followupCount}:${status}`;

function buildResumePrompt(supplier: string, executionPrompt: string): string {
  const safeSupplier = sanitizePromptConfigText(supplier);
  return [
    `上一供应商额度已耗尽或受限，系统已自动为你切换至备用供应商（${safeSupplier}）。`,
    "如果当前会话仍保留前序进度，请结合工作区已有改动直接继续完成；如果前序上下文已丢失或上一轮尚未产出任何进度，请直接按下方原始任务完整执行并汇报最终结果：",
    "",
    executionPrompt,
  ].join("\n");
}

function buildReplacementPrompt(supplier: string, executionPrompt: string): string {
  const safeSupplier = sanitizePromptConfigText(supplier);
  return [`[自动故障转移续跑] 前置供应商因额度或限流未能完成该任务，现已切换至 ${safeSupplier}。请先检查工作区当前已有改动，然后继续完成以下任务：`, "", executionPrompt].join("\n");
}

/**
 * 子目录派发时向子代理声明目标绝对路径：宿主可能把运行时默认工作目录继承成父工作区根目录，
 * 导致子代理误在根目录查找相对路径。仅在「非工作区根目录派发 + 有 workspaceId + cwd 非空」时注入，
 * 且 prompt 已含 [目标工作目录提示] 时不重复拼接（幂等）。工作区根目录派发或无 workspaceId 时原文返回。
 * 只影响发给子代理的 prompt，不改动 job.prompt / job.originalPrompt。
 */
export function buildChildPrompt(params: {
  prompt: string;
  cwd: string;
  workspaceId: string | null;
  useWorkspace: boolean;
}): string {
  const { prompt, cwd, workspaceId, useWorkspace } = params;
  if (useWorkspace || !workspaceId || !cwd.trim() || prompt.trimStart().startsWith("[目标工作目录提示]")) {
    return prompt;
  }
  return `[目标工作目录提示] 本任务指定的目标子目录为：${cwd}。若运行时默认工作目录落在父工作区根目录，请以该绝对路径或其下的文件为准，避免误在父工作区根目录查找相对路径。\n\n${prompt}`;
}

/** Exact pre-mutation snapshot used by write-ahead failure and definite rejection rollbacks. */
function snapshotJob(job: ManagedJob): JobRollback {
  return {
    phase: structuredClone(job.phase as JobPhase),
    attempts: job.attempts,
    triedModelIds: [...job.triedModelIds],
    triedSuppliers: [...job.triedSuppliers],
    followupCount: job.followupCount,
    followupHistory: job.followupHistory.map((entry) => ({ ...entry })),
    prompt: job.prompt,
    targetModel: job.targetModel,
    requestedThinkingOptionId: job.requestedThinkingOptionId,
    updatedAt: job.updatedAt,
    lastError: job.lastError,
    firstPromptDelivered: job.firstPromptDelivered,
  };
}

function restoreJob(job: ManagedJob, snapshot: JobRollback): void {
  job.phase = structuredClone(snapshot.phase as JobPhase);
  job.attempts = snapshot.attempts;
  job.triedModelIds = [...snapshot.triedModelIds];
  job.triedSuppliers = [...snapshot.triedSuppliers];
  job.followupCount = snapshot.followupCount;
  job.followupHistory = snapshot.followupHistory.map((entry) => ({ ...entry }));
  job.prompt = snapshot.prompt;
  job.targetModel = snapshot.targetModel;
  job.requestedThinkingOptionId = snapshot.requestedThinkingOptionId;
  job.updatedAt = snapshot.updatedAt;
  job.lastError = snapshot.lastError;
  if (snapshot.firstPromptDelivered === true) job.firstPromptDelivered = true;
  else delete job.firstPromptDelivered;
}

function applyFollowupUpdate(job: ManagedJob, update?: FollowupUpdate): void {
  if (!update) return;
  job.followupCount = update.followupCount;
  job.followupHistory = trimFollowupHistory(update.followupHistory);
  job.prompt = update.prompt;
  // Explicit model/thinking switches land in the same durable write as the counters, so the shared
  // JobRollback snapshot protects them and a failed follow-up restores the original selection.
  if (update.targetModel !== undefined) job.targetModel = update.targetModel;
  if (update.requestedThinkingOptionId !== undefined) {
    if (update.requestedThinkingOptionId === null) delete job.requestedThinkingOptionId;
    else job.requestedThinkingOptionId = update.requestedThinkingOptionId;
  }
}

function buildExecutionPrompt(originalPrompt: string, history: ManagedJob["followupHistory"]): string {
  if (!history.length) return originalPrompt;
  return [originalPrompt, ...history.map((entry) => `--- 主代理验收返工指令（第 ${entry.round} 轮）---\n${entry.prompt}`)].join("\n\n");
}

/**
 * The single orchestration engine. `selectionLock` executes only synchronous in-memory decisions;
 * every disk write goes through StateStore's serial transaction queue, so a slow file system can
 * never interleave candidate selection or roll back another job's breaker state.
 */
export class DshOrchestrator {
  readonly #store: StateStore;
  readonly #catalog: ModelCatalogCache;
  readonly #daemon: EngineDeps["daemon"];
  readonly #supplierStore?: SupplierStore;
  readonly #providerId: string;
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #onChanged?: () => void;
  readonly #notifyRetryDelays: readonly number[];
  readonly #userNotifications?: PluginNotifications;
  readonly #timeouts: RpcTimeouts;
  readonly #watchdogMs: number;
  #selectionQueue: Promise<void> = Promise.resolve();
  readonly #jobQueues = new Map<string, Promise<void>>();
  /**
   * 240-DO-r116 F-01: per-escalation-chain mutex. The chain root is the original DeepSeek source
   * jobId (`job.escalation?.fromJobId ?? job.jobId`). Escalation retry marks prior attempts
   * `replacedBy` under this lock (in addition to the source job lock + selection lock), and every
   * revival commit (terminal → spawning/running) re-reads the current store record and applies the
   * phase transition synchronously under the same lock. Critical sections hold it only around
   * synchronous state changes — never across real I/O awaits — so a gated followup can never block
   * a retry (and vice versa) while still making check-and-commit atomic relative to each other.
   */
  readonly #chainLock = new KeyedSerialLock();
  readonly #chainLockObserver?: (event: { rootJobId: string; phase: "enter" | "exit" }) => void;
  readonly #closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #saveFailures = new Map<string, number>();
  readonly #unreadableSince = new Map<string, number>();
  readonly #spawning = new Set<string>();
  readonly #switching = new Set<string>();
  readonly #earlyTurnJobs = new Set<string>();
  readonly #disposeController = new AbortController();
  readonly #persistLogThrottle = createFailureThrottle();
  #disposed = false;
  /**
   * Monotonic reset generation. Every `clearTransientStateForReset()` bumps it so long-running
   * in-flight coroutines (reconcile/failover/notify retry) that captured an older epoch can never
   * write a pre-reset job back into the freshly cleared StateStore or re-arm timers for it.
   */
  readonly #admitted = new Map<string, { parentAgentId: string; epoch: number }>();
  #resetEpoch = 0;
  #reconciling: Promise<number> | null = null;
  #lastReconcileAt = 0;
  #cursor = 0;

  constructor(deps: EngineDeps) {
    this.#store = deps.store;
    this.#catalog = deps.catalog;
    this.#daemon = deps.daemon;
    this.#supplierStore = deps.supplierStore;
    this.#providerId = deps.managedProviderId ?? MANAGED_DSH_PROVIDER_ID;
    this.#now = deps.now ?? (() => Date.now());
    this.#randomId = deps.randomId ?? (() => randomUUID());
    this.#onChanged = deps.onChanged;
    this.#notifyRetryDelays = deps.notifyRetryDelaysMs ?? NOTIFY_RETRY_DELAYS;
    this.#userNotifications = deps.userNotifications;
    this.#timeouts = { ...DEFAULT_RPC_TIMEOUTS, ...(deps.rpcTimeoutMs ?? {}) };
    this.#watchdogMs = deps.activeWatchdogMs ?? ACTIVE_JOB_WATCHDOG_MS;
    this.#chainLockObserver = deps.chainLockObserver;
  }

  get store(): StateStore { return this.#store; }

  /** Abort in-flight work, drain both queue domains, then flush state before sealing writes. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#disposeController.abort();
    for (const timer of this.#closeTimers.values()) clearTimeout(timer);
    for (const timer of this.#notifyTimers.values()) clearTimeout(timer);
    this.#closeTimers.clear();
    this.#notifyTimers.clear();
    this.#unreadableSince.clear();
    this.#admitted.clear();
    await Promise.allSettled([...this.#jobQueues.values()].map((queue) => queue.catch(() => undefined)));
    await this.#chainLock.drain();
    await this.#selectionQueue.catch(() => undefined);
    if (this.#reconciling) await this.#reconciling.catch(() => undefined);
    await this.#store.flush().catch(() => undefined);
    this.#store.dispose();
  }

  findRunningJobIdByChildAgent(childAgentId: string): string | undefined {
    return this.#store.listJobs().find((job) => job.phase.kind === "running" && job.phase.runtime.childAgentId === childAgentId)?.jobId;
  }

  /**
   * Clears in-memory transient tracking after an explicit state reset (`resetState` RPC). Stale
   * close/notify timers and save-failure/unreadable backoffs must not fire against jobs that no
   * longer exist, and the recovery scheduler must re-evaluate the now-empty store immediately.
   * Bumping the reset epoch first invalidates every in-flight coroutine that captured the previous
   * epoch, so a suspended reconcile/failover can never resurrect a cleared job after it resumes.
   */
  clearTransientStateForReset(): void {
    this.#resetEpoch += 1;
    for (const timer of this.#closeTimers.values()) clearTimeout(timer);
    for (const timer of this.#notifyTimers.values()) clearTimeout(timer);
    this.#closeTimers.clear();
    this.#notifyTimers.clear();
    this.#saveFailures.clear();
    this.#unreadableSince.clear();
    this.#earlyTurnJobs.clear();
    this.#admitted.clear();
    this.#onChanged?.();
  }

  #clearCloseTimer(jobId: string): void {
    const timer = this.#closeTimers.get(jobId);
    if (timer) clearTimeout(timer);
    this.#closeTimers.delete(jobId);
  }

  #clearNotifyTimer(jobId: string): void {
    const timer = this.#notifyTimers.get(jobId);
    if (timer) clearTimeout(timer);
    this.#notifyTimers.delete(jobId);
  }

  async #withSelectionLock<T>(run: () => T | Promise<T>): Promise<T> {
    const previous = this.#selectionQueue;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    this.#selectionQueue = previous.then(() => gate, () => gate);
    await previous.catch(() => undefined);
    try {
      return await run();
    } finally {
      release();
    }
  }

  async #withJobLock<T>(jobId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#jobQueues.get(jobId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const tail = next.then(() => undefined, () => undefined);
    this.#jobQueues.set(jobId, tail);
    try {
      return await next;
    } finally {
      if (this.#jobQueues.get(jobId) === tail) this.#jobQueues.delete(jobId);
    }
  }

  async #withEscalationChainLock<T>(rootJobId: string, run: () => T | Promise<T>): Promise<T> {
    return this.#chainLock.run(rootJobId, async () => {
      this.#chainLockObserver?.({ rootJobId, phase: "enter" });
      try {
        return await run();
      } finally {
        this.#chainLockObserver?.({ rootJobId, phase: "exit" });
      }
    });
  }

  async #persistSafe(nowMs: number, label: string): Promise<void> {
    if (this.#disposed) return;
    try {
      await this.#store.save(nowMs);
      this.#persistLogThrottle.reset();
    } catch (error) {
      // G2-6 (dispatch 51-B): redacted + capped + throttled instead of a raw error-object dump.
      if (this.#persistLogThrottle.next()) {
        // M1（派单 137-A）：save 失败 fs 错误含 state 文件 home 路径，整段归一 ~。
        console.error(`[dsh-orchestrator] Failed to persist state (${label}) (x${this.#persistLogThrottle.count()}): ${sanitizeLogText(redactHomePath(error instanceof Error ? error.message : String(error)))}`);
      }
    }
  }

  /** Shared non-terminal commit: upsert, best-effort save, then notify subscribers once. */
  async #commitJob(job: ManagedJob, label: string, notify = true, expectedEpoch?: number): Promise<void> {
    // A reset that landed while the caller was suspended invalidates this commit: never write a
    // pre-reset job back into the cleared store.
    if (this.#disposed || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return;
    this.#store.upsertJob(job);
    await this.#persistSafe(job.updatedAt, label);
    if (notify && !this.#disposed) this.#onChanged?.();
  }

  /** A turn event that arrived while the child was still spawning is re-checked right after bind. */
  #consumeEarlyTurn(jobId: string, expectedEpoch?: number): void {
    if (this.#disposed || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return;
    if (!this.#earlyTurnJobs.delete(jobId)) return;
    const job = this.#store.getJob(jobId);
    if (!job || job.phase.kind !== "running") return;
    job.phase.pendingTimelineCheck = true;
    job.phase.recheckAt = this.#now() + 500;
    job.updatedAt = this.#now();
    this.#store.upsertJob(job);
    void this.#persistSafe(job.updatedAt, "early turn flagged");
    this.#onChanged?.();
  }

  #breakerSnapshot(job: ManagedJob): { ids: string[]; snapshot: Record<string, BreakerEntry> } {
    // Merge broker-side probe owners so a canceling job without runtime/attempt still rolls back.
    const ids = new Set(jobProbeModelIds(job));
    for (const modelId of this.#store.probeModelIdsForJob(job.jobId)) ids.add(modelId);
    const merged = [...ids];
    return { ids: merged, snapshot: this.#store.snapshotBreakersForModels(merged) };
  }

  #recordFailure(
    candidate: Pick<DshModelCandidate, "modelId" | "supplier" | "modelName">,
    kind: Exclude<FailureKind, "none">,
    message: string,
    nowMs: number,
    retryAfterMs?: number | null,
  ): void {
    this.#store.recordFailure(candidate, kind, message, nowMs, { retryAfterMs });
  }

  #selectAttempt(
    candidates: readonly DshModelCandidate[],
    excluded: ReadonlySet<string>,
    jobId: string,
    now: number,
    preferModelId?: string | null,
  ): PickedAttempt | null {
    let selected: { candidate: DshModelCandidate; isProbe: boolean } | null = null;
    const preferredId = preferModelId?.trim();
    if (preferredId && !excluded.has(preferredId)) {
      const preferred = candidates.find((candidate) => candidate.modelId === preferredId);
      if (preferred && this.#store.effectiveState(preferred.modelId, now) === "closed") selected = { candidate: preferred, isProbe: false };
    }
    selected ??= this.#store.selectCandidate(candidates, excluded, now);
    if (!selected) return null;
    const breakerTripCount = this.#store.current.breakers[selected.candidate.modelId]?.tripCount ?? 0;
    if (selected.isProbe) this.#store.claimProbe(selected.candidate, jobId, now);
    return { candidate: selected.candidate, isProbe: selected.isProbe, now, breakerTripCount };
  }

  #pickCandidate(candidates: readonly DshModelCandidate[], excluded: ReadonlySet<string>, jobId: string, preferModelId?: string | null): Promise<PickedAttempt | null> {
    return this.#withSelectionLock(() => {
      if (this.#disposed) return null;
      return this.#selectAttempt(candidates, excluded, jobId, this.#now(), preferModelId);
    });
  }

  #releaseAdmission(jobId: string, epoch: number): void {
    const entry = this.#admitted.get(jobId);
    if (entry && entry.epoch === epoch) this.#admitted.delete(jobId);
  }

  /**
   * Single admission gate shared by `dispatchJob` and `followupJob`: atomically verifies
   * `MAX_INFLIGHT` against durable + admitted jobs, picks a candidate, and reserves `#admitted`
   * inside `#withSelectionLock`.
   */
  #admit<TExtra = undefined>(params: {
    parentAgentId: string;
    jobId: string;
    candidates: readonly DshModelCandidate[];
    excluded: ReadonlySet<string>;
    preferModelId?: string | null;
    expectedEpoch?: number;
    /** Atomic recheck evaluated under the selection lock before any slot/probe is reserved. */
    preGuard?: () => AdmitRecheck;
    onAdmitted?: (picked: PickedAttempt, epoch: number) => TExtra;
  }): Promise<
    | { kind: "rate_limited" }
    | { kind: "stale" }
    | { kind: "none" }
    | { kind: "recheck_rejected"; recheck: Exclude<AdmitRecheck, { kind: "ok" }> }
    | { kind: "ok"; picked: PickedAttempt; epoch: number; extra: TExtra }
  > {
    return this.#withSelectionLock(() => {
      if (this.#disposed) return { kind: "stale" as const };
      const epoch = this.#resetEpoch;
      if (params.expectedEpoch !== undefined && params.expectedEpoch !== epoch) {
        return { kind: "stale" as const };
      }
      if (params.preGuard) {
        const recheck = params.preGuard();
        if (recheck.kind !== "ok") return { kind: "recheck_rejected" as const, recheck };
      }
      if (!this.#admitted.has(params.jobId) && this.#inflight(params.parentAgentId) >= MAX_INFLIGHT) {
        return { kind: "rate_limited" as const };
      }
      const picked = this.#selectAttempt(params.candidates, params.excluded, params.jobId, this.#now(), params.preferModelId);
      if (!picked) {
        this.#releaseAdmission(params.jobId, epoch);
        return { kind: "none" as const };
      }
      this.#admitted.set(params.jobId, { parentAgentId: params.parentAgentId, epoch });
      try {
        const extra = params.onAdmitted ? params.onAdmitted(picked, epoch) : (undefined as TExtra);
        return { kind: "ok" as const, picked, epoch, extra };
      } catch (err) {
        // onAdmitted (e.g. durable job upsert or escalation conflict) failed: both the reserved
        // admission slot and any half-open probe lease claimed above must not leak, otherwise
        // MAX_INFLIGHT fills with phantom admissions or the only qwen candidate stays probe-locked
        // for the 10-minute lease TTL (DSH-06).
        this.#releaseAdmission(params.jobId, epoch);
        if (picked.isProbe) this.#store.releaseProbe(picked.candidate.modelId, params.jobId);
        throw err;
      }
    });
  }

  #earliestResetAt(candidates: readonly DshModelCandidate[], targetModel?: string): number {
    const now = this.#now();
    let earliest: number | null = null;
    const seen = new Set<string>();
    const considerEntry = (entry: BreakerEntry | undefined): void => {
      if (!entry || entry.state !== "open" || entry.resetAt === null || entry.resetAt <= now) return;
      if (earliest === null || entry.resetAt < earliest) earliest = entry.resetAt;
    };
    for (const candidate of candidates) {
      seen.add(candidate.modelId);
      considerEntry(this.#store.current.breakers[candidate.modelId]);
    }
    const target = targetModel?.trim() ?? "";
    if (target) {
      for (const entry of Object.values(this.#store.current.breakers)) {
        if (seen.has(entry.modelId) || entry.modelName !== target) continue;
        considerEntry(entry);
      }
    }
    return earliest ?? QUOTA_RESET_POLICY.nextResetAt(now);
  }

  #degraded(status: "dispatch" | "followup"): DispatchResult | FollowupResult {
    const error = this.#store.persistenceError ?? "state persistence is unavailable";
    return {
      status: "persistence_degraded",
      error,
      message: status === "dispatch"
        ? `DSH 调度状态无法持久化（${error}），已拒绝新建子代理以避免不可恢复的状态漂移；请修复状态文件权限/内容后重试，或由你直接处理当前任务。`
        : `DSH 调度状态无法持久化（${error}），已拒绝续派子代理以避免通知与状态漂移；请修复状态文件权限/内容后重试，或由你直接处理当前任务。`,
    } as DispatchResult | FollowupResult;
  }

  #inflight(parentAgentId: string): number {
    const activeIds = new Set<string>();
    for (const job of this.#store.listJobs()) {
      if (job.parentAgentId === parentAgentId && (job.phase.kind === "running" || job.phase.kind === "spawning")) {
        activeIds.add(job.jobId);
      }
    }
    for (const [jobId, entry] of this.#admitted) {
      if (entry.parentAgentId === parentAgentId) activeIds.add(jobId);
    }
    return activeIds.size;
  }

  #noCandidate(
    candidates: readonly DshModelCandidate[],
    tried: ReadonlySet<string>,
    targetModel: string,
    followup: boolean,
    escalation = false,
  ): Extract<DispatchResult, { status: "probe_in_flight" | "all_exhausted" }> {
    const now = this.#now();
    const safeTargetModel = sanitizePromptConfigText(targetModel);
    const probing = candidates.filter((candidate) =>
      !tried.has(candidate.modelId) &&
      this.#store.effectiveState(candidate.modelId, now) === "half-open" &&
      isProbeLeaseActive(this.#store.current.breakers[candidate.modelId], now),
    );
    if (probing.length) {
      const probingSuppliers = probing.map((candidate) => candidate.supplier);
      const safeProbingSuppliers = probingSuppliers.map((supplier) => sanitizePromptConfigText(supplier));
      return {
        status: "probe_in_flight", targetModel, probingSuppliers,
        message: [
          `目标模型 ${safeTargetModel} 当前唯一未熔断候选（${safeProbingSuppliers.join("、")}）正处于半开恢复探测中。`,
          `为避免并发探测误判，本次暂不重复派发；请先由你（主 Agent）处理本任务，待当前探测完成后后续任务可继续使用 ${followup ? "dsh_dispatch / dsh_followup" : "dsh_dispatch"}。`,
        ].join("\n"),
      };
    }
    const nextResetAt = this.#earliestResetAt(candidates, targetModel);
    const exhaustedSuppliers = candidates.map((candidate) => candidate.supplier);
    const safeExhaustedSuppliers = exhaustedSuppliers.map((supplier) => sanitizePromptConfigText(supplier));
    const allUnavailable =
      candidates.length > 0 &&
      candidates.every((candidate) => {
        const entry = this.#store.current.breakers[candidate.modelId];
        return entry?.state === "open" && entry.tripKind === "supplier_unavailable";
      });
    const reasonLine = allUnavailable
      ? `所有匹配模型 ${safeTargetModel} 的 DSH 供应商（${safeExhaustedSuppliers.join("、")}）目前均因上游网络/网关不可达处于短冷却中。`
      : `所有匹配模型 ${safeTargetModel} 的 DSH 供应商（${safeExhaustedSuppliers.join("、")}）目前均已熔断或限流冷却中。`;
    const handoffLine = escalation
      ? "【重要指令】本次升级任务钉定的千问 max 模型全部供应商已耗尽/不可用：不再升级第三个 DSH 模型。请立即由你（主 Agent）直接接手完成，禁止对本任务重复调用 dsh_dispatch / dsh_followup 或手动创建 dsh 会话；若当前会话同时带有跨主机主控规则，按跨主机主控规则转标准 Gemini Neon（antigravity/gemini-4-neon）。用户可能随时增删改供应商或手动清熔断，后续新任务需委托前请先调用 dsh_pool_status 检查 canDispatch 再决定是否恢复使用 DSH。"
      : "【重要指令】本任务请立即由你（主 Agent）直接接手完成，禁止对本任务重复调用 dsh_dispatch 或手动创建 dsh 会话；用户可能随时增删改供应商或手动清熔断，后续新任务需委托前请先调用 dsh_pool_status 检查 canDispatch 再决定是否恢复使用 DSH。";
    return {
      status: "all_exhausted", targetModel, exhaustedSuppliers, nextResetAt,
      message: [
        reasonLine,
        `最早将在 ${new Date(nextResetAt).toLocaleString("zh-CN", { hour12: false })} 自动进入试探恢复（也可在设置中手动清除熔断）。`,
        handoffLine,
      ].join("\n"),
    };
  }

  #makeAttempt(candidate: DshModelCandidate, attempt: number, providerId: string, promptMessageId: string, breakerTripCount: number, isProbe: boolean, now: number, thinkingOptionId: string | null): AttemptSpec {
    // 240-O R106 D5: persist the actual resolved reasoning level per attempt (null = explicitly
    // non-thinking), so a restart/reconcile can restore it instead of recording an empty level.
    return { providerId, modelId: candidate.modelId, supplier: candidate.supplier, promptMessageId, attempt: Math.max(1, attempt), breakerTripCount, isProbe, startedAt: now, thinkingOptionId };
  }

  async #resolveDirectory(paseo: PaseoApi, workspaceId: string): Promise<{ kind: "ok"; directory: string } | { kind: "missing" } | { kind: "unsupported" } | { kind: "error"; message: string }> {
    const ref = paseo.workspaces?.ref?.(workspaceId);
    if (!ref) return { kind: "unsupported" };
    if (typeof ref.directory === "string" && ref.directory.trim()) return { kind: "ok", directory: ref.directory.trim() };
    if (typeof ref.refresh !== "function") return { kind: "unsupported" };
    try {
      const snapshot = await raceTimeout(ref.refresh(), this.#timeouts.probe);
      if (!snapshot) return { kind: "error", message: "workspace refresh timed out" };
      const directory = typeof snapshot.workspaceDirectory === "string" ? snapshot.workspaceDirectory.trim() : "";
      return directory ? { kind: "ok", directory } : { kind: "missing" };
    } catch (error) {
      return { kind: "error", message: errorMessage(error) };
    }
  }

  /**
   * A workspace-root target uses `workspaces.ref(wsId).agents.create` (the SDK omits cwd there).
   * A verified subdirectory uses `agents.create({ ...options, cwd })` and keeps the workspaceId.
   */
  async #resolveTarget(params: {
    paseo: PaseoApi;
    context: AgentToolContext;
    cwd?: string;
    workspaceId?: string;
  }): Promise<
    | { kind: "ok"; cwd: string; workspaceId: string | null; useWorkspace: boolean }
    | { kind: "rejected"; message: string }
  > {
    const parentWorkspaceId = params.context.agent.workspaceId || null;
    const requestedWorkspaceId = params.workspaceId?.trim() || null;
    if (requestedWorkspaceId && requestedWorkspaceId !== parentWorkspaceId) {
      return { kind: "rejected", message: `拒绝跨工作区派发：请求的工作区 ${requestedWorkspaceId} 不属于当前会话工作区。` };
    }
    let root = params.context.agent.cwd;
    if (parentWorkspaceId) {
      const resolved = await this.#resolveDirectory(params.paseo, parentWorkspaceId);
      if (resolved.kind !== "ok") {
        let detail: string;
        if (resolved.kind === "missing") detail = `工作区 ${parentWorkspaceId} 没有可用目录。`;
        else if (resolved.kind === "unsupported") detail = `当前宿主不支持解析工作区 ${parentWorkspaceId} 的目录，无法安全派发。`;
        else detail = `解析工作区 ${parentWorkspaceId} 目录失败：${resolved.message}`;
        return { kind: "rejected", message: detail };
      }
      root = resolved.directory;
    }
    const target = params.cwd?.trim() ? resolve(params.context.agent.cwd, params.cwd.trim()) : params.context.agent.cwd;
    // 派单 144-A DSH04：判界仍用原始绝对路径；写入展示模板前仅对两个动态目录分别过共享显示级脱敏，
    // 保留固定中文原因与两个占位，避免把整句（含“不在工作区根目录”）当作一条无引号路径吞掉。
    if (!isWithin(root, target)) {
      return { kind: "rejected", message: `拒绝越界目录：${redactAbsolutePaths(target)} 不在工作区根目录 ${redactAbsolutePaths(root)} 之内。` };
    }
    return { kind: "ok", cwd: target, workspaceId: parentWorkspaceId, useWorkspace: Boolean(parentWorkspaceId && sameDirectory(root, target)) };
  }

  async #spawnChild(params: {
    paseo: PaseoApi;
    job: ManagedJob;
    attempt: AttemptSpec;
    candidate: DshModelCandidate;
    settings: Pick<OrchestratorSettingsValues, "autoAccept">;
    requestedThinking: ThinkingLevel;
    cwd: string;
    workspaceId: string | null;
    useWorkspace: boolean;
    title: string;
    prompt: string;
    signal?: AbortSignal;
  }): Promise<{ id: string }> {
    const thinkingOptionId = resolveSchedulingThinkingOption(params.requestedThinking, params.candidate);
    const attempt = String(params.attempt.attempt);
    const options = {
      title: params.title,
      prompt: buildChildPrompt({
        prompt: params.prompt,
        cwd: params.cwd,
        workspaceId: params.workspaceId,
        useWorkspace: params.useWorkspace,
      }),
      clientMessageId: params.attempt.promptMessageId,
      parent: params.job.parentAgentId,
      idempotencyKey: `dsh-orch:spawn:${params.job.jobId}:${params.attempt.attempt}`,
      config: {
        provider: `${params.attempt.providerId}/${params.candidate.modelId}`,
        // DSH06：明确不支持推理的模型不携带任何 thinkingOptionId，由 provider 层按无档位开启。
        ...(thinkingOptionId !== null ? { thinkingOptionId } : {}),
        ...(params.settings.autoAccept ? { providerOptions: { auto_accept: true } } : {}),
      },
      labels: { "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": params.job.jobId, "dsh-orchestrator.attempt": attempt },
      metadata: {
        "dsh-orchestrator.managed": true, "dsh-orchestrator.jobId": params.job.jobId,
        "dsh-orchestrator.attempt": attempt, "dsh-orchestrator.supplier": params.candidate.supplier,
        "dsh-orchestrator.modelId": params.candidate.modelId,
      },
    };
    // Lifecycle (#spawning) is owned by the caller so an early turn event cannot bind first.
    const handle = await raceTimeout(
      params.useWorkspace && params.workspaceId
        ? params.paseo.workspaces.ref(params.workspaceId).agents.create(options)
        : params.paseo.agents.create({ ...options, cwd: params.cwd }),
      this.#timeouts.create,
    );
    if (!handle) throw Object.assign(new Error("spawn child agent timed out"), { code: "ETIMEDOUT" });
    return handle;
  }

  async #archiveAgent(paseo: PaseoApi, agentId: string, signal?: AbortSignal): Promise<boolean> {
    if (!agentId) return true;
    if (this.#disposed || signal?.aborted) return false;
    try {
      const archived = await raceTimeout(paseo.agents.ref(agentId).archive(), 5_000);
      if (archived === null) throw Object.assign(new Error("archive timed out"), { code: "ETIMEDOUT" });
      if (this.#disposed || signal?.aborted) return false;
      return true;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return false;
      try {
        const snapshot = await raceTimeout(paseo.agents.ref(agentId).refresh(), 3_000);
        if (this.#disposed || signal?.aborted) return false;
        // A timed-out refresh proves nothing: never claim the agent is archived on missing evidence.
        if (snapshot === null) return false;
        return !snapshot.agent || Boolean(snapshot.agent.archivedAt);
      } catch {
        return false;
      }
    }
  }

  /** The scheduling preference only: legacy manual defaults never influence dispatch. */
  #schedulingPreference(): string {
    return this.#supplierStore?.hasActiveManagedSuppliers()
      ? this.#supplierStore.getDocument().routingRoles.schedulingModel
      : "";
  }

  /**
   * Single entry for every scheduling model decision (派单 141). New dispatch and follow-up ask
   * for the live DeepSeek resolution (user-selected available DeepSeek, else newest).
   *
   * 派单 143-A DSH02：既有 DeepSeek 任务通过 `pinModel=job.targetModel` 钉定型号——
   * - 命中（精确优先、大小写不敏感兜底）：返回规范化后的原型号名，调用方只在该型号的供应商间
   *   选择/切源，目录新增更新 DeepSeek 或设置改选其他型号都不会替换它；
   * - 未命中：modelName=null 且 pinnedUnavailable=true，调用方必须明确失败并说明，绝不回落到
   *   目录里其他 DeepSeek；旧 qwen/glm/空/其他厂商目标不是 DeepSeek，不传 pinModel，保持迁移规则。
   */
  #resolveSchedulingTarget(
    models: readonly CatalogFetchResult["models"][number][],
    options?: { pinModel?: string | null; family?: "deepseek" | "qwen-max" },
  ): SchedulingModelResolution {
    const current = options?.pinModel?.trim() ?? "";
    if (options?.family === "qwen-max") {
      // 派单 166（R65）：升级链只走实时目录中的千问 max，复用与 DeepSeek 相同的自然版本比较器。
      // 有 pinModel（升级任务的返工/切源）时只认该钉定型号；下架即 pinnedUnavailable，绝不换型号。
      const escalation = resolveEscalationModel(models);
      const names = escalation.availableQwenMaxModels;
      if (current) {
        const pinned = names.find((name) => name === current) ?? names.find((name) => name.toLowerCase() === current.toLowerCase());
        if (pinned) {
          return { modelName: pinned, requested: current, availableDeepSeekModels: [], availableQwenMaxModels: names, pinnedModel: pinned, pinnedUnavailable: false };
        }
        return { modelName: null, requested: current, availableDeepSeekModels: [], availableQwenMaxModels: names, pinnedModel: current, pinnedUnavailable: true };
      }
      return { modelName: escalation.modelName, requested: "", availableDeepSeekModels: [], availableQwenMaxModels: names, pinnedModel: null, pinnedUnavailable: false };
    }
    const resolution = resolveSchedulingModel(models, { preferred: this.#schedulingPreference() });
    if (!current || !isDeepSeekModelName(current)) return resolution;
    const exact = resolution.availableDeepSeekModels.find((name) => name === current);
    const pinned = exact ?? resolution.availableDeepSeekModels.find((name) => name.toLowerCase() === current.toLowerCase());
    if (pinned) return { ...resolution, modelName: pinned, pinnedModel: pinned, pinnedUnavailable: false };
    return { ...resolution, modelName: null, pinnedModel: current, pinnedUnavailable: true };
  }

  /** Stable target label for no_models diagnostics: desired DeepSeek name, else family sentinel. */
  #schedulingErrorTarget(resolution: SchedulingModelResolution): string {
    return resolution.modelName
      ?? resolution.pinnedModel
      ?? (isDeepSeekModelName(resolution.requested) ? resolution.requested : DEFAULT_TARGET_MODEL);
  }

  #schedulingNoModelsMessage(
    resolution: SchedulingModelResolution,
    discoveryError: string | null,
    afterRefresh: boolean,
    family: "deepseek" | "qwen-max" = "deepseek",
  ): string {
    if (family === "qwen-max") {
      if (resolution.pinnedUnavailable) {
        const pinned = sanitizePromptConfigText(resolution.pinnedModel ?? "qwen-max");
        const others = (resolution.availableQwenMaxModels ?? []).length > 0
          ? `；实时目录中现有其他千问 max 模型（${resolution.availableQwenMaxModels!.map((name) => sanitizePromptConfigText(name)).join("、")}）`
          : "";
        const discovery = discoveryError ? `（模型目录刷新报错：${discoveryError}）` : "";
        return `原任务钉定的千问 max 模型 ${pinned} ${afterRefresh ? "刷新后仍" : ""}不可用：已不在 DSH 实时模型目录中${discovery}${others}。已升级任务只会在该钉定型号的供应商间切源，不会静默更换为其他千问型号，也不会回落 DeepSeek 或其他厂商；本次未继续执行，请恢复该型号或由主会话直接接手（若带有跨主机主控规则，按规则转标准 Gemini Neon）。`;
      }
      const prefix = afterRefresh ? "刷新后仍然" : "";
      const discovery = discoveryError ? `（模型目录读取报错：${discoveryError}）` : "";
      return `${prefix}实时模型目录中没有找到可用的千问 max 型号（qwen<版本>-max）${discovery}；无法升级，本次未创建任务，也不会回落 DeepSeek。请由主会话直接接手（若当前会话同时带有跨主机主控规则，按跨主机主控规则转标准 Gemini Neon）。`;
    }
    if (resolution.pinnedUnavailable) {
      const pinned = sanitizePromptConfigText(resolution.pinnedModel ?? this.#schedulingErrorTarget(resolution));
      const others = resolution.availableDeepSeekModels.length > 0
        ? `；实时目录中现有其他 DeepSeek 模型（${resolution.availableDeepSeekModels.map((name) => sanitizePromptConfigText(name)).join("、")}）`
        : "";
      const discovery = discoveryError ? `（模型目录刷新报错：${discoveryError}）` : "";
      return `原任务钉定的 DeepSeek 模型 ${pinned} ${afterRefresh ? "刷新后仍" : ""}不可用：已不在 DSH 实时模型目录中${discovery}${others}。既有 DeepSeek 任务只会在同一型号的供应商间切源，不会静默更换为其他型号，也不会回落到其他厂商；本次未继续执行，请恢复该型号或由主 Agent 发起新任务。`;
    }
    const prefix = afterRefresh ? "刷新后仍然" : "";
    const catalogState = discoveryError
      ? `无法读取 DSH 实时模型目录（${discoveryError}）`
      : resolution.availableDeepSeekModels.length === 0
        ? `${prefix}在 DSH 实时模型目录中没有发现可用的 DeepSeek 模型`
        : `${prefix}在 DSH 实时模型目录中没有发现可用的 DeepSeek 模型 "${this.#schedulingErrorTarget(resolution)}"`;
    return `${catalogState}。DSH 调度固定只使用 DeepSeek 系列，不会改用其他模型；本次未派发，请由你（主 Agent）直接完成当前任务。`;
  }

  #effectiveSupplierPriority(settings: Pick<OrchestratorSettingsValues, "supplierPriority">): string {
    const explicit = settings.supplierPriority.trim();
    if (explicit) return explicit;
    if (this.#supplierStore?.hasActiveManagedSuppliers()) {
      return this.#supplierStore.orderedEnabledSupplierIds().join(",");
    }
    return "";
  }

  async #fetchCatalog(
    paseo: PaseoApi,
    options?: { cwd?: string; forceRefresh?: boolean; signal?: AbortSignal },
  ): Promise<CatalogFetchResult> {
    try {
      return await this.#catalog.getModels(paseo, options);
    } catch (error) {
      if (this.#disposed) throw error;
      const fallback = this.#catalog.peek(options?.cwd);
      return { models: fallback.models, providerId: fallback.providerId, error: errorMessage(error) };
    }
  }

  /**
   * 派单 166 发版前补丁：一条升级尝试是否仍占用“原任务已升级过”的名额。
   * - spawning/running/canceling 一律占用（并发时防止建出第二个升级任务）。
   * - 终结后只要千问真正运行过（完成、失败、取消均算）就永久占用：可靠依据是持久化的
   *   firstPromptDelivered===true（已绑定子会话且首个提示已交付）或终态 runtime 非空。
   * - 从未绑定子会话、也没有任何真实运行轮次的终态记录（终态 runtime===null 且无交付证据）
   *   不算已升级过；旧文件缺 firstPromptDelivered 时，仅把 completed/all_exhausted 或带实际
   *   声明档位（thinkingOptionId 非空）的轮次当作真实运行证据，不靠文字猜测。
   * - #terminateJob 对从未运行的取消/创建失败也会写一条 {thinkingOptionId:null,outcome:"canceled"|"failed"}
   *   结算记录供审计，因此不能把 rounds.length>0 当成运行过的依据。
   */
  #escalationAttemptOccupies(job: ManagedJob): boolean {
    if (job.phase.kind !== "terminal") return true;
    if (job.firstPromptDelivered === true) return true;
    if (job.phase.runtime !== null) return true;
    return Boolean(job.rounds?.some((round) => round.outcome === "completed" || round.outcome === "all_exhausted" || round.thinkingOptionId !== null || round.thinkingUnknown === true));
  }

  #hasEscalationFrom(sourceJobId: string): boolean {
    return this.#store.listJobs().some((job) => job.escalation?.fromJobId === sourceJobId && this.#escalationAttemptOccupies(job));
  }

  #escalationRejected(fromJobId: string, missing: readonly EscalationMissingCondition[]): Extract<DispatchResult, { status: "escalation_rejected" }> {
    const safeId = sanitizePromptConfigText(fromJobId) || "（未提供）";
    return {
      status: "escalation_rejected",
      fromJobId,
      missingConditions: missing.map((item) => item.code),
      message: [
        `无法升级到千问 max：程序核验未通过（原任务 ${safeId}），未创建任何任务，也不会回落 DeepSeek。缺失项：`,
        ...missing.map((item) => `- ${item.detail}`),
      ].join("\n"),
    };
  }

  #escalationUnavailable(fromJobId: string, discoveryError: string | null): Extract<DispatchResult, { status: "escalation_unavailable" }> {
    const discovery = discoveryError ? `（模型目录读取报错：${sanitizeDisplayText(discoveryError)}）` : "";
    return {
      status: "escalation_unavailable",
      fromJobId,
      message: `实时模型目录中没有找到可用的千问 max 型号（qwen<版本>-max）${discovery}；无法升级，本次未创建任务，也不会回落 DeepSeek。请由主会话直接接手（若当前会话同时带有跨主机主控规则，按跨主机主控规则转标准 Gemini Neon）。`,
    };
  }

  /**
   * 派单 166（R65）：升级条件唯一核验入口。逐条检查 a～e 与原因，任何缺失都写入返回值；
   * 这里只做只读核验，不创建任务、不改写任何状态。并发互斥在 #admit 临界区内二次确认。
   */
  #validateEscalationRequest(
    input: DispatchInput,
    context: AgentToolContext,
    catalog: CatalogFetchResult,
  ): { ok: true; info: EscalationRequestInfo } | { ok: false; result: Extract<DispatchResult, { status: "escalation_rejected" }> } {
    const missing: EscalationMissingCondition[] = [];
    const rawFrom = typeof input.escalateFromJobId === "string" ? input.escalateFromJobId.trim() : "";
    const rawReason = typeof input.escalationReason === "string" ? input.escalationReason.trim() : "";
    if (!rawReason || rawReason.length > ESCALATION_REASON_MAX_LENGTH) {
      missing.push({
        code: "reason",
        detail: `reason. escalationReason 必填且为 1～500 字（换模型原因，当前${rawReason ? ` ${rawReason.length} 字` : "缺失"}）。`,
      });
    }
    const source = rawFrom ? this.#store.getJob(rawFrom) : undefined;
    if (!source || source.parentAgentId !== context.agent.id) {
      missing.push({ code: "a", detail: "a. 原任务不存在或不属于当前父会话。" });
    } else {
      // b. 已结束且不在运行：只接受终态；spawning/running/canceling 都还没有结束。
      if (source.phase.kind !== "terminal") {
        missing.push({ code: "b", detail: `b. 原任务尚未结束（当前阶段：${source.phase.kind}），仍在运行或取消归档中，须等待其结束后再申请升级。` });
      }
      const fromModel = typeof source.targetModel === "string" ? source.targetModel.trim() : "";
      // c. 原任务目标必须是 DeepSeek；升级后的千问任务、旧 glm 等一律不得再升级出第三个模型。
      if (!fromModel || !isDeepSeekModelName(fromModel)) {
        missing.push({
          code: "c",
          detail: `c. 原任务目标模型 ${fromModel ? sanitizePromptConfigText(fromModel) : "（缺失）"} 不是 DeepSeek；只有 DeepSeek 任务才能升级到千问 max，GLM 等其他模型不进入升级链。`,
        });
      } else {
        const safeFrom = sanitizePromptConfigText(fromModel);
        const candidates = filterMatchingCandidates(catalog.models, fromModel);
        const declared = new Set<string>();
        for (const candidate of candidates) {
          for (const level of candidate.thinkingOptionIds) {
            const clean = typeof level === "string" ? level.trim() : "";
            if (clean) declared.add(clean);
          }
        }
        // d. 实际声明的最高档 + 正常结束至少两轮；旧记录缺字段/目录无法证明都不猜测。
        if (candidates.length === 0) {
          missing.push({
            code: "d",
            detail: `d. 实时模型目录中未找到原任务目标 DeepSeek 模型 ${safeFrom}，无法核实其实际声明的最高档，按无法证明处理。`,
          });
        } else if (declared.size === 0) {
          missing.push({
            code: "d",
            detail: `d. 实时模型目录中 DeepSeek 模型 ${safeFrom} 未声明任何可用的推理档位，无法证明曾在实际声明的最高档上正常结束至少两轮。`,
          });
        } else {
          const highest = resolveHighestThinkingOption({ thinkingOptionIds: [...declared] });
          if (!Array.isArray(source.rounds)) {
            missing.push({
              code: "d",
              detail: `d. 原任务记录缺少逐轮推理等级与结局（旧记录无法证明曾在 ${safeFrom} 实际声明的最高档 ${sanitizePromptConfigText(highest)} 上正常结束至少两轮；不猜测旧轮次）。`,
            });
          } else {
            const unknownCompleted = source.rounds.filter(
              (round) => round && round.outcome === "completed" && round.thinkingUnknown === true,
            ).length;
            const completedAtHighest = source.rounds.filter(
              (round) => round && round.outcome === "completed" && round.thinkingUnknown !== true && typeof round.thinkingOptionId === "string" && round.thinkingOptionId === highest,
            ).length;
            if (completedAtHighest < ESCALATION_REQUIRED_COMPLETED_ROUNDS) {
              const unknownNote = unknownCompleted > 0
                ? `其中 ${unknownCompleted} 轮的实际推理等级未知（旧记录未持久化实际等级，不猜测为最高档），不计入最高档正常结束轮数。`
                : "";
              missing.push({
                code: "d",
                detail: `d. 原任务在模型 ${safeFrom} 实际声明的最高档 ${sanitizePromptConfigText(highest)} 上正常结束 ${completedAtHighest} 轮，未达到至少 2 轮（须在该最高档上正常结束至少两轮；非最高档轮次不计；限流、断网、取消、报错轮次不计）。${unknownNote}`,
              });
            }
          }
        }
      }
      // e. 未曾升级过；并发同时到达的第二个请求会在 #admit 临界区再次命中同一判断。
      if (this.#hasEscalationFrom(source.jobId)) {
        missing.push({ code: "e", detail: "e. 原任务已经升级过，不能重复创建升级任务（并发请求同样只允许一个升级任务）。" });
      }
    }
    if (missing.length > 0) return { ok: false, result: this.#escalationRejected(rawFrom, missing) };
    return {
      ok: true,
      info: {
        fromJobId: source!.jobId,
        fromModel: String(source!.targetModel).trim(),
        reason: sanitizeEscalationReason(rawReason),
      },
    };
  }

  async dispatchJob(input: DispatchInput, context: AgentToolContext, settings: OrchestratorSettingsValues): Promise<DispatchResult> {
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    if (context.signal?.aborted) return { status: "canceled", message: "任务在开始调度前已被取消。" };
    if (this.#store.isDegraded) return this.#degraded("dispatch") as DispatchResult;

    const metadata = context.agent.metadata ?? {};
    if (context.agent.parentAgentId || metadata["dsh-orchestrator.role"] === "worker" || metadata["dsh-orchestrator.managed"] === true) {
      return { status: "rejected", message: "DSH 子代理或嵌套子代理禁止再次派发任务，请直接完成当前任务。" };
    }

    const target = await this.#resolveTarget({ paseo: context.paseo, context, cwd: input.cwd, workspaceId: input.workspaceId });
    // 派单 144-A DSH04：越界/跨工作区等拒绝原因进入工具成功结果前走显示级全路径脱敏；
    // 判界逻辑已在上方用原始 path/root 完成，这里仅处理最终展示文本（保留固定原因与工作区 id）。
    // target.message is already built from sanitized errorMessage/display funnels; the final path
    // mask preserves the established rejection shape (140-A wiring contract).
    if (target.kind === "rejected") return { status: "rejected", message: redactAbsolutePaths(target.message) };

    let catalog = await this.#fetchCatalog(context.paseo, { cwd: target.cwd, signal: context.signal });
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    if (context.signal?.aborted) return { status: "canceled", message: "任务在读取 DSH 模型列表后已被取消。" };
    if (this.#store.isDegraded) return this.#degraded("dispatch") as DispatchResult;

    // 派单 141：input.model 是已废弃的兼容入参，故意不读取——旧调用传 qwen/glm 也不改变实际模型。
    // 程序从实时目录锁定 DeepSeek（设置指定可用 DeepSeek 优先，否则取最新），只让调用方决定思考档位。
    // 派单 166（R65）：唯一例外是显式传入 escalateFromJobId 的难题升级——先过程序核验，再解析实时
    // 目录最新千问 max；核验失败绝不回落 DeepSeek，也不接受调用方自选模型。
    const priorityCsv = this.#effectiveSupplierPriority(settings);
    const escalationRequested = input.escalateFromJobId !== undefined && input.escalateFromJobId !== null;
    let escalation: EscalationRequestInfo | null = null;
    if (escalationRequested) {
      const validation = this.#validateEscalationRequest(input, context, catalog);
      if (!validation.ok) return validation.result;
      escalation = validation.info;
    }
    const effectiveRequestedThinking: ThinkingLevel = normalizeSchedulingRequestedThinking(input.thinkingOptionId);
    let scheduling: SchedulingModelResolution;
    let effectiveTargetModel: string;
    let candidates: DshModelCandidate[];
    let catalogRefreshed = false;
    if (escalation) {
      scheduling = this.#resolveSchedulingTarget(catalog.models, { family: "qwen-max" });
      if (!scheduling.modelName) {
        catalogRefreshed = true;
        catalog = await this.#fetchCatalog(context.paseo, { cwd: target.cwd, forceRefresh: true, signal: context.signal });
        if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
        if (context.signal?.aborted) return { status: "canceled", message: "任务在强制刷新 DSH 模型目录时已被取消。" };
        if (this.#store.isDegraded) return this.#degraded("dispatch") as DispatchResult;
        scheduling = this.#resolveSchedulingTarget(catalog.models, { family: "qwen-max" });
      }
      if (!scheduling.modelName) return this.#escalationUnavailable(escalation.fromJobId, catalog.error);
      effectiveTargetModel = scheduling.modelName;
      candidates = filterMatchingCandidates(catalog.models, effectiveTargetModel, priorityCsv);
      if (!candidates.length) return this.#escalationUnavailable(escalation.fromJobId, catalog.error);
    } else {
      scheduling = this.#resolveSchedulingTarget(catalog.models);
      effectiveTargetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
      candidates = scheduling.modelName ? filterMatchingCandidates(catalog.models, scheduling.modelName, priorityCsv) : [];
      if (!candidates.length) {
        catalogRefreshed = true;
        catalog = await this.#fetchCatalog(context.paseo, { cwd: target.cwd, forceRefresh: true, signal: context.signal });
        if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
        if (context.signal?.aborted) return { status: "canceled", message: "任务在强制刷新 DSH 模型目录时已被取消。" };
        if (this.#store.isDegraded) return this.#degraded("dispatch") as DispatchResult;
        scheduling = this.#resolveSchedulingTarget(catalog.models);
        effectiveTargetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
        candidates = scheduling.modelName ? filterMatchingCandidates(catalog.models, scheduling.modelName, priorityCsv) : [];
      }
      if (!candidates.length) {
        return {
          status: "no_models", targetModel: effectiveTargetModel, discoveryError: catalog.error,
          message: this.#schedulingNoModelsMessage(scheduling, catalog.error, false),
        };
      }
    }

    const triedModelIds: string[] = [];
    let retriedStale = false;

    for (;;) {
      if (context.signal?.aborted) return { status: "canceled", message: "任务在分配供应商时已被取消。" };
      const jobId = this.#randomId();
      // 240-O R106 D6: prior never-run escalation attempts of the same source that this new task
      // replaces. Remembered so a definite failure/removal of the new task can roll the marks back.
      let supersededMarks: Array<{ jobId: string; previousReplacedBy: string | undefined; previousUpdatedAt: number }> = [];
      const rollbackSupersededMarks = () => {
        for (const mark of supersededMarks) {
          const current = this.#store.getJob(mark.jobId);
          if (!current) continue;
          // CAS guard: only undo the exact marker this retry wrote, never a newer owner's mark.
          if (current.replacedBy !== jobId) continue;
          if (mark.previousReplacedBy === undefined) delete current.replacedBy;
          else current.replacedBy = mark.previousReplacedBy;
          current.updatedAt = mark.previousUpdatedAt;
          this.#store.upsertJob(current);
        }
        supersededMarks = [];
      };
      // Removal of a failed retry and rollback of its superseded marks happen in one chain-lock
      // critical section so a followup can only ever observe "new task exists + marks present" or
      // "new task absent + marks rolled back", never a dangling marker pointing at a missing task.
      const discardFailedRetry = async (): Promise<void> => {
        const discard = () => {
          this.#store.removeJob(jobId);
          rollbackSupersededMarks();
        };
        if (escalation) await this.#withEscalationChainLock(escalation.fromJobId, discard);
        else discard();
      };
      const admitOnce = () => this.#admit({
          parentAgentId: context.agent.id,
          jobId,
          candidates,
          excluded: new Set(triedModelIds),
          onAdmitted: (picked) => {
            if (escalation) {
              // 并发互斥：同一原任务的升级任务只允许存在一个。此判断与 #store.upsertJob 同在
              // #withSelectionLock 临界区内，后到的并发请求必定看到先到者已写入内存的升级任务。
              if (this.#hasEscalationFrom(escalation.fromJobId)) {
                throw new EscalationConflictError({ code: "e", detail: "e. 原任务已经升级过，不能重复创建升级任务（并发请求同样只允许一个升级任务）。" });
              }
              const latestSource = this.#store.getJob(escalation.fromJobId);
              if (!latestSource || latestSource.parentAgentId !== context.agent.id) {
                throw new EscalationConflictError({ code: "a", detail: "a. 原任务不存在或不属于当前父会话。" });
              }
              if (latestSource.phase.kind !== "terminal") {
                throw new EscalationConflictError({ code: "b", detail: `b. 原任务尚未结束（当前阶段：${latestSource.phase.kind}），仍在运行或取消归档中，须等待其结束后再申请升级。` });
              }
              if (!latestSource.targetModel || !isDeepSeekModelName(latestSource.targetModel)) {
                throw new EscalationConflictError({ code: "c", detail: "c. 原任务目标模型已不是 DeepSeek，只有 DeepSeek 任务才能升级到千问 max。" });
              }
            }
            const attempt = this.#makeAttempt(
              picked.candidate, 1, this.#providerId, `dsh-orch:prompt:${jobId}:1`, picked.breakerTripCount, picked.isProbe, picked.now,
              resolveSchedulingThinkingOption(effectiveRequestedThinking, picked.candidate),
            );
            const created: ManagedJob = {
              jobId, title: input.title.trim() || "DSH 子任务", prompt: input.prompt, originalPrompt: input.prompt,
              followupHistory: [], followupCount: 0, parentAgentId: context.agent.id, workspaceId: target.workspaceId, cwd: target.cwd,
              targetModel: effectiveTargetModel, requestedThinkingOptionId: effectiveRequestedThinking,
              rounds: [],
              ...(escalation ? { escalation: { fromJobId: escalation.fromJobId, fromModel: escalation.fromModel, reason: escalation.reason, at: picked.now } } : {}),
              attempts: 1, triedModelIds: [picked.candidate.modelId],
              triedSuppliers: [picked.candidate.supplier], lastError: null, createdAt: picked.now, updatedAt: picked.now,
              phase: { kind: "spawning", attempt, reason: "initial", recheckAt: null },
            };
            if (escalation) {
              // 240-O R106 D6: this retry supersedes every older terminal attempt for the same
              // source job that never actually ran. Persist replacedBy in the same save as the
              // new task so a later followup can never revive the old attempt (also after restart).
              for (const prior of this.#store.listJobs()) {
                if (prior.jobId === created.jobId) continue;
                if (prior.escalation?.fromJobId !== escalation.fromJobId) continue;
                if (this.#escalationAttemptOccupies(prior)) continue;
                supersededMarks.push({ jobId: prior.jobId, previousReplacedBy: prior.replacedBy, previousUpdatedAt: prior.updatedAt });
                prior.replacedBy = created.jobId;
                prior.updatedAt = picked.now;
                this.#store.upsertJob(prior);
              }
            }
            this.#store.upsertJob(created);
            this.#spawning.add(created.jobId);
            return created;
          },
        });
      // DSH-06：升级准入与同一原任务的 followup/重置共用原 jobId 锁。预校验发生在 catalog await
      // 之前，拿到锁后必须重新全量核验，再在锁内进入 #admit；否则终态源任务可能在窗口内被
      // 并发返工改回 running，导致候选探针租约先被本请求 claim 又在 onAdmitted 抛 b 的场景。
      // 锁顺序始终是 jobLock → selectionLock（与 followupJob 一致），不会反向死锁。
      const begun = await (escalation
        ? this.#withJobLock(escalation.fromJobId, async () => {
            const revalidated = this.#validateEscalationRequest(input, context, catalog);
            if (!revalidated.ok) return { kind: "revalidation_rejected" as const, result: revalidated.result };
            // 240-DO-r116 F-01: marking prior attempts replacedBy and admitting the new escalation
            // are serialized with every followup revival commit on the same chain mutex.
            return this.#withEscalationChainLock(escalation.fromJobId, admitOnce);
          })
        : admitOnce()
      ).catch((error: unknown) => {
        if (error instanceof EscalationConflictError) return { kind: "escalation_conflict" as const, condition: error.condition };
        throw error;
      });

      if (begun.kind === "stale") {
        throw new Error("dsh-orchestrator has been disposed.");
      }
      if (begun.kind === "recheck_rejected") {
        throw new Error("unexpected admission recheck rejection on dispatch");
      }
      if (begun.kind === "revalidation_rejected") {
        return begun.result;
      }
      if (begun.kind === "escalation_conflict") {
        return this.#escalationRejected(escalation?.fromJobId ?? "", [begun.condition]);
      }
      if (begun.kind === "rate_limited") {
        return { status: "rate_limited", limit: MAX_INFLIGHT, message: `当前主会话已有 ${MAX_INFLIGHT} 个在途 DSH 任务，已达并发上限。请等待完成回调后再派发，或由你直接处理。` };
      }
      if (begun.kind === "none") {
        if (!retriedStale && this.#store.listJobs().some((job) => job.phase.kind === "running")) {
          retriedStale = true;
          await this.reconcile(context.paseo, settings, { force: true, allowFailover: true, signal: context.signal });
          continue;
        }
        if (!catalogRefreshed) {
          catalogRefreshed = true;
          catalog = await this.#fetchCatalog(context.paseo, { cwd: target.cwd, forceRefresh: true, signal: context.signal });
          if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
          if (context.signal?.aborted) return { status: "canceled", message: "任务在强制刷新 DSH 模型目录时已被取消。" };
          if (this.#store.isDegraded) return this.#degraded("dispatch") as DispatchResult;
          scheduling = this.#resolveSchedulingTarget(catalog.models, escalation ? { family: "qwen-max" } : undefined);
          effectiveTargetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
          candidates = scheduling.modelName ? filterMatchingCandidates(catalog.models, scheduling.modelName, priorityCsv) : [];
          if (escalation) {
            if (!scheduling.modelName || !candidates.length) return this.#escalationUnavailable(escalation.fromJobId, catalog.error);
          } else if (!candidates.length) {
            return {
              status: "no_models", targetModel: effectiveTargetModel, discoveryError: catalog.error,
              message: this.#schedulingNoModelsMessage(scheduling, catalog.error, true),
            };
          }
          continue;
        }
        return this.#noCandidate(candidates, new Set(triedModelIds), effectiveTargetModel, false, Boolean(escalation));
      }

      const { extra: job, picked, epoch } = begun;
      const epochStale = (): boolean => this.#disposed || epoch !== this.#resetEpoch;
      const thinkingOptionId = resolveSchedulingThinkingOption(effectiveRequestedThinking, picked.candidate);
      // DSH06：明确不支持推理时任务记录也不保留名义 high 请求档，只以 runtime.thinkingEnabled=false 落盘。
      if (thinkingOptionId === null) delete job.requestedThinkingOptionId;
      try {
        await this.#store.save(picked.now);
      } catch (error) {
        this.#spawning.delete(job.jobId);
        this.#releaseAdmission(job.jobId, epoch);
        // A reset during the save already wiped the store: never write the pre-reset job or a
        // stale breaker release back into it, and cancel cleanly instead of surfacing the
        // generation-changed write abort.
        if (epochStale()) {
          return { status: "canceled", message: "任务在派发落盘期间因状态重置已取消。" };
        }
        await discardFailedRetry();
        this.#store.releaseProbe(picked.candidate.modelId, job.jobId);
        throw error;
      }
      if (epochStale()) {
        this.#spawning.delete(job.jobId);
        this.#releaseAdmission(job.jobId, epoch);
        return { status: "canceled", message: "任务在派发落盘期间因状态重置已取消。" };
      }

      try {
        const handle = await this.#spawnChild({
          paseo: context.paseo, job, attempt: (job.phase as Extract<JobPhase, { kind: "spawning" }>).attempt,
          candidate: picked.candidate,
          settings,
          requestedThinking: effectiveRequestedThinking,
          cwd: target.cwd, workspaceId: target.workspaceId,
          useWorkspace: target.useWorkspace, title: job.title, prompt: job.prompt, signal: context.signal,
        });
        if (epochStale()) {
          // The reset wiped the store while the child was being created: release the probe lease
          // and archive the orphan instead of binding it to a job that no longer exists.
          this.#store.releaseProbe(picked.candidate.modelId, job.jobId);
          await this.#archiveAgent(context.paseo, handle.id);
          return { status: "canceled", message: "任务在创建子代理期间因状态重置已取消。" };
        }
        job.phase = {
          kind: "running",
          runtime: { childAgentId: handle.id, providerId: this.#providerId, modelId: picked.candidate.modelId, supplier: picked.candidate.supplier, ...thinkingRuntimeFields(thinkingOptionId) },
          activeAttempt: (job.phase as Extract<JobPhase, { kind: "spawning" }>).attempt,
          resumeMessageId: null, resumeSendUnconfirmed: false, afterSeq: null, priorTurnIds: [], pendingTimelineCheck: false, recheckAt: null,
        };
        // 派单 166 发版前补丁：create 已返回 handle，子会话真实绑定且首个提示已交付（可靠持久证据）。
        job.firstPromptDelivered = true;
        job.updatedAt = this.#now();
        await this.#commitJob(job, "dispatched job", true, epoch);
        if (epochStale()) {
          await this.#archiveAgent(context.paseo, handle.id);
          return { status: "canceled", message: "任务在创建子代理期间因状态重置已取消。" };
        }
        this.#consumeEarlyTurn(job.jobId, epoch);
        return {
          status: "dispatched", jobId: job.jobId, agentId: handle.id, supplier: picked.candidate.supplier,
          modelId: picked.candidate.modelId, model: picked.candidate.modelName, modelName: picked.candidate.modelName,
          targetModel: picked.candidate.modelName, thinkingOptionId, thinkingEnabled: thinkingOptionId !== null, autoAccept: settings.autoAccept, isProbe: picked.isProbe,
          ...(job.escalation ? { escalation: { ...job.escalation } } : {}),
        };
      } catch (error) {
        if (epochStale()) {
          // A reset during the spawn invalidates both the canceling record and any breaker
          // write-back: the freshly cleared store must not receive either.
          return { status: "canceled", message: "任务在创建子代理期间因状态重置已取消。" };
        }
        const aborted = this.#disposed || context.signal?.aborted;
        const uncertain = isUncertainTransportError(error) || isAbortError(error);
        const now = this.#now();
        if (aborted || uncertain) {
          // Never delete a record when the child may exist: hand it to the reconciler.
          job.phase = { kind: "canceling", childAgentId: null, runtime: null, pendingArchiveChildIds: [], recheckAt: now + 5_000 };
          job.lastError = errorMessage(error);
          job.updatedAt = now;
          // The spawn may have claimed a half-open probe; a retained canceling record must
          // release it immediately instead of waiting for reconcile to sweep the breaker.
          this.#store.releaseProbe(picked.candidate.modelId, job.jobId);
          await this.#commitJob(job, "dispatch uncertain spawn retained", true, epoch);
          if (aborted) {
            return { status: "canceled", archivePending: true, message: "任务在创建子代理时被取消或遇到传输异常；已保留跟踪记录，后续对账会自动找回并归档可能已创建的会话。" };
          }
          throw error;
        }
        await discardFailedRetry();
        this.#earlyTurnJobs.delete(job.jobId);
        this.#store.releaseProbe(picked.candidate.modelId, job.jobId);
        const kind = classifySupplierFailure({ message: classifyErrorMessage(error) });
        if (kind === "none") {
          await this.#persistSafe(now, "dispatch failed removal");
          throw error;
        }
        this.#recordFailure(picked.candidate, kind, rawErrorMessage(error), now);
        triedModelIds.push(picked.candidate.modelId);
        await this.#persistSafe(now, "dispatch spawn breaker");
        this.#onChanged?.();
      } finally {
        this.#spawning.delete(job.jobId);
        this.#releaseAdmission(job.jobId, epoch);
      }
    }
  }

  /**
   * Best-effort user-facing push for events the user must know about (dead-lettered parent
   * notification, all-suppliers-exhausted terminal). Fire-and-forget by design: Paseo's official
   * notification plan owns dedup/rate limiting and mobile push routing, and a send failure must
   * never block or roll back the durable job transition. `key` is stable per job generation so
   * recovery retries cannot re-push the same event inside the 60s dedup window; `open` points at
   * the parent agent that owns the task.
   */
  #notifyUser(input: { title: string; body: string; key: string; agentId: string }): void {
    const notifications = this.#userNotifications;
    if (this.#disposed || !notifications || !input.agentId) return;
    // 240-DO-r116 F-02: user-facing push is a display error exit; redact the finished body/title
    // through the shared credential funnel (covers errors embedded by any caller).
    const safeTitle = sanitizeDisplayText(input.title);
    const safeBody = sanitizeDisplayText(input.body);
    void notifications
      .send({ title: safeTitle, body: safeBody, key: input.key, open: { type: "agent", agentId: input.agentId } })
      .catch((error) => console.warn(`[dsh-orchestrator] Failed to send user notification: ${sanitizeLogText(errorMessage(error))}`));
  }

  async #deadLetterNotification(job: ManagedJob, pending: { lastError: string | null }, expectedEpoch?: number, signal?: AbortSignal): Promise<false> {
    const phase = job.phase;
    if (phase.kind !== "terminal") return false;
    if (this.#disposed || signal?.aborted || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return false;
    phase.notificationFailedAt = this.#now();
    phase.notificationError = pending.lastError ? sanitizeStoredErrorText(pending.lastError) : "父代理通知重试次数已达上限";
    phase.notification = null;
    this.#clearNotifyTimer(job.jobId);
    await this.#commitJob(job, "notification dead letter", true, expectedEpoch);
    if (this.#disposed || signal?.aborted) return false;
    // The parent agent never received the terminal callback: surface the dead letter to the user
    // directly so the task result is not silently lost.
    this.#notifyUser({
      title: "DSH 子任务通知投递失败",
      body: `任务「${sanitizePromptConfigText(job.title)}」的结果通知多次投递失败（死信），父会话未收到回调：${sanitizePromptConfigText(sanitizeDisplayText(phase.notificationError ?? ""))}。请打开会话手动确认任务结果。`,
      key: `dsh-orch:dead-letter:${job.jobId}:r${job.followupCount}`,
      agentId: job.parentAgentId,
    });
    return false;
  }

  async #deliverNotification(job: ManagedJob, paseo: PaseoApi, expectedEpoch?: number, signal?: AbortSignal): Promise<boolean> {
    const phase = job.phase;
    if (phase.kind !== "terminal" || !phase.notification) return false;
    if (this.#disposed || signal?.aborted || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return false;
    const pending = phase.notification;
    if (pending.attempts >= MAX_NOTIFY_ATTEMPTS) {
      return this.#deadLetterNotification(job, { lastError: pending.lastError }, expectedEpoch, signal);
    }

    try {
      const sent = await raceTimeout(
        paseo.agents.ref(pending.parentAgentId).send(pending.text, {
          sourceAgentId: pending.sourceAgentId,
          activeTurnBehavior: "queue",
          messageId: pending.messageId,
        }),
        this.#timeouts.send,
      );
      if (sent === null) throw new Error("notify parent agent timed out");
    } catch (error) {
      if (this.#disposed || signal?.aborted || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return false;
      pending.attempts += 1;
      pending.lastAttemptAt = this.#now();
      pending.lastError = errorMessage(error);
      if (pending.attempts >= MAX_NOTIFY_ATTEMPTS) {
        return this.#deadLetterNotification(job, { lastError: pending.lastError }, expectedEpoch, signal);
      }
      await this.#commitJob(job, "notification retry", false, expectedEpoch);
      const delay = this.#notifyRetryDelays[pending.attempts - 1];
      if (delay !== undefined && !this.#disposed && !signal?.aborted && (expectedEpoch === undefined || expectedEpoch === this.#resetEpoch)) {
        this.#scheduleNotificationRetry(job.jobId, delay, paseo, expectedEpoch);
      }
      return false;
    }

    if (this.#disposed || signal?.aborted || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return false;
    phase.notification = null;
    this.#clearNotifyTimer(job.jobId);
    await this.#commitJob(job, "notification delivered", true, expectedEpoch);
    return true;
  }

  #scheduleNotificationRetry(jobId: string, delayMs: number, fallbackPaseo?: PaseoApi, expectedEpoch?: number): void {
    if (this.#disposed || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return;
    this.#clearNotifyTimer(jobId);
    const timer = setTimeout(() => {
      this.#notifyTimers.delete(jobId);
      if (this.#disposed || (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch)) return;

      const deliverOnce = async (activePaseo: PaseoApi, signal?: AbortSignal): Promise<void> => {
        const epoch = this.#resetEpoch;
        await this.#withJobLock(jobId, async () => {
          // The connection budget may have expired while this delivery waited for the job lock
          // (or the plugin was disposed / the state was reset). Never burn an attempt on a
          // dead/aborted handle or resurrect a pre-reset job.
          if (this.#disposed || signal?.aborted || epoch !== this.#resetEpoch) return;
          const job = this.#store.getJob(jobId);
          if (!job || job.phase.kind !== "terminal" || !job.phase.notification) return;
          await this.#deliverNotification(job, activePaseo, epoch, signal);
        });
      };

      const handOffIfStillPending = (): void => {
        if (this.#disposed || this.#notifyTimers.has(jobId)) return;
        const job = this.#store.getJob(jobId);
        if (!job || job.phase.kind !== "terminal" || !job.phase.notification) return;
        // Local timer backoff finished or connection acquisition failed; hand the long tail to the
        // outer recovery scheduler, which owns the 1.5s -> 60s escalation and watchdog wake-up.
        this.#onChanged?.();
      };

      // Never reuse a PaseoApi from an earlier attempt: the host may already have closed that
      // connection, and a short-lived `withPaseoApi` handle is invalid outside its callback.
      if (this.#daemon.withPaseoApi) {
        void this.#daemon
          .withPaseoApi((activePaseo, signal) => deliverOnce(activePaseo, signal), { timeoutMs: this.#timeouts.create })
          .catch((error) => console.error(`[dsh-orchestrator] Failed to retry parent notification via fresh connection: ${sanitizeLogText(errorMessage(error))}`))
          .finally(handOffIfStillPending);
        return;
      }

      // Only a pure unit-test stub without `withPaseoApi` may reuse the fallback handle.
      if (!fallbackPaseo) {
        handOffIfStillPending();
        return;
      }
      void deliverOnce(fallbackPaseo)
        .catch((error) => console.error(`[dsh-orchestrator] Failed to retry parent notification: ${sanitizeLogText(errorMessage(error))}`))
        .finally(handOffIfStillPending);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.#notifyTimers.set(jobId, timer);
  }

  /** The single terminal transition and outbox enqueue: durable state strictly precedes delivery. */
  async #terminateJob(params: {
    job: ManagedJob;
    status: Exclude<JobStatus, "running">;
    nowMs?: number;
    lastError?: string | null;
    notification?: { sourceAgentId: string; text: string } | null;
    paseo?: PaseoApi;
    beforeSave?: () => void;
    /** Epoch captured by the calling long-running coroutine; a reset invalidates this transition. */
    expectedEpoch?: number;
    /** R224: per-call recovery budget. Abort before the durable transition skips all stale commits/notifications. */
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; delivered: boolean }> {
    const job = params.job;
    if (this.#disposed || params.signal?.aborted || (params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch)) {
      return { ok: false, delivered: false };
    }
    if (job.phase.kind === "terminal") return { ok: false, delivered: false };
    this.#unreadableSince.delete(job.jobId);
    this.#earlyTurnJobs.delete(job.jobId);

    const nowMs = params.nowMs ?? this.#now();
    const previousPhase = structuredClone(job.phase);
    const previousRuntime = runtimeOf(job);
    const previousError = job.lastError;
    const previousUpdatedAt = job.updatedAt;
    const previousRounds = job.rounds ? job.rounds.map((round) => ({ ...round })) : undefined;
    const { ids, snapshot: beforeSnapshot } = this.#breakerSnapshot(job);
    this.#clearCloseTimer(job.jobId);
    this.#clearNotifyTimer(job.jobId);
    this.#store.releaseAllProbesForJob(job);
    params.beforeSave?.();
    // Probe release and beforeSave mutate breaker memory; the rollback CAS baseline must be taken
    // after those mutations (using the same merged ids) so a successful recordSuccess can actually
    // be reverted on save failure even when the release cleared the only id-scoped probe owner.
    const afterSnapshot = this.#store.snapshotBreakersForModels(ids);

    const notification = params.notification
      ? {
          parentAgentId: job.parentAgentId,
          sourceAgentId: params.notification.sourceAgentId,
          // 240-DO-r116-r2 R2-REG-01: only error/failure/exhausted/abnormal notifications pass the
          // full private-text redaction funnel. A completed turn's notification is the parent-facing
          // business delivery summary (agent final output) and must stay byte-for-byte verbatim —
          // paths, emails and example URLs in the delivered work are legitimate payload. Error-only
          // fields (job.lastError, notification.lastError, notificationError) remain sanitized below.
          text: params.status === "completed" ? params.notification.text : sanitizeDisplayText(params.notification.text),
          messageId: terminalMessageId(job, params.status),
          attempts: 0,
          lastAttemptAt: null,
          lastError: null,
        }
      : null;
    job.phase = { kind: "terminal", status: params.status, runtime: previousRuntime, finishedAt: nowMs, notification, notificationFailedAt: null, notificationError: null };
    // Redact with the shared mode=all credential funnel BEFORE capping (never a bare slice).
    if (params.lastError !== undefined) job.lastError = params.lastError === null ? null : sanitizeStoredErrorText(params.lastError);
    // 派单 166（R65）：每次终态结算记录这一轮实际应用的推理档位与结局；旧任务若原本没有
    // rounds 字段，也从本轮开始如实累计新观察到的轮次，不追溯猜测旧轮次。
    // 发版前补丁：从未绑定子会话的创建失败/取消也会在此写一条 {thinkingOptionId:null,
    // outcome:"canceled"|"failed"} 的结算记录供审计；升级占用判断见 #escalationAttemptOccupies，
    // 绝不拿 rounds.length 或文本猜测“千问是否真正运行过”。
    job.rounds = [
      ...(previousRounds ?? []),
      {
        round: (previousRounds?.length ?? 0) + 1,
        ...roundThinkingFields(previousRuntime),
        outcome: params.status,
      },
    ];
    job.updatedAt = nowMs;
    this.#store.upsertJob(job);

    try {
      await this.#store.save(nowMs);
      this.#saveFailures.delete(job.jobId);
    } catch (error) {
      // A reset during the save also invalidates the rollback: the cleared store must not receive
      // the pre-reset job again, and no recheck backoff may be re-armed for it.
      if (this.#disposed || (params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch)) {
        return { ok: false, delivered: false };
      }
      job.phase = previousPhase;
      job.lastError = previousError;
      job.updatedAt = previousUpdatedAt;
      if (previousRounds === undefined) delete job.rounds;
      else job.rounds = previousRounds;
      for (const modelId of ids) {
        this.#store.restoreBreakersCas(modelId, afterSnapshot[modelId], beforeSnapshot[modelId] ?? null);
      }
      const failures = (this.#saveFailures.get(job.jobId) ?? 0) + 1;
      this.#saveFailures.set(job.jobId, failures);
      if (job.phase.kind === "running") {
        job.phase.pendingTimelineCheck = true;
        const backoff = SAVE_BACKOFF_MS[failures - 1];
        job.phase.recheckAt = backoff === undefined ? null : nowMs + backoff;
        job.updatedAt = nowMs;
      }
      this.#store.upsertJob(job);
      this.#onChanged?.();
      return { ok: false, delivered: false };
    }

    // Every supplier for the job's target model is breaker-open and failover found no candidate:
    // the user must know the task stopped even when the parent agent is idle or away. Sent after
    // the durable terminal save so a rolled-back transition can never push a phantom exhaustion.
    if (params.signal?.aborted) return { ok: true, delivered: false };
    if (params.status === "all_exhausted" && !(params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch)) {
      const modelName = job.targetModel || parseDshModelEntry({ id: currentModelId(job) }).modelName;
      this.#notifyUser({
        title: "DSH 供应商全源耗尽",
        body: `任务「${sanitizePromptConfigText(job.title)}」的目标模型 ${sanitizePromptConfigText(modelName)} 全部供应商已熔断，自动切源未能完成。最近报错：${sanitizePromptConfigText(sanitizeDisplayText(job.lastError ?? ""))}。可在插件设置查看熔断状态、手动清除或等待自动恢复。`,
        key: `dsh-orch:all-exhausted:${job.jobId}:r${job.followupCount}`,
        agentId: job.parentAgentId,
      });
    }

    if (this.#disposed || params.signal?.aborted) return { ok: true, delivered: false };
    const delivered = notification && params.paseo ? await this.#deliverNotification(job, params.paseo, params.expectedEpoch, params.signal) : false;
    this.#onChanged?.();
    return { ok: true, delivered };
  }

  /** One terminal-completion settlement for turn hooks and reconciliation. */
  async #settleCompletedTurn(params: {
    job: ManagedJob;
    paseo: PaseoApi;
    childAgentId: string;
    inspection: Awaited<ReturnType<typeof inspectAttemptTimeline>>;
    reconciled: boolean;
    expectedEpoch?: number;
    signal?: AbortSignal;
  }): Promise<void> {
    if (this.#disposed || params.signal?.aborted || (params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch)) return;
    const now = this.#now();
    const attempt = activeAttemptOf(params.job);
    await this.#terminateJob({
      job: params.job,
      status: "completed",
      nowMs: now,
      expectedEpoch: params.expectedEpoch,
      signal: params.signal,
      notification: {
        sourceAgentId: params.childAgentId,
        text: buildCompletionNotificationBody({
          title: params.job.title,
          jobId: params.job.jobId,
          childAgentId: params.childAgentId,
          supplier: currentSupplier(params.job),
          attempts: params.job.attempts,
          followupCount: params.job.followupCount,
          summary: params.inspection?.summary ?? "",
          ...(params.reconciled ? { reconciled: true } : {}),
        }),
      },
      paseo: params.paseo,
      beforeSave: () => {
        if (!attempt) return;
        this.#store.recordSuccess(
          { modelId: attempt.modelId, supplier: attempt.supplier, modelName: params.job.targetModel || parseDshModelEntry({ id: attempt.modelId }).modelName },
          now,
          { jobId: params.job.jobId, expectedTripCount: attempt.breakerTripCount },
        );
      },
    });
  }

  /**
   * One failure settlement shared by turn hooks and reconciliation: switch when allowed, otherwise
   * terminate with the correct source-specific notification. Callers only classify.
   */
  async #settleObservedTurn(params: {
    job: ManagedJob;
    paseo: PaseoApi;
    settings: OrchestratorSettingsValues;
    childAgentId: string;
    inspection: Awaited<ReturnType<typeof inspectAttemptTimeline>>;
    combinedError: string;
    failureKind: FailureKind;
    allowFailover: boolean;
    signal?: AbortSignal;
    source: "turn" | "reconcile";
    preSwitchSeq?: number | null;
    failedTurnId?: string | null;
    /** False for background reconciliation: signal abort is a budget expiry, not a user cancel. */
    cancelOnAbort?: boolean;
    /** Epoch captured by the calling long-running coroutine; a reset invalidates this settlement. */
    expectedEpoch?: number;
  }): Promise<void> {
    const epoch = params.expectedEpoch ?? this.#resetEpoch;
    if (this.#disposed || params.signal?.aborted || epoch !== this.#resetEpoch) return;
    if (params.failureKind !== "none" && params.allowFailover) {
      await this.#failover({
        paseo: params.paseo,
        failedChildAgentId: params.childAgentId,
        job: params.job,
        settings: params.settings,
        targetModel: params.job.targetModel || parseDshModelEntry({ id: currentModelId(params.job) }).modelName || DEFAULT_TARGET_MODEL,
        requestedThinking: normalizeSchedulingRequestedThinking(params.job.requestedThinkingOptionId),
        failureKind: params.failureKind,
        combinedError: params.combinedError,
        preSwitchSeq: params.preSwitchSeq ?? maxEntrySeq(params.inspection?.rawEntries ?? []),
        failedTurnId: params.failedTurnId ?? params.inspection?.resolvedTurnId ?? null,
        retryAfterMs: extractRetryAfterMsFromText(params.combinedError),
        signal: params.signal,
        cancelOnAbort: params.cancelOnAbort,
        expectedEpoch: epoch,
      });
      if (this.#disposed || params.signal?.aborted || epoch !== this.#resetEpoch) return;
      return;
    }

    if (this.#disposed || params.signal?.aborted || epoch !== this.#resetEpoch) return;
    const skipped = params.failureKind === "none"
      ? "非额度任务错误，不触发熔断"
      : params.failureKind === "supplier_unavailable"
        ? "上游网络/网关不可达（当前 DSH 调度设置无效或尚未就绪，已跳过短冷却与自动切源）"
        : "当前 DSH 调度设置无效或尚未就绪，已跳过自动切源";
    const prefix = params.source === "turn" ? "DSH 子任务执行失败" : "DSH 子任务异常结束（对账补偿）";
    const lastError = params.failureKind === "none" ? params.combinedError : `${skipped}（原始报错：${params.combinedError}）`;
    await this.#terminateJob({
      job: params.job,
      status: "failed",
      nowMs: this.#now(),
      lastError,
      expectedEpoch: epoch,
      signal: params.signal,
      notification: {
        sourceAgentId: params.childAgentId,
        text: `[dsh-orchestrator] ${prefix}（${skipped}。任务：${params.job.title} | 供应商：${safeSupplier(params.job)}）：\n${sanitizeDisplayText(params.combinedError)}`,
      },
      paseo: params.paseo,
    });
  }

  #applyRunning(params: {
    job: ManagedJob;
    attempt: AttemptSpec;
    runtime: RuntimeBinding;
    resumeMessageId: string | null;
    afterSeq: number | null;
    priorTurnIds: string[];
    nowMs: number;
    /** A follow-up round's first hop starts a fresh tried history so sources that recovered to
     *  `closed` since an earlier round are not permanently excluded from later failover. */
    resetTriedModelIds?: boolean;
  }): void {
    const { job, attempt, runtime, nowMs } = params;
    // 进入 running 即已绑定真实子会话并交付首个提示；与 runtime 同一次落盘。
    job.firstPromptDelivered = true;
    job.phase = {
      kind: "running",
      runtime,
      activeAttempt: attempt,
      resumeMessageId: params.resumeMessageId,
      resumeSendUnconfirmed: false,
      afterSeq: params.afterSeq,
      priorTurnIds: [...new Set(params.priorTurnIds)],
      pendingTimelineCheck: false,
      recheckAt: null,
      truncatedRunningSince: null,
      truncatedRunningRechecks: 0,
    };
    job.attempts = Math.max(job.attempts, attempt.attempt);
    if (params.resetTriedModelIds) {
      job.triedModelIds = [attempt.modelId];
      job.triedSuppliers = [attempt.supplier];
    } else {
      if (!job.triedModelIds.includes(attempt.modelId)) job.triedModelIds.push(attempt.modelId);
      if (!job.triedSuppliers.includes(attempt.supplier)) job.triedSuppliers.push(attempt.supplier);
    }
    job.lastError = null;
    job.updatedAt = nowMs;
  }

  async #timelineTail(paseo: PaseoApi, childAgentId: string): Promise<{ afterSeq: number | null; priorTurnIds: string[] }> {
    try {
      // R219 D-A9: #timelineTail needs only the newest single bounded page and latest row. On
      // 0.23.0 hosts this consumes exactly the first pages() yield; older pages are never walked.
      const tail = await readLatestTimelineTailPage(paseo, childAgentId, { timeoutMs: this.#timeouts.timeline });
      let afterSeq: number | null = null;
      const priorTurnIds: string[] = [];
      for (const entry of tail?.entries ?? []) {
        if (typeof entry.seqEnd === "number" && (afterSeq === null || entry.seqEnd > afterSeq)) afterSeq = entry.seqEnd;
        if (typeof entry.turnId === "string" && entry.turnId) priorTurnIds.push(entry.turnId);
      }
      return { afterSeq, priorTurnIds: [...new Set(priorTurnIds)] };
    } catch {
      return { afterSeq: null, priorTurnIds: [] };
    }
  }

  /**
   * R224 r2 invariant 3: the single durable foreground-cancel commit for an attempt.
   * A foreground user cancellation (signal aborted while cancelOnAbort !== false) is NOT a
   * background recovery-budget expiry: it restores the pre-attempt follow-up fields, rolls the
   * attempt number back, releases every probe owned by the job and atomically persists
   * `canceling`, so the next reconcile archives any possibly-created child and settles `canceled`
   * (never `failed` with the creation-failure notification).
   */
  async #commitUserAbortedCancel(params: {
    job: ManagedJob;
    before: JobRollback;
    failedChildAgentId?: string;
    childAgentId?: string | null;
    error: string;
    expectedEpoch?: number;
  }): Promise<{ ok: false; aborted: true; canceled: boolean; error: string; classificationMessage: string }> {
    const { job, before } = params;
    const epochStale = (): boolean =>
      this.#disposed || (params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch);
    const errorText = errorMessage(params.error);
    const classificationMessage = rawErrorMessage(params.error);
    if (epochStale()) return { ok: false, aborted: true, canceled: false, error: "reset", classificationMessage };
    const chainRoot = job.escalation?.fromJobId ?? job.jobId;
    const childAgentId = params.childAgentId ?? null;
    let cancelSaveFailure: string | null = null;
    const committed = await this.#withEscalationChainLock(chainRoot, async () => {
      if (epochStale()) {
        cancelSaveFailure = "reset";
        return false;
      }
      const previous = snapshotJob(job);
      const { ids, snapshot: beforeBreakers } = this.#breakerSnapshot(job);
      const nowMs = this.#now();
      job.phase = {
        kind: "canceling",
        childAgentId,
        runtime: null,
        // Keep the historical pendingArchiveChildIds shape; reconcile archives the explicit
        // childAgentId (or scans by jobId when none was created yet).
        pendingArchiveChildIds: params.failedChildAgentId ? [params.failedChildAgentId] : [],
        recheckAt: nowMs + 5_000,
      };
      // A canceled follow-up must not leave a polluted counter/prompt/selection on the original job.
      job.followupCount = before.followupCount;
      job.followupHistory = before.followupHistory.map((entry) => ({ ...entry }));
      job.prompt = before.prompt;
      job.targetModel = before.targetModel;
      job.requestedThinkingOptionId = before.requestedThinkingOptionId;
      job.attempts = before.attempts;
      this.#store.releaseAllProbesForJob(job);
      const afterBreakers = this.#store.snapshotBreakersForModels(ids);
      job.lastError = errorText;
      job.updatedAt = nowMs;
      this.#store.upsertJob(job);
      try {
        await this.#store.save(nowMs);
      } catch (error) {
        if (epochStale()) {
          cancelSaveFailure = "reset";
          return false;
        }
        restoreJob(job, previous);
        for (const modelId of ids) {
          this.#store.restoreBreakersCas(modelId, afterBreakers[modelId], beforeBreakers[modelId] ?? null);
        }
        this.#store.upsertJob(job);
        cancelSaveFailure = errorMessage(error);
        return false;
      }
      return true;
    });
    if (committed) {
      this.#onChanged?.();
      return { ok: false, aborted: true, canceled: true, error: errorText, classificationMessage };
    }
    // R224 r3 suggestion-1: never report canceled:true when the durable canceling transition did
    // not commit (store.save failed or the epoch/reset invalidated it); callers must surface this.
    return {
      ok: false,
      aborted: true,
      canceled: false,
      error: cancelSaveFailure ?? errorText,
      classificationMessage,
    };
  }

  /** Tries the confirmed in-place path; returns false when a replacement child is required. */
  async #resumeInPlace(params: {
    job: ManagedJob;
    paseo: PaseoApi;
    childAgentId: string;
    candidate: DshModelCandidate;
    providerId: string;
    attempt: number;
    breakerTripCount: number;
    isProbe: boolean;
    /** Resolved level, or null when the candidate explicitly does not support reasoning. */
    thinkingOptionId: string | null;
    messageId: string;
    messageText: string;
    afterSeq: number | null;
    priorTurnIds: string[];
    switchedSupplier: boolean;
    /** Set when the caller explicitly changed model/thinking, so even an old runtime with no recorded
     *  thinking level gets the new config applied instead of being silently reused unchanged. */
    forceConfigApply?: boolean;
    followupUpdate?: FollowupUpdate;
    /** A follow-up round's first hop resets the tried history; intra-round failover keeps appending. */
    resetTriedModelIds?: boolean;
    signal?: AbortSignal;
    /**
     * True (default) for interactive dispatch/follow-up: an aborted signal means the user canceled.
     * False for background recovery: an aborted signal only means the connection budget expired,
     * which must never cancel or silently drop the job.
     */
    cancelOnAbort?: boolean;
    /** Epoch captured by the calling failover; a reset invalidates every write in this path. */
    expectedEpoch?: number;
    /**
     * 240-DO-r116 F-01: set by followupJob when this resume revives a terminal job. The root id
     * selects the escalation-chain mutex; the terminal→running commit then re-reads the live store
     * record under that mutex and refuses when a concurrent retry wrote `replacedBy`.
     */
    revivalRootJobId?: string;
  }): Promise<"resumed" | "fallback" | "replaced" | "canceled"> {
    const { job, paseo, candidate } = params;
    const epochStale = (): boolean =>
      this.#disposed || (params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch);
    if (epochStale() || params.signal?.aborted) return "fallback";
    this.#switching.add(job.jobId);
    // Once the daemon confirms the in-place switch, the child really runs this config. A later
    // write-ahead/send rollback must not report the stale pre-switch runtime for that same child.
    let appliedRuntime: RuntimeBinding | null = null;
    try {
      // Reusing the child must really apply BOTH a new model and a new reasoning level. A
      // thinking-only change (same model) still needs the in-place config apply; never ignore it.
      const previousRuntime = runtimeOf(job);
      const appliedThinking = previousRuntime?.thinkingOptionId;
      const desiredThinking = params.thinkingOptionId ?? undefined;
      const thinkingChanged = appliedThinking !== undefined && appliedThinking !== desiredThinking;
      if (params.switchedSupplier || thinkingChanged || params.forceConfigApply) {
        try {
          const switched = await raceTimeout(
            this.#daemon.switchAgentModelInPlace(params.childAgentId, candidate.modelId, params.thinkingOptionId),
            this.#timeouts.send,
          );
          // R224 r1 mandatory-1: a late switch success after the recovery budget aborted must not
          // mark the candidate as applied or commit any tp2 running/resume state.
          if (epochStale() || params.signal?.aborted) return "fallback";
          if (switched === null) {
            throw Object.assign(new Error("switch model timed out"), { code: "ETIMEDOUT" });
          }
          appliedRuntime = {
            childAgentId: params.childAgentId,
            providerId: params.providerId,
            modelId: candidate.modelId,
            supplier: candidate.supplier,
            ...thinkingRuntimeFields(params.thinkingOptionId),
          };
        } catch (error) {
          if (epochStale() || params.signal?.aborted) return "fallback";
          if (isAbortError(error) && !this.#disposed) {
            console.warn(
              `[dsh-orchestrator] In-place switch failed for ${params.childAgentId} -> ${candidate.supplier}; falling back to replacement: ${sanitizeLogText(errorMessage(error))}`,
            );
          }
          return "fallback";
        }
      }

      let before!: JobRollback;
      const chainRoot = params.revivalRootJobId ?? job.escalation?.fromJobId ?? job.jobId;
      // R224 r2 invariant 2: the unique irreversible commit point is a successful save INSIDE the
      // escalation-chain critical section. Abort/epoch guards run before any memory mutation
      // (zero mutation, zero ghost state); a failed save restores the full pre-mutation snapshot
      // and stays uncommitted; a successful save is final and must never be answered with
      // "fallback" just because the recovery signal aborted while the save was in flight.
      const commit = await this.#withEscalationChainLock(chainRoot, async () => {
        if (epochStale() || params.signal?.aborted) return { kind: "fallback" as const };
        if (params.revivalRootJobId) {
          // Atomic check-and-commit against the live record (never the stale object reference).
          const current = this.#store.getJob(job.jobId);
          if (current?.replacedBy) return { kind: "replaced" as const };
          if (!current || current.phase.kind !== "terminal") return { kind: "fallback" as const };
        }
        const snapshot = snapshotJob(job);
        const commitNow = this.#now();
        // If no config switch was applied in place (reusing the child as-is), keep the existing
        // runtime's thinking knowledge. In particular a legacy unknown binding must stay unknown
        // rather than being relabelled with a requested level that was never re-applied.
        const reusedThinkingFields = appliedRuntime ? thinkingRuntimeFields(params.thinkingOptionId) : preservedRuntimeThinkingFields(previousRuntime);
        this.#applyRunning({
          job,
          attempt: this.#makeAttempt(candidate, params.attempt, params.providerId, params.messageId, params.breakerTripCount, params.isProbe, commitNow, params.thinkingOptionId),
          runtime: {
            childAgentId: params.childAgentId,
            providerId: params.providerId,
            modelId: candidate.modelId,
            supplier: candidate.supplier,
            ...reusedThinkingFields,
          },
          resumeMessageId: params.messageId,
          afterSeq: params.afterSeq,
          priorTurnIds: params.priorTurnIds,
          nowMs: commitNow,
          resetTriedModelIds: params.resetTriedModelIds,
        });
        // R224 r3: the resume prompt is not delivered yet at the write-ahead commit point. Keep the
        // durable running/resumeMessageId state marked unconfirmed until send() explicitly succeeds.
        if (job.phase.kind === "running") job.phase.resumeSendUnconfirmed = true;
        // The follow-up counters/prompt land in the same durable write as the running phase.
        applyFollowupUpdate(job, params.followupUpdate);
        job.updatedAt = commitNow;
        if (params.cancelOnAbort === false && job.phase.kind === "running") {
          // R224: background recovery records the pending check in the write-ahead state itself,
          // so a budget abort during the send needs no post-abort stale commit to stay recoverable.
          job.phase.pendingTimelineCheck = true;
          job.phase.recheckAt = commitNow + TURN_RECHECK_MS;
        }
        this.#store.upsertJob(job);
        try {
          await this.#store.save(commitNow); // Write-ahead: the durable commit point.
        } catch (error) {
          if (epochStale()) return { kind: "reset" as const };
          // Save failed: nothing was committed. Roll memory back to the exact pre-mutation snapshot.
          restoreJob(job, snapshot);
          if (appliedRuntime && job.phase.kind === "terminal" && job.phase.runtime?.childAgentId === params.childAgentId) {
            job.phase.runtime = appliedRuntime;
          }
          this.#store.upsertJob(job);
          return { kind: "save_failed" as const, error };
        }
        return { kind: "committed" as const, before: snapshot, now: commitNow };
      });
      if (commit.kind === "replaced") return "replaced";
      if (commit.kind === "reset") return "fallback";
      if (commit.kind === "save_failed") {
        if (params.signal?.aborted) return "fallback";
        throw commit.error;
      }
      if (commit.kind !== "committed") return "fallback";
      before = commit.before;
      const foregroundCancel = params.cancelOnAbort !== false;
      const cancelForUserAbort = async (reason: unknown): Promise<"canceled"> => {
        const result = await this.#commitUserAbortedCancel({
          job,
          before,
          childAgentId: params.childAgentId,
          error: rawErrorMessage(reason),
          expectedEpoch: params.expectedEpoch,
        });
        if (!result.canceled) {
          throw new Error(`failed to persist user cancellation: ${result.error}`);
        }
        return "canceled";
      };
      if (epochStale()) return "resumed";
      // R224 r3 mandatory-1 scenario 1: store.save() completed but send() has NOT been initiated
      // yet and the signal aborted (including a synchronous lock-exit observer abort). Zero send
      // happened, so an unsent tp2 running/resumeMessageId must never be returned as "resumed".
      if (params.signal?.aborted) {
        if (foregroundCancel) return cancelForUserAbort("aborted");
        // Background recovery budget expiry in the save -> send gap: roll memory + disk back to
        // the exact pre-attempt snapshot and release this attempt's probe lease. The next recovery
        // retries cleanly instead of mistaking the old supplier's 429 for the current one.
        const committedSnapshot = snapshotJob(job);
        const { ids: breakerIds, snapshot: beforeBreakers } = this.#breakerSnapshot(job);
        this.#store.releaseProbe(candidate.modelId, job.jobId);
        const afterBreakers = this.#store.snapshotBreakersForModels(breakerIds);
        restoreJob(job, before);
        this.#store.upsertJob(job);
        try {
          await this.#store.save(this.#now());
        } catch {
          // Rollback was not durable: keep memory on the committed write-ahead so memory and disk
          // stay consistent; resumeSendUnconfirmed=true lets the next reconcile verify/redeliver.
          restoreJob(job, committedSnapshot);
          for (const modelId of breakerIds) {
            this.#store.restoreBreakersCas(modelId, afterBreakers[modelId], beforeBreakers[modelId] ?? null);
          }
          this.#store.upsertJob(job);
          return "resumed";
        }
        return "fallback";
      }
      // After a rollback to a terminal phase that still names the same child, keep the runtime the
      // daemon actually applied instead of resurrecting the stale pre-switch binding.
      const preserveAppliedRuntime = (): void => {
        if (appliedRuntime && job.phase.kind === "terminal" && job.phase.runtime?.childAgentId === params.childAgentId) {
          job.phase.runtime = appliedRuntime;
        }
      };
      try {
        const sent = await raceTimeout(
          paseo.agents.ref(params.childAgentId).send(params.messageText, {
            sourceAgentId: job.parentAgentId,
            activeTurnBehavior: "queue",
            messageId: params.messageId,
          }),
          this.#timeouts.send,
        );
        if (sent === null) throw Object.assign(new Error("resume send timed out"), { code: "ETIMEDOUT" });
      } catch (error) {
        if (epochStale()) return "resumed";
        if (params.signal?.aborted) {
          if (foregroundCancel) return cancelForUserAbort(error);
          // R224 r3 mandatory-1 scenario 2: the send was genuinely in flight when the background
          // recovery budget expired. Keep resumeSendUnconfirmed=true + resumeMessageId durable and
          // stop this round; the next reconcile verifies the timeline or redelivers idempotently.
          return "resumed";
        }
        if (isUncertainTransportError(error)) {
          job.lastError = errorMessage(error);
          job.updatedAt = this.#now();
          await this.#commitJob(job, "resume uncertain send retained", true, params.expectedEpoch);
          return "resumed";
        }
        // Definite rejection: undo mutations, but keep the probe lease in the calling attempt's
        // scope so the outer replacement inherit/releases it atomically instead of opening a
        // concurrent-probe window.
        restoreJob(job, before);
        preserveAppliedRuntime();
        await this.#commitJob(job, "resume rejected rollback", false, params.expectedEpoch);
        return "fallback";
      }
      if (epochStale()) return "resumed";
      if (foregroundCancel && params.signal?.aborted) return cancelForUserAbort("aborted");
      if (params.signal?.aborted) {
        // A background budget abort arrived while send() was in flight (even if the promise
        // resolved late): keep resumeSendUnconfirmed=true and let the next reconcile confirm
        // delivery from the timeline or redeliver idempotently.
        return "resumed";
      }
      // send() explicitly succeeded: clear the unconfirmed marker and persist it. If this save
      // fails, keep memory on the last durable (unconfirmed=true) value for the next reconcile.
      if (job.phase.kind === "running") {
        const confirmedAt = this.#now();
        job.phase.resumeSendUnconfirmed = false;
        job.updatedAt = confirmedAt;
        this.#store.upsertJob(job);
        try {
          await this.#store.save(confirmedAt);
        } catch {
          if (epochStale()) return "resumed";
          if (job.phase.kind === "running") {
            job.phase.resumeSendUnconfirmed = true;
            job.updatedAt = this.#now();
            this.#store.upsertJob(job);
          }
          return "resumed";
        }
      }
      this.#onChanged?.();
      return "resumed";
    } finally {
      this.#switching.delete(job.jobId);
      this.#clearCloseTimer(job.jobId);
    }
  }

  async #spawnReplacement(params: {
    job: ManagedJob;
    paseo: PaseoApi;
    failedChildAgentId: string;
    candidate: DshModelCandidate;
    providerId: string;
    attempt: number;
    breakerTripCount: number;
    isProbe: boolean;
    settings: Pick<OrchestratorSettingsValues, "autoAccept">;
    requestedThinking: ThinkingLevel;
    title: string;
    prompt: string;
    reason: "failover" | "followup";
    followupUpdate?: FollowupUpdate;
    /** A follow-up round's first hop resets the tried history; intra-round failover keeps appending. */
    resetTriedModelIds?: boolean;
    signal?: AbortSignal;
    /** See #resumeInPlace: false marks a background recovery budget, not a user cancellation. */
    cancelOnAbort?: boolean;
    /** Epoch captured by the calling failover; a reset invalidates every write in this path. */
    expectedEpoch?: number;
  }): Promise<{
    ok: boolean;
    newChildAgentId?: string;
    aborted?: boolean;
    /** R224 r3: false when a foreground-cancel transition failed to persist (never lie canceled). */
    canceled?: boolean;
    uncertain?: boolean;
    error?: string;
    /** 240-DO-r116 F-01: set when the live record was superseded before this revival committed. */
    replacedBy?: string;
    /** The live record is no longer terminal (another actor revived it); caller re-reads the store. */
    notTerminal?: boolean;
    /** Raw classification-only copy; never persisted or displayed. */
    classificationMessage?: string;
  }> {
    const { job, candidate, attempt } = params;
    const epochStale = (): boolean =>
      this.#disposed || (params.expectedEpoch !== undefined && params.expectedEpoch !== this.#resetEpoch);
    // R224 r2 invariant 3: two different abort signals with two different transitions.
    // - background recovery budget (cancelOnAbort === false): abort only this round, preserve the
    //   persisted active/spawning state for the next recovery pass;
    // - foreground user cancellation (cancelOnAbort !== false): durable userAborted -> canceling,
    //   never a stale spawning that later reports a creation failure to the parent.
    const isBackgroundRecovery = params.cancelOnAbort === false;
    if (epochStale()) return { ok: false, aborted: true, error: "reset" };
    if (params.signal?.aborted) {
      if (isBackgroundRecovery) return { ok: false, aborted: true, error: "recovery budget expired" };
      return this.#commitUserAbortedCancel({
        job,
        before: snapshotJob(job),
        failedChildAgentId: params.failedChildAgentId,
        error: "aborted",
        expectedEpoch: params.expectedEpoch,
      });
    }
    let before!: JobRollback;
    let spec!: AttemptSpec;
    let resolvedThinking: ReturnType<typeof resolveSchedulingThinkingOption> = null;
    const chainRoot = job.escalation?.fromJobId ?? job.jobId;
    // 240-DO-r116 F-01 + R224 r2 invariant 2: the spawning write-ahead is an atomic commit under
    // the escalation-chain mutex. Abort checks run before any memory mutation; a failed save
    // restores the full snapshot; only a successful save commits `spawning` and its attempt number.
    const commit = await this.#withEscalationChainLock(chainRoot, async () => {
      if (epochStale()) return { kind: "stale" as const };
      if (params.signal?.aborted) {
        return { kind: isBackgroundRecovery ? ("budget_aborted" as const) : ("user_aborted" as const) };
      }
      const current = this.#store.getJob(job.jobId);
      if (!current) return { kind: "missing" as const };
      if (current.replacedBy) return { kind: "replaced" as const, replacedBy: current.replacedBy };
      // Followup revives a terminal job; failover replaces a running child's binding in place.
      if (params.reason === "followup" && current.phase.kind !== "terminal") return { kind: "not_terminal" as const };
      const commitNow = this.#now();
      // params.requestedThinking is already job-scoped by the caller, so the replacement child keeps
      // the job's pinned reasoning level across failovers and follow-ups.
      const resolved = resolveSchedulingThinkingOption(params.requestedThinking, candidate);
      const attemptSpec = this.#makeAttempt(candidate, attempt, params.providerId, `dsh-orch:prompt:${job.jobId}:${attempt}`, params.breakerTripCount, params.isProbe, commitNow, resolved);
      const snapshot = snapshotJob(job);
      job.phase = {
        kind: "spawning",
        attempt: attemptSpec,
        replacingChildId: params.failedChildAgentId || undefined,
        reason: params.reason,
        // R224: background recovery arms a short recheck in the write-ahead state itself, so a
        // budget abort during directory/spawn needs no post-abort stale commit to be recoverable.
        recheckAt: isBackgroundRecovery ? commitNow + TURN_RECHECK_MS : null,
      };
      job.attempts = attempt;
      applyFollowupUpdate(job, params.followupUpdate);
      job.updatedAt = commitNow;
      this.#store.upsertJob(job);
      this.#spawning.add(job.jobId);
      try {
        await this.#store.save(commitNow);
      } catch (error) {
        if (epochStale()) return { kind: "stale" as const };
        restoreJob(job, snapshot);
        this.#store.upsertJob(job);
        this.#spawning.delete(job.jobId);
        return { kind: "save_failed" as const, error };
      }
      return { kind: "committed" as const, before: snapshot, now: commitNow, spec: attemptSpec, resolvedThinking: resolved };
    });
    if (commit.kind === "stale") return { ok: false, aborted: true, error: "reset" };
    if (commit.kind === "budget_aborted") return { ok: false, aborted: true, error: "recovery budget expired" };
    if (commit.kind === "user_aborted") {
      return this.#commitUserAbortedCancel({
        job,
        before: snapshotJob(job),
        failedChildAgentId: params.failedChildAgentId,
        error: "aborted",
        expectedEpoch: params.expectedEpoch,
      });
    }
    if (commit.kind === "missing") return { ok: false, notTerminal: true, error: "job record no longer exists" };
    if (commit.kind === "replaced") return { ok: false, replacedBy: commit.replacedBy, error: "job was superseded by a newer escalation retry" };
    if (commit.kind === "not_terminal") return { ok: false, notTerminal: true, error: "job is no longer terminal" };
    if (commit.kind === "save_failed") {
      if (params.signal?.aborted) {
        if (isBackgroundRecovery) {
          return { ok: false, aborted: true, error: errorMessage(commit.error), classificationMessage: rawErrorMessage(commit.error) };
        }
        return this.#commitUserAbortedCancel({
          job,
          before: snapshotJob(job),
          failedChildAgentId: params.failedChildAgentId,
          error: rawErrorMessage(commit.error),
          expectedEpoch: params.expectedEpoch,
        });
      }
      return { ok: false, error: errorMessage(commit.error), classificationMessage: rawErrorMessage(commit.error) };
    }
    before = commit.before!;
    spec = commit.spec!;
    resolvedThinking = commit.resolvedThinking ?? null;
    // Every step after the add (save, directory resolution, spawn) must stay inside this one
    // try/finally: a throw from #resolveDirectory used to escape both cleanup blocks and leak
    // the #spawning entry, permanently shielding the job from reconcile and recovery wake-ups.
    try {
      if (epochStale()) return { ok: false, aborted: true, error: "reset" };
      this.#onChanged?.();
      if (params.signal?.aborted) {
        // The spawning write-ahead is already durably committed. Background recovery keeps it
        // untouched for the next reconcile; foreground user cancellation must move it to the
        // durable canceling state instead of leaving a stale spawning record.
        if (isBackgroundRecovery) return { ok: false, aborted: true, error: "recovery budget expired" };
        return this.#commitUserAbortedCancel({
          job,
          before,
          failedChildAgentId: params.failedChildAgentId,
          error: "aborted",
          expectedEpoch: params.expectedEpoch,
        });
      }

      let useWorkspace = false;
      if (job.workspaceId) {
        const resolved = await this.#resolveDirectory(params.paseo, job.workspaceId);
        if (epochStale()) return { ok: false, aborted: true, error: "reset" };
        if (params.signal?.aborted) {
          if (isBackgroundRecovery) return { ok: false, aborted: true, error: "recovery budget expired" };
          return this.#commitUserAbortedCancel({
            job,
            before,
            failedChildAgentId: params.failedChildAgentId,
            error: "aborted",
            expectedEpoch: params.expectedEpoch,
          });
        }
        useWorkspace = resolved.kind === "ok" && sameDirectory(resolved.directory, job.cwd);
      }

      const handle = await this.#spawnChild({
        paseo: params.paseo, job, attempt: spec, candidate, settings: params.settings, requestedThinking: params.requestedThinking, cwd: job.cwd,
        workspaceId: job.workspaceId, useWorkspace, title: params.title, prompt: params.prompt, signal: params.signal,
      });
      if (epochStale()) {
        this.#store.releaseProbe(candidate.modelId, job.jobId);
        await this.#archiveAgent(params.paseo, handle.id);
        return { ok: false, aborted: true, error: "disposed" };
      }
      if (params.signal?.aborted) {
        if (isBackgroundRecovery) {
          // R224: a background budget abort after the spawning commit leaves the write-ahead
          // spawning state for the next reconcile pass to bind (the created child is labelled).
          return { ok: false, aborted: true, error: "recovery budget expired" };
        }
        // The daemon already created a real replacement child: persist canceling with that child
        // id so reconcile archives/stops it deterministically (no orphan, no failed notification).
        return this.#commitUserAbortedCancel({
          job,
          before,
          failedChildAgentId: params.failedChildAgentId,
          childAgentId: handle.id,
          error: "aborted",
          expectedEpoch: params.expectedEpoch,
        });
      }
      const confirmedAt = this.#now();
      this.#applyRunning({
        job,
        attempt: spec,
        runtime: {
          childAgentId: handle.id,
          providerId: spec.providerId,
          modelId: candidate.modelId,
          supplier: candidate.supplier,
          ...thinkingRuntimeFields(resolvedThinking),
        },
        resumeMessageId: null,
        afterSeq: null,
        priorTurnIds: [],
        nowMs: confirmedAt,
        resetTriedModelIds: params.resetTriedModelIds,
      });
      await this.#commitJob(job, "replacement bound", true, params.expectedEpoch);
      if (!epochStale() && !params.signal?.aborted) {
        if (params.failedChildAgentId && params.failedChildAgentId !== handle.id) {
          void this.#archiveAgent(params.paseo, params.failedChildAgentId, params.signal).catch(() => undefined);
        }
        this.#consumeEarlyTurn(job.jobId, params.expectedEpoch);
      }
      return { ok: true, newChildAgentId: handle.id };
    } catch (error) {
      if (epochStale()) return { ok: false, aborted: true, error: "reset" };
      if (params.signal?.aborted) {
        if (isBackgroundRecovery) {
          // R224 r1: any abort mid-spawn after the spawning write-ahead means zero stale job
          // mutation/commit. The next reconcile pass binds or settles a possibly-created child.
          return { ok: false, aborted: true, error: errorMessage(error), classificationMessage: rawErrorMessage(error) };
        }
        return this.#commitUserAbortedCancel({
          job,
          before,
          failedChildAgentId: params.failedChildAgentId,
          error: rawErrorMessage(error),
          expectedEpoch: params.expectedEpoch,
        });
      }
      if (isUncertainTransportError(error) || isAbortError(error)) {
        const found = await this.#findChildAgentByJobId(params.paseo, job.jobId, attempt, params.signal);
        if (epochStale()) return { ok: false, aborted: true, error: "reset" };
        if (params.signal?.aborted) {
          if (isBackgroundRecovery) return { ok: false, aborted: true, error: "recovery budget expired" };
          return this.#commitUserAbortedCancel({
            job,
            before,
            failedChildAgentId: params.failedChildAgentId,
            childAgentId: found.foundId ?? null,
            error: rawErrorMessage(error),
            expectedEpoch: params.expectedEpoch,
          });
        }
        if (found.foundId) {
          const confirmedAt = this.#now();
          this.#applyRunning({
            job,
            attempt: spec,
            runtime: {
              childAgentId: found.foundId,
              providerId: spec.providerId,
              modelId: candidate.modelId,
              supplier: candidate.supplier,
              ...thinkingRuntimeFields(resolvedThinking),
            },
            resumeMessageId: null,
            afterSeq: null,
            priorTurnIds: [],
            nowMs: confirmedAt,
            resetTriedModelIds: params.resetTriedModelIds,
          });
          await this.#commitJob(job, "replacement recovered via uncertain create", true, params.expectedEpoch);
          if (!epochStale() && !params.signal?.aborted) this.#consumeEarlyTurn(job.jobId, params.expectedEpoch);
          return { ok: true, newChildAgentId: found.foundId };
        }
        job.lastError = errorMessage(error);
        job.updatedAt = this.#now();
        await this.#commitJob(job, "replacement uncertain retained", false, params.expectedEpoch);
        return { ok: false, uncertain: true, error: errorMessage(error), classificationMessage: rawErrorMessage(error) };
      }
      restoreJob(job, before);
      // Failover keeps the historical attempt number on a definite replacement failure (the
      // attempt was made); follow-up cancellation semantics stay the pre-attempt snapshot.
      if (params.reason === "failover") job.attempts = attempt;
      job.lastError = errorMessage(error);
      job.updatedAt = this.#now();
      await this.#commitJob(job, "replacement definite failure", false, params.expectedEpoch);
      return { ok: false, error: errorMessage(error), classificationMessage: rawErrorMessage(error) };
    } finally {
      this.#spawning.delete(job.jobId);
    }
  }

  /** Unified failover loop for turn hooks and reconciliation. */
  async #failover(params: {
    paseo: PaseoApi;
    failedChildAgentId: string;
    job: ManagedJob;
    settings: Pick<OrchestratorSettingsValues, "autoAccept" | "supplierPriority">;
    targetModel: string;
    requestedThinking: ThinkingLevel;
    failureKind: Exclude<FailureKind, "none">;
    combinedError: string;
    preSwitchSeq: number | null;
    failedTurnId: string | null;
    retryAfterMs?: number | null;
    signal?: AbortSignal;
    /** See #resumeInPlace: false marks a background recovery budget, not a user cancellation. */
    cancelOnAbort?: boolean;
    /** Epoch captured by the calling settlement/reconcile; a reset invalidates this failover. */
    expectedEpoch?: number;
  }): Promise<void> {
    const epoch = params.expectedEpoch ?? this.#resetEpoch;
    const epochStale = (): boolean => this.#disposed || epoch !== this.#resetEpoch;
    const foregroundCancel = (): boolean => params.cancelOnAbort !== false && Boolean(params.signal?.aborted);
    // R224 r2 invariant 3: foreground user cancellation performs the durable canceling transition;
    // a background recovery-budget expiry only aborts this round and leaves the active record
    // (and its breakers) for the next recovery pass to re-observe.
    const cancelForUserAbort = async (): Promise<void> => {
      if (!foregroundCancel() || epochStale() || params.job.phase.kind === "canceling") return;
      const result = await this.#commitUserAbortedCancel({
        job: params.job,
        before: snapshotJob(params.job),
        failedChildAgentId: params.failedChildAgentId,
        childAgentId: params.job.phase.kind === "running" ? params.job.phase.runtime.childAgentId : null,
        error: "aborted",
        expectedEpoch: epoch,
      });
      if (!result.canceled) throw new Error(`failed to persist user cancellation: ${result.error}`);
    };
    if (epochStale()) return;
    if (params.signal?.aborted) {
      if (foregroundCancel()) await cancelForUserAbort();
      return;
    }
    this.#recordFailure(
      {
        modelId: currentModelId(params.job),
        supplier: currentSupplier(params.job),
        modelName: params.targetModel,
      },
      params.failureKind,
      params.combinedError,
      this.#now(),
      params.retryAfterMs,
    );
    await this.#persistSafe(this.#now(), "supplier tripped");
    if (epochStale()) return;
    if (params.signal?.aborted) {
      if (foregroundCancel()) await cancelForUserAbort();
      return;
    }

    const refreshed = await this.#fetchCatalog(params.paseo, { cwd: params.job.cwd, forceRefresh: true, signal: params.signal });
    if (epochStale()) return;
    if (params.signal?.aborted) {
      if (foregroundCancel()) await cancelForUserAbort();
      return;
    }
    // 派单 141 + 143-A DSH02：切源也走唯一调度解析。旧 qwen/glm 目标不是 DeepSeek，会被解析成
    // DeepSeek（迁移规则保持）；既有 DeepSeek 目标以 pinModel 钉定，只在它的多个供应商间按
    // 优先级/熔断切源；原型号已不在实时目录时 pinnedUnavailable，明确失败而不换到其他型号。
    // 派单 166（R65）：带 escalation 标记的升级任务切源也钉定同一千问 max 型号；旧的、无标记的
    // qwen/glm 任务仍按 DeepSeek 迁移规则解析，升级任务的钉定型号下架则明确失败不回落。
    const escalationJob = Boolean(params.job.escalation);
    const scheduling = this.#resolveSchedulingTarget(
      refreshed.models,
      escalationJob ? { pinModel: params.targetModel, family: "qwen-max" } : { pinModel: params.targetModel },
    );
    const resolvedTargetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
    if (scheduling.modelName && params.job.targetModel !== scheduling.modelName) {
      // 把迁移后的实际调度模型写回任务；后续对账/返工/摘要不再宣称旧的 qwen/glm 目标。
      params.job.targetModel = scheduling.modelName;
      params.job.updatedAt = this.#now();
    }
    const candidates = scheduling.modelName
      ? filterMatchingCandidates(refreshed.models, scheduling.modelName, this.#effectiveSupplierPriority(params.settings))
      : [];
    if (!candidates.length) {
      const reason = scheduling.pinnedUnavailable
        ? this.#schedulingNoModelsMessage(scheduling, refreshed.error, true, escalationJob ? "qwen-max" : "deepseek")
        : !scheduling.modelName
        ? `${refreshed.error ? `无法刷新 DSH 实时模型目录（${refreshed.error}）` : "刷新后 DSH 实时模型目录中没有可用的 DeepSeek 模型"}；DSH 调度固定只使用 DeepSeek，不会改用其他模型`
        : refreshed.error
          ? `无法刷新 DSH 模型目录（${refreshed.error}）`
          : `刷新后未发现可用模型 "${resolvedTargetModel}"`;
      await this.#terminateJob({
        job: params.job, status: "failed", nowMs: this.#now(), lastError: `${reason}：${params.combinedError}`,
        notification: { sourceAgentId: params.failedChildAgentId, text: `[dsh-orchestrator] 当前供应商失败后，${reason}，未能完成自动切源（任务：${params.job.title} | 当前供应商：${safeSupplier(params.job)}）。\n最近报错：${sanitizeDisplayText(params.combinedError)}\n请检查 DSH 配置或改由你（主 Agent）直接处理。` },
        paseo: params.paseo,
        expectedEpoch: epoch,
        signal: params.signal,
      });
      return;
    }

    const excluded = new Set(params.job.triedModelIds);
    let latestError = params.combinedError;
    let attempt = params.job.attempts;
    for (;;) {
      if (epochStale()) return;
      if (params.signal?.aborted) {
        if (foregroundCancel()) await cancelForUserAbort();
        return;
      }
      const picked = await this.#pickCandidate(candidates, excluded, params.job.jobId);
      if (!picked) {
        if (epochStale() || params.signal?.aborted) {
          if (foregroundCancel()) await cancelForUserAbort();
          return;
        }
        const exhausted = this.#noCandidate(candidates, excluded, resolvedTargetModel, false, escalationJob);
        await this.#terminateJob({
          job: params.job, status: exhausted.status === "all_exhausted" ? "all_exhausted" : "failed", nowMs: this.#now(), lastError: latestError,
          notification: { sourceAgentId: params.failedChildAgentId, text: `[dsh-orchestrator] ${exhausted.message}\n任务：${params.job.title}\n最近报错：${latestError}` },
          paseo: params.paseo,
          expectedEpoch: epoch,
          signal: params.signal,
        });
        return;
      }
      // R224 r2 invariant 1: from the moment #pickCandidate claims a half-open probe lease, its
      // lifecycle is bound to THIS candidate-attempt scope. Only a real commit (resume committed
      // or a persisted spawning write-ahead / bound running phase) commits the lease; every other
      // exit (fallback + abort, epoch stale, exception, replaced, definite failure) releases it
      // in the finally block. No candidate attempt can ever leak a probe lease.
      const leaseHeld =
        picked.isProbe &&
        this.#store.current.breakers[picked.candidate.modelId]?.probeInFlightJobId === params.job.jobId;
      let leaseCommitted = false;
      try {
        if (epochStale()) return;
        if (params.signal?.aborted) {
          if (foregroundCancel()) await cancelForUserAbort();
          return;
        }
        excluded.add(picked.candidate.modelId);
        attempt += 1;
        const priorTurnIds = new Set(params.job.phase.kind === "running" ? params.job.phase.priorTurnIds : []);
        if (params.failedTurnId) priorTurnIds.add(params.failedTurnId);
        // Do not pre-mutate job.attempts before the atomic commit: the attempt number lands only
        // with the running/spawning write-ahead (or rolls back together with it).
        const resumed = await this.#resumeInPlace({
          job: params.job, paseo: params.paseo, childAgentId: params.failedChildAgentId, candidate: picked.candidate,
          providerId: this.#providerId, attempt, breakerTripCount: picked.breakerTripCount, isProbe: picked.isProbe,
          thinkingOptionId: resolveSchedulingThinkingOption(params.requestedThinking, picked.candidate),
          messageId: `dsh-orch:resume:${params.job.jobId}:${attempt}`,
          messageText: buildResumePrompt(picked.candidate.supplier, params.job.prompt),
          afterSeq: params.preSwitchSeq ?? (params.job.phase.kind === "running" ? params.job.phase.afterSeq : null),
          priorTurnIds: [...priorTurnIds],
          switchedSupplier: picked.candidate.modelId !== currentModelId(params.job),
          signal: params.signal,
          cancelOnAbort: params.cancelOnAbort,
          expectedEpoch: epoch,
        });
        if (resumed === "resumed") {
          leaseCommitted = true;
          return;
        }
        if (resumed === "canceled") return;
        if (resumed === "replaced") return;
        if (epochStale()) return;
        if (params.signal?.aborted) {
          // #resumeInPlace returned fallback before committing: zero job/attempt mutation. A
          // foreground user abort still settles the durable canceling transition; a background
          // budget abort leaves the active running state and merely releases the probe lease.
          if (foregroundCancel()) await cancelForUserAbort();
          return;
        }

        const replacement = await this.#spawnReplacement({
          job: params.job, paseo: params.paseo, failedChildAgentId: params.failedChildAgentId, candidate: picked.candidate,
          providerId: this.#providerId, attempt, breakerTripCount: picked.breakerTripCount, isProbe: picked.isProbe,
          settings: params.settings, requestedThinking: params.requestedThinking, title: `${params.job.title} (${picked.candidate.supplier})`,
          prompt: buildReplacementPrompt(picked.candidate.supplier, params.job.prompt), reason: "failover", signal: params.signal,
          cancelOnAbort: params.cancelOnAbort,
          expectedEpoch: epoch,
        });
        if (replacement.ok) {
          leaseCommitted = true;
          return;
        }
        if (epochStale()) return;
        const stillSpawningThisAttempt =
          params.job.phase.kind === "spawning" && params.job.phase.attempt.attempt === attempt;
        if (replacement.aborted) {
          if (replacement.canceled === false) {
            throw new Error(`failed to persist user cancellation: ${replacement.error ?? "unknown persistence failure"}`);
          }
          // A persisted spawning write-ahead (background budget abort mid-spawn) stays active and
          // owns its probe lease for reconciliation; a foreground canceling transition or a
          // pre-commit abort releases it in finally.
          if (stillSpawningThisAttempt) leaseCommitted = true;
          return;
        }
        if (replacement.uncertain) {
          // Uncertain transport retains the committed spawning phase for recovery: the attempt is
          // still active and owns its probe lease until reconcile binds or terminates it.
          if (stillSpawningThisAttempt) leaseCommitted = true;
          this.#onChanged?.();
          return;
        }
        if (replacement.replacedBy || replacement.notTerminal) return;
        const classificationText = replacement.classificationMessage ?? replacement.error ?? "未知切源错误";
        latestError = replacement.error ?? "未知切源错误";
        const kind = classifySupplierFailure({ message: classificationText });
        if (kind === "none") {
          await this.#terminateJob({
            job: params.job, status: "failed", nowMs: this.#now(), lastError: latestError,
            notification: { sourceAgentId: params.failedChildAgentId, text: `[dsh-orchestrator] 已将供应商切换至 ${sanitizePromptConfigText(picked.candidate.supplier)}，但续跑失败（任务：${params.job.title}）：\n${sanitizeDisplayText(latestError)}\n请改由你（主 Agent）直接处理。` },
            paseo: params.paseo,
            expectedEpoch: epoch,
            signal: params.signal,
          });
          return;
        }
        this.#recordFailure(picked.candidate, kind, classificationText, this.#now());
        await this.#persistSafe(this.#now(), "immediate failover breaker");
        if (epochStale()) return;
        if (params.signal?.aborted) {
          if (foregroundCancel()) await cancelForUserAbort();
          return;
        }
        this.#onChanged?.();
      } finally {
        if (leaseHeld && !leaseCommitted) {
          this.#store.releaseProbe(picked.candidate.modelId, params.job.jobId);
        }
      }
    }
  }

  async followupJob(input: FollowupInput, context: AgentToolContext, settings: OrchestratorSettingsValues): Promise<FollowupResult> {
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    if (context.signal?.aborted) return { status: "canceled", message: "返工任务在开始前已被取消。" };
    if (this.#store.isDegraded) return this.#degraded("followup") as FollowupResult;
    const jobId = input.jobId.trim();
    const feedback = input.prompt.trim();
    if (!jobId || !feedback) return { status: "invalid_job", jobId, message: "dsh_followup 需要提供有效的 jobId 与返工说明。" };

    return this.#withJobLock(jobId, async (): Promise<FollowupResult> => {
      const epoch = this.#resetEpoch;
      const epochStale = (): boolean => this.#disposed || epoch !== this.#resetEpoch;
      if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
      if (context.signal?.aborted) return { status: "canceled", message: "返工任务在锁定状态后已被取消。" };
      const job = this.#store.getJob(jobId);
      if (!job || job.parentAgentId !== context.agent.id) return { status: "invalid_job", jobId, message: `未找到属于当前会话的 DSH 任务（jobId: ${jobId}），请确认参数或通过 dsh_dispatch 新建任务。` };
      const jobReplaced = (replacementId: string): FollowupResult => ({
        status: "job_replaced",
        jobId,
        replacedBy: replacementId,
        message: `任务 ${jobId} 已被新任务 ${replacementId} 替换（旧的升级尝试从未运行，已作废），不能继续返工或复活；请改用新任务 ${replacementId} 发起 dsh_followup。`,
      });
      /**
       * 240-DO-r116 F-01: fresh store recheck used after every await and at every admission /
       * revival commit. Never trust the stale object reference captured before an I/O suspension:
       * a concurrent escalation retry may have marked `replacedBy` in the meantime, and a reset
       * may have cleared the record entirely.
       */
      const recheckRevivable = (): FollowupResult | null => {
        if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
        if (epoch !== this.#resetEpoch) return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
        const current = this.#store.getJob(jobId);
        if (!current) return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
        if (current.replacedBy) return jobReplaced(current.replacedBy);
        if (current.phase.kind === "canceling") return { status: "invalid_job", jobId, message: `任务 ${jobId} 正在取消归档中，无法继续返工，请按需使用 dsh_dispatch 发起新任务。` };
        if (current.phase.kind !== "terminal") {
          return { status: "job_running", jobId, agentId: current.phase.kind === "running" ? current.phase.runtime.childAgentId : "", message: `任务 ${jobId} 当前仍在运行中，请等待其完成回调后再发起返工。` };
        }
        return null;
      };
      // 240-O R106 D6: a never-run escalation attempt superseded by a successful retry is
      // permanently replaced. Refuse to revive it (even across restarts) and point at the new task.
      if (job.replacedBy) return jobReplaced(job.replacedBy);
      if (job.phase.kind === "canceling") return { status: "invalid_job", jobId, message: `任务 ${jobId} 正在取消归档中，无法继续返工，请按需使用 dsh_dispatch 发起新任务。` };
      if (job.phase.kind !== "terminal") {
        return { status: "job_running", jobId, agentId: job.phase.kind === "running" ? job.phase.runtime.childAgentId : "", message: `任务 ${jobId} 当前仍在运行中，请等待其完成回调后再发起返工。` };
      }
      const followupLimit = maxFollowups(job);
      if (job.followupCount >= followupLimit) {
        return {
          status: "followup_limit_reached",
          jobId,
          limit: followupLimit,
          message: job.escalation
            ? `任务 ${jobId} 已返工 ${job.followupCount} 轮，达到升级任务上限 ${followupLimit}；请由主会话直接接手（若当前会话同时带有跨主机主控规则，按规则转标准 Gemini Neon），不再换第三个 DSH 模型。`
            : `任务 ${jobId} 已返工 ${job.followupCount} 轮，达到上限 ${followupLimit}；请由主会话直接接手。`,
        };
      }

      let catalog = await this.#fetchCatalog(context.paseo, { cwd: job.cwd, signal: context.signal });
      if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
      if (epoch !== this.#resetEpoch) return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
      if (context.signal?.aborted) return { status: "canceled", message: "返工任务在读取 DSH 模型列表后已被取消。" };
      if (this.#store.isDegraded) return this.#degraded("followup") as FollowupResult;
      {
        const recheck = recheckRevivable();
        if (recheck) return recheck;
      }

      // 派单 141 + 143-A DSH02：返工同样只走 DeepSeek 调度解析，input.model 为废弃兼容入参并被忽略。
      // 既有 DeepSeek 任务以 job.targetModel 钉定：返工只调整推理等级，目录出现更新版本也不换型号；
      // 原型号下架则明确失败并说明。旧任务记录里的 qwen/glm 目标不是 DeepSeek，不传 pinModel，
      // 仍按旧迁移规则解析为当前应使用的 DeepSeek，随后经 followupUpdate 与原地切换改写为新模型；
      // 运行中的回合在此函数更早处已被拒绝阻断。推理等级省略时沿用原任务等级（缺失/auto 归一为
      // 默认 high），显式入参可提高等级。
      // 派单 166（R65）：带 escalation 标记的升级任务钉定同一千问 max 型号（返工与切源都不漂移、
      // 下架明确失败）；旧的无标记 qwen/glm 任务仍不传 pinModel，按旧迁移规则切到 DeepSeek。
      const escalationJob = Boolean(job.escalation);
      const pinnedModel = escalationJob
        ? job.targetModel?.trim() || null
        : job.targetModel && isDeepSeekModelName(job.targetModel) ? job.targetModel : null;
      const schedulingOptions = escalationJob
        ? { pinModel: pinnedModel, family: "qwen-max" as const }
        : { pinModel: pinnedModel };
      let scheduling = this.#resolveSchedulingTarget(catalog.models, schedulingOptions);
      let targetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
      const requestedThinking: ThinkingLevel = normalizeSchedulingRequestedThinking(input.thinkingOptionId ?? job.requestedThinkingOptionId);
      const explicitConfig = Boolean(input.thinkingOptionId) || job.targetModel !== targetModel;
      const priorityCsv = this.#effectiveSupplierPriority(settings);
      let candidates = scheduling.modelName ? filterMatchingCandidates(catalog.models, scheduling.modelName, priorityCsv) : [];
      let catalogRefreshed = false;
      if (!candidates.length) {
        catalogRefreshed = true;
        catalog = await this.#fetchCatalog(context.paseo, { cwd: job.cwd, forceRefresh: true, signal: context.signal });
        if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
        if (epoch !== this.#resetEpoch) return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
        if (context.signal?.aborted) return { status: "canceled", message: "返工任务在强制刷新 DSH 模型目录时已被取消。" };
        if (this.#store.isDegraded) return this.#degraded("followup") as FollowupResult;
        {
          const recheck = recheckRevivable();
          if (recheck) return recheck;
        }
        scheduling = this.#resolveSchedulingTarget(catalog.models, schedulingOptions);
        targetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
        candidates = scheduling.modelName ? filterMatchingCandidates(catalog.models, scheduling.modelName, priorityCsv) : [];
      }
      if (!candidates.length) {
        if (scheduling.pinnedUnavailable) {
          return {
            status: "pinned_model_unavailable",
            jobId,
            targetModel: scheduling.pinnedModel ?? pinnedModel ?? targetModel,
            availableDeepSeekModels: [...scheduling.availableDeepSeekModels],
            ...(escalationJob ? { availableQwenMaxModels: [...(scheduling.availableQwenMaxModels ?? [])] } : {}),
            message: this.#schedulingNoModelsMessage(scheduling, catalog.error, catalogRefreshed, escalationJob ? "qwen-max" : "deepseek"),
          };
        }
        return {
          status: "no_models", targetModel, discoveryError: catalog.error,
          message: this.#schedulingNoModelsMessage(scheduling, catalog.error, false, escalationJob ? "qwen-max" : "deepseek"),
        };
      }

      const round = job.followupCount + 1;
      const history = trimFollowupHistory([...job.followupHistory, { round, prompt: feedback, createdAt: this.#now() }]);
      const prompt = buildExecutionPrompt(job.originalPrompt, history);
      const followupUpdate: FollowupUpdate = {
        followupCount: round,
        followupHistory: history,
        prompt,
        // 始终把解析出的实际 DeepSeek 目标落到任务记录（旧 qwen/glm 记录就此迁移）。
        // 推理等级由实际被选中候选的能力决定：明确不支持推理时在循环内写 null 清除名义档位（DSH06）。
        targetModel,
      };
      const childAgentId = job.phase.runtime?.childAgentId ?? "";
      let canReuse = Boolean(childAgentId);
      let afterSeq: number | null = null;
      let priorTurnIds: string[] = [];

      if (canReuse) {
        try {
          const snapshot = await raceTimeout(context.paseo.agents.ref(childAgentId).refresh(), this.#timeouts.probe);
          if (epochStale()) {
            if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
            return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
          }
          if (snapshot?.agent) {
            if (snapshot.agent.archivedAt) canReuse = false;
            else if (snapshot.agent.status === "running" || snapshot.agent.activeTurn) {
              return { status: "job_running", jobId, agentId: childAgentId, message: `子代理 ${childAgentId} 当前仍在运行中，请等待本轮完成后再调用 dsh_followup。` };
            }
          }
        } catch {
          canReuse = false;
        }
        {
          const recheck = recheckRevivable();
          if (recheck) return recheck;
        }
        if (canReuse) {
          ({ afterSeq, priorTurnIds } = await this.#timelineTail(context.paseo, childAgentId));
          if (epochStale()) {
            if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
            return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
          }
          const recheck = recheckRevivable();
          if (recheck) return recheck;
        }
      }

      const excluded = new Set<string>();
      const preferredModelId = job.phase.runtime?.modelId ?? null;
      let reusedChild = canReuse;
      // Only this round's first hop resets the tried history; a failed hop's intra-round failover
      // keeps appending so a recovered historical source is never permanently excluded.
      let firstHop = true;
      try {
        for (;;) {
          // Re-verify from the live store before every hop / admission attempt.
          {
            const recheck = recheckRevivable();
            if (recheck) return recheck;
          }
          const admitted = await this.#admit({
            parentAgentId: context.agent.id,
            jobId,
            candidates,
            excluded,
            preferModelId: preferredModelId,
            expectedEpoch: epoch,
            // Atomic recheck inside the selection lock: no admission slot or half-open probe may
            // be reserved after a concurrent retry wrote replacedBy or revived the job.
            preGuard: () => {
              const current = this.#store.getJob(jobId);
              if (!current) return { kind: "invalid" as const, reason: "missing" as const };
              if (current.replacedBy) return { kind: "replaced" as const, replacedBy: current.replacedBy };
              if (current.phase.kind !== "terminal") return { kind: "invalid" as const, reason: "not_terminal" as const };
              return { kind: "ok" as const };
            },
          });
          if (admitted.kind === "stale") {
            if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
            return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
          }
          if (admitted.kind === "recheck_rejected") {
            const recheck = recheckRevivable();
            if (recheck) return recheck;
            return { status: "rate_limited", limit: MAX_INFLIGHT, message: `任务 ${jobId} 当前无法再次准入，请等待本轮状态稳定后重试。` };
          }
          if (admitted.kind === "rate_limited") {
            return { status: "rate_limited", limit: MAX_INFLIGHT, message: `当前主会话已有 ${MAX_INFLIGHT} 个在途 DSH 任务，已达并发上限。请等待完成回调后再返工，或由你直接处理。` };
          }
          if (admitted.kind === "none") {
            if (!catalogRefreshed) {
              catalogRefreshed = true;
              catalog = await this.#fetchCatalog(context.paseo, { cwd: job.cwd, forceRefresh: true, signal: context.signal });
              if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
              if (epoch !== this.#resetEpoch) return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
              if (context.signal?.aborted) return { status: "canceled", message: "返工任务在强制刷新 DSH 模型目录时已被取消。" };
              if (this.#store.isDegraded) return this.#degraded("followup") as FollowupResult;
              {
                const recheck = recheckRevivable();
                if (recheck) {
                  this.#releaseAdmission(jobId, epoch);
                  return recheck;
                }
              }
              scheduling = this.#resolveSchedulingTarget(catalog.models, schedulingOptions);
              targetModel = scheduling.modelName ?? this.#schedulingErrorTarget(scheduling);
              followupUpdate.targetModel = targetModel;
              candidates = scheduling.modelName ? filterMatchingCandidates(catalog.models, scheduling.modelName, priorityCsv) : [];
              if (!candidates.length) {
                if (scheduling.pinnedUnavailable) {
                  return {
                    status: "pinned_model_unavailable",
                    jobId,
                    targetModel: scheduling.pinnedModel ?? pinnedModel ?? targetModel,
                    availableDeepSeekModels: [...scheduling.availableDeepSeekModels],
                    ...(escalationJob ? { availableQwenMaxModels: [...(scheduling.availableQwenMaxModels ?? [])] } : {}),
                    message: this.#schedulingNoModelsMessage(scheduling, catalog.error, true, escalationJob ? "qwen-max" : "deepseek"),
                  };
                }
                return {
                  status: "no_models", targetModel, discoveryError: catalog.error,
                  message: this.#schedulingNoModelsMessage(scheduling, catalog.error, true, escalationJob ? "qwen-max" : "deepseek"),
                };
              }
              continue;
            }
            return this.#noCandidate(candidates, excluded, targetModel, true, escalationJob);
          }
          const { picked } = admitted;
          // The await above yields one microtask: close the gap by re-reading the store again
          // before any candidate-specific state or probe is carried into a revival helper.
          {
            const recheck = recheckRevivable();
            if (recheck) {
              this.#store.releaseProbe(picked.candidate.modelId, jobId);
              return recheck;
            }
          }
          // R224 r2 invariant 1: the half-open probe lease claimed by #admit belongs to this hop
          // scope; only a committed resume / persisted spawning / bound running keeps it, every
          // other exit (cancel, replaced, notTerminal, throw, definite failure) releases it here.
          const leaseHeld =
            picked.isProbe &&
            this.#store.current.breakers[picked.candidate.modelId]?.probeInFlightJobId === jobId;
          let leaseCommitted = false;
          try {
          excluded.add(picked.candidate.modelId);
          const thinkingOptionId = resolveSchedulingThinkingOption(requestedThinking, picked.candidate);
          // DSH06：请求档位仅对真正支持推理的候选落盘；明确不支持时清除名义 high/max。
          followupUpdate.requestedThinkingOptionId = thinkingOptionId === null ? null : requestedThinking;
          const switchedSupplier = picked.candidate.modelId !== preferredModelId;
          const messageId = `dsh-orch:followup:${jobId}:${round}:${picked.candidate.modelId}`;
          const resetTriedModelIds = firstHop;

          if (reusedChild && childAgentId) {
            const resumed = await this.#resumeInPlace({
              job, paseo: context.paseo, childAgentId, candidate: picked.candidate, providerId: this.#providerId,
              attempt: job.attempts + 1, breakerTripCount: picked.breakerTripCount, isProbe: picked.isProbe,
              thinkingOptionId, messageId, messageText: `[主代理验收返工 · 第 ${round} 轮]\n${feedback}`,
              afterSeq, priorTurnIds, switchedSupplier, forceConfigApply: explicitConfig, followupUpdate,
              resetTriedModelIds, signal: context.signal, expectedEpoch: epoch,
              revivalRootJobId: job.escalation?.fromJobId ?? job.jobId,
            });
            if (epochStale()) {
              this.#store.releaseProbe(picked.candidate.modelId, jobId);
              if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
              return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
            }
            if (resumed === "replaced") {
              this.#store.releaseProbe(picked.candidate.modelId, jobId);
              const current = this.#store.getJob(jobId);
              return jobReplaced(current?.replacedBy ?? "");
            }
            if (resumed === "canceled") {
              return { status: "canceled", message: "返工任务在续跑发送过程中已被取消。" };
            }
            if (resumed === "resumed" && !this.#disposed) {
              leaseCommitted = true;
              firstHop = false;
              return {
                status: "dispatched", jobId, agentId: childAgentId, supplier: picked.candidate.supplier,
                modelId: picked.candidate.modelId, model: picked.candidate.modelName, modelName: picked.candidate.modelName,
                targetModel: picked.candidate.modelName, thinkingOptionId, thinkingEnabled: thinkingOptionId !== null, autoAccept: settings.autoAccept,
                isProbe: picked.isProbe, followupCount: round, reusedChild: true, switchedSupplier,
              };
            }
            reusedChild = false;
          }

          const replacement = await this.#spawnReplacement({
            job, paseo: context.paseo, failedChildAgentId: childAgentId, candidate: picked.candidate,
            providerId: this.#providerId, attempt: job.attempts + 1, breakerTripCount: picked.breakerTripCount,
            isProbe: picked.isProbe, settings, requestedThinking,
            title: job.title, prompt, reason: "followup",
            followupUpdate, resetTriedModelIds, signal: context.signal, expectedEpoch: epoch,
          });
          if (epochStale()) {
            this.#store.releaseProbe(picked.candidate.modelId, jobId);
            if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
            return { status: "invalid_job", jobId, message: `任务 ${jobId} 已被重置，请通过 dsh_dispatch 新建任务。` };
          }
          if (replacement.ok) {
            leaseCommitted = true;
            firstHop = false;
            return {
              status: "dispatched", jobId, agentId: replacement.newChildAgentId ?? "", supplier: picked.candidate.supplier,
              modelId: picked.candidate.modelId, model: picked.candidate.modelName, modelName: picked.candidate.modelName,
              targetModel: picked.candidate.modelName, thinkingOptionId, thinkingEnabled: thinkingOptionId !== null, autoAccept: settings.autoAccept,
              isProbe: picked.isProbe, followupCount: round, reusedChild: false, switchedSupplier,
            };
          }
          if (replacement.replacedBy) {
            this.#store.releaseProbe(picked.candidate.modelId, jobId);
            return jobReplaced(replacement.replacedBy);
          }
          if (replacement.notTerminal) {
            this.#store.releaseProbe(picked.candidate.modelId, jobId);
            const recheck = recheckRevivable();
            if (recheck) return recheck;
            return { status: "job_running", jobId, agentId: "", message: `任务 ${jobId} 当前仍在运行中，请等待其完成回调后再发起返工。` };
          }
          if (replacement.aborted) {
            this.#store.releaseProbe(picked.candidate.modelId, jobId);
            if (replacement.canceled === false) {
              throw new Error(`failed to persist user cancellation: ${replacement.error ?? "unknown persistence failure"}`);
            }
            return { status: "canceled", message: "返工任务在创建替换子代理过程中已被取消。" };
          }
          if (replacement.uncertain) {
            // The committed spawning write-ahead stays active for recovery and keeps the lease
            // until reconcile binds or terminates it.
            if ((job.phase as JobPhase).kind === "spawning") leaseCommitted = true;
            this.#onChanged?.();
            throw new Error(replacement.error ?? "uncertain replacement spawn");
          }
          {
            const recheck = recheckRevivable();
            if (recheck) {
              this.#store.releaseProbe(picked.candidate.modelId, jobId);
              return recheck;
            }
          }
          this.#store.releaseProbe(picked.candidate.modelId, jobId);
          const classificationText = replacement.classificationMessage ?? replacement.error ?? "";
          const kind = classifySupplierFailure({ message: classificationText });
          if (kind === "none") throw new Error(replacement.error ?? "replacement spawn failed");
          this.#recordFailure(picked.candidate, kind, classificationText, this.#now());
          await this.#persistSafe(this.#now(), "followup replacement breaker");
          } finally {
            if (leaseHeld && !leaseCommitted) this.#store.releaseProbe(picked.candidate.modelId, jobId);
          }
        }
      } finally {
        this.#releaseAdmission(jobId, epoch);
      }
    });
  }

  async handleBeforeAgentCreate(
    request: PluginHookRequests["agent.create.before"],
    paseo: PaseoApi,
    settings: OrchestratorSettingsValues,
  ): Promise<PluginHookRequests["agent.create.before"] | undefined> {
    if (this.#disposed || !settings.enabled) return undefined;
    const providerSpec = dshProviderSpec(request.config.provider);
    if (!providerSpec) return undefined;
    // v0.7.2 settings decomposition: `createGuardEnabled` gates ONLY the manual-session guard
    // (breaker failover below + thinking-level auto-fill/validation). Managed children are the
    // execution base of dispatched jobs — their job-pinned thinking resolution and auto_accept
    // injection must keep working even when the create guard (or local delegation) is disabled,
    // e.g. on a cross-host-orchestrator slave that only executes dispatched dsh-managed tasks.
    const isManaged = request.metadata?.["dsh-orchestrator.managed"] === true;
    const hasInlineModel = providerSpec.inlineModel !== null;
    const rawModel = request.config.model ?? providerSpec.inlineModel ?? "";
    const nextConfig = { ...request.config };
    let changed = false;

    let catalogModels = this.#catalog.peek(request.config.cwd).models;
    if (!catalogModels.length) {
      const fetched = await raceTimeout(this.#catalog.getModels(paseo, { cwd: request.config.cwd }), this.#timeouts.probe);
      if (this.#disposed) return undefined;
      if (fetched) catalogModels = fetched.models;
    }
    const defaultCatalogModel = !rawModel ? catalogModels.find((model) => model.isDefault === true)?.id ?? "" : "";
    let effectiveModel = rawModel || defaultCatalogModel;
    const manualPreferredDefault = this.#supplierStore?.hasActiveManagedSuppliers()
      ? this.#supplierStore.getDocument().routingRoles.defaultModel
      : undefined;
    const effectiveModelName = effectiveModel
      ? parseDshModelEntry({ id: effectiveModel }).modelName
      // 手动新建会话沿用旧默认解析（defaultModel → qwen4-max → isDefault → 首个模型）。
      : resolveManualDefaultModel(catalogModels, manualPreferredDefault);
    const candidates = filterMatchingCandidates(catalogModels, effectiveModelName, this.#effectiveSupplierPriority(settings));
    const useModel = (modelId: string) => {
      effectiveModel = modelId;
      if (hasInlineModel) {
        nextConfig.provider = `${providerSpec.providerId}/${modelId}`;
        if (request.config.model !== undefined) nextConfig.model = modelId;
      } else {
        nextConfig.model = modelId;
      }
      changed = true;
    };

    // v0.7.4: a model id that is no longer in the catalog (its supplier was renamed, disabled or
    // dropped the model) always fails inside dsh with `unknown model option`. When the same model
    // name is still offered by another enabled supplier, switch to it instead of failing.
    if (effectiveModel && catalogModels.length > 0 && !catalogModels.some((model) => model.id === effectiveModel) && candidates.length > 0) {
      const replacement = this.#store.selectCandidate(candidates, new Set(), this.#now(), { allowHalfOpen: false })?.candidate ?? candidates[0]!;
      console.info(
        `[dsh-orchestrator] model ${sanitizePromptConfigText(effectiveModel).slice(0, 120)} is no longer in the catalog; using ${sanitizePromptConfigText(replacement.modelId).slice(0, 120)} (same model, supplier ${sanitizePromptConfigText(replacement.supplier).slice(0, 60)}).`,
      );
      useModel(replacement.modelId);
    }

    if (!isManaged && settings.createGuardEnabled && effectiveModel) {
      const now = this.#now();
      if (candidates.some((candidate) => candidate.modelId === effectiveModel) && this.#store.effectiveState(effectiveModel, now) === "open") {
        const alternative = this.#store.selectCandidate(candidates, new Set([effectiveModel]), now, { allowHalfOpen: false });
        if (alternative) useModel(alternative.candidate.modelId);
      }
    }
    // A manual session's explicit concrete level (non-empty, not "auto") is the user's deliberate
    // choice: keep it and only validate it against the selected model's supported range. Only an
    // omitted/"auto" level is auto-filled to the model's highest level under enforceManualDeepSeekHigh.
    const explicitManualThinking = !isManaged
      && typeof request.config.thinkingOptionId === "string"
      && request.config.thinkingOptionId.trim() !== ""
      && request.config.thinkingOptionId.trim() !== "auto"
      ? request.config.thinkingOptionId.trim()
      : null;
    if (isManaged || (settings.createGuardEnabled && (explicitManualThinking !== null || settings.enforceManualDeepSeekHigh))) {
      const rawEntry = effectiveModel ? catalogModels.find((model) => model.id === effectiveModel) : undefined;
      const matched = (effectiveModel ? candidates.find((candidate) => candidate.modelId === effectiveModel) : undefined) ?? (rawEntry ? parseDshModelEntry(rawEntry) : undefined);
      // B-P2-3: when the model catalog probe failed / is unavailable (empty catalog) a manual
      // session has no confirmed model capabilities (matched === undefined). Never blind-inject
      // "max" into a possibly non-thinking model — leave thinkingOptionId untouched (omitted or
      // the user's explicit choice) and let the inner dsh apply its own default. Managed children
      // keep their job-pinned resolution regardless (their supplier catalog is authoritative).
      if (!isManaged && matched === undefined && catalogModels.length === 0) {
        // Catalog unavailable: no thinking auto-fill for manual sessions.
      } else {
        // Managed children use the scheduling resolver (job-pinned level; missing/auto → high;
        // explicitly non-reasoning models → null = 未启用, omit the option entirely).
        // Manual DSH sessions keep the historical semantics: omitted/auto locks to the selected
        // model's highest reasoning level, an explicit concrete level is validated against it.
        let requestedThinking: string = isManaged ? DEFAULT_THINKING_OPTION : DEFAULT_MANUAL_THINKING_OPTION;
        if (isManaged) {
          const metaJobId = request.metadata?.["dsh-orchestrator.jobId"];
          const managedJob = typeof metaJobId === "string" ? this.#store.getJob(metaJobId) : undefined;
          requestedThinking = managedJob?.requestedThinkingOptionId ?? DEFAULT_THINKING_OPTION;
        } else if (explicitManualThinking !== null) {
          requestedThinking = explicitManualThinking;
        }
        const resolvedThinking = isManaged
          ? resolveSchedulingThinkingOption(requestedThinking, matched)
          : resolveThinkingOptionForCandidate(requestedThinking, matched);
        if (resolvedThinking === null) {
          if (nextConfig.thinkingOptionId !== undefined) {
            delete nextConfig.thinkingOptionId;
            changed = true;
          }
        } else if (nextConfig.thinkingOptionId !== resolvedThinking) {
          nextConfig.thinkingOptionId = resolvedThinking;
          changed = true;
        }
      }
    }
    if (isManaged && settings.autoAccept) {
      const previousOptions = nextConfig.providerOptions ?? {};
      if (previousOptions.auto_accept !== true) {
        nextConfig.providerOptions = { ...previousOptions, auto_accept: true };
        changed = true;
      }
    }
    return changed ? { ...request, config: nextConfig } : undefined;
  }

  async handleTurnAfter(
    payload: { agent: PluginHookAgent; turnId: string | null; outcome: PluginTurnOutcome },
    context: PluginHookContext,
    settings: OrchestratorSettingsValues,
    options?: { allowFailover?: boolean },
  ): Promise<void> {
    if (this.#disposed || !dshProviderSpec(payload.agent.provider)) return;
    const metadata = payload.agent.metadata ?? {};
    const metaJobId = typeof metadata["dsh-orchestrator.jobId"] === "string" ? (metadata["dsh-orchestrator.jobId"] as string) : undefined;
    const matched =
      (metaJobId ? this.#store.getJob(metaJobId) : undefined) ??
      this.#store.listJobs().find(
        (job) => job.phase.kind === "running" && job.phase.runtime.childAgentId === payload.agent.id,
      );
    if (!matched) return;

    await this.#withJobLock(matched.jobId, async () => {
      const epoch = this.#resetEpoch;
      const epochStale = (): boolean => this.#disposed || epoch !== this.#resetEpoch;
      if (epochStale()) return;
      const job = this.#store.getJob(matched.jobId);
      if (!job) return;
      if (job.phase.kind === "canceling") {
        if (await this.#archiveAgent(context.paseo, payload.agent.id)) {
          if (epochStale()) return;
          await this.#terminateJob({ job, status: "canceled", nowMs: this.#now(), notification: null, expectedEpoch: epoch });
        }
        return;
      }
      if (job.phase.kind === "spawning") {
        if (job.phase.replacingChildId === payload.agent.id) return;
        if (this.#spawning.has(job.jobId)) {
          // The spawn is still in flight: remember the event and re-check right after binding.
          this.#earlyTurnJobs.add(job.jobId);
          return;
        }
        const now = this.#now();
        this.#applyRunning({
          job,
          attempt: job.phase.attempt,
          runtime: {
            childAgentId: payload.agent.id,
            providerId: job.phase.attempt.providerId,
            modelId: job.phase.attempt.modelId,
            supplier: job.phase.attempt.supplier,
            ...runtimeThinkingFieldsFromAttempt(job.phase.attempt),
          },
          resumeMessageId: null,
          afterSeq: null,
          priorTurnIds: [],
          nowMs: now,
        });
        await this.#commitJob(job, "turn bound spawning job", true, epoch);
        if (epochStale()) return;
      }
      if (job.phase.kind !== "running") return;
      // A late turn event from the replaced child must never settle the new child's job.
      if (job.phase.runtime.childAgentId !== payload.agent.id) return;
      this.#earlyTurnJobs.delete(job.jobId);

      const explicitTurnId = typeof payload.turnId === "string" && payload.turnId.length > 0 ? payload.turnId : null;
      if (explicitTurnId && job.phase.priorTurnIds.includes(explicitTurnId)) return;
      const inspection = await inspectAttemptTimeline(context.paseo, payload.agent.id, job, { signal: this.#disposeController.signal, timeoutMs: this.#timeouts.timeline, explicitTurnId });
      if (epochStale()) return;
      const now = this.#now();

      if (payload.outcome.kind === "canceled") {
        await this.#terminateJob({
          job, status: "canceled", nowMs: now,
          notification: { sourceAgentId: payload.agent.id, text: `[dsh-orchestrator] DSH 子任务已取消（任务：${job.title} | 供应商：${safeSupplier(job)}）。` },
          paseo: context.paseo,
          expectedEpoch: epoch,
        });
        return;
      }
      if (!inspection) {
        const phase = job.phase;
        phase.pendingTimelineCheck = true;
        phase.recheckAt = now + TURN_RECHECK_MS;
        job.updatedAt = now;
        await this.#commitJob(job, "turn deferred on unreadable timeline", true, epoch);
        return;
      }
      if (inspection.permanentUnreadableError && payload.outcome.kind === "completed") {
        const reason = `子代理会话不支持历史时间线读取，无法确认输出结果（${inspection.permanentUnreadableError}）`;
        await this.#terminateJob({
          job, status: "failed", nowMs: now, lastError: reason,
          notification: { sourceAgentId: payload.agent.id, text: `[dsh-orchestrator] DSH 子任务无法读取执行结果（任务：${job.title} | 供应商：${safeSupplier(job)}）：
${reason}
请改由你（主 Agent）确认或直接处理。` },
          paseo: context.paseo,
          expectedEpoch: epoch,
        });
        return;
      }

      const outcomeMessage = payload.outcome.kind === "failed" ? payload.outcome.error.message?.trim() ?? "" : "";
      const unrecovered = inspection.unrecoveredErrors.join("\n");
      const combinedError = [outcomeMessage, unrecovered].filter(Boolean).join("\n") || "子代理回合返回未恢复的异常条目";
      const failureKind = classifyTurnFailure({
        ...(payload.outcome.kind === "failed" ? { outcomeCode: payload.outcome.error.code, outcomeMessage } : {}),
        entries: inspection.scopedEntries,
        turnId: inspection.resolvedTurnId ?? explicitTurnId,
        options: {
          allowLatestFallback: (inspection.resolvedTurnId ?? explicitTurnId) === null,
          includeUnattributed: Boolean(inspection?.foundAnchor),
        },
        fallbackToAllTurnErrors: payload.outcome.kind === "failed",
      });

      if (payload.outcome.kind === "completed" && failureKind === "none" && !unrecovered) {
        if (inspection.judgment !== "completed") {
          if (inspection.truncated) {
            if (!inspection.hasRunningToolCall) {
              // The provider reported a normal completion and the newest suffix carries no
              // unrecovered error, but the summary lies before the protection-budget edge.
              // Complete honestly with an explicit truncation notice instead of polling forever,
              // faking a blank summary, or misclassifying the normal completion as failed.
              await this.#settleCompletedTurn({
                job,
                paseo: context.paseo,
                childAgentId: payload.agent.id,
                inspection: withTimelineTruncationNotice(inspection),
                reconciled: false,
                expectedEpoch: epoch,
              });
              return;
            }
            // R219 R2 S2: a truncated slice whose tail still has a running tool call is NOT proven
            // complete. R224 S4: bound the conservative pending rechecks so a tool stuck in
            // `running` can never poll forever; after the explicit window close with an auditable
            // warning notice. This branch is strictly limited to real truncated===true slices.
            const observation = this.#noteTruncatedRunningObservation(job, now);
            if (observation.exhausted) {
              await this.#settleCompletedTurn({
                job,
                paseo: context.paseo,
                childAgentId: payload.agent.id,
                inspection: withTruncatedRunningTimeoutNotice(inspection, { since: observation.since, rechecks: observation.rechecks, now }),
                reconciled: false,
                expectedEpoch: epoch,
              });
              return;
            }
            await this.#armTruncatedRunningPending(
              job,
              now,
              now + TURN_RECHECK_MS,
              observation,
              "turn deferred on empty timeline slice",
              undefined,
              epoch,
            );
            return;
          }
          // Non-truncated empty/deferred slice: ordinary pending-timeline recheck only. Never
          // write S4 truncated-running observation fields and never emit the S4 timeout notice.
          const phase = job.phase;
          phase.pendingTimelineCheck = true;
          phase.recheckAt = now + TURN_RECHECK_MS;
          job.updatedAt = now;
          await this.#commitJob(job, "turn deferred on empty timeline slice", true, epoch);
          return;
        }
        await this.#settleCompletedTurn({
          job,
          paseo: context.paseo,
          childAgentId: payload.agent.id,
          inspection,
          reconciled: false,
          expectedEpoch: epoch,
        });
        return;
      }

      await this.#settleObservedTurn({
        job,
        paseo: context.paseo,
        settings,
        childAgentId: payload.agent.id,
        inspection,
        combinedError,
        failureKind,
        allowFailover: options?.allowFailover !== false,
        signal: context.signal,
        source: "turn",
        failedTurnId: inspection.resolvedTurnId ?? explicitTurnId,
        expectedEpoch: epoch,
      });
    });
  }

  async handleAgentArchiveAfter(agent: PluginHookAgent, paseo?: PaseoApi): Promise<void> {
    if (this.#disposed || !dshProviderSpec(agent.provider)) return;
    const metadata = agent.metadata ?? {};
    const metaJobId = typeof metadata["dsh-orchestrator.jobId"] === "string" ? (metadata["dsh-orchestrator.jobId"] as string) : undefined;
    const job =
      (metaJobId ? this.#store.getJob(metaJobId) : undefined) ??
      this.#store.listJobs().find(
        (candidate) => candidate.phase.kind === "running" && candidate.phase.runtime.childAgentId === agent.id,
      );
    if (!job) return;
    await this.#withJobLock(job.jobId, async () => {
      const epoch = this.#resetEpoch;
      if (this.#disposed || epoch !== this.#resetEpoch) return;
      const current = this.#store.getJob(job.jobId);
      if (!current) return;
      if (current.phase.kind === "spawning" && current.phase.replacingChildId === agent.id) return;
      if (current.phase.kind === "canceling" && current.phase.pendingArchiveChildIds.includes(agent.id)) return;
      if (current.phase.kind === "running" && current.phase.runtime.childAgentId === agent.id) {
        await this.#terminateJob({
          job: current, status: "canceled", nowMs: this.#now(),
          notification: paseo ? { sourceAgentId: agent.id, text: `[dsh-orchestrator] DSH 子任务已被手动归档取消（任务：${current.title} | 供应商：${safeSupplier(current)}）。` } : null,
          ...(paseo ? { paseo } : {}),
          expectedEpoch: epoch,
        });
        return;
      }
      if (current.phase.kind === "canceling") await this.#terminateJob({ job: current, status: "canceled", nowMs: this.#now(), notification: null, expectedEpoch: epoch });
    });
  }

  handleAgentCloseAfter(agent: PluginHookAgent, paseo: PaseoApi, getSettings: () => OrchestratorSettingsValues, delayMs = 5_000, options?: { allowFailover?: () => boolean }): void {
    if (this.#disposed || !dshProviderSpec(agent.provider)) return;
    const job = this.#store.listJobs().find((candidate) => candidate.phase.kind === "running" && candidate.phase.runtime.childAgentId === agent.id);
    if (!job) return;
    this.#clearCloseTimer(job.jobId);
    const timer = setTimeout(() => {
      this.#closeTimers.delete(job.jobId);
      if (this.#disposed) return;
      const reconcileOptions = {
        force: true,
        reconcileFresh: true,
        jobId: job.jobId,
        expectedChildAgentId: agent.id,
        allowFailover: options?.allowFailover ? options.allowFailover() : true,
      };
      const reconcileWith = (activePaseo: PaseoApi, signal?: AbortSignal): Promise<number> =>
        this.reconcile(activePaseo, getSettings(), signal ? { ...reconcileOptions, signal } : reconcileOptions);
      // The handle captured at close time may already be stale; prefer a fresh daemon connection.
      if (this.#daemon.withPaseoApi) {
        let acquired = false;
        void this.#daemon
          .withPaseoApi((freshPaseo, signal) => { acquired = true; return reconcileWith(freshPaseo, signal); }, { timeoutMs: this.#timeouts.create })
          .catch((error) => {
            // Only a failed connection acquisition falls back to the captured handle; a reconcile
            // failure on a live fresh connection must not double-run on the stale one.
            if (!acquired && !this.#disposed) return reconcileWith(paseo);
            throw error;
          })
          .catch((error) => console.error(`[dsh-orchestrator] Deferred close reconcile failed: ${sanitizeLogText(errorMessage(error))}`));
        return;
      }
      // Only a pure unit-test stub without withPaseoApi may reuse the captured handle.
      void reconcileWith(paseo).catch((error) => console.error(`[dsh-orchestrator] Deferred close reconcile failed: ${sanitizeLogText(errorMessage(error))}`));
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.#closeTimers.set(job.jobId, timer);
  }

  recoveryWorkSignature(options: { includeAllRunning: boolean; allowFailover: boolean; nowMs?: number }): string {
    if (this.#disposed || this.#store.isDegraded) return "";
    const nowMs = options.nowMs ?? this.#now();
    const tokens: string[] = [];
    for (const job of this.#store.listJobs()) {
      if (this.#spawning.has(job.jobId) || this.#switching.has(job.jobId)) continue;
      const phase = job.phase;
      if (phase.kind === "spawning" || phase.kind === "canceling") {
        // A future recheck owns the wake-up; do not keep the signature hot and spin.
        if (typeof phase.recheckAt === "number" && phase.recheckAt > nowMs) continue;
        tokens.push(`${job.jobId}|${phase.kind}|${job.updatedAt}`);
        continue;
      }
      if (phase.kind === "terminal") {
        // A local backoff timer owns this job while it is armed; the recovery scheduler must not
        // race it. The token is deliberately attempts-free so repeated failures cannot reset the
        // outer 1.5s -> 60s escalation back to the shortest delay.
        if (this.#notifyTimers.has(job.jobId)) continue;
        if (phase.notification && phase.notification.attempts < MAX_NOTIFY_ATTEMPTS) tokens.push(`${job.jobId}|terminal`);
        continue;
      }
      const futureRecheck = typeof phase.recheckAt === "number" && phase.recheckAt > nowMs;
      // Respect an explicit future recheckAt even past the 3m watchdog; otherwise #deferJob resets backoff forever.
      if (futureRecheck && !options.includeAllRunning) continue;
      const due = nowMs - job.updatedAt >= this.#watchdogMs;
      const recheck = typeof phase.recheckAt === "number" && phase.recheckAt <= nowMs;
      if (options.allowFailover && (phase.pendingTimelineCheck || recheck || due || options.includeAllRunning)) {
        tokens.push(`${job.jobId}|running|${phase.pendingTimelineCheck ? "timeline" : ""}`);
      }
    }
    tokens.sort();
    return tokens.join(";");
  }

  nextWakeAt(options: { nowMs?: number; allowFailover: boolean }): number | null {
    const nowMs = options.nowMs ?? this.#now();
    if (this.#store.isDegraded) return null;
    // StateStore already covers running/canceling rechecks, spawning rechecks/fallbacks, and probes.
    // Pending terminal notifications are driven by recoveryWorkSignature backoff, not a fixed poll.
    return this.#store.nextWakeAt(nowMs);
  }

  async buildSnapshot(paseo: PaseoApi, settings: OrchestratorSettingsValues, options?: { refreshModels?: boolean; cwd?: string; model?: string }): Promise<Snapshot> {
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    const now = this.#now();
    const catalog = await this.#fetchCatalog(paseo, { cwd: options?.cwd, forceRefresh: options?.refreshModels });
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    // Query a specific model's live availability when asked (breaker viewer only); otherwise
    // report the single DeepSeek scheduling target resolved by the shared function.
    const scheduling = this.#resolveSchedulingTarget(catalog.models);
    const targetModel = options?.model?.trim() || scheduling.modelName || this.#schedulingErrorTarget(scheduling);
    const candidates = filterMatchingCandidates(catalog.models, targetModel, this.#effectiveSupplierPriority(settings));
    const availableModels = summarizeAvailableModels(catalog.models);
    // Live availability is derived from the current catalog filter only. Historical open breakers
    // appended by buildSupplierStatuses must not inflate the usable supplier list.
    const isDegraded = this.#store.isDegraded;
    const availableCandidates = isDegraded ? [] : this.#store.listAvailableCandidates(candidates, now);
    const availableSuppliers = [...new Set(availableCandidates.map((candidate) => candidate.supplier))];
    const catalogModel = !candidates.length ? availableModels.find((model) => model.modelName === targetModel) : undefined;
    const referenceCandidate = candidates[0] ?? (catalogModel
      ? {
          supplier: catalogModel.suppliers[0] ?? "default",
          modelName: catalogModel.modelName,
          thinkingOptionIds: catalogModel.thinkingOptionIds,
          defaultThinkingOptionId: catalogModel.highestThinkingOptionId,
        }
      : undefined);
    const effectiveThinkingOptionId = resolveSchedulingThinkingOption(DEFAULT_THINKING_OPTION, referenceCandidate);
    // DSH06：明确不支持推理的模型如实返回 null + thinkingEnabled=false，绝不名义写 high。
    const thinkingEnabled = effectiveThinkingOptionId !== null;
    const hasActiveProbe = !isDegraded && availableCandidates.length === 0 && candidates.some((candidate) =>
      this.#store.effectiveState(candidate.modelId, now) === "half-open" &&
      isProbeLeaseActive(this.#store.current.breakers[candidate.modelId], now),
    );
    let availabilityReason: AvailabilityReason;
    if (isDegraded) availabilityReason = "degraded";
    else if (candidates.length === 0) availabilityReason = "no_models";
    else if (availableCandidates.length > 0) availabilityReason = "available";
    else if (hasActiveProbe) availabilityReason = "probe_in_flight";
    else availabilityReason = "all_exhausted";
    return {
      updatedAt: now, targetModel,
      nextResetAt: this.#earliestResetAt(candidates, targetModel),
      canDispatch: availabilityReason === "available",
      availabilityReason,
      availableCount: availableCandidates.length,
      availableSuppliers,
      effectiveThinkingOptionId,
      thinkingEnabled,
      availableModels,
      suppliers: this.#store.buildSupplierStatuses(candidates, now, targetModel),
      recentJobs: this.#store.listRecentJobs(10), discoveryError: catalog.error ? sanitizeDisplayText(catalog.error) : null,
      persistenceError: this.#store.persistenceError,
      failedNotificationCount: this.#store.listJobs().filter((job) => job.phase.kind === "terminal" && job.phase.notificationFailedAt !== null).length,
    };
  }

  /**
   * Durable, CAS-safe breaker clear; runtime degradation is explicitly overridden for this write.
   * `viewModel` only selects which model the returned snapshot describes (the settings UI's
   * per-model viewer); it never changes which breakers get cleared.
   */
  async clearBreaker(paseo: PaseoApi, settings: OrchestratorSettingsValues, modelId?: string, viewModel?: string, supplierId?: string): Promise<Snapshot> {
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    const wantedSupplier = typeof supplierId === "string" ? supplierId.trim().toLowerCase() : "";
    if (supplierId !== undefined && !wantedSupplier) throw new Error("supplierId must not be blank.");
    await this.#store.saveBreakerMutation((draft) => {
      for (const [key, entry] of Object.entries(draft)) {
        if (!entry) continue;
        // modelId + supplierId is an intersection; either alone filters; neither keeps legacy clear-all.
        if (modelId !== undefined && key !== modelId) continue;
        if (wantedSupplier && String(entry.supplier ?? "default").trim().toLowerCase() !== wantedSupplier) continue;
        Object.assign(entry, { state: "closed", tripKind: null, trippedAt: null, resetAt: null, lastError: null, consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null });
      }
    }, { allowRuntimeDegradedRetry: true });
    if (this.#disposed) throw new Error("dsh-orchestrator has been disposed.");
    this.#onChanged?.();
    return this.buildSnapshot(paseo, settings, { model: viewModel });
  }

  /**
   * Recovery scan for a job's child agent. Every page of a scan is consumed (up to
   * MAX_LIST_PAGES) and the globally most recently updated match wins: a newer attempt
   * can sit on a later page than an older duplicate, so returning on the first matching
   * page would bind the stale child (e.g. canceling would archive the wrong generation).
   * Abnormal termination (disposed, RPC error/timeout, repeated/empty cursor, page cap)
   * reports scanComplete:false while still returning the best match found so far.
   */
  async #findChildAgentByJobId(paseo: PaseoApi, jobId: string, attempt?: number, signal?: AbortSignal): Promise<{ foundId: string | null; scanComplete: boolean }> {
    if (typeof paseo.agents.list !== "function") return { foundId: null, scanComplete: false };
    const expectedAttempt = attempt !== undefined ? String(attempt) : null;
    const scan = async (labels: Record<string, string>) => {
      let cursor: string | undefined;
      const seen = new Set<string>();
      let bestId: string | null = null;
      let bestUpdatedAt = -1;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        if (this.#disposed || signal?.aborted) return { foundId: bestId, scanComplete: false };
        let result;
        try {
          result = await raceTimeout(
            paseo.agents.list({
              includeBackground: true,
              filter: { labels, includeArchived: true, includeBackground: true },
              page: cursor ? { limit: 100, cursor } : { limit: 100 },
            }),
            this.#timeouts.probe,
          );
        } catch {
          return { foundId: bestId, scanComplete: false };
        }
        if (!result || this.#disposed || signal?.aborted) return { foundId: bestId, scanComplete: false };
        for (const entry of result.entries) {
          const agent = (entry as { agent?: Record<string, unknown> }).agent;
          if (!agent || typeof agent.id !== "string" || !agent.id) continue;
          const meta = agent.metadata as Record<string, unknown> | undefined;
          const itemLabels = agent.labels as Record<string, unknown> | undefined;
          if (meta?.["dsh-orchestrator.jobId"] !== jobId && itemLabels?.["dsh-orchestrator.job-id"] !== jobId) continue;
          if (expectedAttempt !== null) {
            const labelAttempt = itemLabels?.["dsh-orchestrator.attempt"];
            const metaAttempt = meta?.["dsh-orchestrator.attempt"];
            const itemAttempt = typeof labelAttempt === "string" && labelAttempt ? labelAttempt : typeof metaAttempt === "string" || typeof metaAttempt === "number" ? String(metaAttempt) : null;
            if (itemAttempt !== null && itemAttempt !== expectedAttempt) continue;
          }
          const updated = typeof agent.updatedAt === "string" ? Date.parse(agent.updatedAt) : Number.NaN;
          const updatedMs = Number.isFinite(updated) ? updated : 0;
          if (bestId === null || updatedMs >= bestUpdatedAt) {
            bestId = agent.id;
            bestUpdatedAt = updatedMs;
          }
        }
        const pageInfo = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null } | undefined;
        if (pageInfo?.hasMore !== true) return { foundId: bestId, scanComplete: true };
        const next = typeof pageInfo.nextCursor === "string" && pageInfo.nextCursor ? pageInfo.nextCursor : null;
        if (!next || seen.has(next) || next === cursor) return { foundId: bestId, scanComplete: false };
        seen.add(next);
        cursor = next;
      }
      return { foundId: bestId, scanComplete: false };
    };

    if (expectedAttempt !== null) {
      const exact = await scan({ "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": jobId, "dsh-orchestrator.attempt": expectedAttempt });
      if (exact.foundId || !exact.scanComplete) return exact;
    }
    if (this.#disposed || signal?.aborted) return { foundId: null, scanComplete: false };
    const primary = await scan({ "dsh-orchestrator.role": "worker", "dsh-orchestrator.job-id": jobId });
    if (primary.foundId || !primary.scanComplete) return primary;
    if (this.#disposed || signal?.aborted) return { foundId: null, scanComplete: false };
    return scan({ "dsh-orchestrator.role": "worker" });
  }

  async #deferJob(job: ManagedJob, dueAt: number, label: string, signal?: AbortSignal, expectedEpoch?: number): Promise<void> {
    if (this.#disposed || signal?.aborted) return;
    if (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch) return;
    if (job.phase.kind !== "running" && job.phase.kind !== "canceling" && job.phase.kind !== "spawning") return;
    const now = this.#now();
    const next = Math.max(job.phase.recheckAt ?? 0, Math.max(now + 1, Math.ceil(dueAt)));
    if (job.phase.recheckAt === next) return;
    job.phase.recheckAt = next;
    await this.#commitJob(job, label, true, expectedEpoch);
  }

  /**
   * R224 r4: an in-place resume whose send RPC has returned (resumeSendUnconfirmed cleared) may run
   * one reconcile beat before the host starts the new turn and writes its resumeMessageId user
   * message. While the timeline has no such anchor and the snapshot still exposes the old failed
   * turn, defer on the existing pendingTimelineCheck/recheckAt cadence inside a bounded grace
   * anchored on job.updatedAt (send confirmation). Returns false once the grace is exhausted so the
   * caller can apply the existing "no new timeline entries after resume" fallback without ever
   * blaming the old error on the current supplier.
   */
  async #deferResumeAnchorPending(job: ManagedJob, now: number, signal: AbortSignal | undefined, expectedEpoch: number): Promise<boolean> {
    if (job.phase.kind !== "running" || !job.phase.resumeMessageId) return false;
    if (now - job.updatedAt >= RESUME_FIRST_TURN_GRACE_MS) return false;
    const phase = job.phase;
    const next = Math.max(phase.recheckAt ?? 0, now + TURN_RECHECK_MS);
    let mutated = false;
    if (!phase.pendingTimelineCheck) {
      phase.pendingTimelineCheck = true;
      mutated = true;
    }
    if (phase.recheckAt !== next) {
      phase.recheckAt = next;
      mutated = true;
    }
    if (mutated) await this.#commitJob(job, "deferred resume first turn pending", true, expectedEpoch);
    return !(this.#disposed || signal?.aborted || expectedEpoch !== this.#resetEpoch);
  }

  /**
   * R224 S4: record one conservative observation of a truncated tail that still shows a running
   * tool call. The first observation starts the persisted window; every later observation
   * increments the persisted recheck count. Either bound ends the pending loop.
   */
  #noteTruncatedRunningObservation(job: ManagedJob, now: number): { since: number; rechecks: number; exhausted: boolean } {
    const phase = job.phase;
    const previousSince =
      phase.kind === "running" && typeof phase.truncatedRunningSince === "number" && Number.isFinite(phase.truncatedRunningSince)
        ? phase.truncatedRunningSince
        : null;
    const previousRechecks =
      phase.kind === "running" && typeof phase.truncatedRunningRechecks === "number" && Number.isFinite(phase.truncatedRunningRechecks)
        ? Math.max(0, Math.floor(phase.truncatedRunningRechecks))
        : 0;
    const since = previousSince ?? now;
    const rechecks = previousRechecks + 1;
    const exhausted = rechecks >= TRUNCATED_RUNNING_PENDING_MAX_RECHECKS || now - since >= TRUNCATED_RUNNING_PENDING_MAX_MS;
    return { since, rechecks, exhausted };
  }

  async #armTruncatedRunningPending(
    job: ManagedJob,
    now: number,
    dueAt: number,
    details: { since: number; rechecks: number },
    label: string,
    signal?: AbortSignal,
    expectedEpoch?: number,
  ): Promise<void> {
    if (this.#disposed || signal?.aborted) return;
    if (expectedEpoch !== undefined && expectedEpoch !== this.#resetEpoch) return;
    if (job.phase.kind !== "running") return;
    const phase = job.phase;
    phase.pendingTimelineCheck = true;
    phase.truncatedRunningSince = details.since;
    phase.truncatedRunningRechecks = details.rechecks;
    phase.recheckAt = Math.max(phase.recheckAt ?? 0, Math.max(now + 1, Math.ceil(dueAt)));
    job.updatedAt = now;
    await this.#commitJob(job, label, true, expectedEpoch);
  }

  async reconcile(
    paseo: PaseoApi,
    settings: OrchestratorSettingsValues,
    options?: {
      force?: boolean;
      reconcileFresh?: boolean;
      jobId?: string;
      expectedChildAgentId?: string;
      allowFailover?: boolean;
      actionableOnly?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<number> {
    if (this.#disposed || options?.signal?.aborted) return 0;
    if (this.#store.isDegraded) return 0;
    await this.#withSelectionLock(() => { if (!this.#disposed) this.#store.reclaimExpiredProbes(this.#now()); });
    if (this.#disposed || options?.signal?.aborted) return 0;

    if (options?.jobId) {
      const changed = await this.#reconcileOne(
        paseo,
        settings,
        options.jobId,
        options.expectedChildAgentId ?? "",
        Boolean(options.reconcileFresh),
        options.allowFailover !== false,
        options.signal,
        true,
      );
      if (this.#disposed || options?.signal?.aborted) return 0;
      if (changed) this.#onChanged?.();
      return changed ? 1 : 0;
    }

    const now = this.#now();
    if (!options?.force && now - this.#lastReconcileAt < 10_000) return 0;
    if (this.#reconciling) return this.#reconciling;
    const jobs = this.#store.listJobs();
    if (!jobs.length) return 0;
    const allowFailover = options?.allowFailover !== false;
    const signal = options?.signal;
    const reconcileFresh = Boolean(options?.reconcileFresh);

    this.#reconciling = (async () => {
      let changed = 0;
      try {
        this.#lastReconcileAt = this.#now();
        const start = this.#cursor % jobs.length;
        const ordered = [...jobs.slice(start), ...jobs.slice(0, start)];
        for (const snapshot of ordered) {
          if (this.#disposed || signal?.aborted) break;
          if (snapshot.phase.kind === "terminal") continue; // Delivered once by #flushNotifications below.
          const jobChanged = await this.#reconcileOne(paseo, settings, snapshot.jobId, "", reconcileFresh, allowFailover, signal, false);
          if (this.#disposed || signal?.aborted) break;
          if (jobChanged) changed += 1;
        }
        if (this.#disposed || signal?.aborted) return 0;
        this.#cursor = (start + 1) % Math.max(1, jobs.length);
        if (!this.#disposed && !signal?.aborted) {
          const delivered = await this.#flushNotifications(paseo, signal);
          if (this.#disposed || signal?.aborted) return 0;
          if (delivered > 0) changed += 1;
        }
        if (changed > 0 && !this.#disposed && !signal?.aborted) this.#onChanged?.();
        return changed;
      } finally {
        this.#reconciling = null;
      }
    })();
    return this.#reconciling;
  }

  async #flushNotifications(paseo: PaseoApi, signal?: AbortSignal): Promise<number> {
    let delivered = 0;
    for (const job of this.#store.listJobs()) {
      if (this.#disposed || signal?.aborted) break;
      if (job.phase.kind !== "terminal" || !job.phase.notification) continue;
      // Do not pre-empt an armed local retry timer; it delivers on its own schedule.
      if (this.#notifyTimers.has(job.jobId)) continue;
      const sent = await this.#withJobLock(job.jobId, async () => {
        const epoch = this.#resetEpoch;
        if (this.#disposed || signal?.aborted || epoch !== this.#resetEpoch) return false;
        const current = this.#store.getJob(job.jobId);
        if (!current || current.phase.kind !== "terminal" || !current.phase.notification) return false;
        // Dead-letter convergence lives in #deliverNotification so every caller shares it.
        return this.#deliverNotification(current, paseo, epoch, signal);
      });
      if (this.#disposed || signal?.aborted) break;
      if (sent) delivered += 1;
    }
    return delivered;
  }

  async #reconcileOne(
    paseo: PaseoApi,
    settings: OrchestratorSettingsValues,
    jobId: string,
    expectedChildAgentId: string,
    reconcileFresh: boolean,
    allowFailover: boolean,
    signal: AbortSignal | undefined,
    deliverTerminal: boolean,
  ): Promise<boolean> {
    const epoch = this.#resetEpoch;
    const epochStale = (): boolean => this.#disposed || epoch !== this.#resetEpoch;
    return this.#withJobLock(jobId, async () => {
      if (epochStale() || signal?.aborted || this.#spawning.has(jobId) || this.#switching.has(jobId)) return false;
      const job = this.#store.getJob(jobId);
      if (!job) return false;
      const phase = job.phase;
      if (phase.kind === "terminal") {
        return deliverTerminal && phase.notification ? this.#deliverNotification(job, paseo, epoch, signal) : false;
      }
      let changed = false;

      if (phase.kind === "spawning") {
        if (phase.replacingChildId && phase.replacingChildId === expectedChildAgentId) return false;
        const found = await this.#findChildAgentByJobId(paseo, jobId, phase.attempt.attempt, signal);
        if (epochStale() || signal?.aborted) return false;
        if (found.foundId) {
          const now = this.#now();
          this.#applyRunning({
            job, attempt: phase.attempt,
            runtime: {
              childAgentId: found.foundId,
              providerId: phase.attempt.providerId,
              modelId: phase.attempt.modelId,
              supplier: phase.attempt.supplier,
              ...runtimeThinkingFieldsFromAttempt(phase.attempt),
            },
            resumeMessageId: null, afterSeq: null, priorTurnIds: [], nowMs: now,
          });
          await this.#commitJob(job, "reconcile bound spawning job", true, epoch);
          if (!epochStale() && !signal?.aborted) {
            if (phase.replacingChildId) void this.#archiveAgent(paseo, phase.replacingChildId, signal).catch(() => undefined);
            this.#consumeEarlyTurn(job.jobId, epoch);
          }
          return true;
        }
        if (!found.scanComplete) {
          await this.#deferJob(job, this.#now() + 15_000, "deferred replacement bind scan", signal, epoch);
          return changed;
        }
        if (this.#now() - job.updatedAt < 60_000) {
          await this.#deferJob(job, job.updatedAt + 60_000, "deferred replacement bind", signal, epoch);
          return changed;
        }
        return (await this.#terminateJob({
          job, status: "failed", nowMs: this.#now(), lastError: "子代理创建过程中断且未在守护进程中找回对应会话",
          notification: { sourceAgentId: job.parentAgentId, text: `[dsh-orchestrator] DSH 子任务创建失败或中断（对账补偿，任务：${job.title} | 供应商：${sanitizePromptConfigText(phase.attempt.supplier)}）。\n请改由你（主 Agent）确认或直接处理。` },
          paseo,
          expectedEpoch: epoch,
          signal,
        })).ok;
      }

      if (phase.kind === "canceling") {
        let childId = phase.childAgentId;
        // 已持久化 childAgentId 说明此前对账已找回真实子会话；回收旧记录时同样按已交付占用名额。
        if (childId) job.firstPromptDelivered = true;
        if (!childId) {
          const found = await this.#findChildAgentByJobId(paseo, jobId, undefined, signal);
          if (epochStale() || signal?.aborted) return false;
          if (found.foundId) {
            childId = found.foundId;
            phase.childAgentId = childId;
            job.firstPromptDelivered = true;
            job.updatedAt = this.#now();
            await this.#commitJob(job, "reconcile rebound canceling child", false, epoch);
            changed = true;
            if (epochStale() || signal?.aborted) return false;
          } else if (!found.scanComplete) {
            await this.#deferJob(job, this.#now() + 15_000, "deferred cancel bind scan", signal, epoch);
            return changed;
          } else {
            return (await this.#terminateJob({ job, status: "canceled", nowMs: this.#now(), notification: null, expectedEpoch: epoch, signal })).ok;
          }
        }
        if (expectedChildAgentId && childId !== expectedChildAgentId) return changed;
        if (!(await this.#archiveAgent(paseo, childId, signal))) {
          if (!epochStale() && !signal?.aborted) await this.#deferJob(job, this.#now() + 15_000, "deferred cancel archive", signal, epoch);
          return changed;
        }
        if (epochStale() || signal?.aborted) return false;
        return (await this.#terminateJob({ job, status: "canceled", nowMs: this.#now(), notification: null, expectedEpoch: epoch, signal })).ok;
      }

      const targetChildId = phase.runtime.childAgentId;
      if (expectedChildAgentId && targetChildId !== expectedChildAgentId) return changed;
      const snapshot = await this.#probeAgent(paseo, targetChildId, signal);
      if (epochStale() || signal?.aborted) return false;
      const now = this.#now();

      if (!snapshot) {
        // `job.updatedAt` moves on every benign commit, so it cannot prove continuous
        // unreadability. Track the first unreadable observation in memory instead.
        const since = this.#unreadableSince.get(jobId) ?? now;
        this.#unreadableSince.set(jobId, since);
        if (now - since >= 5 * 60_000) {
          const found = await this.#findChildAgentByJobId(paseo, jobId, phase.activeAttempt.attempt, signal);
          if (epochStale() || signal?.aborted) return false;
          if (found.foundId) {
            this.#unreadableSince.delete(jobId);
            phase.runtime.childAgentId = found.foundId;
            job.updatedAt = now;
            await this.#commitJob(job, "reconcile rebound running child", true, epoch);
            return true;
          }
          if (!found.scanComplete) {
            // An incomplete scan proves nothing about the child's existence; never terminate on it.
            await this.#deferJob(job, now + 30_000, "deferred unreadable child scan", signal, epoch);
            return changed;
          }
          this.#unreadableSince.delete(jobId);
          return (await this.#terminateJob({
            job, status: "failed", nowMs: now, lastError: "子代理连续不可读且未能在守护进程中找回",
            notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务丢失（对账补偿，任务：${job.title}）。\n请改由你（主 Agent）确认或直接处理。` }, paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
        await this.#deferJob(job, now + 30_000, "deferred unreadable child snapshot", signal, epoch);
        return changed;
      }

      // A readable snapshot breaks the unreadable streak.
      this.#unreadableSince.delete(jobId);
      const agent = snapshot.agent;
      if (!agent || agent.archivedAt) {
        if (!reconcileFresh && now - job.updatedAt < 15_000) {
          await this.#deferJob(job, job.updatedAt + 15_000, "deferred archived child", signal, epoch);
          return changed;
        }
        return (await this.#terminateJob({
          job, status: "canceled", nowMs: now,
          notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务已取消或被清理（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）。` }, paseo,
          expectedEpoch: epoch,
          signal,
        })).ok;
      }

      const lastActivity = Math.max(Number.isFinite(Date.parse(String(agent.updatedAt))) ? Date.parse(String(agent.updatedAt)) : 0, job.updatedAt);
      const fresh = reconcileFresh || phase.pendingTimelineCheck;
      const rawAgentError = typeof agent.lastError === "string" ? agent.lastError : "";

      // R224 r3 mandatory-1 scenario 2: the persisted resume prompt was written ahead but its
      // delivery is still unconfirmed (send was in flight when the background budget aborted, or
      // the process crashed between save and confirmation). Verify the child timeline first:
      // - resumeMessageId user message present => delivery really happened; clear the marker and
      //   continue with the normal reconcile judgment;
      // - absent + idle/error child with no activeTurn => the resume was never delivered; old
      //   errors on the timeline belong to the previous supplier, so NEVER attribute them to the
      //   current tp2 / all_exhausted. Redeliver ONE idempotent resume with the same
      //   resumeMessageId, then let a later reconcile settle from the real new turn output.
      //   R224 r4: real 0.23.0 keeps status:"error" + lastError until the new turn starts, so
      //   status:"error" without activeTurn must trigger the same-id redelivery immediately too.
      if (phase.resumeSendUnconfirmed === true && phase.resumeMessageId) {
        const resumeMessageId = phase.resumeMessageId;
        const deliveryInspection = await withCombinedAbortSignal(this.#disposeController.signal, signal, (boundSignal) =>
          inspectAttemptTimeline(paseo, targetChildId, job, { signal: boundSignal, timeoutMs: this.#timeouts.timeline }),
        );
        if (epochStale() || signal?.aborted) return false;
        const delivered = deliveryInspection?.rawEntries?.some((entry) => {
          const item = entry.item;
          return item?.type === "user_message" && (item.messageId === resumeMessageId || item.clientMessageId === resumeMessageId);
        }) ?? false;
        if (delivered) {
          if (job.phase.kind === "running") {
            job.phase.resumeSendUnconfirmed = false;
            job.updatedAt = this.#now();
            await this.#commitJob(job, "resume send confirmed delivered", true, epoch);
          }
          // Fall through to the normal reconcile judgment with the flag cleared and persisted.
        } else if (!deliveryInspection || deliveryInspection.permanentUnreadableError) {
          // Cannot prove delivery or absence yet: defer without misattributing old timeline errors.
          await this.#deferJob(job, this.#now() + 30_000, "deferred unconfirmed resume timeline", signal, epoch);
          return changed;
        } else if (Boolean(agent.activeTurn) || agent.status === "running" || (agent.status as string) === "initializing") {
          // R224 r5 exhaustive state path 1: explicitly active child (active turn, running or
          // initializing). Keep the 5s cadence, do not resend and never attribute old errors.
          await this.#deferJob(job, this.#now() + TURN_RECHECK_MS, "deferred unconfirmed resume active child", signal, epoch);
          return changed;
        } else if (!agent.activeTurn && (agent.status === "idle" || agent.status === "error")) {
          const resumeText = resumeMessageId.startsWith("dsh-orch:followup:")
            ? (() => {
                const round = Math.max(1, job.followupCount);
                const feedback = job.followupHistory.find((entry) => entry.round === round)?.prompt
                  ?? job.followupHistory[job.followupHistory.length - 1]?.prompt
                  ?? "";
                return `[主代理验收返工 · 第 ${round} 轮]\n${feedback}`;
              })()
            : buildResumePrompt(currentSupplier(job), job.prompt);
          try {
            const resent = await raceTimeout(
              paseo.agents.ref(targetChildId).send(resumeText, {
                sourceAgentId: job.parentAgentId,
                activeTurnBehavior: "queue",
                messageId: resumeMessageId,
              }),
              this.#timeouts.send,
            );
            if (epochStale() || signal?.aborted) {
              // Recovery budget expired during the compensating resend: keep unconfirmed durable.
              return false;
            }
            if (resent === null) throw Object.assign(new Error("resume resend timed out"), { code: "ETIMEDOUT" });
            if (job.phase.kind === "running") {
              const resendNow = this.#now();
              job.phase.resumeSendUnconfirmed = false;
              job.phase.pendingTimelineCheck = true;
              job.phase.recheckAt = Math.max(job.phase.recheckAt ?? 0, resendNow + TURN_RECHECK_MS);
              job.updatedAt = resendNow;
              this.#store.upsertJob(job);
              try {
                await this.#store.save(resendNow);
              } catch {
                if (epochStale()) return false;
                if (job.phase.kind === "running") {
                  job.phase.resumeSendUnconfirmed = true;
                  job.updatedAt = this.#now();
                  this.#store.upsertJob(job);
                }
                return changed;
              }
              this.#onChanged?.();
            }
            return true;
          } catch (error) {
            if (epochStale()) return false;
            if (signal?.aborted) return false;
            if (isUncertainTransportError(error) || isAbortError(error)) {
              // Delivery is still uncertain: keep the unconfirmed marker and defer, never blaming
              // the old timeline errors on the current supplier.
              await this.#deferJob(job, this.#now() + 30_000, "deferred unconfirmed resume resend uncertain", signal, epoch);
              return changed;
            }
            const message = errorMessage(error);
            await this.#terminateJob({
              job,
              status: "failed",
              nowMs: this.#now(),
              lastError: `切源续跑补发被拒绝：${message}`,
              notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务续跑补发被拒绝（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：\n${sanitizeDisplayText(message)}\n请改由你（主 Agent）直接处理。` },
              paseo,
              expectedEpoch: epoch,
              signal,
            });
            return !(epochStale() || signal?.aborted);
          }
        } else {
          // R224 r5 exhaustive state path 3: every remaining non-active stopped state (e.g. a
          // non-archived status:"closed" or any other inactive stopped status). The resume prompt
          // was never observed in the timeline and this child can no longer receive it: settle
          // deterministically terminal/failed with a parent notice, clear resumeSendUnconfirmed,
          // and NEVER call recordFailure to blame/trip the current tp2 breaker for an undelivered
          // prompt. (Archived children were already handled by the earlier canceled path.)
          const stoppedStatus = typeof agent.status === "string" && agent.status ? sanitizeDisplayText(agent.status) : "unknown";
          const stoppedReason = `切源续跑消息尚未送达前子会话已关闭或停止（状态：${stoppedStatus}；未触发熔断，旧失败不归因当前供应商）`;
          if (job.phase.kind === "running") job.phase.resumeSendUnconfirmed = false;
          return (await this.#terminateJob({
            job,
            status: "failed",
            nowMs: this.#now(),
            lastError: stoppedReason,
            notification: {
              sourceAgentId: targetChildId,
              text: `[dsh-orchestrator] DSH 子任务未产出最终结果（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：\n${stoppedReason}\n请检查子代理状态或改由你（主 Agent）直接处理。`,
            },
            paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
      }

      if (agent.status === "error" || agent.status === "closed") {
        if (!fresh && now - lastActivity < 30_000) {
          await this.#deferJob(job, lastActivity + 30_000, "deferred error reconcile", signal, epoch);
          return changed;
        }
        const inspection = await withCombinedAbortSignal(this.#disposeController.signal, signal, (boundSignal) =>
          inspectAttemptTimeline(paseo, targetChildId, job, { signal: boundSignal, timeoutMs: this.#timeouts.timeline }),
        );
        if (epochStale() || signal?.aborted) return false;
        // R224 r4 mandatory: an in-place resume may still expose the previous failed turn
        // (status:"error"/"closed" + old lastError) until the new turn writes its resumeMessageId
        // user message. Never consume that stale error for the current supplier: defer within the
        // bounded first-turn grace, then use the "no new timeline entries after resume" fallback
        // without recording a breaker failure for the current supplier.
        if (phase.resumeMessageId && !inspection?.foundAnchor && (rawAgentError || (inspection?.unrecoveredErrors.length ?? 0) > 0)) {
          if (await this.#deferResumeAnchorPending(job, now, signal, epoch)) return changed;
          if (epochStale() || signal?.aborted) return false;
          const staleReason = "切源续跑后子代理未产生任何新时间线条目（仍停留在上一段失败态；旧失败不归因当前供应商，未触发熔断）";
          return (await this.#terminateJob({
            job, status: "failed", nowMs: this.#now(), lastError: staleReason,
            notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务未产出最终结果（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：\n${staleReason}\n请检查子代理状态或改由你（主 Agent）直接处理。` },
            paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
        if (inspection?.permanentUnreadableError && !rawAgentError) {
          const reason = `子代理在守护进程重启或异常后已关闭，且会话历史不可恢复（${inspection.permanentUnreadableError}）`;
          return (await this.#terminateJob({
            job, status: "failed", nowMs: now, lastError: reason,
            notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务已停止且历史不可恢复（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：
${reason}
请改由你（主 Agent）确认或直接处理。` },
            paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
        if (!inspection && !rawAgentError) {
          if (now - lastActivity >= 2 * 60_000) {
            const reason = "子代理已停止且时间线连续不可读超过 2 分钟";
            return (await this.#terminateJob({
              job, status: "failed", nowMs: now, lastError: reason,
              notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务异常停止且无法读取结果（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：
${reason}
请改由你（主 Agent）确认或直接处理。` },
              paseo,
              expectedEpoch: epoch,
              signal,
            })).ok;
          }
          await this.#deferJob(job, now + 30_000, "deferred unreadable error tail", signal, epoch);
          return changed;
        }
        const combinedError = [rawAgentError, inspection?.unrecoveredErrors.join("\n") ?? ""].filter(Boolean).join("\n") || "子代理在插件重载或异常后已停止";
        const failureKind = classifyTurnFailure({
            outcomeMessage: rawAgentError,
            entries: inspection?.scopedEntries ?? [],
            turnId: inspection?.resolvedTurnId ?? null,
            options: {
              allowLatestFallback: (inspection?.resolvedTurnId ?? null) === null,
              includeUnattributed: Boolean(inspection?.foundAnchor),
            },
            fallbackToAllTurnErrors: true,
          });
        await this.#settleObservedTurn({
          job, paseo, settings, childAgentId: targetChildId, inspection, combinedError, failureKind,
          allowFailover, signal, source: "reconcile", cancelOnAbort: false,
          expectedEpoch: epoch,
        });
        if (epochStale() || signal?.aborted) return false;
        return true;
      }

      if (agent.status === "idle" && !agent.activeTurn) {
        if (!fresh && now - lastActivity < 60_000) {
          await this.#deferJob(job, lastActivity + 60_000, "deferred idle reconcile", signal, epoch);
          return changed;
        }
        const inspection = await withCombinedAbortSignal(this.#disposeController.signal, signal, (boundSignal) =>
          inspectAttemptTimeline(paseo, targetChildId, job, { signal: boundSignal, timeoutMs: this.#timeouts.timeline }),
        );
        if (epochStale() || signal?.aborted) return false;
        if (!inspection && !rawAgentError) {
          if (now - lastActivity >= 5 * 60_000) {
            const reason = "子代理变为空闲且时间线连续不可读超过 5 分钟";
            return (await this.#terminateJob({
              job, status: "failed", nowMs: now, lastError: reason,
              notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务无法读取结果（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：
${reason}
请改由你（主 Agent）确认或直接处理。` },
              paseo,
              expectedEpoch: epoch,
              signal,
            })).ok;
          }
          await this.#deferJob(job, now + 60_000, "deferred unreadable idle tail", signal, epoch);
          return changed;
        }
        // R224 r4 mandatory: the idle snapshot may still carry the previous failed turn's old
        // lastError before the new turn's resumeMessageId anchor appears; bound the wait and fall
        // back without ever attributing the stale error to the current supplier / tripping a breaker.
        if (phase.resumeMessageId && !inspection?.foundAnchor && (rawAgentError || (inspection?.unrecoveredErrors.length ?? 0) > 0)) {
          if (await this.#deferResumeAnchorPending(job, now, signal, epoch)) return changed;
          if (epochStale() || signal?.aborted) return false;
          const staleReason = "切源续跑后子代理未产生任何新时间线条目（旧失败态尚未被新回合替换；旧失败不归因当前供应商，未触发熔断）";
          return (await this.#terminateJob({
            job, status: "failed", nowMs: this.#now(), lastError: staleReason,
            notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务未产出最终结果（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：\n${staleReason}\n请检查子代理状态或改由你（主 Agent）直接处理。` },
            paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
        const combinedError = [rawAgentError, inspection?.unrecoveredErrors.join("\n") ?? ""].filter(Boolean).join("\n");
        if (combinedError) {
          const failureKind = classifyTurnFailure({
            outcomeMessage: rawAgentError,
            entries: inspection?.scopedEntries ?? [],
            turnId: inspection?.resolvedTurnId ?? null,
            options: {
              allowLatestFallback: (inspection?.resolvedTurnId ?? null) === null,
              includeUnattributed: Boolean(inspection?.foundAnchor),
            },
            fallbackToAllTurnErrors: false,
          });
          await this.#settleObservedTurn({
            job, paseo, settings, childAgentId: targetChildId, inspection, combinedError, failureKind,
            allowFailover, signal, source: "reconcile", cancelOnAbort: false,
            expectedEpoch: epoch,
          });
          if (epochStale() || signal?.aborted) return false;
          return true;
        }
        if (inspection?.permanentUnreadableError) {
          const reason = `子代理变为空闲，但会话历史不可恢复（${inspection.permanentUnreadableError}）`;
          return (await this.#terminateJob({
            job, status: "failed", nowMs: now, lastError: reason,
            notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务历史不可恢复（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：
${reason}
请检查子代理状态或改由你（主 Agent）直接处理。` },
            paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
        if (!inspection) {
          await this.#deferJob(job, now + 60_000, "deferred empty idle tail", signal, epoch);
          return changed;
        }
        if (inspection.truncated && inspection.hasRunningToolCall) {
          // R219 R2 S2: idle + truncated tail with an unfinished running tool call stays pending
          // verification/in-progress instead of being marked completed (or failed) prematurely.
          // R224 S4: bound the pending rechecks so a tool that never leaves `running` closes with
          // an auditable warning notice instead of polling every 60s forever.
          const observation = this.#noteTruncatedRunningObservation(job, now);
          if (observation.exhausted) {
            await this.#settleCompletedTurn({
              job,
              paseo,
              childAgentId: targetChildId,
              inspection: withTruncatedRunningTimeoutNotice(inspection, { since: observation.since, rechecks: observation.rechecks, now }),
              reconciled: true,
              expectedEpoch: epoch,
              signal,
            });
            return !(epochStale() || signal?.aborted);
          }
          await this.#armTruncatedRunningPending(
            job,
            now,
            now + 60_000,
            observation,
            "deferred pending-verification idle turn (truncated running tool)",
            signal,
            epoch,
          );
          return changed;
        }
        if (inspection.judgment === "completed" || inspection.truncated) {
          await this.#settleCompletedTurn({
            job,
            paseo,
            childAgentId: targetChildId,
            inspection: inspection.judgment === "completed" ? inspection : withTimelineTruncationNotice(inspection),
            reconciled: true,
            expectedEpoch: epoch,
            signal,
          });
          return !(epochStale() || signal?.aborted);
        }
        if (now - lastActivity >= 60_000) {
          const emptyReason = phase.resumeMessageId
            ? "切源续跑后子代理变为空闲且未产生任何新时间线条目（可能被取消或异常中断，未触发熔断）"
            : "子任务已停止但未观察到最终文本回复（可能被取消或异常中断，未触发熔断）";
          return (await this.#terminateJob({
            job, status: "failed", nowMs: now, lastError: emptyReason,
            notification: { sourceAgentId: targetChildId, text: `[dsh-orchestrator] DSH 子任务未产出最终结果（对账补偿，任务：${job.title} | 供应商：${safeSupplier(job)}）：\n${emptyReason}\n请检查子代理状态或改由你（主 Agent）直接处理。` }, paseo,
            expectedEpoch: epoch,
            signal,
          })).ok;
        }
        await this.#deferJob(job, now + 60_000, "deferred incomplete idle turn", signal, epoch);
        return changed;
      }
      if (now - job.updatedAt >= this.#watchdogMs || (typeof phase.recheckAt === "number" && phase.recheckAt <= now)) {
        // A probe is a long-lived half-open lease: the watchdog tick must renew it, otherwise a
        // healthy >10m probe can lose its lease mid-run and be reclaimed by a competing dispatch.
        if (phase.activeAttempt.isProbe) this.#store.renewProbe(phase.activeAttempt.modelId, jobId, now);
        await this.#deferJob(job, now + this.#watchdogMs, "deferred active running watchdog", signal, epoch);
      }
      return changed;
    });
  }

  async #probeAgent(paseo: PaseoApi, childAgentId: string, signal?: AbortSignal) {
    if (this.#disposed || signal?.aborted) return null;
    try {
      const snapshot = await raceTimeout(paseo.agents.ref(childAgentId).refresh(), this.#timeouts.probe);
      if (this.#disposed || signal?.aborted) return null;
      return snapshot;
    } catch {
      return null;
    }
  }
}
