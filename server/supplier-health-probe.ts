import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import type { ProbeSupplierHealthInput, SupplierHealthProbeClassification, SupplierHealthProbeResult } from "../shared/contracts.ts";
import { compareDeepSeekModelNames, isDeepSeekModelName } from "../shared/suppliers.ts";
import { defaultDshHome, resolveLocalSessionRoutes, resolveManagedSessionRoutes } from "./dsh-patch.ts";
import type { SupplierStore } from "./supplier-store.ts";
import { canonicalSupplierId, sanitizeSupplierFailureError, type LocalUpstreamProxy, type SupplierFactObservation, type UpstreamRouteConfig } from "./upstream-proxy.ts";
export const DEFAULT_SUPPLIER_HEALTH_PROBE_TIMEOUT_MS = 12_000;
export const SUPPLIER_HEALTH_PROBE_FORCE_COOLDOWN_MS = 10_000;
// Captured from a real `dsh --profile acp` streaming request (dsh 0.3.0-rc.4 / pi-ai 1.10.0 / OpenAI SDK 7.59.0)
// forwarded by LocalUpstreamProxy. The probe is an ordinary local proxy client: it never invents auth or header rules.
const DSH_PROBE_USER_AGENT = "deepseek-harness/0.3.0-rc.4 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/acp";
function probeClientHeaders(): Record<string, string> {
  return { accept: "application/json", "x-stainless-retry-count": "0", "x-stainless-lang": "js", "x-stainless-package-version": "7.59.0",
    "x-stainless-os": process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "MacOS" : "Linux", "x-stainless-arch": process.arch,
    "x-stainless-runtime": "node", "x-stainless-runtime-version": process.version, "user-agent": DSH_PROBE_USER_AGENT, "content-type": "application/json",
    "accept-language": "*", "sec-fetch-mode": "cors" };
}
/** Same captured streaming shape as real dsh, with minimal messages and <=16 output tokens. */
function probeRequestBody(model: string): string {
  return JSON.stringify({ model, messages: [{ role: "user", content: [{ type: "text", text: "Reply OK" }] }], stream: true,
    stream_options: { include_usage: true }, store: false, max_completion_tokens: 16 });
}
export type SupplierHealthProbeStore = Pick<SupplierStore, "getDocument" | "getSecretsSnapshot" | "resolveSchedulingModelName" | "hasActiveManagedSuppliers">;
export type SupplierHealthProbeProxy = Pick<LocalUpstreamProxy, "ensureStarted" | "registerSessionRoutes" | "unregisterSessionRoutes" | "getSupplierObservation">;
export interface SupplierHealthProbeOptions { supplierStore: SupplierHealthProbeStore; proxy: SupplierHealthProbeProxy; dshHome?: string; env?: Readonly<Record<string, string | undefined>>; now?: () => number; isDisposed?: () => boolean; }
/** Caller-facing input before schema defaults are materialized. */
export type SupplierHealthProbeRequest = Omit<ProbeSupplierHealthInput, "timeoutMs" | "force"> & { timeoutMs?: number; force?: boolean };
interface ResolvedProbeTarget { supplierId: string; route: UpstreamRouteConfig; models: string[]; }
type TargetResolution = { ok: true; target: ResolvedProbeTarget } | { ok: false; reason: string };
interface FlightEntry { task: Promise<SupplierHealthProbeResult>; controller: AbortController; waiters: number; settled: boolean; }
function disposedError(): Error { return new Error("dsh-orchestrator has been disposed."); }
function abortError(): Error { return Object.assign(new Error("供应商健康探测已取消"), { name: "AbortError" }); }
function isHttpUrl(baseUrl: string): boolean {
  try { return ["http:", "https:"].includes(new URL(baseUrl).protocol); } catch { return false; }
}
function localModelNames(profile: Record<string, unknown>): string[] {
  if (!Array.isArray(profile.models)) return [];
  const names: string[] = [];
  for (const entry of profile.models) {
    const raw =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object" && !Array.isArray(entry)
          ? ((entry as { id?: unknown; name?: unknown }).id ?? (entry as { id?: unknown; name?: unknown }).name ?? "")
          : "";
    const id = typeof raw === "string" ? raw.trim() : "";
    if (id && !names.includes(id)) names.push(id);
  }
  return names;
}
function chooseProbeModel(store: SupplierHealthProbeStore, models: readonly string[], explicitModelName: string | undefined): string | null {
  const explicit = explicitModelName?.trim();
  if (explicit) return explicit;
  const scheduling = store.resolveSchedulingModelName()?.trim();
  if (scheduling && models.includes(scheduling)) return scheduling;
  return models.filter((name) => isDeepSeekModelName(name)).sort((a, b) => compareDeepSeekModelNames(a, b))[0] ?? models[0] ?? null;
}
function probeResult(canonical: string, supplierId: string, model: string | null, classification: SupplierHealthProbeClassification, httpStatus: number | null, code: string | null, reason: string | null, latencyMs: number, probedAt: number): SupplierHealthProbeResult {
  return { ok: classification === "available", canonicalSupplierId: canonical, supplierId, testedModel: model, classification, httpStatus, code, sanitizedReason: reason, latencyMs, probedAt };
}
/**
 * R200 amended design: ordinary streaming client of LocalUpstreamProxy. Route/auth/header construction
 * is shared with real session overlays; the outcome is read only from proxy facts recorded after start.
 */
