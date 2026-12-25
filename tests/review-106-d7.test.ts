import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/** 240-O R106 D7：版本元数据、设置说明与需求/总览当前口径与真实行为一致，历史条目保留。 */

async function readText(relativePath: string): Promise<string> {
  return readFile(join(dirname(fileURLToPath(import.meta.url)), "..", relativePath), "utf8");
}

test("240-O R106 D7: target version v0.9.14 is aligned across package, lockfile, runtime version and plugin manifest", async () => {
  const pkg = JSON.parse(await readText("package.json")) as { version: string };
  const lock = JSON.parse(await readText("package-lock.json")) as { version: string; packages: Record<string, { version?: string }> };
  const manifest = JSON.parse(await readText("paseo-plugin.json")) as { description: string; requirements: { paseo: string } };
  const versionTs = await readText("shared/version.ts");
  assert.equal(pkg.version, "0.9.14");
  assert.equal(lock.version, "0.9.14");
  assert.equal(lock.packages[""]?.version, "0.9.14");
  assert.match(versionTs, /PLUGIN_VERSION\s*=\s*"0\.9\.14"/);
  assert.match(manifest.description, /^v0\.9\.14 · /);
  assert.equal(manifest.requirements.paseo, ">=0.22.4");
});

test("240-O R106 D7: REQUIREMENTS header reflects v0.9.14 while historical records are preserved and the usage windows note is platform-accurate", async () => {
  const text = await readText("REQUIREMENTS.md");
  const lines = text.split(/\r?\n/);
  const top = lines.slice(0, 12).join("\n");
  assert.match(top, /240-O R106 v0\.9\.14/);
  assert.match(top, /- 最后更新：`2026-12-25`/);
  assert.match(top, /派单 240-O|R106/);
  assert.match(top, /v0\.9\.14/);
  assert.equal(lines.some((line) => line.startsWith("- 229-1 接入记录（2026-12-24，派单 229-1 第一批）")), true, "historical 229-1 record stays intact");
  assert.ok(text.includes("此前更新：`2026-12-24`（派单 228-C"), "older update chain is retained under 此前更新");
  assert.ok(text.includes("`UsageReport.windows` 字段在所有平台"), "usage note must name the report field and all platforms");
  assert.ok(text.includes("并非 Windows 平台"), "usage note must explicitly deny a Windows-platform limitation");
  assert.ok(text.includes("用量面板报告中的 `windows` 字段在所有平台恒为 `[]`"), "non-goal wording is corrected too");
  // Historical change-log entries remain present.
  assert.ok(text.includes("派单 166 / R65") || text.includes("派单 166（R65）"));
});

test("240-O R106 D7: OVERVIEW current version notes add v0.9.14, clarify the historical v0.9.13/R76 entry, and keep older entries", async () => {
  const text = await readText("OVERVIEW.md");
  const v914 = text.indexOf("### v0.9.14（2026-12-25）");
  const v913 = text.indexOf("### v0.9.13（2026-12-25）");
  assert.ok(v914 > 0, "OVERVIEW must have a v0.9.14 release-notes section");
  assert.ok(v913 > v914, "v0.9.14 notes must appear before v0.9.13 history");
  const section = text.slice(v914, v913);
  for (const keyword of ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "v0.9.14"]) assert.ok(section.includes(keyword), `v0.9.14 notes mention ${keyword}`);
  assert.ok(section.includes("0.9.14"));
  assert.ok(text.includes("### v0.9.12（2026-12-23）"), "older version notes are preserved");
  const r76Line = text.split(/\r?\n/).find((line) => line.includes("派单 258-B")) ?? "";
  assert.ok(r76Line.includes("派单 258-B"), "historical R76 bullet is preserved");
  assert.ok(r76Line.includes("当时版本仍为 `0.9.12`"), "R76 entry clarifies the version was historical at that time");
  assert.ok(r76Line.includes("随后随 v0.9.13 发布"), "R76 entry points to the actual release that followed");
  assert.equal(r76Line.includes("仅推 `origin/dev`，版本保持 `0.9.12`"), false, "stale current-version wording is removed from the entry");
});
