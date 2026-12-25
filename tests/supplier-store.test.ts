import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StateStore } from "../server/state-store.ts";
import { buildManagedProvidersPatchObject, SupplierStore } from "../server/supplier-store.ts";
import { SupplierRegistryStateSchema } from "../shared/contracts.ts";
import {
  clampMaxTokensForContextWindow,
  compatForPreset,
  inferModelDefaults,
  inferOfficialThinkingProfile,
  isSecretBearingHeaderName,
  ManagedModelConfigSchema,
  ManagedSupplierConfigSchema,
  maskApiKey,
  modelThinkingOptions,
  normalizeReasoningEffortsForDsh,
  reasoningEffortsFromLevels,
  ReasoningEffortsValueSchema,
  REDACTED_SECRET_PLACEHOLDER,
  RoutingRolesSchema,
  SupplierExportBundleSchema,
  type ManagedSupplierConfig,
} from "../shared/suppliers.ts";

function makeSupplier(
  id: string,
  models: string[],
  overrides: Partial<ManagedSupplierConfig> = {},
): ManagedSupplierConfig {
  return {
    id,
    displayName: `${id}-display`,
    enabled: true,
    api: "openai-completions",
    baseURL: `https://${id}.example.com/v1`,
    compatPreset: "qwen_compat",
    compat: compatForPreset("qwen_compat"),
    headers: {},
    models: models.map((m) => {
      const d = inferModelDefaults(m);
      return {
        id: d.id,
        name: d.name,
        contextWindow: d.contextWindow,
        maxTokens: d.maxTokens,
        input: d.input,
        reasoningEfforts: d.reasoningEfforts,
      };
    }),
    ...overrides,
  };
}