export class SupplierHealthProbe {
  readonly #store: SupplierHealthProbeStore;
  readonly #proxy: SupplierHealthProbeProxy;
  readonly #dshHome: string;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #nowFn: () => number;
  readonly #isDisposedCheck?: () => boolean;
  readonly #inFlight = new Map<string, FlightEntry>();
  readonly #lastResults = new Map<string, SupplierHealthProbeResult>();
  #disposed = false;
  constructor(options: SupplierHealthProbeOptions) {
    this.#store = options.supplierStore;
    this.#proxy = options.proxy;
    this.#dshHome = options.dshHome?.trim() || defaultDshHome();
    this.#env = options.env ?? process.env;
    this.#nowFn = options.now ?? (() => Date.now());
    this.#isDisposedCheck = options.isDisposed;
  }
  #isDisposed(): boolean { return this.#disposed || this.#isDisposedCheck?.() === true; }
  #now(): number { return this.#nowFn(); }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const entry of this.#inFlight.values()) entry.controller.abort();
    this.#lastResults.clear();
  }
  async #resolveTarget(canonical: string): Promise<TargetResolution> {
    const document = this.#store.getDocument();
    const managed = document.suppliers.find((supplier) => canonicalSupplierId(supplier.id) === canonical);
    const managedMode = this.#store.hasActiveManagedSuppliers();
    if (managed && managed.enabled && managed.models.length > 0) {
      if (!managed.baseURL?.trim()) return { ok: false, reason: "受管供应商没有有效 baseURL。" };
      const built = await resolveManagedSessionRoutes({
        document, secrets: this.#store.getSecretsSnapshot(), dshHome: this.#dshHome, env: this.#env, onlySupplierId: managed.id,
      });
      const route = built.routes.get(managed.id);
      if (!route || !isHttpUrl(route.baseUrl)) return { ok: false, reason: "受管供应商没有有效 baseURL。" };
      return { ok: true, target: { supplierId: managed.id, route, models: managed.models.map((model) => model.id.trim()).filter(Boolean) } };
    }
    if (managedMode) return { ok: false, reason: managed ? "受管供应商未启用或没有可用模型。" : "受管模式已启用，指定供应商不是启用的受管供应商。" };
    // Non-managed sessions use LocalUpstreamProxy only while no managed supplier is active; read the same local route interpreter.
    const local = await resolveLocalSessionRoutes({ dshHome: this.#dshHome, env: this.#env });
    if (!local.ok) return { ok: false, reason: "本地 dsh 路由不可用或未配置。" };
    for (const [rawRouteId, profile] of local.profiles) {
      if (canonicalSupplierId(rawRouteId) !== canonical) continue;
      const route = local.routes.get(rawRouteId);
      if (!route) continue;
      const api = typeof profile.api === "string" ? profile.api.trim().toLowerCase() : "";
      if (api && api !== "openai-completions") return { ok: false, reason: "该本地路由的 API 协议不支持健康探针（仅支持 openai-completions）。" };
      const models = localModelNames(profile);
      if (models.length === 0) return { ok: false, reason: "本地路由没有可用模型。" };
      return { ok: true, target: { supplierId: rawRouteId.trim() || rawRouteId, route, models } };
    }
    return { ok: false, reason: "未找到匹配的启用供应商。" };
  }
  #sendLocalProbeRequest(params: { proxyBaseUrl: string; routeToken: string; supplierId: string; model: string; timeoutMs: number; signal: AbortSignal }): Promise<number> {
    const body = probeRequestBody(params.model);
    const headers = { ...probeClientHeaders(), "content-length": String(Buffer.byteLength(body)) };
    const url = new URL(`/s/${encodeURIComponent(params.routeToken)}/${encodeURIComponent(params.supplierId)}/chat/completions`, params.proxyBaseUrl).toString();
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        params.signal.removeEventListener("abort", onAbort);
      };
      const finish = (error: Error | null, statusCode = 0) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          req.destroy();
          reject(error);
        } else {
          resolve(statusCode);
        }
      };
      const onAbort = () => finish(abortError());
      const req = httpRequest(url, { method: "POST", headers }, (res) => {
        const statusCode = res.statusCode ?? 0;
        res.on("data", () => undefined);
        res.on("end", () => finish(null, statusCode));
        res.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
        res.on("aborted", () => finish(Object.assign(new Error("本地代理响应流提前中止"), { code: "ECONNRESET" })));
      });
      req.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
      if (params.signal.aborted) return finish(abortError());
      params.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(Object.assign(new Error(`供应商健康探测超时（${params.timeoutMs}ms）`), { code: "ETIMEDOUT" })), params.timeoutMs);
      timer.unref?.();
      req.end(body);
    });
  }
  #mapObservedOutcome(before: SupplierFactObservation | null, after: SupplierFactObservation | null, target: ResolvedProbeTarget, model: string, canonical: string, latencyMs: number, now: number, status: number | null): SupplierHealthProbeResult | null {
    if (!after || after.revision === (before?.revision ?? 0)) return null;
    if (after.lastOutcome === "success") return probeResult(canonical, target.supplierId, model, "available", status ?? 200, null, null, latencyMs, now);
    if (after.lastOutcome === "failure" && after.lastFailure) {
      const classification = after.lastFailure.kind === "quota_exhausted" ? "quota_exhausted" : "non_quota";
      const reason = sanitizeSupplierFailureError(after.lastFailure.sanitizedError) || "供应商请求失败。";
      return probeResult(canonical, target.supplierId, model, classification, after.lastFailure.httpStatus, after.lastFailure.code, reason, latencyMs, now);
    }
    return null;
  }
  async #runProbe(input: SupplierHealthProbeRequest, canonical: string, signal: AbortSignal): Promise<SupplierHealthProbeResult> {
    const started = performance.now();
    const rawId = typeof input.supplierId === "string" ? input.supplierId : "";
    const requestedId = rawId.trim() || rawId;
    const elapsed = () => Math.max(0, Math.round(performance.now() - started));
    const configError = (reason: string) => probeResult(canonical, requestedId, null, "config_error", null, null, sanitizeSupplierFailureError(reason).slice(0, 300), elapsed(), this.#now());
    const checkCancelled = () => { if (this.#isDisposed()) throw disposedError(); if (signal.aborted) throw abortError(); };
    checkCancelled();
    const resolution = await this.#resolveTarget(canonical);
    checkCancelled();
    if (!resolution.ok) return configError(resolution.reason || "供应商配置不可用。");
    const target = resolution.target;
    const model = chooseProbeModel(this.#store, target.models, input.modelName);
    if (!model) return configError("供应商没有可用模型。");
    const timeoutMs = Math.min(15_000, Math.max(1_000, Math.trunc(input.timeoutMs ?? DEFAULT_SUPPLIER_HEALTH_PROBE_TIMEOUT_MS)));
    const routeToken = `r200-probe-route-${randomUUID()}`;
    const before = this.#proxy.getSupplierObservation(target.supplierId);
    let responseStatus: number | null = null;
    let localError: unknown = null;
    let registered = false;
    try {
      const { baseUrl } = await this.#proxy.ensureStarted();
      checkCancelled();
      this.#proxy.registerSessionRoutes(routeToken, `r200-probe-session-${randomUUID()}`, new Map([[target.supplierId, target.route]]));
      registered = true;
      responseStatus = await this.#sendLocalProbeRequest({
        proxyBaseUrl: baseUrl, routeToken, supplierId: target.supplierId, model, signal,
        timeoutMs: Math.max(1, timeoutMs - Math.round(performance.now() - started)),
      });
    } catch (error) {
      if (this.#isDisposed()) throw disposedError();
      if (signal.aborted) throw abortError();
      localError = error;
    } finally {
      if (registered) this.#proxy.unregisterSessionRoutes(routeToken);
    }
    checkCancelled();
    const after = this.#proxy.getSupplierObservation(target.supplierId);
    const now = this.#now();
    const mapped = this.#mapObservedOutcome(before, after, target, model, canonical, elapsed(), now, responseStatus);
    if (mapped) return mapped;
    if (localError) {
      const raw = localError && typeof localError === "object" && "code" in localError && typeof (localError as { code?: unknown }).code === "string" ? (localError as { code: string }).code.trim() : "";
      const reason = sanitizeSupplierFailureError(localError instanceof Error ? localError.message : String(localError)) || "本地代理请求失败。";
      return probeResult(canonical, target.supplierId, model, "non_quota", null, raw ? sanitizeSupplierFailureError(raw) : null, reason, elapsed(), now);
    }
    if (responseStatus === 400) {
      return probeResult(canonical, target.supplierId, model, "probe_protocol_error", 400, null, "上游拒绝了流式探针请求（HTTP 400），代理未记录供应商故障。", elapsed(), now);
    }
    if (responseStatus !== null && responseStatus >= 200 && responseStatus < 300) {
      return probeResult(canonical, target.supplierId, model, "probe_protocol_error", responseStatus, null, "上游 2xx 响应未提供可确认的正常流式完成证据，代理未记录成功。", elapsed(), now);
    }
    const reason = responseStatus === null ? "健康探针未获得上游结果。" : `本地代理返回 HTTP ${responseStatus} 且未记录新的供应商事实。`;
    return probeResult(canonical, target.supplierId, model, "non_quota", responseStatus, null, reason, elapsed(), now);
  }
  #waitForFlight(entry: FlightEntry, signal?: AbortSignal): Promise<SupplierHealthProbeResult> {
    entry.waiters += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0 && !entry.settled) entry.controller.abort();
    };
    if (!signal) {
      entry.task.then(() => release(), () => release());
      return entry.task;
    }
    return new Promise<SupplierHealthProbeResult>((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        release();
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.task.then(
        (value) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          release();
          resolve(value);
        },
        (error) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          release();
          reject(error);
        },
      );
    });
  }
  /** Single-flight by canonical id; per-waiter AbortSignal cancels only that waiter unless it was the last one. */
  probe(input: SupplierHealthProbeRequest, signal?: AbortSignal): Promise<SupplierHealthProbeResult> {
    const canonical = canonicalSupplierId(input.supplierId);
    if (this.#isDisposed()) return Promise.reject(disposedError());
    if (signal?.aborted) return Promise.reject(abortError());
    let existing = this.#inFlight.get(canonical);
    if (existing?.controller.signal.aborted && existing.waiters === 0) {
      this.#inFlight.delete(canonical);
      existing = undefined;
    }
    if (existing) return this.#waitForFlight(existing, signal);
    if (input.force === true) {
      const cached = this.#lastResults.get(canonical);
      if (cached && this.#now() - cached.probedAt < SUPPLIER_HEALTH_PROBE_FORCE_COOLDOWN_MS) return Promise.resolve({ ...cached, throttled: true });
    }
    const normalized: SupplierHealthProbeRequest = { ...input, timeoutMs: input.timeoutMs ?? DEFAULT_SUPPLIER_HEALTH_PROBE_TIMEOUT_MS, force: input.force === true };
    const controller = new AbortController();
    let entry!: FlightEntry;
    const task = this.#runProbe(normalized, canonical, controller.signal)
      .then((result) => {
        if (!this.#isDisposed()) this.#lastResults.set(canonical, result);
        return result;
      })
      .finally(() => {
        entry.settled = true;
        if (this.#inFlight.get(canonical) === entry) this.#inFlight.delete(canonical);
      });
    entry = { task, controller, waiters: 0, settled: false };
    this.#inFlight.set(canonical, entry);
    return this.#waitForFlight(entry, signal);
  }
}
