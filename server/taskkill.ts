/**
 * R219 Wave 2A D-A7 (protective, mandatory): Windows `taskkill.exe` diagnostics.
 *
 * On zh-CN Windows, `taskkill.exe` writes GBK/CP936 bytes to redirected stderr. Node's
 * `execFile` defaults to UTF-8 and replaces invalid sequences with U+FFFD, so the previous
 * pure text matcher could never recognize benign already-exited output. We fix that at the
 * root without swallowing real failures:
 * - liveness proof: `process.kill(pid, 0)` must fail with ESRCH (objective absence); a live
 *   process, EPERM/EACCES, an injected "not gone" probe or an unreadable PID is fail-closed;
 * - raw byte decoding: strict UTF-8 first, then GBK/CP936 (`gbk` WHATWG decoder) for raw
 *   buffers captured by our own `execFile(..., { encoding: "buffer" })` calls;
 * - readable summaries: irreversibly corrupted U+FFFD text is never echoed as mojibake; structured
 *   exit codes are preserved and the caller still runs its redaction funnel over the result.
 */

export type ProcessGoneProbe = (pid: number) => boolean;

export interface TaskkillPredicateOptions {
  /** Explicit target PID when it is not present in the error text. */
  pid?: number;
  /**
   * Returns true ONLY when the OS objectively proves the target PID no longer exists
   * (ESRCH). A live process, EPERM/EACCES, or any unknown error must return false.
   */
  isProcessGone?: ProcessGoneProbe;
  /**
   * Managed-provider call sites enable liveness probing for every taskkill failure (including
   * readable non-garbled output with exit code 255). Without this option, legacy pure-text
   * semantics remain unchanged; garbled U+FFFD text automatically enables the default probe
   * because text matching is impossible on damaged output.
   */
  enableLivenessProbe?: boolean;
}

interface ExtractedTaskkillError {
  text: string;
  message: string;
  diagnostic: string;
  stderrText: string;
  stdoutText: string;
  cmdText: string;
  bufferText: string;
  hasBufferOutput: boolean;
  structuredCodeValue: unknown;
  hasStructuredCode: boolean;
  rawCode: string;
  pidHint: number | null;
  hasReplacement: boolean;
}

const TASKKILL_CONTEXT_RE = /\btaskkill(?:\.exe)?\b/i;
const REPLACEMENT_CHAR = "\uFFFD";
const GONE_CODES = new Set(["128", "255", "ESRCH"]);
const MAX_PID = 0x7fffffff;

/** Default zero-dependency liveness check: only ESRCH proves the PID is gone. */
export function defaultIsProcessGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    return code === "ESRCH";
  }
}

/**
 * Decode raw taskkill output bytes. Valid UTF-8 stays UTF-8; invalid UTF-8 (the zh-CN GBK/CP936
 * OEM output that damaged the old predicate) falls back to the WHATWG `gbk` decoder. The
 * `gb18030` superset and replacement decoding are last-resort fallbacks so this never throws.
 */
export function decodeTaskkillOutput(data: Uint8Array | ArrayBuffer | string): string {
  if (typeof data === "string") return data;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not valid UTF-8: on Windows this is typically GBK/CP936 Chinese console output.
  }
  try {
    return new TextDecoder("gbk").decode(bytes);
  } catch {
    // ICU may be built without the GBK encoding in exotic runtimes.
  }
  try {
    return new TextDecoder("gb18030").decode(bytes);
  } catch {
    // Fall through to the lossy UTF-8 decoder below.
  }
  return new TextDecoder("utf-8").decode(bytes);
}

const readText = (value: unknown): { text: string; fromBuffer: boolean } => {
  if (typeof value === "string") return { text: value, fromBuffer: false };
  if (value instanceof Uint8Array) return { text: decodeTaskkillOutput(value), fromBuffer: true };
  if (value instanceof ArrayBuffer) return { text: decodeTaskkillOutput(new Uint8Array(value)), fromBuffer: true };
  return { text: "", fromBuffer: false };
};

const parsePidValue = (value: unknown): number | null => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 && value <= MAX_PID ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_PID ? parsed : null;
  }
  return null;
};

