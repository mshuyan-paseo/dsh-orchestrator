import type { JobStatus, TripKind } from "../shared/contracts.ts";
import { QUOTA_RESET_POLICY, type QuotaResetPolicyId } from "../shared/reset-policy.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../shared/settings.ts";
import { parseDshModelEntry } from "./models.ts";

export const MAX_FOLLOWUP_HISTORY = 6;

/** Immutable description of one attempted provider/model delivery. */
export interface AttemptSpec {
  providerId: string;
  modelId: string;
  supplier: string;
  promptMessageId: string;
  attempt: number;
  breakerTripCount: number;
  isProbe: boolean;
  startedAt: number;
  /**
   * 240-O R106 D5: actual resolved reasoning level applied for this attempt. A concrete string is
   * the mapped declared level; `null` means the selected model explicitly does not support
   * reasoning (thinkingEnabled=false). Absent on legacy state means the actual level is UNKNOWN —
   * never infer the highest or a default level from it.
   */
  thinkingOptionId?: string | null;
}

/** Child-side binding confirmed by the daemon; a later switch failure never rolls it back. */
export interface RuntimeBinding {
  childAgentId: string;
  providerId: string;
  modelId: string;
  supplier: string;
  /**
   * Concrete reasoning level actually applied to the child. Optional for backward compatibility
   * with state written before per-job thinking selection; when absent the engine treats the applied
   * level as unknown and re-applies config on an explicit follow-up change instead of guessing.
   */
  thinkingOptionId?: string;
  /**
   * 派单 143-A DSH06：推理是否真正启用。false 表示所选模型明确不支持推理（此时不写
   * thinkingOptionId）；缺省见于旧状态文件，按未知/兼容处理，不把缺省误当未启用。
   */
  thinkingEnabled?: boolean;
}

export interface FollowupEntry {
  round: number;
  prompt: string;
  createdAt: number;
}

/** 派单 166（R65）：一次升级任务的来源记录；持久化在升级任务（新会话）上，供评估默认模型。 */
export interface JobEscalation {
  fromJobId: string;
  fromModel: string;
  reason: string;
  at: number;
}

export type JobRoundOutcome = "completed" | "failed" | "all_exhausted" | "canceled";

/**
 * 派单 166（R65）：逐轮推理等级与结局。round 从 1 起按该任务被结算的轮次递增；thinkingOptionId
 * 是运行时实际应用/映射后的档位（明确不支持推理的模型为 null），outcome 是该轮终态。
 * 旧状态文件没有此字段时保持缺失——升级核验按“无法证明”处理，绝不猜测。
 */
export interface JobRoundRecord {
  round: number;
  thinkingOptionId: string | null;
  outcome: JobRoundOutcome;
  /**
   * 240-O R106 D5: true when the runtime binding predates persisted per-attempt levels and the
   * actual level cannot be proven. Such rounds are excluded from highest-tier escalation proof.
   */
  thinkingUnknown?: boolean;
}

export interface PendingNotification {
  parentAgentId: string;
  sourceAgentId: string;
  text: string;
  messageId: string;
  attempts: number;
  lastAttemptAt: number | null;
  lastError: string | null;
}

/** Four exclusive phases; overlapping Batch-1 flags are gone, so illegal states are unrepresentable. */
export type JobPhase =
  | {
      kind: "spawning";
      attempt: AttemptSpec;
      replacingChildId?: string;
      reason: "initial" | "failover" | "followup";
      recheckAt: number | null;
    }
  | {
      kind: "running";
      runtime: RuntimeBinding;
      activeAttempt: AttemptSpec;
      resumeMessageId: string | null;
      /**
       * R224 r3: true while a persisted resume prompt (resumeMessageId) has been written ahead but
       * its delivery is not yet confirmed. Missing/absent on old snapshots means false.
       */
      resumeSendUnconfirmed?: boolean;
      afterSeq: number | null;
      priorTurnIds: string[];
      pendingTimelineCheck: boolean;
      recheckAt: number | null;
      /** R224 S4: first observation time of a truncated tail that still shows a running tool call. */
      truncatedRunningSince?: number | null;
      /** R224 S4: number of conservative pending rechecks recorded for that truncated running tail. */
      truncatedRunningRechecks?: number;
    }
  | { kind: "canceling"; childAgentId: string | null; runtime: RuntimeBinding | null; pendingArchiveChildIds: string[]; recheckAt: number | null }
  | {
      kind: "terminal";
      status: Exclude<JobStatus, "running">;
      runtime: RuntimeBinding | null;
      finishedAt: number;
      notification: PendingNotification | null;
      notificationFailedAt: number | null;
      notificationError: string | null;
    };

