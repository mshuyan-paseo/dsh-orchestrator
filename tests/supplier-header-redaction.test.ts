import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SupplierStore } from "../server/supplier-store.ts";
import { SupplierRegistryStateSchema } from "../shared/contracts.ts";
import {
  compatForPreset,
  inferModelDefaults,
  REDACTED_SECRET_PLACEHOLDER,
  type ManagedSupplierConfig,
} from "../shared/suppliers.ts";

/**
 * DSH-L1 (fix-r6-20261211): secret-bearing custom headers must never leave the store in plaintext
 * through the public view / registry RPC state, while the edit->save round trip keeps the stored
 * real values via the existing [REDACTED] placeholder backfill.
 */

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

const SECRET_HEADERS = {
  "x-api-key": "sk-header-secret-abc123",
  "X-Auth-Token": "token-secret-def456",
  Authorization: "Bearer auth-secret-ghi789",
  "X-Trace-Id": "trace-visible-001",
};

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
  return { dir, store };
}

test("DSH-L1: getPublicView redacts secret-bearing headers to [REDACTED] and keeps non-secret values", async (t) => {
  const { store } = await makeStore(t, "dsh-l1-public-view-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", { headers: { ...SECRET_HEADERS } }),
    apiKey: "sk-main-secret-zzz999",
  });

  const view = store.getPublicView().find((s) => s.id === "tp1")!;
  assert.ok(view);
  assert.equal(view.headers["x-api-key"], REDACTED_SECRET_PLACEHOLDER);
  assert.equal(view.headers["X-Auth-Token"], REDACTED_SECRET_PLACEHOLDER);
  assert.equal(view.headers.Authorization, REDACTED_SECRET_PLACEHOLDER);
  assert.equal(view.headers["X-Trace-Id"], "trace-visible-001", "non-secret headers stay readable");
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes("sk-header-secret-abc123"), false, "public view must not leak the x-api-key value");
  assert.equal(serialized.includes("token-secret-def456"), false);
  assert.equal(serialized.includes("auth-secret-ghi789"), false);
  assert.equal(serialized.includes("sk-main-secret-zzz999"), false);
  assert.equal(view.hasApiKey, true);

  // The real values remain intact server-side for proxying and persisting.
  assert.equal(store.getDocument().suppliers[0]!.headers["x-api-key"], "sk-header-secret-abc123");
});

test("DSH-L1: getRegistryState redacts secret headers in both suppliers and document and stays schema-valid", async (t) => {
  const { store } = await makeStore(t, "dsh-l1-registry-state-");
  await store.upsertSupplier({ supplier: makeSupplier("tp1", { headers: { ...SECRET_HEADERS } }) });

  const state = store.getRegistryState();
  SupplierRegistryStateSchema.parse(state);
  for (const supplier of [...state.suppliers, ...state.document.suppliers]) {
    assert.equal(supplier.headers["x-api-key"], REDACTED_SECRET_PLACEHOLDER);
    assert.equal(supplier.headers["X-Auth-Token"], REDACTED_SECRET_PLACEHOLDER);
    assert.equal(supplier.headers.Authorization, REDACTED_SECRET_PLACEHOLDER);
    assert.equal(supplier.headers["X-Trace-Id"], "trace-visible-001");
  }
  const serialized = JSON.stringify(state);
  assert.equal(serialized.includes("sk-header-secret-abc123"), false, "registry RPC payload must not leak secret headers");
  assert.equal(serialized.includes("token-secret-def456"), false);
  assert.equal(serialized.includes("auth-secret-ghi789"), false);
  // routingRoles 保留旧三字段并新增独立调度模型字段（默认自动为空）；脱敏不改变任何路由值。
  assert.deepEqual(state.document.routingRoles, { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" });
});

test("DSH-L1: edit->save round trip with [REDACTED] placeholders preserves stored header values", async (t) => {
  const { dir, store } = await makeStore(t, "dsh-l1-roundtrip-");
  await store.upsertSupplier({ supplier: makeSupplier("tp1", { headers: { ...SECRET_HEADERS } }) });

  // Simulate the client editor: headersText is built from the (redacted) public view, parsed back
  // and saved without touching the secret lines.
  const publicView = store.getPublicView().find((s) => s.id === "tp1")!;
  const headersText = Object.entries(publicView.headers).map(([k, v]) => `${k}: ${v}`).join("\n");
  const parsedHeaders: Record<string, string> = {};
  for (const line of headersText.split("\n")) {
    const colon = line.indexOf(":");
    parsedHeaders[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { headers: parsedHeaders }),
  });

  const stored = store.getDocument().suppliers[0]!;
  assert.equal(stored.headers["x-api-key"], "sk-header-secret-abc123", "placeholder must backfill the stored real value");
  assert.equal(stored.headers["X-Auth-Token"], "token-secret-def456");
  assert.equal(stored.headers.Authorization, "Bearer auth-secret-ghi789");
  assert.equal(stored.headers["X-Trace-Id"], "trace-visible-001");
  const rawProviders = await readFile(join(dir, "providers.json"), "utf8");
  assert.equal(rawProviders.includes(REDACTED_SECRET_PLACEHOLDER), false, "placeholder must never be persisted as the real value");

  // Explicitly replacing a secret header value wins over the backfill.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", { headers: { ...parsedHeaders, "x-api-key": "sk-replacement-new-value" } }),
  });
  assert.equal(store.getDocument().suppliers[0]!.headers["x-api-key"], "sk-replacement-new-value");

  // Deleting the secret line removes the header (no silent resurrection).
  const withoutSecret = { ...parsedHeaders };
  delete withoutSecret["x-api-key"];
  await store.upsertSupplier({ previousId: "tp1", supplier: makeSupplier("tp1", { headers: withoutSecret }) });
  assert.equal(store.getDocument().suppliers[0]!.headers["x-api-key"], undefined);
});

