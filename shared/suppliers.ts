import { z } from "zod";
import { MODEL_THINKING_ORDER } from "./settings.ts";

export const REDACTED_SECRET_PLACEHOLDER = "[REDACTED]" as const;

/**
 * DeepSeek 系列判定（派单 141）：只认模型名中的独立 deepseek 族标识，大小写不敏感；
 * 允许 `deepseek`、`deepseek-v4.1-flash-1214`、`DeepSeek-V3` 及带路径/供应商前缀的写法，
 * 不把 `notdeepseek` 之类的名字误判为 DeepSeek。不含任何写死的版本号或日期。
 */
export function isDeepSeekModelName(modelName: string): boolean {
  return typeof modelName === "string" && /(?:^|[-_./:\s])deepseek(?:$|[-_./:\s\d])/i.test(modelName.trim());
}

/**
 * 千问 max 系列判定（派单 166 / R65）：按独立片段识别 `qwen<版本>-max`，大小写不敏感。
 * 允许供应商/路径前缀（前缀与 qwen 之间需有分隔符）和日期后缀（-20260101 / -2026-01-01 /
 * -2026-01 / -2026，或下划线/点分隔）；版本号是数字段（可带点分版本，如 qwen3.5-max）。
 * 不误认 qwen-plus、没有版本号的 qwen-max、notqwen4-max、qwen4-maxi，也不接受 preview/pro 等
 * 非日期后缀——升级链只认真正的千问 max 型号，绝不写死带日期的模型名。
 */
export function isQwenMaxModelName(modelName: unknown): boolean {
  if (typeof modelName !== "string") return false;
  return /^(?:.*[-_./:\s])?qwen\d+(?:\.\d+)*-max(?:[-_.]\d{4}(?:[-_.]\d{1,2}){0,2}|[-_.]?\d{8})?$/i.test(modelName.trim());
}

function tokenizeNaturalName(value: string): string[] {
  return value.toLowerCase().match(/\d+|\D+/g) ?? [];
}

