import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { redactHomePath, sanitizeLogText } from "./log-sanitize.ts";
import { formatSanitizedYamlIssue, parseYamlSilently, type SanitizedYamlIssue } from "./safe-yaml.ts";
import { isSecretBearingHeaderName } from "../shared/suppliers.ts";
import type {
  ManagedModelConfig,
  ManagedSupplierConfig,
  SupplierRegistryDocument,
} from "../shared/suppliers.ts";
import { defaultStateFilePath } from "./state-store.ts";
import {
  buildSystemPromptPatchRow,
  normalizeForwardedSystemPrompt,
  type SystemPromptPatchRow,
} from "./dsh-system-prompt-plugin.ts";
import {
  buildManagedProviderRows,
  PROXIED_PROVIDER_ROW_PREFIX,
  resolveEffectiveRoutes,
  toProviderRow,
  type ProviderRow,
} from "./dsh-provider-rows.ts";
import type { UpstreamRouteConfig } from "./upstream-proxy.ts";

export interface SessionPatchOverlayOptions {
  routeToken: string;
  proxyBaseUrl: string;
  dshHome?: string;
  patchDir?: string;
  /** Effective launch env used only for read-only native apiKeyEnv resolution (refs win over env). */
  env?: Readonly<Record<string, string | undefined>>;
  /** R266: raw Paseo `input.config.systemPrompt`; normalized and appended via the generated plugin row. */
  systemPrompt?: string;
  /** R266: absolute path of the written content-addressed system-prompt plugin `.mjs`; required with a non-blank prompt. */
  systemPromptPluginPath?: string;
}

export interface SessionPatchOverlayResult {
  patchFilePath: string | null;
  routes: Map<string, UpstreamRouteConfig>;
  skippedReason?: string;
}

export interface ManagedSessionPatchOverlayOptions {
  routeToken: string;
  proxyBaseUrl: string;
  document: SupplierRegistryDocument;
  secrets: Readonly<Record<string, string>>;
  selectedModelId?: string;
  patchDir?: string;
  dshHome?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** R266: raw Paseo `input.config.systemPrompt`; normalized and appended via the generated plugin row. */
  systemPrompt?: string;
  /** R266: absolute path of the written content-addressed system-prompt plugin `.mjs`; required with a non-blank prompt. */
  systemPromptPluginPath?: string;
}

export interface ManagedSessionPatchOverlayResult {
  patchFilePath: string | null;
  routes: Map<string, UpstreamRouteConfig>;
  extraEnv: Record<string, string>;
  /**
   * Whether the `acp` launch model (the one dsh-acp computes `imagePromptEnabled` from at
   * `initialize()`) accepts image input. dsh-acp never recomputes that closure on
   * `setSessionConfigOption` / `resumeSession`, so the wrapper must remember this launch-time
   * truth to preflight images honestly. Always `false` on skipped return paths.
   */
  acpDefaultImageCapable: boolean;
  /**
   * R138 D4: literal secrets pinned into this generation's routes (the trimmed API keys and
   * secret-bearing header values copied into `routes` above). The managed provider retains these
   * on the store for the route/record lifetime so rotating or clearing the supplier later cannot
   * strip redaction protection from the still-live route; headers stay in memory only and are
   * never written to the patch file on disk.
   */
  pinnedSecrets: string[];
  skippedReason?: string;
}

export function defaultDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}

export function defaultPatchDir(stateFilePath?: string): string {
  return join(dirname(stateFilePath ?? defaultStateFilePath()), "runtime-patches");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function warnSanitizedYaml(context: string, issue: SanitizedYamlIssue): void {
  console.warn(`[dsh-orchestrator] YAML warning (${context}): ${formatSanitizedYamlIssue(issue)}`);
}

/** Read-only parse of `~/.dsh/.credentials.yaml` refs; returns trimmed values keyed by ref name. */
export async function readCredentialsRefs(dshHome: string): Promise<Record<string, string>> {
  let raw: string | null;
  try {
    raw = await readFile(join(dshHome, ".credentials.yaml"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw err;
  }
  if (!raw || !raw.trim()) return {};
  const parsed = parseYamlSilently(raw, (issue) => warnSanitizedYaml("credentials", issue)) as unknown;
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.refs)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.refs)) {
    if (typeof value === "string" && value.trim()) out[key] = value.trim();
  }
  return out;
}

