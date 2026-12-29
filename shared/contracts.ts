import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { THINKING_LEVELS } from "./settings.ts";
import {
  DiscoveredModelSchema,
  ManagedSupplierConfigSchema,
  RoutingRolesUpdateSchema,
  SupplierPublicViewSchema,
  SupplierRegistryDocumentSchema,
} from "./suppliers.ts";

export const BreakerStateSchema = z.enum(["closed", "open", "half-open"]);
export type BreakerState = z.infer<typeof BreakerStateSchema>;

export const TripKindSchema = z.enum(["quota", "rate_limit", "supplier_unavailable"]);
export type TripKind = z.infer<typeof TripKindSchema>;

export const AvailabilityReasonSchema = z.enum(["available", "all_exhausted", "probe_in_flight", "no_models", "degraded"]);
export type AvailabilityReason = z.infer<typeof AvailabilityReasonSchema>;

export const SupplierStatusSchema = z.object({
  modelId: z.string(),
  supplier: z.string(),
  modelName: z.string(),
  state: BreakerStateSchema,
  tripKind: TripKindSchema.nullable().default(null),
  trippedAt: z.number().nullable(),
  resetAt: z.number().nullable(),
  lastError: z.string().nullable(),
  tripCount: z.number().int().nonnegative(),
  probeInFlightJobId: z.string().nullable(),
  probeLeaseExpiresAt: z.number().nullable().optional(),
  lastSuccessAt: z.number().nullable(),
});
export type SupplierStatus = z.infer<typeof SupplierStatusSchema>;

export const JobStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "all_exhausted",
  "canceled",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** 派单 166（R65）：升级任务来源记录；原因已脱敏且不超过 500 字。 */
export const JobEscalationSchema = z.object({
  fromJobId: z.string(),
  fromModel: z.string(),
  reason: z.string(),
  at: z.number(),
});
export type JobEscalationSummary = z.infer<typeof JobEscalationSchema>;

export const JobRoundOutcomeSchema = z.enum(["completed", "failed", "all_exhausted", "canceled"]);
export const JobRoundRecordSchema = z.object({
  round: z.number().int().positive(),
  thinkingOptionId: z.string().nullable(),
  outcome: JobRoundOutcomeSchema,
  thinkingUnknown: z.boolean().optional(),
});
export type JobRoundRecordSummary = z.infer<typeof JobRoundRecordSchema>;

export const JobSummarySchema = z.object({
  jobId: z.string(),
  title: z.string(),
  parentAgentId: z.string(),
  childAgentId: z.string(),
  supplier: z.string(),
  modelId: z.string(),
  status: JobStatusSchema,
  attempts: z.number().int().nonnegative(),
  followupCount: z.number().int().nonnegative().optional(),
  // Per-job selection pinned at dispatch/follow-up. Optional so older snapshots and state files
  // without these fields keep validating; consumers fall back to the plugin settings default.
  targetModel: z.string().optional(),
  requestedThinkingOptionId: z.enum(THINKING_LEVELS).optional(),
  /** 派单 166（R65）：升级任务的来源、换模型原因；结局见 status / followupCount / rounds。 */
  escalation: JobEscalationSchema.optional(),
  /** 240-O R106 D6: newer task that replaced a never-run escalation attempt. */
  replacedBy: z.string().optional(),
  /** 派单 166（R65）：逐轮实际推理等级与结局；旧记录无此字段。 */
  rounds: z.array(JobRoundRecordSchema).optional(),
  triedSuppliers: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastError: z.string().nullable(),
  notificationFailedAt: z.number().nullable().optional(),
  notificationError: z.string().nullable().optional(),
});
export type JobSummary = z.infer<typeof JobSummarySchema>;

export const AvailableModelSchema = z.object({
  modelName: z.string(),
  suppliers: z.array(z.string()),
  thinkingOptionIds: z.array(z.string()),
  highestThinkingOptionId: z.string(),
});
export type AvailableModel = z.infer<typeof AvailableModelSchema>;

