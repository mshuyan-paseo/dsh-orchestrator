import type { PaseoApi } from "./paseo-types.ts";

export interface TimelineLikeEntry {
  turnId?: string | null;
  seqStart?: number;
  seqEnd?: number;
  item?: {
    type?: string;
    status?: unknown;
    message?: unknown;
    text?: unknown;
    level?: unknown;
    messageId?: unknown;
    clientMessageId?: unknown;
    /** Tool-call failure payload (string or { message }); only meaningful for tool_call items. */
    error?: unknown;
    /** Tool name used for a descriptive fallback when a failed/canceled call carries no error text. */
    name?: unknown;
  } | null;
}

export interface TimelineReadOptions { allowLatestFallback?: boolean; includeUnattributed?: boolean }

export function isNormalAssistantItem(item: TimelineLikeEntry["item"]): boolean {
  if (item?.type !== "assistant_message" || typeof item.text !== "string") return false;
  const trimmed = item.text.trim();
  return Boolean(trimmed) && !trimmed.startsWith("[System Error]");
}

export function extractItemErrorText(item: TimelineLikeEntry["item"]): string | null {
  if (!item) return null;
  if (item.type === "error" && typeof item.message === "string" && item.message.trim()) return item.message.trim();
  if (item.type === "notification" && item.level === "error" && typeof item.message === "string" && item.message.trim()) return item.message.trim();
  if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trimStart().startsWith("[System Error]")) return item.text.trim();
  return null;
}

/**
 * A failed/canceled tool call is a failure even when the timeline carries no explicit error item.
 * Prefer the call's own error payload; fall back to a descriptive label so the judgment can never
 * silently report "completed" for a turn that ended on a broken tool call.
 */
export function extractToolCallFailureText(item: TimelineLikeEntry["item"]): string | null {
  if (item?.type !== "tool_call" || (item.status !== "failed" && item.status !== "canceled")) return null;
  const raw = item.error;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const message = (raw as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "tool";
  return item.status === "failed" ? `工具调用 ${name} 执行失败（failed）` : `工具调用 ${name} 被取消（canceled）`;
}

export function entriesForTurn(entries: readonly TimelineLikeEntry[], turnId: string | null | undefined, options?: TimelineReadOptions): TimelineLikeEntry[] {
  if (!entries.length) return [];
  if (typeof turnId === "string" && turnId.length > 0) {
    return entries.filter((entry) => entry.turnId === turnId || (options?.includeUnattributed === true && !entry.turnId));
  }
  if (!options?.allowLatestFallback) return [];
  const latest = [...entries].reverse().find((entry) => typeof entry.turnId === "string" && entry.turnId)?.turnId;
  return latest
    ? entries.filter((entry) => entry.turnId === latest || (options?.includeUnattributed === true && !entry.turnId))
    : [...entries];
}

export function extractErrorItemsFromTimeline(entries: readonly TimelineLikeEntry[], turnId: string | null | undefined, options?: TimelineReadOptions): string[] {
  return entriesForTurn(entries, turnId, options).map((entry) => extractItemErrorText(entry.item)).filter((text): text is string => Boolean(text));
}

/** Errors after the last normal reply are unrecovered; earlier ones were already handled. */
export function extractUnrecoveredErrorItemsFromTimeline(entries: readonly TimelineLikeEntry[], turnId: string | null | undefined, options?: TimelineReadOptions): string[] {
  const scoped = entriesForTurn(entries, turnId, options);
  let lastNormal = -1;
  for (let index = scoped.length - 1; index >= 0; index -= 1) {
    if (isNormalAssistantItem(scoped[index]?.item)) {
      lastNormal = index;
      break;
    }
  }
  const parts: string[] = [];
  for (let index = lastNormal + 1; index < scoped.length; index += 1) {
    const text = extractItemErrorText(scoped[index]?.item);
    if (text) parts.push(text);
  }
  return parts;
}

export function hasNormalAssistantMessage(entries: readonly TimelineLikeEntry[], turnId: string | null | undefined, options?: TimelineReadOptions): boolean {
  return entriesForTurn(entries, turnId, options).some((entry) => isNormalAssistantItem(entry.item));
}

export function maxEntrySeq(entries: readonly { seqEnd?: number }[]): number | null {
  let max: number | null = null;
  for (const entry of entries) {
    if (typeof entry.seqEnd === "number" && (max === null || entry.seqEnd > max)) max = entry.seqEnd;
  }
  return max;
}

/** `job.phase` structurally satisfies this view without importing state-store. */
export interface TimelineJobView {
  phase: {
    kind: string;
    attempt?: { promptMessageId?: string | null } | null;
    activeAttempt?: { promptMessageId?: string | null } | null;
    resumeMessageId?: string | null;
    afterSeq?: number | null;
    priorTurnIds?: readonly string[];
  };
}

interface AttemptSlice { entries: TimelineLikeEntry[]; resolvedTurnId: string | null; foundAnchor: boolean }

function activeMessageId(job: TimelineJobView): string | null {
  const phase = job.phase;
  return phase.kind === "running" ? phase.resumeMessageId || phase.activeAttempt?.promptMessageId || null : phase.attempt?.promptMessageId || null;
}

/**
 * Isolates one attempt. The exact message anchor wins; otherwise an `afterSeq` fence, prior-turn
 * exclusion, and finally a widened initial-turn fallback decide ownership.
 */
function sliceAttempt(entries: readonly TimelineLikeEntry[], job: TimelineJobView, explicitTurnId?: string | null): AttemptSlice {
  const phase = job.phase;
  const prior = new Set(phase.priorTurnIds ?? []);
  const messageId = activeMessageId(job);
  if (messageId) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const item = entries[index]?.item;
      if (item?.type !== "user_message" || (item.messageId !== messageId && item.clientMessageId !== messageId)) continue;
      const turnId = entries[index]?.turnId;
      if (typeof turnId === "string" && turnId) return { entries: entries.filter((entry) => entry.turnId === turnId), resolvedTurnId: turnId, foundAnchor: true };
      let nextUser = entries.length;
      for (let cursor = index + 1; cursor < entries.length; cursor += 1) {
        if (entries[cursor]?.item?.type === "user_message") {
          nextUser = cursor;
          break;
        }
      }
      const scoped = entries.slice(index + 1, nextUser).filter((entry) => !(entry.turnId && prior.has(entry.turnId)));
      const turnIds = new Set(scoped.map((entry) => entry.turnId).filter((id): id is string => typeof id === "string" && id.length > 0));
      return { entries: scoped, resolvedTurnId: turnIds.size === 1 ? [...turnIds][0]! : null, foundAnchor: true };
    }
  }

  if (explicitTurnId) return { entries: entries.filter((entry) => entry.turnId === explicitTurnId), resolvedTurnId: explicitTurnId, foundAnchor: false };
  const afterSeq = phase.afterSeq;
  let fallback: TimelineLikeEntry[];
  if (typeof afterSeq === "number") {
    fallback = entries.filter((entry) => typeof entry.seqEnd === "number" && entry.seqEnd > afterSeq);
  } else if (prior.size > 0) {
    fallback = [...entries];
  } else if (entries.length >= 80 && !phase.resumeMessageId) {
    // Bug fix: an initial turn can scroll its anchor out of the 80-entry window. The widened tail is
    // still this attempt's best evidence; returning [] would strand the job forever.
    fallback = [...entries];
  } else {
    fallback = [];
  }
  fallback = fallback.filter((entry) => !(typeof entry.turnId === "string" && entry.turnId && prior.has(entry.turnId)));
  if (typeof afterSeq !== "number" && prior.size > 0) {
    // Without a seq fence, unattributed entries cannot be proven to belong to this attempt.
    fallback = fallback.filter((entry) => typeof entry.turnId === "string" && entry.turnId.length > 0);
  }
  return { entries: fallback, resolvedTurnId: null, foundAnchor: false };
}