const extractTaskkillError = (error: unknown): ExtractedTaskkillError | null => {
  try {
    if (typeof error === "string") {
      return {
        text: error,
        message: error,
        diagnostic: "",
        stderrText: "",
        stdoutText: "",
        cmdText: "",
        bufferText: "",
        hasBufferOutput: false,
        structuredCodeValue: undefined,
        hasStructuredCode: false,
        rawCode: "",
        pidHint: null,
        hasReplacement: error.includes(REPLACEMENT_CHAR),
      };
    }
    if (!error || typeof error !== "object") return null;
    const candidate = error as Record<string, unknown>;
    const read = (key: string): unknown => {
      try {
        return candidate[key];
      } catch {
        return undefined;
      }
    };
    const message = readText(read("message"));
    const diagnostic = readText(read("diagnostic"));
    const stderr = readText(read("stderr"));
    const stdout = readText(read("stdout"));
    const cmd = readText(read("cmd"));
    const command = readText(read("command"));
    const cmdText = [cmd.text, command.text].filter(Boolean).join("\n");
    const texts = [message.text, diagnostic.text, stderr.text, stdout.text, cmdText].filter(Boolean);
    if (texts.length === 0) return null;
    let structuredCodeValue: unknown;
    try {
      structuredCodeValue = read("code");
      if (structuredCodeValue === undefined || structuredCodeValue === null || structuredCodeValue === "") {
        structuredCodeValue = read("status");
      }
      if (structuredCodeValue === undefined || structuredCodeValue === null || structuredCodeValue === "") {
        structuredCodeValue = read("exitCode");
      }
    } catch {
      return null;
    }
    let rawCode = "";
    if (structuredCodeValue !== undefined && structuredCodeValue !== null) {
      if (typeof structuredCodeValue === "number") {
        rawCode = Number.isFinite(structuredCodeValue) ? String(structuredCodeValue).trim().toUpperCase() : "NONFINITE";
      } else if (typeof structuredCodeValue === "string") {
        rawCode = structuredCodeValue.trim().toUpperCase();
      } else {
        // Unknown structured shapes (object/symbol/...) are never a known gone code.
        rawCode = "UNSUPPORTED";
      }
    }
    const bufferParts: string[] = [];
    if (stderr.fromBuffer && stderr.text) bufferParts.push(stderr.text);
    if (stdout.fromBuffer && stdout.text) bufferParts.push(stdout.text);
    return {
      text: texts.join("\n"),
      message: message.text,
      diagnostic: diagnostic.text,
      stderrText: stderr.text,
      stdoutText: stdout.text,
      cmdText,
      bufferText: bufferParts.join("\n"),
      hasBufferOutput: stderr.fromBuffer || stdout.fromBuffer,
      structuredCodeValue,
      hasStructuredCode: rawCode.length > 0,
      rawCode,
      pidHint: parsePidValue(read("pid")),
      hasReplacement: texts.some((text) => text.includes(REPLACEMENT_CHAR)),
    };
  } catch {
    return null;
  }
};

