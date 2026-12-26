import { assertValidHttpHeaders, inferModelDefaults, isSecretBearingHeaderName, type DiscoveredModel } from "../shared/suppliers.ts";
import { createResponseDecompressor, openProxiedHttpRequest } from "./upstream-proxy.ts";
import { PLUGIN_VERSION } from "../shared/version.ts";
import { redactPrivateText } from "../shared/private-text-redaction.ts";

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 400;
const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/**
 * 240-O R106 D2: explicit bounded read for HTTP error bodies. Only the first bytes are needed for
 * the 240-char diagnostic summary; success payloads keep the separate 8MB limit above.
 */
export const MAX_ERROR_BODY_BYTES = 16 * 1024;
const BLOCKED_FETCH_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding"]);

export interface FetchUpstreamModelsOptions {
  baseURL: string;
  apiKey?: string;
  headers?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  retryDelayMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  isDisposed?: () => boolean;
}

export interface FetchUpstreamModelsResult {
  models: DiscoveredModel[];
  latencyMs: number;
}

export function buildModelsEndpointUrl(baseURL: string): URL {
  const parsed = new URL(baseURL.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的协议：${parsed.protocol}，仅支持 http:// 或 https://`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = cleanPath.endsWith("/models") ? cleanPath : `${cleanPath}/models`;
  return parsed;
}

/**
 * R138 D3 (242-DO, security hardening): THE single known-secret replacement primitive used by
 * every funnel that replaces literal configured credentials (API keys, extra secrets, route header
 * values, truncated error bodies). The legacy sequential `replaceAll` loop was order-dependent: a
 * short key that prefixes a longer key replaced the prefix first, leaving the longer key's suffix
 * in the output; partially overlapping keys could likewise leave fragments of either key behind.
 *
 * Deterministic algorithm: locate every occurrence of every candidate in the ORIGINAL text, merge
 * intersecting occurrence intervals into a covered span (the union always contains the complete
 * longer/overlapping secret), then emit one `[REDACTED]` per merged span while copying untouched
 * source between spans. Matching is against immutable source offsets, so:
 * - candidate order and duplicates never change the result;
 * - a shorter prefix/overlap can never consume a longer key or its suffix;
 * - already-emitted placeholders are never rescanned (termination is linear in text + matches).
 * Adjacent, non-overlapping occurrences remain separate placeholders, matching the old contract.
 */
export function replaceKnownSecrets(text: string, knownSecrets: readonly string[]): string {
  if (!text || knownSecrets.length === 0) return text;
  const candidates = [...new Set(knownSecrets.filter((value): value is string => typeof value === "string" && value.length > 0))];
  if (candidates.length === 0) return text;
  const intervals: Array<[number, number]> = [];
  for (const candidate of candidates) {
    if (candidate.length > text.length) continue;
    let from = 0;
    for (;;) {
      const at = text.indexOf(candidate, from);
      if (at < 0) break;
      intervals.push([at, at + candidate.length]);
      from = at + 1; // also discovers self-overlapping occurrences of the same key
    }
  }
  if (intervals.length === 0) return text;
  intervals.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const parts: string[] = [];
  let copiedUpTo = 0;
  let index = 0;
  while (index < intervals.length) {
    const [start, initialEnd] = intervals[index++]!;
    let end = initialEnd;
    while (index < intervals.length && intervals[index]![0] < end) {
      end = Math.max(end, intervals[index]![1]);
      index += 1;
    }
    parts.push(text.slice(copiedUpTo, start), "[REDACTED]");
    copiedUpTo = end;
  }
  parts.push(text.slice(copiedUpTo));
  return parts.join("");
}

export function redactSecretFromError(
  message: string,
  secret?: string,
  extraSecrets?: readonly string[],
  cap?: { maxLength: number; truncationMarker?: string },
): string {
  // 派单 144-A（DSH01/05）：已知动态密钥先按原值精确替换（任意形态的供应商 key 都不是正则），
  // 随后统一委托 shared/private-text-redaction.ts：绝对路径、凭据/URL/key=value 与邮箱全部隐藏。
  // R138 D3: replacement goes through the deterministic overlap/longest-safe primitive above.
  const knownSecrets: string[] = [];
  if (secret) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) knownSecrets.push(trimmed);
  }
  if (extraSecrets) {
    for (const extra of extraSecrets) {
      const trimmed = extra?.trim();
      if (trimmed && trimmed.length >= 6) knownSecrets.push(trimmed);
    }
  }
  const clean = replaceKnownSecrets(String(message ?? ""), knownSecrets);
  return redactPrivateText(clean, {
    mode: "all",
    redactEmails: true,
    credentialPlaceholder: "[REDACTED]",
    ...(cap === undefined ? {} : { maxLength: cap.maxLength, truncationMarker: cap.truncationMarker ?? "…" }),
  });
}