const SUMMARY_GAP = "\n...(中间内容已截断)...\n";
const closeCodeFence = (text: string): string => (text.split("```").length % 2 === 0 ? `${text}\n\`\`\`` : text);

function truncateSingle(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return closeCodeFence(text);
  const budget = maxChars - Array.from(SUMMARY_GAP).length;
  if (budget <= 0) return closeCodeFence(chars.slice(0, Math.max(0, maxChars)).join(""));
  const head = Math.floor(budget * 0.75);
  const tail = budget - head;
  return closeCodeFence(`${chars.slice(0, head).join("")}${SUMMARY_GAP}${tail > 0 ? chars.slice(-tail).join("") : ""}`);
}

/**
 * Keeps the final answer intact, then gives earlier messages a head-priority plus tail slice.
 * Bug fix: the earlier head is real content, so no "cut" marker is prefixed or budgeted.
 */
export function summarizeTimeline(entries: readonly TimelineLikeEntry[], turnId: string | null | undefined, maxChars = 12_000, options?: TimelineReadOptions): string {
  const normal: string[] = [];
  const all: string[] = [];
  for (const entry of entriesForTurn(entries, turnId, options)) {
    const item = entry.item;
    if (item?.type !== "assistant_message" || typeof item.text !== "string") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    all.push(trimmed);
    if (isNormalAssistantItem(item)) normal.push(trimmed);
  }
  const chosen = normal.length > 0 ? normal : all;
  if (!chosen.length) return "";
  const last = chosen[chosen.length - 1]!;
  if (Array.from(last).length >= maxChars) return truncateSingle(last, maxChars);
  const joined = chosen.join("\n\n");
  if (Array.from(joined).length <= maxChars) return closeCodeFence(joined);

  const earlier = chosen.slice(0, -1).join("\n\n");
  const budget = maxChars - Array.from(last).length - 2;
  if (!earlier || budget <= 0) return closeCodeFence(last);
  const earlierChars = Array.from(earlier);
  if (earlierChars.length <= budget) return closeCodeFence(`${earlier}\n\n${last}`);
  const markerBudget = budget - Array.from(SUMMARY_GAP).length;
  if (markerBudget <= 0) return closeCodeFence(last);
  const head = Math.floor(markerBudget * 0.7);
  const tail = markerBudget - head;
  const earlierSlice = earlierChars.slice(0, head).join("") + (tail > 0 ? `${SUMMARY_GAP}${earlierChars.slice(-tail).join("")}` : "");
  return closeCodeFence(`${earlierSlice}\n\n${last}`);
}