export function resolveSessionPatchFilePath(patchDir: string, routeToken: string): string {
  const safeToken = routeToken.replace(/[^A-Za-z0-9_-]/g, "_") || "session";
  return join(patchDir, `${safeToken}.yml`);
}

export function normalizePatchPathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * R266: resolves the optional `paseo-system-prompt` insert row. Both a non-blank prompt AND a
 * non-blank plugin path are required; otherwise the overlay stays byte-for-byte on its old shape.
 */
function resolveSystemPromptPatchRow(
  systemPrompt: unknown,
  systemPromptPluginPath: unknown,
): SystemPromptPatchRow | null {
  const normalized = normalizeForwardedSystemPrompt(systemPrompt);
  if (!normalized) return null;
  if (typeof systemPromptPluginPath !== "string" || systemPromptPluginPath.trim().length === 0) return null;
  return buildSystemPromptPatchRow(systemPromptPluginPath, normalized);
}

/**
 * R266: writes a single-entry prompt-only overlay used when there are no proxy route rows to carry
 * it (non-managed with no rewritable user routes, or direct fallback when the local proxy is down).
 */
async function writeSystemPromptOnlyPatchFile(
  patchDir: string,
  routeToken: string,
  systemPromptRow: SystemPromptPatchRow,
): Promise<string> {
  const patchFilePath = resolveSessionPatchFilePath(patchDir, routeToken);
  const overlayContent = JSON.stringify([{ insert: [systemPromptRow] }], null, 2);
  await mkdir(patchDir, { recursive: true, mode: 0o700 });
  await writeFile(patchFilePath, overlayContent, { encoding: "utf8", mode: 0o600 });
  return patchFilePath;
}

function effectiveHttpPort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

async function readOptionalYamlPatchFile(filePath: string): Promise<{ ok: true; entries: unknown[] } | { ok: false }> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { ok: true, entries: [] };
    }
    // M1（派单 137-A）：patch 文件位于用户 home 内，filePath 与 fs/parse 错误文本整段归一 ~。
    console.warn(`[dsh-orchestrator] Failed to read DSH patch file (${redactHomePath(filePath)}): ${sanitizeLogText(redactHomePath(err instanceof Error ? err.message : String(err)))}`);
    return { ok: false };
  }
  if (!text.trim()) {
    return { ok: true, entries: [] };
  }
  try {
    // 240-O R106 D4: silent yaml parsing; warnings/errors only expose a redacted category and
    // line/column — never the directive/source excerpt the yaml default logger would print.
    const parsed: unknown = parseYamlSilently(text, (issue) => {
      console.warn(`[dsh-orchestrator] YAML warning in DSH patch file (${redactHomePath(filePath)}): ${formatSanitizedYamlIssue(issue)}`);
    });
    if (parsed === null || parsed === undefined) {
      return { ok: true, entries: [] };
    }
    if (!Array.isArray(parsed)) {
      console.warn(`[dsh-orchestrator] Expected YAML array in DSH patch file: ${redactHomePath(filePath)}`);
      return { ok: false };
    }
    return { ok: true, entries: parsed };
  } catch (err) {
    console.warn(`[dsh-orchestrator] Failed to parse DSH patch file (${redactHomePath(filePath)}): ${sanitizeLogText(redactHomePath(err instanceof Error ? err.message : String(err)))}`);
    return { ok: false };
  }
}

function hasAuthorizationHeader(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}
async function createEnvKeyResolver(dshHome: string, env: Readonly<Record<string, string | undefined>>) {
  let refs: Record<string, string> | null = null;
  return async (apiKeyEnv: string): Promise<string | undefined> => {
    const name = apiKeyEnv.trim();
    if (!name) return undefined;
    if (refs === null) refs = await readCredentialsRefs(dshHome).catch(() => ({} as Record<string, string>));
    const fromRefs = typeof refs[name] === "string" ? refs[name]!.trim() : "";
    if (fromRefs) return fromRefs;
    const fromEnv = env[name];
    return typeof fromEnv === "string" && fromEnv.trim() ? fromEnv.trim() : undefined;
  };
}
export interface ManagedRouteBuildOptions { document: SupplierRegistryDocument; secrets: Readonly<Record<string, string>>; dshHome?: string; env?: Readonly<Record<string, string | undefined>>; onlySupplierId?: string; }
export interface ManagedRouteBuildResult { routes: Map<string, UpstreamRouteConfig>; pinnedSecrets: string[]; usesProxyPlaceholderKey: boolean; }
/**
 * Single native-route interpreter shared by the real managed overlay and the health probe.
 * Stored key wins over custom Authorization, which wins over apiKeyEnv; apiKeyEnv/apiKey alone is
 * proxy-injected Bearer. Missing env leaves the route unauthenticated for the DSH client to supply.
 */
