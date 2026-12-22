/**
 * local-daemon-connection.ts — shared local Paseo daemon connection module.
 *
 * SINGLE SOURCE OF TRUTH for the five connector plugins (antigravity-accounts,
 * archived-session-cleanup, dsh-orchestrator, paseo-island-reporter,
 * remote-workspaces-sidebar). Synced byte-for-byte by scripts/sync-gates.mjs
 * from scripts/templates/local-daemon-connection.ts; the repo list is declared
 * once in scripts/repos.mjs (DAEMON_CONNECTION_REPOS).
 *
 * Authority: artifacts/paseo-0214-full-fix-20261215/IPC-CONTRACT.md (#13415
 * owner-IPC-first), dispatch 27 (R10 first fix group) and dispatch 34-S5
 * (0.22.0 migration; audit evidence: artifacts/r13-audit/report-32a.md §5).
 *
 * Hard constraint: this module depends ONLY on `node:` builtins — never on
 * `@getpaseo/*` — so every repository can compile it regardless of its SDK pin.
 * The repo-specific dialer (ws / @getpaseo/client transport) stays in each
 * plugin and consumes the resolution / retry helpers below.
 *
 * Candidate order (IPC-CONTRACT §2): owner IPC → pid.listen → config daemon.listen
 * → 127.0.0.1:6767. Owner IPC prefers paseo.pid `ownerEndpoint` (published by
 * 0.22.0+ supervisors); when absent, the supervised worker's private
 * `worker-owner-endpoint.json` compat record (`COMPAT(legacySupervisorOwnerEndpoint)`,
 * retained in Paseo 0.22.2 until 2027-06-15) is adopted fail-closed (supervisorPid +
 * serverId must match paseo.pid, the publishing worker must be alive, and the
 * endpoint passes the same local-IPC validation). Every listen value is
 * comma-split (Paseo multi-listen, e.g.
 * cage "127.0.0.1:6767,127.0.0.1:6768"), trimmed, wildcard-mapped
 * (0.0.0.0→127.0.0.1, [::]→[::1]) and filtered to loopback TCP / Windows named
 * pipe / absolute Unix socket only. Non-local targets are never dialed.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// PASEO_HOME resolution
// ---------------------------------------------------------------------------

/** Expands a leading `~` in PASEO_HOME: bare `~`→homedir(), `~/…`/`~\…`→under homedir(). */
export function expandPaseoHomePrefix(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

/** PASEO_HOME (trimmed, `~`-expanded, resolved) or the real user home default. */
export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.PASEO_HOME === "string" ? env.PASEO_HOME.trim() : "";
  if (!override) return join(homedir(), ".paseo");
  return resolve(expandPaseoHomePrefix(override));
}

// ---------------------------------------------------------------------------
// Local IPC validation (owner endpoint security boundary — never relaxed)
// ---------------------------------------------------------------------------

/** A validated local IPC endpoint: Windows named pipe or absolute POSIX Unix socket. */
export interface LocalIpcEndpoint {
  kind: "pipe" | "unix";
  /** Normalized OS socket path dialable by net.connect. */
  socketPath: string;
}

/**
 * Strict local-IPC validation for `ownerEndpoint`:
 * - Windows pipe `\\.\pipe\<name>` or `pipe://\\.\pipe\<name>`: single non-empty
 *   name segment, no separators / `.` / `..`; remote UNC hosts never match.
 * - Unix socket: absolute POSIX path `/…` or `unix:///…`, no `..` segments.
 * Control characters, empty values and every other form return null.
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

/**
 * Grammar-based owner IPC validation (asc/rws style): accepts the local socket
 * forms Paseo's host-target grammar records — `pipe://<name>` (bare name allowed),
 * `\\.\pipe\<name>`, `unix:///abs` and `/abs` — and returns the raw trimmed
 * address unchanged plus the grammar socket path. Remote UNC hosts, traversal,
 * relative paths and TCP/URL forms return null. Stricter than the dial path but
 * matches the official `parseHostTarget` socket branch these two plugins use.
 */
