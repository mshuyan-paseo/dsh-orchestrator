import { extractErrorItemsFromTimeline, extractUnrecoveredErrorItemsFromTimeline, type TimelineLikeEntry, type TimelineReadOptions } from "./timeline.ts";

export * from "./timeline.ts";

export type FailureKind = "none" | "rate_limit_burst" | "quota_exhausted" | "supplier_unavailable";
export const DSH_QUOTA_EXHAUSTED_CODE = "dsh_quota_exhausted";
export const DSH_RATE_LIMIT_BURST_CODE = "dsh_rate_limit_burst";
export const DSH_SUPPLIER_UNAVAILABLE_CODE = "dsh_supplier_unavailable";
export const DSH_NON_QUOTA_ERROR_CODE = "dsh_non_quota_error";

export interface StructuredUpstreamFailure {
  sessionId: string;
  supplier: string;
  httpStatus: number;
  rawCode: string | null;
  rawType: string | null;
  rawMessage: string;
  retryAfterMs: number | null;
  requestId: string | null;
  fromStream: boolean;
  failureKind: FailureKind;
  observedAt: number;
}

/** Task-level faults: switching suppliers cannot help. */
const NON_QUOTA_CODES = new Set([
  DSH_NON_QUOTA_ERROR_CODE, "invalid_upstream_config", "context_length_exceeded", "content_filter", "datainspectionfailed",
  "aborted", "canceled",
]);
const HARD_QUOTA_CODES = new Set([
  DSH_QUOTA_EXHAUSTED_CODE, "402", "quota_exceeded", "quota_exhausted", "insufficient_quota",
  "insufficient_balance", "billing_hard_limit_reached", "billing_not_active", "account_quota",
  "usage_limit_exceeded", "arrearage", "allocation_quota", "allocationquota", "allocationquota.freetieronly",
  "throttling_allocationquota", "throttling.allocationquota", "freetieronly",
]);
const SUPPLIER_UNAVAILABLE_CODES = new Set([
  DSH_SUPPLIER_UNAVAILABLE_CODE, "upstream_proxy_error", "502", "503", "504", "529",
  "overloaded", "overloaded_error", "service_unavailable",
  "econnrefused", "econnreset", "etimedout", "enotfound", "epipe",
  "invalid_api_key", "incorrect_api_key", "unauthorized", "authentication_error", "permission_denied", "model_not_found",
]);
const BURST_LIMIT_CODES = new Set([DSH_RATE_LIMIT_BURST_CODE, "throttling", "throttling_ratequota", "throttling.ratequota", "rate_limit"]);
const RESOURCE_EXHAUSTED_CODE = "resource_exhausted";
const EXPLICIT_429_CODES = new Set(["429", "rate_limit_exceeded"]);
const FALLBACK_429_CODES = new Set(["429", "rate_limit_exceeded", "limit_exceeded"]);
const DEFINITIVE_NON_SOURCE_STATUSES = new Set([400, 405, 408, 409, 413, 422]);

