import { useRpc, useSettings, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { clearBreaker, getSnapshot, statusUpdates, type JobSummary, type Snapshot, type SupplierStatus } from "../shared/contracts";
import { QUOTA_RESET_POLICY } from "../shared/reset-policy";
import { DEFAULT_SETTINGS, MODEL_THINKING_ORDER, orchestratorSettings, type DelegationMode, type ThinkingLevel } from "../shared/settings";
import { acceptsSnapshotModel, buildBreakerFilterOptions, buildJobHint, formatTime, mergeSnapshot } from "./settings-helpers";

const SUBSCRIPTION_AUTO_RECONNECT_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

const DELEGATION_MODE_OPTIONS: readonly { label: string; value: DelegationMode }[] = [
  { label: "省额度优先（推荐）", value: "cost_first" },
  { label: "均衡模式", value: "balanced" },
  { label: "仅重型拆分", value: "heavy_only" },
];

function delegationModeHint(mode: DelegationMode): string {
  switch (mode) {
    case "cost_first":
      return "仅问答或单文件约10~15行小改自己秒做；涉及≥3个文件摸底、中等及以上改代码或跑测试默认交给 DSH 省主额度";
    case "balanced":
      return "单文件约30~50行以内或读1~4个文件由主会话直接处理；多文件实现、重构、测试与≥5个文件摸底委托 DSH";
    case "heavy_only":
      return "仅对大范围审计、独立模块开发、批处理改动及多路并行任务触发 DSH 拆单";
  }
}

const THINKING_LABELS: Readonly<Record<string, string>> = {
  max: "Max（最高推理）",
  xhigh: "XHigh（超高推理）",
  high: "High（强推理）",
  medium: "Medium（中等推理）",
  low: "Low（轻度推理）",
  minimal: "Minimal（最低推理）",
  off: "Off（关闭推理）",
};

const FALLBACK_THINKING_LEVELS: readonly ThinkingLevel[] = ["max", "high", "low"];

/** Official levels from highest to lowest; unknown catalog ids are intentionally ignored here. */
const THINKING_LEVELS_DESC: readonly ThinkingLevel[] = [...MODEL_THINKING_ORDER].reverse();

function supplierStateLabel(item: SupplierStatus): string {
  if (item.state === "open") {
    if (item.tripKind === "rate_limit") {
      return `短时限流 · 预计 ${formatTime(item.resetAt)} 恢复`;
    }
    if (item.tripKind === "supplier_unavailable") {
      return `不可用冷却中 · 预计 ${formatTime(item.resetAt)} 恢复`;
    }
    return `已熔断 · 下次恢复 ${formatTime(item.resetAt)}`;
  }
  if (item.state === "half-open") {
    return item.probeInFlightJobId ? "试探恢复中（探测任务运行中）" : "待试探恢复（下次调用将试探）";
  }
  return item.lastSuccessAt ? `正常 · 最近成功 ${formatTime(item.lastSuccessAt)}` : "正常";
}

function supplierHint(item: SupplierStatus): string {
  if (item.state === "closed" && !item.lastError && item.tripCount === 0) {
    return `模型名：${item.modelName}`;
  }
  const parts: string[] = [`模型名：${item.modelName}`];
  if (item.tripCount > 0) parts.push(`累计熔断 ${item.tripCount} 次`);
  if (item.lastError) parts.push(`最近错误：${item.lastError.slice(0, 120)}`);
  return parts.join(" · ");
}

function jobStatusLabel(job: JobSummary): string {
  switch (job.status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "all_exhausted":
      return "全源耗尽·已交回主代理";
    case "canceled":
      return "已取消";
    case "failed":
    default:
      return "失败";
  }
}

export function OrchestratorSettingsScreen({ theme }: PluginSurfaceProps) {
  const toast = useToast();
  const settings = useSettings(orchestratorSettings);
  const readSnapshot = useRpc(getSnapshot);
  const invokeClearBreaker = useRpc(clearBreaker);

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [snapshotStatus, setSnapshotStatus] = useState<"loading" | "ready" | "error">("loading");
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const modelInputRef = useRef<SettingsInputHandle>(null);
  const priorityInputRef = useRef<SettingsInputHandle>(null);
  const hasSnapshotRef = useRef(false);
  type DraftValue = string | null;
  const [draftModel, setDraftModel] = useState<DraftValue>(null);
  const [draftPriority, setDraftPriority] = useState<DraftValue>(null);

  // Per-model breaker viewer: "" follows the plugin default target model. The ref always holds the
  // model the user currently expects to see, so late responses/pushes for another model are dropped.
  const [inspectModel, setInspectModel] = useState("");
  const settingsTargetModel = settings.status === "ready" ? settings.values.targetModel : "";
  const expectedViewModel = inspectModel || settingsTargetModel;
  const expectedViewModelRef = useRef(expectedViewModel);
  expectedViewModelRef.current = expectedViewModel;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applySnapshot = useCallback((next: Snapshot) => {
    if (!mountedRef.current) return;
    // Discard late responses/subscription pushes for a model the user no longer wants to inspect.
    if (!acceptsSnapshotModel(next, expectedViewModelRef.current)) return;
    hasSnapshotRef.current = true;
    setSnapshotStatus("ready");
    setSnapshotError(null);
    // Timestamp comparison only applies within the same model; a model switch must never drop the
    // new model's snapshot just because its updatedAt is older than the previous model's cache.
    setSnapshot((prev) => mergeSnapshot(prev, next));
  }, []);

  const [subscriptionEpoch, setSubscriptionEpoch] = useState(0);
  const autoReconnectAttemptsRef = useRef(0);
  const subscriptionInput = useMemo(() => {
    const base = subscriptionEpoch === 0 ? {} : { reconnectSeq: subscriptionEpoch };
    return inspectModel ? { ...base, model: inspectModel } : base;
  }, [subscriptionEpoch, inspectModel]);

  const subscription = useSubscription(statusUpdates, subscriptionInput, applySnapshot);
  const subscriptionDisconnected = subscription.status === "closed" || subscription.status === "error";

  const triggerSubscriptionReconnect = useCallback(() => {
    autoReconnectAttemptsRef.current = 0;
    setSubscriptionEpoch((n) => n + 1);
  }, []);

  useEffect(() => {
    if (subscription.status === "live") {
      autoReconnectAttemptsRef.current = 0;
      return;
    }
    if (settings.status !== "ready") return;
    if (subscription.status !== "closed" && subscription.status !== "error") return;
    if (autoReconnectAttemptsRef.current >= SUBSCRIPTION_AUTO_RECONNECT_DELAYS_MS.length) return;
    const delayMs = SUBSCRIPTION_AUTO_RECONNECT_DELAYS_MS[autoReconnectAttemptsRef.current]!;
    const timer = setTimeout(() => {
      autoReconnectAttemptsRef.current += 1;
      setSubscriptionEpoch((n) => n + 1);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [settings.status, subscription.status, subscriptionEpoch]);

  useEffect(() => {
    if (settings.status !== "ready") return;
    let active = true;
    if (!hasSnapshotRef.current) {
      setSnapshotStatus("loading");
      setSnapshotError(null);
    }
    void readSnapshot({ model: inspectModel || undefined })
      .then((res) => {
        if (active) applySnapshot(res);
      })
      .catch((err) => {
        if (!active || !mountedRef.current) return;
        if (!hasSnapshotRef.current) {
          setSnapshotStatus("error");
          setSnapshotError(err instanceof Error ? err.message : "读取供应商实时状态失败");
        }
      });
    return () => {
      active = false;
    };
  }, [settings.status, readSnapshot, applySnapshot, inspectModel, expectedViewModel]);

  const syncedModelValue = settings.status === "ready" ? settings.values.targetModel : "";
  const syncedPriorityValue = settings.status === "ready" ? settings.values.supplierPriority : "";

  useEffect(() => {
    if (settings.status === "ready") {
      setDraftModel(syncedModelValue);
      modelInputRef.current?.replaceText(syncedModelValue);
    }
  }, [settings.status, syncedModelValue]);

  useEffect(() => {
    if (settings.status === "ready") {
      setDraftPriority(syncedPriorityValue);
      priorityInputRef.current?.replaceText(syncedPriorityValue);
    }
  }, [settings.status, syncedPriorityValue]);

  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;

  // While the inspected model's snapshot is still loading, keep showing counts for that model only.
  const viewSuppliers = useMemo(
    () => (snapshot && snapshot.targetModel === expectedViewModel ? snapshot.suppliers : []),
    [snapshot, expectedViewModel],
  );
  const openCount = useMemo(
    () => viewSuppliers.filter((s) => s.state === "open").length,
    [viewSuppliers],
  );
  const halfOpenCount = useMemo(
    () => viewSuppliers.filter((s) => s.state === "half-open").length,
    [viewSuppliers],
  );
  const trippedCount = openCount + halfOpenCount;

  const breakerFilterOptions = useMemo(
    () => buildBreakerFilterOptions({
      availableModels: snapshot?.availableModels ?? [],
      inspectModel,
      targetModel: settingsTargetModel,
    }),
    [snapshot, inspectModel, settingsTargetModel],
  );

  const currentTargetModel = settings.status === "ready" ? settings.values.targetModel : "";
  const currentThinking = settings.status === "ready" ? settings.values.thinkingOptionId : DEFAULT_SETTINGS.thinkingOptionId;

  const selectedModel = useMemo(
    () => (snapshot?.availableModels ?? []).find((model) => model.modelName === currentTargetModel),
    [snapshot, currentTargetModel],
  );

  const modelOptions = useMemo(() => {
    const options = (snapshot?.availableModels ?? []).map((model) => ({
      value: model.modelName,
      label: `${model.modelName}（${model.suppliers.length} 个供应商 · 最高 ${model.highestThinkingOptionId}）`,
    }));
    // Keep an escape hatch so a custom/unlisted model still renders as the selected value.
    if (currentTargetModel && !options.some((option) => option.value === currentTargetModel)) {
      options.unshift({ value: currentTargetModel, label: `${currentTargetModel}（未在当前模型目录中）` });
    }
    return options;
  }, [snapshot, currentTargetModel]);

  const supportedThinkingLevels = useMemo<readonly ThinkingLevel[]>(() => {
    if (!snapshot) return FALLBACK_THINKING_LEVELS;
    const declared = new Set(selectedModel?.thinkingOptionIds ?? []);
    return THINKING_LEVELS_DESC.filter((level) => declared.has(level));
  }, [snapshot, selectedModel]);

  const thinkingOptions = useMemo(() => {
    const highest = selectedModel?.highestThinkingOptionId;
    const options: { label: string; value: ThinkingLevel }[] = [
      {
        value: "auto",
        label: highest ? `最高（自动跟随所选模型：${highest}）` : "最高（自动跟随所选模型）",
      },
    ];
    for (const level of supportedThinkingLevels) {
      options.push({ label: THINKING_LABELS[level] ?? level, value: level });
    }
    if (currentThinking !== "auto" && !supportedThinkingLevels.includes(currentThinking)) {
      options.push({
        value: currentThinking,
        label: `${currentThinking}（当前模型未声明，运行时会自动回退最高档）`,
      });
    }
    return options;
  }, [selectedModel, supportedThinkingLevels, currentThinking]);

  if (settings.status === "loading") {
    return <Text style={{ color }}>正在读取 DSH 智能调度设置…</Text>;
  }

  if (settings.status !== "ready") {
    return (
      <View style={{ gap: 16 }}>
        <Text style={{ color }}>暂时无法读取 DSH 智能调度设置，原有配置会保留。</Text>
        <SettingsAction
          label="重新读取"
          actionLabel="重试"
          onPress={() => {
            void settings.reload();
          }}
        />
        {settings.status === "invalid" && (
          <SettingsAction
            label="恢复默认设置"
            hint="替换当前无法解析的设置文档"
            actionLabel="恢复默认"
            onPress={() => {
              void settings.reset();
            }}
          />
        )}
      </View>
    );
  }

  const values = settings.values;
  const disabled = settings.saving || !values.enabled;
  const viewModel = inspectModel || values.targetModel;
  const snapshotMatchesView = snapshot !== null && snapshot.targetModel === viewModel;

  const handleRefreshCatalog = async (options?: { silent?: boolean }) => {
    if (busyAction) return;
    if (subscriptionDisconnected) {
      triggerSubscriptionReconnect();
    }
    setBusyAction(true);
    if (!hasSnapshotRef.current) {
      setSnapshotStatus("loading");
      setSnapshotError(null);
    }
    try {
      const next = await readSnapshot({ refreshModels: true, model: inspectModel || undefined });
      if (!mountedRef.current) return;
      applySnapshot(next);
      if (!options?.silent) {
        if (next.discoveryError) {
          if (next.suppliers.length > 0) {
            toast.show(
              `刷新模型目录失败（${next.discoveryError}），当前继续显示上次缓存的 ${next.suppliers.length} 个供应商`,
              { variant: "warning" },
            );
          } else {
            toast.error(`刷新模型目录失败：${next.discoveryError}`);
          }
        } else {
          toast.show(`已刷新模型目录（匹配 ${next.suppliers.length} 个供应商）`, { variant: "success" });
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err instanceof Error ? err.message : "刷新供应商列表失败";
      if (!hasSnapshotRef.current) {
        setSnapshotStatus("error");
        setSnapshotError(message);
      }
      toast.error(message);
    } finally {
      if (mountedRef.current) {
        setBusyAction(false);
      }
    }
  };

  const handleClearBreaker = async (modelId?: string, supplierLabel?: string) => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const next = await invokeClearBreaker({ modelId, viewModel: inspectModel || undefined });
      if (!mountedRef.current) return;
      applySnapshot(next);
      toast.show(
        supplierLabel ? `已清除 ${supplierLabel} 的熔断状态` : "已清除全部供应商熔断状态",
        { variant: "success" },
      );
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "清除熔断状态失败");
    } finally {
      if (mountedRef.current) {
        setBusyAction(false);
      }
    }
  };

  const refreshSnapshotAfterModelChange = () => {
    void readSnapshot({ refreshModels: true, model: inspectModel || undefined })
      .then((next) => {
        if (!mountedRef.current) return;
        applySnapshot(next);
        if (next.discoveryError) {
          toast.show(`模型目录刷新失败（${next.discoveryError}）`, { variant: "warning" });
        }
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        toast.error(err instanceof Error ? err.message : "刷新供应商列表失败");
      });
  };

  const handleSelectTargetModel = async (nextModel: string) => {
    if (nextModel === values.targetModel) return;
    // Switching the model always starts from automatic: the highest level that model supports.
    const ok = await settings.save(
      { ...values, targetModel: nextModel, thinkingOptionId: "auto" },
      settings.revision,
    );
    if (!mountedRef.current) return;
    if (ok) {
      if (!inspectModel) expectedViewModelRef.current = nextModel;
      setDraftModel(nextModel);
      modelInputRef.current?.replaceText(nextModel);
      toast.show(`已切换目标模型为 ${nextModel}，推理强度自动跟随该模型最高档`, { variant: "success" });
      refreshSnapshotAfterModelChange();
    }
  };

  const handleSaveTargetModel = async () => {
    const candidate = (draftModel ?? values.targetModel).trim();
    if (!candidate) {
      toast.error("目标模型名不能为空");
      return;
    }
    const ok = await settings.save(
      { ...values, targetModel: candidate, thinkingOptionId: "auto" },
      settings.revision,
    );
    if (!mountedRef.current) return;
    if (ok) {
      if (!inspectModel) expectedViewModelRef.current = candidate;
      setDraftModel(candidate);
      modelInputRef.current?.replaceText(candidate);
      toast.show(`已切换目标模型为 ${candidate}，推理强度自动跟随该模型最高档`, { variant: "success" });
      refreshSnapshotAfterModelChange();
    }
  };

  const handleSavePriority = async () => {
    const nextPriority = (draftPriority ?? values.supplierPriority).trim();
    const ok = await settings.save({ ...values, supplierPriority: nextPriority }, settings.revision);
    if (!mountedRef.current) return;
    if (ok) {
      setDraftPriority(nextPriority);
      priorityInputRef.current?.replaceText(nextPriority);
      toast.show("已更新供应商优先级", { variant: "success" });
      void readSnapshot({ model: inspectModel || undefined }).then(applySnapshot).catch(() => undefined);
    }
  };

  const handleResetDefaults = async () => {
    const ok = await settings.reset();
    if (!mountedRef.current) return;
    if (ok) {
      if (!inspectModel) expectedViewModelRef.current = DEFAULT_SETTINGS.targetModel;
      setDraftModel(DEFAULT_SETTINGS.targetModel);
      modelInputRef.current?.replaceText(DEFAULT_SETTINGS.targetModel);
      setDraftPriority(DEFAULT_SETTINGS.supplierPriority);
      priorityInputRef.current?.replaceText(DEFAULT_SETTINGS.supplierPriority);
      toast.show("已恢复默认设置", { variant: "success" });
      void readSnapshot({ refreshModels: true, model: inspectModel || undefined })
        .then((next) => {
          if (!mountedRef.current) return;
          applySnapshot(next);
          if (next.discoveryError) {
            toast.show(`模型目录刷新失败（${next.discoveryError}）`, { variant: "warning" });
          }
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          toast.error(err instanceof Error ? err.message : "刷新供应商列表失败");
        });
    }
  };

  const suppliers = viewSuppliers;
  const supplierCounts = new Map<string, number>();
  for (const s of suppliers) {
    supplierCounts.set(s.supplier, (supplierCounts.get(s.supplier) ?? 0) + 1);
  }
  const recentJobs = (snapshot?.recentJobs ?? []).slice(0, 5);

  return (
    <View style={{ gap: 24, paddingBottom: 24 }}>
      <Text style={{ color: muted }}>
        {`自动为主会话注入 DSH 智能规划与委托能力：${
          values.allowDynamicModelSelection
            ? "允许主会话按任务复杂度自选模型与推理等级，未指定时默认使用下方配置（当前默认模型的最高官方档位）"
            : "按插件设置的模型与推理强度统一锁定派发"
        }、默认批准权限、按供应商健康度自动切源并在额度耗尽时熔断至次月（${QUOTA_RESET_POLICY.shortLabel}），全耗尽后立即交回主代理自行完成。`}
      </Text>

      <SettingsCard>
        <SettingsSwitch
          testID="dsh-orchestrator-enabled"
          label="启用 DSH 自动调度"
          hint="开启后，所有主会话将自动加载调度规范并挂载 dsh_dispatch 工具"
          value={values.enabled}
          onValueChange={(enabled) => {
            void settings.save({ ...values, enabled }, settings.revision);
          }}
          disabled={settings.saving}
        />
      </SettingsCard>

      {settings.saveError && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          设置保存失败：{settings.saveError}
        </Text>
      )}

      <SettingsSection
        title="供应商熔断状态"
        info={
          <Text style={{ color: muted }}>
            {snapshotStatus === "ready" && snapshot && snapshotMatchesView
              ? `${
                  openCount > 0
                    ? `当前目标：${snapshot.targetModel} · 最早自动恢复：${formatTime(snapshot.nextResetAt)}${halfOpenCount > 0 ? `（另有 ${halfOpenCount} 个待试探）` : ""}`
                    : halfOpenCount > 0
                      ? `当前目标：${snapshot.targetModel} · ${halfOpenCount} 个供应商待试探恢复（${QUOTA_RESET_POLICY.shortLabel}）`
                      : `当前目标：${snapshot.targetModel} · ${QUOTA_RESET_POLICY.shortLabel}`
                }${subscriptionDisconnected ? " · 实时推送已断开（显示可能滞后）" : ""}`
              : snapshotStatus === "error"
                ? "实时熔断状态读取失败，请点击重试"
                : "正在加载实时熔断状态…"}
          </Text>
        }
      >
        <SettingsCard>
          {subscriptionDisconnected && (
            <View>
              <SettingsRow
                testID="dsh-subscription-disconnected"
                label="实时状态订阅已断开"
                hint={
                  subscription.status === "error"
                    ? `实时推送连接异常：${subscription.error.message}，当前列表可能滞后`
                    : "实时状态推送流已关闭，当前列表可能滞后，请点击重新连接或刷新"
                }
              >
                <Text style={{ color: theme.colors.statusWarning }}>已断开</Text>
              </SettingsRow>
              <SettingsAction
                testID="dsh-reconnect-subscription"
                label="重新建立实时订阅"
                hint="重新订阅服务端实时推送并同步最新熔断快照"
                actionLabel="重新连接"
                onPress={() => {
                  triggerSubscriptionReconnect();
                  void handleRefreshCatalog({ silent: true });
                }}
                disabled={busyAction}
              />
            </View>
          )}
          {snapshot?.discoveryError && (
            <SettingsRow
              label="模型目录读取提示"
              hint={snapshot.discoveryError}
            >
              <Text style={{ color: theme.colors.statusWarning }}>待重试</Text>
            </SettingsRow>
          )}
          {snapshot?.persistenceError && (
            <SettingsRow
              testID="dsh-persistence-degraded"
              label="状态持久化故障：已阻止新任务派发"
              hint={snapshot.persistenceError}
            >
              <Text style={{ color: theme.colors.statusDanger, fontWeight: "600" }}>写保护降级</Text>
            </SettingsRow>
          )}
          {typeof snapshot?.failedNotificationCount === "number" && snapshot.failedNotificationCount > 0 && (
            <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
              已有 {snapshot.failedNotificationCount} 条父代理终态通知进入死信，请检查父会话是否仍可接收消息。
            </Text>
          )}
          {((snapshot?.availableModels.length ?? 0) > 0 || inspectModel !== "") && (
            <SettingsSelect
              testID="dsh-breaker-model-filter"
              label="查看模型"
              hint="切换查看不同 DSH 模型对应的供应商健康与熔断状态（不影响下方默认模型配置）"
              value={inspectModel}
              options={breakerFilterOptions}
              onValueChange={(nextInspectModel) => {
                setInspectModel(nextInspectModel);
              }}
            />
          )}
          {(snapshotStatus === "loading" && !snapshot) || (snapshot !== null && !snapshotMatchesView) ? (
            <SettingsRow
              testID="dsh-suppliers-loading"
              label="正在加载供应商熔断状态…"
              hint={`目标模型：${viewModel}`}
            />
          ) : snapshotStatus === "error" && !snapshot ? (
            <View>
              <SettingsRow
                testID="dsh-suppliers-error"
                label="供应商熔断状态读取失败"
                error={snapshotError ?? "无法获取实时供应商状态"}
              />
              <SettingsAction
                testID="dsh-retry-snapshot"
                label="重新读取实时状态"
                actionLabel="重试"
                onPress={() => {
                  void handleRefreshCatalog();
                }}
                disabled={busyAction}
              />
            </View>
          ) : suppliers.length === 0 ? (
            <SettingsRow
              label={`未发现匹配模型 ${viewModel} 的供应商`}
              hint="请确认 CC Switch / DSH 已配置对应模型，或点击下方刷新供应商列表"
            />
          ) : (
            suppliers.map((item, index) => {
              const badgeColor =
                item.state === "open"
                  ? theme.colors.statusDanger
                  : item.state === "half-open"
                    ? theme.colors.statusWarning
                    : theme.colors.statusSuccess;
              const testSuffix =
                (supplierCounts.get(item.supplier) ?? 0) > 1
                  ? `${item.supplier}-${index + 1}`
                  : item.supplier;
              return (
                <View key={item.modelId}>
                  <SettingsRow
                    testID={`dsh-supplier-${testSuffix}`}
                    label={item.supplier}
                    hint={supplierHint(item)}
                  >
                    <Text style={{ color: badgeColor, fontWeight: "600" }}>
                      {supplierStateLabel(item)}
                    </Text>
                  </SettingsRow>
                  {item.state !== "closed" && (
                    <SettingsAction
                      testID={`dsh-clear-${testSuffix}`}
                      label={`恢复 ${item.supplier} 路由资格`}
                      hint="手动清除该供应商熔断并立即允许接收后续任务"
                      actionLabel="清除熔断"
                      onPress={() => {
                        void handleClearBreaker(item.modelId, item.supplier);
                      }}
                      disabled={busyAction}
                    />
                  )}
                </View>
              );
            })
          )}
          <SettingsAction
            testID="dsh-clear-all-breakers"
            label="清除全部熔断状态"
            hint={
              snapshotStatus !== "ready" || !snapshot
                ? snapshotStatus === "error"
                  ? "快照读取失败，清除后将自动尝试刷新"
                  : "正在读取各供应商状态…"
                : trippedCount > 0
                  ? `当前共有 ${trippedCount} 个供应商处于熔断或待试探状态`
                  : "当前所有已发现供应商均处于正常状态"
            }
            actionLabel="全部清除"
            onPress={() => {
              void handleClearBreaker(undefined);
            }}
            disabled={busyAction}
          />
          <SettingsAction
            testID="dsh-refresh-models"
            label="刷新 DSH 供应商列表"
            hint="向 DSH 重新拉取最新模型与供应商清单"
            actionLabel="立即刷新"
            onPress={() => {
              void handleRefreshCatalog();
            }}
            disabled={busyAction}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="模型与执行约束">
        <SettingsCard>
          <SettingsSelect
            testID="dsh-delegation-mode"
            label="任务委派策略"
            hint={delegationModeHint(values.delegationMode)}
            value={values.delegationMode}
            options={DELEGATION_MODE_OPTIONS}
            onValueChange={(delegationMode) => {
              void settings.save({ ...values, delegationMode }, settings.revision);
            }}
            disabled={disabled}
          />
          <SettingsSwitch
            testID="dsh-allow-dynamic-model"
            label="允许主会话按任务自动选模型与推理等级"
            hint={
              values.allowDynamicModelSelection
                ? "允许主会话按任务复杂度自选模型与推理档位；未指定时回退下方默认配置"
                : "所有经插件派发的任务统一锁定下方模型与推理强度，忽略工具入参覆盖"
            }
            value={values.allowDynamicModelSelection}
            onValueChange={(allowDynamicModelSelection) => {
              void settings.save({ ...values, allowDynamicModelSelection }, settings.revision);
            }}
            disabled={disabled}
          />
          <SettingsSelect
            testID="dsh-target-model-select"
            label={values.allowDynamicModelSelection ? "默认目标模型" : "锁定目标模型"}
            hint={
              snapshot
                ? values.allowDynamicModelSelection
                  ? `从 DSH 模型目录选择默认模型；任务未指定模型时使用它，切换后自动使用该模型的最高推理等级（当前默认：${values.targetModel}）`
                  : `从 DSH 模型目录选择锁定模型；所有经插件派发的任务统一使用该模型，忽略工具入参覆盖（当前锁定：${values.targetModel}）`
                : "正在读取 DSH 模型目录，暂时可先使用下方自定义模型名"
            }
            value={values.targetModel}
            options={modelOptions}
            onValueChange={(nextModel) => {
              void handleSelectTargetModel(nextModel);
            }}
            disabled={disabled}
          />
          <SettingsInput
            ref={modelInputRef}
            testID="dsh-target-model-input"
            label="自定义模型名（可选）"
            hint={`用于目录中尚未列出的模型；严格按模型名匹配 DSH 中的所有供应商，不降级到同名基础版（默认 ${DEFAULT_SETTINGS.targetModel}）`}
            initialValue={values.targetModel}
            onChangeText={setDraftModel}
            placeholder={DEFAULT_SETTINGS.targetModel}
            disabled={disabled}
          />
          <SettingsAction
            testID="dsh-save-target-model"
            label="保存自定义模型名"
            hint={`当前生效：${values.targetModel}；保存后自动使用该模型的最高推理等级`}
            actionLabel="保存"
            onPress={() => {
              void handleSaveTargetModel();
            }}
            disabled={disabled || (draftModel ?? values.targetModel).trim() === values.targetModel}
          />
          <SettingsSelect
            testID="dsh-thinking-level"
            label={values.allowDynamicModelSelection ? "默认推理强度" : "锁定推理强度"}
            hint={
              values.allowDynamicModelSelection
                ? values.thinkingOptionId === "auto"
                  ? `任务未指定推理等级时默认采用：自动跟随所选模型最高档（${selectedModel?.highestThinkingOptionId ?? "运行时解析该模型的最高档"}）`
                  : "任务未指定推理等级时默认采用此档位；若当前模型不支持，运行时会自动回退到其最高档"
                : values.thinkingOptionId === "auto"
                  ? `所有经插件派发的任务统一锁定：自动跟随所选模型最高档（${selectedModel?.highestThinkingOptionId ?? "运行时解析该模型的最高档"}），忽略工具入参覆盖`
                  : "所有经插件派发的任务统一锁定此推理档位，忽略工具入参覆盖；若当前模型不支持，运行时会自动回退到其最高档"
            }
            value={values.thinkingOptionId}
            options={thinkingOptions}
            onValueChange={(thinkingOptionId) => {
              void settings.save({ ...values, thinkingOptionId }, settings.revision);
            }}
            disabled={disabled}
          />
          <SettingsSwitch
            testID="dsh-auto-accept"
            label="自动批准子代理权限 (auto_accept)"
            hint="开启后，派发给 DSH 的子代理自动批准文件读写与命令执行请求"
            value={values.autoAccept}
            onValueChange={(autoAccept) => {
              void settings.save({ ...values, autoAccept }, settings.revision);
            }}
            disabled={disabled}
          />
          <SettingsSwitch
            testID="dsh-enforce-manual"
            label="手动新建 DSH 会话也锁定推理强度"
            hint="直接在界面新建任意 DSH 模型会话时，自动把推理强度设为上方档位（自动时取该模型最高档）"
            value={values.enforceManualDeepSeekHigh}
            onValueChange={(enforceManualDeepSeekHigh) => {
              void settings.save({ ...values, enforceManualDeepSeekHigh }, settings.revision);
            }}
            disabled={disabled}
          />
          <SettingsInput
            ref={priorityInputRef}
            testID="dsh-supplier-priority-input"
            label="供应商优先级（可选）"
            hint="英文逗号分隔供应商名，例如 supplier-a,supplier-b；留空则按 DSH 默认顺序"
            initialValue={values.supplierPriority}
            onChangeText={setDraftPriority}
            placeholder="supplier-a, supplier-b"
            disabled={disabled}
          />
          <SettingsAction
            testID="dsh-save-priority"
            label="保存供应商优先级"
            hint={values.supplierPriority ? `当前排序：${values.supplierPriority}` : "当前按 DSH 列表顺序"}
            actionLabel="保存"
            onPress={() => {
              void handleSavePriority();
            }}
            disabled={disabled || (draftPriority ?? values.supplierPriority).trim() === values.supplierPriority}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="最近调度记录">
        <SettingsCard>
          {snapshotStatus === "loading" && !snapshot ? (
            <SettingsRow
              testID="dsh-jobs-loading"
              label="正在加载最近调度记录…"
              hint="正在从插件后台读取调度历史"
            />
          ) : snapshotStatus === "error" && !snapshot ? (
            <View>
              <SettingsRow
                testID="dsh-jobs-error"
                label="最近调度记录加载失败"
                error={snapshotError ?? "无法获取调度记录"}
              />
              <SettingsAction
                testID="dsh-retry-jobs-snapshot"
                label="重新读取调度记录"
                actionLabel="重试"
                onPress={() => {
                  void handleRefreshCatalog();
                }}
                disabled={busyAction}
              />
            </View>
          ) : recentJobs.length === 0 ? (
            <SettingsRow label="暂无调度记录" hint="主代理调用 dsh_dispatch 派发任务后，会在此显示历史状态" />
          ) : (
            recentJobs.map((job) => (
              <View key={job.jobId}>
                <SettingsRow
                  label={job.title}
                  hint={buildJobHint(job, snapshot)}
                >
                  <Text
                    style={{
                      color:
                        job.status === "completed"
                          ? theme.colors.statusSuccess
                          : job.status === "all_exhausted" || job.status === "failed"
                            ? theme.colors.statusDanger
                            : theme.colors.statusWarning,
                    }}
                  >
                    {jobStatusLabel(job)}
                  </Text>
                </SettingsRow>
                {job.notificationFailedAt !== null && job.notificationFailedAt !== undefined && (
                  <Text style={{ color: theme.colors.statusDanger }}>
                    父代理终态通知死信（{formatTime(job.notificationFailedAt)}）
                    {job.notificationError ? `：${job.notificationError.slice(0, 120)}` : ""}
                  </Text>
                )}
              </View>
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsAction
        testID="dsh-reset-defaults"
        label="恢复默认设置"
        hint={`委派策略恢复为省额度优先，目标模型恢复为 ${DEFAULT_SETTINGS.targetModel}，推理强度恢复自动最高档，开启 auto_accept，额度耗尽后按${QUOTA_RESET_POLICY.label}自动重置`}
        actionLabel="恢复默认"
        onPress={() => {
          void handleResetDefaults();
        }}
        disabled={settings.saving}
      />
    </View>
  );
}
