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

/**
 * Settings decomposition (v0.7.2): `enabled` stays the master switch with its historical
 * semantics; the two sub-switches default to true so an old persisted document that never
 * set them behaves exactly like before (enabled=true → everything on, enabled=false → all
 * orchestration off). Effective gates:
 * - delegation (agent.open.before prompt injection + dsh_* tools): enabled && delegationEnabled
 * - create guard (manual-session breaker failover + thinking-level guard in
 *   agent.create.before): enabled && createGuardEnabled
 * The dsh-managed provider registration and managed-child execution base are NOT gated by
 * these switches, so a cross-host-orchestrator slave can disable local delegation injection
 * without paralyzing the execution base.
 */
export const orchestratorSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  delegationEnabled: z.boolean().default(true),
  createGuardEnabled: z.boolean().default(true),
  delegationMode: z.enum(DELEGATION_MODES).default(DEFAULT_DELEGATION_MODE),
  autoAccept: z.boolean().default(true),
  enforceManualDeepSeekHigh: z.boolean().default(true),
  supplierPriority: z.string().default(""),
  // B-DSH-2（用户拍板 2b，强制默认不启用）：原生「用量」面板的 DSH 池状态源开关。
  // 默认 false：discover() 返回 []，原生面板零条目、零拉取；修改后经设置订阅动态生效，
  // 无需重启插件。旧持久化文档未设置该字段时按默认 false 解析，行为与升级前完全一致。
  usagePanelEnabled: z.boolean().default(false),
});

export type OrchestratorSettingsValues = z.infer<typeof orchestratorSettingsSchema>;

export const DEFAULT_SETTINGS: OrchestratorSettingsValues = orchestratorSettingsSchema.parse({});

export const orchestratorSettings = defineSettings({
  id: "config",
  scope: "host",
  version: 1,
  schema: orchestratorSettingsSchema,
});