export interface AttemptTimelineInspection {
  hasTail: boolean;
  rawEntries: readonly TimelineLikeEntry[];
  scopedEntries: TimelineLikeEntry[];
  resolvedTurnId: string | null;
  foundAnchor: boolean;
  hasNormalAssistant: boolean;
  isPureToolTurn: boolean;
  /** R219 R2 S2: true when the scoped slice still contains an unfinished running tool call. */
  hasRunningToolCall: boolean;
  unrecoveredErrors: string[];
  summary: string;
  judgment: "completed" | "failed" | "defer";
  /**
   * R219 D-A9: true when an explicit protection bound (maxEntries / maxBytes / timeout /
   * maxPages) stopped the bounded tail walk before the complete target turn was covered.
   * A truncated slice is never silently reported as a completed pure-tool turn with no summary
   * and is never judged failed just because its summary was not reached.
   */
  truncated: boolean;
  truncationReason: TimelineTruncationReason | null;
  /** Number of bounded timeline pages consumed (1 for the legacy single-page refetch). */
  pagesRead: number;
  permanentUnreadableError?: string | null;
}

export type TimelineTruncationReason = "maxEntries" | "maxBytes" | "timeout" | "maxPages";

export interface InspectTimelineOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  summaryMaxChars?: number;
  explicitTurnId?: string | null;
  /** Explicit protection bound: max retained timeline rows (newest suffix kept). Default 2000. */
  maxEntries?: number;
  /** Explicit protection bound: max retained serialized UTF-8 bytes of entries. Default 8 MiB. */
  maxBytes?: number;
  /** Explicit protection bound: max bounded page RPCs walked. Default 64. */
  maxPages?: number;
}

/** Paseo 0.23.0 bounded timeline page budget (host enforces <=200 rows / 512 KiB per page). */
export const TIMELINE_PAGE_LIMIT = 200;
export const DEFAULT_TIMELINE_MAX_ENTRIES = 2_000;
export const DEFAULT_TIMELINE_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_TIMELINE_MAX_PAGES = 64;

export interface TimelineCursorLike {
  epoch: string;
  seq: number;
}

export interface TimelinePageOptionsLike {
  direction?: "tail" | "before" | "after";
  cursor?: TimelineCursorLike;
  limit?: number;
  wholeTurns?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  projection?: "projected" | "canonical";
}

/**
 * Narrow structural view of the runtime-injected timeline handle. `@getpaseo/client@0.23.0`
 * (our compile-time dependency in Wave 2A) has no `pages` declaration; 0.23.0 hosts inject the
 * async-iterable `pages()` method at runtime. Keeping this explicit optional shape avoids `any`
 * while compiling cleanly against the pinned 0.22.4 TypeScript types.
 */
export interface TimelinePagePayloadLike {
  entries?: readonly TimelineLikeEntry[] | null;
  hasOlder?: boolean;
  startCursor?: TimelineCursorLike | null;
  endCursor?: TimelineCursorLike | null;
  epoch?: string;
  reset?: boolean;
  staleCursor?: boolean;
  gap?: boolean;
}

export interface TimelineRuntimeHandleLike {
  refetch(options?: {
    direction?: "tail" | "before" | "after";
    cursor?: TimelineCursorLike;
    limit?: number;
    wholeTurns?: boolean;
  }): Promise<TimelinePagePayloadLike | null>;
  pages?(options?: TimelinePageOptionsLike): AsyncIterable<TimelinePagePayloadLike>;
}

const PERMANENT_TIMELINE_ERROR_PATTERN = /does not support session\.persistence|session.*not.*found|unknown agent|agent.*not.*found/i;
const timelineAbortError = (): Error => Object.assign(new Error("timeline fetch was aborted"), { name: "AbortError", code: "ABORT_ERR" });

type TimelineFetchResult<T> = { ok: true; value: T } | { ok: false; permanent: boolean; message: string };

