import { randomUUID } from "node:crypto";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
// A-DSH-1: the public lean node entry parses protocol envelopes without evaluating the
// 11.5 MB AOT validator, the full Zod message schemas or the relay E2EE code upfront.
// Every short-lived background connection (in-place model switch, recovery, notification
// redelivery, close reconciliation) therefore skips that per-connection heap load.
// Everything this plugin calls lives on DaemonClientCore, so behavior is unchanged
// (same verified pattern as antigravity-accounts server/paseo-client.ts).
import { createLeanHostClient } from "@getpaseo/client/node/lean";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import {
  assertResolutionReady,
  expandPaseoHomePrefix,
  normalizeLocalIpcEndpoint,
  readLocalCredentialText,
  resolveLocalDaemonCandidates,
  strictOwnerValidator,
  type LocalIpcEndpoint,
} from "./local-daemon-connection.ts";

// Address resolution, IPC validation, PASEO_HOME expansion and the credential
// read live in the shared local-daemon-connection module (sync-gates template,
// byte-identical across the five connector plugins). This file keeps the
// dsh-orchestrator dialer and the single guarded credential boundary.
export { expandPaseoHomePrefix, normalizeLocalIpcEndpoint };
export type { LocalIpcEndpoint };

export type DaemonHostClient = ReturnType<typeof createLeanHostClient>;

/** A-DSH-1: the single default client factory — the official lean node client. */
export const defaultLocalDaemonClientFactory: typeof createLeanHostClient = createLeanHostClient;

export interface LocalDaemonClientOptions {
  createClient?: typeof createLeanHostClient;
  createApi?: typeof createPaseoApi;
  home?: string;
}

// ---------------------------------------------------------------------------
// v0.7.5 (#13415): unified local daemon endpoint resolution (owner IPC first).
// Authority: artifacts/paseo-0214-full-fix-20261215/IPC-CONTRACT.md.
// ---------------------------------------------------------------------------

/** The dual-track resolution result consumed by the dialer and the hello-auth boundary. */
export interface ResolvedLocalDaemonEndpoint {
  /** Connection string passed to createLeanHostClient. */
  endpoint: string;
  /** True when dialing the daemon's private owner IPC: hello must NOT carry localCredential. */
  isOwnerIpc: boolean;
  /** Normalized OS socket path (IPC endpoints only). */
  socketPath?: string;
  /** Validated loopback TCP fallback used once when a stale ownerEndpoint is unreachable. */
  fallbackListen?: string;
}

/**
 * Dual-track local endpoint resolution (IPC-CONTRACT section 2), delegated to the
 * shared module: owner IPC → pid.listen → config daemon.listen → 127.0.0.1:6767,
 * multi-listen comma-split, wildcard mapping, local-only filtering. Non-loopback
 * listen values fail closed with an accurate classified error (no-address vs the
 * transient not-ready restart window). config.json is read fail-safe.
 */
export async function resolveLocalDaemonEndpoint(home: string): Promise<ResolvedLocalDaemonEndpoint> {
  const resolution = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  if (resolution.owner) {
    return {
      endpoint: resolution.owner.address,
      isOwnerIpc: true,
      socketPath: resolution.owner.socketPath,
      ...(resolution.fallbackListen ? { fallbackListen: resolution.fallbackListen } : {}),
    };
  }
  if (!resolution.fallbackListen) assertResolutionReady(resolution);
  return { endpoint: resolution.fallbackListen as string, isOwnerIpc: false };
}

/**
 * v0.7.5 (#13415): the ONLY place that reads `local-credential`, and only for the non-owner
 * TCP fallback track. Missing file (ENOENT), empty or unreadable content returns undefined —
 * never throws — so hello simply omits `auth` on credential-less old daemons. The guarded
 * read itself lives in the shared module's single credential function.
 * MIGRATION(#13415 / 0.21.7): on the next @getpaseo/client, DaemonClientConfig.localCredential
 * becomes the static `legacyLocalCredential` string; this reader stays unchanged and only the
 * config field name at the single dial boundary in #openClient moves. A static credential
 * cannot be re-read per retry, so a rotated credential needs a client rebuild (owner IPC avoids
 * this entirely). HostTransportOptions.localCredential (removed upstream) must never be used.
 */