export interface ManagedJob {
  jobId: string;
  title: string;
  prompt: string;
  originalPrompt: string;
  followupHistory: FollowupEntry[];
  followupCount: number;
  parentAgentId: string;
  workspaceId: string | null;
  cwd: string;
  /**
   * Model name this job is pinned to. Optional for backward compatibility: state written before
   * per-job model selection may omit it. Dispatch 141: the live target always comes from
   * `resolveSchedulingModel` (DeepSeek-only: active `routingRoles.schedulingModel` when available,
   * else newest DeepSeek); legacy qwen/glm values persisted here are migrated on the next
   * follow-up/failover without interrupting a healthy running turn. Settings no longer carry a targetModel.
   */
  targetModel?: string;
  /** 派单 166（R65）：难题升级后的钉定型号与来源记录；旧的无此标记 qwen/glm 任务仍迁移 DeepSeek。 */
  escalation?: JobEscalation;
  /**
   * 240-O R106 D6: set on a never-run escalation attempt that was superseded by a successful retry
   * of the same source job. Persisted so followup can never revive the replaced attempt, even
   * after restart; the message points at this new task id.
   */
  replacedBy?: string;
  /** 派单 166（R65）：逐轮实际推理等级与结局；旧记录缺字段表示无法证明，不伪造。 */
  rounds?: JobRoundRecord[];
  /**
   * 派单 166 发版前补丁：可靠交付证据——子会话已真实绑定且首个提示已交给宿主。
   * 仅在实际拿到 create handle、由对账/早到回合确认绑定子会话或进入 running 时置 true；
   * 从未送达的失败/取消记录保持缺失。旧文件缺此字段时结合 phase.runtime / 真实档位记录保守判断。
   */
  firstPromptDelivered?: boolean;
  /**
   * Reasoning level requested for this job. Optional for backward compatibility: when omitted the
   * engine falls back to `DEFAULT_THINKING_OPTION` = `"high"` (shared/settings.ts) and maps it to
   * the selected model's nearest declared level via `resolveSchedulingThinkingOption` (ties toward
   * the higher level). Settings no longer carry a thinkingOptionId. Pinned at dispatch/follow-up so
   * failover and recovery keep the job's requested level rather than drifting to a live default.
   */
  requestedThinkingOptionId?: ThinkingLevel;
  attempts: number;
  triedModelIds: string[];
  triedSuppliers: string[];
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  phase: JobPhase;
}

export interface BreakerEntry {
  modelId: string;
  supplier: string;
  modelName: string;
  state: "closed" | "open";
  tripKind: TripKind | null;
  trippedAt: number | null;
  resetAt: number | null;
  lastError: string | null;
  tripCount: number;
  consecutiveBurstTrips: number;
  probeInFlightJobId: string | null;
  probeLeaseExpiresAt: number | null;
  lastSuccessAt: number | null;
}

export interface PersistedState {
  version: 1;
  quotaResetPolicy?: QuotaResetPolicyId;
  breakers: Record<string, BreakerEntry>;
  jobs: Record<string, ManagedJob>;
  /** 未知/未来版本的顶层字段原样保留（派单 166 状态编解码前向兼容）。 */
  [key: string]: unknown;
}

