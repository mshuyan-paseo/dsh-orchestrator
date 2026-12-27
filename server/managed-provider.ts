import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { types as utilTypes } from "node:util";
import { runAcpProvider, type AcpTransformer, type RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderCatalogOptions,
  ProviderConfigChanges,
  ProviderConfigState,
  ProviderConnectRequest,
  ProviderConnection,
  ProviderEvent,
  ProviderError,
  ProviderInput,
  ProviderLaunch,
  ProviderOptionControl,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { DSH_LAUNCHER_SOURCE, ensureLauncherFile } from "./dsh-launcher.ts";
import { createEphemeralDshCleaner, extractDshNativeSessionId } from "./dsh-ephemeral-cleanup.ts";
import { DSH_NPM_PACKAGE_URL, checkDshUpdates, execVersionWithTreeKill, inspectDshInstallation } from "./dsh-installation.ts";
import { createFailureThrottle, preserveDiagnosticCodes, redactAbsolutePaths, redactHomePath, sanitizeLogText } from "./log-sanitize.ts";
import { sanitizeDisplayText } from "./rpc-boundary.ts";
import { assessDshVersion, explainDshCompatError } from "./dsh-version.ts";
import {
  buildManagedSessionPatchOverlay,
  buildSessionPatchOverlay,
  cleanupPatchFile,
  defaultPatchDir,
  checkManagedModelSelection,
  findEnabledManagedModel,
  normalizePatchPathKey,
  resolveEffectiveManagedModel,
  resolveSessionPatchFilePath,
} from "./dsh-patch.ts";
import {
  canonicalCodeForFailureKind,
  formatHttpFailureTag,
  type StructuredUpstreamFailure,
} from "./errors.ts";
import { redactSecretFromError } from "./model-fetcher.ts";
import { MANAGED_DSH_PROVIDER_ID, parseDshModelEntry } from "./models.ts";
import { sanitizePromptConfigText } from "./prompt.ts";
import { DSH_TIMELINE_NOTICE_KIND, DSH_TIMELINE_NOTICE_VERSION, type DshTimelineNotice } from "../shared/contracts.ts";
import type { SupplierRegistryDocument } from "../shared/suppliers.ts";
import type { SupplierStore } from "./supplier-store.ts";
import type { LocalUpstreamProxy, SessionUpstreamFailure } from "./upstream-proxy.ts";

export { DSH_LAUNCHER_SOURCE };

/** R96: a session open slower than this gets exactly one structured, redacted stage summary. */
export const DSH_SLOW_STARTUP_THRESHOLD_MS = 5_000;
/** Internal env var carrying the per-launch startup-trace side-channel path to our launcher. */
export const DSH_STARTUP_TRACE_ENV = "DSH_ORCH_STARTUP_TRACE_FILE";

/**
 * R138 D2 + r2 (242-DO): decide whether an inner `session.close` failure is ONLY the benign race
 * where the target PID no longer exists when Windows `taskkill.exe /PID <pid> /T /F` runs.
 *
 * The real @getpaseo/plugin@0.22.4 `terminateWindowsTree` (dist/server/process.js:313-333) lets a
 * taskkill exit failure escape; connection.js:269-275 then emits `request.failed` WITHOUT calling
 * `state.retireSession`. The wrapper uses this predicate only for `owner.kind === "close"`, and on
 * a true result drives an internal SDK `session.close` retry so the real SDK removes its registry
 * entry before the host close is completed (never merely faking the host-visible outcome).
 *
 * r2 fail-closed contract (after independent review proved the r1 heuristic over-accepted):
 * - `taskkill(.exe)` command context is mandatory; a standalone "not found" / "process not found"
 *   wording, `/PID` alone, or any non-taskkill error is NEVER benign;
 * - the message must positively state PID nonexistence in EXACT known taskkill semantics:
 *   `ERROR: The process "<pid>" not found.` / `The process with PID <n> ... was not found`, or the
 *   documented `Reason: There is no running instance of the task.`, or the exact zh-CN localized
 *   `错误: 没有找到进程 "<pid>"。`, or a structured/text known taskkill not-found exit code 128;
 * - a bare exit code 255 (text or structured `.code`) is NOT proof of a gone PID and never enough;
 * - any structured `.code` outside the known gone codes {128, 255, "ESRCH"} rejects (e.g. code "1"
 *   or "EPERM" contradicting the phrasing);
 * - localized or English permission denial (Accès refusé / Zugriff verweigert / アクセスが拒否されました
 *   / 拒绝访问 / Access is denied / ERROR_ACCESS_DENIED / EPERM / EACCES ...), invalid argument or
 *   option, timeout/kill and still-alive signals all reject regardless of a 255 nearby;
 * - generic/empty/malformed/hostile-getter inputs fail closed.
 */
export function isBenignTaskkillAlreadyExitedError(error: unknown): boolean {
  let text = "";
  let structuredCode: unknown;
  try {
    if (typeof error === "string") {
      text = error;
    } else if (error && typeof error === "object") {
      const candidate = error as { message?: unknown; diagnostic?: unknown; code?: unknown; stderr?: unknown };
      const pieces: string[] = [];
      if (typeof candidate.message === "string") pieces.push(candidate.message);
      if (typeof candidate.diagnostic === "string") pieces.push(candidate.diagnostic);
      if (typeof candidate.stderr === "string") pieces.push(candidate.stderr);
      text = pieces.join("\n");
      structuredCode = candidate.code;
    } else {
      return false;
    }
  } catch {
    return false;
  }
  if (!text.trim()) return false;

  // The failure must come from the taskkill command itself (not a generic process/session error).
  const mentionsTaskkill = /\btaskkill(?:\.exe)?\b/i.test(text);
  if (!mentionsTaskkill) return false;

  const rawCode = structuredCode === undefined || structuredCode === null ? "" : String(structuredCode).trim().toUpperCase();
  const hasStructuredCode = rawCode.length > 0;
  const KNOWN_GONE_CODES = new Set(["128", "255", "ESRCH"]);
  if (hasStructuredCode && !KNOWN_GONE_CODES.has(rawCode)) return false;

  // Exact positive taskkill PID-not-found semantics only.
  const exactPidNotFound =
    /\bthe\s+process\s+(?:"[^"]+"|\d+|with\s+PID\s+\d+)\s+(?:was\s+|is\s+)?not\s+found\.?/i.test(text) ||
    /\bthere\s+is\s+no\s+running\s+instance\s+of\s+the\s+task\.?/i.test(text) ||
    /(?:错误|錯誤)\s*[:：]\s*没有找到进程\s*"[^"]+"\s*[。.]?/.test(text);
  const exactNoRunningInstance = /\bthere\s+is\s+no\s+running\s+instance\s+of\s+the\s+task\.?/i.test(text);
  const known128 =
    rawCode === "128" ||
    /\b(?:exit(?:ed)?\s+(?:with\s+)?(?:code\s+|status\s+)?128|code\s*[=:]?\s*128|status\s*[=:]?\s*128)\b/i.test(text);

  const DENIAL_RE =
    /\b(?:access\s+(?:is\s+)?denied|access_denied|error_access_denied|eperm|eacces)\b|permission\s+denied|operation\s+not\s+permitted|not\s+permitted|elevation\s+(?:is\s+)?required|requires?\s+elevation|acc[eè]s\s+(?:est\s+)?refus[eé]|autorisation\s+refus[eé]e|zugriff\s+(?:wurde\s+)?verweigert|zugriff\s+nicht\s+m[oö]glich|アクセスが拒否|アクセスは拒否|アクセス権がありません|acceso\s+denegado|accesso\s+negato|acesso\s+negado|доступ\s+запрещ[её]н|拒绝访问|访问被拒绝|权限不足|没有权限|需要管理员|拒絕訪問|權限不足|沒有權限/i;
  const TIMEOUT_KILL_RE = /\b(?:etimedout|timed?\s*out|timeout|killed|sigterm|sigkill|aborted|abort)\b|超时|超時|タイムアウト|zeitüberschreitung|d[eé]lai\s+d[eé]pass[eé]/i;
  const INVALID_OPTION_RE =
    /\binvalid\s+(?:argument|option)|unknown\s+option|not\s+recognized|无效参数|無效參數|无效选项|ung[uü]ltig(?:es|er|e)?\s+(?:argument|option)|argument\s+non\s+valide|option\s+non\s+valide|引数が無効|不正な引数|オプションが無効/i;
  const STILL_ALIVE_RE =
    /\b(?:still\s+(?:running|alive|active|exists?|present)|remains?\s+(?:running|alive|active)|did\s+not\s+(?:terminate|exit)|has\s+not\s+(?:terminated|exited)|failed\s+to\s+(?:terminate|kill)|could\s+not\s+(?:terminate|kill)|unable\s+to\s+(?:terminate|kill)|not\s+terminated)\b|仍在运行|仍然存活|仍存活|未(?:能)?终止|没有终止|実行中のまま|まだ実行中|noch\s+ausgeführt|toujours\s+en\s+cours/i;
  const ambiguousTerminated = /\bcould\s+not\s+be\s+terminated\b|\bwas\s+not\s+terminated\b/i.test(text);
  if (
    DENIAL_RE.test(text) ||
    TIMEOUT_KILL_RE.test(text) ||
    INVALID_OPTION_RE.test(text) ||
    STILL_ALIVE_RE.test(text) ||
    (ambiguousTerminated && !exactNoRunningInstance)
  ) {
    return false;
  }

  if (exactPidNotFound || exactNoRunningInstance) return true;
  // A known taskkill not-found exit code 128 is acceptable only in taskkill context with no
  // negative signal above; bare/generic 255 never qualifies without positive PID-not-found text.
  if (!known128) return false;
  // Exit code 128 alone is only trusted when the message does not carry a separate error body
  // (localized denial/invalid-option bodies in unknown locales fail closed).
  return !/\b(?:error|erreur|fehler)\b|错误|錯誤|エラー/i.test(text);
}

/**
 * R138 r2 D2: turn any thrown value / structured ProviderError (`{message, code?, diagnostic?}`)
 * into a readable reason string. Never returns `[object Object]` for plain structured errors; the
 * caller still runs the result through redaction/log sanitizers before logging or showing it.
 */
export function providerErrorReasonText(error: unknown): string {
  try {
    if (typeof error === "string") return error;
    if (error instanceof Error) return error.message;
    if (error && typeof error === "object") {
      const candidate = error as { message?: unknown; code?: unknown; diagnostic?: unknown; stderr?: unknown };
      const message = typeof candidate.message === "string" ? candidate.message.trim() : "";
      const code =
        typeof candidate.code === "string" || typeof candidate.code === "number" ? String(candidate.code).trim() : "";
      const diagnostic = typeof candidate.diagnostic === "string" ? candidate.diagnostic.trim() : "";
      const stderr = typeof candidate.stderr === "string" ? candidate.stderr.trim() : "";
      const parts: string[] = [];
      if (message) parts.push(message);
      else if (diagnostic) parts.push(diagnostic);
      else if (stderr) parts.push(stderr);
      if (code && !parts.some((part) => part.includes(code))) parts.push(`code=${code}`);
      if (diagnostic && diagnostic !== message && !parts.includes(diagnostic)) parts.push(diagnostic);
      if (parts.length > 0) return parts.join(" | ");
      try {
        const serialized = JSON.stringify(error);
        if (serialized && serialized !== "{}") return serialized;
      } catch {
        // Fall through to fixed text below.
      }
      return "unknown structured error";
    }
    return error === undefined || error === null ? "unknown error" : String(error);
  } catch {
    return "unreadable error";
  }
}

export interface ManagedDshProviderOptions {
  proxy: LocalUpstreamProxy;
  supplierStore?: SupplierStore;
  dshHome?: string;
  patchDir?: string;
  launcherPath?: string;
  activePatchFiles?: Set<string>;
  createBaseProvider?: (opts: RunAcpProviderOptions) => ProviderRegistration;
  onProcessFinished?: () => void;
  /**
   * Grace window for the initial base connect before degrading to a deferred
   * handshake. Must stay well below Paseo's 30s IPC hard timeout. Tests may pass
   * a tiny positive value (e.g. 40) to exercise the slow-start path deterministically.
   */
  connectGraceMs?: number;
  /**
   * ACP initialize budget forwarded to the SDK's `acpOptions.startupTimeoutMs`
   * (covers the base connect AND every per-session spawn). Production default is
   * MANAGED_DSH_STARTUP_TIMEOUT_MS and must not be relaxed there: real dsh boots
   * in ~25s on a warm quiet host. Test harnesses driving the real CLI on a loaded
   * machine may inject a larger budget (measured cold boots reach 60-80s under
   * parallel load) without touching the production constant.
   */
  startupTimeoutMs?: number;
  /**
   * Bounded wait for the PREVIOUS generation's close confirmation before a same-id reopen
   * dispatches its own open (修正 2 hardening). Without it, a previous generation whose
   * session.closed never arrives strands the reopen forever. Production default is
   * CLOSE_WAITER_TIMEOUT_MS; tests inject a tiny positive value to exercise the timeout path.
   */
  closeWaiterTimeoutMs?: number;
  /**
   * End-to-end budget for ONE session.open setup: previous-close wait → base connect proof
   * initialize (phase 1) → proxy/patch activation → real session.open initialize + open
   * (phase 2) → session.ready. The SDK's two AcpRuntime.start calls run serially, each with its
   * own `startupTimeoutMs` initialize budget, so this total defaults to
   * `2 × resolved startupTimeoutMs + MANAGED_DSH_OPEN_SETUP_ALLOWANCE_MS` (DSH-04). It bounds
   * ONLY this open's own wait; the shared base connect keeps its own full SDK timeout (C2).
   * The SDK's `call()` for session/new / session/load only races transport close (no deadline),
   * so an alive-but-unresponsive child would otherwise hang the open indefinitely. Tests may
   * inject a tiny positive value. On expiry the open fails honestly once via cleanupOpenFailure
   * (+ startAutoClose when already dispatched) with bounded cleanup.
   */
  openSetupTimeoutMs?: number;
  /**
   * R96 test-only override for the slow-startup summary threshold. Production always uses
   * DSH_SLOW_STARTUP_THRESHOLD_MS (5000ms); a smaller value lets tests exercise the slow path
   * without sleeping five seconds. Non-positive/non-finite values are ignored.
   */
  startupSummaryThresholdMs?: number;
}

/**
 * Stable cross-workspace cache key for the managed DSH model catalog. The catalog
 * depends only on the launch (command/args/env), not on the requesting workspace,
 * so every workspace with the same launch shares one discovery cache entry.
 */
export function buildManagedDshCatalogCacheKey(options: ProviderCatalogOptions): string {
  if (!options.launch) return "dsh-managed:connector";
  const env = Object.entries(options.launch.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(["dsh-managed:global/1", options.launch.command, options.launch.args, env]))
    .digest("hex");
}

interface PendingConfigUpdate {
  sessionId: string;
  pendingAutoAccept?: boolean;
  pendingSupplier?: string;
  pendingModelId?: string;
}

/**
 * Whether any enabled managed supplier advertises at least one model with `"image"` input
 * modality. Drives connect-level `prompt.image` convergence: with no image-capable enabled
 * model the deferred set drops `prompt.image` and the probe must NOT be image-boosted;
 * otherwise `DSH_ORCH_ALLOW_PROBE_IMAGE=1` lets the launcher align the capability probe
 * (which negotiates against the user's default model, not the patched session model).
 */
export function hasAnyImageCapableManagedModel(
  document: Pick<SupplierRegistryDocument, "suppliers">,
): boolean {
  return document.suppliers.some(
    (supplier) => supplier.enabled && supplier.models.some((model) => model.input.includes("image")),
  );
}

type TimerHandle = ReturnType<typeof setTimeout>;
type SessionPhase = "opening" | "open" | "closing" | "closed";

/**
 * R96 per-generation startup stage checkpoints. All timestamps are monotonic `performance.now()`
 * readings taken at record creation and at each awaited stage boundary in openSetup; durations are
 * derived only when a slow summary is actually emitted. Null means the stage was never reached
 * (typically an open that failed earlier). No user/config text is stored here.
 */
interface OpenStartupTrace {
  startedPerf: number;
  setupEnteredPerf: number | null;
  prevCloseDonePerf: number | null;
  loadDonePerf: number | null;
  probeDonePerf: number | null;
  /**
   * R96-B: probe connection wait actually paid synchronously by THIS open. 0 when the first open
   * hits an already-prewarmed activeInner; remaining wait when it joins an in-flight prewarm;
   * full probe duration for a cold start or a retry after prewarm failure. null = not reached.
   */
  probeConnectMs: number | null;
  proxyDonePerf: number | null;
  configDonePerf: number | null;
  dispatchDonePerf: number | null;
  openedPerf: number | null;
  summaryEmitted: boolean;
  /** R96 hardening: terminal startup outcome recorded once (ready/failed/aborted) for idempotent finalization. */
  terminalFinalized: boolean;
  terminalOutcome: "ready" | "failed" | "aborted" | null;
  /** Kept for the whole generation/connection cleanup lifetime; never cleared on the first unlink attempt (R2). */
  sessionTracePath: string | null;
}

/**
 * Launcher-written timing side-channel. The launcher only ever writes these integer fields;
 * the reader nevertheless whitelists/validates them so a corrupt, partial, hostile or oversized
 * file can at most drop observability fields — it can never inject text into a log line.
 */
interface LauncherStartupTrace {
  launcherPid: number | null;
  childPid: number | null;
  bootMs: number | null;
  spawnMs: number | null;
  firstResponseMs: number | null;
}

const LAUNCHER_TRACE_MAX_PID = 0x7fffffff;
const LAUNCHER_TRACE_MAX_MS = 86_400_000;

function launcherTracePid(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= LAUNCHER_TRACE_MAX_PID ? value : null;
}

function launcherTraceMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= LAUNCHER_TRACE_MAX_MS ? Math.round(value) : null;
}

function readLauncherStartupTrace(filePath: string | null): LauncherStartupTrace | null {
  if (!filePath) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    if (raw.version !== 1) return null;
    return {
      launcherPid: launcherTracePid(raw.launcherPid),
      childPid: launcherTracePid(raw.childPid),
      bootMs: launcherTraceMs(raw.bootMs),
      spawnMs: launcherTraceMs(raw.spawnMs),
      firstResponseMs: launcherTraceMs(raw.firstResponseMs),
    };
  } catch {
    return null;
  }
}

/** Best-effort cleanup of the tiny side-channel file; never awaited on the startup path. */
function removeStartupTraceFile(filePath: string | null): void {
  if (!filePath) return;
  void unlink(filePath).catch(() => undefined);
}

/**
 * v0.3.9 redesign (DISPATCH 4.2 / CHECKPOINT1-REVIEW 修正 1、2): one record per sessionId generation.
 * Replaces the eight scattered v0.3.8 containers (sessions / openingSessions / pendingOpenRequests /
 * pendingConfigRequests / pendingTransientRequests / internalAutoCloseRequestIds /
 * pendingAutoClosedSessionCounts / queueChain). Every host input and inner event is decided against
 * this record's `phase` through a single transition path; there is no queue-bypassing hot path.
 *
 * 修正 1（方案 B）: while `phase === "opening"` (before this generation's `session.ready`), all
 * session-level configure/prompt/permission inputs park in `pendingWhileOpening` and close/interrupt
 * park in `closeRequestIds`/`interruptRequestIds`; nothing reaches the inner SDK before ready.
 *
 * 修正 2: at most one generation per sessionId is registered in the inner SDK. A reopen whose
 * previous generation has not confirmed `session.closed` waits in `closeWaiters` (the previous
 * record lives in `awaitingCloseById`) before dispatching its own `session.open`.
 */
interface SessionRecord {
  readonly sessionId: string;
  /** Generation token minted at open entry; isolates routes/patch/timers/events across same-id reopens. */
  readonly routeToken: string;
  readonly generation: number;
  phase: SessionPhase;
  openRequestId: string;
  /** inner.send(open) has been executed for this generation. */
  openDispatched: boolean;
  /** open reached a terminal confirmation (ready / completed / failed). */
  openSettled: boolean;
  /**
   * Single-settlement latch for the open REQUEST (fix-r4 D1, C4). Independent of `phase`
   * (which host close / auto-close advance) and of `openSettled` (which session.opened sets
   * before ready). Allowed transition: pending → {ready|failed|aborted}, exactly once.
   * `settleOpen` is the only authority that settles the open TO THE HOST; every open failure/success
   * exit funnels through there so a late reject/resolve after settlement can never re-settle the host
   * open. `abortClosedOpen` (→aborted) and close()'s sweep (→failed) also flip the latch silently
   * (no host terminal of their own) so a setup coroutine resumed after teardown cannot re-settle.
   */
  openOutcome: "pending" | "ready" | "failed" | "aborted";
  seenOpened: boolean;
  seenReady: boolean;

  // 修正 1: host requests parked during opening, released only at this generation's session.ready.
  closeRequested: boolean;
  closeRequestIds: string[];
  interruptRequestIds: string[];
  pendingWhileOpening: ProviderInput[];

  // Forwarded requests awaiting their terminal event.
  pendingConfigRequests: Map<string, PendingConfigUpdate>;
  pendingPromptClientMessageIds: Set<string>;
  pendingCloseRequestIds: Set<string>;
  pendingInterruptRequestIds: Set<string>;

  // Internal auto-close (canceled opening) bookkeeping, owned by this record.
  autoClose: {
    requestId: string;
    retryTimer: TimerHandle | null;
    failedExhausted: boolean;
    /** auto-close send hit "Unknown session" before ready; re-dispatch when ready arrives. */
    waitReady: boolean;
  } | null;
  /** Expecting one inner session.closed for this generation (auto-close or host close). */
  awaitingInnerClosed: boolean;
  /** Internal auto-close: swallow the confirming session.closed so it cannot kill a reopened gen. */
  suppressClosedEventOnConfirm: boolean;

  fallbackCloseTimer: TimerHandle | null;
  ownedTimers: Set<TimerHandle>;
  /** Wall-clock arrival of the host session.open (record creation); baseline for lifecycle elapsedMs. */
  openStartedAt: number;
  /** R96 monotonic startup stage checkpoints and trace side-channel cleanup state. */
  startupTrace: OpenStartupTrace;
  /**
   * R96 hardening (R3): resolved by every terminal/cancel/abort path of this generation. send()
   * races the setup slot against this gate so a pre-dispatch await that never settles (store load /
   * proxy start) can never leave send(session.open) pending forever after the open is settled.
   */
  openSendGate: Promise<void>;
  releaseOpenSendGate: () => void;
  /** End-to-end open budget timer (dispatch→ready, incl. pre-dispatch setup); null once settled/cleared. */
  openBudgetTimer: TimerHandle | null;
  /** Reopen waiters blocked until this generation confirms closed (修正 2). */
  closeWaiters: Array<(ok: boolean, reason?: string) => void>;

