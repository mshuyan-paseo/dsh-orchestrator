import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Ascending reasoning effort advertised by DSH / llm-pi-ai, from lowest to highest. */
export const MODEL_THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const DELEGATION_MODES = ["cost_first", "balanced", "heavy_only"] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

/**
 * 调度模型族（派单 141）：DSH 调度只允许 DeepSeek 系列，具体模型名从实时目录解析，
 * 不写死任何带日期后缀的版本名。此常量仅作“期望的 DeepSeek 族”标识与无模型时的错误目标名。
 */
export const SCHEDULING_MODEL_FAMILY = "deepseek";
/** 旧调度默认常量名保留导出以兼容调用方；语义已收敛为 DeepSeek 族标识。 */
export const DEFAULT_TARGET_MODEL = SCHEDULING_MODEL_FAMILY;

/**
 * 手动新建 DSH 会话（非调度子代理）沿用的历史默认模型：`routingRoles.defaultModel`
 * 为空且目录中存在该模型时，托管目录仍把它标记为默认。调度器不再读取它作为目标模型。
 */
export const LEGACY_MANUAL_DEFAULT_MODEL = "qwen4-max";

/** 调度任务省略推理等级时的默认值（派单 141）：high，模型未声明时取最接近的已声明档。 */
export const DEFAULT_THINKING_OPTION: ThinkingLevel = "high";
/** 手动会话省略/auto 时仍沿用原有语义：自动取所选模型最高档，不随调度默认值变化。 */
export const DEFAULT_MANUAL_THINKING_OPTION: ThinkingLevel = "auto";

/**
 * 两仓唯一共用的推理分级文字（派单 154-A / F-154A-01）：只描述任务复杂度→档位，以及声明了推理档位的
 * 模型未声明目标档位时的映射（对应 resolveSchedulingThinkingOption：在已声明且属于官方顺序的档位中取
 * 距离最近者，等距取更高档；明确不支持推理的模型返回 null、不启用推理，不在此映射范围）。本段不含任何
 * 入口的省略/auto 默认语义。dsh-orchestrator 的提示词/工具描述与 cross-host-orchestrator 的渲染文字
 * 逐字使用本段；两仓测试对实际导出/实际渲染出的本段文字计算同一个固定 SHA-256（ee9d89c6…34c88d8e）并比对。
 */
export const SCHEDULING_THINKING_TIERS =
  "范围明确的只读检索、机械修改用 low 或 high；方案已定的实现、写测、常规排障用 high；根因不明的疑难、并发与状态机、架构决策、高风险评审用 max；拿不准用 high；模型未声明想要的档位时取最接近的已声明档。";

/**
 * 派发入口专属默认语义（派单 154-A / F-154A-01）：仅通过 dsh_dispatch 派发、经本机插件调度的任务省略
 * thinkingOptionId 时默认 high。只允许拼入 dsh_dispatch 的提示词与工具描述；不得进入 dsh_followup（省略
 * 沿用原任务等级）或 cross-host-orchestrator（手动 create_agent 省略/auto 会落到模型最高档而非 high）。
 */
export const SCHEDULING_DISPATCH_DEFAULT_SEMANTICS = "通过 dsh_dispatch 派发时省略则默认 high。";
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
