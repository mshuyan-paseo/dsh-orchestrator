// R224 r1 cross-machine review rework regressions:
// - mandatory-1: late in-place switch success after recovery-budget abort must write zero stale state;
// - mandatory-2: real 0.23.0 DaemonConnectionError transient transport failures stay recoverable;
// - suggestion-1: deferred close reconcile receives/uses the per-call withPaseoApi signal;
// - suggestion-2: R219 S4 observation/notice stays strictly inside real truncated===true slices;
// - suggestion-3: migrated redactAndCapLog direct behavior (paths/emails/credentials/length cap).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { isUncertainTransportError } from "../server/errors.ts";
import { redactAndCapLog } from "../server/log-sanitize.ts";
import { DEFAULT_TARGET_MODEL } from "../shared/settings.ts";
import { TEST_HOOK_CALLER, createEngineHarness, toolContext, waitFor, type FakeAgentState } from "./helpers.ts";

const tick = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function hookAgent(state: FakeAgentState) {
  return {
    id: state.id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: `dsh-managed/${DEFAULT_TARGET_MODEL}`,
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: state.metadata as never,
  };
}

test("R224 r1 mandatory-1: a late in-place switch success after the recovery signal aborts writes zero stale tp2 state or resume message", async () => {
  const harness = await createEngineHarness();
  const controller = new AbortController();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "late-switch-after-abort", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const before = harness.store.getJob(jobId)!;
    assert.equal(before.phase.kind, "running");
    const childId = before.phase.runtime.childAgentId;
    const initialSupplier = before.phase.runtime.supplier;
    const initialModelId = before.phase.runtime.modelId;
    const beforeAttempts = before.attempts;
    const beforeTriedModels = [...before.triedModelIds];
    const beforeTriedSuppliers = [...before.triedSuppliers];
    const beforeTargetModel = before.targetModel;
    const beforeRequestedThinking = before.requestedThinkingOptionId;
    assert.notEqual(initialSupplier, "tp2", "fixture sanity: initial supplier must not be tp2");

    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();

    let releaseSwitch: (() => void) | undefined;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    let switchCalls = 0;
    harness.daemon.onSwitch = async () => {
      switchCalls += 1;
      await switchGate;
    };

    const reconciling = harness.engine.reconcile(harness.api, harness.settings, {
      force: true,
      jobId,
      reconcileFresh: true,
      signal: controller.signal,
    });
    await waitFor(() => switchCalls >= 1);
    controller.abort();
    // The already in-flight switch RPC succeeds only AFTER the recovery budget aborted the call.
    releaseSwitch?.();
    await reconciling;

    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running", "the pre-switch running phase must stay intact");
    if (after.phase.kind === "running") {
      assert.equal(after.phase.runtime.supplier, initialSupplier, "abort must not attribute the old failure to tp2");
      assert.equal(after.phase.runtime.modelId, initialModelId);
      assert.equal(after.phase.runtime.childAgentId, childId);
      assert.equal(after.phase.resumeMessageId, null, "no resumeMessageId may be written after abort");
      assert.equal(after.phase.pendingTimelineCheck, false, "no pending timeline write-ahead may be committed after abort");
      assert.equal(after.phase.recheckAt, null);
    }
    assert.equal(after.attempts, beforeAttempts, "an aborted attempt must not be counted as a tp2 attempt");
    assert.deepEqual(after.triedModelIds, beforeTriedModels);
    assert.deepEqual(after.triedSuppliers, beforeTriedSuppliers);
    assert.equal(after.targetModel, beforeTargetModel);
    assert.equal(after.requestedThinkingOptionId, beforeRequestedThinking);
    assert.equal(
      harness.paseo.sends.filter((send) => send.agentId === childId).length,
      0,
      "no resume prompt may be sent after the budget aborted",
    );
    // Persisted store must agree with memory: the aborted late switch never wrote tp2 to disk.
    const persisted = JSON.parse(await readFile(harness.store.filePath, "utf8")) as {
      jobs?: Record<string, { phase?: { kind?: string; runtime?: { supplier?: string; modelId?: string }; resumeMessageId?: string | null } }>;
      state?: { jobs?: Record<string, { phase?: { kind?: string; runtime?: { supplier?: string; modelId?: string }; resumeMessageId?: string | null } }> };
    };
    const savedJob = persisted.jobs?.[jobId] ?? persisted.state?.jobs?.[jobId];
    if (savedJob?.phase?.kind === "running") {
      assert.equal(savedJob.phase.runtime?.supplier, initialSupplier, "persisted state must not attribute the old 429 to tp2");
      assert.equal(savedJob.phase.runtime?.modelId, initialModelId);
      assert.equal(savedJob.phase.resumeMessageId ?? null, null);
    }
  } finally {
    await harness.cleanup();
  }
});