export async function resolveManagedSessionRoutes(options: ManagedRouteBuildOptions): Promise<ManagedRouteBuildResult> {
  const document = options.document;
  const routes = new Map<string, UpstreamRouteConfig>();
  const pinnedSecrets = new Set<string>();
  let usesProxyPlaceholderKey = false;
  const resolveEnvKey = await createEnvKeyResolver(options.dshHome?.trim() || defaultDshHome(), options.env ?? process.env);
  for (const supplier of document.suppliers) {
    if (options.onlySupplierId && supplier.id !== options.onlySupplierId) continue;
    if (!supplier.enabled || supplier.models.length === 0) continue;
    const secret = options.secrets[supplier.id]?.trim();
    if (secret) pinnedSecrets.add(secret);
    for (const [headerName, headerValue] of Object.entries(supplier.headers)) {
      const trimmedValue = headerValue.trim();
      if (trimmedValue && isSecretBearingHeaderName(headerName)) pinnedSecrets.add(trimmedValue);
    }
    if (secret || !supplier.apiKeyEnv) usesProxyPlaceholderKey = true;
    const headers = { ...supplier.headers };
    let apiKey = secret || undefined;
    if (!apiKey && supplier.apiKeyEnv && !hasAuthorizationHeader(headers)) {
      apiKey = await resolveEnvKey(supplier.apiKeyEnv);
      if (apiKey) pinnedSecrets.add(apiKey);
    }
    routes.set(supplier.id, {
      baseUrl: supplier.baseURL,
      ...(apiKey ? { apiKey } : !supplier.apiKeyEnv ? { stripAuthorization: true } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
  }
  return { routes, pinnedSecrets: [...pinnedSecrets], usesProxyPlaceholderKey };
}
export interface LocalRouteBuildOptions { dshHome?: string; env?: Readonly<Record<string, string | undefined>>; }
export interface LocalRouteBuildResult { ok: boolean; routes: Map<string, UpstreamRouteConfig>; profiles: Map<string, Record<string, unknown>>; skippedReason?: string; }
/**
 * Single read-only interpreter for non-managed `~/.dsh` routes shared by the real local overlay and
 * probe. Only the OpenAI-compatible protocol (api empty/default or `openai-completions`) parses
 * route credentials/headers: custom Authorization wins over apiKeyEnv, env/apiKey alone is
 * proxy-injected Bearer. Other protocols keep baseline b56f65ae passthrough (baseUrl only): the
 * proxy must not inject Bearer or replace their native auth headers from the DSH subprocess.
 */
export async function resolveLocalSessionRoutes(options: LocalRouteBuildOptions = {}): Promise<LocalRouteBuildResult> {
  const routes = new Map<string, UpstreamRouteConfig>();
  const profiles = new Map<string, Record<string, unknown>>();
  const dshHome = options.dshHome?.trim() || defaultDshHome();
  const profileParsed = await readOptionalYamlPatchFile(join(dshHome, "profiles", "acp", "cordis.patch.yml"));
  if (!profileParsed.ok) return { ok: false, routes, profiles, skippedReason: "profile_patch_unreadable" };
  const homeParsed = await readOptionalYamlPatchFile(join(dshHome, "cordis.patch.yml"));
  if (!homeParsed.ok) return { ok: false, routes, profiles, skippedReason: "home_patch_unreadable" };
  const effective = resolveEffectiveRoutes([profileParsed.entries, homeParsed.entries]);
  if (effective.routes.size === 0) return { ok: false, routes, profiles, skippedReason: "no_llm_pi_ai_providers" };
  const resolveEnvKey = await createEnvKeyResolver(dshHome, options.env ?? process.env);
  for (const [supplierId, profile] of effective.routes) {
    if (typeof profile.baseURL !== "string") continue;
    const rawBaseUrl = profile.baseURL.trim();
    if (!rawBaseUrl) continue;
    let parsedTarget: URL;
    try { parsedTarget = new URL(rawBaseUrl); } catch { continue; }
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") continue;
    const api = typeof profile.api === "string" ? profile.api.trim().toLowerCase() : "";
    if (api && api !== "openai-completions") {
      routes.set(supplierId, { baseUrl: rawBaseUrl });
      profiles.set(supplierId, profile);
      continue;
    }
    const headers: Record<string, string> = {};
    if (isPlainRecord(profile.headers)) {
      for (const [name, value] of Object.entries(profile.headers)) if (typeof value === "string") headers[name] = value;
    }
    let apiKey: string | undefined;
    if (typeof profile.apiKeyEnv === "string" && profile.apiKeyEnv.trim()) apiKey = await resolveEnvKey(profile.apiKeyEnv);
    if (!apiKey && typeof profile.apiKey === "string" && profile.apiKey.trim()) apiKey = profile.apiKey.trim();
    if (apiKey && hasAuthorizationHeader(headers)) apiKey = undefined;
    routes.set(supplierId, { baseUrl: rawBaseUrl, ...(apiKey ? { apiKey } : {}), ...(Object.keys(headers).length > 0 ? { headers } : {}) });
    profiles.set(supplierId, profile);
  }
  return { ok: true, routes, profiles };
}

/**
 * Builds an isolated per-session `--patch` overlay for `dsh --profile acp` when no managed
 * supplier is active (the user's own `~/.dsh` routes, proxied for error classification).
 * dsh >= 0.3.0: resolves the effective routes of the profile and home patches (dictionary first,
 * provider rows on top) and inserts one proxied provider row per rewritable route. The adapter
 * row's own config (retry policy, image budgets, ...) is left untouched; only `baseURL` differs.
 */
export async function buildSessionPatchOverlay(
  options: SessionPatchOverlayOptions,
): Promise<SessionPatchOverlayResult> {
  const routes = new Map<string, UpstreamRouteConfig>();
  const systemPromptRow = resolveSystemPromptPatchRow(options.systemPrompt, options.systemPromptPluginPath);
  const promptOnlyFallback = async (skippedReason: string): Promise<SessionPatchOverlayResult> => {
    if (!systemPromptRow) return { patchFilePath: null, routes, skippedReason };
    const patchDir = options.patchDir ?? defaultPatchDir();
    const patchFilePath = await writeSystemPromptOnlyPatchFile(patchDir, options.routeToken, systemPromptRow);
    return { patchFilePath, routes, skippedReason };
  };
  let proxyUrl: URL;
  try {
    proxyUrl = new URL(options.proxyBaseUrl);
  } catch {
    return promptOnlyFallback("invalid_proxy_url");
  }

  const resolved = await resolveLocalSessionRoutes({ dshHome: options.dshHome, env: options.env });
  if (!resolved.ok) return promptOnlyFallback(resolved.skippedReason ?? "local_routes_unavailable");

  const baseNormalized = options.proxyBaseUrl.replace(/\/+$/, "");
  const rows: ProviderRow[] = [];
  for (const [supplierId, route] of resolved.routes) {
    const profile = resolved.profiles.get(supplierId);
    if (!profile) continue;
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(route.baseUrl);
    } catch {
      continue;
    }
    if (
      parsedTarget.hostname === proxyUrl.hostname &&
      effectiveHttpPort(parsedTarget) === effectiveHttpPort(proxyUrl)
    ) {
      continue;
    }

    routes.set(supplierId, route);
    rows.push(
      toProviderRow(PROXIED_PROVIDER_ROW_PREFIX, supplierId, {
        ...profile,
        baseURL: `${baseNormalized}/s/${encodeURIComponent(options.routeToken)}/${encodeURIComponent(supplierId)}`,
      }),
    );
  }

  if (routes.size === 0) {
    return promptOnlyFallback("no_rewritable_base_urls");
  }

  const patchDir = options.patchDir ?? defaultPatchDir();
  const patchFilePath = resolveSessionPatchFilePath(patchDir, options.routeToken);
  // R266: the prompt row rides in its own insert entry after the proxied provider rows; without a
  // prompt the serialized array stays exactly `[{ insert: rows }]` as before.
  const patchEntries = systemPromptRow ? [{ insert: rows }, { insert: [systemPromptRow] }] : [{ insert: rows }];
  const overlayContent = JSON.stringify(patchEntries, null, 2);

  await mkdir(patchDir, { recursive: true, mode: 0o700 });
  await writeFile(patchFilePath, overlayContent, { encoding: "utf8", mode: 0o600 });

  return { patchFilePath, routes };
}

export interface SystemPromptOnlyPatchOverlayOptions {
  routeToken: string;
  patchDir?: string;
  /** R266: raw Paseo `input.config.systemPrompt`; blank or non-string values produce no file. */
  systemPrompt?: string;
  /** R266: absolute path of the written content-addressed system-prompt plugin `.mjs`; required with a non-blank prompt. */
  systemPromptPluginPath?: string;
}

/**
 * R266: builds the minimal prompt-only per-session overlay for the non-managed direct fallback
 * (`proxyBaseUrl === null`). Returns the written `.yml` path, or null when there is nothing to
 * forward (no directory or file is created in that case).
 */
export async function buildSystemPromptOnlyPatchOverlay(
  options: SystemPromptOnlyPatchOverlayOptions,
): Promise<string | null> {
  const systemPromptRow = resolveSystemPromptPatchRow(options.systemPrompt, options.systemPromptPluginPath);
  if (!systemPromptRow) return null;
  const patchDir = options.patchDir ?? defaultPatchDir();
  return writeSystemPromptOnlyPatchFile(patchDir, options.routeToken, systemPromptRow);
}

export interface EnabledManagedModelMatch {
  supplier: ManagedSupplierConfig;
  model: ManagedModelConfig;
}

/**
 * Resolves a model selection (explicit `["supplier","model"]` JSON tuple OR plain model id)
 * against enabled managed suppliers. Returns null when nothing matches — callers decide
 * their own fallback. Shared by patch overlay selection and the per-request image preflight
 * so both entry points use one authoritative resolution rule.
 */
export function findEnabledManagedModel(
  document: Pick<SupplierRegistryDocument, "suppliers">,
  modelId: string | null | undefined,
): EnabledManagedModelMatch | null {
  const enabledSuppliers = document.suppliers.filter((s) => s.enabled && s.models.length > 0);
  if (enabledSuppliers.length === 0) return null;
  if (typeof modelId !== "string" || !modelId.trim()) return null;
  const trimmedId = modelId.trim();
  try {
    const parsed: unknown = JSON.parse(trimmedId);
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      const hitSupplier = enabledSuppliers.find((s) => s.id === parsed[0].trim());
      const hitModel = hitSupplier?.models.find((m) => m.id === parsed[1].trim());
      if (hitSupplier && hitModel) {
        return { supplier: hitSupplier, model: hitModel };
      }
    }
  } catch {
    // Non-tuple selections fall through to plain model ID lookup below.
  }
  for (const supplier of enabledSuppliers) {
    const hit = supplier.models.find((m) => m.id === trimmedId);
    if (hit) {
      return { supplier, model: hit };
    }
  }
  return null;
}

export type ManagedModelSelection =
  | { kind: "ok" }
  | { kind: "remapped"; modelId: string }
  | { kind: "missing"; modelName: string }
  | { kind: "malformed"; raw: string };

/**
 * Checks an explicit model selection against the enabled managed suppliers before a session opens.
 * Only a `["supplier","model"]` string tuple is treated as a managed selection. A tuple that no
 * longer resolves (the supplier was renamed/disabled or the model removed) would be rejected by dsh
 * with `unknown model option`; when the same model id is still offered by an enabled supplier (first
 * in supplier order), the tuple is remapped to that supplier. A plain model id that matches no
 * managed record is "ok" and must pass through to the inner dsh, whose opened capabilities drive
 * the image preflight. An empty selection is also "ok": the default-model fallback applies.
 * 派单 100-C DSH-1（audit-98-g2 高价值优化）：确定性畸形元组语法校验——「[ 开头 ] 结尾 + 含逗号 +
 * JSON 非法或解析结果非二元非空字符串数组」三条件同时成立时返回 malformed（raw 为 trim 后的收到串），
 * 由 openSetup / session.configure 在 ensureInner 之前快速失败并给出可行动中文格式指引；
 * 普通模型 ID（不以方括号包裹）与合法元组行为 100% 不变。
 */
export function checkManagedModelSelection(
  document: Pick<SupplierRegistryDocument, "suppliers">,
  modelId: string | null | undefined,
): ManagedModelSelection {
  if (typeof modelId !== "string" || !modelId.trim()) return { kind: "ok" };
  // No enabled supplier at all is reported by the overlay builder (no_active_managed_suppliers).
  if (!document.suppliers.some((s) => s.enabled && s.models.length > 0)) return { kind: "ok" };
  // Malformed-tuple syntax gate (before any pass-through branch): a bracket-wrapped,
  // comma-bearing string that is not a well-formed two-non-empty-string JSON tuple can never be a
  // legitimate plain model id — fail it deterministically instead of letting the inner dsh reject
  // it late (~6s of process/session setup for the real-world `[tokenplan,qwen4-max]` case).
  // 先于托管命中检查：三元素等「前两位恰好命中」的非二元串同样属畸形（派单 100-C 契约）。
  const trimmed = modelId.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.includes(",")) {
    let wellFormedTuple = false;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      wellFormedTuple =
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        parsed[0].trim().length > 0 &&
        parsed[1].trim().length > 0;
    } catch {
      wellFormedTuple = false;
    }
    if (!wellFormedTuple) return { kind: "malformed", raw: trimmed };
  }
  if (findEnabledManagedModel(document, modelId)) return { kind: "ok" };
  let modelName: string;
  try {
    const parsed: unknown = JSON.parse(modelId.trim());
    if (
      !Array.isArray(parsed) ||
      parsed.length < 2 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string"
    ) {
      // Plain model ids are not managed tuples: let the inner dsh resolve them.
      return { kind: "ok" };
    }
    modelName = parsed[1].trim();
  } catch {
    // Plain model id that is not JSON: let the inner dsh resolve it.
    return { kind: "ok" };
  }
  for (const supplier of document.suppliers) {
    if (!supplier.enabled) continue;
    const hit = supplier.models.find((model) => model.id === modelName);
    if (hit) return { kind: "remapped", modelId: JSON.stringify([supplier.id, hit.id]) };
  }
  return { kind: "missing", modelName };
}

