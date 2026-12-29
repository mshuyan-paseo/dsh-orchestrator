/**
 * Zero-dependency launcher for `dsh --profile acp` behind Paseo's `runAcpProvider({ command })`.
 *
 * ## ACP `session/load` ↔ `session/resume` bridge (design purpose & retirement condition)
 *
 * DSH ACP (0.2.2-rc.5, re-verified on 0.3.0-rc.2: `initialize` advertises `sessionCapabilities`
 * `{ close, list, resume }` and no `loadSession`) implements and advertises ONLY `sessionCapabilities.resume`
 * (wire method `session/resume`); it does not implement `session/load`. The Paseo SDK
 * (0.20.2, `acp-internal/connection.js`) only understands `agentCapabilities.loadSession`
 * and always sends `session/load` when reopening a persisted session. This launcher
 * therefore bridges the two dialects at the NDJSON byte level:
 *
 * - Client → DSH: a `session/load` request is rewritten to `session/resume` (every other
 *   field — `id`, `jsonrpc`, `params` — is preserved verbatim) ONLY while the peer has not
 *   advertised native `agentCapabilities.loadSession === true` in its `initialize` response
 *   (ACP schema: AgentCapabilities.loadSession, "Whether the agent supports session/load").
 *   A peer that natively supports `session/load` gets byte-for-byte passthrough, so a future
 *   dsh implementing native load is never broken by the bridge. All other lines pass
 *   through as raw bytes.
 * - DSH → Client: the response to a tracked `initialize` request gains
 *   `agentCapabilities.loadSession = true` when DSH advertised `sessionCapabilities.resume`
 *   (and only then), so the SDK negotiates `session.persistence` and enables `canReopen`.
 *   The same response updates the per-connection bridge state used above.
 * - Probe-only image alignment: a capability-probe launch (no `DSH_ORCH_PATCH_FILE`) with
 *   `DSH_ORCH_ALLOW_PROBE_IMAGE=1` additionally gets `promptCapabilities.image = true`
 *   injected, because the probe negotiates against the user's default model while real
 *   managed sessions run image-capable patched models. Real `--patch` session processes
 *   are NEVER image-tampered: DSH itself decides `promptCapabilities.image` from the
 *   patched model's input modalities.
 *
 * Failure honesty: the bridge only renames the method; a DSH resume rejection (cwd
 * mismatch, missing persistence header, subagent origin, ...) is forwarded untouched so
 * the host sees the real error. There is deliberately NO fallback to `session/new`.
 *
 * RETIREMENT CONDITION (both directions): remove this bridge once EITHER
 * (a) the Paseo SDK natively supports `session/resume` (i.e. `loadSession` negotiation
 * accepts `sessionCapabilities.resume` and the reopen path sends `session/resume`), OR
 * (b) dsh natively implements `session/load` and advertises `agentCapabilities.loadSession`
 * — the conditional rewrite already passes native load through, so (b) needs no code
 * change to keep working; the bridge retires once no supported dsh requires the rename.
 * Until then, keeping `runAcpProvider({ command })` (instead of the parameter-less
 * `AcpConnector`) is required: the connector signature would disable `session.launch_wrap`
 * and lose the per-session `input.config.env` carrying `DSH_ORCH_PATCH_FILE` /
 * `DSH_ORCH_PROXY_KEY` / the `ELECTRON_RUN_AS_NODE` strip flag.
 *
 * ## Ephemeral probe/session self-cleanup (Layer B)
 *
 * Connection-level capability probes / `catalog` launches run `initialize` + `session/new`
 * inside the base provider and never emit `session.opened` to the host, so only this launcher
 * can clean their header-only DSH residue. Cleanup is FAIL-SAFE: a flag enables it only when
 * its value is strictly `"1"`; missing, empty, `"0"`, or any other value means off.
 * `DSH_ORCH_EPHEMERAL_PROBE=1` is a CONNECTION-level default (set by `managed-provider.connect`
 * on `wrappedEnv`); every session-level launch explicitly overrides it to `"0"` in `openSetup`
 * (and sets `DSH_ORCH_EPHEMERAL_SESSION` to `"1"` only for a `persist: false` non-resume open,
 * `"0"` otherwise), because the SDK session-spawn env merge `{ ...launch.env, ...config.env }`
 * is override-only — a deleted session-env key cannot undo the connection-level value.
 * When enabled, the launcher tracks `session/new` request ids and captures the validated native
 * `sessionId` ONLY from those responses: ids surfacing via `session/load`/resume or any other
 * method are never deletion candidates, even under PROBE=1. After the dsh child exits it removes
 * `<dshHome>/sessions/<slug>/<id>` plus `session_projcache/sessions/<id>.{json,tmp}` (soft
 * 1500ms budget checked between operations — a single in-flight rm/unlink syscall cannot be
 * interrupted and retry sleeps may overshoot by up to 300ms; Windows transient-lock retries,
 * stderr warnings only, exit code untouched, `workspace.json` never read/written). Probe mode
 * never cleans when a real `session/prompt` was sent. Both flags are stripped from the child
 * env (the dsh grandchild sees neither `"0"` nor `"1"`); ordinary persistent launches keep the
 * zero-decode fast path with no extra parsing. Layer A (managed-provider +
 * dsh-ephemeral-cleanup.ts) covers ephemeral business sessions after confirmed close/failure.
 *
 * ## Windows `%` expansion defense
 *
 * `cmd.exe /d /s /c` expands `%VAR%` even inside double quotes. The primary path parses
 * a strict standard npm `cmd-shim` `.cmd`/`.bat` and spawns the real Node script directly
 * (`shell: false`), so `%`, `&`, `|`, quotes reach `process.argv` with zero shell
 * interpretation. Non-standard scripts fall back to `cmd.exe /d /v:off /s /c` with every
 * literal `%` replaced by `%__DSH_ORCH_PCT__%` (env `__DSH_ORCH_PCT__=%`), which cmd
 * restores exactly once inside double quotes without re-expansion.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { atomicWriteFileWithRetry } from "./atomic-fs.ts";
import { isSafeDshSessionId } from "./dsh-ephemeral-cleanup.ts";

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function isWindowsCommandScript(executablePath: string): boolean {
  const extension = extname(executablePath).toLowerCase();
  return process.platform === "win32" && (extension === ".cmd" || extension === ".bat");
}

export function shouldUseWindowsShell(command: string): boolean {
  if (isWindowsCommandScript(command)) return true;
  return process.platform === "win32" && !hasPathSeparator(command) && !extname(command);
}

/**
 * Quotes an argument for `cmd.exe /d /v:off /s /c "..."` without inserting `^` inside double quotes
 * (inside quotes, `cmd.exe` treats `^` literally and corrupts paths like `Program Files (x86)`).
 */