async function runTimelineFetch<T>(run: () => Promise<T>, options?: InspectTimelineOptions): Promise<TimelineFetchResult<T>> {
  if (options?.signal?.aborted) throw timelineAbortError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const wrapped: Promise<TimelineFetchResult<T>> = run().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false as const, permanent: PERMANENT_TIMELINE_ERROR_PATTERN.test(message), message };
      },
    );
    const racers: Promise<TimelineFetchResult<T>>[] = [wrapped];
    if (typeof options?.timeoutMs === "number" && options.timeoutMs > 0) {
      racers.push(new Promise<TimelineFetchResult<T>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, permanent: false, message: "timeline fetch timed out" }), options.timeoutMs);
      }));
    }
    if (options?.signal) {
      const signal = options.signal;
      racers.push(new Promise<TimelineFetchResult<T>>((_resolve, reject) => {
        onAbort = () => reject(timelineAbortError());
        signal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (options?.signal && onAbort) options.signal.removeEventListener("abort", onAbort);
  }
}

type TimelineTailCollection =
  | {
      kind: "ok";
      entries: TimelineLikeEntry[];
      truncated: boolean;
      truncationReason: TimelineTruncationReason | null;
      pagesRead: number;
    }
  | { kind: "permanent"; message: string }
  | { kind: "transient"; message: string };

type TimelineNextOutcome =
  | { kind: "page"; page: TimelinePagePayloadLike }
  | { kind: "done" }
  | { kind: "timeout" }
  | { kind: "abort" }
  | { kind: "error"; error: unknown };

const resolveTimelineHandle = (paseo: PaseoApi, childAgentId: string): TimelineRuntimeHandleLike | null => {
  try {
    const handle = (paseo.agents.ref(childAgentId) as unknown as { timeline?: TimelineRuntimeHandleLike }).timeline;
    return handle ?? null;
  } catch {
    return null;
  }
};

const serializedEntryBytes = (entry: TimelineLikeEntry): number => {
  try {
    return Buffer.byteLength(JSON.stringify(entry) ?? "", "utf8");
  } catch {
    return 0;
  }
};

const timelineEntrySequence = (entry: TimelineLikeEntry): { start: number; end: number } | null => {
  const start = typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart) ? entry.seqStart : null;
  const end = typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd) ? entry.seqEnd : null;
  if (start === null && end === null) return null;
  const resolvedStart = start ?? end!;
  const resolvedEnd = end ?? start!;
  return { start: resolvedStart, end: resolvedEnd };
};

const stableTimelineEntryKey = (entry: TimelineLikeEntry): string | null => {
  const start = typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart) ? entry.seqStart : null;
  const end = typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd) ? entry.seqEnd : null;
  if (start !== null || end !== null) return `seq:${start ?? ""}:${end ?? ""}`;
  try {
    // Entries without sequence fields still get a deterministic content key for overlap dedupe.
    return `json:${entry.turnId ?? ""}:${JSON.stringify(entry)}`;
  } catch {
    return null;
  }
};

/**
 * R219 R1 O1: explicitly merge an older tail page into the accumulated newer suffix.
 * - dedupe by seq/seqEnd (or a stable content key for sequence-less entries); the already-held
 *   newer page wins on overlaps, so an upstream inclusive cursor boundary cannot duplicate rows;
 * - monotonically sort by seqStart/seqEnd so accumulation never relies on pages being ordered or
 *   disjoint upstream.
 */
function mergeTimelineTailEntries(
  existingNewer: readonly TimelineLikeEntry[],
  olderPage: readonly TimelineLikeEntry[],
): TimelineLikeEntry[] {
  const merged = new Map<string, TimelineLikeEntry>();
  const unkeyed: TimelineLikeEntry[] = [];
  const insert = (entry: TimelineLikeEntry): void => {
    const key = stableTimelineEntryKey(entry);
    if (key === null) {
      unkeyed.push(entry);
      return;
    }
    merged.set(key, entry);
  };
  // Insert the older page first so sequence-less fallback keys preserve older-before-newer order;
  // inserting the existing newer suffix afterwards overwrites overlapping values with newer data.
  for (const entry of olderPage) insert(entry);
  for (const entry of existingNewer) insert(entry);
  const ordered = [...merged.values(), ...unkeyed];
  ordered.sort((left, right) => {
    const leftSeq = timelineEntrySequence(left);
    const rightSeq = timelineEntrySequence(right);
    if (leftSeq && rightSeq) {
      if (leftSeq.start !== rightSeq.start) return leftSeq.start - rightSeq.start;
      if (leftSeq.end !== rightSeq.end) return leftSeq.end - rightSeq.end;
      return 0;
    }
    if (leftSeq) return -1;
    if (rightSeq) return 1;
    return 0;
  });
  return ordered;
}

const positiveBound = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;

const timelineFailureFromError = (error: unknown): TimelineTailCollection => {
  const message = error instanceof Error ? error.message : String(error);
  return PERMANENT_TIMELINE_ERROR_PATTERN.test(message)
    ? { kind: "permanent", message }
    : { kind: "transient", message };
};

