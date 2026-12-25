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
import { clearBreaker, getSnapshot, resetState, statusUpdates, type Snapshot, type SupplierRegistryState } from "../shared/contracts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, orchestratorSettings, type DelegationMode } from "../shared/settings";
import { SupplierManagerSection } from "./supplier-manager";
import {
  acceptsSnapshotModel,
  buildBreakerFilterOptions,
  buildJobHint,
  buildSupplierHint,
  buildSupplierSummary,
  delegationModeHint,
  jobStatusBadge,
  mergeSnapshot,
  supplierStateBadge,
  type BadgeTone,
} from "./settings-helpers";

const SUBSCRIPTION_AUTO_RECONNECT_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

const DELEGATION_MODE_OPTIONS: readonly { label: string; value: DelegationMode }[] = [
  { label: "省额度优先（推荐）", value: "cost_first" },
  { label: "均衡模式", value: "balanced" },
  { label: "仅重型拆分", value: "heavy_only" },
];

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
  const rpcResetState = useRpc(resetState);

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [snapshotStatus, setSnapshotStatus] = useState<"loading" | "ready" | "error">("loading");
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [modelSwitchError, setModelSwitchError] = useState<{ model: string; message: string } | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const busyActionRef = useRef(false);
  const savingSettingsRef = useRef(false);
  const [hasManagedSuppliers, setHasManagedSuppliers] = useState(false);
  const [confirmResetState, setConfirmResetState] = useState(false);
  // Advanced options stay collapsed until the user asks for them.
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const priorityInputRef = useRef<SettingsInputHandle>(null);
  const hasSnapshotRef = useRef(false);
  const [draftPriority, setDraftPriority] = useState<string | null>(null);
  const draftPriorityRef = useRef<string | null>(draftPriority);
  useEffect(() => {
    draftPriorityRef.current = draftPriority;
  }, [draftPriority]);

  // Per-model breaker viewer: "" tracks the automatic default model. The ref always holds the
  // model the user currently expects to see, so late responses/pushes for another model are dropped.
  const [inspectModel, setInspectModel] = useState("");
  const expectedViewModelRef = useRef(inspectModel);
  expectedViewModelRef.current = inspectModel;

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
    setModelSwitchError(null);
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
    setSnapshotStatus("loading");
    setSnapshotError(null);
    setModelSwitchError(null);
    const requestedModel = inspectModel;
    void readSnapshot({ model: inspectModel || undefined })
      .then((res) => {
        if (active) applySnapshot(res);
      })
      .catch((err) => {
        if (!active || !mountedRef.current) return;
        const message = err instanceof Error ? err.message : "读取供应商实时状态失败";
        setSnapshotStatus("error");
        setSnapshotError(message);
        setModelSwitchError({ model: requestedModel, message });
      });
    return () => {
      active = false;
    };
  }, [settings.status, readSnapshot, applySnapshot, inspectModel]);

  const syncedPriorityValue = settings.status === "ready" ? settings.values.supplierPriority : "";
  const lastSyncedPriorityRef = useRef<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready") {
      // Preserve the user's unsaved draft while they are typing; only sync when the draft is still
      // aligned with the previous synced value (or on first load).
      const prevSynced = lastSyncedPriorityRef.current;
      lastSyncedPriorityRef.current = syncedPriorityValue;
      const currentDraft = draftPriorityRef.current;
      if (currentDraft === null || prevSynced === null || currentDraft === prevSynced) {
        setDraftPriority(syncedPriorityValue);
        priorityInputRef.current?.replaceText(syncedPriorityValue);
      }
    }
  }, [settings.status, syncedPriorityValue]);

  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;

  // While an inspected model's snapshot is still loading, keep showing counts for that model only.
  const viewSuppliers = useMemo(
    () => (snapshot && (inspectModel === "" || snapshot.targetModel === inspectModel) ? snapshot.suppliers : []),
    [snapshot, inspectModel],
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
      defaultModel: snapshot?.targetModel || DEFAULT_TARGET_MODEL,
    }),
    [snapshot, inspectModel],
  );

  if (settings.status === "loading") {
    return <Text style={{ color }}>正在读取 DSH 智能调度设置…</Text>;
  }

  if (settings.status !== "ready") {
    return (
      <View style={{ gap: 16 }}>
        <Text style={{ color }}>暂时无法读取 DSH 智能调度设置，原有配置会保留。</Text>
        {/* U5: each recovery action is its own direct card child so the host draws dividers
            between them; a multi-row Fragment/component would render inside ONE container. */}
        <SettingsCard>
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
        </SettingsCard>
      </View>
    );
  }

  const values = settings.values;
  const disabled = settings.saving;
  const viewModel = inspectModel || snapshot?.targetModel || DEFAULT_TARGET_MODEL;
  const snapshotMatchesView = snapshot !== null && (inspectModel === "" || snapshot.targetModel === inspectModel);
  const showBreakerFilter = (snapshot?.availableModels.length ?? 0) > 1 || inspectModel !== "";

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
    if (busyActionRef.current) return;
    if (subscriptionDisconnected) {
      triggerSubscriptionReconnect();
    }
    busyActionRef.current = true;
    setBusyAction(true);
    setSnapshotStatus("loading");
    setSnapshotError(null);
    setModelSwitchError(null);
    const requestedModel = inspectModel;
    try {
      const next = await readSnapshot({ refreshModels: true, model: inspectModel || undefined });
      if (!mountedRef.current) return;
      applySnapshot(next);
      if (expectedViewModelRef.current !== requestedModel) return;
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
      if (expectedViewModelRef.current !== requestedModel) return;
      const message = err instanceof Error ? err.message : "刷新供应商列表失败";
      setSnapshotStatus("error");
      setSnapshotError(message);
      setModelSwitchError({ model: requestedModel, message });
      toast.error(message);
    } finally {
      busyActionRef.current = false;
      if (mountedRef.current) {
        setBusyAction(false);
      }
    }
  };

  const handleClearBreaker = async (modelId?: string, supplierLabel?: string) => {
    if (busyActionRef.current) return;
    busyActionRef.current = true;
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
      busyActionRef.current = false;
      if (mountedRef.current) {
        setBusyAction(false);
      }
    }
  };

  const handleSavePriority = async () => {
    if (savingSettingsRef.current) return;
    savingSettingsRef.current = true;
    try {
      const nextPriority = (draftPriority ?? values.supplierPriority).trim();
      const ok = await settings.save({ ...values, supplierPriority: nextPriority }, settings.revision);
      if (!mountedRef.current) return;
      if (ok) {
        lastSyncedPriorityRef.current = nextPriority;
        setDraftPriority(nextPriority);
        priorityInputRef.current?.replaceText(nextPriority);
        toast.show("已更新供应商优先级", { variant: "success" });
        void readSnapshot({ model: inspectModel || undefined }).then(applySnapshot).catch(() => undefined);
      }
    } finally {
      savingSettingsRef.current = false;
    }
  };

  const handleResetDefaults = async () => {
    if (savingSettingsRef.current) return;
    savingSettingsRef.current = true;
    try {
      const ok = await settings.reset();
      if (!mountedRef.current) return;
      if (ok) {
        const requestedModel = inspectModel;
        lastSyncedPriorityRef.current = DEFAULT_SETTINGS.supplierPriority;
        setDraftPriority(DEFAULT_SETTINGS.supplierPriority);
        priorityInputRef.current?.replaceText(DEFAULT_SETTINGS.supplierPriority);
        toast.show("已恢复默认设置", { variant: "success" });
        void readSnapshot({ refreshModels: true, model: requestedModel || undefined })
          .then((next) => {
            if (!mountedRef.current) return;
            applySnapshot(next);
            if (expectedViewModelRef.current === requestedModel && next.discoveryError) {
              toast.show(`模型目录刷新失败（${next.discoveryError}）`, { variant: "warning" });
            }
          })
          .catch((err) => {
            if (!mountedRef.current || expectedViewModelRef.current !== requestedModel) return;
            toast.error(err instanceof Error ? err.message : "刷新供应商列表失败");
          });
      }
    } finally {
      savingSettingsRef.current = false;
    }
  };

  const handleResetState = async () => {
    if (busyActionRef.current) return;
    busyActionRef.current = true;
    setBusyAction(true);
    try {
      const next = await rpcResetState({ viewModel: inspectModel || undefined });
      if (!mountedRef.current) return;
      applySnapshot(next);
      toast.show("已隔离损坏文件并重建空状态", { variant: "success" });
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "重建状态失败");
    } finally {
      busyActionRef.current = false;
      setConfirmResetState(false);
      if (mountedRef.current) setBusyAction(false);
    }
  };

  const suppliers = viewSuppliers;
  const supplierCounts = new Map<string, number>();
  for (const s of suppliers) {
    supplierCounts.set(s.supplier, (supplierCounts.get(s.supplier) ?? 0) + 1);
  }
  const recentJobs = (snapshot?.recentJobs ?? []).slice(0, 5);
  const priorityDirty = (draftPriority ?? values.supplierPriority).trim() !== values.supplierPriority;

  const handleRegistryChanged = (next: SupplierRegistryState, meta: { mutated: boolean }) => {
    setHasManagedSuppliers(next.hasActiveManagedSuppliers);
    if (meta.mutated) {
      void readSnapshot({
        refreshModels: true,
        model: expectedViewModelRef.current || undefined,
      })
        .then(applySnapshot)
        .catch(() => undefined);
    }
  };

  return (
    <View style={{ gap: 20, paddingBottom: 24 }}>
      <Text style={{ color: muted }}>
        调度默认由程序固定为 DeepSeek，主会话只按任务复杂度选择推理等级；高难度任务经程序核验后可升级到千问 max，按供应商健康度自动切源，额度耗尽后在次月 1 日 00:00 自动恢复。
      </Text>

      <SettingsCard>
        <SettingsSwitch
          testID="dsh-orchestrator-enabled"
          label="启用 DSH 自动调度"
          hint="总开关：开启后主会话自动挂载 DSH 调度工具；关闭仅暂停编排与守护，dsh-managed 执行基座不受影响"
          value={values.enabled}
          onValueChange={async (enabled) => {
            if (savingSettingsRef.current) return;
            savingSettingsRef.current = true;
            try {
              await settings.save({ ...values, enabled }, settings.revision);
            } catch {
              // saveError is surfaced by useSettings
            } finally {
              savingSettingsRef.current = false;
            }
          }}
          disabled={settings.saving}
        />
      </SettingsCard>

      {settings.saveError && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          设置保存失败：{settings.saveError}
        </Text>
      )}

      {/* B-DSH-2（默认关闭）：原生用量面板池状态开关。独立于总开关，始终可见；
          保存后经设置订阅动态生效，无需重启插件。 */}
      <SettingsCard>
        <SettingsSwitch
          testID="dsh-usage-panel-enabled"
          label="在原生「用量」面板显示 DSH 池状态"
          hint="在 Paseo 原生「用量」面板中显示 DSH 供应商池健康与熔断状态（默认关闭；当前供应商接口不提供数值剩余额度，开启后仅显示可用与熔断概况）"
          value={values.usagePanelEnabled}
          onValueChange={async (usagePanelEnabled) => {
            if (savingSettingsRef.current) return;
            savingSettingsRef.current = true;
            try {
              await settings.save({ ...values, usagePanelEnabled }, settings.revision);
            } catch {
              // saveError is surfaced by useSettings
            } finally {
              savingSettingsRef.current = false;
            }
          }}
          disabled={settings.saving}
        />
      </SettingsCard>

      <SupplierManagerSection theme={theme} onRegistryChanged={handleRegistryChanged} />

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
                hint={`${delegationModeHint(values.delegationMode)} 新会话即时采用；已有会话运行时按最新设置生效，开场注入提示词不追溯改写。`}
                value={values.delegationMode}
                options={DELEGATION_MODE_OPTIONS}
                onValueChange={async (delegationMode) => {
                  if (savingSettingsRef.current) return;
                  savingSettingsRef.current = true;
                  try {
                    await settings.save({ ...values, delegationMode }, settings.revision);
                  } catch {
                    // saveError is surfaced by useSettings
                  } finally {
                    savingSettingsRef.current = false;
                  }
                }}
                disabled={disabled}
              />
              <SettingsRow
                testID="dsh-auto-model-policy"
                label="调度模型与推理等级"
                hint="调度模型由程序固定为 DeepSeek（高难度仅经程序核验升级千问 max），主会话只按任务复杂度选择推理等级，不自由选型"
              >
                {statusPill("程序锁定 DeepSeek", theme.colors.statusSuccess, theme.colors.surface2)}
              </SettingsRow>
              <SettingsSwitch
                testID="dsh-auto-accept"
                label="自动批准子代理权限"
                hint="派发给 DSH 的子代理自动批准读写与命令请求。新会话即时采用；已有会话运行时按最新设置生效，开场注入提示词不追溯改写。"
                value={values.autoAccept}
                onValueChange={async (autoAccept) => {
                  if (savingSettingsRef.current) return;
                  savingSettingsRef.current = true;
                  try {
                    await settings.save({ ...values, autoAccept }, settings.revision);
                  } catch {
                    // saveError is surfaced by useSettings
                  } finally {
                    savingSettingsRef.current = false;
                  }
                }}
                disabled={disabled}
              />
              <SettingsSwitch
                testID="dsh-delegation-enabled"
                label="本机自动委派编排"
                hint="控制开场提示词注入与 dsh_dispatch / dsh_followup / dsh_pool_status 工具。作为 cross-host-orchestrator 从机时可单独关闭本机编排注入，dsh-managed 执行基座与按需熔断保护保持可用。新会话即时采用；已挂载工具的会话调用时按最新设置拦截。"
                value={values.delegationEnabled}
                onValueChange={async (delegationEnabled) => {
                  if (savingSettingsRef.current) return;
                  savingSettingsRef.current = true;
                  try {
                    await settings.save({ ...values, delegationEnabled }, settings.revision);
                  } catch {
                    // saveError is surfaced by useSettings
                  } finally {
                    savingSettingsRef.current = false;
                  }
                }}
                disabled={disabled}
              />
              {!values.delegationEnabled && (
                <SettingsRow
                  testID="dsh-delegation-paused-notice"
                  label="本机委派编排已单独关闭"
                  hint="新会话不再注入编排提示词与 dsh_* 工具；dsh-managed 执行基座与跨主机派发接收不受影响"
                />
              )}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title="供应商状态"
            info={<Text style={{ color: muted }}>{supplierSummary}</Text>}
          >
            <SettingsCard>
              {/* U1/UI-2: the refresh action lives in the section body, never in the heading
                  trailing slot (HeadingTrailing renders height:0 and collapses text buttons). */}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Pressable
                  testID="dsh-refresh-models"
                  accessibilityRole="button"
                  accessibilityLabel="刷新 DSH 供应商列表"
                  onPress={() => {
                    void handleRefreshCatalog();
                  }}
                  disabled={busyAction}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, flexShrink: 0 }}
                >
                  <Icon name="RefreshCw" size={14} color={muted} />
                  <Text style={{ color: muted, fontSize: 12 }}>刷新</Text>
                </Pressable>
              </View>
              {/* U5: one conditional per row — each becomes a direct card child with its own
                  divider container instead of sharing one Fragment container. */}
              {subscriptionDisconnected && (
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
              )}
              {subscriptionDisconnected && (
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
              {snapshot?.persistenceError && !confirmResetState && (
                <SettingsAction
                  testID="dsh-reset-state-btn"
                  label="隔离损坏文件并重建空状态"
                  hint="隔离损坏的持久化文件并重建空状态，会丢失未同步的调度记录"
                  actionLabel="隔离并重建"
                  onPress={() => setConfirmResetState(true)}
                  disabled={busyAction}
                />
              )}
              {confirmResetState && (
                <View
                  testID="dsh-reset-state-confirm"
                  style={{
                    borderWidth: 1,
                    borderColor: theme.colors.statusDanger,
                    borderRadius: 6,
                    padding: 10,
                    gap: 8,
                  }}
                >
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                    确认隔离损坏文件并重建空状态？此操作不可撤销，会丢失未同步的调度记录。
                  </Text>
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <Pressable
                      testID="dsh-reset-state-confirm-yes"
                      accessibilityRole="button"
                      onPress={() => void handleResetState()}
                      style={{
                        backgroundColor: theme.colors.statusDanger,
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        borderRadius: 6,
                        opacity: busyAction ? 0.5 : 1,
                      }}
                      disabled={busyAction}
                    >
                      <Text style={{ color: theme.colors.accentForeground }}>确认</Text>
                    </Pressable>
                    <Pressable
                      testID="dsh-reset-state-confirm-no"
                      accessibilityRole="button"
                      onPress={() => setConfirmResetState(false)}
                      style={{
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        borderRadius: 6,
                        opacity: busyAction ? 0.5 : 1,
                      }}
                      disabled={busyAction}
                    >
                      <Text style={{ color }}>取消</Text>
                    </Pressable>
                  </View>
                </View>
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
              {(snapshotStatus === "loading" && !snapshot) ||
              (snapshot !== null && !snapshotMatchesView && !modelSwitchError) ? (
                <SettingsRow
                  testID="dsh-suppliers-loading"
                  label="正在加载供应商熔断状态…"
                  hint={`目标模型：${viewModel}`}
                />
              ) : snapshotStatus === "error" && !snapshot ? (
                /* U5: keyed array — Children.toArray flattens it, so each row gets its own
                   divider container (a Fragment here would share ONE container). */
                [
                  <SettingsRow
                    key="error"
                    testID="dsh-suppliers-error"
                    label="供应商熔断状态读取失败"
                    error={snapshotError ?? "无法获取实时供应商状态"}
                  />,
                  <SettingsAction
                    key="retry"
                    testID="dsh-retry-snapshot"
                    label="重新读取实时状态"
                    actionLabel="重试"
                    onPress={() => {
                      void handleRefreshCatalog();
                    }}
                    disabled={busyAction}
                  />,
                ]
              ) : modelSwitchError && !snapshotMatchesView ? (
                [
                  <SettingsRow
                    key="error"
                    testID="dsh-suppliers-error"
                    label="目标模型熔断状态读取失败"
                    error={modelSwitchError.message}
                  />,
                  <SettingsAction
                    key="retry"
                    testID="dsh-retry-snapshot"
                    label="重新读取实时状态"
                    actionLabel="重试"
                    onPress={() => {
                      void handleRefreshCatalog();
                    }}
                    disabled={busyAction}
                  />,
                ]
              ) : suppliers.length === 0 ? (
                <SettingsRow
                  label={`未发现匹配模型 ${viewModel} 的供应商`}
                  hint={
                    hasManagedSuppliers
                      ? "请在上方「供应商与模型管理」为该模型启用至少一个供应商，或点击本节顶部「刷新」"
                      : "请在上方「供应商与模型管理」添加供应商，或点击本节顶部「刷新」"
                  }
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
                      hint={buildSupplierHint(item, snapshot?.updatedAt)}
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
              [
                <SettingsRow
                  key="error"
                  testID="dsh-jobs-error"
                  label="最近调度记录加载失败"
                  error={snapshotError ?? "无法获取调度记录"}
                />,
                <SettingsAction
                  key="retry"
                  testID="dsh-retry-jobs-snapshot"
                  label="重新读取调度记录"
                  actionLabel="重试"
                  onPress={() => {
                    void handleRefreshCatalog();
                  }}
                  disabled={busyAction}
                />,
              ]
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
              <Text style={{ color: muted, fontSize: 12 }}>会话创建守护、手动会话推理锁定与供应商优先级</Text>
            </View>
            <Icon name={advancedOpen ? "ChevronUp" : "ChevronDown"} size={16} color={muted} />
          </Pressable>
          {/* U5: one conditional per row — each advanced row is a direct card child with its own
              divider container, instead of one Fragment container without inner dividers. */}
          {advancedOpen && (
            <SettingsSwitch
              testID="dsh-enforce-manual"
              label="手动新建 DSH 会话未指定推理档时自动使用最高档"
              hint="手动在界面新建 DSH 会话时，保留显式选择的推理档；未指定时自动锁定该模型支持的最高推理档"
              value={values.enforceManualDeepSeekHigh}
              onValueChange={async (enforceManualDeepSeekHigh) => {
                if (savingSettingsRef.current) return;
                savingSettingsRef.current = true;
                try {
                  await settings.save({ ...values, enforceManualDeepSeekHigh }, settings.revision);
                } catch {
                  // saveError is surfaced by useSettings
                } finally {
                  savingSettingsRef.current = false;
                }
              }}
              disabled={disabled}
            />
          )}
          {advancedOpen && (
            <SettingsSwitch
              testID="dsh-create-guard-enabled"
              label="新建 DSH 会话守护（熔断切换与推理档守护）"
              hint="手动新建 DSH 会话时按熔断状态自动切换可用供应商，并守护推理档选择。关闭后手动会话按原样创建；插件派发的托管子代理不受此开关影响。"
              value={values.createGuardEnabled}
              onValueChange={async (createGuardEnabled) => {
                if (savingSettingsRef.current) return;
                savingSettingsRef.current = true;
                try {
                  await settings.save({ ...values, createGuardEnabled }, settings.revision);
                } catch {
                  // saveError is surfaced by useSettings
                } finally {
                  savingSettingsRef.current = false;
                }
              }}
              disabled={disabled}
            />
          )}
          {advancedOpen && (
            <SettingsInput
              ref={priorityInputRef}
              testID="dsh-supplier-priority-input"
              label="供应商优先级"
              hint="英文逗号分隔供应商名，例如 supplier-a,supplier-b；留空则按 DSH 默认顺序"
              initialValue={draftPriority ?? values.supplierPriority}
              onChangeText={setDraftPriority}
              placeholder="supplier-a, supplier-b"
              disabled={disabled}
            />
          )}
          {advancedOpen && priorityDirty && (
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
          {advancedOpen && (
            <SettingsAction
              testID="dsh-reset-defaults"
              label="恢复默认设置"
              hint="委派策略、权限开关、手动会话锁定与供应商优先级全部恢复为默认值"
              actionLabel="恢复默认"
              onPress={() => {
                void handleResetDefaults();
              }}
              disabled={settings.saving}
            />
          )}
        </SettingsCard>
      )}
    </View>
  );
}
