import { createHash } from "node:crypto";
import { access, readFile, readdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicWriteFileWithRetry } from "./atomic-fs.ts";
import type { ProviderCatalog, ProviderModel } from "@getpaseo/plugin/server/provider";
import {
  assertValidHttpHeaders,
  clampMaxTokensForContextWindow,
  emptySupplierRegistryDocument,
  isDeepSeekModelName,
  isValidHttpHeaderValue,
  ManagedSupplierConfigSchema,
  maskApiKey,
  modelThinkingOptions,
  normalizeReasoningEffortsForDsh,
  redactSecretHeaders,
  resolveRedactedHeaders,
  RoutingRolesSchema,
  sameUrlOrigin,
  selectedThinkingLevels,
  SupplierExportBundleSchema,
  SupplierRegistryDocumentSchema,
  type ManagedModelConfig,
  type ManagedSupplierConfig,
  type RoutingRoles,
  type RoutingRolesUpdate,
  type SupplierExportBundle,
  type SupplierPublicView,
  type SupplierRegistryDocument,
  type ThinkingLevelKey,
} from "../shared/suppliers.ts";
import { LEGACY_MANUAL_DEFAULT_MODEL } from "../shared/settings.ts";
import { resolveHighestThinkingOption, resolveSchedulingModel, type RawProviderModel } from "./models.ts";
import { defaultStateFilePath } from "./state-store.ts";

export interface SupplierStoreOptions {
  providersFilePath?: string;
  secretsFilePath?: string;
  now?: () => number;
}

interface UpsertSupplierInput {
  supplier: ManagedSupplierConfig;
  apiKey?: string;
  clearApiKey?: boolean;
  previousId?: string;
  /**
   * 240-O R106 D1：apiKeyEnv 是用户在表单中明示填写的环境变量名。跨源修改服务器地址时，
   * 仅原样带回旧绑定不算重新确认；客户端只有在本轮草稿里由用户重新填写（含改回同名）后
   * 才随请求携带该确认标记。清空、换成新变量名或同源改路径都不需要它。
   */
  confirmApiKeyEnv?: boolean;
}

export function defaultProvidersFilePath(stateFilePath = defaultStateFilePath()): string {
  return join(dirname(stateFilePath), "providers.json");
}

export function defaultSecretsFilePath(stateFilePath = defaultStateFilePath()): string {
  return join(dirname(stateFilePath), "secrets.json");
}

function pruneRoutingRoles(doc: SupplierRegistryDocument): void {
  const remainingModelIds = new Set<string>();
  for (const supplier of doc.suppliers) {
    for (const model of supplier.models) {
      remainingModelIds.add(model.id);
    }
  }
  if (doc.routingRoles.defaultModel && !remainingModelIds.has(doc.routingRoles.defaultModel)) {
    doc.routingRoles.defaultModel = "";
  }
  if (doc.routingRoles.fastModel && !remainingModelIds.has(doc.routingRoles.fastModel)) {
    doc.routingRoles.fastModel = "";
  }
  if (doc.routingRoles.complexModel && !remainingModelIds.has(doc.routingRoles.complexModel)) {
    doc.routingRoles.complexModel = "";
  }
  const scheduling = doc.routingRoles.schedulingModel.trim();
  if (scheduling && (!remainingModelIds.has(scheduling) || !isDeepSeekModelName(scheduling))) {
    doc.routingRoles.schedulingModel = "";
  }
}

function normalizeSupplierForStore(raw: ManagedSupplierConfig): ManagedSupplierConfig {
  const parsed = ManagedSupplierConfigSchema.parse(raw);
  // 240-O R106 D3: strict header validation on every save/import mutation entry. Legacy load()
  // intentionally stays tolerant so previously persisted bad headers surface as a configuration
  // error at request time instead of locking the whole registry read-only.
  assertValidHttpHeaders(parsed.headers);
  return {
    ...parsed,
    models: parsed.models.map((m) => ({
      ...m,
      reasoningEfforts: normalizeReasoningEffortsForDsh(m.reasoningEfforts),
    })),
  };
}

function modelKey(supplierId: string, modelId: string): string {
  return JSON.stringify([supplierId, modelId]);
}

/**
 * 240-O-r2 必修-01: environment variable names are case-insensitive on Windows. The same
 * comparison governs whether a local/other import's apiKeyEnv is the stored binding that must be
 * stripped on a cross-origin import.
 */
function sameApiKeyEnvName(left: string | undefined, right: string | undefined): boolean {
  const a = left?.trim() ?? "";
  const b = right?.trim() ?? "";
  if (!a || !b) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * 240-O-r2 建议-01: a stored API Key is injected as `Authorization: Bearer <key>`, so it must
 * consist of legal HTTP header value characters. Reject CR/LF, other controls and non-Latin-1
 * without ever echoing the key value.
 */
function assertValidApiKeyValue(apiKey: string, label = "API Key"): void {
  if (isValidHttpHeaderValue(apiKey)) return;
  throw new Error(`${label} 含非法字符：必须是合法 HTTP 头值字符（可打印 ASCII、Latin-1 或制表符），不能含换行、回车、其它控制字符或非 Latin-1 字符。请重新填写合法的 API Key。`);
}

function normalizeSecretsMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const root = raw as Record<string, unknown>;
  const source =
    root.secrets && typeof root.secrets === "object" && !Array.isArray(root.secrets)
      ? (root.secrets as Record<string, unknown>)
      : root;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && value.trim()) {
      normalized[key.trim()] = value.trim();
    }
  }
  return normalized;
}

