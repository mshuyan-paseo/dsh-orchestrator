/**
 * B-DSH-2（用户拍板 2b，强制默认不启用）：Paseo 原生「用量」面板的 DSH 供应商池健康状态源。
 *
 * 设计边界（与 antigravity-accounts server/usage-source.ts 同一官方契约）：
 * - 默认关闭：`usagePanelEnabled === false` 时 discover() 直接返回 []（原生面板零条目、
 *   零拉取）。开关读取实时设置门（SettingsGate 订阅推送），修改设置后无需重启插件即生效。
 * - 只读池状态：fetch() 只读内存中的供应商注册表与熔断器状态，零厂商网络请求。
 * - 诚实呈现：当前供应商接口不提供数值剩余额度，因此 windows 恒为 []，绝不伪造百分比或
 *   假进度条；details 如实输出可用供应商数/总数、熔断中数量、当前活跃路由概况与一行说明。
 * - 凭据隔离：条目 key 为稳定常量 "dsh-pool"（绝非凭据/邮箱）；报告不含 API key、token、
 *   baseURL、邮箱或任何凭据材料。
 */
import { z } from "zod";
import {
  unavailable,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { MANAGED_DSH_PROVIDER_ID } from "./models.ts";
import type { SupplierStatus } from "../shared/contracts.ts";
import type { SupplierRegistryDocument } from "../shared/suppliers.ts";

export const DSH_USAGE_SOURCE_ID = "dsh-orchestrator-pool";
/** 稳定跨切源/重启的池条目 key（官方契约：Never a credential or raw email）。 */
export const DSH_POOL_ACCOUNT_KEY = "dsh-pool";

const usageInputSchema = z.object({ mode: z.literal("pool") }).strict();

/** 一次内存池健康观测（纯数据，可单测）。 */
export interface DshPoolHealthView {
  /** 观测时间（unix ms）。 */
  observedAt: number;
  /** 注册表中的供应商总数（含停用）。 */
  totalSupplierCount: number;
  /** 启用且带模型的供应商数。 */
  enabledSupplierCount: number;
  /** 启用供应商的模型通道总数（supplier×model）。 */
  modelChannelCount: number;
  /** 熔断器闭合（可用）的通道数。 */
  availableChannelCount: number;
  /** 熔断中（open / half-open）的通道数。 */
  trippedChannelCount: number;
  /** 至少有一条可用通道的供应商数。 */
  availableSupplierCount: number;
  /**
   * 当前实际调度模型名（派单 143-A DSH03：唯一 resolveSchedulingModel 产出的 DeepSeek；
   * 字段名为兼容既有调用保留，语义不再是手动新会话默认）。无可用 DeepSeek 时为 null。
   */
  defaultModelName: string | null;
  /** 当前实际调度模型的可用供应商数。 */
  defaultModelAvailableSuppliers: number;
  /** 当前实际调度模型的供应商总数。 */
  defaultModelTotalSuppliers: number;
  /** 状态存储是否处于降级保护（池状态可能滞后）。 */
  degraded: boolean;
}

/**
 * 从供应商注册表 + 熔断器状态快照构建池健康视图。statuses 由
 * StateStore.buildSupplierStatuses 对全部启用候选构建，口径与设置屏一致：
 * closed=可用，open/half-open=熔断中。
 */
export function buildDshPoolHealthView(params: {
  document: SupplierRegistryDocument;
  statuses: readonly SupplierStatus[];
  defaultModelName: string | null;
  degraded: boolean;
  nowMs?: number;
}): DshPoolHealthView {
  const nowMs = params.nowMs ?? Date.now();
  const enabled = params.document.suppliers.filter((supplier) => supplier.enabled && supplier.models.length > 0);
  const available = params.statuses.filter((status) => status.state === "closed");
  const tripped = params.statuses.filter((status) => status.state !== "closed");
  const defaultStatuses = params.defaultModelName
    ? params.statuses.filter((status) => status.modelName === params.defaultModelName)
    : [];
  return {
    observedAt: nowMs,
    totalSupplierCount: params.document.suppliers.length,
    enabledSupplierCount: enabled.length,
    modelChannelCount: enabled.reduce((sum, supplier) => sum + supplier.models.length, 0),
    availableChannelCount: available.length,
    trippedChannelCount: tripped.length,
    availableSupplierCount: new Set(available.map((status) => status.supplier)).size,
    defaultModelName: params.defaultModelName,
    defaultModelAvailableSuppliers: new Set(
      defaultStatuses.filter((status) => status.state === "closed").map((status) => status.supplier),
    ).size,
    defaultModelTotalSuppliers: new Set(defaultStatuses.map((status) => status.supplier)).size,
    degraded: params.degraded,
  };
}

/** 池健康视图 → 官方 UsageReport。windows 恒为 []（无数值余量，绝不伪造进度条）。 */
export function buildDshUsageReport(view: DshPoolHealthView): UsageReport {
  const details: UsageDetail[] = [
    {
      id: "pool_suppliers",
      label: "可用供应商",
      value: `${view.availableSupplierCount}/${view.enabledSupplierCount}`,
    },
    {
      id: "pool_channels",
      label: "可用模型通道",
      value: `${view.availableChannelCount}/${view.modelChannelCount}`,
    },
    {
      id: "pool_tripped",
      label: "熔断中通道",
      value: `${view.trippedChannelCount}`,
      tone: view.trippedChannelCount > 0 ? "warning" : "ok",
    },
    {
      id: "pool_route",
      label: "当前活跃路由",
      value: view.defaultModelName
        ? `${view.defaultModelName}（可用 ${view.defaultModelAvailableSuppliers}/${view.defaultModelTotalSuppliers} 供应商）`
        : view.enabledSupplierCount > 0
          ? "无可用 DeepSeek 调度模型"
          : "无启用供应商",
    },
    {
      id: "pool_note",
      label: "说明",
      value: "当前供应商不提供数值余量，仅展示池健康状态",
    },
  ];
  if (view.degraded) {
    details.push({
      id: "pool_degraded",
      label: "状态存储",
      value: "降级保护中，池状态可能滞后",
      tone: "warning",
    });
  }
  return {
    status: "available",
    planLabel: "DSH 供应商池",
    observedAt: new Date(view.observedAt).toISOString(),
    windows: [],
    details,
  };
}

export interface DshUsageSourceDeps {
  /** 实时开关（设置门订阅推送，修改后无需重启插件）。 */
  isEnabled: () => boolean;
  /** 内存池健康读取；绝不发起厂商网络请求。 */
  readPool: () => DshPoolHealthView;
}

export function createDshUsageSource(deps: DshUsageSourceDeps): UsageSourceRegistration {
  return {
    id: DSH_USAGE_SOURCE_ID,
    label: "DeepSeek Harness (DSH)",
    provider: MANAGED_DSH_PROVIDER_ID,
    providers: [MANAGED_DSH_PROVIDER_ID],
    refresh: "automatic",
    cacheTtlMs: 60_000,
    input: usageInputSchema,

    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      // 默认关闭态：零条目、零拉取。开关动态生效（每次 discover 读实时设置）。
      if (!deps.isEnabled()) return [];
      if (scope.kind === "session" && scope.provider !== MANAGED_DSH_PROVIDER_ID) return [];
      return [{
        key: DSH_POOL_ACCOUNT_KEY,
        label: "DSH 供应商池",
        provider: MANAGED_DSH_PROVIDER_ID,
        input: { mode: "pool" },
      }];
    },

    async fetch(input: unknown): Promise<UsageReport> {
      if (!usageInputSchema.safeParse(input).success) {
        return unavailable({ kind: "no_quota", detail: "用量输入无效，请刷新使用情况面板。" });
      }
      if (!deps.isEnabled()) {
        return unavailable({ kind: "no_quota", detail: "DSH 用量面板显示已在插件设置中关闭。" });
      }
      try {
        return buildDshUsageReport(deps.readPool());
      } catch {
        // 用量面板绝不被意外读取失败阻塞。
        return unavailable({ kind: "no_quota", detail: "池状态读取暂时不可用，可在插件设置页查看供应商状态。" });
      }
    },
  };
}
