import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { cleanupStalePatchFiles, defaultPatchDir } from "./server/dsh-patch.ts";
import { exportSuppliersToLocalDsh, importSuppliersFromLocalDsh } from "./server/dsh-sync.ts";
import { createDshAclSkillCleanupScheduler, type DshAclSkillCleanupScheduler } from "./server/dsh-temp-cleanup.ts";
import { DshOrchestrator } from "./server/engine.ts";
import { requireServicePaseo, ServicePaseoAdapter, type ServicePaseoClient } from "./server/service-paseo-adapter.ts";
import type { PaseoApi } from "./server/paseo-types.ts";
import { createManagedDshProvider } from "./server/managed-provider.ts";
import { fetchUpstreamModels } from "./server/model-fetcher.ts";
import { MANAGED_DSH_PROVIDER_ID, ModelCatalogCache, parseDshModelEntry, summarizeAvailableModels } from "./server/models.ts";
import { buildDispatchToolDescription, buildFollowupToolDescription, buildOrchestratorPrompt, ORCHESTRATOR_TOOL_NAMES, selectOrchestratorTools, shouldInjectOrchestrator, type DynamicPromptContext, type OrchestratorToolName } from "./server/prompt.ts";
import { SettingsGate } from "./server/settings-gate.ts";
import { StateStore } from "./server/state-store.ts";
import { SupplierStore } from "./server/supplier-store.ts";
import { SupplierHealthProbe } from "./server/supplier-health-probe.ts";
import { LocalUpstreamProxy } from "./server/upstream-proxy.ts";
import { createFailureThrottle, redactHomePath, sanitizeLogText } from "./server/log-sanitize.ts";
import { sanitizeDisplayText, sanitizeRpcError, wrapPluginHandler } from "./server/rpc-boundary.ts";
import { buildDshPoolHealthView, createDshUsageSource } from "./server/usage-source.ts";
import {
  clearBreaker,
  getCapabilities,
  deleteSupplier,
  exportSuppliersJson,
  exportToLocalDsh,
  fetchSupplierModels,
  getSupplierFailureFacts,
  getSnapshot,
  getSupplierRegistry,
  importFromLocalDsh,
  importSuppliersJson,
  probeSupplierHealth,
  reorderSupplier,
  resetState,
  statusUpdates,
  testSupplierConnection,
  toggleSupplier,
  updateRoutingRoles,
  upsertSupplier,
} from "./shared/contracts.ts";
import { orchestratorSettings, SCHEDULING_DISPATCH_DEFAULT_SEMANTICS, SCHEDULING_THINKING_TIERS, THINKING_LEVELS, type OrchestratorSettingsValues } from "./shared/settings.ts";
import { resolveRedactedHeaders, sameUrlOrigin } from "./shared/suppliers.ts";

export interface ServerContributionOptions {
  createDaemonClient?: () => ServicePaseoClient;
  supplierStore?: SupplierStore;
  /** Test injection point for the durable state store (fault-injected fs doubles, dispatch 140-A). */
  stateStore?: StateStore;
  dshHome?: string;
  recoveryDelaysMs?: readonly number[];
  notifyRetryDelaysMs?: readonly number[];
  closeDelayMs?: number;
  /** Test injection point for the ACL scratch-dir cleanup scheduler. */
  createAclCleanupScheduler?: () => DshAclSkillCleanupScheduler;
}

const RECOVERY_DELAYS: readonly number[] = [1_500, 5_000, 15_000, 30_000, 60_000];
// One background recovery pass may need a full probe + timeline read + forced catalog refresh +
// replacement create; 15s routinely expired mid-failover and aborted healthy recovery work.
const RECOVERY_TIMEOUT_MS = 90_000;