test("R224 r1 mandatory-2 unit: isUncertainTransportError recognizes real 0.23.0 DaemonConnectionError codes/messages and rejects business errors", () => {
  const transient = [
    new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST", { serverId: "srv-test", outcome: "unknown" }),
    new DaemonConnectionError("Daemon client is disposed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("Daemon client is closed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("Daemon client closed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("Connection changed during file upload", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("No response to file.upload.request after 60000ms", "DAEMON_REQUEST_TIMEOUT"),
    new DaemonConnectionError("Connection lost before message could be sent", "DAEMON_CONNECTION_LOST"),
    Object.assign(new Error("opaque transport outage"), { name: "DaemonConnectionError", code: "DAEMON_CONNECTION_LOST" }),
    Object.assign(new Error("opaque request timeout"), { name: "DaemonConnectionError", code: "DAEMON_REQUEST_TIMEOUT" }),
    Object.assign(new Error("opaque not connected"), { name: "Error", code: "DAEMON_NOT_CONNECTED" }),
  ];
  for (const error of transient) {
    assert.equal(isUncertainTransportError(error), true, `transient daemon error must be uncertain: ${error.name}/${(error as { code?: string }).code}/${error.message}`);
  }
  const business = [
    new Error("400 Bad Request"),
    new Error("401 Unauthorized"),
    new Error("403 Forbidden"),
    new Error("429 Too Many Requests"),
    new Error("model not found: deepseek-v4.1-flash"),
    new Error("invalid request body"),
    Object.assign(new Error("invalid_api_key"), { code: "invalid_api_key" }),
    Object.assign(new Error("insufficient_quota"), { code: "insufficient_quota" }),
    Object.assign(new Error("quota exceeded"), { code: "429" }),
    new DaemonConnectionError("Daemon public key mismatch", "DAEMON_IDENTITY_MISMATCH"),
  ];
  for (const error of business) {
    assert.equal(isUncertainTransportError(error), false, `business/auth error must stay definite: ${error.name}/${(error as { code?: string }).code}/${error.message}`);
  }
});

async function runUncertainSpawnError(error: Error): Promise<{ phaseKind: string; terminalStatus: string | null }> {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "uncertain-transport-spawn", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.runtime.childAgentId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "error";
    child.activeTurn = null;
    child.lastError = "429 rate limit exceeded";
    child.updatedAt = new Date(Date.now() - 60_000).toISOString();

    harness.daemon.failSwitch = true;
    let rejectGate: ((reason?: unknown) => void) | undefined;
    const gate = new Promise<void>((_resolve, reject) => {
      rejectGate = reject;
    });
    gate.catch(() => undefined);
    harness.paseo.spawnGate = gate;
    const reconciling = harness.engine.reconcile(harness.api, harness.settings, { force: true, jobId, reconcileFresh: true });
    await waitFor(() => harness.paseo.created.length >= 2);
    rejectGate?.(error);
    await reconciling;
    const after = harness.store.getJob(jobId)!;
    return { phaseKind: after.phase.kind, terminalStatus: after.phase.kind === "terminal" ? after.phase.status : null };
  } finally {
    harness.daemon.failSwitch = false;
    harness.paseo.spawnGate = null;
    await harness.cleanup();
  }
}

test("R224 r1 mandatory-2 engine: transient transport failures during replacement spawn keep spawning for recovery instead of terminal failed", async () => {
  for (const error of [
    new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST", { serverId: "srv-test", outcome: "unknown" }),
    new DaemonConnectionError("Daemon client is disposed", "DAEMON_CONNECTION_LOST"),
    new DaemonConnectionError("No response to file.upload.request after 60000ms", "DAEMON_REQUEST_TIMEOUT"),
  ]) {
    const outcome = await runUncertainSpawnError(error);
    assert.equal(
      outcome.phaseKind,
      "spawning",
      `transient ${error.code} "${error.message}" must retain the spawning phase for recovery, got ${outcome.phaseKind}/${outcome.terminalStatus}`,
    );
    assert.notEqual(outcome.terminalStatus, "failed");
  }
});

test("R224 r1 mandatory-2 engine: genuine business failures (400/401/403/429/model) still settle through normal terminal fail/failover instead of being misclassified as uncertain transport", async () => {
  for (const error of [
    Object.assign(new Error("400 Bad Request: invalid model"), { code: "400" }),
    Object.assign(new Error("401 Unauthorized: invalid_api_key"), { code: "401" }),
    Object.assign(new Error("403 Forbidden: permission denied"), { code: "403" }),
    Object.assign(new Error("429 Too Many Requests: rate_limit_exceeded"), { code: "429" }),
    new Error("model not found: deepseek-v4.1-flash"),
  ]) {
    const outcome = await runUncertainSpawnError(error);
    assert.equal(
      outcome.phaseKind,
      "terminal",
      `definite business error "${error.message}" must not be treated as uncertain transport`,
    );
    assert.ok(
      outcome.terminalStatus === "failed" || outcome.terminalStatus === "all_exhausted",
      `business error "${error.message}" must follow the normal definite fail/failover settlement, got ${outcome.terminalStatus}`,
    );
  }
});

test("R224 r1 suggestion-1: deferred close reconcile forwards the withPaseoApi signal, so abort stops late completion commits", async () => {
  const harness = await createEngineHarness();
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "close-reconcile-signal", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.runtime.childAgentId;
    const promptMessageId = job.phase.activeAttempt.promptMessageId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "idle";
    child.activeTurn = null;
    child.lastError = "";
    child.updatedAt = new Date(Date.now() - 120_000).toISOString();

    let releasePages: (() => void) | undefined;
    let pagesRequested = false;
    const pagesGate = new Promise<void>((resolve) => {
      releasePages = resolve;
    });
    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const timeline = handle.timeline as unknown as {
          pages?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => AsyncIterable<Record<string, unknown>>;
        };
        timeline.pages = (options?: { signal?: AbortSignal; timeoutMs?: number }) =>
          (async function* () {
            pagesRequested = true;
            await pagesGate;
            if (options?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
            yield {
              entries: [
                {
                  turnId: "turn-close",
                  seqStart: 1,
                  seqEnd: 1,
                  item: { type: "user_message", messageId: promptMessageId, clientMessageId: promptMessageId, text: "task" },
                },
                {
                  turnId: "turn-close",
                  seqStart: 2,
                  seqEnd: 2,
                  item: { type: "assistant_message", text: "late close-reconcile answer" },
                },
              ],
              hasOlder: false,
              startCursor: { epoch: "epoch-close", seq: 1 },
              endCursor: { epoch: "epoch-close", seq: 2 },
              epoch: "epoch-close",
            };
          })();
      }
      return handle;
    };

    let abortCloseCall: (() => void) | undefined;
    harness.daemon.withPaseoApi = (async <T>(
      run: (api: Awaited<ReturnType<typeof harness.paseo.asApi>>, signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const controller = new AbortController();
      abortCloseCall = () => controller.abort();
      return run(harness.api, controller.signal);
    }) as NonNullable<typeof harness.daemon.withPaseoApi>;

    const originalError = console.error;
    console.error = () => undefined;
    try {
      harness.engine.handleAgentCloseAfter(hookAgent(child), harness.api, () => harness.settings, 5);
      await waitFor(() => pagesRequested);
      abortCloseCall?.();
      releasePages?.();
      await tick(100);
    } finally {
      console.error = originalError;
    }

    const after = harness.store.getJob(jobId)!;
    assert.equal(after.phase.kind, "running", "aborted close reconcile must not commit a stale completion");
    assert.equal(
      harness.paseo.sends.some((send) => send.agentId === "parent-1" && send.text.includes("DSH 子任务已完成")),
      false,
      "aborted close reconcile must not deliver a stale completion notification",
    );
  } finally {
    await harness.cleanup();
  }
});