export async function readLocalCredentialSafe(home: string): Promise<string | undefined> {
  try {
    return readLocalCredentialText(home, "local-credential") ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * IPC dial factory (upstream 21b2705 shape): fixed `ws://localhost/ws` URL plus
 * `createConnection: () => net.connect(socketPath)`. Real named-pipe probing on this host
 * proved the ws `socketPath` option alone is unstable on Windows pipes (ECONNREFUSED),
 * while createConnection handshakes reliably on both pipes and Unix sockets.
 * The SDK binds ws handlers via WHATWG addEventListener, which wraps failures in an
 * ErrorEvent; onError unwraps it so the raw errno error (with .code ENOENT/ECONNREFUSED)
 * reaches DaemonClientCore and connect() rejections keep the code for the stale-endpoint
 * fallback decision.
 */
function createIpcTransportFactory(socketPath: string): DaemonTransportFactory {
  return (attemptOptions) => {
    const base = createWebSocketTransportFactory((_url, options) =>
      new NodeWebSocket("ws://localhost/ws", options?.protocols, {
        headers: options?.headers,
        createConnection: () => netConnect(socketPath),
        maxPayload: 100 * 1024 * 1024,
      }))(attemptOptions);
    return {
      ...base,
      onError: (handler) =>
        base.onError((event) => {
          const raw = (event as { error?: unknown } | null)?.error ?? event;
          handler(raw);
        }),
    };
  };
}

export class LocalDaemonClient {
  readonly home: string;
  readonly #createClient: typeof createLeanHostClient;
  readonly #createApi: typeof createPaseoApi;
  readonly #clientId = `dsh-orchestrator-${process.pid}-${randomUUID().slice(0, 8)}`;
  #seq = 0;
  #client: DaemonHostClient | null = null;
  #connecting: Promise<DaemonHostClient> | null = null;
  readonly #activeClients = new Set<DaemonHostClient>();
  readonly #activeCancels = new Set<() => void>();
  #disposed = false;

  constructor(options?: LocalDaemonClientOptions) {
    this.home = options?.home ?? expandPaseoHomePrefix(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"));
    this.#createClient = options?.createClient ?? defaultLocalDaemonClientFactory;
    this.#createApi = options?.createApi ?? createPaseoApi;
  }

  async #abortClient(): Promise<void> {
    const stale = this.#client;
    this.#client = null;
    const extras = Array.from(this.#activeClients);
    this.#activeClients.clear();
    const toClose = new Set<DaemonHostClient>(extras);
    if (stale) toClose.add(stale);
    await Promise.all(Array.from(toClose, (c) => c.close().catch(() => undefined)));
  }

  async connect(connectTimeoutMs = 4_000): Promise<DaemonHostClient> {
    if (this.#disposed) throw new Error("LocalDaemonClient has been disposed.");
    if (this.#client && this.#client.getConnectionState().status === "connected") {
      return this.#client;
    }
    if (!this.#connecting) {
      this.#connecting = (async () => {
        const stale = this.#client;
        this.#client = null;
        if (stale) {
          this.#activeClients.delete(stale);
          await stale.close().catch(() => undefined);
        }
        return this.#openClient(
          connectTimeoutMs,
          () => this.#disposed,
          (c) => {
            this.#client = c;
          },
        );
      })().finally(() => {
        this.#connecting = null;
      });
    }
    return this.#connecting;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const cancel of Array.from(this.#activeCancels)) {
      cancel();
    }
    this.#activeCancels.clear();
    await this.#abortClient();
    if (this.#connecting) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.#connecting.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    await this.#abortClient();
  }

  async switchAgentModelInPlace(
    agentId: string,
    modelId: string,
    thinkingOptionId: string,
    options?: { timeoutMs?: number },
  ): Promise<void> {
    if (this.#disposed) throw new Error("LocalDaemonClient has been disposed.");
    const timeoutMs = options?.timeoutMs ?? 8_000;
    let aborted = false;
    let localClient: DaemonHostClient | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectRace: ((err: Error) => void) | undefined;

    const closeLocalClient = async () => {
      const c = localClient;
      localClient = null;
      if (c) {
        this.#activeClients.delete(c);
        await c.close().catch(() => undefined);
      }
    };

    const cancel = (reason?: Error) => {
      aborted = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      const c = localClient;
      localClient = null;
      if (c) {
        this.#activeClients.delete(c);
        void c.close().catch(() => undefined);
      }
      rejectRace?.(reason ?? new Error("LocalDaemonClient has been disposed."));
    };
    const onDispose = () => cancel(new Error("LocalDaemonClient has been disposed."));
    this.#activeCancels.add(onDispose);

    const work = async () => {
      try {
        const client = await this.#openClient(
          Math.min(4_000, timeoutMs),
          () => aborted,
          (c) => {
            localClient = c;
          },
        );
        if (this.#disposed || aborted) {
          throw new Error("switchAgentModelInPlace aborted");
        }
        const hasApplyFn = typeof (client as { applyAgentConfig?: unknown }).applyAgentConfig === "function";
        const serverInfo =
          typeof (client as { getLastServerInfoMessage?: unknown }).getLastServerInfoMessage === "function"
            ? client.getLastServerInfoMessage()
            : null;
        const canApplyAtomically =
          hasApplyFn && (serverInfo === null || serverInfo.features?.agentConfigApply === true);
        if (canApplyAtomically) {
          await client.applyAgentConfig(agentId, { modelId, thinkingOptionId });
        } else {
          await client.setAgentModel(agentId, modelId);
          if (this.#disposed || aborted) {
            throw new Error("switchAgentModelInPlace aborted");
          }
          await client.setAgentThinkingOption(agentId, thinkingOptionId);
        }
      } finally {
        await closeLocalClient();
      }
    };
    const workPromise = work();
    workPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectRace = reject;
      timer = setTimeout(() => {
        cancel(new Error(`switchAgentModelInPlace timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      this.#activeCancels.delete(onDispose);
    }
  }

  async withPaseoApi<T>(
    fn: (paseo: PaseoApi, signal: AbortSignal) => Promise<T>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    if (this.#disposed) throw new Error("LocalDaemonClient has been disposed.");
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const abortController = new AbortController();
    let localClient: DaemonHostClient | null = null;
    let localApi: PaseoApi | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectRace: ((err: Error) => void) | undefined;

    const cleanupHandles = async () => {
      const api = localApi;
      localApi = null;
      if (api) {
        await api.dispose().catch(() => undefined);
      }
      const client = localClient;
      localClient = null;
      if (client) {
        this.#activeClients.delete(client);
        await client.close().catch(() => undefined);
      }
    };

    const cancel = (reason?: Error) => {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      void cleanupHandles();
      rejectRace?.(reason ?? new Error("LocalDaemonClient has been disposed."));
    };
    const onDispose = () => cancel(new Error("LocalDaemonClient has been disposed."));
    this.#activeCancels.add(onDispose);

    const work = async (): Promise<T> => {
      try {
        const client = await this.#openClient(
          Math.min(4_000, timeoutMs),
          () => abortController.signal.aborted,
          (c) => {
            localClient = c;
          },
        );
        if (this.#disposed || abortController.signal.aborted) {
          throw new Error("withPaseoApi aborted");
        }
        const api = this.#createApi(client, { signal: abortController.signal });
        localApi = api;
        return await fn(api, abortController.signal);
      } finally {
        await cleanupHandles();
      }
    };
    const workPromise = work();
    workPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectRace = reject;
      timer = setTimeout(() => {
        cancel(new Error(`withPaseoApi timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      this.#activeCancels.delete(onDispose);
    }
  }

  async #openClient(
    connectTimeoutMs: number,
    isAborted: () => boolean,
    onClientCreated?: (client: DaemonHostClient) => void,
  ): Promise<DaemonHostClient> {
    if (this.#disposed || isAborted()) {
      throw new Error("LocalDaemonClient connection was aborted or disposed.");
    }
    // v0.7.5 (#13415): every open re-reads paseo.pid (owner IPC first, loopback fallback).
    const resolved = await resolveLocalDaemonEndpoint(this.home);
    if (this.#disposed || isAborted()) {
      throw new Error("LocalDaemonClient connection was aborted or disposed.");
    }
    const openOnce = async (endpoint: ResolvedLocalDaemonEndpoint): Promise<DaemonHostClient> => {
      // Owner IPC is pre-admitted by the daemon: never read or send the file token there.
      // MIGRATION(#13415): single localCredential boundary; on the next @getpaseo/client this
      // DaemonClientConfig field becomes `legacyLocalCredential`. HostTransportOptions
      // .localCredential (removed upstream) must never be used.
      const localCredential = endpoint.isOwnerIpc
        ? undefined
        : async () => {
            if (this.#disposed || isAborted()) {
              throw new Error("LocalDaemonClient connection was aborted or disposed.");
            }
            const token = await readLocalCredentialSafe(this.home);
            if (this.#disposed || isAborted()) {
              throw new Error("LocalDaemonClient connection was aborted or disposed.");
            }
            return token;
          };
      const client = this.#createClient(endpoint.endpoint, {
        clientId: `${this.#clientId}-${++this.#seq}`,
        clientType: "cli",
        connectTimeoutMs,
        reconnect: { enabled: false },
        ...(localCredential ? { localCredential } : {}),
        ...(endpoint.isOwnerIpc
          ? { transportFactory: createIpcTransportFactory(endpoint.socketPath ?? endpoint.endpoint) }
          : {}),
      });
      this.#activeClients.add(client);
      onClientCreated?.(client);
      try {
        await client.connect();
      } catch (err) {
        this.#activeClients.delete(client);
        if (this.#client === client) {
          this.#client = null;
        }
        await client.close().catch(() => undefined);
        throw err;
      }
      if (this.#disposed || isAborted()) {
        this.#activeClients.delete(client);
        if (this.#client === client) {
          this.#client = null;
        }
        await client.close().catch(() => undefined);
        throw new Error("LocalDaemonClient connection was aborted or disposed.");
      }
      return client;
    };
    try {
      return await openOnce(resolved);
    } catch (err) {
      // Stale ownerEndpoint (daemon restarted, pipe/socket gone): downgrade exactly once to
      // the validated loopback fallback. Only transport-level unreachability qualifies; the
      // local-only boundary is never relaxed.
      const raw = (err as { error?: unknown } | null)?.error ?? err;
      const code = (raw as NodeJS.ErrnoException | null)?.code;
      if (
        resolved.isOwnerIpc &&
        resolved.fallbackListen &&
        (code === "ENOENT" || code === "ECONNREFUSED") &&
        !this.#disposed &&
        !isAborted()
      ) {
        return await openOnce({ endpoint: resolved.fallbackListen, isOwnerIpc: false });
      }
      throw err;
    }
  }
}