/**
 * True once the accumulated newest suffix covers the target turn:
 * - anchored attempts require the exact prompt anchor user_message to be covered;
 * - explicit-turn readers also accept reaching the target turn start boundary (its first row is
 *   a user_message, or older rows from a preceding turn have entered the window);
 * - afterSeq resume readers require crossing the seq fence;
 * - otherwise only an explicit end-of-history signal or a budget bound ends the walk.
 */
function targetTurnCovered(entries: readonly TimelineLikeEntry[], job: TimelineJobView, explicitTurnId?: string | null): boolean {
  const sliced = sliceAttempt(entries, job, explicitTurnId);
  if (sliced.foundAnchor) return true;
  const targetTurn = typeof explicitTurnId === "string" && explicitTurnId.length > 0 ? explicitTurnId : null;
  if (targetTurn) {
    const firstTargetIndex = entries.findIndex((entry) => entry.turnId === targetTurn);
    if (firstTargetIndex < 0) return false;
    if (firstTargetIndex > 0) return entries[firstTargetIndex - 1]?.turnId !== targetTurn;
    return entries[0]?.item?.type === "user_message";
  }
  const afterSeq = job.phase.afterSeq;
  if (typeof afterSeq === "number") {
    return entries.some((entry) => typeof entry.seqEnd === "number" && entry.seqEnd <= afterSeq);
  }
  return false;
}

/** 0.22.4 fallback: a single bounded tail refetch (no 20 -> 80 widening chain). */
async function collectLegacyTimelineTail(
  timeline: TimelineRuntimeHandleLike,
  options?: InspectTimelineOptions,
): Promise<TimelineTailCollection> {
  const fetched = await runTimelineFetch(
    () => timeline.refetch({ direction: "tail", limit: TIMELINE_PAGE_LIMIT, wholeTurns: true }),
    options,
  );
  if (!fetched.ok) {
    return fetched.permanent
      ? { kind: "permanent", message: fetched.message }
      : { kind: "transient", message: fetched.message };
  }
  const tail = fetched.value;
  if (!tail) return { kind: "transient", message: "empty timeline response" };
  return {
    kind: "ok",
    entries: Array.from(tail.entries ?? []),
    truncated: false,
    truncationReason: null,
    pagesRead: 1,
  };
}

/**
 * 0.23.0 bounded reader: walk `pages({direction:"tail", limit:200, wholeTurns:true, signal,
 * timeoutMs})` from the newest page backwards, accumulating whole pages, until the target turn
 * start/anchor is covered, history ends (`hasOlder === false`), or an explicit protection bound
 * (maxEntries / maxBytes / timeout / maxPages) trips. Over-budget incomplete slices surface
 * `truncated` with a reason; they are never silently treated as complete or failed.
 */