/** Natural ascending comparison: numeric runs compare as numbers, text runs lexicographically. */
function naturalCompareNames(left: string, right: string): number {
  const a = tokenizeNaturalName(left);
  const b = tokenizeNaturalName(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const xn = x.replace(/^0+(?=\d)/, "");
      const yn = y.replace(/^0+(?=\d)/, "");
      if (xn.length !== yn.length) return xn.length - yn.length;
      if (xn !== yn) return xn < yn ? -1 : 1;
      continue;
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  // Case-only differences still get a deterministic order independent of catalog order.
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Sort comparator for auto-updating DeepSeek model names: negative means `left` is newer /
 * preferred and should come first. Numeric runs compare naturally, so v4.10 > v4.9 and
 * v4.1-flash-1214 > v4.1-flash-1017; a higher dotted version always wins over an older one,
 * and a trailing build/date stamp breaks ties within the same version. The rule is total,
 * deterministic and independent of the live catalog's enumeration order.
 */
export function compareDeepSeekModelNames(left: string, right: string): number {
  const ascending = naturalCompareNames(left, right);
  return ascending === 0 ? 0 : -ascending;
}

/**
 * 禁止出现在会被拼入提示词、工具描述、通知等配置来源字符串中的字符：
 * 换行（\r、\n）、所有 ASCII/Latin-1 控制字符、反引号。
 * 这些字符会破坏 prompt 结构或被利用为注入向量。
 */
export const PROMPT_CONFIG_TEXT_PATTERN = /[\r\n\u0000-\u001F\u007F-\u009F`]/;

export function hasPromptConfigBoundaryChars(value: string): boolean {
  return PROMPT_CONFIG_TEXT_PATTERN.test(value);
}

const SENSITIVE_SEGMENTS = new Set([
  "secret",
  "secrets",
  "password",
  "passwd",
  "pwd",
  "credential",
  "credentials",
  "cookie",
  "cookies",
  "signature",
  "sig",
  "apikey",
  "authtoken",
  "accesstoken",
  "auth",
  "authentication",
  "authorization",
  "bearer",
  "jwt",
  "oauth",
  "session",
  "sessionid",
  "csrf",
  "xsrf",
  "csrftoken",
  "xsrftoken",
]);

const EXACT_HEADER_WHITELIST = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "x-session-id",
  "x-api-secret",
  "x-api-password",
  "x-credential",
  "x-signature",
  "x-goog-signature",
]);

const MEASURE_SEGMENTS = new Set(["max", "count", "limit", "usage", "budget", "window"]);

export function isSecretBearingHeaderName(name: string): boolean {
  const normalized = name
    .trim()
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
  if (EXACT_HEADER_WHITELIST.has(normalized)) return true;
  const segments = normalized.split(/[-_.\s]+/).filter((s) => s.length > 0);
  let hasSingleToken = false;
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) return true;
    if (segment === "key" || segment === "keys") return true;
    if (segment === "token") hasSingleToken = true;
  }
  if (hasSingleToken) {
    const hasMeasure = segments.some((s) => MEASURE_SEGMENTS.has(s));
    if (!hasMeasure) return true;
  }
  return false;
}

export function redactSecretHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key] = isSecretBearingHeaderName(key) && value.trim().length > 0 ? REDACTED_SECRET_PLACEHOLDER : value;
  }
  return result;
}

/**
 * Origin equality (protocol + host + port), the single criterion for credential/header reuse
 * across save, import and fetch/test. Path/query differences do not change the origin; invalid
 * URLs are never considered equal.
 */
export function sameUrlOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * 240-O R106 D3: supplier custom request headers are validated with the same rules Node's HTTP
 * client enforces (`validateHeaderName` / `validateHeaderValue`), shared by the editor, store
 * save/import and the server-side request entry points so an illegal header can neither be saved
 * nor turn into a synchronous `http.request` throw at request time.
 * - Header name: RFC 9110 token, i.e. `[!#$%&'*+\-.^_`|~0-9A-Za-z]+`.
 * - Header value: only HTAB (0x09), visible ASCII/space (0x20-0x7E) and obs-text bytes (0x80-0xFF).
 */
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_HEADER_VALUE_PATTERN = /^[\t\x20-\x7e\x80-\xff]*$/;

export function isValidHttpHeaderName(name: string): boolean {
  return typeof name === "string" && HTTP_HEADER_NAME_PATTERN.test(name);
}

export function isValidHttpHeaderValue(value: string): boolean {
  return typeof value === "string" && HTTP_HEADER_VALUE_PATTERN.test(value);
}

export interface InvalidHttpHeader {
  name: string;
  reason: "invalid_name" | "invalid_value";
}

export function findInvalidHttpHeaders(headers: Readonly<Record<string, string | readonly string[]>>): InvalidHttpHeader[] {
  const invalid: InvalidHttpHeader[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (!isValidHttpHeaderName(name)) {
      invalid.push({ name, reason: "invalid_name" });
    } else if (typeof value === "string" ? !isValidHttpHeaderValue(value) : !Array.isArray(value) || value.some((part) => typeof part !== "string" || !isValidHttpHeaderValue(part))) {
      invalid.push({ name, reason: "invalid_value" });
    }
  }
  return invalid;
}

/** Names the concrete invalid headers without ever echoing a header value. */
export function describeInvalidHttpHeaders(headers: Readonly<Record<string, string | readonly string[]>>): string {
  return findInvalidHttpHeaders(headers)
    .map((item) =>
      item.reason === "invalid_name"
        ? `请求头 ${JSON.stringify(item.name)} 名称不合法（只能是 HTTP token：ASCII 字母数字与 !#$%&'*+-.^_\`|~，不能含空格、冒号、控制字符或非 ASCII 字符）`
        : `请求头 ${JSON.stringify(item.name)} 的值含非法字符（只允许 Tab、可打印 ASCII 与 Latin-1 字符，不能含换行、回车、其它控制字符或非 Latin-1 字符）`,
    )
    .join("；");
}

export function assertValidHttpHeaders(headers: Readonly<Record<string, string | readonly string[]>>): void {
  if (findInvalidHttpHeaders(headers).length === 0) return;
  throw new Error(`自定义请求头不合法：${describeInvalidHttpHeaders(headers)}。请修改或删除对应请求头后重试。`);
}

export interface RedactedHeaderResolution {
  /** Request headers after backfilling every placeholder that is allowed to resolve. */
  headers: Record<string, string>;
  /** Secret-bearing placeholder names that could NOT be backfilled (cross-origin, no previous
   *  supplier, or no real stored value). Callers apply their own policy: save rejects and lists
   *  them, import drops and counts them, fetch/test drops them. */
  unresolved: string[];
}

/**
 * P4-10: the SINGLE decision function for [REDACTED] placeholder backfill, shared by the save
 * (upsertSupplier), import (importSuppliers) and fetch/test (resolveHeadersForRequest) entries.
 * A placeholder is backfilled from the previous supplier's real header value (case-insensitive
 * name match) ONLY when the previous and next baseURL share the same origin. Explicitly typed
 * values and non-secret headers always pass through; the literal placeholder is never kept.
 */
export function resolveRedactedHeaders(
  previous: { baseURL: string; headers: Readonly<Record<string, string>> } | null,
  next: { baseURL: string; headers: Readonly<Record<string, string>> },
): RedactedHeaderResolution {
  const backfillAllowed = previous !== null && sameUrlOrigin(previous.baseURL, next.baseURL);
  const headers: Record<string, string> = {};
  const unresolved: string[] = [];
  for (const [key, value] of Object.entries(next.headers)) {
    if (value.trim() === REDACTED_SECRET_PLACEHOLDER && isSecretBearingHeaderName(key)) {
      const existingKey = backfillAllowed
        ? Object.keys(previous!.headers).find((k) => k.toLowerCase() === key.toLowerCase())
        : undefined;
      const storedValue = existingKey !== undefined ? previous!.headers[existingKey]! : undefined;
      if (storedValue && storedValue.trim() && storedValue.trim() !== REDACTED_SECRET_PLACEHOLDER) {
        headers[key] = storedValue;
      } else {
        unresolved.push(key);
      }
      continue;
    }
    headers[key] = value;
  }
  return { headers, unresolved };
}

export const COMPAT_PRESETS = ["qwen_compat", "openai_standard", "deepseek_official", "custom"] as const;
export type CompatPreset = (typeof COMPAT_PRESETS)[number];

export const SupplierCompatSchema = z.object({
  supportsDeveloperRole: z.boolean().optional(),
  supportsStore: z.boolean().optional(),
  supportsStrictMode: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  thinkingFormat: z.string().trim().min(1).optional(),
});
export type SupplierCompat = z.infer<typeof SupplierCompatSchema>;

export function compatForPreset(preset: CompatPreset): SupplierCompat {
  switch (preset) {
    case "qwen_compat":
      return {
        supportsDeveloperRole: false,
        supportsStore: false,
        supportsStrictMode: true,
        supportsReasoningEffort: true,
        thinkingFormat: "qwen",
      };
    case "openai_standard":
      return {
        supportsDeveloperRole: true,
        supportsStore: false,
        supportsStrictMode: true,
        supportsReasoningEffort: true,
      };
    case "deepseek_official":
      return {
        supportsDeveloperRole: false,
        supportsStore: false,
        supportsStrictMode: true,
        supportsReasoningEffort: true,
        thinkingFormat: "openai",
      };
    case "custom":
      return {
        supportsDeveloperRole: false,
        supportsStore: false,
        supportsStrictMode: true,
        supportsReasoningEffort: true,
      };
  }
}

export function detectCompatPreset(compat: SupplierCompat | undefined): CompatPreset {
  if (!compat) return "qwen_compat";
  for (const preset of ["qwen_compat", "openai_standard", "deepseek_official"] as const) {
    const template = compatForPreset(preset);
    if (
      compat.supportsDeveloperRole === template.supportsDeveloperRole &&
      compat.supportsStore === template.supportsStore &&
      compat.supportsStrictMode === template.supportsStrictMode &&
      compat.supportsReasoningEffort === template.supportsReasoningEffort &&
      (compat.thinkingFormat ?? undefined) === (template.thinkingFormat ?? undefined)
    ) {
      return preset;
    }
  }
  return "custom";
}

export const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelKey = (typeof ALL_THINKING_LEVELS)[number];

export const THINKING_LABELS: Record<string, string> = {
  off: "关闭 (off)",
  minimal: "极低 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "超高 (xhigh)",
  max: "最高 (max)",
};

export const ReasoningEffortsValueSchema = z.union([
  z.literal(false),
  z.record(
    z.string(),
    z.string().nullable().refine((value) => value === null || !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
      message: "自定义 thinking wire 值不能包含换行、控制字符或反引号",
    }),
  ),
]);
export type ReasoningEffortsValue = z.infer<typeof ReasoningEffortsValueSchema>;

/**
 * 全链路守卫：保证 maxTokens 严格小于 contextWindow。
 * - contextWindow 非法（非有限正数）时回退到合理默认 128_000。
 * - maxTokens < safeWindow：保持原合法整数（下界 256，当窗口足够大时）。
 * - maxTokens >= safeWindow：钳制为 floor(safeWindow / 2)（下界 256，当窗口足够大时）。
 *   对任何 >= 1024 的 contextWindow 都严格满足 maxTokens < contextWindow。
 * - 当 1 < contextWindow < 1024 时返回严格小于 safeWindow 的值（下界 1）。
 * - 当 contextWindow <= 1 时返回 0。
 */
export function clampMaxTokensForContextWindow(contextWindow: number, maxTokens: number): number {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.trunc(contextWindow) : 128_000;
  const truncatedMax = Number.isFinite(maxTokens) ? Math.trunc(maxTokens) : 0;
  if (safeWindow <= 1) return 0;
  if (safeWindow < 1024) {
    return Math.min(Math.max(1, truncatedMax), Math.max(1, safeWindow - 1));
  }
  if (truncatedMax >= safeWindow) {
    return Math.max(256, Math.floor(safeWindow / 2));
  }
  return Math.max(256, truncatedMax);
}

const ManagedModelConfigObjectSchema = z.object({
  id: z.string().trim().min(1).refine((value) => !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
    message: "模型 ID 不能包含换行、控制字符或反引号",
  }),
  name: z.string().trim().min(1).refine((value) => !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
    message: "模型名称不能包含换行、控制字符或反引号",
  }),
  contextWindow: z.number().int().min(1024).max(10_000_000).default(128_000),
  maxTokens: z.number().int().min(256).max(2_000_000).default(16_384),
  input: z.array(z.enum(["text", "image"])).min(1).default(["text"]),
  reasoningEfforts: ReasoningEffortsValueSchema.default(() => ({ off: null, low: "low", medium: "medium", high: "high" })),
});

// 加载旧配置 / 导入时自动自愈：任何 maxTokens >= contextWindow 的模型在 parse 阶段即被钳制。
export const ManagedModelConfigSchema = ManagedModelConfigObjectSchema.transform((m) => ({
  ...m,
  maxTokens: clampMaxTokensForContextWindow(m.contextWindow, m.maxTokens),
}));
export type ManagedModelConfig = z.infer<typeof ManagedModelConfigSchema>;

export interface OfficialThinkingProfile {
  matched: boolean;
  sourceLabel: string;
  supportsReasoning: boolean;
  supportedLevels: readonly ThinkingLevelKey[];
  defaultSelectedLevels: readonly ThinkingLevelKey[];
  note?: string;
}

const THINKING_SET = new Set<string>(ALL_THINKING_LEVELS);

function sortLevels(levels: Iterable<ThinkingLevelKey>): ThinkingLevelKey[] {
  const unique = new Set<ThinkingLevelKey>(levels);
  return ALL_THINKING_LEVELS.filter((lvl) => unique.has(lvl));
}

export function inferOfficialThinkingProfile(modelId: string): OfficialThinkingProfile {
  const id = modelId.trim();
  if (/^deepseek-v4/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "DeepSeek V4 系列",
      supportsReasoning: true,
      supportedLevels: ["off", "low", "high", "max"],
      defaultSelectedLevels: ["off", "low", "high", "max"],
    };
  }
  if (/^deepseek-(?:reasoner|r1)/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "DeepSeek Reasoner / R1",
      supportsReasoning: true,
      supportedLevels: ["off", "low", "medium", "high"],
      defaultSelectedLevels: ["off", "low", "medium", "high"],
    };
  }
  if (/^deepseek-chat/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "DeepSeek Chat（非思考模型）",
      supportsReasoning: false,
      supportedLevels: [],
      defaultSelectedLevels: [],
    };
  }
  if (/^qwen4-max/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "Qwen4-Max（百炼官方）",
      supportsReasoning: true,
      // R44（派单 131-C）：供应商对 qwen4-max 传 minimal 实测返回 HTTP 400
      // （level "minimal" not supported, valid levels: low, medium, high），官方档位移除 minimal。
      supportedLevels: ["off", "low", "medium", "high", "xhigh", "max"],
      defaultSelectedLevels: ["off", "low", "high", "xhigh"],
      note: "支持 off / low / medium / high / xhigh / max（不支持 minimal）",
    };
  }
  if (/^(?:qwen-(?:audio|image)|wan\d)/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "音视频/图像专用模型（无思考档位）",
      supportsReasoning: false,
      supportedLevels: [],
      defaultSelectedLevels: [],
    };
  }
  if (/^qwen/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "Qwen 系列（百炼官方）",
      supportsReasoning: true,
      supportedLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultSelectedLevels: ["off", "low", "medium", "high"],
    };
  }
  if (/^glm-5\.4/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "GLM-5.4（Z.ai / 百炼）",
      supportsReasoning: true,
      supportedLevels: ["low", "high", "max"],
      defaultSelectedLevels: ["low", "high", "max"],
      note: "仅支持 low / high / max 且始终开启思考（不支持关闭思考或 medium）",
    };
  }
  if (/^glm-5/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "GLM-5 系列",
      supportsReasoning: true,
      supportedLevels: ["off", "low", "medium", "high", "max"],
      defaultSelectedLevels: ["off", "low", "medium", "high"],
    };
  }
  if (/^kimi-k(?:2\.7|3)/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "Kimi K2.7 / K3 系列",
      supportsReasoning: true,
      supportedLevels: ["off", "low", "medium", "high", "max"],
      defaultSelectedLevels: ["off", "low", "high", "max"],
    };
  }
  if (/^kimi-k2/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "Kimi K2 系列",
      supportsReasoning: true,
      supportedLevels: ["off", "low", "medium", "high", "max"],
      defaultSelectedLevels: ["off", "low", "medium", "high"],
    };
  }
  if (/^minimax-m2/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "MiniMax M2 系列",
      supportsReasoning: true,
      supportedLevels: ["off", "low", "medium", "high"],
      defaultSelectedLevels: ["off", "low", "medium", "high"],
    };
  }
  if (/^(?:o\d+|gpt-[56])/i.test(id)) {
    return {
      matched: true,
      sourceLabel: "OpenAI 推理系列",
      supportsReasoning: true,
      supportedLevels: ["minimal", "low", "medium", "high", "xhigh"],
      defaultSelectedLevels: ["low", "medium", "high"],
    };
  }
  return {
    matched: false,
    sourceLabel: "通用 OpenAI 兼容推测",
    supportsReasoning: true,
    supportedLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultSelectedLevels: ["off", "low", "medium", "high"],
  };
}