export function quoteWindowsCmdArg(value: string): string {
  if (process.platform !== "win32") return value;
  if (value.length === 0 || /[\s"&|<>()^,;!=%]/u.test(value)) {
    const escaped = value
      .replace(/(\\*)"/g, (_match, slashes) => `${slashes}${slashes}\\"`)
      .replace(/(\\+)$/u, (slashes) => `${slashes}${slashes}`);
    return `"${escaped}"`;
  }
  return value;
}

/**
 * Replaces every literal `%` with `%__DSH_ORCH_PCT__%` for the cmd.exe fallback path.
 * Requires `childEnv.__DSH_ORCH_PCT__ = "%"`; cmd.exe expands the placeholder exactly once
 * inside double quotes and does not re-expand the restored `%`.
 */
export function escapeCmdPercentArg(value: string): string {
  return value.replace(/%/g, "%__DSH_ORCH_PCT__%");
}

export interface NpmCmdShimResolution {
  /** Executable to spawn directly (local `node.exe` next to the shim, else `node` from PATH). */
  nodeCmd: string;
  /** Safe node flags parsed from the shim tail (e.g. `--no-warnings`); never shell metacharacters. */
  shimArgs: string[];
  /** Absolute path of the shim's target `.js`/`.mjs`/`.cjs` script inside the shim directory. */
  scriptPath: string;
}

// Matches ONLY the standard npm cmd-shim tail, either the full standard prefix
//   endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" [flags] "%dp0%\rel" %*
// or a line starting directly with "%_prog%" [flags] "%dp0%\rel" %*.
const NPM_SHIM_TAIL_RE =
  /^(?:endLocal\s+&\s+goto\s+#_undefined_#\s+2>NUL\s+\|\|\s+title\s+%COMSPEC%\s+&\s+)?"%_prog%"((?:\s+--[A-Za-z0-9][A-Za-z0-9-]*(?:=[A-Za-z0-9_./\\:-]+)?)*)\s+"%dp0%[\\/]([^"]+)"\s+%\*\s*$/i;

// Whole-file structure whitelist: EVERY non-empty line of an accepted shim must match one of
// these standard npm cmd-shim lines. Any extra custom SET / pre-command rejects the file so a
// custom script's side effects can never be silently skipped by the direct-spawn path.
const NPM_SHIM_LINE_WHITELIST: readonly RegExp[] = [
  /^@ECHO\s+off$/i,
  /^GOTO\s+start$/i,
  /^:find_dp0$/i,
  /^SET\s+dp0=%~dp0$/i,
  /^EXIT\s+\/b$/i,
  /^:start$/i,
  /^SETLOCAL$/i,
  /^CALL\s+:find_dp0$/i,
  /^IF\s+EXIST\s+"%dp0%\\node\.exe"\s*\($/i,
  /^SET\s+"_prog=%dp0%\\node\.exe"$/i,
  /^\)\s*ELSE\s*\($/i,
  /^SET\s+"_prog=node"$/i,
  /^SET\s+PATHEXT=%PATHEXT:;\.JS;=;%$/i,
  /^\)$/,
  NPM_SHIM_TAIL_RE,
];

/**
 * Parses a strict standard npm `cmd-shim` `.cmd`/`.bat` so the launcher can spawn the real
 * Node script with `shell: false`, 100% bypassing `cmd.exe` percent/metacharacter expansion.
 * The ENTIRE file must consist of whitelisted standard shim lines (no custom SET or
 * pre-commands); returns `null` otherwise and callers must use the hardened cmd.exe fallback.
 *
 * Executable choice follows the original `dsh.CMD` semantics: prefer `node.exe` next to the
 * shim; otherwise plain `node` resolved from PATH by `spawn(..., { shell: false })`.
 * `process.execPath` is deliberately NOT used: in an Electron host with
 * `ELECTRON_RUN_AS_NODE` stripped from the child env it would launch the Electron GUI.
 */
export function resolveNpmCmdShim(
  cmdPath: string,
  existsSyncFn: (path: string) => boolean = existsSync,
): NpmCmdShimResolution | null {
  const extension = extname(cmdPath).toLowerCase();
  if (extension !== ".cmd" && extension !== ".bat") return null;
  let text: string;
  try {
    text = readFileSync(cmdPath, "utf8");
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (!lines.some((line) => /^SET\s+dp0=%~dp0$/i.test(line))) return null;
  if (!lines.every((line) => NPM_SHIM_LINE_WHITELIST.some((pattern) => pattern.test(line)))) return null;
  const lastLine = lines.length > 0 ? lines[lines.length - 1]! : "";
  const match = lastLine.match(NPM_SHIM_TAIL_RE);
  if (!match) return null;
  const shimArgs = match[1] ? match[1].trim().split(/\s+/).filter(Boolean) : [];
  const relScript = match[2]!;
  if (relScript.split(/[\\/]/).some((segment) => segment === "..")) return null;
  const scriptExt = extname(relScript).toLowerCase();
  if (scriptExt !== ".js" && scriptExt !== ".mjs" && scriptExt !== ".cjs") return null;
  const dp0 = dirname(cmdPath);
  const scriptPath = join(dp0, relScript);
  const resolvedScript = resolve(scriptPath);
  const resolvedDp0 = resolve(dp0);
  const normalizeCase = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
  const dp0Prefix = resolvedDp0.endsWith(sep) ? resolvedDp0 : resolvedDp0 + sep;
  if (!normalizeCase(resolvedScript).startsWith(normalizeCase(dp0Prefix))) return null;
  if (!existsSyncFn(scriptPath)) return null;
  const localNode = join(dp0, "node.exe");
  const nodeCmd = existsSyncFn(localNode) ? localNode : "node";
  return { nodeCmd, shimArgs, scriptPath };
}

/**
 * Resolves a bare Windows command (no path separator, e.g. `dsh` or `dsh.cmd`) to the first
 * existing file in strict `PATH` directory order × `PATHEXT` extension order — the same order
 * `cmd.exe` would use. A `.cmd`/`.bat` hit can then be handed to `resolveNpmCmdShim` for the
 * cmd.exe-bypassing direct spawn; an `.exe`/`.com` hit must NEVER be skipped in favor of a
 * later `.cmd`. Returns null when nothing matches (caller keeps the cmd.exe fallback).
 */
export function resolveCommandOnWindowsPath(
  command: string,
  envPath: string | undefined,
  envPathExt: string | undefined,
  existsSyncFn?: (path: string) => boolean,
): string | null {
  if (!command || hasPathSeparator(command)) return null;
  // Windows PATH entries may be quoted (e.g. "C:\Program Files\nodejs"); strip the quotes.
  const dirs = (envPath ?? "")
    .split(";")
    .map((dir) => dir.trim().replace(/^"+|"+$/g, "").trim())
    .filter((dir) => dir.length > 0);
  const exts = (envPathExt ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0);
  // Default checker: only real FILES count — a directory named `dsh.cmd` is not an executable.
  // A custom existsSyncFn keeps its legacy contract (callers own the existence semantics).
  const isFileCandidate = (candidate: string): boolean => {
    if (existsSyncFn) return existsSyncFn(candidate);
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const commandHasExt = extname(command) !== "";
  for (const dir of dirs) {
    if (commandHasExt) {
      const candidate = join(dir, command);
      if (isFileCandidate(candidate)) return candidate;
      continue;
    }
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      if (isFileCandidate(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Case-insensitive env lookup for Windows-style variable names (`PaTh`, `PathExt`, ...).
 * Returns the first non-empty string value whose key lowercases to `lowerKey`.
 */
export function getEnvCaseInsensitive(env: Record<string, string | undefined>, lowerKey: string): string | undefined {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lowerKey && typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Type-keyed JSON-RPC id identity (`string:1` never collides with `number:1`). */
export function initializeIdKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Per-connection bridge state learned from the peer's `initialize` response.
 * `nativeLoadSupported` mirrors the ACP `agentCapabilities.loadSession` boolean
 * (schema.json AgentCapabilities.loadSession: "Whether the agent supports session/load").
 * When the peer natively supports `session/load`, the bridge passes it through untouched;
 * otherwise it renames it to the dsh extension `session/resume`.
 */
export interface DshBridgeState {
  nativeLoadSupported: boolean;
}

export function createDshBridgeState(): DshBridgeState {
  return { nativeLoadSupported: false };
}

/**
 * Client → DSH line rewrite. Returns the replacement line text (without `\n`), or `null`
 * when the original bytes must pass through untouched. Only lines that may contain
 * `"initialize"` or `"session/load"` are JSON-parsed; parse failures pass through.
 * `session/load` is rewritten to `session/resume` ONLY while the peer has not advertised
 * native `loadSession` support (see DshBridgeState); a native-load peer gets passthrough.
 */
export function rewriteClientLineForDsh(text: string, pendingInitializeIds: Set<string>, bridgeState?: DshBridgeState): string | null {
  if (!text.includes("initialize") && !text.includes("session/load")) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(msg) || msg.id === undefined) return null;
  if (msg.method === "initialize") {
    pendingInitializeIds.add(initializeIdKey(msg.id));
    return null;
  }
  if (msg.method === "session/load") {
    if (bridgeState?.nativeLoadSupported === true) return null;
    return JSON.stringify({ ...msg, method: "session/resume" });
  }
  return null;
}

/**
 * DSH → Client line rewrite. Consumes a tracked initialize id and aligns capabilities:
 * `loadSession = true` when `sessionCapabilities.resume` is advertised; probe-only
 * `promptCapabilities.image = true` when allowed. When `options.bridgeState` is given,
 * records whether the peer NATIVELY advertises `agentCapabilities.loadSession === true`
 * so the client→DSH path can pass native `session/load` through. Returns replacement
 * text or `null` for raw byte passthrough (only actually-changed messages are re-serialized).
 */
export function rewriteDshLineForClient(
  text: string,
  pendingInitializeIds: Set<string>,
  options: { probeLaunch: boolean; allowProbeImage: boolean; bridgeState?: DshBridgeState },
): string | null {
  if (pendingInitializeIds.size === 0) return null;
  if (!text.includes('"id"')) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(msg) || msg.id === undefined) return null;
  const key = initializeIdKey(msg.id);
  if (!pendingInitializeIds.has(key)) return null;
  pendingInitializeIds.delete(key);
  if (!isPlainObject(msg.result)) return null;
  const caps = msg.result.agentCapabilities;
  if (!isPlainObject(caps)) return null;
  if (options.bridgeState) {
    options.bridgeState.nativeLoadSupported = caps.loadSession === true;
  }
  let changed = false;
  const sessionCaps = caps.sessionCapabilities;
  const resume = isPlainObject(sessionCaps) ? sessionCaps.resume : undefined;
  if (resume && caps.loadSession !== true) {
    caps.loadSession = true;
    changed = true;
  }
  if (options.probeLaunch && options.allowProbeImage) {
    const existing = isPlainObject(caps.promptCapabilities) ? caps.promptCapabilities : {};
    if (existing.image !== true) {
      caps.promptCapabilities = { ...existing, image: true };
      changed = true;
    }
  }
  return changed ? JSON.stringify(msg) : null;
}

/**
 * Ephemeral session tracking (Layer B). Capability probes / `catalog` launches run
 * `initialize` + `session/new` inside the base provider and never emit `session.opened`
 * to the host, so only the launcher process itself can clean their header-only residue.
 * When `DSH_ORCH_EPHEMERAL_PROBE=1` or `DSH_ORCH_EPHEMERAL_SESSION=1` is set, the launcher
 * tracks `session/new` request ids (type-keyed like initialize ids), captures the native
 * `sessionId` from the matching responses (validated against DSH_SESSION_ID_SHAPE), and
 * remembers whether any real `session/prompt` was sent. Ordinary persistent launches keep
 * the zero-decode fast path: these helpers are never fed and nothing extra is parsed.
 * The pure helpers below mirror the LAUNCHER_BODY implementations 1:1.
 */
export interface EphemeralSessionTrackingState {
  pendingNewSessionIds: Set<string>;
  capturedEphemeralSessionIds: Set<string>;
  sawPrompt: boolean;
}

export function createEphemeralSessionTrackingState(): EphemeralSessionTrackingState {
  return {
    pendingNewSessionIds: new Set<string>(),
    capturedEphemeralSessionIds: new Set<string>(),
    sawPrompt: false,
  };
}

/** Client → DSH: track session/new request ids and any session/prompt (never rewrites). */
export function trackEphemeralClientLine(text: string, state: EphemeralSessionTrackingState): void {
  if (!text.includes("session/new") && !text.includes("session/prompt")) return;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!isPlainObject(msg)) return;
  if (msg.method === "session/new" && msg.id !== undefined) {
    state.pendingNewSessionIds.add(initializeIdKey(msg.id));
  }
  if (msg.method === "session/prompt") {
    state.sawPrompt = true;
  }
}

/** DSH → Client: capture the validated native sessionId of a tracked session/new response. */
export function trackEphemeralDshLine(text: string, state: EphemeralSessionTrackingState): void {
  if (state.pendingNewSessionIds.size === 0) return;
  if (!text.includes('"id"')) return;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!isPlainObject(msg) || msg.id === undefined) return;
  const key = initializeIdKey(msg.id);
  if (!state.pendingNewSessionIds.has(key)) return;
  state.pendingNewSessionIds.delete(key);
  const sessionId = isPlainObject(msg.result) ? msg.result.sessionId : undefined;
  if (typeof sessionId === "string" && isSafeDshSessionId(sessionId)) {
    state.capturedEphemeralSessionIds.add(sessionId);
  }
}

export interface NdJsonLineSplitter {
  /** Returns complete line payloads (bytes before each `0x0a`, optional trailing `\r` kept). */
  push(chunk: Buffer): Buffer[];
  /** Returns residual bytes not terminated by `\n` (or null when empty). */
  flush(): Buffer | null;
}

/**
 * Byte-level NDJSON splitter: scans for `0x0a` only, so multi-byte UTF-8 sequences split
 * across chunk boundaries are never corrupted (0x0a cannot occur inside a UTF-8 sequence).
 */
export function createNdJsonLineSplitter(): NdJsonLineSplitter {
  let pending: Buffer = Buffer.alloc(0);
  return {
    push(chunk: Buffer): Buffer[] {
      const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      const lines: Buffer[] = [];
      let start = 0;
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 0x0a) {
          lines.push(buf.subarray(start, i));
          start = i + 1;
        }
      }
      pending = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
      return lines;
    },
    flush(): Buffer | null {
      const rest = pending;
      pending = Buffer.alloc(0);
      return rest.length > 0 ? rest : null;
    },
  };
}

export interface LinePipe {
  /** Resolves once the source ended and every transformed chunk was handed to the destination. */
  readonly done: Promise<void>;
}

/**
 * True-backpressure line forwarder. When `dst.write` returns false the upstream Readable is
 * genuinely `pause()`d (no unbounded promise-chain buffering) and only `resume()`d after
 * `drain`/`error`/`close` AND the queued backlog was fully pumped without fresh backpressure;
 * the in-memory queue never holds more than the current chunk's lines. `lineToChunk` maps each
 * complete line (bytes without `\n`, optional `\r` kept) to the exact output chunk; `restToChunk`
 * maps unterminated end-of-stream residue (defaults to raw passthrough). A `pumping` reentrancy
 * guard keeps resume/data/drain interleavings safe.
 */
export function createLinePipe(
  src: Readable,
  dst: Writable,
  splitter: NdJsonLineSplitter,
  lineToChunk: (line: Buffer) => Buffer,
  restToChunk?: (rest: Buffer) => Buffer,
): LinePipe {
  const queue: Buffer[] = [];
  let srcEnded = false;
  let restQueued = false;
  let pumping = false;
  let waitingDrain = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const maybeFinish = (): void => {
    if (srcEnded && restQueued && queue.length === 0 && !waitingDrain) resolveDone();
  };

  const pump = (): void => {
    if (pumping || waitingDrain) return;
    pumping = true;
    try {
      while (queue.length > 0) {
        const chunk = queue.shift()!;
        let ok = true;
        if (!dst.destroyed && !dst.writableEnded) {
          try {
            ok = dst.write(chunk);
          } catch {
            ok = true; // EPIPE / destroyed: drop and keep draining
          }
        }
        if (!ok) {
          waitingDrain = true;
          src.pause();
          const settle = (): void => {
            dst.removeListener("drain", settle);
            dst.removeListener("error", settle);
            dst.removeListener("close", settle);
            waitingDrain = false;
            // Drain the queued backlog FIRST; only resume the source when the whole queue was
            // written without fresh backpressure (a re-full dst must keep src paused).
            pump();
            if (!waitingDrain && !srcEnded) src.resume();
          };
          dst.once("drain", settle);
          dst.once("error", settle);
          dst.once("close", settle);
          return;
        }
      }
      maybeFinish();
    } finally {
      pumping = false;
    }
  };

  const handleEnd = (): void => {
    if (srcEnded) return;
    srcEnded = true;
    if (!restQueued) {
      restQueued = true;
      const rest = splitter.flush();
      if (rest) queue.push(restToChunk ? restToChunk(rest) : rest);
    }
    pump();
  };

  src.on("data", (chunk: Buffer) => {
    for (const line of splitter.push(chunk)) queue.push(lineToChunk(line));
    pump();
  });
  src.on("end", handleEnd);
  src.on("close", handleEnd);
  return { done };
}

/**
 * The generated `dsh-launcher.mjs` body. Kept as one String.raw template (no backticks or
 * `${` inside) so regex backslashes survive verbatim; LAUNCHER_LINES is the line view used
 * to assemble DSH_LAUNCHER_SOURCE. The pure helpers above mirror this body 1:1 and are
 * unit-tested directly; the body itself is exercised end-to-end by launcher tests.
 */
const LAUNCHER_BODY = String.raw`// dsh-launcher: zero-dependency launcher for dsh --profile acp behind Paseo runAcpProvider.
// ACP session/load <-> session/resume bridge: DSH ACP only implements session/resume while
// the Paseo SDK (0.20.2) only sends session/load and only understands loadSession. This
// launcher renames session/load requests to session/resume and injects loadSession=true
// into tracked initialize responses that advertise sessionCapabilities.resume. Probe-only
// launches (no DSH_ORCH_PATCH_FILE) with DSH_ORCH_ALLOW_PROBE_IMAGE=1 also get
// promptCapabilities.image=true; real --patch sessions are never image-tampered. Resume
// errors pass through untouched (no silent session/new fallback). RETIREMENT: remove this
// bridge once the Paseo SDK natively supports session/resume.
// Ephemeral self-cleanup (Layer B): a flag enables cleanup only when strictly "1" (missing,
// empty, "0", or any other value = off). DSH_ORCH_EPHEMERAL_PROBE=1 is a connection-level
// default (probe/catalog); every session-level launch explicitly overrides PROBE="0" and sets
// DSH_ORCH_EPHEMERAL_SESSION="1" only for a persist:false throwaway open ("0" otherwise),
// because the SDK session env merge {...launch.env, ...config.env} is override-only. Tracking
// captures native ids ONLY from this process's session/new responses (never session/load or
// resume ids); post-exit removal targets the captured transcript dir + session_projcache files
// (probe mode never cleans after a real session/prompt; soft budget 1500ms checked between
// operations; warnings only; exit code untouched; workspace.json never touched; both flags
// stripped from the child env). Ordinary persistent launches keep the zero-decode fast path.
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { unlinkSync } from "node:fs";
import { lstat, readdir, rm, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";

// 派单 100-C DSH-2（新门禁 G1-12 检出的 6 处真实未脱敏 process.stderr.write 根治）：
// 自包含零三方依赖日志脱敏漏斗——先脱敏（邮箱/Bearer/URL 凭据/密钥键值/≥32 位长秘密串）
// 再限长 200，防截断边界泄漏部分令牌；契约对齐 server/log-sanitize.ts sanitizeLogText 并补邮箱覆盖。
// 全部错误回调诊断（含 targetCmd/victim 等拼接段）整段经此漏斗；固定文案出口保持原样。
function sanitizeLogText(text, cap = 200) {
  const clean = String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, "$1?[REDACTED]")
    .replace(/\b(api[_-]?key|access[_-]?key|token|secret|password|authorization)\s*[=:]\s*(?!\[REDACTED\]|Bearer\b)\S+/gi, "$1=[REDACTED]")
    .replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > cap ? clean.slice(0, cap) + "…" : clean;
}

// 派单 134-C DSH-02 / 140-A 补充：主目录类绝对路径整段归一为 ~（与 server/log-sanitize.ts
// redactHomePath 同构，零依赖自包含）。引号内整段遮罩；无引号跨空格延伸（后续段含分隔符/
// 扩展名/中文才继续，遇普通词/分隔符/URL 协议头/行尾停止）；全角标点硬边界；宁多遮不漏。
// 仅作用于 targetCmd/victim/target 等路径诊断拼接段（含 err.message 内的路径），绝不并入
// 全局 sanitizeLogText——Windows 下 tmpdir 位于 homedir 内部，全局改写会误伤既有临时目录断言。
function redactHomePath(text) {
  const home = homedir().replace(/[\\/]+$/, "");
  const start = /file:\/\/[^\s'"<>|，。；：！？、]+|\\\\[^\s'"<>|，。；：！？、]+|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'"<>|，。；：！？、]*|(?<![\/:\w])\/[A-Za-z0-9._~\-一-鿿]+(?:\/[^\s'"<>|，。；：！？、]*)+/g;
  const quoted = /(['"])(file:\/\/[^'"]*|\\\\[^'"]*|[A-Za-z]:[\\/][^'"]*|\/[^'"]*)\1/g;
  const seg = /^[^\s,;:!?()[\]{}"'<>|，。；：！？、（）【】《》]+/;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i;
  const cont = (s) => !scheme.test(s) && (/[\\/]/.test(s) || /\.[A-Za-z0-9]{1,10}/.test(s) || /[一-鿿]/.test(s));
  const isHome = (span) => {
    const h = home.replace(/\//g, "\\");
    const n = String(span).replace(/\//g, "\\");
    if (h) {
      const win = /^[A-Za-z]:\\/.test(h) || process.platform === "win32";
      const a = win ? n.toLowerCase() : n;
      const b = win ? h.toLowerCase() : h;
      if (a === b || a.startsWith(b + "\\")) return true;
    }
    return /[\\/]Users[\\/]/i.test(span) || /\/home\//.test(span) || /\/Users\//.test(span);
  };
  let out = String(text).replace(quoted, (m, q, content) => (isHome(content) ? q + "~" + q : m));
  let result = "";
  let last = 0;
  let m;
  while ((m = start.exec(out)) !== null) {
    const s = m.index;
    let end = s + m[0].length;
    for (;;) {
      const rest = out.slice(end);
      const sp = /^ +/.exec(rest);
      if (!sp) break;
      const sg = seg.exec(rest.slice(sp[0].length));
      if (!sg || !cont(sg[0])) break;
      end += sp[0].length + sg[0].length;
    }
    const span = out.slice(s, end);
    if (!isHome(span)) { start.lastIndex = end; continue; }
    result += out.slice(last, s) + "~";
    last = end;
    start.lastIndex = end;
  }
  return result + out.slice(last);
}

// R219 D-A7 (zero-dependency self-contained): Windows zh-CN taskkill.exe writes GBK/CP936 bytes
// to a redirected pipe. ExecFile with the default UTF-8 string encoding turns them into U+FFFD
// mojibake, so our own taskkill call captures raw bytes (encoding: "buffer") and decodes strict
// UTF-8 first with a GBK fallback. Benign already-exited failures are suppressed ONLY when the
// target PID is objectively gone (process.kill(pid, 0) -> ESRCH) and the exit code/negative
// signals allow it; live targets, EPERM/permission denial, timeouts and invalid options still
// report a readable, redacted failure.
function decodeTaskkillOutput(data) {
  if (typeof data === "string") return data;
  if (!data || typeof data.length !== "number") return "";
  var bytes = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (bytes.length === 0) return "";
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (e) {}
  try { return new TextDecoder("gbk").decode(bytes); } catch (e) {}
  try { return new TextDecoder("gb18030").decode(bytes); } catch (e) {}
  return new TextDecoder("utf-8").decode(bytes);
}

function isTaskkillProcessGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === "ESRCH");
  }
}

function normalizeTaskkillFailureText(text) {
  var input = String(text == null ? "" : text);
  var lines = input.split(/\r?\n/);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (line.indexOf("\uFFFD") === -1) { out.push(line); continue; }
    var cut = line.indexOf("\uFFFD");
    var before = line.slice(0, cut).replace(/[^\x20-\x7e]+/g, " ").trim();
    var marker = "[taskkill 输出为非 UTF-8 控制台编码，无法逐字解码]";
    out.push(before && before.length <= 80 ? before + " " + marker : marker);
  }
  var normalized = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.indexOf("\uFFFD") !== -1) normalized = normalized.replace(/\uFFFD+/g, "[taskkill 输出无法按 UTF-8 解码]");
  return normalized;
}

function isBenignTaskkillFailure(err, decodedText, pid) {
  if (!err) return false;
  var rawCode = err.code === undefined || err.code === null ? "" : String(err.code).trim().toUpperCase();
  if (rawCode !== "128" && rawCode !== "255" && rawCode !== "ESRCH") return false;
  var combined = String(err.message || "") + "\n" + String(decodedText || "");
  var denial = /\b(?:access\s+(?:is\s+)?denied|access_denied|error_access_denied|eperm|eacces)\b|permission\s+denied|operation\s+not\s+permitted|acc[eè]s\s+(?:est\s+)?refus[eé]|zugriff\s+(?:wurde\s+)?verweigert|拒绝访问|访问被拒绝|权限不足|没有权限|拒絕訪問|權限不足|沒有權限/i;
  var timeoutKill = /\b(?:etimedout|timed?\s*out|timeout|killed|sigterm|sigkill|aborted|abort)\b|超时|超時/i;
  var invalidOption = /\binvalid\s+(?:argument|option)|unknown\s+option|not\s+recognized|无效参数|无效选项/i;
  var stillAlive = /\b(?:still\s+(?:running|alive|active|exists?|present)|remains?\s+(?:running|alive|active)|did\s+not\s+(?:terminate|exit)|has\s+not\s+(?:terminated|exited)|failed\s+to\s+(?:terminate|kill)|could\s+not\s+(?:terminate|kill)|unable\s+to\s+(?:terminate|kill)|not\s+terminated)\b|仍在运行|仍然存活|仍存活|未(?:能)?终止|没有终止/i;
  if (denial.test(combined) || timeoutKill.test(combined) || invalidOption.test(combined) || stillAlive.test(combined)) return false;
  if (/\bcould\s+not\s+be\s+terminated\b|\bwas\s+not\s+terminated\b/i.test(combined) && !/\bthere\s+is\s+no\s+running\s+instance\s+of\s+the\s+task\.?/i.test(combined)) return false;
  // Objective ESRCH proof is mandatory: a live target, EPERM/EACCES or an inconclusive probe
  // never suppresses the failure even when taskkill returned exit code 128/255.
  return isTaskkillProcessGone(pid);
}

function hasPathSeparator(value) {
  return value.includes("/") || value.includes("\\");
}

function isWindowsCommandScript(executablePath) {
  const extension = extname(executablePath).toLowerCase();
  return process.platform === "win32" && (extension === ".cmd" || extension === ".bat");
}

function shouldUseWindowsShell(command) {
  if (isWindowsCommandScript(command)) return true;
  return process.platform === "win32" && !hasPathSeparator(command) && !extname(command);
}

function quoteWindowsCmdArg(value) {
  if (process.platform !== "win32") return value;
  if (value.length === 0 || /[\s"&|<>()^,;!=%]/u.test(value)) {
    const escaped = value
      .replace(/(\\*)"/g, (_match, slashes) => slashes + slashes + '\\"')
      .replace(/(\\+)$/u, (slashes) => slashes + slashes);
    return '"' + escaped + '"';
  }
  return value;
}

function escapeCmdPercentArg(value) {
  return value.replace(/%/g, "%__DSH_ORCH_PCT__%");
}

const NPM_SHIM_TAIL_RE = /^(?:endLocal\s+&\s+goto\s+#_undefined_#\s+2>NUL\s+\|\|\s+title\s+%COMSPEC%\s+&\s+)?"%_prog%"((?:\s+--[A-Za-z0-9][A-Za-z0-9-]*(?:=[A-Za-z0-9_./\\:-]+)?)*)\s+"%dp0%[\\/]([^"]+)"\s+%\*\s*$/i;

const NPM_SHIM_LINE_WHITELIST = [
  /^@ECHO\s+off$/i,
  /^GOTO\s+start$/i,
  /^:find_dp0$/i,
  /^SET\s+dp0=%~dp0$/i,
  /^EXIT\s+\/b$/i,
  /^:start$/i,
  /^SETLOCAL$/i,
  /^CALL\s+:find_dp0$/i,
  /^IF\s+EXIST\s+"%dp0%\\node\.exe"\s*\($/i,
  /^SET\s+"_prog=%dp0%\\node\.exe"$/i,
  /^\)\s*ELSE\s*\($/i,
  /^SET\s+"_prog=node"$/i,
  /^SET\s+PATHEXT=%PATHEXT:;\.JS;=;%$/i,
  /^\)$/,
  NPM_SHIM_TAIL_RE,
];

function resolveNpmCmdShim(cmdPath, existsSyncFn) {
  const existsFn = existsSyncFn || existsSync;
  const extension = extname(cmdPath).toLowerCase();
  if (extension !== ".cmd" && extension !== ".bat") return null;
  let text;
  try {
    text = readFileSync(cmdPath, "utf8");
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (!lines.some((line) => /^SET\s+dp0=%~dp0$/i.test(line))) return null;
  if (!lines.every((line) => NPM_SHIM_LINE_WHITELIST.some((pattern) => pattern.test(line)))) return null;
  const lastLine = lines.length > 0 ? lines[lines.length - 1] : "";
  const match = lastLine.match(NPM_SHIM_TAIL_RE);
  if (!match) return null;
  const shimArgs = match[1] ? match[1].trim().split(/\s+/).filter(Boolean) : [];
  const relScript = match[2];
  if (relScript.split(/[\\/]/).some((segment) => segment === "..")) return null;
  const scriptExt = extname(relScript).toLowerCase();
  if (scriptExt !== ".js" && scriptExt !== ".mjs" && scriptExt !== ".cjs") return null;
  const dp0 = dirname(cmdPath);
  const scriptPath = join(dp0, relScript);
  const resolvedScript = resolve(scriptPath);
  const resolvedDp0 = resolve(dp0);
  const normalizeCase = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const dp0Prefix = resolvedDp0.endsWith(sep) ? resolvedDp0 : resolvedDp0 + sep;
  if (!normalizeCase(resolvedScript).startsWith(normalizeCase(dp0Prefix))) return null;
  if (!existsFn(scriptPath)) return null;
  const localNode = join(dp0, "node.exe");
  const nodeCmd = existsFn(localNode) ? localNode : "node";
  return { nodeCmd: nodeCmd, shimArgs: shimArgs, scriptPath: scriptPath };
}

function resolveCommandOnWindowsPath(command, envPath, envPathExt, existsSyncFn) {
  if (!command || hasPathSeparator(command)) return null;
  // Windows PATH entries may be quoted (e.g. "C:\Program Files\nodejs"); strip the quotes.
  const dirs = (envPath || "").split(";").map((dir) => dir.trim().replace(/^"+|"+$/g, "").trim()).filter((dir) => dir.length > 0);
  const exts = (envPathExt || ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => ext.trim()).filter((ext) => ext.length > 0);
  // Default checker: only real FILES count — a directory named dsh.cmd is not an executable.
  // A custom existsSyncFn keeps its legacy contract (callers own the existence semantics).
  const isFileCandidate = (candidate) => {
    if (existsSyncFn) return existsSyncFn(candidate);
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const commandHasExt = extname(command) !== "";
  for (const dir of dirs) {
    if (commandHasExt) {
      const candidate = join(dir, command);
      if (isFileCandidate(candidate)) return candidate;
      continue;
    }
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      if (isFileCandidate(candidate)) return candidate;
    }
  }
  return null;
}

function getEnvCaseInsensitive(env, lowerKey) {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lowerKey && typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function initializeIdKey(id) {
  return typeof id + ":" + String(id);
}

// Ephemeral session tracking (Layer B) — 1:1 mirror of the exported TS helpers above.
// DSH_SESSION_ID_SHAPE must stay identical to server/dsh-ephemeral-cleanup.ts (mirror-guard test).
const DSH_SESSION_ID_SHAPE = /^(?:(?:[a-z][a-z0-9-]*-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|(?:orchestrator|worker)-[0-9a-fA-F]{32})$/;

function isSafeDshSessionId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && DSH_SESSION_ID_SHAPE.test(id);
}

function createEphemeralSessionTrackingState() {
  return { pendingNewSessionIds: new Set(), capturedEphemeralSessionIds: new Set(), sawPrompt: false };
}

function trackEphemeralClientLine(text, state) {
  if (!text.includes("session/new") && !text.includes("session/prompt")) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!isPlainObject(msg)) return;
  if (msg.method === "session/new" && msg.id !== undefined) {
    state.pendingNewSessionIds.add(initializeIdKey(msg.id));
  }
  if (msg.method === "session/prompt") {
    state.sawPrompt = true;
  }
}

function trackEphemeralDshLine(text, state) {
  if (state.pendingNewSessionIds.size === 0) return;
  if (!text.includes('"id"')) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!isPlainObject(msg) || msg.id === undefined) return;
  const key = initializeIdKey(msg.id);
  if (!state.pendingNewSessionIds.has(key)) return;
  state.pendingNewSessionIds.delete(key);
  const sessionId = isPlainObject(msg.result) ? msg.result.sessionId : undefined;
  if (typeof sessionId === "string" && isSafeDshSessionId(sessionId)) {
    state.capturedEphemeralSessionIds.add(sessionId);
  }
}

function rewriteClientLineForDsh(text, pendingInitializeIds, bridgeState) {
  if (!text.includes("initialize") && !text.includes("session/load")) return null;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(msg) || msg.id === undefined) return null;
  if (msg.method === "initialize") {
    pendingInitializeIds.add(initializeIdKey(msg.id));
    return null;
  }
  if (msg.method === "session/load") {
    if (bridgeState && bridgeState.nativeLoadSupported === true) return null;
    return JSON.stringify({ ...msg, method: "session/resume" });
  }
  return null;
}

function rewriteDshLineForClient(text, pendingInitializeIds, probeLaunch, allowProbeImage, bridgeState) {
  if (pendingInitializeIds.size === 0) return null;
  if (!text.includes('"id"')) return null;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(msg) || msg.id === undefined) return null;
  const key = initializeIdKey(msg.id);
  if (!pendingInitializeIds.has(key)) return null;
  pendingInitializeIds.delete(key);
  if (!isPlainObject(msg.result)) return null;
  const caps = msg.result.agentCapabilities;
  if (!isPlainObject(caps)) return null;
  if (bridgeState) bridgeState.nativeLoadSupported = caps.loadSession === true;
  let changed = false;
  const sessionCaps = caps.sessionCapabilities;
  const resume = isPlainObject(sessionCaps) ? sessionCaps.resume : undefined;
  if (resume && caps.loadSession !== true) {
    caps.loadSession = true;
    changed = true;
  }
  if (probeLaunch && allowProbeImage) {
    const existing = isPlainObject(caps.promptCapabilities) ? caps.promptCapabilities : {};
    if (existing.image !== true) {
      caps.promptCapabilities = { ...existing, image: true };
      changed = true;
    }
  }
  return changed ? JSON.stringify(msg) : null;
}

function createNdJsonLineSplitter() {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      const lines = [];
      let start = 0;
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 0x0a) {
          lines.push(buf.subarray(start, i));
          start = i + 1;
        }
      }
      pending = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
      return lines;
    },
    flush() {
      const rest = pending;
      pending = Buffer.alloc(0);
      return rest.length > 0 ? rest : null;
    },
  };
}

function createLinePipe(src, dst, splitter, lineToChunk, restToChunk) {
  const queue = [];
  let srcEnded = false;
  let restQueued = false;
  let pumping = false;
  let waitingDrain = false;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const maybeFinish = () => {
    if (srcEnded && restQueued && queue.length === 0 && !waitingDrain) resolveDone();
  };

  const pump = () => {
    if (pumping || waitingDrain) return;
    pumping = true;
    try {
      while (queue.length > 0) {
        const chunk = queue.shift();
        let ok = true;
        if (!dst.destroyed && !dst.writableEnded) {
          try {
            ok = dst.write(chunk);
          } catch {
            ok = true;
          }
        }
        if (!ok) {
          waitingDrain = true;
          src.pause();
          const settle = () => {
            dst.removeListener("drain", settle);
            dst.removeListener("error", settle);
            dst.removeListener("close", settle);
            waitingDrain = false;
            // Drain the queued backlog FIRST; only resume the source when the whole queue was
            // written without fresh backpressure (a re-full dst must keep src paused).
            pump();
            if (!waitingDrain && !srcEnded) src.resume();
          };
          dst.once("drain", settle);
          dst.once("error", settle);
          dst.once("close", settle);
          return;
        }
      }
      maybeFinish();
    } finally {
      pumping = false;
    }
  };

  const handleEnd = () => {
    if (srcEnded) return;
    srcEnded = true;
    if (!restQueued) {
      restQueued = true;
      const rest = splitter.flush();
      if (rest) queue.push(restToChunk ? restToChunk(rest) : rest);
    }
    pump();
  };

  src.on("data", (chunk) => {
    for (const line of splitter.push(chunk)) queue.push(lineToChunk(line));
    pump();
  });
  src.on("end", handleEnd);
  src.on("close", handleEnd);
  return { done: done };
}

const [, , targetCmd, ...baseArgs] = process.argv;

if (!targetCmd) {
  process.stderr.write("dsh-launcher: missing target executable argument\n");
  process.exit(2);
}

const patchFile = process.env.DSH_ORCH_PATCH_FILE?.trim();
const stripElectronEnv = process.env.DSH_ORCH_STRIP_ELECTRON_ENV === "1";
const allowProbeImage = process.env.DSH_ORCH_ALLOW_PROBE_IMAGE === "1";
// R96 startup timing side-channel: managed-provider assigns a per-launch file; the launcher writes
// only numeric PIDs/timings when the first DSH protocol bytes arrive. Empty means disabled.
const startupTraceFile = process.env.DSH_ORCH_STARTUP_TRACE_FILE?.trim() ?? "";
// R96 hardening (R2): a first packet that arrives late (after an earlier plugin-side unlink) must
// still not leave a permanent orphan. The launcher removes its own trace on every normal/error
// process exit; the plugin's retained generation/connection sets retry idempotently as well.
const removeStartupTraceOnExit = () => {
  if (startupTraceFile === "") return;
  try {
    unlinkSync(startupTraceFile);
  } catch {
    // Missing/already removed/locked: best-effort observability cleanup only.
  }
};
process.on("exit", removeStartupTraceOnExit);
const probeLaunch = !patchFile;
// Layer B: connection-level probe launches (DSH_ORCH_EPHEMERAL_PROBE="1") and ephemeral
// business sessions (DSH_ORCH_EPHEMERAL_SESSION="1") self-clean their header-only native session
// residue on exit. Strict "1" only: session-level launches carry explicit "0" values written
// by openSetup (the SDK env merge is override-only), so they keep the zero-decode fast path.
const ephemeralProbe = process.env.DSH_ORCH_EPHEMERAL_PROBE === "1";
const ephemeralSession = process.env.DSH_ORCH_EPHEMERAL_SESSION === "1";
const cleanupOnExit = ephemeralProbe || ephemeralSession;
// Windows env is case-insensitive: a mixed-case variant (Dsh_Orch_Patch_File) is the SAME
// variable to the child, so strip every casing on win32; POSIX keys are case-sensitive.
const deleteEnvKey = (env, name) => {
  if (process.platform !== "win32") {
    delete env[name];
    return;
  }
  const lower = name.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) delete env[k];
  }
};
const childEnv = { ...process.env };
deleteEnvKey(childEnv, "DSH_ORCH_PATCH_FILE");
deleteEnvKey(childEnv, "DSH_ORCH_STRIP_ELECTRON_ENV");
deleteEnvKey(childEnv, "DSH_ORCH_ALLOW_PROBE_IMAGE");
// Internal orchestration flags must NEVER reach the dsh grandchild (any casing on Windows).
deleteEnvKey(childEnv, "DSH_ORCH_EPHEMERAL_PROBE");
deleteEnvKey(childEnv, "DSH_ORCH_EPHEMERAL_SESSION");
// Internal startup-timing side-channel must never reach the dsh grandchild.
deleteEnvKey(childEnv, "DSH_ORCH_STARTUP_TRACE_FILE");
if (stripElectronEnv) {
  deleteEnvKey(childEnv, "ELECTRON_RUN_AS_NODE");
}

const finalArgs = patchFile ? [...baseArgs, "--patch", patchFile] : [...baseArgs];
const isWindows = process.platform === "win32";
const STDIO = ["pipe", "pipe", "inherit"];

// Bare Windows commands are resolved via PATH x PATHEXT (cmd.exe order) so a standard npm
// shim found on PATH can take the direct-spawn path; an .exe/.com hit is never skipped.
let directTarget = targetCmd;
let shim = null;
if (isWindows) {
  let candidate = targetCmd;
  if (!hasPathSeparator(targetCmd)) {
    const envPath = getEnvCaseInsensitive(childEnv, "path");
    const envPathExt = getEnvCaseInsensitive(childEnv, "pathext");
    const found = resolveCommandOnWindowsPath(targetCmd, envPath, envPathExt);
    if (found) candidate = found;
  }
  shim = resolveNpmCmdShim(candidate);
  if (!shim) directTarget = candidate;
}

const spawnStartedAt = performance.now();
let child;
if (shim) {
  child = spawn(shim.nodeCmd, [...shim.shimArgs, shim.scriptPath, ...finalArgs], {
    env: childEnv,
    stdio: STDIO,
    shell: false,
    windowsHide: true,
  });
} else if (isWindows && shouldUseWindowsShell(directTarget)) {
  const cmdArgs = [directTarget, ...finalArgs];
  const hasPercent = cmdArgs.some((arg) => arg.includes("%"));
  deleteEnvKey(childEnv, "__DSH_ORCH_PCT__");
  if (hasPercent) {
    childEnv.__DSH_ORCH_PCT__ = "%";
  }
  const commandLine = cmdArgs
    .map((arg) => quoteWindowsCmdArg(hasPercent ? escapeCmdPercentArg(arg) : arg))
    .join(" ");
  child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", '"' + commandLine + '"'], {
    env: childEnv,
    stdio: STDIO,
    windowsVerbatimArguments: true,
    windowsHide: true,
  });
} else {
  child = spawn(directTarget, finalArgs, {
    env: childEnv,
    stdio: STDIO,
    shell: false,
    windowsHide: true,
  });
}
const spawnFinishedAt = performance.now();