export function emptyState(): PersistedState {
  return { version: 1, quotaResetPolicy: QUOTA_RESET_POLICY.id, breakers: {}, jobs: {} };
}

/** Keeps the first (original) follow-up and the most recent five. */
export function trimFollowupHistory(history: readonly FollowupEntry[]): FollowupEntry[] {
  return history.length <= MAX_FOLLOWUP_HISTORY ? [...history] : [history[0]!, ...history.slice(-(MAX_FOLLOWUP_HISTORY - 1))];
}

type RawRecord = Record<string, unknown>;
const asRecord = (value: unknown): RawRecord | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as RawRecord) : null);
const asString = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asOptionalString = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
const asNumber = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const asOptionalNumber = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];

function unknownFields(raw: RawRecord, known: ReadonlySet<string>): RawRecord {
  const extras: RawRecord = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!known.has(key)) extras[key] = structuredClone(value);
  }
  return extras;
}

const ESCALATION_KEYS = new Set(["fromJobId", "fromModel", "reason", "at"]);
const ROUND_KEYS = new Set(["round", "thinkingOptionId", "outcome", "thinkingUnknown"]);

function asEscalation(raw: unknown): JobEscalation | null {
  const record = asRecord(raw);
  if (!record) return null;
  const fromJobId = asOptionalString(record.fromJobId);
  const fromModel = asOptionalString(record.fromModel);
  const at = asOptionalNumber(record.at);
  if (!fromJobId || !fromModel || typeof record.reason !== "string" || at === null) return null;
  return { ...unknownFields(record, ESCALATION_KEYS), fromJobId, fromModel, reason: record.reason, at } as JobEscalation;
}

function asRounds(raw: unknown): JobRoundRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rounds: JobRoundRecord[] = [];
  for (const [index, item] of raw.entries()) {
    const record = asRecord(item);
    if (!record) continue;
    const outcome = record.outcome;
    if (outcome !== "completed" && outcome !== "failed" && outcome !== "all_exhausted" && outcome !== "canceled") continue;
    const rawThinking = record.thinkingOptionId;
    if (rawThinking !== null && rawThinking !== undefined && typeof rawThinking !== "string") continue;
    const thinkingOptionId = typeof rawThinking === "string" && rawThinking.trim() ? rawThinking.trim() : null;
    const thinkingUnknown = record.thinkingUnknown === true;
    const round = Math.max(1, Math.floor(asNumber(record.round, index + 1)));
    rounds.push({
      ...unknownFields(record, ROUND_KEYS),
      round,
      thinkingOptionId,
      ...(thinkingUnknown ? { thinkingUnknown: true } : {}),
      outcome,
    } as JobRoundRecord);
  }
  return rounds;
}

// Every persisted job key the codec knows (current + legacy flat shape). Unknown keys are preserved.
const KNOWN_JOB_KEYS = new Set([
  "jobId", "title", "prompt", "originalPrompt", "initialPrompt", "followupHistory", "followupCount",
  "parentAgentId", "workspaceId", "cwd", "targetModel", "requestedThinkingOptionId", "attempts",
  "triedModelIds", "triedSuppliers", "lastError", "createdAt", "updatedAt", "phase", "rounds", "escalation", "firstPromptDelivered", "replacedBy",
  // Legacy flat fields consumed/migrated by legacyPhase/sanitizeJob.
  "currentModelId", "currentSupplier", "providerId", "currentAttemptBreakerTripCount", "currentAttemptIsProbe",
  "childAgentId", "runtimeModelId", "runtimeSupplier", "status", "pendingCancelArchive", "pendingArchiveChildIds",
  "recheckAt", "pendingParentNotification", "notificationFailedAt", "notificationError", "pendingReplacementIntent",
  "pendingResumeIntent", "promptMessageId", "resumeMessageId", "resumeAfterSeq", "resumeFailedTurnIds",
  "pendingTimelineCheck",
]);

