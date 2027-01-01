import { readFile } from "node:fs/promises";
import { atomicWriteFileWithRetry } from "./atomic-fs.ts";

/**
 * R266: Paseo's ACP runtime hands `input.config.systemPrompt` only to `transformer.sessionOpen`,
 * and `@deepseek-ai/dsh-acp` does not read ACP `_meta`, so the prompt would be silently dropped.
 * Instead of touching the user's DSH config or replacing the whole `system-prompt` config row
 * (dsh-app-boot assigns `target[key] = value` per key rather than shallow-merging), every forwarded
 * prompt is delivered through this generated zero-dependency Cordis plugin. The plugin is loaded by
 * absolute path from the per-session `--patch` overlay and registers one literal section right
 * after `DEPLOYMENT_PERSONA_SUFFIX` with `interpolate: false`, leaving `personaPrefix`,
 * `personaSuffix`, `AGENTS.md` and `CLAUDE.md` untouched.
 */
export const PASEO_SYSTEM_PROMPT_PLUGIN_ID = "paseo-system-prompt";
export const PASEO_SYSTEM_PROMPT_SECTION_NAME = "paseo:append-system-prompt";
export const PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME = "paseo-system-prompt-plugin.mjs";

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

/**
 * Ensures the generated system-prompt plugin exists with the exact current source, reusing an
 * unchanged file (no rewrite) and atomically replacing drift with restricted `0o600` / `0o700`
 * permissions aligned with `ensureLauncherFile`. Returns the plugin path for patch-row assembly.
 */
export async function ensureSystemPromptPluginFile(filePath: string): Promise<string> {
  try {
    const existing = await readFile(filePath, "utf8");
    if (existing === DSH_SYSTEM_PROMPT_PLUGIN_SOURCE) return filePath;
  } catch {
    // Missing or unreadable file will be written below.
  }
  await atomicWriteFileWithRetry(filePath, DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, { mode: 0o600, dirMode: 0o700 });
  return filePath;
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