// R96: process creation (Node performance.now() zero) → first DSH protocol output. Written once,
// synchronously, BEFORE the first line is forwarded, so the plugin can read a complete file as
// soon as its initialize response / session.ready arrives. Only numeric fields; a failed write
// (read-only dir, etc.) is swallowed and never affects protocol forwarding or exit code.
if (startupTraceFile !== "") {
  child.stdout.once("data", () => {
    try {
      writeFileSync(
        startupTraceFile,
        JSON.stringify({
          version: 1,
          launcherPid: process.pid,
          childPid: typeof child.pid === "number" ? child.pid : null,
          bootMs: Math.max(0, Math.round(spawnStartedAt)),
          spawnMs: Math.max(0, Math.round(spawnFinishedAt - spawnStartedAt)),
          firstResponseMs: Math.max(0, Math.round(performance.now())),
        }),
        "utf8",
      );
    } catch {
      // Observability side-channel must never affect protocol forwarding.
    }
  });
}

const LF = Buffer.from("\n");
const INIT_MARKER = Buffer.from("initialize");
const LOAD_MARKER = Buffer.from("session/load");
const NEW_SESSION_MARKER = Buffer.from("session/new");
const PROMPT_MARKER = Buffer.from("session/prompt");
const pendingInitializeIds = new Set();
const bridgeState = { nativeLoadSupported: false };
const ephemeralTracking = createEphemeralSessionTrackingState();
const clientSplitter = createNdJsonLineSplitter();
const dshSplitter = createNdJsonLineSplitter();

