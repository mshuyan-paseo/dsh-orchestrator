import { chmod, copyFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { redactHomePath, sanitizeLogText } from "./log-sanitize.ts";
import { formatSanitizedYamlIssue, parseYamlSilently, type SanitizedYamlIssue } from "./safe-yaml.ts";
import {
  assertValidHttpHeaders,
  clampMaxTokensForContextWindow,
  compatForPreset,
  detectCompatPreset,
  inferModelDefaults,
  isSecretBearingHeaderName,
  ManagedSupplierConfigSchema,
  normalizeReasoningEffortsForDsh,
  resolveSupplierCredentialRefs,
  slugifySupplierId,
  type ManagedModelConfig,
  type ManagedSupplierConfig,
  type SupplierRegistryDocument,
} from "../shared/suppliers.ts";
import { atomicWriteFileWithRetry } from "./atomic-fs.ts";
import { defaultDshHome } from "./dsh-patch.ts";
import {
  buildManagedProviderRows,
  isProviderRow,
  MANAGED_PROVIDER_ROW_PREFIX,
  resolveEffectiveRoutes,
  type ProviderRow,
} from "./dsh-provider-rows.ts";

export interface LocalDshImportResult {
  suppliers: ManagedSupplierConfig[];
  secrets: Record<string, string>;
  /**
   * 240-O-r2 必修-01: supplier ids whose entry in `secrets` was auto-resolved from the supplier's
   * `apiKeyEnv` binding (credentials refs / process env), not explicitly supplied as a plaintext
   * key. The store uses this provenance so a cross-origin import that strips the old env binding
   * also drops the secret resolved from that binding instead of persisting it as a new master key.
   */
  envDerivedSecretIds: string[];
  missingKeySuppliers: string[];
  sourceProfile: string | null;
}

export interface LocalDshExportResult {
  backupDir: string;
  updatedProfiles: string[];
  exportedSuppliers: number;
  exportedModels: number;
}

interface TopLevelYamlSlice {
  id: string | null;
  rawText: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Splits a YAML patch array into leading comment/header lines plus raw top-level `- ...` entry slices
 * so unrelated blocks (including `!!js` custom expressions) survive edits byte-for-byte untouched.
 */
export function splitTopLevelPatchEntries(rawText: string): { header: string; entries: TopLevelYamlSlice[] } {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const starts: number[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (/^- (?:\S|$)/.test(lines[idx]!)) {
      starts.push(idx);
    }
  }
  if (starts.length === 0) {
    return { header: normalized, entries: [] };
  }
  const header = lines.slice(0, starts[0]!).join("\n");
  const entries: TopLevelYamlSlice[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! : lines.length;
    const rawSlice = lines.slice(start, end).join("\n").replace(/\n+$/, "");
    const idMatch = /^- id:\s*["']?([^"'\s#]+)["']?/.exec(rawSlice) ?? /\n\s+id:\s*["']?([^"'\s#]+)["']?/.exec(rawSlice);
    entries.push({
      id: idMatch?.[1]?.trim() || null,
      rawText: rawSlice,
    });
  }
  return { header, entries };
}

function parseSliceObject(rawSlice: string): Record<string, unknown> | null {
  try {
    const parsed = parseYamlSilently(rawSlice, (issue) => warnSanitizedYaml("DSH patch slice", issue)) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0 && isPlainRecord(parsed[0])) {
      return parsed[0];
    }
  } catch {
    // Custom YAML tags in unrelated blocks are handled cleanly by skipping non-target slices.
  }
  return null;
}

/** 240-O R106 D4: only category + line/column ever leave the parser; source lines never do. */
function warnSanitizedYaml(context: string, issue: SanitizedYamlIssue): void {
  console.warn(`[dsh-orchestrator] YAML warning (${context}): ${formatSanitizedYamlIssue(issue)}`);
}

/**
 * Parses a whole patch file into entries for route resolution. Custom tags (`!!js`) in unrelated
 * blocks would fail a whole-document parse, so each top-level slice is parsed on its own and
 * unparseable slices are skipped.
 */
function parsePatchEntries(rawText: string | null): unknown[] {
  if (!rawText || !rawText.trim()) return [];
  return splitTopLevelPatchEntries(rawText)
    .entries.map((slice) => parseSliceObject(slice.rawText))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}

/** True for a top-level slice the plugin owns: an `insert` of managed provider rows only. */
function isManagedRowSlice(rawSlice: string): boolean {
  const parsed = parseSliceObject(rawSlice);
  if (!parsed || !Array.isArray(parsed.insert) || parsed.insert.length === 0) return false;
  return parsed.insert.every(
    (row) => isProviderRow(row) && typeof row.id === "string" && row.id.startsWith(MANAGED_PROVIDER_ROW_PREFIX),
  );
}

function formatTimestampForDir(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

async function atomicWriteFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  await atomicWriteFileWithRetry(filePath, content, { mode, dirMode: 0o700 });
}

/** Read-only parse of `~/.dsh/.credentials.yaml` refs; returns trimmed values keyed by ref name. */
export async function readCredentialsRefs(dshHome: string): Promise<Record<string, string>> {
  const raw = await readOptionalFile(join(dshHome, ".credentials.yaml"));
  if (!raw || !raw.trim()) return {};
  const parsed = parseYamlSilently(raw, (issue) => warnSanitizedYaml("credentials", issue)) as unknown;
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.refs)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.refs)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