test("R224 r1 suggestion-2: a non-truncated empty defer slice never records S4 truncated-running state or emits the S4 timeout notice", async () => {
  let currentNow = 1_795_844_000_000;
  const harness = await createEngineHarness({ now: () => currentNow });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "non-truncated-empty-defer", prompt: "task" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    assert.equal(job.phase.kind, "running");
    const childId = job.phase.runtime.childAgentId;
    const child = harness.paseo.agents.get(childId)!;
    child.status = "running";

    const baseRef = harness.paseo.ref.bind(harness.paseo);
    harness.paseo.ref = (id: string) => {
      const handle = baseRef(id);
      if (id === childId) {
        const timeline = handle.timeline as unknown as {
          pages?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => AsyncIterable<Record<string, unknown>>;
        };
        timeline.pages = (options?: { signal?: AbortSignal; timeoutMs?: number }) =>
          (async function* () {
            if (options?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
            // Small, non-truncated page with no anchor for this attempt -> scoped=[] but truncated=false.
            yield {
              entries: [
                {
                  turnId: "unrelated-turn",
                  seqStart: 1,
                  seqEnd: 1,
                  item: { type: "user_message", messageId: "dsh-orch:prompt:someone-else", clientMessageId: "dsh-orch:prompt:someone-else", text: "other task" },
                },
                { turnId: "unrelated-turn", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: "other answer" } },
              ],
              hasOlder: false,
              startCursor: { epoch: "epoch-unrelated", seq: 1 },
              endCursor: { epoch: "epoch-unrelated", seq: 2 },
              epoch: "epoch-unrelated",
            };
          })();
      }
      return handle;
    };

    for (let round = 0; round < 7; round += 1) {
      await harness.engine.handleTurnAfter(
        { agent: hookAgent(child), turnId: null, outcome: { kind: "completed" } },
        { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
        harness.settings,
      );
      const after = harness.store.getJob(jobId)!;
      assert.equal(after.phase.kind, "running", `round ${round + 1}: non-truncated empty defer must stay running`);
      if (after.phase.kind === "running") {
        assert.equal(after.phase.truncatedRunningSince ?? null, null, `round ${round + 1}: non-truncated slice must not write truncatedRunningSince`);
        assert.equal(after.phase.truncatedRunningRechecks ?? 0, 0, `round ${round + 1}: non-truncated slice must not write truncatedRunningRechecks`);
        assert.equal(after.phase.pendingTimelineCheck, true, "ordinary pending-timeline defer still arms its normal recheck");
        assert.ok(typeof after.phase.recheckAt === "number" && after.phase.recheckAt > currentNow);
      }
      currentNow += 5_000;
    }
    assert.equal(
      harness.paseo.sends.some((send) => send.text.includes("持续显示 running") || send.text.includes("有界重检上限")),
      false,
      "non-truncated empty defer must never trigger the S4 truncated-running timeout notice",
    );
  } finally {
    await harness.cleanup();
  }
});

