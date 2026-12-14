import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";

export type DaemonHostClient = ReturnType<typeof createHostClient>;

export interface LocalDaemonClientOptions {
  createClient?: typeof createHostClient;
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

export class LocalDaemonClient {
  readonly home: string;
  readonly #createClient: typeof createHostClient;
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
    this.#createClient = options?.createClient ?? createHostClient;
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
    let rawConfig: string | null = null;
    try {
      rawConfig = await readFile(join(this.home, "config.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        throw err;
      }
    }
    const cfg = rawConfig ? (JSON.parse(rawConfig.replace(/^\uFEFF/, "")) as { daemon?: { listen?: unknown } }) : {};
    const listen = normalizeLoopbackListen(cfg.daemon?.listen);
    if (this.#disposed || isAborted()) {
      throw new Error("LocalDaemonClient connection was aborted or disposed.");
    }
    const localCredential = async () => {
      if (this.#disposed || isAborted()) {
        throw new Error("LocalDaemonClient connection was aborted or disposed.");
      }
      const token = (await readFile(join(this.home, "local-credential"), "utf8")).trim();
      if (this.#disposed || isAborted()) {
        throw new Error("LocalDaemonClient connection was aborted or disposed.");
      }
      return token;
    };
    const client = this.#createClient(listen, {
      clientId: `${this.#clientId}-${++this.#seq}`,
      clientType: "cli",
      connectTimeoutMs,
      reconnect: { enabled: false },
      localCredential,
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
  }
}
