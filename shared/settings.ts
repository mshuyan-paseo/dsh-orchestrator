import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Ascending reasoning effort advertised by DSH / llm-pi-ai, from lowest to highest. */
export const MODEL_THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const DELEGATION_MODES = ["cost_first", "balanced", "heavy_only"] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

export const DEFAULT_TARGET_MODEL = "qwen4-max";
export const DEFAULT_THINKING_OPTION: ThinkingLevel = "auto";
export const DEFAULT_DELEGATION_MODE: DelegationMode = "cost_first";

export const orchestratorSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  delegationMode: z.enum(DELEGATION_MODES).default(DEFAULT_DELEGATION_MODE),
  targetModel: z.string().trim().min(1).default(DEFAULT_TARGET_MODEL),
  thinkingOptionId: z.enum(THINKING_LEVELS).default(DEFAULT_THINKING_OPTION),
  allowDynamicModelSelection: z.boolean().default(true),
  autoAccept: z.boolean().default(true),
  enforceManualDeepSeekHigh: z.boolean().default(true),
  supplierPriority: z.string().default(""),
});

export type OrchestratorSettingsValues = z.infer<typeof orchestratorSettingsSchema>;

export const DEFAULT_SETTINGS: OrchestratorSettingsValues = orchestratorSettingsSchema.parse({});

export const orchestratorSettings = defineSettings({
  id: "config",
  scope: "host",
  version: 1,
  schema: orchestratorSettingsSchema,
});
