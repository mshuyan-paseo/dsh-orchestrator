import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildManagedSessionPatchOverlay,
  buildSessionPatchOverlay,
  buildSystemPromptOnlyPatchOverlay,
  cleanupStalePatchFiles,
  resolveSessionPatchFilePath,
} from "../server/dsh-patch.ts";
import {
  DSH_SYSTEM_PROMPT_PLUGIN_SOURCE,
  PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME,
  PASEO_SYSTEM_PROMPT_PLUGIN_ID,
  PASEO_SYSTEM_PROMPT_SECTION_NAME,
  buildSystemPromptPatchRow,
  ensureSystemPromptPluginFile,
  normalizeForwardedSystemPrompt,
} from "../server/dsh-system-prompt-plugin.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { patchRouteProfile } from "./helpers.ts";

const isPosix = process.platform !== "win32";

function managedDocument() {
  const qwenDefaults = inferModelDefaults("qwen4-max");
  return {
    version: 1 as const,
    routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
    suppliers: [
      {
        id: "managed-supplier",
        displayName: "Managed Supplier",
        enabled: true,
        api: "openai-completions" as const,
        baseURL: "https://managed.example.com/v1",
        compatPreset: "qwen_compat" as const,
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [
          {
            id: "qwen4-max",
            name: "qwen4-max",
            contextWindow: qwenDefaults.contextWindow,
            maxTokens: qwenDefaults.maxTokens,
            input: qwenDefaults.input,
            reasoningEfforts: qwenDefaults.reasoningEfforts,
          },
        ],
      },
    ],
  };
}