test("P4-10: resolveRedactedHeaders is the single origin-based decision function", async () => {
  const mod = (await import("../shared/suppliers.ts")) as Record<string, unknown>;
  const resolve = mod.resolveRedactedHeaders as
    | ((
        previous: { baseURL: string; headers: Readonly<Record<string, string>> } | null,
        next: { baseURL: string; headers: Readonly<Record<string, string>> },
      ) => { headers: Record<string, string>; unresolved: string[] })
    | undefined;
  const sameOrigin = mod.sameUrlOrigin as ((a: string, b: string) => boolean) | undefined;
  assert.equal(typeof resolve, "function", "shared/suppliers.ts must export resolveRedactedHeaders");
  assert.equal(typeof sameOrigin, "function", "shared/suppliers.ts must export sameUrlOrigin");

  const previous = {
    baseURL: "https://a.example.com/v1",
    headers: { "X-Api-Key": "sk-stored-real-value", Authorization: "Bearer stored-auth" },
  };
  // Same origin (path edited): case-insensitive backfill; non-secret values pass through.
  const same = resolve!(previous, {
    baseURL: "https://a.example.com/v2",
    headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, authorization: REDACTED_SECRET_PLACEHOLDER, "X-Trace": "t2" },
  });
  assert.deepEqual(same.headers, { "x-api-key": "sk-stored-real-value", authorization: "Bearer stored-auth", "X-Trace": "t2" });
  assert.deepEqual(same.unresolved, []);

  // Cross origin: never backfill; every secret placeholder is reported unresolved by its given name.
  const cross = resolve!(previous, {
    baseURL: "https://evil.example.net/v1",
    headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, Authorization: REDACTED_SECRET_PLACEHOLDER, "X-Trace": "t2" },
  });
  assert.deepEqual(cross.headers, { "X-Trace": "t2" });
  assert.deepEqual(cross.unresolved, ["x-api-key", "Authorization"]);

  // Explicitly typed values are never overwritten, even cross-origin.
  assert.deepEqual(
    resolve!(previous, { baseURL: "https://evil.example.net/v1", headers: { "x-api-key": "sk-typed-new" } }).headers,
    { "x-api-key": "sk-typed-new" },
  );
  // No previous supplier (new draft): placeholders are unresolved, never kept literally.
  assert.deepEqual(resolve!(null, { baseURL: "https://a.example.com/v1", headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, "X-Trace": "t2" } }), {
    headers: { "X-Trace": "t2" },
    unresolved: ["x-api-key"],
  });
  // Same origin but no stored value / stored value itself a placeholder: unresolved.
  assert.deepEqual(resolve!(previous, { baseURL: "https://a.example.com/v1", headers: { cookie: REDACTED_SECRET_PLACEHOLDER } }).unresolved, ["cookie"]);
  assert.deepEqual(
    resolve!({ baseURL: "https://a.example.com/v1", headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER } }, { baseURL: "https://a.example.com/v1", headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER } }).unresolved,
    ["x-api-key"],
  );
  // Non-secret header names with a literal [REDACTED] value pass through untouched.
  assert.deepEqual(
    resolve!(previous, { baseURL: "https://a.example.com/v1", headers: { "X-Trace": REDACTED_SECRET_PLACEHOLDER } }).headers,
    { "X-Trace": REDACTED_SECRET_PLACEHOLDER },
  );

  // origin = protocol + host + port; path/query are irrelevant; invalid URLs are never "same".
  assert.equal(sameOrigin!("https://a.example.com/v1", "https://a.example.com/v2"), true);
  assert.equal(sameOrigin!("https://a.example.com:443/v1", "https://a.example.com/v2"), true);
  assert.equal(sameOrigin!("http://a.example.com/v1", "https://a.example.com/v1"), false);
  assert.equal(sameOrigin!("https://a.example.com:8443/v1", "https://a.example.com/v1"), false);
  assert.equal(sameOrigin!("https://a.example.com/v1", "https://b.example.com/v1"), false);
  assert.equal(sameOrigin!("not a url", "https://a.example.com/v1"), false);
});

