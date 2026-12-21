#!/usr/bin/env node
/**
 * check-docs.mjs — deterministic C1 documentation/version-drift gate (dispatch 65-E, ledger C1).
 *
 * Zero third-party dependencies; Node stable builtins only; LF; standalone executable:
 *   node scripts/check-docs.mjs [<pluginDir>] [--json]
 *
 * Version-history SINGLE SOURCE rule (master-defined): if the repo ROOT has CHANGELOG.md
 * (agent-evolver, antigravity-accounts, cross-host-orchestrator) it is the sole source; otherwise
 * the sole source is <pluginDir>/OVERVIEW.md's "Version notes / 版本说明" section. NEVER create a
 * CHANGELOG.md. A top "Unreleased" heading during development is legal.
 *
 * Checks:
 *  1. Present-tense SDK narrative in <pluginDir>/OVERVIEW.md: any version literal attached to
 *     @getpaseo/plugin|client|protocol must equal the exact package.json pin. The historical
 *     "## Version notes / ## 版本说明" section and date-led historical notes are excluded, as is
 *     the Paseo floor version (e.g. "requires Paseo 0.21.5") which is NOT an SDK pin.
 *  2. The single version-history file exists and its highest released vX.Y.Z heading is >= the
 *     current package.json version (agent-evolver: root CHANGELOG.md vs ROOT package.json version;
 *     its paseo-plugin/OVERVIEW.md SDK pin is checked against paseo-plugin/package.json). When root
 *     CHANGELOG.md exists, OVERVIEW.md must NOT retain any `##/### Unreleased` heading (G1-MASTER-02).
 *
 * Exit: 0 pass; 1 any violation.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  let pluginDir = null; let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') { console.log('Usage: node scripts/check-docs.mjs [<pluginDir>] [--json]'); process.exit(0); }
    else if (!arg.startsWith('-') && pluginDir === null) pluginDir = arg;
    else { console.error(`[check-docs] FAIL unknown argument: ${arg}`); process.exit(1); }
  }
  const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return { pluginDir: resolve(pluginDir ?? defaultDir), json };
}

function readJson(p) { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); }
function cmpVer(a, b) {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0); }
  return 0;
}
function sdkPin(pkg) {
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const v = pkg[section]?.['@getpaseo/plugin'];
    if (typeof v === 'string') return v;
  }
  return null;
}

const opts = parseArgs(process.argv.slice(2));
const errors = [];
const manifestPath = join(opts.pluginDir, 'paseo-plugin.json');
const manifest = existsSync(manifestPath) ? readJson(manifestPath) : {};
const dual = manifest.id === 'agent-evolver';
const repoRoot = dual ? dirname(opts.pluginDir) : opts.pluginDir;
const pkgPath = join(opts.pluginDir, 'package.json');
if (!existsSync(pkgPath)) { console.error(`[check-docs] FAIL package.json missing: ${pkgPath}`); process.exit(1); }
const pkg = readJson(pkgPath);
const pin = sdkPin(pkg);
if (!pin || !/^\d+\.\d+\.\d+$/.test(pin)) errors.push(`package.json @getpaseo/plugin pin missing or not exact: ${pin}`);

// ---- Check 1: present-tense OVERVIEW SDK narrative ----
const overviewPath = join(opts.pluginDir, 'OVERVIEW.md');
if (!existsSync(overviewPath)) errors.push(`OVERVIEW.md missing: ${overviewPath}`);
else {
  const text = readFileSync(overviewPath, 'utf8');
  // Present-tense body = everything before the FIRST historical heading: a "## Version notes /
  // ## 版本说明" section OR any "## vX.Y.Z …" / "### vX.Y.Z …" version-history section. Date-led
  // historical notes inside the body are excluded too.
  const notesIdx = text.search(/^#{2,3}\s+(v\d+\.\d+\.\d+|Version notes|版本说明)/m);
  const presentBody = notesIdx >= 0 ? text.slice(0, notesIdx) : text;
  const lines = presentBody.split('\n');
  lines.forEach((line, i) => {
    // exclude date-led historical notes (e.g. "2026-12-16（0.5.8）：… SDK 升级 0.21.5")
    if (/^\s*\d{4}-\d{2}-\d{2}/.test(line)) return;
    const m = /@getpaseo\/(plugin|client|protocol)/.exec(line);
    if (!m) return;
    // Only the version IMMEDIATELY attached to the SDK package mention is an SDK pin assertion;
    // unrelated versions later on the line (zod / react / zod-aot / the Paseo floor) are ignored.
    const tail = line.slice(m.index);
    const after = tail.match(/\b(\d+\.\d+\.\d+)\b/);
    let versions = after ? [after[1]] : [];
    if (versions.length === 0) {
      // version may sit just before the package mention, e.g. "SDK 0.22.0 (`@getpaseo/plugin`…)"
      const head = line.slice(Math.max(0, m.index - 40), m.index);
      const before = [...head.matchAll(/\b(\d+\.\d+\.\d+)\b/g)].map((x) => x[1]);
      versions = before.length ? [before[before.length - 1]] : [];
    }
    for (const v of versions) {
      if (pin && v !== pin) errors.push(`OVERVIEW.md:${i + 1} present-tense SDK version ${v} != package.json pin ${pin} :: ${line.trim().slice(0, 120)}`);
    }
  });
}

// ---- Check 2: single version-history source, highest released >= current version ----
const rootChangelog = join(repoRoot, 'CHANGELOG.md');
const useHistoryChangelog = existsSync(rootChangelog);
if (useHistoryChangelog && existsSync(overviewPath)) {
  const ovLines = readFileSync(overviewPath, 'utf8').split(/\r?\n/);
  for (let i = 0; i < ovLines.length; i += 1) {
    if (/^#{2,3}\s+Unreleased\b/i.test(ovLines[i])) {
      errors.push(
        `OVERVIEW.md:${i + 1} 残留 "${ovLines[i].trim()}" 段；请将未发布条目写入根目录 CHANGELOG.md，不要在 OVERVIEW.md 残留 Unreleased 段`,
      );
    }
  }
}
const historyPath = useHistoryChangelog ? rootChangelog : overviewPath;
const versionTargetPkg = dual ? readJson(join(repoRoot, 'package.json')) : pkg;
const targetVersion = versionTargetPkg.version;
if (!existsSync(historyPath)) errors.push(`version-history source missing: ${historyPath}`);
else {
  const htext = readFileSync(historyPath, 'utf8');
  const headingRe = /^#{2,3}\s+\[?v(\d+\.\d+\.\d+)\]?/gm;
  const versions = [...htext.matchAll(headingRe)].map((m) => m[1]);
  if (versions.length === 0) errors.push(`${useHistoryChangelog ? 'CHANGELOG.md' : 'OVERVIEW.md Version notes'} has no released vX.Y.Z heading`);
  else {
    const max = versions.reduce((a, b) => (cmpVer(a, b) >= 0 ? a : b));
    if (cmpVer(max, targetVersion) < 0) {
      errors.push(`highest released version ${max} < current package.json version ${targetVersion} (${useHistoryChangelog ? 'root CHANGELOG.md' : 'OVERVIEW.md Version notes'} missing a ${targetVersion} entry)`);
    }
  }
}

const id = manifest.id ?? pkg.name ?? opts.pluginDir;
if (errors.length) {
  if (opts.json) console.log(JSON.stringify({ status: 'FAIL', pluginDir: opts.pluginDir, errors }, null, 2));
  else for (const e of errors) console.error(`[check-docs] FAIL ${e}`);
  process.exit(1);
}
const summary = `[check-docs] PASS ${id} (pin=${pin} version=${targetVersion} history=${useHistoryChangelog ? 'CHANGELOG.md' : 'OVERVIEW.md'})`;
if (opts.json) console.log(JSON.stringify({ status: 'PASS', pluginDir: opts.pluginDir, pin, version: targetVersion, history: useHistoryChangelog ? 'CHANGELOG.md' : 'OVERVIEW.md', summary }, null, 2));
else console.log(summary);
process.exit(0);