export function reasoningEffortsFromLevels(levels: readonly ThinkingLevelKey[]): ReasoningEffortsValue {
  const ordered = sortLevels(levels.filter((lvl) => THINKING_SET.has(lvl)));
  const hasThinking = ordered.some((lvl) => lvl !== "off");
  if (!hasThinking) {
    return false;
  }
  const out: Record<string, string | null> = {};
  for (const level of ordered) {
    out[level] = level === "off" ? null : level;
  }
  return out;
}

export function selectedThinkingLevels(efforts: ReasoningEffortsValue): ThinkingLevelKey[] {
  if (efforts === false) return [];
  return ALL_THINKING_LEVELS.filter((level) => Object.hasOwn(efforts, level));
}

export function normalizeReasoningEffortsForDsh(efforts: ReasoningEffortsValue): ReasoningEffortsValue {
  if (efforts === false) return false;
  const normalized: Record<string, string | null> = {};
  let hasNonOff = false;
  for (const level of ALL_THINKING_LEVELS) {
    if (!Object.hasOwn(efforts, level)) continue;
    const wire = efforts[level];
    if (level === "off") {
      normalized.off = typeof wire === "string" && wire.trim() ? wire.trim() : null;
    } else {
      const cleanWire = typeof wire === "string" && wire.trim() ? wire.trim() : "";
      if (cleanWire) {
        normalized[level] = cleanWire;
        hasNonOff = true;
      }
    }
  }
  return hasNonOff ? normalized : false;
}