/**
 * 240-O R106 D2: when an HTTP error body was cut at MAX_ERROR_BODY_BYTES, the final bytes may be
 * a partial secret or half of an unknown token. Drop any suffix that is a proper prefix of a known
 * secret (API Key / extra secrets), then drop the trailing token that was cut mid-way, so the
 * bounded text handed to redaction/truncation can never contribute a secret fragment.
 */
export function sanitizeTruncatedErrorBody(
  bodyText: string,
  truncated: boolean,
  knownSecrets: readonly string[] = [],
): string {
  if (!truncated) return bodyText;
  let text = bodyText;
  // 240-O-r2 可选-01: a COMPLETE known secret may legitimately contain delimiters (`:` or a
  // space, e.g. `part1:part2secret` / `Basic dXNlcjpwYXNz`) and end exactly at the read limit.
  // Replace full known secrets first so trailing-token trimming can never cut them into a prefix
  // fragment. R138 D3: the replacement is the same deterministic interval-union primitive as
  // redactSecretFromError, so prefix/overlapping keys cannot leave a longer key's suffix behind and
  // already-emitted placeholders are never rescanned (keys such as `REDACTED`, `[REDACTED]`,
  // `DACT` or `[RED` terminate immediately with no sentinel probing).
  const fullSecrets = knownSecrets.map((rawSecret) => rawSecret?.trim() ?? "").filter((secret) => secret.length >= 4);
  if (fullSecrets.length > 0) {
    text = replaceKnownSecrets(text, fullSecrets);
  }
  // Strip a trailing suffix that could be the beginning of a known dynamic secret. Repeat because
  // removing one partial secret can expose another one directly before it.
  let stripped = true;
  while (stripped && text.length > 0) {
    stripped = false;
    let cutAt = text.length;
    for (const rawSecret of knownSecrets) {
      const secret = rawSecret?.trim() ?? "";
      if (secret.length < 4) continue;
      const maxPrefix = Math.min(secret.length - 1, text.length);
      for (let prefixLength = maxPrefix; prefixLength > 0; prefixLength -= 1) {
        if (text.endsWith(secret.slice(0, prefixLength))) {
          cutAt = Math.min(cutAt, text.length - prefixLength);
          break;
        }
      }
    }
    if (cutAt < text.length) {
      text = text.slice(0, cutAt);
      stripped = true;
    }
  }
  // The last whitespace/structural delimiter bounds the token that was possibly cut by the read
  // limit. Everything after it is incomplete and discarded; complete text before it is preserved.
  let safeEnd = text.length;
  while (safeEnd > 0 && !/[\s,;:"'{}[\]()<>]/.test(text[safeEnd - 1]!)) {
    safeEnd -= 1;
  }
  return text.slice(0, safeEnd);
}

export function parseUpstreamModelsPayload(rawText: string): DiscoveredModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("上游 /models 返回了非 JSON 响应，请检查 Base URL 是否正确（通常需包含 /v1）");
  }

  let items: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.data)) items = obj.data;
    else if (Array.isArray(obj.models)) items = obj.models;
  }

  if (!items) {
    throw new Error("上游 /models 响应格式不符合 OpenAI 规范（缺少 data 模型数组）");
  }

  const seen = new Set<string>();
  const discovered: DiscoveredModel[] = [];
  for (const rawItem of items) {
    if (typeof rawItem === "string") {
      const id = rawItem.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      discovered.push(inferModelDefaults(id));
      continue;
    }
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const record = rawItem as Record<string, unknown>;
    const rawId = typeof record.id === "string" ? record.id.trim() : typeof record.name === "string" ? record.name.trim() : "";
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    discovered.push(inferModelDefaults(rawId, record));
  }

  discovered.sort((a, b) => {
    if (a.presetMatched !== b.presetMatched) return a.presetMatched ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  return discovered;
}

export function summarizeHttpErrorBody(
  statusCode: number,
  bodyText: string,
  apiKey?: string,
  extraSecrets?: readonly string[],
): string {
  // 派单 144-A：先对原始响应做 JSON/HTML 结构判断与标题提取（脱敏前完成匹配，避免共享路径
  // 扫描器把 </title> 等闭合标签误当绝对路径吞掉导致结构识别失败）；提取出的 detail 在出口
  // 统一经 redactSecretFromError 脱敏后才返回，原文/密钥不会离开本函数。
  const raw = bodyText.trim();
  // 240-O R106 D2: never pre-truncate the raw detail. Redaction must see the complete (bounded)
  // body so a secret straddling the final 240-char cap is replaced as a whole before truncation.
  let detail = raw;
  let extractedJson = false;

  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown }; message?: unknown };
    const msg = parsed?.error?.message ?? parsed?.message;
    if (typeof msg === "string" && msg.trim()) {
      detail = msg.trim();
      extractedJson = true;
    }
  } catch {
    // Not JSON; check HTML below.
  }

  if (!extractedJson && /<(?:!doctype|html|head|body|title|h1)\b/i.test(raw)) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
    const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(raw);
    const serverMatch = /<(?:center|p|footer|address)[^>]*>\s*(nginx|cloudflare|openresty|envoy|caddy|apache)[^<]*<\/(?:center|p|footer|address)>/i.exec(raw);
    const headline = (h1Match?.[1] ?? titleMatch?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const serverTag = serverMatch?.[1]?.trim();
    if (headline) {
      detail =
        serverTag && !headline.toLowerCase().includes(serverTag.toLowerCase())
          ? `${headline} (${serverTag})`
          : headline;
    } else {
      detail = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }
  }

  // Redact BEFORE any length cap is returned to callers; raw detail never leaves this function.
  // 229-1: let the shared master apply the final 240-char cap (marker counted inside, never
  // cuts a P2 coordinate or rendered placeholder). redactSecretFromError still receives the
  // complete raw detail so exact known-secret replacement happens before masking/capping.
  const cleanDetail = redactSecretFromError(detail, apiKey, extraSecrets, { maxLength: 240, truncationMarker: "…" });
  const base = cleanDetail ? `上游返回 HTTP ${statusCode}：${cleanDetail}` : `上游返回 HTTP ${statusCode}`;
  if (TRANSIENT_GATEWAY_STATUSES.has(statusCode)) {
    return `${base}（上游网关临时不可用，可稍后重试；若该网关未开放 /models，也可直接手动添加模型 ID 或从 ~/.dsh 导入）`;
  }
  if (statusCode === 404 || statusCode === 405 || statusCode === 501) {
    return `${base}（该地址可能未开放 /models 接口，请检查 Base URL 是否包含 /v1，或直接手动添加模型 ID）`;
  }
  return base;
}