child.stdin.on("error", () => undefined);
process.stdout.on("error", () => undefined);
process.stdin.on("error", () => undefined);

// Zero-decode fast paths: non-target lines are never toString'd or JSON-parsed, so multi-MB
// base64 image messages pass through as raw bytes without decode/copy overhead. With
// cleanupOnExit the client fast path additionally decodes session/new + session/prompt lines
// and the DSH fast path decodes responses while a session/new id is pending; ordinary
// persistent launches never parse session/new or session/prompt at all.
const clientLineToChunk = (line) => {
  const ephemeralTarget = cleanupOnExit && (line.includes(NEW_SESSION_MARKER) || line.includes(PROMPT_MARKER));
  if (!line.includes(INIT_MARKER) && !line.includes(LOAD_MARKER) && !ephemeralTarget) return Buffer.concat([line, LF]);
  const text = line.toString("utf8").replace(/\r$/, "");
  if (cleanupOnExit) trackEphemeralClientLine(text, ephemeralTracking);
  const rewritten = rewriteClientLineForDsh(text, pendingInitializeIds, bridgeState);
  return rewritten === null ? Buffer.concat([line, LF]) : Buffer.from(rewritten + "\n", "utf8");
};
const dshLineToChunk = (line) => {
  const ephemeralTarget = cleanupOnExit && ephemeralTracking.pendingNewSessionIds.size > 0;
  if (pendingInitializeIds.size === 0 && !ephemeralTarget) return Buffer.concat([line, LF]);
  const text = line.toString("utf8").replace(/\r$/, "");
  if (ephemeralTarget) trackEphemeralDshLine(text, ephemeralTracking);
  const rewritten = rewriteDshLineForClient(text, pendingInitializeIds, probeLaunch, allowProbeImage, bridgeState);
  return rewritten === null ? Buffer.concat([line, LF]) : Buffer.from(rewritten + "\n", "utf8");
};
// Unterminated DSH residue keeps its no-\n form; only a tracked initialize may rewrite it.
const dshRestToChunk = (rest) => {
  const ephemeralTarget = cleanupOnExit && ephemeralTracking.pendingNewSessionIds.size > 0;
  if (pendingInitializeIds.size === 0 && !ephemeralTarget) return rest;
  const text = rest.toString("utf8").replace(/\r$/, "");
  if (ephemeralTarget) trackEphemeralDshLine(text, ephemeralTracking);
  const rewritten = rewriteDshLineForClient(text, pendingInitializeIds, probeLaunch, allowProbeImage, bridgeState);
  return rewritten === null ? rest : Buffer.from(rewritten, "utf8");
};

