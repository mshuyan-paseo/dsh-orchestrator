// Shared lightweight harness for the R138 (242-DO) regressions. No real dsh CLI is started:
// createManagedDshProvider is driven through its public connect/send/onEvent surface with the
// same faithful fake-inner shape used by the R96 prewarm tests, plus the real SupplierStore and
// real LocalUpstreamProxy so route registration/redaction wiring is exercised end to end.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider, type ManagedDshProviderOptions } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

export const R138_MODEL_ID = "deepseek-v4.1-flash-1017";
export const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const waitFor = async (predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: ${label} not met within ${timeoutMs}ms`);
    await sleep(5);
  }
};

/**
 * Wait until `filePath` is objectively gone (readFile throws ENOENT) within `timeoutMs`.
 * R219 R2 M2: on Windows a delete-pending / briefly locked file can throw transient EPERM
 * (errno -4048), EACCES or EBUSY even though deletion is in progress. Those three errno codes are
 * retried exactly like "file still exists" until the deadline; success is still ONLY an observed
 * ENOENT. If the whole timeout window passes while the file remains locked or present, the failure
 * explicitly includes the last errno code (or "file still exists") and the target path. Any other
 * filesystem error is rethrown immediately.
 */
export const waitForFileRemoved = async (
  filePath: string,
  timeoutMs = 3000,
  readProbe: () => Promise<unknown> = () => readFile(filePath, "utf8"),
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  const TRANSIENT_REMOVAL_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
  let lastTransientCode: string | null = null;
  let lastReadable = false;
  for (;;) {
    try {
      await readProbe();
      lastReadable = true;
      lastTransientCode = null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === "ENOENT") return;
      if (typeof code === "string" && TRANSIENT_REMOVAL_CODES.has(code)) {
        lastTransientCode = code;
        lastReadable = false;
      } else {
        throw error;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail = lastTransientCode
        ? `last error=${lastTransientCode}${lastReadable ? " (file still exists)" : ""}`
        : "file still exists";
      throw new Error(`waitForFileRemoved timed out after ${timeoutMs}ms: ${filePath} (${detail})`);
    }
    await sleep(Math.min(10, remaining));
  }
};

export interface R138StoreOptions {
  supplierId?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export const makeR138Store = async (dir: string, options: R138StoreOptions = {}): Promise<SupplierStore> => {
  const supplierId = options.supplierId ?? "tp-r138";
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults(R138_MODEL_ID);
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed R138",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://ff.invalid/v1",
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: { ...(options.headers ?? {}) },
      models: [
        {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoningEfforts: model.reasoningEfforts,
        },
      ],
    },
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
  });
  return store;
};

export interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
  closeCount: () => number;
}

export interface FakeInnerOptions {
  /** Optional hook invoked after the input was recorded in `sent` (may reject to simulate a send failure). */
  onSend?: (input: ProviderInput, fake: FakeInner) => void | Promise<void>;
}

export const makeFakeInner = (options: FakeInnerOptions = {}): FakeInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closes = 0;
  let fake: FakeInner;
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      sent.push(input);
      if (options.onSend) await options.onSend(input, fake);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      closes += 1;
    },
  };
  fake = {
    inner,
    sent,
    emit: (event) => {
      for (const listener of Array.from(listeners)) listener(event);
    },
    closeCount: () => closes,
  };
  return fake;
};

export interface FaithfulSdkInnerOptions {
  /**
   * Scripted outcomes for consecutive `session.close` operations: each entry is a ProviderError
   * message emitted as `request.failed` while keeping the session registered (real SDK dispatch
   * only calls state.retireSession after runtime.closeSession() resolves). Once exhausted, later
   * close operations succeed: remove the session from the registry, emit session.closed, then
   * request.completed.
   */
  closeFailures?: string[];
  /** Every close operation fails with this message (negative close scenarios). */
  persistentCloseFailure?: string;
  /** Number of initial session.close send() calls rejected directly (pre-operation send failure). */
  rejectCloseSends?: number;
  rejectCloseMessage?: string;
  /**
   * R138 r3 F1: invoked synchronously right after a failed close operation emitted request.failed
   * (so wrapper state for the failed close already exists), allowing an out-of-band terminal event
   * to be injected before a 0ms internal retire timer fires.
   */
  afterCloseFailure?: (fake: FaithfulSdkInner) => void;
}

export interface FaithfulSdkInner extends FakeInner {
  /** Live inner SDK `state.sessions` registry snapshot (same ids whose Session already exists). */
  sessionsSnapshot: () => string[];
  /** Number of session.close operations actually dispatched into the SDK state machine. */
  closeAttempts: () => number;
}

/**
 * R138 r2 D2: faithful model of @getpaseo/plugin@0.22.4 connection.js session registry contract:
 * - `send(session.open)` rejects synchronously (`Session already exists: <id>`) while the id is in
 *   the inner `state.sessions` map; a successful open registers it;
 * - `send(session.close)` requires a registered session (`Unknown session: <id>` otherwise); the
 *   dispatched operation either throws before `state.retireSession` (request.failed emitted and the
 *   session REMAINS registered) or resolves, deletes the registration, emits session.closed and then
 *   request.completed. Only a real successful SDK retire removes the registry entry.
 */
export const makeFaithfulSdkInner = (options: FaithfulSdkInnerOptions = {}): FaithfulSdkInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Set<string>();
  const closeFailures = [...(options.closeFailures ?? [])];
  let rejectsRemaining = options.rejectCloseSends ?? 0;
  let closes = 0;
  let closeAttempts = 0;
  let fake!: FaithfulSdkInner;
  const emit = (event: ProviderEvent): void => {
    for (const listener of Array.from(listeners)) listener(event);
  };
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      if (input.type === "session.open") {
        if (sessions.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
        sessions.add(input.sessionId);
        sent.push(input);
        return;
      }
      if (input.type === "session.close") {
        if (!sessions.has(input.sessionId)) throw new Error(`Unknown session: ${input.sessionId}`);
        if (rejectsRemaining > 0) {
          rejectsRemaining -= 1;
          throw new Error(options.rejectCloseMessage ?? 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.');
        }
        sent.push(input);
        closeAttempts += 1;
        queueMicrotask(() => {
          const failure = options.persistentCloseFailure ?? closeFailures.shift() ?? null;
          if (failure !== null) {
            // Mirrors dispatch(): throw escapes before state.retireSession; registry entry stays.
            emit({ type: "request.failed", requestId: input.requestId, error: { message: failure } });
            options.afterCloseFailure?.(fake);
            return;
          }
          sessions.delete(input.sessionId);
          emit({ type: "session.closed", sessionId: input.sessionId });
          emit({ type: "request.completed", requestId: input.requestId });
        });
        return;
      }
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      closes += 1;
      sessions.clear();
    },
  };
  fake = {
    inner,
    sent,
    emit,
    closeCount: () => closes,
    sessionsSnapshot: () => [...sessions],
    closeAttempts: () => closeAttempts,
  };
  return fake;
};

export const connectR138Managed = (provider: ProviderRegistration): Promise<ProviderConnection> =>
  provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.command",
      "session.configure",
      "permission",
      "prompt.image",
      "session.list",
      "session.persistence",
      "session.launch_wrap",
      "request.cancel",
      "timeline.plugin",
    ],
  });

export const openInputR138 = (
  requestId: string,
  sessionId: string,
  cwd: string,
  supplierId = "tp-r138",
): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model: JSON.stringify([supplierId, R138_MODEL_ID]),
    settings: {},
    persist: true,
  },
});

export interface R138ProviderOptions {
  dir: string;
  proxy: LocalUpstreamProxy;
  store: SupplierStore;
  fake: FakeInner;
  extra?: Partial<ManagedDshProviderOptions>;
}

export const makeR138Provider = (options: R138ProviderOptions): ProviderRegistration =>
  createManagedDshProvider({
    proxy: options.proxy,
    supplierStore: options.store,
    patchDir: join(options.dir, "patches"),
    launcherPath: join(options.dir, "unused-launcher.mjs"),
    activePatchFiles: new Set<string>(),
    startupSummaryThresholdMs: 20,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DSH",
      connect: async () => options.fake.inner,
    }),
    ...(options.extra ?? {}),
  });

export const openAndReadyR138 = async (
  conn: ProviderConnection,
  fake: FakeInner,
  requestId: string,
  sessionId: string,
  dir: string,
  received: ProviderEvent[],
): Promise<void> => {
  await conn.send(openInputR138(requestId, sessionId, dir));
  await waitFor(
    () => fake.sent.some((input) => input.type === "session.open" && input.requestId === requestId),
    4000,
    `inner session.open ${requestId}`,
  );
  fake.emit({
    type: "session.opened",
    requestId,
    sessionId,
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd: dir,
  });
  await sleep(1);
  fake.emit({ type: "session.ready", requestId, sessionId });
  await waitFor(
    () => received.some((event) => event.type === "session.ready" && event.requestId === requestId),
    4000,
    `session.ready ${requestId}`,
  );
};