export function cloneReasoningEfforts(efforts: ReasoningEffortsValue): ReasoningEffortsValue {
  return efforts === false ? false : { ...efforts };
}

export const ManagedSupplierConfigSchema = z.object({
  id: z.string().trim().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "供应商 ID 仅支持英文、数字、点、下划线和短横线"),
  displayName: z.string().trim().min(1, "请填写供应商名称").max(80).refine((value) => !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
    message: "供应商名称不能包含换行、控制字符或反引号",
  }),
  enabled: z.boolean().default(true),
  api: z.literal("openai-completions").default("openai-completions"),
  baseURL: z
    .string()
    .trim()
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "Base URL 必须是有效的 http:// 或 https:// 地址"),
  compatPreset: z.enum(COMPAT_PRESETS).default("qwen_compat"),
  compat: SupplierCompatSchema.default(() => compatForPreset("qwen_compat")),
  headers: z.record(z.string(), z.string()).default({}),
  models: z.array(ManagedModelConfigSchema).default([]),
  apiKeyEnv: z
    .string()
    .trim()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "环境变量名必须是合法标识符")
    .optional(),
});
export type ManagedSupplierConfig = z.infer<typeof ManagedSupplierConfigSchema>;

const routingRoleText = (label: string) =>
  z.string().trim().default("").refine((value) => !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
    message: `${label}不能包含换行、控制字符或反引号`,
  });