export const SnapshotSchema = z.object({
  updatedAt: z.number(),
  targetModel: z.string(),
  nextResetAt: z.number(),
  canDispatch: z.boolean(),
  availabilityReason: AvailabilityReasonSchema,
  availableCount: z.number().int().nonnegative(),
  availableSuppliers: z.array(z.string()),
  /**
   * 派单 143-A DSH06：默认目标档位；明确不支持推理的模型为 null（绝不写名义 high）。
   * 可空只放宽旧值域，推理模型仍返回原有具体档位字符串。
   */
  effectiveThinkingOptionId: z.string().nullable(),
  /** 派单 143-A DSH06：推理是否启用；false=模型明确不支持推理。可选以兼容旧快照夹具。 */
  thinkingEnabled: z.boolean().optional(),
  availableModels: z.array(AvailableModelSchema),
  suppliers: z.array(SupplierStatusSchema),
  recentJobs: z.array(JobSummarySchema),
  discoveryError: z.string().nullable(),
  persistenceError: z.string().nullable().optional(),
  failedNotificationCount: z.number().int().nonnegative().optional(),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

export const getSnapshot = defineRpc({
  name: "dsh-orchestrator.snapshot",
  permissions: ["daemon.manage"],
  input: z.object({
    refreshModels: z.boolean().optional(),
    model: z.string().trim().min(1).optional(),
  }),
  output: SnapshotSchema,
});

export const clearBreaker = defineRpc({
  name: "dsh-orchestrator.clear-breaker",
  permissions: ["daemon.manage"],
  input: z.object({
    modelId: z.string().min(1).optional(),
    viewModel: z.string().trim().min(1).optional(),
    /** R200-A3: canonical supplier filter. Omitted keeps the legacy all-breakers clear. */
    supplierId: z.string().trim().min(1).optional(),
  }),
  output: SnapshotSchema,
});

/** R200-A3 capability declaration (v0.9.19+). Older servers lack this RPC entirely. */
export const getCapabilities = defineRpc({
  name: "dsh-orchestrator.get-capabilities",
  permissions: ["daemon.manage"],
  input: z.object({}).strict(),
  output: z.object({ clearBreakerBySupplier: z.boolean() }),
});

export const resetState = defineRpc({
  name: "dsh-orchestrator.reset-state",
  permissions: ["daemon.manage"],
  input: z.object({
    viewModel: z.string().trim().min(1).optional(),
  }),
  output: SnapshotSchema,
});

export const statusUpdates = defineSubscription({
  name: "dsh-orchestrator.updates",
  permissions: ["daemon.manage"],
  input: z.object({
    // 客户端重订阅令牌：useSubscription 按输入浅比较决定是否重订阅，重连靠此字段变化触发，
    // 服务端不消费、不得删除（S4 返工，主控选项 B；见 reports/S4.md P2-2 停手项实证）。
    reconnectSeq: z.number().int().nonnegative().optional(),
    model: z.string().trim().min(1).optional(),
  }),
  event: SnapshotSchema,
});

// B-DSH-1 (#13453): 托管会话流中切换/续跑提示的结构化 plugin 时间线项数据契约。
// 服务端发射与客户端渲染共用这一权威 schema；内容仅含脱敏后的简洁中文摘要、
// 供应商别名、原因类别与时间戳，绝不包含 API key、token、完整 URL 或凭据。
// kind 必须是裸小写连字符标识：Paseo 0.21.5 客户端加载器（web-ui module 878，桌面端与移动端共用）
// 对 client.addTimelineRenderer 的 kind 强制执行 /^[a-z][a-z0-9-]*$/ 校验，禁止点号与插件前缀。
// 外层时间线项在传输时已携带 pluginId: "dsh-orchestrator" 归属本插件，kind 不可再重复加点号前缀，
// 否则 contribute(client) 会同步抛出 Invalid timeline renderer kind 并回滚全部客户端贡献（R18 修复）。
export const DSH_TIMELINE_NOTICE_KIND = "notice";
export const DSH_TIMELINE_NOTICE_VERSION = 1;

export const DshTimelineNoticeSchema = z.object({
  event: z.enum(["supplier_switch", "auto_resume"]),
  summary: z.string().min(1).max(200),
  /** ISO 8601 事件时间戳。 */
  at: z.string().min(1),
  fromSupplier: z.string().optional(),
  toSupplier: z.string().optional(),
  /** auto_resume 时的当前供应商别名。 */
  supplier: z.string().optional(),
  /** supplier_switch 的原因类别：failover=故障转移（前一轮失败），config=配置调整。 */
  reason: z.enum(["failover", "config"]).optional(),
});
export type DshTimelineNotice = z.infer<typeof DshTimelineNoticeSchema>;

export const SupplierRegistryStateSchema = z.object({
  document: SupplierRegistryDocumentSchema,
  suppliers: z.array(SupplierPublicViewSchema),
  hasActiveManagedSuppliers: z.boolean(),
  legacyFallbackActive: z.boolean(),
  loadError: z.string().nullable().optional(),
  // 非致命加载告警（如孤儿密钥）：与 loadError 分级，不阻断加载、不触发只读保护。
  // 可选以兼容不发送该字段的旧服务端。
  loadWarnings: z.array(z.string()).optional(),
});
export type SupplierRegistryState = z.infer<typeof SupplierRegistryStateSchema>;

export const getSupplierRegistry = defineRpc({
  name: "dsh-orchestrator.suppliers.get",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: SupplierRegistryStateSchema,
});

export const upsertSupplier = defineRpc({
  name: "dsh-orchestrator.suppliers.upsert",
  permissions: ["daemon.manage"],
  input: z.object({
    supplier: ManagedSupplierConfigSchema,
    apiKey: z.string().optional(),
    clearApiKey: z.boolean().optional(),
    previousId: z.string().trim().min(1).optional(),
    confirmApiKeyEnv: z.boolean().optional(),
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    catalogRefreshed: z.boolean(),
    warning: z.string().nullable(),
  }),
});

export const deleteSupplier = defineRpc({
  name: "dsh-orchestrator.suppliers.delete",
  permissions: ["daemon.manage"],
  input: z.object({
    supplierId: z.string().trim().min(1),
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    catalogRefreshed: z.boolean(),
  }),
});

export const toggleSupplier = defineRpc({
  name: "dsh-orchestrator.suppliers.toggle",
  permissions: ["daemon.manage"],
  input: z.object({
    supplierId: z.string().trim().min(1),
    enabled: z.boolean(),
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    catalogRefreshed: z.boolean(),
  }),
});

export const reorderSupplier = defineRpc({
  name: "dsh-orchestrator.suppliers.reorder",
  permissions: ["daemon.manage"],
  input: z.object({
    supplierId: z.string().trim().min(1),
    direction: z.enum(["up", "down"]),
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    catalogRefreshed: z.boolean(),
  }),
});

export const updateRoutingRoles = defineRpc({
  name: "dsh-orchestrator.suppliers.routing-roles",
  permissions: ["daemon.manage"],
  input: z.object({
    routingRoles: RoutingRolesUpdateSchema,
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    catalogRefreshed: z.boolean(),
  }),
});

export const fetchSupplierModels = defineRpc({
  name: "dsh-orchestrator.suppliers.fetch-models",
  permissions: ["daemon.manage"],
  input: z.object({
    baseURL: z.string().trim().min(1),
    apiKey: z.string().optional(),
    supplierId: z.string().trim().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  output: z.object({
    models: z.array(DiscoveredModelSchema),
    latencyMs: z.number().nonnegative(),
  }),
});

export const testSupplierConnection = defineRpc({
  name: "dsh-orchestrator.suppliers.test",
  permissions: ["daemon.manage"],
  input: z.object({
    baseURL: z.string().trim().min(1),
    apiKey: z.string().optional(),
    supplierId: z.string().trim().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    latencyMs: z.number().nonnegative(),
    modelCount: z.number().int().nonnegative(),
    error: z.string().nullable(),
  }),
});

export const importFromLocalDsh = defineRpc({
  name: "dsh-orchestrator.suppliers.import-local-dsh",
  permissions: ["daemon.manage"],
  input: z.object({
    mode: z.enum(["merge", "replace"]).default("merge"),
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    importedCount: z.number().int().nonnegative(),
    missingKeySuppliers: z.array(z.string()),
    sourceProfile: z.string().nullable(),
  }),
});

export const exportToLocalDsh = defineRpc({
  name: "dsh-orchestrator.suppliers.export-local-dsh",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    backupDir: z.string(),
    updatedProfiles: z.array(z.string()),
    exportedSuppliers: z.number().int().nonnegative(),
    exportedModels: z.number().int().nonnegative(),
  }),
});

export const exportSuppliersJson = defineRpc({
  name: "dsh-orchestrator.suppliers.export-json",
  permissions: ["daemon.manage"],
  input: z.object({
    includeSecrets: z.boolean().default(false),
  }),
  output: z.object({
    json: z.string(),
    supplierCount: z.number().int().nonnegative(),
    includesSecrets: z.boolean(),
  }),
});

export const importSuppliersJson = defineRpc({
  name: "dsh-orchestrator.suppliers.import-json",
  permissions: ["daemon.manage"],
  input: z.object({
    json: z.string().min(1),
    mode: z.enum(["merge", "replace"]).default("merge"),
  }),
  output: z.object({
    registry: SupplierRegistryStateSchema,
    importedCount: z.number().int().nonnegative(),
    catalogRefreshed: z.boolean(),
    strippedRedactedHeaderCount: z.number().int().nonnegative().optional(),
    strippedApiKeyEnvCount: z.number().int().nonnegative().optional(),
  }),
});

/** R200 stage 1: authoritative, sanitized supplier fault/success facts for the control plane. */
export const SupplierFailureKindSchema = z.enum(["quota_exhausted", "supplier_unavailable", "rate_limit_burst"]);
export type SupplierFailureKind = z.infer<typeof SupplierFailureKindSchema>;

export const SupplierFailureFactSchema = z
  .object({
    eventId: z.string().min(1),
    kind: SupplierFailureKindSchema,
    occurredAt: z.number(),
    httpStatus: z.number().int().nullable(),
    code: z.string().nullable(),
    sanitizedError: z.string().max(300),
  })
  .strict();

export const SupplierFailureFactsSchema = z
  .object({
    generatedAt: z.number(),
    suppliers: z.array(
      z
        .object({
          canonicalSupplierId: z.string().min(1),
          supplierId: z.string().min(1),
          lastSuccessAt: z.number().nullable(),
          activeFailure: SupplierFailureFactSchema.nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type SupplierFailureFacts = z.infer<typeof SupplierFailureFactsSchema>;

export const getSupplierFailureFacts = defineRpc({
  name: "dsh-orchestrator.get-supplier-failure-facts",
  permissions: ["daemon.manage"],
  input: z.object({}).strict(),
  output: SupplierFailureFactsSchema,
});

export const ProbeSupplierHealthInputSchema = z
  .object({
    supplierId: z.string().min(1).max(128),
    modelName: z.string().max(128).optional(),
    timeoutMs: z.number().int().min(1000).max(15000).default(12000),
    force: z.boolean().default(false),
  })
  .strict();
export type ProbeSupplierHealthInput = z.infer<typeof ProbeSupplierHealthInputSchema>;

export const SupplierHealthProbeClassificationSchema = z.enum([
  "available",
  "non_quota",
  "quota_exhausted",
  "config_error",
  "probe_protocol_error",
]);
export type SupplierHealthProbeClassification = z.infer<typeof SupplierHealthProbeClassificationSchema>;

export const SupplierHealthProbeResultSchema = z
  .object({
    ok: z.boolean(),
    canonicalSupplierId: z.string(),
    supplierId: z.string(),
    testedModel: z.string().nullable(),
    classification: SupplierHealthProbeClassificationSchema,
    httpStatus: z.number().int().nullable(),
    code: z.string().nullable(),
    sanitizedReason: z.string().max(300).nullable(),
    latencyMs: z.number().nonnegative(),
    probedAt: z.number(),
    throttled: z.boolean().optional(),
  })
  .strict();
export type SupplierHealthProbeResult = z.infer<typeof SupplierHealthProbeResultSchema>;

export const probeSupplierHealth = defineRpc({
  name: "dsh-orchestrator.probe-supplier-health",
  permissions: ["daemon.manage"],
  input: ProbeSupplierHealthInputSchema,
  output: SupplierHealthProbeResultSchema,
});