export function createServerContribution(options?: ServerContributionOptions) {
  return function contribute(server: PluginServerContext) {
    const store = options?.stateStore ?? new StateStore();
    const supplierStore = options?.supplierStore ?? new SupplierStore();
    let disposed = false;
    // 派单 154-A 根因修复：catalog 刷新回调触发的 stale breaker 清理是 fire-and-forget 写盘。Windows 上目标文件
    // 被并发读取时 rename 可耗尽 StateStore 的有界重试并 reject；旧实现 .catch(() => undefined) 把它静默吞掉。
    // 按连续失败节流记录脱敏日志（首条 + 每第 10 条，成功重置）；下一次目录刷新仍调用同一清理入口，因此会自动重试。
    const pruneLogThrottle = createFailureThrottle();
    const pruneStaleBreakersBestEffort = async (validModelIds: ReadonlySet<string>): Promise<void> => {
      try {
        await store.pruneStaleBreakers(validModelIds);
        pruneLogThrottle.reset();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (disposed || /write aborted:/.test(message)) return;
        if (pruneLogThrottle.next()) {
          console.warn(`[dsh-orchestrator] Stale breaker prune persist failed (x${pruneLogThrottle.count()}): ${sanitizeLogText(redactHomePath(message))}`);
        }
      }
    };
    const catalog = new ModelCatalogCache(30_000, {
      localCatalogProvider: () => {
        if (!supplierStore.hasActiveManagedSuppliers()) return null;
        return {
          models: supplierStore.buildRawProviderModels(),
          defaultModel: supplierStore.resolveEffectiveDefaultModelName() ?? undefined,
        };
      },
      onCatalogRefreshed: (models) => {
        if (disposed || supplierStore.hasActiveManagedSuppliers() || models.length === 0) return;
        const activeIds = new Set(models.map((m) => m.id.trim()).filter(Boolean));
        if (activeIds.size === 0) return;
        void pruneStaleBreakersBestEffort(activeIds);
      },
    });
    // R224 S-A5: Wave 2B requires the real host-provided server.paseo; fail closed at the entry
    // when it is missing or unusable instead of falling back to a self-managed connection layer.
    const daemon = options?.createDaemonClient?.() ?? new ServicePaseoAdapter(requireServicePaseo(server));
    const proxy = new LocalUpstreamProxy();
    const healthProbe = new SupplierHealthProbe({
      supplierStore,
      proxy,
      dshHome: options?.dshHome,
      isDisposed: () => disposed,
    });
    const patchDir = defaultPatchDir(store.filePath);
    const recoveryDelays = options?.recoveryDelaysMs ?? RECOVERY_DELAYS;
    const closeDelayMs = options?.closeDelayMs ?? 5_000;
    const activePatchFiles = new Set<string>();
    const subscribers = new Set<() => void>();
    let notifyTimer: ReturnType<typeof setTimeout> | undefined;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let recoveryDueAt: number | undefined;
    let recoveryInFlight = false;
    let recoveryAttempts = 0;
    const recoveryLogThrottle = createFailureThrottle();
    let startupFull = false;
    let activeSignature = "";
    let initialized = false;
    let syncRecovery: (opts?: { enableStartupFull?: boolean; resetAttempts?: boolean }) => void = () => {};

    const aclCleanup = options?.createAclCleanupScheduler?.() ?? createDshAclSkillCleanupScheduler();
    void cleanupStalePatchFiles(patchDir, { excludePaths: activePatchFiles, maxMtimeMs: Date.now() }).catch(() => undefined);
    aclCleanup.schedule();
    // DSH-03（派单 134-C）：registerProvider 为底线 >=0.22.0 内必然在位的 dsh-managed 核心能力，
    // 直调 fail-fast——缺失即加载失败，绝不 ?. 静默跳过掩盖契约违规（对齐 antigravity/sw）。
    server.registerProvider(
      createManagedDshProvider({
        proxy,
        supplierStore,
        dshHome: options?.dshHome,
        patchDir,
        activePatchFiles,
        onProcessFinished: () => aclCleanup.schedule(),
      }),
    );

    const notifySubscribers = () => {
      if (disposed || notifyTimer || !subscribers.size) return;
      notifyTimer = setTimeout(() => {
        notifyTimer = undefined;
        for (const emit of subscribers) emit();
      }, 150);
      notifyTimer.unref?.();
    };

    const engine = new DshOrchestrator({
      store,
      catalog,
      daemon,
      supplierStore,
      managedProviderId: MANAGED_DSH_PROVIDER_ID,
      // Official user-facing push channel for dead-letter / all-exhausted events. notifications
      // 至迟 0.21.3 已在位（底线 >=0.22.0 内必然支持），直读透传（DSH-03，派单 134-C）。
      userNotifications: server.notifications,
      ...(options?.notifyRetryDelaysMs ? { notifyRetryDelaysMs: options.notifyRetryDelaysMs } : {}),
      onChanged: () => {
        notifySubscribers();
        syncRecovery();
      },
    });

    const settingsGate = new SettingsGate({
      handle: server.registerSettings(orchestratorSettings),
      isDisposed: () => disposed,
    });

    // B-DSH-2（默认关闭）：原生「用量」面板的 DSH 池健康状态源。discover() 每次读取实时
    // 设置门（订阅推送），修改 usagePanelEnabled 后无需重启插件即动态生效；fetch() 只读
    // 内存中的供应商注册表与熔断器状态，零厂商请求。registerUsageSource 自 v0.11.0 在位
    // （底线 >=0.22.0 内必然支持），直调 fail-fast（DSH-03，派单 134-C）。
    server.registerUsageSource(
      createDshUsageSource({
        isEnabled: () => settingsGate.values.usagePanelEnabled,
        readPool: () => {
          const rawModels = supplierStore.buildRawProviderModels();
          const candidates = rawModels.map(parseDshModelEntry);
          const nowMs = Date.now();
          return buildDshPoolHealthView({
            document: supplierStore.getDocument(),
            statuses: store.buildSupplierStatuses(candidates, nowMs),
            // 派单 143-A DSH03：用量面板“当前活跃路由”用唯一调度解析（实际 DeepSeek），
            // 旧 resolveEffectiveDefaultModelName() 是手动新会话默认（可能仍是 qwen4-max），不再复用。
            defaultModelName: supplierStore.resolveSchedulingModelName(),
            degraded: store.isDegraded,
            nowMs,
          });
        },
      }),
    );

    const clearRecoveryTimer = () => {
      if (recoveryTimer) clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      recoveryDueAt = undefined;
    };

    const nextDelay = (attempt: number): number => recoveryDelays[Math.min(Math.max(0, attempt), Math.max(0, recoveryDelays.length - 1))] ?? 60_000;

    const scheduleAt = (dueAt: number) => {
      if (disposed || recoveryInFlight) return;
      const now = Date.now();
      const effectiveDueAt = Math.max(now + 50, Math.ceil(dueAt));
      if (recoveryTimer && recoveryDueAt !== undefined && recoveryDueAt <= effectiveDueAt) return;
      clearRecoveryTimer();
      recoveryDueAt = effectiveDueAt;
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        recoveryDueAt = undefined;
        void runRecoveryPass();
      }, effectiveDueAt - now);
      recoveryTimer.unref?.();
    };

    const scheduleWatchdog = (nowMs: number): boolean => {
      if (disposed || recoveryInFlight) return false;
      const wakeAt = engine.nextWakeAt({ nowMs, allowFailover: settingsGate.isReady() });
      if (wakeAt === null) return false;
      scheduleAt(wakeAt);
      return true;
    };

    const currentSignature = (nowMs: number): string =>
      engine.recoveryWorkSignature({ includeAllRunning: startupFull && settingsGate.isReady(), allowFailover: settingsGate.isReady(), nowMs });

    /** The only recovery scheduler: driven by a stable signature plus `engine.nextWakeAt()`. */
    syncRecovery = (opts?: { enableStartupFull?: boolean; resetAttempts?: boolean }) => {
      if (disposed || !initialized) return;
      if (opts?.enableStartupFull) startupFull = settingsGate.isReady();
      const nowMs = Date.now();
      const signature = currentSignature(nowMs);
      if (!signature) {
        clearRecoveryTimer();
        recoveryAttempts = 0;
        activeSignature = "";
        startupFull = false;
        scheduleWatchdog(nowMs);
        return;
      }
      if (opts?.resetAttempts || signature !== activeSignature) {
        activeSignature = signature;
        recoveryAttempts = 0;
      }
      const delay = nextDelay(recoveryAttempts);
      recoveryAttempts += 1;
      scheduleAt(nowMs + delay);
    };

    const runRecoveryPass = async (): Promise<void> => {
      if (disposed || recoveryInFlight) return;
      if (!currentSignature(Date.now())) {
        syncRecovery();
        return;
      }
      recoveryInFlight = true;
      const hadStartupFull = startupFull && settingsGate.isReady();
      try {
        await daemon.withPaseoApi(
          (paseo: PaseoApi, signal: AbortSignal) =>
            engine.reconcile(paseo, settingsGate.values, { force: true, allowFailover: settingsGate.isReady(), signal }),
          { timeoutMs: RECOVERY_TIMEOUT_MS },
        );
        // One successful startup sweep is enough: keeping this flag on would re-poll every healthy
        // long-running job every 60s and rewrite the state file for no new information.
        if (hadStartupFull) startupFull = false;
        recoveryLogThrottle.reset();
      } catch (error) {
        // G2-6 (dispatch 51-B): redacted + capped + throttled (1st + every 10th) instead of a raw
        // error-object dump; a successful pass resets the streak.
        if (!disposed && recoveryLogThrottle.next()) {
          // M1（派单 137-A）：恢复/初始化失败可携带 supplierStore.load() 抛出的原始 fs 错误
          // （providers.json/secrets.json 位于 home 内），错误文本整段归一 ~。
          console.warn(`[dsh-orchestrator] Background recovery pass failed (x${recoveryLogThrottle.count()}): ${sanitizeLogText(redactHomePath(error instanceof Error ? error.message : String(error)))}`);
        }
      } finally {
        recoveryInFlight = false;
      }
      if (!disposed) syncRecovery();
    };

    const stopSettingsWatch = settingsGate.subscribe(({ becameReady }) => {
      notifySubscribers();
      if (becameReady) syncRecovery({ enableStartupFull: true, resetAttempts: true });
    });

    const readyPromise = Promise.allSettled([store.load(), supplierStore.load(), settingsGate.refresh()])
      .then(async (results) => {
        for (const result of results) {
          if (result.status === "rejected") {
            console.error(`[dsh-orchestrator] Initialization error: ${sanitizeLogText(redactHomePath(result.reason instanceof Error ? result.reason.message : String(result.reason)))}`);
          }
        }
        if (disposed) return;
        initialized = true;
        if (supplierStore.hasActiveManagedSuppliers()) {
          await pruneStaleBreakersBestEffort(supplierStore.activeModelIds());
        }
        syncRecovery({ enableStartupFull: true, resetAttempts: true });
      });

    const currentPromptContext = (): DynamicPromptContext | undefined => {
      if (!supplierStore.hasActiveManagedSuppliers()) return undefined;
      return {
        availableModels: summarizeAvailableModels(supplierStore.buildRawProviderModels()),
        routingRoles: supplierStore.getDocument().routingRoles,
      };
    };

    const syncAfterSupplierMutation = async (paseo: PaseoApi): Promise<{ catalogRefreshed: boolean; warning: string | null }> => {
      catalog.invalidate();
      if (supplierStore.hasActiveManagedSuppliers()) {
        await pruneStaleBreakersBestEffort(supplierStore.activeModelIds());
      }
      let catalogRefreshed = false;
      let warning: string | null = null;
      try {
        await paseo.providers.refresh?.({ providers: [MANAGED_DSH_PROVIDER_ID as never] });
        catalogRefreshed = true;
      } catch (err) {
        // 140-A（DSH-F1）：warning 经 upsertSupplier 成功返回直进设置屏 toast，属展示文本出口，
        // 构造点统一脱敏（主目录 + 凭据形状），功能字段 registry/catalogRefreshed 不受影响。
        warning = sanitizeDisplayText(err instanceof Error ? err.message : String(err));
      }
      notifySubscribers();
      syncRecovery();
      return { catalogRefreshed, warning };
    };

    const refreshSupplierStoreIfUnloaded = async (paseo?: PaseoApi): Promise<boolean> => {
      if (supplierStore.isLoaded) return true;
      try {
        await supplierStore.ensureLoaded();
      } catch {
        return false;
      }
      if (disposed) return false;
      if (paseo) {
        await syncAfterSupplierMutation(paseo);
      } else {
        catalog.invalidate();
        if (supplierStore.hasActiveManagedSuppliers()) {
          await pruneStaleBreakersBestEffort(supplierStore.activeModelIds());
        }
        notifySubscribers();
        syncRecovery();
      }
      return true;
    };

    const resolveApiKeyForRequest = (input: { apiKey?: string; supplierId?: string; baseURL: string }): string => {
      const explicit = input.apiKey?.trim();
      if (explicit) return explicit;
      if (input.supplierId) {
        const existing = supplierStore.getDocument().suppliers.find((s) => s.id === input.supplierId);
        const saved = supplierStore.getSecret(input.supplierId);
        if (saved) {
          // 沿用本机已存密钥仅限同 origin：修改服务器地址后旧密钥绝不发往新地址。
          const sameOrigin = Boolean(existing) && sameUrlOrigin(existing!.baseURL, input.baseURL);
          if (!sameOrigin) {
            throw new Error("修改服务器地址后请重新填写 API Key 再测试");
          }
          return saved;
        }
        return "";
      }
      return "";
    };

    // DSH-L1/P4-10: the client editor only ever sees [REDACTED] placeholders for secret headers.
    // The SINGLE origin-based decision (resolveRedactedHeaders) is shared with save and import:
    // same-origin placeholders backfill from the stored supplier; cross-origin/anonymous
    // placeholders are dropped, never sent literally.
    const resolveHeadersForRequest = (input: { headers?: Record<string, string>; supplierId?: string; baseURL: string }): Record<string, string> | undefined => {
      if (!input.headers) return input.headers;
      const existing = input.supplierId
        ? supplierStore.getDocument().suppliers.find((s) => s.id === input.supplierId) ?? null
        : null;
      return resolveRedactedHeaders(existing, { baseURL: input.baseURL, headers: input.headers }).headers;
    };

    /** Shared tool gate: initialized, not disposed, settings ready, plugin enabled. */
    const runGatedTool = async <T>(action: (latest: OrchestratorSettingsValues) => Promise<T>) => {
      await readyPromise;
      const disposedResult = { text: JSON.stringify({ status: "failed", message: "dsh-orchestrator 插件已停用，请由你直接处理当前任务。" }) };
      if (disposed) return disposedResult;
      const latestState = await settingsGate.refresh();
      if (disposed) return disposedResult;
      if (latestState.status !== "ready") {
        // 140-A（DSH-F1）：设置无效/读取失败提示属工具返回展示文本，错误文本先脱敏再拼文案。
        const safeError = latestState.error ? sanitizeDisplayText(latestState.error) : null;
        const invalid = {
          status: "invalid_settings" as const,
          error: safeError,
          message: safeError
            ? `DSH 调度设置无效（${safeError}），无法按当前配置安全派发任务，请前往插件设置修复配置或由你直接处理当前任务。`
            : "DSH 调度设置尚未就绪，暂不按默认权限派发任务，请稍后重试或由你直接处理当前任务。",
        };
        return { text: JSON.stringify(invalid), structuredContent: invalid };
      }
      if (!latestState.values.enabled || !latestState.values.delegationEnabled) return { text: JSON.stringify({ status: "disabled", message: "DSH 智能调度已在设置中暂停，请由你直接处理当前任务。" }) };
      // 140-A（DSH-F1）：三个智能体工具共用的 gate 即工具抛错边界——action 上抛的原始错误
      // （含 launcher/fs 主目录路径）统一收口；取消类错误由 sanitizeRpcError 原样透传。
      let result: T;
      try {
        result = await action(latestState.values);
      } catch (error) {
        throw sanitizeRpcError(error);
      }
      return { text: JSON.stringify(result), structuredContent: result };
    };

    const dispatchTool = (settings: OrchestratorSettingsValues, promptCtx?: DynamicPromptContext, allowedToolNames: readonly OrchestratorToolName[] = ORCHESTRATOR_TOOL_NAMES) =>
      defineAgentTool({
        name: "dsh_dispatch",
        title: "委托任务给 DSH 子代理",
        description: buildDispatchToolDescription(settings, promptCtx, allowedToolNames),
        input: z.object({
          title: z.string().trim().min(1).max(120).describe("简短任务标题（4~20字）"),
          prompt: z.string().trim().min(1).max(100_000).describe("给 DSH 子代理的清晰完整任务描述与验收标准"),
          cwd: z.string().trim().min(1).optional().describe("可选工作子目录，省略则继承当前会话目录；传入工作区子目录时会自动向子代理声明目标绝对路径"),
          workspaceId: z.string().trim().min(1).optional().describe("可选工作区 ID，省略则继承当前工作区"),
          // 派单 141：调度模型由服务端 resolveSchedulingModel 锁定为 DeepSeek，工具不再暴露 model。
          // 旧调用仍可能夹带 model：zod object 默认剥离未知键，引擎亦显式忽略，不报错且不改变模型。
          thinkingOptionId: z.enum(THINKING_LEVELS).optional().describe("可选推理等级（auto/off/minimal/low/medium/high/xhigh/max），由你按任务复杂度自主决定（只决定推理等级，不选择模型）：" + SCHEDULING_THINKING_TIERS + SCHEDULING_DISPATCH_DEFAULT_SEMANTICS + "传 auto 等同省略，同样默认 high；模型明确不支持推理时如实返回 thinkingOptionId:null 与 thinkingEnabled:false"),
          // 派单 166（R65）：不增加 model 参数；升级只能请求，由程序核验 a～e 后才放行。
          escalateFromJobId: z.string().trim().min(1).optional().describe("可选：仅难题升级时传原 DeepSeek 任务的 jobId。程序核验该任务属于当前会话、已结束、目标为 DeepSeek、在实时目录该模型实际声明的最高档上正常结束至少两轮且从未升级过；不满足返回 escalation_rejected 并写明缺项。目录无千问 max 返回 escalation_unavailable，均不创建任务、不回落 DeepSeek"),
          escalationReason: z.string().trim().min(1).max(500).optional().describe("换模型原因（1～500 字）；传 escalateFromJobId 时必填，写入升级任务的 escalation.reason 并脱敏截断，供以后评估默认模型"),
        }).superRefine((value, ctx) => {
          // 派单 166（R65）：工具入参层也强制“传前者时后者必填”；引擎仍对直接调用做同一校验。
          if (value.escalateFromJobId !== undefined && value.escalationReason === undefined) {
            ctx.addIssue({ code: "custom", path: ["escalationReason"], message: "传 escalateFromJobId 时 escalationReason 必填（1～500 字，写明换模型原因）" });
          }
        }),
        execute: (input, context) => runGatedTool((latest) => engine.dispatchJob(input, context, latest)),
      });

    const followupTool = (settings: OrchestratorSettingsValues) =>
      defineAgentTool({
        name: "dsh_followup",
        title: "DSH 子任务验收返工",
        description: buildFollowupToolDescription(settings),
        input: z.object({
          jobId: z.string().trim().min(1).describe("原 DSH 任务的 jobId（见完成回调正文）"),
          prompt: z.string().trim().min(1).max(100_000).describe("具体的验收反馈、偏差说明或需要补充验证的要求"),
          // 同上：返工也固定 DeepSeek，不暴露 model；历史调用传入的 model 会被忽略且不报错。
          thinkingOptionId: z.enum(THINKING_LEVELS).optional().describe("可选调整推理等级（只提高档位，不更换模型；已升级的千问 max 任务钉定同一千问型号）：按任务复杂度选 low/high/max 等实际声明档，省略则沿用原任务等级（旧任务缺失或 auto 时默认 high）；模型明确不支持推理时如实返回 thinkingOptionId:null 与 thinkingEnabled:false"),
        }),
        execute: (input, context) => runGatedTool((latest) => engine.followupJob(input, context, latest)),
      });

    const statusTool = () =>
      defineAgentTool({
        name: "dsh_pool_status",
        title: "查看 DSH 供应商熔断池状态",
        description:
          "查看当前 DeepSeek 调度模型的权威实时可用性（canDispatch / availabilityReason / availableCount / availableSuppliers）" +
          "以及各供应商健康/熔断状态、下次重置时间与近期调度记录；同时返回默认生效推理等级 effectiveThinkingOptionId（推理模型为映射档位如 high；明确不支持推理的模型为 null 并带 thinkingEnabled=false）与目录 availableModels（仅供查看供应商/档位元数据，不是选型清单）。" +
          "调度模型默认固定为 DeepSeek：设置指定可用 DeepSeek 时优先，否则自动取最新版本；通常只需按任务选择推理等级，不选择模型。唯一程序化例外是经程序核验的难题升级：原 DeepSeek 任务在最高档正常结束至少两轮仍未完成主体时可升级到实时目录最新千问 max（qwen<版本>-max），升级任务钉定同一千问型号，全部供应商耗尽由主会话接手，不再换第三个 DSH 模型；近期记录 recentJobs 的 escalation / rounds / status 显示升级来源、原因、结局与逐轮等级/结局。" +
          "默认强制刷新模型目录以感知供应商增删改，传 refreshModels: false 可复用缓存。" +
          "可传 model 仅用于查询某个模型的熔断/可用状态，省略则查询 DeepSeek 调度模型；该查询参数不参与派发选型。",
        input: z.object({
          refreshModels: z.boolean().optional().describe("是否强制刷新 DSH 模型目录（默认 true；传 false 复用缓存）"),
          model: z.string().trim().min(1).optional().describe("仅用于熔断查看：查询指定模型的实时可用性与熔断状态（不参与派发选型），省略则查询 DeepSeek 调度模型"),
        }),
        execute: (input, context) =>
          runGatedTool((latest) => engine.buildSnapshot(context.paseo, latest, { refreshModels: input.refreshModels ?? true, cwd: context.agent.cwd, model: input.model })),
      });

    const stopOpenHook = server.addHook("agent.open.before", async ({ request }) => {
      await readyPromise;
      if (disposed || !settingsGate.isReady()) return;
      const settings = settingsGate.values;
      if (!shouldInjectOrchestrator(request, settings)) return;
      // Honour the open's capabilities: a blocked tool is neither attached nor described.
      const allowedToolNames = selectOrchestratorTools(request.capabilities);
      if (allowedToolNames.length === 0) return undefined;
      const allowed = new Set<string>(allowedToolNames);
      const promptCtx = currentPromptContext();
      const tools = [
        ...(allowed.has("dsh_dispatch") ? [dispatchTool(settings, promptCtx, allowedToolNames)] : []),
        ...(allowed.has("dsh_followup") ? [followupTool(settings)] : []),
        ...(allowed.has("dsh_pool_status") ? [statusTool()] : []),
      ];
      return {
        ...request,
        appendSystemPrompt: request.capabilities.appendSystemPrompt
          ? [...(request.appendSystemPrompt ?? []), buildOrchestratorPrompt(settings, request.provider, promptCtx, allowedToolNames)]
          : request.appendSystemPrompt,
        tools: [...request.tools, ...tools],
      };
    });

    const stopCreateHook = server.addHook("agent.create.before", async ({ request }, context) => {
      await readyPromise;
      if (disposed) return;
      const result = settingsGate.isReady() ? await engine.handleBeforeAgentCreate(request, context.paseo, settingsGate.values) : undefined;
      if (!disposed) syncRecovery();
      return result;
    });

    const stopTurnAfterHook = server.addHook("agent.turn.after", async (payload, context) => {
      await readyPromise;
      if (disposed) return;
      await engine.handleTurnAfter(payload, context, settingsGate.values, { allowFailover: settingsGate.isReady() });
      if (!disposed) syncRecovery();
    });

    const stopArchiveHook = server.addHook("agent.archive.after", async ({ agent }, context) => {
      await readyPromise;
      if (disposed) return;
      await engine.handleAgentArchiveAfter(agent, context.paseo);
      if (!disposed) syncRecovery();
    });

    const stopCloseHook = server.addHook("agent.close.after", async ({ agent }, context) => {
      await readyPromise;
      if (disposed) return;
      engine.handleAgentCloseAfter(agent, context.paseo, () => settingsGate.values, closeDelayMs, { allowFailover: () => settingsGate.isReady() });
      if (!disposed) syncRecovery();
    });

    // 140-A（DSH-F1）：与 SDK server.handle 同型的注册入口——契约上下文类型原样保留，
    // handler 统一经 wrapPluginHandler 包装；新增注册必须走此入口（契约测试断言边界标记）。
    const handleSanitized: PluginServerContext["handle"] = (contract, handler) =>
      server.handle(contract as never, wrapPluginHandler(handler as (input: any, context: any) => any) as never);

    // 140-A（DSH-F1）：全部 RPC/订阅统一经 wrapPluginHandler 在注册边界收口抛错——
    // 含主目录路径的 fs 错误（resetAfterCorruption/#persist/saveBreakerMutation 等）先脱敏
    // 再离开插件进程；宿主 describeError 只透传 message（plugin-process.js:19-21/:850）。
    // 契约测试枚举 shared/contracts 断言每个注册 handler 携带边界标记，新增未包装即红。
    handleSanitized(getSnapshot, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      const settings = (await settingsGate.refresh()).values;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      return engine.buildSnapshot(context.paseo, settings, { refreshModels: input.refreshModels, model: input.model });
    });

    handleSanitized(clearBreaker, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      const settings = (await settingsGate.refresh()).values;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      return engine.clearBreaker(context.paseo, settings, input.modelId, input.viewModel, input.supplierId);
    });

    handleSanitized(getCapabilities, async (input) => {
      void input;
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      return { clearBreakerBySupplier: true };
    });

    handleSanitized(resetState, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      // Invalidate in-flight recovery coroutines FIRST (epoch bump + stale timer disarm) so a
      // reconcile/failover suspended on an await can never write a pre-reset job back into the
      // store after the reset clears it; only then wipe the durable state.
      engine.clearTransientStateForReset();
      await store.resetAfterCorruption();
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      const settings = (await settingsGate.refresh()).values;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      notifySubscribers();
      syncRecovery({ enableStartupFull: true, resetAttempts: true });
      return engine.buildSnapshot(context.paseo, settings, { refreshModels: false, model: input.viewModel });
    });

    handleSanitized(getSupplierRegistry, async (_input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      return supplierStore.getRegistryState();
    });

    handleSanitized(getSupplierFailureFacts, async (_input, _context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      // Pure read: project configured ids as never-observed entries without touching disk/upstream.
      return proxy.getSupplierFailureFacts(supplierStore.getDocument().suppliers.map((supplier) => supplier.id));
    });

    handleSanitized(probeSupplierHealth, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      return healthProbe.probe(input, (context as { signal?: AbortSignal } | undefined)?.signal);
    });

    handleSanitized(upsertSupplier, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      await supplierStore.upsertSupplier(input);
      const sync = await syncAfterSupplierMutation(context.paseo);
      return {
        registry: supplierStore.getRegistryState(),
        catalogRefreshed: sync.catalogRefreshed,
        warning: sync.warning,
      };
    });

    handleSanitized(deleteSupplier, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      await supplierStore.deleteSupplier(input.supplierId);
      const sync = await syncAfterSupplierMutation(context.paseo);
      return {
        registry: supplierStore.getRegistryState(),
        catalogRefreshed: sync.catalogRefreshed,
      };
    });

    handleSanitized(toggleSupplier, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      await supplierStore.toggleSupplier(input.supplierId, input.enabled);
      const sync = await syncAfterSupplierMutation(context.paseo);
      return {
        registry: supplierStore.getRegistryState(),
        catalogRefreshed: sync.catalogRefreshed,
      };
    });

    handleSanitized(reorderSupplier, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      await supplierStore.reorderSupplier(input.supplierId, input.direction);
      const sync = await syncAfterSupplierMutation(context.paseo);
      return {
        registry: supplierStore.getRegistryState(),
        catalogRefreshed: sync.catalogRefreshed,
      };
    });

    handleSanitized(updateRoutingRoles, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      await supplierStore.updateRoutingRoles(input.routingRoles);
      const sync = await syncAfterSupplierMutation(context.paseo);
      return {
        registry: supplierStore.getRegistryState(),
        catalogRefreshed: sync.catalogRefreshed,
      };
    });

    handleSanitized(fetchSupplierModels, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      return fetchUpstreamModels({
        baseURL: input.baseURL,
        apiKey: resolveApiKeyForRequest(input),
        headers: resolveHeadersForRequest(input),
        isDisposed: () => disposed,
      });
    });

    handleSanitized(testSupplierConnection, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      const started = Date.now();
      try {
        const res = await fetchUpstreamModels({
          baseURL: input.baseURL,
          apiKey: resolveApiKeyForRequest(input),
          headers: resolveHeadersForRequest(input),
          timeoutMs: 10_000,
          isDisposed: () => disposed,
        });
        return { ok: true, latencyMs: res.latencyMs, modelCount: res.models.length, error: null };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.max(0, Date.now() - started),
          modelCount: 0,
          // 140-A（DSH-F1）：error 字段经客户端 toast/结果态逐字渲染，属成功返回展示文本出口。
          error: sanitizeDisplayText(err instanceof Error ? err.message : String(err)),
        };
      }
    });

    handleSanitized(importFromLocalDsh, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      const imported = await importSuppliersFromLocalDsh({ dshHome: options?.dshHome });
      let importedCount = 0;
      if (imported.suppliers.length > 0) {
        const res = await supplierStore.importSuppliers({
          suppliers: imported.suppliers,
          secrets: imported.secrets,
          envDerivedSecretIds: imported.envDerivedSecretIds,
          mode: input.mode,
        });
        importedCount = res.importedCount;
        await syncAfterSupplierMutation(context.paseo);
      }
      return {
        registry: supplierStore.getRegistryState(),
        importedCount,
        missingKeySuppliers: imported.missingKeySuppliers,
        sourceProfile: imported.sourceProfile,
      };
    });

    handleSanitized(exportToLocalDsh, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      if (supplierStore.loadError !== null) {
        throw new Error(supplierStore.loadError);
      }
      return exportSuppliersToLocalDsh({
        document: supplierStore.getDocument(),
        secrets: supplierStore.getSecretsSnapshot(),
        dshHome: options?.dshHome,
        isDisposed: () => disposed,
      });
    });

    handleSanitized(exportSuppliersJson, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      if (supplierStore.loadError !== null) {
        throw new Error(supplierStore.loadError);
      }
      const bundle = supplierStore.exportBundle(input.includeSecrets);
      return {
        json: `${JSON.stringify(bundle, null, 2)}\n`,
        supplierCount: bundle.suppliers.length,
        includesSecrets: input.includeSecrets,
      };
    });

    handleSanitized(importSuppliersJson, async (input, context) => {
      await readyPromise;
      if (disposed) throw new Error("dsh-orchestrator has been disposed.");
      await refreshSupplierStoreIfUnloaded(context.paseo);
      const res = await supplierStore.importBundleJson(input.json, input.mode);
      const sync = await syncAfterSupplierMutation(context.paseo);
      return {
        registry: supplierStore.getRegistryState(),
        importedCount: res.importedCount,
        catalogRefreshed: sync.catalogRefreshed,
        strippedRedactedHeaderCount: res.strippedRedactedHeaderCount,
        strippedApiKeyEnvCount: res.strippedApiKeyEnvCount,
      };
    });

    handleSanitized(statusUpdates, async (input, context) => {
      await readyPromise;
      if (disposed || context.signal.aborted) return;
      let closed = false;
      let inFlight = false;
      let queued = false;

      const pushCurrent = async (): Promise<void> => {
        if (closed || disposed || context.signal.aborted) return;
        if (inFlight) {
          queued = true;
          return;
        }
        inFlight = true;
        try {
          do {
            queued = false;
            const settings = (await settingsGate.refresh()).values;
            if (closed || disposed || context.signal.aborted) return;
            const snapshot = await engine.buildSnapshot(context.paseo, settings, { model: input.model });
            if (closed || disposed || context.signal.aborted) return;
            await context.push(snapshot);
          } while (queued && !closed && !disposed && !context.signal.aborted);
        } catch (error) {
          if (!closed && !disposed && !context.signal.aborted) console.error(`[dsh-orchestrator] Failed to push status update: ${sanitizeLogText(error instanceof Error ? error.message : String(error))}`);
        } finally {
          inFlight = false;
        }
      };

      const listener = () => void pushCurrent();
      subscribers.add(listener);
      const onAbort = () => {
        closed = true;
        subscribers.delete(listener);
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
      await pushCurrent();
      await new Promise<void>((resolveWait) => {
        if (context.signal.aborted) return resolveWait();
        context.signal.addEventListener("abort", () => resolveWait(), { once: true });
      });
      closed = true;
      subscribers.delete(listener);
    });

    return async () => {
      disposed = true;
      healthProbe.dispose();
      aclCleanup.dispose();
      clearRecoveryTimer();
      if (notifyTimer) {
        clearTimeout(notifyTimer);
        notifyTimer = undefined;
      }
      subscribers.clear();
      stopSettingsWatch();
      stopOpenHook();
      stopCreateHook();
      stopTurnAfterHook();
      stopArchiveHook();
      stopCloseHook();
      try {
        await engine.dispose();
      } finally {
        // engine.dispose() already seals the store; guarantee it even if the engine teardown throws.
        store.dispose();
        await supplierStore.dispose().catch(() => undefined);
      }
      await proxy.close().catch(() => undefined);
      await Promise.allSettled([cleanupStalePatchFiles(patchDir, { excludePaths: activePatchFiles }), daemon.dispose()]);
    };
  };
}

export default function contribute(server: PluginServerContext) {
  return createServerContribution()(server);
}