/**
 * Single authoritative effective-model resolution shared by the patch overlay and the
 * per-request image preflight: explicit selection first (`findEnabledManagedModel`), then
 * `routingRoles.defaultModel`, then the first enabled supplier's first model. Returns null
 * only when no enabled managed supplier exists.
 */
export function resolveEffectiveManagedModel(
  document: SupplierRegistryDocument,
  selectedModelId: string | undefined,
): EnabledManagedModelMatch | null {
  const enabledSuppliers = document.suppliers.filter((s) => s.enabled && s.models.length > 0);
  if (enabledSuppliers.length === 0) return null;

  const direct = findEnabledManagedModel(document, selectedModelId);
  if (direct) return direct;

  const preferred = document.routingRoles.defaultModel.trim();
  if (preferred) {
    const preferredHit = findEnabledManagedModel(document, preferred);
    if (preferredHit) return preferredHit;
  }
  const firstSupplier = enabledSuppliers[0]!;
  return { supplier: firstSupplier, model: firstSupplier.models[0]! };
}

/**
 * Builds an isolated per-session `--patch` overlay directly from plugin-owned `SupplierStore`
 * without reading `~/.dsh/profiles/*` or leaking any real API keys onto disk or child env:
 * one `@deepseek-ai/dsh-llm-pi-ai/provider` row per enabled supplier plus the `acp` default.
 */