const EXPLICIT_NON_QUOTA_NEGATIONS: readonly RegExp[] = [
  /\b(?:not\s+(?:an?\s+)?quota\s+(?:error|issue|limit|problem)|quota\s+(?:is\s+)?not\s+(?:exhausted|exceeded|depleted|reached|the\s+(?:cause|issue|problem)))\b/i,
];
const RETRY_LIMIT_WRAPPER_PATTERN = /\b(?:retries|retry|max[_ -]?retries)\s+limit(?:[_ -]?(?:exceeded|reached))?\b/i;
const NON_SOURCE_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:context[_ ]length(?:_exceeded)?|maximum context length|prompt is too long|token limit of the model)\b/i,
  /\b(?:recursion|turns?|steps?|iterations?|depth|output|max[_ -]?(?:turns?|steps?|iterations?|recursion|depth|tokens?))\s+limit(?:[_ -]?(?:exceeded|reached))?\b/i,
  /\b(?:DataInspectionFailed|content[_ ]filter)\b/i,
];
const SUPPLIER_UNAVAILABLE_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:overloaded(?:_error)?|service[\s_-]+(?:is\s+)?(?:temporarily\s+|currently\s+)?unavailable|temporarily[\s_-]+unavailable|bad[\s_-]+gateway|gateway[\s_-]+timeout|(?:server|provider|model|service)\s+(?:is\s+)?(?:temporarily\s+)?at capacity)\b/i,
  /\b(?:upstream_proxy_error|econnrefused|etimedout|enotfound|econnreset|epipe|socket hang up|network error|tls handshake|outbound proxy connect)\b/i,
  /\b(?:unauthorized|authentication[_ ]error|permission[_ ]denied|model[_ ]not[_ ]found|model\s+(?:does\s+not\s+exist|not\s+found)|no\s+such\s+model)\b/i,
  /\b(?:invalid|incorrect|bad)[\s_-]+api[\s_-]+key\b/i,
  /\bauthentication\s+(?:failed|failure)\b/i,
  /模型(?:不存在|未找到)|无权限|认证失败|密钥无效|服务不可用/iu,
];
const HARD_QUOTA_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:AllocationQuota|FreeTierOnly|Arrearage|Throttling\.AllocationQuota)\b/i,
  /\b(?:quota[_ -]?exhausted|quota[_ -]?exceeded|insufficient[_ -]?quota|billing[_ -]?hard[_ -]?limit(?:[_ -]?reached)?|usage[_ -]?limit[_ -]?exceeded)\b/i,
  /\b(?:(?:insufficient|zero|empty|depleted|exhausted|no)\s+credit balance|credit balance\s+(?:(?:has|have|is|are|was|been|already)\s+){0,4}(?:too\s+low|zero|empty|exhausted|depleted|insufficient|used up|not\s+enough|run(?:ning)?\s+out))\b/i,
  /\b(?:balance is insufficient|insufficient balance|out of credits|no remaining quota|quota depleted|(?:monthly|daily|weekly)\s+(?:usage\s+)?limit\s+(?:has\s+been\s+)?(?:reached|exceeded|exhausted|hit))\b/i,
  /\b(?:quota|usage limit|usage quota|credit balance|token[\s-]?plan(?:\s+limit)?|free[\s-]?tier(?:\s+limit)?)\s+(?:(?:has|have|is|are|was|been|already)\s+){0,4}(?:exceeded|exhausted|depleted|used up|reached|insufficient|not\s+enough|not\s+sufficient)\b/i,
  /\b(?:exceeded|exhausted|reached|hit|used up)\s+(?:(?:on|for|of|your|the|this|current|account|available|allowed|daily|weekly|monthly|api|token)\s+){0,6}(?:quota|usage limit|usage quota|credit balance|allocation|token[\s-]?plan|free[\s-]?tier)\b/i,
  /\b(?:status(?:\s+code)?\s*[:=]?\s*402|http\s*402|402\s+payment required)\b/i,
  /(?:额度|配额|用量|token\s*包|资源包|套餐|免费额度)(?:已经|已|被|全部)?(?:用尽|耗尽|用完|不足|超限|达到上限)|(?:余额不足|账号欠费|账户欠费|欠费停机)/iu,
];
const BURST_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:Throttling\.RateQuota|rate[_ ]quota|(?:(?:requests?|tokens?)\s+)?per[\s-]*(?:minute|second)\s*(?:rate\s*)?(?:limit|quota|cap|exceeded|reached|exhausted|throttl(?:e|ed|ing)?)|(?:exceeded|reached|hit|over)\s+(?:the\s+)?(?:requests?|tokens?)\s+per[\s-]*(?:minute|second)|(?:rpm|tpm|qps)\s*(?:limit|quota|exceeded|throttl(?:e|ed|ing)?)|concurren(?:t|cy)\s+(?:limit|quota))\b/i,
  /每(?:分钟|秒)(?:请求|调用|并发|token)?(?:频率|速率|额度|配额)?(?:超限|上限|限流)|并发(?:数)?(?:超限|达到上限|限流)/iu,
];
const FALLBACK_429_TEXT_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s(])429\s*:(?!\d)/i,
  /\b(?:status(?:\s+code)?\s*[:=]?\s*429|http(?:\/\d(?:\.\d)?)?\s+429|http\s*429|429\s+too many requests)\b/i,
  /"(?:status|statusCode|status_code|code)"\s*:\s*(?:"429"|429(?![0-9]))/i,
  /\b(?:api\s+)?error\s*\(?429\)?(?=[:\s]|$)/i,
  /\b(?:(?:rate|api|requests?|tokens?|concurrency|usage|quota)[_ -]?limit[_ -]?exceeded|(?:rate|api|requests?)[_ -]?limit[_ -]?reached|too many requests)\b/i,
  /(?:请求过于频繁|请求频率过高|访问过于频繁|调用过于频繁|调用频率过高|触发限流|已被限流|接口限流|频率超限|速率超限|限流保护)/iu,
];
const SHORT_BURST_RETRY_HINT_PATTERN = /\b(?:try|retry)\s+(?:again\s+)?in\s+\d+\s*(?:s|sec|second)s?\b/i;
const QUOTA_VOCAB_PATTERN = /\b(?:quota|allocation|billing|credit|balance|usage[_ -]?limit|arrearage)\b|额度|配额|余额|欠费/iu;
// R224 r1 mandatory-2: @getpaseo/client@0.23.0 throws DaemonConnectionError for shared
// server.paseo transport loss/timeouts. The real 0.23.0 DaemonConnectionError.code union is
// exactly DAEMON_CONNECTION_LOST | DAEMON_REQUEST_TIMEOUT | DAEMON_IDENTITY_MISMATCH.
// Recognize those exact structured codes/name first, then accurate connection messages.
// DAEMON_IDENTITY_MISMATCH is a definite auth failure, not a recoverable transport interruption;
// business HTTP/model errors (400/401/403/429/quota) never match these daemon codes or phrases.
// DAEMON_NOT_CONNECTED is NOT part of the 0.23.0 union: it is accepted only as a forward-compat
// fallback for future/legacy daemon transports and must not be described as a current 0.23.0 code.
const UNCERTAIN_TRANSPORT_ERROR_CODES = new Set(["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT", "DAEMON_NOT_CONNECTED"]);
const DEFINITE_DAEMON_AUTH_CODES = new Set(["DAEMON_IDENTITY_MISMATCH"]);
const UNCERTAIN_TRANSPORT_ERROR_PATTERN = /timed?\s*out|timeout|etimedout|socket|econnreset|econnrefused|epipe|connection\s+(?:closed|reset|lost|dropped|terminated)|connection\s+changed\s+during\s+file\s+upload|disconnected|broken\s+pipe|hang\s+up|transport\s+(?:closed|error|lost|not\s+connected)|daemon\s+client\s+(?:is\s+)?(?:disposed|closed)|fetch\s+failed/i;

