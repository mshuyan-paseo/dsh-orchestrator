import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StateStore } from "../server/state-store.ts";
import { buildManagedProvidersPatchObject, SupplierStore } from "../server/supplier-store.ts";
import {
  compatForPreset,
  inferModelDefaults,
  inferOfficialThinkingProfile,
  maskApiKey,
  modelThinkingOptions,
  normalizeReasoningEffortsForDsh,
  reasoningEffortsFromLevels,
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
      supplier: makeSupplier("tp2-renamed", ["glm-5.3"]),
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
      supplier: makeSupplier("alpha", ["qwen4-max", "glm-5.3"]),
      apiKey: "secret-alpha-1111",
    });

    const withoutSecretsJson = JSON.stringify(storeA.exportBundle(false));
    assert.equal(withoutSecretsJson.includes("secret-alpha-1111"), false);
    const withSecretsJson = JSON.stringify(storeA.exportBundle(true));
    assert.equal(withSecretsJson.includes("secret-alpha-1111"), true);

    const storeB = new SupplierStore({
      providersFilePath: join(dir, "b-providers.json"),
      secretsFilePath: join(dir, "b-secrets.json"),
    });
    await storeB.load();
    await storeB.upsertSupplier({
      supplier: makeSupplier("existing", ["deepseek-v4.1-flash-1017"]),
      apiKey: "secret-existing",
    });

    await storeB.importBundleJson(withoutSecretsJson, "merge");
    assert.equal(storeB.hasConfiguredSuppliers(), true);
    assert.equal(storeB.getDocument().suppliers.length, 2);
    assert.equal(storeB.getSecret("alpha"), undefined);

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
  assert.deepEqual(qwen.supportedLevels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(qwen.defaultSelectedLevels, ["off", "low", "high", "xhigh"]);

  const glm54 = inferOfficialThinkingProfile("glm-5.4");
  assert.equal(glm54.supportsReasoning, true);
  assert.ok(glm54.supportedLevels.includes("max"));
  assert.ok(glm54.defaultSelectedLevels.includes("max"));

  const kimi27 = inferOfficialThinkingProfile("kimi-k2.7-code");
  assert.ok(kimi27.supportedLevels.includes("max"));
  assert.ok(kimi27.defaultSelectedLevels.includes("max"));

  const deepseekChat = inferModelDefaults("deepseek-chat");
  assert.equal(deepseekChat.reasoningEfforts, false);
  assert.deepEqual(modelThinkingOptions(deepseekChat), [{ id: "off", label: "关闭 (off)" }]);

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
