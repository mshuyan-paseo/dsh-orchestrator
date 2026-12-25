import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SupplierStore } from "../server/supplier-store.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

/** 240-O R106 D1：跨源改地址时旧密钥/环境变量绑定绝不随保存或导入漂移。 */

const BLANK_CROSS_ORIGIN_MESSAGE = "修改服务器地址后请重新填写 API Key，或选择清除后再保存";
const FAKE_OLD_KEY = "sk-fake-r106-d1-old-secret-0001";
const FAKE_NEW_KEY = "sk-fake-r106-d1-new-secret-0002";

function makeSupplier(id: string, overrides: Partial<ManagedSupplierConfig> = {}): ManagedSupplierConfig {
  const model = inferModelDefaults("qwen4-max");
  return {
    id,
    displayName: `${id}-display`,
    enabled: true,
    api: "openai-completions",
    baseURL: `https://${id}.example.com/v1`,
    compatPreset: "qwen_compat",
    compat: compatForPreset("qwen_compat"),
    headers: {},
    models: [{ id: model.id, name: model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens, input: model.input, reasoningEfforts: model.reasoningEfforts }],
    ...overrides,
  };
}

async function makeStore(t: { after: (fn: () => Promise<void>) => void }, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  return {
    dir,
    store,
    snapshot: async () => ({
      providers: await readFile(join(dir, "providers.json"), "utf8"),
      secrets: await readFile(join(dir, "secrets.json"), "utf8"),
    }),
  };
}

test("240-O R106 D1: cross-origin save with a blank API key is rejected with the exact prompt and persists nothing", async (t) => {
  const { store, snapshot } = await makeStore(t, "dsh-r106-d1-blank-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", { baseURL: "http://a.example.com:8080/v1" }),
    apiKey: FAKE_OLD_KEY,
  });
  const before = await snapshot();
  // protocol change, host change and port change are all cross-origin for sameUrlOrigin.
  for (const nextBaseURL of [
    "https://a.example.com:8080/v1",
    "http://b.example.com:8080/v1",
    "http://a.example.com:9090/v1",
  ]) {
    await assert.rejects(
      () => store.upsertSupplier({ previousId: "tp1", supplier: makeSupplier("tp1", { baseURL: nextBaseURL }) }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, BLANK_CROSS_ORIGIN_MESSAGE, "the prompt must be exactly the user-facing sentence");
        return true;
      },
      nextBaseURL,
    );
    assert.deepEqual(await snapshot(), before, `${nextBaseURL}: rejected save must not write providers.json or secrets.json`);
    assert.equal(store.getDocument().suppliers[0]!.baseURL, "http://a.example.com:8080/v1");
    assert.equal(store.getSecret("tp1"), FAKE_OLD_KEY);
  }
});

test("240-O R106 D1: same-origin path change still reuses the stored API key; cross-origin accepts a new key or explicit clear", async (t) => {
  const { store } = await makeStore(t, "dsh-r106-d1-allowed-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v1" }),
    apiKey: FAKE_OLD_KEY,
  });
  // protocol + host + port identical, path changed: keeping the old key is allowed.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v2/chat" }),
  });
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://a.example.com/v2/chat");
  assert.equal(store.getSecret("tp1"), FAKE_OLD_KEY);
  // default-port normalization is still same origin.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com:443/v2" }),
  });
  assert.equal(store.getSecret("tp1"), FAKE_OLD_KEY);
  // cross-origin with a new key is an explicit replacement and is allowed.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://b.example.com/v1" }),
    apiKey: FAKE_NEW_KEY,
  });
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://b.example.com/v1");
  assert.equal(store.getSecret("tp1"), FAKE_NEW_KEY);
  // cross-origin with the clear marker removes the key instead of carrying it.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v1" }),
    clearApiKey: true,
  });
  assert.equal(store.getSecret("tp1"), undefined);
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://a.example.com/v1");
});

test("240-O R106 D1: renaming the supplier id together with a cross-origin address cannot carry the old key", async (t) => {
  const { store, snapshot } = await makeStore(t, "dsh-r106-d1-rename-");
  await store.upsertSupplier({
    supplier: makeSupplier("old-id", { baseURL: "https://a.example.com/v1" }),
    apiKey: FAKE_OLD_KEY,
  });
  const before = await snapshot();
  await assert.rejects(
    () =>
      store.upsertSupplier({
        previousId: "old-id",
        supplier: makeSupplier("new-id", { baseURL: "https://b.example.com/v1" }),
      }),
    (err: unknown) => err instanceof Error && err.message === BLANK_CROSS_ORIGIN_MESSAGE,
  );
  assert.deepEqual(await snapshot(), before, "simultaneous rename + cross-origin rejection writes nothing");
  assert.equal(store.getDocument().suppliers[0]!.id, "old-id");
  assert.equal(store.getSecret("old-id"), FAKE_OLD_KEY);
  assert.equal(store.getSecret("new-id"), undefined);

  // Renaming while changing origin is allowed when the user supplies a new key; the old secret is removed.
  await store.upsertSupplier({
    previousId: "old-id",
    supplier: makeSupplier("new-id", { baseURL: "https://b.example.com/v1" }),
    apiKey: FAKE_NEW_KEY,
  });
  assert.equal(store.getDocument().suppliers[0]!.id, "new-id");
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://b.example.com/v1");
  assert.equal(store.getSecret("new-id"), FAKE_NEW_KEY);
  assert.equal(store.getSecret("old-id"), undefined);
});