export function resolveOwnerIpcAddress(raw: string): { address: string; socketPath: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const target = parseLocalListenTarget(trimmed);
  if (!target || target.kind !== "socket" || !target.socketPath || !target.local) return null;
  const socketPath = target.socketPath;
  if (target.url === "ws://localhost/ws") {
    const prefix = "\\\\.\\pipe\\";
    const name = socketPath.startsWith(prefix) ? socketPath.slice(prefix.length) : socketPath;
    if (!name || name.includes("/") || name.includes("..") || name.startsWith("\\")) return null;
  } else {
    if (!socketPath.startsWith("/") || socketPath.split("/").includes("..")) return null;
  }
  return { address: trimmed, socketPath };
}

// ---------------------------------------------------------------------------
// Loopback TCP normalization (comma-split + wildcard map)
// ---------------------------------------------------------------------------

const LOOPBACK_TCP = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/;
const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Maps a wildcard bind to its loopback counterpart (0.0.0.0→127.0.0.1, [::]→[::1]). */
export function mapWildcardToLoopback(value: string): string {
  return value
    .replace(/^0\.0\.0\.0:(\d{1,5})$/, "127.0.0.1:$1")
    .replace(/^\[::\]:(\d{1,5})$/, "[::1]:$1");
}

/**
 * Splits a Paseo listen value into trimmed, wildcard-mapped candidates.
 * Paseo records multi-listen as comma-separated addresses (splitListen upstream);
 * this is the single comma-split point shared by every connector plugin.
 */
export function splitListenCandidates(raw: unknown, mapWildcards = true): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((entry) => (mapWildcards ? mapWildcardToLoopback(entry.trim()) : entry.trim()))
    .filter((entry) => entry.length > 0);
}

/**
 * First valid loopback TCP candidate from a (possibly multi-) listen value, or
 * null. Accepts `127.0.0.1`/`localhost`/`[::1]` with a 1–65535 port; wildcard
 * binds are mapped first. Non-loopback / malformed entries are skipped.
 */
export function normalizeLoopbackListen(raw: unknown, mapWildcards = true): string | null {
  for (const value of splitListenCandidates(raw, mapWildcards)) {
    const match = LOOPBACK_TCP.exec(value);
    if (!match) continue;
    const port = Number(match[2]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Local listen grammar (node-only replica of @getpaseo/protocol host-target's
// LOCAL subset, so asc/rws keep accepting protocol-headed forms unchanged).
// ---------------------------------------------------------------------------

export interface LocalListenTarget {
  kind: "socket" | "ssh" | "relay";
  /** OS socket path for IPC forms (pipe / unix). */
  socketPath?: string;
  /** Normalized URL the SDK would dial. */
  url: string;
  /** True when the connection's bytes never leave this machine. */
  local: boolean;
}

function isLocalWebSocketUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "ws+unix:") return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    IPV4_LOOPBACK.test(host)
  );
}

function validEndpoint(input: string): string | null {
  if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[0-9a-fA-F:.]+\]):[0-9]{1,5}$/.test(input)) return null;
  let url: URL;
  try {
    url = new URL(`http://${input}`);
  } catch {
    return null;
  }
  if (!url.hostname) return null;
  const lastColon = input.lastIndexOf(":");
  const host = input.slice(0, lastColon);
  const port = input.slice(lastColon + 1);
  const isIpv6 = host.startsWith("[") && host.endsWith("]");
  const cleanHost = isIpv6 ? host.slice(1, -1) : host;
  return `${isIpv6 ? `[${cleanHost}]` : cleanHost}:${port}`;
}

function buildDaemonWsUrl(endpoint: string): string {
  const lastColon = endpoint.lastIndexOf(":");
  const host = endpoint.slice(0, lastColon);
  const port = endpoint.slice(lastColon + 1);
  return new URL(`ws://${host}:${port}/ws`).toString();
}

