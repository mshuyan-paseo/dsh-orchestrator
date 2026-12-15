import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  ManagedModelConfig,
  ManagedSupplierConfig,
  SupplierRegistryDocument,
} from "../shared/suppliers.ts";
import { defaultStateFilePath } from "./state-store.ts";
import { buildManagedProvidersPatchObject } from "./supplier-store.ts";
import type { UpstreamRouteConfig } from "./upstream-proxy.ts";

export interface SessionPatchOverlayOptions {
  routeToken: string;
  proxyBaseUrl: string;
  dshHome?: string;
  patchDir?: string;
}

export interface SessionPatchOverlayResult {
  patchFilePath: string | null;
  routes: Map<string, string>;
  skippedReason?: string;
}

export interface ManagedSessionPatchOverlayOptions {
  routeToken: string;
  proxyBaseUrl: string;
  document: SupplierRegistryDocument;
  secrets: Readonly<Record<string, string>>;
  selectedModelId?: string;
  patchDir?: string;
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
  skippedReason?: string;
}

export function defaultDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}

export function defaultPatchDir(stateFilePath?: string): string {
  return join(dirname(stateFilePath ?? defaultStateFilePath()), "runtime-patches");
}

export function resolveSessionPatchFilePath(patchDir: string, routeToken: string): string {
  const safeToken = routeToken.replace(/[^A-Za-z0-9_-]/g, "_") || "session";
  return join(patchDir, `${safeToken}.yml`);
}

export function normalizePatchPathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function effectiveHttpPort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function mergePatchEntryIntoRow(
  current: Record<string, unknown> | null,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = current ? { ...current } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === "id" || key === "insert" || key === "name") continue;
    next[key] = value;
  }
  return next;
}

function applyLayerPatchesToLlmPiAi(
  current: Record<string, unknown> | null,
  entries: readonly unknown[],
): Record<string, unknown> | null {
  let effective = current;
  for (const raw of entries) {
    if (!isPlainRecord(raw)) continue;
    if (Array.isArray(raw.insert)) {
      for (const inserted of raw.insert) {
        if (!isPlainRecord(inserted)) continue;
        if (inserted.id === "llm-pi-ai") {
          effective = mergePatchEntryIntoRow(null, inserted);
        }
      }
      continue;
    }
    if (raw.id === "llm-pi-ai") {
      effective = mergePatchEntryIntoRow(effective, raw);
    }
  }
  return effective;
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
    console.warn(`[dsh-orchestrator] Failed to read DSH patch file (${filePath}):`, err);
    return { ok: false };
  }
  if (!text.trim()) {
    return { ok: true, entries: [] };
  }
  try {
    const parsed: unknown = parseYaml(text);
    if (parsed === null || parsed === undefined) {
      return { ok: true, entries: [] };
    }
    if (!Array.isArray(parsed)) {
      console.warn(`[dsh-orchestrator] Expected YAML array in DSH patch file: ${filePath}`);
      return { ok: false };
    }
    return { ok: true, entries: parsed };
  } catch (err) {
    console.warn(`[dsh-orchestrator] Failed to parse DSH patch file (${filePath}):`, err);
    return { ok: false };
  }
}

/**
 * Builds an isolated per-session `--patch` overlay for `dsh --profile acp`.
 * Clones the entire `llm-pi-ai` `config` block because `dsh-app-boot` shallow-replaces `target.config`,
 * then rewrites only `providers.<supplier>.baseURL` to route through the local loopback proxy.
 */
export async function buildSessionPatchOverlay(
  options: SessionPatchOverlayOptions,
): Promise<SessionPatchOverlayResult> {
  const routes = new Map<string, string>();
  let proxyUrl: URL;
  try {
    proxyUrl = new URL(options.proxyBaseUrl);
  } catch {
    return { patchFilePath: null, routes, skippedReason: "invalid_proxy_url" };
  }

  const dshHome = options.dshHome?.trim() || defaultDshHome();
  const profilePatchPath = join(dshHome, "profiles", "acp", "cordis.patch.yml");
  const homePatchPath = join(dshHome, "cordis.patch.yml");

  const profileParsed = await readOptionalYamlPatchFile(profilePatchPath);
  if (!profileParsed.ok) {
    return { patchFilePath: null, routes, skippedReason: "profile_patch_unreadable" };
  }
  const homeParsed = await readOptionalYamlPatchFile(homePatchPath);
  if (!homeParsed.ok) {
    return { patchFilePath: null, routes, skippedReason: "home_patch_unreadable" };
  }

  let effectiveRow = applyLayerPatchesToLlmPiAi(null, profileParsed.entries);
  effectiveRow = applyLayerPatchesToLlmPiAi(effectiveRow, homeParsed.entries);

  const effectiveConfig = effectiveRow?.config;
  if (!isPlainRecord(effectiveConfig) || !isPlainRecord(effectiveConfig.providers)) {
    return { patchFilePath: null, routes, skippedReason: "no_llm_pi_ai_providers" };
  }

  const clonedConfig = structuredClone(effectiveConfig) as Record<string, unknown> & {
    providers: Record<string, unknown>;
  };
  const baseNormalized = options.proxyBaseUrl.replace(/\/+$/, "");

  for (const [supplierId, providerEntry] of Object.entries(clonedConfig.providers)) {
    if (!isPlainRecord(providerEntry) || typeof providerEntry.baseURL !== "string") {
      continue;
    }
    const rawBaseUrl = providerEntry.baseURL.trim();
    if (!rawBaseUrl) continue;

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(rawBaseUrl);
    } catch {
      continue;
    }
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      continue;
    }
    if (
      parsedTarget.hostname === proxyUrl.hostname &&
      effectiveHttpPort(parsedTarget) === effectiveHttpPort(proxyUrl)
    ) {
      continue;
    }

    routes.set(supplierId, rawBaseUrl);
    providerEntry.baseURL = `${baseNormalized}/s/${encodeURIComponent(options.routeToken)}/${encodeURIComponent(supplierId)}`;
  }

  if (routes.size === 0) {
    return { patchFilePath: null, routes, skippedReason: "no_rewritable_base_urls" };
  }

  const patchDir = options.patchDir ?? defaultPatchDir();
  const patchFilePath = resolveSessionPatchFilePath(patchDir, options.routeToken);
  const overlayContent = JSON.stringify([{ id: "llm-pi-ai", config: clonedConfig }], null, 2);

  await mkdir(patchDir, { recursive: true, mode: 0o700 });
  await writeFile(patchFilePath, overlayContent, { encoding: "utf8", mode: 0o600 });

  return { patchFilePath, routes };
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
  | { kind: "missing"; modelName: string };

