import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { randomUUID } from "node:crypto";
import { isIP, type AddressInfo, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { PassThrough, Transform } from "node:stream";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  constants as zlibConstants,
} from "node:zlib";
import {
  classifyStructuredUpstreamFailure,
  parseRetryAfterMs,
  type FailureKind,
  type StructuredUpstreamFailure,
} from "./errors.ts";
import { redactSecretFromError } from "./model-fetcher.ts";
import { sanitizeLogText } from "./log-sanitize.ts";
import { sanitizeDisplayText } from "./rpc-boundary.ts";
import { describeInvalidHttpHeaders, findInvalidHttpHeaders, isSecretBearingHeaderName } from "../shared/suppliers.ts";

export interface SessionUpstreamFailure extends StructuredUpstreamFailure {
  seq: number;
}

export interface UpstreamRouteConfig {
  baseUrl: string;
  apiKey?: string;
  stripAuthorization?: boolean;
  headers?: Readonly<Record<string, string>>;
}

export interface LocalUpstreamProxyOptions {
  now?: () => number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  onServerError?: (error: Error) => void;
  createServer?: (requestListener: (req: IncomingMessage, res: ServerResponse) => void) => Server;
}

/** Unified supplier primary key: trimmed, case-folded id only — never a display name. */
export function canonicalSupplierId(supplierId: string): string {
  return supplierId.trim().toLowerCase();
}

export type SupplierFailureFactKind = Exclude<FailureKind, "none">;
export const MAX_SUPPLIER_FAILURE_ERROR_CHARS = 300;

export interface SupplierFailureFactInput {
  kind: SupplierFailureFactKind;
  occurredAt: number;
  httpStatus: number | null;
  code: string | null;
  sanitizedError: string;
}

export interface SupplierFailureFact extends SupplierFailureFactInput {
  eventId: string;
  canonicalSupplierId: string;
  supplierId: string;
}

export interface SupplierFailureFactsSnapshot {
  generatedAt: number;
  suppliers: Array<{
    canonicalSupplierId: string;
    supplierId: string;
    lastSuccessAt: number | null;
    activeFailure: {
      eventId: string;
      kind: SupplierFailureFactKind;
      occurredAt: number;
      httpStatus: number | null;
      code: string | null;
      sanitizedError: string;
    } | null;
  }>;
}

export interface SupplierFactObservation {
  revision: number;
  lastOutcome: "success" | "failure" | null;
  lastSuccessAt: number | null;
  lastFailure: SupplierFailureFact | null;
}

interface SupplierFactState {
  canonicalSupplierId: string;
  supplierId: string;
  lastSuccessAt: number | null;
  lastFailure: SupplierFailureFact | null;
  revision: number;
  lastOutcome: "success" | "failure" | null;
}

function capSupplierErrorText(text: string): string {
  return text.length <= MAX_SUPPLIER_FAILURE_ERROR_CHARS ? text : text.slice(0, MAX_SUPPLIER_FAILURE_ERROR_CHARS);
}

/** Redact known route secrets first, then pass through the display funnel and cap at 300 chars. */
export function sanitizeSupplierFailureError(text: string, secret?: string, extraSecrets?: readonly string[]): string {
  return capSupplierErrorText(sanitizeDisplayText(redactSecretFromError(String(text ?? ""), secret, extraSecrets)));
}

interface ResolvedRouteEntry {
  baseUrl: URL;
  apiKey?: string;
  stripAuthorization?: boolean;
  headers?: Readonly<Record<string, string>>;
}

interface SessionRouteTable {
  sessionId: string;
  routes: Map<string, ResolvedRouteEntry>;
}