const clientPipe = createLinePipe(process.stdin, child.stdin, clientSplitter, clientLineToChunk, clientLineToChunk);
const dshPipe = createLinePipe(child.stdout, process.stdout, dshSplitter, dshLineToChunk, dshRestToChunk);

void clientPipe.done.then(() => {
  try {
    child.stdin.end();
  } catch {
    // stdin already closed (EPIPE-safe).
  }
});

let exiting = false;
const forwardSignal = (signal) => {
  if (exiting) return;
  exiting = true;
  if (process.platform !== "win32") {
    child.kill(signal);
    return;
  }
  if (child.pid !== undefined) {
    execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, encoding: "buffer" }, (err, stdout, stderr) => {
      if (!err) return;
      var rawOutput = stderr !== undefined && stderr !== null ? stderr : err.stderr;
      var decoded = decodeTaskkillOutput(rawOutput);
      if (isBenignTaskkillFailure(err, decoded, child.pid)) return;
      process.stderr.write(sanitizeLogText(redactHomePath("dsh-launcher: taskkill failed for PID " + child.pid + (err.code !== undefined && err.code !== null && err.code !== "" ? " (code=" + String(err.code) + ")" : "") + ": " + normalizeTaskkillFailureText(decoded && decoded.trim() ? decoded : err.message))) + "\n");
    });
  }
};