test("P4-10: cross-origin save with placeholders is rejected, names the headers, and persists nothing", async (t) => {
  const { dir, store } = await makeStore(t, "dsh-p4-cross-origin-save-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", {
      baseURL: "https://a.example.com/v1",
      headers: { "x-api-key": "sk-stored-secret-123", "x-trace": "visible" },
    }),
    apiKey: "sk-main-secret-456",
  });
  const providersPath = join(dir, "providers.json");
  const beforeBytes = await readFile(providersPath, "utf8");

  // The editor only ever sees the placeholder; the user changes ONLY the baseURL to another origin.
  const view = store.getPublicView().find((s) => s.id === "tp1")!;
  assert.equal(view.headers["x-api-key"], REDACTED_SECRET_PLACEHOLDER);
  await assert.rejects(
    () =>
      store.upsertSupplier({
        previousId: "tp1",
        supplier: makeSupplier("tp1", {
          baseURL: "https://evil.example.net/v1",
          headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, "x-trace": "visible" },
        }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /x-api-key/, "rejection must name the header that needs re-entry");
      assert.doesNotMatch(err.message, /sk-stored-secret-123/, "rejection must never echo the secret value");
      return true;
    },
  );
  // Nothing persisted: the stored supplier keeps its old origin and real header value.
  assert.equal(await readFile(providersPath, "utf8"), beforeBytes, "rejected save must not touch providers.json");
  const stored = store.getDocument().suppliers[0]!;
  assert.equal(stored.baseURL, "https://a.example.com/v1");
  assert.equal(stored.headers["x-api-key"], "sk-stored-secret-123");
  assert.equal(store.getSecret("tp1"), "sk-main-secret-456");

  // Multiple unresolved placeholders are all listed.
  await assert.rejects(
    () =>
      store.upsertSupplier({
        previousId: "tp1",
        supplier: makeSupplier("tp1", {
          baseURL: "https://evil.example.net/v1",
          headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, Authorization: REDACTED_SECRET_PLACEHOLDER },
        }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /x-api-key/);
      assert.match(err.message, /Authorization/);
      return true;
    },
  );
  assert.equal(await readFile(providersPath, "utf8"), beforeBytes);
});

test("P4-10: same-origin save with a path change still backfills placeholders", async (t) => {
  const { store } = await makeStore(t, "dsh-p4-same-origin-save-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", {
      baseURL: "https://a.example.com/v1",
      headers: { "x-api-key": "sk-stored-secret-123" },
    }),
  });
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", {
      baseURL: "https://a.example.com/v2",
      headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER },
    }),
  });
  const stored = store.getDocument().suppliers[0]!;
  assert.equal(stored.baseURL, "https://a.example.com/v2");
  assert.equal(stored.headers["x-api-key"], "sk-stored-secret-123", "same-origin path edit keeps the stored value");
});

