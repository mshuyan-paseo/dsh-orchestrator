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

/**
 * 路径遮罩统一扫描器（派单 140-A 补充，与 MFO/RWS/SW 139 横扫同语义，自包含零依赖）：
 * - 绝对路径起点：file://、UNC/\\?\（双反斜杠）、盘符（正反斜杠，排除 URL 协议头）、
 *   POSIX 绝对路径（至少两段，排除 MIME/相对斜杠/URL）。
 * - 引号内整段遮罩（Node fs 错误形状 `open '<path>'`，路径可含空格/中文）。
 * - 无引号路径跨空格延伸：后续段含路径分隔符/带扩展名文件名/中文目录名即连同空格一并遮掉，
 *   遇普通词（now/failed/ENOENT 等）、明确分隔符、URL 协议头或行尾停止；宁多遮不漏。
 * - 全角标点（，。；：！？、）与 ASCII 逗号/分号/引号/尖括号/竖线为硬边界，路径后的引导散文保留。
 * - 先脱敏后截断；占位符不可能再次匹配（幂等）。
 * mode="home"：仅遮主目录类（当前 home + 其他用户 X:\Users\<name>、/home/<name>、/Users/<name>，
 *   含 file:// 与 \\?\ 形态），非主目录绝对路径保留用于排障（日志级）。
 * mode="all"：全部绝对路径遮罩（显示级：界面/工具返回）。主目录类占位 `~`，其余 `[路径已隐藏]`。
 */
const PATH_PLACEHOLDER = "[路径已隐藏]";
const PATH_BOUNDARY = String.raw`\s'"<>|，。；：！？、`;
const ABS_PATH_SOURCE = String.raw`file:\/\/[^${PATH_BOUNDARY}]+|\\\\[^${PATH_BOUNDARY}]+|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^${PATH_BOUNDARY}]*|(?<![\/:\w])\/[A-Za-z0-9._~\-一-鿿]+(?:\/[^${PATH_BOUNDARY}]*)+`;
const QUOTED_ABS_PATH_RE = /(['"])(file:\/\/[^'"]*|\\\\[^'"]*|[A-Za-z]:[\\/][^'"]*|\/[^'"]*)\1/g;
const PATH_SEGMENT_RE = /^[^\s,;:!?()[\]{}"'<>|，。；：！？、（）【】《》]+/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function looksLikePathContinuation(segment: string): boolean {
  if (URL_SCHEME_RE.test(segment)) return false;
  return /[\\/]/.test(segment) || /\.[A-Za-z0-9]{1,10}/.test(segment) || /[一-鿿]/.test(segment);
}

function isHomeClassPath(span: string, home: string): boolean {
  const normalizedHome = home.replace(/[\\/]+$/, "").replace(/\//g, "\\");
  const normalizedSpan = span.replace(/\//g, "\\");
  if (normalizedHome) {
    const winStyle = /^[A-Za-z]:\\/.test(normalizedHome) || process.platform === "win32";
    const a = winStyle ? normalizedSpan.toLowerCase() : normalizedSpan;
    const b = winStyle ? normalizedHome.toLowerCase() : normalizedHome;
    if (a === b || a.startsWith(b + "\\")) return true;
  }
  return /[\\/]Users[\\/]/i.test(span) || /\/home\//.test(span) || /\/Users\//.test(span);
}

function redactPathsCore(text: string, homeDir: string | undefined, mode: "home" | "all"): string {
  const home = (homeDir ?? homedir()).replace(/[\\/]+$/, "");
  // 1) 引号内整段（fs 错误形状）：内容形如绝对路径即整段遮罩，保留引号。
  let out = text.replace(QUOTED_ABS_PATH_RE, (match, quote: string, content: string) => {
    const homeClass = isHomeClassPath(content, home);
    if (mode === "home" && !homeClass) return match;
    return quote + (homeClass ? "~" : PATH_PLACEHOLDER) + quote;
  });
  // 2) 无引号扫描：起点匹配后跨空格延伸（后续段仍像路径才继续）。
  const startRe = new RegExp(ABS_PATH_SOURCE, "g");
  let result = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = startRe.exec(out)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    for (;;) {
      const rest = out.slice(end);
      const spaces = /^ +/.exec(rest);
      if (!spaces) break;
      const segment = PATH_SEGMENT_RE.exec(rest.slice(spaces[0].length));
      if (!segment || !looksLikePathContinuation(segment[0])) break;
      end += spaces[0].length + segment[0].length;
    }
    const span = out.slice(start, end);
    const homeClass = isHomeClassPath(span, home);
    if (mode === "home" && !homeClass) {
      startRe.lastIndex = end;
      continue;
    }
    result += out.slice(last, start) + (homeClass ? "~" : PATH_PLACEHOLDER);
    last = end;
    startRe.lastIndex = end;
  }
  return result + out.slice(last);
}

/**
 * 日志级主目录脱敏（DSH-02 起，140-A 补充升级为整段遮罩）：主目录类绝对路径整段归一 `~`
 * （含引号整段、无引号跨空格、UNC/\\?\ 主目录形态、file:// 主目录形态、全角硬边界）；
 * 非主目录绝对路径保留用于排障。homeDir 可注入供确定性单测。
 * 注意：本函数绝不并入 redactLogSecrets / sanitizeLogText 全局漏斗——Windows 下
 * os.tmpdir() 位于 os.homedir() 内部，全局改写会误伤既有测试对临时目录路径的断言。
 */
export function redactHomePath(text: string, homeDir?: string): string {
  return redactPathsCore(text, homeDir, "home");
}

/**
 * 显示级全路径脱敏（140-A 补充）：全部绝对路径整段遮罩（主目录类 `~`，其余 `[路径已隐藏]`），
 * 用于界面/工具返回/RPC 抛错与展示字段。正常 URL、MIME、相对斜杠、命令与纯中文不误伤；幂等。
 */
export function redactAbsolutePaths(text: string, homeDir?: string): string {
  return redactPathsCore(text, homeDir, "all");
}