async function collectBoundedTimelinePages(
  timeline: TimelineRuntimeHandleLike,
  job: TimelineJobView,
  options?: InspectTimelineOptions,
): Promise<TimelineTailCollection> {
  const pagesFn = timeline.pages;
  if (typeof pagesFn !== "function") return collectLegacyTimelineTail(timeline, options);
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw timelineAbortError();
  const maxEntries = positiveBound(options?.maxEntries, DEFAULT_TIMELINE_MAX_ENTRIES);
  const maxBytes = positiveBound(options?.maxBytes, DEFAULT_TIMELINE_MAX_BYTES);
  const maxPages = positiveBound(options?.maxPages, DEFAULT_TIMELINE_MAX_PAGES);
  const overallTimeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : undefined;

  const controller = new AbortController();
  let callerAborted = false;
  let resolveAbortMarker: (() => void) | null = null;
  const abortMarkerPromise = callerSignal
    ? new Promise<{ kind: "abort" }>((resolve) => {
        resolveAbortMarker = () => resolve({ kind: "abort" });
      })
    : null;
  const onCallerAbort = () => {
    callerAborted = true;
    try {
      controller.abort();
    } catch {
      // abort() never throws for a fresh controller; keep the cancellation path total anyway.
    }
    resolveAbortMarker?.();
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimeoutMarker: (() => void) | null = null;
  const timeoutMarkerPromise = overallTimeoutMs !== undefined
    ? new Promise<{ kind: "timeout" }>((resolve) => {
        resolveTimeoutMarker = () => resolve({ kind: "timeout" });
      })
    : null;
  if (overallTimeoutMs !== undefined) {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // Ignore abort implementation failures; the race marker below still settles the walk.
      }
      resolveTimeoutMarker?.();
    }, overallTimeoutMs);
    deadlineTimer.unref?.();
  }

  let iterator: AsyncIterator<TimelinePagePayloadLike> | null = null;
  let iteratorClosed = false;
  const closeIterator = (): void => {
    if (iteratorClosed || !iterator) return;
    iteratorClosed = true;
    try {
      const returned = iterator.return?.();
      if (returned && typeof (returned as PromiseLike<IteratorResult<TimelinePagePayloadLike>>).then === "function") {
        void Promise.resolve(returned).catch(() => undefined);
      }
    } catch {
      // Closing a finished generator must never mask the inspection result.
    }
  };
  const cleanup = (): void => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    callerSignal?.removeEventListener("abort", onCallerAbort);
  };

  try {
    let iterable: AsyncIterable<TimelinePagePayloadLike>;
    try {
      iterable = pagesFn.call(timeline, {
        direction: "tail",
        limit: TIMELINE_PAGE_LIMIT,
        wholeTurns: true,
        signal: controller.signal,
        timeoutMs: overallTimeoutMs,
      });
    } catch (error) {
      if (callerSignal?.aborted || callerAborted) throw timelineAbortError();
      if (timedOut) return { kind: "transient", message: "timeline fetch timed out" };
      return timelineFailureFromError(error);
    }
    iterator = iterable[Symbol.asyncIterator]();

    const nextPage = (): Promise<TimelineNextOutcome> => {
      let nextPromise: Promise<IteratorResult<TimelinePagePayloadLike>>;
      try {
        nextPromise = Promise.resolve(iterator!.next());
      } catch (error) {
        return Promise.resolve({ kind: "error", error });
      }
      const normalized: Promise<TimelineNextOutcome> = nextPromise.then(
        (result): TimelineNextOutcome => (result.done ? { kind: "done" } : { kind: "page", page: result.value }),
        (error: unknown): TimelineNextOutcome => ({ kind: "error", error }),
      );
      const racers: Promise<TimelineNextOutcome>[] = [normalized];
      if (timeoutMarkerPromise) racers.push(timeoutMarkerPromise.then(() => ({ kind: "timeout" as const })));
      if (abortMarkerPromise) racers.push(abortMarkerPromise.then(() => ({ kind: "abort" as const })));
      return Promise.race(racers);
    };

    let rawEntries: TimelineLikeEntry[] = [];
    let rawSizes: number[] = [];
    let totalBytes = 0;
    let pagesRead = 0;
    let truncated = false;
    let truncationReason: TimelineTruncationReason | null = null;

    for (;;) {
      if (callerSignal?.aborted || callerAborted) throw timelineAbortError();
      let outcome: TimelineNextOutcome;
      try {
        outcome = await nextPage();
      } catch (error) {
        if (callerSignal?.aborted || callerAborted) throw timelineAbortError();
        return timelineFailureFromError(error);
      }
      if (callerSignal?.aborted || callerAborted || outcome.kind === "abort") throw timelineAbortError();
      if (outcome.kind === "timeout" || (timedOut && outcome.kind === "error")) {
        if (pagesRead === 0) return { kind: "transient", message: "timeline fetch timed out" };
        truncated = true;
        truncationReason = "timeout";
        break;
      }
      if (outcome.kind === "error") {
        return timelineFailureFromError(outcome.error);
      }
      if (outcome.kind === "done") {
        if (pagesRead === 0) return { kind: "transient", message: "empty timeline response" };
        if (!truncated) truncationReason = null;
        break;
      }
      const page = outcome.page;
      pagesRead += 1;
      const pageEntries = Array.isArray(page?.entries) ? (page.entries as readonly TimelineLikeEntry[]) : [];
      if (pageEntries.length > 0) {
        rawEntries = mergeTimelineTailEntries(rawEntries, pageEntries);
        rawSizes = rawEntries.map(serializedEntryBytes);
        totalBytes = rawSizes.reduce((sum, size) => sum + size, 0);
      }
      if (rawEntries.length > maxEntries || totalBytes > maxBytes) {
        const overCount = rawEntries.length > maxEntries;
        let drop = 0;
        while (drop < rawEntries.length && (rawEntries.length - drop > maxEntries || totalBytes > maxBytes)) {
          totalBytes -= rawSizes[drop] ?? 0;
          drop += 1;
        }
        if (drop > 0) {
          rawEntries = rawEntries.slice(drop);
          rawSizes = rawSizes.slice(drop);
        }
        truncated = true;
        truncationReason = overCount ? "maxEntries" : "maxBytes";
      }
      // Coverage wins over an irrelevant older-history trim: if the target turn is complete in
      // the retained newest suffix, the inspection is not truncated.
      if (targetTurnCovered(rawEntries, job, options?.explicitTurnId)) {
        truncated = false;
        truncationReason = null;
        break;
      }
      if (page?.hasOlder === false) {
        if (!truncated) truncationReason = null;
        break;
      }
      if (truncated) break;
      if (rawEntries.length >= maxEntries) {
        truncated = true;
        truncationReason = "maxEntries";
        break;
      }
      if (totalBytes >= maxBytes) {
        truncated = true;
        truncationReason = "maxBytes";
        break;
      }
      if (pagesRead >= maxPages) {
        truncated = true;
        truncationReason = "maxPages";
        break;
      }
    }

    return {
      kind: "ok",
      entries: rawEntries,
      truncated,
      truncationReason: truncated ? truncationReason : null,
      pagesRead,
    };
  } finally {
    cleanup();
    closeIterator();
  }
}

