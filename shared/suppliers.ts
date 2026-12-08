import { z } from "zod";
import { MODEL_THINKING_ORDER } from "./settings.ts";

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

export const THINKING_LABELS: Record<string, string> = {
  off: "关闭 (off)",
  minimal: "极低 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "超高 (xhigh)",
  max: "最高 (max)",
};

export const ManagedModelConfigSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  contextWindow: z.number().int().min(1024).max(10_000_000).default(128_000),
  maxTokens: z.number().int().min(256).max(2_000_000).default(16_384),
  input: z.array(z.enum(["text", "image"])).min(1).default(["text"]),
  reasoningEfforts: z
    .record(z.string(), z.string().nullable())
    .default(() => ({ off: null, low: "low", medium: "medium", high: "high" })),
});
export type ManagedModelConfig = z.infer<typeof ManagedModelConfigSchema>;

export const ManagedSupplierConfigSchema = z.object({
  id: z.string().trim().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "供应商 ID 仅支持英文、数字、点、下划线和短横线"),
  displayName: z.string().trim().min(1, "请填写供应商名称").max(80),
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

export const RoutingRolesSchema = z.object({
  defaultModel: z.string().trim().default(""),
  fastModel: z.string().trim().default(""),
  complexModel: z.string().trim().default(""),
});
export type RoutingRoles = z.infer<typeof RoutingRolesSchema>;

export const SupplierRegistryDocumentSchema = z.object({
  version: z.literal(1).default(1),
  suppliers: z.array(ManagedSupplierConfigSchema).default([]),
  routingRoles: RoutingRolesSchema.default({ defaultModel: "", fastModel: "", complexModel: "" }),
});
export type SupplierRegistryDocument = z.infer<typeof SupplierRegistryDocumentSchema>;

export const SupplierPublicViewSchema = ManagedSupplierConfigSchema.extend({
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string().nullable(),
});
export type SupplierPublicView = z.infer<typeof SupplierPublicViewSchema>;

export const DiscoveredModelSchema = ManagedModelConfigSchema.extend({
  presetMatched: z.boolean(),
});
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

export const SupplierExportBundleSchema = z.object({
  version: z.literal(1).default(1),
  exportedAt: z.number(),
  includeSecrets: z.boolean().default(false),
  suppliers: z.array(ManagedSupplierConfigSchema),
  routingRoles: RoutingRolesSchema.default({ defaultModel: "", fastModel: "", complexModel: "" }),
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

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

export function inferModelDefaults(modelId: string, remoteMeta?: Record<string, unknown>): DiscoveredModel {
  const cleanId = modelId.trim();
  let contextWindow = 128_000;
  let maxTokens = 16_384;
  let input: ("text" | "image")[] = ["text"];
  let reasoningEfforts: Record<string, string | null> = {
    off: null,
    low: "low",
    medium: "medium",
    high: "high",
  };
  let presetMatched = true;

  if (/deepseek-v4(?:\.\d+)?-flash/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 384_000;
    input = ["text", "image"];
    reasoningEfforts = { off: null, low: "low", high: "high", max: "max" };
  } else if (/^deepseek-reasoner/i.test(cleanId)) {
    contextWindow = 128_000;
    maxTokens = 65_536;
    input = ["text"];
    reasoningEfforts = { off: null, low: "low", medium: "medium", high: "high" };
  } else if (/^deepseek-chat/i.test(cleanId)) {
    contextWindow = 128_000;
    maxTokens = 8_192;
    input = ["text"];
    reasoningEfforts = { off: null };
  } else if (/^qwen4-max/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 262_144;
    input = ["text", "image"];
    reasoningEfforts = { off: null, low: "low", high: "high", xhigh: "xhigh" };
  } else if (/^qwen/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 131_072;
    input = ["text", "image"];
    reasoningEfforts = { off: null, low: "low", medium: "medium", high: "high" };
  } else if (/^glm-5/i.test(cleanId)) {
    contextWindow = 1_000_000;
    maxTokens = 131_072;
    input = /glm-5\.3/i.test(cleanId) ? ["text"] : ["text", "image"];
    reasoningEfforts = { off: null, low: "low", medium: "medium", high: "high" };
  } else if (/^kimi-k2/i.test(cleanId)) {
    contextWindow = 262_144;
    maxTokens = 262_144;
    input = ["text", "image"];
    reasoningEfforts = { off: null, low: "low", medium: "medium", high: "high" };
  } else {
    presetMatched = false;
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

  return {
    id: cleanId,
    name: cleanId,
    contextWindow,
    maxTokens,
    input,
    reasoningEfforts,
    presetMatched,
  };
}

export function modelThinkingOptions(model: Pick<ManagedModelConfig, "reasoningEfforts">): { id: string; label: string }[] {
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
