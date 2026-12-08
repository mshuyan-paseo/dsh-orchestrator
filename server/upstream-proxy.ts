import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type AddressInfo, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate, constants as zlibConstants } from "node:zlib";
import {
  classifyStructuredUpstreamFailure,
  parseRetryAfterMs,
  type StructuredUpstreamFailure,
} from "./errors.ts";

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
  env?: Readonly<Record<string, string | undefined>>;
  onServerError?: (error: Error) => void;
  createServer?: (requestListener: (req: IncomingMessage, res: ServerResponse) => void) => Server;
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
const MAX_ERROR_BODY_BYTES = 16_384;
const MAX_SSE_LINE_CHARS = 65_536;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const LOOPBACK_IPV4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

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
  joined.search = search;
  return joined;
}

export function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host === "0.0.0.0") return true;
  const mappedHigh = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host)?.[1];
  if (mappedHigh !== undefined) {
    return Number.parseInt(mappedHigh, 16) >>> 8 === 127;
  }
  return LOOPBACK_IPV4.test(host.startsWith("::ffff:") ? host.slice(7) : host);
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
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const split = splitHostPort(entry);
    if (split.port !== undefined && split.port !== port) continue;
    const candidate = split.host.replace(/^\*?\./, "").replace(/\.$/, "");
    if (!candidate) continue;
    if (host === candidate || host.endsWith(`.${candidate}`)) return true;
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