process.on("SIGTERM", () => forwardSignal("SIGTERM"));
process.on("SIGINT", () => forwardSignal("SIGINT"));

child.on("error", (err) => {
  process.stderr.write(sanitizeLogText(redactHomePath("dsh-launcher: failed to spawn " + targetCmd + ": " + err.message)) + "\n");
  process.exit(1);
});

const SIGNAL_EXIT_CODES = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

// ---- Layer B exit cleanup (mirror of server/dsh-ephemeral-cleanup.ts, zero-dependency) ----
// Hard invariants: never touch storages/workspace.json; only validated session IDs captured
// from THIS process's session/new responses; path containment + symlink/junction refusal;
// bounded Windows transient-lock retries; SOFT budget of 1500ms checked between operations
// and retries (a single in-flight rm/unlink syscall cannot be interrupted, and retry sleeps
// may overshoot by up to 300ms) so exit is never hard-blocked; failures warn on stderr and
// NEVER change the process exit code. Runs only after the dsh child exited and dshPipe.done
// flushed every byte.
const EPHEMERAL_RETRY_DELAYS_MS = [50, 150, 300];
const EPHEMERAL_CLEANUP_BUDGET_MS = 1500;

function isEphemeralTransientLock(code) {
  return code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
}

async function ephemeralRemoveTree(target, deadline) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(target, { recursive: true });
      return true;
    } catch (err) {
      const code = err && err.code;
      if (code === "ENOENT") return false;
      if (isEphemeralTransientLock(code) && attempt < EPHEMERAL_RETRY_DELAYS_MS.length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, EPHEMERAL_RETRY_DELAYS_MS[attempt]));
        continue;
      }
      throw err;
    }
  }
}

