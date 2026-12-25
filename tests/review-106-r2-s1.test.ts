import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fetchUpstreamModels } from "../server/model-fetcher.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { classifyStructuredUpstreamFailure } from "../server/errors.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

/** 240-O-r2 建议-01：保存/导入校验 API Key 头值合法性；历史非法 key 由代理按配置错误隔离不计熔断。 */

const BAD_LEGACY_KEY = "sk-fake-r2-legacy-bad\nkey";

function makeSupplier(id: string, overrides: Partial<ManagedSupplierConfig> = {}): ManagedSupplierConfig {
  const model = inferModelDefaults("qwen4-max");
  return {
    id,
    displayName: id,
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
  const store = new SupplierStore({ providersFilePath: join(dir, "providers.json"), secretsFilePath: join(dir, "secrets.json") });
  await store.load();
  return { dir, store };
}

test("240-O-r2 建议-01: save and imports reject API keys with CR/LF/control/non-Latin-1 characters, persist nothing, and name the API Key without echoing it", async (t) => {
  const { dir, store } = await makeStore(t, "dsh-r2-s1-save-");
  await store.upsertSupplier({ supplier: makeSupplier("baseline", { headers: { "X-Good": "ok" } }), apiKey: "sk-fake-r2-baseline-key" });
  const providersPath = join(dir, "providers.json");
  const secretsPath = join(dir, "secrets.json");
  const beforeProviders = await readFile(providersPath, "utf8");
  const beforeSecrets = await readFile(secretsPath, "utf8");

  const badKeys = [
    "sk-fake-r2-bad\nkey",
    "sk-fake-r2-bad\rkey",
    "sk-fake-r2-bad\u0000key",
    "sk-fake-r2-bad\u0001key",
    "sk-fake-r2-bad\u007fkey",
    "sk-fake-r2-中文key",
    "sk-fake-r2-emoji😀key",
  ];
  for (const [index, badKey] of badKeys.entries()) {
    const id = `bad-key-${index}`;
    await assert.rejects(
      () => store.upsertSupplier({ supplier: makeSupplier(id), apiKey: badKey }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /API Key/);
        assert.equal(err.message.includes("sk-fake-r2-bad"), false, "must not echo the invalid key");
        assert.equal(err.message.includes("中文"), false);
        return true;
      },
      JSON.stringify(badKey),
    );
    assert.equal(await readFile(providersPath, "utf8"), beforeProviders, "rejected key save writes no provider");
    assert.equal(await readFile(secretsPath, "utf8"), beforeSecrets, "rejected key save writes no secret");
    assert.equal(store.getSecret(id), undefined);
  }
  // Editing an existing supplier with an invalid replacement key is rejected with zero writes.
  await assert.rejects(() => store.upsertSupplier({ previousId: "baseline", supplier: makeSupplier("baseline"), apiKey: badKeys[0]! }), /API Key/);
  assert.equal(await readFile(secretsPath, "utf8"), beforeSecrets);
  assert.equal(store.getSecret("baseline"), "sk-fake-r2-baseline-key");

  // importSuppliers (explicit secrets) and importBundleJson both reject invalid keys naming the supplier/API Key.
  await assert.rejects(
    () => store.importSuppliers({ suppliers: [makeSupplier("import-bad")], secrets: { "import-bad": badKeys[0]! }, mode: "merge" }),
    (err: unknown) => err instanceof Error && /API Key/.test(err.message) && err.message.includes("import-bad") && !err.message.includes("sk-fake-r2-bad"),
  );
  const bundle = {
    version: 1,
    exportedAt: 1,
    includeSecrets: true,
    suppliers: [makeSupplier("bundle-bad")],
    secrets: { "bundle-bad": badKeys[2]! },
    routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
  };
  await assert.rejects(() => store.importBundleJson(JSON.stringify(bundle), "merge"), (err: unknown) => err instanceof Error && /API Key/.test(err.message) && err.message.includes("bundle-bad"));
  assert.equal(await readFile(providersPath, "utf8"), beforeProviders);
  assert.equal(await readFile(secretsPath, "utf8"), beforeSecrets);
  assert.deepEqual(store.getDocument().suppliers.map((supplier) => supplier.id), ["baseline"]);

  // Ordinary ASCII and Latin-1 keys remain saveable.
  await store.upsertSupplier({ supplier: makeSupplier("latin1-ok"), apiKey: "sk-fake-r2-latin1-é-ok" });
  assert.equal(store.getSecret("latin1-ok"), "sk-fake-r2-latin1-é-ok");
});