  // Business state (formerly ManagedSessionState).
  patchFilePath: string | null;
  reservedPatchPath: string | null;
  reservedPatchKey: string | null;
  activeSupplier: string;
  /** Real per-session model id (tuple or plain), tracked across open/configure for image preflight. */
  activeModelId: string;
  /**
   * Whether the DSH ACP process of THIS generation was launched with an image-capable acp
   * default model (overlay.acpDefaultImageCapable). dsh-acp computes `imagePromptEnabled` once
   * at initialize() and never recomputes it on model switch/resume, so a text-launched process
   * rejects images in English even after switching to an image model. null = unknown (non-managed
   * launch or overlay not written); only an explicit false triggers the second-layer preflight.
   */
  launchImageCapable: boolean | null;
  /** Inner session.opened capabilities BEFORE deferred clipping; null until opened arrives. */
  innerOpenedCapabilities: ReadonlySet<string> | null;
  autoAccept: boolean;
  /**
   * permissionIds the wrapper auto-approved internally (v0.7.2 ghost-event fix). The paired
   * inner `session.permission_resolved` for each of these must be swallowed so Paseo never
   * sees a resolution without its originating `session.permission`. Cleared when this
   * generation's resources are released (close / abnormal termination / auto-close).
   */
  autoApprovedPermissionIds: Set<string>;
  /**
   * Whether session.open carried an explicit `config.toolPolicy` (v0.7.2 boundary alignment).
   * See the permission handler for the full contract boundary note.
   */
  hasExplicitToolPolicy: boolean;
  lastConfig: ProviderConfigState | null;
  activeTurnId: string | null;
  lastTurnErrorText: string;
  /**
   * B-DSH-1: the latest turn ended in failure (set on turn failed / runtime_failed, cleared on
   * turn start / successful completion). Classifies a later supplier switch as failover vs
   * manual/config from observable session state only — no external hint is trusted.
   */
  lastTurnFailed: boolean;
  activeTurnStartedAt: number | null;
  registeredSuppliers: ReadonlySet<string> | null;

  // Per-session serial queue (eliminates the v0.3.8 :1524 hot path).
  queueTail: Promise<void>;
  /** Patch/route resources already released (idempotent cleanup across auto-close/closed/close()). */
  resourcesReleased: boolean;
  /**
   * R138 D4: idempotent release callback for the literal secrets this generation pinned on the
   * SupplierStore when its managed routes were registered. Kept until the generation's last
   * error/log exit has run (confirm/cleanup/abort/retire/connection close), then released so a
   * rotated or cleared key stays protected for the route lifetime without accumulating forever.
   */
  pinnedSecretsRelease: (() => void) | null;

  // Ephemeral native-session self-cleanup (Layer A). `ephemeral` is decided ONCE at the
  // session.open entry: `config.persist === false` AND no incoming `persistence` handle.
  // A resume (persistence present) is NEVER ephemeral even when the caller passes
  // persist:false, and the no-patch direct fallback can be fully persistent — absence
  // of DSH_ORCH_PATCH_FILE is deliberately NOT a deletion criterion.
  ephemeral: boolean;
  /** Native DSH session ID extracted from session.opened persistence; null until then. */
  ephemeralNativeSessionId: string | null;
  /** Effective DSH home captured at open setup (null → cleaner resolves DSH_HOME/~/.dsh). */
  ephemeralDshHome: string | null;
  /** Idempotence latch: cleanup scheduled at most once per generation. */
  ephemeralCleaned: boolean;
}

interface RequestOwner {
  sessionId: string;
  routeToken: string;
  kind: "open" | "configure" | "close" | "interrupt" | "auto-close" | "transient" | "close-retire";
  /** Already settled locally (e.g. failed on session.closed); a late inner terminal must be swallowed. */
  settled?: boolean;
}

/**
 * R138 r2 D2: bookkeeping for driving a real inner SDK `session.close` retry after the first close
 * operation failed with a benign taskkill already-exited error. The host close request stays
 * pending (owner kind "close") until the SDK actually retires the session; the internal retry id is
 * owned as kind "close-retire" and is never forwarded to the host.
 */
interface CloseRetireState {
  readonly record: SessionRecord;
  readonly originalRequestId: string;
  retryRequestId: string | null;
  attempts: number;
  timer: TimerHandle | null;
  /** R138 r3 F1: original host close already answered once (completed/failed); never duplicate it. */
  hostCompleted: boolean;
}

// Bounded backoff for the auto-close send: right after opened/ready the inner SDK may briefly
// still reject session.close with "Unknown session" while it finishes registering the session.
const AUTO_CLOSE_RETRY_DELAYS_MS: readonly number[] = [100, 150, 200, 300, 400];
// R138 r2 D2: bounded retries that drive the real SDK `state.sessions` retire after the first close
// operation failed with an already-exited taskkill race (child exit status may settle one tick
// later). Delays are per next attempt; giving up surfaces an explicit failure, never fake success.
const SDK_CLOSE_RETIRE_RETRY_DELAYS_MS: readonly number[] = [0, 15, 30, 60, 120, 250];

const AUTO_ACCEPT_KEY = "auto_accept";

// Windows `dsh.cmd --profile acp` cold-start handshake (initialize + catalog /
// session.open) can exceed 10s under load; give it a full 60s buffer.
export const MANAGED_DSH_STARTUP_TIMEOUT_MS = 60_000;

// DSH-04: the real SDK runs TWO serial initialize phases per first open — the base-connect
// capability probe (`runAcpProvider.connect` → AcpRuntime.start) and the real session.open
// (`discardWarmProbe()` → second AcpRuntime.start → initialize + session). Each gets its own
// `startupTimeoutMs` (60s) budget. The plugin's open budget must cover both legal phases plus a
// bounded setup allowance (previous-close wait ≤30s, proxy/patch fs activation and bookkeeping)
// instead of stopping an open that the SDK is still entitled to complete.
export const MANAGED_DSH_INITIALIZE_PHASE_COUNT = 2;
export const MANAGED_DSH_OPEN_SETUP_ALLOWANCE_MS = 45_000;
export const MANAGED_DSH_OPEN_SETUP_TIMEOUT_MS =
  MANAGED_DSH_STARTUP_TIMEOUT_MS * MANAGED_DSH_INITIALIZE_PHASE_COUNT + MANAGED_DSH_OPEN_SETUP_ALLOWANCE_MS;

// Bounded wait for a previous generation's close confirmation before a same-id reopen dispatches.
// Kept well below the open end-to-end budget so a stuck previous generation fails the reopen
// honestly instead of hanging it. Tests may inject a tiny value via closeWaiterTimeoutMs.
export const CLOSE_WAITER_TIMEOUT_MS = 30_000;

// Grace window for the initial base connect. Kept far below Paseo's 30s IPC hard
// timeout (REQUEST_TIMEOUT_MS) so `connect` always answers before the daemon gives up.
export const MANAGED_DSH_CONNECT_GRACE_MS = 18_000;

// Capabilities advertised when the base connect is still pending (deferred handshake).
// `session.persistence` is required so the SDK negotiates it through to `session.opened`
// and enables `canReopen`; the launcher bridges the SDK's `session/load` to DSH's
// `session/resume` and injects `loadSession=true` into the capability probe response.
export const DEFAULT_DEFERRED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "session.configure",
  "permission",
  "prompt.image",
  "session.list",
  "session.persistence",
  "session.launch_wrap",
  "request.cancel",
  // B-DSH-1 (#13453): the wrapper itself emits structured plugin timeline notices for
  // mid-stream supplier switches and auto-resume; the host merges assistant chunks across
  // plugin items, so a notice never cuts a streaming reply.
  "timeline.plugin",
] as const;
const DEFAULT_DEFERRED_CAPABILITIES_SET = new Set<string>(DEFAULT_DEFERRED_CAPABILITIES);

const AUTO_ACCEPT_CONTROL: ProviderOptionControl = {
  type: "toggle",
  key: AUTO_ACCEPT_KEY,
  label: "Auto accept",
  description: "Approve tool requests without asking.",
  defaultValue: false,
};

/** The `["supplier","model"]` tuple the managed overlay opens with (same resolution as the `acp` row default). */
function effectiveManagedModelId(document: SupplierRegistryDocument, selected: string | undefined): string | null {
  const match = resolveEffectiveManagedModel(document, selected);
  return match ? JSON.stringify([match.supplier.id, match.model.id]) : null;
}

function supplierFromModelId(modelId: unknown): string {
  if (typeof modelId !== "string" || !modelId.trim()) return "";
  return parseDshModelEntry({ id: modelId }).supplier;
}

/**
 * Supplier identity carried by an EXPLICIT `["supplier","model"]` JSON tuple model id, or `null`
 * for plain model ids / non-array JSON. Unlike `supplierFromModelId`, this never falls back to
 * `parseDshModelEntry`'s "default" bucket: hot-add guards must only key off a real declared
 * supplier, otherwise a plain id would be misrejected as an unregistered supplier "default".
 */
function explicitSupplierFromModelId(modelId: unknown): string | null {
  if (typeof modelId !== "string" || !modelId.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(modelId);
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === "string" && parsed[0].trim()) {
      return parsed[0].trim();
    }
  } catch {
    // Plain model ids are expected and carry no explicit supplier.
  }
  return null;
}

function nonEmptyEnvValue(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Windows env is case-insensitive: a mixed-case key variant (`Dsh_Orch_Allow_Probe_Image`)
 * is the SAME variable to a Windows child process. Presence checks and deletions of
 * plugin-contract env keys must therefore cover every casing on win32; POSIX env keys are
 * case-sensitive and keep exact semantics.
 */
function hasEnvKeyCaseInsensitive(env: Readonly<Record<string, string>>, key: string): boolean {
  if (process.platform !== "win32") return env[key] !== undefined;
  const lower = key.toLowerCase();
  return Object.keys(env).some((k) => k.toLowerCase() === lower);
}

function deleteEnvKeyCaseInsensitive(env: Record<string, string>, key: string): void {
  if (process.platform !== "win32") {
    delete env[key];
    return;
  }
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) delete env[k];
  }
}

function stripKey(
  record: Readonly<Record<string, unknown>> | undefined,
  keyToStrip: string,
): Record<string, unknown> | undefined {
  if (!record || !Object.hasOwn(record, keyToStrip)) {
    return record ? { ...record } : undefined;
  }
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === keyToStrip) continue;
    next[key] = value;
  }
  return next;
}

function stripOptionalRecordKey<T extends Readonly<Record<string, unknown>>>(
  record: T | undefined,
  keyToStrip: string,
): T | undefined {
  if (!record) return undefined;
  const stripped = stripKey(record, keyToStrip);
  if (!stripped || Object.keys(stripped).length === 0) return undefined;
  return stripped as T;
}

/**
 * v0.7.3 optional cleanup (PR #13199 shape): the host may send a providerOptions patch whose
 * remaining keys (after auto_accept is stripped) are ALL null cleanup markers. Forwarding those
 * nulls to the inner ACP only produces noise logs; drop them so a pure auto_accept toggle settles
 * locally. A mixed patch (any non-null value) passes through untouched.
 */
function stripAllNullCleanupValues(
  record: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!record) return undefined;
  const values = Object.values(record);
  if (values.length === 0) return undefined;
  return values.every((value) => value === null) ? undefined : record;
}

function extractAutoAcceptValue(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  settings: Readonly<Record<string, unknown>> | undefined,
): boolean | undefined {
  if (providerOptions && Object.hasOwn(providerOptions, AUTO_ACCEPT_KEY)) {
    return providerOptions[AUTO_ACCEPT_KEY] === true;
  }
  if (settings && Object.hasOwn(settings, AUTO_ACCEPT_KEY)) {
    return settings[AUTO_ACCEPT_KEY] === true;
  }
  return undefined;
}

function sanitizeModelMetadata(
  modelId: string,
  metadata: ProviderCatalog["models"][number]["metadata"],
): ProviderCatalog["models"][number]["metadata"] {
  if (metadata && typeof metadata.group === "string" && metadata.group.trim()) {
    return metadata;
  }
  try {
    const parsed: unknown = JSON.parse(modelId);
    if (
      Array.isArray(parsed) &&
      parsed.length >= 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].trim()
    ) {
      return { ...(metadata ?? {}), group: parsed[0].trim() };
    }
  } catch {
    // Keep metadata unchanged when modelId is not a JSON tuple.
  }
  return metadata;
}

function sanitizeProviderModel(
  model: ProviderCatalog["models"][number],
): ProviderCatalog["models"][number] {
  const { thinkingOptions, defaultThinkingOptionId, metadata, ...rest } = model;
  const nextThinkingOptions = thinkingOptions?.filter((opt) => opt.id.length > 0);
  const nextDefaultThinking =
    typeof defaultThinkingOptionId === "string" && defaultThinkingOptionId.length > 0
      ? defaultThinkingOptionId
      : undefined;
  const nextMetadata = sanitizeModelMetadata(model.id, metadata);
  return {
    ...rest,
    ...(nextThinkingOptions !== undefined ? { thinkingOptions: nextThinkingOptions } : {}),
    ...(nextDefaultThinking !== undefined ? { defaultThinkingOptionId: nextDefaultThinking } : {}),
    ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
  };
}

export function sanitizeProviderCatalog(catalog: ProviderCatalog): ProviderCatalog {
  const { models, thinkingOptions, defaultThinkingOption, ...rest } = catalog;
  const nextThinkingOptions = thinkingOptions?.filter((opt) => opt.id.length > 0);
  const nextDefaultThinking =
    typeof defaultThinkingOption === "string" && defaultThinkingOption.length > 0
      ? defaultThinkingOption
      : undefined;
  return {
    ...rest,
    models: models.map(sanitizeProviderModel),
    ...(nextThinkingOptions !== undefined ? { thinkingOptions: nextThinkingOptions } : {}),
    ...(nextDefaultThinking !== undefined ? { defaultThinkingOption: nextDefaultThinking } : {}),
  };
}

/**
 * dsh >= 0.3.0 managed overlays insert provider rows next to the user's own `llm-pi-ai` routes
 * instead of replacing the adapter dictionary, so dsh's session model option can also list the
 * user's routes (and built-in ones such as `deepseek-official`). The managed session picker stays
 * limited to enabled managed suppliers — the same set the overlay registers with the proxy — while
 * the currently selected model is always kept so the state never loses its selection.
 */
export function restrictToManagedSuppliers(
  config: ProviderConfigState,
  supplierStore: Pick<SupplierStore, "hasActiveManagedSuppliers" | "activeSupplierIds"> | undefined,
): ProviderConfigState {
  if (!supplierStore?.hasActiveManagedSuppliers()) return config;
  const active = supplierStore.activeSupplierIds();
  const models = config.models.filter((model) => {
    if (model.id === config.model) return true;
    const supplier = explicitSupplierFromModelId(model.id);
    return supplier !== null && active.has(supplier);
  });
  return models.length === config.models.length ? config : { ...config, models };
}

export function sanitizeConfigState(config: ProviderConfigState): ProviderConfigState {
  const { models, thinkingOptions, thinkingOption, ...rest } = config;
  const nextThinkingOption =
    typeof thinkingOption === "string" && thinkingOption.length > 0 ? thinkingOption : undefined;
  return {
    ...rest,
    models: models.map(sanitizeProviderModel),
    thinkingOptions: thinkingOptions.filter((opt) => opt.id.length > 0),
    ...(nextThinkingOption !== undefined ? { thinkingOption: nextThinkingOption } : {}),
  };
}

function enrichConfigState(config: ProviderConfigState, autoAccept: boolean): ProviderConfigState {
  const sanitized = sanitizeConfigState(config);
  const existingControls = sanitized.controls ?? [];
  const hasAutoAcceptControl = existingControls.some((ctrl) => ctrl.key === AUTO_ACCEPT_KEY);
  const controls: readonly ProviderOptionControl[] = hasAutoAcceptControl
    ? existingControls.map((ctrl) =>
        ctrl.key === AUTO_ACCEPT_KEY && ctrl.type === "toggle" ? { ...AUTO_ACCEPT_CONTROL, label: ctrl.label } : ctrl,
      )
    : [...existingControls, AUTO_ACCEPT_CONTROL];
  return {
    ...sanitized,
    controls,
    providerOptions: {
      ...(sanitized.providerOptions ?? {}),
      [AUTO_ACCEPT_KEY]: autoAccept,
    },
  };
}

function buildDiagnosticPayload(failure: SessionUpstreamFailure): string {
  return JSON.stringify({
    httpStatus: failure.httpStatus,
    rawCode: failure.rawCode,
    rawType: failure.rawType,
    retryAfterMs: failure.retryAfterMs,
    requestId: failure.requestId,
    supplier: failure.supplier,
    fromStream: failure.fromStream,
  });
}

function buildStructuredProviderError(
  failure: SessionUpstreamFailure,
  fallbackText?: string | null,
): { message: string; code: string; diagnostic: string } {
  const canonicalCode = canonicalCodeForFailureKind(failure.failureKind);
  const tag = formatHttpFailureTag(failure);
  const baseMessage = fallbackText?.trim() || failure.rawMessage || `HTTP ${failure.httpStatus}`;
  const enrichedMessage = baseMessage.startsWith("[HTTP ") ? baseMessage : `${tag} ${baseMessage}`;
  return {
    message: enrichedMessage,
    code: canonicalCode,
    diagnostic: buildDiagnosticPayload(failure),
  };
}

function defaultEnvSnapshot(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }
  return env;
}

/**
 * Official Paseo ACP provider wrapper (`dsh-managed`) that:
 * 1. Launches `dsh --profile acp --patch <perSessionOverlay>` via generated launcher, routing HTTP traffic through `LocalUpstreamProxy` without mutating user config or CC Switch files.
 * 2. Translates `auto_accept` in wrapper code (since `dsh-acp` has no native modes or `auto_accept` config option).
 * 3. Serves as the sole authoritative error boundary: emits deterministic `turnId` (via `runAcpProvider`), canonical `ProviderError.code` + persistent `[HTTP ... retryAfter=Ns]` tags, and converts unrecovered disguised failures into `session.turn (failed)`.
 */