export function buildProxyAuthorization(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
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
  env: Readonly<Record<string, string | undefined>>;
  selfPort?: number | null;
  onResponse: (res: IncomingMessage) => void;
  onError: (err: Error) => void;
  onClientRequest: (req: ClientRequest) => void;
}): () => void {
  const { targetUrl, method, headers, timeoutMs, env, selfPort = null, onResponse, onError, onClientRequest } = params;
  let closed = false;
  let connectReq: ClientRequest | null = null;
  let tunnelSocket: Socket | null = null;
  let tlsTunnelSocket: TLSSocket | null = null;
  let upstreamReq: ClientRequest | null = null;

  const cleanup = () => {
    closed = true;
    if (connectReq && !connectReq.destroyed) connectReq.destroy();
    if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
    if (tlsTunnelSocket && !tlsTunnelSocket.destroyed) tlsTunnelSocket.destroy();
    if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
  };

  const attachReq = (clientReq: ClientRequest) => {
    upstreamReq = clientReq;
    clientReq.on("timeout", () => {
      clientReq.destroy(new Error(`Upstream proxy request timed out after ${timeoutMs}ms`));
    });
    clientReq.on("error", onError);
    if (closed) {
      clientReq.destroy();
      return;
    }
    onClientRequest(clientReq);
  };

  const outboundProxy = resolveOutboundProxy(targetUrl, env, selfPort);
  if (!outboundProxy) {
    const requestFn = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
    attachReq(
      requestFn(
        targetUrl.toString(),
        {
          method,
          headers: { ...headers },
          timeout: timeoutMs,
        },
        onResponse,
      ),
    );
    return cleanup;
  }

  const proxyAuth = buildProxyAuthorization(outboundProxy);
  const proxyReqFn = outboundProxy.protocol === "https:" ? httpsRequest : httpRequest;
  const proxyPort = Number(effectivePort(outboundProxy));

  if (targetUrl.protocol === "http:") {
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
          timeout: timeoutMs,
        },
        onResponse,
      ),
    );
    return cleanup;
  }

  const connectAuthority = `${targetUrl.hostname}:${effectivePort(targetUrl)}`;
  const cReq = proxyReqFn({
    protocol: outboundProxy.protocol,
    hostname: outboundProxy.hostname,
    port: proxyPort,
    method: "CONNECT",
    path: connectAuthority,
    headers: {
      host: connectAuthority,
      ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
    },
    timeout: timeoutMs,
  });
  connectReq = cReq;

  cReq.on("timeout", () => {
    cReq.destroy(new Error(`Outbound proxy CONNECT timed out after ${timeoutMs}ms`));
  });
  cReq.on("error", onError);
  cReq.on("connect", (connectRes, socket, head) => {
    tunnelSocket = socket;
    if (head.length > 0) {
      socket.unshift(head);
    }
    if (closed) {
      socket.destroy();
      return;
    }
    const connectStatus = connectRes.statusCode ?? 502;
    if (connectStatus < 200 || connectStatus >= 300) {
      socket.destroy();
      onError(new Error(`Outbound proxy CONNECT rejected with HTTP ${connectStatus}`));
      return;
    }
    const tlsSock = tlsConnect({
      socket,
      servername: isIP(targetUrl.hostname) ? undefined : targetUrl.hostname,
    });
    tlsTunnelSocket = tlsSock;
    tlsSock.on("error", () => {
      // Error propagates via httpsRequest "error" listener when attached.
    });

    attachReq(
      httpsRequest(
        targetUrl.toString(),
        {
          method,
          headers: { ...headers },
          agent: false,
          timeout: timeoutMs,
          createConnection: () => tlsSock,
        },
        onResponse,
      ),
    );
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

export function createResponseDecompressor(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Transform | null {
  const raw = headerFirstValue(headers, "content-encoding");
  if (!raw) return null;
  const encoding = raw.split(",")[0]?.trim().toLowerCase() ?? "";
  if (encoding === "gzip" || encoding === "x-gzip") {
    return createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
  }
  if (encoding === "deflate") {
    return createInflate({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
  }
  if (encoding === "br") {
    return createBrotliDecompress();
  }
  return null;
}

function extractStructuredFieldsFromJson(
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

function buildFailureFromHttpResponse(
  sessionId: string,
  supplier: string,
  httpStatus: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  bodyText: string,
  nowMs: number,
): StructuredUpstreamFailure {
  const trimmed = bodyText.trim();
  const fallbackMessage = trimmed.slice(0, 500) || `HTTP ${httpStatus}`;
  try {
    const parsed: unknown = trimmed ? JSON.parse(trimmed) : null;
    const extracted = extractStructuredFieldsFromJson(parsed, httpStatus, headers, fallbackMessage, nowMs);
    if (extracted) {
      return {
        sessionId,
        supplier,
        ...extracted,
        fromStream: false,
        observedAt: nowMs,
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
    sessionId,
    supplier,
    httpStatus,
    rawCode: null,
    rawType: null,
    rawMessage: fallbackMessage,
    retryAfterMs,
    requestId,
    fromStream: false,
    failureKind,
    observedAt: nowMs,
  };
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
  readonly #env?: Readonly<Record<string, string | undefined>>;
  readonly #onServerError: (error: Error) => void;
  readonly #createServer: (
    requestListener: (req: IncomingMessage, res: ServerResponse) => void,
  ) => Server;
  readonly #routeTables = new Map<string, SessionRouteTable>();
  readonly #sessionFailures = new Map<string, SessionUpstreamFailure>();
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
    this.#env = options?.env;
    this.#onServerError =
      options?.onServerError ??
      ((error) => {
        console.warn("[dsh-orchestrator] LocalUpstreamProxy server error:", error);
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
  ): [string, SessionUpstreamFailure] | null {
    const cleanSupplier = typeof supplier === "string" ? supplier.trim() : "";
    if (cleanSupplier) {
      const key = failureKey(sessionId, cleanSupplier);
      const exact = this.#sessionFailures.get(key);
      if (exact) {
        return [key, exact];
      }
    }
    const prefix = `${sessionId}\0`;
    let latest: [string, SessionUpstreamFailure] | null = null;
    for (const entry of this.#sessionFailures) {
      if (!entry[0].startsWith(prefix)) continue;
      if (!latest || entry[1].seq >= latest[1].seq) {
        latest = entry;
      }
    }
    return latest;
  }

  peekLatestFailure(sessionId: string, supplier?: string | null): SessionUpstreamFailure | null {
    return this.#findLatestFailureEntry(sessionId, supplier)?.[1] ?? null;
  }

  consumeLatestFailure(sessionId: string, supplier?: string | null): SessionUpstreamFailure | null {
    const found = this.#findLatestFailureEntry(sessionId, supplier);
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

    let clientClosed = false;
    let cancelOutbound: () => void = () => {};

    const cleanupTransport = () => {
      cancelOutbound();
    };

    const failProxyRequest = (err: Error) => {
      cleanupTransport();
      if (!res.headersSent) {
        writeJsonError(res, 502, "upstream_proxy_error", err.message || "Upstream connection failed.");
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
      const decompressor =
        isErrorHttpStatus || isSseStream ? createResponseDecompressor(upstreamRes.headers) : null;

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
          ),
        );
      }

      const errorChunks: Buffer[] = [];
      let errorBytes = 0;
      let sseBuffer = "";
      let sseCurrentEvent = "";
      let sseLineOversized = false;
      let sseFailureObserved = false;
      let finalized = false;

      const processSseLine = (rawLine: string) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line) {
          sseCurrentEvent = "";
          return;
        }
        if (line.startsWith("event:")) {
          sseCurrentEvent = line.slice("event:".length).trim().toLowerCase();
          return;
        }
        if (!line.startsWith("data:")) {
          return;
        }
        const dataText = line.slice("data:".length).trim();
        if (!dataText || dataText === "[DONE]") {
          return;
        }
        let parsedFrame: unknown;
        try {
          parsedFrame = JSON.parse(dataText);
        } catch {
          return;
        }
        if (!parsedFrame || typeof parsedFrame !== "object" || Array.isArray(parsedFrame)) {
          return;
        }
        const frameObj = parsedFrame as Record<string, unknown>;
        const hasErrorField =
          (frameObj.error && typeof frameObj.error === "object" && !Array.isArray(frameObj.error)) ||
          sseCurrentEvent === "error";
        if (!hasErrorField) {
          return;
        }
        const nowMs = this.#now();
        const extracted = extractStructuredFieldsFromJson(
          frameObj,
          statusCode,
          upstreamRes.headers,
          dataText.slice(0, 500),
          nowMs,
        );
        if (extracted) {
          sseFailureObserved = true;
          this.#setSessionFailure({
            sessionId: table.sessionId,
            supplier: parsed.supplier,
            ...extracted,
            fromStream: true,
            observedAt: nowMs,
          });
        }
      };

      const onInspectChunk = (chunk: Buffer) => {
        if (isErrorHttpStatus && errorBytes < MAX_ERROR_BODY_BYTES) {
          const remaining = MAX_ERROR_BODY_BYTES - errorBytes;
          const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
          errorChunks.push(slice);
          errorBytes += slice.length;
        } else if (isSseStream) {
          const text = chunk.toString("utf8");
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
        }
      };

      const finalizeInspect = (fromAbortOrError: boolean) => {
        if (finalized) return;
        finalized = true;
        if (isErrorHttpStatus && baselineFailure) {
          if (errorChunks.length > 0) {
            const bodyText = Buffer.concat(errorChunks).toString("utf8");
            const refined = buildFailureFromHttpResponse(
              table.sessionId,
              parsed.supplier,
              statusCode,
              upstreamRes.headers,
              bodyText,
              baselineFailure.observedAt,
            );
            this.#updateSessionFailureIfCurrent(baselineFailure.seq, refined);
          }
          return;
        }
        if (!fromAbortOrError && statusCode >= 200 && statusCode < 300) {
          if (isSseStream && sseBuffer.length > 0 && !sseLineOversized) {
            processSseLine(sseBuffer);
            sseBuffer = "";
          }
          if (!sseFailureObserved) {
            this.#clearSupplierFailureIfNotNewer(
              table.sessionId,
              parsed.supplier,
              requestStartSeq,
            );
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

    cancelOutbound = openProxiedHttpRequest({
      targetUrl,
      method: req.method ?? "POST",
      headers: forwardHeaders,
      timeoutMs: this.#requestTimeoutMs,
      env: this.#env ?? process.env,
      selfPort: this.#port,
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
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#routeTables.clear();
    this.#sessionFailures.clear();

    const startPending = this.#startPromise;
    if (startPending) {
      await startPending.catch(() => undefined);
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
