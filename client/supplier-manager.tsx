import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import {
  deleteSupplier,
  exportSuppliersJson,
  exportToLocalDsh,
  fetchSupplierModels,
  getSupplierRegistry,
  importFromLocalDsh,
  importSuppliersJson,
  reorderSupplier,
  testSupplierConnection,
  toggleSupplier,
  updateRoutingRoles,
  upsertSupplier,
  type SupplierRegistryState,
} from "../shared/contracts";
import {
  ALL_THINKING_LEVELS,
  THINKING_LABELS,
  clampMaxTokensForContextWindow,
  cloneReasoningEfforts,
  compatForPreset,
  describeInvalidHttpHeaders,
  findInvalidHttpHeaders,
  inferModelDefaults,
  inferOfficialThinkingProfile,
  isDeepSeekModelName,
  reasoningEffortsFromLevels,
  sameUrlOrigin,
  selectedThinkingLevels,
  slugifySupplierId,
  type CompatPreset,
  type DiscoveredModel,
  type ManagedModelConfig,
  type ManagedSupplierConfig,
  type RoutingRoles,
  type SupplierCompat,
  type SupplierPublicView,
  type ThinkingLevelKey,
} from "../shared/suppliers";

function importStrippedSuffix(res: { strippedRedactedHeaderCount?: number; strippedApiKeyEnvCount?: number }): string {
  const headerCount = res.strippedRedactedHeaderCount ?? 0;
  const apiKeyEnvCount = res.strippedApiKeyEnvCount ?? 0;
  if (headerCount === 0 && apiKeyEnvCount === 0) return "";
  const parts: string[] = [];
  if (headerCount > 0) parts.push(`已忽略 ${headerCount} 个脱敏占位敏感头`);
  if (apiKeyEnvCount > 0) parts.push(`已剥离 ${apiKeyEnvCount} 个外部环境变量绑定`);
  return `（${parts.join("、")}，请按需补填）`;
}

const COMPAT_PRESET_OPTIONS: readonly { label: string; value: CompatPreset }[] = [
  { label: "Qwen / 百炼 / 代理默认（推荐）", value: "qwen_compat" },
  { label: "通用 OpenAI 兼容", value: "openai_standard" },
  { label: "DeepSeek 官方", value: "deepseek_official" },
  { label: "自定义兼容参数", value: "custom" },
];

interface SupplierDraft {
  previousId?: string;
  id: string;
  idTouched: boolean;
  displayName: string;
  enabled: boolean;
  baseURL: string;
  apiKey: string;
  hasStoredKey: boolean;
  apiKeyMasked: string | null;
  clearApiKey: boolean;
  compatPreset: CompatPreset;
  compat: SupplierCompat;
  headersText: string;
  models: ManagedModelConfig[];
  apiKeyEnv: string;
  /** Origin of the persisted supplier when the draft was opened; null for a brand-new draft. */
  storedBaseURL: string | null;
  /** True once the user explicitly types in the apiKeyEnv field during this draft session. */
  apiKeyEnvEdited: boolean;
}

function emptyDraft(): SupplierDraft {
  return {
    id: "",
    idTouched: false,
    displayName: "",
    enabled: true,
    baseURL: "",
    apiKey: "",
    hasStoredKey: false,
    apiKeyMasked: null,
    clearApiKey: false,
    compatPreset: "qwen_compat",
    compat: compatForPreset("qwen_compat"),
    headersText: "",
    models: [],
    apiKeyEnv: "",
    storedBaseURL: null,
    apiKeyEnvEdited: false,
  };
}

function draftFromSupplier(supplier: SupplierPublicView): SupplierDraft {
  const headerLines = Object.entries(supplier.headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  return {
    previousId: supplier.id,
    id: supplier.id,
    idTouched: true,
    displayName: supplier.displayName,
    enabled: supplier.enabled,
    baseURL: supplier.baseURL,
    apiKey: "",
    hasStoredKey: supplier.hasApiKey,
    apiKeyMasked: supplier.apiKeyMasked,
    clearApiKey: false,
    compatPreset: supplier.compatPreset,
    compat: { ...supplier.compat },
    headersText: headerLines,
    models: supplier.models.map((m) => ({
      ...m,
      input: [...m.input],
      reasoningEfforts: cloneReasoningEfforts(m.reasoningEfforts),
    })),
    apiKeyEnv: supplier.apiKeyEnv ?? "",
    storedBaseURL: supplier.baseURL,
    apiKeyEnvEdited: false,
  };
}

function parseHeadersText(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new Error(`自定义请求头格式错误（应为 Header-Name: value）：${line}`);
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name) throw new Error(`自定义请求头名不能为空：${line}`);
    headers[name] = value;
  }
  // 240-O R106 D3: live validation uses the same Node-compatible rules as the server store.
  if (findInvalidHttpHeaders(headers).length > 0) {
    throw new Error(`自定义请求头不合法：${describeInvalidHttpHeaders(headers)}。请修改或删除对应请求头后重试。`);
  }
  return headers;
}

/**
 * DSH-L3: normalized request-parameter snapshot taken when a fetch/test request is issued.
 * Late results are discarded when the current draft no longer matches the snapshot, in addition
 * to the draft-session generation guard. headersText is normalized line-wise (trim + drop empty
 * lines) so purely cosmetic whitespace edits do not discard an otherwise matching result.
 */
export interface DraftRequestSnapshot {
  baseURL: string;
  apiKey: string;
  headersText: string;
  clearApiKey: boolean;
}

type DraftRequestParams = Pick<SupplierDraft, "baseURL" | "apiKey" | "headersText" | "clearApiKey">;

export function snapshotDraftRequestParams(draft: DraftRequestParams): DraftRequestSnapshot {
  return {
    baseURL: draft.baseURL.trim(),
    apiKey: draft.apiKey.trim(),
    headersText: draft.headersText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join("\n"),
    clearApiKey: draft.clearApiKey,
  };
}

export function draftRequestSnapshotMatches(snapshot: DraftRequestSnapshot, draft: DraftRequestParams | null): boolean {
  if (!draft) return false;
  const current = snapshotDraftRequestParams(draft);
  return (
    current.baseURL === snapshot.baseURL &&
    current.apiKey === snapshot.apiKey &&
    current.headersText === snapshot.headersText &&
    current.clearApiKey === snapshot.clearApiKey
  );
}

function formatContextBadge(model: Pick<ManagedModelConfig, "contextWindow" | "input" | "reasoningEfforts">): string {
  const ctx =
    model.contextWindow >= 1_000_000
      ? `${Math.round((model.contextWindow / 1_000_000) * 10) / 10}M`
      : `${Math.round(model.contextWindow / 1000)}K`;
  const modalities = model.input.includes("image") ? "图文" : "文本";
  const levels = selectedThinkingLevels(model.reasoningEfforts);
  return levels.length > 0 ? `${ctx} · ${modalities} · 思考: ${levels.join("/")}` : `${ctx} · ${modalities} · 无思考`;
}

function CompactButton({
  testID,
  label,
  icon,
  tone = "neutral",
  disabled = false,
  theme,
  onPress,
}: {
  testID?: string;
  label: string;
  icon?: string;
  tone?: "neutral" | "accent" | "danger";
  disabled?: boolean;
  theme: PluginSurfaceProps["theme"];
  onPress: () => void;
}) {
  const background =
    tone === "accent"
      ? theme.colors.accent
      : tone === "danger"
        ? theme.colors.statusDanger
        : theme.colors.surface2;
  const textColor =
    tone === "accent" || tone === "danger"
      ? theme.colors.accentForeground ?? "#ffffff"
      : theme.colors.foreground;

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        flexShrink: 0,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: background,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon && <Icon name={icon} size={13} color={textColor} />}
      <Text style={{ fontSize: 12, fontWeight: "600", color: textColor }}>{label}</Text>
    </Pressable>
  );
}

/**
 * U2 wrappers: host settings rows are full rows; inside styled custom containers they are only
 * allowed as a custom component's root return value (COMMON-R6 §3.1). These wrappers keep the
 * exact same rendered rows while satisfying the layout contract.
 */
function CompatPresetSelect({
  testID = "dsh-editor-compat-preset",
  value,
  disabled,
  onValueChange,
}: {
  testID?: string;
  value: CompatPreset;
  disabled: boolean;
  onValueChange: (preset: CompatPreset) => void;
}) {
  return (
    <SettingsSelect
      testID={testID}
      label="接口兼容预设"
      hint="Qwen/百炼/代理默认自动填入 thinkingFormat: qwen 等参数"
      value={value}
      options={COMPAT_PRESET_OPTIONS}
      disabled={disabled}
      onValueChange={onValueChange}
    />
  );
}

function RoutingRoleSelect({
  field,
  testID,
  label,
  hint,
  value,
  options,
  disabled,
  onValueChange,
}: {
  field: string;
  testID?: string;
  label: string;
  hint: string;
  value: string;
  options: { label: string; value: string }[];
  disabled: boolean;
  onValueChange: (value: string) => void;
}) {
  return (
    <SettingsSelect
      testID={testID ?? `dsh-role-${field}`}
      label={label}
      hint={hint}
      value={value}
      options={options}
      disabled={disabled}
      onValueChange={onValueChange}
    />
  );
}

