#!/usr/bin/env node
/**
 * check-requirements.mjs — deterministic REQUIREMENTS.md gate (R20 + R26, requirements-spec.md §三/§五).
 *
 * Zero third-party dependencies; Node stable builtins only; LF line endings; standalone executable:
 *   node scripts/check-requirements.mjs [<pluginDir>] [--json]
 * When synced into <pluginDir>/scripts/, the default <pluginDir> is the repository root (parent of
 * scripts/). Validates the original-needs archive so every active requirement stays traceable and
 * bound to real, non-skipped tests — never silently passing on a distorted mock or a placeholder.
 *
 * Rules (requirements-spec.md §三):
 *   1. REQUIREMENTS.md exists; top `- 插件 ID：` equals sibling paseo-plugin.json `id`; `- 最后更新：`
 *      is a YYYY-MM-DD date.
 *   2. >= 1 `### REQ-XX：` (REQ-\d{2,}), unique ids; required fields present (状态 active/retired,
 *      来源, 原始需求; active also 验收场景与真实宿主契约 with >= 1 item; retired also 退役原因);
 *      tail sections `## 非目标与显式取舍` and `## 需求变更记录` retained.
 *   3. active entries contain no TODO / TBD / FIXME / 待补充.
 *   4. each active entry (unless 验证级别 manual-only/device-only with a non-empty reason) has >= 1
 *      `- `<relPath>` :: `<needle>` binding; relPath resolves relative to pluginDir and stays inside
 *      the owning repo root (agent-evolver may use ../test/... for root CLI tests); the file exists,
 *      the needle appears literally, and the test definition line (and 2 preceding lines) carries no
 *      .skip( / skip: true / xit( / xtest( skip marker. Definition anchors cover test/it/xit/xtest
 *      AND standalone check(...) scripts (tests/browser.mjs / tests/native-ui.mjs style); runtime
 *      t.skip() platform guards inside a test body are NOT definition skips and stay allowed.
 *   5. prints `[check-requirements] PASS <id> (active=N retired=M bindings=K hybrid=H manual=P uiReal=R)`
 *      and a prominent reminder for every hybrid / manual-only / device-only entry (never silent).
 *
 * R26 upgrades (dispatch 82-C, U0–U5; U4 lives in sync-gates.mjs rule 4):
 *   U0  UI surface classification: index.client.ts / index.client.tsx exists, or client/ holds >= 1
 *       .ts/.tsx file → uiPlugin=true; otherwise server-only (U1/U5 skipped, e.g. paseo-island-reporter).
 *   U1  UI REQ (title / 原始需求 / 验收场景 hit the fixed UI keyword list; 自动化验证 is NOT scanned)
 *       with 状态=active and 验证级别=auto on a uiPlugin MUST bind >= 1 `real` test file. File nature
 *       is classified on comment-stripped content: REAL browser/layout markers → real; only STATIC
 *       snapshot markers → static; neither → logic. Pure-static UI acceptance FAILs (FAIL, not WARN).
 *       host-native escape (spec §三.7, dispatch 82-C closure): a pure server-side protocol REQ whose
 *       display is rendered by the Paseo host native UI (plugin client draws zero UI) may declare
 *       `- 渲染面：`host-native`（理由：…）` to skip U1. UI_REQ_RE is unchanged. Three mechanical
 *       anti-abuse guardrails: ① a non-empty 理由： is mandatory, ANCHORED to the declaration line
 *       (same-line parenthetical /^- 渲染面：[^\n]*理由：\S/m) or the immediately following `- 理由：`
 *       line (/^- 渲染面：[^\n]*\n- 理由：\S/m) — a 理由： elsewhere does NOT count (89-A R3-G1-05);
 *       ② NO bound file may be `static` (any static binding proves a plugin frontend component exists
 *       → FAIL); ③ a loud REMINDER is always emitted (never silent).
 *       Any other 渲染面 value FAILs. Only validated host-native entries skip U1.
 *   U2  hybrid: a non-empty `- 手动/真机验证范围与最近实测：` line carrying a literal YYYY-MM-DD date
 *       is mandatory (FAIL). manual-only/device-only: non-empty reason (existing criterion) AND a
 *       literal YYYY-MM-DD date ANCHORED to a 最近实测 marker on the same line
 *       (/最近实测[^\n]*\b\d{4}-\d{2}-\d{2}\b/) — a 来源 date alone does NOT count (89-A R3-G1-05).
 *       Loud REMINDERs are kept.
 *   U3  binding reachability (WARN only, exit 0): every bound file must be covered by at least one
 *       test / test:* / verify:ui runner command, glob, npm-run chain, direct-node entry import
 *       closure, custom readdir runner derivation, or default vitest/node --test discovery.
 *       agent-evolver dual-package also reads the root package.json.
 *   U5  layout heuristics (WARN only, exit 0, zero false positives on the cured fleet):
 *       L1 — a component registered via addSettingsScreen whose direct root JSX is <ScrollView> with
 *            flex:1 (inline or StyleSheet reference) collapses in the host PageLayout auto-height
 *            content container; L2 — RN Modal + position:"absolute" popup container without
 *            maxHeight/ScrollView clips bottom actions when content overflows the window.
 *       Only production client code is scanned (index.client.* + client/, never tests).
 *   --json additionally reports uiPlugin, uiReal (unique real bound files) and warnings (U3/U5).
 * Exit: 0 pass (WARNs allowed); 1 any violation.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_TAIL = ['## 非目标与显式取舍', '## 需求变更记录'];
const PLACEHOLDERS = ['TODO', 'TBD', 'FIXME', '待补充'];
// Dispatch 65-E (C6): definition-time skip markers only. A runtime platform guard inside the test
// body (e.g. `if (win32) t.skip(...)`) is NOT a definition skip — the test is active and runs on its
// target platform — so it must not be flagged. `.skip(` is anchored to test/it/describe receivers.
const SKIP_PATTERNS = [
  /\b(?:test|it|describe)\s*\.\s*skip(?:If)?\s*\(/,
  /skip:\s*true/,
  /\b(?:xit|xtest)\s*\(/,
];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// R26 (dispatch 82-C A2): `check` covers standalone runner scripts (tests/browser.mjs /
// tests/native-ui.mjs) so their definitions anchor without a meaningless REMINDER.
const DEF_RE = /\b(?:test|it|xit|xtest|check)\s*(?:\.\s*\w+)?\s*\(/;
// R26 U1 dual-marker classification (comment-stripped content). Keep in sync with sync-gates.mjs.
// Dispatch 143-M M06: bare `msedge` removed (a browser channel / tool fingerprint data word is
// NOT real-browser evidence). `launch-edge` stays an explicit launcher API name. Keep in sync
// with sync-gates.mjs REAL_RE.
const REAL_RE = /playwright(?:-core)?|puppeteer|launch-chromium|launch-browser|launch-edge|getBoundingClientRect|scrollHeight|clientHeight|offsetHeight|getComputedStyle|reportLayoutHeight|reportContentHeight|resolveSheetCanvasScrollContentHeight/;
const STATIC_RE = /react-test-renderer|scripts\/ui-structure\/|tests\/client-harness\/|findAllByType\(/;
// R26 U1 high-precision UI keyword list (dispatch 82-C A4): scanned ONLY on REQ title, 原始需求 and
// 验收场景与真实宿主契约 — never on 自动化验证 binding paths. Calibrated against all 10 repos.
const UI_REQ_RE = /设置页|账号页|侧边栏|弹层|弹窗|抽屉|面板|预览|试听|点击|界面|字号|菜单|通知条|胶囊|屏幕|popover|modal|sheet|panel|sidebar|toast|\bUI\b/i;
const LITERAL_DATE_RE = /\d{4}-\d{2}-\d{2}/;

function fail(msg) {
  console.error(`[check-requirements] FAIL ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  let pluginDir = null;
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-requirements.mjs [<pluginDir>] [--json]');
      process.exit(0);
    } else if (!arg.startsWith('-') && pluginDir === null) pluginDir = arg;
    else fail(`unknown argument: ${arg}`);
  }
  const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return { pluginDir: resolve(pluginDir ?? defaultDir), json };
}

/* ---------------- R26 shared helpers ---------------- */