function normalizeImportedModels(rawModels: unknown): ManagedModelConfig[] {
  if (!Array.isArray(rawModels)) return [];
  const seen = new Set<string>();
  const models: ManagedModelConfig[] = [];
  for (const entry of rawModels) {
    if (!isPlainRecord(entry)) continue;
    const rawId = typeof entry.id === "string" ? entry.id.trim() : typeof entry.name === "string" ? entry.name.trim() : "";
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    const defaults = inferModelDefaults(rawId);
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : defaults.name;
    const contextWindow =
      typeof entry.contextWindow === "number" && Number.isInteger(entry.contextWindow) && entry.contextWindow >= 1024
        ? entry.contextWindow
        : defaults.contextWindow;
    const maxTokens = clampMaxTokensForContextWindow(
      contextWindow,
      typeof entry.maxTokens === "number" && Number.isInteger(entry.maxTokens) && entry.maxTokens >= 256
        ? entry.maxTokens
        : defaults.maxTokens,
    );
    const inputRaw = Array.isArray(entry.input)
      ? entry.input.filter((item): item is "text" | "image" => item === "text" || item === "image")
      : [];
    const input = inputRaw.length > 0 ? inputRaw : defaults.input;

    let reasoningEfforts = defaults.reasoningEfforts;
    if (entry.reasoningEfforts === false) {
      reasoningEfforts = false;
    } else if (isPlainRecord(entry.reasoningEfforts)) {
      const nextEfforts: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(entry.reasoningEfforts)) {
        if (v === null || typeof v === "string") {
          nextEfforts[k] = v;
        }
      }
      if (Object.keys(nextEfforts).length > 0) {
        reasoningEfforts = normalizeReasoningEffortsForDsh(nextEfforts);
      }
    }
    models.push({ id: rawId, name, contextWindow, maxTokens, input, reasoningEfforts });
  }
  return models;
}

/**
 * Read-only import of DSH suppliers and credentials from local `~/.dsh/profiles/*` and `.credentials.yaml`.
 */
