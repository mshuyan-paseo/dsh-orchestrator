import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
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

export type DaemonHostClient = ReturnType<typeof createLeanHostClient>;

/** A-DSH-1: the single default client factory — the official lean node client. */
export const defaultLocalDaemonClientFactory: typeof createLeanHostClient = createLeanHostClient;

export interface LocalDaemonClientOptions {
  createClient?: typeof createLeanHostClient;
  createApi?: typeof createPaseoApi;
  home?: string;
}

/**
 * Expands a leading `~` in PASEO_HOME (v0.7.2): bare `~` maps to homedir(), `~/…` and `~\…`
 * map under homedir(). Anything else is returned unchanged.
 */
export function expandPaseoHomePrefix(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

function normalizeLoopbackListen(raw: unknown): string {
  const value = typeof raw === "string" && raw.trim() ? raw.trim() : "127.0.0.1:6767";
  const mapped = value
    .replace(/^0\.0\.0\.0:(\d{1,5})$/, "127.0.0.1:$1")
    .replace(/^\[::\]:(\d{1,5})$/, "[::1]:$1");
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(mapped);
  if (!match) {
    throw new Error("Only loopback daemon connections are allowed.");
  }
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Only loopback daemon connections are allowed.");
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// v0.7.5 (#13415): unified local daemon endpoint resolution (owner IPC first).
// Authority: artifacts/paseo-0214-full-fix-20261215/IPC-CONTRACT.md.
// ---------------------------------------------------------------------------

/** A validated local IPC endpoint: Windows named pipe or absolute POSIX Unix socket. */
export interface LocalIpcEndpoint {
  kind: "pipe" | "unix";
  /** Normalized OS socket path dialable by net.connect. */
  socketPath: string;
}

/**
 * Strict local-IPC validation (security boundary, never relaxed):
 * - Windows pipe: `\\.\pipe\<name>` or `pipe://\\.\pipe\<name>`; the name must be a single
 *   non-empty segment (no separators, no `.`/`..`). Remote UNC hosts (`\\other-host\pipe\`)
 *   never match the local `\\.\pipe\` namespace and are rejected.
 * - Unix socket: absolute POSIX path `/...` or `unix:///...`; `..` segments are rejected.
 * Control characters, empty values and every other form return null. TCP loopback
 * validation stays in normalizeLoopbackListen.
 */
export function normalizeLocalIpcEndpoint(value: unknown): LocalIpcEndpoint | null {
  if (typeof value !== "string") return null;
  let raw = value.trim();
  if (!raw) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (raw.startsWith("pipe://")) raw = raw.slice("pipe://".length);
  else if (raw.startsWith("unix://")) raw = raw.slice("unix://".length);
  // Local pipe namespace prefix built from char codes (no escape-sequence ambiguity).
  const bs = String.fromCharCode(92);
  const pipePrefix = bs + bs + "." + bs + "pipe" + bs;
  if (raw.toLowerCase().startsWith(pipePrefix)) {
    const name = raw.slice(pipePrefix.length);
    if (!name || name === "." || name === "..") return null;
    if (name.includes(bs) || name.includes("/")) return null;
    return { kind: "pipe", socketPath: pipePrefix + name };
  }
  if (raw.startsWith("/")) {
    if (raw === "/" || raw.split("/").some((segment) => segment === "..")) return null;
    return { kind: "unix", socketPath: raw };
  }
  return null;
}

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

/** paseo.pid read that never throws: missing, unreadable or malformed files become null. */
async function readPidFileSafe(home: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(join(home, "paseo.pid"), "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * v0.7.5 (#13415): the ONLY place that reads `local-credential`, and only for the non-owner
 * TCP fallback track. Missing file (ENOENT), empty or unreadable content returns undefined —
 * never throws — so hello simply omits `auth` on credential-less old daemons.
 * MIGRATION(#13415): on the next @getpaseo/client, DaemonClientConfig.localCredential becomes
 * `legacyLocalCredential`; this reader stays unchanged and only the config field name at the
 * single dial boundary in #openClient moves. HostTransportOptions.localCredential (removed
 * upstream) must never be used.
 */
export async function readLocalCredentialSafe(home: string): Promise<string | undefined> {
  try {
    const token = (await readFile(join(home, "local-credential"), "utf8")).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Dual-track local endpoint resolution (IPC-CONTRACT section 2):
 * 1. `<home>/paseo.pid` `ownerEndpoint` when it is a valid local IPC endpoint → owner IPC
 *    (no local-credential read, no localCredential hello);
 * 2. otherwise `paseo.pid.listen` → `config.json daemon.listen` → `127.0.0.1:6767`, each
 *    validated by normalizeLoopbackListen (wildcard mapping kept; non-loopback throws).
 * B-P2-4: config.json is read fail-safe (missing, unreadable, malformed JSON or a non-object
 * shape all fall back to null, aligned with antigravity-accounts readJsonFileSafe) so a corrupt
 * config.json can never block a valid owner IPC track or the default loopback fallback.
 * A valid ownerEndpoint also exposes the validated loopback fallback (when present) so a stale
 * pipe/socket can downgrade once. Non-loopback listen values still fail the security boundary.
 */
export async function resolveLocalDaemonEndpoint(home: string): Promise<ResolvedLocalDaemonEndpoint> {
  const pid = await readPidFileSafe(home);
  const cfgListen = await readConfigListenSafe(home);
  const owner = normalizeLocalIpcEndpoint(pid?.ownerEndpoint);
  const candidate = typeof pid?.listen === "string" && pid.listen.trim() ? pid.listen : cfgListen;
  let fallbackListen: string | undefined;
  let fallbackError: unknown;
  try {
    fallbackListen = normalizeLoopbackListen(candidate);
  } catch (err) {
    fallbackError = err;
  }
  if (owner) {
    return {
      endpoint: owner.socketPath,
      isOwnerIpc: true,
      socketPath: owner.socketPath,
      ...(fallbackListen ? { fallbackListen } : {}),
    };
  }
  if (fallbackError) throw fallbackError;
  return { endpoint: fallbackListen!, isOwnerIpc: false };
}

/**
 * B-P2-4: config.json daemon.listen read that never throws: missing (ENOENT), unreadable,
 * malformed JSON or a non-object shape all become undefined so endpoint resolution continues
 * with paseo.pid and the default loopback fallback (aligned with antigravity-accounts
 * readJsonFileSafe). BOM-prefixed files are tolerated like readPidFileSafe.
 */
async function readConfigListenSafe(home: string): Promise<unknown> {
  try {
    const raw = await readFile(join(home, "config.json"), "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return (parsed as { daemon?: { listen?: unknown } }).daemon?.listen;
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
