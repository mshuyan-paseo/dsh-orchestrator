import type { IncomingMessage } from "node:http";
import { performance } from "node:perf_hooks";
import {
  compareDeepSeekModelNames,
  findInvalidHttpHeaders,
  isDeepSeekModelName,
  type ManagedSupplierConfig,
} from "../shared/suppliers.ts";
import type {
  ProbeSupplierHealthInput,
  SupplierHealthProbeClassification,
  SupplierHealthProbeResult,
} from "../shared/contracts.ts";
import { PLUGIN_VERSION } from "../shared/version.ts";
import { defaultDshHome, readEffectiveLocalDshRoutes } from "./dsh-patch.ts";
import { readCredentialsRefs } from "./dsh-sync.ts";
import { classifyStructuredUpstreamFailure } from "./errors.ts";
import { redactSecretFromError } from "./model-fetcher.ts";
import { sanitizeDisplayText } from "./rpc-boundary.ts";
import type { SupplierStore } from "./supplier-store.ts";
import {
  canonicalSupplierId,
  createResponseDecompressor,
  extractStructuredFieldsFromJson,
  isErrorEnvelope,
  openProxiedHttpRequest,
  sanitizeSupplierFailureError,
  type LocalUpstreamProxy,
  type SupplierFailureFactKind,
} from "./upstream-proxy.ts";

export const DEFAULT_SUPPLIER_HEALTH_PROBE_TIMEOUT_MS = 12_000;
export const SUPPLIER_HEALTH_PROBE_FORCE_COOLDOWN_MS = 10_000;
const MAX_PROBE_RESPONSE_BYTES = 128 * 1024;
const BLOCKED_PROBE_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
]);
const CONFIG_ERROR_REASON = "供应商不存在、已禁用、无有效 baseURL 或无可用模型。";

export type SupplierHealthProbeStore = Pick<SupplierStore, "getDocument" | "getSecret" | "resolveSchedulingModelName">;

export interface SupplierHealthProbeOptions {
  supplierStore: SupplierHealthProbeStore;
  proxy: Pick<LocalUpstreamProxy, "recordSupplierSuccess" | "recordSupplierFailure">;
  dshHome?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  isDisposed?: () => boolean;
}

/** Caller-facing input before schema defaults are materialized. */
export type SupplierHealthProbeRequest = Omit<ProbeSupplierHealthInput, "timeoutMs" | "force"> & {
  timeoutMs?: number;
  force?: boolean;
};

interface ResolvedProbeTarget {
  supplierId: string;
  baseURL: string;
  apiKey?: string;
  headers: Record<string, string>;
  models: string[];
}

type TargetResolution = { ok: true; target: ResolvedProbeTarget } | { ok: false; reason: string };

interface RawProbeResponse {
  statusCode: number;
  headers: IncomingMessage["headers"];
  bodyText: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function disposedError(): Error {
  return new Error("dsh-orchestrator has been disposed.");
}

function abortError(): Error {
  const error = new Error("供应商健康探测已取消");
  error.name = "AbortError";
  return error;
}

function localModelNames(profile: Record<string, unknown>): string[] {
  if (!Array.isArray(profile.models)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const entry of profile.models) {
    const rawId = typeof entry === "string"
      ? entry
      : isPlainRecord(entry)
        ? (typeof entry.id === "string" ? entry.id : typeof entry.name === "string" ? entry.name : "")
        : "";
    const id = rawId.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      names.push(id);
    }
  }
  return names;
}