export function createManagedDshProvider(options: ManagedDshProviderOptions): ProviderRegistration {
  const resolvedPatchDir = options.patchDir ?? defaultPatchDir();
  const useManagedLauncherFile = !options.launcherPath;
  const launcherPath = options.launcherPath ?? join(resolvedPatchDir, "dsh-launcher.mjs");
  const activePatchFiles = options.activePatchFiles ?? new Set<string>();
  const createBase = options.createBaseProvider ?? runAcpProvider;
  const connectGraceMs =
    typeof options.connectGraceMs === "number" && Number.isFinite(options.connectGraceMs) && options.connectGraceMs > 0
      ? options.connectGraceMs
      : MANAGED_DSH_CONNECT_GRACE_MS;
  const startupTimeoutMs =
    typeof options.startupTimeoutMs === "number" && Number.isFinite(options.startupTimeoutMs) && options.startupTimeoutMs > 0
      ? options.startupTimeoutMs
      : MANAGED_DSH_STARTUP_TIMEOUT_MS;
  const closeWaiterTimeoutMs =
    typeof options.closeWaiterTimeoutMs === "number" && Number.isFinite(options.closeWaiterTimeoutMs) && options.closeWaiterTimeoutMs > 0
      ? options.closeWaiterTimeoutMs
      : CLOSE_WAITER_TIMEOUT_MS;
  // DSH-04: default open budget covers SDK's two serial initialize phases (base probe + real
  // session.open, each bounded by startupTimeoutMs) plus bounded setup (close-wait/proxy/patch).
  // An injected startupTimeoutMs scales both phases coherently; an explicit openSetupTimeoutMs
  // still wins for timing tests. Never use this initiator budget to shorten shared base connect.
  const openSetupTimeoutMs =
    typeof options.openSetupTimeoutMs === "number" && Number.isFinite(options.openSetupTimeoutMs) && options.openSetupTimeoutMs > 0
      ? options.openSetupTimeoutMs
      : startupTimeoutMs * MANAGED_DSH_INITIALIZE_PHASE_COUNT + MANAGED_DSH_OPEN_SETUP_ALLOWANCE_MS;
  const startupSummaryThresholdMs =
    typeof options.startupSummaryThresholdMs === "number" &&
    Number.isFinite(options.startupSummaryThresholdMs) &&
    options.startupSummaryThresholdMs > 0
      ? options.startupSummaryThresholdMs
      : DSH_SLOW_STARTUP_THRESHOLD_MS;
  // R96-B: background prewarm failures are throttled across connections of this provider instance
  // (first + every 10th consecutive failure); any successful base connect resets the streak.
  // Interactive (first-open) connect failures keep their existing always-logged behavior.
  const prewarmFailureLogThrottle = createFailureThrottle();

  const dshAcpTransformer: AcpTransformer = {
    discover(catalog) {
      return sanitizeProviderCatalog(catalog);
    },
    config(state) {
      return restrictToManagedSuppliers(sanitizeConfigState(state), options.supplierStore);
    },
    async configure(change, context) {
      if (change.target === "thinking") {
        // Resolve the session's current managed model once for any thinking change.
        let currentModel: string | null = null;
        let nonThinkingManaged = false;
        if (options.supplierStore?.hasActiveManagedSuppliers()) {
          try {
            const current = (await context.config.read()).model;
            currentModel = typeof current === "string" ? current : null;
            nonThinkingManaged = currentModel !== null && options.supplierStore.isNonThinkingManagedModel(currentModel);
          } catch {
            currentModel = null;
            nonThinkingManaged = false;
          }
        }
        // dsh 0.3.0 exposes no `thought_level` for non-thinking managed models
        // (`reasoningEfforts: false`). A thinking reset — legacy "off"/""/null or any stale
        // value — is a local no-op: never forward it to the inner connection's context.apply.
        if (nonThinkingManaged) {
          return "handled";
        }
        if (change.value === null || change.value === "") {
          // Thinking managed models resolve the empty "provider default" to the catalog's
          // advertised default (highest declared level); non-managed sessions keep "".
          const managedDefault = currentModel !== null && options.supplierStore
            ? options.supplierStore.defaultThinkingOptionFor(currentModel)
            : null;
          await context.apply({ target: "thinking", value: managedDefault ?? "" });
          return "handled";
        }
        if (typeof change.value === "string" && currentModel !== null && options.supplierStore?.hasActiveManagedSuppliers()) {
          // R41: undeclared "off" on always-on thinking models (e.g. glm-5.4) maps to the lowest
          // declared active level; other undeclared levels fall back to the highest declared level.
          const resolved = options.supplierStore.resolveThinkingOptionFor(currentModel, change.value);
          if (resolved !== null && resolved !== change.value) {
            await context.apply({ target: "thinking", value: resolved });
            return "handled";
          }
        }
        // Declared levels (including "off" on models that allow it) pass through unchanged.
      }
      if (change.target === "setting") {
        // v0.7.2 whitelist gate: the SDK passes `change.id` VERBATIM as the ACP configId to
        // setSessionConfigOption (acp-internal/connection.js configIdFor → applyNativeConfigChange),
        // so an undeclared or malformed key (e.g. `auto_accept"`) reaches dsh-acp and fails with
        // `-32602 Invalid params`. auto_accept is plugin-managed (translated by the wrapper's
        // session.configure path, never an ACP setting); block it and every quote/whitespace/
        // control-character variant, plus any key the session has not declared in its
        // configOptions (context.config.read() returns exactly the declared id→value map).
        // Legitimate declared dsh-acp boolean/select settings still pass through untouched.
        const rawId = change.id;
        const normalizedId = rawId.replace(/[\s"']/g, "");
        const malformed = /[\s"'\\\u0000-\u001F\u007F-\u009F]/.test(rawId);
        const warnIgnored = (reason: string) => {
          // Sanitized for logs: flatten control/whitespace AND strip quote characters so a
          // malformed key can never break out of the quoted log field.
          const safeKey = sanitizePromptConfigText(rawId).replace(/["']/g, "").slice(0, 64);
          console.warn(
            `[dsh-orchestrator] dsh-managed ignored an invalid session setting change (${reason}); key=${safeKey} was not forwarded to dsh-acp.`,
          );
        };
        if (normalizedId === AUTO_ACCEPT_KEY) {
          warnIgnored("plugin-managed auto_accept key");
          return "handled";
        }
        if (malformed || rawId.length === 0) {
          warnIgnored("malformed setting key");
          return "handled";
        }
        let declaredKeys: Readonly<Record<string, unknown>>;
        try {
          declaredKeys = await context.config.read();
        } catch {
          warnIgnored("declared config options unreadable");
          return "handled";
        }
        if (!Object.hasOwn(declaredKeys, rawId)) {
          warnIgnored("undeclared setting key");
          return "handled";
        }
        return "pass";
      }
      return "pass";
    },
  };

  const baseProvider = createBase({
    id: MANAGED_DSH_PROVIDER_ID,
    label: "DeepSeek Harness (Managed)",
    description:
      "Managed DeepSeek Harness over ACP with per-session HTTP telemetry and deterministic turn IDs (dsh-orchestrator)",
    command: ["dsh", "--profile", "acp"],
    acpOptions: {
      perModelThinkingOptions: true,
      startupTimeoutMs,
    },
    transformers: [dshAcpTransformer],
  });

  return {
    id: MANAGED_DSH_PROVIDER_ID,
    label: baseProvider.label,
    description: baseProvider.description,
    command: ["dsh", "--profile", "acp"],
    // 0.20.3 contract: the snapshot flag lets `agent.open.before` hooks wrap this provider's
    // sessions. The SDK's command-based ACP runtime offers `session.launch_wrap` and spawns
    // `[...wrap, command, ...args]` around the launcher-wrapped launch (node dsh-launcher.mjs
    // dsh --profile acp), so a host wrap composes with the plugin's own launcher. Both the
    // deferred capability set and the immediate inner negotiation carry session.launch_wrap
    // whenever the host offers it; the daemon's requireLaunchWrap check then passes.
    launchWrap: true,
    // Align with newer Paseo: discover on demand instead of a 30-minute background
    // poll that would fan out across every workspace.
    catalogRefresh: "on_demand",
    async getCatalogCacheKey(catalogOptions) {
      if (options.supplierStore) {
        await options.supplierStore.ensureLoaded();
      }
      const storeSignature = options.supplierStore?.catalogSignature();
      if (storeSignature && options.supplierStore?.hasActiveManagedSuppliers()) {
        return createHash("sha256")
          .update(JSON.stringify(["dsh-managed:store/1", storeSignature]))
          .digest("hex");
      }
      return baseProvider.getCatalogCacheKey
        ? await baseProvider.getCatalogCacheKey(catalogOptions)
        : buildManagedDshCatalogCacheKey(catalogOptions);
    },
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "dsh CLI not found on PATH." };
      }
      try {
        // G2-1 (dispatch 51-B): tree-killing version probe so a hung dsh grandchild cannot orphan.
        const { stdout } = await execVersionWithTreeKill(launch.command, ["--version"], {
          env: launch.env,
          timeout: 5_000,
          maxBuffer: 8192,
        });
        const assessment = assessDshVersion(stdout);
        return assessment.ok ? { available: true } : { available: false, diagnostic: assessment.diagnostic };
      } catch (err) {
        return {
          available: false,
          // 240-DO-r116-r2 O-01: status diagnostics are display text too (command path/email/credentials).
          diagnostic: sanitizeDisplayText(err instanceof Error ? err.message : String(err)),
        };
      }
    },
    // 0.22.0 installation surface (dispatch 44-Y / B1-2): inspect probes the same
    // daemon-resolved launch a session uses; checkForUpdates compares npm dist-tags and
    // degrades to `unknown` on any failure. `update` is deliberately NOT implemented —
    // hosts have different install layouts and upgrading would interrupt running DSH
    // sessions (including the orchestrator's own); the URLs point at the public npm page.
    installation: {
      installUrl: DSH_NPM_PACKAGE_URL,
      updateUrl: DSH_NPM_PACKAGE_URL,
      inspect: (context) => inspectDshInstallation(context),
      checkForUpdates: (context) => checkDshUpdates(context),
    },
    async connect(request: ProviderConnectRequest): Promise<ProviderConnection> {
      if (request.versions && !request.versions.includes(1)) {
        throw new Error("Managed DSH provider requires protocol version 1");
      }
      if (options.supplierStore) {
        await options.supplierStore.ensureLoaded();
      }
      // Connect-level prompt.image convergence (DISPATCH 修复 2): the deferred static set must
      // only advertise prompt.image when some enabled managed model actually accepts images.
      const managedActiveAtConnect = Boolean(options.supplierStore?.hasActiveManagedSuppliers());
      const managedImageCapable =
        managedActiveAtConnect && options.supplierStore
          ? hasAnyImageCapableManagedModel(options.supplierStore.getDocument())
          : false;
      if (useManagedLauncherFile) {
        await ensureLauncherFile(launcherPath);
      }
      const baseCmd = request.launch?.command ?? "dsh";
      const baseArgs = request.launch?.args ?? ["--profile", "acp"];
      const baseEnv = request.launch?.env ?? defaultEnvSnapshot();
      const isElectronHost = Boolean(process.versions.electron);
      const wrappedEnv: Record<string, string> = { ...baseEnv };
      if (isElectronHost) {
        if (!hasEnvKeyCaseInsensitive(wrappedEnv, "ELECTRON_RUN_AS_NODE")) {
          wrappedEnv.DSH_ORCH_STRIP_ELECTRON_ENV = "1";
        }
        deleteEnvKeyCaseInsensitive(wrappedEnv, "ELECTRON_RUN_AS_NODE");
        wrappedEnv.ELECTRON_RUN_AS_NODE = "1";
      }
      // The capability probe runs WITHOUT --patch and negotiates against the user's default
      // model; only when an enabled managed model supports images may the launcher boost the
      // probe's promptCapabilities.image. Never leak a stale host-provided flag (any casing).
      deleteEnvKeyCaseInsensitive(wrappedEnv, "DSH_ORCH_ALLOW_PROBE_IMAGE");
      if (managedActiveAtConnect && managedImageCapable) {
        wrappedEnv.DSH_ORCH_ALLOW_PROBE_IMAGE = "1";
      }
      // Layer B probe flag: connection-level launches (capability probe / catalog) run
      // `initialize` + `session/new` inside the base provider and never emit session.opened
      // to the host, so the launcher itself must clean their header-only residue on exit.
      // Strip any stale host-provided variant (any casing) before setting the canonical key;
      // a residual EPHEMERAL_SESSION flag must never leak into the connection-level env.
      // This PROBE="1" is a CONNECTION-level default only: every session-level launch
      // explicitly overrides it to "0" in openSetup, because the SDK session-spawn merge
      // ({ ...launch.env, ...config.env }) is override-only — deleting a session-env key
      // cannot undo this connection-level value (TASK-J2 BLOCKER-1).
      deleteEnvKeyCaseInsensitive(wrappedEnv, "DSH_ORCH_EPHEMERAL_PROBE");
      deleteEnvKeyCaseInsensitive(wrappedEnv, "DSH_ORCH_EPHEMERAL_SESSION");
      wrappedEnv.DSH_ORCH_EPHEMERAL_PROBE = "1";
      // R96: the capability-probe launcher reports its PIDs + creation→first-response timing
      // through a tiny per-connection side-channel file. Stale host variants are stripped first.
      const probeStartupTracePath = join(resolvedPatchDir, `.startup-probe-${randomUUID()}.json`);
      deleteEnvKeyCaseInsensitive(wrappedEnv, DSH_STARTUP_TRACE_ENV);
      wrappedEnv[DSH_STARTUP_TRACE_ENV] = probeStartupTracePath;
      const wrappedLaunch: ProviderLaunch = {
        command: process.execPath,
        args: [launcherPath, baseCmd, ...baseArgs],
        env: wrappedEnv,
      };

      const connectStartedAt = Date.now();

      // ---- v0.3.9 single session-record lifecycle (DISPATCH 4.2 / 修正 1、2) ----
      const sessionsById = new Map<string, SessionRecord>();
      const awaitingCloseById = new Map<string, SessionRecord>();
      const requestRegistry = new Map<string, RequestOwner>();
      const promptRegistry = new Map<string, { sessionId: string; routeToken: string }>();
      // R138 r2 D2: internal SDK-retire attempts keyed by their swallowed requestId.
      const closeRetireByRequestId = new Map<string, CloseRetireState>();
      const closeRetireByRecord = new Map<SessionRecord, CloseRetireState>();
      const transientRequests = new Set<string>();
      const generationCounterBySession = new Map<string, number>();
      const pendingCleanups = new Set<Promise<void>>();
      // fix-r4 D2 (C4): generations whose auto-close hit a GENERIC error (retry exhausted / inner
      // request.failed non-Unknown-session). The child's exit is unconfirmed, so Layer A native
      // cleanup must NOT run yet; the record is retired here (out of awaitingCloseById so a same-id
      // reopen is not blocked) and swept by close()'s finishCleanup after the bounded inner-close
      // race. Without this set the deferred Layer A trigger was lost and residue leaked forever.
      const pendingTerminalCleanups = new Set<SessionRecord>();
      // R138 r2 D4: records whose inner runtime terminated could NOT yet be confirmed (open budget
      // timeout with auto-close still pending / generic auto-close retirement). Their pinned
      // secrets must stay retained so a late inner event is still redacted; they are released when
      // the confirming session.closed arrives or, at the latest, when the outer connection closes.
      const pendingSecretReleaseRecords = new Set<SessionRecord>();
      const ephemeralCleaner = createEphemeralDshCleaner();
      const listeners = new Set<(event: ProviderEvent) => void>();
      let closed = false;
      let activeInner: ProviderConnection | null = null;
      let unsubscribeInner: (() => void) | null = null;
      let innerPromise: Promise<ProviderConnection> | null = null;
      let innerClosePromise: Promise<void> | null = null;
      // R96 hardening (R4): metadata for the in-flight single-flight base connect attempt. Any
      // interactive ensureInner() joining a pending prewarm marks the attempt so a shared failure
      // is guaranteed to emit one warning even when the pure-background streak is throttled.
      let innerAttempt: { fromPrewarm: boolean; hasInteractiveWaiter: boolean } | null = null;
      // Only fall back to the full default set when capabilities were not provided at all;
      // an explicit empty array is respected as an empty capability set.
      const deferredCapabilitiesBase = Array.isArray(request.capabilities)
        ? request.capabilities.filter((cap) => DEFAULT_DEFERRED_CAPABILITIES_SET.has(cap))
        : [...DEFAULT_DEFERRED_CAPABILITIES];
      // B-DSH-1: mirrors the deferred fallback semantics — an omitted capability list (legacy
      // host / test) means the full default set, so the wrapper may advertise timeline.plugin.
      const hostOfferedTimelinePlugin =
        !Array.isArray(request.capabilities) || request.capabilities.includes("timeline.plugin");
      // No enabled managed model accepts images: drop prompt.image from the deferred set
      // (also filtered out of the static set forwarded to the inner SDK via ensureInner).
      const deferredCapabilities =
        managedActiveAtConnect && !managedImageCapable
          ? deferredCapabilitiesBase.filter((cap) => cap !== "prompt.image")
          : deferredCapabilitiesBase;
      let advertisedCapabilitiesSet: ReadonlySet<string> | null = null;
      let deferredMode = false;
      // R96 hardening (R3): in deferred mode a prewarmed activeInner may already exist before the
      // first real session.open reaches dispatch. Preserve the pre-B non-blocking send() contract
      // for EVERY open until the first deferred generation actually dispatches, rather than
      // burning a one-shot exemption on an attempt that may fail validation or time out pre-setup.
      let hasDispatchedManagedSession = false;
      let connectionQueueTail: Promise<void> = Promise.resolve();
      let attemptStartedAt = connectStartedAt;
      // R96 observability: filled when the single-flight base (probe) connection settles. The
      // probe launcher's trace file is consumed and removed exactly once at that point.
      let probeLauncherTrace: LauncherStartupTrace | null = null;
      let baseConnectTraceMs: number | null = null;
      // R96 hardening (R1/R2): connection-level pending trace cleanup set. Session and probe trace
      // paths stay here for the connection lifetime so close()/late settle/terminal retries can
      // idempotently unlink a file that a launcher writes after an earlier unlink attempt.
      const startupTracePaths = new Set<string>([probeStartupTracePath]);
      const cleanupAllStartupTraceFiles = (): void => {
        for (const filePath of startupTracePaths) removeStartupTraceFile(filePath);
      };

      // 140-A（DSH-F2）：session 错误文本统一漏斗——供应商密钥 + sk- 形状 + 主目录归一，
      // 覆盖日志、宿主 session 错误（failRequest/failPrompt）、lastError 三条去向；此处不截断，
      // 由各去向自行限长（shortFailureReason oneLine 200 / 日志 sanitizeLogText 200）。
      // R138 D4: the redaction set is the CURRENT store keys unioned with every secret still pinned
      // by the store for live generations and by the proxy's active route tables. Rotation/clear
      // of a supplier therefore cannot strip protection from an already-pinned route before it is
      // truly released; after the last route is gone the retired values disappear from both sets.
      const releaseRecordPinnedSecrets = (record: SessionRecord): void => {
        pendingSecretReleaseRecords.delete(record);
        const release = record.pinnedSecretsRelease;
        if (!release) return;
        record.pinnedSecretsRelease = null;
        try {
          release();
        } catch {
          // Bookkeeping release must never break terminal cleanup.
        }
      };
      const retainRecordPinnedSecrets = (record: SessionRecord, values: readonly string[]): void => {
        if (!options.supplierStore || typeof options.supplierStore.retainPinnedSecrets !== "function") return;
        const secrets = values.filter((value) => typeof value === "string" && value.trim().length > 0);
        if (secrets.length === 0) return;
        releaseRecordPinnedSecrets(record);
        record.pinnedSecretsRelease = options.supplierStore.retainPinnedSecrets(secrets);
      };
      const redactSessionErrorText = (message: string): string => {
        const storeSecrets = options.supplierStore
          ? typeof options.supplierStore.getRedactionSecretsSnapshot === "function"
            ? options.supplierStore.getRedactionSecretsSnapshot()
            : Object.values(options.supplierStore.getSecretsSnapshot())
          : [];
        const proxyPinned = typeof options.proxy.getActivePinnedSecrets === "function" ? options.proxy.getActivePinnedSecrets() : [];
        // 派单 144-A：动态供应商密钥原值精确替换 + 共享模块统一脱敏（路径/凭据/邮箱）；不再保留本地 sk- 正则。
        return preserveDiagnosticCodes(message, redactSecretFromError(message, undefined, [...storeSecrets, ...proxyPinned]));
      };
        // R138 r3: structured ProviderError objects must produce a readable redacted reason, never
        // `[object Object]`, across every legacy errorMessage() log/error call site (incl. auto-close).
        const errorMessage = (err: unknown): string => redactSessionErrorText(providerErrorReasonText(err));

      const closeInnerOnce = (inner: ProviderConnection): Promise<void> => {
        if (!innerClosePromise) {
          innerClosePromise = inner.close().catch(() => undefined);
        }
        return innerClosePromise;
      };

      // 派单 144-A DSH01（audit-142-z1 §3.3）：内层 ProviderEvent 的原始错误不得绕过漏斗。
      // 所有离开包装器的事件在 emitToAll 唯一出口按类型净化 ProviderError：message 与 diagnostic
      // 经 redactSessionErrorText（供应商密钥原值 + 共享全路径/凭据/邮箱），错误码 code 与事件结构原样保留；
      // 只处理错误/诊断字段，用户正文、timeline、cwd/config 等功能/协议字段绝不改写。
      const sanitizeProviderError = (error: ProviderError): ProviderError => {
        const safe: ProviderError = { ...error, message: redactSessionErrorText(error.message ?? "") };
        if (typeof error.diagnostic === "string") safe.diagnostic = redactSessionErrorText(error.diagnostic);
        return safe;
      };
      // 240-DO-r116-r2/r3 R2-F01/R2-F02/R3-01/R3-02/R3-03: bounded descriptor-driven redaction
      // for structured error payloads. Only JSON-safe data is accepted:
      // - strings/bigint are funneled through redactSessionErrorText (supplier secrets + shared
      //   mode=all path/credential/email redaction); finite numbers/booleans/null stay untouched;
      // - accessors (getters/setters) are NEVER invoked: replaced with a fixed placeholder;
      // - functions/symbols/undefined and every non-JSON primitive fail closed to placeholders,
      //   so no callable `toJSON()` can survive into host JSON.stringify;
      // - Map → array of [key,value] pairs, Set → array, Error → plain object (name/message/stack +
      //   safe own fields), Date → ISO string, RegExp → redacted string, custom classes → plain
      //   own-enumerable-data records, all remaining native/unknown objects → "[REDACTED]";
      // - cycles → "[Circular]", depth/node/slot/key/string budgets overflow → "[REDACTED]";
      // - output objects are written with Object.defineProperty only (own JSON "__proto__" keys
      //   remain own data properties and can never pollute the clone prototype);
      // - arrays reserve length slots up front and iterate only actual own index descriptors, so
      //   huge/sparse arrays never scan holes, never expand them, and preserve holes on change.
      const MAX_ERROR_PAYLOAD_DEPTH = 32;
      const MAX_ERROR_PAYLOAD_NODES = 4096;
      const MAX_ERROR_PAYLOAD_STRING_CHARS = 256 * 1024;
      const ERROR_PAYLOAD_OVERFLOW_PLACEHOLDER = "[REDACTED]";
      const ERROR_PAYLOAD_CYCLE_PLACEHOLDER = "[Circular]";
      const NOTICE_STRUCTURAL_STRING_KEYS: ReadonlySet<string> = new Set(["id"]);
      type ErrorPayloadSanitizeResult = { value: unknown; changed: boolean };
      const defineErrorPayloadOwn = (target: object, key: string, value: unknown): void => {
        Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
      };
      const isArrayIndexKey = (key: string): boolean => {
        if (key.length === 0 || key.length > 10) return false;
        if (key.length > 1 && key.charCodeAt(0) === 48) return false;
        const parsed = Number(key);
        return Number.isInteger(parsed) && parsed >= 0 && parsed < 4294967295 && String(parsed) === key;
      };
      const sanitizeErrorPayloadValue = (
        input: unknown,
        options?: { skipStringKeys?: ReadonlySet<string>; maxDepth?: number; maxNodes?: number; maxChars?: number },
      ): ErrorPayloadSanitizeResult => {
        const skipStringKeys = options?.skipStringKeys;
        const maxDepth = options?.maxDepth ?? MAX_ERROR_PAYLOAD_DEPTH;
        const maxNodes = options?.maxNodes ?? MAX_ERROR_PAYLOAD_NODES;
        const maxChars = options?.maxChars ?? MAX_ERROR_PAYLOAD_STRING_CHARS;
        const seenAncestors = new WeakSet<object>();
        const budgetState = { nodes: 0, chars: 0 };
        const overflowResult = (): ErrorPayloadSanitizeResult => ({ value: ERROR_PAYLOAD_OVERFLOW_PLACEHOLDER, changed: true });
        const cycleResult = (): ErrorPayloadSanitizeResult => ({ value: ERROR_PAYLOAD_CYCLE_PLACEHOLDER, changed: true });
        const sanitizeStringLeaf = (raw: string): ErrorPayloadSanitizeResult => {
          if (budgetState.chars + raw.length > maxChars) return overflowResult();
          budgetState.chars += raw.length;
          const clean = redactSessionErrorText(raw);
          return { value: clean, changed: clean !== raw };
        };
        const reserveSlots = (count: number): boolean => {
          if (!Number.isInteger(count) || count < 0 || budgetState.nodes + count > maxNodes) return false;
          budgetState.nodes += count;
          return true;
        };
        const consumeNode = (): boolean => {
          if (budgetState.nodes >= maxNodes) return false;
          budgetState.nodes += 1;
          return true;
        };
        const readInheritedDescriptor = (target: object, key: string): { found: boolean; accessor: boolean; value?: unknown } => {
          let current: object | null = target;
          let hops = 0;
          while (current && hops < 32) {
            const descriptor = Object.getOwnPropertyDescriptor(current, key);
            if (descriptor) {
              if ("value" in descriptor) return { found: true, accessor: false, value: descriptor.value };
              return { found: true, accessor: true };
            }
            current = Object.getPrototypeOf(current);
            hops += 1;
          }
          return { found: false, accessor: false };
        };
        let walk: (value: unknown, depth: number, skipKeys?: ReadonlySet<string>) => ErrorPayloadSanitizeResult;
        const walkArrayValue = (arrayValue: unknown[], depth: number): ErrorPayloadSanitizeResult => {
          const lengthDescriptor = Object.getOwnPropertyDescriptor(arrayValue, "length");
          if (!lengthDescriptor || !("value" in lengthDescriptor) || typeof lengthDescriptor.value !== "number") return overflowResult();
          const length = lengthDescriptor.value;
          if (!Number.isInteger(length) || length < 0 || length > maxNodes || !reserveSlots(length)) return overflowResult();
          const descriptors = Object.getOwnPropertyDescriptors(arrayValue);
          const cleanArray = new Array<unknown>(length);
          for (const key of Object.keys(descriptors)) {
            if (key === "length") continue;
            if (!isArrayIndexKey(key)) continue; // non-index own members (e.g. toJSON) are never copied
            const descriptor = descriptors[key];
            if (!descriptor || descriptor.enumerable !== true) continue;
            const index = Number(key);
            if (index >= length) continue;
            let child: ErrorPayloadSanitizeResult;
            if (!("value" in descriptor)) child = overflowResult();
            else child = walk(descriptor.value, depth + 1);
            Object.defineProperty(cleanArray, key, { value: child.value, writable: true, enumerable: true, configurable: true });
          }
          // 240-DO-r116-r4 R4-REG-01: ALWAYS return a freshly constructed plain array. Hidden
          // non-enumerable own numeric indices (data or accessor) are never copied and never
          // invoke getters; they become holes, so the original array can never reach the host
          // where JSON.stringify would re-read hidden slots.
          return { value: cleanArray, changed: true };
        };
        const walkRecordValue = (objectValue: object, depth: number, skipKeys?: ReadonlySet<string>): ErrorPayloadSanitizeResult => {
          const descriptors = Object.getOwnPropertyDescriptors(objectValue);
          const enumerableKeys: string[] = [];
          for (const key of Object.keys(descriptors)) {
            if (descriptors[key]?.enumerable === true) enumerableKeys.push(key);
          }
          if (!reserveSlots(enumerableKeys.length)) return overflowResult();
          const cleanObject: Record<string, unknown> = {};
          for (const key of enumerableKeys) {
            const descriptor = descriptors[key]!;
            let child: ErrorPayloadSanitizeResult;
            if (!("value" in descriptor)) {
              child = overflowResult();
            } else {
              const rawChild = descriptor.value;
              if (skipKeys?.has(key) && typeof rawChild === "string") {
                if (budgetState.chars + rawChild.length > maxChars) return overflowResult();
                budgetState.chars += rawChild.length;
                defineErrorPayloadOwn(cleanObject, key, rawChild);
                continue;
              }
              child = walk(rawChild, depth + 1);
            }
            defineErrorPayloadOwn(cleanObject, key, child.value);
          }
          // 240-DO-r116-r4: ALWAYS return a freshly constructed plain object. Non-enumerable own
          // members, symbol keys and prototype methods never survive; no original reference
          // escapes to the host and no accessor is invoked.
          return { value: cleanObject, changed: true };
        };
        const walkErrorValue = (errorObject: object, depth: number): ErrorPayloadSanitizeResult => {
          const cleanObject: Record<string, unknown> = {};
          for (const field of ["name", "message", "stack"] as const) {
            const read = readInheritedDescriptor(errorObject, field);
            if (!read.found) continue;
            if (!reserveSlots(1)) return overflowResult();
            const child = read.accessor ? overflowResult() : walk(read.value, depth + 1);
            defineErrorPayloadOwn(cleanObject, field, child.value);
          }
          const descriptors = Object.getOwnPropertyDescriptors(errorObject);
          const extraKeys = Object.keys(descriptors).filter((key) => key !== "name" && key !== "message" && key !== "stack");
          if (!reserveSlots(extraKeys.length)) return overflowResult();
          for (const key of extraKeys) {
            const descriptor = descriptors[key]!;
            let child: ErrorPayloadSanitizeResult;
            if (!("value" in descriptor)) child = overflowResult();
            else child = walk(descriptor.value, depth + 1);
            defineErrorPayloadOwn(cleanObject, key, child.value);
          }
          return { value: cleanObject, changed: true };
        };
        const walkMapValue = (mapValue: unknown, depth: number): ErrorPayloadSanitizeResult => {
          const sizeGetter = Object.getOwnPropertyDescriptor(Map.prototype, "size")?.get;
          let size: number;
          try {
            if (!sizeGetter) return overflowResult();
            size = sizeGetter.call(mapValue);
          } catch {
            return overflowResult();
          }
          if (!Number.isInteger(size) || size < 0 || !reserveSlots(size)) return overflowResult();
          const entries: unknown[] = [];
          try {
            const iterator = Map.prototype.entries.call(mapValue as Map<unknown, unknown>);
            for (const pair of iterator) {
              const cleanKey = walk(pair[0], depth + 1);
              const cleanValue = walk(pair[1], depth + 1);
              entries.push([cleanKey.value, cleanValue.value]);
            }
          } catch {
            return overflowResult();
          }
          return { value: entries, changed: true };
        };
        const walkSetValue = (setValue: unknown, depth: number): ErrorPayloadSanitizeResult => {
          const sizeGetter = Object.getOwnPropertyDescriptor(Set.prototype, "size")?.get;
          let size: number;
          try {
            if (!sizeGetter) return overflowResult();
            size = sizeGetter.call(setValue);
          } catch {
            return overflowResult();
          }
          if (!Number.isInteger(size) || size < 0 || !reserveSlots(size)) return overflowResult();
          const elements: unknown[] = [];
          try {
            const iterator = Set.prototype.values.call(setValue as Set<unknown>);
            for (const rawElement of iterator) {
              elements.push(walk(rawElement, depth + 1).value);
            }
          } catch {
            return overflowResult();
          }
          return { value: elements, changed: true };
        };
        const walkDateValue = (dateValue: unknown): ErrorPayloadSanitizeResult => {
          let iso: string;
          try {
            const time = Date.prototype.getTime.call(dateValue);
            if (!Number.isFinite(time)) return { value: null, changed: true };
            iso = Date.prototype.toISOString.call(dateValue);
          } catch {
            return overflowResult();
          }
          const clean = sanitizeStringLeaf(iso);
          return { value: clean.value, changed: true };
        };
        const walkRegExpValue = (regexValue: unknown): ErrorPayloadSanitizeResult => {
          let rendered: string;
          try {
            const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")?.get;
            const flagsGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")?.get;
            if (!sourceGetter || !flagsGetter) return overflowResult();
            rendered = `/${String(sourceGetter.call(regexValue))}/${String(flagsGetter.call(regexValue))}`;
          } catch {
            return overflowResult();
          }
          const clean = sanitizeStringLeaf(rendered);
          return { value: clean.value, changed: true };
        };
        // R4/O-01: classify custom class instances via the prototype chain and the constructor's
        // native-code marker only. Never read Symbol.toStringTag (which would invoke a user getter)
        // and never use legacy tag-string conversion. A proxy prototype or non-data constructor
        // fails closed as an unknown object.
        const isCustomClassPrototype = (proto: object): boolean => {
          if (utilTypes.isProxy(proto)) return false;
          let ctorDescriptor: PropertyDescriptor | undefined;
          try {
            ctorDescriptor = Object.getOwnPropertyDescriptor(proto, "constructor");
          } catch {
            return false;
          }
          if (!ctorDescriptor || !("value" in ctorDescriptor) || typeof ctorDescriptor.value !== "function") return false;
          if (utilTypes.isProxy(ctorDescriptor.value)) return false;
          let source: string;
          try {
            source = Function.prototype.toString.call(ctorDescriptor.value);
          } catch {
            return false;
          }
          return !/\{\s*\[native code\]\s*\}/.test(source);
        };
        walk = (value: unknown, depth: number, skipKeys?: ReadonlySet<string>): ErrorPayloadSanitizeResult => {
          // 240-DO-r116-r4 R4-REG-02: reject every Proxy at the very entry before any trap can run.
          // Proxies have unstable [[Get]]/descriptor behavior and are never cloned or passed through.
          if (utilTypes.isProxy(value)) return overflowResult();
          if (typeof value === "string") {
            return sanitizeStringLeaf(value);
          }
          if (value === null || typeof value === "boolean") return { value, changed: false };
          if (typeof value === "number") return Number.isFinite(value) ? { value, changed: false } : { value: null, changed: true };
          if (typeof value === "bigint") {
            const decimal = value.toString();
            if (budgetState.chars + decimal.length > maxChars) return overflowResult();
            budgetState.chars += decimal.length;
            const clean = redactSessionErrorText(decimal);
            return { value: clean, changed: true };
          }
          // Functions (including callable toJSON), symbols, undefined and any other non-JSON
          // primitive fail closed to a fixed placeholder string.
          if (typeof value !== "object") return overflowResult();
          if (depth >= maxDepth) return overflowResult();
          if (seenAncestors.has(value)) return cycleResult();
          if (!consumeNode()) return overflowResult();
          seenAncestors.add(value);
          try {
            if (Array.isArray(value)) return walkArrayValue(value as unknown[], depth);
            // Native brand checks cannot be spoofed by Symbol.toStringTag and never invoke user
            // getters. R4/O-01: dispatch uses ONLY native brands + Object.getPrototypeOf; the legacy
            // tag-string fallback path is removed completely, so tag getters are never consulted.
            if (utilTypes.isMap(value)) return walkMapValue(value, depth);
            if (utilTypes.isSet(value)) return walkSetValue(value, depth);
            if (utilTypes.isNativeError(value)) return walkErrorValue(value, depth);
            if (utilTypes.isDate(value)) return walkDateValue(value);
            if (utilTypes.isRegExp(value)) return walkRegExpValue(value);
            const objectProto = Object.getPrototypeOf(value);
            if (objectProto === null || objectProto === Object.prototype) return walkRecordValue(value, depth, skipKeys);
            if (isCustomClassPrototype(objectProto)) return walkRecordValue(value, depth, skipKeys);
            return overflowResult();
          } catch {
            return overflowResult();
          } finally {
            seenAncestors.delete(value);
          }
        };
        return walk(input, 0, skipStringKeys);
      };
      // Failed tool calls may carry raw stdout/stderr/log text in `detail` as well as in `error`
      // (including accessors or callable members). R3-01/R3-02/R3-03: run the whole failed detail
      // through the same bounded descriptor-driven sanitizer; succeeded/normal timeline items never
      // reach this branch, so normal business content stays verbatim.
      const sanitizeFailedToolCallDetail = (detail: unknown): ErrorPayloadSanitizeResult => {
        if (!detail || typeof detail !== "object" || Array.isArray(detail)) return { value: detail, changed: false };
        return sanitizeErrorPayloadValue(detail);
      };
      const sanitizeProviderEventForHost = (event: ProviderEvent): ProviderEvent => {
        switch (event.type) {
          case "request.failed":
          case "session.runtime_failed":
            return { ...event, error: sanitizeProviderError(event.error) };
          case "session.closed":
            return event.error ? { ...event, error: sanitizeProviderError(event.error) } : event;
          case "session.prompt_result":
            return event.result.type === "failed"
              ? { ...event, result: { ...event.result, error: sanitizeProviderError(event.result.error) } }
              : event;
          case "session.turn":
            return event.error ? { ...event, error: sanitizeProviderError(event.error) } : event;
          case "session.notice": {
            // 240-DO-r116-r2 R2-F01: SDK steer/runtime failures surface as session.notice. Redact
            // every notice string except the structural id (title/description/message/extras),
            // returning a new event/notice copy and never mutating the inner notice object.
            const sanitizedNotice = sanitizeErrorPayloadValue(event.notice, { skipStringKeys: NOTICE_STRUCTURAL_STRING_KEYS });
            return sanitizedNotice.changed ? { ...event, notice: sanitizedNotice.value as never } : event;
          }
          case "timeline.item": {
            // 240-DO-r116 F-02: error-bearing timeline items are an error exit too. Sanitize only
            // error text fields (error/notification message, [System Error] assistant text and
            // failed tool_call error payloads); normal user/assistant/reasoning content is untouched.
            const item = event.item;
            if (item.type === "error") {
              const clean = redactSessionErrorText(item.message);
              return clean === item.message ? event : { ...event, item: { ...item, message: clean } };
            }
            if (item.type === "notification" && item.level === "error") {
              const clean = redactSessionErrorText(item.message);
              return clean === item.message ? event : { ...event, item: { ...item, message: clean } };
            }
            if (item.type === "assistant_message" && item.text.trimStart().startsWith("[System Error]")) {
              const clean = redactSessionErrorText(item.text);
              return clean === item.text ? event : { ...event, item: { ...item, text: clean } };
            }
            if (item.type === "tool_call" && item.status === "failed") {
              // R2-F02: error is an arbitrary JsonValue; recursively redact all nested strings
              // (MCP content[], stderr, stack, details, arrays...) and failed raw-output detail fields.
              const sanitizedError = sanitizeErrorPayloadValue(item.error);
              const sanitizedDetail = sanitizeFailedToolCallDetail(item.detail);
              if (sanitizedError.changed || sanitizedDetail.changed) {
                return {
                  ...event,
                  item: {
                    ...item,
                    ...(sanitizedError.changed ? { error: sanitizedError.value as never } : {}),
                    ...(sanitizedDetail.changed ? { detail: sanitizedDetail.value as never } : {}),
                  },
                };
              }
            }
            return event;
          }
          default:
            return event;
        }
      };
      const emitToAll = (event: ProviderEvent) => {
        const safeEvent = sanitizeProviderEventForHost(event);
        for (const listener of Array.from(listeners)) {
          listener(safeEvent);
        }
      };

      const completeRequest = (requestId: string) => emitToAll({ type: "request.completed", requestId });
      const failRequest = (requestId: string, message: string) =>
        // 140-A（DSH-F2）：宿主 session 错误出口——含绕过 errorMessage 的来源（inner event.error 等）
        // 统一在此收口；140-A 补充：交宿主即显示级，全路径遮罩叠加（幂等）。
        emitToAll({ type: "request.failed", requestId, error: { message: redactAbsolutePaths(redactSessionErrorText(message)) } });
      const failPrompt = (sessionId: string, clientMessageId: string, message: string) =>
        emitToAll({
          type: "session.prompt_result",
          sessionId,
          clientMessageId,
          result: { type: "failed", error: { message: redactAbsolutePaths(redactSessionErrorText(message)) } },
        });

      // ---- B-DSH-1 (#13453): structured, redacted mid-stream session notices ----
      // Emitted ONLY when the connection negotiated timeline.plugin. Data carries sanitized
      // supplier aliases, a reason category and a timestamp — never API keys, tokens, full
      // URLs, prompt text or any other credential material.
      const noticeSupplierLabel = (value: string): string => {
        const clean = sanitizePromptConfigText(value);
        return clean.length > 40 ? `${clean.slice(0, 40)}…` : clean;
      };
      const emitSessionNotice = (record: SessionRecord, notice: DshTimelineNotice): void => {
        if (closed || !advertisedCapabilitiesSet?.has("timeline.plugin")) return;
        emitToAll({
          type: "timeline.item",
          sessionId: record.sessionId,
          timestamp: notice.at,
          item: {
            id: `dsh-notice-${randomUUID()}`,
            type: "plugin",
            pluginId: "dsh-orchestrator",
            kind: DSH_TIMELINE_NOTICE_KIND,
            version: DSH_TIMELINE_NOTICE_VERSION,
            data: notice,
          },
        });
      };

      const clearRecordTimers = (record: SessionRecord) => {
        if (record.fallbackCloseTimer) {
          clearTimeout(record.fallbackCloseTimer);
          record.fallbackCloseTimer = null;
        }
        if (record.openBudgetTimer) {
          clearTimeout(record.openBudgetTimer);
          record.openBudgetTimer = null;
        }
        if (record.autoClose?.retryTimer) {
          clearTimeout(record.autoClose.retryTimer);
          record.autoClose.retryTimer = null;
        }
        for (const timer of record.ownedTimers) clearTimeout(timer);
        record.ownedTimers.clear();
      };

      // ---- structured, redacted, single-line session lifecycle logs (G1-2) ----
      // Never log secrets, tokens, prompt text or full message bodies. Ids/model are collapsed to a
      // single line and length-capped; failure reasons are redacted against the managed store keys
      // plus Bearer/sk- shapes and truncated to a short summary.
      const oneLine = (value: unknown, cap = 160): string => {
        const text = String(value ?? "").replace(/\s+/g, " ").trim();
        return text.length > cap ? `${text.slice(0, cap)}…` : text;
      };
      // 派单 100-C DSH-1：畸形模型元组的可行动中文报错（列出收到串 + 正确格式指引），
      // openSetup 与 session.configure 共用同一判定与文案。
      const malformedModelMessage = (raw: string): string =>
        `模型选择串畸形：收到 ${oneLine(raw, 120)}。托管模型必须为合法 JSON 二元组，格式 ["供应商","模型"]（如 ["tokenplan","qwen4-max"]）；请修正传参或在会话中重新选择模型`;
      const sessionLogFields = (record: SessionRecord): string => {
        const supplier = record.activeSupplier || supplierFromModelId(record.activeModelId);
        return `sessionId=${oneLine(record.sessionId, 80)} supplier=${oneLine(supplier, 60)} model=${oneLine(record.activeModelId, 120)} generation=${record.generation}`;
      };
      const shortFailureReason = (message: string): string => {
        // 140-A（DSH-F2）：补主目录脱敏（先脱敏、后 oneLine 截断），与 errorMessage 共用漏斗。
        return oneLine(redactSessionErrorText(message), 200);
      };
      const logSessionOpenStarted = (record: SessionRecord, model: unknown): void => {
        const supplier = supplierFromModelId(model);
        console.info(
          `[dsh-orchestrator] session open started sessionId=${oneLine(record.sessionId, 80)} supplier=${oneLine(supplier, 60)} model=${oneLine(model, 120)} generation=${record.generation}`,
        );
      };
      // ---- R96 slow-startup stage summary (only when the WHOLE open exceeds the threshold) ----
      // Cheap by construction: openSetup only records performance.now() at existing await boundaries.
      // Formatting, launcher-trace parsing and the single log line happen only on the slow path;
      // the fast path merely schedules unlink of the tiny side-channel file. Every emitted token is
      // either a constant enum, a rounded non-negative integer, or the sanitized sessionId.
      const startupDuration = (from: number | null, to: number | null): string => {
        if (from === null || to === null) return "-";
        const delta = to - from;
        return Number.isFinite(delta) && delta >= 0 ? String(Math.round(delta)) : "-";
      };
      const startupTracePid = (value: number | null | undefined): string =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= LAUNCHER_TRACE_MAX_PID ? String(value) : "-";
      const startupTraceMs = (value: number | null | undefined): string =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= LAUNCHER_TRACE_MAX_MS ? String(Math.round(value)) : "-";
      const emitStartupSummary = (record: SessionRecord, outcome: "ready" | "failed", finishedPerf: number): void => {
        const trace = record.startupTrace;
        if (trace.summaryEmitted) return;
        const totalMs = Math.max(0, finishedPerf - trace.startedPerf);
        if (!(totalMs > startupSummaryThresholdMs)) return;
        trace.summaryEmitted = true;
        const sessionTrace = readLauncherStartupTrace(trace.sessionTracePath);
        const probe = probeLauncherTrace;
        const line = [
          "[dsh-orchestrator] dsh-managed slow startup summary",
          `sessionId=${oneLine(sanitizeLogText(record.sessionId, 80), 80)}`,
          `generation=${record.generation}`,
          `outcome=${outcome}`,
          `totalMs=${Math.round(totalMs)}`,
          `queueMs=${startupDuration(trace.startedPerf, trace.setupEnteredPerf)}`,
          `prevCloseMs=${startupDuration(trace.setupEnteredPerf, trace.prevCloseDonePerf)}`,
          `loadMs=${startupDuration(trace.prevCloseDonePerf, trace.loadDonePerf)}`,
          `probeMs=${startupDuration(trace.loadDonePerf, trace.probeDonePerf)}`,
          // R96-B: probeConnectMs is the probe wait paid by THIS open (0 on a prewarmed hit);
          // probeWarmMs preserves the actual baseProvider.connect() duration (background or cold).
          `probeConnectMs=${startupTraceMs(trace.probeConnectMs)}`,
          `probeWarmMs=${startupTraceMs(baseConnectTraceMs)}`,
          `proxyMs=${startupDuration(trace.probeDonePerf, trace.proxyDonePerf)}`,
          `configMs=${startupDuration(trace.proxyDonePerf, trace.configDonePerf)}`,
          `dispatchMs=${startupDuration(trace.configDonePerf, trace.dispatchDonePerf)}`,
          `openedMs=${startupDuration(trace.dispatchDonePerf, trace.openedPerf)}`,
          `readyMs=${outcome === "ready" ? startupDuration(trace.openedPerf, finishedPerf) : "-"}`,
          `probeLauncherPid=${startupTracePid(probe?.launcherPid)}`,
          `probeChildPid=${startupTracePid(probe?.childPid)}`,
          `probeBootMs=${startupTraceMs(probe?.bootMs)}`,
          `probeSpawnMs=${startupTraceMs(probe?.spawnMs)}`,
          `probeFirstResponseMs=${startupTraceMs(probe?.firstResponseMs)}`,
          `sessionLauncherPid=${startupTracePid(sessionTrace?.launcherPid)}`,
          `sessionChildPid=${startupTracePid(sessionTrace?.childPid)}`,
          `sessionBootMs=${startupTraceMs(sessionTrace?.bootMs)}`,
          `sessionSpawnMs=${startupTraceMs(sessionTrace?.spawnMs)}`,
          `sessionFirstResponseMs=${startupTraceMs(sessionTrace?.firstResponseMs)}`,
        ].join(" ");
        // Defense-in-depth: the composed line is already numeric/enum-only; run it through the
        // shared redaction funnel with a generous cap so it can never be truncated mid-field.
        const safeLine = sanitizeLogText(line, 2048);
        if (outcome === "failed") console.warn(safeLine);
        else console.info(safeLine);
      };
      /**
       * R96 hardening (R1/R2): the single idempotent generation startup finalizer.
       * - Records the terminal outcome once; only ready/failed terminals may emit the slow summary.
       * - Every call (including "cleanup"/aborted/duplicate terminals) retries deletion of the
       *   retained session trace path. The path is NEVER cleared on first unlink, so a launcher
       *   that writes its first packet after timeout settlement is still reclaimed at
       *   confirmGenerationClosed / retireUnconfirmedAutoClose / close().
       */
      const finalizeGenerationStartup = (
        record: SessionRecord,
        outcome: "ready" | "failed" | "aborted" | "cleanup",
        finishedPerf: number = performance.now(),
      ): void => {
        const trace = record.startupTrace;
        if (outcome !== "cleanup" && !trace.terminalFinalized) {
          trace.terminalFinalized = true;
          trace.terminalOutcome = outcome;
          if (outcome === "ready" || outcome === "failed") emitStartupSummary(record, outcome, finishedPerf);
        }
        removeStartupTraceFile(trace.sessionTracePath);
      };
      const terminalStartupOutcome = (record: SessionRecord): "ready" | "failed" | "aborted" =>
        record.openOutcome === "ready" ? "ready" : record.openOutcome === "aborted" ? "aborted" : "failed";
      const logSessionReady = (record: SessionRecord): void => {
        const finishedPerf = performance.now();
        console.info(
          `[dsh-orchestrator] session open ready ${sessionLogFields(record)} elapsedMs=${Date.now() - record.openStartedAt}`,
        );
        finalizeGenerationStartup(record, "ready", finishedPerf);
      };
      const logSessionOpenFailed = (record: SessionRecord, message: string): void => {
        const finishedPerf = performance.now();
        console.warn(
          `[dsh-orchestrator] session open failed ${sessionLogFields(record)} elapsedMs=${Date.now() - record.openStartedAt} reason=${shortFailureReason(message)}`,
        );
        finalizeGenerationStartup(record, "failed", finishedPerf);
      };
      const logSessionClosed = (record: SessionRecord, cause: string): void => {
        const line = `[dsh-orchestrator] session closed ${sessionLogFields(record)} elapsedMs=${Date.now() - record.openStartedAt} cause=${oneLine(cause, 40)}`;
        if (cause === "runtime_failed") console.warn(line);
        else console.info(line);
      };

      const wakeCloseWaiters = (record: SessionRecord, ok: boolean, reason?: string) => {
        const waiters = record.closeWaiters.splice(0);
        for (const waiter of waiters) waiter(ok, reason);
      };

      const recordForToken = (sessionId: string, routeToken: string): SessionRecord | null => {
        const cur = sessionsById.get(sessionId);
        if (cur && cur.routeToken === routeToken) return cur;
        const awaiting = awaitingCloseById.get(sessionId);
        if (awaiting && awaiting.routeToken === routeToken) return awaiting;
        return null;
      };

      const deleteRegistryForToken = (routeToken: string, keepClose: boolean) => {
        for (const [reqId, owner] of requestRegistry) {
          if (owner.routeToken !== routeToken) continue;
          if (owner.settled) continue;
          if (keepClose && (owner.kind === "close" || owner.kind === "close-retire" || owner.kind === "auto-close")) continue;
          requestRegistry.delete(reqId);
        }
        for (const [cmid, owner] of promptRegistry) {
          if (owner.routeToken === routeToken) promptRegistry.delete(cmid);
        }
      };

      /** Release patch/route resources owned by this generation. Fires onProcessFinished once. */
      const releaseRecordResources = (record: SessionRecord, silent: boolean): Promise<void> => {
        if (record.resourcesReleased) return Promise.resolve();
        record.resourcesReleased = true;
        // Ghost-event bookkeeping dies with the generation: a late permission_resolved from a
        // closed/torn-down session must never be matched against a stale auto-approval set.
        record.autoApprovedPermissionIds.clear();
        options.proxy.unregisterSessionRoutes(record.routeToken);
        options.proxy.clearSessionFailures(record.sessionId);
        if (record.reservedPatchKey !== null) {
          activePatchFiles.delete(record.reservedPatchKey);
          record.reservedPatchKey = null;
        }
        const paths = new Set<string>();
        if (record.patchFilePath) paths.add(record.patchFilePath);
        if (record.reservedPatchPath) paths.add(record.reservedPatchPath);
        record.patchFilePath = null;
        record.reservedPatchPath = null;
        const cleanup = (async () => {
          for (const filePath of paths) await cleanupPatchFile(filePath).catch(() => undefined);
        })();
        pendingCleanups.add(cleanup);
        void cleanup.then(
          () => pendingCleanups.delete(cleanup),
          () => pendingCleanups.delete(cleanup),
        );
        if (!silent && record.openDispatched) options.onProcessFinished?.();
        return cleanup;
      };

      const settleParkedCancelRequests = (record: SessionRecord) => {
        const ids = [...record.closeRequestIds, ...record.interruptRequestIds];
        record.closeRequestIds.length = 0;
        record.interruptRequestIds.length = 0;
        for (const requestId of ids) completeRequest(requestId);
      };

      const settlePendingWhileOpeningFailed = (record: SessionRecord) => {
        const parked = record.pendingWhileOpening.splice(0);
        for (const input of parked) {
          if (input.type === "session.configure") {
            failRequest(input.requestId, "会话打开失败，配置请求已取消");
          } else if (input.type === "session.prompt") {
            failPrompt(input.sessionId, input.prompt.clientMessageId, "会话打开失败，提示请求已取消");
          }
          // session.permission has no host-visible terminal; drop it.
        }
      };

      const removeRecordMaps = (record: SessionRecord) => {
        if (sessionsById.get(record.sessionId) === record) sessionsById.delete(record.sessionId);
        if (awaitingCloseById.get(record.sessionId) === record) awaitingCloseById.delete(record.sessionId);
        record.phase = "closed";
        // R96 hardening (R3): reaching any terminal map removal always releases a pending send().
        record.releaseOpenSendGate();
      };

      const settleOutstandingRequests = (record: SessionRecord) => {
        const markSettled = (reqId: string) => {
          const owner = requestRegistry.get(reqId);
          if (owner) owner.settled = true;
        };
        for (const reqId of record.pendingConfigRequests.keys()) {
          failRequest(reqId, "会话已关闭");
          markSettled(reqId);
        }
        record.pendingConfigRequests.clear();
        for (const cmid of record.pendingPromptClientMessageIds) {
          failPrompt(record.sessionId, cmid, "会话已关闭");
          promptRegistry.delete(cmid);
        }
        record.pendingPromptClientMessageIds.clear();
        for (const reqId of record.pendingInterruptRequestIds) {
          failRequest(reqId, "会话已关闭");
          markSettled(reqId);
        }
        record.pendingInterruptRequestIds.clear();
        if (!record.openSettled) {
          failRequest(record.openRequestId, "会话在就绪前已关闭");
          markSettled(record.openRequestId);
          record.openSettled = true;
        }
        settleParkedCancelRequests(record);
        settlePendingWhileOpeningFailed(record);
      };

      /**
       * Layer A: schedule the idempotent native-session cleanup of an ephemeral generation.
       * ONLY called at terminal points after the inner DSH child process has exited
       * (confirmGenerationClosed / cleanupOpenFailure / abortClosedOpen / close()) — never
       * from startAutoClose, where the child may still be running. Best-effort: scheduling
       * failures warn and never throw; the job joins `pendingCleanups` for the bounded
       * close() wait. The cleaner itself dedups concurrent schedules per native ID.
       */
      const scheduleEphemeralSessionCleanup = (record: SessionRecord): void => {
        if (!record.ephemeral || !record.ephemeralNativeSessionId || record.ephemeralCleaned) return;
        record.ephemeralCleaned = true;
        try {
          const job = ephemeralCleaner.schedule(record.ephemeralNativeSessionId, {
            dshHome: record.ephemeralDshHome ?? undefined,
          });
          const cleanup: Promise<void> = job.then(() => undefined);
          pendingCleanups.add(cleanup);
          void cleanup.then(
            () => pendingCleanups.delete(cleanup),
            () => pendingCleanups.delete(cleanup),
          );
        } catch (err) {
          console.warn(
            `[dsh-orchestrator] Failed to schedule ephemeral session cleanup for ${record.sessionId}: ${sanitizeLogText(errorMessage(err))}`,
          );
        }
      };

      /**
       * Settle every outstanding host request of a generation that reached a terminal inner state
       * (session.closed / runtime_failed) and release its resources. Host close requests keep their
       * registry entry until the SDK's request.completed(close) arrives (SDK order: closed→completed).
       */
      const confirmGenerationClosed = (record: SessionRecord, forwardEvent: ProviderEvent | null) => {
        // R96 hardening (R1/R2/R3): terminal startup accounting + trace retry happen for every
        // confirmed close (including opens aborted by session.closed / session.runtime_failed).
        const finishedPerf = performance.now();
        const retireState = closeRetireByRecord.get(record);
        if (retireState) clearCloseRetireTimer(retireState);
        record.releaseOpenSendGate();
        finalizeGenerationStartup(record, terminalStartupOutcome(record), finishedPerf);
        clearRecordTimers(record);
        settleOutstandingRequests(record);
        releaseRecordResources(record, false);
        scheduleEphemeralSessionCleanup(record);
        deleteRegistryForToken(record.routeToken, true);
        removeRecordMaps(record);
        wakeCloseWaiters(record, true);
        const cause =
          forwardEvent?.type === "session.runtime_failed"
            ? "runtime_failed"
            : record.suppressClosedEventOnConfirm
              ? "auto-close"
              : "closed";
        logSessionClosed(record, cause);
        if (forwardEvent) emitToAll(forwardEvent);
        releaseRecordPinnedSecrets(record);
        if (retireState) {
          // R138 r3 F1: an out-of-band session.runtime_failed/session.closed (or the SDK retry's own
          // session.closed) is the terminal confirmation. If the internal retry had not been sent
          // yet (0ms timer window) the timer is now cancelled and no internal request will ever
          // complete; answer the original host close exactly once here. Never emit an extra
          // session.closed: the forwarded terminal above is the only one.
          completeRetireHostCloseOnce(retireState);
          if (retireState.retryRequestId === null) forgetCloseRetireState(retireState);
        }
      };

      // ---- R138 r2 D2: real SDK session retirement after a benign taskkill already-exited race ----
      const sanitizedErrorReason = (rawError: unknown, cap = 500): string =>
        oneLine(sanitizeLogText(redactSessionErrorText(providerErrorReasonText(rawError)), cap), cap);
      const clearCloseRetireTimer = (state: CloseRetireState): void => {
        if (!state.timer) return;
        clearTimeout(state.timer);
        state.timer = null;
      };
      const completeRetireHostCloseOnce = (state: CloseRetireState): void => {
        if (state.hostCompleted) return;
        state.hostCompleted = true;
        const record = state.record;
        const originalRequestId = state.originalRequestId;
        requestRegistry.delete(originalRequestId);
        record.pendingCloseRequestIds.delete(originalRequestId);
        completeRequest(originalRequestId);
      };
      const forgetCloseRetireState = (state: CloseRetireState): void => {
        clearCloseRetireTimer(state);
        if (state.retryRequestId) {
          closeRetireByRequestId.delete(state.retryRequestId);
          requestRegistry.delete(state.retryRequestId);
          state.retryRequestId = null;
        }
        if (closeRetireByRecord.get(state.record) === state) closeRetireByRecord.delete(state.record);
      };
      const failSdkCloseRetire = (state: CloseRetireState, rawError: unknown): void => {
        if (state.hostCompleted) {
          // Confirmed out-of-band while a retry was in flight; a late internal failure is swallowed.
          forgetCloseRetireState(state);
          return;
        }
        forgetCloseRetireState(state);
        const record = state.record;
        const originalRequestId = state.originalRequestId;
        const reason = sanitizedErrorReason(rawError, 500);
        console.warn(`[dsh-orchestrator] Inner session.close failed for session ${record.sessionId}: ${reason}`);
        requestRegistry.delete(originalRequestId);
        record.pendingCloseRequestIds.delete(originalRequestId);
        failRequest(originalRequestId, redactSessionErrorText(providerErrorReasonText(rawError)));
      };
      const scheduleCloseRetireAttempt = (state: CloseRetireState, delayIndex: number): void => {
        clearCloseRetireTimer(state);
        const delayMs = SDK_CLOSE_RETIRE_RETRY_DELAYS_MS[Math.min(delayIndex, SDK_CLOSE_RETIRE_RETRY_DELAYS_MS.length - 1)] ?? 0;
        state.timer = setTimeout(() => {
          state.timer = null;
          if (closed) {
            forgetCloseRetireState(state);
            return;
          }
          if (state.record.phase === "closed" || awaitingCloseById.get(state.record.sessionId) !== state.record) {
            // Out-of-band confirmation already retired this generation; finish the host close
            // request once and never send a stale internal close to a removed SDK session.
            completeRetireHostCloseOnce(state);
            forgetCloseRetireState(state);
            return;
          }
          const inner = activeInner;
          if (!inner) {
            failSdkCloseRetire(state, new Error("inner connection unavailable while retiring the closed session"));
            return;
          }
          state.attempts = delayIndex + 1;
          const retryRequestId = `dsh-orch-retire-close-${randomUUID()}`;
          state.retryRequestId = retryRequestId;
          closeRetireByRequestId.set(retryRequestId, state);
          requestRegistry.set(retryRequestId, {
            sessionId: state.record.sessionId,
            routeToken: state.record.routeToken,
            kind: "close-retire",
          });
          Promise.resolve()
            .then(() => inner.send({ type: "session.close", requestId: retryRequestId, sessionId: state.record.sessionId }))
            .catch((err) => onCloseRetireFailure(state, retryRequestId, err));
        }, Math.max(0, delayMs));
        state.timer.unref?.();
      };
      const onCloseRetireFailure = (state: CloseRetireState, retryRequestId: string, rawError: unknown): void => {
        if (state.retryRequestId !== retryRequestId) return;
        state.retryRequestId = null;
        closeRetireByRequestId.delete(retryRequestId);
        requestRegistry.delete(retryRequestId);
        if (state.hostCompleted) {
          // The generation was already confirmed out-of-band; swallow this late internal failure.
          forgetCloseRetireState(state);
          return;
        }
        if (isBenignTaskkillAlreadyExitedError(rawError) && state.attempts < SDK_CLOSE_RETIRE_RETRY_DELAYS_MS.length) {
          scheduleCloseRetireAttempt(state, state.attempts);
          return;
        }
        failSdkCloseRetire(state, rawError);
      };
      const beginSdkCloseRetire = (record: SessionRecord | null, originalRequestId: string, rawError: unknown): void => {
        // Only the host close request path (owner.kind === "close") reaches here. The wrapper does
        // NOT confirm yet: a real SDK session that failed before state.retireSession is still in
        // inner state.sessions, so a same-id reopen would collide with "Session already exists".
        if (!record) {
          requestRegistry.delete(originalRequestId);
          completeRequest(originalRequestId);
          return;
        }
        if (closeRetireByRecord.has(record)) return; // already driving the SDK retry
        const state: CloseRetireState = {
          record,
          originalRequestId,
          retryRequestId: null,
          attempts: 0,
          timer: null,
          hostCompleted: false,
        };
        closeRetireByRecord.set(record, state);
        const reason = sanitizedErrorReason(rawError, 260);
        console.info(
          `[dsh-orchestrator] Inner session.close target already exited (taskkill already-gone) for session ${record.sessionId}; driving SDK session retirement before completing close: ${reason}`,
        );
        scheduleCloseRetireAttempt(state, 0);
      };

      /** Open failed before/at dispatch: settle parked + pending, release, remove. */
      const cleanupOpenFailure = (
        record: SessionRecord,
        emitFailed: boolean,
        message: string,
        deferEphemeralCleanup = false,
      ) => {
        clearRecordTimers(record);
        settleParkedCancelRequests(record);
        settlePendingWhileOpeningFailed(record);
        if (emitFailed) failRequest(record.openRequestId, message);
        requestRegistry.delete(record.openRequestId);
        record.openSettled = true;
        releaseRecordResources(record, false);
        // When an end-to-end open budget expires AFTER dispatch, the inner child may still be alive;
        // defer Layer A cleanup to confirmGenerationClosed / close() (child exit confirmed) instead of
        // deleting native artifacts under a running process. Pre-dispatch failures carry no native id.
        if (!deferEphemeralCleanup) scheduleEphemeralSessionCleanup(record);
        deleteRegistryForToken(record.routeToken, false);
        removeRecordMaps(record);
        wakeCloseWaiters(record, false, message);
        logSessionOpenFailed(record, message);
        // R138 r2 D4: only a failure that never dispatched a live inner session may release pins
        // here (pre-dispatch / synchronous send rejection). When `deferEphemeralCleanup` is set the
        // budget timer has already started auto-close for a dispatched generation whose inner exit
        // is still unconfirmed: keep the old secrets pinned until confirmGenerationClosed/close().
        if (!deferEphemeralCleanup) releaseRecordPinnedSecrets(record);
      };

      /**
       * fix-r4 D1 (C4/C3): the SINGLE idempotent settlement primitive for the open phase.
       * Budget expiry, SDK initialize timeout, every pre-dispatch catch, the dispatch/outer catch,
       * the inner request.failed(open) exit and the success path all funnel through here. Only the
       * first call flips `openOutcome` and performs the outcome's finalization; any later call
       * (a late reject/resolve after settlement) is a no-op, so the host never sees a second
       * request.failed(open)/completed(open) and the log never gets a second "session open failed".
       * Returns true iff this call performed the settlement.
       */
      const settleOpen = (
        record: SessionRecord,
        outcome:
          | { kind: "failed"; message: string; emitFailed: boolean; deferEphemeralCleanup?: boolean }
          | { kind: "ready" },
      ): boolean => {
        if (record.openOutcome !== "pending") return false;
        record.openOutcome = outcome.kind;
        // R96 hardening (R3): settlement (ready or failed, including budget expiry while setup is
        // still suspended on a never-settling store/proxy await) must release send(session.open).
        record.releaseOpenSendGate();
        if (record.openBudgetTimer) {
          clearTimeout(record.openBudgetTimer);
          record.ownedTimers.delete(record.openBudgetTimer);
          record.openBudgetTimer = null;
        }
        if (outcome.kind === "failed") {
          cleanupOpenFailure(record, outcome.emitFailed, explainDshCompatError(outcome.message), outcome.deferEphemeralCleanup ?? false);
          return true;
        }
        // ready: core settlement; the caller emits the event, logs ready and flushes parked inputs.
        record.phase = "open";
        record.openSettled = true;
        requestRegistry.delete(record.openRequestId);
        settleParkedCancelRequests(record);
        return true;
      };

      const failManagedOpen = (record: SessionRecord, reason: string, cause?: unknown) => {
        const causeText = cause instanceof Error ? redactSessionErrorText(cause.message) : cause !== undefined ? redactSessionErrorText(String(cause)) : "";
        settleOpen(record, {
          kind: "failed",
          emitFailed: true,
          message: `托管模式初始化失败，已拒绝无补丁直连全局 ~/.dsh：${reason}${causeText ? `（${causeText}）` : ""}`,
        });
      };

      /** close() landed while open setup was suspended: tear down silently, emit nothing. */
      const abortClosedOpen = async (record: SessionRecord, extraPatchPath?: string | null) => {
        // Latch the open as aborted if still pending so a resumed setup catch cannot re-settle.
        // If a prior settlement already flipped the latch, leave it; resource cleanup below is
        // idempotent (resourcesReleased) and reclaims any late-created patch file either way.
        if (record.openOutcome === "pending") record.openOutcome = "aborted";
        record.releaseOpenSendGate();
        // R96 hardening (R1/R2): aborted opens emit no summary, but go through the same retained
        // generation trace cleanup so an early unlink never orphans a late launcher write.
        finalizeGenerationStartup(record, "aborted");
        clearRecordTimers(record);
        if (extraPatchPath && extraPatchPath !== record.patchFilePath && extraPatchPath !== record.reservedPatchPath) {
          await cleanupPatchFile(extraPatchPath).catch(() => undefined);
        }
        await releaseRecordResources(record, true);
        scheduleEphemeralSessionCleanup(record);
        deleteRegistryForToken(record.routeToken, false);
        removeRecordMaps(record);
        wakeCloseWaiters(record, false, "连接已关闭");
        // Connection close releases through finishCleanup; a budget-timeout auto-close record that
        // resumes here is still unconfirmed, so retain its pins for late events/close cleanup.
        if (record.pinnedSecretsRelease) pendingSecretReleaseRecords.add(record);
      };

      // ---- internal auto-close of a canceled opening (bounded retry, owned by the record) ----
      /**
       * fix-r4 D2 (C4): single finalization for every auto-close exit that removes the record
       * WITHOUT a confirmed child exit (generic transport error / retry exhaustion). The record is
       * retired out of awaitingCloseById (so a same-id reopen is not blocked); Layer A native cleanup
       * is deliberately NOT scheduled here (the child may still be alive — exactly what defer avoids)
       * and is swept by close()'s finishCleanup after the bounded inner-close race. Resources are
       * released idempotently and reopen waiters woken.
       *
       * fix-r4 review: only retain the record in pendingTerminalCleanups when it still has a deferred
       * Layer A cleanup to do (ephemeral and not yet cleaned). Non-ephemeral records have no native
       * cleanup and are fully finalized here, so retaining them would only grow the set pointlessly.
       * The native id is NOT required at retire time: a late session.opened may still supply it (see
       * the opened handler), so an ephemeral record with a currently-null id must still be retained.
       */
      const retireUnconfirmedAutoClose = (record: SessionRecord, reason: string) => {
        // R96 hardening (R1/R2/R3): retry retained generation trace cleanup and release any
        // still-waiting send() even though the child exit was never confirmed (close() sweeps again).
        const finishedPerf = performance.now();
        record.releaseOpenSendGate();
        finalizeGenerationStartup(record, terminalStartupOutcome(record), finishedPerf);
        clearRecordTimers(record);
        if (record.autoClose) {
          record.autoClose.failedExhausted = true;
          requestRegistry.delete(record.autoClose.requestId);
        }
        if (sessionsById.get(record.sessionId) === record) sessionsById.delete(record.sessionId);
        if (awaitingCloseById.get(record.sessionId) === record) awaitingCloseById.delete(record.sessionId);
        record.phase = "closed";
        if (record.ephemeral && !record.ephemeralCleaned) pendingTerminalCleanups.add(record);
        releaseRecordResources(record, false);
        wakeCloseWaiters(record, false, reason);
        // Unconfirmed child exit: never drop the old-key protection until the SDK confirms the
        // session closed (late session.closed path) or the outer connection closes.
        if (record.pinnedSecretsRelease) pendingSecretReleaseRecords.add(record);
      };

      const attemptAutoClose = (record: SessionRecord, attempt: number) => {
        const inner = activeInner;
        const autoClose = record.autoClose;
        // Only retry while this generation is still closing; once confirmed closed (or reopened),
        // a late retry must not send another auto-close (would be mis-attributed to a newer gen).
        if (!inner || closed || !autoClose || record.phase !== "closing") return;
        requestRegistry.set(autoClose.requestId, {
          sessionId: record.sessionId,
          routeToken: record.routeToken,
          kind: "auto-close",
        });
        void inner
          .send({ type: "session.close", requestId: autoClose.requestId, sessionId: record.sessionId })
          .catch((err) => {
            if (closed) return;
            const msg = errorMessage(err);
            if (/Unknown session/i.test(msg) && !record.seenReady) {
              // Registration not complete yet: do not consume a retry; re-dispatch when ready arrives.
              autoClose.waitReady = true;
              return;
            }
            if (attempt < AUTO_CLOSE_RETRY_DELAYS_MS.length) {
              const timer = setTimeout(() => {
                record.ownedTimers.delete(timer);
                if (record.autoClose) record.autoClose.retryTimer = null;
                attemptAutoClose(record, attempt + 1);
              }, AUTO_CLOSE_RETRY_DELAYS_MS[attempt]);
              timer.unref?.();
              autoClose.retryTimer = timer;
              record.ownedTimers.add(timer);
              return;
            }
            // G2-6 (dispatch 51-B): redacted + capped single-line reason, no raw error-object dump.
            // R138 r3: msg is structured via providerErrorReasonText + redactSessionErrorText, so
            // plain ProviderError objects never surface as `[object Object]` on this legacy path.
            console.warn(
              `[dsh-orchestrator] Failed to auto-close canceled opening session ${record.sessionId}: ${oneLine(sanitizeLogText(msg, 500), 500)}`,
            );
            retireUnconfirmedAutoClose(record, "上一代次自动关闭失败");
          });
      };

      const startAutoClose = (record: SessionRecord) => {
        record.phase = "closing";
        record.openSettled = true;
        record.releaseOpenSendGate();
        if (record.openBudgetTimer) {
          clearTimeout(record.openBudgetTimer);
          record.ownedTimers.delete(record.openBudgetTimer);
          record.openBudgetTimer = null;
        }
        record.awaitingInnerClosed = true;
        record.suppressClosedEventOnConfirm = true;
        if (sessionsById.get(record.sessionId) === record) sessionsById.delete(record.sessionId);
        awaitingCloseById.set(record.sessionId, record);
        settleParkedCancelRequests(record);
        settlePendingWhileOpeningFailed(record);
        releaseRecordResources(record, false);
        record.autoClose = {
          requestId: `dsh-orch-auto-close-${randomUUID()}`,
          retryTimer: null,
          failedExhausted: false,
          waitReady: false,
        };
        attemptAutoClose(record, 0);
      };

      // ---- inner connection ----
      // The base connect is a SINGLE-FLIGHT operation shared by every session on this connection.
      // It always uses its own SDK initialize timeout (startupTimeoutMs); an individual open's
      // end-to-end budget must NOT shorten it (fix-r4 rework, C2): a caller's budget only settles
      // that caller's own wait via settleOpen, while the shared connect keeps running so a late
      // success is reused by later opens and a late failure resets innerPromise via the path below.
      const ensureInner = (origin: "interactive" | "prewarm" = "interactive"): Promise<ProviderConnection> => {
        if (activeInner) return Promise.resolve(activeInner);
        if (!innerPromise) {
          const startedAt = Date.now();
          const startedPerf = performance.now();
          const attempt = { fromPrewarm: origin === "prewarm", hasInteractiveWaiter: origin === "interactive" };
          innerAttempt = attempt;
          attemptStartedAt = startedAt;
          let connectPromise: Promise<ProviderConnection>;
          try {
            // Convert a synchronous throw from an injected/legacy provider into a handled
            // rejection too: background prewarm must never throw out of connect().
            connectPromise = Promise.resolve(baseProvider.connect({
              ...request,
              ...(deferredMode ? { capabilities: deferredCapabilities } : {}),
              launch: wrappedLaunch,
            }));
          } catch (err) {
            connectPromise = Promise.reject(err);
          }
          innerPromise = connectPromise.then(
              (inner) => {
                const elapsedMs = Date.now() - startedAt;
                baseConnectTraceMs = Math.max(0, Math.round(performance.now() - startedPerf));
                probeLauncherTrace = readLauncherStartupTrace(probeStartupTracePath);
                removeStartupTraceFile(probeStartupTracePath);
                if (innerAttempt === attempt) innerAttempt = null;
                prewarmFailureLogThrottle.reset();
                if (deferredMode || elapsedMs > 5_000) {
                  console.info(
                    `[dsh-orchestrator] dsh-managed base connect completed in ${elapsedMs}ms (deferred=${deferredMode}, cmd=${redactHomePath(baseCmd)})`,
                  );
                }
                attachInner(inner);
                return inner;
              },
              (err) => {
                const elapsedMs = Date.now() - startedAt;
                baseConnectTraceMs = Math.max(0, Math.round(performance.now() - startedPerf));
                probeLauncherTrace = readLauncherStartupTrace(probeStartupTracePath);
                removeStartupTraceFile(probeStartupTracePath);
                // M1（派单 137-A）：dsh 启动/连接错误可含 home 内 cmd/.dsh 路径，整段归一 ~。
                // R96-B：后台预热失败沿用既有脱敏/限长 warn 与状态重置，但按 provider 实例节流
                //（首次 + 每第10次连续失败；成功后 reset），首开交互式重试仍保持原每次都记录。
                // R96 hardening (R4): if any interactive open joined this pending attempt, the
                // shared failure must emit one warning even when the pure-background streak was throttled.
                // The prewarm attempt still advances the consecutive-failure counter so later
                // pure-background attempts keep the same every-tenth schedule.
                const throttledLog = attempt.fromPrewarm ? prewarmFailureLogThrottle.next() : false;
                if (!attempt.fromPrewarm || attempt.hasInteractiveWaiter || throttledLog) {
                  console.warn(`[dsh-orchestrator] dsh-managed base connect failed after ${elapsedMs}ms: ${sanitizeLogText(redactHomePath(errorMessage(err)))}`);
                }
                if (innerAttempt === attempt) innerAttempt = null;
                if (!closed) {
                  innerPromise = null;
                  attemptStartedAt = Date.now();
                }
                throw err;
              },
            );
        } else if (origin === "interactive" && innerAttempt) {
          // R96 hardening (R4): remember interactive waiters on a pending background prewarm.
          innerAttempt.hasInteractiveWaiter = true;
        }
        return innerPromise;
      };

      const clipOpenedCapabilities = (event: Extract<ProviderEvent, { type: "session.opened" }>) => {
        if (advertisedCapabilitiesSet && Array.isArray(event.capabilities)) {
          const clipped = event.capabilities.filter((cap) => advertisedCapabilitiesSet!.has(cap));
          // B-DSH-1: the wrapper itself emits plugin notices, so a session on a connection that
          // advertises timeline.plugin reports it too (host requires opened ⊆ connection caps).
          if (advertisedCapabilitiesSet.has("timeline.plugin") && !clipped.includes("timeline.plugin")) {
            clipped.push("timeline.plugin");
          }
          return { ...event, capabilities: clipped };
        }
        return event;
      };

      const resetTurnState = (record: SessionRecord) => {
        record.activeTurnId = null;
        record.lastTurnErrorText = "";
        record.activeTurnStartedAt = null;
      };

      // ---- single transition entry for inner events ----
      const handleInnerEvent = (event: ProviderEvent) => {
        if (closed) return;

        if (event.type === "catalog") {
          transientRequests.delete(event.requestId);
          requestRegistry.delete(event.requestId);
          emitToAll({ ...event, catalog: sanitizeProviderCatalog(event.catalog) });
          options.onProcessFinished?.();
          return;
        }
        if (event.type === "sessions") {
          transientRequests.delete(event.requestId);
          requestRegistry.delete(event.requestId);
          emitToAll(event);
          options.onProcessFinished?.();
          return;
        }

        if (event.type === "session.opened" || event.type === "session.ready") {
          let record: SessionRecord | null = null;
          if (event.requestId) {
            const owner = requestRegistry.get(event.requestId);
            if (owner && owner.kind === "open") record = recordForToken(owner.sessionId, owner.routeToken);
            // fix-r4 review (C3/C4): a late opened may arrive after the generation was retired into
            // pendingTerminalCleanups (auto-close generic error). recordForToken only scans the live
            // maps, so also match the retired generation by routeToken to record its native id below.
            if (!record && event.type === "session.opened" && owner && owner.kind === "open") {
              for (const retired of pendingTerminalCleanups) {
                if (retired.routeToken === owner.routeToken) {
                  record = retired;
                  break;
                }
              }
            }
          } else {
            const cur = sessionsById.get(event.sessionId);
            if (cur && cur.phase === "opening" && cur.openDispatched) record = cur;
          }
          if (!record) return; // stale / unmatched generation: swallow (M2 root cause eliminated)
          if (record.phase !== "opening") {
            // fix-r4 review (C3/C4): a late opened for an already-settled generation must still record
            // the native DSH session id so the deferred Layer A cleanup (confirmGenerationClosed /
            // close() sweep) has an id to delete. Never forward the late opened to the host.
            if (event.type === "session.opened") {
              record.seenOpened = true;
              if (record.ephemeral && !record.ephemeralNativeSessionId) {
                record.ephemeralNativeSessionId = extractDshNativeSessionId(event.persistence);
              }
            }
            // Late ready for an auto-closed generation that skipped retry before registration:
            // re-dispatch the auto-close now, but never forward the late ready (M2).
            if (event.type === "session.ready" && record.autoClose?.waitReady && record.awaitingInnerClosed) {
              record.autoClose.waitReady = false;
              record.seenReady = true;
              attemptAutoClose(record, 0);
            }
            return;
          }
          if (event.type === "session.opened") {
            record.seenOpened = true;
            record.openSettled = true;
            // R96: arrived at the plugin; the span from send() to here includes the SDK's real
            // session process spawn/initialize/session-new/open, which is the slow tail we trace.
            record.startupTrace.openedPerf = performance.now();
            // Real inner capabilities BEFORE deferred clipping: authoritative fallback for
            // the per-request image preflight when no managed model record matches.
            record.innerOpenedCapabilities = new Set(event.capabilities ?? []);
            // Layer A: cache the native DSH session ID of an ephemeral generation from the
            // SDK persistence handle ({version:1,data:{sessionId}}). Extraction validates
            // the ID shape; an unsafe/absent handle leaves null and disables cleanup.
            if (record.ephemeral && !record.ephemeralNativeSessionId) {
              record.ephemeralNativeSessionId = extractDshNativeSessionId(event.persistence);
            }
            emitToAll(clipOpenedCapabilities(event));
            if (record.closeRequested && !record.fallbackCloseTimer) {
              const timer = setTimeout(() => {
                record.ownedTimers.delete(timer);
                record.fallbackCloseTimer = null;
                if (record.phase === "opening" && record.closeRequested) startAutoClose(record);
              }, 50);
              timer.unref?.();
              record.fallbackCloseTimer = timer;
              record.ownedTimers.add(timer);
            }
            return;
          }
          // session.ready
          record.seenReady = true;
          if (record.fallbackCloseTimer) {
            clearTimeout(record.fallbackCloseTimer);
            record.ownedTimers.delete(record.fallbackCloseTimer);
            record.fallbackCloseTimer = null;
          }
          if (record.closeRequested) {
            settleOpen(record, { kind: "ready" });
            emitToAll(event);
            logSessionReady(record);
            startAutoClose(record);
            return;
          }
          if (!settleOpen(record, { kind: "ready" })) return; // late ready after settlement: swallow
          emitToAll(event);
          logSessionReady(record);
          const parked = record.pendingWhileOpening.splice(0);
          for (const input of parked) enqueueSession(record, () => forwardOpenPhaseInput(record, input));
          return;
        }

        if (event.type === "session.closed") {
          // SDK 原子退役 + 每次登记最多一条 closed（CHECKPOINT2-REVIEW-1 §2）：closed 唯一归属当前
          // 待关闭代次或当前代次；确认后即移除并唤醒重开。无法归属的 closed 一律吞掉并记日志。
          const record = awaitingCloseById.get(event.sessionId) ?? sessionsById.get(event.sessionId);
          if (!record) {
            // R138 r2 D4: an unconfirmed retired record may have had its child die later; this
            // real session.closed is the confirmation that lets its pinned secrets be released.
            const retired = [...pendingSecretReleaseRecords].find((candidate) => candidate.sessionId === event.sessionId);
            if (retired) releaseRecordPinnedSecrets(retired);
            console.warn(`[dsh-orchestrator] swallowed unattributable session.closed for ${event.sessionId}`);
            return;
          }
          confirmGenerationClosed(record, record.suppressClosedEventOnConfirm ? null : event);
          return;
        }

        if (event.type === "session.runtime_failed") {
          const record = sessionsById.get(event.sessionId) ?? awaitingCloseById.get(event.sessionId);
          if (!record) return;
          record.lastTurnFailed = true;
          const structured = options.proxy.consumeLatestFailure(event.sessionId, record.activeSupplier);
          const lastErrText = record.lastTurnErrorText;
          resetTurnState(record);
          const forward = structured
            ? { ...event, error: buildStructuredProviderError(structured, event.error?.message?.trim() || lastErrText) }
            : event;
          confirmGenerationClosed(record, forward);
          return;
        }

        if (event.type === "request.completed") {
          const owner = requestRegistry.get(event.requestId);
          if (!owner) {
            emitToAll(event); // unknown external request: preserve passthrough
            return;
          }
          if (owner.settled) {
            requestRegistry.delete(event.requestId);
            return; // already settled locally; swallow late inner terminal (I3)
          }
          if (owner.kind === "close-retire") {
            // R138 r2 D2: the real SDK completed the internal retry close: state.retireSession ran,
            // session.closed was already delivered (handleInnerEvent above), and the host close is
            // completed here exactly once with the ORIGINAL requestId. Internal id never leaks.
            requestRegistry.delete(event.requestId);
            const state = closeRetireByRequestId.get(event.requestId);
            if (state) {
              clearCloseRetireTimer(state);
              const record = state.record;
              if (awaitingCloseById.get(record.sessionId) === record) {
                confirmGenerationClosed(record, { type: "session.closed", sessionId: record.sessionId });
              }
              // confirmGenerationClosed normally already completed the original host close (and
              // skipped cleanup while retryRequestId was in flight); complete is idempotent here
              // and forget removes the internal owner/maps so the id can never leak.
              completeRetireHostCloseOnce(state);
              forgetCloseRetireState(state);
            }
            return;
          }
          if (owner.kind === "auto-close") {
            requestRegistry.delete(event.requestId);
            return; // swallowed
          }
          if (owner.kind === "transient") {
            transientRequests.delete(event.requestId);
            requestRegistry.delete(event.requestId);
            emitToAll(event);
            options.onProcessFinished?.();
            return;
          }
          const record = recordForToken(owner.sessionId, owner.routeToken);
          if (owner.kind === "open") {
            requestRegistry.delete(event.requestId);
            if (record && record.phase === "opening") {
              record.seenReady = true;
              if (record.closeRequested) {
                settleOpen(record, { kind: "ready" });
                emitToAll(event);
                logSessionReady(record);
                startAutoClose(record);
                return;
              }
              if (settleOpen(record, { kind: "ready" })) {
                emitToAll(event);
                logSessionReady(record);
                const parked = record.pendingWhileOpening.splice(0);
                for (const input of parked) enqueueSession(record, () => forwardOpenPhaseInput(record, input));
                return;
              }
            }
            emitToAll(event);
            return;
          }
          if (owner.kind === "configure") {
            requestRegistry.delete(event.requestId);
            if (record) {
              const pending = record.pendingConfigRequests.get(event.requestId);
              record.pendingConfigRequests.delete(event.requestId);
              if (pending) {
                if (pending.pendingSupplier) {
                  const previousSupplier = record.activeSupplier;
                  record.activeSupplier = pending.pendingSupplier;
                  // B-DSH-1: a confirmed supplier change on a live session emits one redacted
                  // notice. The reason category comes from observable turn state: a failure
                  // since the last successful turn means failover, otherwise config change.
                  if (previousSupplier && previousSupplier !== pending.pendingSupplier) {
                    const reason: "failover" | "config" = record.lastTurnFailed ? "failover" : "config";
                    const fromSupplier = noticeSupplierLabel(previousSupplier);
                    const toSupplier = noticeSupplierLabel(pending.pendingSupplier);
                    emitSessionNotice(record, {
                      event: "supplier_switch",
                      summary: `供应商已切换：${fromSupplier} → ${toSupplier}（${reason === "failover" ? "故障转移" : "配置调整"}）`,
                      at: new Date().toISOString(),
                      fromSupplier,
                      toSupplier,
                      reason,
                    });
                    record.lastTurnFailed = false;
                  }
                }
                if (pending.pendingModelId !== undefined) record.activeModelId = pending.pendingModelId;
                if (pending.pendingAutoAccept !== undefined) {
                  record.autoAccept = pending.pendingAutoAccept;
                  if (record.lastConfig) {
                    record.lastConfig = enrichConfigState(record.lastConfig, record.autoAccept);
                    emitToAll({ type: "session.config", sessionId: record.sessionId, config: record.lastConfig });
                  }
                }
              }
            }
            emitToAll(event);
            return;
          }
          if (owner.kind === "close") {
            requestRegistry.delete(event.requestId);
            record?.pendingCloseRequestIds.delete(event.requestId);
            emitToAll(event);
            return;
          }
          // interrupt
          requestRegistry.delete(event.requestId);
          record?.pendingInterruptRequestIds.delete(event.requestId);
          emitToAll(event);
          return;
        }

        if (event.type === "request.failed") {
          const owner = requestRegistry.get(event.requestId);
          if (!owner) {
            emitToAll(event); // unknown external request: passthrough, no transient cleanup
            return;
          }
          if (owner.settled) {
            requestRegistry.delete(event.requestId);
            // A late inner open FAILURE for a generation we already budget-failed and auto-closed
            // confirms the SDK tore the runtime down (openSession catch → runtime.close()): no
            // session.closed will ever arrive. Confirm the generation closed so same-id reopens are
            // not blocked until connection close. Only while auto-close is still waiting for ready
            // (the inner session was never registered); other settled terminals stay swallowed (I3).
            if (owner.kind === "open") {
              const rec = recordForToken(owner.sessionId, owner.routeToken);
              if (rec && rec.phase === "closing" && rec.awaitingInnerClosed && rec.autoClose?.waitReady) {
                confirmGenerationClosed(rec, null);
              }
            }
            return; // already settled locally; swallow late inner terminal (I3)
          }
          if (owner.kind === "close-retire") {
            // R138 r2 D2: the internal SDK retire retry itself failed. Retry only on the same
            // strict benign already-exited evidence; anything else surfaces explicit failure.
            const state = closeRetireByRequestId.get(event.requestId);
            if (state) onCloseRetireFailure(state, event.requestId, event.error);
            else requestRegistry.delete(event.requestId);
            return;
          }
          if (owner.kind === "auto-close") {
            requestRegistry.delete(event.requestId);
            const record = recordForToken(owner.sessionId, owner.routeToken);
            const msg = event.error?.message ?? "";
            if (record && /Unknown session/i.test(msg) && record.seenReady) {
              // 修正 2 / test 34 + fix-r4 D2 sibling: inner confirms no registration remains (child gone);
              // no session.closed will come. Route through the canonical confirmed-closed finalization so
              // Layer A is scheduled, resources released and reopen waiters woken (ok=true), while the
              // auto-close failure stays swallowed (forwardEvent=null).
              confirmGenerationClosed(record, null);
            } else if (record && /Unknown session/i.test(msg) && !record.seenReady) {
              if (record.autoClose) record.autoClose.waitReady = true;
            } else if (record) {
              console.warn(
                `[dsh-orchestrator] Inner session.close failed for auto-closed opening session ${record.sessionId}: ${sanitizeLogText(errorMessage(event.error))}`,
              );
              retireUnconfirmedAutoClose(record, "上一代次自动关闭失败");
            }
            return; // swallowed
          }
          if (owner.kind === "transient") {
            transientRequests.delete(event.requestId);
            requestRegistry.delete(event.requestId);
            emitToAll(event);
            options.onProcessFinished?.();
            return;
          }
          const record = recordForToken(owner.sessionId, owner.routeToken);
          if (owner.kind === "open") {
            requestRegistry.delete(event.requestId);
            if (record) {
              settleOpen(record, { kind: "failed", emitFailed: false, message: event.error?.message ?? "会话打开失败" });
            }
            emitToAll(event);
            return;
          }
          if (owner.kind === "configure") {
            requestRegistry.delete(event.requestId);
            record?.pendingConfigRequests.delete(event.requestId);
            emitToAll(event);
            return;
          }
          if (owner.kind === "close") {
            if (isBenignTaskkillAlreadyExitedError(event.error)) {
              // R138 D2 + r2: only host close failures with certain taskkill PID-not-found
              // semantics enter the real SDK retire retry; every other error stays explicit.
              beginSdkCloseRetire(record, event.requestId, event.error);
              return;
            }
            requestRegistry.delete(event.requestId);
            record?.pendingCloseRequestIds.delete(event.requestId);
            if (record) {
              console.warn(
                `[dsh-orchestrator] Inner session.close failed for session ${record.sessionId}: ${sanitizedErrorReason(event.error, 500)}`,
              );
            }
            emitToAll(event);
            return;
          }
          requestRegistry.delete(event.requestId);
          record?.pendingInterruptRequestIds.delete(event.requestId);
          emitToAll(event);
          return;
        }

        if (event.type === "session.prompt_result") {
          const owner = promptRegistry.get(event.clientMessageId);
          if (!owner) return; // late duplicate after settlement: swallow (I3)
          promptRegistry.delete(event.clientMessageId);
          recordForToken(owner.sessionId, owner.routeToken)?.pendingPromptClientMessageIds.delete(event.clientMessageId);
          emitToAll(event);
          return;
        }

        // ---- content events: attribute to the current generation only ----
        const record = sessionsById.get(event.sessionId);
        if (event.type === "timeline.item") {
          if (record) {
            if (event.item.type === "assistant_message" && "text" in event.item && typeof event.item.text === "string") {
              const trimmed = event.item.text.trim();
              if (trimmed.startsWith("[System Error]")) record.lastTurnErrorText = trimmed.slice(0, 500);
            } else if (
              event.item.type === "error" &&
              "message" in event.item &&
              typeof event.item.message === "string" &&
              event.item.message.trim()
            ) {
              record.lastTurnErrorText = event.item.message.trim().slice(0, 500);
            }
            emitToAll(event);
          }
          return;
        }
        if (event.type === "session.config") {
          if (record) {
            const supplier = supplierFromModelId(event.config.model);
            if (supplier) record.activeSupplier = supplier;
            if (typeof event.config.model === "string") record.activeModelId = event.config.model;
            record.lastConfig = enrichConfigState(event.config, record.autoAccept);
            emitToAll({ ...event, config: record.lastConfig });
            return;
          }
          if (!awaitingCloseById.has(event.sessionId)) {
            emitToAll({ ...event, config: sanitizeConfigState(event.config) }); // orphan compat
          }
          return;
        }
        if (event.type === "session.permission") {
          // toolPolicy / restricted-mode boundary (v0.7.2, verified against @getpaseo/plugin
          // 0.21.3): the ONLY policy vehicle in ProviderSessionConfig is `toolPolicy`, whose
          // current shape is just `preapproved` (an additive MCP allow-list) and which requires
          // the `permission.tool_policy` capability — this provider does not advertise that
          // capability, so Paseo cannot deliver a toolPolicy through session.open today.
          // `disabledTools` / mode ceilings live at the agent.open.before hook layer and never
          // reach the provider open input. Normal `settings.features: { auto_accept: true }`
          // full-auto runs therefore stay fully automatic. Defensive alignment: if an explicit
          // toolPolicy ever arrives (future contract / capability negotiation), the wrapper
          // does NOT swallow permissions internally — the request goes back to the Daemon so
          // its toolPolicy decision path stays authoritative.
          if (record?.autoAccept && !record.hasExplicitToolPolicy) {
            const actions = event.request.actions ?? [];
            const allowAction =
              actions.find((action) => action.id === "allow-once" && action.behavior === "allow") ??
              actions.find((action) => action.behavior === "allow");
            if (allowAction) {
              // Track BEFORE the async send: the inner permission_resolved can only arrive
              // after the approval send, and the catch below untracks on failure so the
              // fallback host prompt keeps its honest pairing.
              record.autoApprovedPermissionIds.add(event.request.id);
              const inner = activeInner;
              void Promise.resolve()
                .then(() =>
                  inner?.send({
                    type: "session.permission",
                    sessionId: event.sessionId,
                    permissionId: event.request.id,
                    response: { behavior: "allow", selectedActionId: allowAction.id },
                  }),
                )
                .catch((err) => {
                  record.autoApprovedPermissionIds.delete(event.request.id);
                  console.warn(
                    `[dsh-orchestrator] Failed to auto-approve permission on dsh-managed, falling back to Paseo prompt: ${sanitizeLogText(errorMessage(err))}`,
                  );
                  if (!closed && sessionsById.has(event.sessionId)) emitToAll(event);
                });
              return;
            }
          }
          if (record) emitToAll(event);
          return;
        }
        if (event.type === "session.permission_resolved") {
          // Ghost-event fix (v0.7.2): a resolution whose permission was auto-approved and
          // swallowed internally has no host-visible session.permission to pair with — drop it
          // instead of broadcasting an unpaired ghost to the Paseo Daemon. Resolutions for
          // host-visible permissions (forwarded above) pass through unchanged.
          if (record?.autoApprovedPermissionIds.has(event.permissionId)) {
            record.autoApprovedPermissionIds.delete(event.permissionId);
            return;
          }
          if (record) emitToAll(event);
          return;
        }
        if (event.type === "session.turn") {
          if (!record) return;
          if (event.state === "started") {
            options.proxy.clearSessionFailures(event.sessionId);
            record.activeTurnId = event.turnId;
            record.lastTurnErrorText = "";
            record.lastTurnFailed = false;
            record.activeTurnStartedAt = Date.now();
            emitToAll(event);
            return;
          }
          if (event.state === "canceled") {
            options.proxy.clearSessionFailures(event.sessionId);
            record.lastTurnFailed = false;
            resetTurnState(record);
            emitToAll(event);
            return;
          }
          if (event.state === "failed") {
            const structured = options.proxy.consumeLatestFailure(
              event.sessionId,
              record.activeSupplier,
              record.activeTurnStartedAt ?? undefined,
            );
            const lastErrText = record.lastTurnErrorText;
            record.lastTurnFailed = true;
            resetTurnState(record);
            emitToAll(
              structured
                ? { ...event, error: buildStructuredProviderError(structured, event.error?.message?.trim() || lastErrText) }
                : event,
            );
            return;
          }
          if (event.state === "completed") {
            const structured = options.proxy.consumeLatestFailure(
              event.sessionId,
              record.activeSupplier,
              record.activeTurnStartedAt ?? undefined,
            );
            const lastErrText = record.lastTurnErrorText;
            resetTurnState(record);
            if (structured) {
              record.lastTurnFailed = true;
              emitToAll({
                type: "session.turn",
                sessionId: event.sessionId,
                turnId: event.turnId,
                state: "failed",
                error: buildStructuredProviderError(structured, lastErrText),
              });
              return;
            }
            record.lastTurnFailed = false;
            emitToAll(event);
            return;
          }
          return;
        }
        // Unknown event kinds: forward only when a current generation owns them.
        if (record) emitToAll(event);
      };

      const attachInner = (inner: ProviderConnection) => {
        if (activeInner === inner) return;
        if (closed) {
          void closeInnerOnce(inner);
          return;
        }
        activeInner = inner;
        unsubscribeInner = inner.onEvent(handleInnerEvent);
      };

      // ---- configure helpers ----
      const prepareConfigure = (input: Extract<ProviderInput, { type: "session.configure" }>) => {
        const nextAutoAccept = extractAutoAcceptValue(input.changes.providerOptions, input.changes.settings);
        const strippedProviderOptions = stripAllNullCleanupValues(
          stripOptionalRecordKey(input.changes.providerOptions, AUTO_ACCEPT_KEY),
        );
        const strippedSettings = stripOptionalRecordKey(input.changes.settings, AUTO_ACCEPT_KEY);
        const normalizedThinkingOption =
          input.changes.thinkingOption === "" ? null : input.changes.thinkingOption;
        const strippedChanges: ProviderConfigChanges = {
          ...(input.changes.model !== undefined ? { model: input.changes.model } : {}),
          ...(input.changes.mode !== undefined ? { mode: input.changes.mode } : {}),
          ...(normalizedThinkingOption !== undefined ? { thinkingOption: normalizedThinkingOption } : {}),
          ...(strippedProviderOptions !== undefined
            ? { providerOptions: strippedProviderOptions as ProviderConfigChanges["providerOptions"] }
            : {}),
          ...(strippedSettings !== undefined
            ? { settings: strippedSettings as ProviderConfigChanges["settings"] }
            : {}),
        };
        const hasOtherChanges =
          strippedChanges.model !== undefined ||
          strippedChanges.mode !== undefined ||
          strippedChanges.thinkingOption !== undefined ||
          strippedChanges.providerOptions !== undefined ||
          strippedChanges.settings !== undefined;
        return { nextAutoAccept, strippedChanges, hasOtherChanges };
      };

      const applyLocalAutoAccept = (
        input: Extract<ProviderInput, { type: "session.configure" }>,
        record: SessionRecord | undefined,
        nextAutoAccept: boolean | undefined,
      ) => {
        // v0.7.3: a configure for a closed/unknown session must fail honestly, not report success
        // for a session that no longer exists (empty-session false completion).
        if (!record) {
          failRequest(input.requestId, `会话 ${input.sessionId} 不存在或已关闭，无法应用 auto_accept 设置`);
          return;
        }
        if (nextAutoAccept !== undefined) {
          record.autoAccept = nextAutoAccept;
          if (record.lastConfig) {
            record.lastConfig = enrichConfigState(record.lastConfig, record.autoAccept);
            emitToAll({ type: "session.config", sessionId: input.sessionId, config: record.lastConfig });
          }
        }
        completeRequest(input.requestId);
      };

      const emitDeferredSendFailure = (input: ProviderInput, err: unknown) => {
        if ((input as { type: string }).type === "request.cancel") return;
        const message = errorMessage(err);
        if (input.type === "session.prompt") {
          failPrompt(input.sessionId, input.prompt.clientMessageId, message);
          return;
        }
        if ("requestId" in input) {
          failRequest(input.requestId, message);
          return;
        }
        console.warn(
          `[dsh-orchestrator] dsh-managed deferred send failed for input without requestId (${input.type}): ${sanitizeLogText(errorMessage(err))}`,
        );
      };

      // ---- per-session serial queue (no hot path) ----
      const enqueueSession = (record: SessionRecord, fn: () => Promise<void> | void): Promise<void> => {
        const slot = record.queueTail.then(() => fn());
        record.queueTail = slot.catch(() => undefined);
        return slot;
      };
      const enqueueConnection = (fn: () => Promise<void> | void): Promise<void> => {
        const slot = connectionQueueTail.then(() => fn());
        connectionQueueTail = slot.catch(() => undefined);
        return slot;
      };

      /**
       * Per-request image preflight (DISPATCH 修复 2 + 第 2 轮精修 3 + 深度缺陷 A). Returns a Chinese
       * denial reason when the session's real model cannot accept images, or null to proceed.
       * Managed mode: a non-empty tracked model is looked up exactly (miss → inner opened
       * capabilities fallback); an empty tracked model resolves the same effective default as the
       * patch overlay via resolveEffectiveManagedModel. Two denial layers: (1) the active model
       * itself is text-only; (2) the active model accepts images but this generation's DSH ACP
       * process was launched with a text-only acp default (launchImageCapable === false), whose
       * initialize-time imagePromptEnabled closure dsh-acp never recomputes on switch/resume.
       * Non-managed mode relies on the inner opened capabilities alone.
       */
      const imagePromptDenialReason = (record: SessionRecord): string | null => {
        const noImageCapability =
          "当前会话未协商图片输入能力（prompt.image），请移除图片附件或切换到支持图片的模型";
        if (options.supplierStore?.hasActiveManagedSuppliers()) {
          const document = options.supplierStore.getDocument();
          // Non-empty tracked model: exact lookup only — a miss means it is not in the enabled
          // managed list, so fall back to the inner opened capabilities. Empty tracked model:
          // resolve the SAME effective default the patch overlay actually launched with.
          const match = record.activeModelId
            ? findEnabledManagedModel(document, record.activeModelId)
            : resolveEffectiveManagedModel(document, undefined);
          if (match) {
            if (!match.model.input.includes("image")) {
              return `当前模型 "${match.model.id}"（供应商 "${match.supplier.id}"）不支持图片输入，请移除图片附件或切换到支持图片的模型`;
            }
            // Second layer: the active model accepts images, but dsh-acp computed imagePromptEnabled
            // once at initialize() from the launch model and never recomputes it on switch/resume.
            // A text-launched process would reject the image in English; deny here in Chinese instead.
            if (record.launchImageCapable === false) {
              return `当前模型 "${match.model.id}" 支持图片输入，但本会话启动时 DSH ACP 进程未开启图片通道；请新建会话并直接选择该模型后再发送图片`;
            }
            return null;
          }
          if (record.innerOpenedCapabilities && !record.innerOpenedCapabilities.has("prompt.image")) {
            return noImageCapability;
          }
          return null;
        }
        if (record.innerOpenedCapabilities && !record.innerOpenedCapabilities.has("prompt.image")) {
          return noImageCapability;
        }
        return null;
      };

      /** Forward a session input now that its generation is open (also used to flush parked inputs). */
      const forwardOpenPhaseInput = async (record: SessionRecord, input: ProviderInput): Promise<void> => {
        if (closed) return;
        if (record.phase !== "open") {
          settleNonOpenInput(record, input);
          return;
        }
        const inner = activeInner ?? (await ensureInner().catch(() => null));
        if (closed || !inner) {
          if (!closed) emitDeferredSendFailure(input, new Error("inner connection unavailable"));
          return;
        }
        if (input.type === "session.configure") {
          const { nextAutoAccept, strippedChanges } = prepareConfigure(input);
          // 派单 100-C DSH-1：畸形元组语法校验与 openSetup 统一拦截——本地立即失败，
          // 绝不转发内层晚拒；合法元组与普通模型 ID 的既有注册守卫/转发行为 100% 不变。
          if (typeof strippedChanges.model === "string" && options.supplierStore?.hasActiveManagedSuppliers()) {
            const selection = checkManagedModelSelection(options.supplierStore.getDocument(), strippedChanges.model);
            if (selection.kind === "malformed") {
              failRequest(input.requestId, malformedModelMessage(selection.raw));
              return;
            }
          }
          const pendingSupplier =
            typeof strippedChanges.model === "string" ? supplierFromModelId(strippedChanges.model) : undefined;
          const explicitSupplier =
            typeof strippedChanges.model === "string" ? explicitSupplierFromModelId(strippedChanges.model) : null;
          const registeredSuppliers = record.registeredSuppliers;
          if (
            explicitSupplier &&
            registeredSuppliers &&
            registeredSuppliers.size > 0 &&
            !registeredSuppliers.has(explicitSupplier)
          ) {
            failRequest(
              input.requestId,
              `当前会话启动时未注册供应商 "${explicitSupplier}"，请新建会话以加载最新供应商配置`,
            );
            return;
          }
          if (
            explicitSupplier &&
            registeredSuppliers === null &&
            options.supplierStore?.hasActiveManagedSuppliers()
          ) {
            failRequest(
              input.requestId,
              `当前会话以旧版配置启动，无法就地切换到托管供应商 "${explicitSupplier}"，请新建会话以加载托管配置`,
            );
            return;
          }
          const pendingModelId =
            typeof strippedChanges.model === "string" ? strippedChanges.model : undefined;
          if (nextAutoAccept !== undefined || pendingSupplier || pendingModelId !== undefined) {
            record.pendingConfigRequests.set(input.requestId, {
              sessionId: input.sessionId,
              ...(nextAutoAccept !== undefined ? { pendingAutoAccept: nextAutoAccept } : {}),
              ...(pendingSupplier ? { pendingSupplier } : {}),
              ...(pendingModelId !== undefined ? { pendingModelId } : {}),
            });
          }
          requestRegistry.set(input.requestId, { sessionId: record.sessionId, routeToken: record.routeToken, kind: "configure" });
          try {
            await inner.send({ ...input, changes: strippedChanges });
          } catch (err) {
            record.pendingConfigRequests.delete(input.requestId);
            requestRegistry.delete(input.requestId);
            failRequest(input.requestId, errorMessage(err));
          }
          return;
        }
        if (input.type === "session.prompt") {
          const cmid = input.prompt.clientMessageId;
          const promptInput = input.prompt.input;
          const hasImageBlock =
            promptInput.type === "message" && promptInput.content.some((block) => block.type === "image");
          if (hasImageBlock) {
            const denial = imagePromptDenialReason(record);
            if (denial) {
              // Fail fast at the wrapper boundary: never forward an image the real model rejects.
              failPrompt(input.sessionId, cmid, denial);
              return;
            }
          }
          record.pendingPromptClientMessageIds.add(cmid);
          promptRegistry.set(cmid, { sessionId: record.sessionId, routeToken: record.routeToken });
          try {
            await inner.send(input);
            // B-DSH-1: the engine's automatic failover resume carries the authoritative
            // `dsh-orch:resume:` clientMessageId anchor (send messageId → prompt clientMessageId).
            // Emit one redacted notice AFTER the inner send succeeded; user prompts and
            // follow-up rounds never match this prefix and stay silent.
            if (cmid.startsWith("dsh-orch:resume:")) {
              const supplier = noticeSupplierLabel(record.activeSupplier || supplierFromModelId(record.activeModelId));
              emitSessionNotice(record, {
                event: "auto_resume",
                summary: supplier ? `已自动续跑（当前供应商：${supplier}）` : "已自动续跑",
                at: new Date().toISOString(),
                ...(supplier ? { supplier } : {}),
              });
            }
          } catch (err) {
            record.pendingPromptClientMessageIds.delete(cmid);
            promptRegistry.delete(cmid);
            failPrompt(input.sessionId, cmid, errorMessage(err));
          }
          return;
        }
        if (input.type === "session.close") {
          record.phase = "closing";
          record.awaitingInnerClosed = true;
          record.suppressClosedEventOnConfirm = false;
          if (sessionsById.get(record.sessionId) === record) sessionsById.delete(record.sessionId);
          awaitingCloseById.set(record.sessionId, record);
          record.pendingCloseRequestIds.add(input.requestId);
          requestRegistry.set(input.requestId, { sessionId: record.sessionId, routeToken: record.routeToken, kind: "close" });
          try {
            await inner.send(input);
          } catch (err) {
            if (isBenignTaskkillAlreadyExitedError(err)) {
              // R138 D2 + r2: a direct send rejection from the same already-exited taskkill race
              // also drives the real SDK retire before the host close completes.
              beginSdkCloseRetire(record, input.requestId, err);
              return;
            }
            // Keep the record awaiting a late session.closed; settle the host close once as failed.
            record.pendingCloseRequestIds.delete(input.requestId);
            requestRegistry.delete(input.requestId);
            const msg = redactSessionErrorText(providerErrorReasonText(err));
            console.warn(
              `[dsh-orchestrator] Inner session.close failed for session ${record.sessionId}: ${oneLine(sanitizeLogText(msg, 500), 500)}`,
            );
            failRequest(input.requestId, msg);
          }
          return;
        }
        if (input.type === "session.interrupt") {
          record.pendingInterruptRequestIds.add(input.requestId);
          requestRegistry.set(input.requestId, { sessionId: record.sessionId, routeToken: record.routeToken, kind: "interrupt" });
          try {
            await inner.send(input);
          } catch (err) {
            record.pendingInterruptRequestIds.delete(input.requestId);
            requestRegistry.delete(input.requestId);
            failRequest(input.requestId, errorMessage(err));
          }
          return;
        }
        // session.permission response
        try {
          await inner.send(input);
        } catch {
          // permission responses have no host-visible terminal; swallow send rejection.
        }
      };

      /** Local settlement for an input whose generation is not open (closing/closed/absent). */
      const settleNonOpenInput = (record: SessionRecord | null | undefined, input: ProviderInput) => {
        if (input.type === "session.configure") {
          failRequest(input.requestId, "会话不存在或已关闭");
        } else if (input.type === "session.prompt") {
          failPrompt(input.sessionId, input.prompt.clientMessageId, "会话不存在或已关闭");
        } else if (input.type === "session.close" || input.type === "session.interrupt") {
          completeRequest(input.requestId);
        }
      };

      // ---- open setup (runs in the session's serial queue) ----
      const openSetup = async (record: SessionRecord, input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> => {
        // R96: monotonic stage checkpoints only (a few performance.now() reads at existing await
        // boundaries). Nothing is formatted or logged here; the single summary is emitted later
        // only if the whole open exceeds the threshold.
        const trace = record.startupTrace;
        trace.setupEnteredPerf = performance.now();
        trace.sessionTracePath = join(resolvedPatchDir, `.startup-session-${record.routeToken}.json`);
        // R96 hardening (R1/R2): retain the path at connection level until close() so a late first
        // packet written after an early unlink is still reclaimed by later terminal/close passes.
        startupTracePaths.add(trace.sessionTracePath);
        // End-to-end open budget (G1-1): armed at setup entry so it covers the previous-close wait,
        // base connect, proxy/patch activation AND dispatch→ready. It bounds ONLY this open's own
        // wait: on expiry settleOpen fails this generation, while the shared single-flight base
        // connect keeps running with its own SDK timeout (fix-r4 rework, C2 — a caller's budget must
        // not shorten a shared operation). The prev-close wait below is capped by the remaining budget
        // because it is this open's own wait, not a shared operation. The timer lives until a settlement
        // point clears it; it is unref'd and owned by the record so close() never leaks it.
        const budgetDeadline = Date.now() + openSetupTimeoutMs;
        const budgetTimer = setTimeout(() => {
          record.ownedTimers.delete(budgetTimer);
          record.openBudgetTimer = null;
          if (closed || record.phase !== "opening") return;
          const dispatched = record.openDispatched;
          const reason = `会话打开超时：${openSetupTimeoutMs}ms 端到端预算耗尽仍未就绪（sessionId=${record.sessionId}）`;
          // Defer Layer A cleanup when dispatched: the inner child may still be alive; auto-close
          // confirmation (or connection close) schedules it after the process is gone.
          settleOpen(record, { kind: "failed", emitFailed: true, message: reason, deferEphemeralCleanup: dispatched });
          // I3 tombstone: swallow any late inner terminal for the failed open request.
          requestRegistry.set(record.openRequestId, {
            sessionId: record.sessionId,
            routeToken: record.routeToken,
            kind: "open",
            settled: true,
          });
          if (dispatched) startAutoClose(record);
        }, openSetupTimeoutMs);
        budgetTimer.unref?.();
        record.openBudgetTimer = budgetTimer;
        record.ownedTimers.add(budgetTimer);
        logSessionOpenStarted(record, input.config.model);
        try {
          // 修正 2: wait for the previous generation to confirm closed before dispatching a new open.
          // Bounded (G1-1): if the previous generation's close confirmation never arrives, fail honestly
          // within closeWaiterTimeoutMs instead of hanging. The wait is self-contained: it always ends via
          // wake (every previous-generation removal path wakes waiters) or its own timeout, both clearing
          // the timer and removing the waiter, so it is deliberately NOT in ownedTimers (clearing it without
          // resolving would strand this suspended setup).
          const prev = awaitingCloseById.get(record.sessionId);
          if (prev && prev !== record) {
            // Cap the previous-close wait by the remaining end-to-end budget (fix-r4 D1): it must not
            // outlive the single overall deadline.
            const waitTimeoutMs = Math.min(closeWaiterTimeoutMs, Math.max(1, budgetDeadline - Date.now()));
            const wait = await new Promise<{ ok: boolean; timedOut: boolean }>((resolve) => {
              let done = false;
              const finish = (ok: boolean, timedOut: boolean) => {
                if (done) return;
                done = true;
                clearTimeout(waitTimer);
                const idx = prev.closeWaiters.indexOf(waiter);
                if (idx !== -1) prev.closeWaiters.splice(idx, 1);
                resolve({ ok, timedOut });
              };
              const waiter = (waiterOk: boolean) => finish(waiterOk, false);
              const waitTimer = setTimeout(() => finish(false, true), waitTimeoutMs);
              waitTimer.unref?.();
              prev.closeWaiters.push(waiter);
            });
            trace.prevCloseDonePerf = performance.now();
            if (closed || record.phase !== "opening") {
              await abortClosedOpen(record);
              return;
            }
            if (!wait.ok) {
              settleOpen(record, {
                kind: "failed",
                emitFailed: true,
                message: wait.timedOut
                  ? `等待上一代次关闭确认超时（${waitTimeoutMs}ms），无法重开会话 ${record.sessionId}`
                  : `上一代次关闭失败或连接已关闭，无法重开会话 ${record.sessionId}`,
              });
              return;
            }
          }
          if (trace.prevCloseDonePerf === null) trace.prevCloseDonePerf = performance.now();
          // v0.7.4: validate an explicit model against the managed suppliers BEFORE the (possibly
          // tens of seconds long) inner connect. A stale id (renamed/disabled supplier) is remapped
          // to the same model under an enabled supplier; with no such model the open fails at once
          // with an actionable reason instead of dsh's late `unknown model option`.
          if (options.supplierStore) {
            // Reserve the patch path before the first await so close() during a suspended
            // ensureLoaded() can release exactly the same key; a successful overlay reuses it.
            record.reservedPatchPath = resolveSessionPatchFilePath(resolvedPatchDir, record.routeToken);
            record.reservedPatchKey = normalizePatchPathKey(record.reservedPatchPath);
            activePatchFiles.add(record.reservedPatchKey);
            try {
              await options.supplierStore.ensureLoaded();
            } catch (err) {
              if (closed || record.phase !== "opening") {
                await abortClosedOpen(record);
                return;
              }
              trace.loadDonePerf = performance.now();
              failManagedOpen(record, "托管供应商配置加载失败", err);
              return;
            }
            if (closed || record.phase !== "opening") {
              await abortClosedOpen(record);
              return;
            }
            if (options.supplierStore.hasActiveManagedSuppliers()) {
              const requested = typeof input.config.model === "string" ? input.config.model : undefined;
              const selection = checkManagedModelSelection(options.supplierStore.getDocument(), requested);
              if (selection.kind === "malformed") {
                // 早于 ensureInner() 零进程开销快速失败（真实线上案例 [tokenplan,qwen4-max]）。
                trace.loadDonePerf = performance.now();
                failManagedOpen(record, malformedModelMessage(selection.raw));
                return;
              }
              if (selection.kind === "missing") {
                trace.loadDonePerf = performance.now();
                failManagedOpen(
                  record,
                  `所选模型 ${oneLine(requested, 120)} 已不在任何启用的托管供应商中（供应商可能已改名、停用或移除该模型），请在会话中重新选择模型`,
                );
                return;
              }
              if (selection.kind === "remapped") {
                console.info(
                  `[dsh-orchestrator] session ${oneLine(record.sessionId, 80)} model ${oneLine(requested, 120)} is no longer offered; using ${oneLine(selection.modelId, 120)} (same model).`,
                );
                input = { ...input, config: { ...input.config, model: selection.modelId } };
              }
            }
          }
          trace.loadDonePerf = performance.now();

          let innerConn: ProviderConnection;
          // R96-B: distinguish a prewarmed activeInner hit (≈0 wait for this open) from joining an
          // in-flight prewarm / cold-starting a probe (remaining or full synchronous wait).
          const innerWasPrewarmed = activeInner !== null;
          const probeWaitStartedPerf = performance.now();
          try {
            innerConn = await ensureInner();
          } catch (err) {
            const probeWaitDonePerf = performance.now();
            trace.probeDonePerf = probeWaitDonePerf;
            trace.probeConnectMs = innerWasPrewarmed ? 0 : Math.max(0, Math.round(probeWaitDonePerf - probeWaitStartedPerf));
            if (closed || record.phase !== "opening") {
              await abortClosedOpen(record);
              return;
            }
            settleOpen(record, { kind: "failed", emitFailed: true, message: errorMessage(err) });
            return;
          }
          trace.probeDonePerf = performance.now();
          trace.probeConnectMs = innerWasPrewarmed ? 0 : Math.max(0, Math.round(trace.probeDonePerf - probeWaitStartedPerf));
          if (closed || record.phase !== "opening") {
            await abortClosedOpen(record);
            return;
          }

          const strippedSettings = (stripKey(input.config.settings, AUTO_ACCEPT_KEY) ?? {}) as typeof input.config.settings;
          const strippedProviderOptions = stripOptionalRecordKey(input.config.providerOptions, AUTO_ACCEPT_KEY);
          // v0.7.3: record.autoAccept was initialized from input.config at record creation and may
          // already carry a confirmed opening-phase toggle — do NOT re-derive it here.
          record.activeSupplier = supplierFromModelId(input.config.model);

          let useManagedStore = Boolean(options.supplierStore?.hasActiveManagedSuppliers());
          let proxyBaseUrl: string | null = null;
          try {
            proxyBaseUrl = (await options.proxy.ensureStarted()).baseUrl;
          } catch (err) {
            trace.proxyDonePerf = performance.now();
            if (closed || record.phase !== "opening") {
              await abortClosedOpen(record);
              return;
            }
            if (useManagedStore) {
              failManagedOpen(record, "本地上游代理启动失败", err);
              return;
            }
            console.warn(
              `[dsh-orchestrator] Local upstream proxy unavailable; falling back to direct connection for session ${record.sessionId}: ${sanitizeLogText(errorMessage(err))}`,
            );
          }
          trace.proxyDonePerf ??= performance.now();
          if (closed || record.phase !== "opening") {
            await abortClosedOpen(record);
            return;
          }

          const effectiveDshHome =
            nonEmptyEnvValue(options.dshHome) ??
            nonEmptyEnvValue(input.config.env.DSH_HOME) ??
            nonEmptyEnvValue(baseEnv.DSH_HOME);
          const nextEnv: Record<string, string> = { ...input.config.env };
          if (isElectronHost) {
            if (
              !hasEnvKeyCaseInsensitive(baseEnv, "ELECTRON_RUN_AS_NODE") &&
              !hasEnvKeyCaseInsensitive(input.config.env, "ELECTRON_RUN_AS_NODE")
            ) {
              nextEnv.DSH_ORCH_STRIP_ELECTRON_ENV = "1";
            }
            deleteEnvKeyCaseInsensitive(nextEnv, "ELECTRON_RUN_AS_NODE");
            nextEnv.ELECTRON_RUN_AS_NODE = "1";
          }
          // Session-level env contract (TASK-J2 BLOCKER-1 fix — single authoritative entry):
          // the SDK spawns session processes with env: { ...launch.env, ...config.env }
          // (@getpaseo/plugin acp-internal/connection.js, AcpRuntime.start). A spread merge
          // only OVERRIDES keys present in config.env — DELETING a key here can never remove
          // the connection-level DSH_ORCH_EPHEMERAL_PROBE="1" that wrappedEnv carries for
          // probe/catalog launches (fail-unsafe). Every session-level launch — persisted,
          // resumed, or no-patch direct fallback — therefore gets an explicit PROBE="0";
          // only a genuinely ephemeral generation gets SESSION="1". Stale host-provided
          // variants (any casing) are stripped first so exactly one canonical key per flag
          // survives the merge. The probe-only image boost flag is neutralized the same way:
          // session launches must report honest capabilities (patched sessions never boost;
          // a fallback session must not claim the managed image capability). Overlay extraEnv
          // only ever carries DSH_ORCH_PROXY_KEY, so nothing below re-introduces these flags.
          deleteEnvKeyCaseInsensitive(nextEnv, "DSH_ORCH_EPHEMERAL_PROBE");
          deleteEnvKeyCaseInsensitive(nextEnv, "DSH_ORCH_EPHEMERAL_SESSION");
          deleteEnvKeyCaseInsensitive(nextEnv, "DSH_ORCH_ALLOW_PROBE_IMAGE");
          nextEnv.DSH_ORCH_EPHEMERAL_PROBE = "0";
          nextEnv.DSH_ORCH_EPHEMERAL_SESSION = record.ephemeral ? "1" : "0";
          nextEnv.DSH_ORCH_ALLOW_PROBE_IMAGE = "0";
          // R96: this generation's real-session launcher reports its own PIDs/timings via a
          // per-generation side-channel file; strip stale host variants, then set canonical.
          deleteEnvKeyCaseInsensitive(nextEnv, DSH_STARTUP_TRACE_ENV);
          if (trace.sessionTracePath) nextEnv[DSH_STARTUP_TRACE_ENV] = trace.sessionTracePath;
          if (record.ephemeral) {
            record.ephemeralDshHome = effectiveDshHome ?? null;
          }

          if (proxyBaseUrl !== null) {
            useManagedStore = Boolean(options.supplierStore?.hasActiveManagedSuppliers());
            try {
              if (useManagedStore && options.supplierStore) {
                const overlay = await buildManagedSessionPatchOverlay({
                  routeToken: record.routeToken,
                  proxyBaseUrl,
                  document: options.supplierStore.getDocument(),
                  secrets: options.supplierStore.getSecretsSnapshot(),
                  selectedModelId: typeof input.config.model === "string" ? input.config.model : undefined,
                  dshHome: effectiveDshHome,
                  env: { ...baseEnv, ...input.config.env },
                  patchDir: resolvedPatchDir,
                });
                if (closed || record.phase !== "opening") {
                  await abortClosedOpen(record, overlay.patchFilePath);
                  return;
                }
                if (overlay.patchFilePath && overlay.routes.size > 0) {
                  record.patchFilePath = overlay.patchFilePath;
                  record.launchImageCapable = overlay.acpDefaultImageCapable;
                  record.registeredSuppliers = new Set(overlay.routes.keys());
                  options.proxy.registerSessionRoutes(record.routeToken, record.sessionId, overlay.routes);
                  retainRecordPinnedSecrets(record, overlay.pinnedSecrets);
                  nextEnv.DSH_ORCH_PATCH_FILE = overlay.patchFilePath;
                  Object.assign(nextEnv, overlay.extraEnv);
                } else {
                  trace.configDonePerf = performance.now();
                  failManagedOpen(
                    record,
                    `托管供应商配置未生成有效路由${overlay.skippedReason ? `（${overlay.skippedReason}）` : ""}`,
                  );
                  return;
                }
              } else {
                const overlay = await buildSessionPatchOverlay({
                  routeToken: record.routeToken,
                  proxyBaseUrl,
                  dshHome: effectiveDshHome,
                  env: { ...baseEnv, ...input.config.env },
                  patchDir: resolvedPatchDir,
                });
                if (closed || record.phase !== "opening") {
                  await abortClosedOpen(record, overlay.patchFilePath);
                  return;
                }
                if (overlay.patchFilePath && overlay.routes.size > 0) {
                  record.patchFilePath = overlay.patchFilePath;
                  options.proxy.registerSessionRoutes(record.routeToken, record.sessionId, overlay.routes);
                  nextEnv.DSH_ORCH_PATCH_FILE = overlay.patchFilePath;
                }
              }
            } catch (err) {
              if (closed || record.phase !== "opening") {
                await abortClosedOpen(record);
                return;
              }
              trace.configDonePerf = performance.now();
              if (useManagedStore) {
                failManagedOpen(record, "托管会话补丁构建失败", err);
                return;
              }
            console.warn(
              `[dsh-orchestrator] Failed to build proxy patch overlay; falling back to direct connection for session ${record.sessionId}: ${sanitizeLogText(redactHomePath(errorMessage(err)))}`,
            );
            }
          } else if (record.reservedPatchKey !== null) {
            // Non-managed direct fallback: no patch file will be created, so release the
            // pre-reserved key instead of leaking it into activePatchFiles.
            activePatchFiles.delete(record.reservedPatchKey);
            record.reservedPatchKey = null;
            record.reservedPatchPath = null;
          }

          if (useManagedStore && proxyBaseUrl === null) {
            trace.configDonePerf = performance.now();
            failManagedOpen(record, "本地上游代理不可用");
            return;
          }
          if (closed || record.phase !== "opening") {
            await abortClosedOpen(record);
            return;
          }

          if (trace.configDonePerf === null) trace.configDonePerf = performance.now();
          record.openDispatched = true;
          if (deferredMode) hasDispatchedManagedSession = true;
          try {
            // v0.7.2 leak fix: providerOptions MUST be destructured out as well. When the host
            // sends only `{ auto_accept: true }`, strippedProviderOptions is undefined and the
            // conditional spread below adds nothing — leaving the ORIGINAL providerOptions in
            // restConfig would leak auto_accept (and any other host option) into the inner ACP.
            const { thinkingOption: requestedThinking, providerOptions: _ignoredProviderOptions, ...restConfig } = input.config;
            const managedModelId = useManagedStore && options.supplierStore
              ? effectiveManagedModelId(
                  options.supplierStore.getDocument(),
                  typeof input.config.model === "string" ? input.config.model : undefined,
                )
              : null;
            // dsh 0.3.0 exposes no `thought_level` for non-thinking managed models
            // (`reasoningEfforts: false`). Omit thinkingOption entirely for them — never forward
            // the legacy "off"/""/null nor an engine-resolved concrete level (e.g. the "max"
            // fallback) — so the inner session runs without a reasoning option. Thinking managed
            // models without an explicit level still get the catalog's advertised default.
            const nonThinkingManaged = managedModelId !== null && options.supplierStore!.isNonThinkingManagedModel(managedModelId);
            const thinkingOption = nonThinkingManaged
              ? undefined
              : managedModelId !== null && options.supplierStore
                ? (options.supplierStore.resolveThinkingOptionFor(managedModelId, requestedThinking) ?? undefined)
                : typeof requestedThinking === "string" && requestedThinking.length > 0
                  ? requestedThinking
                  : undefined;
            await innerConn.send({
              ...input,
              config: {
                ...restConfig,
                ...(typeof thinkingOption === "string" && thinkingOption.length > 0 ? { thinkingOption } : {}),
                env: nextEnv,
                settings: strippedSettings,
                ...(strippedProviderOptions !== undefined ? { providerOptions: strippedProviderOptions } : {}),
              },
            });
            trace.dispatchDonePerf = performance.now();
          } catch (err) {
            if (trace.dispatchDonePerf === null) trace.dispatchDonePerf = performance.now();
            if (closed || record.phase !== "opening") {
              await abortClosedOpen(record);
              return;
            }
            settleOpen(record, { kind: "failed", emitFailed: true, message: errorMessage(err) });
          }
        } catch (err) {
          if (closed || record.phase !== "opening") {
            await abortClosedOpen(record);
            return;
          }
          settleOpen(record, { kind: "failed", emitFailed: true, message: errorMessage(err) });
        }
      };

      // ---- host input entry ----
      const send = async (input: ProviderInput): Promise<void> => {
        if (closed) {
          throw new Error("Managed DSH provider connection is closed.");
        }
        if (input.type === "catalog") {
          if (options.supplierStore) {
            await options.supplierStore.ensureLoaded();
            if (closed) return;
          }
          if (options.supplierStore?.hasActiveManagedSuppliers()) {
            const catalog = sanitizeProviderCatalog(options.supplierStore.buildProviderCatalog());
            queueMicrotask(() => {
              if (closed) return;
              emitToAll({ type: "catalog", requestId: input.requestId, catalog });
              options.onProcessFinished?.();
            });
            return;
          }
        }

        // Pure auto_accept configure settles locally in every phase (never touches inner).
        if (input.type === "session.configure") {
          const { nextAutoAccept, hasOtherChanges } = prepareConfigure(input);
          if (!hasOtherChanges) {
            applyLocalAutoAccept(input, sessionsById.get(input.sessionId), nextAutoAccept);
            return;
          }
        }

        if (input.type === "session.open") {
          if (sessionsById.has(input.sessionId)) {
            // SDK contract (acp-internal/connection.js:199-200): a duplicate open of a registered id
            // is rejected synchronously ("Session already exists"). Mirror that as a send rejection,
            // which is a legitimate single settlement (I3) and avoids attributing a local failure
            // event to the live generation.
            throw new Error(`拒绝重复打开会话 ${input.sessionId}：该会话已存在或正在打开`);
          }
          const generation = (generationCounterBySession.get(input.sessionId) ?? 0) + 1;
          generationCounterBySession.set(input.sessionId, generation);
          // Layer A ephemerality decision (single authoritative point): a throwaway session is
          // `persist: false` AND NOT a resume. An incoming persistence handle means the host is
          // reopening an existing native session — never ephemeral, even with persist:false.
          const isResuming = input.persistence !== undefined && input.persistence !== null;
          const ephemeral = input.config.persist === false && !isResuming;
          let resolveOpenSend!: () => void;
          const openSendGate = new Promise<void>((resolve) => { resolveOpenSend = resolve; });
          const record: SessionRecord = {
            sessionId: input.sessionId,
            routeToken: randomUUID(),
            generation,
            phase: "opening",
            openRequestId: input.requestId,
            openDispatched: false,
            openSettled: false,
            openOutcome: "pending",
            seenOpened: false,
            seenReady: false,
            closeRequested: false,
            closeRequestIds: [],
            interruptRequestIds: [],
            pendingWhileOpening: [],
            pendingConfigRequests: new Map(),
            pendingPromptClientMessageIds: new Set(),
            pendingCloseRequestIds: new Set(),
            pendingInterruptRequestIds: new Set(),
            autoClose: null,
            awaitingInnerClosed: false,
            suppressClosedEventOnConfirm: false,
            fallbackCloseTimer: null,
            ownedTimers: new Set(),
            openStartedAt: Date.now(),
            startupTrace: {
              startedPerf: performance.now(),
              setupEnteredPerf: null,
              prevCloseDonePerf: null,
              loadDonePerf: null,
              probeDonePerf: null,
              probeConnectMs: null,
              proxyDonePerf: null,
              configDonePerf: null,
              dispatchDonePerf: null,
              openedPerf: null,
              summaryEmitted: false,
              terminalFinalized: false,
              terminalOutcome: null,
              sessionTracePath: null,
            },
            openSendGate,
            releaseOpenSendGate: resolveOpenSend,
            openBudgetTimer: null,
            closeWaiters: [],
            patchFilePath: null,
            reservedPatchPath: null,
            reservedPatchKey: null,
            activeSupplier: "",
            activeModelId: typeof input.config.model === "string" ? input.config.model : "",
            launchImageCapable: null,
            innerOpenedCapabilities: null,
            // v0.7.3 race fix: initialize autoAccept from the open config AT RECORD CREATION.
            // openSetup resumes asynchronously after ensureInner(); a pure auto_accept configure
            // confirmed during `opening` (applyLocalAutoAccept) must not be overwritten when the
            // setup later re-reads the original input.config.
            autoAccept: extractAutoAcceptValue(input.config.providerOptions, input.config.settings) ?? false,
            autoApprovedPermissionIds: new Set(),
            hasExplicitToolPolicy: input.config.toolPolicy !== undefined,
            lastConfig: null,
            activeTurnId: null,
            lastTurnErrorText: "",
            lastTurnFailed: false,
            activeTurnStartedAt: null,
            registeredSuppliers: null,
            resourcesReleased: false,
            pinnedSecretsRelease: null,
            queueTail: Promise.resolve(),
            ephemeral,
            ephemeralNativeSessionId: null,
            ephemeralDshHome: null,
            ephemeralCleaned: false,
          };
          sessionsById.set(input.sessionId, record);
          requestRegistry.set(input.requestId, { sessionId: input.sessionId, routeToken: record.routeToken, kind: "open" });
          const slot = enqueueSession(record, () => openSetup(record, input));
          // A fresh open completes its dispatch within send() (tests read sentToInner right after
          // await). A reopen that must wait for the previous generation's session.closed (修正 2)
          // cannot complete synchronously: the real host tracks open completion via the session.ready
          // event (plugin-provider.js openSession awaits `ready`, not send()), so send() returns once
          // the open is queued and the dispatch proceeds asynchronously when the previous gen closes.
          // R96 hardening (R3): race the setup slot against the generation's terminal gate. A
          // budget timeout / abort / confirm / close releases the gate even when openSetup stays
          // suspended on a never-settling store/proxy await, so send(session.open) can never hang
          // permanently for any attempt (first, concurrent second, or after a failed validation).
          const mustWaitPrevClose = awaitingCloseById.has(input.sessionId);
          const deferredBeforeFirstDispatch = deferredMode && !hasDispatchedManagedSession;
          if (activeInner && !mustWaitPrevClose && !deferredBeforeFirstDispatch) {
            await Promise.race([slot, record.openSendGate]);
          }
          return;
        }

        if (input.type === "session.close" || input.type === "session.interrupt") {
          const record = sessionsById.get(input.sessionId);
          if (record && record.phase === "opening") {
            // Synchronous park (bypasses the async open setup queue) so a close/interrupt issued
            // while open is suspended returns immediately and stays pending until the open settles.
            if (input.type === "session.close") {
              record.closeRequested = true;
              record.closeRequestIds.push(input.requestId);
            } else {
              record.interruptRequestIds.push(input.requestId);
            }
            return;
          }
          if (record && record.phase === "open") {
            const slot = enqueueSession(record, () => forwardOpenPhaseInput(record, input));
            if (activeInner) await slot;
            return;
          }
          if (record && record.phase === "closing") {
            if (input.type === "session.close") {
              record.closeRequestIds.push(input.requestId); // idempotent merge, settled at closed
            } else {
              completeRequest(input.requestId);
            }
            return;
          }
          completeRequest(input.requestId); // no live generation: idempotent
          return;
        }

        if (
          input.type === "session.configure" ||
          input.type === "session.prompt" ||
          input.type === "session.permission"
        ) {
          const record = sessionsById.get(input.sessionId);
          if (record && record.phase === "opening") {
            record.pendingWhileOpening.push(input); // 修正 1: gate until this generation's ready
            return;
          }
          if (record && record.phase === "open") {
            const slot = enqueueSession(record, () => forwardOpenPhaseInput(record, input));
            if (activeInner) await slot;
            return;
          }
          settleNonOpenInput(record, input);
          return;
        }

        // Connection-level channel: catalog / sessions / request.cancel.
        const slot = enqueueConnection(async () => {
          if (closed) return;
          let inner: ProviderConnection;
          try {
            inner = await ensureInner();
          } catch (err) {
            if (closed) return;
            if (input.type === "catalog" || input.type === "sessions") options.onProcessFinished?.();
            emitDeferredSendFailure(input, err);
            return;
          }
          if (closed) return;
          if (input.type === "catalog" || input.type === "sessions") {
            transientRequests.add(input.requestId);
            requestRegistry.set(input.requestId, { sessionId: "", routeToken: "", kind: "transient" });
          }
          try {
            await inner.send(input);
          } catch (err) {
            if (input.type === "catalog" || input.type === "sessions") {
              transientRequests.delete(input.requestId);
              requestRegistry.delete(input.requestId);
              options.onProcessFinished?.();
            }
            if (closed) return;
            emitDeferredSendFailure(input, err);
          }
        });
        if (activeInner) await slot;
      };

      const onEvent = (listener: (event: ProviderEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };

      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        // R138 r2 D2: stop any in-flight internal SDK-retire timers/registry entries; the original
        // host close request is settled by the connection-close sweep below.
        for (const state of [...closeRetireByRecord.values()]) forgetCloseRetireState(state);
        closeRetireByRecord.clear();
        closeRetireByRequestId.clear();
        // R96 hardening (R1/R2): delete every known session/probe trace path immediately, even
        // while a prewarm probe or an opening child is still pending. Paths stay in the connection
        // set so finishCleanup and a late probe settle retry idempotently for late launcher writes.
        cleanupAllStartupTraceFiles();
        // Settle every outstanding host request BEFORE clearing listeners (I3). Include generations
        // retired by an unconfirmed auto-close error (fix-r4 D2) so their deferred Layer A is swept.
        const allRecords = [...sessionsById.values(), ...awaitingCloseById.values(), ...pendingTerminalCleanups];
        const settledHere = new Set<string>();
        const failOnce = (reqId: string, msg: string) => {
          if (settledHere.has(reqId)) return;
          settledHere.add(reqId);
          failRequest(reqId, msg);
        };
        for (const record of allRecords) {
          logSessionClosed(record, "connection-close");
          clearRecordTimers(record);
          settleParkedCancelRequests(record);
          settlePendingWhileOpeningFailed(record);
          if (!record.openSettled) {
            failOnce(record.openRequestId, "连接已关闭");
            record.openSettled = true;
          }
          // Latch the open outcome so a setup coroutine resumed after close cannot re-settle.
          if (record.openOutcome === "pending") record.openOutcome = "failed";
          record.releaseOpenSendGate();
          finalizeGenerationStartup(record, terminalStartupOutcome(record), performance.now());
          for (const reqId of record.pendingConfigRequests.keys()) failOnce(reqId, "连接已关闭");
          record.pendingConfigRequests.clear();
          for (const cmid of record.pendingPromptClientMessageIds) failPrompt(record.sessionId, cmid, "连接已关闭");
          record.pendingPromptClientMessageIds.clear();
          for (const reqId of record.pendingCloseRequestIds) failOnce(reqId, "连接已关闭");
          record.pendingCloseRequestIds.clear();
          for (const reqId of record.pendingInterruptRequestIds) failOnce(reqId, "连接已关闭");
          record.pendingInterruptRequestIds.clear();
          wakeCloseWaiters(record, false, "连接已关闭");
        }
        for (const reqId of transientRequests) failOnce(reqId, "连接已关闭");
        transientRequests.clear();
        // Sweep registry for host CLOSE requests whose generation was already removed (session.closed
        // arrived but request.completed(close) never did): still settle once. Other kinds are handled
        // by the record loop above or deleted on settlement.
        for (const [reqId, owner] of requestRegistry) {
          if (owner.kind !== "close" || owner.settled) continue;
          failOnce(reqId, "连接已关闭");
        }
        requestRegistry.clear();
        promptRegistry.clear();
        unsubscribeInner?.();
        unsubscribeInner = null;
        listeners.clear();
        generationCounterBySession.clear();
        const finishCleanup = async () => {
          // R96 hardening (R1/R2): second idempotent pass after the bounded inner-close wait has
          // completed; launchers that wrote a first packet after close() started are reclaimed.
          cleanupAllStartupTraceFiles();
          for (const record of allRecords) releaseRecordResources(record, true);
          // Layer A: runs only AFTER closeInnerOnce / the bounded inner-close race, i.e. once
          // the inner DSH child processes have exited (Windows file-lock safety). Sweep every
          // still-registered ephemeral generation that no terminal event cleaned yet; the
          // per-record latch keeps this idempotent with earlier trigger points.
          for (const record of allRecords) scheduleEphemeralSessionCleanup(record);
          // Bounded wait (2s, same order as the inner-close race below) so a stuck cleanup
          // can never hang connection close; residue left behind is handled by the next pass.
          const cleanupSnapshot = [...pendingCleanups];
          if (cleanupSnapshot.length > 0) {
            let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
            const cleanupTimeout = new Promise<void>((resolve) => {
              cleanupTimer = setTimeout(resolve, 2_000);
              cleanupTimer.unref?.();
            });
            await Promise.race([Promise.allSettled(cleanupSnapshot).then(() => undefined), cleanupTimeout]);
            if (cleanupTimer) clearTimeout(cleanupTimer);
          }
          for (const record of allRecords) {
            removeRecordMaps(record);
            releaseRecordPinnedSecrets(record);
          }
          for (const record of [...pendingSecretReleaseRecords]) {
            releaseRecordPinnedSecrets(record);
          }
          pendingSecretReleaseRecords.clear();
          sessionsById.clear();
          awaitingCloseById.clear();
          pendingTerminalCleanups.clear();
          options.onProcessFinished?.();
        };
        if (activeInner) {
          // Bounded close (same 2s ceiling as the inFlight path below): a hung
          // inner.close() must never block plugin unload. closeInnerOnce is
          // idempotent and swallows errors, so abandoning the race is safe.
          const settle = closeInnerOnce(activeInner);
          let closeTimer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<void>((resolve) => {
            closeTimer = setTimeout(resolve, 2_000);
            closeTimer.unref?.();
          });
          try {
            await Promise.race([settle, timeout]);
          } finally {
            if (closeTimer) clearTimeout(closeTimer);
            await finishCleanup();
          }
          return;
        }
        const inFlight = innerPromise;
        if (inFlight) {
          const settle = inFlight.then(
            (c) => closeInnerOnce(c),
            () => undefined,
          );
          let closeTimer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<void>((resolve) => {
            closeTimer = setTimeout(resolve, 2_000);
            closeTimer.unref?.();
          });
          await Promise.race([settle, timeout]);
          if (closeTimer) clearTimeout(closeTimer);
        }
        await finishCleanup();
      };

      // When suppliers are managed by the plugin store, return static deferred capabilities
      // immediately so connect()/catalog discovery never wait for DSH. R96-B: the real capability
      // probe is still started non-blockingly in the background right here (the host calls
      // connect() during its plugin-provider registration/catalog warm-up), so it can complete
      // while the plugin is idle instead of inside the user's first session.open.
      if (options.supplierStore?.hasActiveManagedSuppliers()) {
        deferredMode = true;
        advertisedCapabilitiesSet = new Set(deferredCapabilities);
        // Single-flight with the first open (ensureInner shares innerPromise). The rejection is
        // already logged (redacted/capped/throttled) and innerPromise is reset by ensureInner's
        // rejection handler; this catch only consumes it so it can never be unhandledRejection.
        void ensureInner("prewarm").catch(() => undefined);
        return {
          version: 1,
          capabilities: deferredCapabilities,
          send,
          onEvent,
          close,
        };
      }

      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const graceExpired = new Promise<"grace">((resolve) => {
        graceTimer = setTimeout(() => resolve("grace"), connectGraceMs);
        graceTimer.unref?.();
      });

      const initialInnerOutcome = ensureInner().then(
        (inner) => ({ kind: "inner" as const, inner }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      let raced:
        | { kind: "inner"; inner: ProviderConnection }
        | { kind: "error"; error: unknown }
        | { kind: "grace" };
      try {
        raced = await Promise.race([
          initialInnerOutcome,
          graceExpired.then(() => ({ kind: "grace" as const })),
        ]);
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
      }
      if (raced.kind === "error") {
        throw raced.error;
      }

      if (raced.kind === "inner") {
        // B-DSH-1: the wrapper itself can emit plugin notices even when the inner DSH connection
        // does not offer timeline.plugin; advertise it whenever the host offered it.
        const capabilities =
          hostOfferedTimelinePlugin && !raced.inner.capabilities.includes("timeline.plugin")
            ? [...raced.inner.capabilities, "timeline.plugin"]
            : raced.inner.capabilities;
        advertisedCapabilitiesSet = new Set(capabilities);
        return {
          version: raced.inner.version,
          capabilities,
          send,
          onEvent,
          close,
        };
      }

      deferredMode = true;
      advertisedCapabilitiesSet = new Set(deferredCapabilities);
      console.warn(
        `[dsh-orchestrator] dsh-managed connect exceeded ${connectGraceMs}ms grace window; switching to deferred handshake (startupTimeoutMs=${startupTimeoutMs}, cmd=${redactHomePath(baseCmd)})`,
      );
      return {
        version: 1,
        capabilities: deferredCapabilities,
        send,
        onEvent,
        close,
      };
    },
  };
}