/**
 * #timelineTail helper: consume ONLY the newest bounded page (one RPC, never walks older history)
 * for afterSeq/priorTurnIds bookkeeping. 0.23.0 hosts use the first `pages()` yield; 0.22.4 hosts
 * without `pages()` fall back to one bounded `refetch`.
 */
export async function readLatestTimelineTailPage(
  paseo: PaseoApi,
  childAgentId: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<TimelinePagePayloadLike | null> {
  const timeline = resolveTimelineHandle(paseo, childAgentId);
  if (!timeline) return null;
  let pagesFn: TimelineRuntimeHandleLike["pages"];
  try {
    pagesFn = typeof timeline.pages === "function" ? timeline.pages : undefined;
  } catch {
    pagesFn = undefined;
  }
  if (typeof pagesFn !== "function") {
    const fetched = await runTimelineFetch(
      () => timeline.refetch({ direction: "tail", limit: TIMELINE_PAGE_LIMIT, wholeTurns: true }),
      { signal: options?.signal, timeoutMs: options?.timeoutMs },
    );
    if (!fetched.ok) throw new Error(fetched.message);
    return fetched.value;
  }
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw timelineAbortError();
  const overallTimeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : undefined;
  const controller = new AbortController();
  let callerAborted = false;
  let resolveAbortMarker: (() => void) | null = null;
  const abortMarkerPromise = callerSignal
    ? new Promise<{ kind: "abort" }>((resolve) => {
        resolveAbortMarker = () => resolve({ kind: "abort" });
      })
    : null;
  const onCallerAbort = () => {
    callerAborted = true;
    try {
      controller.abort();
    } catch {
      // See collectBoundedTimelinePages: marking the race is sufficient.
    }
    resolveAbortMarker?.();
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimeoutMarker: (() => void) | null = null;
  const timeoutMarkerPromise = overallTimeoutMs !== undefined
    ? new Promise<{ kind: "timeout" }>((resolve) => {
        resolveTimeoutMarker = () => resolve({ kind: "timeout" });
      })
    : null;
  if (overallTimeoutMs !== undefined) {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // Race marker still settles below.
      }
      resolveTimeoutMarker?.();
    }, overallTimeoutMs);
    deadlineTimer.unref?.();
  }
  let iterator: AsyncIterator<TimelinePagePayloadLike> | null = null;
  let iteratorClosed = false;
  const closeIterator = (): void => {
    if (iteratorClosed || !iterator) return;
    iteratorClosed = true;
    try {
      const returned = iterator.return?.();
      if (returned && typeof (returned as PromiseLike<IteratorResult<TimelinePagePayloadLike>>).then === "function") {
        void Promise.resolve(returned).catch(() => undefined);
      }
    } catch {
      // Ignore generator teardown failures.
    }
  };
  try {
    let iterable: AsyncIterable<TimelinePagePayloadLike>;
    try {
      iterable = pagesFn.call(timeline, {
        direction: "tail",
        limit: TIMELINE_PAGE_LIMIT,
        wholeTurns: true,
        signal: controller.signal,
        timeoutMs: overallTimeoutMs,
      });
    } catch (error) {
      if (callerSignal?.aborted || callerAborted) throw timelineAbortError();
      throw error;
    }
    iterator = iterable[Symbol.asyncIterator]();
    const nextPromise: Promise<TimelineNextOutcome> = Promise.resolve(iterator.next()).then(
      (result): TimelineNextOutcome => (result.done ? { kind: "done" } : { kind: "page", page: result.value }),
      (error: unknown): TimelineNextOutcome => ({ kind: "error", error }),
    );
    const racers: Promise<TimelineNextOutcome>[] = [nextPromise];
    if (timeoutMarkerPromise) racers.push(timeoutMarkerPromise.then(() => ({ kind: "timeout" as const })));
    if (abortMarkerPromise) racers.push(abortMarkerPromise.then(() => ({ kind: "abort" as const })));
    const outcome = await Promise.race(racers);
    if (callerSignal?.aborted || callerAborted || outcome.kind === "abort") throw timelineAbortError();
    if (outcome.kind === "timeout" || (timedOut && outcome.kind === "error")) {
      throw Object.assign(new Error("timeline tail timed out"), { code: "ETIMEDOUT" });
    }
    if (outcome.kind === "error") throw outcome.error;
    if (outcome.kind === "done") return null;
    return outcome.page;
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    closeIterator();
  }
}

/**
 * Single attempt reader over the unified bounded tail path, then structural judgment.
 * - 0.23.0 host (`handle.timeline.pages` present): cross-page tail walk until the target turn is
 *   covered, history ends, or an explicit limit trips (`truncated`).
 * - 0.22.4 host (`pages` absent): one bounded `refetch` fallback.
 * A truncated incomplete slice is judged "defer" (never fake completion with no summary, never
 * failed merely because the summary lives before the budget edge).
 */
