// Dispatch 51-B (G2-3 / G2-6): single zero-dependency log hygiene helper shared by the
// orchestrator's error/warn sites. Redacts credential material BEFORE any length cap so a
// secret straddling the cap boundary can never leak a partial token, and provides a simple
// consecutive-failure throttle (first + every 10th, reset on success).

import { homedir } from "node:os";

const LONG_SECRET_RUN = /\b[A-Za-z0-9+/=_-]{32,}\b/g;

/** Redacts Bearer tokens, URL userinfo/query, key=value secret pairs and long secret-like runs. */
export function redactLogSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, "$1?[REDACTED]")
    .replace(/\b(api[_-]?key|access[_-]?key|token|secret|password|authorization)\s*[=:]\s*(?!\[REDACTED\]|Bearer\b)\S+/gi, "$1=[REDACTED]")
    .replace(LONG_SECRET_RUN, "[REDACTED]");
}

/** Redact first, then cap to `cap` chars (default 200) with an ellipsis. */
export function sanitizeLogText(text: string, cap = 200): string {
  const clean = redactLogSecrets(text);
  return clean.length > cap ? `${clean.slice(0, cap)}…` : clean;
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

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * DSH-02（派单 134-C，audit-133-g1）：把日志文本中的 OS 主目录前缀归一为 `~` 记法。
 * - 当前用户 home（默认 os.homedir()，可注入供确定性单测）：Windows 风格路径大小写不敏感，
 *   POSIX 大小写敏感；`\` 与 `/` 分隔符互通；仅匹配完整前缀（后随分隔符或结尾），绝不误伤
 *   相似用户名（Alice vs Alice2）。
 * - 其他用户 home 段同样安全脱敏：`X:\Users\<name>`、`/home/<name>`、`/Users/<name>`。
 * 注意：本函数只用于 baseCmd/targetCmd 等路径诊断拼接段，绝不并入 redactLogSecrets /
 * sanitizeLogText 全局漏斗——Windows 下 os.tmpdir() 位于 os.homedir() 内部，全局改写会
 * 误伤既有测试对临时目录路径的断言。
 */
export function redactHomePath(text: string, homeDir?: string): string {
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