/**
 * Detects orphan secrets: ids present in secrets.json but absent from providers.suppliers.
 * The two files are written sequentially without a transaction, so a hard crash between the
 * renames of a rename/delete can leave such residue; loading surfaces it as a non-fatal
 * warning instead of a silent 401 later. Only the secrets->providers direction is checked:
 * a supplier that legitimately has no secret (keyless/env-bound) is never flagged.
 * Warnings name supplier ids only — never secret material.
 */
function orphanSecretWarnings(document: SupplierRegistryDocument, secrets: Record<string, string>): string[] {
  const supplierIds = new Set(document.suppliers.map((supplier) => supplier.id));
  return Object.keys(secrets)
    .filter((id) => !supplierIds.has(id))
    .sort()
    .map((id) => `供应商 "${id}" 的密钥存在于 secrets.json，但 providers.json 中没有该供应商（孤儿密钥，可能源于改名/删除时两次写入之间进程崩溃）；未自动删除，请重新绑定或清理。`);
}

async function atomicWriteSecureJson(filePath: string, data: unknown, beforeRename?: () => void): Promise<void> {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  await atomicWriteFileWithRetry(filePath, text, {
    mode: 0o600,
    dirMode: 0o700,
    ...(beforeRename ? { beforeRename } : {}),
  });
}

export class SupplierStore {
  readonly providersFilePath: string;
  readonly secretsFilePath: string;
  readonly #now: () => number;
  #document: SupplierRegistryDocument = emptySupplierRegistryDocument();
  #secrets: Record<string, string> = {};
  // R138 D4: secrets pinned by live managed routes (refcount per trimmed value). Rotation/clear
  // only changes `#secrets`; values retained here stay in the redaction set until every route
  // that was created with them has been truly finalized and released its reference.
  readonly #pinnedSecrets = new Map<string, number>();
  #writeQueue: Promise<void> = Promise.resolve();
  #loaded = false;
  #loadPromise: Promise<void> | null = null;
  #loadError: string | null = null;
  #loadWarnings: string[] = [];
  #disposed = false;

  constructor(options?: SupplierStoreOptions) {
    this.providersFilePath = options?.providersFilePath ?? defaultProvidersFilePath();
    this.secretsFilePath = options?.secretsFilePath ?? defaultSecretsFilePath();
    this.#now = options?.now ?? (() => Date.now());
  }

  get isLoaded(): boolean {
    return this.#loaded;
  }

  get loadError(): string | null {
    return this.#loadError;
  }

  /** Non-fatal consistency warnings (orphan secrets); never blocks loading or writes. */
  get loadWarnings(): string[] {
    return [...this.#loadWarnings];
  }

  get isDisposed(): boolean {
    return this.#disposed;
  }

  /**
   * Shutdown guard: seals the store against new mutations and drains the in-flight write queue so
   * plugin unload never leaves a half-applied providers/secrets pair on disk.
   */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#writeQueue;
  }

  async load(): Promise<void> {
    if (this.#loadPromise) {
      return this.#loadPromise;
    }
    const promise = (async () => {
      try {
        const [providersText, secretsText] = await Promise.all([
          readFile(this.providersFilePath, "utf8").catch((err: NodeJS.ErrnoException) => {
            if (err?.code === "ENOENT") return null;
            throw err;
          }),
          readFile(this.secretsFilePath, "utf8").catch((err: NodeJS.ErrnoException) => {
            if (err?.code === "ENOENT") return null;
            throw err;
          }),
        ]);

        let nextDocument = emptySupplierRegistryDocument();
        let nextSecrets: Record<string, string> = {};

        if (providersText !== null && providersText.trim()) {
          const parsed = JSON.parse(providersText) as unknown;
          nextDocument = SupplierRegistryDocumentSchema.parse(parsed);
        }

        if (secretsText !== null && secretsText.trim()) {
          const parsedSecrets = JSON.parse(secretsText) as unknown;
          nextSecrets = normalizeSecretsMap(parsedSecrets);
        }

        this.#document = nextDocument;
        this.#secrets = nextSecrets;
        this.#loadError = null;
        this.#loadWarnings = orphanSecretWarnings(nextDocument, nextSecrets);
        this.#loaded = true;
        for (const warning of this.#loadWarnings) {
          console.warn(`[dsh-orchestrator] ${warning}`);
        }
        // Best-effort crash-residue hygiene: never blocks or fails the load itself.
        void this.#sweepStaleTmpFiles().catch(() => undefined);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const safeReason =
          error instanceof SyntaxError
            ? "配置文件 JSON 语法损坏"
            : typeof code === "string" && code.trim()
              ? `文件读取失败（${code.trim()}）`
              : "配置文件结构校验失败或无法读取";
        this.#loadError = `读取供应商配置失败（${safeReason}），已禁止覆盖写入；请先修复或备份清理损坏的 providers.json / secrets.json 后重试`;
        this.#loadWarnings = [];
        this.#loaded = false;
        throw error;
      }
    })().finally(() => {
      if (this.#loadPromise === promise) {
        this.#loadPromise = null;
      }
    });
    this.#loadPromise = promise;
    return promise;
  }

  async ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (this.#loadPromise) return this.#loadPromise;
    return this.load();
  }

