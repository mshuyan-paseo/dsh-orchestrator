import type { PaseoApi } from "@getpaseo/client";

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
  unrecoveredErrors: string[];
  summary: string;
  judgment: "completed" | "failed" | "defer";
  permanentUnreadableError?: string | null;
}

export interface InspectTimelineOptions { signal?: AbortSignal; timeoutMs?: number; summaryMaxChars?: number; explicitTurnId?: string | null }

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

/**
 * Single attempt reader: tail 20, widen to 80 only when the prompt anchor is absent, then judge
 * structurally (normal reply or a clean pure-tool turn).
 */
export async function inspectAttemptTimeline(paseo: PaseoApi, childAgentId: string, job: TimelineJobView, options?: InspectTimelineOptions): Promise<AttemptTimelineInspection | null> {
  const refetch = async (limit: number) => {
    const tail = await paseo.agents.ref(childAgentId).timeline.refetch({ direction: "tail", limit, wholeTurns: true });
    return tail as unknown as { entries?: readonly TimelineLikeEntry[] | null } | null;
  };
  const first = await runTimelineFetch(() => refetch(20), options);
  if (!first.ok) {
    if (first.permanent) {
      return {
        hasTail: false, rawEntries: [], scopedEntries: [], resolvedTurnId: null,
        foundAnchor: false, hasNormalAssistant: false, isPureToolTurn: false,
        unrecoveredErrors: [], summary: "", judgment: "failed",
        permanentUnreadableError: first.message,
      };
    }
    return null;
  }
  const tail = first.value;
  if (!tail) return null;
  let rawEntries = (tail.entries ?? []) as readonly TimelineLikeEntry[];
  let sliced = sliceAttempt(rawEntries, job, options?.explicitTurnId);
  if (!sliced.foundAnchor && activeMessageId(job) && rawEntries.length >= 20) {
    const wider = await runTimelineFetch(() => refetch(80), options);
    if (wider.ok && wider.value) {
      rawEntries = (wider.value.entries ?? []) as readonly TimelineLikeEntry[];
      sliced = sliceAttempt(rawEntries, job, options?.explicitTurnId);
    }
  }
  const scoped = sliced.entries;
  const turnId = sliced.resolvedTurnId ?? options?.explicitTurnId ?? null;
  const hasNormalAssistant = scoped.some((entry) => isNormalAssistantItem(entry.item));
  const hasRunningToolCall = scoped.some((entry) => entry.item?.type === "tool_call" && entry.item.status === "running");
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
  const isPureToolTurn = scoped.length > 0 && hasNonUserItem && !hasNormalAssistant && !hasRunningToolCall && unrecoveredErrors.length === 0;
  const summary = summarizeTimeline(scoped, turnId, options?.summaryMaxChars ?? 12_000, readOptions);
  return {
    hasTail: true, rawEntries, scopedEntries: scoped, resolvedTurnId: sliced.resolvedTurnId,
    foundAnchor: sliced.foundAnchor, hasNormalAssistant, isPureToolTurn, unrecoveredErrors, summary,
    judgment: unrecoveredErrors.length > 0 ? "failed" : hasNormalAssistant || isPureToolTurn ? "completed" : "defer",
  };
}