export function isUncertainTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const record = error && typeof error === "object" ? (error as { code?: unknown; name?: unknown }) : null;
  const rawCode = typeof record?.code === "string" ? record.code.trim() : "";
  const normalizedCode = rawCode.toUpperCase();
  const name = typeof record?.name === "string" ? record.name : "";
  if (DEFINITE_DAEMON_AUTH_CODES.has(normalizedCode)) return false;
  if (UNCERTAIN_TRANSPORT_ERROR_CODES.has(normalizedCode)) return true;
  // The real 0.23.0 class only carries CONNECTION_LOST / REQUEST_TIMEOUT / IDENTITY_MISMATCH;
  // identity rejection was handled above, so any remaining DaemonConnectionError is transport.
  if (name === "DaemonConnectionError") return true;
  return UNCERTAIN_TRANSPORT_ERROR_PATTERN.test(message) || UNCERTAIN_TRANSPORT_ERROR_PATTERN.test(rawCode);
}

const normalizeErrorCode = (code: unknown): string => (typeof code === "string" ? code.trim().toLowerCase().replace(/[\s-]+/g, "_") : "");
const hardQuotaText = (text: string): boolean => Boolean(text) && HARD_QUOTA_TEXT_PATTERNS.some((pattern) => pattern.test(text));

