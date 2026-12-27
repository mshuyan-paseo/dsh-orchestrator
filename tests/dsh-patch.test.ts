import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import {
  buildManagedSessionPatchOverlay,
  buildSessionPatchOverlay,
  checkManagedModelSelection,
  cleanupPatchFile,
  cleanupStalePatchFiles,
  normalizePatchPathKey,
  resolveSessionPatchFilePath,
} from "../server/dsh-patch.ts";
import { resolveEffectiveRoutes } from "../server/dsh-provider-rows.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { patchRouteProfile } from "./helpers.ts";

test("buildManagedSessionPatchOverlay keeps headers in memory routes but strips them from the patch file on disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-patch-"));
  try {
    const patchDir = join(dir, "patches");
    const qwenDefaults = inferModelDefaults("qwen4-max");
    const res = await buildManagedSessionPatchOverlay({
      routeToken: "managed-route-123",
      proxyBaseUrl: "http://127.0.0.1:49999",
      document: {
        version: 1,
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
        suppliers: [
          {
            id: "managed-supplier",
            displayName: "Managed Supplier",
            enabled: true,
            api: "openai-completions",
            baseURL: "https://managed.example.com/v1",
            compatPreset: "qwen_compat",
            compat: compatForPreset("qwen_compat"),
            headers: { "X-Auth-Token": "secret-token", "X-Trace-Id": "trace-abc" },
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
      },
      secrets: {},
      patchDir,
    });

    assert.ok(res.patchFilePath);
    const route = res.routes.get("managed-supplier");
    assert.equal(route?.headers?.["X-Auth-Token"], "secret-token");
    assert.equal(route?.headers?.["X-Trace-Id"], "trace-abc");

    const written = JSON.parse(await readFile(res.patchFilePath!, "utf8")) as Array<Record<string, unknown>>;
    // dsh >= 0.3.0: rows are inserted (last in the composed list, so they beat any user row of the
    // same route) and the user's `llm-pi-ai` adapter row is never replaced.
    assert.equal(written.some((e) => e.id === "llm-pi-ai"), false);
    assert.deepEqual(written[1], { id: "acp", config: { provider: "managed-supplier", model: "qwen4-max" } });
    const provider = patchRouteProfile(written, "managed-supplier")!;
    assert.ok(provider);
    const rows = (written[0] as { insert: Array<{ id: string; name: string }> }).insert;
    assert.deepEqual(rows.map((r) => [r.id, r.name]), [["dsh-orch-provider-managed-supplier", "@deepseek-ai/dsh-llm-pi-ai/provider"]]);
    assert.equal(provider.baseURL, "http://127.0.0.1:49999/s/managed-route-123/managed-supplier");
    assert.equal(provider.apiKeyEnv, "DSH_ORCH_PROXY_KEY");
    assert.deepEqual(provider.headers, {});
    assert.equal((provider.headers as Record<string, string>)?.["X-Auth-Token"], undefined);

    await cleanupPatchFile(res.patchFilePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildSessionPatchOverlay inserts proxied provider rows, respects home precedence, avoids loops, and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-patch-test-"));
  try {
    const dshHome = join(dir, ".dsh");
    const acpDir = join(dshHome, "profiles", "acp");
    const patchDir = join(dir, "runtime-patches");
    await mkdir(acpDir, { recursive: true });

    const sampleProfilePatch = `- id: llm-pi-ai
  config:
    providers:
      supplier-a:
        api: openai-completions
        displayName: supplier-a
        baseURL: https://example.invalid/v1
        apiKeyEnv: DUMMY_SUPPLIER_A_ENV
        compat:
          supportsDeveloperRole: false
          thinkingFormat: qwen
        models:
          - id: deepseek-v4.1-flash-1017
            name: deepseek-v4.1-flash-1017
            maxTokens: 384000
      looping:
        api: openai-completions
        baseURL: http://127.0.0.1:49999/already-proxied
- id: acp
  config:
    provider: supplier-a
`;
    await writeFile(join(acpDir, "cordis.patch.yml"), sampleProfilePatch, "utf8");

    const res = await buildSessionPatchOverlay({
      routeToken: "route-123",
      proxyBaseUrl: "http://127.0.0.1:49999",
      dshHome,
      patchDir,
    });

    assert.ok(res.patchFilePath);
    assert.equal(res.routes.get("supplier-a")?.baseUrl, "https://example.invalid/v1");
    assert.equal(res.routes.has("looping"), false);

    const written = parseYaml(await readFile(res.patchFilePath!, "utf8")) as Array<Record<string, unknown>>;
    assert.equal(written.length, 1);
    assert.ok(Array.isArray(written[0]?.insert));
    assert.equal(patchRouteProfile(written, "looping"), undefined);
    const tp1 = patchRouteProfile(written, "supplier-a")!;
    assert.equal(tp1.baseURL, "http://127.0.0.1:49999/s/route-123/supplier-a");
    // The proxied row copies the whole route profile: models, apiKeyEnv, compat.
    assert.equal(tp1.apiKeyEnv, "DUMMY_SUPPLIER_A_ENV");
    assert.equal((tp1.compat as Record<string, unknown>).thinkingFormat, "qwen");
    assert.equal((tp1.models as Array<{ id: string }>)[0]?.id, "deepseek-v4.1-flash-1017");

    // Home cordis.patch.yml overrides profile cordis.patch.yml just like dsh-app-boot
    await writeFile(
      join(dshHome, "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      homepool:\n        baseURL: https://home-override.invalid/v2\n`,
      "utf8",
    );
    const resOverride = await buildSessionPatchOverlay({
      routeToken: "route-456",
      proxyBaseUrl: "http://127.0.0.1:50000",
      dshHome,
      patchDir,
    });
    assert.equal(resOverride.routes.get("homepool")?.baseUrl, "https://home-override.invalid/v2");
    assert.equal(resOverride.routes.has("supplier-a"), false);

    await cleanupPatchFile(res.patchFilePath);
    await assert.rejects(() => readFile(res.patchFilePath!, "utf8"));

    await cleanupStalePatchFiles(patchDir);
    await assert.rejects(() => readFile(resOverride.patchFilePath!, "utf8"));

    // Fail-open when cordis.patch.yml is missing
    const emptyHome = join(dir, "missing-dsh");
    const missingRes = await buildSessionPatchOverlay({
      routeToken: "route-missing",
      proxyBaseUrl: "http://127.0.0.1:50000",
      dshHome: emptyHome,
      patchDir,
    });
    assert.equal(missingRes.patchFilePath, null);
    assert.equal(missingRes.routes.size, 0);

    // cleanupStalePatchFiles protects active excluded files and files modified after boot
    const stalePreBoot = resolveSessionPatchFilePath(patchDir, "stale-pre-boot");
    const activePreBoot = resolveSessionPatchFilePath(patchDir, "active-pre-boot");
    const postBootFile = resolveSessionPatchFilePath(patchDir, "post-boot-concurrent");
    await writeFile(stalePreBoot, "[]", "utf8");
    await writeFile(activePreBoot, "[]", "utf8");
    const { utimes } = await import("node:fs/promises");
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(stalePreBoot, oldTime, oldTime);
    await utimes(activePreBoot, oldTime, oldTime);
    const bootTimeMs = Date.now() - 5_000;
    await writeFile(postBootFile, "[]", "utf8");

    await cleanupStalePatchFiles(patchDir, {
      excludePaths: new Set([normalizePatchPathKey(activePreBoot)]),
      maxMtimeMs: bootTimeMs,
    });

    await assert.rejects(() => readFile(stalePreBoot, "utf8"));
    assert.equal(await readFile(activePreBoot, "utf8"), "[]");
    assert.equal(await readFile(postBootFile, "utf8"), "[]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkManagedModelSelection keeps valid ids, remaps a renamed supplier's model and reports a vanished model", () => {
  const model = (id: string) => ({ id }) as never;
  const document = {
    suppliers: [
      { id: "off", enabled: false, models: [model("glm-5.4")] },
      { id: "ali2", enabled: true, models: [model("qwen4-max"), model("deepseek-v4.1-flash-1017")] },
      { id: "tokenplan", enabled: true, models: [model("qwen4-max")] },
    ],
  } as never;
  assert.deepEqual(checkManagedModelSelection(document, undefined), { kind: "ok" });
  assert.deepEqual(checkManagedModelSelection(document, "  "), { kind: "ok" });
  assert.deepEqual(checkManagedModelSelection(document, '["tokenplan","qwen4-max"]'), { kind: "ok" });
  assert.deepEqual(checkManagedModelSelection(document, "qwen4-max"), { kind: "ok" });
  // ali1 was renamed to ali2: the first enabled supplier offering the same model wins.
  assert.deepEqual(checkManagedModelSelection(document, '["ali1","qwen4-max"]'), { kind: "remapped", modelId: '["ali2","qwen4-max"]' });
  assert.deepEqual(
    checkManagedModelSelection(document, '["ali1","deepseek-v4.1-flash-1017"]'),
    { kind: "remapped", modelId: '["ali2","deepseek-v4.1-flash-1017"]' },
  );
  assert.deepEqual(checkManagedModelSelection({ suppliers: [{ id: "x", enabled: false, models: [model("m")] }] } as never, "m"), { kind: "ok" });
  // Only offered by a disabled supplier, or a managed tuple whose model is gone.
  assert.deepEqual(checkManagedModelSelection(document, '["ali1","glm-5.4"]'), { kind: "missing", modelName: "glm-5.4" });
  assert.deepEqual(checkManagedModelSelection(document, '["ali1","gone-model"]'), { kind: "missing", modelName: "gone-model" });
  // A plain, unmatched model id is not a managed tuple: pass it through to the inner dsh.
  assert.deepEqual(checkManagedModelSelection(document, "gone-model"), { kind: "ok" });
});

/**
 * 派单 100-C DSH-1（audit-98-g2 高价值优化）：畸形模型元组确定性语法校验。
 * 「[ 开头 ] 结尾 + 含逗号 + JSON 非法或解析结果非二元非空字符串数组」→ malformed；
 * 普通模型 ID（不以方括号包裹）与合法元组行为 100% 不变。
 * 修复前：`[tokenplan,qwen4-max]` 走普通 ID 放行分支（kind ok）→ 本用例红。
 */
test("DSH-1: checkManagedModelSelection rejects malformed tuples deterministically; plain ids and valid tuples unchanged", () => {
  const model = (id: string) => ({ id }) as never;
  const document = {
    suppliers: [
      { id: "tokenplan", enabled: true, models: [model("qwen4-max")] },
      { id: "ali2", enabled: true, models: [model("qwen4-max")] },
    ],
  } as never;
  // 真实线上案例：未加引号的非 JSON 数组状串。
  assert.deepEqual(checkManagedModelSelection(document, "[tokenplan,qwen4-max]"), { kind: "malformed", raw: "[tokenplan,qwen4-max]" });
  assert.deepEqual(checkManagedModelSelection(document, '["tokenplan",qwen4-max]'), { kind: "malformed", raw: '["tokenplan",qwen4-max]' });
  assert.deepEqual(checkManagedModelSelection(document, "[a,b]"), { kind: "malformed", raw: "[a,b]" });
  // 首尾空白 trim 后判定，raw 为 trim 后的收到串。
  assert.deepEqual(checkManagedModelSelection(document, "  [tokenplan,qwen4-max]  "), { kind: "malformed", raw: "[tokenplan,qwen4-max]" });
  // 合法 JSON 但非二元非空字符串数组：三元素 / 非字符串 / 空串 / 纯空白。
  assert.deepEqual(checkManagedModelSelection(document, '["tokenplan","qwen4-max","extra"]'), { kind: "malformed", raw: '["tokenplan","qwen4-max","extra"]' });
  assert.deepEqual(checkManagedModelSelection(document, '["tokenplan",123]'), { kind: "malformed", raw: '["tokenplan",123]' });
  assert.deepEqual(checkManagedModelSelection(document, '["","qwen4-max"]'), { kind: "malformed", raw: '["","qwen4-max"]' });
  assert.deepEqual(checkManagedModelSelection(document, '["tokenplan","   "]'), { kind: "malformed", raw: '["tokenplan","   "]' });
  // 合法元组与合法普通 ID 行为 100% 不变。
  assert.deepEqual(checkManagedModelSelection(document, '["tokenplan","qwen4-max"]'), { kind: "ok" });
  assert.deepEqual(checkManagedModelSelection(document, '["ali1","qwen4-max"]'), { kind: "remapped", modelId: '["tokenplan","qwen4-max"]' });
  assert.deepEqual(checkManagedModelSelection(document, "qwen4-max"), { kind: "ok" });
  assert.deepEqual(checkManagedModelSelection(document, "deepseek-official"), { kind: "ok" });
  // 无逗号的方括号串不属畸形判定（三条件必须同时成立）：单元素数组仍按普通 ID 透传。
  assert.deepEqual(checkManagedModelSelection(document, '["qwen4-max"]'), { kind: "ok" });
});

test("resolveEffectiveRoutes applies dsh 0.3.0 precedence: last dictionary wins, rows override dictionary entries", () => {
  const row = (id: string, provider: string, baseURL: string) => ({
    id,
    name: "@deepseek-ai/dsh-llm-pi-ai/provider",
    config: { provider, api: "openai-completions", baseURL },
  });
  const profileLayer = [
    { insert: [row("user-row-a", "alpha", "https://row-profile.invalid/v1")] },
    { id: "llm-pi-ai", config: { providers: { alpha: { baseURL: "https://dict-profile.invalid/v1" }, beta: { baseURL: "https://beta.invalid/v1" } } } },
  ];
  const homeLayer = [
    // A later dictionary replaces the whole earlier dictionary (beta disappears) ...
    { id: "llm-pi-ai", config: { providers: { gamma: { baseURL: "https://gamma.invalid/v1" } } } },
    // ... a later config patch of a known row re-targets it ...
    { id: "user-row-a", config: { provider: "alpha", baseURL: "https://row-home.invalid/v1" } },
    // ... and an unrelated block is ignored.
    { id: "hmr", disabled: true },
  ];
  const { routes, rowRoutes, hasDictionary } = resolveEffectiveRoutes([profileLayer, homeLayer]);
  assert.equal(hasDictionary, true);
  assert.deepEqual([...routes.keys()].sort(), ["alpha", "gamma"]);
  // Even though the dictionary was written later, the row of the same route wins (dict sits at the adapter row's position).
  assert.equal(routes.get("alpha")?.baseURL, "https://row-home.invalid/v1");
  assert.equal(routes.get("alpha")?.provider, undefined, "row profiles drop the route key field");
  assert.deepEqual([...rowRoutes], ["alpha"]);
  assert.deepEqual(resolveEffectiveRoutes([[], []]), { routes: new Map(), rowRoutes: new Set(), hasDictionary: false });
});

test("buildSessionPatchOverlay proxies routes the user declared as dsh 0.3.0 provider rows in the home patch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-patch-rows-"));
  try {
    const dshHome = join(dir, ".dsh");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    retryPolicy:\n      maxRetries: 1\n    providers:\n      teamgw:\n        baseURL: https://dict.invalid/v1\n",
      "utf8",
    );
    await writeFile(
      join(dshHome, "cordis.patch.yml"),
      [
        "- insert:",
        "    - id: llm-pi-ai-team-gateway",
        "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
        "      config:",
        "        provider: teamgw",
        "        api: openai-completions",
        "        apiKeyEnv: TEAM_KEY",
        "        baseURL: https://row.invalid/v1",
        "        models:",
        "          - id: team-large",
        "",
      ].join("\n"),
      "utf8",
    );
    const res = await buildSessionPatchOverlay({
      routeToken: "rows-1",
      proxyBaseUrl: "http://127.0.0.1:50001",
      dshHome,
      patchDir: join(dir, "patches"),
    });
    assert.equal(res.routes.get("teamgw")?.baseUrl, "https://row.invalid/v1");
    const written = JSON.parse(await readFile(res.patchFilePath!, "utf8")) as Array<Record<string, unknown>>;
    assert.equal(written.some((e) => e.id === "llm-pi-ai"), false, "the adapter row config (retryPolicy) is never replaced");
    const proxied = patchRouteProfile(written, "teamgw")!;
    assert.equal(proxied.baseURL, "http://127.0.0.1:50001/s/rows-1/teamgw");
    assert.equal(proxied.apiKeyEnv, "TEAM_KEY");
    assert.deepEqual(proxied.models, [{ id: "team-large" }]);
    const rows = (written[0] as { insert: Array<{ id: string }> }).insert;
    assert.equal(rows[0]?.id, "dsh-orch-proxy-teamgw");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