export async function buildManagedSessionPatchOverlay(
  options: ManagedSessionPatchOverlayOptions,
): Promise<ManagedSessionPatchOverlayResult> {
  let routes = new Map<string, UpstreamRouteConfig>();
  const extraEnv: Record<string, string> = {};
  const baseNormalized = options.proxyBaseUrl.replace(/\/+$/, "");

  try {
    new URL(options.proxyBaseUrl);
  } catch {
    return { patchFilePath: null, routes, extraEnv, acpDefaultImageCapable: false, pinnedSecrets: [], skippedReason: "invalid_proxy_url" };
  }

  const acpDefaultMatch = resolveEffectiveManagedModel(options.document, options.selectedModelId);
  if (!acpDefaultMatch) {
    return {
      patchFilePath: null,
      routes,
      extraEnv,
      acpDefaultImageCapable: false,
      pinnedSecrets: [],
      skippedReason: "no_active_managed_suppliers",
    };
  }
  const acpDefault = { provider: acpDefaultMatch.supplier.id, model: acpDefaultMatch.model.id };
  const acpDefaultImageCapable = acpDefaultMatch.model.input.includes("image");

  const built = await resolveManagedSessionRoutes({
    document: options.document,
    secrets: options.secrets,
    dshHome: options.dshHome,
    env: options.env,
  });
  routes = built.routes;
  if (built.usesProxyPlaceholderKey) {
    extraEnv.DSH_ORCH_PROXY_KEY = "proxy-managed";
  }

  const rows = buildManagedProviderRows(
    options.document,
    options.secrets,
    (supplier) => `${baseNormalized}/s/${encodeURIComponent(options.routeToken)}/${encodeURIComponent(supplier.id)}`,
    (supplier, hasSecret) => (hasSecret ? "DSH_ORCH_PROXY_KEY" : supplier.apiKeyEnv || "DSH_ORCH_PROXY_KEY"),
    { stripHeaders: true },
  );

  // dsh >= 0.3.0: inserted provider rows come last in the composed entry list, so they win over
  // the user's dictionary entries AND any user provider row of the same route key; the user's
  // `llm-pi-ai` adapter config itself is left untouched.
  const systemPromptRow = resolveSystemPromptPatchRow(options.systemPrompt, options.systemPromptPluginPath);
  const insertedRows = systemPromptRow ? [...rows, systemPromptRow] : rows;
  const patchEntries = [
    { insert: insertedRows },
    { id: "acp", config: { provider: acpDefault.provider, model: acpDefault.model } },
  ];

  const patchDir = options.patchDir ?? defaultPatchDir();
  const patchFilePath = resolveSessionPatchFilePath(patchDir, options.routeToken);
  await mkdir(patchDir, { recursive: true, mode: 0o700 });
  await writeFile(patchFilePath, JSON.stringify(patchEntries, null, 2), { encoding: "utf8", mode: 0o600 });

  return { patchFilePath, routes, extraEnv, acpDefaultImageCapable, pinnedSecrets: built.pinnedSecrets };
}