function asAttempt(raw: unknown): AttemptSpec | null {
  const record = asRecord(raw);
  if (!record || !asString(record.modelId)) return null;
  const attempt: AttemptSpec = {
    providerId: asString(record.providerId), modelId: asString(record.modelId),
    supplier: asString(record.supplier, "default"), promptMessageId: asString(record.promptMessageId),
    attempt: Math.max(1, Math.floor(asNumber(record.attempt, 1))),
    breakerTripCount: Math.max(0, Math.floor(asNumber(record.breakerTripCount, 0))),
    isProbe: record.isProbe === true, startedAt: asNumber(record.startedAt, Date.now()),
  };
  // Preserve the distinction between persisted null (explicit non-thinking), a concrete level,
  // and a legacy field that is absent (unknown). Invalid values are treated as unknown.
  if (Object.prototype.hasOwnProperty.call(record, "thinkingOptionId")) {
    if (record.thinkingOptionId === null) {
      attempt.thinkingOptionId = null;
    } else if (typeof record.thinkingOptionId === "string" && record.thinkingOptionId.trim()) {
      attempt.thinkingOptionId = record.thinkingOptionId.trim();
    }
  }
  return attempt;
}

function asRuntime(raw: unknown): RuntimeBinding | null {
  const record = asRecord(raw);
  if (!record || !asString(record.childAgentId) || !asString(record.modelId)) return null;
  const thinkingOptionId = asOptionalString(record.thinkingOptionId);
  const thinkingEnabled = typeof record.thinkingEnabled === "boolean" ? record.thinkingEnabled : undefined;
  return {
    childAgentId: asString(record.childAgentId), providerId: asString(record.providerId),
    modelId: asString(record.modelId), supplier: asString(record.supplier, "default"),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
  };
}

function asNotification(raw: unknown): PendingNotification | null {
  const record = asRecord(raw);
  if (!record || !asString(record.parentAgentId) || !asString(record.sourceAgentId) || !asString(record.text) || !asString(record.messageId)) return null;
  return {
    parentAgentId: asString(record.parentAgentId), sourceAgentId: asString(record.sourceAgentId),
    text: asString(record.text), messageId: asString(record.messageId),
    attempts: Math.max(0, Math.floor(asNumber(record.attempts, 0))),
    lastAttemptAt: asOptionalNumber(record.lastAttemptAt),
    lastError: typeof record.lastError === "string" ? record.lastError : null,
  };
}

function attemptFrom(modelId: string, supplier: string, providerId: string, promptMessageId: string, attempt: number, breakerTripCount: number, isProbe: boolean, startedAt: number): AttemptSpec {
  return {
    providerId, modelId, supplier, promptMessageId,
    attempt: Math.max(1, Math.floor(attempt)), breakerTripCount: Math.max(0, Math.floor(breakerTripCount)),
    isProbe, startedAt,
  };
}