test("R224 r1 suggestion-3: migrated redactAndCapLog directly redacts paths/emails/credentials and enforces the length cap before truncation", () => {
  const home = "C:\\Users\\Sentinel User";
  assert.equal(redactAndCapLog("联系 alice@例子.公司失败", 800, home), "联系 [邮箱已隐藏]");
  const pathOut = redactAndCapLog(`open ${home}\\secrets\\token.txt failed`, 800, home);
  assert.equal(pathOut.includes(home), false, "home directory path must be redacted");
  assert.equal(pathOut.includes("Sentinel User"), false);
  assert.ok(pathOut.includes("~"), `home path should be normalized to ~: ${pathOut}`);

  const credentialOut = redactAndCapLog(
    "Authorization: Bearer sk-live-secret-token-1234567890 password=hunter2 api_key=sk-abc123456789 keyboard alice@example.com",
    800,
    home,
  );
  for (const forbidden of ["sk-live-secret-token-1234567890", "hunter2", "sk-abc123456789", "alice@example.com"]) {
    assert.equal(credentialOut.includes(forbidden), false, `credential/email leaked: ${forbidden} in ${credentialOut}`);
  }
  assert.ok(credentialOut.includes("<REDACTED>"), `credential placeholder expected: ${credentialOut}`);

  const longTail = `Bearer sk-critical-secret-abcdefghijklmnopqrstuvwxyz ${"日志条目 ".repeat(300)}`;
  const capped = redactAndCapLog(longTail, 96, home);
  assert.ok(capped.length <= 96, `explicit maxLen must bound output, got ${capped.length}`);
  assert.ok(capped.endsWith("…[truncated]"), `truncation marker must be present: ${capped}`);
  assert.equal(capped.includes("sk-critical-secret-abcdefghijklmnopqrstuvwxyz"), false, "redaction must precede truncation");

  const defaultCapped = redactAndCapLog(`prefix ${"日志条目 ".repeat(300)}`, undefined, home);
  assert.ok(defaultCapped.length <= 800, `default cap must be 800, got ${defaultCapped.length}`);
  assert.ok(defaultCapped.endsWith("…[truncated]"));

  const errorOut = redactAndCapLog(new Error(`line1 ${home}\\a\nline2 alice@example.com`), 800, home);
  assert.equal(errorOut.includes("\n"), false, "newlines must fold to a single log line");
  assert.equal(errorOut.includes("alice@example.com"), false);
  assert.equal(errorOut.includes(home), false);
});
