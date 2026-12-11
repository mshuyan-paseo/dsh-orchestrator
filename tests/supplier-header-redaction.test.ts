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
  // routingRoles remain untouched for the client role selectors.
  assert.deepEqual(state.document.routingRoles, { defaultModel: "", fastModel: "", complexModel: "" });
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

test("DSH-L1: resolveRedactedRequestHeaders backfills same-origin placeholders and drops unresolvable ones", async (t) => {
  const mod = (await import("../shared/suppliers.ts")) as Record<string, unknown>;
  const resolve = mod.resolveRedactedRequestHeaders as
    | ((headers: Readonly<Record<string, string>>, stored: Readonly<Record<string, string>> | null) => Record<string, string>)
    | undefined;
  assert.equal(typeof resolve, "function", "shared/suppliers.ts must export resolveRedactedRequestHeaders");

  const stored = { "X-Api-Key": "sk-stored-real-value", Authorization: "Bearer stored-auth" };
  // Case-insensitive backfill; non-secret values pass through.
  assert.deepEqual(
    resolve!({ "x-api-key": REDACTED_SECRET_PLACEHOLDER, authorization: REDACTED_SECRET_PLACEHOLDER, "X-Trace": "t2" }, stored),
    { "x-api-key": "sk-stored-real-value", authorization: "Bearer stored-auth", "X-Trace": "t2" },
  );
  // Explicitly typed values are never overwritten.
  assert.deepEqual(
    resolve!({ "x-api-key": "sk-typed-new" }, stored),
    { "x-api-key": "sk-typed-new" },
  );
  // No stored supplier (new draft / cross-origin): placeholders are dropped, never sent literally.
  assert.deepEqual(resolve!({ "x-api-key": REDACTED_SECRET_PLACEHOLDER, "X-Trace": "t2" }, null), { "X-Trace": "t2" });
  // Stored value missing or itself a placeholder: drop.
  assert.deepEqual(resolve!({ cookie: REDACTED_SECRET_PLACEHOLDER }, stored), {});
  assert.deepEqual(resolve!({ "x-api-key": REDACTED_SECRET_PLACEHOLDER }, { "x-api-key": REDACTED_SECRET_PLACEHOLDER }), {});
  // Non-secret header names with a literal [REDACTED] value pass through untouched.
  assert.deepEqual(resolve!({ "X-Trace": REDACTED_SECRET_PLACEHOLDER }, stored), { "X-Trace": REDACTED_SECRET_PLACEHOLDER });
});