  /**
   * Removes orphaned `providers.json.tmp-*` / `secrets.json.tmp-*` crash residues older than 24h.
   * Fresh tmp files belonging to in-flight writes survive; every failure is swallowed.
   */
  async #sweepStaleTmpFiles(): Promise<void> {
    const cutoff = this.#now() - 24 * 60 * 60 * 1000;
    const prefixesByDir = new Map<string, string[]>();
    for (const filePath of [this.providersFilePath, this.secretsFilePath]) {
      const dir = dirname(filePath);
      const prefixes = prefixesByDir.get(dir) ?? [];
      prefixes.push(`${basename(filePath)}.tmp-`);
      prefixesByDir.set(dir, prefixes);
    }
    for (const [dir, prefixes] of prefixesByDir) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
        const fullPath = join(dir, entry.name);
        try {
          const info = await stat(fullPath);
          if (info.mtimeMs < cutoff) {
            await unlink(fullPath);
          }
        } catch {
          // Best-effort only: unreadable or already-removed residues are ignored.
        }
      }
    }
  }

  getDocument(): SupplierRegistryDocument {
    return structuredClone(this.#document);
  }

  getSecret(supplierId: string): string | undefined {
    const value = this.#secrets[supplierId];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }

  getSecretsSnapshot(): Record<string, string> {
    return { ...this.#secrets };
  }

  /**
   * R138 D4: retain the literal secrets a live route was pinned with at creation time. Returns an
   * idempotent release callback; the value is counted once per call (duplicates inside one call
   * collapse) so two routes sharing the same key keep it pinned until both release.
   */
  retainPinnedSecrets(values: Iterable<string>): () => void {
    const keys = new Set<string>();
    for (const raw of values) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (trimmed.length > 0) keys.add(trimmed);
    }
    for (const key of keys) {
      this.#pinnedSecrets.set(key, (this.#pinnedSecrets.get(key) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of keys) {
        const next = (this.#pinnedSecrets.get(key) ?? 0) - 1;
        if (next > 0) this.#pinnedSecrets.set(key, next);
        else this.#pinnedSecrets.delete(key);
      }
    };
  }

  /** Values currently held by active-route references (diagnostic/tests; no secret text is logged). */
  getPinnedSecretsSnapshot(): string[] {
    return [...this.#pinnedSecrets.keys()];
  }

  /**
   * The authoritative redaction secret set: current persisted keys PLUS still-pinned retired keys.
   * Uses trimmed unique values. Once the last route referencing an old value releases, it vanishes
   * from this snapshot (and from memory) even though the store keeps serving newer secrets.
   */
  getRedactionSecretsSnapshot(): string[] {
    const values = new Set<string>();
    for (const raw of Object.values(this.#secrets)) {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (trimmed.length > 0) values.add(trimmed);
    }
    for (const pinned of this.#pinnedSecrets.keys()) values.add(pinned);
    return [...values];
  }

  hasConfiguredSuppliers(): boolean {
    return this.#document.suppliers.length > 0;
  }

  hasActiveManagedSuppliers(): boolean {
    return this.#document.suppliers.some((s) => s.enabled && s.models.length > 0);
  }

  /** Ids of enabled suppliers that carry at least one model (the routes a managed overlay registers). */
  activeSupplierIds(): Set<string> {
    return new Set(this.orderedEnabledSupplierIds());
  }

  /**
   * The thinking level the managed catalog advertises as default for a model selection
   * (`["supplier","model"]` tuple or plain id), i.e. the highest declared level; `null` when the
   * selection is not a managed model or the model declares no selectable reasoning
   * (`reasoningEfforts: false` — dsh 0.3.0 then exposes no `thought_level` option at all, so the
   * managed open/reset boundary omits thinking entirely instead of applying an `off` tier).
   */
  defaultThinkingOptionFor(modelId: string | null | undefined): string | null {
    const hit = this.#findEnabledManagedModel(modelId);
    if (!hit || normalizeReasoningEffortsForDsh(hit.reasoningEfforts) === false) return null;
    const ids = modelThinkingOptions(hit).map((item) => item.id);
    return resolveHighestThinkingOption({ thinkingOptionIds: ids, defaultThinkingOptionId: undefined });
  }

  /**
   * Resolves a requested thinking level against an enabled managed thinking model:
   * - non-managed or non-thinking (`reasoningEfforts: false`) returns `null`;
   * - empty/omitted returns the highest declared level;
   * - a declared level passes through unchanged;
   * - undeclared `"off"` maps to the lowest declared active (non-`"off"`) level so models that
   *   cannot disable thinking (e.g. `glm-5.4`) never receive `"off"` / `enable_thinking: false`;
   * - any other undeclared level (e.g. `"medium"`) falls back to the highest declared level.
   */
  resolveThinkingOptionFor(
    modelId: string | null | undefined,
    requested: string | null | undefined,
  ): string | null {
    const hit = this.#findEnabledManagedModel(modelId);
    if (!hit || normalizeReasoningEffortsForDsh(hit.reasoningEfforts) === false) return null;
    const ids = modelThinkingOptions(hit).map((item) => item.id);
    if (ids.length === 0) return null;
    const highest = resolveHighestThinkingOption({ thinkingOptionIds: ids, defaultThinkingOptionId: undefined });
    const trimmed = typeof requested === "string" ? requested.trim() : "";
    if (!trimmed) return highest;
    if (ids.includes(trimmed)) return trimmed;
    if (trimmed === "off") return ids.find((id) => id !== "off") ?? highest;
    return highest;
  }

  /**
   * True when the selection resolves to an enabled managed model that declares no selectable
   * reasoning (`reasoningEfforts: false`). dsh 0.3.0 exposes no `thought_level` for such models,
   * so the managed provider must neither forward a `thinkingOption` at open nor apply a thinking
   * reset to the inner connection. Non-managed selections return false.
   */
  isNonThinkingManagedModel(modelId: string | null | undefined): boolean {
    const hit = this.#findEnabledManagedModel(modelId);
    return Boolean(hit) && normalizeReasoningEffortsForDsh(hit!.reasoningEfforts) === false;
  }

  /** Shared managed-model resolution: explicit `["supplier","model"]` tuple first, then plain id. */
  #findEnabledManagedModel(modelId: string | null | undefined): ManagedModelConfig | undefined {
    if (typeof modelId !== "string" || !modelId.trim()) return undefined;
    const enabled = this.#document.suppliers.filter((s) => s.enabled && s.models.length > 0);
    let hit: ManagedModelConfig | undefined;
    try {
      const parsed: unknown = JSON.parse(modelId.trim());
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        hit = enabled.find((s) => s.id === parsed[0].trim())?.models.find((m) => m.id === parsed[1].trim());
      }
    } catch {
      // Plain model id: first enabled supplier offering it, like the overlay's resolution.
    }
    hit ??= enabled.flatMap((s) => s.models).find((m) => m.id === modelId.trim());
    return hit;
  }

  getPublicView(): SupplierPublicView[] {
    return this.#document.suppliers.map((supplier) => {
      const secret = this.getSecret(supplier.id);
      return {
        ...structuredClone(supplier),
        // DSH-L1: secret-bearing custom headers never leave the store in plaintext; the editor
        // shows [REDACTED] and the upsert path backfills untouched placeholders from stored values.
        headers: redactSecretHeaders(supplier.headers),
        hasApiKey: Boolean(secret),
        apiKeyMasked: maskApiKey(secret),
      };
    });
  }

  getRegistryState() {
    // RPC-facing state: both the public views and the document copy redact secret headers, so no
    // plaintext secret header crosses to the client. Server internals keep using getDocument().
    const document = this.getDocument();
    return {
      document: {
        ...document,
        suppliers: document.suppliers.map((supplier) => ({ ...supplier, headers: redactSecretHeaders(supplier.headers) })),
      },
      suppliers: this.getPublicView(),
      hasActiveManagedSuppliers: this.hasActiveManagedSuppliers(),
      legacyFallbackActive: !this.hasConfiguredSuppliers(),
      loadError: this.#loadError,
      loadWarnings: [...this.#loadWarnings],
    };
  }

  activeModelIds(): Set<string> {
    const ids = new Set<string>();
    for (const supplier of this.#document.suppliers) {
      if (!supplier.enabled) continue;
      for (const model of supplier.models) {
        ids.add(modelKey(supplier.id, model.id));
      }
    }
    return ids;
  }

  catalogSignature(): string {
    const enabled = this.#document.suppliers
      .filter((s) => s.enabled && s.models.length > 0)
      .map((s) => ({
        id: s.id,
        displayName: s.displayName,
        models: s.models.map((m) => ({
          id: m.id,
          name: m.name,
          contextWindow: m.contextWindow,
          reasoningEfforts: m.reasoningEfforts === false ? false : Object.keys(m.reasoningEfforts),
        })),
      }));
    if (enabled.length === 0) return "legacy";
    return createHash("sha256")
      .update(JSON.stringify({ enabled, routingRoles: this.#document.routingRoles }))
      .digest("hex");
  }

  resolveEffectiveDefaultModelName(): string | null {
    const enabledNames: string[] = [];
    const seen = new Set<string>();
    for (const supplier of this.#document.suppliers) {
      if (!supplier.enabled) continue;
      for (const model of supplier.models) {
        if (!seen.has(model.id)) {
          seen.add(model.id);
          enabledNames.push(model.id);
        }
      }
    }
    if (enabledNames.length === 0) return null;
    const configured = this.#document.routingRoles.defaultModel.trim();
    if (configured && seen.has(configured)) return configured;
    // 手动新建会话的历史默认不变：旧 defaultModel 为空时仍优先 qwen4-max（若目录存在），
    // 否则第一个启用的模型。调度器已改走 schedulingModel + resolveSchedulingModel。
    if (seen.has(LEGACY_MANUAL_DEFAULT_MODEL)) return LEGACY_MANUAL_DEFAULT_MODEL;
    return enabledNames[0]!;
  }

  /**
   * 派单 143-A DSH03：实际调度模型名（原生用量面板“当前活跃路由”的唯一权威口径）。
   * 与调度器 #resolveSchedulingTarget 使用同一实时目录 + schedulingModel 偏好规则；
   * 绝不复用 resolveEffectiveDefaultModelName（那是保留给手动新会话的旧默认，可能仍是 qwen4-max）。
   */
  resolveSchedulingModelName(): string | null {
    const preferred = this.hasActiveManagedSuppliers() ? this.getDocument().routingRoles.schedulingModel : "";
    return resolveSchedulingModel(this.buildRawProviderModels(), { preferred }).modelName;
  }

  buildProviderCatalog(): ProviderCatalog {
    const defaultModelName = this.resolveEffectiveDefaultModelName();
    const models: ProviderModel[] = [];
    let defaultCatalogModelId: string | undefined;

    for (const supplier of this.#document.suppliers) {
      if (!supplier.enabled) continue;
      for (const model of supplier.models) {
        const thinkingOptions = modelThinkingOptions(model);
        const highestThinking = resolveHighestThinkingOption({
          thinkingOptionIds: thinkingOptions.map((item) => item.id),
          defaultThinkingOptionId: undefined,
        });
        const entryId = modelKey(supplier.id, model.id);
        const isDefault = defaultCatalogModelId === undefined && defaultModelName !== null && model.id === defaultModelName;
        if (isDefault) {
          defaultCatalogModelId = entryId;
        }
        models.push({
          id: entryId,
          label: model.name || model.id,
          ...(supplier.displayName && supplier.displayName !== supplier.id
            ? { description: supplier.displayName }
            : {}),
          isDefault,
          contextWindowMaxTokens: model.contextWindow,
          metadata: { group: supplier.id },
          ...(thinkingOptions.length > 0
            ? {
                thinkingOptions: thinkingOptions.map((item) => ({
                  ...item,
                  ...(item.id === highestThinking ? { isDefault: true } : {}),
                })),
                defaultThinkingOptionId: highestThinking,
              }
            : {}),
        });
      }
    }

    return {
      models,
      modes: [],
      ...(defaultCatalogModelId ? { defaultModel: defaultCatalogModelId } : {}),
    };
  }

  buildRawProviderModels(): RawProviderModel[] {
    const catalog = this.buildProviderCatalog();
    const thinkingSupportedByEntry = new Map<string, boolean>();
    for (const supplier of this.#document.suppliers) {
      if (!supplier.enabled) continue;
      for (const model of supplier.models) {
        // DSH06：只有真实 store 明确知道 reasoningEfforts:false 才声明不支持推理。
        thinkingSupportedByEntry.set(modelKey(supplier.id, model.id), normalizeReasoningEffortsForDsh(model.reasoningEfforts) !== false);
      }
    }
    return catalog.models.map((item) => ({
      id: item.id,
      label: item.label,
      description: item.description ?? null,
      isDefault: Boolean(item.isDefault),
      metadata: (item.metadata ?? null) as Record<string, unknown> | null,
      thinkingOptions: item.thinkingOptions,
      defaultThinkingOptionId: item.defaultThinkingOptionId ?? null,
      thinkingSupported: thinkingSupportedByEntry.get(item.id) ?? true,
    }));
  }

  orderedEnabledSupplierIds(): string[] {
    return this.#document.suppliers
      .filter((supplier) => supplier.enabled && supplier.models.length > 0)
      .map((supplier) => supplier.id);
  }

  #enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#disposed) {
      return Promise.reject(new Error("SupplierStore has been disposed."));
    }
    const next = this.#writeQueue.then(fn, fn);
    this.#writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  async #persist(nextDoc: SupplierRegistryDocument, nextSecrets: Record<string, string>): Promise<void> {
    if (this.#disposed) {
      throw new Error("SupplierStore has been disposed.");
    }
    if (this.#loadError !== null) {
      throw new Error(this.#loadError);
    }
    const guardRename = () => {
      if (this.#disposed) {
        throw new Error("SupplierStore has been disposed.");
      }
    };
    const validatedDoc = SupplierRegistryDocumentSchema.parse(nextDoc);
    const cleanedSecrets = normalizeSecretsMap(nextSecrets);
    const previousSecretsDoc = { version: 1, secrets: this.#secrets };
    const hadSecretsFile = await access(this.secretsFilePath)
      .then(() => true)
      .catch(() => false);
    await atomicWriteSecureJson(this.secretsFilePath, { version: 1, secrets: cleanedSecrets }, guardRename);
    try {
      await atomicWriteSecureJson(this.providersFilePath, validatedDoc, guardRename);
    } catch (error) {
      try {
        if (!hadSecretsFile && Object.keys(this.#secrets).length === 0) {
          await unlink(this.secretsFilePath).catch(() => undefined);
        } else {
          // 回滚必须能将已写入的新 secrets 还原为旧值，不能被停机守卫阻断（dispose() 会等待队列排空）。
          await atomicWriteSecureJson(this.secretsFilePath, previousSecretsDoc);
        }
      } catch {
        // best-effort rollback; do not mask the original error
      }
      throw error;
    }
    this.#document = validatedDoc;
    this.#secrets = cleanedSecrets;
    // Keep the non-fatal orphan warnings accurate after a successful mutation (e.g. the user
    // rebinds the orphan id). Read-only bookkeeping: the write sequence above is unchanged.
    this.#loadWarnings = orphanSecretWarnings(validatedDoc, cleanedSecrets);
  }

  async upsertSupplier(input: UpsertSupplierInput): Promise<SupplierRegistryDocument> {
    return this.#enqueueMutation(async () => {
      const normalized = normalizeSupplierForStore(input.supplier);
      const nextDoc = this.getDocument();
      const nextSecrets = this.getSecretsSnapshot();

      const previousId = input.previousId?.trim() || "";
      const targetIndex = previousId
        ? nextDoc.suppliers.findIndex((s) => s.id === previousId)
        : nextDoc.suppliers.findIndex((s) => s.id === normalized.id);

      const collision = nextDoc.suppliers.findIndex((s) => s.id === normalized.id);
      if (previousId && previousId !== normalized.id && collision !== -1) {
        throw new Error(`供应商 ID "${normalized.id}" 已存在，请更换其他 ID`);
      }

      // P4-10 + 240-O R106 D1: sameUrlOrigin is the SINGLE criterion for reusing every stored
      // credential (API Key, apiKeyEnv binding and secret headers) across save/import/fetch/test.
      // Same origin (even with a path/query edit) keeps the stored values; a cross-origin edit
      // requires an explicitly new API Key, an explicit clear, re-entered secret headers and a
      // re-confirmed apiKeyEnv binding. Rejections happen before any mutation/write.
      const previousSupplier = targetIndex >= 0 ? nextDoc.suppliers[targetIndex]! : null;
      const sameOrigin = previousSupplier !== null && sameUrlOrigin(previousSupplier.baseURL, normalized.baseURL);
      const originChanged = previousSupplier !== null && !sameOrigin;
      const trimmedKey = input.apiKey?.trim();
      if (trimmedKey) assertValidApiKeyValue(trimmedKey);
      const storedSecret = previousSupplier ? nextSecrets[previousSupplier.id]?.trim() ?? "" : "";
      const previousApiKeyEnv = previousSupplier?.apiKeyEnv?.trim() ?? "";
      const nextApiKeyEnv = normalized.apiKeyEnv?.trim() ?? "";
      const rejectionReasons: string[] = [];
      if (originChanged && storedSecret && !trimmedKey && !input.clearApiKey) {
        rejectionReasons.push("修改服务器地址后请重新填写 API Key，或选择清除后再保存");
      }
      if (originChanged && previousApiKeyEnv && nextApiKeyEnv === previousApiKeyEnv && input.confirmApiKeyEnv !== true) {
        rejectionReasons.push(
          `修改服务器地址后请重新确认环境变量名绑定（apiKeyEnv）再保存：${previousApiKeyEnv}（请在本表单中重新填写该环境变量名以确认继续用于新地址，或清空该字段以清除绑定）`,
        );
      }
      const resolution = resolveRedactedHeaders(previousSupplier, normalized);
      if (originChanged && resolution.unresolved.length > 0) {
        rejectionReasons.push(`修改服务器地址后请重新填写以下敏感请求头（或删除对应行）再保存：${resolution.unresolved.join("、")}`);
      }
      if (rejectionReasons.length > 0) {
        throw new Error(rejectionReasons.join("；"));
      }
      normalized.headers = resolution.headers;
      if (targetIndex >= 0) {
        nextDoc.suppliers[targetIndex] = normalized;
      } else {
        nextDoc.suppliers.push(normalized);
      }

      pruneRoutingRoles(nextDoc);

      if (input.clearApiKey) {
        delete nextSecrets[normalized.id];
        if (previousId && previousId !== normalized.id) delete nextSecrets[previousId];
      } else if (trimmedKey) {
        nextSecrets[normalized.id] = trimmedKey;
        if (previousId && previousId !== normalized.id) delete nextSecrets[previousId];
      } else if (previousId && previousId !== normalized.id && nextSecrets[previousId]) {
        nextSecrets[normalized.id] = nextSecrets[previousId];
        delete nextSecrets[previousId];
      }

      await this.#persist(nextDoc, nextSecrets);
      return this.getDocument();
    });
  }

  async deleteSupplier(supplierId: string): Promise<boolean> {
    return this.#enqueueMutation(async () => {
      const nextDoc = this.getDocument();
      const before = nextDoc.suppliers.length;
      nextDoc.suppliers = nextDoc.suppliers.filter((s) => s.id !== supplierId);
      if (nextDoc.suppliers.length === before) return false;
      const nextSecrets = this.getSecretsSnapshot();
      delete nextSecrets[supplierId];

      // 清理指向已不存在 model.id 的 routingRoles，保持配置干净一致
      pruneRoutingRoles(nextDoc);

      await this.#persist(nextDoc, nextSecrets);
      return true;
    });
  }

  async toggleSupplier(supplierId: string, enabled: boolean): Promise<boolean> {
    return this.#enqueueMutation(async () => {
      const nextDoc = this.getDocument();
      const target = nextDoc.suppliers.find((s) => s.id === supplierId);
      if (!target) return false;
      if (target.enabled === enabled) return true;
      target.enabled = enabled;
      // 当某模型在所有供应商（含已禁用）中都不存在时，清理路由角色选择，
      // 避免临时禁用源再恢复后丢失路由选择。
      pruneRoutingRoles(nextDoc);
      await this.#persist(nextDoc, this.getSecretsSnapshot());
      return true;
    });
  }

  async reorderSupplier(supplierId: string, direction: "up" | "down"): Promise<boolean> {
    return this.#enqueueMutation(async () => {
      const nextDoc = this.getDocument();
      const index = nextDoc.suppliers.findIndex((s) => s.id === supplierId);
      if (index === -1) return false;
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= nextDoc.suppliers.length) return false;
      const [item] = nextDoc.suppliers.splice(index, 1);
      nextDoc.suppliers.splice(targetIndex, 0, item!);
      await this.#persist(nextDoc, this.getSecretsSnapshot());
      return true;
    });
  }

  async updateRoutingRoles(routingRoles: Partial<RoutingRoles> | RoutingRolesUpdate): Promise<SupplierRegistryDocument> {
    return this.#enqueueMutation(async () => {
      const nextDoc = this.getDocument();
      const current = nextDoc.routingRoles;
      const next = { ...current };
      // 省略字段保留已存值：旧三字段客户端 / 旧导出包不会误清空新增的 schedulingModel。
      if (routingRoles.defaultModel !== undefined) next.defaultModel = routingRoles.defaultModel.trim();
      if (routingRoles.fastModel !== undefined) next.fastModel = routingRoles.fastModel.trim();
      if (routingRoles.complexModel !== undefined) next.complexModel = routingRoles.complexModel.trim();
      if (routingRoles.schedulingModel !== undefined) {
        const scheduling = routingRoles.schedulingModel.trim();
        // 调度模型只允许 DeepSeek；其它名字永远不能成为有效选择（旧字段仍原样保留）。
        next.schedulingModel = scheduling && isDeepSeekModelName(scheduling) ? scheduling : "";
      }
      nextDoc.routingRoles = RoutingRolesSchema.parse(next);
      await this.#persist(nextDoc, this.getSecretsSnapshot());
      return this.getDocument();
    });
  }

  exportBundle(includeSecrets = false): SupplierExportBundle {
    const doc = this.getDocument();
    const secrets: Record<string, string> = {};
    if (includeSecrets) {
      for (const supplier of doc.suppliers) {
        const key = this.getSecret(supplier.id);
        if (key) secrets[supplier.id] = key;
      }
    }
    return {
      version: 1,
      exportedAt: this.#now(),
      includeSecrets,
      suppliers: includeSecrets ? doc.suppliers : doc.suppliers.map((s) => ({ ...s, headers: redactSecretHeaders(s.headers) })),
      routingRoles: doc.routingRoles,
      ...(includeSecrets ? { secrets } : {}),
    };
  }

  async importSuppliers(params: {
    suppliers: readonly ManagedSupplierConfig[];
    secrets?: Readonly<Record<string, string>>;
    /**
     * 240-O-r2 必修-01: ids whose `secrets` value was auto-resolved from `apiKeyEnv` (local ~/.dsh
     * import), as opposed to an explicit plaintext key supplied by the caller / bundle.
     */
    envDerivedSecretIds?: readonly string[];
    routingRoles?: Partial<RoutingRoles>;
    mode: "merge" | "replace";
    stripExternalApiKeyEnv?: boolean;
  }): Promise<{ importedCount: number; strippedRedactedHeaderCount: number; strippedApiKeyEnvCount: number }> {
    return this.#enqueueMutation(async () => {
      const validated = params.suppliers.map((item) => normalizeSupplierForStore(item));
      const nextDoc = params.mode === "replace" ? emptySupplierRegistryDocument() : this.getDocument();
      const nextSecrets = params.mode === "replace" ? {} : this.getSecretsSnapshot();
      const envDerivedSecretIds = new Set(params.envDerivedSecretIds ?? []);
      for (const [id, rawSecret] of Object.entries(params.secrets ?? {})) {
        const candidate = typeof rawSecret === "string" ? rawSecret.trim() : "";
        if (candidate) assertValidApiKeyValue(candidate, `导入失败：供应商 ${JSON.stringify(id)} 的 API Key`);
      }
      let strippedRedactedHeaderCount = 0;
      let strippedApiKeyEnvCount = 0;

      for (const supplier of validated) {
        const idx = nextDoc.suppliers.findIndex((existing) => existing.id === supplier.id);
        const existing = idx >= 0 ? nextDoc.suppliers[idx]! : null;
        // 240-O R106 D1: origin (protocol + host + port) is the only reuse criterion, matching
        // save/fetch/test. A path-only edit is still the same origin; a cross-origin import must
        // never inherit the stored secret or the previous environment-variable binding.
        const sameOrigin = existing !== null && sameUrlOrigin(existing.baseURL, supplier.baseURL);
        const incomingSecret = params.secrets?.[supplier.id]?.trim();
        const sameOldEnvBinding = existing !== null && !sameOrigin
          && sameApiKeyEnvName(existing.apiKeyEnv, supplier.apiKeyEnv);

        if (params.stripExternalApiKeyEnv && supplier.apiKeyEnv) {
          if (existing && sameOrigin && sameApiKeyEnvName(existing.apiKeyEnv, supplier.apiKeyEnv)) {
            // 本机既有供应商在相同 origin 下已配置完全相同的环境变量名：保留。
          } else {
            strippedApiKeyEnvCount += 1;
            if (existing && sameOrigin && existing.apiKeyEnv) {
              // 仅忽略外部传入的新环境变量名，同 origin 下保留本机既有绑定，避免无故断开认证。
              supplier.apiKeyEnv = existing.apiKeyEnv;
            } else {
              delete supplier.apiKeyEnv;
            }
          }
        } else if (params.stripExternalApiKeyEnv && !supplier.apiKeyEnv) {
          // 外部导入省略 apiKeyEnv：同 origin 纯环境变量绑定供应商保留本机绑定，避免被静默清空导致 401；
          // 跨 origin 绝不保留，防止本机凭据通道被发往新地址。
          if (existing && sameOrigin && existing.apiKeyEnv && !incomingSecret) {
            supplier.apiKeyEnv = existing.apiKeyEnv;
          }
        } else if (sameOldEnvBinding) {
          // 本机 ~/.dsh 导入（无 strip 标记）也不能把既有环境变量绑定原样带到新 origin：
          // 与外部导入一致地剥离并计数，需在新地址下重新选择/确认环境变量名。
          strippedApiKeyEnvCount += 1;
          delete supplier.apiKeyEnv;
        }
        // 240-O-r2 必修-01: when the old same-name env binding was stripped cross-origin, a
        // secret auto-resolved from that binding is NOT an explicit new plaintext key. Drop it
        // together with the binding so it can never be persisted for the new origin.
        const strippedOldEnvBinding = sameOldEnvBinding && !supplier.apiKeyEnv;
        const discardEnvDerivedSecret = envDerivedSecretIds.has(supplier.id) && strippedOldEnvBinding && existing !== null && !sameOrigin;

        // P4-10: the SAME single origin-based decision as save/fetch/test. Import keeps its
        // batch-friendly user-visible semantics: unresolvable placeholders are dropped and
        // counted instead of failing the whole batch.
        const resolution = resolveRedactedHeaders(idx >= 0 ? existing : null, supplier);
        supplier.headers = resolution.headers;
        strippedRedactedHeaderCount += resolution.unresolved.length;
        if (idx >= 0) {
          nextDoc.suppliers[idx] = supplier;
        } else {
          nextDoc.suppliers.push(supplier);
        }
        if (incomingSecret && !discardEnvDerivedSecret) {
          nextSecrets[supplier.id] = incomingSecret;
        } else if (existing && !sameOrigin) {
          // 跨 origin 且未随导入提供新密钥：无论导入入口都绝不把本机旧密钥绑定给新 baseURL。
          // 同源仅改路径时保留已存密钥（沿用同一 origin 的凭据）。
          delete nextSecrets[supplier.id];
        }
      }

      if (params.routingRoles) {
        const current = nextDoc.routingRoles;
        const next = { ...current };
        if (params.routingRoles.defaultModel !== undefined) next.defaultModel = params.routingRoles.defaultModel.trim();
        if (params.routingRoles.fastModel !== undefined) next.fastModel = params.routingRoles.fastModel.trim();
        if (params.routingRoles.complexModel !== undefined) next.complexModel = params.routingRoles.complexModel.trim();
        if (params.routingRoles.schedulingModel !== undefined) {
          const scheduling = params.routingRoles.schedulingModel.trim();
          next.schedulingModel = scheduling && isDeepSeekModelName(scheduling) ? scheduling : "";
        }
        nextDoc.routingRoles = RoutingRolesSchema.parse(next);
      }

      // 导入尤其是 mode: "replace" 后，清理指向已不存在 model.id 的路由角色。
      pruneRoutingRoles(nextDoc);

      await this.#persist(nextDoc, nextSecrets);
      return { importedCount: validated.length, strippedRedactedHeaderCount, strippedApiKeyEnvCount };
    });
  }

  async importBundleJson(rawJson: string, mode: "merge" | "replace"): Promise<{ importedCount: number; strippedRedactedHeaderCount: number; strippedApiKeyEnvCount: number }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error("导入内容不是合法的 JSON 格式");
    }
    const bundle = SupplierExportBundleSchema.parse(parsed);
    const rawRoutingRoles = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { routingRoles?: unknown }).routingRoles
      : undefined;
    const carriesSchedulingModel = Boolean(
      rawRoutingRoles && typeof rawRoutingRoles === "object" && !Array.isArray(rawRoutingRoles)
      && Object.prototype.hasOwnProperty.call(rawRoutingRoles, "schedulingModel"),
    );
    // 旧导出包没有 schedulingModel：仅传递它真实携带的旧三字段，merge 导入时保留本机现有调度选择。
    const incomingRoles: Partial<RoutingRoles> = carriesSchedulingModel
      ? bundle.routingRoles
      : {
          defaultModel: bundle.routingRoles.defaultModel,
          fastModel: bundle.routingRoles.fastModel,
          complexModel: bundle.routingRoles.complexModel,
        };
    return this.importSuppliers({
      suppliers: bundle.suppliers,
      secrets: bundle.secrets,
      routingRoles: incomingRoles,
      mode,
      stripExternalApiKeyEnv: true,
    });
  }
}

