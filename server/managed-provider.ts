import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { runAcpProvider, type AcpTransformer, type RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderCatalogOptions,
  ProviderConfigChanges,
  ProviderConfigState,
  ProviderConnectRequest,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderLaunch,
  ProviderOptionControl,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { DSH_LAUNCHER_SOURCE, ensureLauncherFile } from "./dsh-launcher.ts";
import {
  buildManagedSessionPatchOverlay,
  buildSessionPatchOverlay,
  cleanupPatchFile,
  defaultPatchDir,
  normalizePatchPathKey,
  resolveSessionPatchFilePath,
} from "./dsh-patch.ts";
import {
  canonicalCodeForFailureKind,
  formatHttpFailureTag,
  type StructuredUpstreamFailure,
} from "./errors.ts";
import { MANAGED_DSH_PROVIDER_ID, parseDshModelEntry } from "./models.ts";
import type { SupplierStore } from "./supplier-store.ts";
import type { LocalUpstreamProxy, SessionUpstreamFailure } from "./upstream-proxy.ts";

export { DSH_LAUNCHER_SOURCE };

/**
 * The SDK's `ProviderRegistration` plus the newer `catalogRefresh` hint. The
 * installed SDK does not declare `catalogRefresh` yet, so it is carried as an
 * intersection; newer Paseo reads it to disable periodic background catalog
 * polling, older Paseo ignores the extra field.
 */
export type ManagedDshProviderRegistration = ProviderRegistration & {
  catalogRefresh?: "background" | "on_demand";
};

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

interface ManagedSessionState {
  routeToken: string;
  patchFilePath: string | null;
  activeSupplier: string;
  autoAccept: boolean;
  lastConfig: ProviderConfigState | null;
  activeTurnId: string | null;
  lastTurnErrorText: string;
  activeTurnStartedAt: number | null;
  /**
   * Supplier ids registered into the proxy at session open (managed mode). `null` in non-managed
   * mode. Used to reject an in-place `session.configure` switch to a supplier hot-added to the store
   * after this session opened — such a supplier has no route/patch in this session and requires a
   * new session to load. Legitimate switches between already-registered suppliers are unaffected.
   */
  registeredSuppliers: ReadonlySet<string> | null;
}

interface PendingConfigUpdate {
  sessionId: string;
  pendingAutoAccept?: boolean;
  pendingSupplier?: string;
}

/**
 * Single-flight bookkeeping for a `session.open` that has been dispatched to the inner SDK but
 * has not produced `session.ready` / `request.completed` yet. Close/interrupt requests arriving
 * during this window are parked here instead of hitting a not-yet-ready session ("Unknown session").
 *
 * `closeRequested` is set ONLY by `session.close` and means "terminate the session once it opens".
 * `session.interrupt` never sets it: an interrupt must not kill the session, so its request ids are
 * parked separately and acknowledged (request.completed) once the open settles, keeping the session
 * alive for further conversation.
 */
interface OpeningSessionState {
  /**
   * Generation token minted at `session.open` entry, shared with the `ManagedSessionState` it
   * becomes. Lets cleanup distinguish this opening from a same-id session reopened later, so a late
   * `session.closed` for the old generation cannot tear down the new one.
   */
  routeToken: string;
  requestId: string;
  closeRequested: boolean;
  closeRequestIds: string[];
  interruptRequestIds: string[];
  /**
   * Fallback auto-close timer armed on `session.opened` while a close is parked. The real SDK
   * registers the session (`sessions.set`) only between `opened` and `ready`, so closing right
   * after `opened` races registration ("Unknown session" -> zombie child). `session.ready`
   * clears this timer and closes immediately; SDK fakes that emit only `opened` rely on it.
   */
  fallbackCloseTimer?: ReturnType<typeof setTimeout>;
}

// Bounded backoff for the auto-close send: right after opened/ready the inner SDK may briefly
// still reject session.close with "Unknown session" while it finishes registering the session.
const AUTO_CLOSE_RETRY_DELAYS_MS: readonly number[] = [100, 150, 200, 300, 400];

const AUTO_ACCEPT_KEY = "auto_accept";

// Windows `dsh.cmd --profile acp` cold-start handshake (initialize + catalog /
// session.open) can exceed 10s under load; give it a full 60s buffer.
export const MANAGED_DSH_STARTUP_TIMEOUT_MS = 60_000;

// Grace window for the initial base connect. Kept far below Paseo's 30s IPC hard
// timeout (REQUEST_TIMEOUT_MS) so `connect` always answers before the daemon gives up.
export const MANAGED_DSH_CONNECT_GRACE_MS = 18_000;

// Capabilities advertised when the base connect is still pending (deferred handshake).
export const DEFAULT_DEFERRED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "session.configure",
  "permission",
  "prompt.image",
  "session.list",
  "session.launch_wrap",
  "request.cancel",
] as const;
const DEFAULT_DEFERRED_CAPABILITIES_SET = new Set<string>(DEFAULT_DEFERRED_CAPABILITIES);