function asPhase(raw: unknown, updatedAt: number): JobPhase | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (record.kind === "spawning") {
    const attempt = asAttempt(record.attempt);
    if (!attempt) return null;
    return {
      kind: "spawning", attempt,
      ...(asOptionalString(record.replacingChildId) ? { replacingChildId: asString(record.replacingChildId) } : {}),
      reason: record.reason === "failover" || record.reason === "followup" ? record.reason : "initial",
      recheckAt: asOptionalNumber(record.recheckAt),
    };
  }
  if (record.kind === "running") {
    const runtime = asRuntime(record.runtime);
    const activeAttempt = asAttempt(record.activeAttempt);
    if (!runtime || !activeAttempt) return null;
    return {
      kind: "running", runtime, activeAttempt,
      resumeMessageId: asOptionalString(record.resumeMessageId), afterSeq: asOptionalNumber(record.afterSeq),
      resumeSendUnconfirmed: record.resumeSendUnconfirmed === true,
      priorTurnIds: asStringArray(record.priorTurnIds),
      pendingTimelineCheck: record.pendingTimelineCheck === true, recheckAt: asOptionalNumber(record.recheckAt),
      truncatedRunningSince: asOptionalNumber(record.truncatedRunningSince),
      truncatedRunningRechecks: Math.max(0, Math.floor(asNumber(record.truncatedRunningRechecks, 0))),
    };
  }
  if (record.kind === "canceling") {
    return {
      kind: "canceling", childAgentId: asOptionalString(record.childAgentId), runtime: asRuntime(record.runtime),
      pendingArchiveChildIds: asStringArray(record.pendingArchiveChildIds), recheckAt: asOptionalNumber(record.recheckAt),
    };
  }
  if (record.kind === "terminal") {
    const status = record.status;
    return {
      kind: "terminal",
      status: status === "completed" || status === "failed" || status === "all_exhausted" || status === "canceled" ? status : "failed",
      runtime: asRuntime(record.runtime), finishedAt: asNumber(record.finishedAt, updatedAt),
      notification: asNotification(record.notification),
      notificationFailedAt: asOptionalNumber(record.notificationFailedAt),
      notificationError: typeof record.notificationError === "string" ? record.notificationError : null,
    };
  }
  return null;
}

function legacyAttempt(record: RawRecord, promptMessageId: string): AttemptSpec {
  return attemptFrom(
    asString(record.currentModelId), asString(record.currentSupplier, "default"), asString(record.providerId),
    promptMessageId, asNumber(record.attempts, 1), asNumber(record.currentAttemptBreakerTripCount, 0),
    record.currentAttemptIsProbe === true, asNumber(record.createdAt, Date.now()),
  );
}