/** Strip // and /* *\/ comments while preserving string/template literals (anti comment-false-green). */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = i + 1 < n ? src[i + 1] : '';
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < n) {
        const ch = src[i];
        out += ch;
        if (ch === '\\') {
          if (i + 1 < n) { out += src[i + 1]; i += 2; continue; }
          i += 1;
          continue;
        }
        i += 1;
        if (ch === quote) break;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Recursive .ts/.tsx listing under a directory (skips node_modules / dot dirs). */
function listTsFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && /\.(ts|tsx)$/.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** U0: mechanical UI surface detection. */
function isUiPlugin(pluginDir) {
  if (existsSync(join(pluginDir, 'index.client.ts')) || existsSync(join(pluginDir, 'index.client.tsx'))) return true;
  const clientDir = join(pluginDir, 'client');
  return existsSync(clientDir) && statSync(clientDir).isDirectory() && listTsFiles(clientDir).length > 0;
}

/** Production client files for U5 (never tests). */
function prodClientFiles(pluginDir) {
  const files = [];
  for (const name of ['index.client.ts', 'index.client.tsx']) {
    const p = join(pluginDir, name);
    if (existsSync(p)) files.push(p);
  }
  const clientDir = join(pluginDir, 'client');
  if (existsSync(clientDir) && statSync(clientDir).isDirectory()) {
    files.push(...listTsFiles(clientDir).filter((f) => !/\.test\./.test(f)));
  }
  return files;
}

function globToRegExp(glob) {
  const g = glob.replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const normRel = (p) => p.replace(/\\/g, '/');

/** Resolve a relative import specifier to an existing local file (extension probing). */
function resolveLocalFile(fromDir, spec) {
  const base = resolve(fromDir, spec);
  const candidates = [base, `${base}.mjs`, `${base}.js`, `${base}.ts`, `${base}.tsx`, `${base}.cjs`,
    join(base, 'index.mjs'), join(base, 'index.js'), join(base, 'index.ts'), join(base, 'index.tsx')];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

function importSpecifiers(src) {
  const out = [];
  const re = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of src.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Transitive local import closure of a directly-executed node entry. */
function importClosure(entryAbs) {
  const seen = new Set();
  const stack = [entryAbs];
  while (stack.length > 0) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    let src;
    try { src = readFileSync(f, 'utf8'); } catch { continue; }
    for (const spec of importSpecifiers(src)) {
      if (!spec.startsWith('.')) continue;
      const abs = resolveLocalFile(dirname(f), spec);
      if (abs) stack.push(abs);
    }
  }
  return seen;
}

/**
 * U3 coverage derivation for a custom `node scripts/run-*.mjs` runner: collect string literals that
 * are existing directories and test-suffix literals (readdir(dir)+endsWith(suffix) runners such as
 * dsh-orchestrator/scripts/run-tests.mjs execute exactly dir/*suffix), plus explicit glob literals.
 */
function runnerCoverage(runnerAbs, baseDir) {
  let src;
  try { src = readFileSync(runnerAbs, 'utf8'); } catch { return []; }
  const literals = [...src.matchAll(/['"]([^'"\n]+)['"]/g)].map((m) => m[1]);
  const cov = [];
  const dirs = literals.filter((l) => !l.includes('*') && existsSync(join(baseDir, l)) && statSync(join(baseDir, l)).isDirectory());
  const suffixes = literals.filter((l) => /^\.(?:test|spec)\.[cm]?[jt]sx?$/.test(l));
  for (const d of dirs) for (const s of suffixes) cov.push({ kind: 'glob', pattern: `${d}/*${s}`, base: baseDir });
  for (const l of literals) if (l.includes('*')) cov.push({ kind: 'glob', pattern: l, base: baseDir });
  return cov;
}

/** Tokenize a shell-ish command respecting simple quoting. */
function tokenize(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of cmd.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * U3: collect coverage predicates from test / test:* / verify:ui scripts of one package.json.
 * Kinds: glob | prefix | file | vitest-default | node-default. `base` is the script cwd.
 */
function collectCoverage(pkg, baseDir) {
  const cov = [];
  const scripts = pkg?.scripts ?? {};
  const names = Object.keys(scripts).filter((k) => k === 'test' || k.startsWith('test:') || k === 'verify:ui');
  const visited = new Set();
  const addToken = (tok) => {
    const clean = tok.replace(/^["']|["']$/g, '');
    if (!clean || clean.startsWith('-')) return;
    if (clean.includes('*') || clean.includes('?')) { cov.push({ kind: 'glob', pattern: clean, base: baseDir }); return; }
    const abs = resolve(baseDir, clean);
    if (existsSync(abs) && statSync(abs).isDirectory()) { cov.push({ kind: 'prefix', pattern: clean, base: baseDir }); return; }
    cov.push({ kind: 'file', pattern: clean, base: baseDir });
  };
  const walkCmd = (cmd) => {
    for (const part of cmd.split(/&&|\|\||;/)) {
      const t = part.trim();
      if (!t) continue;
      const npmRun = t.match(/^npm\s+run\s+([\w:-]+)/);
      if (npmRun) {
        const target = scripts[npmRun[1]];
        if (target && !visited.has(npmRun[1])) { visited.add(npmRun[1]); walkCmd(target); }
        continue;
      }
      const tokens = tokenize(t);
      if (tokens[0] === 'vitest' || tokens[0] === 'npx' && tokens[1] === 'vitest') {
        const positional = [];
        for (let i = tokens[0] === 'vitest' ? 1 : 2; i < tokens.length; i += 1) {
          const tok = tokens[i];
          if (tok === 'run' || tok === 'watch') continue;
          if (tok.startsWith('--')) { if (tok === '--config' || tok === '--dir' || tok === '--root') i += 1; continue; }
          if (tok.startsWith('-')) continue;
          positional.push(tok);
        }
        if (positional.length === 0) cov.push({ kind: 'vitest-default', base: baseDir });
        else for (const p of positional) addToken(p);
        continue;
      }
      if (tokens[0] === 'node') {
        const positional = [];
        let hasTestFlag = false;
        for (let i = 1; i < tokens.length; i += 1) {
          const tok = tokens[i];
          if (tok === '--test') { hasTestFlag = true; continue; }
          if (tok === '--import' || tok === '--require' || tok === '--loader') { i += 1; continue; }
          if (tok.startsWith('-')) continue;
          positional.push(tok);
        }
        if (hasTestFlag) {
          if (positional.length === 0) cov.push({ kind: 'node-default', base: baseDir });
          else for (const p of positional) addToken(p);
        } else if (positional.length > 0) {
          const entry = resolve(baseDir, positional[0].replace(/^["']|["']$/g, ''));
          if (existsSync(entry) && statSync(entry).isFile()) {
            for (const f of importClosure(entry)) cov.push({ kind: 'absfile', abs: f });
            const relEntry = normRel(relative(baseDir, entry));
            if (relEntry.startsWith('scripts/') || /^run-/.test(basenameOf(entry))) {
              cov.push(...runnerCoverage(entry, baseDir));
            }
          }
        }
        continue;
      }
      // other commands (tsc / build / etc.) provide no test coverage
    }
  };
  for (const name of names) {
    if (visited.has(name)) continue;
    visited.add(name);
    walkCmd(scripts[name]);
  }
  return cov;
}

const basenameOf = (p) => p.replace(/\\/g, '/').split('/').pop();

function coveredBy(cov, abs, baseDir) {
  const rel = normRel(relative(baseDir, abs));
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  const base = basenameOf(rel);
  for (const c of cov) {
    if (c.kind === 'absfile') { if (c.abs === abs) return true; continue; }
    if (c.base !== baseDir) continue;
    if (c.kind === 'glob') { if (globToRegExp(c.pattern).test(rel)) return true; }
    else if (c.kind === 'prefix') { if (rel === c.pattern || rel.startsWith(`${c.pattern}/`)) return true; }
    else if (c.kind === 'file') { if (rel === c.pattern) return true; }
    else if (c.kind === 'vitest-default') {
      if (!rel.includes('node_modules') && /\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return true;
    } else if (c.kind === 'node-default') {
      if (rel.includes('node_modules')) continue;
      if (/\.[cm]?js$/.test(base) && (/^test\.[cm]?js$/.test(base) || /^test-.+\.[cm]?js$/.test(base) || /(?:\.|-|_)test\.[cm]?js$/.test(base))) return true;
      if (/\.[cm]?js$/.test(base) && rel.split('/').includes('test')) return true;
    }
  }
  return false;
}

/* ---------------- U5 layout heuristics (WARN only) ---------------- */

/** Extract the JSX opening tag starting at idx ('<'), brace/quote aware. */
function openingTag(src, idx) {
  let depth = 0;
  let quote = null;
  let i = idx;
  while (i < src.length) {
    const c = src[i];
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; i += 1; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (c === '>' && depth === 0) return src.slice(idx, i + 1);
    i += 1;
  }
  return src.slice(idx);
}

function styleHasFlex1(tagText, defSrc) {
  if (/flex:\s*1\b/.test(tagText)) return true;
  for (const m of tagText.matchAll(/styles\.(\w+)/g)) {
    const re = new RegExp(`\\b${m[1]}\\s*:\\s*\\{([^}]*)\\}`);
    const sm = defSrc.match(re);
    if (sm && /flex:\s*1\b/.test(sm[1])) return true;
  }
  return false;
}

/** Balanced-brace object text after `addSettingsScreen(`. */
function settingsRegistrations(src) {
  const out = [];
  const re = /addSettingsScreen\s*\(/g;
  for (const m of src.matchAll(re)) {
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (src[i] !== '{') continue;
    let depth = 0;
    const start = i;
    while (i < src.length) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') { depth -= 1; if (depth === 0) break; }
      i += 1;
    }
    const obj = src.slice(start, i + 1);
    const cm = obj.match(/Component\s*:\s*([A-Za-z_$][\w$]*)/);
    if (cm) out.push(cm[1]);
  }
  return out;
}

function findComponentFile(name, files, registeringFile, srcCache) {
  // Prefer the import in the registering file.
  const regSrc = srcCache.get(registeringFile) ?? '';
  const importRe = new RegExp(`import\\s[^;]*?\\b${name}\\b[^;]*?from\\s*['"]([^'"]+)['"]`);
  const im = regSrc.match(importRe);
  if (im && im[1].startsWith('.')) {
    const abs = resolveLocalFile(dirname(registeringFile), im[1]);
    if (abs) return abs;
  }
  const defRe = new RegExp(`(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\s*=)`);
  for (const f of files) {
    if (defRe.test(srcCache.get(f) ?? '')) return f;
  }
  return null;
}

function u5Warnings(pluginDir, warnings) {
  const files = prodClientFiles(pluginDir);
  const srcCache = new Map();
  for (const f of files) srcCache.set(f, readFileSync(f, 'utf8'));
  // L1: settings-screen root ScrollView flex:1 (host PageLayout auto-height collapse).
  for (const f of files) {
    const src = srcCache.get(f);
    for (const name of settingsRegistrations(src)) {
      const defFile = findComponentFile(name, files, f, srcCache);
      if (!defFile) continue;
      const defSrc = srcCache.get(defFile) ?? readFileSync(defFile, 'utf8');
      const defMatch = defSrc.match(new RegExp(`(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|const\\s+${name}\\s*=)`));
      if (!defMatch) continue;
      const bodyStart = defMatch.index;
      const nextDecl = defSrc.slice(bodyStart + defMatch[0].length).search(/\n(?:export\s+)?(?:function|const|class|let|var)\s/);
      const body = nextDecl < 0 ? defSrc.slice(bodyStart) : defSrc.slice(bodyStart, bodyStart + defMatch[0].length + nextDecl);
      const rootRe = /return\s*\(\s*<(ScrollView)\b|return\s+<(ScrollView)\b/g;
      for (const rm of body.matchAll(rootRe)) {
        const tagStart = body.indexOf('<ScrollView', rm.index);
        const tag = openingTag(body, tagStart);
        if (styleHasFlex1(tag, defSrc)) {
          warnings.push(`设置屏根 ScrollView flex:1 将在宿主 PageLayout 自动高度内容器塌陷 (U5/L1): ${normRel(relative(pluginDir, defFile))} :: ${name}`);
          break;
        }
      }
    }
  }
  // L2: RN Modal + absolute popup container without maxHeight/ScrollView.
  for (const f of files) {
    const src = srcCache.get(f);
    if (/<Modal\b/.test(src) && /position:\s*["']absolute["']/.test(src) && !/maxHeight/.test(src) && !/ScrollView/.test(src)) {
      warnings.push(`Modal 弹层 absolute 容器无 maxHeight/ScrollView，内容超窗时底部操作不可触达 (U5/L2): ${normRel(relative(pluginDir, f))}`);
    }
  }
}

/* ---------------- main validation ---------------- */

function fieldText(body, marker) {
  const idx = body.indexOf(marker);
  if (idx < 0) return '';
  const rest = body.slice(idx + marker.length);
  const m = rest.match(/\n(?=- |### |## )/);
  return m ? rest.slice(0, m.index) : rest;
}

function validate(pluginDir) {
  const errors = [];
  const reminders = [];
  const warnings = [];
  const reqFile = join(pluginDir, 'REQUIREMENTS.md');
  if (!existsSync(reqFile)) return { errors: [`REQUIREMENTS.md 不存在: ${reqFile}`], reminders, warnings };
  const text = readFileSync(reqFile, 'utf8');
  const manifestPath = join(pluginDir, 'paseo-plugin.json');
  if (!existsSync(manifestPath)) return { errors: [`paseo-plugin.json 不存在: ${manifestPath}`], reminders, warnings };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  // agent-evolver is dual-package: pluginDir is paseo-plugin/, repo root is its parent.
  const repoRoot = manifest.id === 'agent-evolver' ? dirname(pluginDir) : pluginDir;
  const uiPlugin = isUiPlugin(pluginDir);

  const idMatch = text.match(/^- 插件 ID：`([^`]+)`/m);
  if (!idMatch) errors.push('缺少顶栏 `- 插件 ID：`');
  else if (idMatch[1] !== manifest.id) errors.push(`插件 ID 不一致: ${idMatch[1]} != ${manifest.id}`);
  const dateMatch = text.match(/^- 最后更新：`([^`]+)`/m);
  if (!dateMatch) errors.push('缺少顶栏 `- 最后更新：`');
  else if (!DATE_RE.test(dateMatch[1])) errors.push(`最后更新非 YYYY-MM-DD: ${dateMatch[1]}`);

  const reqBlocks = [...text.matchAll(/^### (REQ-\d{2,})：(.+)$/gm)];
  if (reqBlocks.length === 0) errors.push('无 REQ-XX 条目');
  const ids = reqBlocks.map((m) => m[1]);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) errors.push(`重复编号: ${[...new Set(dup)].join(',')}`);
  for (const tail of REQUIRED_TAIL) if (!text.includes(tail)) errors.push(`缺少尾部章节 ${tail}`);

  // U3 coverage predicates (plugin package + agent-evolver root package).
  const cov = [];
  const readPkg = (dir) => {
    const p = join(dir, 'package.json');
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
  };
  const pluginPkg = readPkg(pluginDir);
  if (pluginPkg) cov.push(...collectCoverage(pluginPkg, pluginDir));
  if (manifest.id === 'agent-evolver') {
    const rootPkg = readPkg(repoRoot);
    if (rootPkg) cov.push(...collectCoverage(rootPkg, repoRoot));
  }

  const classCache = new Map();
  const classify = (abs) => {
    if (classCache.has(abs)) return classCache.get(abs);
    const src = stripComments(readFileSync(abs, 'utf8'));
    const kind = REAL_RE.test(src) ? 'real' : STATIC_RE.test(src) ? 'static' : 'logic';
    classCache.set(abs, kind);
    return kind;
  };
  const realFiles = new Set();
  const allBindings = [];

  const sections = text.split(/^### REQ-\d{2,}：/m).slice(1);
  const heads = reqBlocks.map((m) => `${m[1]}：${m[2]}`);
  let active = 0;
  let retired = 0;
  let bindings = 0;
  let hybrid = 0;
  let manual = 0;
  sections.forEach((body, idx) => {
    const head = heads[idx];
    const status = (body.match(/^- 状态：`([^`]+)`/m) || [])[1];
    if (!status) errors.push(`${head} 缺少状态`);
    else if (!['active', 'retired'].includes(status)) errors.push(`${head} 非法状态 ${status}`);
    if (!/^- 来源：\S/m.test(body)) errors.push(`${head} 缺少来源`);
    if (!/^- 原始需求：\S/m.test(body)) errors.push(`${head} 缺少原始需求`);
    if (status === 'retired') {
      retired++;
      if (!/^- 退役原因：\S/m.test(body)) errors.push(`${head} retired 缺少退役原因`);
      return;
    }
    if (status !== 'active') return;
    active++;
    for (const p of PLACEHOLDERS) if (body.includes(p)) errors.push(`${head} 含占位符 ${p}`);
    const acceptSection = body.split('- 验收场景与真实宿主契约：')[1];
    const acceptItems = acceptSection ? [...acceptSection.split(/\n(?=- )/)[0].matchAll(/^\s*\d+\.\s+\S/gm)] : [];
    if (!acceptSection || acceptItems.length === 0) errors.push(`${head} active 缺少验收场景与真实宿主契约（至少 1 项）`);
    const level = (body.match(/^- 验证级别：`([^`]+)`/m) || [])[1] || 'auto';
    // host-native render-surface declaration (spec §三.7): only `host-native` is a legal value.
    const renderSurface = (body.match(/^- 渲染面：`([^`]+)`/m) || [])[1];
    if (renderSurface !== undefined && renderSurface !== 'host-native') {
      errors.push(`${head} 渲染面声明非法值 \`${renderSurface}\`（仅允许 host-native）`);
    }
    // U2: literal-date hard checks (entry body excludes the tail sections).
    const entryBody = body.split(/\n## /)[0];
    if (level === 'hybrid') {
      hybrid++;
      reminders.push(`${head} 验证级别=hybrid（须写明手动/真机验证范围与最近实测日期）`);
      const hm = body.match(/^- 手动\/真机验证范围与最近实测：(.*)$/m);
      if (!hm || hm[1].trim() === '' || !LITERAL_DATE_RE.test(hm[1])) {
        errors.push(`${head} hybrid 缺少非空「手动/真机验证范围与最近实测」行或该行无字面 YYYY-MM-DD 日期 (U2)`);
      }
    }
    if (level === 'manual-only' || level === 'device-only') {
      manual++;
      reminders.push(`${head} 验证级别=${level}（须写明无法自动化的具体原因与最近实测日期）`);
      if (!/理由：\S/.test(body) && !/无法自动化/.test(body)) {
        errors.push(`${head} ${level} 缺少非空理由`);
      }
      // 89-A R3-G1-05: the literal date must be anchored to a 最近实测 marker on the same line
      // (e.g. 「最近实测 2026-12-20」 or a dedicated 「- 最近实测日期：2026-12-20」 line), not just
      // any date in the entry — a `- 来源：` date must not pass as the measurement date.
      if (!/最近实测[^\n]*\b\d{4}-\d{2}-\d{2}\b/.test(entryBody)) {
        errors.push(`${head} ${level} 缺少锚定到「最近实测」标记的字面 YYYY-MM-DD 日期 (U2)`);
      }
      return;
    }
    const bindingSection = body.split('- 自动化验证：')[1];
    if (!bindingSection) {
      errors.push(`${head} active 缺少自动化验证`);
      return;
    }
    const rows = [...bindingSection.matchAll(/^\s*- `([^`]+)` :: `([^`]+)`/gm)];
    if (rows.length === 0) errors.push(`${head} 无有效绑定行`);
    const kinds = [];
    const staticBoundFiles = [];
    for (const [, file, needle] of rows) {
      bindings++;
      const abs = resolve(pluginDir, file);
      const rel = relative(repoRoot, abs);
      if (isAbsolute(rel) || rel.startsWith('..')) {
        errors.push(`${head} 绑定越出仓库根: ${file}`);
        continue;
      }
      if (!existsSync(abs)) {
        errors.push(`${head} 测试文件不存在: ${file}`);
        continue;
      }
      // host-native anti-abuse ②: track STATIC bound files even if the needle later fails.
      if (classify(abs) === 'static') staticBoundFiles.push(file);
      const src = readFileSync(abs, 'utf8');
      if (!src.includes(needle)) {
        errors.push(`${head} 标题关键字未字面命中: ${file} :: ${needle}`);
        continue;
      }
      const kind = classify(abs);
      kinds.push(kind);
      if (kind === 'real') realFiles.add(abs);
      allBindings.push({ head, file, abs });
      const lines = src.split('\n');
      // Dispatch 65-E R2-G1-09 (C6): iterate EVERY needle hit, anchor test-definition lines
      // (the hit line itself, or its previous/next line opening test(/it(/check( …), and
      // widen the skip-marker window to anchor ±2 ([idx-2, idx+3)) so a multi-line { skip: true }
      // written AFTER the title line is caught. If no hit anchors a definition (needle only in
      // comments/strings), emit a REMINDER instead of silently passing.
      const hitIdxs = lines.map((l, i) => (l.includes(needle) ? i : -1)).filter((i) => i >= 0);
      const anchors = hitIdxs.filter((idx2) =>
        DEF_RE.test(lines[idx2]) ||
        (idx2 > 0 && DEF_RE.test(lines[idx2 - 1])) ||
        (idx2 < lines.length - 1 && DEF_RE.test(lines[idx2 + 1])));
      if (anchors.length === 0) {
        reminders.push(`${head} 绑定关键字仅命中注释/字符串，未锚定测试定义行: ${file} :: ${needle}`);
      } else {
        for (const idx2 of anchors) {
          const window = lines.slice(Math.max(0, idx2 - 2), idx2 + 3).join('\n');
          if (SKIP_PATTERNS.some((re) => re.test(window))) {
            errors.push(`${head} 绑定测试含跳过标记: ${file} :: ${needle}`);
            break;
          }
        }
      }
    }
    // host-native anti-abuse guardrails (spec §三.7): ① non-empty reason; ② no STATIC binding;
    // ③ loud REMINDER. U1 is skipped ONLY when both ① and ② pass — never silent.
    let hostNativeSkipU1 = false;
    if (renderSurface === 'host-native') {
      // 89-A R3-G1-05: anchor the reason to the 渲染面 declaration line (same-line parenthetical)
      // or the immediately following `- 理由：` line — a 理由： text elsewhere in the entry must
      // not satisfy anti-abuse ①.
      const hasReason = /^- 渲染面：[^\n]*理由：\S/m.test(body) || /^- 渲染面：[^\n]*\n- 理由：\S/m.test(body);
      if (!hasReason) errors.push(`${head} 渲染面=host-native 缺少非空理由 (防滥用①)`);
      if (staticBoundFiles.length > 0) {
        errors.push(`${head} 渲染面=host-native 绑定含 STATIC 文件（证明存在插件前端组件，防滥用②）: ${staticBoundFiles.join(', ')}`);
      }
      if (hasReason && staticBoundFiles.length === 0) {
        hostNativeSkipU1 = true;
        reminders.push(`${head} 渲染面=host-native（纯服务端协议、由宿主原生渲染，已跳过 U1；须核实客户端零自绘 UI）`);
      }
    }
    // U1: UI REQ (auto) on a UI plugin must bind >= 1 real test file (host-native validated entries exempt).
    if (uiPlugin && level === 'auto' && rows.length > 0 && !hostNativeSkipU1) {
      const uiText = `${head}\n${fieldText(body, '- 原始需求：')}\n${fieldText(body, '- 验收场景与真实宿主契约：')}`;
      if (UI_REQ_RE.test(uiText) && !kinds.includes('real')) {
        errors.push(`${head} UI 需求(auto)绑定缺少真实浏览器/真实布局测试文件 (U1: 需至少 1 个 real 绑定，当前仅 static/logic)`);
      }
    }
  });
  if (active === 0) errors.push('无 active 条目');
  // U3: binding reachability (WARN only).
  const warned = new Set();
  for (const { head, file, abs } of allBindings) {
    const key = `${head}|${file}`;
    if (warned.has(key)) continue;
    const okPlugin = coveredBy(cov, abs, pluginDir);
    const okRoot = manifest.id === 'agent-evolver' && coveredBy(cov, abs, repoRoot);
    if (!okPlugin && !okRoot) {
      warned.add(key);
      warnings.push(`${head} 绑定文件不在任何 test/verify:ui 运行器覆盖内 (U3): ${file}`);
    }
  }
  // U5: layout heuristics (WARN only, UI plugins).
  if (uiPlugin) u5Warnings(pluginDir, warnings);
  return {
    errors, reminders, warnings, id: manifest.id, active, retired, bindings, hybrid, manual,
    uiPlugin, uiReal: realFiles.size,
  };
}

const opts = parseArgs(process.argv.slice(2));
const r = validate(opts.pluginDir);
if (r.errors.length > 0) {
  if (opts.json) console.log(JSON.stringify({ status: 'FAIL', pluginDir: opts.pluginDir, errors: r.errors }, null, 2));
  else for (const e of r.errors) console.error(`[check-requirements] FAIL ${e}`);
  process.exit(1);
}
for (const rem of r.reminders) console.warn(`[check-requirements] REMINDER ${rem}`);
for (const w of r.warnings) console.warn(`[check-requirements] WARN ${w}`);
const summary = `[check-requirements] PASS ${r.id} (active=${r.active} retired=${r.retired} bindings=${r.bindings} hybrid=${r.hybrid} manual=${r.manual} uiReal=${r.uiReal})`;
if (opts.json) console.log(JSON.stringify({ status: 'PASS', pluginDir: opts.pluginDir, ...r, summary }, null, 2));
else console.log(summary);
process.exit(0);
