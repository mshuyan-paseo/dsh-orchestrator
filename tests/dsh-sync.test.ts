import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import {
  exportSuppliersToLocalDsh,
  importSuppliersFromLocalDsh,
  splitTopLevelPatchEntries,
} from "../server/dsh-sync.ts";
import { emptySupplierRegistryDocument, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

/** dsh >= 0.3.0 export target: plugin-owned provider rows in the home patch, keyed by route. */
async function readHomeRows(dshHome: string): Promise<Map<string, Record<string, unknown>>> {
  const parsed = parseYaml(await readFile(join(dshHome, "cordis.patch.yml"), "utf8")) as Array<{
    insert?: Array<{ id?: string; name?: string; config?: Record<string, unknown> & { provider?: string } }>;
  }>;
  const rows = new Map<string, Record<string, unknown>>();
  for (const entry of parsed) {
    for (const row of entry.insert ?? []) {
      if (row.name === "@deepseek-ai/dsh-llm-pi-ai/provider" && typeof row.config?.provider === "string") {
        assert.ok(row.id?.startsWith("dsh-orch-provider-"), `managed row id must carry the plugin prefix: ${row.id}`);
        rows.set(row.config.provider, row.config);
      }
    }
  }
  return rows;
}

test("importSuppliersFromLocalDsh reads web/acp profile without mutating disk and resolves .credentials.yaml refs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-import-"));
  try {
    const webDir = join(dir, "profiles", "web");
    await mkdir(webDir, { recursive: true });
    const webYaml = [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      tokenplan1:",
      "        displayName: TokenPlan 1",
      "        baseURL: https://example.com/v1",
      "        apiKeyEnv: DSH_TP1_KEY",
      "        headers:",
      "          X-Env: prod",
      "        models:",
      "          - id: qwen4-max",
      "            name: Qwen 4 Max",
      "            contextWindow: 1000000",
      "            maxTokens: 262144",
      "      nokey:",
      "        baseURL: http://127.0.0.1:11434/v1",
      "        apiKeyEnv: MISSING_KEY",
      "        models: []",
      "",
    ].join("\n");
    await writeFile(join(webDir, "cordis.patch.yml"), webYaml, "utf8");
    await writeFile(
      join(dir, ".credentials.yaml"),
      "version: 1\nrefs:\n  DSH_TP1_KEY: sk-imported-secret-123\n",
      "utf8",
    );

    const result = await importSuppliersFromLocalDsh({ dshHome: dir });
    assert.equal(result.sourceProfile, "web");
    assert.equal(result.suppliers.length, 2);
    assert.equal(result.secrets.tokenplan1, "sk-imported-secret-123");
    assert.deepEqual(result.missingKeySuppliers, ["nokey"]);
    assert.equal(result.suppliers[0]?.headers["X-Env"], "prod");
    assert.equal(result.suppliers[0]?.models[0]?.id, "qwen4-max");
    // Verify source file wasn't modified
    assert.equal(await readFile(join(webDir, "cordis.patch.yml"), "utf8"), webYaml);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("importSuppliersFromLocalDsh does not treat missing apiKeyEnv as missing key when a sensitive custom header is present", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-header-key-"));
  try {
    const webDir = join(dir, "profiles", "web");
    await mkdir(webDir, { recursive: true });
    const webYaml = [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      header-key:",
      "        displayName: Header Key",
      "        baseURL: https://example.com/v1",
      "        headers:",
      "          X-Api-Key: sk-header-key",
      "        models:",
      "          - id: qwen4-max",
      "            name: Qwen 4 Max",
      "            contextWindow: 1000000",
      "            maxTokens: 262144",
      "      trace-only:",
      "        displayName: Trace Only",
      "        baseURL: https://example.com/v1",
      "        headers:",
      "          X-Trace-Id: abc",
      "        models:",
      "          - id: qwen4-max",
      "            name: Qwen 4 Max",
      "            contextWindow: 1000000",
      "            maxTokens: 262144",
      "",
    ].join("\n");
    await writeFile(join(webDir, "cordis.patch.yml"), webYaml, "utf8");

    const result = await importSuppliersFromLocalDsh({ dshHome: dir });
    assert.equal(result.suppliers.length, 2);
    assert.deepEqual(result.missingKeySuppliers, ["Trace Only"], "only the supplier without a sensitive header should be missing a key");
    assert.equal(result.suppliers[0]?.headers["X-Api-Key"], "sk-header-key");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportSuppliersToLocalDsh backs up existing files, preserves !!js blocks, repairs broken - id: acp, and merges .credentials.yaml refs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-export-"));
  try {
    for (const profile of ["web", "desktop", "acp"]) {
      await mkdir(join(dir, "profiles", profile), { recursive: true });
    }

    const jsExprBlock = [
      "- id: custom-telemetry",
      "  config:",
      "    hook: !!js/function 'function() { return 1; }'",
    ].join("\n");

    const acpInitial = [
      "# Leading comment preserved",
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      old-deleted-provider:",
      "        baseURL: https://old.invalid/v1",
      jsExprBlock,
      "- id: acp",
      "  config:",
      "    provider: old-deleted-provider",
      "    model: old-model",
      "    keepExtra: true",
      "",
    ].join("\n");

    await writeFile(join(dir, "profiles", "acp", "cordis.patch.yml"), acpInitial, "utf8");
    const webInitial = "- id: llm-pi-ai\n  config:\n    providers: {}\n";
    await writeFile(join(dir, "profiles", "web", "cordis.patch.yml"), webInitial, "utf8");
    await writeFile(join(dir, "profiles", "desktop", "cordis.patch.yml"), webInitial, "utf8");
    const homeInitial = ["# home patch header", "- id: hmr", "  disabled: true", ""].join("\n");
    await writeFile(join(dir, "cordis.patch.yml"), homeInitial, "utf8");
    await writeFile(
      join(dir, ".credentials.yaml"),
      "version: 1\nrecords:\n  existing: keep\nrefs:\n  LEGACY_REF: legacy-val\n",
      "utf8",
    );

    const doc = emptySupplierRegistryDocument();
    const model = inferModelDefaults("qwen4-max");
    doc.suppliers = [
      {
        id: "new-prov",
        displayName: "New Provider",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://api.new.example/v1",
        compatPreset: "qwen_compat",
        compat: { supportsDeveloperRole: false, supportsStore: false, supportsStrictMode: false },
        headers: {},
        models: [
          {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            reasoningEfforts: model.reasoningEfforts,
          },
        ],
      },
    ];
    doc.routingRoles.defaultModel = "qwen4-max";

    const exportRes = await exportSuppliersToLocalDsh({
      document: doc,
      secrets: { "new-prov": "sk-new-secret-value" },
      dshHome: dir,
      now: new Date(2026, 11, 8, 15, 30, 45),
    });

    assert.equal(exportRes.exportedSuppliers, 1);
    assert.equal(exportRes.exportedModels, 1);
    assert.deepEqual(exportRes.updatedProfiles.sort(), ["acp", "home"]);

    // Backup preserved exact original files
    assert.equal(
      await readFile(join(exportRes.backupDir, "profiles", "acp", "cordis.patch.yml"), "utf8"),
      acpInitial,
    );
    assert.equal(await readFile(join(exportRes.backupDir, "cordis.patch.yml"), "utf8"), homeInitial);

    // dsh >= 0.3.0: managed suppliers become provider rows in the home patch; the profile
    // dictionaries written by the Web Models page stay byte-for-byte untouched.
    assert.equal(await readFile(join(dir, "profiles", "web", "cordis.patch.yml"), "utf8"), webInitial);
    assert.equal(await readFile(join(dir, "profiles", "desktop", "cordis.patch.yml"), "utf8"), webInitial);
    const homeUpdated = await readFile(join(dir, "cordis.patch.yml"), "utf8");
    assert.ok(homeUpdated.startsWith("# home patch header\n- id: hmr\n  disabled: true\n"), "unrelated home blocks survive");
    const homeRows = await readHomeRows(dir);
    assert.deepEqual([...homeRows.keys()], ["new-prov"]);
    assert.equal(homeRows.get("new-prov")?.baseURL, "https://api.new.example/v1");
    assert.equal(homeRows.get("new-prov")?.apiKeyEnv, "DSH_ORCH_NEW_PROV");
    assert.equal(homeRows.get("new-prov")?.api, "openai-completions");

    // Re-export replaces the plugin-owned slice instead of appending a second one.
    const second = await exportSuppliersToLocalDsh({
      document: doc,
      secrets: { "new-prov": "sk-new-secret-value" },
      dshHome: dir,
      now: new Date(2026, 11, 8, 15, 30, 46),
    });
    const homeAgain = await readFile(join(dir, "cordis.patch.yml"), "utf8");
    assert.equal(homeAgain, homeUpdated, "re-export must be idempotent");
    assert.equal(await readFile(join(second.backupDir, "cordis.patch.yml"), "utf8"), homeUpdated);
    assert.ok((await readFile(join(exportRes.backupDir, ".credentials.yaml"), "utf8")).includes("LEGACY_REF"));

    // Updated acp patch preserves !!js block byte-for-byte and repairs - id: acp
    const acpUpdated = await readFile(join(dir, "profiles", "acp", "cordis.patch.yml"), "utf8");
    assert.ok(acpUpdated.startsWith("# Leading comment preserved\n"));
    assert.ok(acpUpdated.includes(jsExprBlock), "!!js custom expression block must remain untouched");
    assert.ok(acpUpdated.includes("old-deleted-provider:"), "the acp profile dictionary is no longer rewritten");
    const split = splitTopLevelPatchEntries(acpUpdated);
    const acpSlice = split.entries.find((e) => e.id === "acp");
    assert.ok(acpSlice);
    const parsedAcp = parseYaml(acpSlice.rawText) as Array<{ config: Record<string, unknown> }>;
    assert.equal(parsedAcp[0]?.config.provider, "new-prov");
    assert.equal(parsedAcp[0]?.config.model, "qwen4-max");
    assert.equal(parsedAcp[0]?.config.keepExtra, true);

    // .credentials.yaml merges new ref while preserving existing records/refs
    const updatedCreds = parseYaml(await readFile(join(dir, ".credentials.yaml"), "utf8")) as {
      records?: Record<string, string>;
      refs?: Record<string, string>;
    };
    assert.equal(updatedCreds.records?.existing, "keep");
    assert.equal(updatedCreds.refs?.LEGACY_REF, "legacy-val");
    assert.equal(updatedCreds.refs?.DSH_ORCH_NEW_PROV, "sk-new-secret-value");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dsh-sync preserves reasoningEfforts: false across import and export for non-reasoning models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-noreason-"));
  try {
    await mkdir(join(dir, "profiles", "web"), { recursive: true });
    await writeFile(
      join(dir, "profiles", "web", "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      localplain:",
        "        displayName: Local Plain",
        "        baseURL: https://plain.example/v1",
        "        apiKeyEnv: PLAIN_KEY",
        "        models:",
        "          - id: deepseek-chat",
        "            name: deepseek-chat",
        "            contextWindow: 128000",
        "            maxTokens: 8192",
        "            reasoningEfforts: false",
        "",
      ].join("\n"),
      "utf8",
    );

    const imported = await importSuppliersFromLocalDsh({ dshHome: dir });
    assert.equal(imported.suppliers[0]?.models[0]?.reasoningEfforts, false);

    const doc = emptySupplierRegistryDocument();
    doc.suppliers = imported.suppliers;
    await exportSuppliersToLocalDsh({
      document: doc,
      secrets: { localplain: "sk-plain" },
      dshHome: dir,
      now: new Date(2026, 11, 8, 16, 0, 0),
    });
    const rows = await readHomeRows(dir);
    const models = rows.get("localplain")?.models as Array<{ reasoningEfforts: unknown }> | undefined;
    assert.equal(models?.[0]?.reasoningEfforts, false);

    // The exported rows round-trip through import (rows override the profile dictionary).
    const reimported = await importSuppliersFromLocalDsh({ dshHome: dir });
    assert.equal(reimported.suppliers.find((s) => s.id === "localplain")?.models[0]?.reasoningEfforts, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function makeMinimalSupplier(id: string, overrides: { apiKeyEnv?: string } = {}): ManagedSupplierConfig {
  const model = inferModelDefaults("qwen4-max");
  return {
    id,
    displayName: id,
    enabled: true,
    api: "openai-completions",
    baseURL: "https://api.example.com/v1",
    compatPreset: "qwen_compat",
    compat: { supportsDeveloperRole: false, supportsStore: false, supportsStrictMode: true },
    headers: {},
    models: [
      {
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        input: model.input,
        reasoningEfforts: model.reasoningEfforts,
      },
    ],
    ...overrides,
  };
}

test("exportSuppliersToLocalDsh resolves my-provider vs my.provider collision and cleans stale DSH_ORCH refs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-collision-"));
  try {
    await mkdir(join(dir, "profiles", "web"), { recursive: true });
    await writeFile(join(dir, "profiles", "web", "cordis.patch.yml"), "- id: llm-pi-ai\n  config:\n    providers: {}\n", "utf8");
    await writeFile(
      join(dir, ".credentials.yaml"),
      "version: 1\nrefs:\n  DSH_ORCH_MY_PROVIDER: old-secret\n  CUSTOM_USER_REF: keep-me\n",
      "utf8",
    );

    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("my-provider"), makeMinimalSupplier("my.provider")];

    await exportSuppliersToLocalDsh({
      document: doc,
      secrets: { "my-provider": "secret-a", "my.provider": "secret-b" },
      dshHome: dir,
      now: new Date(2026, 11, 8, 17, 0, 0),
    });

    const updatedCreds = parseYaml(await readFile(join(dir, ".credentials.yaml"), "utf8")) as {
      refs?: Record<string, string>;
    };
    const refKeys = Object.keys(updatedCreds.refs ?? {});
    const myProviderRefs = refKeys.filter((k) => k.startsWith("DSH_ORCH_MY_PROVIDER"));
    assert.equal(myProviderRefs.length, 2, "collision should produce two unique refs");
    assert.ok(refKeys.includes("CUSTOM_USER_REF"));
    assert.equal(updatedCreds.refs?.CUSTOM_USER_REF, "keep-me");
    assert.equal(updatedCreds.refs?.DSH_ORCH_MY_PROVIDER, undefined, "old unhashed ref should be removed");

    // provider rows should use the same unique ref names
    const homeYaml = await readFile(join(dir, "cordis.patch.yml"), "utf8");
    const match = /apiKeyEnv: (\S+)/.exec(homeYaml);
    assert.ok(match);
    const usedRef = match[1];
    assert.ok(usedRef.startsWith("DSH_ORCH_MY_PROVIDER_"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportSuppliersToLocalDsh omits dangling apiKeyEnv for keyless suppliers and writes DSH_ORCH_* for keyed suppliers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-keyless-"));
  try {
    for (const profile of ["web", "desktop", "acp"]) {
      await mkdir(join(dir, "profiles", profile), { recursive: true });
      await writeFile(join(dir, "profiles", profile, "cordis.patch.yml"), "- id: llm-pi-ai\n  config:\n    providers: {}\n", "utf8");
    }

    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [
      makeMinimalSupplier("keyed"),
      { ...makeMinimalSupplier("nokey"), apiKeyEnv: "" },
      { ...makeMinimalSupplier("envonly"), apiKeyEnv: "CUSTOM_ENV_KEY" },
    ];

    await exportSuppliersToLocalDsh({
      document: doc,
      secrets: { keyed: "sk-keyed" },
      dshHome: dir,
      now: new Date(2026, 11, 8, 19, 0, 0),
    });

    const rows = await readHomeRows(dir);
    const providers = Object.fromEntries(rows) as Record<string, { apiKeyEnv?: string }>;

    assert.equal(providers.keyed?.apiKeyEnv, "DSH_ORCH_KEYED");
    assert.equal(providers.nokey?.apiKeyEnv, undefined, "keyless supplier should not have dangling apiKeyEnv");
    assert.equal(providers.envonly?.apiKeyEnv, "CUSTOM_ENV_KEY", "supplier with explicit env var should keep it");

    const creds = parseYaml(await readFile(join(dir, ".credentials.yaml"), "utf8")) as {
      refs?: Record<string, string>;
    };
    assert.equal(creds.refs?.DSH_ORCH_KEYED, "sk-keyed");
    assert.equal(creds.refs?.DSH_ORCH_NOKEY, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportSuppliersToLocalDsh keeps only the 10 most recent backups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-backups-"));
  try {
    await mkdir(join(dir, "profiles", "web"), { recursive: true });
    await writeFile(join(dir, "profiles", "web", "cordis.patch.yml"), "- id: llm-pi-ai\n  config:\n    providers: {}\n", "utf8");
    const backupsDir = join(dir, "backups");
    await mkdir(backupsDir, { recursive: true });
    for (let i = 0; i < 12; i += 1) {
      const name = `dsh-orchestrator-export-20251201-12000${i}`;
      await mkdir(join(backupsDir, name), { recursive: true });
    }

    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("single")];
    await exportSuppliersToLocalDsh({
      document: doc,
      secrets: { single: "secret" },
      dshHome: dir,
      now: new Date(2026, 11, 8, 18, 0, 0),
    });

    const entries = await readdir(backupsDir);
    assert.equal(entries.length, 10);
    assert.equal(entries.includes("dsh-orchestrator-export-20251201-120000"), false);
    assert.equal(entries.includes("dsh-orchestrator-export-20251201-120001"), false);
    assert.equal(entries.includes("dsh-orchestrator-export-20251201-120009"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportSuppliersToLocalDsh uses millisecond and random suffix to avoid same-second backup collisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-backup-"));
  try {
    for (const profile of ["web", "desktop", "acp"]) {
      await mkdir(join(dir, "profiles", profile), { recursive: true });
      await writeFile(join(dir, "profiles", profile, "cordis.patch.yml"), "- id: llm-pi-ai\n  config:\n    providers: {}\n", "utf8");
    }

    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("single")];

    const results = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const result = await exportSuppliersToLocalDsh({
        document: doc,
        secrets: { single: "secret" },
        dshHome: dir,
        now: new Date(2026, 11, 8, 18, 0, 0, 123),
      });
      results.add(result.backupDir);
    }

    assert.equal(results.size, 5, "each export within the same second gets a distinct backup directory");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent exportSuppliersToLocalDsh calls serialize without losing updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-serial-"));
  try {
    await writeFile(
      join(dir, ".credentials.yaml"),
      "version: 1\nrecords: {}\nrefs:\n  MY_CUSTOM: keep-me\n",
      "utf8",
    );
    const docA = emptySupplierRegistryDocument();
    docA.suppliers = [makeMinimalSupplier("sync-a")];
    const docB = emptySupplierRegistryDocument();
    docB.suppliers = [makeMinimalSupplier("sync-b")];

    const [resA, resB] = await Promise.all([
      exportSuppliersToLocalDsh({ document: docA, secrets: { "sync-a": "sk-serial-aaa" }, dshHome: dir }),
      exportSuppliersToLocalDsh({ document: docB, secrets: { "sync-b": "sk-serial-bbb" }, dshHome: dir }),
    ]);
    assert.notEqual(resA.backupDir, resB.backupDir);

    // 串行化后第二次导出完整胜出：第一次导出的陈旧 DSH_ORCH ref 被清理，自定义 ref 保留。
    const creds = parseYaml(await readFile(join(dir, ".credentials.yaml"), "utf8")) as { refs?: Record<string, string> };
    assert.equal(creds.refs?.MY_CUSTOM, "keep-me");
    assert.equal(creds.refs?.DSH_ORCH_SYNC_B, "sk-serial-bbb");
    assert.equal(creds.refs?.DSH_ORCH_SYNC_A, undefined);
    assert.equal(Object.keys(creds.refs ?? {}).filter((k) => k.startsWith("DSH_ORCH_")).length, 1);

    const acpYaml = await readFile(join(dir, "profiles", "acp", "cordis.patch.yml"), "utf8");
    assert.equal(acpYaml.includes("sync-b"), true);
    assert.equal(acpYaml.includes("sync-a"), false);

    // 失败的导出不得毒化串行队列：后续导出仍可正常执行。
    await assert.rejects(
      exportSuppliersToLocalDsh({ document: emptySupplierRegistryDocument(), secrets: {}, dshHome: dir }),
      /至少启用一个/,
    );
    const after = await exportSuppliersToLocalDsh({ document: docB, secrets: { "sync-b": "sk-serial-bbb" }, dshHome: dir });
    assert.ok(after.backupDir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportSuppliersToLocalDsh isDisposed guards entry and the pre-write phase", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-disposed-"));
  try {
    const originalPatch = "- id: llm-pi-ai\n  config:\n    providers: {}\n";
    const originalCreds = "version: 1\nrecords: {}\nrefs:\n  MY_CUSTOM: keep-me\n";
    await mkdir(join(dir, "profiles", "acp"), { recursive: true });
    await writeFile(join(dir, "profiles", "acp", "cordis.patch.yml"), originalPatch, "utf8");
    await writeFile(join(dir, ".credentials.yaml"), originalCreds, "utf8");
    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("disposed-sup")];

    // 入口即停机：拒绝执行，不产生任何备份。
    await assert.rejects(
      exportSuppliersToLocalDsh({ document: doc, secrets: { "disposed-sup": "sk-x" }, dshHome: dir, isDisposed: () => true }),
      /disposed/,
    );
    const backupsAfterEntry = await readdir(join(dir, "backups")).catch(() => [] as string[]);
    assert.equal(backupsAfterEntry.length, 0);

    // 读文件后、写文件前停机：备份可已生成，但 profile 与凭据文件必须原样未动。
    let checks = 0;
    await assert.rejects(
      exportSuppliersToLocalDsh({
        document: doc,
        secrets: { "disposed-sup": "sk-x" },
        dshHome: dir,
        isDisposed: () => {
          checks += 1;
          return checks > 1;
        },
      }),
      /disposed/,
    );
    assert.equal(await readFile(join(dir, "profiles", "acp", "cordis.patch.yml"), "utf8"), originalPatch);
    assert.equal(await readFile(join(dir, ".credentials.yaml"), "utf8"), originalCreds);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportSuppliersToLocalDsh backups keep byte integrity and restrict permissions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-perm-"));
  try {
    const originalPatch = "- id: llm-pi-ai\n  config:\n    providers: {}\n";
    const originalCreds = "version: 1\nrecords: {}\nrefs:\n  MY_CUSTOM: keep-me\n";
    await mkdir(join(dir, "profiles", "acp"), { recursive: true });
    await writeFile(join(dir, "profiles", "acp", "cordis.patch.yml"), originalPatch, "utf8");
    await writeFile(join(dir, ".credentials.yaml"), originalCreds, "utf8");
    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("perm-sup")];

    const res = await exportSuppliersToLocalDsh({ document: doc, secrets: { "perm-sup": "sk-perm" }, dshHome: dir });
    assert.equal(await readFile(join(res.backupDir, ".credentials.yaml"), "utf8"), originalCreds);
    assert.equal(await readFile(join(res.backupDir, "profiles", "acp", "cordis.patch.yml"), "utf8"), originalPatch);
    if (process.platform !== "win32") {
      assert.equal((await stat(res.backupDir)).mode & 0o777, 0o700);
      assert.equal((await stat(join(res.backupDir, ".credentials.yaml"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(res.backupDir, "profiles", "acp", "cordis.patch.yml"))).mode & 0o777, 0o600);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-P2-2: export lands .credentials.yaml before the patches and rolls back written files on mid-write dispose", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-rollback-"));
  try {
    const originalHome = "- id: llm-pi-ai\n  config:\n    providers: {}\n";
    const originalAcp = "- id: acp\n  config:\n    provider: stale\n    model: stale-model\n";
    const originalCreds = "version: 1\nrecords: {}\nrefs:\n  MY_CUSTOM: keep-me\n";
    await mkdir(join(dir, "profiles", "acp"), { recursive: true });
    await writeFile(join(dir, "cordis.patch.yml"), originalHome, "utf8");
    await writeFile(join(dir, "profiles", "acp", "cordis.patch.yml"), originalAcp, "utf8");
    await writeFile(join(dir, ".credentials.yaml"), originalCreds, "utf8");
    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("rollback-sup")];

    // Dispose right before the acp write (5th check): credentials + home patch already written.
    // The 4th check (before the home write) doubles as the ordering probe: the new DSH_ORCH_* ref
    // must already be on disk while the home patch is still byte-identical to its pre-export self.
    let checks = 0;
    let credsFirstObserved = false;
    await assert.rejects(
      exportSuppliersToLocalDsh({
        document: doc,
        secrets: { "rollback-sup": "sk-rollback" },
        dshHome: dir,
        isDisposed: () => {
          checks += 1;
          if (checks === 4) {
            credsFirstObserved =
              readFileSync(join(dir, ".credentials.yaml"), "utf8").includes("DSH_ORCH_") &&
              readFileSync(join(dir, "cordis.patch.yml"), "utf8") === originalHome;
          }
          return checks > 4;
        },
      }),
      /disposed/,
    );
    assert.equal(credsFirstObserved, true, "credential refs must land before any patch row references them");
    // Reverse-order rollback restored every written file byte-for-byte; acp was never touched.
    assert.equal(await readFile(join(dir, ".credentials.yaml"), "utf8"), originalCreds);
    assert.equal(await readFile(join(dir, "cordis.patch.yml"), "utf8"), originalHome);
    assert.equal(await readFile(join(dir, "profiles", "acp", "cordis.patch.yml"), "utf8"), originalAcp);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-P2-2: a mid-write filesystem exception rolls back the already-written credentials (no dangling refs)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sync-rollback-err-"));
  try {
    const originalHome = "- id: llm-pi-ai\n  config:\n    providers: {}\n";
    const originalCreds = "version: 1\nrecords: {}\nrefs:\n  MY_CUSTOM: keep-me\n";
    await mkdir(join(dir, "profiles", "acp"), { recursive: true });
    await writeFile(join(dir, "cordis.patch.yml"), originalHome, "utf8");
    await writeFile(join(dir, ".credentials.yaml"), originalCreds, "utf8");
    const doc = emptySupplierRegistryDocument();
    doc.suppliers = [makeMinimalSupplier("err-sup")];

    // Fault injection at the pre-home-write boundary: the home patch path becomes a directory,
    // so the home read throws EISDIR after credentials landed (simulates an external filesystem
    // change mid-export; deterministic on Windows and POSIX alike).
    let checks = 0;
    await assert.rejects(
      exportSuppliersToLocalDsh({
        document: doc,
        secrets: { "err-sup": "sk-err" },
        dshHome: dir,
        isDisposed: () => {
          checks += 1;
          if (checks === 4) {
            rmSync(join(dir, "cordis.patch.yml"), { force: true });
            mkdirSync(join(dir, "cordis.patch.yml"));
          }
          return false;
        },
      }),
      /EISDIR/,
    );
    // Credentials rolled back byte-for-byte; the acp patch was never reached.
    assert.equal(await readFile(join(dir, ".credentials.yaml"), "utf8"), originalCreds);
    assert.equal(existsSync(join(dir, "profiles", "acp", "cordis.patch.yml")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