function isExplicitShortBurstText(text: string, options?: { allowRetryAfterHint?: boolean }): boolean {
  if (!text || hardQuotaText(text)) return false;
  if (BURST_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return options?.allowRetryAfterHint === true && /\bresource[_ -]?exhausted\b/i.test(text) && SHORT_BURST_RETRY_HINT_PATTERN.test(text);
}

export function isExplicitNonQuotaText(text: string): boolean {
  const clipped = text.slice(0, 32_768);
  const tag = parsePersistedHttpFailureTag(clipped);
  if (tag) return classifyStructuredUpstreamFailure(tag) === "none";
  return EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(clipped))
    || NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(clipped))
    || RETRY_LIMIT_WRAPPER_PATTERN.test(clipped);
}

/** Classifies an already-flattened error message/code pair. */
export function classifySupplierFailure(error: { message?: string; code?: string }): FailureKind {
  const code = normalizeErrorCode(error.code);
  const text = (error.message ?? "").slice(0, 32_768);
  if (code && NON_QUOTA_CODES.has(code)) return "none";
  if (text && EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(text))) return "none";
  const tag = text ? parsePersistedHttpFailureTag(text) : null;
  if (tag) return classifyStructuredUpstreamFailure(tag);
  if (code === RESOURCE_EXHAUSTED_CODE) {
    if (text && NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "none";
    return hardQuotaText(text) && !isExplicitShortBurstText(text) ? "quota_exhausted" : "rate_limit_burst";
  }
  if (code && HARD_QUOTA_CODES.has(code)) return "quota_exhausted";
  if (code && BURST_LIMIT_CODES.has(code)) return "rate_limit_burst";
  if (text && NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "none";
  if (isExplicitShortBurstText(text)) return "rate_limit_burst";
  if (hardQuotaText(text)) return "quota_exhausted";
  if (text && BURST_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "rate_limit_burst";
  if (text && SUPPLIER_UNAVAILABLE_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "supplier_unavailable";
  if (code && SUPPLIER_UNAVAILABLE_CODES.has(code)) return "supplier_unavailable";
  if (code && EXPLICIT_429_CODES.has(code)) return "rate_limit_burst";
  if (text && RETRY_LIMIT_WRAPPER_PATTERN.test(text) && !FALLBACK_429_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "none";
  if (code && FALLBACK_429_CODES.has(code)) return "rate_limit_burst";
  if (text && FALLBACK_429_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return "rate_limit_burst";
  return "none";
}

export function isQuotaExhaustionError(error: { message?: string; code?: string }): boolean {
  return classifySupplierFailure(error) === "quota_exhausted";
}

/** Timeline quota evidence wins because it sits closest to the provider. */
export function classifyTurnFailure(params: {
  outcomeCode?: string;
  outcomeMessage?: string;
  entries: readonly TimelineLikeEntry[];
  turnId: string | null | undefined;
  options?: TimelineReadOptions;
  fallbackToAllTurnErrors?: boolean;
}): FailureKind {
  const code = normalizeErrorCode(params.outcomeCode);
  const message = (params.outcomeMessage ?? "").slice(0, 32_768);
  if (code && NON_QUOTA_CODES.has(code)) return "none";
  if (message && EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(message))) return "none";
  const tag = message ? parsePersistedHttpFailureTag(message) : null;
  if (tag) return classifyStructuredUpstreamFailure(tag);

  const outcome: FailureKind = message || code ? classifySupplierFailure({ code: params.outcomeCode, message }) : "none";
  const unrecovered = extractUnrecoveredErrorItemsFromTimeline(params.entries, params.turnId, params.options);
  const items = unrecovered.length > 0
    ? unrecovered
    : params.fallbackToAllTurnErrors
      ? extractErrorItemsFromTimeline(params.entries, params.turnId, params.options)
      : [];
  let timelineKind: FailureKind = "none";
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const kind = classifySupplierFailure({ message: items[index]! });
    if (kind !== "none") {
      timelineKind = kind;
      break;
    }
    if (isExplicitNonQuotaText(items[index]!)) break;
  }
  if (timelineKind === "quota_exhausted") return "quota_exhausted";
  return outcome !== "none" ? outcome : timelineKind;
}

const MAX_RETRY_AFTER_PARSED_MS = 86_400_000;
const PERSISTED_RETRY_AFTER_TAG_PATTERN = /\[HTTP\s+\d{3}\b[^\]]*\bretryAfter=(\d+(?:\.\d+)?)s\b[^\]]*\]/i;
const LEADING_HTTP_FAILURE_TAG_PATTERN = /^\s*\[HTTP\s+(\d{3})([^\]]*)\](?:\s*([\s\S]*))?$/i;
const TAG_RETRY_AFTER_TOKEN_PATTERN = /^retryAfter=(\d+(?:\.\d+)?)s$/i;