const schedulingModelText = z
  .string()
  .trim()
  .default("")
  .refine((value) => !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
    message: "调度模型不能包含换行、控制字符或反引号",
  })
  .refine((value) => value === "" || isDeepSeekModelName(value), {
    message: "调度模型只能选择 DeepSeek 系列模型",
  });

/**
 * 供应商注册表的持久化路由字段（派单 141）。
 * - `defaultModel/fastModel/complexModel` 是历史持久化字段，继续原样读取、导出，不迁移、不丢弃；
 *   其中 `defaultModel` 仍是手动新建托管 DSH 会话的默认模型来源，行为保持不变。
 * - `schedulingModel` 是新增的专用调度模型选择：只允许空（自动）或 DeepSeek 系列模型名，
 *   仅由 dsh_dispatch / dsh_followup / 切源与恢复路径使用。旧文档缺失该字段时默认空（自动）。
 */
export const RoutingRolesSchema = z.object({
  defaultModel: routingRoleText("默认模型"),
  fastModel: routingRoleText("快速模型"),
  complexModel: routingRoleText("复杂模型"),
  schedulingModel: schedulingModelText,
});
export type RoutingRoles = z.infer<typeof RoutingRolesSchema>;

/** RPC 更新入参：每个字段都可省略，省略表示保留已存值（兼容旧三字段客户端与旧导出包）。 */
export const RoutingRolesUpdateSchema = z.object({
  defaultModel: routingRoleText("默认模型").optional(),
  fastModel: routingRoleText("快速模型").optional(),
  complexModel: routingRoleText("复杂模型").optional(),
  schedulingModel: z
    .string()
    .trim()
    .refine((value) => !PROMPT_CONFIG_TEXT_PATTERN.test(value), {
      message: "调度模型不能包含换行、控制字符或反引号",
    })
    .refine((value) => value === "" || isDeepSeekModelName(value), {
      message: "调度模型只能选择 DeepSeek 系列模型",
    })
    .optional(),
});
export type RoutingRolesUpdate = z.infer<typeof RoutingRolesUpdateSchema>;