test("240-O R106 D1: apiKeyEnv must be explicitly re-confirmed on cross-origin save, while same-origin path changes keep it", async (t) => {
  const { store, snapshot } = await makeStore(t, "dsh-r106-d1-env-");
  const oldEnv = "DSH_FAKE_R106_D1_OLD_ENV";
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v1", apiKeyEnv: oldEnv }),
  });
  // same origin path edit keeps the binding without any confirmation flag.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v2", apiKeyEnv: oldEnv }),
  });
  assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, oldEnv);

  const before = await snapshot();
  await assert.rejects(
    () =>
      store.upsertSupplier({
        previousId: "tp1",
        supplier: makeSupplier("tp1", { baseURL: "https://b.example.com/v1", apiKeyEnv: oldEnv }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /apiKeyEnv|环境变量/);
      assert.ok(err.message.includes(oldEnv), "must name the variable that needs re-confirmation");
      assert.match(err.message, /重新填写|重新确认/);
      assert.match(err.message, /清除/);
      assert.doesNotMatch(err.message, /sk-fake/);
      return true;
    },
  );
  assert.deepEqual(await snapshot(), before, "unconfirmed apiKeyEnv rejection writes nothing");
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://a.example.com/v2");
  assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, oldEnv);

  // Clearing the field drops the binding.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://b.example.com/v1" }),
  });
  assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, undefined);
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://b.example.com/v1");

  // Re-entering (explicitly confirming) the same env name for the new origin is allowed.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v1", apiKeyEnv: oldEnv }),
  });
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://b.example.com/v1", apiKeyEnv: oldEnv }),
    confirmApiKeyEnv: true,
  });
  assert.equal(store.getDocument().suppliers[0]!.apiKeyEnv, oldEnv);
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://b.example.com/v1");

  // Renaming id together with a cross-origin address follows the same confirmation rule.
  await assert.rejects(
    () =>
      store.upsertSupplier({
        previousId: "tp1",
        supplier: makeSupplier("renamed-env", { baseURL: "https://c.example.com/v1", apiKeyEnv: oldEnv }),
      }),
    new RegExp(oldEnv),
  );
  assert.equal(store.getSecret("renamed-env"), undefined);
});

test("240-O R106 D1: local and external imports never carry a stored key or env binding to a new origin", async (t) => {
  const { store, snapshot } = await makeStore(t, "dsh-r106-d1-import-");
  const oldEnv = "DSH_FAKE_R106_D1_IMPORT_ENV";
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v1", apiKeyEnv: oldEnv }),
    apiKey: FAKE_OLD_KEY,
  });

  // Local-DSH style import (no strip flag), same id, cross-origin, no incoming secret: drop the old key.
  const localCross = await store.importSuppliers({
    suppliers: [makeSupplier("tp1", { baseURL: "https://b.example.com/v1", apiKeyEnv: oldEnv })],
    mode: "merge",
  });
  assert.equal(localCross.strippedApiKeyEnvCount, 1, "old env binding must be stripped on cross-origin local import");
  const afterLocal = store.getDocument().suppliers.find((s) => s.id === "tp1")!;
  assert.equal(afterLocal.baseURL, "https://b.example.com/v1");
  assert.equal(afterLocal.apiKeyEnv, undefined);
  assert.equal(store.getSecret("tp1"), undefined, "stored key must never survive a cross-origin import without a new secret");

  // Same-origin path change through external import legitimately keeps the stored key for that origin.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://a.example.com/v1", apiKeyEnv: oldEnv }),
    apiKey: FAKE_OLD_KEY,
    confirmApiKeyEnv: true,
  });
  await store.importSuppliers({
    suppliers: [makeSupplier("tp1", { baseURL: "https://a.example.com/v2" })],
    mode: "merge",
    stripExternalApiKeyEnv: true,
  });
  assert.equal(store.getSecret("tp1"), FAKE_OLD_KEY, "same-origin path change import still reuses the stored key");
  assert.equal(store.getDocument().suppliers.find((s) => s.id === "tp1")!.apiKeyEnv, oldEnv, "same-origin path change keeps the env binding");

  // External bundle with a brand-new explicit secret for a cross-origin address is allowed.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { baseURL: "https://b.example.com/v1" }),
    apiKey: FAKE_NEW_KEY,
    clearApiKey: false,
  });
  assert.equal(store.getSecret("tp1"), FAKE_NEW_KEY);
  assert.equal(store.getDocument().suppliers.find((s) => s.id === "tp1")!.baseURL, "https://b.example.com/v1");

  await store.deleteSupplier("tp1");
  const empty = await snapshot();
  assert.ok(empty.providers.includes("\"suppliers\": []"));
});