/**
 * Checks an explicit model selection against the enabled managed suppliers before a session opens.
 * Only a `["supplier","model"]` string tuple is treated as a managed selection. A tuple that no
 * longer resolves (the supplier was renamed/disabled or the model removed) would be rejected by dsh
 * with `unknown model option`; when the same model id is still offered by an enabled supplier (first
 * in supplier order), the tuple is remapped to that supplier. A plain model id that matches no
 * managed record is "ok" and must pass through to the inner dsh, whose opened capabilities drive
 * the image preflight. An empty selection is also "ok": the default-model fallback applies.
 */
export function checkManagedModelSelection(
  document: Pick<SupplierRegistryDocument, "suppliers">,
  modelId: string | null | undefined,
): ManagedModelSelection {
  if (typeof modelId !== "string" || !modelId.trim()) return { kind: "ok" };
  // No enabled supplier at all is reported by the overlay builder (no_active_managed_suppliers).
  if (!document.suppliers.some((s) => s.enabled && s.models.length > 0)) return { kind: "ok" };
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
 * without reading `~/.dsh/profiles/*` or leaking any real API keys onto disk or child env.
 */
export async function buildManagedSessionPatchOverlay(
  options: ManagedSessionPatchOverlayOptions,
): Promise<ManagedSessionPatchOverlayResult> {
  const routes = new Map<string, UpstreamRouteConfig>();
  const extraEnv: Record<string, string> = {};
  const baseNormalized = options.proxyBaseUrl.replace(/\/+$/, "");

  try {
    new URL(options.proxyBaseUrl);
  } catch {
    return { patchFilePath: null, routes, extraEnv, acpDefaultImageCapable: false, skippedReason: "invalid_proxy_url" };
  }

  const acpDefaultMatch = resolveEffectiveManagedModel(options.document, options.selectedModelId);
  if (!acpDefaultMatch) {
    return {
      patchFilePath: null,
      routes,
      extraEnv,
      acpDefaultImageCapable: false,
      skippedReason: "no_active_managed_suppliers",
    };
  }
  const acpDefault = { provider: acpDefaultMatch.supplier.id, model: acpDefaultMatch.model.id };
  const acpDefaultImageCapable = acpDefaultMatch.model.input.includes("image");

  let usesProxyPlaceholderKey = false;
  for (const supplier of options.document.suppliers) {
    if (!supplier.enabled || supplier.models.length === 0) continue;
    const secret = options.secrets[supplier.id]?.trim();
    if (secret || !supplier.apiKeyEnv) {
      usesProxyPlaceholderKey = true;
    }
    routes.set(supplier.id, {
      baseUrl: supplier.baseURL,
      ...(secret ? { apiKey: secret } : !supplier.apiKeyEnv ? { stripAuthorization: true } : {}),
      ...(Object.keys(supplier.headers).length > 0 ? { headers: { ...supplier.headers } } : {}),
    });
  }

  if (usesProxyPlaceholderKey) {
    extraEnv.DSH_ORCH_PROXY_KEY = "proxy-managed";
  }

  const providers = buildManagedProvidersPatchObject(
    options.document,
    options.secrets,
    (supplier) => `${baseNormalized}/s/${encodeURIComponent(options.routeToken)}/${encodeURIComponent(supplier.id)}`,
    (supplier, hasSecret) => (hasSecret ? "DSH_ORCH_PROXY_KEY" : supplier.apiKeyEnv || "DSH_ORCH_PROXY_KEY"),
    { stripHeaders: true },
  );

  const patchEntries = [
    { id: "llm-pi-ai", config: { providers } },
    { id: "acp", config: { provider: acpDefault.provider, model: acpDefault.model } },
  ];

  const patchDir = options.patchDir ?? defaultPatchDir();
  const patchFilePath = resolveSessionPatchFilePath(patchDir, options.routeToken);
  await mkdir(patchDir, { recursive: true, mode: 0o700 });
  await writeFile(patchFilePath, JSON.stringify(patchEntries, null, 2), { encoding: "utf8", mode: 0o600 });

  return { patchFilePath, routes, extraEnv, acpDefaultImageCapable };
}

export async function cleanupPatchFile(patchFilePath: string | null | undefined): Promise<void> {
  if (!patchFilePath) return;
  try {
    await unlink(patchFilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(`[dsh-orchestrator] Failed to remove runtime patch file (${patchFilePath}):`, err);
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