test("240-O R106 D1: cross-origin save without placeholders still requires a new API Key or explicit clear (old keep-on-blank assertion updated)", async (t) => {
  const { store } = await makeStore(t, "dsh-p4-cross-origin-clean-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", {
      baseURL: "https://a.example.com/v1",
      headers: { "x-api-key": "sk-old-header" },
    }),
    apiKey: "sk-main-secret-456",
  });
  // No placeholders in the request, but the stored API Key would otherwise be carried to the new
  // origin while the key input is blank: D1 rejects the save and persists nothing.
  await assert.rejects(
    () =>
      store.upsertSupplier({
        previousId: "tp1",
        supplier: makeSupplier("tp1", {
          baseURL: "https://evil.example.net/v1",
          headers: { "x-api-key": "sk-typed-for-new-origin" },
        }),
      }),
    /修改服务器地址后请重新填写 API Key，或选择清除后再保存/,
  );
  assert.equal(store.getDocument().suppliers[0]!.baseURL, "https://a.example.com/v1");
  assert.equal(store.getSecret("tp1"), "sk-main-secret-456");
  // An explicitly typed new key lets the cross-origin save proceed with the new header value.
  await store.upsertSupplier({
    previousId: "tp1",
    supplier: makeSupplier("tp1", {
      baseURL: "https://evil.example.net/v1",
      headers: { "x-api-key": "sk-typed-for-new-origin" },
    }),
    apiKey: "sk-new-origin-secret-789",
  });
  const stored = store.getDocument().suppliers[0]!;
  assert.equal(stored.baseURL, "https://evil.example.net/v1");
  assert.equal(stored.headers["x-api-key"], "sk-typed-for-new-origin");
  assert.equal(store.getSecret("tp1"), "sk-new-origin-secret-789");
});

test("P4-10: import uses the same origin decision — same-origin path change backfills, cross-origin drops and counts", async (t) => {
  const { store } = await makeStore(t, "dsh-p4-import-origin-");
  await store.upsertSupplier({
    supplier: makeSupplier("tp1", {
      baseURL: "https://a.example.com/v1",
      headers: { "x-api-key": "sk-stored-import-secret" },
    }),
  });

  // External import (stripExternalApiKeyEnv) with a same-origin path edit: unified rule backfills.
  const sameOriginImport = await store.importSuppliers({
    suppliers: [
      makeSupplier("tp1", {
        baseURL: "https://a.example.com/v2",
        headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER },
      }),
    ],
    mode: "merge",
    stripExternalApiKeyEnv: true,
  });
  assert.equal(sameOriginImport.strippedRedactedHeaderCount, 0, "same-origin import must backfill, not strip");
  assert.equal(store.getDocument().suppliers[0]!.headers["x-api-key"], "sk-stored-import-secret");

  // Cross-origin external import: drop + count (existing user-visible semantics kept).
  const crossImport = await store.importSuppliers({
    suppliers: [
      makeSupplier("tp1", {
        baseURL: "https://evil.example.net/v1",
        headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER, "x-trace": "t" },
      }),
    ],
    mode: "merge",
    stripExternalApiKeyEnv: true,
  });
  assert.equal(crossImport.strippedRedactedHeaderCount, 1);
  const crossStored = store.getDocument().suppliers[0]!;
  assert.equal(crossStored.headers["x-api-key"], undefined);
  assert.equal(crossStored.headers["x-trace"], "t");

  // Local-DSH-style import (no strip flag) follows the SAME decision: cross-origin placeholders
  // are dropped and counted instead of silently backfilled.
  await store.upsertSupplier({
    supplier: makeSupplier("tp2", {
      baseURL: "https://a.example.com/v1",
      headers: { "x-api-key": "sk-tp2-secret" },
    }),
  });
  const localCross = await store.importSuppliers({
    suppliers: [
      makeSupplier("tp2", {
        baseURL: "https://evil.example.net/v1",
        headers: { "x-api-key": REDACTED_SECRET_PLACEHOLDER },
      }),
    ],
    mode: "merge",
  });
  assert.equal(localCross.strippedRedactedHeaderCount, 1, "local import must use the same origin decision");
  assert.equal(store.getDocument().suppliers.find((s) => s.id === "tp2")!.headers["x-api-key"], undefined);
});