export async function importSuppliersFromLocalDsh(options?: { dshHome?: string }): Promise<LocalDshImportResult> {
  const dshHome = options?.dshHome?.trim() || defaultDshHome();
  const candidateProfiles = ["web", "acp", "desktop", "headless"];
  const homeEntries = parsePatchEntries(await readOptionalFile(join(dshHome, "cordis.patch.yml")));
  let sourceProfile: string | null = null;
  let providersRecord: Record<string, unknown> | null = null;

  // dsh >= 0.3.0 composes each profile as: profile patch, then home patch; dictionary entries
  // first, provider rows (`@deepseek-ai/dsh-llm-pi-ai/provider`) on top. The first profile whose
  // effective route set is non-empty is the import source.
  for (const profile of candidateProfiles) {
    const raw = await readOptionalFile(join(dshHome, "profiles", profile, "cordis.patch.yml"));
    if (raw === null) continue;
    const { routes } = resolveEffectiveRoutes([parsePatchEntries(raw), homeEntries]);
    if (routes.size > 0) {
      sourceProfile = profile;
      providersRecord = Object.fromEntries(routes);
      break;
    }
  }
  if (!providersRecord) {
    const { routes } = resolveEffectiveRoutes([homeEntries]);
    if (routes.size > 0) {
      sourceProfile = "home";
      providersRecord = Object.fromEntries(routes);
    }
  }

  if (!providersRecord) {
    return { suppliers: [], secrets: {}, envDerivedSecretIds: [], missingKeySuppliers: [], sourceProfile: null };
  }

  const credentialRefs = await readCredentialsRefs(dshHome).catch(() => ({} as Record<string, string>));
  const suppliers: ManagedSupplierConfig[] = [];
  const secrets: Record<string, string> = {};
  const envDerivedSecretIds: string[] = [];
  const missingKeySuppliers: string[] = [];
  const usedIds = new Set<string>();

  for (const [rawId, rawProvider] of Object.entries(providersRecord)) {
    if (!isPlainRecord(rawProvider)) continue;
    const rawBaseUrl = typeof rawProvider.baseURL === "string" ? rawProvider.baseURL.trim() : "";
    if (!rawBaseUrl) continue;
    let validBaseUrl = true;
    try {
      const u = new URL(rawBaseUrl);
      validBaseUrl = u.protocol === "http:" || u.protocol === "https:";
    } catch {
      validBaseUrl = false;
    }
    if (!validBaseUrl) continue;

    const id = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawId) && !usedIds.has(rawId)
      ? rawId
      : slugifySupplierId(rawId, usedIds);
    usedIds.add(id);

    const displayName =
      typeof rawProvider.displayName === "string" && rawProvider.displayName.trim()
        ? rawProvider.displayName.trim()
        : id;

    const compatObj = isPlainRecord(rawProvider.compat)
      ? {
          ...(typeof rawProvider.compat.supportsDeveloperRole === "boolean"
            ? { supportsDeveloperRole: rawProvider.compat.supportsDeveloperRole }
            : {}),
          ...(typeof rawProvider.compat.supportsStore === "boolean"
            ? { supportsStore: rawProvider.compat.supportsStore }
            : {}),
          ...(typeof rawProvider.compat.supportsStrictMode === "boolean"
            ? { supportsStrictMode: rawProvider.compat.supportsStrictMode }
            : {}),
          ...(typeof rawProvider.compat.supportsReasoningEffort === "boolean"
            ? { supportsReasoningEffort: rawProvider.compat.supportsReasoningEffort }
            : {}),
          ...(typeof rawProvider.compat.thinkingFormat === "string" && rawProvider.compat.thinkingFormat.trim()
            ? { thinkingFormat: rawProvider.compat.thinkingFormat.trim() }
            : {}),
        }
      : compatForPreset("qwen_compat");

    const headersObj: Record<string, string> = {};
    if (isPlainRecord(rawProvider.headers)) {
      for (const [hk, hv] of Object.entries(rawProvider.headers)) {
        if (typeof hv === "string") headersObj[hk] = hv;
      }
    }

    const apiKeyEnv =
      typeof rawProvider.apiKeyEnv === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawProvider.apiKeyEnv.trim())
        ? rawProvider.apiKeyEnv.trim()
        : undefined;

    // 240-O R106 D3: local ~/.dsh import is an import entry too; reject illegal header names or
    // values and name the concrete header before any supplier record is produced.
    assertValidHttpHeaders(headersObj);
    const supplier = ManagedSupplierConfigSchema.parse({
      id,
      displayName,
      enabled: true,
      api: "openai-completions",
      baseURL: rawBaseUrl,
      compatPreset: detectCompatPreset(compatObj),
      compat: compatObj,
      headers: headersObj,
      models: normalizeImportedModels(rawProvider.models),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
    });
    suppliers.push(supplier);

    const resolvedKey =
      (apiKeyEnv ? credentialRefs[apiKeyEnv] ?? process.env[apiKeyEnv]?.trim() : undefined) || "";
    const hasSecretHeader = Object.entries(headersObj).some(
      ([key, value]) => isSecretBearingHeaderName(key) && value.trim().length > 0,
    );
    if (resolvedKey) {
      secrets[supplier.id] = resolvedKey;
      envDerivedSecretIds.push(supplier.id);
    } else if (!hasSecretHeader) {
      missingKeySuppliers.push(supplier.displayName);
    }
  }

  return { suppliers, secrets, envDerivedSecretIds, missingKeySuppliers, sourceProfile };
}