export async function inspectAttemptTimeline(paseo: PaseoApi, childAgentId: string, job: TimelineJobView, options?: InspectTimelineOptions): Promise<AttemptTimelineInspection | null> {
  const timeline = resolveTimelineHandle(paseo, childAgentId);
  if (!timeline) return null;
  let hasPages = false;
  try {
    hasPages = typeof timeline.pages === "function";
  } catch {
    hasPages = false;
  }
  const collection = hasPages
    ? await collectBoundedTimelinePages(timeline, job, options)
    : await collectLegacyTimelineTail(timeline, options);
  if (collection.kind === "transient") return null;
  if (collection.kind === "permanent") {
    return {
      hasTail: false, rawEntries: [], scopedEntries: [], resolvedTurnId: null,
      foundAnchor: false, hasNormalAssistant: false, isPureToolTurn: false, hasRunningToolCall: false,
      unrecoveredErrors: [], summary: "", judgment: "failed",
      truncated: false, truncationReason: null, pagesRead: 0,
      permanentUnreadableError: collection.message,
    };
  }
  const rawEntries = collection.entries;
  const sliced = sliceAttempt(rawEntries, job, options?.explicitTurnId);
  const scoped = sliced.entries;
  const turnId = sliced.resolvedTurnId ?? options?.explicitTurnId ?? null;
  const truncated = collection.truncated;
  const hasNormalAssistant = scoped.some((entry) => isNormalAssistantItem(entry.item));
  // R224 S4: when an extreme row trips the byte budget (e.g. a ~200KB tool row) and the anchor
  // is trimmed away, `scoped` can be empty even though the newest retained raw tail still ends
  // with a running tool call. In that case inspect the retained raw tail conservatively so the
  // turn is never misjudged "completed" while the latest visible tool call is still running.
  const rawTailRunningToolCall =
    truncated && scoped.length === 0
      ? rawEntries.some((entry) => entry.item?.type === "tool_call" && entry.item.status === "running")
      : false;
  const hasRunningToolCall =
    scoped.some((entry) => entry.item?.type === "tool_call" && entry.item.status === "running") || rawTailRunningToolCall;
  const hasNonUserItem = scoped.some((entry) => entry.item && entry.item.type !== "user_message");
  const hasFailedToolCall = scoped.some((entry) => entry.item?.type === "tool_call" && (entry.item.status === "failed" || entry.item.status === "canceled"));
  // A failed/canceled tool call self-heals when a normal assistant reply OR a later completed
  // tool call follows it: either proves the turn recovered from the earlier failure. Only tool
  // failures after the later of those two recovery markers stay unrecovered, so a turn ending on
  // a failed/canceled tool with no subsequent completion is still judged "failed".
  const toolFailureErrors: string[] = [];
  if (hasFailedToolCall) {
    let lastNormalAssistantIndex = -1;
    let lastCompletedToolIndex = -1;
    for (let index = scoped.length - 1; index >= 0; index -= 1) {
      const item = scoped[index]?.item;
      if (lastNormalAssistantIndex === -1 && isNormalAssistantItem(item)) {
        lastNormalAssistantIndex = index;
      }
      if (lastCompletedToolIndex === -1 && item?.type === "tool_call" && item.status === "completed") {
        lastCompletedToolIndex = index;
      }
      if (lastNormalAssistantIndex !== -1 && lastCompletedToolIndex !== -1) break;
    }
    const lastRecoveryIndex = Math.max(lastNormalAssistantIndex, lastCompletedToolIndex);
    for (let index = lastRecoveryIndex + 1; index < scoped.length; index += 1) {
      const text = extractToolCallFailureText(scoped[index]?.item);
      if (text) toolFailureErrors.push(text);
    }
  }
  const readOptions: TimelineReadOptions = { allowLatestFallback: sliced.resolvedTurnId === null, includeUnattributed: sliced.foundAnchor };
  const unrecoveredErrors = [
    ...extractUnrecoveredErrorItemsFromTimeline(scoped, turnId, readOptions),
    ...toolFailureErrors,
  ];
  const isPureToolTurn =
    !truncated &&
    scoped.length > 0 &&
    hasNonUserItem &&
    !hasNormalAssistant &&
    !hasRunningToolCall &&
    unrecoveredErrors.length === 0;
  const summary = summarizeTimeline(scoped, turnId, options?.summaryMaxChars ?? 12_000, readOptions);
  return {
    hasTail: true, rawEntries, scopedEntries: scoped, resolvedTurnId: sliced.resolvedTurnId,
    foundAnchor: sliced.foundAnchor, hasNormalAssistant, isPureToolTurn, hasRunningToolCall, unrecoveredErrors, summary,
    judgment:
      unrecoveredErrors.length > 0
        ? "failed"
        : !truncated && (hasNormalAssistant || isPureToolTurn)
          ? "completed"
          : "defer",
    truncated,
    truncationReason: collection.truncationReason,
    pagesRead: collection.pagesRead,
  };
}