const PROVIDER_DEFAULT_REASONING_PRIORITY: readonly ThinkingLevelKey[] = [
  "high",
  "low",
  "max",
  "xhigh",
  "medium",
  "minimal",
];

/**
 * Computes a safe provider-level `reasoning` default for `dsh-llm-pi-ai` (R41).
 * Only emits a value when EVERY model on the supplier is a thinking model, at least one model
 * forbids `"off"`, and all models share at least one common active (non-`"off"`) level.
 */
function inferSafeProviderDefaultReasoning(
  models: readonly ManagedModelConfig[],
): ThinkingLevelKey | undefined {
  if (models.length === 0) return undefined;
  let hasNoOffModel = false;
  let commonActive: Set<ThinkingLevelKey> | null = null;
  for (const model of models) {
    const normalized = normalizeReasoningEffortsForDsh(model.reasoningEfforts);
    if (normalized === false) return undefined;
    const levels = selectedThinkingLevels(normalized);
    if (!levels.includes("off")) {
      hasNoOffModel = true;
    }
    const active = new Set<ThinkingLevelKey>(levels.filter((level) => level !== "off"));
    if (commonActive === null) {
      commonActive = active;
    } else {
      for (const level of commonActive) {
        if (!active.has(level)) {
          commonActive.delete(level);
        }
      }
    }
  }
  if (!hasNoOffModel || commonActive === null || commonActive.size === 0) {
    return undefined;
  }
  return PROVIDER_DEFAULT_REASONING_PRIORITY.find((level) => commonActive.has(level));
}