interface ParsedProxyRoute {
  routeToken: string;
  supplier: string;
  restPath: string;
  search: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_BYTES = 16_384;
const MAX_SSE_LINE_CHARS = 65_536;
// Bounds for the side-channel SSE inspection buffer of a single event (many `data:` lines joined at
// the blank-line boundary). oversized events are skipped for error inspection only; main HTTP
// forwarding is never affected.
const MAX_SSE_EVENT_BYTES = 64 * 1024;
const MAX_SSE_EVENT_LINES = 512;
// Hard cap for the raw-deflate fallback inspection buffer: a hostile or broken "deflate" body can
// keep the zlib decoder hungry for input without ever producing output (e.g. endless empty
// dynamic-Huffman blocks), which would otherwise grow the pending replay buffer without bound in
// a 7x24h process. Exceeding the cap aborts only the side-channel inspection; main HTTP forwarding
// is never affected.
export const MAX_DEFLATE_FALLBACK_BUFFER_BYTES = 1024 * 1024;

function ipv4ToBytes(text: string): Uint8Array | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

/**
 * Expands any textual IPv6 form (compressed `::`, fully expanded groups, embedded IPv4 tails,
 * `%zone` identifiers) into 16 network-order bytes, or null when the text is not an IPv6 address.
 */
function ipv6ToBytes(rawHost: string): Uint8Array | null {
  const zoneIdx = rawHost.indexOf("%");
  let host = (zoneIdx === -1 ? rawHost : rawHost.slice(0, zoneIdx)).toLowerCase();
  if (!host.includes(":")) return null;
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToBytes(tail);
    if (!v4) return null;
    const high = ((v4[0]! << 8) | v4[1]!).toString(16);
    const low = ((v4[2]! << 8) | v4[3]!).toString(16);
    host = `${host.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const sides = host.split("::");
  if (sides.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const groups: number[] = [];
    for (const piece of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };
  const left = parseSide(sides[0]!);
  if (!left) return null;
  let groups: number[];
  if (sides.length === 2) {
    const right = parseSide(sides[1]!);
    if (!right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = groups[i]! >>> 8;
    bytes[i * 2 + 1] = groups[i]! & 0xff;
  }
  return bytes;
}

function isIpv4MappedIpv6(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

function ipMatchesCidr(target: Uint8Array, network: Uint8Array, prefixBits: number): boolean {
  if (target.length !== network.length) return false;
  let remaining = prefixBits;
  for (let i = 0; i < target.length && remaining > 0; i += 1) {
    const bits = Math.min(8, remaining);
    const mask = bits === 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((target[i]! & mask) !== (network[i]! & mask)) return false;
    remaining -= bits;
  }
  return true;
}

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
  "proxy-authenticate",
  "proxy-authorization",
  "accept-encoding",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

function failureKey(sessionId: string, supplier: string): string {
  return `${sessionId}\0${supplier}`;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function hasUnsafePathSegments(rawPath: string): boolean {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    return true;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return true;
  }
  for (const seg of decoded.split("/")) {
    if (seg === "." || seg === "..") {
      return true;
    }
  }
  return false;
}

function parseProxyRequestUrl(rawUrl: string | undefined): ParsedProxyRoute | null {
  if (!rawUrl || rawUrl.includes("\\") || rawUrl.includes("\0")) {
    return null;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  const match = /^\/s\/([^/]+)\/([^/]+)(\/.*)?$/.exec(parsedUrl.pathname);
  if (!match) {
    return null;
  }
  let routeToken: string;
  let supplier: string;
  try {
    routeToken = decodeURIComponent(match[1]!);
    supplier = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  if (
    !routeToken ||
    !supplier ||
    routeToken.includes("/") ||
    routeToken.includes("\\") ||
    routeToken === "." ||
    routeToken === ".." ||
    supplier.includes("/") ||
    supplier.includes("\\") ||
    supplier === "." ||
    supplier === ".."
  ) {
    return null;
  }
  const restPath = match[3] ?? "";
  if (restPath && hasUnsafePathSegments(restPath)) {
    return null;
  }
  return {
    routeToken,
    supplier,
    restPath,
    search: parsedUrl.search,
  };
}

function joinUpstreamUrl(base: URL, restPath: string, search: string): URL {
  const joined = new URL(base.toString());
  const normalizedBasePath = base.pathname.replace(/\/+$/, "");
  const suffix = restPath === "/" ? "" : restPath;
  joined.pathname = `${normalizedBasePath}${suffix}` || "/";
  // Keep base query params (Azure ?api-version=..., gateway ?key=...); request params override
  // same-name base params, and an empty merge result must not append a bare "?".
  const merged = new URLSearchParams(base.searchParams);
  const requestParams = new URLSearchParams(search);
  for (const key of new Set(requestParams.keys())) {
    merged.delete(key);
  }
  for (const [key, value] of requestParams) {
    merged.append(key, value);
  }
  const mergedSearch = merged.toString();
  joined.search = mergedSearch ? `?${mergedSearch}` : "";
  return joined;
}

export function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host === "0.0.0.0") return true;
  const v4 = ipv4ToBytes(host);
  if (v4) return v4[0] === 127;
  const v6 = ipv6ToBytes(host);
  if (v6) {
    let isV6Loopback = true;
    for (let i = 0; i < 15; i += 1) {
      if (v6[i] !== 0) {
        isV6Loopback = false;
        break;
      }
    }
    if (isV6Loopback && v6[15] === 1) return true;
    if (isIpv4MappedIpv6(v6)) return v6[12] === 127;
  }
  return false;
}

function readProxyEnvSlot(
  env: Readonly<Record<string, string | undefined>>,
  lowerName: string,
): string | undefined {
  for (const key of [lowerName, lowerName.toUpperCase()]) {
    const raw = env[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function parseHttpProxyUrl(rawValue: string | undefined): { kind: "absent" } | { kind: "rejected" } | { kind: "accepted"; url: URL } {
  if (rawValue === undefined) return { kind: "absent" };
  try {
    const parsed = new URL(rawValue);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { kind: "accepted", url: parsed };
    }
    return { kind: "rejected" };
  } catch {
    return { kind: "rejected" };
  }
}

function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    if (close !== -1) {
      const rest = entry.slice(close + 1);
      const host = entry.slice(1, close);
      return rest.startsWith(":") ? { host, port: rest.slice(1) } : { host };
    }
  }
  const colon = entry.indexOf(":");
  if (colon !== -1 && entry.indexOf(":", colon + 1) === -1) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
  }
  return { host: entry };
}

function bypassesProxy(noProxy: string | undefined, targetUrl: URL): boolean {
  if (!noProxy) return false;
  const host = targetUrl.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const port = effectivePort(targetUrl);
  const targetV4 = ipv4ToBytes(host);
  const targetV6 = ipv6ToBytes(host);
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const split = splitHostPort(entry);
    if (split.port !== undefined && split.port !== port) continue;
    const candidate = split.host.replace(/\.$/, "");
    if (!candidate) continue;
    const slashIdx = candidate.indexOf("/");
    if (slashIdx !== -1) {
      // CIDR entry (e.g. 10.0.0.0/8, 192.168.0.0/16, fc00::/7, fd00::/8).
      const networkText = candidate.slice(0, slashIdx);
      const prefixText = candidate.slice(slashIdx + 1);
      if (!/^\d{1,3}$/.test(prefixText)) continue;
      const prefixBits = Number(prefixText);
      const networkV4 = ipv4ToBytes(networkText);
      if (networkV4) {
        if (prefixBits > 32) continue;
        if (targetV4 && ipMatchesCidr(targetV4, networkV4, prefixBits)) return true;
        if (targetV6 && isIpv4MappedIpv6(targetV6) && ipMatchesCidr(targetV6.subarray(12), networkV4, prefixBits)) {
          return true;
        }
        continue;
      }
      const networkV6 = ipv6ToBytes(networkText);
      if (networkV6) {
        if (prefixBits > 128) continue;
        if (targetV6 && ipMatchesCidr(targetV6, networkV6, prefixBits)) return true;
      }
      continue;
    }
    const domainCandidate = candidate.replace(/^\*?\./, "");
    if (!domainCandidate) continue;
    if (host === domainCandidate || host.endsWith(`.${domainCandidate}`)) return true;
  }
  return false;
}

export function resolveOutboundProxy(
  targetUrl: URL,
  env: Readonly<Record<string, string | undefined>>,
  selfPort: number | null,
): URL | null {
  if (isLoopbackHost(targetUrl.hostname)) {
    return null;
  }
  const all = parseHttpProxyUrl(readProxyEnvSlot(env, "all_proxy"));
  const allUrl = all.kind === "accepted" ? all.url : undefined;
  const httpSlot = parseHttpProxyUrl(readProxyEnvSlot(env, "http_proxy"));
  const httpsSlot = parseHttpProxyUrl(readProxyEnvSlot(env, "https_proxy"));

  const pickScheme = (
    own: ReturnType<typeof parseHttpProxyUrl>,
    ...fallbacks: Array<URL | undefined>
  ): URL | undefined => {
    if (own.kind === "accepted") return own.url;
    if (own.kind === "rejected") return undefined;
    return fallbacks.find((item) => item !== undefined);
  };

  const httpProxy = pickScheme(httpSlot, allUrl);
  const httpsProxy = pickScheme(httpsSlot, allUrl, httpProxy);
  const selected =
    targetUrl.protocol === "https:"
      ? httpsProxy
      : targetUrl.protocol === "http:"
        ? httpProxy
        : undefined;
  if (!selected) {
    return null;
  }
  if (
    selfPort !== null &&
    isLoopbackHost(selected.hostname) &&
    effectivePort(selected) === String(selfPort)
  ) {
    return null;
  }
  const noProxy = readProxyEnvSlot(env, "no_proxy");
  if (bypassesProxy(noProxy, targetUrl)) {
    return null;
  }
  return selected;
}

/**
 * Tolerant percent-decoding for proxy URL credentials. A malformed escape such as `%ZZ` makes
 * `decodeURIComponent` throw `URIError`; fall back to the raw value so a bad credential encoding
 * degrades to a literal Basic auth instead of crashing the outbound request path.
 */
export function safeDecodeProxyCredential(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function buildProxyAuthorization(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = safeDecodeProxyCredential(proxyUrl.username);
  const pass = safeDecodeProxyCredential(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

/**
 * Resolves the TLS SNI `servername` for a CONNECT tunnel target. WHATWG `URL.hostname` keeps the
 * square brackets around an IPv6 literal (e.g. `"[2001:db8::1]"`), and `net.isIP` returns 0 for the
 * bracketed form, so the brackets must be stripped before the IP check. IP literals (v4 or v6) must
 * not be sent as SNI, so return `undefined` for them; hostnames are returned bare.
 */
export function resolveTlsServerName(hostname: string): string | undefined {
  const bareTargetHost = hostname.replace(/^\[|\]$/g, "");
  return isIP(bareTargetHost) ? undefined : bareTargetHost;
}

export interface ProxiedHttpRequestHandle {
  destroy(error?: Error): void;
}

/**
 * Opens an outbound HTTP/HTTPS request to `targetUrl`, automatically honoring `HTTP_PROXY` /
 * `HTTPS_PROXY` / `NO_PROXY` and HTTPS `CONNECT` tunneling. Shared by `LocalUpstreamProxy` and
 * the model catalog fetcher so proxy routing lives in one place.
 */
export function openProxiedHttpRequest(params: {
  targetUrl: URL;
  method: string;
  headers: Readonly<Record<string, string | string[]>>;
  timeoutMs: number;
  connectTimeoutMs?: number;
  env: Readonly<Record<string, string | undefined>>;
  selfPort?: number | null;
  /**
   * When true, the request timeout only guards connection setup and the wait for response headers:
   * as soon as headers arrive the socket timeout is cleared so long-thinking SSE streams are not
   * killed during idle streaming phases. Defaults to false (timeout applies to the whole request).
   */
  clearTimeoutOnResponse?: boolean;
  onResponse: (res: IncomingMessage) => void;
  onError: (err: Error) => void;
  onClientRequest: (req: ClientRequest) => void;
}): () => void {
  const {
    targetUrl,
    method,
    headers,
    timeoutMs,
    env,
    selfPort = null,
    clearTimeoutOnResponse = false,
    onResponse,
    onError,
    onClientRequest,
  } = params;
  const effectiveConnectTimeoutMs = Math.min(timeoutMs, Math.max(1, params.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS));
  let closed = false;
  let connectReq: ClientRequest | null = null;
  let tunnelSocket: Socket | null = null;
  let tlsTunnelSocket: TLSSocket | null = null;
  let upstreamReq: ClientRequest | null = null;
  let requestPhaseEntered = false;
  // v0.7.2 tunnel-reset fix: a CONNECT tunnel reset during/before the TLS handshake must surface
  // as an upstream error immediately. On Node 24 the httpsRequest built with `createConnection`
  // does NOT reliably emit 'error' when its TLS socket dies pre-response, so the socket failure
  // is forwarded here exactly once (the old code swallowed it and the request hung to its timeout).
  let errorSettled = false;
  let responseReceived = false;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const destroyActiveTransport = (err?: Error) => {
    if (connectReq && !connectReq.destroyed) connectReq.destroy(err);
    if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy(err);
    if (tlsTunnelSocket && !tlsTunnelSocket.destroyed) tlsTunnelSocket.destroy(err);
    if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy(err);
  };

  const failOnce = (err: Error) => {
    clearConnectTimer();
    if (errorSettled) return;
    errorSettled = true;
    onError(err);
  };

  const armConnectTimeout = (label: string) => {
    clearConnectTimer();
    connectTimer = setTimeout(() => {
      connectTimer = null;
      const timeoutErr = new Error(`${label} timed out after ${effectiveConnectTimeoutMs}ms`);
      destroyActiveTransport(timeoutErr);
      failOnce(timeoutErr);
    }, effectiveConnectTimeoutMs);
    connectTimer.unref?.();
  };

  const enterRequestPhase = (clientReq: ClientRequest) => {
    if (requestPhaseEntered || closed || errorSettled) return;
    requestPhaseEntered = true;
    clearConnectTimer();
    if (!clientReq.destroyed) {
      clientReq.setTimeout(timeoutMs);
    }
  };

  const handleResponse = (res: IncomingMessage) => {
    clearConnectTimer();
    responseReceived = true;
    if (clearTimeoutOnResponse && upstreamReq && !upstreamReq.destroyed) {
      upstreamReq.setTimeout(0);
      // With the idle timeout disabled for long-thinking SSE, enable TCP keep-alive probes so a
      // half-open dead connection is eventually detected instead of hanging forever. This does not
      // affect healthy idle SSE streams (keep-alive only probes an otherwise silent socket).
      upstreamReq.socket?.setKeepAlive?.(true, 60_000);
    }
    onResponse(res);
  };

  const cleanup = () => {
    closed = true;
    clearConnectTimer();
    destroyActiveTransport();
  };

  const attachReq = (clientReq: ClientRequest, opts: { tls: boolean; label: string; preTlsSocket?: TLSSocket }) => {
    upstreamReq = clientReq;
    clientReq.on("timeout", () => {
      const err = requestPhaseEntered
        ? new Error(`Upstream proxy request timed out after ${timeoutMs}ms`)
        : new Error(`${opts.label} timed out after ${effectiveConnectTimeoutMs}ms`);
      clientReq.destroy(err);
      failOnce(err);
    });
    clientReq.on("error", failOnce);
    if (opts.preTlsSocket) {
      const tlsSock = opts.preTlsSocket;
      if (!tlsSock.connecting && Boolean(tlsSock.getCipher?.())) {
        enterRequestPhase(clientReq);
      } else {
        tlsSock.once("secureConnect", () => enterRequestPhase(clientReq));
      }
    } else {
      clientReq.once("socket", (sock) => {
        if (opts.tls) {
          const tlsSock = sock as TLSSocket;
          if (!tlsSock.connecting && Boolean(tlsSock.getCipher?.())) {
            enterRequestPhase(clientReq);
          } else {
            tlsSock.once("secureConnect", () => enterRequestPhase(clientReq));
          }
        } else if (!sock.connecting) {
          enterRequestPhase(clientReq);
        } else {
          sock.once("connect", () => enterRequestPhase(clientReq));
        }
      });
    }
    if (closed) {
      clientReq.destroy();
      return;
    }
    onClientRequest(clientReq);
  };

  const outboundProxy = resolveOutboundProxy(targetUrl, env, selfPort);
  if (!outboundProxy) {
    const isHttps = targetUrl.protocol === "https:";
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const label = isHttps ? "Upstream TLS handshake" : "Upstream TCP connect";
    armConnectTimeout(label);
    try {
      attachReq(
        requestFn(
          targetUrl.toString(),
          {
            method,
            headers: { ...headers },
          },
          handleResponse,
        ),
        { tls: isHttps, label },
      );
    } catch (err) {
      // 240-O R106 D3: http.request/https.request validate headers synchronously. A throw here
      // must not leave the armed connect timer (or a partially created request) behind.
      clearConnectTimer();
      destroyActiveTransport();
      throw err;
    }
    return cleanup;
  }

  const proxyAuth = buildProxyAuthorization(outboundProxy);
  const proxyReqFn = outboundProxy.protocol === "https:" ? httpsRequest : httpRequest;
  const proxyPort = Number(effectivePort(outboundProxy));

  if (targetUrl.protocol === "http:") {
    const label = "Outbound HTTP proxy connect";
    armConnectTimeout(label);
    try {
      attachReq(
        proxyReqFn(
          {
            protocol: outboundProxy.protocol,
            hostname: outboundProxy.hostname,
            port: proxyPort,
            method,
            path: targetUrl.toString(),
            headers: {
              ...headers,
              host: targetUrl.host,
              ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
            },
          },
          handleResponse,
        ),
        { tls: outboundProxy.protocol === "https:", label },
      );
    } catch (err) {
      clearConnectTimer();
      destroyActiveTransport();
      throw err;
    }
    return cleanup;
  }

  // `targetUrl.hostname` already carries the square brackets for an IPv6 literal (WHATWG URL), so
  // the CONNECT authority is correctly `[...]:port` here — do NOT add another layer of brackets.
  const connectAuthority = `${targetUrl.hostname}:${effectivePort(targetUrl)}`;
  armConnectTimeout("Outbound proxy CONNECT");
  let cReq: ClientRequest;
  try {
    cReq = proxyReqFn({
      protocol: outboundProxy.protocol,
      hostname: outboundProxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: connectAuthority,
      headers: {
        host: connectAuthority,
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      },
    });
  } catch (err) {
    clearConnectTimer();
    destroyActiveTransport();
    throw err;
  }
  connectReq = cReq;

  cReq.on("error", failOnce);
  cReq.on("connect", (connectRes, socket, head) => {
    try {
      tunnelSocket = socket;
      if (head.length > 0) {
        socket.unshift(head);
      }
      if (closed) {
        clearConnectTimer();
        socket.destroy();
        return;
      }
      const connectStatus = connectRes.statusCode ?? 502;
      if (connectStatus < 200 || connectStatus >= 300) {
        clearConnectTimer();
        socket.destroy();
        failOnce(new Error(`Outbound proxy CONNECT rejected with HTTP ${connectStatus}`));
        return;
      }
      armConnectTimeout("Upstream TLS handshake");
      const tlsSock = tlsConnect({
        socket,
        servername: resolveTlsServerName(targetUrl.hostname),
      });
      tlsTunnelSocket = tlsSock;
      tlsSock.on("error", (err) => {
        failOnce(err instanceof Error ? err : new Error(String(err)));
      });
      tlsSock.on("close", () => {
        // A clean FIN before any response is a hang-up too; after the response (or an explicit
        // cancel via cleanup) this is normal teardown and must not synthesize an error.
        if (!responseReceived && !closed) {
          failOnce(new Error("Upstream tunnel socket closed before response (socket hang up)."));
        }
      });

      attachReq(
        httpsRequest(
          targetUrl.toString(),
          {
            method,
            headers: { ...headers },
            agent: false,
            createConnection: () => tlsSock,
          },
          handleResponse,
        ),
        { tls: true, label: "Upstream TLS handshake", preTlsSocket: tlsSock },
      );
    } catch (err) {
      // Synchronous setup failures inside the CONNECT callback (e.g. invalid header values on the
      // tunnelled request) must be reported once and must clear the handshake/connect timer.
      clearConnectTimer();
      destroyActiveTransport();
      failOnce(err instanceof Error ? err : new Error(String(err)));
    }
  });
  cReq.end();
  return cleanup;
}

function writeJsonError(res: ServerResponse, statusCode: number, code: string, message: string): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify({ error: { code, message } });
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function headerFirstValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | null {
  const value = headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
  return null;
}

/**
 * Wraps `createInflate()` with a raw-deflate fallback: some servers send bare RFC1951 streams
 * without the zlib header. If the first packets fail with Z_DATA_ERROR before any output was
 * produced, the buffered input is replayed through `createInflateRaw()` instead.
 */
export function createDeflateDecoderWithRawFallback(maxFallbackBufferBytes = MAX_DEFLATE_FALLBACK_BUFFER_BYTES): Transform {
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let decided = false;
  let inputEnded = false;
  let inner: Transform = createInflate({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
  // A transform callback parked on the current inner stream's "drain". If a raw-deflate fallback
  // destroys that stream before "drain" fires, the callback must be handed to the replacement
  // decoder (or released outright) or the Transform write lane / chunked response hangs forever.
  let pendingCallback: (() => void) | null = null;

  const wrapper = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!decided) {
        pendingBytes += chunk.length;
        if (pendingBytes > maxFallbackBufferBytes) {
          // Release the buffered input and the parked write lane, then fail the inspection stream.
          // callback(err) destroys this wrapper; the proxy's "error" handler marks the side channel
          // broken while raw forwarding continues untouched.
          pending.length = 0;
          pendingCallback = null;
          inner.destroy();
          callback(new Error(`Deflate fallback inspection buffer exceeded ${maxFallbackBufferBytes} bytes`));
          return;
        }
        pending.push(Buffer.from(chunk));
      }
      const target = inner;
      const canContinue = target.write(chunk);
      if (canContinue) {
        callback();
      } else {
        pendingCallback = callback;
        target.once("drain", () => {
          // Identity guard: a fallback may already have released/handed off this callback.
          if (pendingCallback === callback) {
            pendingCallback = null;
            callback();
          }
        });
      }
    },
    flush(callback) {
      inputEnded = true;
      const wire = (target: Transform) => {
        let settled = false;
        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (target !== inner) {
            // A raw-deflate fallback replaced the inner stream during flush; wait on the new one.
            wire(inner);
            return;
          }
          callback(wrapper.destroyed ? undefined : err);
        };
        target.once("end", () => done());
        target.once("error", (err: Error) => done(err));
        if (!target.writableEnded) target.end();
      };
      wire(inner);
    },
  });

  const attach = (stream: Transform, allowFallback: boolean) => {
    inner = stream;
    stream.on("data", (chunk: Buffer) => {
      decided = true;
      pending.length = 0;
      pendingBytes = 0;
      wrapper.push(chunk);
    });
    stream.on("error", (err: Error) => {
      if (allowFallback && !decided && (err as NodeJS.ErrnoException).code === "Z_DATA_ERROR") {
        decided = true;
        const replay = pending.splice(0);
        pendingBytes = 0;
        stream.destroy();
        const rawDecoder = createInflateRaw({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
        attach(rawDecoder, false);
        let rawNeedsDrain = false;
        for (const chunk of replay) {
          if (!rawDecoder.write(chunk)) rawNeedsDrain = true;
        }
        if (inputEnded && !rawDecoder.writableEnded) rawDecoder.end();
        // The destroyed stream will never emit "drain"; release the parked transform callback so
        // the outer pipeline resumes. If replay backpressured the raw decoder, hand the callback
        // to its "drain" instead. Clearing pendingCallback first guarantees a single invocation.
        const parked = pendingCallback;
        pendingCallback = null;
        if (parked) {
          if (rawNeedsDrain) rawDecoder.once("drain", () => parked());
          else parked();
        }
        return;
      }
      if (!wrapper.destroyed) wrapper.destroy(err);
    });
  };
  attach(inner, true);
  return wrapper;
}

/**
 * Pipes decompression stages in order and exposes them as a single Transform: writes feed the
 * first stage, "data"/"end" surface from the last stage, and any stage error destroys the bridge.
 */
function chainDecompressors(stages: Transform[]): Transform {
  const head = new PassThrough();
  let tail: NodeJS.ReadableStream = head;
  for (const stage of stages) {
    tail = tail.pipe(stage);
  }
  const last = stages[stages.length - 1]!;
  const bridge = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const canContinue = head.write(chunk);
      if (canContinue) callback();
      else head.once("drain", () => callback());
    },
    flush(callback) {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        callback(bridge.destroyed ? undefined : err);
      };
      last.once("end", () => done());
      for (const stage of stages) {
        stage.once("error", (err: Error) => done(err));
      }
      head.end();
    },
  });
  last.on("data", (chunk: Buffer) => {
    bridge.push(chunk);
  });
  const fail = (err: Error) => {
    if (!bridge.destroyed) bridge.destroy(err);
  };
  head.on("error", fail);
  for (const stage of stages) {
    stage.on("error", fail);
  }
  bridge.on("close", () => {
    if (!head.destroyed) head.destroy();
    for (const stage of stages) {
      if (!stage.destroyed) stage.destroy();
    }
  });
  return bridge;
}

export function createResponseDecompressor(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Transform | null {
  const raw = headerFirstValue(headers, "content-encoding");
  if (!raw) return null;
  const encodings = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  // Content-Encoding lists codings in application order; decoding must run in reverse order
  // (e.g. "gzip, br" was gzipped first then brotli-compressed, so decode br first, gzip last).
  const stages: Transform[] = [];
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const encoding = encodings[i]!;
    if (encoding === "gzip" || encoding === "x-gzip") {
      stages.push(createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH }));
    } else if (encoding === "deflate") {
      stages.push(createDeflateDecoderWithRawFallback());
    } else if (encoding === "br") {
      stages.push(createBrotliDecompress());
    } else if (encoding === "identity") {
      continue;
    } else {
      return null;
    }
  }
  if (stages.length === 0) return null;
  if (stages.length === 1) return stages[0]!;
  return chainDecompressors(stages);
}

/**
 * Detects top-level error envelopes without a nested `error` object, e.g. `{"code":429,"message":...}`
 * or `{"status":"error","message":...}`. Only numeric codes within the HTTP error range 400-599 are
 * treated as error-like, so success envelopes such as `{"code":0}`, 2xx/3xx business codes like
 * `{"code":201}` / `{"code":302}`, and large vendor success codes like `{"code":20000,"message":"success"}`
 * are not misclassified.
 */
function hasTopLevelErrorShape(root: Record<string, unknown>): boolean {
  const code = root.code;
  if (typeof code === "number" && Number.isFinite(code)) {
    if (code >= 400 && code <= 599) return true;
  }
  if (root.status === "error" && typeof root.message === "string" && root.message.trim()) return true;
  return false;
}

/**
 * Single error-envelope authority shared by the proxy's 2xx/SSE bypass checks, the live probe,
 * and the existing session-failure pipeline. A JSON object is an error envelope when it carries a
 * nested `error` object or a top-level HTTP-range numeric code / explicit `status:"error"`.
 */
export function isErrorEnvelope(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const root = payload as Record<string, unknown>;
  const hasNestedError = Boolean(root.error) && typeof root.error === "object" && !Array.isArray(root.error);
  return hasNestedError || hasTopLevelErrorShape(root);
}

export function extractStructuredFieldsFromJson(
  payload: unknown,
  httpStatus: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  fallbackMessage: string,
  nowMs: number,
): Omit<StructuredUpstreamFailure, "sessionId" | "supplier" | "fromStream" | "observedAt"> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const root = payload as Record<string, unknown>;
  const nestedError =
    root.error && typeof root.error === "object" && !Array.isArray(root.error)
      ? (root.error as Record<string, unknown>)
      : null;
  const source = nestedError ?? root;

  const rawCode = asNonEmptyString(source.code) ?? asNonEmptyString(root.code);
  const rawType = asNonEmptyString(source.type) ?? asNonEmptyString(root.type);
  const rawMessage =
    asNonEmptyString(source.message) ??
    asNonEmptyString(root.message) ??
    asNonEmptyString(root.msg) ??
    fallbackMessage;
  const requestId =
    headerFirstValue(headers, "x-request-id") ??
    headerFirstValue(headers, "request-id") ??
    asNonEmptyString(root.request_id) ??
    asNonEmptyString(root.requestId) ??
    asNonEmptyString(source.request_id) ??
    asNonEmptyString(source.requestId);
  const retryAfterMs = parseRetryAfterMs(headerFirstValue(headers, "retry-after"), nowMs);

  const failureKind = classifyStructuredUpstreamFailure({
    httpStatus,
    rawCode,
    rawType,
    rawMessage,
    retryAfterMs,
  });

  return {
    httpStatus,
    rawCode,
    rawType,
    rawMessage,
    retryAfterMs,
    requestId,
    failureKind,
  };
}

/** Collects every non-empty secret-bearing header value of a route for error-text redaction. */
function collectRouteExtraSecrets(routeEntry: ResolvedRouteEntry | undefined): string[] {
  const extraSecrets: string[] = [];
  if (routeEntry?.headers) {
    for (const [key, value] of Object.entries(routeEntry.headers)) {
      const trimmed = value.trim();
      if (trimmed && isSecretBearingHeaderName(key)) {
        extraSecrets.push(trimmed);
        const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
        if (bearer?.[1] && bearer[1].length >= 6) extraSecrets.push(bearer[1]);
      }
    }
  }
  return extraSecrets;
}

type UpstreamFailureAnalysis = Omit<StructuredUpstreamFailure, "sessionId" | "supplier" | "observedAt">;

export type UpstreamResponseOutcomeKind = "success" | "failure" | "ignored";

export interface UpstreamResponseOutcomeInput {
  statusCode: number;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  bodyText: string;
  /** False when the stream/socket aborted or the decompressor failed before normal completion. */
  complete?: boolean;
  /** True when the bounded non-SSE inspection buffer could not hold the whole body. */
  bodyTruncated?: boolean;
  /** Present for text/event-stream responses. */
  sse?: { sawError: boolean; sawTerminal: boolean };
  apiKey?: string;
  extraSecrets?: readonly string[];
  nowMs: number;
}

export interface UpstreamResponseOutcome {
  outcome: UpstreamResponseOutcomeKind;
  failure: UpstreamFailureAnalysis | null;
}

function buildFailureAnalysisFromHttpResponse(
  httpStatus: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  bodyText: string,
  nowMs: number,
  apiKey?: string,
  extraSecrets?: readonly string[],
): UpstreamFailureAnalysis {
  // Redact BEFORE truncation/parsing so a key straddling the 500-char boundary cannot leak a
  // partial token, and no raw echoed key can ever reach rawMessage.
  const trimmed = redactSecretFromError(bodyText, apiKey, extraSecrets).trim();
  const fallbackMessage = trimmed.slice(0, 500) || `HTTP ${httpStatus}`;
  try {
    const parsed: unknown = trimmed ? JSON.parse(trimmed) : null;
    const extracted = extractStructuredFieldsFromJson(parsed, httpStatus, headers, fallbackMessage, nowMs);
    if (extracted) {
      return {
        ...extracted,
        fromStream: false,
      };
    }
  } catch {
    // Non-JSON error body falls back to status + text classification.
  }

  const retryAfterMs = parseRetryAfterMs(headerFirstValue(headers, "retry-after"), nowMs);
  const requestId = headerFirstValue(headers, "x-request-id") ?? headerFirstValue(headers, "request-id");
  const failureKind = classifyStructuredUpstreamFailure({
    httpStatus,
    rawMessage: fallbackMessage,
    retryAfterMs,
  });
  return {
    httpStatus,
    rawCode: null,
    rawType: null,
    rawMessage: fallbackMessage,
    retryAfterMs,
    requestId,
    fromStream: false,
    failureKind,
  };
}

function buildFailureFromHttpResponse(
  sessionId: string,
  supplier: string,
  httpStatus: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  bodyText: string,
  nowMs: number,
  apiKey?: string,
  extraSecrets?: readonly string[],
): StructuredUpstreamFailure {
  return {
    sessionId,
    supplier,
    ...buildFailureAnalysisFromHttpResponse(httpStatus, headers, bodyText, nowMs, apiKey, extraSecrets),
    observedAt: nowMs,
  };
}

/**
 * The single success/failure authority for upstream responses. HTTP errors and 2xx error envelopes
 * use the existing structured classifier; successful 2xx requires positive completion evidence:
 * - SSE: normal completion plus `[DONE]` or a normal finish_reason, with no error/malformed frame.
 * - non-SSE: a complete, bounded, valid JSON object/array that is not an error envelope. Media type
 *   is irrelevant: text/plain or HTML carrying a JSON error envelope is still a failure, while a
 *   plain-text/empty/truncated 200 is never treated as success.
 */
export function classifyUpstreamResponseOutcome(input: UpstreamResponseOutcomeInput): UpstreamResponseOutcome {
  const complete = input.complete !== false;
  if (input.statusCode >= 400) {
    const failure = buildFailureAnalysisFromHttpResponse(
      input.statusCode,
      input.headers,
      input.bodyText,
      input.nowMs,
      input.apiKey,
      input.extraSecrets,
    );
    return { outcome: failure.failureKind === "none" ? "ignored" : "failure", failure };
  }
  if (input.statusCode >= 200 && input.statusCode < 300) {
    if (input.sse) {
      return complete && !input.sse.sawError && input.sse.sawTerminal
        ? { outcome: "success", failure: null }
        : { outcome: "ignored", failure: null };
    }
    if (!complete || input.bodyTruncated) return { outcome: "ignored", failure: null };
    const redacted = redactSecretFromError(input.bodyText, input.apiKey, input.extraSecrets).trim();
    if (!redacted) return { outcome: "ignored", failure: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(redacted);
    } catch {
      return { outcome: "ignored", failure: null };
    }
    if (parsed === null || typeof parsed !== "object") return { outcome: "ignored", failure: null };
    if (isErrorEnvelope(parsed)) {
      const failure = buildFailureAnalysisFromHttpResponse(
        input.statusCode,
        input.headers,
        input.bodyText,
        input.nowMs,
        input.apiKey,
        input.extraSecrets,
      );
      return { outcome: failure.failureKind === "none" ? "ignored" : "failure", failure };
    }
    return { outcome: "success", failure: null };
  }
  return { outcome: "ignored", failure: null };
}

/**
 * Per-session local loopback HTTP reverse proxy that observes exact upstream HTTP status codes,
 * `Retry-After` headers, and JSON/SSE error payloads (including compressed streams) before
 * `@deepseek-ai/dsh` flattens them into generic ACP errors.
 * Never reads, stores, or logs credentials or request bodies.
 */
export class LocalUpstreamProxy {
  readonly #now: () => number;
  readonly #requestTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #env?: Readonly<Record<string, string | undefined>>;
  readonly #onServerError: (error: Error) => void;
  readonly #createServer: (
    requestListener: (req: IncomingMessage, res: ServerResponse) => void,
  ) => Server;
  readonly #routeTables = new Map<string, SessionRouteTable>();
  readonly #sessionFailures = new Map<string, SessionUpstreamFailure>();
  readonly #supplierFacts = new Map<string, SupplierFactState>();
  readonly #sockets = new Set<Socket>();

  #failureSeq = 0;
  #server: Server | null = null;
  #startPromise: Promise<{ port: number; baseUrl: string }> | null = null;
  #port: number | null = null;
  #baseUrl: string | null = null;
  #closed = false;

  constructor(options?: LocalUpstreamProxyOptions) {
    this.#now = options?.now ?? (() => Date.now());
    this.#requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#env = options?.env;
    this.#onServerError =
      options?.onServerError ??
      ((error) => {
        const message = error instanceof Error ? error.message : String(error);
        // R138 D4: include every secret pinned by currently registered routes (an old key rotated
        // out of the supplier store is still in memory on those routes until they unregister).
        const pinned = this.getActivePinnedSecrets();
        const safeMessage = pinned.length > 0 ? redactSecretFromError(message, pinned[0], pinned.slice(1)) : message;
        console.warn(`[dsh-orchestrator] LocalUpstreamProxy server error: ${sanitizeLogText(safeMessage)}`);
      });
    this.#createServer = options?.createServer ?? createServer;
  }

  get port(): number | null {
    return this.#port;
  }

  get baseUrl(): string | null {
    return this.#baseUrl;
  }

  #resetServerState(server: Server): void {
    if (this.#server !== server) return;
    this.#server = null;
    this.#port = null;
    this.#baseUrl = null;
    this.#startPromise = null;
  }

  async ensureStarted(): Promise<{ port: number; baseUrl: string }> {
    if (this.#closed) {
      throw new Error("LocalUpstreamProxy has been closed.");
    }
    if (this.#server?.listening && this.#port !== null && this.#baseUrl !== null) {
      return { port: this.#port, baseUrl: this.#baseUrl };
    }
    if (this.#server && !this.#server.listening) {
      this.#resetServerState(this.#server);
    }
    if (!this.#startPromise) {
      this.#startPromise = new Promise<{ port: number; baseUrl: string }>((resolve, reject) => {
        const server = this.#createServer((req, res) => {
          try {
            this.#handleRequest(req, res);
          } catch (err) {
            this.#onServerError(err instanceof Error ? err : new Error(String(err)));
            if (!res.headersSent) {
              writeJsonError(res, 502, "upstream_proxy_error", "Unexpected proxy error.");
            } else {
              res.destroy();
            }
          }
        });
        server.on("connection", (socket) => {
          this.#sockets.add(socket);
          socket.on("close", () => {
            this.#sockets.delete(socket);
          });
        });
        const onError = (err: Error) => {
          server.removeListener("listening", onListening);
          this.#startPromise = null;
          reject(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          if (this.#closed) {
            server.close(() => undefined);
            reject(new Error("LocalUpstreamProxy closed during startup."));
            return;
          }
          const addr = server.address() as AddressInfo | null;
          if (!addr || typeof addr.port !== "number" || addr.port <= 0) {
            server.close(() => undefined);
            reject(new Error("LocalUpstreamProxy failed to bind a loopback port."));
            return;
          }
          this.#server = server;
          this.#port = addr.port;
          this.#baseUrl = `http://127.0.0.1:${addr.port}`;
          server.on("error", (err) => {
            this.#onServerError(err);
            if (!server.listening) {
              this.#resetServerState(server);
            }
          });
          server.on("close", () => {
            this.#resetServerState(server);
          });
          resolve({ port: this.#port, baseUrl: this.#baseUrl });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
      }).catch((err) => {
        this.#startPromise = null;
        throw err;
      });
    }
    return this.#startPromise;
  }

  registerSessionRoutes(
    routeToken: string,
    sessionId: string,
    routes: ReadonlyMap<string, string | UpstreamRouteConfig>,
  ): void {
    if (this.#closed) {
      throw new Error("LocalUpstreamProxy has been closed.");
    }
    const validated = new Map<string, ResolvedRouteEntry>();
    for (const [supplier, rawEntry] of routes) {
      const rawTarget = typeof rawEntry === "string" ? rawEntry : rawEntry.baseUrl;
      const parsed = new URL(rawTarget);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Unsupported upstream protocol for supplier ${supplier}: ${parsed.protocol}`);
      }
      validated.set(supplier, {
        baseUrl: parsed,
        ...(typeof rawEntry !== "string" && rawEntry.apiKey?.trim()
          ? { apiKey: rawEntry.apiKey.trim() }
          : {}),
        ...(typeof rawEntry !== "string" && rawEntry.stripAuthorization ? { stripAuthorization: true } : {}),
        ...(typeof rawEntry !== "string" && rawEntry.headers ? { headers: { ...rawEntry.headers } } : {}),
      });
    }
    this.#routeTables.set(routeToken, { sessionId, routes: validated });
  }

  unregisterSessionRoutes(routeToken: string): void {
    const table = this.#routeTables.get(routeToken);
    this.#routeTables.delete(routeToken);
    if (table) {
      this.clearSessionFailures(table.sessionId);
    }
  }

  /**
   * R138 D4: aggregate every literal credential currently pinned by a live route table: each
   * resolved route's API key plus the trimmed values of its secret-bearing custom headers. The set
   * is derived from active routes only, so a value disappears as soon as the last route that held
   * it is unregistered (or close() clears all routes) — rotated/cleared keys never accumulate.
   */
  getActivePinnedSecrets(): string[] {
    const secrets = new Set<string>();
    for (const table of this.#routeTables.values()) {
      for (const routeEntry of table.routes.values()) {
        const apiKey = routeEntry.apiKey?.trim();
        if (apiKey) secrets.add(apiKey);
        for (const value of collectRouteExtraSecrets(routeEntry)) secrets.add(value);
      }
    }
    return [...secrets];
  }

  #ensureSupplierFact(supplierId: string): SupplierFactState | null {
    const canonical = canonicalSupplierId(supplierId);
    if (!canonical) return null;
    let state = this.#supplierFacts.get(canonical);
    if (!state) {
      state = {
        canonicalSupplierId: canonical,
        supplierId: supplierId.trim() || supplierId,
        lastSuccessAt: null,
        lastFailure: null,
        revision: 0,
        lastOutcome: null,
      };
      this.#supplierFacts.set(canonical, state);
    }
    return state;
  }

  /** Marks a real successful upstream completion (proxy response or active probe) for this supplier. */
  recordSupplierSuccess(supplierId: string, atMs: number = this.#now()): void {
    const state = this.#ensureSupplierFact(supplierId);
    if (state) {
      state.lastSuccessAt = atMs;
      state.revision += 1;
      state.lastOutcome = "success";
    }
  }

  /**
   * Stores the latest authoritative fault for a supplier (one per canonical id). Callers pass
   * already-classified and redacted failures; the record method re-applies the display sanitizer
   * and 300-char cap defensively. `none`-class faults are never accepted.
   */
  recordSupplierFailure(supplierId: string, failure: SupplierFailureFactInput): void {
    const state = this.#ensureSupplierFact(supplierId);
    if (!state) return;
    if (failure.kind !== "quota_exhausted" && failure.kind !== "supplier_unavailable" && failure.kind !== "rate_limit_burst") return;
    const sanitizedError = capSupplierErrorText(sanitizeDisplayText(String(failure.sanitizedError ?? "").trim())) || "Upstream supplier failure.";
    const code = failure.code === null ? null : capSupplierErrorText(sanitizeDisplayText(String(failure.code)));
    state.lastFailure = {
      eventId: `supplier-failure-${randomUUID()}`,
      canonicalSupplierId: state.canonicalSupplierId,
      supplierId: state.supplierId,
      kind: failure.kind,
      occurredAt: failure.occurredAt,
      httpStatus: failure.httpStatus,
      code,
      sanitizedError,
    };
    state.revision += 1;
    state.lastOutcome = "failure";
  }

  /** Read-only raw observation used by the health probe to attribute only facts recorded after it started. */
  getSupplierObservation(supplierId: string): SupplierFactObservation | null {
    const state = this.#supplierFacts.get(canonicalSupplierId(supplierId));
    if (!state) return null;
    return {
      revision: state.revision,
      lastOutcome: state.lastOutcome,
      lastSuccessAt: state.lastSuccessAt,
      lastFailure: state.lastFailure ? { ...state.lastFailure } : null,
    };
  }

  #recordStructuredSupplierFailure(
    supplierId: string,
    failure: Pick<StructuredUpstreamFailure, "failureKind" | "observedAt" | "httpStatus" | "rawCode" | "rawType" | "rawMessage">,
  ): void {
    if (failure.failureKind === "none") return;
    this.recordSupplierFailure(supplierId, {
      kind: failure.failureKind,
      occurredAt: failure.observedAt,
      httpStatus: failure.httpStatus,
      code: failure.rawCode ?? failure.rawType ?? null,
      sanitizedError: failure.rawMessage || `HTTP ${failure.httpStatus}`,
    });
  }

  /**
   * Read-only point-in-time facts for the control plane. `knownSupplierIds` (for example the
   * managed registry) are projected as never-observed entries without mutating internal state.
   * activeFailure is exposed only while the latest fault is strictly newer than the last success.
   */
  getSupplierFailureFacts(knownSupplierIds: readonly string[] = []): SupplierFailureFactsSnapshot {
    const knownDisplay = new Map<string, string>();
    for (const raw of knownSupplierIds) {
      const trimmed = raw.trim();
      const canonical = canonicalSupplierId(raw);
      if (canonical && !knownDisplay.has(canonical)) knownDisplay.set(canonical, trimmed || raw);
    }
    const suppliers = new Map<string, SupplierFailureFactsSnapshot["suppliers"][number]>();
    for (const state of this.#supplierFacts.values()) {
      const failure = state.lastFailure;
      const active =
        failure !== null && (state.lastSuccessAt === null || failure.occurredAt > state.lastSuccessAt)
          ? {
              eventId: failure.eventId,
              kind: failure.kind,
              occurredAt: failure.occurredAt,
              httpStatus: failure.httpStatus,
              code: failure.code,
              sanitizedError: failure.sanitizedError,
            }
          : null;
      suppliers.set(state.canonicalSupplierId, {
        canonicalSupplierId: state.canonicalSupplierId,
        supplierId: knownDisplay.get(state.canonicalSupplierId) ?? state.supplierId,
        lastSuccessAt: state.lastSuccessAt,
        activeFailure: active,
      });
    }
    for (const [canonical, display] of knownDisplay) {
      if (!suppliers.has(canonical)) {
        suppliers.set(canonical, {
          canonicalSupplierId: canonical,
          supplierId: display,
          lastSuccessAt: null,
          activeFailure: null,
        });
      }
    }
    return {
      generatedAt: this.#now(),
      suppliers: [...suppliers.values()].sort((left, right) => left.canonicalSupplierId.localeCompare(right.canonicalSupplierId)),
    };
  }

  clearSessionFailures(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of this.#sessionFailures.keys()) {
      if (key.startsWith(prefix)) {
        this.#sessionFailures.delete(key);
      }
    }
  }

  #setSessionFailure(failure: StructuredUpstreamFailure): SessionUpstreamFailure {
    const entry: SessionUpstreamFailure = {
      ...failure,
      seq: ++this.#failureSeq,
    };
    this.#sessionFailures.set(failureKey(failure.sessionId, failure.supplier), entry);
    return entry;
  }

  #updateSessionFailureIfCurrent(expectedSeq: number, failure: StructuredUpstreamFailure): void {
    const key = failureKey(failure.sessionId, failure.supplier);
    const current = this.#sessionFailures.get(key);
    if (!current || current.seq !== expectedSeq) {
      return;
    }
    this.#sessionFailures.set(key, {
      ...failure,
      seq: expectedSeq,
    });
  }

  #clearSupplierFailureIfNotNewer(
    sessionId: string,
    supplier: string,
    requestStartSeq: number,
  ): void {
    const key = failureKey(sessionId, supplier);
    const existing = this.#sessionFailures.get(key);
    if (!existing) return;
    if (requestStartSeq >= existing.seq) {
      this.#sessionFailures.delete(key);
    }
  }

  #findLatestFailureEntry(
    sessionId: string,
    supplier?: string | null,
    minObservedAt?: number,
  ): [string, SessionUpstreamFailure] | null {
    const freshEnough = (entry: SessionUpstreamFailure): boolean =>
      minObservedAt === undefined || entry.observedAt >= minObservedAt;
    const cleanSupplier = typeof supplier === "string" ? supplier.trim() : "";
    if (cleanSupplier) {
      const key = failureKey(sessionId, cleanSupplier);
      const exact = this.#sessionFailures.get(key);
      if (exact && freshEnough(exact)) {
        return [key, exact];
      }
    }
    const prefix = `${sessionId}\0`;
    let latest: [string, SessionUpstreamFailure] | null = null;
    for (const entry of this.#sessionFailures) {
      if (!entry[0].startsWith(prefix)) continue;
      if (!freshEnough(entry[1])) continue;
      if (!latest || entry[1].seq >= latest[1].seq) {
        latest = entry;
      }
    }
    return latest;
  }

  peekLatestFailure(sessionId: string, supplier?: string | null): SessionUpstreamFailure | null {
    return this.#findLatestFailureEntry(sessionId, supplier)?.[1] ?? null;
  }

  /**
   * Consumes the latest failure for the session (preferring `supplier`). When `minObservedAt` is
   * provided, only failures observed at/after that timestamp are eligible, so a stale or unrelated
   * failure cached before the current turn started cannot flip an already-successful turn.
   */
  consumeLatestFailure(
    sessionId: string,
    supplier?: string | null,
    minObservedAt?: number,
  ): SessionUpstreamFailure | null {
    const found = this.#findLatestFailureEntry(sessionId, supplier, minObservedAt);
    if (!found) return null;
    this.#sessionFailures.delete(found[0]);
    return found[1];
  }

  #handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const parsed = parseProxyRequestUrl(req.url);
    if (!parsed) {
      req.resume();
      writeJsonError(res, 400, "invalid_proxy_path", "Malformed upstream proxy path.");
      return;
    }

    const table = this.#routeTables.get(parsed.routeToken);
    const routeEntry = table?.routes.get(parsed.supplier);
    if (!table || !routeEntry) {
      req.resume();
      writeJsonError(res, 404, "unknown_proxy_route", "Unknown session route or supplier.");
      return;
    }

    const baseTarget = routeEntry.baseUrl;
    const targetUrl = joinUpstreamUrl(baseTarget, parsed.restPath, parsed.search);
    if (targetUrl.origin !== baseTarget.origin) {
      req.resume();
      writeJsonError(res, 400, "invalid_proxy_target", "Resolved target origin mismatch.");
      return;
    }

    const requestStartSeq = this.#failureSeq;
    const routeExtraSecrets = collectRouteExtraSecrets(routeEntry);

    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || value === undefined) {
        continue;
      }
      if ((routeEntry.apiKey || routeEntry.stripAuthorization) && lower === "authorization") {
        continue;
      }
      forwardHeaders[name] = value;
    }
    if (routeEntry.headers) {
      for (const [name, value] of Object.entries(routeEntry.headers)) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
        if (routeEntry.apiKey && lower === "authorization") continue;
        for (const existing of Object.keys(forwardHeaders)) {
          if (existing.toLowerCase() === lower) delete forwardHeaders[existing];
        }
        forwardHeaders[name] = value;
      }
    }
    if (routeEntry.apiKey) {
      forwardHeaders.authorization = `Bearer ${routeEntry.apiKey}`;
    }
    forwardHeaders["accept-encoding"] = "identity";

    // 240-O R106 D3 + 240-O-r2 建议-01: validate the FINAL outbound header set (incoming headers
    // + custom ones + injected Authorization after redaction/stripping). Legacy state may contain
    // illegal custom headers or an illegal API key (new saves/imports reject both): never let them
    // reach http.request (which would throw synchronously and could be misrecorded as an upstream
    // 502). Report a concrete configuration error instead and keep failureKind "none" so it can
    // never trip a breaker.
    if (findInvalidHttpHeaders(forwardHeaders).length > 0) {
      req.resume();
      const configMessage = `供应商出站请求头配置错误（不会发送到上游）：${describeInvalidHttpHeaders(forwardHeaders)}。请修改供应商配置或重新填写合法的 API Key 后重试。`;
      if (table.sessionId.trim()) {
        this.#setSessionFailure({
          sessionId: table.sessionId,
          supplier: parsed.supplier,
          httpStatus: 400,
          rawCode: "invalid_upstream_config",
          rawType: null,
          rawMessage: configMessage,
          retryAfterMs: null,
          requestId: null,
          fromStream: false,
          failureKind: "none",
          observedAt: this.#now(),
        });
      }
      writeJsonError(res, 400, "invalid_upstream_config", configMessage);
      return;
    }

    let clientClosed = false;
    let cancelOutbound: () => void = () => {};

    const cleanupTransport = () => {
      cancelOutbound();
    };

    const failProxyRequest = (err: Error) => {
      cleanupTransport();
      const rawMessage = err.message || "Upstream connection failed.";
      const safeMessage = redactSecretFromError(
        rawMessage,
        routeEntry.apiKey,
        routeExtraSecrets,
      );
      const observedAt = this.#now();
      if (!clientClosed) {
        // Transport failures have no HTTP response: the authority is always supplier_unavailable,
        // never quota_exhausted, even if a lower layer echoed misleading quota words.
        const rawErrno = (err as NodeJS.ErrnoException).code;
        const errnoCode = typeof rawErrno === "string" && rawErrno.trim() ? rawErrno.trim() : null;
        this.recordSupplierFailure(parsed.supplier, {
          kind: "supplier_unavailable",
          occurredAt: observedAt,
          httpStatus: null,
          code: errnoCode,
          sanitizedError: sanitizeSupplierFailureError(rawMessage, routeEntry.apiKey, routeExtraSecrets),
        });
      }
      // Record pure transport failures (no upstream response headers received yet) as canonical
      // 502 upstream_proxy_error / supplier_unavailable so multi-source pools trip a short
      // cooldown and fail over instead of permanently emitting invalid [HTTP 0] non-quota errors.
      // Never overwrite a failure recorded by a newer request or an in-flight HTTP error baseline.
      if (!res.headersSent && table.sessionId.trim()) {
        const existing = this.#sessionFailures.get(failureKey(table.sessionId, parsed.supplier));
        if (!existing || existing.seq <= requestStartSeq) {
          this.#setSessionFailure({
            sessionId: table.sessionId,
            supplier: parsed.supplier,
            httpStatus: 502,
            rawCode: "upstream_proxy_error",
            rawType: null,
            rawMessage: safeMessage,
            retryAfterMs: null,
            requestId: null,
            fromStream: false,
            failureKind: "supplier_unavailable",
            observedAt,
          });
        }
      }
      if (!res.headersSent) {
        writeJsonError(res, 502, "upstream_proxy_error", safeMessage);
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy(err);
      }
    };

    const onUpstreamResponse = (upstreamRes: IncomingMessage) => {
      const statusCode = upstreamRes.statusCode ?? 502;
      const responseHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower) || value === undefined) {
          continue;
        }
        responseHeaders[name] = value;
      }

      if (!res.headersSent) {
        res.writeHead(statusCode, responseHeaders);
        res.flushHeaders();
      }

      const isErrorHttpStatus = statusCode >= 400;
      const contentType = (headerFirstValue(upstreamRes.headers, "content-type") ?? "").toLowerCase();
      const isSseStream = !isErrorHttpStatus && statusCode >= 200 && contentType.includes("text/event-stream");
      // Every non-SSE 2xx gets bounded side-channel inspection. Media type is not an authority:
      // text/plain or HTML can carry a disguised JSON error, and plain non-JSON is not positive proof.
      const isSuccessBodyInspection =
        !isErrorHttpStatus &&
        statusCode >= 200 &&
        statusCode < 300 &&
        !isSseStream;
      const decompressor =
        isErrorHttpStatus || isSseStream || isSuccessBodyInspection
          ? createResponseDecompressor(upstreamRes.headers)
          : null;

      let baselineFailure: SessionUpstreamFailure | null = null;
      if (isErrorHttpStatus) {
        baselineFailure = this.#setSessionFailure(
          buildFailureFromHttpResponse(
            table.sessionId,
            parsed.supplier,
            statusCode,
            upstreamRes.headers,
            "",
            this.#now(),
            routeEntry.apiKey,
            routeExtraSecrets,
          ),
        );
      }

      const errorChunks: Buffer[] = [];
      let errorBytes = 0;
      let sseBuffer = "";
      let sseCurrentEvent = "";
      let sseLineOversized = false;
      let sseFailureObserved = false;
      let sseTerminalObserved = false;
      let bodyTruncated = false;
      let finalized = false;
      // Incremental UTF-8 decoding keeps multi-byte characters (e.g. Chinese) intact across TCP chunks.
      const sseDecoder = new StringDecoder("utf8");
      const sseDataLines: string[] = [];
      // Per-event inspection bounds: a pathological event (huge / endless `data:` lines with no blank
      // line) must not grow the side-channel buffer without limit. Once over the cap the event is
      // skipped for error inspection until the next blank line starts a fresh event.
      let sseEventBytes = 0;
      let sseEventOverLimit = false;

      const recordSseFallbackFailure = (rawMessage: string) => {
        const nowMs = this.#now();
        const redacted = redactSecretFromError(rawMessage, routeEntry.apiKey, routeExtraSecrets).trim() || "Upstream SSE error event.";
        const classified = classifyStructuredUpstreamFailure({ httpStatus: statusCode, rawMessage: redacted });
        const failureKind: FailureKind = classified === "none" ? "supplier_unavailable" : classified;
        sseFailureObserved = true;
        const failure: StructuredUpstreamFailure = {
          sessionId: table.sessionId,
          supplier: parsed.supplier,
          httpStatus: statusCode,
          rawCode: null,
          rawType: null,
          rawMessage: redacted.slice(0, 500),
          retryAfterMs: null,
          requestId: null,
          fromStream: true,
          failureKind,
          observedAt: nowMs,
        };
        this.#setSessionFailure(failure);
        this.#recordStructuredSupplierFailure(parsed.supplier, failure);
      };

      const inspectSseFrame = (dataText: string, eventType: string) => {
        // Redact the whole event before truncation/parsing: partial keys at the 500-char boundary
        // must never survive into rawMessage.
        const trimmed = redactSecretFromError(dataText, routeEntry.apiKey, routeExtraSecrets).trim();
        const explicitError = eventType === "error";
        if (!trimmed) {
          if (explicitError) recordSseFallbackFailure("Upstream SSE error event had an empty payload.");
          return;
        }
        if (trimmed === "[DONE]") {
          if (explicitError) recordSseFallbackFailure("[DONE]");
          else sseTerminalObserved = true;
          return;
        }
        let parsedFrame: unknown;
        try {
          parsedFrame = JSON.parse(trimmed);
        } catch {
          if (explicitError) recordSseFallbackFailure(trimmed);
          else sseFailureObserved = true; // malformed data frame: never positive completion
          return;
        }
        if (!parsedFrame || typeof parsedFrame !== "object" || Array.isArray(parsedFrame)) {
          if (explicitError) {
            recordSseFallbackFailure(typeof parsedFrame === "string" && parsedFrame.trim() ? parsedFrame.trim() : trimmed);
          } else {
            sseFailureObserved = true; // primitive data frame without event:error is protocol-invalid
          }
          return;
        }
        const frameObj = parsedFrame as Record<string, unknown>;
        const nonEmptyErrorField =
          Object.prototype.hasOwnProperty.call(frameObj, "error") &&
          frameObj.error !== null &&
          frameObj.error !== undefined &&
          frameObj.error !== false &&
          frameObj.error !== "";
        const hasErrorField = explicitError || isErrorEnvelope(frameObj) || nonEmptyErrorField;
        if (!hasErrorField) {
          const choices = frameObj.choices;
          if (
            Array.isArray(choices) &&
            choices.some((choice) => {
              if (!choice || typeof choice !== "object" || Array.isArray(choice)) return false;
              const finish = (choice as Record<string, unknown>).finish_reason;
              return typeof finish === "string" && finish.trim().length > 0;
            })
          ) {
            sseTerminalObserved = true;
          }
          return;
        }
        const nowMs = this.#now();
        const extracted = extractStructuredFieldsFromJson(
          frameObj,
          statusCode,
          upstreamRes.headers,
          trimmed.slice(0, 500),
          nowMs,
        );
        if (extracted) {
          const effective = {
            ...extracted,
            failureKind: (extracted.failureKind === "none" ? "supplier_unavailable" : extracted.failureKind) as FailureKind,
          };
          sseFailureObserved = true;
          this.#setSessionFailure({
            sessionId: table.sessionId,
            supplier: parsed.supplier,
            ...effective,
            fromStream: true,
            observedAt: nowMs,
          });
          this.#recordStructuredSupplierFailure(parsed.supplier, {
            ...effective,
            observedAt: nowMs,
          });
        } else if (explicitError) {
          recordSseFallbackFailure(trimmed);
        }
      };

      // Per the SSE spec, one event may carry several `data:` lines; join them with "\n" and parse
      // the complete payload only at the event boundary (blank line, EOF, or [DONE]).
      const flushSseEvent = () => {
        const eventType = sseCurrentEvent;
        sseCurrentEvent = "";
        const overLimit = sseEventOverLimit;
        const hadLines = sseDataLines.length > 0;
        const dataText = overLimit ? "" : sseDataLines.join("\n");
        sseDataLines.length = 0;
        sseEventBytes = 0;
        sseEventOverLimit = false;
        if (overLimit) {
          if (eventType === "error") recordSseFallbackFailure("Upstream SSE error event exceeded the inspection bound.");
          else if (hadLines) sseFailureObserved = true;
          return;
        }
        if (!hadLines) {
          if (eventType === "error") recordSseFallbackFailure("Upstream SSE error event had no data.");
          return;
        }
        inspectSseFrame(dataText, eventType);
      };

      const processSseLine = (rawLine: string) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line) {
          flushSseEvent();
          return;
        }
        if (line.startsWith(":")) {
          return;
        }
        if (line.startsWith("event:")) {
          sseCurrentEvent = line.slice("event:".length).trim().toLowerCase();
          return;
        }
        if (!line.startsWith("data:")) {
          return;
        }
        let value = line.slice("data:".length);
        if (value.startsWith(" ")) value = value.slice(1);
        if (value.trim() === "[DONE]") {
          const wasErrorEvent = sseCurrentEvent === "error";
          if (wasErrorEvent || sseDataLines.length > 0) flushSseEvent();
          if (!wasErrorEvent) sseTerminalObserved = true;
          return;
        }
        // Drop further lines of an event already flagged over-limit; the blank line resets it.
        if (sseEventOverLimit) return;
        sseEventBytes += Buffer.byteLength(value, "utf8");
        sseDataLines.push(value);
        if (sseEventBytes > MAX_SSE_EVENT_BYTES || sseDataLines.length > MAX_SSE_EVENT_LINES) {
          sseEventOverLimit = true;
          sseDataLines.length = 0;
          sseEventBytes = 0;
        }
      };

      const onInspectChunk = (chunk: Buffer) => {
        if (isSseStream) {
          const text = sseDecoder.write(chunk);
          if (sseLineOversized) {
            const nlIdx = text.indexOf("\n");
            if (nlIdx === -1) return;
            sseLineOversized = false;
            sseBuffer = text.slice(nlIdx + 1);
          } else {
            sseBuffer += text;
          }
          while (true) {
            const nlIdx = sseBuffer.indexOf("\n");
            if (nlIdx === -1) {
              if (sseBuffer.length > MAX_SSE_LINE_CHARS) {
                sseBuffer = "";
                sseLineOversized = true;
              }
              break;
            }
            const line = sseBuffer.slice(0, nlIdx);
            sseBuffer = sseBuffer.slice(nlIdx + 1);
            processSseLine(line);
          }
        } else if (isErrorHttpStatus || isSuccessBodyInspection) {
          if (chunk.length === 0) return;
          if (errorBytes >= MAX_ERROR_BODY_BYTES) {
            bodyTruncated = true;
            return;
          }
          const remaining = MAX_ERROR_BODY_BYTES - errorBytes;
          if (chunk.length > remaining) bodyTruncated = true;
          const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
          if (slice.length > 0) {
            errorChunks.push(slice);
            errorBytes += slice.length;
          }
        }
      };

      const finalizeInspect = (fromAbortOrError: boolean) => {
        if (finalized) return;
        finalized = true;
        if (isErrorHttpStatus && baselineFailure) {
          let authoritativeFailure: StructuredUpstreamFailure = baselineFailure;
          if (errorChunks.length > 0) {
            const bodyText = Buffer.concat(errorChunks).toString("utf8");
            const result = classifyUpstreamResponseOutcome({
              statusCode,
              headers: upstreamRes.headers,
              bodyText,
              complete: true,
              apiKey: routeEntry.apiKey,
              extraSecrets: routeExtraSecrets,
              nowMs: baselineFailure.observedAt,
            });
            if (result.failure) {
              const refined: StructuredUpstreamFailure = {
                sessionId: table.sessionId,
                supplier: parsed.supplier,
                ...result.failure,
                observedAt: baselineFailure.observedAt,
              };
              this.#updateSessionFailureIfCurrent(baselineFailure.seq, refined);
              authoritativeFailure = refined;
            }
          }
          this.#recordStructuredSupplierFailure(parsed.supplier, authoritativeFailure);
          return;
        }
        if (statusCode >= 200 && statusCode < 300) {
          if (isSseStream) {
            if (!fromAbortOrError) {
              const tail = sseDecoder.end();
              if (tail) sseBuffer += tail;
              if (sseBuffer.length > 0 && !sseLineOversized) {
                processSseLine(sseBuffer);
                sseBuffer = "";
              }
              flushSseEvent();
            }
          }
          const nowMs = this.#now();
          const bodyText = !isSseStream && errorChunks.length > 0 ? Buffer.concat(errorChunks).toString("utf8") : "";
          const result = classifyUpstreamResponseOutcome({
            statusCode,
            headers: upstreamRes.headers,
            bodyText,
            complete: !fromAbortOrError,
            bodyTruncated,
            ...(isSseStream ? { sse: { sawError: sseFailureObserved, sawTerminal: sseTerminalObserved } } : {}),
            apiKey: routeEntry.apiKey,
            extraSecrets: routeExtraSecrets,
            nowMs,
          });
          if (result.failure) {
            const failure: StructuredUpstreamFailure = {
              sessionId: table.sessionId,
              supplier: parsed.supplier,
              ...result.failure,
              observedAt: nowMs,
            };
            this.#setSessionFailure(failure);
            this.#recordStructuredSupplierFailure(parsed.supplier, failure);
          } else if (!fromAbortOrError && !sseFailureObserved) {
            // Keep the legacy session-level clear semantics for any 2xx without an observed error;
            // only a proven completion updates supplier success facts.
            this.#clearSupplierFailureIfNotNewer(table.sessionId, parsed.supplier, requestStartSeq);
          }
          if (result.outcome === "success") {
            this.recordSupplierSuccess(parsed.supplier, nowMs);
          }
        }
      };

      if (decompressor) {
        let decompressorBroken = false;
        let drainPendingEnd = false;

        decompressor.on("data", (decoded: Buffer) => {
          onInspectChunk(decoded);
        });
        decompressor.on("end", () => {
          finalizeInspect(false);
          if (drainPendingEnd && !res.writableEnded && !res.destroyed) {
            res.end();
          }
        });
        decompressor.on("error", () => {
          decompressorBroken = true;
          finalizeInspect(true);
          if (drainPendingEnd && !res.writableEnded && !res.destroyed) {
            res.end();
          }
        });

        upstreamRes.on("data", (chunk: Buffer) => {
          if (!res.writableEnded && !res.destroyed) {
            const canContinue = res.write(chunk);
            if (!canContinue) {
              upstreamRes.pause();
            }
          }
          if (!decompressorBroken && !decompressor.destroyed) {
            try {
              decompressor.write(chunk);
            } catch {
              decompressorBroken = true;
              finalizeInspect(true);
            }
          }
        });

        res.on("drain", () => {
          if (!upstreamRes.destroyed) {
            upstreamRes.resume();
          }
        });

        upstreamRes.on("end", () => {
          drainPendingEnd = true;
          if (decompressorBroken || decompressor.destroyed) {
            finalizeInspect(true);
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
            return;
          }
          try {
            decompressor.end();
          } catch {
            finalizeInspect(true);
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          }
        });

        upstreamRes.on("close", () => {
          if (!drainPendingEnd) {
            if (!finalized && isErrorHttpStatus) {
              finalizeInspect(true);
            }
            if (!decompressor.destroyed) {
              decompressor.destroy();
            }
            if (!res.writableEnded && !res.destroyed) {
              res.destroy();
            }
          }
        });
      } else {
        upstreamRes.on("data", (chunk: Buffer) => {
          onInspectChunk(chunk);
        });
        upstreamRes.on("end", () => {
          finalizeInspect(false);
        });
        upstreamRes.on("close", () => {
          if (!finalized && isErrorHttpStatus) {
            finalizeInspect(true);
          }
        });
        upstreamRes.pipe(res);
      }

      upstreamRes.on("error", () => {
        if (!finalized && isErrorHttpStatus) {
          finalizeInspect(true);
        }
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      });

      res.on("close", () => {
        if (!finalized && isErrorHttpStatus) {
          finalizeInspect(true);
        }
      });
    };

    req.on("aborted", () => {
      clientClosed = true;
      cleanupTransport();
    });
    req.on("close", () => {
      if (!req.complete) {
        clientClosed = true;
        cleanupTransport();
      }
    });
    res.on("close", () => {
      if (!res.writableFinished) {
        clientClosed = true;
        cleanupTransport();
      }
    });
    res.on("error", () => {
      clientClosed = true;
      cleanupTransport();
    });

    try {
      cancelOutbound = openProxiedHttpRequest({
        targetUrl,
        method: req.method ?? "POST",
        headers: forwardHeaders,
        timeoutMs: this.#requestTimeoutMs,
        connectTimeoutMs: this.#connectTimeoutMs,
        env: this.#env ?? process.env,
        selfPort: this.#port,
        clearTimeoutOnResponse: true,
        onResponse: onUpstreamResponse,
        onError: failProxyRequest,
        onClientRequest: (clientReq) => {
          if (clientClosed) {
            clientReq.destroy();
            return;
          }
          req.pipe(clientReq);
        },
      });
    } catch (err) {
      // Any synchronous initialization failure (e.g. outbound setup) must still surface as a
      // canonical 502 and tear down the transport handle instead of throwing into the server loop.
      failProxyRequest(err instanceof Error ? err : new Error(String(err)));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#routeTables.clear();
    this.#sessionFailures.clear();
    this.#supplierFacts.clear();

    const startPending = this.#startPromise;
    if (startPending) {
      // Bound the wait so a hung startup cannot block plugin unload indefinitely.
      let startTimer: ReturnType<typeof setTimeout> | undefined;
      const startTimeout = new Promise<void>((resolve) => {
        startTimer = setTimeout(resolve, 2_000);
        startTimer.unref?.();
      });
      await Promise.race([startPending.catch(() => undefined), startTimeout]);
      if (startTimer) clearTimeout(startTimer);
    }

    const server = this.#server;
    this.#server = null;
    this.#port = null;
    this.#baseUrl = null;
    this.#startPromise = null;

    for (const socket of Array.from(this.#sockets)) {
      socket.destroy();
    }
    this.#sockets.clear();

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }
}