const AUTO_ACCEPT_CONTROL: ProviderOptionControl = {
  type: "toggle",
  key: AUTO_ACCEPT_KEY,
  label: "Auto accept",
  description: "Approve tool requests without asking.",
  defaultValue: false,
};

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
export function createManagedDshProvider(options: ManagedDshProviderOptions): ManagedDshProviderRegistration {
  const resolvedPatchDir = options.patchDir ?? defaultPatchDir();
  const useManagedLauncherFile = !options.launcherPath;
  const launcherPath = options.launcherPath ?? join(resolvedPatchDir, "dsh-launcher.mjs");
  const activePatchFiles = options.activePatchFiles ?? new Set<string>();
  const createBase = options.createBaseProvider ?? runAcpProvider;
  const connectGraceMs =
    typeof options.connectGraceMs === "number" && Number.isFinite(options.connectGraceMs) && options.connectGraceMs > 0
      ? options.connectGraceMs
      : MANAGED_DSH_CONNECT_GRACE_MS;

  const dshAcpTransformer: AcpTransformer = {
    discover(catalog) {
      return sanitizeProviderCatalog(catalog);
    },
    config(state) {
      return sanitizeConfigState(state);
    },
    async configure(change, context) {
      if (change.target === "thinking" && (change.value === null || change.value === "")) {
        await context.apply({ target: "thinking", value: "" });
        return "handled";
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
      startupTimeoutMs: MANAGED_DSH_STARTUP_TIMEOUT_MS,
    },
    transformers: [dshAcpTransformer],
  });

  return {
    id: MANAGED_DSH_PROVIDER_ID,
    label: baseProvider.label,
    description: baseProvider.description,
    command: ["dsh", "--profile", "acp"],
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
        await execCommand(launch.command, ["--version"], {
          env: launch.env,
          timeout: 5_000,
          maxBuffer: 8192,
        });
        return { available: true };
      } catch (err) {
        return {
          available: false,
          diagnostic: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async connect(request: ProviderConnectRequest): Promise<ProviderConnection> {
      if (request.versions && !request.versions.includes(1)) {
        throw new Error("Managed DSH provider requires protocol version 1");
      }
      if (options.supplierStore) {
        await options.supplierStore.ensureLoaded();
      }
      if (useManagedLauncherFile) {
        await ensureLauncherFile(launcherPath);
      }
      const baseCmd = request.launch?.command ?? "dsh";
      const baseArgs = request.launch?.args ?? ["--profile", "acp"];
      const baseEnv = request.launch?.env ?? defaultEnvSnapshot();
      const isElectronHost = Boolean(process.versions.electron);
      const wrappedEnv: Record<string, string> = { ...baseEnv };
      if (isElectronHost) {
        if (wrappedEnv.ELECTRON_RUN_AS_NODE === undefined) {
          wrappedEnv.DSH_ORCH_STRIP_ELECTRON_ENV = "1";
        }
        wrappedEnv.ELECTRON_RUN_AS_NODE = "1";
      }
      const wrappedLaunch: ProviderLaunch = {
        command: process.execPath,
        args: [launcherPath, baseCmd, ...baseArgs],
        env: wrappedEnv,
      };

      const connectStartedAt = Date.now();

      const sessions = new Map<string, ManagedSessionState>();
      const openingSessions = new Map<string, OpeningSessionState>();
      const pendingOpenRequests = new Map<string, string>();
      const pendingConfigRequests = new Map<string, PendingConfigUpdate>();
      const pendingTransientRequests = new Set<string>();
      // closeRequestId -> sessionId, so an async `request.failed` for an internal auto-close can roll
      // back the expected late-close count of the right session instead of leaking it.
      const internalAutoCloseRequestIds = new Map<string, string>();
      // Per-session count of auto-closes whose `session.close` was dispatched and whose late
      // `session.closed` we still expect. The old generation is already cleaned by routeToken, so a
      // matching late `session.closed` must not run cleanup again nor kill a same-id reopened session.
      const pendingAutoClosedSessionCounts = new Map<string, number>();
      const decrementPendingAutoCloseCount = (sessionId: string): void => {
        const remaining = (pendingAutoClosedSessionCounts.get(sessionId) ?? 0) - 1;
        if (remaining > 0) pendingAutoClosedSessionCounts.set(sessionId, remaining);
        else pendingAutoClosedSessionCounts.delete(sessionId);
      };
      const listeners = new Set<(event: ProviderEvent) => void>();
      let closed = false;
      let activeInner: ProviderConnection | null = null;
      let unsubscribeInner: (() => void) | null = null;
      let innerPromise: Promise<ProviderConnection> | null = null;
      let innerClosePromise: Promise<void> | null = null;
      // Only fall back to the full default set when capabilities were not provided at all;
      // an explicit empty array is respected as an empty capability set.
      const deferredCapabilities = Array.isArray(request.capabilities)
        ? request.capabilities.filter((cap) => DEFAULT_DEFERRED_CAPABILITIES_SET.has(cap))
        : [...DEFAULT_DEFERRED_CAPABILITIES];
      let advertisedCapabilitiesSet: ReadonlySet<string> | null = null;
      let deferredMode = false;
      let queueChain: Promise<void> = Promise.resolve();
      let queuedCount = 0;
      let attemptStartedAt = connectStartedAt;

      const closeInnerOnce = (inner: ProviderConnection): Promise<void> => {
        if (!innerClosePromise) {
          innerClosePromise = inner.close().catch(() => undefined);
        }
        return innerClosePromise;
      };

      const emitToAll = (event: ProviderEvent) => {
        for (const listener of Array.from(listeners)) {
          listener(event);
        }
      };

      const completeOpeningCancelRequests = (opening: OpeningSessionState) => {
        const requestIds = [...opening.closeRequestIds, ...opening.interruptRequestIds];
        // Clear first so a second settle signal (opened -> ready) cannot double-complete a request.
        opening.closeRequestIds.length = 0;
        opening.interruptRequestIds.length = 0;
        for (const requestId of requestIds) {
          emitToAll({ type: "request.completed", requestId });
        }
      };

      /**
       * The open finished in the inner SDK but a close/interrupt was parked while it was opening:
       * forward a `session.close` to terminate the freshly spawned child, release routes/patch,
       * and complete the parked requests. The close send retries with bounded backoff because
       * the SDK may still be registering the session ("Unknown session") for a short window.
       */
      const autoCloseCanceledOpening = (
        sessionId: string,
        innerConn: ProviderConnection,
        expectedRouteToken: string,
      ) => {
        const closeRequestId = `dsh-orch-auto-close-${randomUUID()}`;
        internalAutoCloseRequestIds.set(closeRequestId, sessionId);
        pendingAutoClosedSessionCounts.set(
          sessionId,
          (pendingAutoClosedSessionCounts.get(sessionId) ?? 0) + 1,
        );
        const attemptClose = async (attempt: number): Promise<void> => {
          try {
            await innerConn.send({ type: "session.close", requestId: closeRequestId, sessionId });
          } catch (err) {
            if (closed) return;
            if (attempt < AUTO_CLOSE_RETRY_DELAYS_MS.length) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, AUTO_CLOSE_RETRY_DELAYS_MS[attempt]);
                timer.unref?.();
              });
              if (closed) return;
              await attemptClose(attempt + 1);
              return;
            }
            // Retries exhausted without delivering `session.close`: no late `session.closed` will
            // arrive for this auto-close, so roll the expected count back.
            decrementPendingAutoCloseCount(sessionId);
            internalAutoCloseRequestIds.delete(closeRequestId);
            console.warn(
              `[dsh-orchestrator] Failed to auto-close canceled opening session ${sessionId}:`,
              err,
            );
          }
        };
        void attemptClose(0);
        void cleanupSession(sessionId, expectedRouteToken);
      };

      const clearPendingForSession = (sessionId: string) => {
        for (const [reqId, sid] of pendingOpenRequests) {
          if (sid === sessionId) {
            pendingOpenRequests.delete(reqId);
          }
        }
        for (const [reqId, entry] of pendingConfigRequests) {
          if (entry.sessionId === sessionId) {
            pendingConfigRequests.delete(reqId);
          }
        }
      };

      const cleanupSession = async (sessionId: string, expectedRouteToken?: string) => {
        const opening = openingSessions.get(sessionId);
        const session = sessions.get(sessionId);

        // Generation-guarded cleanup: only touch entries belonging to `expectedRouteToken`. If the
        // id is already owned by a newer generation (same-id reopen), leave its pending records,
        // routes, failures and patch entirely untouched.
        if (expectedRouteToken !== undefined) {
          const openingMatches = opening !== undefined && opening.routeToken === expectedRouteToken;
          const sessionMatches = session !== undefined && session.routeToken === expectedRouteToken;
          if (!openingMatches && !sessionMatches) return;
          if (openingMatches && opening) {
            if (opening.fallbackCloseTimer) {
              clearTimeout(opening.fallbackCloseTimer);
              opening.fallbackCloseTimer = undefined;
            }
            openingSessions.delete(sessionId);
            completeOpeningCancelRequests(opening);
          }
          if (sessionMatches && session) {
            sessions.delete(sessionId);
            options.proxy.unregisterSessionRoutes(session.routeToken);
            options.proxy.clearSessionFailures(sessionId);
            if (session.patchFilePath) {
              activePatchFiles.delete(normalizePatchPathKey(session.patchFilePath));
            }
            await cleanupPatchFile(session.patchFilePath);
            options.onProcessFinished?.();
          }
          return;
        }

        // Full cleanup (no generation guard): runtime_failed / connection-level close.
        clearPendingForSession(sessionId);
        if (opening) {
          if (opening.fallbackCloseTimer) {
            clearTimeout(opening.fallbackCloseTimer);
            opening.fallbackCloseTimer = undefined;
          }
          openingSessions.delete(sessionId);
          completeOpeningCancelRequests(opening);
        }
        if (!session) return;
        sessions.delete(sessionId);
        options.proxy.unregisterSessionRoutes(session.routeToken);
        options.proxy.clearSessionFailures(sessionId);
        if (session.patchFilePath) {
          activePatchFiles.delete(normalizePatchPathKey(session.patchFilePath));
        }
        await cleanupPatchFile(session.patchFilePath);
        options.onProcessFinished?.();
      };

      const resetSessionTurnState = (session: ManagedSessionState | undefined) => {
        if (!session) return;
        session.activeTurnId = null;
        session.lastTurnErrorText = "";
        session.activeTurnStartedAt = null;
      };

      const attachInner = (inner: ProviderConnection) => {
        if (activeInner === inner) return;
        if (closed) {
          void closeInnerOnce(inner);
          return;
        }
        activeInner = inner;
        unsubscribeInner = inner.onEvent((event) => {
        if (closed) return;

        if (event.type === "catalog") {
          pendingTransientRequests.delete(event.requestId);
          emitToAll({
            ...event,
            catalog: sanitizeProviderCatalog(event.catalog),
          });
          options.onProcessFinished?.();
          return;
        }

        if (event.type === "sessions") {
          pendingTransientRequests.delete(event.requestId);
          emitToAll(event);
          options.onProcessFinished?.();
          return;
        }

        if (event.type === "session.opened" || event.type === "session.ready") {
          if (event.requestId) {
            pendingOpenRequests.delete(event.requestId);
          }
          for (const [reqId, sid] of pendingOpenRequests) {
            if (sid === event.sessionId) {
              pendingOpenRequests.delete(reqId);
            }
          }
          const opening = openingSessions.get(event.sessionId);
          if (opening) {
            if (opening.closeRequested) {
              if (event.type === "session.ready") {
                // The real SDK has completed sessions.set by ready, so the close is guaranteed to
                // be admitted now. Disarm the opened-stage fallback and terminate immediately.
                if (opening.fallbackCloseTimer) {
                  clearTimeout(opening.fallbackCloseTimer);
                  opening.fallbackCloseTimer = undefined;
                }
                emitToAll(event);
                autoCloseCanceledOpening(event.sessionId, inner, opening.routeToken);
                return;
              }
              // session.opened: the inner SDK may not have registered the session yet, so sending
              // session.close now would be rejected ("Unknown session") and leak the child. Only
              // forward the event and keep the opening parked; a 50ms fallback timer still closes
              // fakes that emit only opened and never ready.
              if (advertisedCapabilitiesSet && Array.isArray(event.capabilities)) {
                emitToAll({
                  ...event,
                  capabilities: event.capabilities.filter((cap) => advertisedCapabilitiesSet!.has(cap)),
                });
              } else {
                emitToAll(event);
              }
              if (!opening.fallbackCloseTimer) {
                opening.fallbackCloseTimer = setTimeout(() => {
                  opening.fallbackCloseTimer = undefined;
                  const current = openingSessions.get(event.sessionId);
                  if (current && current.closeRequested) {
                    autoCloseCanceledOpening(event.sessionId, inner, current.routeToken);
                  }
                }, 50);
                opening.fallbackCloseTimer.unref?.();
              }
              return;
            }
            // No close parked. Parked interrupts must NOT kill the session: acknowledge them and
            // keep the session alive for further conversation.
            if (event.type === "session.ready") {
              // Open fully settled: release the opening bookkeeping so subsequent close/interrupt
              // requests go straight to the inner SDK instead of being parked.
              openingSessions.delete(event.sessionId);
              completeOpeningCancelRequests(opening);
              emitToAll(event);
              return;
            }
            // session.opened without a parked close: acknowledge any parked interrupts now, but
            // retain openingSessions until session.ready so a close arriving in the opened -> ready
            // gap is still parked and honored instead of hitting a not-yet-ready session.
            completeOpeningCancelRequests(opening);
            if (advertisedCapabilitiesSet && Array.isArray(event.capabilities)) {
              emitToAll({
                ...event,
                capabilities: event.capabilities.filter((cap) => advertisedCapabilitiesSet!.has(cap)),
              });
            } else {
              emitToAll(event);
            }
            return;
          }
          if (event.type === "session.opened" && advertisedCapabilitiesSet && Array.isArray(event.capabilities)) {
            emitToAll({
              ...event,
              capabilities: event.capabilities.filter((cap) => advertisedCapabilitiesSet!.has(cap)),
            });
            return;
          }
          emitToAll(event);
          return;
        }

        if (event.type === "timeline.item") {
          const session = sessions.get(event.sessionId);
          if (session) {
            if (
              event.item.type === "assistant_message" &&
              "text" in event.item &&
              typeof event.item.text === "string"
            ) {
              const trimmed = event.item.text.trim();
              if (trimmed.startsWith("[System Error]")) {
                session.lastTurnErrorText = trimmed.slice(0, 500);
              }
            } else if (
              event.item.type === "error" &&
              "message" in event.item &&
              typeof event.item.message === "string" &&
              event.item.message.trim()
            ) {
              session.lastTurnErrorText = event.item.message.trim().slice(0, 500);
            }
          }
          emitToAll(event);
          return;
        }

        if (event.type === "session.config") {
          const session = sessions.get(event.sessionId);
          if (session) {
            const supplier = supplierFromModelId(event.config.model);
            if (supplier) {
              session.activeSupplier = supplier;
            }
            const enriched = enrichConfigState(event.config, session.autoAccept);
            session.lastConfig = enriched;
            emitToAll({
              ...event,
              config: enriched,
            });
            return;
          }
          emitToAll({
            ...event,
            config: sanitizeConfigState(event.config),
          });
          return;
        }

        if (event.type === "session.permission") {
          const session = sessions.get(event.sessionId);
          if (session?.autoAccept) {
            const actions = event.request.actions ?? [];
            const allowAction =
              actions.find((action) => action.id === "allow-once" && action.behavior === "allow") ??
              actions.find((action) => action.behavior === "allow");
            if (allowAction) {
              void Promise.resolve()
                .then(() =>
                  inner.send({
                    type: "session.permission",
                    sessionId: event.sessionId,
                    permissionId: event.request.id,
                    response: {
                      behavior: "allow",
                      selectedActionId: allowAction.id,
                    },
                  }),
                )
                .catch((err) => {
                  console.warn(
                    "[dsh-orchestrator] Failed to auto-approve permission on dsh-managed, falling back to Paseo prompt:",
                    err,
                  );
                  if (!closed && sessions.has(event.sessionId)) {
                    emitToAll(event);
                  }
                });
              return;
            }
          }
          emitToAll(event);
          return;
        }

        if (event.type === "session.turn") {
          const session = sessions.get(event.sessionId);
          if (event.state === "started") {
            options.proxy.clearSessionFailures(event.sessionId);
            if (session) {
              session.activeTurnId = event.turnId;
              session.lastTurnErrorText = "";
              // Anchor failure-cache consumption to this turn's start so stale/unrelated failures
              // cached before it cannot flip an already-successful turn.
              session.activeTurnStartedAt = Date.now();
            }
            emitToAll(event);
            return;
          }

          if (event.state === "canceled") {
            options.proxy.clearSessionFailures(event.sessionId);
            resetSessionTurnState(session);
            emitToAll(event);
            return;
          }

          if (event.state === "failed") {
            const structured = options.proxy.consumeLatestFailure(
              event.sessionId,
              session?.activeSupplier,
              session?.activeTurnStartedAt ?? undefined,
            );
            const lastErrText = session?.lastTurnErrorText ?? "";
            resetSessionTurnState(session);
            if (structured) {
              emitToAll({
                ...event,
                error: buildStructuredProviderError(structured, event.error?.message?.trim() || lastErrText),
              });
              return;
            }
            emitToAll(event);
            return;
          }

          if (event.state === "completed") {
            // Only consume a failure observed at/after this turn started (and prefer the active
            // supplier) so a concurrent or stale failure cannot re-judge a successful turn as failed.
            const structured = options.proxy.consumeLatestFailure(
              event.sessionId,
              session?.activeSupplier,
              session?.activeTurnStartedAt ?? undefined,
            );
            const lastErrText = session?.lastTurnErrorText ?? "";
            resetSessionTurnState(session);
            if (structured) {
              emitToAll({
                type: "session.turn",
                sessionId: event.sessionId,
                turnId: event.turnId,
                state: "failed",
                error: buildStructuredProviderError(structured, lastErrText),
              });
              return;
            }
            emitToAll(event);
            return;
          }
        }

        if (event.type === "request.completed") {
          if (internalAutoCloseRequestIds.delete(event.requestId)) return;
          pendingOpenRequests.delete(event.requestId);
          for (const [sid, opening] of openingSessions) {
            if (opening.requestId === event.requestId) {
              if (opening.closeRequested) {
                autoCloseCanceledOpening(sid, inner, opening.routeToken);
              } else {
                // Open settled via request.completed (no session.ready will follow): acknowledge any
                // parked interrupts and release the opening bookkeeping.
                completeOpeningCancelRequests(opening);
                openingSessions.delete(sid);
              }
              break;
            }
          }
          const pendingCfg = pendingConfigRequests.get(event.requestId);
          if (pendingCfg) {
            pendingConfigRequests.delete(event.requestId);
            const session = sessions.get(pendingCfg.sessionId);
            if (session) {
              if (pendingCfg.pendingSupplier) {
                session.activeSupplier = pendingCfg.pendingSupplier;
              }
              if (pendingCfg.pendingAutoAccept !== undefined) {
                session.autoAccept = pendingCfg.pendingAutoAccept;
                if (session.lastConfig) {
                  const enriched = enrichConfigState(session.lastConfig, session.autoAccept);
                  session.lastConfig = enriched;
                  emitToAll({
                    type: "session.config",
                    sessionId: pendingCfg.sessionId,
                    config: enriched,
                  });
                }
              }
            }
          }
          emitToAll(event);
          return;
        }

        if (event.type === "request.failed") {
          const failedAutoCloseSessionId = internalAutoCloseRequestIds.get(event.requestId);
          if (failedAutoCloseSessionId !== undefined) {
            internalAutoCloseRequestIds.delete(event.requestId);
            decrementPendingAutoCloseCount(failedAutoCloseSessionId);
            console.warn(
              `[dsh-orchestrator] Inner session.close failed for auto-closed opening session ${failedAutoCloseSessionId}:`,
              event.error,
            );
            return;
          }
          pendingConfigRequests.delete(event.requestId);
          const wasTransient = pendingTransientRequests.delete(event.requestId);
          const failedOpenSessionId = pendingOpenRequests.get(event.requestId);
          if (failedOpenSessionId) {
            pendingOpenRequests.delete(event.requestId);
            void cleanupSession(failedOpenSessionId);
          } else if (wasTransient) {
            options.onProcessFinished?.();
          }
          emitToAll(event);
          return;
        }

        if (event.type === "session.runtime_failed") {
          // An auto-closed old generation may terminate via runtime_failed without ever emitting
          // session.closed: roll back its expected count so residue cannot swallow a later real close.
          if (
            !sessions.has(event.sessionId) &&
            !openingSessions.has(event.sessionId) &&
            (pendingAutoClosedSessionCounts.get(event.sessionId) ?? 0) > 0
          ) {
            decrementPendingAutoCloseCount(event.sessionId);
          }
          const session = sessions.get(event.sessionId);
          const structured = options.proxy.consumeLatestFailure(event.sessionId, session?.activeSupplier);
          const lastErrText = session?.lastTurnErrorText ?? "";
          resetSessionTurnState(session);
          void cleanupSession(event.sessionId);
          if (structured) {
            emitToAll({
              ...event,
              error: buildStructuredProviderError(structured, event.error?.message?.trim() || lastErrText),
            });
            return;
          }
          emitToAll(event);
          return;
        }

        if (event.type === "session.closed") {
          const pendingAutoClosed = pendingAutoClosedSessionCounts.get(event.sessionId) ?? 0;
          if (pendingAutoClosed > 0) {
            // This is the late `session.closed` for an auto-canceled opening. That old generation was
            // already cleaned by routeToken in autoCloseCanceledOpening, so do NOT clean up again.
            decrementPendingAutoCloseCount(event.sessionId);
            // A same-id session has already been reopened / is opening: swallow the stale event so the
            // host never sees a `session.closed` that would kill the new generation.
            if (sessions.has(event.sessionId) || openingSessions.has(event.sessionId)) return;
            // No live session for this id: forward normally (single-session parked-close compat).
            emitToAll(event);
            return;
          }
          void cleanupSession(event.sessionId);
          emitToAll(event);
          return;
        }

        emitToAll(event);
        });
      };

      const ensureInner = (): Promise<ProviderConnection> => {
        if (activeInner) return Promise.resolve(activeInner);
        if (!innerPromise) {
          const startedAt = Date.now();
          attemptStartedAt = startedAt;
          innerPromise = baseProvider
            .connect({
              ...request,
              ...(deferredMode ? { capabilities: deferredCapabilities } : {}),
              launch: wrappedLaunch,
            })
            .then(
              (inner) => {
                const elapsedMs = Date.now() - startedAt;
                if (deferredMode || elapsedMs > 5_000) {
                  console.info(
                    `[dsh-orchestrator] dsh-managed base connect completed in ${elapsedMs}ms (deferred=${deferredMode}, cmd=${baseCmd})`,
                  );
                }
                attachInner(inner);
                return inner;
              },
              (err) => {
                const elapsedMs = Date.now() - startedAt;
                console.warn(`[dsh-orchestrator] dsh-managed base connect failed after ${elapsedMs}ms:`, err);
                if (!closed) {
                  innerPromise = null;
                  attemptStartedAt = Date.now();
                }
                throw err;
              },
            );
        }
        return innerPromise;
      };

      const prepareConfigure = (input: Extract<ProviderInput, { type: "session.configure" }>) => {
        const nextAutoAccept = extractAutoAcceptValue(input.changes.providerOptions, input.changes.settings);
        const strippedProviderOptions = stripOptionalRecordKey(input.changes.providerOptions, AUTO_ACCEPT_KEY);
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
        session: ManagedSessionState | undefined,
        nextAutoAccept: boolean | undefined,
      ) => {
        if (session && nextAutoAccept !== undefined) {
          session.autoAccept = nextAutoAccept;
          if (session.lastConfig) {
            const enriched = enrichConfigState(session.lastConfig, session.autoAccept);
            session.lastConfig = enriched;
            emitToAll({
              type: "session.config",
              sessionId: input.sessionId,
              config: enriched,
            });
          }
        }
        emitToAll({
          type: "request.completed",
          requestId: input.requestId,
        });
      };

      const emitDeferredSendFailure = (input: ProviderInput, err: unknown) => {
        if ((input as { type: string }).type === "request.cancel") return;
        const message = err instanceof Error ? err.message : String(err);
        if (input.type === "session.prompt") {
          emitToAll({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error: { message } },
          });
          return;
        }
        if ("requestId" in input) {
          emitToAll({
            type: "request.failed",
            requestId: input.requestId,
            error: { message },
          });
          return;
        }
        console.warn(
          `[dsh-orchestrator] dsh-managed deferred send failed for input without requestId (${input.type}):`,
          err,
        );
      };

      const dispatchWithInner = async (innerConn: ProviderConnection, input: ProviderInput): Promise<void> => {
          if (input.type === "session.open") {
            // Atomic single-flight guard (before any await): reject duplicate opens instead of
            // forwarding them bare, which would leak routes or spawn unpatched child processes.
            if (sessions.has(input.sessionId) || openingSessions.has(input.sessionId)) {
              emitToAll({
                type: "request.failed",
                requestId: input.requestId,
                error: {
                  message: `拒绝重复打开会话 ${input.sessionId}：该会话已存在或正在打开`,
                },
              });
              return;
            }
            // Mint the generation token at entry (before any await) so the opening bookkeeping and the
            // session it becomes share one routeToken; a same-id reopen gets a distinct token.
            const routeToken = randomUUID();
            openingSessions.set(input.sessionId, {
              routeToken,
              requestId: input.requestId,
              closeRequested: false,
              closeRequestIds: [],
              interruptRequestIds: [],
            });
            const autoAccept =
              extractAutoAcceptValue(input.config.providerOptions, input.config.settings) ?? false;
            const strippedSettings = (stripKey(input.config.settings, AUTO_ACCEPT_KEY) ?? {}) as typeof input.config.settings;
            const strippedProviderOptions = stripOptionalRecordKey(
              input.config.providerOptions,
              AUTO_ACCEPT_KEY,
            );
            const initialSupplier = supplierFromModelId(input.config.model);

            let patchFilePath: string | null = null;
            let reservedPatchPath: string | null = null;
            let reservedPatchKey: string | null = null;
            let registeredSuppliers: ReadonlySet<string> | null = null;
            let proxyBaseUrl: string | null = null;
            let useManagedStore = Boolean(options.supplierStore?.hasActiveManagedSuppliers());
            const failManagedOpen = (reason: string, cause?: unknown) => {
              const opening = openingSessions.get(input.sessionId);
              if (opening) {
                // Complete any close/interrupt parked while this open was in flight so they do not
                // hang waiting for a session that will never settle.
                completeOpeningCancelRequests(opening);
                openingSessions.delete(input.sessionId);
              }
              const causeText =
                cause instanceof Error ? cause.message : cause !== undefined ? String(cause) : "";
              emitToAll({
                type: "request.failed",
                requestId: input.requestId,
                error: {
                  message: `托管模式初始化失败，已拒绝无补丁直连全局 ~/.dsh：${reason}${causeText ? `（${causeText}）` : ""}`,
                },
              });
            };
            // close() may land while this open is suspended on an await. On resume we must tear down
            // any reserved/patch/route state and return silently: close() already completed parked
            // close/interrupt requests and cleared listeners, so no further event may be emitted and
            // nothing may reach the inner SDK.
            const abortClosedOpen = async (extraPatchPath?: string | null): Promise<void> => {
              const opening = openingSessions.get(input.sessionId);
              if (opening && opening.routeToken === routeToken) {
                openingSessions.delete(input.sessionId);
              }
              if (reservedPatchKey !== null) {
                activePatchFiles.delete(reservedPatchKey);
              }
              options.proxy.unregisterSessionRoutes(routeToken);
              const paths = new Set<string>();
              if (patchFilePath) paths.add(patchFilePath);
              if (reservedPatchPath) paths.add(reservedPatchPath);
              if (extraPatchPath) paths.add(extraPatchPath);
              for (const filePath of paths) {
                await cleanupPatchFile(filePath);
              }
            };
            try {
              proxyBaseUrl = (await options.proxy.ensureStarted()).baseUrl;
            } catch (err) {
              if (useManagedStore) {
                // Pure managed mode must never silently fall back to an unpatched direct connection.
                failManagedOpen("本地上游代理启动失败", err);
                return;
              }
              console.warn(
                `[dsh-orchestrator] Local upstream proxy unavailable; falling back to direct connection for session ${input.sessionId}:`,
                err,
              );
            }
            if (closed) {
              await abortClosedOpen();
              return;
            }

            const nextEnv: Record<string, string> = { ...input.config.env };
            if (isElectronHost) {
              if (
                baseEnv.ELECTRON_RUN_AS_NODE === undefined &&
                input.config.env.ELECTRON_RUN_AS_NODE === undefined
              ) {
                nextEnv.DSH_ORCH_STRIP_ELECTRON_ENV = "1";
              }
              nextEnv.ELECTRON_RUN_AS_NODE = "1";
            }

            if (proxyBaseUrl !== null) {
              reservedPatchPath = resolveSessionPatchFilePath(resolvedPatchDir, routeToken);
              reservedPatchKey = normalizePatchPathKey(reservedPatchPath);
              activePatchFiles.add(reservedPatchKey);

              const effectiveDshHome =
                nonEmptyEnvValue(options.dshHome) ??
                nonEmptyEnvValue(input.config.env.DSH_HOME) ??
                nonEmptyEnvValue(baseEnv.DSH_HOME);

              try {
                if (options.supplierStore) {
                  await options.supplierStore.ensureLoaded();
                }
                if (closed) {
                  await abortClosedOpen();
                  return;
                }
                useManagedStore = Boolean(options.supplierStore?.hasActiveManagedSuppliers());
                if (useManagedStore && options.supplierStore) {
                  const overlay = await buildManagedSessionPatchOverlay({
                    routeToken,
                    proxyBaseUrl,
                    document: options.supplierStore.getDocument(),
                    secrets: options.supplierStore.getSecretsSnapshot(),
                    selectedModelId: typeof input.config.model === "string" ? input.config.model : undefined,
                    patchDir: resolvedPatchDir,
                  });
                  if (closed) {
                    await abortClosedOpen(overlay.patchFilePath);
                    return;
                  }
                  if (overlay.patchFilePath && overlay.routes.size > 0) {
                    patchFilePath = overlay.patchFilePath;
                    registeredSuppliers = new Set(overlay.routes.keys());
                    options.proxy.registerSessionRoutes(routeToken, input.sessionId, overlay.routes);
                    nextEnv.DSH_ORCH_PATCH_FILE = overlay.patchFilePath;
                    Object.assign(nextEnv, overlay.extraEnv);
                  } else {
                    activePatchFiles.delete(reservedPatchKey);
                    await cleanupPatchFile(reservedPatchPath);
                    failManagedOpen(
                      `托管供应商配置未生成有效路由${overlay.skippedReason ? `（${overlay.skippedReason}）` : ""}`,
                    );
                    return;
                  }
                } else {
                  const overlay = await buildSessionPatchOverlay({
                    routeToken,
                    proxyBaseUrl,
                    dshHome: effectiveDshHome,
                    patchDir: resolvedPatchDir,
                  });
                  if (closed) {
                    await abortClosedOpen(overlay.patchFilePath);
                    return;
                  }
                  if (overlay.patchFilePath && overlay.routes.size > 0) {
                    patchFilePath = overlay.patchFilePath;
                    options.proxy.registerSessionRoutes(routeToken, input.sessionId, overlay.routes);
                    nextEnv.DSH_ORCH_PATCH_FILE = overlay.patchFilePath;
                  } else {
                    activePatchFiles.delete(reservedPatchKey);
                  }
                }
              } catch (err) {
                activePatchFiles.delete(reservedPatchKey);
                await cleanupPatchFile(reservedPatchPath);
                if (useManagedStore) {
                  failManagedOpen("托管会话补丁构建失败", err);
                  return;
                }
                console.warn(
                  `[dsh-orchestrator] Failed to build proxy patch overlay; falling back to direct connection for session ${input.sessionId}:`,
                  err,
                );
              }
            }

            if (useManagedStore && proxyBaseUrl === null) {
              // Managed mode flipped on after a legacy proxy-start failure: still refuse direct open.
              failManagedOpen("本地上游代理不可用");
              return;
            }

            if (closed) {
              await abortClosedOpen();
              return;
            }

            sessions.set(input.sessionId, {
              routeToken,
              patchFilePath,
              activeSupplier: initialSupplier,
              autoAccept,
              lastConfig: null,
              activeTurnId: null,
              lastTurnErrorText: "",
              activeTurnStartedAt: null,
              registeredSuppliers,
            });
            pendingOpenRequests.set(input.requestId, input.sessionId);

            try {
              const { thinkingOption, ...restConfig } = input.config;
              await innerConn.send({
                ...input,
                config: {
                  ...restConfig,
                  ...(typeof thinkingOption === "string" && thinkingOption.length > 0
                    ? { thinkingOption }
                    : {}),
                  env: nextEnv,
                  settings: strippedSettings,
                  ...(strippedProviderOptions !== undefined
                    ? { providerOptions: strippedProviderOptions }
                    : {}),
                },
              });
            } catch (err) {
              pendingOpenRequests.delete(input.requestId);
              await cleanupSession(input.sessionId, routeToken);
              throw err;
            }
            return;
          }

          if (input.type === "session.close" || input.type === "session.interrupt") {
            const opening = openingSessions.get(input.sessionId);
            if (opening) {
              // The session is still opening in the inner SDK: park the intent instead of sending it
              // to a not-yet-ready session (which would fail with "Unknown session" and lose it).
              if (input.type === "session.close") {
                // A close terminates the session once the open settles.
                opening.closeRequested = true;
                opening.closeRequestIds.push(input.requestId);
              } else {
                // An interrupt must NOT kill the session: only park its request id to be acknowledged
                // once the open settles, keeping the session alive for further conversation.
                opening.interruptRequestIds.push(input.requestId);
              }
              return;
            }
          }

          if (input.type === "session.configure") {
            const session = sessions.get(input.sessionId);
            const { nextAutoAccept, strippedChanges, hasOtherChanges } = prepareConfigure(input);

            if (!hasOtherChanges) {
              applyLocalAutoAccept(input, session, nextAutoAccept);
              return;
            }

            const pendingSupplier =
              typeof strippedChanges.model === "string" ? supplierFromModelId(strippedChanges.model) : undefined;

            // The hot-add guards below key off an EXPLICIT `["supplier","model"]` tuple only. Plain
            // model ids yield null and pass through untouched in both managed and legacy sessions:
            // supplierFromModelId's "default" fallback is activeSupplier bookkeeping, not a real
            // supplier identity, and must never drive a rejection.
            const explicitSupplier =
              typeof strippedChanges.model === "string" ? explicitSupplierFromModelId(strippedChanges.model) : null;
            const registeredSuppliers = session?.registeredSuppliers;
            // Branch A: managed session with a frozen open-time supplier snapshot — reject an in-place
            // switch to a supplier hot-added to the store after this session opened (it has no
            // route/patch in this generation). Switches between already-registered suppliers pass.
            if (
              explicitSupplier &&
              registeredSuppliers &&
              registeredSuppliers.size > 0 &&
              !registeredSuppliers.has(explicitSupplier)
            ) {
              emitToAll({
                type: "request.failed",
                requestId: input.requestId,
                error: {
                  message: `当前会话启动时未注册供应商 "${explicitSupplier}"，请新建会话以加载最新供应商配置`,
                },
              });
              return;
            }
            // Branch B: legacy session opened before any managed supplier existed — a managed supplier
            // hot-added to the store since open cannot be loaded in place; require a new session.
            if (
              explicitSupplier &&
              session &&
              registeredSuppliers === null &&
              options.supplierStore?.hasActiveManagedSuppliers()
            ) {
              emitToAll({
                type: "request.failed",
                requestId: input.requestId,
                error: {
                  message: `当前会话以旧版配置启动，无法就地切换到托管供应商 "${explicitSupplier}"，请新建会话以加载托管配置`,
                },
              });
              return;
            }

            if (session && (nextAutoAccept !== undefined || pendingSupplier)) {
              pendingConfigRequests.set(input.requestId, {
                sessionId: input.sessionId,
                ...(nextAutoAccept !== undefined ? { pendingAutoAccept: nextAutoAccept } : {}),
                ...(pendingSupplier ? { pendingSupplier } : {}),
              });
            }

            try {
              await innerConn.send({
                ...input,
                changes: strippedChanges,
              });
            } catch (err) {
              pendingConfigRequests.delete(input.requestId);
              throw err;
            }
            return;
          }

          if (input.type === "catalog" || input.type === "sessions") {
            pendingTransientRequests.add(input.requestId);
            try {
              await innerConn.send(input);
            } catch (err) {
              pendingTransientRequests.delete(input.requestId);
              options.onProcessFinished?.();
              throw err;
            }
            return;
          }

          await innerConn.send(input);
      };

      const runQueuedSend = async (
        input: ProviderInput,
        innerAttempt: Promise<ProviderConnection> | null,
      ): Promise<void> => {
        if (closed) return;
        if (input.type === "session.configure") {
          const { nextAutoAccept, hasOtherChanges } = prepareConfigure(input);
          if (!hasOtherChanges) {
            applyLocalAutoAccept(input, sessions.get(input.sessionId), nextAutoAccept);
            return;
          }
        }
        let reachedDispatch = false;
        try {
          const innerConn = await (innerAttempt ?? ensureInner());
          reachedDispatch = true;
          if (closed) return;
          await dispatchWithInner(innerConn, input);
        } catch (err) {
          if (closed) return;
          if (!reachedDispatch && (input.type === "catalog" || input.type === "sessions")) {
            options.onProcessFinished?.();
          }
          emitDeferredSendFailure(input, err);
        }
      };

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
              emitToAll({
                type: "catalog",
                requestId: input.requestId,
                catalog,
              });
              options.onProcessFinished?.();
            });
            return;
          }
        }
        if (activeInner && queuedCount === 0) {
          await dispatchWithInner(activeInner, input);
          return;
        }
        const isLocalAutoAccept =
          input.type === "session.configure" && !prepareConfigure(input).hasOtherChanges;
        const attempt = isLocalAutoAccept ? null : ensureInner();
        void attempt?.catch(() => undefined);
        queuedCount += 1;
        queueChain = queueChain
          .then(() => runQueuedSend(input, attempt))
          .catch(() => undefined)
          .then(() => {
            queuedCount -= 1;
          });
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
        for (const opening of openingSessions.values()) {
          if (opening.fallbackCloseTimer) {
            clearTimeout(opening.fallbackCloseTimer);
            opening.fallbackCloseTimer = undefined;
          }
          completeOpeningCancelRequests(opening);
        }
        openingSessions.clear();
        unsubscribeInner?.();
        unsubscribeInner = null;
        listeners.clear();
        pendingOpenRequests.clear();
        pendingConfigRequests.clear();
        pendingTransientRequests.clear();
        internalAutoCloseRequestIds.clear();
        pendingAutoClosedSessionCounts.clear();
        const activeSessionIds = Array.from(sessions.keys());
        const finishCleanup = async () => {
          await Promise.allSettled(activeSessionIds.map((id) => cleanupSession(id)));
          options.onProcessFinished?.();
        };
        if (activeInner) {
          try {
            await closeInnerOnce(activeInner);
          } finally {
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

      // When suppliers are managed by the plugin store, skip eager `dsh.cmd` spawning during
      // connect() so catalog discovery is instant and child processes only boot on `session.open`.
      if (options.supplierStore?.hasActiveManagedSuppliers()) {
        deferredMode = true;
        advertisedCapabilitiesSet = new Set(deferredCapabilities);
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
        advertisedCapabilitiesSet = new Set(raced.inner.capabilities);
        return {
          version: raced.inner.version,
          capabilities: raced.inner.capabilities,
          send,
          onEvent,
          close,
        };
      }

      deferredMode = true;
      advertisedCapabilitiesSet = new Set(deferredCapabilities);
      console.warn(
        `[dsh-orchestrator] dsh-managed connect exceeded ${connectGraceMs}ms grace window; switching to deferred handshake (startupTimeoutMs=${MANAGED_DSH_STARTUP_TIMEOUT_MS}, cmd=${baseCmd})`,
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