test("SupplierStore persists providers and isolated secrets atomically with masked public view and collision checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-store-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");

  try {
    const store = new SupplierStore({ providersFilePath, secretsFilePath, now: () => 123_456 });
    await store.load();
    assert.equal(store.isLoaded, true);
    assert.equal(store.hasConfiguredSuppliers(), false);
    assert.equal(store.hasActiveManagedSuppliers(), false);
    assert.equal(store.catalogSignature(), "legacy");

    await store.upsertSupplier({
      supplier: makeSupplier("tp1", ["qwen4-max", "deepseek-v4.1-flash-1017"], {
        headers: { "X-Custom": "alpha" },
      }),
      apiKey: "sk-super-secret-value-9876",
    });
    const sig1 = store.catalogSignature();
    assert.notEqual(sig1, "legacy");
    assert.equal(store.hasActiveManagedSuppliers(), true);

    await store.upsertSupplier({
      supplier: makeSupplier("tp2", ["glm-5.3"]),
      apiKey: "sk-second-secret-4321",
    });

    // Duplicate ID rejection when renaming tp2 -> tp1
    await assert.rejects(
      () =>
        store.upsertSupplier({
          previousId: "tp2",
          supplier: makeSupplier("tp1", ["glm-5.3"]),
        }),
      /已存在/,
    );

    // Rename tp2 -> tp2-renamed preserves stored secret when apiKey omitted
    await store.upsertSupplier({
      previousId: "tp2",
      // 240-O R106 D1: keep the same origin while renaming; changing both id and origin with a
      // blank key is now rejected and must supply a new key or clear the old one.
      supplier: makeSupplier("tp2-renamed", ["glm-5.3"], { baseURL: "https://tp2.example.com/v1" }),
    });
    assert.equal(store.getSecret("tp2"), undefined);
    assert.equal(store.getSecret("tp2-renamed"), "sk-second-secret-4321");

    // Reorder + toggle + routing roles
    assert.equal(await store.reorderSupplier("tp2-renamed", "up"), true);
    assert.deepEqual(store.orderedEnabledSupplierIds(), ["tp2-renamed", "tp1"]);
    assert.equal(await store.toggleSupplier("tp2-renamed", false), true);
    assert.deepEqual(store.orderedEnabledSupplierIds(), ["tp1"]);

    await store.updateRoutingRoles({
      defaultModel: "deepseek-v4.1-flash-1017",
      fastModel: "deepseek-v4.1-flash-1017",
      complexModel: "qwen4-max",
    });
    assert.equal(store.resolveEffectiveDefaultModelName(), "deepseek-v4.1-flash-1017");

    // Raw providers.json must never store raw API keys
    const rawProviders = await readFile(providersFilePath, "utf8");
    assert.equal(rawProviders.includes("sk-super-secret-value-9876"), false);
    assert.equal(rawProviders.includes("sk-second-secret-4321"), false);

    // Reload cleanly from disk & ensureLoaded deduplicates concurrent calls
    const reloaded = new SupplierStore({ providersFilePath, secretsFilePath });
    await Promise.all([reloaded.ensureLoaded(), reloaded.ensureLoaded()]);
    assert.equal(reloaded.isLoaded, true);
    assert.equal(reloaded.getSecret("tp1"), "sk-super-secret-value-9876");

    const publicViews = reloaded.getPublicView();
    const tp1View = publicViews.find((s) => s.id === "tp1");
    assert.ok(tp1View);
    assert.equal(tp1View.hasApiKey, true);
    assert.equal(tp1View.apiKeyMasked, maskApiKey("sk-super-secret-value-9876"));
    assert.equal(JSON.stringify(tp1View).includes("sk-super-secret-value-9876"), false);

    const catalog = reloaded.buildProviderCatalog();
    assert.equal(catalog.defaultModel, JSON.stringify(["tp1", "deepseek-v4.1-flash-1017"]));
    assert.equal(catalog.models.length, 2);
    // dsh-acp has no native modes; the managed catalog must not fabricate any. This pins the
    // contract basis for permissionTier having no mode to annotate (v0.6.0 verification).
    assert.deepEqual(catalog.modes, []);
    const qwenEntry = catalog.models.find((m) => m.id === JSON.stringify(["tp1", "qwen4-max"]));
    assert.equal(qwenEntry?.defaultThinkingOptionId, "xhigh");

    assert.equal(await reloaded.deleteSupplier("tp1"), true);
    assert.equal(reloaded.getSecret("tp1"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore JSON export/import and StateStore.pruneStaleBreakers respect active models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-json-"));
  try {
    const storeA = new SupplierStore({
      providersFilePath: join(dir, "a-providers.json"),
      secretsFilePath: join(dir, "a-secrets.json"),
      now: () => 5000,
    });
    await storeA.load();
    await storeA.upsertSupplier({
      supplier: makeSupplier("alpha", ["qwen4-max", "glm-5.3"], {
        headers: {
          "api-key": "secret-alpha-header",
          "X-Auth-Token": "token-alpha",
          Authorization: "Bearer alpha-token",
          "X-Trace-Id": "trace-123",
        },
      }),
      apiKey: "secret-alpha-1111",
    });

    const withoutSecretsJson = JSON.stringify(storeA.exportBundle(false));
    assert.equal(withoutSecretsJson.includes("secret-alpha-1111"), false);
    assert.equal(withoutSecretsJson.includes("secret-alpha-header"), false);
    assert.equal(withoutSecretsJson.includes("token-alpha"), false);
    assert.equal(withoutSecretsJson.includes("alpha-token"), false);
    assert.equal(withoutSecretsJson.includes("trace-123"), true);
    const alphaHeaders = storeA.exportBundle(false).suppliers.find((s) => s.id === "alpha")!.headers;
    assert.equal(alphaHeaders["api-key"], "[REDACTED]");
    assert.equal(alphaHeaders["X-Auth-Token"], "[REDACTED]");
    assert.equal(alphaHeaders.Authorization, "[REDACTED]");
    assert.equal(alphaHeaders["X-Trace-Id"], "trace-123");
    const withSecretsJson = JSON.stringify(storeA.exportBundle(true));
    assert.equal(withSecretsJson.includes("secret-alpha-1111"), true);
    assert.equal(withSecretsJson.includes("secret-alpha-header"), true);
    assert.equal(storeA.exportBundle(true).suppliers.find((s) => s.id === "alpha")!.headers["api-key"], "secret-alpha-header");

    const storeB = new SupplierStore({
      providersFilePath: join(dir, "b-providers.json"),
      secretsFilePath: join(dir, "b-secrets.json"),
    });
    await storeB.load();
    await storeB.upsertSupplier({
      supplier: makeSupplier("existing", ["deepseek-v4.1-flash-1017"], {
        headers: {
          "api-key": "secret-existing-header",
          "X-Auth-Token": "secret-existing-token",
          Authorization: "Bearer existing-token",
          "X-Trace-Id": "existing-trace",
        },
      }),
      apiKey: "secret-existing",
    });

    await storeB.importBundleJson(withoutSecretsJson, "merge");
    assert.equal(storeB.hasConfiguredSuppliers(), true);
    assert.equal(storeB.getDocument().suppliers.length, 2);
    assert.equal(storeB.getSecret("alpha"), undefined);

    // Importing a bundle with [REDACTED] sensitive headers preserves locally saved real values.
    const redactedExistingBundle = JSON.stringify({
      version: 1,
      exportedAt: 9999,
      includeSecrets: false,
      suppliers: [
        makeSupplier("existing", ["deepseek-v4.1-flash-1017"], {
          headers: {
            "api-key": "[REDACTED]",
            "X-Auth-Token": "[REDACTED]",
            Authorization: "[REDACTED]",
            "X-Trace-Id": "new-trace",
          },
        }),
      ],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    });
    await storeB.importBundleJson(redactedExistingBundle, "merge");
    const mergedExisting = storeB.getDocument().suppliers.find((s) => s.id === "existing")!;
    assert.equal(mergedExisting.headers["api-key"], "secret-existing-header");
    assert.equal(mergedExisting.headers["X-Auth-Token"], "secret-existing-token");
    assert.equal(mergedExisting.headers.Authorization, "Bearer existing-token");
    assert.equal(mergedExisting.headers["X-Trace-Id"], "new-trace");

    await storeB.importBundleJson(withSecretsJson, "replace");
    assert.equal(storeB.getDocument().suppliers.length, 1);
    assert.equal(storeB.getSecret("alpha"), "secret-alpha-1111");
    assert.equal(storeB.getSecret("existing"), undefined);

    // StateStore.pruneStaleBreakers removes disabled/deleted model breakers and keeps active ones
    const stateStore = new StateStore(join(dir, "state.json"));
    await stateStore.load();
    const keepId = JSON.stringify(["alpha", "qwen4-max"]);
    const staleId = JSON.stringify(["deleted-prov", "qwen4-max"]);
    await stateStore.saveBreakerMutation((draft) => {
      draft[keepId] = {
        modelId: keepId,
        supplier: "alpha",
        modelName: "qwen4-max",
        state: "open",
        tripKind: "quota",
        trippedAt: 1000,
        resetAt: 2000,
        lastError: "quota",
        tripCount: 1,
        consecutiveBurstTrips: 0,
        probeInFlightJobId: null,
        probeLeaseExpiresAt: null,
        lastSuccessAt: null,
      };
      draft[staleId] = {
        modelId: staleId,
        supplier: "deleted-prov",
        modelName: "qwen4-max",
        state: "open",
        tripKind: "quota",
        trippedAt: 1000,
        resetAt: 2000,
        lastError: "quota",
        tripCount: 1,
        consecutiveBurstTrips: 0,
        probeInFlightJobId: null,
        probeLeaseExpiresAt: null,
        lastSuccessAt: null,
      };
    });

    const removed = await stateStore.pruneStaleBreakers(storeB.activeModelIds());
    assert.equal(removed, 1);
    assert.ok(stateStore.current.breakers[keepId]);
    assert.equal(stateStore.current.breakers[staleId], undefined);
    stateStore.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("official thinking profiles, DSH reasoningEfforts normalization, and non-reasoning false emission", async () => {
  const qwen = inferOfficialThinkingProfile("qwen4-max");
  assert.equal(qwen.supportsReasoning, true);
  // R44 (派单 131-C)：供应商对 qwen4-max 传 minimal 实测返回 HTTP 400
  // （level "minimal" not supported, valid levels: low, medium, high），官方档位必须移除 minimal。
  assert.deepEqual(qwen.supportedLevels, ["off", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(qwen.defaultSelectedLevels, ["off", "low", "high", "xhigh"]);
  assert.ok(qwen.note?.includes("不支持 minimal"));
  const qwenDefaults = inferModelDefaults("qwen4-max");
  assert.ok(qwenDefaults.reasoningEfforts !== false && !("minimal" in qwenDefaults.reasoningEfforts));

  const glm54 = inferOfficialThinkingProfile("glm-5.4");
  assert.equal(glm54.supportsReasoning, true);
  assert.deepEqual(glm54.supportedLevels, ["low", "high", "max"]);
  assert.deepEqual(glm54.defaultSelectedLevels, ["low", "high", "max"]);
  assert.ok(glm54.note?.includes("仅支持 low / high / max"));
  assert.deepEqual(inferModelDefaults("glm-5.4").reasoningEfforts, { low: "low", high: "high", max: "max" });

  const kimi27 = inferOfficialThinkingProfile("kimi-k2.7-code");
  assert.ok(kimi27.supportedLevels.includes("max"));
  assert.ok(kimi27.defaultSelectedLevels.includes("max"));

  const deepseekChat = inferModelDefaults("deepseek-chat");
  assert.equal(deepseekChat.reasoningEfforts, false);
  // D1 (v0.8.1): non-thinking models expose no thinking tier (dsh 0.3.0 has no thought_level).
  assert.deepEqual(modelThinkingOptions(deepseekChat), []);

  const imgModel = inferModelDefaults("qwen-image-3.0-pro");
  assert.equal(imgModel.reasoningEfforts, false);

  // DSH forbids `{ off: null }` without any active thinking level -> must normalize to `false`
  assert.equal(normalizeReasoningEffortsForDsh({ off: null }), false);
  assert.equal(reasoningEffortsFromLevels(["off"]), false);
  assert.deepEqual(reasoningEffortsFromLevels(["low", "max"]), { low: "low", max: "max" });

  const patch = buildManagedProvidersPatchObject(
    {
      suppliers: [
        makeSupplier("tp-nor", ["deepseek-chat"], {}),
      ],
    },
    {},
  ) as Record<string, { models: Array<{ id: string; reasoningEfforts: unknown }> }>;
  assert.equal(patch["tp-nor"]?.models[0]?.reasoningEfforts, false);
});

test("kimi-k2 defaults and full-chain maxTokens < contextWindow guard", async () => {
  // 1) kimi-k2 默认值修复：contextWindow 保持 262144，maxTokens 修正为 65536
  const kimi = inferModelDefaults("kimi-k2.7-code");
  assert.equal(kimi.contextWindow, 262_144);
  assert.equal(kimi.maxTokens, 65_536);
  assert.ok(kimi.maxTokens < kimi.contextWindow);

  // 2) remoteMeta 覆盖后自动钳制（相等与超出两种情形）
  const equalMeta = inferModelDefaults("custom-m", { context_length: 262144, max_tokens: 262144 });
  assert.equal(equalMeta.contextWindow, 262_144);
  assert.ok(equalMeta.maxTokens < equalMeta.contextWindow);
  const overMeta = inferModelDefaults("custom-m", { context_length: 262144, max_tokens: 300000 });
  assert.equal(overMeta.contextWindow, 262_144);
  assert.ok(overMeta.maxTokens < overMeta.contextWindow);

  // 3) 纯函数边界：相等/超出钳制为半窗，合法值原样，最小窗口仍严格小于
  assert.equal(clampMaxTokensForContextWindow(262144, 262144), 131072);
  assert.equal(clampMaxTokensForContextWindow(262144, 300000), 131072);
  assert.equal(clampMaxTokensForContextWindow(262144, 65536), 65536);
  assert.ok(clampMaxTokensForContextWindow(1024, 1024) < 1024);
  assert.ok(clampMaxTokensForContextWindow(1024, 999999) < 1024);

  // 4) ManagedModelConfigSchema.parse 对旧配置自动自愈
  const parsed = ManagedModelConfigSchema.parse({
    id: "legacy-m",
    name: "legacy-m",
    contextWindow: 262144,
    maxTokens: 262144,
  });
  assert.equal(parsed.contextWindow, 262144);
  assert.ok(parsed.maxTokens < parsed.contextWindow);

  // 5) buildManagedProvidersPatchObject 导出时同样保证 maxTokens < contextWindow
  const legacySupplier: ManagedSupplierConfig = {
    ...makeSupplier("tp-clamp", []),
    models: [
      {
        id: "legacy-m",
        name: "legacy-m",
        contextWindow: 262144,
        maxTokens: 262144,
        input: ["text"],
        reasoningEfforts: false,
      },
    ],
  };
  const patch = buildManagedProvidersPatchObject({ suppliers: [legacySupplier] }, {}) as Record<
    string,
    { models: Array<{ maxTokens: number; contextWindow: number }> }
  >;
  const exported = patch["tp-clamp"]?.models[0];
  assert.ok(exported);
  assert.equal(exported.contextWindow, 262144);
  assert.ok(exported.maxTokens < exported.contextWindow);
});

test("clampMaxTokensForContextWindow respects strict upper bound for small windows and preserves backward-compatible behavior", () => {
  // 小窗口必须返回严格小于 contextWindow 的值
  assert.equal(clampMaxTokensForContextWindow(600, 900), 599);
  assert.equal(clampMaxTokensForContextWindow(600, 300), 300);
  assert.equal(clampMaxTokensForContextWindow(600, 1), 1);
  assert.equal(clampMaxTokensForContextWindow(2, 100), 1);
  assert.equal(clampMaxTokensForContextWindow(1, 100), 0);

  // 非有限正数回退到默认 128_000，大窗口保持原有行为
  assert.equal(clampMaxTokensForContextWindow(0, 100), 256);
  assert.equal(clampMaxTokensForContextWindow(1024, 1024), 512);
  assert.equal(clampMaxTokensForContextWindow(262144, 262144), 131072);
  assert.equal(clampMaxTokensForContextWindow(262144, 65536), 65536);
});

test("SupplierStore deleteSupplier cleans stale routingRoles and preserves live ones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-delete-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();
    await store.upsertSupplier({
      supplier: makeSupplier("alpha", ["qwen4-max", "glm-5.3"]),
      apiKey: "secret-alpha",
    });
    await store.upsertSupplier({
      supplier: makeSupplier("beta", ["deepseek-v4.1-flash-1017"]),
      apiKey: "secret-beta",
    });
    await store.updateRoutingRoles({
      defaultModel: "qwen4-max",
      fastModel: "deepseek-v4.1-flash-1017",
      complexModel: "glm-5.3",
    });

    assert.equal(await store.deleteSupplier("beta"), true);
    const roles = store.getDocument().routingRoles;
    assert.equal(roles.defaultModel, "qwen4-max");
    assert.equal(roles.fastModel, "");
    assert.equal(roles.complexModel, "glm-5.3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore #persist rolls back secrets when providers write fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-rollback-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    // seed a valid store
    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();
    await store.upsertSupplier({
      supplier: makeSupplier("alpha", ["qwen4-max"]),
      apiKey: "initial-secret",
    });

    // 跨平台写失败注入（S4 返工 2）：load 完成后把 providers.json 换成同名目录，
    // 原子写的 rename(tmp, providers.json) 在 Windows 与 Linux 上都必然失败
    // （EISDIR/ENOTDIR/EPERM/EEXIST 之一）。旧做法「把父目录建成文件」在 Linux 上
    // 会让 load() 读路径报 ENOTDIR（产品 fail-closed 正确语义：数据路径结构非法
    // 视同损坏而非缺失），测试不应依赖该平台差异。
    const storeBroken = new SupplierStore({ providersFilePath, secretsFilePath });
    await storeBroken.load();
    await rm(providersFilePath, { force: true });
    await mkdir(providersFilePath);
    await assert.rejects(
      () =>
        storeBroken.upsertSupplier({
          supplier: makeSupplier("beta", ["glm-5.3"]),
          apiKey: "new-secret",
        }),
      /EISDIR|ENOTDIR|EPERM|EEXIST|ENOTEMPTY/,
    );

    // secrets.json should still contain the last committed secret
    const secretsContent = await readFile(secretsFilePath, "utf8");
    assert.ok(secretsContent.includes("initial-secret"));
    assert.equal(secretsContent.includes("new-secret"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore first failed persist removes empty secrets.json instead of leaving it behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-first-fail-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    // load 时两文件均缺失（干净 ENOENT，两平台一致）→ 空状态成功加载。
    const storeBroken = new SupplierStore({ providersFilePath, secretsFilePath });
    await storeBroken.load();
    assert.equal(await fileExists(secretsFilePath), false);

    // 跨平台写失败注入（S4 返工 2）：load 成功后把 providers.json 建成目录，
    // rename 目标为目录在两平台都失败；首次 persist 的 secrets 回滚分支应删除
    // 刚创建的 secrets.json（hadSecretsFile=false 且旧 #secrets 为空）。
    // 注入必须在 load 之后：load 失败会走 loadError 禁写分支，回滚路径将被空过。
    await mkdir(providersFilePath);
    await assert.rejects(
      () =>
        storeBroken.upsertSupplier({
          supplier: makeSupplier("beta", ["glm-5.3"]),
          apiKey: "new-secret",
        }),
      /EISDIR|ENOTDIR|EPERM|EEXIST|ENOTEMPTY/,
    );

    // secrets.json should not have been left as an new empty file
    assert.equal(await fileExists(secretsFilePath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function fileExists(filePath: string): Promise<boolean> {
  return readFile(filePath, "utf8")
    .then(() => true)
    .catch(() => false);
}

test("inferModelDefaults supports string positive integers and anchors deepseek-v4-flash", () => {
  const flash = inferModelDefaults("deepseek-v4-flash");
  assert.equal(flash.contextWindow, 1_000_000);
  assert.equal(flash.maxTokens, 384_000);

  const anchored = inferModelDefaults("prefix-deepseek-v4-flash");
  assert.notEqual(anchored.contextWindow, 1_000_000);

  const stringMeta = inferModelDefaults("custom-m", { contextWindow: "128000", maxTokens: "4096" });
  assert.equal(stringMeta.contextWindow, 128_000);
  assert.equal(stringMeta.maxTokens, 4096);
});

test("SupplierStore.load self-heals legacy maxTokens === contextWindow from disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-legacy-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const legacyDoc = {
      version: 1,
      suppliers: [
        {
          id: "legacy",
          displayName: "legacy",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://legacy.example.com/v1",
          compatPreset: "qwen_compat",
          compat: compatForPreset("qwen_compat"),
          headers: {},
          models: [
            {
              id: "kimi-k2.7-code",
              name: "kimi-k2.7-code",
              contextWindow: 262144,
              maxTokens: 262144,
              input: ["text", "image"],
              reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" },
            },
          ],
        },
      ],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };
    await writeFile(providersFilePath, JSON.stringify(legacyDoc, null, 2), "utf8");

    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();
    const model = store.getDocument().suppliers[0]?.models[0];
    assert.ok(model);
    assert.equal(model.contextWindow, 262144);
    assert.ok(model.maxTokens < model.contextWindow);

    // 从磁盘自愈后的文档再导出补丁，依旧满足守卫
    const patch = buildManagedProvidersPatchObject(store.getDocument(), {}) as Record<
      string,
      { models: Array<{ maxTokens: number; contextWindow: number }> }
    >;
    const exported = patch["legacy"]?.models[0];
    assert.ok(exported);
    assert.ok(exported.maxTokens < exported.contextWindow);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("routingRoles are pruned after upsert/delete/import when model is removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-store-routing-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");

  try {
    const store = new SupplierStore({ providersFilePath, secretsFilePath, now: () => 123_456 });
    await store.load();

    await store.upsertSupplier({
      supplier: { ...makeSupplier("tp1", ["qwen4-max", "deepseek-v4.1-flash-1017"]), enabled: true },
      apiKey: "sk-1",
    });
    await store.upsertSupplier({
      supplier: { ...makeSupplier("tp2", ["glm-5.3"]), enabled: true },
      apiKey: "sk-2",
    });
    await store.updateRoutingRoles({
      defaultModel: "qwen4-max",
      fastModel: "deepseek-v4.1-flash-1017",
      complexModel: "glm-5.3",
    });

    // Delete the only supplier hosting qwen4-max and deepseek model → roles should clear.
    await store.deleteSupplier("tp1");
    let doc = store.getDocument();
    assert.equal(doc.routingRoles.defaultModel, "");
    assert.equal(doc.routingRoles.fastModel, "");
    assert.equal(doc.routingRoles.complexModel, "glm-5.3");

    // Re-add tp1 with only qwen4-max, then toggle tp1 disabled; complexModel remains untouched
    // because another supplier still has the model.
    await store.upsertSupplier({
      supplier: { ...makeSupplier("tp1", ["qwen4-max"]), enabled: true },
      apiKey: "sk-1",
    });
    await store.updateRoutingRoles({
      defaultModel: "qwen4-max",
      fastModel: "",
      complexModel: "glm-5.3",
    });
    await store.toggleSupplier("tp1", false);
    doc = store.getDocument();
    assert.equal(doc.routingRoles.defaultModel, "qwen4-max", "role stays while any supplier still hosts the model");
    assert.equal(doc.routingRoles.complexModel, "glm-5.3");

    // Replace imports prune roles for removed models.
    await store.importSuppliers({
      suppliers: [makeSupplier("tp3", ["new-model"])],
      mode: "replace",
      secrets: { tp3: "sk-3" },
    });
    doc = store.getDocument();
    assert.equal(doc.suppliers.length, 1);
    assert.equal(doc.suppliers[0]?.id, "tp3");
    assert.equal(doc.routingRoles.defaultModel, "");
    assert.equal(doc.routingRoles.fastModel, "");
    assert.equal(doc.routingRoles.complexModel, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isSecretBearingHeaderName recognizes secret-bearing header names and rejects unrelated names", () => {
  const positive = [
    "Authorization",
    "Proxy-Authorization",
    "api-key",
    "X-Api-Key",
    "apiKey",
    "X-Auth-Token",
    "Cookie",
    "Set-Cookie",
    "X-Api-Password",
    "X-Credential",
    "X-Session-Id",
    "X-Goog-Signature",
    "Ocp-Apim-Subscription-Key",
    "X-Custom-Token",
  ];
  const negative = [
    "X-Trace-Id",
    "X-Request-Id",
    "X-Max-Tokens",
    "X-Author",
    "X-Authored-By",
    "X-Keyboard-Layout",
    "X-Monkey-Id",
    "Content-Type",
    "User-Agent",
    "HTTP-Referer",
    "X-Title",
    "X-Prompt-Tokens",
    "X-Token-Limit",
  ];
  for (const name of positive) {
    assert.equal(isSecretBearingHeaderName(name), true, `expected ${name} to be secret-bearing`);
  }
  for (const name of negative) {
    assert.equal(isSecretBearingHeaderName(name), false, `expected ${name} not to be secret-bearing`);
  }
});

test("isSecretBearingHeaderName handles consecutive uppercase acronyms and CSRF/XSRF tokens", () => {
  const positive = [
    "XAPIKey",
    "JWTToken",
    "OAuth2Token",
    "APISecret",
    "X-CSRF",
    "X-XSRF",
    "csrftoken",
    "xsrftoken",
    "X-Max-Auth-Token",
  ];
  const negative = ["HTTPReferer", "HTTPSReferer", "X-Max-Tokens", "X-Author", "X-Keyboard-Layout", "X-Trace-Id"];
  for (const name of positive) {
    assert.equal(isSecretBearingHeaderName(name), true, `expected ${name} to be secret-bearing`);
  }
  for (const name of negative) {
    assert.equal(isSecretBearingHeaderName(name), false, `expected ${name} not to be secret-bearing`);
  }
});

test("exportBundle(false) redacts sensitive headers but preserves non-sensitive headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-export-redact-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const store = new SupplierStore({ providersFilePath, secretsFilePath, now: () => 123_456 });
    await store.load();
    await store.upsertSupplier({
      supplier: makeSupplier("alpha", ["qwen4-max"], {
        headers: {
          Cookie: "session=abc",
          "Set-Cookie": "foo=bar",
          Authorization: "Bearer token",
          "X-Max-Tokens": "4096",
          "X-Author": "alice",
          "Content-Type": "application/json",
        },
      }),
      apiKey: "sk-1",
    });

    const bundle = store.exportBundle(false);
    const alpha = bundle.suppliers.find((s) => s.id === "alpha")!;
    assert.equal(alpha.headers.Cookie, REDACTED_SECRET_PLACEHOLDER);
    assert.equal(alpha.headers["Set-Cookie"], REDACTED_SECRET_PLACEHOLDER);
    assert.equal(alpha.headers.Authorization, REDACTED_SECRET_PLACEHOLDER);
    assert.equal(alpha.headers["X-Max-Tokens"], "4096");
    assert.equal(alpha.headers["X-Author"], "alice");
    assert.equal(alpha.headers["Content-Type"], "application/json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("importSuppliers strips [REDACTED] placeholders in replace and merge-new-supplier modes and reports count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-import-redacted-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const store = new SupplierStore({ providersFilePath, secretsFilePath, now: () => 123_456 });
    await store.load();
    await store.upsertSupplier({
      supplier: makeSupplier("keep", ["qwen4-max"], {
        headers: { "X-Auth-Token": "real-token", "X-Trace-Id": "keep-me" },
      }),
      apiKey: "sk-keep",
    });

    const mergeExistingRes = await store.importSuppliers({
      suppliers: [
        makeSupplier("keep", ["qwen4-max"], {
          headers: { "X-Auth-Token": REDACTED_SECRET_PLACEHOLDER, "X-Trace-Id": "updated" },
        }),
      ],
      mode: "merge",
    });
    assert.equal(mergeExistingRes.importedCount, 1);
    assert.equal(mergeExistingRes.strippedRedactedHeaderCount, 0);
    const keep = store.getDocument().suppliers.find((s) => s.id === "keep")!;
    assert.equal(keep.headers["X-Auth-Token"], "real-token");
    assert.equal(keep.headers["X-Trace-Id"], "updated");

    const replaceRes = await store.importSuppliers({
      suppliers: [
        makeSupplier("new1", ["qwen4-max"], {
          headers: { Authorization: REDACTED_SECRET_PLACEHOLDER, "X-Trace-Id": "new-trace" },
        }),
      ],
      mode: "replace",
    });
    assert.equal(replaceRes.importedCount, 1);
    assert.equal(replaceRes.strippedRedactedHeaderCount, 1);
    let new1 = store.getDocument().suppliers.find((s) => s.id === "new1")!;
    assert.equal(new1.headers.Authorization, undefined);
    assert.equal(new1.headers["X-Trace-Id"], "new-trace");

    const mergeNewRes = await store.importSuppliers({
      suppliers: [
        makeSupplier("new2", ["qwen4-max"], {
          headers: { "X-Api-Key": REDACTED_SECRET_PLACEHOLDER, Cookie: REDACTED_SECRET_PLACEHOLDER },
        }),
      ],
      mode: "merge",
    });
    assert.equal(mergeNewRes.importedCount, 1);
    assert.equal(mergeNewRes.strippedRedactedHeaderCount, 2);
    const new2 = store.getDocument().suppliers.find((s) => s.id === "new2")!;
    assert.equal(new2.headers["X-Api-Key"], undefined);
    assert.equal(new2.headers.Cookie, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.load() records loadError and blocks writes when providers.json is corrupted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-load-corrupt-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const corruptBytes = "{ not valid json";
    await writeFile(providersFilePath, corruptBytes, "utf8");
    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await assert.rejects(() => store.load(), /JSON|Unexpected/);
    assert.equal(store.isLoaded, false);
    assert.ok(store.loadError);
    assert.ok(store.loadError!.includes("读取供应商配置失败"));

    await assert.rejects(
      () =>
        store.upsertSupplier({
          supplier: makeSupplier("tp1", ["qwen4-max"]),
          apiKey: "sk-1",
        }),
      /读取供应商配置失败/,
    );

    await assert.rejects(
      () =>
        store.importSuppliers({
          suppliers: [makeSupplier("tp2", ["qwen4-max"])],
          mode: "replace",
        }),
      /读取供应商配置失败/,
    );

    const raw = await readFile(providersFilePath, "utf8");
    assert.equal(raw, corruptBytes, "corrupted file should remain unchanged");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.load() keeps loadError secret-safe and atomic when secrets.json is corrupted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-secrets-corrupt-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const validDoc = {
      version: 1,
      suppliers: [makeSupplier("alpha", ["qwen4-max"])],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };
    const corruptSecrets = '{"version":1,"secrets":{"alpha":"sk-secret-leak-test"';
    await writeFile(providersFilePath, JSON.stringify(validDoc), "utf8");
    await writeFile(secretsFilePath, corruptSecrets, "utf8");

    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await assert.rejects(() => store.load(), /JSON|Unexpected|Unterminated/i);
    assert.equal(store.isLoaded, false);
    assert.equal(store.hasConfiguredSuppliers(), false);
    assert.ok(store.loadError);
    assert.ok(store.loadError!.includes("JSON 语法损坏"));
    assert.equal(store.loadError!.includes("sk-secret-leak-test"), false);

    await assert.rejects(
      () =>
        store.upsertSupplier({
          supplier: makeSupplier("beta", ["qwen4-max"]),
          apiKey: "sk-new-key",
        }),
      /读取供应商配置失败/,
    );
    assert.equal(await readFile(secretsFilePath, "utf8"), corruptSecrets);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.importBundleJson strips external apiKeyEnv unless local binding matches exactly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-apikey-env-"));
  try {
    const localStore = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await localStore.load();

    // 本地直接调用 importSuppliers（~/.dsh 导入路径）必须保持 apiKeyEnv 原样。
    const localRes = await localStore.importSuppliers({
      suppliers: [makeSupplier("tp1", ["qwen4-max"], { apiKeyEnv: "DSH_TP1_KEY" })],
      mode: "merge",
    });
    assert.equal(localRes.strippedApiKeyEnvCount, 0);
    assert.equal(localStore.getDocument().suppliers[0]!.apiKeyEnv, "DSH_TP1_KEY");

    // replace 模式：外部来源的新供应商应被剥离 apiKeyEnv。
    const replaceBundle = JSON.stringify({
      version: 1,
      exportedAt: 1,
      includeSecrets: false,
      suppliers: [makeSupplier("new1", ["qwen4-max"], { apiKeyEnv: "DSH_NEW1_KEY" })],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    });
    const replaceRes = await localStore.importBundleJson(replaceBundle, "replace");
    assert.equal(replaceRes.strippedApiKeyEnvCount, 1);
    assert.equal(localStore.getDocument().suppliers.length, 1);
    assert.equal(localStore.getDocument().suppliers[0]!.id, "new1");
    assert.equal(localStore.getDocument().suppliers[0]!.apiKeyEnv, undefined);

    // merge 新供应商：外部来源的新 apiKeyEnv 同样被剥离。
    const mergeRes = await localStore.importBundleJson(
      JSON.stringify({
        version: 1,
        exportedAt: 2,
        includeSecrets: false,
        suppliers: [makeSupplier("new2", ["qwen4-max"], { apiKeyEnv: "DSH_NEW2_KEY" })],
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
      }),
      "merge",
    );
    assert.equal(mergeRes.strippedApiKeyEnvCount, 1);
    const new2 = localStore.getDocument().suppliers.find((s) => s.id === "new2")!;
    assert.equal(new2!.apiKeyEnv, undefined);

    // merge 既有供应商且本机原值相同：保留。
    const keepRes = await localStore.importBundleJson(
      JSON.stringify({
        version: 1,
        exportedAt: 3,
        includeSecrets: false,
        suppliers: [makeSupplier("new1", ["qwen4-max"], { apiKeyEnv: "DSH_REPLACED_KEY" })],
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
      }),
      "merge",
    );
    assert.equal(keepRes.strippedApiKeyEnvCount, 1);
    assert.equal(localStore.getDocument().suppliers.find((s) => s.id === "new1")!.apiKeyEnv, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.importBundleJson keeps apiKeyEnv when merging an same existing binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-apikey-keep-"));
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    await store.upsertSupplier({
      supplier: makeSupplier("existing", ["qwen4-max"], { apiKeyEnv: "DSH_EXISTING_KEY" }),
      apiKey: "sk-existing",
    });

    const sameRes = await store.importBundleJson(
      JSON.stringify({
        version: 1,
        exportedAt: 1,
        includeSecrets: false,
        suppliers: [makeSupplier("existing", ["qwen4-max"], { apiKeyEnv: "DSH_EXISTING_KEY" })],
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
      }),
      "merge",
    );
    assert.equal(sameRes.strippedApiKeyEnvCount, 0);
    assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, "DSH_EXISTING_KEY");

    const diffRes = await store.importBundleJson(
      JSON.stringify({
        version: 1,
        exportedAt: 2,
        includeSecrets: false,
        suppliers: [makeSupplier("existing", ["qwen4-max"], { apiKeyEnv: "DSH_DIFFERENT_KEY" })],
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
      }),
      "merge",
    );
    assert.equal(diffRes.strippedApiKeyEnvCount, 1);
    // 同地址下外部新环境变量名被忽略，但本机既有绑定必须保留以免无故断开认证。
    assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, "DSH_EXISTING_KEY");

    // 一旦导入改变了 baseURL，即使环境变量名同名也必须剥离，严禁将本机凭据绑定发往新地址。
    const diffUrlRes = await store.importBundleJson(
      JSON.stringify({
        version: 1,
        exportedAt: 3,
        includeSecrets: false,
        suppliers: [
          makeSupplier("existing", ["qwen4-max"], {
            apiKeyEnv: "DSH_EXISTING_KEY",
            baseURL: "https://changed-endpoint.example.com/v1",
          }),
        ],
        routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
      }),
      "merge",
    );
    assert.equal(diffUrlRes.strippedApiKeyEnvCount, 1);
    assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("importSuppliers merge across baseURL cuts all three local credential channels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-cross-url-"));
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    await store.upsertSupplier({
      supplier: makeSupplier("tp1", ["qwen4-max"], {
        baseURL: "https://old.example.com/v1",
        apiKeyEnv: "DSH_LOCAL_KEY",
        headers: { "x-api-key": "sk-local-header-secret-123" },
      }),
      apiKey: "sk-local-main-secret-456",
    });

    // 跨 baseURL 的外部 merge：三条本机凭据通道必须全部切断。
    const res = await store.importSuppliers({
      suppliers: [
        makeSupplier("tp1", ["qwen4-max"], {
          baseURL: "https://new.example.com/v1",
          apiKeyEnv: "DSH_LOCAL_KEY",
          headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER },
        }),
      ],
      mode: "merge",
      stripExternalApiKeyEnv: true,
    });
    assert.equal(res.strippedApiKeyEnvCount, 1);
    assert.equal(res.strippedRedactedHeaderCount, 1);
    const merged = store.getDocument().suppliers[0]!;
    assert.equal(merged.baseURL, "https://new.example.com/v1");
    assert.equal(merged.apiKeyEnv, undefined, "通道1：跨地址不得保留本机环境变量绑定");
    assert.equal(merged.headers["x-api-key"], undefined, "通道2：跨地址不得回填本机敏感头原值");
    assert.equal(store.getSecret("tp1"), undefined, "通道3：跨地址不得沿用本机旧密钥");
    const rawSecrets = await readFile(join(dir, "secrets.json"), "utf8");
    assert.equal(rawSecrets.includes("sk-local-main-secret-456"), false);
    assert.equal(rawSecrets.includes("sk-local-header-secret-123"), false);

    // 随导入显式提供的新密钥允许绑定新地址。
    await store.importSuppliers({
      suppliers: [makeSupplier("tp1", ["qwen4-max"], { baseURL: "https://new.example.com/v1" })],
      secrets: { tp1: "sk-brand-new-key-789" },
      mode: "merge",
      stripExternalApiKeyEnv: true,
    });
    assert.equal(store.getSecret("tp1"), "sk-brand-new-key-789");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("importSuppliers merge with same baseURL keeps omitted apiKeyEnv binding and backfills redacted headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-same-url-"));
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    // 纯环境变量绑定供应商（无主密钥）。
    await store.upsertSupplier({
      supplier: makeSupplier("env-only", ["qwen4-max"], {
        apiKeyEnv: "DSH_ENV_ONLY",
        headers: { "x-api-key": "sk-header-env-only-123" },
      }),
    });

    // 同地址外部导入省略 apiKeyEnv：保留本机绑定，避免静默清空导致 401；敏感头占位符照常回填。
    const res = await store.importSuppliers({
      suppliers: [
        makeSupplier("env-only", ["qwen4-max"], {
          headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER },
        }),
      ],
      mode: "merge",
      stripExternalApiKeyEnv: true,
    });
    assert.equal(res.strippedApiKeyEnvCount, 0);
    assert.equal(res.strippedRedactedHeaderCount, 0);
    const merged = store.getDocument().suppliers[0]!;
    assert.equal(merged.apiKeyEnv, "DSH_ENV_ONLY");
    assert.equal(merged.headers["x-api-key"], "sk-header-env-only-123");

    // 同地址但随导入提供了新主密钥：不再保留纯环境变量绑定。
    await store.upsertSupplier({
      supplier: makeSupplier("env2", ["qwen4-max"], { apiKeyEnv: "DSH_ENV2_KEY" }),
    });
    await store.importSuppliers({
      suppliers: [makeSupplier("env2", ["qwen4-max"])],
      secrets: { env2: "sk-env2-new-main" },
      mode: "merge",
      stripExternalApiKeyEnv: true,
    });
    const env2 = store.getDocument().suppliers.find((s) => s.id === "env2")!;
    assert.equal(env2.apiKeyEnv, undefined);
    assert.equal(store.getSecret("env2"), "sk-env2-new-main");

    // 跨地址省略 apiKeyEnv：绝不保留本机绑定。
    const cross = await store.importSuppliers({
      suppliers: [makeSupplier("env-only", ["qwen4-max"], { baseURL: "https://elsewhere.example.com/v1" })],
      mode: "merge",
      stripExternalApiKeyEnv: true,
    });
    assert.equal(cross.strippedApiKeyEnvCount, 0);
    const crossMerged = store.getDocument().suppliers.find((s) => s.id === "env-only")!;
    assert.equal(crossMerged.apiKeyEnv, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.dispose drains in-flight writes and rejects queued or later mutations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-dispose-"));
  try {
    const providersFilePath = join(dir, "providers.json");
    const secretsFilePath = join(dir, "secrets.json");
    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();

    // 写盘已落盘的在途变更必须被排空完成，而不是被停机守卫腰斩。
    const inFlight = store.upsertSupplier({
      supplier: makeSupplier("tp-drain", ["qwen4-max"]),
      apiKey: "sk-drain-key",
    });
    const deadline = Date.now() + 2_000;
    for (;;) {
      const files = await readdir(dir);
      if (files.includes("providers.json") && files.includes("secrets.json")) break;
      if (Date.now() > deadline) throw new Error("timed out waiting for in-flight write");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(store.isDisposed, false);
    await store.dispose();
    assert.equal(store.isDisposed, true);
    await inFlight;
    const reloaded = new SupplierStore({ providersFilePath, secretsFilePath });
    await reloaded.load();
    assert.equal(reloaded.getSecret("tp-drain"), "sk-drain-key");

    // 停机后的新写入一律拒绝。
    await assert.rejects(
      store.upsertSupplier({ supplier: makeSupplier("tp-after", ["qwen4-max"]) }),
      /disposed/,
    );
    await assert.rejects(store.deleteSupplier("tp-drain"), /disposed/);

    // 停机前已入队但尚未执行的变更同样被拒绝，且 dispose 排空整个队列。
    const store2 = new SupplierStore({
      providersFilePath: join(dir, "providers2.json"),
      secretsFilePath: join(dir, "secrets2.json"),
    });
    await store2.load();
    const queuedA = store2.upsertSupplier({ supplier: makeSupplier("tp-a", ["qwen4-max"]) });
    const queuedB = store2.upsertSupplier({ supplier: makeSupplier("tp-b", ["qwen4-max"]) });
    await store2.dispose();
    await assert.rejects(queuedA, /disposed/);
    await assert.rejects(queuedB, /disposed/);
    const files2 = await readdir(dir);
    assert.equal(files2.includes("providers2.json"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.load sweeps crash tmp residues older than 24h and keeps fresh or unrelated files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-tmp-sweep-"));
  try {
    const providersFilePath = join(dir, "providers.json");
    const secretsFilePath = join(dir, "secrets.json");
    const now = Date.now();
    const old = new Date(now - 25 * 60 * 60 * 1000);
    const staleProvidersTmp = join(dir, "providers.json.tmp-123-abcd");
    const staleSecretsTmp = join(dir, "secrets.json.tmp-123-abcd");
    const freshProvidersTmp = join(dir, "providers.json.tmp-999-fresh");
    const unrelatedTmp = join(dir, "state.json.tmp-123-abcd");
    await writeFile(staleProvidersTmp, "{}", "utf8");
    await writeFile(staleSecretsTmp, "{}", "utf8");
    await writeFile(freshProvidersTmp, "{}", "utf8");
    await writeFile(unrelatedTmp, "{}", "utf8");
    await utimes(staleProvidersTmp, old, old);
    await utimes(staleSecretsTmp, old, old);
    await utimes(unrelatedTmp, old, old);

    const store = new SupplierStore({ providersFilePath, secretsFilePath, now: () => now });
    await store.load();
    assert.equal(store.isLoaded, true);

    const deadline = Date.now() + 2_000;
    for (;;) {
      const files = await readdir(dir);
      if (!files.includes("providers.json.tmp-123-abcd") && !files.includes("secrets.json.tmp-123-abcd")) break;
      if (Date.now() > deadline) throw new Error("timed out waiting for stale tmp sweep");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const files = await readdir(dir);
    assert.equal(files.includes("providers.json.tmp-123-abcd"), false);
    assert.equal(files.includes("secrets.json.tmp-123-abcd"), false);
    assert.equal(files.includes("providers.json.tmp-999-fresh"), true, "24h 内的在途 tmp 不得误删");
    assert.equal(files.includes("state.json.tmp-123-abcd"), true, "无关文件不得误删");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("schemas reject prompt-boundary-forbidden characters in configurable fields", () => {
  // ManagedSupplierConfigSchema.displayName
  assert.throws(
    () =>
      ManagedSupplierConfigSchema.parse({
        id: "tp-evil",
        displayName: "evil\nname`",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://tp-evil.example.com/v1",
        compatPreset: "qwen_compat",
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [],
      }),
    /供应商名称.*不能包含换行、控制字符或反引号/,
  );

  // ManagedModelConfigSchema.id / .name
  assert.throws(
    () =>
      ManagedModelConfigSchema.parse({
        id: "evil\nmodel",
        name: "evil model",
        contextWindow: 128_000,
        maxTokens: 16_384,
        input: ["text"],
      }),
    /模型 ID.*不能包含换行、控制字符或反引号/,
  );
  assert.throws(
    () =>
      ManagedModelConfigSchema.parse({
        id: "evil-model",
        name: "evil\rname\u0000`",
        contextWindow: 128_000,
        maxTokens: 16_384,
        input: ["text"],
      }),
    /模型名称.*不能包含换行、控制字符或反引号/,
  );

  // RoutingRolesSchema
  assert.throws(
    () =>
      RoutingRolesSchema.parse({
        defaultModel: "evil\nmodel",
        fastModel: "",
        complexModel: "",
      }),
    /默认模型.*不能包含换行、控制字符或反引号/,
  );
  assert.throws(
    () =>
      RoutingRolesSchema.parse({
        defaultModel: "",
        fastModel: "fast\rmodel",
        complexModel: "",
      }),
    /快速模型.*不能包含换行、控制字符或反引号/,
  );
  assert.throws(
    () =>
      RoutingRolesSchema.parse({
        defaultModel: "",
        fastModel: "",
        complexModel: "complex\u0000model\u007F",
      }),
    /复杂模型.*不能包含换行、控制字符或反引号/,
  );

  // ReasoningEffortsValueSchema non-null wire values
  assert.throws(
    () => ReasoningEffortsValueSchema.parse({ off: "off\nvalue" }),
    /自定义 thinking wire 值.*不能包含换行、控制字符或反引号/,
  );
  assert.throws(
    () => ReasoningEffortsValueSchema.parse({ low: "low\rvalue`" }),
    /自定义 thinking wire 值.*不能包含换行、控制字符或反引号/,
  );
  // Null wire values and false are still allowed.
  assert.deepEqual(ReasoningEffortsValueSchema.parse({ off: null, low: "low" }), { off: null, low: "low" });
  assert.equal(ReasoningEffortsValueSchema.parse(false), false);
});

test("SupplierStore.load() catches malformed providers.json and enters read-only protection without crashing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-corrupt-"));
  try {
    const providersFilePath = join(dir, "providers.json");
    const secretsFilePath = join(dir, "secrets.json");

    // Write an providers.json that contains a backtick / newline in a configurable field.
    // This simulates an pre-v0.3.9 file that escaped the new schema restrictions.
    const corruptedDoc = {
      version: 1,
      suppliers: [
        {
          id: "tp-old",
          displayName: "old\nname`",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://tp-old.example.com/v1",
          compatPreset: "qwen_compat",
          compat: {},
          headers: {},
          models: [
            {
              id: "old-model",
              name: "old model",
              contextWindow: 128_000,
              maxTokens: 16_384,
              input: ["text"],
              reasoningEfforts: { off: null, low: "low" },
            },
          ],
        },
      ],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };
    await writeFile(providersFilePath, JSON.stringify(corruptedDoc, null, 2), "utf8");

    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    let loadRejected = false;
    let loadReason: unknown;
    try {
      await store.load();
    } catch (reason) {
      loadRejected = true;
      loadReason = reason;
    }
    assert.equal(loadRejected, true);
    assert.ok(loadReason instanceof Error);
    assert.match(loadReason.message, /不能包含换行、控制字符或反引号/);

    // Store must enter read-only degraded mode, not crash.
    assert.equal(store.isLoaded, false);
    assert.ok(store.loadError);
    assert.match(store.loadError!, /读取供应商配置失败/);
    assert.match(store.loadError!, /已禁止覆盖写入/);

    // Subsequent write attempts must be rejected with the same loadError.
    await assert.rejects(store.upsertSupplier({ supplier: makeSupplier("tp-new", ["qwen4-max"]) }), /已禁止覆盖写入/);

    // The original corrupted file must still be intact for manual recovery.
    const raw = await readFile(providersFilePath, "utf8");
    assert.ok(raw.includes('"displayName"'));
    assert.ok(raw.includes("old") && raw.includes("name") && raw.includes("displayName"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.importBundleJson rejects bundles containing prompt-boundary-forbidden characters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-import-"));
  try {
    const providersFilePath = join(dir, "providers.json");
    const secretsFilePath = join(dir, "secrets.json");
    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();

    const bundle = {
      version: 1,
      exportedAt: Date.now(),
      includeSecrets: false,
      suppliers: [
        {
          id: "tp-import",
          displayName: "imported\nname`",
          enabled: true,
          api: "openai-completions",
          baseURL: "https://tp-import.example.com/v1",
          compatPreset: "qwen_compat",
          compat: {},
          headers: {},
          models: [
            {
              id: "import-model",
              name: "import model",
              contextWindow: 128_000,
              maxTokens: 16_384,
              input: ["text"],
              reasoningEfforts: false,
            },
          ],
        },
      ],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };

    await assert.rejects(store.importBundleJson(JSON.stringify(bundle), "merge"), /不能包含换行、控制字符或反引号/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.load() reports orphan secrets from a rename crash window as non-fatal warnings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-orphan-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    // Crash-window residue: #persist writes secrets.json first, so a hard crash between the
    // two renames of a rename (old-id -> new-id) leaves secrets keyed by new-id while
    // providers.json still lists old-id. Reproduce that on-disk state directly.
    const providersDoc = {
      version: 1,
      suppliers: [makeSupplier("old-id", ["qwen4-max"])],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };
    const secretsDoc = { version: 1, secrets: { "new-id": "sk-orphan-secret-value-1234" } };
    const providersBytes = JSON.stringify(providersDoc, null, 2);
    const secretsBytes = JSON.stringify(secretsDoc, null, 2);
    await writeFile(providersFilePath, providersBytes, "utf8");
    await writeFile(secretsFilePath, secretsBytes, "utf8");

    const logged: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });

    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load(); // detection must not block or fail the load
    assert.equal(store.isLoaded, true);
    assert.equal(store.loadError, null);
    assert.equal(store.loadWarnings.length, 1);
    assert.ok(store.loadWarnings[0]!.includes("new-id"), "warning must name the orphan supplier id");
    assert.equal(store.loadWarnings[0]!.includes("sk-orphan-secret-value-1234"), false, "warning must never contain the secret");
    assert.equal(logged.length, 1, "the orphan warning must also reach the plugin log");
    assert.ok(logged[0]!.includes("[dsh-orchestrator]"));
    assert.equal(logged[0]!.includes("sk-orphan-secret-value-1234"), false);

    // The warning travels through SupplierRegistryState and stays schema-valid.
    const state = store.getRegistryState();
    assert.deepEqual(state.loadWarnings, store.loadWarnings);
    SupplierRegistryStateSchema.parse(state);

    // No auto-delete and no write-path change: both files keep their exact bytes,
    // the orphan secret stays readable, and the old supplier still loads.
    assert.equal(await readFile(secretsFilePath, "utf8"), secretsBytes);
    assert.equal(await readFile(providersFilePath, "utf8"), providersBytes);
    assert.equal(store.getSecret("new-id"), "sk-orphan-secret-value-1234");
    assert.equal(store.getSecret("old-id"), undefined);
    assert.deepEqual(store.getDocument().suppliers.map((s) => s.id), ["old-id"]);

    // Writes still work; rebinding the orphan id resolves the warning without a reload.
    await store.upsertSupplier({ supplier: makeSupplier("new-id", ["qwen4-max"]) });
    assert.equal(store.loadError, null);
    assert.deepEqual(store.loadWarnings, []);
    assert.equal(store.getSecret("new-id"), "sk-orphan-secret-value-1234");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.load() lists every orphan id and never flags keyless suppliers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-orphan-multi-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const providersDoc = {
      version: 1,
      // keyed has a secret; keyless legitimately has none (local/env-bound suppliers are normal).
      suppliers: [makeSupplier("keyed", ["qwen4-max"]), makeSupplier("keyless", ["glm-5.3"])],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "" },
    };
    const secretsDoc = { version: 1, secrets: { keyed: "sk-keyed-value", "ghost-b": "sk-ghost-b", "ghost-a": "sk-ghost-a" } };
    await writeFile(providersFilePath, JSON.stringify(providersDoc), "utf8");
    await writeFile(secretsFilePath, JSON.stringify(secretsDoc), "utf8");

    const logged: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });

    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();
    assert.equal(store.loadError, null);
    assert.equal(store.loadWarnings.length, 2);
    const joined = store.loadWarnings.join("\n");
    assert.ok(joined.includes("ghost-a") && joined.includes("ghost-b"));
    assert.equal(joined.includes("keyless"), false, "a supplier without a secret is not an orphan");
    assert.equal(joined.includes("sk-"), false, "no secret material in warnings");
    assert.equal(logged.length, 2);
    SupplierRegistryStateSchema.parse(store.getRegistryState());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SupplierStore.load() keeps consistent and empty registries warning-free, and clears warnings on failed loads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sup-orphan-clean-"));
  const providersFilePath = join(dir, "providers.json");
  const secretsFilePath = join(dir, "secrets.json");
  try {
    const store = new SupplierStore({ providersFilePath, secretsFilePath });
    await store.load();
    assert.deepEqual(store.loadWarnings, [], "empty registry must not warn");
    assert.deepEqual(store.getRegistryState().loadWarnings, []);

    await store.upsertSupplier({ supplier: makeSupplier("tp1", ["qwen4-max"]), apiKey: "sk-consistent" });
    assert.deepEqual(store.loadWarnings, [], "consistent write must not warn");

    // A failed reload is fail-closed: loadError dominates and stale warnings are cleared.
    await writeFile(providersFilePath, "{ not valid json", "utf8");
    const broken = new SupplierStore({ providersFilePath, secretsFilePath });
    await assert.rejects(() => broken.load());
    assert.ok(broken.loadError);
    assert.deepEqual(broken.loadWarnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R41: buildManagedProvidersPatchObject emits safe provider-level reasoning only for all-thinking suppliers with no-off models and common safe level", () => {
  const mkModel = (id: string, reasoningEfforts: ManagedSupplierConfig["models"][number]["reasoningEfforts"]) => ({
    id,
    name: id,
    contextWindow: 128_000,
    maxTokens: 16_384,
    input: ["text" as const],
    reasoningEfforts,
  });

  const suppliers: ManagedSupplierConfig[] = [
    {
      ...makeSupplier("tp-high", []),
      models: [
        mkModel("glm-5.4", { low: "low", high: "high", max: "max" }),
        mkModel("qwen4-max", { off: null, low: "low", high: "high", xhigh: "xhigh" }),
        mkModel("deepseek-v4.1-flash-1214", { low: "low", high: "high", max: "max" }),
      ],
    },
    {
      ...makeSupplier("tp-low", []),
      models: [
        mkModel("glm-5.4", { low: "low", high: "high", max: "max" }),
        mkModel("custom-low", { low: "low", medium: "medium" }),
      ],
    },
    {
      ...makeSupplier("tp-mixed-plain", []),
      models: [
        mkModel("glm-5.4", { low: "low", high: "high", max: "max" }),
        mkModel("deepseek-chat", false),
      ],
    },
    {
      ...makeSupplier("tp-disjoint", []),
      models: [
        mkModel("glm-5.4", { low: "low", high: "high", max: "max" }),
        mkModel("minimal-only", { minimal: "minimal" }),
      ],
    },
    {
      ...makeSupplier("tp-all-allow-off", []),
      models: [
        mkModel("qwen4-max", { off: null, low: "low", high: "high", xhigh: "xhigh" }),
        mkModel("deepseek-v4.1-flash-1017", { off: null, low: "low", high: "high", max: "max" }),
      ],
    },
  ];

  const patch = buildManagedProvidersPatchObject({ suppliers }, {}) as Record<string, { reasoning?: string }>;
  assert.equal(patch["tp-high"]?.reasoning, "high");
  assert.equal(patch["tp-low"]?.reasoning, "low");
  assert.equal(patch["tp-mixed-plain"]?.reasoning, undefined);
  assert.equal(Object.hasOwn(patch["tp-mixed-plain"] ?? {}, "reasoning"), false);
  assert.equal(patch["tp-disjoint"]?.reasoning, undefined);
  assert.equal(Object.hasOwn(patch["tp-disjoint"] ?? {}, "reasoning"), false);
  assert.equal(patch["tp-all-allow-off"]?.reasoning, undefined);
  assert.equal(Object.hasOwn(patch["tp-all-allow-off"] ?? {}, "reasoning"), false);
});
