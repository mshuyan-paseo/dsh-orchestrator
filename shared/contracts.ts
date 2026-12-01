import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { THINKING_LEVELS } from "./settings.ts";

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
  effectiveThinkingOptionId: z.string(),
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
  input: z.object({
    refreshModels: z.boolean().optional(),
    model: z.string().trim().min(1).optional(),
  }),
  output: SnapshotSchema,
});

export const clearBreaker = defineRpc({
  name: "dsh-orchestrator.clear-breaker",
  input: z.object({
    modelId: z.string().min(1).optional(),
    viewModel: z.string().trim().min(1).optional(),
  }),
  output: SnapshotSchema,
});

export const statusUpdates = defineSubscription({
  name: "dsh-orchestrator.updates",
  input: z.object({
    reconnectSeq: z.number().int().nonnegative().optional(),
    model: z.string().trim().min(1).optional(),
  }),
  event: SnapshotSchema,
});