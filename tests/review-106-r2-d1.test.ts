import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServerContribution } from "../index.server.ts";
import { buildManagedSessionPatchOverlay } from "../server/dsh-patch.ts";
import { StateStore } from "../server/state-store.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { importFromLocalDsh } from "../shared/contracts.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";
import { FakePaseo } from "./helpers.ts";

/** 240-O-r2 必修-01：经真实 importFromLocalDsh 入口，跨源剥离旧 apiKeyEnv 时不得把其解析出的 secret 落成新主密钥。 */

const OLD_STORED_KEY = "sk-fake-r2-d1-old-stored-secret";
const ENV_RESOLVED_KEY = "sk-fake-r2-d1-env-resolved-secret";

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

async function writeLocalDshProvider(dshHome: string, providerId: string, baseURL: string, localEnvName: string, credentialKey: string): Promise<void> {
  const webDir = join(dshHome, "profiles", "web");
  await mkdir(webDir, { recursive: true });
  await writeFile(
    join(webDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      `      ${providerId}:`,
      "        displayName: Local Imported Provider",
      `        baseURL: ${baseURL}`,
      `        apiKeyEnv: ${localEnvName}`,
      "        models:",
      "          - id: qwen4-max",
      "            name: Qwen 4 Max",
      "            contextWindow: 1000000",
      "            maxTokens: 262144",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(dshHome, ".credentials.yaml"),
    ["version: 1", "refs:", `  ${credentialKey}: ${ENV_RESOLVED_KEY}`, ""].join("\n"),
    "utf8",
  );
}

async function runLocalImportAcrossOrigins(t: { after: (fn: () => Promise<void>) => void }, existingEnv: string, localEnv: string, credentialKey: string) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r2-d1-local-import-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dataDir = join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  const store = new SupplierStore({
    providersFilePath: join(dataDir, "providers.json"),
    secretsFilePath: join(dataDir, "secrets.json"),
  });
  await store.load();
  const providerId = "tp-r2-local";
  await store.upsertSupplier({
    supplier: makeSupplier(providerId, { baseURL: "https://old-origin.example.com/v1", apiKeyEnv: existingEnv }),
    apiKey: OLD_STORED_KEY,
  });
  const dshHome = join(dir, "dsh-home");
  await writeLocalDshProvider(dshHome, providerId, "https://new-origin.example.com/v1", localEnv, credentialKey);

  const stateStore = new StateStore(join(dir, "state.json"));
  await stateStore.load();
  const rpcs = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const boundaryServer = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS } }),
      subscribe: () => () => undefined,
    }),
    addHook: () => () => undefined,
    handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => {
      rpcs.set(contract.name, handler);
    },
    registerProvider: () => undefined,
    registerUsageSource: () => undefined,
    notifications: { send: async () => ({ status: "sent", notificationId: "r2-d1" }) },
  };
  const cleanupContribution = createServerContribution({
    createDaemonClient: () => ({ switchAgentModelInPlace: async () => undefined, withPaseoApi: async () => undefined, dispose: async () => undefined }) as never,
    supplierStore: store,
    stateStore,
    dshHome,
    recoveryDelaysMs: [60_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: () => ({ schedule: () => undefined, runNow: async () => ({ removed: 0, skipped: 0, probeOk: true }), dispose: () => undefined }),
  })(boundaryServer as never);
  const paseo = new FakePaseo();
  try {
    const handler = rpcs.get(importFromLocalDsh.name);
    assert.ok(handler, "real importFromLocalDsh handler must be registered");
    const result = (await handler!({ mode: "merge" }, { paseo: paseo.asApi() })) as { importedCount: number; registry: { suppliers: Array<{ id: string; baseURL: string; apiKeyEnv?: string }> } };
    assert.equal(result.importedCount, 1);
    const imported = store.getDocument().suppliers.find((supplier) => supplier.id === providerId)!;
    assert.equal(imported.baseURL, "https://new-origin.example.com/v1");
    assert.equal(imported.apiKeyEnv, undefined, "old same-name env binding is stripped cross-origin");
    assert.equal(store.getSecret(providerId), undefined, "env-resolved secret of the stripped old binding must not become the new origin's plaintext master key");
    assert.equal(result.registry.suppliers.find((supplier) => supplier.id === providerId)?.apiKeyEnv, undefined);
    const secretsRaw = await readFile(join(dataDir, "secrets.json"), "utf8");
    assert.equal(secretsRaw.includes(ENV_RESOLVED_KEY), false, "resolved env secret must not be persisted");
    assert.equal(secretsRaw.includes(OLD_STORED_KEY), false, "old stored key must not survive cross-origin");
    const overlay = await buildManagedSessionPatchOverlay({
      routeToken: "r2-d1-route",
      proxyBaseUrl: "http://127.0.0.1:9/v1",
      document: store.getDocument(),
      secrets: store.getSecretsSnapshot(),
      patchDir: join(dir, "patches"),
    });
    const route = overlay.routes.get(providerId);
    assert.ok(route, "route must exist for the imported supplier");
    assert.equal(route!.apiKey, undefined, "routing must not carry an apiKey for the stripped cross-origin binding");
    assert.equal("apiKey" in route!, false);
    assert.equal(route!.stripAuthorization, true, "keyless route strips inbound Authorization instead of sending a key");
  } finally {
    await cleanupContribution();
    stateStore.dispose();
  }
}

test("240-O-r2 必修-01: real importFromLocalDsh cross-origin import drops the env-resolved secret when stripping the same-name apiKeyEnv binding", async (t) => {
  await runLocalImportAcrossOrigins(t, "DSH_FAKE_R2_OLD_ENV", "DSH_FAKE_R2_OLD_ENV", "DSH_FAKE_R2_OLD_ENV");
});

test("240-O-r2 必修-01: Windows env-name comparison is case-insensitive so differently cased same binding is still stripped with its secret", async (t) => {
  if (process.platform !== "win32") return;
  await runLocalImportAcrossOrigins(t, "DSH_FAKE_R2_OLD_ENV", "dsh_fake_r2_old_env", "dsh_fake_r2_old_env");
});
