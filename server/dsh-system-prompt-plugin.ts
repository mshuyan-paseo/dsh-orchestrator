import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ensureStaticFileAtomically, isRetryableFsError } from "./atomic-fs.ts";

/**
 * R266: Paseo's ACP runtime hands `input.config.systemPrompt` only to `transformer.sessionOpen`,
 * and `@deepseek-ai/dsh-acp` does not read ACP `_meta`, so the prompt would be silently dropped.
 * Instead of touching the user's DSH config or replacing the whole `system-prompt` config row
 * (dsh-app-boot assigns `target[key] = value` per key rather than shallow-merging), every forwarded
 * prompt is delivered through this generated zero-dependency Cordis plugin. The plugin is loaded by
 * absolute path from the per-session `--patch` overlay and registers one literal section right
 * after `DEPLOYMENT_PERSONA_SUFFIX` with `interpolate: false`, leaving `personaPrefix`,
 * `personaSuffix`, `AGENTS.md` and `CLAUDE.md` untouched. Its default filename is content-addressed
 * (SHA-256 prefix of the generated source), so a plugin upgrade writes a brand-new immutable file
 * instead of renaming over a file that live sessions/scanners may still be reading.
 */
export const PASEO_SYSTEM_PROMPT_PLUGIN_ID = "paseo-system-prompt";
export const PASEO_SYSTEM_PROMPT_SECTION_NAME = "paseo:append-system-prompt";

const PLUGIN_LINES: readonly string[] = [
  `export const name = ${JSON.stringify(PASEO_SYSTEM_PROMPT_PLUGIN_ID)};`,
  'export const inject = ["systemPrompt"];',
  "export function apply(ctx, config) {",
  '  const text = typeof config?.text === "string" ? config.text.trim() : "";',
  "  if (!text) return;",
  '  const baseOrder = ctx.systemPrompt?.getSectionOrder?.("DEPLOYMENT_PERSONA_SUFFIX");',
  "  const order = Number.isFinite(baseOrder) ? baseOrder + 1 : 10201;",
  "  ctx.systemPrompt.section({",
  `    name: ${JSON.stringify(PASEO_SYSTEM_PROMPT_SECTION_NAME)},`,
  "    order,",
  "    text,",
  "    interpolate: false,",
  "  });",
  "}",
];

/**
 * Pure zero-dependency ESM source written on demand into the runtime patch directory.
 * `interpolate: false` keeps `{{...}}` sequences literal in DSH's strict template renderer.
 */
export const DSH_SYSTEM_PROMPT_PLUGIN_SOURCE = `${PLUGIN_LINES.join("\n")}\n`;

const PLUGIN_SOURCE_HASH = createHash("sha256").update(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE).digest("hex").slice(0, 12);

/**
 * R266 R2 F1: immutable content-addressed filename for the generated plugin. Upgrading the plugin
 * source deterministically yields a different filename, so production upgrades never overwrite a
 * `.mjs` that older sessions or live scanners are still reading.
 */
export const PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME = `paseo-system-prompt-plugin-${PLUGIN_SOURCE_HASH}.mjs`;

const fallbackPathByTarget = new Map<string, string>();
const inFlightEnsure = new Map<string, Promise<string>>();

function canonicalSystemPromptTarget(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function ensureSystemPromptPluginFileOnce(filePath: string, canonicalTarget: string): Promise<string> {
  const cachedFallback = fallbackPathByTarget.get(canonicalTarget);
  if (cachedFallback) {
    // Fast read-only cache path: when the canonical original is healthy again, leave the fallback;
    // while the original is still readable damaged content and the cached fallback is exact, reuse
    // it immediately instead of waiting through another full in-place retry cycle.
    const originalNow = await readTextOrNull(filePath);
    if (originalNow === DSH_SYSTEM_PROMPT_PLUGIN_SOURCE) {
      fallbackPathByTarget.delete(canonicalTarget);
      return filePath;
    }
    if (originalNow !== null && (await readTextOrNull(cachedFallback)) === DSH_SYSTEM_PROMPT_PLUGIN_SOURCE) {
      return cachedFallback;
    }
    fallbackPathByTarget.delete(canonicalTarget);
  }

  try {
    await ensureStaticFileAtomically(filePath, DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, { mode: 0o600, dirMode: 0o700 });
    fallbackPathByTarget.delete(canonicalTarget);
    return filePath;
  } catch (err) {
    // R3 F1: Windows NTFS cannot rename over an inode held by a continuous reader. Fall back to a
    // brand-new immutable sibling ONLY when the error is a retryable lock AND the canonical target
    // is proven to be readable existing damaged/stale content. All real path/directory/permission
    // failures (missing/unreadable original, EEXIST/ENOTDIR parents, ...) rethrow the original error.
    if (!isRetryableFsError(err)) throw err;
    let originalContent: string;
    try {
      originalContent = await readFile(filePath, "utf8");
    } catch {
      throw err;
    }
    if (originalContent === DSH_SYSTEM_PROMPT_PLUGIN_SOURCE) throw err;

    const existingFallback = fallbackPathByTarget.get(canonicalTarget);
    if (existingFallback && (await readTextOrNull(existingFallback)) === DSH_SYSTEM_PROMPT_PLUGIN_SOURCE) {
      return existingFallback;
    }

    const fallbackPath = join(
      dirname(filePath),
      `${basename(filePath, ".mjs")}-fallback-${process.pid}-${randomUUID().slice(0, 8)}.mjs`,
    );
    await ensureStaticFileAtomically(fallbackPath, DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, { mode: 0o600, dirMode: 0o700 });
    fallbackPathByTarget.set(canonicalTarget, fallbackPath);
    return fallbackPath;
  }
}

/**
 * Ensures the generated system-prompt plugin is usable and returns the actual path to reference.
 * Normal cold start / unchanged content / transient locks / content-addressed upgrades in-Place
 * return `filePath`. Only a retryable lock over readable existing damaged content falls back to ONE
 * shared immutable sibling (`<name>-fallback-<pid>-<uuid>.mjs`) in the same directory. Concurrent
 * callers for one canonical target share the same in-flight Promise (success or failure, failures
 * are never cached) so at most one fallback file is produced. If the canonical original is restored
 * to exact expected source, a later call clears the fallback cache and returns `filePath` again.
 */
export function ensureSystemPromptPluginFile(filePath: string): Promise<string> {
  const canonicalTarget = canonicalSystemPromptTarget(filePath);
  const existing = inFlightEnsure.get(canonicalTarget);
  if (existing) return existing;

  let execution!: Promise<string>;
  execution = (async () => {
    try {
      return await ensureSystemPromptPluginFileOnce(filePath, canonicalTarget);
    } finally {
      if (inFlightEnsure.get(canonicalTarget) === execution) inFlightEnsure.delete(canonicalTarget);
    }
  })();
  inFlightEnsure.set(canonicalTarget, execution);
  return execution;
}

/** Only a non-blank string is a forwardable Paseo system prompt; everything else is ignored. */
export function normalizeForwardedSystemPrompt(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface SystemPromptPatchRow {
  id: typeof PASEO_SYSTEM_PROMPT_PLUGIN_ID;
  name: string;
  config: { text: string };
}

/** Builds the `--patch` insert row that loads the generated plugin and passes the prompt as config. */
export function buildSystemPromptPatchRow(pluginFilePath: string, systemPrompt: string): SystemPromptPatchRow {
  return {
    id: PASEO_SYSTEM_PROMPT_PLUGIN_ID,
    name: pluginFilePath,
    config: { text: systemPrompt },
  };
}
