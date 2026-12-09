/**
 * Zero-dependency launcher for `dsh --profile acp` behind Paseo's `runAcpProvider({ command })`.
 *
 * ## ACP `session/load` ↔ `session/resume` bridge (design purpose & retirement condition)
 *
 * DSH ACP (0.2.2-rc.5) implements and advertises ONLY `sessionCapabilities.resume`
 * (wire method `session/resume`); it does not implement `session/load`. The Paseo SDK
 * (0.20.2, `acp-internal/connection.js`) only understands `agentCapabilities.loadSession`
 * and always sends `session/load` when reopening a persisted session. This launcher
 * therefore bridges the two dialects at the NDJSON byte level:
 *
 * - Client → DSH: a `session/load` request is rewritten to `session/resume` (every other
 *   field — `id`, `jsonrpc`, `params` — is preserved verbatim). All other lines pass
 *   through as raw bytes.
 * - DSH → Client: the response to a tracked `initialize` request gains
 *   `agentCapabilities.loadSession = true` when DSH advertised `sessionCapabilities.resume`,
 *   so the SDK negotiates `session.persistence` and enables `canReopen`.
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
 * RETIREMENT CONDITION: remove this bridge once the Paseo SDK natively supports
 * `session/resume` (i.e. `loadSession` negotiation accepts `sessionCapabilities.resume`
 * and the reopen path sends `session/resume`). Until then, keeping
 * `runAcpProvider({ command })` (instead of the parameter-less `AcpConnector`) is
 * required: the connector signature would disable `session.launch_wrap` and lose the
 * per-session `input.config.env` carrying `DSH_ORCH_PATCH_FILE` / `DSH_ORCH_PROXY_KEY` /
 * the `ELECTRON_RUN_AS_NODE` strip flag.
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
 * Client → DSH line rewrite. Returns the replacement line text (without `\n`), or `null`
 * when the original bytes must pass through untouched. Only lines that may contain
 * `"initialize"` or `"session/load"` are JSON-parsed; parse failures pass through.
 */
export function rewriteClientLineForDsh(text: string, pendingInitializeIds: Set<string>): string | null {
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
    return JSON.stringify({ ...msg, method: "session/resume" });
  }
  return null;
}

/**
 * DSH → Client line rewrite. Consumes a tracked initialize id and aligns capabilities:
 * `loadSession = true` when `sessionCapabilities.resume` is advertised; probe-only
 * `promptCapabilities.image = true` when allowed. Returns replacement text or `null`
 * for raw byte passthrough (only actually-changed messages are re-serialized).
 */
export function rewriteDshLineForClient(
  text: string,
  pendingInitializeIds: Set<string>,
  options: { probeLaunch: boolean; allowProbeImage: boolean },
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
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";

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

function rewriteClientLineForDsh(text, pendingInitializeIds) {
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
    return JSON.stringify({ ...msg, method: "session/resume" });
  }
  return null;
}

function rewriteDshLineForClient(text, pendingInitializeIds, probeLaunch, allowProbeImage) {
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
const probeLaunch = !patchFile;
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

const LF = Buffer.from("\n");
const INIT_MARKER = Buffer.from("initialize");
const LOAD_MARKER = Buffer.from("session/load");
const pendingInitializeIds = new Set();
const clientSplitter = createNdJsonLineSplitter();
const dshSplitter = createNdJsonLineSplitter();

child.stdin.on("error", () => undefined);
process.stdout.on("error", () => undefined);
process.stdin.on("error", () => undefined);

// Zero-decode fast paths: non-target lines are never toString'd or JSON-parsed, so multi-MB
// base64 image messages pass through as raw bytes without decode/copy overhead.
const clientLineToChunk = (line) => {
  if (!line.includes(INIT_MARKER) && !line.includes(LOAD_MARKER)) return Buffer.concat([line, LF]);
  const text = line.toString("utf8").replace(/\r$/, "");
  const rewritten = rewriteClientLineForDsh(text, pendingInitializeIds);
  return rewritten === null ? Buffer.concat([line, LF]) : Buffer.from(rewritten + "\n", "utf8");
};
const dshLineToChunk = (line) => {
  if (pendingInitializeIds.size === 0) return Buffer.concat([line, LF]);
  const text = line.toString("utf8").replace(/\r$/, "");
  const rewritten = rewriteDshLineForClient(text, pendingInitializeIds, probeLaunch, allowProbeImage);
  return rewritten === null ? Buffer.concat([line, LF]) : Buffer.from(rewritten + "\n", "utf8");
};
// Unterminated DSH residue keeps its no-\n form; only a tracked initialize may rewrite it.
const dshRestToChunk = (rest) => {
  if (pendingInitializeIds.size === 0) return rest;
  const text = rest.toString("utf8").replace(/\r$/, "");
  const rewritten = rewriteDshLineForClient(text, pendingInitializeIds, probeLaunch, allowProbeImage);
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
    execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err) process.stderr.write("dsh-launcher: taskkill failed for PID " + child.pid + ": " + err.message + "\n");
    });
  }
};

process.on("SIGTERM", () => forwardSignal("SIGTERM"));
process.on("SIGINT", () => forwardSignal("SIGINT"));

child.on("error", (err) => {
  process.stderr.write("dsh-launcher: failed to spawn " + targetCmd + ": " + err.message + "\n");
  process.exit(1);
});

const SIGNAL_EXIT_CODES = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

child.on("close", (code, signal) => {
  void dshPipe.done.then(() => {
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