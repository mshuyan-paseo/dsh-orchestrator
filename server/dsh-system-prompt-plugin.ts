import { createHash } from "node:crypto";
import { ensureStaticFileAtomically } from "./atomic-fs.ts";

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

/**
 * Ensures the generated system-prompt plugin exists with the exact current source, reusing an
 * unchanged file (no rewrite), atomically replacing drift with restricted `0o600` / `0o700`
 * permissions, and converging concurrent session opens through the shared static-file single-flight
 * helper (plus its bounded jittered outer retry). Returns the plugin path for patch-row assembly.
 */
export async function ensureSystemPromptPluginFile(filePath: string): Promise<string> {
  await ensureStaticFileAtomically(filePath, DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, { mode: 0o600, dirMode: 0o700 });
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