async function ephemeralUnlinkFile(target, deadline) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(target);
      return true;
    } catch (err) {
      const code = err && err.code;
      if (code === "ENOENT") return false;
      if (isEphemeralTransientLock(code) && attempt < EPHEMERAL_RETRY_DELAYS_MS.length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, EPHEMERAL_RETRY_DELAYS_MS[attempt]));
        continue;
      }
      throw err;
    }
  }
}

async function cleanupEphemeralDshSessionArtifacts(dshHome, nativeSessionId, deadline) {
  const candidates = [...new Set([nativeSessionId, nativeSessionId.replace(/^session-/, "")])];
  let deleted = false;
  const sessionsRoot = join(dshHome, "sessions");
  const resolvedSessionsRoot = resolve(sessionsRoot);
  let slugs = [];
  try {
    slugs = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    // No sessions root: nothing to clean (projcache may still exist).
  }
  for (const slug of slugs) {
    if (Date.now() >= deadline) return deleted;
    // Dirent flags Windows junctions that lstat misses; only plain directories.
    if (!slug.isDirectory() || slug.isSymbolicLink()) continue;
    const slugDir = join(sessionsRoot, slug.name);
    const resolvedSlugDir = resolve(slugDir);
    if (!resolvedSlugDir.startsWith(resolvedSessionsRoot + sep)) continue;
    let entries;
    try {
      entries = await readdir(slugDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const candidate of candidates) {
      if (Date.now() >= deadline) return deleted;
      const entry = entries.find((e) => e.name === candidate);
      if (!entry || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const victim = join(slugDir, candidate);
      if (!resolve(victim).startsWith(resolvedSlugDir + sep)) continue;
      // Fail-closed on internal links: never recurse through a junction.
      let inner;
      try {
        inner = await readdir(victim, { withFileTypes: true });
      } catch {
        continue;
      }
      if (inner.some((e) => e.isSymbolicLink())) continue;
      try {
        if (await ephemeralRemoveTree(victim, deadline)) deleted = true;
      } catch (err) {
        process.stderr.write(sanitizeLogText(redactHomePath("dsh-launcher: ephemeral transcript cleanup failed for " + victim + ": " + (err && err.message ? err.message : String(err)))) + "\n");
      }
    }
  }
  const projcacheDir = join(dshHome, "storages", "session_projcache", "sessions");
  const resolvedProjcacheDir = resolve(projcacheDir);
  for (const candidate of candidates) {
    for (const name of [candidate + ".json", "." + candidate + ".tmp"]) {
      if (Date.now() >= deadline) return deleted;
      const target = join(projcacheDir, name);
      if (!resolve(target).startsWith(resolvedProjcacheDir + sep)) continue;
      try {
        const info = await lstat(target);
        if (info.isSymbolicLink() || !info.isFile()) continue;
      } catch {
        continue;
      }
      try {
        if (await ephemeralUnlinkFile(target, deadline)) deleted = true;
      } catch (err) {
        process.stderr.write(sanitizeLogText(redactHomePath("dsh-launcher: ephemeral projcache cleanup failed for " + target + ": " + (err && err.message ? err.message : String(err)))) + "\n");
      }
    }
  }
  return deleted;
}

async function cleanupCapturedEphemeralSessions() {
  const dshHome = getEnvCaseInsensitive(childEnv, "dsh_home")?.trim() || join(homedir(), ".dsh");
  const deadline = Date.now() + EPHEMERAL_CLEANUP_BUDGET_MS;
  for (const id of ephemeralTracking.capturedEphemeralSessionIds) {
    if (Date.now() >= deadline) {
      process.stderr.write("dsh-launcher: ephemeral cleanup budget exhausted; residue left for the next pass\n");
      break;
    }
    if (!isSafeDshSessionId(id)) continue;
    try {
      await cleanupEphemeralDshSessionArtifacts(dshHome, id, deadline);
    } catch (err) {
      process.stderr.write(sanitizeLogText("dsh-launcher: ephemeral cleanup failed for " + id + ": " + (err && err.message ? err.message : String(err))) + "\n");
    }
  }
}

child.on("close", (code, signal) => {
  void dshPipe.done.then(async () => {
    // Layer B self-cleanup: probe mode additionally requires that NO real session/prompt was
    // ever sent to this process (double insurance against a stale env flag deleting a live
    // conversation); explicit ephemeral-session mode cleans even after prompts. Best-effort:
    // any failure only warns and never alters the exit code below.
    const shouldClean =
      ephemeralTracking.capturedEphemeralSessionIds.size > 0 &&
      (ephemeralSession || (ephemeralProbe && !ephemeralTracking.sawPrompt));
    if (shouldClean) {
      try {
        await cleanupCapturedEphemeralSessions();
      } catch (err) {
        process.stderr.write(sanitizeLogText("dsh-launcher: ephemeral cleanup failed: " + (err && err.message ? err.message : String(err))) + "\n");
      }
    }
    let exited = false;
    const doExit = () => {
      if (exited) return;
      exited = true;
      if (typeof code === "number") {
        process.exit(code);
      }
      if (signal) {
        process.stderr.write("dsh-launcher: child terminated by signal " + signal + " (exit code null)\n");
        process.exit(128 + (SIGNAL_EXIT_CODES[signal] || 1));
      }
      process.exit(0);
    };
    // Flush the last handed-off stdout bytes before exit (Windows pipe tail truncation guard).
    if (process.stdout.destroyed || process.stdout.writableEnded) {
      doExit();
      return;
    }
    // Bounded zombie guard: when the parent broke the stdout pipe the write callback may never
    // fire; error/close listeners plus a 1s unref'd timer still guarantee one clean exit.
    const finish = () => {
      process.stdout.off("error", finish);
      process.stdout.off("close", finish);
      clearTimeout(flushTimer);
      doExit();
    };
    process.stdout.once("error", finish);
    process.stdout.once("close", finish);
    const flushTimer = setTimeout(finish, 1000);
    flushTimer.unref?.();
    try {
      process.stdout.write("", finish);
    } catch {
      finish();
    }
  });
});
`;

const LAUNCHER_LINES: readonly string[] = LAUNCHER_BODY.split("\n");

/**
 * Self-contained zero-dependency Node launcher written on demand into `patchDir`,
 * immune to Paseo CJS/ESM plugin bundling (`import.meta.url === undefined`) and nested node_modules resolution.
 */
export const DSH_LAUNCHER_SOURCE = `${LAUNCHER_LINES.join("\n")}\n`;

export async function ensureLauncherFile(launcherPath: string): Promise<void> {
  try {
    const existing = await readFile(launcherPath, "utf8");
    if (existing === DSH_LAUNCHER_SOURCE) return;
  } catch {
    // Missing or unreadable file will be written below.
  }
  // Atomic temp-file + rename so concurrent workspace upgrades never observe a half-written launcher.
  await atomicWriteFileWithRetry(launcherPath, DSH_LAUNCHER_SOURCE, { mode: 0o600, dirMode: 0o700 });
}