test("R266 plugin source: constants are exact, source is zero-import ESM, and normalize/row helpers are strict", () => {
  assert.equal(PASEO_SYSTEM_PROMPT_PLUGIN_ID, "paseo-system-prompt");
  assert.equal(PASEO_SYSTEM_PROMPT_SECTION_NAME, "paseo:append-system-prompt");
  assert.equal(PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME, "paseo-system-prompt-plugin.mjs");
  assert.equal(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE.startsWith('export const name = "paseo-system-prompt";\n'), true);
  assert.match(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, /export const inject = \["systemPrompt"\];/);
  assert.match(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, /interpolate: false/);
  assert.equal(/^\s*import\s/m.test(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE), false, "generated plugin has no external imports");
  assert.equal(/\brequire\s*\(/.test(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE), false, "generated plugin is pure ESM");

  assert.equal(normalizeForwardedSystemPrompt(" 规则 {{model}} \n"), "规则 {{model}}");
  assert.equal(normalizeForwardedSystemPrompt("   \n\t "), undefined);
  assert.equal(normalizeForwardedSystemPrompt(""), undefined);
  for (const raw of [undefined, null, 0, 42, true, {}, [], ["x"], { text: "x" }]) {
    assert.equal(normalizeForwardedSystemPrompt(raw), undefined);
  }

  const row = buildSystemPromptPatchRow("/tmp/patches/paseo-system-prompt-plugin.mjs", "  字面 {{model}} 和 {{broken  ");
  assert.deepEqual(row, {
    id: "paseo-system-prompt",
    name: "/tmp/patches/paseo-system-prompt-plugin.mjs",
    config: { text: "  字面 {{model}} 和 {{broken  " },
  });
});

test("R266 ensureSystemPromptPluginFile writes once atomically, reuses unchanged content, rewrites drift, and returns the path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-plugin-file-"));
  try {
    const nestedDir = join(dir, "nested", "patches");
    const pluginPath = join(nestedDir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    const returned = await ensureSystemPromptPluginFile(pluginPath);
    assert.equal(returned, pluginPath);
    assert.equal(await readFile(pluginPath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);
    assert.deepEqual(await readdir(nestedDir), [PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME]);
    if (isPosix) {
      assert.equal((await stat(pluginPath)).mode & 0o777, 0o600);
      assert.equal((await stat(nestedDir)).mode & 0o777, 0o700);
    }

    // Unchanged content is reused: an old mtime survives a second ensure call.
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(pluginPath, oldTime, oldTime);
    assert.equal(await ensureSystemPromptPluginFile(pluginPath), pluginPath);
    const preserved = await stat(pluginPath);
    assert.ok(preserved.mtimeMs < Date.now() - 1_800_000, "unchanged plugin content must not be rewritten");
    assert.equal(await readFile(pluginPath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);

    // Drifted content is replaced atomically (no temp residue).
    await writeFile(pluginPath, "// drifted plugin\n", "utf8");
    assert.equal(await ensureSystemPromptPluginFile(pluginPath), pluginPath);
    assert.equal(await readFile(pluginPath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);
    const afterRewrite = await stat(pluginPath);
    assert.ok(afterRewrite.mtimeMs > oldTime.getTime());
    assert.deepEqual(await readdir(nestedDir), [PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 generated .mjs imports dynamically and registers the literal passthrough section at order 10201", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-plugin-import-"));
  try {
    const pluginPath = join(dir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    await ensureSystemPromptPluginFile(pluginPath);
    const imported = (await import(`${pathToFileURL(pluginPath).href}?r266=${Date.now()}`)) as {
      name: string;
      inject: string[];
      apply: (ctx: unknown, config: unknown) => void;
    };
    assert.equal(imported.name, "paseo-system-prompt");
    assert.deepEqual(imported.inject, ["systemPrompt"]);
    assert.equal(typeof imported.apply, "function");

    interface CapturedSection {
      name: string;
      order: number;
      text: string;
      interpolate?: boolean;
    }
    const literal = "  Paseo 规则：中文标题 {{model}} 与畸形 {{broken 保持字面原文，含 {{unknown}}  \n";
    const captured: CapturedSection[] = [];
    const requestedOrders: string[] = [];
    const makeCtx = (getSectionOrder?: (name: string) => unknown) => ({
      systemPrompt: {
        ...(getSectionOrder ? { getSectionOrder } : {}),
        section: (section: CapturedSection) => {
          captured.push(section);
          return () => undefined;
        },
      },
    });

    imported.apply(
      makeCtx((name) => {
        requestedOrders.push(name);
        return 10200;
      }),
      { text: literal },
    );
    assert.deepEqual(requestedOrders, ["DEPLOYMENT_PERSONA_SUFFIX"]);
    assert.deepEqual(captured, [
      {
        name: "paseo:append-system-prompt",
        order: 10201,
        text: literal.trim(),
        interpolate: false,
      },
    ]);
    assert.ok(captured[0]!.text.includes("{{model}}"));
    assert.ok(captured[0]!.text.includes("{{broken"));

    captured.length = 0;
    imported.apply(makeCtx(() => 555), { text: literal });
    assert.equal(captured[0]?.order, 556, "finite base order + 1 is honored");
    assert.equal(captured[0]?.interpolate, false);

    captured.length = 0;
    imported.apply(makeCtx(), { text: literal });
    assert.equal(captured[0]?.order, 10201, "missing getSectionOrder falls back to 10201");

    captured.length = 0;
    imported.apply(makeCtx(() => Number.NaN), { text: literal });
    assert.equal(captured[0]?.order, 10201, "non-finite base order falls back to 10201");

    for (const config of [undefined, null, {}, { text: "" }, { text: "   \n\t" }, { text: 42 }, { text: ["x"] }]) {
      captured.length = 0;
      imported.apply(makeCtx(() => 10200), config);
      assert.equal(captured.length, 0, `blank or malformed config must not register a section: ${JSON.stringify(config)}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 buildManagedSessionPatchOverlay appends the prompt row without replacing provider/acp rows; blank prompts add nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-managed-patch-"));
  try {
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    const prompt = "需求规则：中文标题 {{model}} 与畸形 {{broken 保持字面原文";
    const document = managedDocument();
    const build = (routeToken: string, extra: { systemPrompt?: string; systemPromptPluginPath?: string }) =>
      buildManagedSessionPatchOverlay({
        routeToken,
        proxyBaseUrl: "http://127.0.0.1:49999",
        document,
        secrets: {},
        patchDir,
        ...extra,
      });

    const compareToken = "managed-compare";
    const baseline = await build(compareToken, {});
    assert.ok(baseline.patchFilePath);
    const baselineRaw = await readFile(baseline.patchFilePath!, "utf8");
    assert.equal(baselineRaw.includes("paseo-system-prompt"), false);

    const blank = await build(compareToken, { systemPrompt: "   \n\t ", systemPromptPluginPath: pluginPath });
    assert.ok(blank.patchFilePath);
    assert.equal(await readFile(blank.patchFilePath!, "utf8"), baselineRaw, "blank prompt output is byte-identical to the old overlay");

    const noPluginPath = await build(compareToken, { systemPrompt: prompt });
    assert.ok(noPluginPath.patchFilePath);
    assert.equal(await readFile(noPluginPath.patchFilePath!, "utf8"), baselineRaw);

    const res = await build("managed-with-prompt", {
      systemPrompt: `  ${prompt}  \n`,
      systemPromptPluginPath: pluginPath,
    });
    assert.ok(res.patchFilePath);
    assert.equal(res.routes.has("managed-supplier"), true);
    const raw = await readFile(res.patchFilePath!, "utf8");
    const written = JSON.parse(raw) as Array<Record<string, unknown>>;
    assert.equal(written.length, 2);
    assert.deepEqual(written[1], {
      id: "acp",
      config: { provider: "managed-supplier", model: "qwen4-max" },
    });
    const rows = (written[0] as { insert: Array<Record<string, unknown>> }).insert;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.id, "dsh-orch-provider-managed-supplier");
    assert.equal(rows[0]?.name, "@deepseek-ai/dsh-llm-pi-ai/provider");
    assert.deepEqual(rows[1], {
      id: "paseo-system-prompt",
      name: pluginPath,
      config: { text: prompt },
    });
    const provider = patchRouteProfile(written, "managed-supplier")!;
    assert.equal(provider.baseURL, "http://127.0.0.1:49999/s/managed-with-prompt/managed-supplier");
    assert.equal(provider.apiKeyEnv, "DSH_ORCH_PROXY_KEY");
    assert.ok(raw.includes("{{model}}"));
    assert.ok(raw.includes("{{broken"));
    if (isPosix) {
      assert.equal((await stat(res.patchFilePath!)).mode & 0o777, 0o600);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 buildSessionPatchOverlay appends to proxied routes, writes prompt-only patches when no routes remain, and stays null without a prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-session-patch-"));
  try {
    const dshHome = join(dir, ".dsh");
    const acpDir = join(dshHome, "profiles", "acp");
    const patchDir = join(dir, "runtime-patches");
    const pluginPath = join(patchDir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    const prompt = "会话附加规则：中文标题 {{model}} 与畸形 {{broken 原文";
    await mkdir(acpDir, { recursive: true });
    await writeFile(
      join(acpDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      supplier-a:",
        "        api: openai-completions",
        "        baseURL: https://example.invalid/v1",
        "        models:",
        "          - id: deepseek-v4.1-flash-1017",
        "            name: deepseek-v4.1-flash-1017",
        "      looping:",
        "        api: openai-completions",
        "        baseURL: http://127.0.0.1:49999/already-proxied",
        "",
      ].join("\n"),
      "utf8",
    );

    const routed = await buildSessionPatchOverlay({
      routeToken: "route-r266-routed",
      proxyBaseUrl: "http://127.0.0.1:49999",
      dshHome,
      patchDir,
      systemPrompt: `  ${prompt}  `,
      systemPromptPluginPath: pluginPath,
    });
    assert.ok(routed.patchFilePath);
    assert.equal(routed.routes.has("supplier-a"), true);
    assert.equal(routed.routes.has("looping"), false);
    const routedRaw = await readFile(routed.patchFilePath!, "utf8");
    const routedWritten = JSON.parse(routedRaw) as Array<Record<string, unknown>>;
    assert.equal(routedWritten.length, 2);
    const proxiedRows = (routedWritten[0] as { insert: Array<{ id: string; name: string; config: Record<string, unknown> }> }).insert;
    assert.equal(proxiedRows.length, 1);
    assert.equal(proxiedRows[0]?.id, "dsh-orch-proxy-supplier-a");
    assert.equal(proxiedRows[0]?.config.baseURL, "http://127.0.0.1:49999/s/route-r266-routed/supplier-a");
    assert.deepEqual(routedWritten[1], {
      insert: [{ id: "paseo-system-prompt", name: pluginPath, config: { text: prompt } }],
    });
    assert.ok(routedRaw.includes("{{model}}"));
    assert.ok(routedRaw.includes("{{broken"));
    if (isPosix) assert.equal((await stat(routed.patchFilePath!)).mode & 0o777, 0o600);

    // No user providers at all (early no_llm_pi_ai_providers path) still yields a prompt-only patch.
    const emptyHome = join(dir, "empty-dsh-home");
    const emptyRouted = await buildSessionPatchOverlay({
      routeToken: "route-r266-empty",
      proxyBaseUrl: "http://127.0.0.1:49999",
      dshHome: emptyHome,
      patchDir,
      systemPrompt: prompt,
      systemPromptPluginPath: pluginPath,
    });
    assert.ok(emptyRouted.patchFilePath);
    assert.equal(emptyRouted.routes.size, 0);
    assert.deepEqual(JSON.parse(await readFile(emptyRouted.patchFilePath!, "utf8")), [
      { insert: [{ id: "paseo-system-prompt", name: pluginPath, config: { text: prompt } }] },
    ]);

    // A provider already pointing at the proxy is skipped; routes stays empty and the prompt survives.
    const loopingHome = join(dir, "looping-dsh-home");
    await mkdir(join(loopingHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(loopingHome, "profiles", "acp", "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      looping:\n        api: openai-completions\n        baseURL: http://127.0.0.1:49999/already\n",
      "utf8",
    );
    const loopRouted = await buildSessionPatchOverlay({
      routeToken: "route-r266-loop",
      proxyBaseUrl: "http://127.0.0.1:49999",
      dshHome: loopingHome,
      patchDir,
      systemPrompt: prompt,
      systemPromptPluginPath: pluginPath,
    });
    assert.ok(loopRouted.patchFilePath);
    assert.equal(loopRouted.routes.size, 0);
    assert.deepEqual(JSON.parse(await readFile(loopRouted.patchFilePath!, "utf8")), [
      { insert: [{ id: "paseo-system-prompt", name: pluginPath, config: { text: prompt } }] },
    ]);

    // No prompt (absent, whitespace, or missing plugin path) preserves the old null result.
    for (const [token, extra] of [
      ["route-r266-none", {}],
      ["route-r266-blank", { systemPrompt: "  \n\t ", systemPromptPluginPath: pluginPath }],
      ["route-r266-no-plugin-path", { systemPrompt: prompt }],
      ["route-r266-blank-path", { systemPrompt: prompt, systemPromptPluginPath: "   " }],
    ] as const) {
      const res = await buildSessionPatchOverlay({
        routeToken: token,
        proxyBaseUrl: "http://127.0.0.1:49999",
        dshHome: emptyHome,
        patchDir,
        ...extra,
      });
      assert.equal(res.patchFilePath, null, token);
      assert.equal(res.routes.size, 0, token);
      assert.equal(existsSync(resolveSessionPatchFilePath(patchDir, token)), false, token);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 buildSystemPromptOnlyPatchOverlay writes a 0600 single-entry patch and returns null for blank input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-prompt-only-"));
  try {
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    const prompt = "直连降级规则：{{model}} 与 {{broken 原文";
    const filePath = await buildSystemPromptOnlyPatchOverlay({
      routeToken: "direct-r266",
      patchDir,
      systemPrompt: `  ${prompt} \n`,
      systemPromptPluginPath: pluginPath,
    });
    assert.equal(filePath, resolveSessionPatchFilePath(patchDir, "direct-r266"));
    assert.ok(filePath);
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), [
      { insert: [{ id: "paseo-system-prompt", name: pluginPath, config: { text: prompt } }] },
    ]);
    assert.equal(await readFile(filePath, "utf8"), JSON.stringify([{ insert: [{ id: "paseo-system-prompt", name: pluginPath, config: { text: prompt } }] }], null, 2));
    if (isPosix) {
      assert.equal((await stat(filePath)).mode & 0o777, 0o600);
      assert.equal((await stat(patchDir)).mode & 0o777, 0o700);
    }

    const blankDir = join(dir, "blank-patches");
    for (const [token, extra] of [
      ["blank-absent", {}],
      ["blank-empty", { systemPrompt: "", systemPromptPluginPath: pluginPath }],
      ["blank-whitespace", { systemPrompt: " \n\t ", systemPromptPluginPath: pluginPath }],
      ["blank-non-string", { systemPrompt: 42, systemPromptPluginPath: pluginPath }],
      ["blank-no-path", { systemPrompt: prompt }],
      ["blank-empty-path", { systemPrompt: prompt, systemPromptPluginPath: "   " }],
    ] as const) {
      const result = await buildSystemPromptOnlyPatchOverlay({
        routeToken: token,
        patchDir: blankDir,
        ...extra,
      } as never);
      assert.equal(result, null, token);
    }
    assert.equal(existsSync(blankDir), false, "blank input must not create the patch directory or any file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 cleanupStalePatchFiles sweeps stale .yml overlays and never deletes the generated .mjs plugin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-cleanup-"));
  try {
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    await ensureSystemPromptPluginFile(pluginPath);
    const stalePatch = resolveSessionPatchFilePath(patchDir, "stale-r266");
    await writeFile(stalePatch, "[]", "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(stalePatch, oldTime, oldTime);
    await utimes(pluginPath, oldTime, oldTime);

    await cleanupStalePatchFiles(patchDir, { maxMtimeMs: Date.now() - 5_000 });
    await assert.rejects(() => readFile(stalePatch, "utf8"));
    assert.equal(await readFile(pluginPath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);
    assert.deepEqual(await readdir(patchDir), [PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
