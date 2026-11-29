import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { defaultStateFilePath } from "./state-store.ts";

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