export async function cleanupPatchFile(patchFilePath: string | null | undefined): Promise<void> {
  if (!patchFilePath) return;
  try {
    await unlink(patchFilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(`[dsh-orchestrator] Failed to remove runtime patch file (${redactHomePath(patchFilePath)}): ${sanitizeLogText(redactHomePath(err instanceof Error ? err.message : String(err)))}`);
    }
  }
}

export async function cleanupStalePatchFiles(
  patchDir: string,
  options?: {
    olderThanMs?: number;
    maxMtimeMs?: number;
    nowMs?: number;
    excludePaths?: ReadonlySet<string>;
  },
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(patchDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    return;
  }

  const nowMs = options?.nowMs ?? Date.now();
  const olderThanMs = options?.olderThanMs;
  const maxMtimeMs = options?.maxMtimeMs;
  const excluded = new Set<string>();
  if (options?.excludePaths) {
    for (const p of options.excludePaths) {
      if (p) excluded.add(normalizePatchPathKey(p));
    }
  }

  await Promise.all(
    entries
      // Only per-session `.yml` overlays are ephemeral; generated shared `.mjs` helpers (launcher,
      // system-prompt plugin) are deliberately retained and must never be swept here.
      .filter((name) => name.endsWith(".yml"))
      .map(async (name) => {
        const fullPath = join(patchDir, name);
        if (excluded.has(normalizePatchPathKey(fullPath))) {
          return;
        }
        if (olderThanMs !== undefined || maxMtimeMs !== undefined) {
          try {
            const info = await stat(fullPath);
            if (maxMtimeMs !== undefined && info.mtimeMs >= maxMtimeMs) {
              return;
            }
            if (olderThanMs !== undefined && nowMs - info.mtimeMs < olderThanMs) {
              return;
            }
          } catch {
            return;
          }
        }
        await cleanupPatchFile(fullPath);
      }),
  );
}