function buildManagedRowsSliceText(rows: readonly ProviderRow[]): string {
  return stringifyYaml([{ insert: rows }], { lineWidth: 0 }).trimEnd();
}

function resolveDefaultAcpSelection(document: SupplierRegistryDocument): { provider: string; model: string } | null {
  const enabledSuppliers = document.suppliers.filter((s) => s.enabled && s.models.length > 0);
  if (enabledSuppliers.length === 0) return null;

  const preferred = document.routingRoles.defaultModel.trim();
  if (preferred) {
    for (const s of enabledSuppliers) {
      const hit = s.models.find((m) => m.id === preferred);
      if (hit) return { provider: s.id, model: hit.id };
    }
  }
  const firstSupplier = enabledSuppliers[0]!;
  return { provider: firstSupplier.id, model: firstSupplier.models[0]!.id };
}

export interface ExportToLocalDshOptions {
  document: SupplierRegistryDocument;
  secrets: Readonly<Record<string, string>>;
  dshHome?: string;
  now?: Date;
  isDisposed?: () => boolean;
}

// Manual exports are serialized: concurrent read-modify-write passes over the same profiles and
// `.credentials.yaml` would otherwise overwrite each other and lose updates.
let exportQueue: Promise<unknown> = Promise.resolve();

/**
 * Explicit manual export (dsh >= 0.3.0): backs up the home patch, the `acp` profile patch and
 * `.credentials.yaml`, then writes one plugin-owned `insert` of provider rows
 * (`dsh-orch-provider-*`) into the home patch `~/.dsh/cordis.patch.yml`, which every profile
 * composes after its own patch. Profile `llm-pi-ai` dictionaries (written by the Web Models page)
 * are left as they are — a row overrides a dictionary entry of the same route. Unrelated blocks
 * and `!!js` tags survive byte-for-byte; stale `- id: acp` defaults are repaired; `DSH_ORCH_*`
 * secrets are merged into `.credentials.yaml`.
 * B-P2-2: the write phase lands `.credentials.yaml` FIRST (credential refs exist before any patch
 * row references them), then the home patch, then the acp repair; a mid-write exception or dispose
 * rolls the already-written files back in reverse order from their pre-write snapshots.
 */
