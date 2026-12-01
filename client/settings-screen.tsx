import { useRpc, useSettings, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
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
import { Pressable, Text, View } from "react-native";
import { clearBreaker, getSnapshot, statusUpdates, type Snapshot } from "../shared/contracts";
import { DEFAULT_SETTINGS, MODEL_THINKING_ORDER, orchestratorSettings, type DelegationMode, type ThinkingLevel } from "../shared/settings";
import {
  acceptsSnapshotModel,
  buildBreakerFilterOptions,
  buildJobHint,
  buildModelSelectOptions,
  buildSupplierHint,
  buildSupplierSummary,
  CUSTOM_MODEL_VALUE,
  delegationModeHint,
  jobStatusBadge,
  mergeSnapshot,
  MODEL_SELECTION_OPTIONS,
  modelSelectionHint,
  resolveModelSelectValue,
  shouldShowCustomModelInput,
  supplierStateBadge,
  type BadgeTone,
  type ModelSelectionMode,
} from "./settings-helpers";

const SUBSCRIPTION_AUTO_RECONNECT_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

const DELEGATION_MODE_OPTIONS: readonly { label: string; value: DelegationMode }[] = [
  { label: "省额度优先（推荐）", value: "cost_first" },
  { label: "均衡模式", value: "balanced" },
  { label: "仅重型拆分", value: "heavy_only" },
];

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

/** Soft status capsule: light surface2 background with a tone-colored label. */
function statusPill(label: string, color: string, background: string) {
  return (
    <View
      style={{
        backgroundColor: background,
        borderRadius: 999,
        paddingHorizontal: 8,
        paddingVertical: 2,
        alignSelf: "flex-start",
      }}
    >
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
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
  // Advanced options stay collapsed until the user asks for them.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // True only after the user actively picks the "__custom__" entry in a model select.
  const [customModelRequested, setCustomModelRequested] = useState(false);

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

  const modelSelectOptions = useMemo(
    () => buildModelSelectOptions(snapshot?.availableModels ?? []),
    [snapshot],
  );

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
  const disabled = settings.saving;
  const selectionMode: ModelSelectionMode = values.allowDynamicModelSelection ? "dynamic" : "locked";
  const viewModel = inspectModel || values.targetModel;
  const snapshotMatchesView = snapshot !== null && snapshot.targetModel === viewModel;

  // Mutual exclusion rule C: the per-model viewer only exists in dynamic mode with something to
  // choose between; locked mode always follows the single locked model.
  const showBreakerFilter =
    values.allowDynamicModelSelection && ((snapshot?.availableModels.length ?? 0) > 1 || inspectModel !== "");

  const modelSelectValue = resolveModelSelectValue(values.targetModel, snapshot?.availableModels ?? []);
  const showCustomModel = shouldShowCustomModelInput({
    customRequested: customModelRequested,
    targetModel: values.targetModel,
    availableModels: snapshot?.availableModels,
  });

  const supplierSummary = buildSupplierSummary({
    status: snapshotStatus,
    snapshot,
    matchesView: snapshotMatchesView,
    trippedCount,
    disconnected: subscriptionDisconnected,
  });

  const toneColor: Record<BadgeTone, string> = {
    success: theme.colors.statusSuccess,
    warning: theme.colors.statusWarning,
    danger: theme.colors.statusDanger,
    muted: theme.colors.foregroundMuted,
  };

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

  /** Shared by the locked-model select and the dynamic-mode fallback select. */
  const handleModelSelectChange = (next: string) => {
    if (next === CUSTOM_MODEL_VALUE) {
      setCustomModelRequested(true);
      return;
    }
    // Picking a catalog entry immediately hides the custom input (mutual exclusion rule B).
    setCustomModelRequested(false);
    void handleSelectTargetModel(next);
  };

  const handleModelSelectionModeChange = async (mode: ModelSelectionMode) => {
    const allowDynamicModelSelection = mode === "dynamic";
    if (allowDynamicModelSelection === values.allowDynamicModelSelection) return;
    const ok = await settings.save({ ...values, allowDynamicModelSelection }, settings.revision);
    if (!mountedRef.current || !ok) return;
    setCustomModelRequested(false);
    if (!allowDynamicModelSelection && inspectModel) {
      // Locked mode only ever inspects the locked model: reset the viewer before late pushes land.
      expectedViewModelRef.current = values.targetModel;
      setInspectModel("");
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
      setCustomModelRequested(false);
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
  const priorityDirty = (draftPriority ?? values.supplierPriority).trim() !== values.supplierPriority;

  const lockedThinkingHint = values.thinkingOptionId === "auto"
    ? `统一跟随锁定模型最高档（${selectedModel?.highestThinkingOptionId ?? "运行时解析该模型的最高档"}）`
    : "统一锁定此推理档位；模型不支持时自动回退其最高档";
  const fallbackThinkingHint = values.thinkingOptionId === "auto"
    ? `任务未指定时自动跟随所选模型最高档（${selectedModel?.highestThinkingOptionId ?? "运行时解析该模型的最高档"}）`
    : "任务未指定推理等级时默认采用此档位；模型不支持时自动回退最高档";

  // Rendered in exactly one place at a time: locked-mode main card OR dynamic-mode advanced options.
  const customModelRows = showCustomModel ? (
    <>
      <SettingsInput
        ref={modelInputRef}
        testID="dsh-target-model-input"
        label="自定义模型名"
        hint="严格按模型名匹配 DSH 供应商；保存后自动使用该模型最高推理档"
        initialValue={values.targetModel}
        onChangeText={setDraftModel}
        placeholder={DEFAULT_SETTINGS.targetModel}
        disabled={disabled}
      />
      <SettingsAction
        testID="dsh-save-target-model"
        label="保存自定义模型名"
        hint={`当前生效：${values.targetModel}；保存后自动跟随该模型最高推理档`}
        actionLabel="保存"
        onPress={() => {
          void handleSaveTargetModel();
        }}
        disabled={disabled || (draftModel ?? values.targetModel).trim() === values.targetModel}
      />
    </>
  ) : null;

  return (
    <View style={{ gap: 20, paddingBottom: 24 }}>
      <Text style={{ color: muted }}>
        自动调度 DSH 子代理并按供应商健康度切源，额度耗尽自动切换并在次月 1 日 00:00 恢复。
      </Text>

      <SettingsCard>
        <SettingsSwitch
          testID="dsh-orchestrator-enabled"
          label="启用 DSH 自动调度"
          hint="开启后主会话自动挂载 DSH 调度工具"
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

      {!values.enabled ? (
        <SettingsCard>
          <SettingsRow
            testID="dsh-paused-notice"
            label="已暂停自动调度"
            hint="开启上方开关后可配置调度策略与查看供应商状态"
          />
        </SettingsCard>
      ) : (
        <>
          <SettingsSection title="调度策略">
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
              <SettingsSelect
                testID="dsh-model-selection-mode"
                label="模型选型方式"
                hint={modelSelectionHint(selectionMode)}
                value={selectionMode}
                options={MODEL_SELECTION_OPTIONS}
                onValueChange={(mode) => {
                  void handleModelSelectionModeChange(mode);
                }}
                disabled={disabled}
              />
              {/* Mutual exclusion rule A: locked-mode rows only exist when dynamic selection is off. */}
              {!values.allowDynamicModelSelection && (
                <>
                  <SettingsSelect
                    testID="dsh-target-model-select"
                    label="锁定模型"
                    hint="所有派发任务统一使用该模型；目录外的模型可选「自定义模型名…」"
                    value={modelSelectValue}
                    options={modelSelectOptions}
                    onValueChange={handleModelSelectChange}
                    disabled={disabled}
                  />
                  {customModelRows}
                  <SettingsSelect
                    testID="dsh-thinking-level"
                    label="推理强度"
                    hint={lockedThinkingHint}
                    value={values.thinkingOptionId}
                    options={thinkingOptions}
                    onValueChange={(thinkingOptionId) => {
                      void settings.save({ ...values, thinkingOptionId }, settings.revision);
                    }}
                    disabled={disabled}
                  />
                </>
              )}
              <SettingsSwitch
                testID="dsh-auto-accept"
                label="自动批准子代理权限"
                hint="派发给 DSH 的子代理自动批准读写与命令请求"
                value={values.autoAccept}
                onValueChange={(autoAccept) => {
                  void settings.save({ ...values, autoAccept }, settings.revision);
                }}
                disabled={disabled}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title="供应商状态"
            info={<Text style={{ color: muted }}>{supplierSummary}</Text>}
            trailing={
              <Pressable
                testID="dsh-refresh-models"
                accessibilityRole="button"
                accessibilityLabel="刷新 DSH 供应商列表"
                onPress={() => {
                  void handleRefreshCatalog();
                }}
                disabled={busyAction}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4 }}
              >
                <Icon name="RefreshCw" size={14} color={muted} />
                <Text style={{ color: muted, fontSize: 12 }}>刷新</Text>
              </Pressable>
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
              {showBreakerFilter && (
                <SettingsSelect
                  testID="dsh-breaker-model-filter"
                  label="查看模型"
                  hint="切换查看不同模型的供应商健康状态（不影响调度配置）"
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
                  hint="请确认 CC Switch / DSH 已配置对应模型，或点击右上角刷新"
                />
              ) : (
                suppliers.map((item, index) => {
                  const badge = supplierStateBadge(item);
                  const testSuffix =
                    (supplierCounts.get(item.supplier) ?? 0) > 1
                      ? `${item.supplier}-${index + 1}`
                      : item.supplier;
                  return (
                    <SettingsRow
                      key={item.modelId}
                      testID={`dsh-supplier-${testSuffix}`}
                      label={item.supplier}
                      hint={buildSupplierHint(item)}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        {statusPill(badge.label, toneColor[badge.tone], theme.colors.surface2)}
                        {item.state !== "closed" && (
                          <Pressable
                            testID={`dsh-clear-${testSuffix}`}
                            accessibilityRole="button"
                            accessibilityLabel={`清除 ${item.supplier} 的熔断状态`}
                            onPress={() => {
                              void handleClearBreaker(item.modelId, item.supplier);
                            }}
                            disabled={busyAction}
                            style={{ backgroundColor: theme.colors.surface2, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 2 }}
                          >
                            <Text style={{ color: muted, fontSize: 12 }}>清除</Text>
                          </Pressable>
                        )}
                      </View>
                    </SettingsRow>
                  );
                })
              )}
              {(trippedCount > 0 || snapshotStatus === "error") && (
                <SettingsAction
                  testID="dsh-clear-all-breakers"
                  label="清除全部熔断状态"
                  hint={
                    trippedCount > 0
                      ? `当前共有 ${trippedCount} 个供应商处于熔断或待试探状态`
                      : "快照读取失败，清除后将自动尝试刷新"
                  }
                  actionLabel="全部清除"
                  onPress={() => {
                    void handleClearBreaker(undefined);
                  }}
                  disabled={busyAction}
                />
              )}
            </SettingsCard>
          </SettingsSection>
        </>
      )}

      {(values.enabled || recentJobs.length > 0) && (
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
              recentJobs.map((job) => {
                const badge = jobStatusBadge(job);
                return (
                  <SettingsRow
                    key={job.jobId}
                    label={job.title}
                    hint={buildJobHint(job, snapshot)}
                  >
                    {statusPill(badge.label, toneColor[badge.tone], theme.colors.surface2)}
                  </SettingsRow>
                );
              })
            )}
          </SettingsCard>
        </SettingsSection>
      )}

      {values.enabled && (
        <SettingsCard>
          <Pressable
            testID="dsh-advanced-toggle"
            accessibilityRole="button"
            accessibilityLabel={advancedOpen ? "收起高级选项" : "展开高级选项"}
            onPress={() => {
              setAdvancedOpen((open) => !open);
            }}
            style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color, fontWeight: "600" }}>高级选项</Text>
              <Text style={{ color: muted, fontSize: 12 }}>兜底模型、手动会话推理锁定与供应商优先级</Text>
            </View>
            <Icon name={advancedOpen ? "ChevronUp" : "ChevronDown"} size={16} color={muted} />
          </Pressable>
          {advancedOpen && (
            <>
              {/* Fallback configuration only exists in dynamic mode; locked mode configures it above. */}
              {values.allowDynamicModelSelection && (
                <>
                  <SettingsSelect
                    testID="dsh-fallback-model-select"
                    label="未指定时的兜底模型"
                    hint="任务未指定模型时使用它；切换后自动使用该模型最高推理档"
                    value={modelSelectValue}
                    options={modelSelectOptions}
                    onValueChange={handleModelSelectChange}
                    disabled={disabled}
                  />
                  {customModelRows}
                  <SettingsSelect
                    testID="dsh-fallback-thinking-level"
                    label="兜底推理强度"
                    hint={fallbackThinkingHint}
                    value={values.thinkingOptionId}
                    options={thinkingOptions}
                    onValueChange={(thinkingOptionId) => {
                      void settings.save({ ...values, thinkingOptionId }, settings.revision);
                    }}
                    disabled={disabled}
                  />
                </>
              )}
              <SettingsSwitch
                testID="dsh-enforce-manual"
                label="手动新建 DSH 会话锁定推理强度"
                hint={
                  values.allowDynamicModelSelection
                    ? "手动在界面新建 DSH 会话时，默认锁定最高推理档"
                    : "手动在界面新建 DSH 会话时，同步锁定上方推理强度"
                }
                value={values.enforceManualDeepSeekHigh}
                onValueChange={(enforceManualDeepSeekHigh) => {
                  void settings.save({ ...values, enforceManualDeepSeekHigh }, settings.revision);
                }}
                disabled={disabled}
              />
              <SettingsInput
                ref={priorityInputRef}
                testID="dsh-supplier-priority-input"
                label="供应商优先级"
                hint="英文逗号分隔供应商名，例如 supplier-a,supplier-b；留空则按 DSH 默认顺序"
                initialValue={values.supplierPriority}
                onChangeText={setDraftPriority}
                placeholder="supplier-a, supplier-b"
                disabled={disabled}
              />
              {priorityDirty && (
                <SettingsAction
                  testID="dsh-save-priority"
                  label="保存供应商优先级"
                  hint={values.supplierPriority ? `当前排序：${values.supplierPriority}` : "当前按 DSH 列表顺序"}
                  actionLabel="保存"
                  onPress={() => {
                    void handleSavePriority();
                  }}
                  disabled={disabled}
                />
              )}
              <SettingsAction
                testID="dsh-reset-defaults"
                label="恢复默认设置"
                hint="委派策略、目标模型、推理强度与权限开关全部恢复为默认值"
                actionLabel="恢复默认"
                onPress={() => {
                  void handleResetDefaults();
                }}
                disabled={settings.saving}
              />
            </>
          )}
        </SettingsCard>
      )}
    </View>
  );
}