/** Extract the taskkill target PID from structured hints or the command/error text. */
export function extractTaskkillPid(error: unknown, explicitPid?: number): number | null {
  const explicit = parsePidValue(explicitPid);
  if (explicit !== null) return explicit;
  const extracted = extractTaskkillError(error);
  if (!extracted) return null;
  if (extracted.pidHint !== null) return extracted.pidHint;
  if (!TASKKILL_CONTEXT_RE.test(extracted.text)) return null;
  const patterns: RegExp[] = [
    /\btaskkill(?:\.exe)?\b[^\r\n]*?\/PID\s+["']?(\d+)/i,
    /\/PID\s+["']?(\d+)/i,
    /\bthe\s+process\s+(?:with\s+PID\s+)?["']?(\d+)["']?/i,
    /\bPID\s*(?:为|是|is)?\s*["']?(\d+)["']?/i,
    /(?:没有找到进程|无法终止|無法終止)[^\d\r\n]*?(\d+)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(extracted.text);
    if (match?.[1]) {
      const parsed = parsePidValue(match[1]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

const parseTextExitCode = (text: string): number | null => {
  const patterns: RegExp[] = [
    /\bexit(?:ed)?\s+(?:with\s+)?(?:exit\s+)?(?:code\s+|status\s+)(\d{1,4})\b/i,
    /\bexit\s+code\s*[=:]?\s*(\d{1,4})\b/i,
    /\b(?:code|status)\s*[=:]\s*(\d{1,4})\b/i,
    /(?:退出码|退出代码|返回码)\s*[=:：]?\s*(\d{1,4})/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const code = Number(match[1]);
      if (Number.isInteger(code)) return code;
    }
  }
  return null;
};

/**
 * True only for certain taskkill already-exited failures. Negative evidence (permission denial,
 * still-alive, timeout/killed, invalid option, contradictory structured code) always wins.
 */
export function isBenignTaskkillAlreadyExitedError(error: unknown, options?: TaskkillPredicateOptions): boolean {
  try {
    const extracted = extractTaskkillError(error);
    if (!extracted) return false;
    const text = extracted.text;
    if (!text.trim()) return false;
    if (!TASKKILL_CONTEXT_RE.test(text)) return false;

    const rawCode = extracted.rawCode;
    const hasStructuredCode = extracted.hasStructuredCode;
    if (hasStructuredCode && !GONE_CODES.has(rawCode)) return false;

    const explicitTextCode = parseTextExitCode(text);
    if (explicitTextCode !== null && explicitTextCode !== 128 && explicitTextCode !== 255) return false;

    const exactPidNotFound =
      /\bthe\s+process\s+(?:"[^"]+"|\d+|with\s+PID\s+\d+)\s+(?:was\s+|is\s+)?not\s+found\.?/i.test(text) ||
      /(?:错误|錯誤)\s*[:：]\s*没有找到进程\s*"[^"]+"\s*[。.]?/.test(text) ||
      /(?:错误|錯誤)\s*[:：]\s*(?:无法终止|無法終止)\s*PID\s*为\s*\d+\s*的进程/.test(text);
    const exactNoRunningInstance =
      /\bthere\s+is\s+no\s+running\s+instance\s+of\s+the\s+task\.?/i.test(text) ||
      /(?:没有此任务的运行实例|没有正在运行的实例|没有此任务运行实例)/.test(text);

    const DENIAL_RE =
      /\b(?:access\s+(?:is\s+)?denied|access_denied|error_access_denied|eperm|eacces)\b|permission\s+denied|operation\s+not\s+permitted|not\s+permitted|elevation\s+(?:is\s+)?required|requires?\s+elevation|acc[eè]s\s+(?:est\s+)?refus[eé]|autorisation\s+refus[eé]e|zugriff\s+(?:wurde\s+)?verweigert|zugriff\s+nicht\s+m[oö]glich|アクセスが拒否|アクセスは拒否|アクセス権がありません|acceso\s+denegado|accesso\s+negato|acesso\s+negado|доступ\s+запрещ[её]н|拒绝访问|访问被拒绝|权限不足|没有权限|需要管理员|拒絕訪問|權限不足|沒有權限/i;
    const TIMEOUT_KILL_RE = /\b(?:etimedout|timed?\s*out|timeout|killed|sigterm|sigkill|aborted|abort)\b|超时|超時|タイムアウト|zeitüberschreitung|d[eé]lai\s+d[eé]pass[eé]/i;
    const INVALID_OPTION_RE =
      /\binvalid\s+(?:argument|option)|unknown\s+option|not\s+recognized|无效参数|無效參數|无效选项|ung[uü]ltig(?:es|er|e)?\s+(?:argument|option)|argument\s+non\s+valide|option\s+non\s+valide|引数が無効|不正な引数|オプションが無効/i;
    const STILL_ALIVE_RE =
      /\b(?:still\s+(?:running|alive|active|exists?|present)|remains?\s+(?:running|alive|active)|did\s+not\s+(?:terminate|exit)|has\s+not\s+(?:terminated|exited)|failed\s+to\s+(?:terminate|kill)|could\s+not\s+(?:terminate|kill)|unable\s+to\s+(?:terminate|kill)|not\s+terminated)\b|仍在运行|仍然存活|仍存活|未(?:能)?终止|没有终止|実行中のまま|まだ実行中|noch\s+ausgeführt|toujours\s+en\s+cours/i;
    const ambiguousTerminated = /\bcould\s+not\s+be\s+terminated\b|\bwas\s+not\s+terminated\b/i.test(text);
    if (
      DENIAL_RE.test(text) ||
      TIMEOUT_KILL_RE.test(text) ||
      INVALID_OPTION_RE.test(text) ||
      STILL_ALIVE_RE.test(text) ||
      (ambiguousTerminated && !exactNoRunningInstance)
    ) {
      return false;
    }

    const injectedProbe = typeof options?.isProcessGone === "function" ? options.isProcessGone : undefined;
    const explicitPid = parsePidValue(options?.pid);
    const probeActive =
      options?.enableLivenessProbe === true ||
      injectedProbe !== undefined ||
      explicitPid !== null ||
      extracted.hasReplacement ||
      extracted.hasBufferOutput;
    const pid = explicitPid ?? extracted.pidHint ?? extractTaskkillPid(error);
    let probedGone = false;
    if (probeActive && pid !== null) {
      try {
        probedGone = (injectedProbe ?? defaultIsProcessGone)(pid) === true;
      } catch {
        probedGone = false;
      }
      // A live process, EPERM/EACCES, or inconclusive probe is NEVER swallowed, even when the
      // text claims not-found or carries exit code 128/255.
      if (!probedGone) return false;
    }

    const known128 = rawCode === "128" || explicitTextCode === 128 || rawCode === "ESRCH";
    const hasFailureEvidence =
      hasStructuredCode ||
      explicitTextCode !== null ||
      extracted.hasReplacement ||
      /\bcommand\s+failed\b|\bfailed\b/i.test(text);
    // Liveness proof replaces the *text* predicate only where the output itself was damaged by
    // the UTF-8/GBK encoding mismatch (U+FFFD mojibake), was captured as raw bytes for fallback
    // decoding, or the structured error carries a real exit/errno code (128/255/ESRCH). A plain
    // readable English "exited with code 255" without PID-not-found semantics remains NOT proof
    // (REQ-18 r2 bare-255 fail-closed contract) even if that numeric PID happens to be absent.
    const livenessBodyEvidence =
      extracted.hasReplacement || extracted.hasBufferOutput || hasStructuredCode || explicitTextCode === 128;

    if (exactPidNotFound || exactNoRunningInstance) return true;

    if (probeActive) {
      if (probedGone && hasFailureEvidence && livenessBodyEvidence) return true;
      // R219 R1 S1: in liveness-probe mode a missing/invalid PID can never prove ESRCH. Structured
      // code 128/ESRCH (or an error body without an explicit readable Chinese/English benign
      // phrase, which was already handled above) must not escape through a text-only leniency
      // branch; unknown PIDs stay fail-closed.
      return false;
    }

    // Legacy pure-text/structured behavior when no liveness context was provided.
    if (!known128) return false;
    return !/\b(?:error|erreur|fehler)\b|错误|錯誤|エラー/i.test(text);
  } catch {
    return false;
  }
}

const normalizeGarbledTaskkillText = (text: string, hasDecodedBody: boolean): string => {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (!line.includes(REPLACEMENT_CHAR)) {
      out.push(line);
      continue;
    }
    if (hasDecodedBody) continue;
    const before = line
      .slice(0, line.indexOf(REPLACEMENT_CHAR))
      .replace(/[^\x20-\x7e]+/g, " ")
      .trim();
    const marker = "[taskkill 输出为非 UTF-8 控制台编码，无法逐字解码]";
    out.push(before && before.length <= 80 ? `${before} ${marker}` : marker);
  }
  let normalized = out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.includes(REPLACEMENT_CHAR)) {
    normalized = normalized.replace(/\uFFFD+/g, "[taskkill 输出无法按 UTF-8 解码]");
  }
  return normalized;
};

/**
 * Produce a readable, mojibake-free taskkill error summary for logs / host-facing failures.
 * Non-taskkill and already-readable errors return `fallbackText` (usually the existing
 * `providerErrorReasonText` output) unchanged. Raw buffered stderr/stdout is decoded with GBK
 * fallback; irrecoverably corrupted U+FFFD lines are replaced with an explicit marker and the
 * structured exit code is preserved. Callers must still run their secret/path redaction.
 */
export function readableTaskkillErrorSummary(error: unknown, fallbackText?: string): string {
  const base = fallbackText ?? "";
  try {
    const extracted = extractTaskkillError(error);
    if (!extracted) return base;
    if (!TASKKILL_CONTEXT_RE.test(extracted.text)) return base;
    const decodedRaw = extracted.bufferText.trim();
    const hasDecodedBody = decodedRaw.length > 0 && !decodedRaw.includes(REPLACEMENT_CHAR);
    const primary =
      extracted.message ||
      extracted.diagnostic ||
      extracted.stderrText ||
      extracted.stdoutText ||
      extracted.cmdText;
    const baseIsGarbled = base.includes(REPLACEMENT_CHAR);
    if (!extracted.hasReplacement && !baseIsGarbled && !extracted.hasBufferOutput) return base;
    if (!extracted.hasReplacement && !baseIsGarbled && hasDecodedBody && base.includes(decodedRaw)) return base;
    const rawForSummary = extracted.hasReplacement
      ? primary
      : baseIsGarbled
        ? base
        : primary;
    let main = normalizeGarbledTaskkillText(rawForSummary, hasDecodedBody);
    if (hasDecodedBody && !main.includes(decodedRaw)) {
      main = main ? `${main}\n${decodedRaw}` : decodedRaw;
    }
    if (!main) main = normalizeGarbledTaskkillText(base, hasDecodedBody);
    if (!main) return "unknown taskkill error";
    if (extracted.hasStructuredCode && extracted.rawCode) {
      const codePresent = new RegExp(`(?:\\bcode\\b|\\bstatus\\b)\\s*[=:]?\\s*${extracted.rawCode}\\b`, "i").test(main);
      if (!codePresent) main = `${main} | code=${extracted.rawCode}`;
    }
    return main;
  } catch {
    return base;
  }
}