/** Migrates the Batch-1 flat shape; every branch yields a valid phase or drops the entry. */
function legacyPhase(record: RawRecord, updatedAt: number): JobPhase | null {
  const modelId = asString(record.currentModelId);
  if (!modelId) return null;
  const childAgentId = asString(record.childAgentId);
  const runtime: RuntimeBinding | null = childAgentId
    ? {
        childAgentId, providerId: asString(record.providerId), modelId: asString(record.runtimeModelId) || modelId,
        supplier: asString(record.runtimeSupplier) || asString(record.currentSupplier, "default"),
      }
    : null;
  const status: JobStatus =
    record.status === "completed" || record.status === "failed" || record.status === "all_exhausted" || record.status === "canceled"
      ? record.status
      : "running";

  if (record.pendingCancelArchive === true) {
    return {
      kind: "canceling", childAgentId: childAgentId || null, runtime,
      pendingArchiveChildIds: asStringArray(record.pendingArchiveChildIds), recheckAt: asOptionalNumber(record.recheckAt),
    };
  }
  if (status !== "running") {
    return {
      kind: "terminal", status, runtime, finishedAt: updatedAt,
      notification: asNotification(record.pendingParentNotification),
      notificationFailedAt: asOptionalNumber(record.notificationFailedAt),
      notificationError: typeof record.notificationError === "string" ? record.notificationError : null,
    };
  }

  const replacement = asRecord(record.pendingReplacementIntent);
  if (replacement) {
    if (!asString(replacement.modelId) || !asString(replacement.previousChildAgentId)) return null;
    return {
      kind: "spawning", reason: "failover", replacingChildId: asString(replacement.previousChildAgentId),
      recheckAt: asOptionalNumber(record.recheckAt),
      attempt: attemptFrom(
        asString(replacement.modelId), asString(replacement.supplier, "default"),
        asString(replacement.providerId) || asString(record.providerId), asString(replacement.promptMessageId),
        asNumber(replacement.attempt, 1), asNumber(replacement.breakerTripCount, 0),
        replacement.isProbe === true, asNumber(replacement.createdAt, updatedAt),
      ),
    };
  }

  const resume = asRecord(record.pendingResumeIntent);
  if (resume) {
    if (!asString(resume.modelId)) return null;
    const attempt = attemptFrom(
      asString(resume.modelId), asString(resume.supplier, "default"),
      asString(resume.providerId) || asString(record.providerId), asString(resume.messageId),
      asNumber(resume.attempts, 1), asNumber(resume.breakerTripCount, 0),
      resume.isProbe === true, asNumber(resume.createdAt, updatedAt),
    );
    if (!runtime) return { kind: "spawning", attempt, reason: "failover", recheckAt: asOptionalNumber(record.recheckAt) };
    const priorTurnIds = asStringArray(resume.failedTurnIds);
    const failedTurnId = asOptionalString(resume.failedTurnId);
    if (failedTurnId && !priorTurnIds.includes(failedTurnId)) priorTurnIds.push(failedTurnId);
    return {
      kind: "running", runtime, activeAttempt: attempt, resumeMessageId: asString(resume.messageId) || null,
      afterSeq: asOptionalNumber(resume.preSwitchSeq), priorTurnIds,
      resumeSendUnconfirmed: record.resumeSendUnconfirmed === true,
      pendingTimelineCheck: record.pendingTimelineCheck === true, recheckAt: asOptionalNumber(record.recheckAt),
      truncatedRunningSince: asOptionalNumber(record.truncatedRunningSince),
      truncatedRunningRechecks: Math.max(0, Math.floor(asNumber(record.truncatedRunningRechecks, 0))),
    };
  }

  if (!runtime) return { kind: "spawning", attempt: legacyAttempt(record, asString(record.promptMessageId)), reason: "initial", recheckAt: asOptionalNumber(record.recheckAt) };
  return {
    kind: "running", runtime, activeAttempt: legacyAttempt(record, asString(record.promptMessageId)),
    resumeMessageId: asOptionalString(record.resumeMessageId), afterSeq: asOptionalNumber(record.resumeAfterSeq),
    resumeSendUnconfirmed: record.resumeSendUnconfirmed === true,
    priorTurnIds: asStringArray(record.resumeFailedTurnIds),
    pendingTimelineCheck: record.pendingTimelineCheck === true, recheckAt: asOptionalNumber(record.recheckAt),
    truncatedRunningSince: asOptionalNumber(record.truncatedRunningSince),
    truncatedRunningRechecks: Math.max(0, Math.floor(asNumber(record.truncatedRunningRechecks, 0))),
  };
}