export function exportSuppliersToLocalDsh(options: ExportToLocalDshOptions): Promise<LocalDshExportResult> {
  const run = exportQueue.then(
    () => exportSuppliersToLocalDshSerialized(options),
    () => exportSuppliersToLocalDshSerialized(options),
  );
  exportQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function exportSuppliersToLocalDshSerialized(options: ExportToLocalDshOptions): Promise<LocalDshExportResult> {
  if (options.isDisposed?.()) {
    throw new Error("dsh-orchestrator has been disposed.");
  }
  const dshHome = options.dshHome?.trim() || defaultDshHome();
  const activeSuppliers = options.document.suppliers.filter((s) => s.enabled && s.models.length > 0);
  if (activeSuppliers.length === 0) {
    throw new Error("请至少启用一个包含已选模型的供应商后再导出到 ~/.dsh");
  }

  const exportedModels = activeSuppliers.reduce((sum, s) => sum + s.models.length, 0);
  const credentialRefs = resolveSupplierCredentialRefs(activeSuppliers);
  const rows = buildManagedProviderRows(
    options.document,
    options.secrets,
    (supplier) => supplier.baseURL,
    (supplier, hasSecret) => (hasSecret ? credentialRefs.get(supplier.id) : supplier.apiKeyEnv?.trim() || undefined),
  );
  const rowsSliceText = buildManagedRowsSliceText(rows);
  const defaultAcp = resolveDefaultAcpSelection(options.document)!;
  const activeSupplierIds = new Set(activeSuppliers.map((s) => s.id));

  const now = options.now ?? new Date();
  const backupDir = join(
    dshHome,
    "backups",
    `dsh-orchestrator-export-${formatTimestampForDir(now)}-${String(now.getMilliseconds()).padStart(3, "0")}-${randomUUID().slice(0, 4)}`,
  );
  await mkdir(backupDir, { recursive: true, mode: 0o700 });

  const homePatchPath = join(dshHome, "cordis.patch.yml");
  const acpPatchPath = join(dshHome, "profiles", "acp", "cordis.patch.yml");
  for (const [src, rel] of [
    [homePatchPath, "cordis.patch.yml"],
    [acpPatchPath, join("profiles", "acp", "cordis.patch.yml")],
  ] as const) {
    if ((await readOptionalFile(src)) === null) continue;
    const dst = join(backupDir, rel);
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    await copyFile(src, dst);
    await chmod(dst, 0o600).catch(() => undefined);
    const [srcStat, dstStat] = await Promise.all([stat(src), stat(dst)]);
    if (srcStat.size !== dstStat.size) {
      throw new Error(`备份 ${rel.replace(/\\/g, "/")} 字节校验失败`);
    }
  }

  const credsPath = join(dshHome, ".credentials.yaml");
  const existingCredsRaw = await readOptionalFile(credsPath);
  if (existingCredsRaw !== null) {
    const credsBackup = join(backupDir, ".credentials.yaml");
    await copyFile(credsPath, credsBackup);
    await chmod(credsBackup, 0o600).catch(() => undefined);
    const [srcStat, dstStat] = await Promise.all([stat(credsPath), stat(credsBackup)]);
    if (srcStat.size !== dstStat.size) {
      throw new Error("备份 .credentials.yaml 字节校验失败");
    }
  }

  // All reads are done; refuse to start the write phase once the plugin has been disposed.
  if (options.isDisposed?.()) {
    throw new Error("dsh-orchestrator has been disposed.");
  }

  // B-P2-2: write order is credentials FIRST (DSH_ORCH_* refs land before any patch row can
  // reference them), then the home patch, then the acp repair. Any mid-write exception or dispose
  // restores the already-written files in reverse order from their pre-write snapshots (the same
  // bytes as the verified backups above; null = file absent), so a failed export can never leave
  // patch rows referencing unmerged credential refs (dangling ref) nor a half-merged state.
  const snapshots = new Map<string, string | null>([[credsPath, existingCredsRaw]]);
  const writtenPaths: string[] = [];
  const rollbackWrites = async (): Promise<string[]> => {
    const failures: string[] = [];
    for (const filePath of [...writtenPaths].reverse()) {
      const snapshot = snapshots.get(filePath) ?? null;
      try {
        if (snapshot === null) await rm(filePath, { force: true });
        else await atomicWriteFile(filePath, snapshot, 0o600);
      } catch (err) {
        failures.push(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return failures;
  };

  try {
    // 1) .credentials.yaml — merge active DSH_ORCH_* refs and prune stale ones first.
    let credsDoc: Record<string, unknown> = { version: 1, records: {}, refs: {} };
    if (existingCredsRaw && existingCredsRaw.trim()) {
      const parsedCreds = parseYamlSilently(existingCredsRaw, (issue) => warnSanitizedYaml("credentials", issue)) as unknown;
      if (isPlainRecord(parsedCreds)) {
        credsDoc = { ...parsedCreds };
      }
    }
    const existingRefs = isPlainRecord(credsDoc.refs) ? { ...credsDoc.refs } : {};
    const activeRefNames = new Set<string>();
    for (const supplier of activeSuppliers) {
      const secret = options.secrets[supplier.id]?.trim();
      if (!secret) continue;
      const refName = credentialRefs.get(supplier.id)!;
      activeRefNames.add(refName);
      existingRefs[refName] = secret;
    }
    // 清理不再对应当前活动供应商的陈旧 DSH_ORCH_* refs，严格保留用户自定义 refs
    for (const key of Object.keys(existingRefs)) {
      if (key.startsWith("DSH_ORCH_") && !activeRefNames.has(key)) {
        delete existingRefs[key];
      }
    }
    credsDoc.version = credsDoc.version ?? 1;
    credsDoc.refs = existingRefs;
    if (options.isDisposed?.()) {
      throw new Error("dsh-orchestrator has been disposed.");
    }
    await atomicWriteFile(credsPath, stringifyYaml(credsDoc, { lineWidth: 0 }), 0o600);
    writtenPaths.push(credsPath);

    // 2) home patch — the plugin-owned insert of provider rows referencing the landed refs.
    if (options.isDisposed?.()) {
      throw new Error("dsh-orchestrator has been disposed.");
    }
    {
      const existingRaw = await readOptionalFile(homePatchPath);
      snapshots.set(homePatchPath, existingRaw);
      const { header, entries } = splitTopLevelPatchEntries(existingRaw ?? "");
      const kept = entries.filter((slice) => !isManagedRowSlice(slice.rawText));
      await writePatchSlices(homePatchPath, header, [...kept, { id: null, rawText: rowsSliceText }]);
      writtenPaths.push(homePatchPath);
    }

    // 3) acp patch — repair stale `- id: acp` defaults only when needed.
    if (options.isDisposed?.()) {
      throw new Error("dsh-orchestrator has been disposed.");
    }
    {
      const existingRaw = await readOptionalFile(acpPatchPath);
      snapshots.set(acpPatchPath, existingRaw);
      const { header, entries } = splitTopLevelPatchEntries(existingRaw ?? "");
      const nextSlices = entries.map((slice) => ({ ...slice }));
      const acpIdx = nextSlices.findIndex((slice) => slice.id === "acp");
      if (acpIdx >= 0) {
        const parsedAcp = parseSliceObject(nextSlices[acpIdx]!.rawText);
        const cfg = parsedAcp && isPlainRecord(parsedAcp.config) ? parsedAcp.config : null;
        const currentProvider = typeof cfg?.provider === "string" ? cfg.provider.trim() : "";
        const currentModel = typeof cfg?.model === "string" ? cfg.model.trim() : "";
        if (!currentProvider || !activeSupplierIds.has(currentProvider) || !currentModel) {
          const updatedCfg = {
            ...(cfg ?? {}),
            provider: defaultAcp.provider,
            model: defaultAcp.model,
          };
          nextSlices[acpIdx] = {
            id: "acp",
            rawText: stringifyYaml([{ id: "acp", config: updatedCfg }], { lineWidth: 0 }).trimEnd(),
          };
          await writePatchSlices(acpPatchPath, header, nextSlices);
          writtenPaths.push(acpPatchPath);
        }
      } else {
        nextSlices.push({
          id: "acp",
          rawText: stringifyYaml([{ id: "acp", config: defaultAcp }], { lineWidth: 0 }).trimEnd(),
        });
        await writePatchSlices(acpPatchPath, header, nextSlices);
        writtenPaths.push(acpPatchPath);
      }
    }
  } catch (err) {
    const failures = await rollbackWrites();
    if (failures.length > 0) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}（导出回滚失败: ${failures.join("; ")}）`);
    }
    throw err;
  }

  await rotateExportBackups(join(dshHome, "backups"));

  return {
    backupDir,
    updatedProfiles: ["home", "acp"],
    exportedSuppliers: activeSuppliers.length,
    exportedModels,
  };
}

async function writePatchSlices(
  filePath: string,
  header: string,
  slices: readonly TopLevelYamlSlice[],
): Promise<void> {
  const headerTrimmed = header.trimEnd();
  const body = slices.map((s) => s.rawText.trimEnd()).join("\n");
  const nextContent = headerTrimmed ? `${headerTrimmed}\n${body}\n` : `${body}\n`;
  await atomicWriteFile(filePath, nextContent, 0o600);
}

async function rotateExportBackups(backupsDir: string): Promise<void> {
  try {
    const entries = await readdir(backupsDir, { withFileTypes: true });
    const prefix = "dsh-orchestrator-export-";
    const dirs = entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => entry.name)
      .sort();
    if (dirs.length <= 10) return;
    for (const name of dirs.slice(0, dirs.length - 10)) {
      try {
        await rm(join(backupsDir, name), { recursive: true, force: true });
      } catch (err) {
        // M1（派单 137-A）：备份目录位于用户 home 内，rm/readdir 错误文本内完整路径归一 ~。
        console.warn(`清理陈旧备份目录失败: ${name} ${sanitizeLogText(redactHomePath(err instanceof Error ? err.message : String(err)))}`);
      }
    }
  } catch (err) {
    console.warn(`备份清理轮转失败 ${sanitizeLogText(redactHomePath(err instanceof Error ? err.message : String(err)))}`);
  }
}