export interface ParsedPersistedHttpFailureTag {
  httpStatus: number;
  rawCode: string | null;
  retryAfterMs: number | null;
  fromStream: boolean;
  rawMessage: string;
}

function selectAuthoritativeTagCode(rawCode?: string | null, rawType?: string | null): string | null {
  let bestToken: string | null = null;
  let bestRank = -1;
  for (const raw of [rawCode, rawType]) {
    if (typeof raw !== "string") continue;
    const sanitized = raw.trim().replace(/[\s[\]]+/g, "_");
    if (!sanitized || /^(?:stream|retryAfter=)/i.test(sanitized)) continue;
    const code = normalizeErrorCode(sanitized);
    const rank = NON_QUOTA_CODES.has(code) ? 4
      : HARD_QUOTA_CODES.has(code) ? (code === "402" ? 2.5 : 3)
        : SUPPLIER_UNAVAILABLE_CODES.has(code) ? 3
          : code === RESOURCE_EXHAUSTED_CODE || BURST_LIMIT_CODES.has(code) ? 2
            : EXPLICIT_429_CODES.has(code) || FALLBACK_429_CODES.has(code) ? 1 : 0;
    if (bestToken === null || rank > bestRank) {
      bestToken = sanitized;
      bestRank = rank;
    }
  }
  return bestToken;
}

/** Persists a losslessly classifiable `[HTTP ...]` tag at the provider boundary. */
export function formatHttpFailureTag(failure: Pick<StructuredUpstreamFailure, "httpStatus" | "rawCode" | "rawType" | "retryAfterMs" | "fromStream"> & { failureKind?: FailureKind }): string {
  const normalizedStatus = Number.isInteger(failure.httpStatus) && failure.httpStatus >= 100 && failure.httpStatus <= 599
    ? failure.httpStatus
    : 502;
  let codeToken = selectAuthoritativeTagCode(failure.rawCode, failure.rawType);
  if (failure.failureKind !== undefined) {
    const roundTrip = classifyStructuredUpstreamFailure({ httpStatus: normalizedStatus, rawCode: codeToken, retryAfterMs: failure.retryAfterMs, rawMessage: "" });
    const legacy5xxNone = failure.failureKind === "none" && normalizedStatus >= 500 && roundTrip === "supplier_unavailable";
    if (legacy5xxNone) codeToken = null;
    else if (roundTrip !== failure.failureKind) codeToken = canonicalCodeForFailureKind(failure.failureKind);
  }
  const parts = [`HTTP ${normalizedStatus}`];
  if (codeToken) parts.push(codeToken);
  if (typeof failure.retryAfterMs === "number" && failure.retryAfterMs > 0) parts.push(`retryAfter=${Math.ceil(failure.retryAfterMs / 1_000)}s`);
  if (failure.fromStream) parts.push("stream");
  return `[${parts.join(" ")}]`;
}

export function parsePersistedHttpFailureTag(text: string | null | undefined): ParsedPersistedHttpFailureTag | null {
  if (typeof text !== "string" || !text) return null;
  const match = LEADING_HTTP_FAILURE_TAG_PATTERN.exec(text.slice(0, 32_768));
  const httpStatus = Number(match?.[1]);
  if (!match || !Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) return null;
  let rawCode: string | null = null;
  let retryAfterMs: number | null = null;
  let fromStream = false;
  for (const token of (match[2] ?? "").trim().split(/\s+/).filter(Boolean)) {
    if (/^stream$/i.test(token)) {
      fromStream = true;
      continue;
    }
    const retry = TAG_RETRY_AFTER_TOKEN_PATTERN.exec(token);
    if (retry) {
      const seconds = Number(retry[1]);
      if (Number.isFinite(seconds) && seconds > 0) retryAfterMs = Math.min(Math.round(seconds * 1_000), MAX_RETRY_AFTER_PARSED_MS);
      continue;
    }
    if (rawCode === null) rawCode = token;
  }
  return { httpStatus, rawCode, retryAfterMs, fromStream, rawMessage: (match[3] ?? "").trim() };
}