async function executeSingleModelsFetch(params: {
  targetUrl: URL;
  requestHeaders: Readonly<Record<string, string>>;
  timeoutMs: number;
  apiKey: string;
  env: Readonly<Record<string, string | undefined>>;
  extraSecrets?: readonly string[];
  signal?: AbortSignal;
  isDisposed?: () => boolean;
}): Promise<{ statusCode: number; bodyText: string; errorBodyTruncated?: boolean }> {
  const { targetUrl, requestHeaders, timeoutMs, apiKey, env, extraSecrets, signal, isDisposed } = params;
  return new Promise<{ statusCode: number; bodyText: string; errorBodyTruncated?: boolean }>((resolve, reject) => {
    let settled = false;
    let cancelOutbound: () => void = () => {};
    let disposeWatch: ReturnType<typeof setInterval> | undefined;
    let errorBodyTruncated = false;

    const cancellationError = (): Error | null => {
      if (signal?.aborted) return new Error("模型列表请求已取消");
      if (isDisposed?.()) return new Error("dsh-orchestrator has been disposed.");
      return null;
    };
    const stopWatch = () => {
      if (disposeWatch) clearInterval(disposeWatch);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      cancelOutbound();
      finishError(cancellationError() ?? new Error("模型列表请求已取消"));
    };

    const overallTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopWatch();
      cancelOutbound();
      reject(new Error(`请求模型列表超时（${timeoutMs}ms）`));
    }, timeoutMs);
    overallTimer.unref?.();

    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      stopWatch();
      cancelOutbound();
      const rawMsg = err instanceof Error ? err.message : String(err);
      reject(new Error(redactSecretFromError(rawMsg, apiKey, extraSecrets)));
    };

    const finishOk = (statusCode: number, bodyText: string, truncated = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      stopWatch();
      resolve({ statusCode, bodyText, ...(truncated ? { errorBodyTruncated: true } : {}) });
    };

    // G2-5 (dispatch 51-B): in-flight cancellation. An abort (or a dispose observed by the watch)
    // destroys the outbound sockets/timers immediately instead of letting the request run to its
    // full timeout after the plugin has been torn down.
    const pre = cancellationError();
    if (pre) { reject(pre); return; }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (isDisposed) {
      disposeWatch = setInterval(() => {
        if (settled) { stopWatch(); return; }
        if (isDisposed()) onAbort();
      }, 200);
      disposeWatch.unref?.();
    }

    try {
      cancelOutbound = openProxiedHttpRequest({
        targetUrl,
        method: "GET",
        headers: requestHeaders,
        timeoutMs,
        env,
        selfPort: null,
        onResponse: (res) => {
        const statusCode = res.statusCode ?? 502;
        const decompressor = createResponseDecompressor(res.headers);
        const stream: NodeJS.ReadableStream = decompressor ? res.pipe(decompressor) : res;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const isErrorStatus = statusCode >= 400;

        stream.on("data", (chunk: Buffer) => {
          if (isErrorStatus) {
            // 240-O R106 D2: error diagnostics read at most MAX_ERROR_BODY_BYTES. Once the cap is
            // reached the response is destroyed promptly; the boundary flag lets the caller strip
            // any partial secret at the cut before redaction/truncation.
            if (errorBodyTruncated) return;
            const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
            if (chunk.length > remaining) {
              if (remaining > 0) {
                chunks.push(chunk.subarray(0, remaining));
                totalBytes += remaining;
              }
              errorBodyTruncated = true;
              finishOk(statusCode, Buffer.concat(chunks).toString("utf8"), true);
              if (decompressor && !decompressor.destroyed) decompressor.destroy();
              if (!res.destroyed) res.destroy();
              return;
            }
            chunks.push(chunk);
            totalBytes += chunk.length;
            return;
          }
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            res.destroy();
            const mb = Math.round(MAX_RESPONSE_BYTES / (1024 * 1024));
            finishError(new Error(`模型列表响应体积过大（超过 ${mb}MB）`));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          finishOk(statusCode, Buffer.concat(chunks).toString("utf8"));
        });
        stream.on("error", finishError);
        if (decompressor) {
          res.on("error", finishError);
        }
        },
        onError: finishError,
        onClientRequest: (clientReq) => {
          clientReq.end();
        },
      });
    } catch (err) {
      // 240-O R106 D3: synchronous transport setup failures (e.g. invalid header) still go through
      // finishError so the overall timer, dispose watch and abort listener are cleaned up.
      finishError(err);
    }
  });
}

