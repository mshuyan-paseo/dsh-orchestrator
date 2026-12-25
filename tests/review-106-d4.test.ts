import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSessionPatchOverlay } from "../server/dsh-patch.ts";
import { exportSuppliersToLocalDsh, importSuppliersFromLocalDsh } from "../server/dsh-sync.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

/** 240-O R106 D4：所有 YAML 解析入口关闭 yaml 默认 stderr 输出；提示只含脱敏类别与行列。 */

const FAKE_DIRECTIVE_TOKEN = "fake-r106-d4-directive-value";

function captureYamlOutputs(t: { after: (fn: () => Promise<void>) => void }) {
  const originalEmitWarning = process.emitWarning;
  const originalWarn = console.warn;
  const emitted: string[] = [];
  const warned: string[] = [];
  (process as unknown as { emitWarning: (...args: unknown[]) => void }).emitWarning = (...args: unknown[]) => {
    emitted.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    warned.push(args.map(String).join(" "));
  };
  t.after(async () => {
    process.emitWarning = originalEmitWarning;
    console.warn = originalWarn;
  });
  return { emitted, warned };
}

test("240-O R106 D4: dsh-patch YAML warnings never hit default stderr and only log a sanitized category with line/column", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r106-d4-patch-warn-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dshHome = join(dir, ".dsh");
  await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
  // A warning-only YAML document (unknown directive): the yaml library's default `warn` log level
  // prints the directive/source line to stderr, leaking whatever is on it.
  await writeFile(
    join(dshHome, "profiles", "acp", "cordis.patch.yml"),
    [`%R106SECRET ${FAKE_DIRECTIVE_TOKEN}`, "---", "- id: acp", "  config: {}", ""].join("\n"),
    "utf8",
  );
  const { emitted, warned } = captureYamlOutputs(t);
  const result = await buildSessionPatchOverlay({
    routeToken: "tok-d4",
    proxyBaseUrl: "http://127.0.0.1:9/v1",
    dshHome,
    patchDir: join(dir, "patches"),
  });
  assert.equal(result.patchFilePath, null);
  assert.equal(result.skippedReason, "no_llm_pi_ai_providers");
  assert.equal(emitted.length, 0, `yaml default warning output must be disabled: ${emitted.join(" | ")}`);
  assert.equal(emitted.concat(warned).some((line) => line.includes(FAKE_DIRECTIVE_TOKEN) || line.includes("%R106SECRET")), false, `source/directive leaked: ${emitted.concat(warned).join(" | ")}`);
  const sanitized = warned.find((line) => line.includes("BAD_DIRECTIVE"));
  assert.ok(sanitized, `a sanitized warning with the category should still be emitted: ${warned.join(" | ")}`);
  assert.match(sanitized!, /line 1/i);
  assert.match(sanitized!, /col(?:umn)? 1/i);
});

test("240-O R106 D4: dsh-patch YAML parse errors log only the error category and line/column, not source excerpts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r106-d4-patch-err-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dshHome = join(dir, ".dsh");
  await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
  const fakeSecretLine = "fake-r106-d4-source-secret-value";
  await writeFile(
    join(dshHome, "profiles", "acp", "cordis.patch.yml"),
    [`token: ${fakeSecretLine}`, "broken: [1, 2", ""].join("\n"),
    "utf8",
  );
  const { emitted, warned } = captureYamlOutputs(t);
  const result = await buildSessionPatchOverlay({
    routeToken: "tok-d4-err",
    proxyBaseUrl: "http://127.0.0.1:9/v1",
    dshHome,
    patchDir: join(dir, "patches"),
  });
  assert.equal(result.skippedReason, "profile_patch_unreadable");
  assert.equal(emitted.length, 0, "yaml default output disabled");
  const line = warned.find((entry) => entry.includes("Failed to parse DSH patch file"));
  assert.ok(line, `parse failure warning must exist: ${warned.join(" | ")}`);
  assert.match(line!, /BAD_INDENT/);
  assert.match(line!, /line 3/i);
  assert.match(line!, /col(?:umn)? \d+/i);
  assert.equal(line!.includes(fakeSecretLine), false, `raw source excerpt leaked: ${line}`);
  assert.equal(line!.includes("broken: [1, 2"), false, `raw source excerpt leaked: ${line}`);
});

function makeSupplier(id: string): ManagedSupplierConfig {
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
  };
}

async function writeDshProviderHome(dir: string, credsContent: string): Promise<void> {
  const webDir = join(dir, "profiles", "web");
  await mkdir(webDir, { recursive: true });
  await writeFile(
    join(webDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      tp-d4:",
      "        displayName: TP D4",
      "        baseURL: https://tp-d4.example.com/v1",
      "        apiKeyEnv: DSH_D4_FAKE_KEY",
      "        models:",
      "          - id: qwen4-max",
      "            name: Qwen 4 Max",
      "            contextWindow: 1000000",
      "            maxTokens: 262144",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(dir, ".credentials.yaml"), credsContent, "utf8");
}

test("240-O R106 D4: dsh-sync import and export YAML parsing entries stay silent on default output and sanitize warnings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r106-d4-sync-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const credsWithWarning = [
    `%R106SECRET ${FAKE_DIRECTIVE_TOKEN}`,
    "---",
    "version: 1",
    "refs:",
    "  DSH_D4_FAKE_KEY: sk-fake-r106-d4-credentials-value",
    "",
  ].join("\n");
  await writeDshProviderHome(dir, credsWithWarning);
  const { emitted, warned } = captureYamlOutputs(t);

  const imported = await importSuppliersFromLocalDsh({ dshHome: dir });
  assert.equal(imported.suppliers.length, 1, "warning-only directive must not change parsed credentials semantics");
  assert.equal(imported.secrets["tp-d4"], "sk-fake-r106-d4-credentials-value");
  assert.equal(emitted.length, 0, `import credentials parse must not use yaml default output: ${emitted.join(" | ")}`);
  assert.equal(emitted.concat(warned).some((line) => line.includes(FAKE_DIRECTIVE_TOKEN) || line.includes("%R106SECRET")), false, `import warning leaked source: ${warned.join(" | ")}`);
  const importWarn = warned.find((line) => line.includes("BAD_DIRECTIVE"));
  assert.ok(importWarn, `import should log sanitized warning category: ${warned.join(" | ")}`);
  assert.match(importWarn!, /line 1/i);
  assert.match(importWarn!, /col(?:umn)? 1/i);

  // Export parses the existing .credentials.yaml too; its warning must also stay sanitized.
  warned.length = 0;
  const exported = await exportSuppliersToLocalDsh({
    document: {
      version: 1,
      suppliers: [makeSupplier("tp-d4")],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
    },
    secrets: { "tp-d4": "sk-fake-r106-d4-export-value" },
    dshHome: dir,
  });
  assert.equal(exported.exportedSuppliers, 1);
  assert.equal(emitted.length, 0, `export credentials parse must not use yaml default output: ${emitted.join(" | ")}`);
  assert.equal(emitted.concat(warned).some((line) => line.includes(FAKE_DIRECTIVE_TOKEN) || line.includes("%R106SECRET")), false, `export warning leaked source: ${warned.join(" | ")}`);
  const exportWarn = warned.find((line) => line.includes("BAD_DIRECTIVE"));
  assert.ok(exportWarn, `export should log sanitized warning category: ${warned.join(" | ")}`);
  assert.match(exportWarn!, /line 1/i);
  assert.match(exportWarn!, /col(?:umn)? 1/i);
});
