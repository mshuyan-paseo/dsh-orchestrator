import type { PaseoApi } from "./paseo-types.ts";

/**
 * R224 S-A5: the thin adapter between dsh-orchestrator's background work and the
 * plugin host's shared `server.paseo` API (Paseo >=0.23.0).
 *
 * There is no dialer, socket, endpoint resolver or reconnect loop here anymore.
 * The adapter only adds per-call bounds and disposal guards on top of the host's
 * already-connected service API:
 * - it NEVER disposes/closes the shared server.paseo;
 * - each `withPaseoApi` call gets its own AbortController + hard timeout (default
 *   90s) and rejects with `withPaseoApi timed out after <ms>ms`;
 * - each `switchAgentModelInPlace` call is guarded by its own timeout (default
 *   8s) and rejects with `switchAgentModelInPlace timed out after <ms>ms`;
 * - late resolutions/rejections of an abandoned call are swallowed and the
 *   callback's signal is aborted so reconcile can stop before stale commits.
 */

export const DEFAULT_WITH_PASEO_TIMEOUT_MS = 90_000;
export const DEFAULT_SWITCH_TIMEOUT_MS = 8_000;

export type ServicePaseoApi = Pick<PaseoApi, "agents" | "workspaces" | "providers">;

function isUsableServicePaseo(value: unknown): value is PaseoApi {
  if (!value || typeof value !== "object") return false;
  const candidate = value as {
    agents?: { ref?: unknown; create?: unknown; list?: unknown };
    workspaces?: { ref?: unknown };
    providers?: unknown;
  };
  return (
    typeof candidate.agents?.ref === "function" &&
    typeof candidate.agents?.create === "function" &&
    typeof candidate.agents?.list === "function" &&
    typeof candidate.workspaces?.ref === "function" &&
    typeof candidate.providers === "object" &&
    candidate.providers !== null
  );
}

/** Entry fail-closed: a Paseo >=0.23.0 host must provide the real shared service API. */
export function requireServicePaseo(server: unknown): PaseoApi {
  const paseo = (server as { paseo?: unknown } | null | undefined)?.paseo;
  if (!isUsableServicePaseo(paseo)) {
    throw new Error(
      "dsh-orchestrator requires the host-provided server.paseo (Paseo >=0.23.0 plugin host); refusing to start without the shared service API.",
    );
  }
  return paseo;
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export class ServicePaseoAdapter {
  readonly #paseo: PaseoApi;
  readonly #activeCancels = new Set<(reason: Error) => void>();
  #disposed = false;

  constructor(paseo: PaseoApi) {
    if (!paseo || typeof paseo !== "object") {
      throw new Error(
        "ServicePaseoAdapter requires the host-provided server.paseo (Paseo >=0.23.0 plugin host); refusing to use an unusable shared service API.",
      );
    }
    this.#paseo = paseo;
  }

  /**
   * Run `fn` against the shared service API with a fresh per-call AbortController
   * and hard timeout. The shared API is never disposed or closed; timeout/dispose
   * only aborts this call's signal and rejects this call.
   */
  async withPaseoApi<T>(
    fn: (paseo: PaseoApi, signal: AbortSignal) => Promise<T>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    if (this.#disposed) throw new Error("ServicePaseoAdapter has been disposed.");
    const timeoutMs = positiveTimeout(options?.timeoutMs, DEFAULT_WITH_PASEO_TIMEOUT_MS);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectRace: ((error: Error) => void) | undefined;
    let settled = false;

    const cancel = (reason: Error): void => {
      if (settled) return;
      settled = true;
      this.#activeCancels.delete(onDispose);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!controller.signal.aborted) controller.abort();
      rejectRace?.(reason);
    };
    const onDispose = (reason: Error): void => cancel(reason);
    this.#activeCancels.add(onDispose);

    const work = async (): Promise<T> => {
      try {
        return await fn(this.#paseo, controller.signal);
      } finally {
        this.#activeCancels.delete(onDispose);
      }
    };
    const workPromise = work();
    // A timed-out/disposed call is abandoned by the race below; late rejections must stay silent.
    workPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectRace = reject;
      timer = setTimeout(() => {
        cancel(new Error(`withPaseoApi timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    // The timeout promise only rejects; this side catch prevents an unhandled rejection if work wins
    // and the finally clears the timer before it can fire.
    timeoutPromise.catch(() => undefined);

    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } finally {
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      this.#activeCancels.delete(onDispose);
    }
  }

  /**
   * R224: in-place model/thinking switch over the shared service API.
   * 0.23.0 hosts advertise agentConfigApply, so one atomic applyConfig call is
   * used. DSH06: a null/blank thinking option is omitted from the patch entirely.
   */
  async switchAgentModelInPlace(
    agentId: string,
    modelId: string,
    thinkingOptionId: string | null,
    options?: { timeoutMs?: number },
  ): Promise<void> {
    if (this.#disposed) throw new Error("ServicePaseoAdapter has been disposed.");
    const timeoutMs = positiveTimeout(options?.timeoutMs, DEFAULT_SWITCH_TIMEOUT_MS);
    const effectiveThinking =
      typeof thinkingOptionId === "string" && thinkingOptionId.trim() ? thinkingOptionId.trim() : null;
    const patch = {
      model: modelId,
      ...(effectiveThinking !== null ? { thinkingOptionId: effectiveThinking } : {}),
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectRace: ((error: Error) => void) | undefined;
    let settled = false;

    const cancel = (reason: Error): void => {
      if (settled) return;
      settled = true;
      this.#activeCancels.delete(onDispose);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!controller.signal.aborted) controller.abort();
      rejectRace?.(reason);
    };
    const onDispose = (reason: Error): void => cancel(reason);
    this.#activeCancels.add(onDispose);

    const work = async (): Promise<void> => {
      try {
        if (this.#disposed || controller.signal.aborted) return;
        await this.#paseo.agents.ref(agentId).applyConfig(patch, { timeoutMs });
      } finally {
        this.#activeCancels.delete(onDispose);
      }
    };
    const workPromise = work();
    workPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectRace = reject;
      timer = setTimeout(() => {
        cancel(new Error(`switchAgentModelInPlace timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    timeoutPromise.catch(() => undefined);

    try {
      await Promise.race([workPromise, timeoutPromise]);
    } finally {
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      this.#activeCancels.delete(onDispose);
    }
  }

  /**
   * Stop accepting/cancelling this plugin's own background calls. The shared
   * server.paseo belongs to the plugin host and is deliberately left untouched.
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const reason = new Error("ServicePaseoAdapter has been disposed.");
    for (const cancel of Array.from(this.#activeCancels)) cancel(reason);
    this.#activeCancels.clear();
  }
}

/** Backwards-compatible structural shape used by engine tests and index.server.ts injection. */
export type ServicePaseoClient = Pick<ServicePaseoAdapter, "switchAgentModelInPlace" | "withPaseoApi" | "dispose">;