/**
 * Fetches `/models` from an OpenAI-compatible upstream using the shared proxy/tunnel helper.
 * Retries transient 502/503/504 gateway errors once, cleans HTML errors, and never leaks keys.
 */
function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE"].some((code) => msg.includes(code)) ||
    /socket hang up|timed out/i.test(msg)
  );
}

export async function fetchUpstreamModels(options: FetchUpstreamModelsOptions): Promise<FetchUpstreamModelsResult> {
  const startedAt = Date.now();
  const targetUrl = buildModelsEndpointUrl(options.baseURL);
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS;
  const apiKey = options.apiKey?.trim() || "";
  const env = options.env ?? process.env;

  const cancellationError = (): Error | null => {
    if (options.signal?.aborted) return new Error("模型列表请求已取消");
    if (options.isDisposed?.()) return new Error("dsh-orchestrator has been disposed.");
    return null;
  };
  const initialCancellation = cancellationError();
  if (initialCancellation) throw initialCancellation;

  // Retry waits must be cancellable: an aborted/disposed plugin must not keep a timer alive or
  // fire another upstream request after shutdown.
  const waitBeforeRetry = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const pre = cancellationError();
      if (pre) {
        reject(pre);
        return;
      }
      let onAbort: (() => void) | undefined;
      const timer = setTimeout(() => {
        if (onAbort) options.signal?.removeEventListener("abort", onAbort);
        const late = cancellationError();
        if (late) reject(late);
        else resolve();
      }, retryDelayMs);
      timer.unref?.();
      if (options.signal) {
        onAbort = () => {
          clearTimeout(timer);
          reject(new Error("模型列表请求已取消"));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

  const requestHeaders: Record<string, string> = {
    accept: "application/json",
    "accept-encoding": "gzip, deflate, br",
    "user-agent": `dsh-orchestrator/${PLUGIN_VERSION}`,
  };
  const MIN_REDACTABLE_CUSTOM_SECRET_LENGTH = 6;
  let customAuthorization: string | undefined;
  const extraSecrets: string[] = [];
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      const lower = key.toLowerCase();
      if (BLOCKED_FETCH_HEADERS.has(lower)) continue;
      if (lower === "authorization") {
        customAuthorization = value;
        continue;
      }
      if (
        isSecretBearingHeaderName(key) &&
        value.trim().length >= MIN_REDACTABLE_CUSTOM_SECRET_LENGTH
      ) {
        extraSecrets.push(value.trim());
      }
      for (const existingKey of Object.keys(requestHeaders)) {
        if (existingKey.toLowerCase() === lower) {
          delete requestHeaders[existingKey];
        }
      }
      requestHeaders[key] = value;
    }
  }
  if (apiKey) {
    requestHeaders.authorization = `Bearer ${apiKey}`;
  } else if (customAuthorization) {
    requestHeaders.authorization = customAuthorization;
  }

  if (customAuthorization) {
    const trimmedCustomAuth = customAuthorization.trim();
    extraSecrets.push(trimmedCustomAuth);
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmedCustomAuth);
    if (bearerMatch) {
      const bareToken = bearerMatch[1];
      if (bareToken.length >= 6) {
        extraSecrets.push(bareToken);
      }
    }
  }

  // 240-O R106 D3: reject illegal header names/values (including legacy stored headers or an API
  // Key that would make Authorization invalid) before starting any timer or outbound request.
  assertValidHttpHeaders(requestHeaders);

  let rawBody: { statusCode: number; bodyText: string; errorBodyTruncated?: boolean };
  try {
    rawBody = await executeSingleModelsFetch({
      targetUrl,
      requestHeaders,
      timeoutMs,
      apiKey,
      env,
      extraSecrets,
      signal: options.signal,
      isDisposed: options.isDisposed,
    });
  } catch (err) {
    if (isTransientNetworkError(err) && retryDelayMs > 0) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs > retryDelayMs + 500) {
        await waitBeforeRetry();
        const cancelled = cancellationError();
        if (cancelled) throw cancelled;
        const retryTimeoutMs = Math.max(500, timeoutMs - (Date.now() - startedAt));
        rawBody = await executeSingleModelsFetch({
          targetUrl,
          requestHeaders,
          timeoutMs: retryTimeoutMs,
          apiKey,
          env,
          extraSecrets,
          // R2-G2-01 (dispatch 65-B, C3): the retry must honor the same in-flight cancellation as
          // the first request; otherwise abort/dispose during a retry runs to the full timeout.
          signal: options.signal,
          isDisposed: options.isDisposed,
        });
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  if (TRANSIENT_GATEWAY_STATUSES.has(rawBody.statusCode) && retryDelayMs > 0) {
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs > retryDelayMs + 500) {
      await waitBeforeRetry();
      const cancelled = cancellationError();
      if (cancelled) throw cancelled;
      const retryTimeoutMs = Math.max(500, timeoutMs - (Date.now() - startedAt));
      rawBody = await executeSingleModelsFetch({
        targetUrl,
        requestHeaders,
        timeoutMs: retryTimeoutMs,
        apiKey,
        env,
        extraSecrets,
        // R2-G2-01 (dispatch 65-B, C3): gateway-status retry carries the same cancellation wiring.
        signal: options.signal,
        isDisposed: options.isDisposed,
      });
    }
  }

  // G2-5: re-check cancellation after the fetch settles so an aborted/disposed caller never
  // receives a result (and the outbound transport was already destroyed by the in-flight watch).
  const lateCancellation = cancellationError();
  if (lateCancellation) throw lateCancellation;

  if (rawBody.statusCode < 200 || rawBody.statusCode >= 300) {
    const safeBody = sanitizeTruncatedErrorBody(
      rawBody.bodyText,
      rawBody.errorBodyTruncated === true,
      [...(apiKey ? [apiKey] : []), ...extraSecrets],
    );
    throw new Error(summarizeHttpErrorBody(rawBody.statusCode, safeBody, apiKey, extraSecrets));
  }

  return {
    models: parseUpstreamModelsPayload(rawBody.bodyText),
    latencyMs: Math.max(0, Date.now() - startedAt),
  };
}