/**
 * Parses a listen value through the local subset of Paseo's host-target grammar.
 * Returns null for empty/invalid input. SSH/relay targets are reported as
 * non-local kinds so callers fail closed. Protocol-headed local forms
 * (tcp://, ws://, unix://, pipe://, \\.\pipe\, /abs) are accepted.
 */
export function parseLocalListenTarget(input: string): LocalListenTarget | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("ssh://")) return { kind: "ssh", url: trimmed, local: false };
  if (trimmed.startsWith("relay://") || trimmed.includes("#connect=")) {
    return { kind: "relay", url: trimmed, local: false };
  }
  if (
    trimmed.startsWith("unix://") ||
    trimmed.startsWith("pipe://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("\\\\.\\pipe\\")
  ) {
    const socketPath = trimmed.replace(/^(unix|pipe):\/\//, "");
    if (!socketPath || socketPath === "~") return null;
    const pipe = trimmed.startsWith("pipe://") || trimmed.startsWith("\\\\.\\pipe\\");
    const url = pipe ? "ws://localhost/ws" : `ws+unix://${socketPath}:/ws`;
    return { kind: "socket", socketPath, url, local: isLocalWebSocketUrl(url) };
  }
  if (trimmed.startsWith("tcp://")) {
    let uri: URL;
    try {
      uri = new URL(trimmed);
    } catch {
      return null;
    }
    if (uri.pathname && uri.pathname !== "/") return null;
    if (uri.hash || uri.username || uri.password || !uri.hostname || !uri.port) return null;
    const isIpv6 = uri.hostname.startsWith("[") && uri.hostname.endsWith("]");
    const host = isIpv6 ? uri.hostname.slice(1, -1) : uri.hostname;
    const endpoint = validEndpoint(`${isIpv6 ? `[${host}]` : host}:${uri.port}`);
    if (!endpoint) return null;
    const url = buildDaemonWsUrl(endpoint);
    return { kind: "socket", url, local: isLocalWebSocketUrl(url) };
  }
  if (/^wss?:\/\//.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (!url.hostname || url.username || url.password || url.hash) return null;
    if (url.pathname === "/") url.pathname = "/ws";
    const normalized = url.toString();
    return { kind: "socket", url: normalized, local: isLocalWebSocketUrl(normalized) };
  }
  const bare = /^\d+$/.test(trimmed) ? `127.0.0.1:${trimmed}` : trimmed;
  const endpoint = validEndpoint(bare);
  if (!endpoint) return null;
  const url = buildDaemonWsUrl(endpoint);
  return { kind: "socket", url, local: isLocalWebSocketUrl(url) };
}

/**
 * True when a listen value is a genuine local target (loopback TCP / local IPC).
 * Wildcard binds are mapped first; TCP ports must be 1–65535. Used by asc/rws to
 * validate the raw (wildcard-mapped) listen string they return unchanged.
 */
export function isLocalListenTarget(raw: unknown, mapWildcards = true): boolean {
  if (typeof raw !== "string") return false;
  const mapped = mapWildcards ? mapWildcardToLoopback(raw.trim()) : raw.trim();
  const target = parseLocalListenTarget(mapped);
  if (!target || target.kind !== "socket" || !target.local) return false;
  if (!target.socketPath) {
    let url: URL;
    try {
      url = new URL(target.url);
    } catch {
      return false;
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Fail-safe file reads (sync; missing / unreadable / malformed never throw)
// ---------------------------------------------------------------------------

export interface PidInfo {
  listen?: string;
  ownerEndpoint?: string;
  /** Supervisor pid recorded by paseo.pid (matches worker-owner-endpoint.json). */
  pid?: number;
  /** Daemon serverId recorded by paseo.pid (matches worker-owner-endpoint.json). */
  serverId?: string;
  /** True when paseo.pid existed and parsed but `listen` was explicitly null. */
  listenNull?: boolean;
}

function readJsonSafe(file: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(file, "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Reads paseo.pid fail-safe; records `listenNull` for the restart window. */
export function readPidInfoSafe(home: string): PidInfo | null {
  const parsed = readJsonSafe(join(home, "paseo.pid"));
  if (!parsed) return null;
  const info: PidInfo = {};
  if (typeof parsed.listen === "string" && parsed.listen.trim()) info.listen = parsed.listen.trim();
  else if (parsed.listen === null) info.listenNull = true;
  if (typeof parsed.ownerEndpoint === "string" && parsed.ownerEndpoint.trim()) {
    info.ownerEndpoint = parsed.ownerEndpoint.trim();
  }
  if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) info.pid = parsed.pid;
  if (typeof parsed.serverId === "string" && parsed.serverId.trim()) info.serverId = parsed.serverId.trim();
  return info;
}

/** Reads config.json `daemon.listen` fail-safe (undefined when absent/corrupt). */
export function readConfigListenSafe(home: string): unknown {
  const parsed = readJsonSafe(join(home, "config.json"));
  if (!parsed) return undefined;
  return (parsed as { daemon?: { listen?: unknown } }).daemon?.listen;
}

// ---------------------------------------------------------------------------
// Old-supervisor owner endpoint compat — COMPAT(legacySupervisorOwnerEndpoint),
// added by Paseo v0.22.0 (host worker-owner-endpoint.js), remove after 2027-06-15
// ---------------------------------------------------------------------------

/** Injectable worker-process liveness probe (tests replace the real kill(0) probe). */
export type ProcessAliveProbe = (pid: number) => boolean;

const defaultProcessAliveProbe: ProcessAliveProbe = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but is not signalable — still alive. Any other
    // error (ESRCH …) means the worker is gone: fail closed to the TCP track.
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
};

/**
 * Fail-safe read of `<home>/worker-owner-endpoint.json`, the private record a
 * supervised worker publishes under `COMPAT(legacySupervisorOwnerEndpoint)`
 * (still retained by Paseo 0.22.2 until 2027-06-15) when a supervisor omits
 * `ownerEndpoint` from paseo.pid and records only the TCP listener.
 *
 * Mirrors the host's `withWorkerOwnerEndpoint` adoption rules: ONLY when
 * paseo.pid records a supervisor pid, a listen value and a serverId but NO
 * ownerEndpoint, and the record's supervisorPid and serverId both match
 * paseo.pid, and the publishing worker process is still alive. The raw endpoint
 * returned here still passes the caller's owner-IPC validator, so the local-only
 * security boundary is unchanged. Missing/corrupt/mismatched/stale records
 * return null — the loopback TCP fallback remains the answer.
 */
export function readWorkerOwnerEndpointSafe(
  home: string,
  pid: PidInfo | null,
  isProcessAlive: ProcessAliveProbe = defaultProcessAliveProbe,
): string | null {
  if (!pid || pid.ownerEndpoint) return null;
  if (!pid.listen || !pid.serverId || pid.pid === undefined) return null;
  const record = readJsonSafe(join(home, "worker-owner-endpoint.json"));
  if (!record) return null;
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  if (typeof record.supervisorPid !== "number" || record.supervisorPid !== pid.pid) return null;
  if (typeof record.serverId !== "string" || record.serverId !== pid.serverId) return null;
  if (typeof record.ownerEndpoint !== "string" || !record.ownerEndpoint.trim()) return null;
  if (typeof record.startedAt !== "string") return null;
  if (record.bootId !== undefined && typeof record.bootId !== "string") return null;
  if (!isProcessAlive(record.pid)) return null;
  return record.ownerEndpoint.trim();
}

// ---------------------------------------------------------------------------
// Candidate resolution + readiness classification
// ---------------------------------------------------------------------------

export type DaemonReadiness = "ready" | "not-ready" | "no-address";

/** A validated owner IPC dial target. `address` is what the repo's dialer expects. */
export interface OwnerEndpoint {
  address: string;
  socketPath: string;
}
export type OwnerValidator = (raw: string | null) => OwnerEndpoint | null;

/** Strict owner validator (dsh/antigravity/reporter): only `\\.\pipe\name` / `/abs`. */
export const strictOwnerValidator: OwnerValidator = (raw) => {
  const endpoint = normalizeLocalIpcEndpoint(raw);
  return endpoint ? { address: endpoint.socketPath, socketPath: endpoint.socketPath } : null;
};

/** Grammar owner validator (asc/rws): accepts `pipe://name` and the official socket forms. */
export const grammarOwnerValidator: OwnerValidator = (raw) =>
  raw === null ? null : resolveOwnerIpcAddress(raw);

export interface LocalDaemonResolution {
  /** Validated owner IPC dial target (first priority), or null. */
  owner: OwnerEndpoint | null;
  /** First valid loopback TCP fallback (pid.listen → config → default), or null. */
  fallbackListen: string | null;
  /** All valid loopback TCP candidates in priority order (multi-listen aware). */
  candidates: string[];
  /**
   * ready: an owner IPC or loopback candidate is dialable.
   * not-ready: daemon restarting / absent (pid missing, or pid.listen null) and
   *   no configured listen value — transient, retry until ready.
   * no-address: listen values exist but none is a usable local address — a
   *   configuration problem, not a transient readiness gap.
   */
  readiness: DaemonReadiness;
}

const DEFAULT_LOOPBACK = "127.0.0.1:6767";

/**
 * Resolves the ordered local daemon candidates per IPC-CONTRACT §2.
 * Never throws on missing/corrupt files; classification carries the reason.
 * `validateOwner` selects the repo's owner-IPC validation style (strict default).
 */
export function resolveLocalDaemonCandidates(
  home: string,
  validateOwner: OwnerValidator = strictOwnerValidator,
  options?: { mapWildcards?: boolean; isProcessAlive?: ProcessAliveProbe },
): LocalDaemonResolution {
  const mapWildcards = options?.mapWildcards ?? true;
  const pid = readPidInfoSafe(home);
  const cfgListen = readConfigListenSafe(home);
  // ownerEndpoint (0.22.0+ supervisor) → supervised worker's compat record
  // (`COMPAT(legacySupervisorOwnerEndpoint)`, retained until 2027-06-15).
  const ownerRaw =
    pid?.ownerEndpoint ?? readWorkerOwnerEndpointSafe(home, pid, options?.isProcessAlive);
  const owner = validateOwner(ownerRaw);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushListen = (raw: unknown): void => {
    for (const value of splitListenCandidates(raw, mapWildcards)) {
      if (isLocalListenTarget(value, mapWildcards) && !seen.has(value)) {
        seen.add(value);
        candidates.push(value);
      }
    }
  };
  // Priority: pid.listen → config daemon.listen. Only fall through when the
  // higher-priority source yields no usable local candidate.
  pushListen(pid?.listen);
  if (candidates.length === 0) pushListen(cfgListen);

  const hasListenValue =
    (typeof pid?.listen === "string" && pid.listen.trim().length > 0) ||
    (typeof cfgListen === "string" && cfgListen.trim().length > 0);
  // The default loopback applies when NO listen value was configured, EXCEPT the
  // supervisor restart window where paseo.pid explicitly records `listen: null`
  // (classified not-ready so the retry harness waits for the daemon to publish).
  // A missing pid file or a pid without a listen field still defaults (legacy
  // behavior); a non-local listen value never earns the default (fails closed).
  if (candidates.length === 0 && !hasListenValue && !pid?.listenNull) {
    candidates.push(DEFAULT_LOOPBACK);
    seen.add(DEFAULT_LOOPBACK);
  }

  const fallbackListen = candidates[0] ?? null;
  let readiness: DaemonReadiness;
  if (owner || fallbackListen) {
    readiness = "ready";
  } else if (hasListenValue) {
    // Configured listen values exist but none is local: a configuration problem.
    readiness = "no-address";
  } else {
    // No listen info: daemon absent or restarting (pid missing / listen null).
    readiness = "not-ready";
  }
  return { owner, fallbackListen, candidates, readiness };
}

// ---------------------------------------------------------------------------
// Error classification (accurate messages — no blanket "loopback only")
// ---------------------------------------------------------------------------

/** The daemon is restarting / absent; retry until it publishes a local address. */
export class DaemonNotReadyError extends Error {
  constructor(detail?: string) {
    super(
      "Local Paseo daemon is not ready yet (paseo.pid missing or listen unpublished during restart)" +
        (detail ? `: ${detail}` : ""),
    );
    this.name = "DaemonNotReadyError";
  }
}

/** Configured listen values exist but none is a usable local address. */
export class NoLocalAddressError extends Error {
  constructor(detail?: string) {
    super(
      "Only loopback daemon connections are allowed: no usable local Paseo daemon address in config " +
        "(non-loopback listen rejected; only loopback TCP, Windows named pipe or absolute Unix socket are accepted)" +
        (detail ? `: ${detail}` : ""),
    );
    this.name = "NoLocalAddressError";
  }
}

/** Throws the accurate classified error when a resolution is not dialable. */
export function assertResolutionReady(resolution: LocalDaemonResolution): void {
  if (resolution.readiness === "ready") return;
  if (resolution.readiness === "not-ready") throw new DaemonNotReadyError();
  throw new NoLocalAddressError();
}

// ---------------------------------------------------------------------------
// Unified readiness retry + logging policy
// ---------------------------------------------------------------------------

export interface ReadinessRetryOptions<T> {
  /** One connection attempt; resolves on success, rejects on failure. */
  attempt: (attemptIndex: number) => Promise<T>;
  /** Structured logger; defaults to console. */
  log?: { info: (line: string) => void; warn: (line: string) => void };
  /** Label used in the one-line retry / success logs. */
  label: string;
  /** Retry delays in ms (bounded). Defaults to [1s, 2s, 4s, 8s] capped 30s. */
  delaysMs?: readonly number[];
  /** Injectable timers/sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Returns true when the owner asked to stop; cancels further retries. */
  isCancelled?: () => boolean;
  /** Classifies whether a failure is transient (retry) or permanent (give up). */
  isTransient?: (error: unknown) => boolean;
}

const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Truncation marker appended when capping. G1-14 (capText parity, dispatch 93 R4-A-01): the marker is
 * counted WITHIN maxLen so the capped result is STRICTLY <= maxLen chars — the former slice-then-append
 * form produced maxLen+12. Mirrors archived-session-cleanup shared/sanitize.ts capText.
 */
const TRUNCATION_MARKER = "…[truncated]";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * S9 (dispatch 137-M): normalize private home-directory prefixes to `~` (dsh-orchestrator
 * server/log-sanitize.ts redactHomePath parity). The current user's home (os.homedir(), injectable
 * for deterministic tests) matches case-insensitively on Windows-style paths, `\`/`/` separators
 * interchangeable, and only as a FULL prefix (followed by a separator or end — a similar username
 * like Alice vs Alice2 is never partially matched). Other users' home segments are redacted too:
 * `X:\Users\<name>`, `/home/<name>`, `/Users/<name>`. Non-home text is untouched. Runs BEFORE the
 * long-secret-run rule and the length cap so a path fragment can never ride above the cap.
 */
function redactHomePaths(text: string, homeDir?: string): string {
  const home = (homeDir ?? homedir()).replace(/[\\/]+$/, "");
  let out = text;
  if (home) {
    const winStyle = /^[A-Za-z]:[\\/]/.test(home) || process.platform === "win32";
    const pattern = home.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
    out = out.replace(new RegExp(pattern + "(?=[\\\\/]|$)", winStyle ? "gi" : "g"), "~");
  }
  return out
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>|]+(?=[\\/]|$)/gi, "~")
    .replace(/\/home\/[^/\s"'<>|]+(?=\/|$)/g, "~")
    .replace(/\/Users\/[^/\s"'<>|]+(?=\/|$)/g, "~");
}

/**
 * Pure inline zero-dependency log sanitizer (dispatch 53): fold newlines, redact credential material
 * (Bearer tokens, URL `user:pass@` userinfo, `api_key`/`token`/`secret`/`password` key=value pairs —
 * including JSON quoted keys such as {"token":"…"} — and secret-like runs >= 32 chars), redact private
 * home-directory paths (S9), THEN cap to strictly <= maxLen characters (default 800) with the
 * truncation marker counted WITHIN the cap (G1-14, capText parity). Applied to both the final-failure
 * and retry logs so a raw unlimited `error.stack` is never printed verbatim. `homeDir` is injectable
 * for deterministic tests (defaults to os.homedir()).
 */
export function redactAndCapLog(value: unknown, maxLen = 800, homeDir?: string): string {
  let text = value instanceof Error ? (value.stack ?? value.message) : String(value);
  text = text.replace(/\r\n/g, "\n").replace(/[\r\n]+/g, " ");
  text = text.replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://<REDACTED>@");
  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>");
  // S9 sibling sweep (dispatch 137-M): the key side tolerates the JSON closing quote and the value
  // side accepts quoted strings (incl. escaped quotes / spaces), so {"token":"abc123short"} and
  // {'password':'shortpw'} are redacted with their JSON shape preserved; the bare key=value form
  // keeps the former token=<REDACTED> output. Unmatched quoted groups are undefined, which selects
  // the quote style (or none) for the replacement.
  text = text.replace(
    /\b(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|password|passwd)(["']?)\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+))/gi,
    (_match: string, key: string, keyQuote: string, sep: string, dq: string | undefined, sq: string | undefined, _bare: string | undefined) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
      return `${key}${keyQuote}${sep}${quote}<REDACTED>${quote}`;
    },
  );
  text = redactHomePaths(text, homeDir);
  text = text.replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}\b/g, "<REDACTED>");
  if (text.length <= maxLen) return text;
  const keep = Math.max(0, maxLen - TRUNCATION_MARKER.length);
  return `${text.slice(0, keep)}${TRUNCATION_MARKER}`;
}

/**
 * Unified readiness retry: each retry logs ONE short sanitized line; only the FINAL failure logs the
 * sanitized (redacted + length-capped) error; success logs ONE "connected" line. Permanent errors
 * (e.g. NoLocalAddressError) give up immediately without retrying.
 */
export async function connectWithReadinessRetry<T>(options: ReadinessRetryOptions<T>): Promise<T> {
  const log = options.log ?? { info: (l) => console.log(l), warn: (l) => console.warn(l) };
  const delays = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const isCancelled = options.isCancelled ?? (() => false);
  const isTransient = options.isTransient ?? ((e) => !(e instanceof NoLocalAddressError));
  let lastError: unknown;
  for (let attempt = 0; ; attempt += 1) {
    if (isCancelled()) throw lastError ?? new DaemonNotReadyError("cancelled");
    try {
      const result = await options.attempt(attempt);
      log.info(`[${options.label}] connected to local daemon`);
      return result;
    } catch (error) {
      lastError = error;
      if (isCancelled()) throw error;
      if (!isTransient(error) || attempt >= delays.length) {
        // Final failure: the ONLY place the full error is logged — redacted and length-capped.
        log.warn(`[${options.label}] local daemon connection failed after ${attempt + 1} attempt(s): ${redactAndCapLog(error)}`);
        throw error;
      }
      const delay = delays[attempt]!;
      log.warn(`[${options.label}] daemon not ready (attempt ${attempt + 1}/${delays.length + 1}), retrying in ${delay}ms: ${redactAndCapLog(error)}`);
      await sleep(delay);
    }
  }
}