export function extractRetryAfterMsFromText(text: string | null | undefined): number | null {
  if (typeof text !== "string" || !text) return null;
  const match = PERSISTED_RETRY_AFTER_TAG_PATTERN.exec(text.slice(0, 32_768));
  const seconds = match ? Number(match[1]) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.round(seconds * 1_000), MAX_RETRY_AFTER_PARSED_MS) : null;
}

/** Parses HTTP Retry-After (delta-seconds or HTTP-date) into positive milliseconds. */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.round(seconds * 1_000), MAX_RETRY_AFTER_PARSED_MS) : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  const deltaMs = targetMs - nowMs;
  return deltaMs > 0 ? Math.min(Math.round(deltaMs), MAX_RETRY_AFTER_PARSED_MS) : null;
}

/** Classifies structured HTTP/SSE failures before ACP flattens them into generic error text. */
export function classifyStructuredUpstreamFailure(input: {
  httpStatus: number;
  rawCode?: string | null;
  rawType?: string | null;
  rawMessage?: string | null;
  retryAfterMs?: number | null;
}): FailureKind {
  const message = (input.rawMessage ?? "").slice(0, 32_768);
  const codes = [normalizeErrorCode(input.rawCode), normalizeErrorCode(input.rawType)].filter(Boolean);
  if (codes.some((code) => NON_QUOTA_CODES.has(code))) return "none";
  if (message && EXPLICIT_NON_QUOTA_NEGATIONS.some((pattern) => pattern.test(message))) return "none";
  if (codes.some((code) => HARD_QUOTA_CODES.has(code))) return "quota_exhausted";
  if (input.httpStatus === 402) return "quota_exhausted";
  if (codes.includes("upstream_proxy_error")) return "supplier_unavailable";

  const hasHardGuard = hardQuotaText(message);
  if (message && !hasHardGuard && NON_SOURCE_TEXT_PATTERNS.some((pattern) => pattern.test(message))) return "none";
  const hasResource = codes.includes(RESOURCE_EXHAUSTED_CODE);
  const hasBurst = codes.some((code) => BURST_LIMIT_CODES.has(code));
  const has429 = codes.some((code) => EXPLICIT_429_CODES.has(code) || FALLBACK_429_CODES.has(code));
  if (input.httpStatus === 403) return hasHardGuard ? "quota_exhausted" : "supplier_unavailable";
  if (input.httpStatus === 429 || hasResource || hasBurst || has429) {
    if (hasHardGuard) return "quota_exhausted";
    return "rate_limit_burst";
  }
  // A 5xx whose prose only talks about quota is ambiguous noise, not source confinement.
  if (input.httpStatus >= 500) return QUOTA_VOCAB_PATTERN.test(message) ? "none" : "supplier_unavailable";
  if (input.httpStatus === 401) return "supplier_unavailable";
  if (input.httpStatus === 404) return /model|模型/i.test(message) || codes.some((code) => code.includes("model")) ? "supplier_unavailable" : "none";
  if (codes.some((code) => SUPPLIER_UNAVAILABLE_CODES.has(code))) return "supplier_unavailable";
  if (DEFINITIVE_NON_SOURCE_STATUSES.has(input.httpStatus)) return "none";
  return classifySupplierFailure({ code: input.rawCode || input.rawType || undefined, message });
}

export function canonicalCodeForFailureKind(kind: FailureKind): string {
  switch (kind) {
    case "quota_exhausted": return DSH_QUOTA_EXHAUSTED_CODE;
    case "rate_limit_burst": return DSH_RATE_LIMIT_BURST_CODE;
    case "supplier_unavailable": return DSH_SUPPLIER_UNAVAILABLE_CODE;
    case "none": return DSH_NON_QUOTA_ERROR_CODE;
  }
}
