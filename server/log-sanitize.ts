// Dispatch 51-B (G2-3 / G2-6): single log hygiene helper shared by the orchestrator's error/warn
// sites. Dispatch 144-A (DSH01/05): path, credential and email redaction has ONE authority,
// shared/private-text-redaction.ts; the local path/credential regexes were removed. Known dynamic
// supplier secrets are still exact-replaced in redactSecretFromError before delegating. Redaction
// always happens BEFORE any length cap; first + every 10th failure throttle is unchanged.

import { homedir } from "node:os";
import { redactPaths, redactPrivateText, type RedactPrivateTextOptions } from "../shared/private-text-redaction.ts";

const LOG_OPTIONS: RedactPrivateTextOptions = {
  mode: "all",
  redactEmails: true,
  credentialPlaceholder: "[REDACTED]",
};

/** Redacts absolute paths (mode all), credentials/URLs/key-values, emails and long secret-like runs. */
export function redactLogSecrets(text: unknown): string {
  return redactPrivateText(String(text ?? ""), { ...LOG_OPTIONS, homeDirs: [homedir()] });
}

/**
 * 派单 144-A：共享路径扫描器对无引号绝对路径后的普通词宁多遮不漏，可能一并吞掉尾部的
 * Node/errno 失败原因（如 spawn ~）。判断错误类型/保留诊断在脱敏前基于原始文本完成：
 * 仅补回被吞掉的标准错误码（不是路径/凭据规则，不恢复任何路径、密钥或邮箱原文）。
 */
export function preserveDiagnosticCodes(original: unknown, redacted: string): string {
  let clean = redacted;
  const text = original;
  const raw = text instanceof Error ? text.message : typeof text === "string" ? text : String(text ?? "");
  const ERRNO_CODES = ["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "EEXIST", "ENOSPC", "EBUSY", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EMFILE", "ENFILE", "EROFS", "EBADF"];
  const missing = [...new Set((raw.match(/\b(?:E[A-Z0-9_]{3,}|ERR_[A-Z0-9_]+)\b/g) ?? []).filter((code) => ERRNO_CODES.includes(code) || code.startsWith("ERR_")))].filter((code) => !clean.includes(code));
  if (missing.length > 0) clean += ` [${missing.join(" ")}]`;
  return clean;
}

/**
 * Redact first, then cap through the shared master (229-1). The legacy shape allowed `cap`
 * visible chars plus one ellipsis (total <= cap+1), so pass `maxLength: cap+1` with a counted
 * `…` marker. The master never cuts inside a P2 package coordinate or a rendered placeholder;
 * when the boundary lands inside one it backs off to a safe boundary (output may be shorter).
 */
export function sanitizeLogText(text: unknown, cap = 200): string {
  if (cap <= 0) return "";
  const clean = preserveDiagnosticCodes(text, redactLogSecrets(text));
  return redactPrivateText(clean, {
    ...LOG_OPTIONS,
    homeDirs: [homedir()],
    maxLength: cap + 1,
    truncationMarker: "…",
  });
}

export interface FailureThrottle {
  /** Returns true when this failure should be logged (1st, then every 10th). */
  next(): boolean;
  /** Reset the streak after a success. */
  reset(): void;
  /** Current consecutive-failure count. */
  count(): number;
}

/** Consecutive-failure log throttle: first + every 10th; success resets. */
export function createFailureThrottle(): FailureThrottle {
  let n = 0;
  return {
    next() { n += 1; return n === 1 || n % 10 === 0; },
    reset() { n = 0; },
    count() { return n; },
  };
}

/** 日志级主目录脱敏：主目录类绝对路径整段归一 `~`，非主目录绝对路径保留排障（homeDir 可注入）。 */
export function redactHomePath(text: string, homeDir?: string): string {
  return redactPaths(String(text ?? ""), { mode: "home", homeDirs: [homeDir ?? homedir()] });
}

/** 显示级全路径脱敏：全部绝对路径整段遮罩（主目录类 `~`，其余 `[路径已隐藏]`）；幂等。 */
export function redactAbsolutePaths(text: string, homeDir?: string): string {
  return redactPaths(String(text ?? ""), { mode: "all", homeDirs: [homeDir ?? homedir()] });
}
