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
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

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
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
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

    const written = JSON.parse(await readFile(res.patchFilePath!, "utf8")) as Array<{
      id: string;
      config: { providers: Record<string, Record<string, unknown>> };
    }>;
    const llmEntry = written.find((e) => e.id === "llm-pi-ai");
    const provider = llmEntry!.config.providers["managed-supplier"]!;
    assert.deepEqual(provider.headers, {});
    assert.equal((provider.headers as Record<string, string>)?.["X-Auth-Token"], undefined);

    await cleanupPatchFile(res.patchFilePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildSessionPatchOverlay clones complete llm-pi-ai config, respects home precedence, avoids loops, and cleans up", async () => {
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
    assert.equal(res.routes.get("supplier-a"), "https://example.invalid/v1");
    assert.equal(res.routes.has("looping"), false);

    const written = parseYaml(await readFile(res.patchFilePath!, "utf8")) as Array<{
      id: string;
      config: { providers: Record<string, Record<string, unknown>> };
    }>;
    assert.equal(written.length, 1);
    assert.equal(written[0]?.id, "llm-pi-ai");
    const tp1 = written[0]!.config.providers["supplier-a"]!;
    assert.equal(tp1.baseURL, "http://127.0.0.1:49999/s/route-123/supplier-a");
    // Must retain models, apiKeyEnv, compat when shallow-replacing target.config!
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
    assert.equal(resOverride.routes.get("homepool"), "https://home-override.invalid/v2");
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
