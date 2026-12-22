// 派单 140-A（DSH-F1，audit-138-z1）：RPC/工具注册边界的统一脱敏收口。
//
// 宿主透传契约（第一手源码：Paseo 0.22.2 app.asar 内
// node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js:19-21/:850）：
// describeError 只取 error.message 原样经 {type:"error"} 发往客户端，客户端 toast 逐字渲染。
// 因此含主目录路径的 fs 错误必须在插件侧离开注册边界前归一，不能依赖宿主。
//
// 统一做法（派单 140-A「脱敏类立项的统一做法」）：
// - 抛错在注册边界统一包装（wrapPluginHandler），不在每个 handler 里各写一遍；
// - 包装保留错误类型（name）、错误码（code）与固定文案；取消类错误原样透传，不得变成普通失败；
// - 顺序固定为先脱敏、后截断（截断只发生在既有 cap 处，本模块不新增截断）；
// - store 内部仍保留原始错误供程序判断，本模块只处理离开边界的副本，绝不改写原错误对象；
// - 功能数据（会被回传或用于操作的路径/id）不经本模块——成功返回中的展示文本用
//   sanitizeDisplayText 在构造点收口，导出 bundle 等功能字段原样保留。

import { preserveDiagnosticCodes, redactAbsolutePaths, redactLogSecrets } from "./log-sanitize.ts";

/** 标记已走统一脱敏包装的 handler；契约测试据此让「新增 RPC 未走包装」自动变红。 */
export const RPC_BOUNDARY_MARKER = Symbol("dsh-orchestrator.rpc-boundary-sanitized");

const CANCELLATION_NAMES = new Set(["AbortError", "CanceledError", "CancelledError"]);
const CANCELLATION_CODES = new Set(["ABORT_ERR", "ERR_CANCELED", "ECANCELLED"]);

/** 取消类错误判定：name/code 任一命中即视为取消（对齐 SDK toRequestAbortError 与 engine isAbortError）。 */
export function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  if (typeof candidate.name === "string" && CANCELLATION_NAMES.has(candidate.name)) return true;
  if (typeof candidate.code === "string" && CANCELLATION_CODES.has(candidate.code.toUpperCase())) return true;
  return false;
}

/** 先脱敏（全部绝对路径 + 凭据形状）、不截断的显示级漏斗；用于 warning/error 等成功返回展示字段与 RPC 抛错。 */
export function sanitizeDisplayText(text: string): string {
  return preserveDiagnosticCodes(text, redactLogSecrets(redactAbsolutePaths(text)));
}

/**
 * 边界抛错收口：取消类错误原样返回（保留对象身份）；其余错误返回脱敏副本，
 * 保留 name/code 供宿主/客户端判断；文本未变化时返回原对象（保留错误类身份）。
 * 绝不修改入参错误对象——store 内部仍持有原始错误供程序判断。
 */
export function sanitizeRpcError(error: unknown): unknown {
  if (isCancellationError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const clean = sanitizeDisplayText(message);
  if (!(error instanceof Error)) return new Error(clean);
  if (clean === message) return error;
  const wrapped = new Error(clean);
  wrapped.name = error.name;
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined) (wrapped as NodeJS.ErrnoException).code = code;
  return wrapped;
}

type AnyHandler = (input: any, context: any) => any;

/**
 * 统一包装 RPC/订阅 handler：抛错经 sanitizeRpcError 收口后重抛；成功值原样透传。
 * 包装函数携带 RPC_BOUNDARY_MARKER，契约测试枚举全部契约断言标记在位。
 * 泛型 H 保留原 handler 的完整签名（输入/上下文/返回类型不丢失）；注册侧由
 * handleSanitized（SDK handle 同型）提供契约上下文类型。
 */
export function wrapPluginHandler<H extends AnyHandler>(handler: H): H {
  const wrapped = async (input: any, context: any): Promise<unknown> => {
    try {
      return await handler(input, context);
    } catch (error) {
      throw sanitizeRpcError(error);
    }
  };
  (wrapped as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER] = true;
  return wrapped as unknown as H;
}