/** Normalizes one persisted job, accepting both the current union and the legacy flat shape. */
export function sanitizeJob(raw: unknown, nowMs = Date.now()): ManagedJob | null {
  const record = asRecord(raw);
  const jobId = asString(record?.jobId);
  const parentAgentId = asString(record?.parentAgentId);
  if (!record || !jobId || !parentAgentId) return null;
  const updatedAt = asNumber(record.updatedAt, nowMs);
  const isLegacy = record.phase === undefined;
  const phase = isLegacy
    ? asString(record.currentModelId) ? legacyPhase(record, updatedAt) : null
    : asPhase(record.phase, updatedAt);
  if (!phase) return null;

  const phaseModelId =
    phase.kind === "spawning" ? phase.attempt.modelId : phase.kind === "running" ? phase.activeAttempt.modelId : phase.runtime?.modelId ?? "";
  const triedModelIds = asStringArray(record.triedModelIds);
  const modelId = asString(record.currentModelId) || phaseModelId || triedModelIds[0] || "";
  // Legacy flat jobs always carried a current model. New-format canceling/terminal jobs may legally
  // have no runtime (uncertain spawn cancellation or a timed-out spawn), so they must not be dropped
  // and quarantined as corruption.
  if (isLegacy && !modelId) return null;

  const history: FollowupEntry[] = [];
  if (Array.isArray(record.followupHistory)) {
    for (const rawEntry of record.followupHistory) {
      const entry = asRecord(rawEntry);
      if (entry && typeof entry.prompt === "string" && entry.prompt) {
        history.push({ round: Math.floor(asNumber(entry.round, history.length + 1)), prompt: entry.prompt, createdAt: asNumber(entry.createdAt, 0) });
      }
    }
  }
  const followupHistory = trimFollowupHistory(history);
  const prompt = asString(record.prompt);
  const targetModel = asOptionalString(record.targetModel)
    ?? (modelId ? parseDshModelEntry({ id: modelId }).modelName : "");
  // Only accept a known reasoning level; anything else (or a missing field on old state) is treated
  // as absent so the engine falls back to the live settings default instead of drifting to garbage.
  const requestedThinkingRaw = asOptionalString(record.requestedThinkingOptionId);
  const requestedThinkingOptionId =
    requestedThinkingRaw && (THINKING_LEVELS as readonly string[]).includes(requestedThinkingRaw)
      ? (requestedThinkingRaw as ThinkingLevel)
      : undefined;
  const escalation = asEscalation(record.escalation);
  const replacedBy = asOptionalString(record.replacedBy);
  const rounds = asRounds(record.rounds);
  const extras = unknownFields(record, KNOWN_JOB_KEYS);
  return {
    ...extras,
    jobId, title: asString(record.title, jobId), prompt,
    originalPrompt: asString(record.originalPrompt) || asString(record.initialPrompt) || prompt,
    followupHistory,
    followupCount: Math.max(Math.floor(asNumber(record.followupCount, 0)), followupHistory.reduce((max, entry) => Math.max(max, entry.round), 0)),
    parentAgentId, workspaceId: asOptionalString(record.workspaceId), cwd: asString(record.cwd),
    targetModel,
    ...(requestedThinkingOptionId ? { requestedThinkingOptionId } : {}),
    ...(escalation ? { escalation } : {}),
    ...(replacedBy ? { replacedBy } : {}),
    ...(rounds !== undefined ? { rounds } : {}),
    ...(record.firstPromptDelivered === true ? { firstPromptDelivered: true } : {}),
    attempts: Math.max(1, Math.floor(asNumber(record.attempts, 1))),
    triedModelIds, triedSuppliers: asStringArray(record.triedSuppliers),
    lastError: typeof record.lastError === "string" ? record.lastError : null,
    createdAt: asNumber(record.createdAt, updatedAt), updatedAt, phase,
  } as ManagedJob;
}

const BREAKER_KEYS = new Set([
  "modelId", "supplier", "modelName", "state", "tripKind", "trippedAt", "resetAt", "lastError",
  "tripCount", "consecutiveBurstTrips", "probeInFlightJobId", "probeLeaseExpiresAt", "lastSuccessAt",
]);

export function sanitizeBreakerEntry(raw: unknown): BreakerEntry | null {
  const record = asRecord(raw);
  const modelId = asString(record?.modelId);
  if (!record || !modelId) return null;
  const state = record.state === "open" ? "open" : "closed";
  return {
    ...unknownFields(record, BREAKER_KEYS),
    modelId, supplier: asString(record.supplier, "default"), modelName: asString(record.modelName, modelId), state,
    tripKind: state === "open" ? (record.tripKind === "rate_limit" || record.tripKind === "supplier_unavailable" ? record.tripKind : "quota") : null,
    trippedAt: asOptionalNumber(record.trippedAt), resetAt: asOptionalNumber(record.resetAt),
    lastError: typeof record.lastError === "string" ? record.lastError : null,
    tripCount: Math.max(0, Math.floor(asNumber(record.tripCount, 0))),
    consecutiveBurstTrips: Math.max(0, Math.floor(asNumber(record.consecutiveBurstTrips, 0))),
    probeInFlightJobId: asOptionalString(record.probeInFlightJobId),
    probeLeaseExpiresAt: asOptionalNumber(record.probeLeaseExpiresAt),
    lastSuccessAt: asOptionalNumber(record.lastSuccessAt),
  } as BreakerEntry;
}