export function buildManagedProvidersPatchObject(
  document: Pick<SupplierRegistryDocument, "suppliers">,
  secrets: Readonly<Record<string, string>>,
  rewriteBaseUrl?: (supplier: ManagedSupplierConfig) => string,
  resolveApiKeyEnv?: (supplier: ManagedSupplierConfig, hasSecret: boolean) => string | undefined,
  options?: { stripHeaders?: boolean },
): Record<string, unknown> {
  const providers: Record<string, unknown> = {};
  for (const supplier of document.suppliers) {
    if (!supplier.enabled || supplier.models.length === 0) continue;
    const hasSecret = Boolean(secrets[supplier.id]?.trim());
    const resolvedApiKeyEnv = resolveApiKeyEnv
      ? resolveApiKeyEnv(supplier, hasSecret)
      : supplier.apiKeyEnv || "DSH_ORCH_PROXY_KEY";
    const apiKeyEnv = resolvedApiKeyEnv?.trim() || undefined;
    const safeDefaultReasoning = inferSafeProviderDefaultReasoning(supplier.models);
    providers[supplier.id] = {
      api: supplier.api,
      displayName: supplier.displayName,
      baseURL: rewriteBaseUrl ? rewriteBaseUrl(supplier) : supplier.baseURL,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(safeDefaultReasoning ? { reasoning: safeDefaultReasoning } : {}),
      models: supplier.models.map((m: ManagedModelConfig) => {
        const normalizedEfforts = normalizeReasoningEffortsForDsh(m.reasoningEfforts);
        return {
          id: m.id,
          name: m.name || m.id,
          contextWindow: m.contextWindow,
          maxTokens: clampMaxTokensForContextWindow(m.contextWindow, m.maxTokens),
          input: [...m.input],
          reasoningEfforts: normalizedEfforts === false ? false : { ...normalizedEfforts },
        };
      }),
      compat: { ...supplier.compat },
      headers: options?.stripHeaders ? {} : { ...supplier.headers },
    };
  }
  return providers;
}