function buildCompletionsUrl(baseURL: string): URL | null {
  try {
    const endpoint = new URL(baseURL.trim());
    if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") return null;
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/chat/completions`;
    return endpoint;
  } catch {
    return null;
  }
}

function chooseProbeModel(
  store: SupplierHealthProbeStore,
  models: readonly string[],
  explicitModelName: string | undefined,
): string | null {
  const explicit = explicitModelName?.trim();
  if (explicit) return explicit;
  const scheduling = store.resolveSchedulingModelName()?.trim();
  if (scheduling && models.includes(scheduling)) return scheduling;
  const latestDeepSeek = models
    .filter((name) => isDeepSeekModelName(name))
    .sort((left, right) => compareDeepSeekModelNames(left, right))[0];
  return latestDeepSeek ?? models[0] ?? null;
}

function buildProbeRequest(target: ResolvedProbeTarget, body: string): { headers: Record<string, string>; extraSecrets: string[] } {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "accept-encoding": "gzip, deflate, br",
    "user-agent": `dsh-orchestrator/${PLUGIN_VERSION}`,
    "content-length": String(Buffer.byteLength(body)),
  };
  const extraSecrets: string[] = [];
  let customAuthorization: string | undefined;
  if (target.apiKey) extraSecrets.push(target.apiKey);
  for (const [name, value] of Object.entries(target.headers)) {
    const lower = name.toLowerCase();
    const trimmed = value.trim();
    if (trimmed.length >= 6) extraSecrets.push(trimmed);
    if (lower === "authorization") {
      customAuthorization = value;
      const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
      if (bearer?.[1] && bearer[1].length >= 6) extraSecrets.push(bearer[1]);
      continue;
    }
    if (BLOCKED_PROBE_HEADERS.has(lower)) continue;
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lower) delete headers[existing];
    }
    headers[name] = value;
  }
  if (target.apiKey) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === "authorization") delete headers[existing];
    }
    headers.authorization = `Bearer ${target.apiKey}`;
  } else if (customAuthorization) {
    headers.authorization = customAuthorization;
  }
  return { headers, extraSecrets };
}

/**
 * R200 stage 1 data-plane health probe. It reuses the orchestrator's proxied HTTP stack and the
 * single structured-failure classifier, performs real minimal inference, and returns only
 * sanitized facts. State is in-memory: per-canonical single-flight, plus a 10s force-probe cache.
 */
export class SupplierHealthProbe {
  readonly #store: SupplierHealthProbeStore;
  readonly #proxy: Pick<LocalUpstreamProxy, "recordSupplierSuccess" | "recordSupplierFailure">;
  readonly #dshHome: string;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #nowFn: () => number;
  readonly #isDisposedCheck?: () => boolean;
  readonly #inFlight = new Map<string, Promise<SupplierHealthProbeResult>>();
  readonly #lastResults = new Map<string, SupplierHealthProbeResult>();
  readonly #cancellers = new Set<() => void>();
  #disposed = false;

  constructor(options: SupplierHealthProbeOptions) {
    this.#store = options.supplierStore;
    this.#proxy = options.proxy;
    this.#dshHome = options.dshHome?.trim() || defaultDshHome();
    this.#env = options.env ?? process.env;
    this.#nowFn = options.now ?? (() => Date.now());
    this.#isDisposedCheck = options.isDisposed;
  }

  #isDisposed(): boolean {
    return this.#disposed || this.#isDisposedCheck?.() === true;
  }

  #now(): number {
    return this.#nowFn();
  }

  cancelInFlight(): void {
    this.#disposed = true;
    for (const cancel of [...this.#cancellers]) cancel();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.cancelInFlight();
    this.#lastResults.clear();
  }

  async #resolveTarget(canonical: string): Promise<TargetResolution> {
    let credentialRefs: Record<string, string> | null = null;
    const resolveEnvName = async (apiKeyEnv: string): Promise<string | undefined> => {
      const name = apiKeyEnv.trim();
      if (!name) return undefined;
      if (credentialRefs === null) {
        credentialRefs = await readCredentialsRefs(this.#dshHome).catch(() => ({} as Record<string, string>));
      }
      const fromRefs = typeof credentialRefs[name] === "string" ? credentialRefs[name]!.trim() : "";
      if (fromRefs) return fromRefs;
      const fromEnv = this.#env[name];
      return typeof fromEnv === "string" && fromEnv.trim() ? fromEnv.trim() : undefined;
    };

    const document = this.#store.getDocument();
    const managed: ManagedSupplierConfig | undefined = document.suppliers.find(
      (supplier) => canonicalSupplierId(supplier.id) === canonical,
    );
    if (managed) {
      if (!managed.enabled) return { ok: false, reason: "受管供应商未启用。" };
      if (!managed.baseURL?.trim()) return { ok: false, reason: "受管供应商没有有效 baseURL。" };
      let apiKey = this.#store.getSecret(managed.id)?.trim() || undefined;
      if (!apiKey && managed.apiKeyEnv) apiKey = await resolveEnvName(managed.apiKeyEnv);
      const models = managed.models.map((model) => model.id.trim()).filter(Boolean);
      if (models.length === 0) return { ok: false, reason: "供应商没有可用模型。" };
      return {
        ok: true,
        target: {
          supplierId: managed.id,
          baseURL: managed.baseURL.trim(),
          ...(apiKey ? { apiKey } : {}),
          headers: { ...managed.headers },
          models,
        },
      };
    }

    // Non-managed fallback: read the same effective acp/home routes as dsh-patch.ts. Read-only.
    const routes = await readEffectiveLocalDshRoutes(this.#dshHome);
    for (const [rawRouteId, rawProfile] of routes) {
      if (canonicalSupplierId(rawRouteId) !== canonical) continue;
      const profile = isPlainRecord(rawProfile) ? rawProfile : {};
      const baseURL = typeof profile.baseURL === "string" ? profile.baseURL.trim() : "";
      if (!baseURL) return { ok: false, reason: "本地路由没有有效 baseURL。" };
      let apiKey: string | undefined;
      if (typeof profile.apiKeyEnv === "string" && profile.apiKeyEnv.trim()) {
        apiKey = await resolveEnvName(profile.apiKeyEnv);
      }
      if (!apiKey && typeof profile.apiKey === "string" && profile.apiKey.trim()) apiKey = profile.apiKey.trim();
      const headers: Record<string, string> = {};
      if (isPlainRecord(profile.headers)) {
        for (const [name, value] of Object.entries(profile.headers)) {
          if (typeof value === "string") headers[name] = value;
        }
      }
      const models = localModelNames(profile);
      if (models.length === 0) return { ok: false, reason: "本地路由没有可用模型。" };
      return {
        ok: true,
        target: { supplierId: rawRouteId.trim() || rawRouteId, baseURL, ...(apiKey ? { apiKey } : {}), headers, models },
      };
    }
    return { ok: false, reason: "未找到匹配的启用供应商。" };
  }

  #executeHttp(params: {
    targetUrl: URL;
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<RawProbeResponse> {
    const { targetUrl, headers, body, timeoutMs, signal } = params;
    return new Promise<RawProbeResponse>((resolve, reject) => {
      let settled = false;
      let cancelOutbound: () => void = () => undefined;
      let overallTimer: ReturnType<typeof setTimeout> | undefined;
      let disposeWatch: ReturnType<typeof setInterval> | undefined;
      const onAbort = () => finishError(abortError());
      const cleanup = () => {
        if (overallTimer) clearTimeout(overallTimer);
        if (disposeWatch) clearInterval(disposeWatch);
        signal?.removeEventListener("abort", onAbort);
        this.#cancellers.delete(cancelActive);
      };
      const finishError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        cancelOutbound();
        reject(error);
      };
      const finishOk = (response: RawProbeResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        cancelOutbound();
        resolve(response);
      };
      const cancelActive = () => {
        if (settled) return;
        finishError(this.#isDisposed() ? disposedError() : abortError());
      };
      if (this.#isDisposed()) return finishError(disposedError());
      if (signal?.aborted) return finishError(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#cancellers.add(cancelActive);
      overallTimer = setTimeout(() => {
        finishError(Object.assign(new Error(`供应商健康探测超时（${timeoutMs}ms）`), { code: "ETIMEDOUT" }));
      }, timeoutMs);
      overallTimer.unref?.();
      disposeWatch = setInterval(() => {
        if (this.#isDisposed()) finishError(disposedError());
      }, 100);
      disposeWatch.unref?.();
      try {
        cancelOutbound = openProxiedHttpRequest({
          targetUrl,
          method: "POST",
          headers,
          timeoutMs,
          env: this.#env,
          selfPort: null,
          onResponse: (res) => {
            const statusCode = res.statusCode ?? 502;
            const decompressor = createResponseDecompressor(res.headers);
            const stream: NodeJS.ReadableStream = decompressor ? res.pipe(decompressor) : res;
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            const finish = () => finishOk({ statusCode, headers: res.headers, bodyText: Buffer.concat(chunks).toString("utf8") });
            stream.on("data", (rawChunk: Buffer) => {
              if (settled) return;
              const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
              const remaining = MAX_PROBE_RESPONSE_BYTES - totalBytes;
              if (chunk.length > remaining) {
                if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
                totalBytes += Math.max(0, remaining);
                finish();
                return;
              }
              chunks.push(chunk);
              totalBytes += chunk.length;
            });
            stream.on("end", finish);
            stream.on("error", (error: Error) => finishError(error instanceof Error ? error : new Error(String(error))));
            if (decompressor) res.on("error", (error: Error) => finishError(error instanceof Error ? error : new Error(String(error))));
          },
          onError: (error) => finishError(error),
          onClientRequest: (clientReq) => {
            clientReq.end(body);
          },
        });
      } catch (error) {
        finishError(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #finishHttpClassification(
    raw: RawProbeResponse,
    target: ResolvedProbeTarget,
    model: string,
    canonical: string,
    extraSecrets: readonly string[],
    latencyMs: number,
    now: number,
    status: number,
  ): SupplierHealthProbeResult {
    // Redact before parsing so echoed credentials can never reach rawMessage/rawCode/reason.
    const redactedBody = sanitizeDisplayText(redactSecretFromError(raw.bodyText, target.apiKey, extraSecrets));
    const trimmed = redactedBody.trim();
    let parsed: unknown = null;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
    }
    const isSuccessStatus = status >= 200 && status < 300;
    if (isSuccessStatus && !isErrorEnvelope(parsed)) {
      this.#proxy.recordSupplierSuccess(target.supplierId, now);
      return {
        ok: true,
        canonicalSupplierId: canonical,
        supplierId: target.supplierId,
        testedModel: model,
        classification: "available",
        httpStatus: status,
        code: null,
        sanitizedReason: null,
        latencyMs,
        probedAt: now,
      };
    }

    const fallback = trimmed ? trimmed.slice(0, 500) : `HTTP ${status}`;
    const extracted = parsed !== null ? extractStructuredFieldsFromJson(parsed, status, raw.headers, fallback, now) : null;
    const kind = extracted?.failureKind ?? classifyStructuredUpstreamFailure({ httpStatus: status, rawMessage: fallback });
    const rawCode = extracted ? extracted.rawCode ?? extracted.rawType ?? null : null;
    const rawMessage = extracted?.rawMessage || fallback;
    const classification: SupplierHealthProbeClassification =
      status === 400 && kind === "none"
        ? "probe_protocol_error"
        : kind === "quota_exhausted"
          ? "quota_exhausted"
          : "non_quota";
    const sanitizedReason = sanitizeSupplierFailureError(rawMessage || `HTTP ${status}`, target.apiKey, extraSecrets) || `HTTP ${status}`;
    const code = rawCode === null ? null : sanitizeSupplierFailureError(rawCode, target.apiKey, extraSecrets);
    if (kind !== "none") {
      this.#proxy.recordSupplierFailure(target.supplierId, {
        kind: kind as SupplierFailureFactKind,
        occurredAt: now,
        httpStatus: status,
        code,
        sanitizedError: sanitizedReason,
      });
    }
    return {
      ok: false,
      canonicalSupplierId: canonical,
      supplierId: target.supplierId,
      testedModel: model,
      classification,
      httpStatus: status,
      code,
      sanitizedReason,
      latencyMs,
      probedAt: now,
    };
  }

  async #runProbe(
    input: SupplierHealthProbeRequest,
    canonical: string,
    signal?: AbortSignal,
  ): Promise<SupplierHealthProbeResult> {
    const started = performance.now();
    const rawId = typeof input.supplierId === "string" ? input.supplierId : "";
    const requestedId = rawId.trim() || rawId;
    const elapsed = () => Math.max(0, Math.round(performance.now() - started));
    const configError = (reason: string): SupplierHealthProbeResult => ({
      ok: false,
      canonicalSupplierId: canonical,
      supplierId: requestedId,
      testedModel: null,
      classification: "config_error",
      httpStatus: null,
      code: null,
      sanitizedReason: reason.slice(0, 300),
      latencyMs: elapsed(),
      probedAt: this.#now(),
    });
    const checkCancelled = () => {
      if (this.#isDisposed()) throw disposedError();
      if (signal?.aborted) throw abortError();
    };
    checkCancelled();
    const resolution = await this.#resolveTarget(canonical);
    checkCancelled();
    if (!resolution.ok) return configError(resolution.reason || CONFIG_ERROR_REASON);
    const target = resolution.target;
    const targetUrl = buildCompletionsUrl(target.baseURL);
    if (!targetUrl) return configError("供应商没有有效 baseURL。");
    const model = chooseProbeModel(this.#store, target.models, input.modelName);
    if (!model) return configError("供应商没有可用模型。");
    const body = JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply OK" }],
      max_tokens: 16,
      temperature: 0,
      stream: false,
    });
    const { headers, extraSecrets } = buildProbeRequest(target, body);
    if (findInvalidHttpHeaders(headers).length > 0) return configError("供应商请求头或凭据包含非法 HTTP 头字符。");
    const timeoutMs = Math.min(15_000, Math.max(1_000, Math.trunc(input.timeoutMs ?? DEFAULT_SUPPLIER_HEALTH_PROBE_TIMEOUT_MS)));
    let raw: RawProbeResponse;
    try {
      raw = await this.#executeHttp({ targetUrl, headers, body, timeoutMs, signal });
    } catch (error) {
      if (this.#isDisposed()) throw disposedError();
      if (signal?.aborted) throw abortError();
      const now = this.#now();
      const message = error instanceof Error ? error.message : String(error);
      const rawCode = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code.trim()
        : "";
      const code = rawCode ? sanitizeSupplierFailureError(rawCode, target.apiKey, extraSecrets) : null;
      const reason = sanitizeSupplierFailureError(message || "供应商网络请求失败。", target.apiKey, extraSecrets) || "供应商网络请求失败。";
      this.#proxy.recordSupplierFailure(target.supplierId, {
        kind: "supplier_unavailable",
        occurredAt: now,
        httpStatus: null,
        code,
        sanitizedError: reason,
      });
      return {
        ok: false,
        canonicalSupplierId: canonical,
        supplierId: target.supplierId,
        testedModel: model,
        classification: "non_quota",
        httpStatus: null,
        code,
        sanitizedReason: reason,
        latencyMs: elapsed(),
        probedAt: now,
      };
    }
    checkCancelled();
    return this.#finishHttpClassification(raw, target, model, canonical, extraSecrets, elapsed(), this.#now(), raw.statusCode);
  }

  /**
   * Single-flight entry point. Concurrent callers with the same canonical id share one Promise;
   * force=true inside the 10s window returns the last completed result marked throttled:true.
   */
  probe(input: SupplierHealthProbeRequest, signal?: AbortSignal): Promise<SupplierHealthProbeResult> {
    const canonical = canonicalSupplierId(input.supplierId);
    if (this.#isDisposed()) return Promise.reject(disposedError());
    if (signal?.aborted) return Promise.reject(abortError());
    const inFlight = this.#inFlight.get(canonical);
    if (inFlight) return inFlight;
    if (input.force === true) {
      const cached = this.#lastResults.get(canonical);
      if (cached && this.#now() - cached.probedAt < SUPPLIER_HEALTH_PROBE_FORCE_COOLDOWN_MS) {
        return Promise.resolve({ ...cached, throttled: true });
      }
    }
    const normalized: SupplierHealthProbeRequest = {
      ...input,
      timeoutMs: input.timeoutMs ?? DEFAULT_SUPPLIER_HEALTH_PROBE_TIMEOUT_MS,
      force: input.force === true,
    };
    const promise = this.#runProbe(normalized, canonical, signal)
      .then((result) => {
        if (!this.#isDisposed()) this.#lastResults.set(canonical, result);
        return result;
      })
      .finally(() => {
        if (this.#inFlight.get(canonical) === promise) this.#inFlight.delete(canonical);
      });
    this.#inFlight.set(canonical, promise);
    return promise;
  }
}
