// R219 Wave 2A D-A9 (S-A6): Paseo 0.23.0 bounds every timeline RPC page (200 rows / 512 KiB).
// A large pure-tool tail turn therefore spans multiple pages; the old `refetch(20) -> refetch(80)`
// branch can never reach the assistant summary or the prompt anchor in an earlier page.
// These tests use a faithful bounded pages() substitute matching the 0.23.0 client contract.
import assert from "node:assert/strict";
import test from "node:test";
import { inspectAttemptTimeline } from "../server/timeline.ts";
import { waitFor } from "./r138-harness.ts";

interface TestEntry {
  turnId: string | null;
  seqStart: number;
  seqEnd: number;
  item: Record<string, unknown>;
}

interface TimelineCursor {
  epoch: string;
  seq: number;
}

interface PageRequest {
  direction?: "tail" | "before" | "after";
  cursor?: TimelineCursor;
  limit?: number;
  wholeTurns?: boolean;
  projection?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface PagePayload {
  agentId: string;
  direction: "tail" | "before" | "after";
  projection: "projected";
  epoch: string;
  reset: boolean;
  staleCursor: boolean;
  gap: boolean;
  window: { minSeq: number; maxSeq: number; nextSeq: number };
  startCursor: TimelineCursor | null;
  endCursor: TimelineCursor | null;
  hasOlder: boolean;
  hasNewer: boolean;
  entries: TestEntry[];
  error: null;
}

interface BoundedTimelineOptions {
  epoch?: string;
  maxRows?: number;
  maxBytes?: number;
  /** Deterministic hook for timeout/abort tests, called for every page fetch. */
  beforePage?: (request: PageRequest, index: number) => Promise<void> | void;
}

interface BoundedTimelineState {
  refetchCalls: PageRequest[];
  pagesCalls: PageRequest[];
  pageRequests: PageRequest[];
  yields: number;
}

const abortError = (): Error => {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
};

const entryBytes = (entry: TestEntry): number => Buffer.byteLength(JSON.stringify(entry), "utf8");

/**
 * Faithful 0.23.0 runtime handle:
 * - `refetch()` returns exactly ONE host-bounded page (default max 200 rows / 512 KiB);
 * - `pages()` is an async iterable that walks tail -> before with `startCursor`, stopping when
 *   `hasOlder` is false, and honors AbortSignal before/after each fetch.
 */
const createBoundedTimeline = (entries: readonly TestEntry[], options: BoundedTimelineOptions = {}) => {
  const epoch = options.epoch ?? "epoch-r219";
  const maxRows = options.maxRows ?? 200;
  const maxBytes = options.maxBytes ?? 512 * 1024;
  const state: BoundedTimelineState = { refetchCalls: [], pagesCalls: [], pageRequests: [], yields: 0 };

  const fetchPage = async (request: PageRequest): Promise<PagePayload> => {
    const index = state.pageRequests.length;
    state.pageRequests.push({ ...request });
    if (options.beforePage) await options.beforePage(request, index);
    if (request.signal?.aborted) throw abortError();
    const direction = request.direction ?? "tail";
    const limit = typeof request.limit === "number" && request.limit > 0 ? Math.floor(request.limit) : 200;
    let end = entries.length;
    if (direction === "before") {
      const cursorSeq = request.cursor?.seq;
      if (typeof cursorSeq !== "number" || !Number.isSafeInteger(cursorSeq) || cursorSeq <= 0) {
        throw new Error("Invalid timeline cursor while paging history.");
      }
      if (request.cursor?.epoch !== epoch) throw new Error("Timeline epoch changed while paging history; restart from the beginning.");
      end = entries.findIndex((entry) => entry.seqStart >= cursorSeq);
      if (end < 0) end = entries.length;
    } else if (direction === "after") {
      const cursorSeq = request.cursor?.seq ?? 0;
      const firstNewer = entries.findIndex((entry) => entry.seqStart > cursorSeq);
      end = firstNewer < 0 ? entries.length : firstNewer;
    }
    let start = end;
    let bytes = 0;
    const sliceEnd = direction === "after" ? entries.length : end;
    if (direction === "after") {
      // Not exercised by these tests; forward paging starts after the cursor and is bounded alike.
      start = end;
      bytes = 0;
      while (start < sliceEnd && start - end < limit) {
        const size = entryBytes(entries[start]!);
        if (start - end > 0 && bytes + size > maxBytes) break;
        bytes += size;
        start += 1;
      }
      const forwardEntries = entries.slice(end, start);
      return {
        agentId: "child",
        direction,
        projection: "projected",
        epoch,
        reset: false,
        staleCursor: false,
        gap: false,
        window: {
          minSeq: entries[0]?.seqStart ?? 0,
          maxSeq: entries[entries.length - 1]?.seqEnd ?? 0,
          nextSeq: (entries[entries.length - 1]?.seqEnd ?? 0) + 1,
        },
        startCursor: forwardEntries.length ? { epoch, seq: forwardEntries[0]!.seqStart } : null,
        endCursor: forwardEntries.length ? { epoch, seq: forwardEntries[forwardEntries.length - 1]!.seqEnd } : null,
        hasOlder: end > 0,
        hasNewer: start < entries.length,
        entries: forwardEntries,
        error: null,
      };
    }
    while (start > 0 && end - start < limit) {
      const size = entryBytes(entries[start - 1]!);
      if (end - start > 0 && bytes + size > maxBytes) break;
      start -= 1;
      bytes += size;
    }
    const pageEntries = entries.slice(start, end);
    return {
      agentId: "child",
      direction,
      projection: "projected",
      epoch,
      reset: false,
      staleCursor: false,
      gap: false,
      window: {
        minSeq: entries[0]?.seqStart ?? 0,
        maxSeq: entries[entries.length - 1]?.seqEnd ?? 0,
        nextSeq: (entries[entries.length - 1]?.seqEnd ?? 0) + 1,
      },
      startCursor: pageEntries.length ? { epoch, seq: pageEntries[0]!.seqStart } : null,
      endCursor: pageEntries.length ? { epoch, seq: pageEntries[pageEntries.length - 1]!.seqEnd } : null,
      hasOlder: start > 0,
      hasNewer: end < entries.length,
      entries: pageEntries,
      error: null,
    };
  };

  const refetch = async (request: PageRequest = {}): Promise<PagePayload> => {
    state.refetchCalls.push({ ...request });
    return fetchPage(request);
  };

  const pages = (pagesOptions: PageRequest = {}): AsyncIterable<PagePayload> => {
    state.pagesCalls.push({ ...pagesOptions });
    const signal = pagesOptions.signal;
    const limit = typeof pagesOptions.limit === "number" ? pagesOptions.limit : 200;
    return (async function* () {
      let direction: "tail" | "before" | "after" = pagesOptions.direction ?? (pagesOptions.cursor ? "after" : "tail");
      let cursor = pagesOptions.cursor;
      const isForward = direction === "after";
      for (;;) {
        if (signal?.aborted) throw abortError();
        const page = await fetchPage({
          direction,
          ...(cursor ? { cursor } : {}),
          limit,
          ...(pagesOptions.wholeTurns !== undefined && !isForward ? { wholeTurns: pagesOptions.wholeTurns } : {}),
          ...(pagesOptions.timeoutMs !== undefined ? { timeoutMs: pagesOptions.timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) throw abortError();
        state.yields += 1;
        yield page;
        if (isForward ? !page.hasNewer : !page.hasOlder) return;
        const next = isForward ? page.endCursor : page.startCursor;
        if (!next) throw new Error("Invalid timeline cursor while paging history.");
        cursor = next;
        direction = isForward ? "after" : "before";
      }
    })();
  };

  return {
    state,
    handle: { id: "child", timeline: { refetch, pages } },
    refetchOnlyHandle: { id: "child", timeline: { refetch } },
  };
};

const ANCHOR_MESSAGE_ID = "pm-r219-anchor";
const TURN_ID = "turn-r219-big";
const SUMMARY_SENTINEL = "R219_EARLY_ASSISTANT_SUMMARY_SENTINEL";

const buildBigToolTurn = (rowCount: number, payloadBytes?: number): { entries: TestEntry[]; summary: string } => {
  const summary = `${SUMMARY_SENTINEL}: completed work summary that lives in the older page, before the huge pure-tool tail.`;
  const entries: TestEntry[] = [
    {
      turnId: TURN_ID,
      seqStart: 1,
      seqEnd: 1,
      item: { type: "user_message", messageId: ANCHOR_MESSAGE_ID, clientMessageId: ANCHOR_MESSAGE_ID },
    },
    { turnId: TURN_ID, seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: summary } },
  ];
  for (let index = 0; index < rowCount; index += 1) {
    const seq = index + 3;
    const type = index % 2 === 0 ? "tool_call" : "tool_result";
    const item: Record<string, unknown> = payloadBytes
      ? { type, status: "completed", name: `tool-${index}`, text: `${index}:` + "x".repeat(payloadBytes) }
      : { type, status: "completed", name: `tool-${index}`, text: `tool output row ${index}` };
    entries.push({ turnId: TURN_ID, seqStart: seq, seqEnd: seq, item });
  }
  return { entries, summary };
};

const runningJob = (promptMessageId: string) => ({
  phase: {
    kind: "running",
    runtime: { childAgentId: "child", providerId: "p", modelId: "m", supplier: "s" },
    activeAttempt: { promptMessageId, attempt: 1 },
    resumeMessageId: null,
    afterSeq: null,
    priorTurnIds: [],
  },
});

const paseoFor = (handle: unknown): never => ({ agents: { ref: () => handle } }) as never;

test("R219 D-A9: bounded 0.23.0 pages() is walked from the tail across 200-row / 512 KiB pages until the anchor and target turn start are covered; summary is never lost", async () => {
  const scenarios: Array<{ name: string; rowCount: number; payloadBytes?: number }> = [
    { name: "more than 250 rows", rowCount: 320 },
    { name: "more than 600 KiB", rowCount: 140, payloadBytes: 5_000 },
  ];
  for (const scenario of scenarios) {
    const { entries, summary } = buildBigToolTurn(scenario.rowCount, scenario.payloadBytes);
    const totalBytes = entries.reduce((sum, entry) => sum + entryBytes(entry), 0);
    if (scenario.payloadBytes) assert.ok(totalBytes > 600 * 1024, `byte-heavy fixture must exceed 600 KiB, got ${totalBytes}`);
    assert.ok(entries.length > 250 || totalBytes > 600 * 1024);
    const timeline = createBoundedTimeline(entries);
    const inspection = await inspectAttemptTimeline(
      paseoFor(timeline.handle),
      "child",
      runningJob(ANCHOR_MESSAGE_ID),
      { timeoutMs: 2_000 },
    );
    assert.ok(inspection, `${scenario.name}: inspection must exist`);
    assert.equal(inspection.truncated, false, `${scenario.name}: full turn must be covered within default limits`);
    assert.equal(inspection.foundAnchor, true, `${scenario.name}: prompt anchor must be reached across pages`);
    assert.equal(inspection.resolvedTurnId, TURN_ID);
    assert.equal(inspection.hasNormalAssistant, true, `${scenario.name}: assistant summary in the earlier page must be seen`);
    assert.match(inspection.summary, new RegExp(SUMMARY_SENTINEL), `${scenario.name}: assistant summary must not be lost`);
    assert.equal(inspection.scopedEntries.length, scenario.rowCount + 2, `${scenario.name}: complete turn slice`);
    assert.deepEqual(inspection.unrecoveredErrors, []);
    assert.equal(inspection.isPureToolTurn, false);
    assert.equal(inspection.judgment, "completed", `${scenario.name}: normal completed turn is not mistaken for failure`);
    assert.equal(timeline.state.refetchCalls.length, 0, `${scenario.name}: pages() host must not use the legacy refetch path`);
    assert.ok(timeline.state.pagesCalls.length >= 1);
    const pagesOptions = timeline.state.pagesCalls[0]!;
    assert.equal(pagesOptions.direction, "tail");
    assert.equal(pagesOptions.limit, 200);
    assert.equal(pagesOptions.wholeTurns, true);
    assert.equal(pagesOptions.timeoutMs, 2_000);
    assert.ok(pagesOptions.signal instanceof AbortSignal, "pages() must receive an AbortSignal");
    assert.equal(timeline.state.pageRequests[0]!.direction, "tail");
    assert.equal(timeline.state.pageRequests[0]!.limit, 200);
    assert.equal(timeline.state.pageRequests[0]!.wholeTurns, true);
    assert.ok(timeline.state.pageRequests.length >= 2, `${scenario.name}: fixture must really span multiple bounded pages`);
    for (const olderRequest of timeline.state.pageRequests.slice(1)) {
      assert.equal(olderRequest.direction, "before");
      assert.ok(olderRequest.cursor && olderRequest.cursor.epoch === "epoch-r219");
    }
    assert.ok(inspection.rawEntries.length >= entries.length || inspection.scopedEntries.length === scenario.rowCount + 2);
  }
});

test("R219 D-A9: exceeding explicit maxEntries returns truncated=true without an infinite loop and is never reported as completed/blank-summary or failed", async () => {
  const { entries } = buildBigToolTurn(1_000);
  assert.ok(entries.length > 1_000);
  const timeline = createBoundedTimeline(entries);
  const inspection = await inspectAttemptTimeline(
    paseoFor(timeline.handle),
    "child",
    runningJob(ANCHOR_MESSAGE_ID),
    { timeoutMs: 2_000, maxEntries: 250 },
  );
  assert.ok(inspection);
  assert.equal(inspection.truncated, true, "budget exhaustion before covering the turn must surface truncated");
  assert.equal(inspection.truncationReason, "maxEntries");
  assert.equal(inspection.judgment, "defer", "truncated incomplete slice must neither fake completion nor failure");
  assert.notEqual(inspection.judgment, "failed");
  assert.equal(inspection.isPureToolTurn, false);
  assert.equal(inspection.foundAnchor, false);
  assert.equal(inspection.summary.includes(SUMMARY_SENTINEL), false);
  assert.equal(inspection.rawEntries.length, 250, "retained newest suffix must respect maxEntries");
  // Two 200-row pages are enough to exceed 250 retained entries; the walk must stop there instead
  // of reading all 1000+ rows (6+ pages) or looping forever on hasOlder.
  assert.equal(timeline.state.pageRequests.length, 2);
  assert.equal(timeline.state.refetchCalls.length, 0);
});

test("R219 D-A9: exceeding explicit maxBytes returns truncated=true, bounds retained entries by serialized UTF-8 bytes and stops paging", async () => {
  const { entries } = buildBigToolTurn(140, 5_000);
  const timeline = createBoundedTimeline(entries);
  const maxBytes = 64 * 1024;
  const inspection = await inspectAttemptTimeline(
    paseoFor(timeline.handle),
    "child",
    runningJob(ANCHOR_MESSAGE_ID),
    { timeoutMs: 2_000, maxBytes },
  );
  assert.ok(inspection);
  assert.equal(inspection.truncated, true);
  assert.equal(inspection.truncationReason, "maxBytes");
  assert.equal(inspection.judgment, "defer");
  assert.equal(inspection.isPureToolTurn, false);
  assert.equal(inspection.foundAnchor, false);
  const retainedBytes = inspection.rawEntries.reduce((sum, entry) => sum + entryBytes(entry as TestEntry), 0);
  assert.ok(retainedBytes <= maxBytes, `retained ${retainedBytes} bytes must stay within maxBytes ${maxBytes}`);
  assert.ok(inspection.rawEntries.length > 0, "newest rows within the byte budget remain available for diagnostics");
  assert.equal(timeline.state.pageRequests.length, 1, "first over-budget page must stop the walk");
  assert.equal(timeline.state.refetchCalls.length, 0);
});

test("R219 D-A9: overall timeout bounds an in-flight older-page fetch and surfaces truncated instead of hanging or misjudging failure", async () => {
  const { entries } = buildBigToolTurn(500);
  const timeline = createBoundedTimeline(entries, {
    beforePage: (request) => {
      if (request.direction !== "before") return;
      return new Promise<void>((_resolve, reject) => {
        if (request.signal?.aborted) {
          reject(abortError());
          return;
        }
        const onAbort = () => {
          request.signal?.removeEventListener("abort", onAbort);
          reject(abortError());
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });
        // Deliberately never resolves on its own: only the wrapper's timeout abort can settle it.
      });
    },
  });
  const started = Date.now();
  const inspection = await inspectAttemptTimeline(
    paseoFor(timeline.handle),
    "child",
    runningJob(ANCHOR_MESSAGE_ID),
    { timeoutMs: 40, maxEntries: 100_000 },
  );
  const elapsed = Date.now() - started;
  assert.ok(inspection, "partial page exists, so timeout must surface a truncated inspection, not null");
  assert.ok(elapsed < 1_000, `timeout must bound the walk promptly, took ${elapsed}ms`);
  assert.equal(inspection.truncated, true);
  assert.equal(inspection.truncationReason, "timeout");
  assert.equal(inspection.judgment, "defer", "timeout on an incomplete turn is not a completed turn failure");
  assert.equal(inspection.isPureToolTurn, false);
  assert.equal(inspection.rawEntries.length, 200, "the newest already-fetched page remains available");
  assert.ok(timeline.state.pageRequests.length >= 2);
  assert.equal(timeline.state.pageRequests[1]!.signal?.aborted, true, "timeout must abort the in-flight page request");
  assert.equal(timeline.state.refetchCalls.length, 0);
});

test("R219 D-A9: caller AbortSignal cancels the bounded page walk with AbortError and stops further page requests", async () => {
  const { entries } = buildBigToolTurn(500);
  const timeline = createBoundedTimeline(entries, {
    beforePage: (request) => {
      if (request.direction !== "before") return;
      return new Promise<void>((_resolve, reject) => {
        if (request.signal?.aborted) {
          reject(abortError());
          return;
        }
        const onAbort = () => {
          request.signal?.removeEventListener("abort", onAbort);
          reject(abortError());
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  });
  const controller = new AbortController();
  const promise = inspectAttemptTimeline(
    paseoFor(timeline.handle),
    "child",
    runningJob(ANCHOR_MESSAGE_ID),
    { timeoutMs: 5_000, maxEntries: 100_000, signal: controller.signal },
  );
  await waitFor(() => timeline.state.pageRequests.length >= 2, 1_000, "second bounded page requested");
  controller.abort();
  await assert.rejects(promise, (error: unknown) => error instanceof Error && error.name === "AbortError");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(timeline.state.pageRequests.length, 2, "no further page may be requested after abort");
  assert.equal(timeline.state.refetchCalls.length, 0);
});

test("R219 D-A9: 0.22.4 host without pages() falls back to exactly one bounded refetch (no 20 -> 80 magic widen)", async () => {
  const { entries, summary } = buildBigToolTurn(148); // 150 rows total: >80, <=200
  const timeline = createBoundedTimeline(entries);
  const inspection = await inspectAttemptTimeline(
    paseoFor(timeline.refetchOnlyHandle),
    "child",
    runningJob(ANCHOR_MESSAGE_ID),
    { timeoutMs: 2_000 },
  );
  assert.ok(inspection);
  assert.equal(timeline.state.refetchCalls.length, 1, "legacy fallback must not chain refetch(20) -> refetch(80)");
  assert.equal(timeline.state.pagesCalls.length, 0);
  const request = timeline.state.refetchCalls[0]!;
  assert.equal(request.direction, "tail");
  assert.equal(request.limit, 200);
  assert.equal(request.wholeTurns, true);
  assert.equal(inspection.truncated, false);
  assert.equal(inspection.foundAnchor, true);
  assert.equal(inspection.resolvedTurnId, TURN_ID);
  assert.equal(inspection.hasNormalAssistant, true);
  assert.ok(inspection.summary.includes(SUMMARY_SENTINEL));
  assert.ok(inspection.summary.includes(summary));
  assert.equal(inspection.judgment, "completed");
});

test("R219 D-A9: #timelineTail helper consumes only the first bounded page and never walks older history; old host falls back to one refetch", async () => {
  const { entries } = buildBigToolTurn(600); // > 3 bounded pages in total
  const timeline = createBoundedTimeline(entries);
  const mod = (await import("../server/timeline.ts")) as {
    readLatestTimelineTailPage?: (
      paseo: unknown,
      childAgentId: string,
      options?: { timeoutMs?: number },
    ) => Promise<{ entries: readonly TestEntry[] } | null>;
  };
  assert.equal(typeof mod.readLatestTimelineTailPage, "function", "timeline.ts must export the single-page tail reader");
  const tail = await mod.readLatestTimelineTailPage!(paseoFor(timeline.handle), "child", { timeoutMs: 2_000 });
  assert.ok(tail);
  assert.equal(tail.entries.length, 200, "only the newest bounded page is consumed");
  assert.equal(timeline.state.pageRequests.length, 1, "no older page RPC may be issued for #timelineTail");
  assert.equal(timeline.state.yields, 1);
  assert.equal(timeline.state.refetchCalls.length, 0);
  assert.equal(timeline.state.pagesCalls[0]!.direction, "tail");
  assert.equal(timeline.state.pagesCalls[0]!.limit, 200);
  assert.equal(timeline.state.pagesCalls[0]!.wholeTurns, true);
  const lastEntry = tail.entries[tail.entries.length - 1]!;
  assert.equal(lastEntry.seqEnd, entries[entries.length - 1]!.seqEnd, "latest row is present for afterSeq/priorTurnIds");

  const legacy = createBoundedTimeline(entries);
  const legacyTail = await mod.readLatestTimelineTailPage!(paseoFor(legacy.refetchOnlyHandle), "child", { timeoutMs: 2_000 });
  assert.ok(legacyTail);
  assert.equal(legacyTail.entries.length, 200);
  assert.equal(legacy.state.refetchCalls.length, 1);
  assert.equal(legacy.state.refetchCalls[0]!.direction, "tail");
  assert.equal(legacy.state.refetchCalls[0]!.limit, 200);
  assert.equal(legacy.state.pagesCalls.length, 0);
});