export const SupplierRegistryDocumentSchema = z.object({
  version: z.literal(1).default(1),
  suppliers: z.array(ManagedSupplierConfigSchema).default([]),
  routingRoles: RoutingRolesSchema.default({ defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" }),
});
export type SupplierRegistryDocument = z.infer<typeof SupplierRegistryDocumentSchema>;

export const SupplierPublicViewSchema = ManagedSupplierConfigSchema.extend({
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string().nullable(),
});
export type SupplierPublicView = z.infer<typeof SupplierPublicViewSchema>;

export const DiscoveredModelSchema = ManagedModelConfigObjectSchema.extend({
  presetMatched: z.boolean(),
}).transform((m) => ({
  ...m,
  maxTokens: clampMaxTokensForContextWindow(m.contextWindow, m.maxTokens),
}));
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

export const SupplierExportBundleSchema = z.object({
  version: z.literal(1).default(1),
  exportedAt: z.number(),
  includeSecrets: z.boolean().default(false),
  suppliers: z.array(ManagedSupplierConfigSchema),
  routingRoles: RoutingRolesSchema.default({ defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" }),
  secrets: z.record(z.string(), z.string()).optional(),
});
export type SupplierExportBundle = z.infer<typeof SupplierExportBundleSchema>;

export function emptySupplierRegistryDocument(): SupplierRegistryDocument {
  return SupplierRegistryDocumentSchema.parse({});
}

export function slugifySupplierId(raw: string, existingIds?: Iterable<string>): string {
  const taken = new Set(Array.from(existingIds ?? [], (id) => id.toLowerCase()));
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "");
  const base = ascii || "provider";
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

export function maskApiKey(secret: string | null | undefined): string | null {
  const trimmed = secret?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function dshCredentialRefForSupplier(supplierId: string): string {
  const normalized = supplierId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `DSH_ORCH_${normalized || "PROVIDER"}`;
}

function shortDeterministicHashHex(input: string): string {
  // Pure-JS FNV-1a 32-bit hash so shared/suppliers.ts stays runtime-agnostic (safe for React Native bundles).
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6).toUpperCase();
}

/**
 * 为每个供应商解析最终使用的 DSH 凭证引用名。
 * - 优先使用 supplier.apiKeyEnv；否则按 supplier.id 自动生成 DSH_ORCH_<NORMALIZED>。
 * - 当多个供应商共享同一个基础 ref 名称且 apiKeyEnv 未手动统一时，为每个碰撞项追加
 *   `_` + 确定性 6 位大写十六进制短哈希，生成唯一 ref。
 * - 无碰撞时保持原 DSH_ORCH_<NORMALIZED> 不变，保证 100% 向后兼容。
 */
export function resolveSupplierCredentialRefs(
  suppliers: readonly Pick<ManagedSupplierConfig, "id" | "apiKeyEnv">[],
): Map<string, string> {
  const baseRefsToIds = new Map<string, string[]>();
  for (const supplier of suppliers) {
    const baseRef = supplier.apiKeyEnv?.trim() || dshCredentialRefForSupplier(supplier.id);
    const list = baseRefsToIds.get(baseRef) ?? [];
    list.push(supplier.id);
    baseRefsToIds.set(baseRef, list);
  }

  const result = new Map<string, string>();
  for (const supplier of suppliers) {
    const baseRef = supplier.apiKeyEnv?.trim() || dshCredentialRefForSupplier(supplier.id);
    const group = baseRefsToIds.get(baseRef)!;
    const manuallyUnified =
      group.length > 1 &&
      group.every((supplierId) => suppliers.find((s) => s.id === supplierId)?.apiKeyEnv?.trim() === baseRef);
    if (group.length > 1 && !manuallyUnified) {
      const hash = shortDeterministicHashHex(supplier.id);
      result.set(supplier.id, `${baseRef}_${hash}`);
    } else {
      result.set(supplier.id, baseRef);
    }
  }
  return result;
}

function positiveInt(value: unknown): number | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

export function inferModelDefaults(modelId: string, remoteMeta?: Record<string, unknown>): DiscoveredModel {
  const cleanId = modelId.trim();
  const profile = inferOfficialThinkingProfile(cleanId);
  let contextWindow = 128_000;
  let maxTokens = 16_384;
  let input: ("text" | "image")[] = ["text"];

  if (/^deepseek-v4(?:\.\d+)?-flash/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 384_000;
    input = ["text", "image"];
  } else if (/^deepseek-v4(?:\.\d+)?-pro/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 262_144;
    input = ["text", "image"];
  } else if (/^deepseek-reasoner/i.test(cleanId)) {
    contextWindow = 128_000;
    maxTokens = 65_536;
    input = ["text"];
  } else if (/^deepseek-chat/i.test(cleanId)) {
    contextWindow = 128_000;
    maxTokens = 8_192;
    input = ["text"];
  } else if (/^(?:qwen-(?:audio|image)|wan\d)/i.test(cleanId)) {
    contextWindow = 128_000;
    maxTokens = 8_192;
    input = ["text", "image"];
  } else if (/^qwen4-max/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 262_144;
    input = ["text", "image"];
  } else if (/^qwen/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 131_072;
    input = ["text", "image"];
  } else if (/^glm-5/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 131_072;
    input = /glm-5\.3/i.test(cleanId) ? ["text"] : ["text", "image"];
  } else if (/^kimi-k2/i.test(cleanId)) {
    contextWindow = 262_144;
    maxTokens = 65_536;
    input = ["text", "image"];
  } else if (/^minimax-m2/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 131_072;
    input = ["text"];
  }

  if (remoteMeta) {
    const remoteContext =
      positiveInt(remoteMeta.contextWindow) ??
      positiveInt(remoteMeta.context_window) ??
      positiveInt(remoteMeta.context_length);
    if (remoteContext !== null && remoteContext >= 1024 && remoteContext <= 10_000_000) {
      contextWindow = remoteContext;
    }
    const remoteMax =
      positiveInt(remoteMeta.maxTokens) ??
      positiveInt(remoteMeta.max_tokens) ??
      positiveInt(remoteMeta.max_completion_tokens);
    if (remoteMax !== null && remoteMax >= 256 && remoteMax <= 2_000_000) {
      maxTokens = remoteMax;
    }
  }

  // remoteMeta 覆盖后统一守卫，确保任何来源都满足 maxTokens < contextWindow。
  maxTokens = clampMaxTokensForContextWindow(contextWindow, maxTokens);

  return {
    id: cleanId,
    name: cleanId,
    contextWindow,
    maxTokens,
    input,
    reasoningEfforts: reasoningEffortsFromLevels(profile.defaultSelectedLevels),
    presetMatched: profile.matched,
  };
}

export function modelThinkingOptions(model: Pick<ManagedModelConfig, "reasoningEfforts">): { id: string; label: string }[] {
  // dsh 0.3.0 exposes no `thought_level` for non-thinking models (`reasoningEfforts: false`),
  // so the managed catalog advertises no thinking options for them (not even an `off` tier).
  if (model.reasoningEfforts === false) {
    return [];
  }
  const keys = Object.keys(model.reasoningEfforts ?? {});
  const ordered = [...keys].sort((left, right) => {
    const rankLeft = (MODEL_THINKING_ORDER as readonly string[]).indexOf(left);
    const rankRight = (MODEL_THINKING_ORDER as readonly string[]).indexOf(right);
    if (rankLeft === -1 && rankRight === -1) return left.localeCompare(right);
    if (rankLeft === -1) return 1;
    if (rankRight === -1) return -1;
    return rankLeft - rankRight;
  });
  return ordered
    .filter((id) => id.trim().length > 0)
    .map((id) => ({ id, label: THINKING_LABELS[id] ?? id }));
}