export function SupplierManagerSection({
  theme,
  onRegistryChanged,
}: {
  theme: PluginSurfaceProps["theme"];
  onRegistryChanged?: (state: SupplierRegistryState, meta: { mutated: boolean }) => void;
}) {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const rpcGetRegistry = useRpc(getSupplierRegistry);
  const rpcUpsertSupplier = useRpc(upsertSupplier);
  const rpcDeleteSupplier = useRpc(deleteSupplier);
  const rpcToggleSupplier = useRpc(toggleSupplier);
  const rpcReorderSupplier = useRpc(reorderSupplier);
  const rpcUpdateRoles = useRpc(updateRoutingRoles);
  const rpcFetchModels = useRpc(fetchSupplierModels);
  const rpcTestConn = useRpc(testSupplierConnection);
  const rpcImportDsh = useRpc(importFromLocalDsh);
  const rpcExportDsh = useRpc(exportToLocalDsh);
  const rpcExportJson = useRpc(exportSuppliersJson);
  const rpcImportJson = useRpc(importSuppliersJson);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [registry, setRegistry] = useState<SupplierRegistryState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SupplierDraft | null>(null);
  // DSH-L3: mirror the latest draft for async callbacks; the render closure captured at request
  // time goes stale as soon as the user edits a field while the request is in flight.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [onlySelectedModels, setOnlySelectedModels] = useState(false);
  const [manualModelId, setManualModelId] = useState("");
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [showAllThinkingModelId, setShowAllThinkingModelId] = useState<string | null>(null);
  const [testOutcome, setTestOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  // Per-model independent string drafts so numeric inputs (contextWindow/maxTokens) can be
  // freely edited (cleared, backspaced, partial numbers) without snapping back.
  const [numericDrafts, setNumericDrafts] = useState<
    Record<string, { contextWindow: string; maxTokens: string }>
  >({});

  // Concurrent operations are tracked independently so fetch/test/save/delete/export/import
  // do not clobber each other.  A ref counter is used so the same op key can be entered by
  // multiple async branches without prematurely clearing the lock.
  type OpKey = "fetch" | "test" | "save" | "delete" | "export" | "import";
  const [pendingOps, setPendingOps] = useState<Readonly<Record<OpKey, number>>>({
    fetch: 0,
    test: 0,
    save: 0,
    delete: 0,
    export: 0,
    import: 0,
  });

  // Monotonically increasing draft session token.  Async callbacks from a previous draft are
  // discarded instead of writing stale discovery/test results back into the current draft.
  const draftSessionRef = useRef(0);

  // Ref-backed operation counter used for synchronous re-entrancy guards within a single frame.
  // pendingOps state still drives disabled UI state; the ref lets us block double clicks immediately.
  const pendingOpsRef = useRef<Record<OpKey, number>>({ fetch: 0, test: 0, save: 0, delete: 0, export: 0, import: 0 });

  const beginOp = useCallback((op: OpKey) => {
    pendingOpsRef.current[op] += 1;
    setPendingOps((prev) => ({ ...prev, [op]: prev[op] + 1 }));
  }, []);

  const endOp = useCallback((op: OpKey) => {
    pendingOpsRef.current[op] = Math.max(0, pendingOpsRef.current[op] - 1);
    setPendingOps((prev) => ({ ...prev, [op]: Math.max(0, prev[op] - 1) }));
  }, []);

  const isPending = useCallback((op: OpKey) => pendingOps[op] > 0, [pendingOps]);

  const isPendingNow = useCallback((op: OpKey) => pendingOpsRef.current[op] > 0, []);

  const isLockedNow = useCallback(
    () => pendingOpsRef.current.save > 0 || pendingOpsRef.current.delete > 0 || pendingOpsRef.current.import > 0 || pendingOpsRef.current.export > 0,
    [],
  );

  const [toolsOpen, setToolsOpen] = useState(false);
  const [confirmExportDsh, setConfirmExportDsh] = useState(false);
  const [confirmJsonReplace, setConfirmJsonReplace] = useState(false);
  const [jsonPanelOpen, setJsonPanelOpen] = useState(false);
  const [includeSecretsExport, setIncludeSecretsExport] = useState(false);
  const [jsonText, setJsonText] = useState("");

  // Any change to the JSON text cancels the dangerous replace confirmation.
  useEffect(() => {
    if (confirmJsonReplace) setConfirmJsonReplace(false);
  }, [jsonText]);

  const onRegistryChangedRef = useRef(onRegistryChanged);
  onRegistryChangedRef.current = onRegistryChanged;

  const applyRegistry = useCallback(
    (next: SupplierRegistryState, mutated = true) => {
      if (!mountedRef.current) return;
      if (mutated) {
        registrySeqRef.current += 1;
      }
      setRegistry(next);
      setLoadError(null);
      setLoading(false);
      onRegistryChangedRef.current?.(next, { mutated });
    },
    [],
  );

  const registryRef = useRef(registry);
  registryRef.current = registry;
  const reloadingRef = useRef(false);
  const registrySeqRef = useRef(0);

  const reloadRegistry = useCallback(async (options?: { notifyOnResult?: boolean }) => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    setLoading(true);
    const wasLoadError = Boolean(registryRef.current?.loadError);
    const seq = registrySeqRef.current;
    try {
      const next = await rpcGetRegistry({});
      if (registrySeqRef.current !== seq) return;
      applyRegistry(next, false);
      if (!mountedRef.current) return;
      if (options?.notifyOnResult) {
        if (next.loadError) {
          toastRef.current.show("配置文件仍存在错误，请修复后再试", { variant: "warning" });
        } else if (wasLoadError) {
          toastRef.current.show("供应商配置已重新加载", { variant: "success" });
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLoading(false);
      setLoadError(err instanceof Error ? err.message : "读取供应商配置失败");
      if (options?.notifyOnResult) {
        toastRef.current.show("配置文件仍存在错误，请修复后再试", { variant: "warning" });
      }
    } finally {
      reloadingRef.current = false;
    }
  }, [rpcGetRegistry, applyRegistry]);

  useEffect(() => {
    void reloadRegistry();
  }, [reloadRegistry]);

  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;
  const inputStyle = {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
    color,
    backgroundColor: theme.colors.surface1,
  };

  // Live validation feedback for custom headers.
  const headersError = useMemo(() => {
    if (!draft) return null;
    try {
      parseHeadersText(draft.headersText);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "自定义请求头格式错误";
    }
  }, [draft?.headersText]);

  const isLocked = pendingOps.save > 0 || pendingOps.delete > 0 || pendingOps.import > 0 || pendingOps.export > 0;

  const suppliers = registry?.suppliers ?? [];
  // 派单 141：设置页只保留一个“调度模型（DeepSeek）”选择。旧 defaultModel/fastModel/complexModel
  // 仍保存在 registry.document.routingRoles 中且不被本控件改写；旧 defaultModel 继续服务手动新会话。
  const deepSeekModelOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: { label: string; value: string }[] = [{ label: "自动（DeepSeek 最新版本）", value: "" }];
    for (const s of suppliers) {
      if (!s.enabled) continue;
      for (const m of s.models) {
        if (seen.has(m.id) || !isDeepSeekModelName(m.id)) continue;
        seen.add(m.id);
        options.push({ label: m.name === m.id ? m.id : `${m.name} (${m.id})`, value: m.id });
      }
    }
    return options;
  }, [suppliers]);
  const storedSchedulingModel = registry?.document.routingRoles?.schedulingModel?.trim() ?? "";
  const schedulingModelValue = storedSchedulingModel && deepSeekModelOptions.some((option) => option.value === storedSchedulingModel)
    ? storedSchedulingModel
    : "";
  const hasAvailableDeepSeekModel = deepSeekModelOptions.length > 1;
  const schedulingModelHint = hasAvailableDeepSeekModel
    ? "调度默认固定使用 DeepSeek（dsh_dispatch / dsh_followup 仍不提供模型自选）；自动 = 设置指定可用 DeepSeek 时优先，否则取实时目录最新版本。高难度任务在最高档连续两轮未完成主体时，可经程序核验升级到实时目录最新的千问 max（不含 GLM），之后仍不行由主会话接手或按跨主机规则转 Gemini Neon"
    : "未发现可用的 DeepSeek 模型：DSH 调度默认固定只使用 DeepSeek，不会改用其他模型（程序核验的难题升级除外）；请在下方供应商中添加并启用 DeepSeek 模型";

  const openAddDraft = () => {
    draftSessionRef.current += 1;
    setDraft(emptyDraft());
    setDiscoveredModels([]);
    setModelSearch("");
    setOnlySelectedModels(false);
    setManualModelId("");
    setEditingModelId(null);
    setShowAllThinkingModelId(null);
    setTestOutcome(null);
    setNumericDrafts({});
  };

  const openEditDraft = (supplier: SupplierPublicView) => {
    draftSessionRef.current += 1;
    const nextDraft = draftFromSupplier(supplier);
    setDraft(nextDraft);
    setDiscoveredModels(supplier.models.map((m) => ({ ...m, presetMatched: true })));
    setModelSearch("");
    setOnlySelectedModels(false);
    setManualModelId("");
    setEditingModelId(null);
    setShowAllThinkingModelId(null);
    setTestOutcome(null);
    setNumericDrafts({});
  };

  const combinedCatalogForDraft = useMemo(() => {
    if (!draft) return [];
    const map = new Map<string, { config: ManagedModelConfig; selected: boolean; presetMatched: boolean }>();
    for (const m of draft.models) {
      map.set(m.id, { config: m, selected: true, presetMatched: true });
    }
    for (const d of discoveredModels) {
      if (!map.has(d.id)) {
        map.set(d.id, {
          config: {
            id: d.id,
            name: d.name,
            contextWindow: d.contextWindow,
            maxTokens: d.maxTokens,
            input: [...d.input],
            reasoningEfforts: cloneReasoningEfforts(d.reasoningEfforts),
          },
          selected: false,
          presetMatched: d.presetMatched,
        });
      }
    }
    const query = modelSearch.trim().toLowerCase();
    return [...map.values()].filter((entry) => {
      if (onlySelectedModels && !entry.selected) return false;
      if (query && !entry.config.id.toLowerCase().includes(query) && !entry.config.name.toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
  }, [draft, discoveredModels, modelSearch, onlySelectedModels]);

  const toggleDraftModel = (entry: { config: ManagedModelConfig; selected: boolean }) => {
    if (!draft) return;
    if (entry.selected) {
      setDraft({
        ...draft,
        models: draft.models.filter((m) => m.id !== entry.config.id),
      });
      setNumericDrafts((prev) => {
        const next = { ...prev };
        delete next[entry.config.id];
        return next;
      });
    } else {
      setDraft({
        ...draft,
        models: [...draft.models, entry.config],
      });
    }
  };

  const updateSelectedModelConfig = (modelId: string, updater: (prev: ManagedModelConfig) => ManagedModelConfig) => {
    if (!draft) return;
    setDraft({
      ...draft,
      models: draft.models.map((m) => (m.id === modelId ? updater(m) : m)),
    });
  };

  const handleFetchModels = async () => {
    if (!draft || isPendingNow("fetch") || isLockedNow()) return;
    if (!draft.baseURL.trim()) {
      toast.error("请先填写 Base URL");
      return;
    }
    const sessionToken = draftSessionRef.current;
    const requestSnapshot = snapshotDraftRequestParams(draft);
    beginOp("fetch");
    setTestOutcome(null);
    try {
      const headers = parseHeadersText(draft.headersText);
      const res = await rpcFetchModels({
        baseURL: draft.baseURL.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        ...(draft.previousId ? { supplierId: draft.previousId } : {}),
        headers,
      });
      if (!mountedRef.current) return;
      if (draftSessionRef.current !== sessionToken) return;
      if (!draftRequestSnapshotMatches(requestSnapshot, draftRef.current)) return;
      setDiscoveredModels(res.models);
      toast.show(`获取到 ${res.models.length} 个模型（${res.latencyMs}ms）`, { variant: "success" });
    } catch (err) {
      if (!mountedRef.current) return;
      if (draftSessionRef.current !== sessionToken) return;
      if (!draftRequestSnapshotMatches(requestSnapshot, draftRef.current)) return;
      toast.error(err instanceof Error ? err.message : "获取模型列表失败");
    } finally {
      if (mountedRef.current) endOp("fetch");
    }
  };

  const handleTestDraft = async () => {
    if (!draft || isPendingNow("test") || isLockedNow()) return;
    if (!draft.baseURL.trim()) {
      toast.error("请先填写 Base URL");
      return;
    }
    const sessionToken = draftSessionRef.current;
    const requestSnapshot = snapshotDraftRequestParams(draft);
    beginOp("test");
    setTestOutcome(null);
    try {
      const headers = parseHeadersText(draft.headersText);
      const res = await rpcTestConn({
        baseURL: draft.baseURL.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        ...(draft.previousId ? { supplierId: draft.previousId } : {}),
        headers,
      });
      if (!mountedRef.current) return;
      if (draftSessionRef.current !== sessionToken) return;
      if (!draftRequestSnapshotMatches(requestSnapshot, draftRef.current)) return;
      if (res.ok) {
        setTestOutcome({ ok: true, text: `连通正常 · 发现 ${res.modelCount} 个模型（${res.latencyMs}ms）` });
      } else {
        setTestOutcome({ ok: false, text: res.error ?? "连接失败" });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (draftSessionRef.current !== sessionToken) return;
      if (!draftRequestSnapshotMatches(requestSnapshot, draftRef.current)) return;
      setTestOutcome({ ok: false, text: err instanceof Error ? err.message : "测试连接失败" });
    } finally {
      if (mountedRef.current) endOp("test");
    }
  };

  const handleTestSavedSupplier = async (supplier: SupplierPublicView) => {
    if (isPendingNow("test") || isLockedNow()) return;
    beginOp("test");
    try {
      const res = await rpcTestConn({
        baseURL: supplier.baseURL,
        supplierId: supplier.id,
        headers: supplier.headers,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        toast.show(`${supplier.displayName} 连通正常（${res.modelCount} 个模型，${res.latencyMs}ms）`, { variant: "success" });
      } else {
        toast.error(`${supplier.displayName} 测试失败：${res.error ?? "未知错误"}`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "测试连接失败");
    } finally {
      if (mountedRef.current) endOp("test");
    }
  };

  const handleAddManualModel = () => {
    if (!draft) return;
    const cleanId = manualModelId.trim();
    if (!cleanId) return;
    if (draft.models.some((m) => m.id === cleanId)) {
      toast.show(`模型 ${cleanId} 已在已选列表中`, { variant: "info" });
      return;
    }
    const model = inferModelDefaults(cleanId);
    setDraft({
      ...draft,
      models: [
        ...draft.models,
        {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: [...model.input],
          reasoningEfforts: cloneReasoningEfforts(model.reasoningEfforts),
        },
      ],
    });
    setManualModelId("");
  };

  const hasRegistryLoadError = Boolean(registry?.loadError);
  // 240-O R106 D1: once the edited address leaves the stored origin, the editor must stop
  // advertising keep-on-blank for the API Key. sameUrlOrigin is the single shared criterion.
  const draftOriginChanged = Boolean(draft && draft.storedBaseURL !== null && !sameUrlOrigin(draft.storedBaseURL, draft.baseURL.trim()));

  const handleSaveDraft = async () => {
    if (hasRegistryLoadError) return;
    if (!draft || isLockedNow() || isPendingNow("save")) return;
    const sessionToken = draftSessionRef.current;
    const displayName = draft.displayName.trim();
    const baseURL = draft.baseURL.trim();
    if (!displayName || !baseURL) {
      toast.error("请填写供应商名称和 Base URL");
      return;
    }
    if (draft.enabled && draft.models.length === 0) {
      toast.error("已启用的供应商请至少选择或添加一个模型，或先关闭启用开关");
      return;
    }
    const existingIds = suppliers.map((s) => s.id).filter((id) => id !== draft.previousId);
    const id = draft.id.trim() || slugifySupplierId(displayName, existingIds);

    // Commit any in-progress numeric drafts and enforce maxTokens < contextWindow.
    const normalizedModels: ManagedModelConfig[] = draft.models.map((model) => {
      const draftValues = numericDrafts[model.id];
      if (!draftValues) return model;
      const contextWindowRaw = Number.parseInt(draftValues.contextWindow.trim(), 10);
      const maxTokensRaw = Number.parseInt(draftValues.maxTokens.trim(), 10);
      const contextWindow =
        Number.isFinite(contextWindowRaw) && contextWindowRaw >= 1024 && contextWindowRaw <= 10_000_000
          ? contextWindowRaw
          : model.contextWindow;
      const maxTokens =
        Number.isFinite(maxTokensRaw) && maxTokensRaw >= 256 && maxTokensRaw <= 2_000_000
          ? maxTokensRaw
          : model.maxTokens;
      return {
        ...model,
        contextWindow,
        maxTokens: clampMaxTokensForContextWindow(contextWindow, maxTokens),
      };
    });

    beginOp("save");
    try {
      const headers = parseHeadersText(draft.headersText);
      const supplier: ManagedSupplierConfig = {
        id,
        displayName,
        enabled: draft.enabled,
        api: "openai-completions",
        baseURL,
        compatPreset: draft.compatPreset,
        compat: draft.compat,
        headers,
        models: normalizedModels,
        ...(draft.apiKeyEnv.trim() ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
      };
      const res = await rpcUpsertSupplier({
        supplier,
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        ...(draft.clearApiKey ? { clearApiKey: true } : {}),
        ...(draft.previousId ? { previousId: draft.previousId } : {}),
        ...(draft.apiKeyEnvEdited && draft.apiKeyEnv.trim() ? { confirmApiKeyEnv: true } : {}),
      });
      if (!mountedRef.current) return;
      applyRegistry(res.registry);
      if (draftSessionRef.current !== sessionToken) return;
      draftSessionRef.current += 1;
      setDraft(null);
      setNumericDrafts({});
      if (res.warning) {
        toast.show(`供应商已保存，但目录同步提示：${res.warning}`, { variant: "warning" });
      } else {
        toast.show(`已保存供应商「${displayName}」（已启用 ${normalizedModels.length} 个模型）`, { variant: "success" });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "保存供应商失败");
    } finally {
      if (mountedRef.current) endOp("save");
    }
  };

  const handleSelectAllFiltered = () => {
    if (!draft) return;
    const map = new Map(draft.models.map((m) => [m.id, m] as const));
    for (const item of combinedCatalogForDraft) {
      if (!map.has(item.config.id)) {
        map.set(item.config.id, item.config);
      }
    }
    setDraft({ ...draft, models: [...map.values()] });
  };

  const modeSummary = hasRegistryLoadError
    ? "配置读取异常 · 只读保护中"
    : registry?.hasActiveManagedSuppliers
      ? `插件托管中 · ${suppliers.filter((s) => s.enabled && s.models.length > 0).length} 活跃源 · 0 侵入 ~/.dsh`
      : "尚未启用插件供应商 · 当前兼容本机 ~/.dsh";

  return (
    <SettingsSection
      testID="dsh-supplier-manager-section"
      title="供应商与模型管理"
      info={<Text style={{ color: muted }}>{modeSummary}</Text>}
    >
      <SettingsCard>
        {/* U1/UI-2: text actions live in the section body, never in the heading trailing slot
            (HeadingTrailing renders height:0 and collapses text buttons on narrow screens). */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <CompactButton
            testID="dsh-add-supplier-btn"
            label="添加供应商"
            icon="Plus"
            tone="accent"
            disabled={isLocked || hasRegistryLoadError}
            theme={theme}
            onPress={openAddDraft}
          />
        </View>
        {registry?.loadError ? (
          <View
            testID="dsh-registry-load-error"
            style={{
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              borderRadius: 6,
              padding: 10,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
              配置读取异常，当前处于只读保护状态，请避免误覆盖
            </Text>
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{registry.loadError}</Text>
            <CompactButton
              testID="dsh-registry-reload-btn"
              label="重新读取"
              icon="RefreshCw"
              disabled={loading || isLocked}
              theme={theme}
              onPress={() => {
                void reloadRegistry({ notifyOnResult: true });
              }}
            />
          </View>
        ) : null}
        {(registry?.loadWarnings?.length ?? 0) > 0 ? (
          <View
            testID="dsh-registry-load-warnings"
            style={{
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
              borderRadius: 6,
              padding: 10,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "600" }}>
              配置一致性提示（非致命，未自动改动任何文件）
            </Text>
            {(registry?.loadWarnings ?? []).map((warning, index) => (
              <Text key={index} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                {warning}
              </Text>
            ))}
          </View>
        ) : null}
        {loading && !registry ? (
          <SettingsRow testID="dsh-supplier-manager-loading" label="正在读取供应商配置…" />
        ) : loadError && !registry ? (
          <SettingsAction
            testID="dsh-supplier-manager-error"
            label="供应商配置读取失败"
            hint={loadError}
            actionLabel="重试"
            onPress={() => {
              void reloadRegistry();
            }}
            disabled={isLocked}
          />
        ) : suppliers.length === 0 && !draft && !hasRegistryLoadError ? (
          /* U5: keyed array — Children.toArray flattens it, so the hint row and the import action
             row each become direct card children with their own divider container. The import
             action View stands as its own row, consistent with the add action row at the top. */
          [
            <SettingsRow
              key="empty"
              testID="dsh-supplier-empty"
              label="尚未在插件内配置供应商"
              hint="可点击上方「添加供应商」，或从本机已有 DSH 配置一键导入。配置后新建会话和调度工具会直接读取这里的模型，不再依赖 CC Switch。"
            />,
            <View key="import" style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <CompactButton
                testID="dsh-empty-import-dsh-btn"
                label="从本机 DSH 导入"
                icon="Download"
                disabled={isLocked}
                theme={theme}
                onPress={() => {
                  if (isLockedNow() || isPendingNow("import")) return;
                  beginOp("import");
                  void rpcImportDsh({ mode: "merge" })
                    .then((res) => {
                      if (!mountedRef.current) return;
                      applyRegistry(res.registry);
                      if (res.importedCount === 0) {
                        toast.show("未在本机 ~/.dsh 中发现可导入的供应商", { variant: "warning" });
                      } else if (res.missingKeySuppliers.length > 0) {
                        toast.show(
                          `已导入 ${res.importedCount} 个供应商；其中 ${res.missingKeySuppliers.join("、")} 缺少明文密钥，请点编辑补充 API Key`,
                          { variant: "warning" },
                        );
                      } else {
                        toast.show(`已从本机 ${res.sourceProfile ?? "DSH"} 导入 ${res.importedCount} 个供应商`, { variant: "success" });
                      }
                    })
                    .catch((err) => {
                      if (mountedRef.current) toast.error(err instanceof Error ? err.message : "导入失败");
                    })
                    .finally(() => {
                      if (mountedRef.current) endOp("import");
                    });
                }}
              />
            </View>,
          ]
        ) : (
          <View style={{ gap: 12 }}>
            {suppliers.map((supplier, idx) => {
              const keyStatus = supplier.hasApiKey
                ? `已配置密钥 (${supplier.apiKeyMasked ?? "****"})`
                : supplier.apiKeyEnv
                  ? `使用环境变量 ${supplier.apiKeyEnv}`
                  : "未配置 API Key";
              const modelNames = supplier.models.map((m) => m.id).join("、") || "暂未勾选模型";
              return (
                <View
                  key={supplier.id}
                  testID={`dsh-managed-supplier-${supplier.id}`}
                  style={{
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 8,
                    padding: 10,
                    gap: 8,
                    opacity: supplier.enabled ? 1 : 0.65,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    {/* UI-1: the text column keeps positive width on narrow screens (flex:1 +
                        minWidth:0); the switch never shrinks. Long names/model lists wrap, the
                        baseURL stays single-line ellipsis. */}
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ color, fontWeight: "600", fontSize: 14 }}>
                        {supplier.displayName}
                        <Text style={{ color: muted, fontWeight: "400", fontSize: 12 }}> ({supplier.id})</Text>
                      </Text>
                      <Text style={{ color: muted, fontSize: 12 }} numberOfLines={1}>
                        {supplier.baseURL}
                      </Text>
                      <Text style={{ color: supplier.hasApiKey || supplier.apiKeyEnv ? muted : theme.colors.statusWarning, fontSize: 12 }}>
                        {keyStatus} · 已选 {supplier.models.length} 个模型：{modelNames}
                      </Text>
                    </View>
                    <Switch
                      testID={`dsh-toggle-supplier-${supplier.id}`}
                      accessibilityLabel={`启用供应商 ${supplier.displayName}`}
                      value={supplier.enabled}
                      disabled={isLocked || hasRegistryLoadError}
                      style={{ flexShrink: 0 }}
                      onValueChange={(enabled) => {
                        if (hasRegistryLoadError) return;
                        if (isLockedNow() || isPendingNow("save")) return;
                        beginOp("save");
                        void rpcToggleSupplier({ supplierId: supplier.id, enabled })
                          .then((res) => {
                            if (mountedRef.current) applyRegistry(res.registry);
                          })
                          .catch((err) => {
                            if (mountedRef.current) toast.error(err instanceof Error ? err.message : "切换状态失败");
                          })
                          .finally(() => {
                            if (mountedRef.current) endOp("save");
                          });
                      }}
                    />
                  </View>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <CompactButton
                      testID={`dsh-edit-supplier-${supplier.id}`}
                      label="编辑 / 选模型"
                      icon="Pencil"
                      disabled={isLocked || hasRegistryLoadError}
                      theme={theme}
                      onPress={() => {
                        if (hasRegistryLoadError) return;
                        openEditDraft(supplier);
                      }}
                    />
                    <CompactButton
                      testID={`dsh-test-supplier-${supplier.id}`}
                      label="测试"
                      icon="Activity"
                      disabled={isLocked}
                      theme={theme}
                      onPress={() => void handleTestSavedSupplier(supplier)}
                    />
                    {idx > 0 && (
                      <CompactButton
                        testID={`dsh-move-up-${supplier.id}`}
                        label="上移"
                        icon="ArrowUp"
                        disabled={isLocked || hasRegistryLoadError}
                        theme={theme}
                        onPress={() => {
                          if (hasRegistryLoadError) return;
                          if (isLockedNow() || isPendingNow("save")) return;
                          beginOp("save");
                          void rpcReorderSupplier({ supplierId: supplier.id, direction: "up" })
                            .then((res) => {
                              if (mountedRef.current) applyRegistry(res.registry);
                            })
                            .catch((err) => {
                              if (mountedRef.current) toast.error(err instanceof Error ? err.message : "调整排序失败");
                            })
                            .finally(() => {
                              if (mountedRef.current) endOp("save");
                            });
                        }}
                      />
                    )}
                    {idx < suppliers.length - 1 && (
                      <CompactButton
                        testID={`dsh-move-down-${supplier.id}`}
                        label="下移"
                        icon="ArrowDown"
                        disabled={isLocked || hasRegistryLoadError}
                        theme={theme}
                        onPress={() => {
                          if (hasRegistryLoadError) return;
                          if (isLockedNow() || isPendingNow("save")) return;
                          beginOp("save");
                          void rpcReorderSupplier({ supplierId: supplier.id, direction: "down" })
                            .then((res) => {
                              if (mountedRef.current) applyRegistry(res.registry);
                            })
                            .catch((err) => {
                              if (mountedRef.current) toast.error(err instanceof Error ? err.message : "调整排序失败");
                            })
                            .finally(() => {
                              if (mountedRef.current) endOp("save");
                            });
                        }}
                      />
                    )}
                    {confirmDeleteId === supplier.id ? (
                      <>
                        <CompactButton
                          testID={`dsh-confirm-delete-${supplier.id}`}
                          label="确认删除"
                          tone="danger"
                          disabled={isLocked || hasRegistryLoadError}
                          theme={theme}
                          onPress={() => {
                            if (hasRegistryLoadError) return;
                            if (isLockedNow() || isPendingNow("delete")) return;
                            beginOp("delete");
                            void rpcDeleteSupplier({ supplierId: supplier.id })
                              .then((res) => {
                                if (!mountedRef.current) return;
                                applyRegistry(res.registry);
                                setConfirmDeleteId(null);
                                if (draft?.previousId === supplier.id) {
                                  draftSessionRef.current += 1;
                                  setDraft(null);
                                  setNumericDrafts({});
                                }
                                toast.show(`已删除供应商 ${supplier.displayName}`, { variant: "success" });
                              })
                              .catch((err) => {
                                if (mountedRef.current) toast.error(err instanceof Error ? err.message : "删除失败");
                              })
                              .finally(() => {
                                if (mountedRef.current) endOp("delete");
                              });
                          }}
                        />
                        <CompactButton
                          label="取消"
                          disabled={isLocked}
                          theme={theme}
                          onPress={() => setConfirmDeleteId(null)}
                        />
                      </>
                    ) : (
                      <CompactButton
                        testID={`dsh-delete-supplier-${supplier.id}`}
                        label="删除"
                        icon="Trash2"
                        disabled={isLocked || hasRegistryLoadError}
                        theme={theme}
                        onPress={() => {
                          if (hasRegistryLoadError) return;
                          setConfirmDeleteId(supplier.id);
                        }}
                      />
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        )}

        {draft && [
          <View
            key="editor-fields"
            testID="dsh-supplier-editor"
            style={{
              marginTop: 12,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              borderRadius: 8,
              padding: 12,
              gap: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color, fontSize: 14, fontWeight: "700" }}>
              {draft.previousId ? `编辑供应商：${draft.displayName}` : "添加供应商"}
            </Text>

            <View style={{ gap: 6 }}>
              <Text style={{ color: muted, fontSize: 12 }}>名称</Text>
              <TextInput
                testID="dsh-editor-display-name"
                value={draft.displayName}
                placeholder="例如 tokenplan1 或 阿里云百炼"
                placeholderTextColor={muted}
                editable={!isLocked}
                onChangeText={(text) => {
                  setDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          displayName: text,
                          ...(prev.idTouched
                            ? {}
                            : { id: slugifySupplierId(text, suppliers.map((s) => s.id).filter((id) => id !== prev.previousId)) }),
                        }
                      : prev,
                  );
                }}
                style={inputStyle}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: muted, fontSize: 12 }}>供应商标识 ID（英文、数字、点、下划线、短横线）</Text>
              <TextInput
                testID="dsh-editor-id"
                value={draft.id}
                placeholder="留空自动生成"
                placeholderTextColor={muted}
                editable={!isLocked}
                onChangeText={(text) => setDraft((prev) => (prev ? { ...prev, id: text, idTouched: true } : prev))}
                style={inputStyle}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: muted, fontSize: 12 }}>Base URL（OpenAI 兼容接口地址，通常以 /v1 结尾）</Text>
              <TextInput
                testID="dsh-editor-base-url"
                value={draft.baseURL}
                placeholder="https://example.com/v1"
                placeholderTextColor={muted}
                editable={!isLocked}
                onChangeText={(text) => setDraft((prev) => (prev ? { ...prev, baseURL: text } : prev))}
                style={inputStyle}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: muted, fontSize: 12 }}>
                API Key
                {draft.hasStoredKey && !draft.clearApiKey && draftOriginChanged
                  ? `（已保存 ${draft.apiKeyMasked ?? "****"}；服务器地址已变更，旧密钥不会发送到新地址，请重新填写 API Key 或选择清除）`
                  : draft.hasStoredKey && !draft.clearApiKey
                  ? `（已保存 ${draft.apiKeyMasked ?? "****"}，留空则沿用）`
                  : draft.hasStoredKey && draft.clearApiKey
                    ? "（保存后将清除已存密钥；输入新密钥可改为替换）"
                    : ""}
              </Text>
              <TextInput
                testID="dsh-editor-api-key"
                value={draft.apiKey}
                placeholder={draft.hasStoredKey && !draft.clearApiKey && draftOriginChanged
                  ? "修改服务器地址后请重新填写 API Key，或选择清除"
                  : draft.hasStoredKey && !draft.clearApiKey
                    ? "留空保持原密钥不变"
                    : "输入 sk-..."}
                placeholderTextColor={muted}
                secureTextEntry
                editable={!isLocked}
                onChangeText={(text) =>
                  setDraft((prev) => (prev ? { ...prev, apiKey: text, clearApiKey: false } : prev))
                }
                style={inputStyle}
              />
              {/* DSH-L2: credential hygiene — clearing a stored key reuses the existing
                  clearApiKey channel and is mutually exclusive with typing a new key. */}
              {draft.hasStoredKey && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  {draft.clearApiKey ? (
                    <>
                      <Text
                        testID="dsh-editor-clear-api-key-pending"
                        style={{ color: theme.colors.statusWarning, fontSize: 12, flex: 1, minWidth: 0 }}
                      >
                        已标记清除已保存密钥，保存后生效
                      </Text>
                      <CompactButton
                        testID="dsh-editor-undo-clear-api-key"
                        label="撤销清除"
                        disabled={isLocked}
                        theme={theme}
                        onPress={() => setDraft((prev) => (prev ? { ...prev, clearApiKey: false } : prev))}
                      />
                    </>
                  ) : (
                    <CompactButton
                      testID="dsh-editor-clear-api-key"
                      label="清除已保存密钥"
                      icon="Eraser"
                      disabled={isLocked}
                      theme={theme}
                      onPress={() => setDraft((prev) => (prev ? { ...prev, clearApiKey: true, apiKey: "" } : prev))}
                    />
                  )}
                </View>
              )}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: muted, fontSize: 12 }}>
                API Key 环境变量名（可选，表单中明示填写）
              </Text>
              <TextInput
                testID="dsh-editor-api-key-env"
                value={draft.apiKeyEnv}
                placeholder="例如 DSH_ORCH_MY_PROVIDER（留空则不使用环境变量绑定）"
                placeholderTextColor={muted}
                editable={!isLocked}
                onChangeText={(text) => setDraft((prev) => (prev ? { ...prev, apiKeyEnv: text, apiKeyEnvEdited: true } : prev))}
                style={inputStyle}
              />
              {draftOriginChanged && draft.apiKeyEnv.trim() && !draft.apiKeyEnvEdited && (
                <Text testID="dsh-editor-api-key-env-reconfirm" style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                  服务器地址已跨源：原环境变量绑定不会自动沿用，请在本表单中重新填写确认，或清空该字段后再保存。
                </Text>
              )}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: muted, fontSize: 12 }}>
                自定义请求头（每行一个，格式 Header-Name: value）
              </Text>
              <TextInput
                testID="dsh-editor-headers"
                value={draft.headersText}
                onChangeText={(text) =>
                  setDraft((prev) => (prev ? { ...prev, headersText: text } : prev))
                }
                placeholder="例如 X-Custom-Header: value"
                placeholderTextColor={muted}
                editable={!isLocked}
                multiline
                numberOfLines={3}
                style={{
                  ...inputStyle,
                  minHeight: 60,
                  textAlignVertical: "top",
                }}
              />
              {headersError && (
                <Text
                  testID="dsh-editor-headers-error"
                  style={{ color: theme.colors.statusDanger, fontSize: 12 }}
                >
                  {headersError}
                </Text>
              )}
            </View>
          </View>,
          /* U2 (§10.7): the compat preset select is a full host row; it moves OUT of the editor
             View to become a direct SettingsCard child (keyed array, like the routing-role block).
             testID, preset switching and isLocked semantics are preserved. */
          <CompatPresetSelect
            key="editor-compat-preset"
            testID="dsh-editor-compat-preset"
            value={draft.compatPreset}
            disabled={isLocked}
            onValueChange={(preset) => {
              setDraft((prev) =>
                prev
                  ? {
                      ...prev,
                      compatPreset: preset,
                      compat: preset === "custom" ? prev.compat : compatForPreset(preset),
                    }
                  : prev,
              );
            }}
          />,
          <View
            key="editor-models"
            style={{
              borderWidth: 1,
              borderColor: theme.colors.accent,
              borderRadius: 8,
              padding: 12,
              gap: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            {draft.compatPreset === "custom" && (
              <View style={{ gap: 6, paddingLeft: 6 }}>
                {/* U5/U2: these toggles live inside the plugin-owned editor box, not in a host
                    card row slot. Render them as label + react-native Switch rows (accessibilityLabel
                    kept, value/disabled/onValueChange semantics unchanged) instead of a multi-row
                    Fragment component that would render without dividers inside one card child. */}
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ color, fontSize: 13, flex: 1, minWidth: 0 }}>supportsReasoningEffort</Text>
                  <Switch
                    accessibilityLabel="supportsReasoningEffort"
                    value={Boolean(draft.compat.supportsReasoningEffort)}
                    disabled={isLocked}
                    style={{ flexShrink: 0 }}
                    onValueChange={(v) =>
                      setDraft((prev) => (prev ? { ...prev, compat: { ...prev.compat, supportsReasoningEffort: v } } : prev))
                    }
                  />
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ color, fontSize: 13, flex: 1, minWidth: 0 }}>supportsDeveloperRole</Text>
                  <Switch
                    accessibilityLabel="supportsDeveloperRole"
                    value={Boolean(draft.compat.supportsDeveloperRole)}
                    disabled={isLocked}
                    style={{ flexShrink: 0 }}
                    onValueChange={(v) =>
                      setDraft((prev) => (prev ? { ...prev, compat: { ...prev.compat, supportsDeveloperRole: v } } : prev))
                    }
                  />
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ color, fontSize: 13, flex: 1, minWidth: 0 }}>supportsStrictMode</Text>
                  <Switch
                    accessibilityLabel="supportsStrictMode"
                    value={Boolean(draft.compat.supportsStrictMode)}
                    disabled={isLocked}
                    style={{ flexShrink: 0 }}
                    onValueChange={(v) =>
                      setDraft((prev) => (prev ? { ...prev, compat: { ...prev.compat, supportsStrictMode: v } } : prev))
                    }
                  />
                </View>
                <TextInput
                  value={draft.compat.thinkingFormat ?? ""}
                  placeholder="thinkingFormat（如 qwen / openai，可留空）"
                  placeholderTextColor={muted}
                  editable={!isLocked}
                  onChangeText={(text) =>
                    setDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            compat: {
                              ...prev.compat,
                              ...(text.trim() ? { thinkingFormat: text.trim() } : { thinkingFormat: undefined }),
                            },
                          }
                        : prev,
                    )
                  }
                  style={inputStyle}
                />
              </View>
            )}

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <CompactButton
                testID="dsh-editor-fetch-models"
                label="获取可用模型"
                icon="RefreshCw"
                tone="accent"
                disabled={isLocked}
                theme={theme}
                onPress={() => void handleFetchModels()}
              />
              <CompactButton
                testID="dsh-editor-test-conn"
                label="测试连通性"
                icon="Activity"
                disabled={isLocked}
                theme={theme}
                onPress={() => void handleTestDraft()}
              />
              <Text style={{ color: muted, fontSize: 12 }}>当前已勾选 {draft.models.length} 个模型</Text>
            </View>

            {testOutcome && (
              <Text
                style={{
                  fontSize: 12,
                  color: testOutcome.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                }}
              >
                {testOutcome.text}
              </Text>
            )}

            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                <View style={{ flex: 1 }}>
                  <TextInput
                    testID="dsh-editor-model-search"
                    value={modelSearch}
                    placeholder="搜索模型名称筛选..."
                    placeholderTextColor={muted}
                    onChangeText={setModelSearch}
                    style={inputStyle}
                  />
                </View>
                <CompactButton
                  label={onlySelectedModels ? "查看全部" : "仅看已选"}
                  disabled={isLocked}
                  theme={theme}
                  onPress={() => setOnlySelectedModels((prev) => !prev)}
                />
                <CompactButton
                  testID="dsh-editor-select-all-models"
                  label="全选匹配"
                  disabled={isLocked || combinedCatalogForDraft.length === 0}
                  theme={theme}
                  onPress={handleSelectAllFiltered}
                />
              </View>

              {combinedCatalogForDraft.length === 0 ? (
                <Text style={{ color: muted, fontSize: 12 }}>
                  尚未获取或勾选模型。请点击「获取可用模型」或下方手动输入模型 ID 添加。
                </Text>
              ) : (
                <View style={{ gap: 4 }}>
                  {combinedCatalogForDraft.map((entry) => (
                    <View
                      key={entry.config.id}
                      style={{
                        borderWidth: 1,
                        borderColor: entry.selected ? theme.colors.accent : theme.colors.border,
                        borderRadius: 6,
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <Pressable
                          testID={`dsh-model-check-${entry.config.id}`}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: entry.selected }}
                          disabled={isLocked}
                          onPress={() => toggleDraftModel(entry)}
                          style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}
                        >
                          <Icon
                            name={entry.selected ? "CheckSquare" : "Square"}
                            size={16}
                            color={entry.selected ? theme.colors.accent : muted}
                          />
                          <View style={{ flex: 1 }}>
                            <Text style={{ color, fontSize: 13, fontWeight: entry.selected ? "600" : "400" }}>
                              {entry.config.id}
                            </Text>
                            <Text style={{ color: muted, fontSize: 11 }}>{formatContextBadge(entry.config)}</Text>
                          </View>
                        </Pressable>
                        {entry.selected && (
                          <Pressable
                            testID={`dsh-model-config-toggle-${entry.config.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`调整模型 ${entry.config.id} 参数`}
                            disabled={isLocked}
                            onPress={() => {
                              const next = editingModelId === entry.config.id ? null : entry.config.id;
                              setEditingModelId(next);
                              if (next) {
                                setNumericDrafts((prev) => {
                                  if (prev[next]) return prev;
                                  return {
                                    ...prev,
                                    [next]: {
                                      contextWindow: String(entry.config.contextWindow),
                                      maxTokens: String(entry.config.maxTokens),
                                    },
                                  };
                                });
                              }
                            }}
                            style={{ padding: 4 }}
                          >
                            <Icon name="SlidersHorizontal" size={14} color={muted} />
                          </Pressable>
                        )}
                      </View>
                      {entry.selected && editingModelId === entry.config.id && (
                        <View style={{ gap: 8, paddingTop: 6 }}>
                          <View style={{ flexDirection: "row", gap: 8 }}>
                            <View style={{ flex: 1, gap: 2 }}>
                              <Text style={{ color: muted, fontSize: 11 }}>上下文窗口</Text>
                              <TextInput
                                testID={`dsh-model-context-window-${entry.config.id}`}
                                editable={!isLocked}
                                value={numericDrafts[entry.config.id]?.contextWindow ?? String(entry.config.contextWindow)}
                                onChangeText={(val) => {
                                  setNumericDrafts((prev) => ({
                                    ...prev,
                                    [entry.config.id]: {
                                      ...(prev[entry.config.id] ?? { maxTokens: String(entry.config.maxTokens) }),
                                      contextWindow: val,
                                    },
                                  }));
                                  const parsed = Number.parseInt(val.trim(), 10);
                                  if (Number.isFinite(parsed) && parsed >= 1024 && parsed <= 10_000_000) {
                                    updateSelectedModelConfig(entry.config.id, (prev) => ({
                                      ...prev,
                                      contextWindow: parsed,
                                    }));
                                  }
                                }}
                                onBlur={() => {
                                  const model = draft?.models.find((m) => m.id === entry.config.id);
                                  if (!model) return;
                                  const current = numericDrafts[entry.config.id]?.contextWindow ?? String(model.contextWindow);
                                  const parsed = Number.parseInt(current.trim(), 10);
                                  if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 10_000_000) {
                                    toast.show("上下文窗口必须为 1024 ~ 10000000 的整数", { variant: "warning" });
                                    setNumericDrafts((prev) => ({
                                      ...prev,
                                      [entry.config.id]: {
                                        ...(prev[entry.config.id] ?? { maxTokens: String(model.maxTokens) }),
                                        contextWindow: String(model.contextWindow),
                                      },
                                    }));
                                  }
                                }}
                                style={inputStyle}
                              />
                            </View>
                            <View style={{ flex: 1, gap: 2 }}>
                              <Text style={{ color: muted, fontSize: 11 }}>最大输出 Token</Text>
                              <TextInput
                                testID={`dsh-model-max-tokens-${entry.config.id}`}
                                editable={!isLocked}
                                value={numericDrafts[entry.config.id]?.maxTokens ?? String(entry.config.maxTokens)}
                                onChangeText={(val) => {
                                  setNumericDrafts((prev) => ({
                                    ...prev,
                                    [entry.config.id]: {
                                      ...(prev[entry.config.id] ?? { contextWindow: String(entry.config.contextWindow) }),
                                      maxTokens: val,
                                    },
                                  }));
                                  const parsed = Number.parseInt(val.trim(), 10);
                                  if (Number.isFinite(parsed) && parsed >= 256 && parsed <= 2_000_000) {
                                    updateSelectedModelConfig(entry.config.id, (prev) => ({
                                      ...prev,
                                      maxTokens: parsed,
                                    }));
                                  }
                                }}
                                onBlur={() => {
                                  const model = draft?.models.find((m) => m.id === entry.config.id);
                                  if (!model) return;
                                  const current = numericDrafts[entry.config.id]?.maxTokens ?? String(model.maxTokens);
                                  const parsed = Number.parseInt(current.trim(), 10);
                                  if (!Number.isFinite(parsed) || parsed < 256 || parsed > 2_000_000) {
                                    toast.show("最大输出 Token 必须为 256 ~ 2000000 的整数", { variant: "warning" });
                                    setNumericDrafts((prev) => ({
                                      ...prev,
                                      [entry.config.id]: {
                                        ...(prev[entry.config.id] ?? { contextWindow: String(model.contextWindow) }),
                                        maxTokens: String(model.maxTokens),
                                      },
                                    }));
                                  }
                                }}
                                style={inputStyle}
                              />
                            </View>
                          </View>

                          {entry.config.maxTokens >= entry.config.contextWindow && (
                            <Text style={{ color: theme.colors.accent, fontSize: 11 }}>
                              最大输出需小于上下文窗口，保存时将自动调整为{" "}
                              {clampMaxTokensForContextWindow(entry.config.contextWindow, entry.config.maxTokens)}
                            </Text>
                          )}

                          {(() => {
                            const profile = inferOfficialThinkingProfile(entry.config.id);
                            const currentLevels = selectedThinkingLevels(entry.config.reasoningEfforts);
                            const isNoThinking = entry.config.reasoningEfforts === false;
                            const expandedAll = showAllThinkingModelId === entry.config.id;
                            const supportedSet = new Set<ThinkingLevelKey>([...profile.supportedLevels, ...currentLevels]);
                            const displayLevels: readonly ThinkingLevelKey[] = expandedAll
                              ? ALL_THINKING_LEVELS
                              : ALL_THINKING_LEVELS.filter((lvl) => supportedSet.has(lvl));

                            return (
                              <View style={{ gap: 6, paddingTop: 2 }}>
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    flexWrap: "wrap",
                                    gap: 6,
                                  }}
                                >
                                  <Text style={{ color: muted, fontSize: 11, fontWeight: "600" }}>
                                    思考等级（官方支持列表 · 勾选启用）
                                  </Text>
                                  <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                                    <Pressable
                                      testID={`dsh-model-reset-thinking-${entry.config.id}`}
                                      accessibilityRole="button"
                                      disabled={isLocked}
                                      onPress={() => {
                                        updateSelectedModelConfig(entry.config.id, (prev) => ({
                                          ...prev,
                                          reasoningEfforts: reasoningEffortsFromLevels(profile.defaultSelectedLevels),
                                        }));
                                      }}
                                    >
                                      <Text style={{ color: theme.colors.accent, fontSize: 11 }}>恢复官方默认</Text>
                                    </Pressable>
                                    {profile.supportedLevels.length < ALL_THINKING_LEVELS.length && (
                                      <Pressable
                                        testID={`dsh-model-all-thinking-${entry.config.id}`}
                                        accessibilityRole="button"
                                        disabled={isLocked}
                                        onPress={() =>
                                          setShowAllThinkingModelId((prev) =>
                                            prev === entry.config.id ? null : entry.config.id,
                                          )
                                        }
                                      >
                                        <Text style={{ color: theme.colors.accent, fontSize: 11 }}>
                                          {expandedAll ? "仅看官方支持" : "显示全部 7 档"}
                                        </Text>
                                      </Pressable>
                                    )}
                                  </View>
                                </View>

                                <Text style={{ color: muted, fontSize: 11 }}>
                                  来源参考：{profile.sourceLabel}
                                  {profile.note ? ` · ${profile.note}` : ""}
                                </Text>

                                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                  {displayLevels.map((level) => {
                                    const checked = !isNoThinking && currentLevels.includes(level);
                                    return (
                                      <Pressable
                                        key={level}
                                        testID={`dsh-model-thinking-${entry.config.id}-${level}`}
                                        accessibilityRole="checkbox"
                                        disabled={isLocked}
                                        onPress={() => {
                                          const nextSet = new Set<ThinkingLevelKey>(currentLevels);
                                          if (checked) {
                                            nextSet.delete(level);
                                          } else {
                                            nextSet.add(level);
                                          }
                                          const nextEfforts = reasoningEffortsFromLevels([...nextSet]);
                                          updateSelectedModelConfig(entry.config.id, (prev) => ({
                                            ...prev,
                                            reasoningEfforts: nextEfforts,
                                          }));
                                        }}
                                        style={{
                                          flexDirection: "row",
                                          alignItems: "center",
                                          gap: 5,
                                          paddingHorizontal: 8,
                                          paddingVertical: 4,
                                          borderRadius: 6,
                                          borderWidth: 1,
                                          borderColor: checked ? theme.colors.accent : theme.colors.border,
                                          backgroundColor: theme.colors.surface1,
                                        }}
                                      >
                                        <Icon
                                          name={checked ? "CheckSquare" : "Square"}
                                          size={13}
                                          color={checked ? theme.colors.accent : muted}
                                        />
                                        <Text style={{ color, fontSize: 12 }}>
                                          {THINKING_LABELS[level] ?? level}
                                        </Text>
                                      </Pressable>
                                    );
                                  })}

                                  <Pressable
                                    testID={`dsh-model-no-thinking-${entry.config.id}`}
                                    accessibilityRole="checkbox"
                                    disabled={isLocked}
                                    onPress={() => {
                                      const restored =
                                        profile.defaultSelectedLevels.length > 0
                                          ? profile.defaultSelectedLevels
                                          : profile.supportedLevels.length > 0
                                            ? profile.supportedLevels
                                            : (["off", "low", "medium", "high"] as const);
                                      updateSelectedModelConfig(entry.config.id, (prev) => ({
                                        ...prev,
                                        reasoningEfforts: isNoThinking ? reasoningEffortsFromLevels(restored) : false,
                                      }));
                                    }}
                                    style={{
                                      flexDirection: "row",
                                      alignItems: "center",
                                      gap: 5,
                                      paddingHorizontal: 8,
                                      paddingVertical: 4,
                                      borderRadius: 6,
                                      borderWidth: 1,
                                      borderColor: isNoThinking ? theme.colors.accent : theme.colors.border,
                                      backgroundColor: theme.colors.surface1,
                                    }}
                                  >
                                    <Icon
                                      name={isNoThinking ? "CheckSquare" : "Square"}
                                      size={13}
                                      color={isNoThinking ? theme.colors.accent : muted}
                                    />
                                    <Text style={{ color, fontSize: 12 }}>无思考模式</Text>
                                  </Pressable>
                                </View>

                                {displayLevels.length === 0 && isNoThinking && !expandedAll && (
                                  <Text style={{ color: muted, fontSize: 11 }}>
                                    当前模型官方为无思考模式，如需强制开启可点击右侧「显示全部 7 档」。
                                  </Text>
                                )}
                              </View>
                            );
                          })()}
                        </View>
                      )}
                    </View>
                  ))}
                </View>
              )}

              <View style={{ flexDirection: "row", gap: 6, alignItems: "center", marginTop: 4 }}>
                <View style={{ flex: 1 }}>
                  <TextInput
                    testID="dsh-editor-manual-model"
                    value={manualModelId}
                    placeholder="手动添加模型 ID（应对未开放 /models 的接口）"
                    placeholderTextColor={muted}
                    onChangeText={setManualModelId}
                    style={inputStyle}
                  />
                </View>
                <CompactButton
                  testID="dsh-editor-add-manual-model"
                  label="添加"
                  icon="Plus"
                  disabled={isLocked || !manualModelId.trim()}
                  theme={theme}
                  onPress={handleAddManualModel}
                />
              </View>
            </View>

            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
              <CompactButton
                testID="dsh-editor-cancel"
                label="取消"
                disabled={isLocked}
                theme={theme}
                onPress={() => {
                  draftSessionRef.current += 1;
                  setDraft(null);
                  setNumericDrafts({});
                }}
              />
              <CompactButton
                testID="dsh-editor-save"
                label={isPending("save") ? "保存中..." : "保存并立即生效"}
                tone="accent"
                disabled={isLocked}
                theme={theme}
                onPress={() => void handleSaveDraft()}
              />
            </View>
          </View>,
        ]}

        {registry && (
          <RoutingRoleSelect
            key="schedulingModel"
            field="schedulingModel"
            testID="dsh-role-schedulingModel"
            label="调度模型（DeepSeek）"
            hint={schedulingModelHint}
            value={schedulingModelValue}
            options={deepSeekModelOptions}
            disabled={isLocked || hasRegistryLoadError}
            onValueChange={(value) => {
              if (hasRegistryLoadError) return;
              if (isLockedNow() || isPendingNow("save")) return;
              const nextRoles: RoutingRoles = {
                ...registry.document.routingRoles,
                schedulingModel: value,
              };
              beginOp("save");
              void rpcUpdateRoles({ routingRoles: nextRoles })
                .then((res) => {
                  if (!mountedRef.current) return;
                  applyRegistry(res.registry);
                  toast.show("已更新调度模型（DeepSeek）", { variant: "success" });
                })
                .catch((err) => {
                  if (mountedRef.current) toast.error(err instanceof Error ? err.message : "更新调度模型失败");
                })
                .finally(() => {
                  if (mountedRef.current) endOp("save");
                });
            }}
          />
        )}

        <View style={{ marginTop: 12, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10, gap: 8 }}>
          <Pressable
            testID="dsh-supplier-tools-toggle"
            accessibilityRole="button"
            onPress={() => setToolsOpen((prev) => !prev)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <Text style={{ color, fontWeight: "600", fontSize: 13 }}>配置迁移、导入导出与独立 DSH 同步</Text>
            <Icon name={toolsOpen ? "ChevronUp" : "ChevronDown"} size={15} color={muted} />
          </Pressable>

          {toolsOpen && (
            <View style={{ gap: 10, paddingTop: 4 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <CompactButton
                  testID="dsh-tools-import-dsh"
                  label="从本机 ~/.dsh 导入"
                  icon="Download"
                  disabled={isLocked || hasRegistryLoadError}
                  theme={theme}
                  onPress={() => {
                    if (isLockedNow() || isPendingNow("import")) return;
                    beginOp("import");
                    void rpcImportDsh({ mode: "merge" })
                      .then((res) => {
                        if (!mountedRef.current) return;
                        applyRegistry(res.registry);
                        if (res.importedCount === 0) {
                          toast.show("未在本机 ~/.dsh 中发现供应商配置", { variant: "warning" });
                        } else if (res.missingKeySuppliers.length > 0) {
                          toast.show(
                            `已导入 ${res.importedCount} 个供应商；${res.missingKeySuppliers.join("、")} 需补填 API Key`,
                            { variant: "warning" },
                          );
                        } else {
                          toast.show(`已导入 ${res.importedCount} 个供应商`, { variant: "success" });
                        }
                      })
                      .catch((err) => {
                        if (mountedRef.current) toast.error(err instanceof Error ? err.message : "导入失败");
                      })
                      .finally(() => {
                        if (mountedRef.current) endOp("import");
                      });
                  }}
                />
                <CompactButton
                  testID="dsh-tools-json-toggle"
                  label="跨主机 JSON 导入 / 导出"
                  icon="FileCode"
                  disabled={isLocked || hasRegistryLoadError}
                  theme={theme}
                  onPress={() => setJsonPanelOpen((prev) => !prev)}
                />
                <CompactButton
                  testID="dsh-tools-export-dsh"
                  label="手动导出到 ~/.dsh"
                  icon="Upload"
                  disabled={isLocked || !registry?.hasActiveManagedSuppliers || hasRegistryLoadError}
                  theme={theme}
                  onPress={() => setConfirmExportDsh(true)}
                />
              </View>

              {confirmExportDsh && (
                <View
                  testID="dsh-export-dsh-confirm"
                  style={{
                    borderWidth: 1,
                    borderColor: theme.colors.statusWarning,
                    borderRadius: 6,
                    padding: 10,
                    gap: 8,
                  }}
                >
                  <Text style={{ color, fontSize: 12, fontWeight: "600" }}>
                    确认手动导出到本机 ~/.dsh？
                  </Text>
                  <Text style={{ color: muted, fontSize: 12 }}>
                    平时运行绝不改动 ~/.dsh；点击确认后会先自动备份原有配置到 ~/.dsh/backups/，再以 dsh 0.3.0 provider row 形式写入 ~/.dsh/cordis.patch.yml（各 profile 共用，不改动 profiles 内的模型字典）与 .credentials.yaml，并修复 acp 失效默认项，便于停用插件后直接给原生 dsh 使用。
                  </Text>
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <CompactButton
                      testID="dsh-confirm-export-dsh-btn"
                      label="备份并导出"
                      tone="accent"
                      disabled={isLocked}
                      theme={theme}
                      onPress={() => {
                        if (isLockedNow() || isPendingNow("export")) return;
                        beginOp("export");
                        void rpcExportDsh({})
                          .then((res) => {
                            if (!mountedRef.current) return;
                            setConfirmExportDsh(false);
                            toast.show(
                              `已导出 ${res.exportedSuppliers} 个供应商（${res.exportedModels} 个模型），备份位于 ${res.backupDir}`,
                              { variant: "success" },
                            );
                          })
                          .catch((err) => {
                            if (mountedRef.current) toast.error(err instanceof Error ? err.message : "导出到 ~/.dsh 失败");
                          })
                          .finally(() => {
                            if (mountedRef.current) endOp("export");
                          });
                      }}
                    />
                    <CompactButton
                      label="取消"
                      disabled={isLocked}
                      theme={theme}
                      onPress={() => setConfirmExportDsh(false)}
                    />
                  </View>
                </View>
              )}

              {jsonPanelOpen && (
                <View style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 10, gap: 8 }}>
                  {/* U2 (§10.7): inline switch inside the plugin-owned JSON panel renders as a
                      label + react-native Switch row (accessibilityLabel kept, value/onValueChange
                      semantics unchanged), not a host SettingsSwitch embedded in a View. */}
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ color, fontSize: 13 }}>导出 JSON 时包含 API Key 密钥</Text>
                      <Text style={{ color: muted, fontSize: 11 }}>默认关闭（会同时遮罩敏感自定义请求头）；仅在信任的个人设备间复制同步时开启</Text>
                    </View>
                    <Switch
                      accessibilityLabel="导出 JSON 时包含 API Key 密钥"
                      value={includeSecretsExport}
                      onValueChange={setIncludeSecretsExport}
                      style={{ flexShrink: 0 }}
                    />
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <CompactButton
                      testID="dsh-json-export-btn"
                      label="生成并复制 JSON"
                      icon="Copy"
                      disabled={isLocked || hasRegistryLoadError}
                      theme={theme}
                      onPress={() => {
                        if (isLockedNow() || isPendingNow("export")) return;
                        beginOp("export");
                        void rpcExportJson({ includeSecrets: includeSecretsExport })
                          .then(async (res) => {
                            if (!mountedRef.current) return;
                            setJsonText(res.json);
                            await copyText(res.json).catch(() => undefined);
                            if (!mountedRef.current) return;
                            toast.show(`已生成并复制 ${res.supplierCount} 个供应商配置`, { variant: "success" });
                          })
                          .catch((err) => {
                            if (mountedRef.current) toast.error(err instanceof Error ? err.message : "导出 JSON 失败");
                          })
                          .finally(() => {
                            if (mountedRef.current) endOp("export");
                          });
                      }}
                    />
                    <CompactButton
                      testID="dsh-json-import-merge-btn"
                      label="合并导入"
                      disabled={isLocked || !jsonText.trim() || hasRegistryLoadError}
                      theme={theme}
                      onPress={() => {
                        if (isLockedNow() || isPendingNow("import")) return;
                        beginOp("import");
                        void rpcImportJson({ json: jsonText, mode: "merge" })
                          .then((res) => {
                            if (!mountedRef.current) return;
                            applyRegistry(res.registry);
                            const strippedSuffix = importStrippedSuffix(res);
                            toast.show(`已合并导入 ${res.importedCount} 个供应商${strippedSuffix}`, { variant: "success" });
                          })
                          .catch((err) => {
                            if (mountedRef.current) toast.error(err instanceof Error ? err.message : "JSON 导入失败");
                          })
                          .finally(() => {
                            if (mountedRef.current) endOp("import");
                          });
                      }}
                    />
                    <CompactButton
                      testID="dsh-json-import-replace-btn"
                      label="覆盖导入"
                      tone="danger"
                      disabled={isLocked || !jsonText.trim() || hasRegistryLoadError}
                      theme={theme}
                      onPress={() => setConfirmJsonReplace(true)}
                    />
                  </View>

                  {confirmJsonReplace && (
                    <View
                      testID="dsh-json-replace-confirm"
                      style={{
                        borderWidth: 1,
                        borderColor: theme.colors.statusDanger,
                        borderRadius: 6,
                        padding: 10,
                        gap: 8,
                      }}
                    >
                      <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
                        确认覆盖导入？这将清空当前所有供应商配置与密钥，并替换为 JSON 内容。脱敏导出的 JSON 不含密钥与敏感自定义请求头，覆盖后请按需补填。
                      </Text>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <CompactButton
                          testID="dsh-confirm-json-replace-btn"
                          label="确认覆盖"
                          tone="danger"
                          disabled={isLocked || hasRegistryLoadError}
                          theme={theme}
                          onPress={() => {
                            if (isLockedNow() || isPendingNow("import")) return;
                            beginOp("import");
                            void rpcImportJson({ json: jsonText, mode: "replace" })
                              .then((res) => {
                                if (!mountedRef.current) return;
                                applyRegistry(res.registry);
                                setConfirmJsonReplace(false);
                                const strippedSuffix = importStrippedSuffix(res);
                                toast.show(`已覆盖导入 ${res.importedCount} 个供应商${strippedSuffix}`, { variant: "success" });
                              })
                              .catch((err) => {
                                if (mountedRef.current) toast.error(err instanceof Error ? err.message : "JSON 导入失败");
                              })
                              .finally(() => {
                                if (mountedRef.current) endOp("import");
                              });
                          }}
                        />
                        <CompactButton
                          label="取消"
                          disabled={isLocked}
                          theme={theme}
                          onPress={() => setConfirmJsonReplace(false)}
                        />
                      </View>
                    </View>
                  )}

                  <TextInput
                    testID="dsh-json-textarea"
                    value={jsonText}
                    onChangeText={(val) => {
                      setJsonText(val);
                      setConfirmJsonReplace(false);
                    }}
                    multiline
                    numberOfLines={5}
                    placeholder="点击「生成并复制 JSON」导出，或在此粘贴其他主机的配置 JSON 后点击合并/覆盖导入"
                    placeholderTextColor={muted}
                    style={{ ...inputStyle, minHeight: 90, textAlignVertical: "top" }}
                  />
                </View>
              )}
            </View>
          )}
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}
