import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

type EnsureStaticFileFn = (
  filePath: string,
  content: string,
  options?: Record<string, unknown>,
) => Promise<void>;

/** Loaded dynamically so the pre-F1 baseline still runs the other R266 tests and fails these directly. */
async function loadEnsureStaticFileAtomically(): Promise<EnsureStaticFileFn> {
  const atomic = (await import("../server/atomic-fs.ts")) as unknown as {
    ensureStaticFileAtomically?: EnsureStaticFileFn;
  };
  assert.equal(
    typeof atomic.ensureStaticFileAtomically,
    "function",
    "server/atomic-fs.ts must export ensureStaticFileAtomically",
  );
  return atomic.ensureStaticFileAtomically!;
}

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
  assert.match(PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME, /^paseo-system-prompt-plugin-[0-9a-f]{12}\.mjs$/);
  const expectedPluginHash = createHash("sha256").update(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE).digest("hex").slice(0, 12);
  assert.equal(
    PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME,
    `paseo-system-prompt-plugin-${expectedPluginHash}.mjs`,
    "default plugin filename embeds the exact first 12 hex chars of the generated source SHA-256",
  );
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

  const row = buildSystemPromptPatchRow(
    `/tmp/patches/${PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME}`,
    "  字面 {{model}} 和 {{broken  ",
  );
  assert.deepEqual(row, {
    id: "paseo-system-prompt",
    name: `/tmp/patches/${PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME}`,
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

test(
  "R266 F1 cold-start materialization: 24 concurrent writers x 20 rounds with concurrent readers all resolve with exact source and no temp residue",
  { timeout: 180_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r266-f1-cold-"));
    try {
      const pluginPath = join(dir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
      for (let round = 0; round < 20; round += 1) {
        await rm(pluginPath, { force: true });
        let reading = true;
        const readerFailures: unknown[] = [];
        const readers = Array.from({ length: 4 }, async (_, readerIndex) => {
          while (reading) {
            try {
              const text = await readFile(pluginPath, "utf8");
              if (text !== DSH_SYSTEM_PROMPT_PLUGIN_SOURCE && text.length > 0) {
                readerFailures.push(new Error(`reader observed unexpected content of length ${text.length}`));
              }
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              if (code !== "ENOENT" && code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
                readerFailures.push(error);
              }
            }
            // Concurrent reader pressure with short pauses (a zero-delay spin would monopolize
            // delete-sharing handles and is not representative of live Paseo readers).
            await new Promise((resolve) => setTimeout(resolve, 15 + readerIndex * 5));
          }
        });
        let settled: PromiseSettledResult<string>[];
        try {
          settled = await Promise.allSettled(
            Array.from({ length: 24 }, () => ensureSystemPromptPluginFile(pluginPath)),
          );
        } finally {
          reading = false;
          await Promise.all(readers);
        }
        const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        assert.equal(
          rejected.length,
          0,
          `round ${round}: ${rejected.length}/24 writers rejected (${rejected
            .slice(0, 4)
            .map((result) => String((result.reason as NodeJS.ErrnoException | undefined)?.code ?? result.reason))
            .join(", ")})`,
        );
        assert.equal(readerFailures.length, 0, `round ${round}: reader failures: ${readerFailures.slice(0, 2).join(" | ")}`);
        assert.equal(await readFile(pluginPath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);
        const residue = (await readdir(dir)).filter((name) => name.includes(".tmp-"));
        assert.deepEqual(residue, [], `round ${round}: temporary files leaked: ${residue.join(", ")}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R266 F1 drift rewrite: 16 concurrent writers x 15 rounds with concurrent readers all converge on one effective latest-source path without temp residue",
  { timeout: 180_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r266-f1-drift-"));
    try {
      const pluginPath = join(dir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
      const fallbackPattern = new RegExp(
        `^paseo-system-prompt-plugin-[0-9a-f]{12}-fallback-${process.pid}-[0-9a-f]{8}\\.mjs$`,
      );
      const importPlugin = async (effectivePath: string, query: string) =>
        (await import(`${pathToFileURL(effectivePath).href}?${query}`)) as {
          name: string;
          inject: string[];
          apply: (ctx: unknown, config: unknown) => void;
        };
      for (let round = 0; round < 15; round += 1) {
        await writeFile(pluginPath, `// drifted plugin round ${round} ${"x".repeat(64)}\n`, "utf8");
        let reading = true;
        const readers = Array.from({ length: 4 }, async (_, readerIndex) => {
          while (reading) {
            try {
              await readFile(pluginPath, "utf8");
            } catch {
              // A transient lock/open race is expected reader pressure; writers are the subject here.
            }
            await new Promise((resolve) => setTimeout(resolve, 15 + readerIndex * 5));
          }
        });
        let settled: PromiseSettledResult<string>[];
        try {
          settled = await Promise.allSettled(
            Array.from({ length: 16 }, () => ensureSystemPromptPluginFile(pluginPath)),
          );
        } finally {
          reading = false;
          await Promise.all(readers);
        }
        const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        assert.equal(
          rejected.length,
          0,
          `round ${round}: ${rejected.length}/16 writers rejected (${rejected
            .slice(0, 4)
            .map((result) => String((result.reason as NodeJS.ErrnoException | undefined)?.code ?? result.reason))
            .join(", ")})`,
        );
        const effectivePaths = settled.map((result) => (result as PromiseFulfilledResult<string>).value);
        const effectivePath = effectivePaths[0]!;
        assert.equal(
          new Set(effectivePaths).size,
          1,
          `round ${round}: all 16 concurrent callers must resolve to one effective path`,
        );
        if (effectivePath !== pluginPath) {
          assert.equal(dirname(effectivePath), dirname(pluginPath), `round ${round}: fallback must be a same-directory sibling`);
          assert.match(basename(effectivePath), fallbackPattern);
        }
        assert.equal(
          await readFile(effectivePath, "utf8"),
          DSH_SYSTEM_PROMPT_PLUGIN_SOURCE,
          `round ${round}: effective path must contain the exact latest source`,
        );
        const imported = await importPlugin(effectivePath, `drift=${round}`);
        assert.equal(imported.name, PASEO_SYSTEM_PROMPT_PLUGIN_ID);
        assert.deepEqual(imported.inject, ["systemPrompt"]);
        assert.equal(typeof imported.apply, "function");
        const capturedSections: Array<Record<string, unknown>> = [];
        imported.apply(
          {
            systemPrompt: {
              getSectionOrder: () => 10200,
              section: (section: Record<string, unknown>) => {
                capturedSections.push(section);
                return () => undefined;
              },
            },
          },
          { text: `R266 drift ${round}: {{model}} {{broken 中文` },
        );
        assert.equal(capturedSections.length, 1);
        assert.equal(capturedSections[0]?.name, PASEO_SYSTEM_PROMPT_SECTION_NAME);
        assert.equal(capturedSections[0]?.interpolate, false);
        const entries = await readdir(dir);
        const fallbackFiles = entries.filter((name) => name.includes("-fallback-"));
        assert.ok(
          fallbackFiles.length <= 1,
          `round ${round}: at most one shared fallback file may exist, got ${fallbackFiles.join(", ")}`,
        );
        const residue = entries.filter((name) => name.includes(".tmp-"));
        assert.deepEqual(residue, [], `round ${round}: temporary files leaked: ${residue.join(", ")}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R266 R3 F1 tight 0ms readers pin a damaged canonical plugin: 16 concurrent calls share one immutable fallback, reuse it fast, and return to canonical once restored",
  { timeout: 60_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r266-r3-fallback-"));
    const pluginPath = join(dir, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    const damaged = `// corrupted canonical plugin ${"x".repeat(64)}\n`;
    await writeFile(pluginPath, damaged, "utf8");
    // On Windows NTFS an open read handle pins the old inode; pair one held handle with the 0ms
    // reader loops so the fallback branch is deterministically exercised on this platform.
    const pinnedReadHandle = process.platform === "win32" ? await open(pluginPath, "r") : null;
    let reading = true;
    const readerFailures: unknown[] = [];
    const readers = Array.from({ length: 4 }, async () => {
      while (reading) {
        try {
          await readFile(pluginPath, "utf8");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
            readerFailures.push(error);
          }
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    });
    try {
      // Let the zero-delay readers acquire the damaged canonical inode before writers start.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const startedAt = Date.now();
      const settled = await Promise.allSettled(
        Array.from({ length: 16 }, () => ensureSystemPromptPluginFile(pluginPath)),
      );
      const elapsedMs = Date.now() - startedAt;
      const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      assert.equal(
        rejected.length,
        0,
        `0/16 callers may reject under pinned inode: ${rejected
          .slice(0, 4)
          .map((result) => String((result.reason as NodeJS.ErrnoException | undefined)?.code ?? result.reason))
          .join(", ")}`,
      );
      const paths = settled.map((result) => (result as PromiseFulfilledResult<string>).value);
      const effectivePath = paths[0]!;
      assert.equal(new Set(paths).size, 1, "all 16 concurrent callers must share one effective path");
      assert.equal(await readFile(effectivePath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);
      if (process.platform !== "win32") {
        // POSIX rename replaces open inodes, so the physical pin only exists on Windows NTFS.
        assert.equal(effectivePath, pluginPath);
        return;
      }
      assert.notEqual(effectivePath, pluginPath, "pinned NTFS inode must force the immutable fallback sibling");
      assert.equal(dirname(effectivePath), dirname(pluginPath));
      assert.match(
        basename(effectivePath),
        new RegExp(`^paseo-system-prompt-plugin-[0-9a-f]{12}-fallback-${process.pid}-[0-9a-f]{8}\\.mjs$`),
      );
      assert.equal(await readFile(pluginPath, "utf8"), damaged, "locked canonical file stays untouched");

      // The immutable fallback is a real executable zero-dependency ESM plugin.
      const imported = (await import(`${pathToFileURL(effectivePath).href}?r3=${elapsedMs}`)) as {
        name: string;
        inject: string[];
        apply: (ctx: unknown, config: unknown) => void;
      };
      assert.equal(imported.name, PASEO_SYSTEM_PROMPT_PLUGIN_ID);
      assert.deepEqual(imported.inject, ["systemPrompt"]);
      const capturedSections: Array<Record<string, unknown>> = [];
      imported.apply(
        {
          systemPrompt: {
            getSectionOrder: () => 10200,
            section: (section: Record<string, unknown>) => {
              capturedSections.push(section);
              return () => undefined;
            },
          },
        },
        { text: "R266 R3 旁路规则 {{model}} {{broken 中文" },
      );
      assert.equal(capturedSections.length, 1);
      assert.equal(capturedSections[0]?.name, PASEO_SYSTEM_PROMPT_SECTION_NAME);
      assert.equal(capturedSections[0]?.order, 10201);
      assert.equal(capturedSections[0]?.interpolate, false);
      assert.equal(capturedSections[0]?.text, "R266 R3 旁路规则 {{model}} {{broken 中文");

      const entriesAfterFirst = await readdir(dir);
      const fallbackFilesAfterFirst = entriesAfterFirst.filter((name) => name.includes("-fallback-"));
      assert.equal(fallbackFilesAfterFirst.length, 1, "16 concurrent callers must produce exactly one fallback file");
      assert.deepEqual(entriesAfterFirst.filter((name) => name.includes(".tmp-")), []);

      // A second call while the canonical inode is still pinned reuses the cached fallback quickly.
      const secondStartedAt = Date.now();
      const secondPath = await ensureSystemPromptPluginFile(pluginPath);
      const secondElapsedMs = Date.now() - secondStartedAt;
      assert.equal(secondPath, effectivePath, "cached fallback must be reused without writing another sibling");
      assert.equal(
        (await readdir(dir)).filter((name) => name.includes("-fallback-")).length,
        1,
        "fallback reuse must not proliferate files",
      );
      assert.ok(
        secondElapsedMs < 1000,
        `cached fallback reuse must skip the full in-place retry cycle, took ${secondElapsedMs}ms`,
      );
      assert.equal(readerFailures.length, 0, `reader loop failures: ${readerFailures.slice(0, 2).join(" | ")}`);

      // Once readers stop and the canonical original is healthy again, the next call returns canonical.
      reading = false;
      await Promise.all(readers);
      await writeFile(pluginPath, DSH_SYSTEM_PROMPT_PLUGIN_SOURCE, "utf8");
      const restoredPath = await ensureSystemPromptPluginFile(pluginPath);
      assert.equal(restoredPath, pluginPath, "healthy canonical original must win and clear the fallback cache");
      assert.equal(await ensureSystemPromptPluginFile(pluginPath), pluginPath);
      assert.equal(await readFile(pluginPath, "utf8"), DSH_SYSTEM_PROMPT_PLUGIN_SOURCE);
    } finally {
      reading = false;
      await Promise.all(readers).catch(() => undefined);
      if (pinnedReadHandle) await pinnedReadHandle.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("R266 R3 F1 true path failures never create a fallback sibling: missing/unreadable EPERM target and parent-is-file EEXIST reject original errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-r3-no-fallback-"));
  try {
    // Retryable EPERM from an existing *directory* at the target path: the path is readable as a
    // file? No — readFile fails EISDIR, so this is a true path fault and must rethrow EPERM as-is.
    const targetIsDirectory = join(dir, "target-is-a-directory.mjs");
    await mkdir(targetIsDirectory);
    await assert.rejects(
      () => ensureSystemPromptPluginFile(targetIsDirectory),
      (error: unknown) => (error as NodeJS.ErrnoException).code === "EPERM",
    );
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes("-fallback-") || name.includes(".tmp-")),
      [],
      "unreadable/non-file target must never produce a fallback or temp residue",
    );

    // Non-retryable parent-is-file error is rethrown untouched with zero fallback generation.
    const parentFile = join(dir, "parent-is-a-file");
    await writeFile(parentFile, "blocker", "utf8");
    const underFile = join(parentFile, PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME);
    await assert.rejects(
      () => ensureSystemPromptPluginFile(underFile),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        assert.ok(code === "EEXIST" || code === "ENOTDIR", `expected EEXIST/ENOTDIR but got ${code}`);
        return true;
      },
    );
    assert.deepEqual(
      (await readdir(dir)).sort(),
      ["parent-is-a-file", "target-is-a-directory.mjs"].sort(),
      "no fallback sibling may be created for a true parent-path failure",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 F1 conflict convergence and fail-closed retries: identical landed content converges on transient rename errors, real failures rethrow and retry cleanly", async () => {
  const ensureStaticFileAtomically = await loadEnsureStaticFileAtomically();
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-f1-conflict-"));
  try {
    // Transient rename failures after another writer already landed identical bytes converge as success.
    for (const code of ["EPERM", "EBUSY", "EACCES"] as const) {
      const target = join(dir, `converge-${code}.txt`);
      const content = `converged ${code}\n`;
      const simulated = Object.assign(new Error(`${code}: simulated concurrent winner rename`), { code });
      await ensureStaticFileAtomically(target, content, {
        mode: 0o600,
        dirMode: 0o700,
        retryDelaysMs: [1],
        beforeRename: () => {
          writeFileSync(target, content, "utf8");
          throw simulated;
        },
      });
      assert.equal(await readFile(target, "utf8"), content);
    }
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      [],
      "converged attempts must still clean their temp files",
    );

    // R266 R2: transient retryable locks that leave the target at its old state are retried by the
    // bounded outer jittered loop; a later round succeeds without any caller-level retry.
    const outerTarget = join(dir, "outer-retry-success.txt");
    const outerDesired = "outer jittered retry succeeds\n";
    const transientLock = Object.assign(new Error("EPERM: simulated transient lock for first two outer rounds"), {
      code: "EPERM",
    });
    let outerRounds = 0;
    await ensureStaticFileAtomically(outerTarget, outerDesired, {
      mode: 0o600,
      dirMode: 0o700,
      retryDelaysMs: [1],
      beforeRename: () => {
        outerRounds += 1;
        if (outerRounds <= 2) throw transientLock;
      },
    });
    assert.equal(outerRounds, 3, "first two outer rounds retry, the third rename succeeds");
    assert.equal(await readFile(outerTarget, "utf8"), outerDesired);

    // A retryable error whose target is missing or still differs from the desired content exhausts
    // all 5 bounded outer rounds, rethrows the original error untouched, and never caches the failed
    // promise; once the lock clears, the next call succeeds.
    for (const [label, initialContent] of [
      ["missing", undefined],
      ["stale", "stale content that must not be accepted\n"],
    ] as const) {
      const target = join(dir, `failclosed-${label}.txt`);
      if (initialContent !== undefined) await writeFile(target, initialContent, "utf8");
      const desired = `desired ${label}\n`;
      const originalError = Object.assign(new Error(`EPERM: simulated real failure for ${label}`), {
        code: "EPERM",
      });
      let rounds = 0;
      let failRename = true;
      const options = {
        mode: 0o600,
        dirMode: 0o700,
        retryDelaysMs: [1],
        beforeRename: () => {
          rounds += 1;
          if (failRename) throw originalError;
        },
      };
      await assert.rejects(
        () => ensureStaticFileAtomically(target, desired, options),
        (error: unknown) => error === originalError,
      );
      assert.equal(rounds, 5, `${label}: outer loop performs exactly 1 initial + 4 jittered retry rounds`);
      if (initialContent === undefined) {
        await assert.rejects(
          () => readFile(target, "utf8"),
          (error: NodeJS.ErrnoException) => error.code === "ENOENT",
        );
      } else {
        assert.equal(await readFile(target, "utf8"), initialContent);
      }
      assert.deepEqual(
        (await readdir(dir)).filter((name) => name.includes(".tmp-")),
        [],
        `${label}: failed atomic write must clean its temp file`,
      );
      // Same path and options, fresh call: because the rejection was evicted from the in-flight map,
      // the next call retries and writes the desired content.
      failRename = false;
      await ensureStaticFileAtomically(target, desired, options);
      assert.equal(await readFile(target, "utf8"), desired);
    }

    // Parent path is a regular file: the filesystem error (EEXIST/ENOTDIR) is honest, not swallowed,
    // and the next call succeeds once the parent becomes a real directory.
    const parentFile = join(dir, "parent-is-a-file");
    await writeFile(parentFile, "blocker", "utf8");
    const child = join(parentFile, "child.txt");
    const childContent = "child content after parent fix\n";
    let parentBeforeRenameCalls = 0;
    await assert.rejects(
      () =>
        ensureStaticFileAtomically(child, childContent, {
          mode: 0o600,
          dirMode: 0o700,
          retryDelaysMs: [1],
          beforeRename: () => {
            parentBeforeRenameCalls += 1;
          },
        }),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        assert.ok(code === "EEXIST" || code === "ENOTDIR", `expected EEXIST/ENOTDIR but got ${code}`);
        return true;
      },
    );
    assert.equal(parentBeforeRenameCalls, 0, "non-retryable EEXIST/ENOTDIR is never given an outer retry");
    await rm(parentFile, { force: true });
    await mkdir(parentFile, { recursive: true });
    await ensureStaticFileAtomically(child, childContent, { mode: 0o600, dirMode: 0o700, retryDelaysMs: [1] });
    assert.equal(await readFile(child, "utf8"), childContent);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 F1 ensureStaticFileAtomically shares same-content single-flight and serializes different content on one canonical path", async () => {
  const ensureStaticFileAtomically = await loadEnsureStaticFileAtomically();
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-f1-queue-"));
  try {
    const target = join(dir, "static.txt");
    const events: string[] = [];
    let activeWrites = 0;
    let maxActiveWrites = 0;
    let resolveFirstGate!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirstGate = resolve;
    });
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    const makeWriter =
      (label: string, gate?: Promise<void>, onStart?: () => void) =>
      async (path: string, data: string, encoding: BufferEncoding): Promise<void> => {
        activeWrites += 1;
        maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
        events.push(`start:${label}:${data}`);
        if (gate) {
          onStart?.();
          await gate;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        await writeFile(path, data, encoding);
        events.push(`end:${label}`);
        activeWrites -= 1;
      };

    const contentA = "content-A\n";
    const contentB = "content-B\n";
    const optionsA = {
      mode: 0o600,
      dirMode: 0o700,
      retryDelaysMs: [1],
      writeFileImpl: makeWriter("A", firstGate, notifyFirstStarted),
    };
    const first = ensureStaticFileAtomically(target, contentA, optionsA);
    await firstStarted;
    const sameContent = ensureStaticFileAtomically(target, contentA, optionsA);
    assert.equal(sameContent, first, "same canonical key + same content must reuse the exact in-flight promise");

    const second = ensureStaticFileAtomically(target, contentB, {
      mode: 0o600,
      dirMode: 0o700,
      retryDelaysMs: [1],
      writeFileImpl: makeWriter("B"),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(events, [`start:A:${contentA}`], "different content must wait for the predecessor to settle");
    assert.equal(maxActiveWrites, 1);

    resolveFirstGate();
    await Promise.all([first, sameContent, second]);
    assert.equal(maxActiveWrites, 1, "writes to one canonical path never overlap");
    assert.deepEqual(events, [`start:A:${contentA}`, "end:A", `start:B:${contentB}`, "end:B"]);
    assert.equal(await readFile(target, "utf8"), contentB);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      [],
    );

    // The in-flight entry is evicted after settlement: a fresh call for older content runs and wins.
    await ensureStaticFileAtomically(target, contentA, { mode: 0o600, dirMode: 0o700, retryDelaysMs: [1] });
    assert.equal(await readFile(target, "utf8"), contentA);

    // Canonical-path key equivalence: Windows folds case, POSIX resolves dot segments.
    let resolveCanonicalGate!: () => void;
    const canonicalGate = new Promise<void>((resolve) => {
      resolveCanonicalGate = resolve;
    });
    let notifyCanonicalStarted!: () => void;
    const canonicalStarted = new Promise<void>((resolve) => {
      notifyCanonicalStarted = resolve;
    });
    const contentC = "content-C\n";
    const canonicalFirst = ensureStaticFileAtomically(target, contentC, {
      mode: 0o600,
      dirMode: 0o700,
      retryDelaysMs: [1],
      writeFileImpl: makeWriter("C", canonicalGate, notifyCanonicalStarted),
    });
    await canonicalStarted;
    const alternatePath = process.platform === "win32" ? target.toUpperCase() : join(dir, ".", "static.txt");
    const canonicalSecond = ensureStaticFileAtomically(alternatePath, contentC, {
      mode: 0o600,
      dirMode: 0o700,
      retryDelaysMs: [1],
    });
    assert.equal(
      canonicalSecond,
      canonicalFirst,
      "canonical key must resolve spelling differences to the same in-flight entry",
    );
    resolveCanonicalGate();
    await Promise.all([canonicalFirst, canonicalSecond]);
    assert.equal(await readFile(target, "utf8"), contentC);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