test("240-O-r2 建议-01: legacy persisted invalid API key loads tolerantly but proxy and models fetch isolate it as invalid_upstream_config with failureKind none (never 502/breaker)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r2-s1-legacy-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  let upstreamHits = 0;
  const upstream = createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  try {
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const legacyBaseURL = `http://127.0.0.1:${upstreamPort}/v1`;
  await writeFile(
    join(dir, "providers.json"),
    JSON.stringify({
      version: 1,
      suppliers: [makeSupplier("legacy-bad-key", { baseURL: legacyBaseURL })],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
    }, null, 2),
    "utf8",
  );
  await writeFile(join(dir, "secrets.json"), JSON.stringify({ version: 1, secrets: { "legacy-bad-key": BAD_LEGACY_KEY } }, null, 2), "utf8");
  const store = new SupplierStore({ providersFilePath: join(dir, "providers.json"), secretsFilePath: join(dir, "secrets.json") });
  await store.load();
  assert.equal(store.getDocument().suppliers[0]?.id, "legacy-bad-key", "legacy state with an illegal key remains loadable");
  assert.equal(store.getSecret("legacy-bad-key"), BAD_LEGACY_KEY);

  const proxy = new LocalUpstreamProxy({ now: () => 1_700_002_000_000 });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-r2-badkey", "sess-r2-badkey", new Map([
      ["legacy-bad-key", { baseUrl: legacyBaseURL, apiKey: store.getSecret("legacy-bad-key") }],
    ]));
    const res = await fetch(`${baseUrl}/s/tok-r2-badkey/legacy-bad-key/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 400, "invalid legacy API key is a configuration error, never an upstream 502");
    const payload = (await res.json()) as { error?: { code?: string; message?: string } };
    assert.equal(payload.error?.code, "invalid_upstream_config");
    assert.match(payload.error?.message ?? "", /authorization/i);
    assert.equal((payload.error?.message ?? "").includes("sk-fake-r2-legacy-bad"), false, "error must not echo the key");
    assert.equal(upstreamHits, 0, "nothing may be sent upstream with an illegal final Authorization header");
    const failure = proxy.consumeLatestFailure("sess-r2-badkey", "legacy-bad-key");
    assert.ok(failure);
    assert.equal(failure!.failureKind, "none");
    assert.equal(failure!.httpStatus, 400);
    assert.equal(failure!.rawCode, "invalid_upstream_config");
    assert.match(failure!.rawMessage, /authorization/i);
    assert.equal(failure!.rawMessage.includes("sk-fake-r2-legacy-bad"), false);
    assert.equal(classifyStructuredUpstreamFailure(failure!), "none");
  } finally {
    await proxy.close();
  }
  // Model catalog fetch also isolates a legacy bad key before any transport/timer starts.
  await assert.rejects(
    () => fetchUpstreamModels({ baseURL: legacyBaseURL, apiKey: BAD_LEGACY_KEY, env: {}, timeoutMs: 1_000, retryDelayMs: 0 }),
    (err: unknown) => err instanceof Error && /authorization|请求头/i.test(err.message) && !err.message.includes("sk-fake-r2-legacy-bad"),
  );
  assert.equal(upstreamHits, 0);
  } finally {
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
