#!/usr/bin/env node
/**
 * check-log-sanitize.mjs — deterministic C2 error-log hygiene gate (dispatch 65-E, ledger C2).
 *
 * Zero third-party dependencies; Node stable builtins only; LF; standalone executable:
 *   node scripts/check-log-sanitize.mjs [<pluginDir>] [--json]
 *
 * Every plugin declares its OWN genuine sanitizer function names in package.json:
 *   "paseoGates": { "sanitizers": ["sanitizeErrorForLog", ...] }
 * (precise per-repo real names — never a broad pass).
 *
 * Rule: in EVERY production console.(log|warn|error|info|debug|dir|trace|table) (all console.*
 * production log sinks) AND process.(stdout|stderr).write call, an
 * error object / error text must NOT reach the log raw. Forbidden in the call arguments unless
 * wrapped in a whitelisted sanitizer call (or a same-file local variable assigned from one, except
 * when that name is also a catch / .catch binding):
 *   - a bare `.message` / `.stack` / `.cause` / `.stderr` / `.stdout` member expression or `.toString()`;
 *   - `String(<error>)` over an error variable or dangerous error member expression;
 *   - a bare error variable (a catch / .catch binding, or any identifier used elsewhere in the
 *     file as `X.message` / `X.stack`).
 * Plain string variables (e.g. a notification `reason` code, a `line`/`message` string param)
 * are NOT errors and never flagged — zero false positives on the synced fleet.
 *
 * Scans production .ts/.tsx/.js/.mjs; excludes tests, scripts, node_modules, dist, generated
 * runtime-assets, and declaration files. The shared server/local-daemon-connection.ts template
 * (redactAndCapLog) passes normally.
 *
 * Exit: 0 pass; 1 any violation / missing sanitizer declaration.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXCLUDE_DIR = new Set(['node_modules', 'dist', 'scripts', 'tests', 'test', '__tests__', '.git', 'coverage']);
const SOURCE_EXT = /\.(ts|tsx|js|mjs)$/;
const SKIP_FILE = /(\.test\.|\.spec\.|\.d\.ts$|\.d\.mts$|runtime-assets\.generated)/;

function parseArgs(argv) {
  let pluginDir = null; let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') { console.log('Usage: node scripts/check-log-sanitize.mjs [<pluginDir>] [--json]'); process.exit(0); }
    else if (!arg.startsWith('-') && pluginDir === null) pluginDir = arg;
    else { console.error(`[check-log-sanitize] FAIL unknown argument: ${arg}`); process.exit(1); }
  }
  const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return { pluginDir: resolve(pluginDir ?? defaultDir), json };
}

/**
 * Mask non-code text to spaces (preserving length & newlines): line/block comments and the
 * literal text of '...' / "..." / `...` strings. Template `${ ... }` interiors are CODE and
 * are kept (recursively masked), so tokens inside interpolations are still analyzed.
 */
function maskNonCode(src) {
  const out = Array.from(src);
  const n = src.length;
  const blank = (a, b) => { for (let k = a; k < b; k++) { if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; } };
  let i = 0;
  function skipString(quote) {
    const start = i; i++;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === quote) { i++; break; }
      if (quote === '`' && c === '$' && src[i + 1] === '{') {
        // blank the literal up to here, then scan the interpolation as code
        blank(start, i);
        i += 2;
        skipCodeBrace();
        // continue template; reset start to after interpolation
        return skipTemplateRest();
      }
      i++;
    }
    blank(start, i);
  }
  function skipTemplateRest() {
    // we are inside a template after an interpolation; blank literal text until next ${ or closing `
    const start = i;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { i++; blank(start, i); return; }
      if (c === '$' && src[i + 1] === '{') { blank(start, i); i += 2; skipCodeBrace(); return skipTemplateRest(); }
      i++;
    }
    blank(start, i);
  }
  function skipCodeBrace() {
    // scan code until the matching close brace of a ${ ... } (depth starts at 1)
    let depth = 1;
    while (i < n && depth > 0) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') { const s = i; while (i < n && src[i] !== '\n') i++; blank(s, i); continue; }
      if (c === '/' && src[i + 1] === '*') { const s = i; i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i = Math.min(n, i + 2); blank(s, i); continue; }
      if (c === "'" || c === '"') { skipString(c); continue; }
      if (c === '`') { skipString('`'); continue; }
      if (c === '{') { depth++; i++; continue; }
      if (c === '}') { depth--; i++; continue; }
      i++;
    }
  }
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const s = i; while (i < n && src[i] !== '\n') i++; blank(s, i); continue; }
    if (c === '/' && src[i + 1] === '*') { const s = i; i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i = Math.min(n, i + 2); blank(s, i); continue; }
    if (c === "'" || c === '"') { skipString(c); continue; }
    if (c === '`') { skipString('`'); continue; }
    i++;
  }
  return out.join('');
}

/** Extract the balanced-paren argument span of a call starting at openParen index in masked text. */
function callSpan(masked, openParen) {
  let depth = 0;
  for (let k = openParen; k < masked.length; k++) {
    const c = masked[k];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return k; }
  }
  return masked.length - 1;
}

/** Extract the balanced-brace body span starting at openBrace index in masked text. */
function braceSpan(masked, openBrace) {
  let depth = 0;
  for (let k = openBrace; k < masked.length; k++) {
    const c = masked[k];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return k; }
  }
  return masked.length - 1;
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!EXCLUDE_DIR.has(entry.name)) walkFiles(join(dir, entry.name), out); }
    else if (SOURCE_EXT.test(entry.name) && !SKIP_FILE.test(entry.name)) out.push(join(dir, entry.name));
  }
  return out;
}

function lineOf(text, index) {
  let line = 1;
  for (let k = 0; k < index && k < text.length; k++) if (text[k] === '\n') line++;
  return line;
}

function analyzeFile(file, sanitizers) {
  const src = readFileSync(file, 'utf8');
  const masked = maskNonCode(src);
  const violations = [];

  // Error-variable names: catch / .catch bindings; any identifier used as X.message / X.stack;
  // and parameters typed Error (any name) or typed unknown/any with an error-hint name. A plain
  // string-typed or untyped string callback param (e.g. a notification `reason` code) is NOT an
  // error and is never added — this keeps zero false positives on the synced fleet.
  const errorVars = new Set();
  const errorNameHint = new Set(['err', 'error', 'reason', 'cause', 'e', 'ex']);
  const catchBound = new Set();
  const catchScopes = new Map(); // varName -> Array<[lo, hi]>
  const addCatchScope = (name, lo, hi) => {
    catchBound.add(name);
    let list = catchScopes.get(name);
    if (!list) { list = []; catchScopes.set(name, list); }
    list.push([lo, hi]);
  };
  const messageVars = new Set();
  const stringTyped = new Set();
  for (const m of masked.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) {
    const bodyOpen = masked.indexOf('{', m.index + m[0].length);
    if (bodyOpen >= 0) addCatchScope(m[1], bodyOpen, braceSpan(masked, bodyOpen));
    else catchBound.add(m[1]);
  }
  for (const m of masked.matchAll(/\.catch\s*\(\s*(?:async\s+)?\(?\s*([A-Za-z_$][\w$]*)/g)) {
    const callOpen = masked.indexOf('(', m.index);
    if (callOpen >= 0) addCatchScope(m[1], callOpen, callSpan(masked, callOpen));
    else catchBound.add(m[1]);
  }
  const inCatchScope = (name, pos) => {
    const list = catchScopes.get(name);
    return Array.isArray(list) && list.some(([a, b]) => pos >= a && pos <= b);
  };
  for (const m of masked.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*(?:message|stack)\b/g)) messageVars.add(m[1]);
  for (const m of masked.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(Error|unknown|any)\b/g)) {
    if (m[2] === 'Error' || errorNameHint.has(m[1])) errorVars.add(m[1]);
  }
  for (const m of masked.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(string|number|boolean)\b/g)) stringTyped.add(m[1]);
  for (const v of catchBound) errorVars.add(v);
  for (const v of messageVars) errorVars.add(v);
  // A name that is also a plain string/number/boolean-typed value somewhere (and is neither a
  // catch binding nor used as X.message/X.stack) is an overloaded non-error — never flag it bare.
  for (const v of [...errorVars]) {
    if (stringTyped.has(v) && !catchBound.has(v) && !messageVars.has(v)) errorVars.delete(v);
  }
  // Local variables assigned from a whitelisted sanitizer are safe to log.
  const safeVars = new Set();
  if (sanitizers.length) {
    const names = sanitizers.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    for (const m of masked.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?(?:${names})\\s*\\(`, 'g'))) safeVars.add(m[1]);
  }

  const sanitizerSpans = (text, lo, hi) => {
    const spans = [];
    if (!sanitizers.length) return spans;
    for (const name of sanitizers) {
      const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
      re.lastIndex = lo;
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m.index >= hi) break;
        const open = m.index + m[0].length - 1;
        const close = callSpan(text, open);
        spans.push([m.index, close]);
        re.lastIndex = open + 1;
      }
    }
    return spans;
  };
  const inSpan = (spans, pos) => spans.some(([a, b]) => pos >= a && pos <= b);

  // G1-12 / 125-Fix-Z101: scan ALL console.(log|warn|error|info|debug|dir|trace|table) and
  // process.(stdout|stderr).write calls — a raw error token is equally forbidden in every log sink
  // (the capture group is unused; kept non-capturing).
  const consoleRe = /\b(?:console\s*\.\s*(?:log|warn|error|info|debug|dir|trace|table)|process\s*\.\s*(?:stdout|stderr)\s*\.\s*write)\s*\(/g;
  let cm;
  while ((cm = consoleRe.exec(masked)) !== null) {
    const open = cm.index + cm[0].length - 1;
    const close = callSpan(masked, open);
    const argLo = open + 1; const argHi = close;
    const spans = sanitizerSpans(masked, argLo, argHi);
    const found = [];
    // bare .message / .stack / .cause / .stderr / .stdout / .toString()
    for (const m of masked.slice(argLo, argHi).matchAll(/\.\s*(?:(message|stack|cause|stderr|stdout)\b|(toString)\s*(?:\?\.\s*)?\()/g)) {
      const pos = argLo + m.index;
      const what = m[1] ? `bare .${m[1]}` : 'bare .toString()';
      if (!inSpan(spans, pos)) found.push({ pos, what });
    }
    // String(<error>) not wrapped
    for (const m of masked.slice(argLo, argHi).matchAll(/\bString\s*\(/g)) {
      const pos = argLo + m.index;
      if (inSpan(spans, pos)) continue;
      const sOpen = pos + m[0].length - 1; const sClose = callSpan(masked, sOpen);
      const inner = masked.slice(sOpen + 1, sClose);
      if (/\.\s*(?:message|stack|cause|stderr|stdout)\b|\.\s*toString\s*(?:\?\.\s*)?\(/.test(inner) || [...errorVars].some((v) => new RegExp(`\\b${v}\\b`).test(inner))) {
        found.push({ pos, what: 'bare String(error)' });
      }
    }
    // bare error variable identifiers (not property keys, not safe locals outside a catch binding scope, not wrapped)
    for (const v of errorVars) {
      const re = new RegExp(`(?<![.\\w$])${v}\\b`, 'g');
      const slice = masked.slice(argLo, argHi);
      let m;
      while ((m = re.exec(slice)) !== null) {
        const pos = argLo + m.index;
        if (safeVars.has(v) && !inCatchScope(v, pos)) continue;
        if (inSpan(spans, pos)) continue;
        // skip property keys (followed by ':') and member bases (followed by '.')
        const after = masked.slice(pos + v.length, pos + v.length + 2).trimStart();
        if (after.startsWith(':') || after.startsWith('.')) continue;
        found.push({ pos, what: `bare error variable "${v}"` });
      }
    }
    if (found.length) {
      const line = lineOf(src, cm.index);
      const snippet = src.slice(cm.index, Math.min(src.length, close + 1)).split('\n')[0].trim();
      violations.push({ file, line, kinds: [...new Set(found.map((f) => f.what))], snippet: snippet.slice(0, 160) });
    }
    consoleRe.lastIndex = close + 1;
  }
  return violations;
}

const opts = parseArgs(process.argv.slice(2));
const pkgPath = join(opts.pluginDir, 'package.json');
if (!existsSync(pkgPath)) { console.error(`[check-log-sanitize] FAIL package.json missing: ${pkgPath}`); process.exit(1); }
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
const sanitizers = pkg.paseoGates?.sanitizers;
if (!Array.isArray(sanitizers)) {
  console.error(`[check-log-sanitize] FAIL ${pkg.name ?? opts.pluginDir}: package.json must declare paseoGates.sanitizers (array of this repo's genuine sanitizer names)`);
  process.exit(1);
}
const files = walkFiles(opts.pluginDir);
const all = [];
for (const f of files) for (const v of analyzeFile(f, sanitizers)) all.push({ ...v, file: relative(opts.pluginDir, f) });
if (all.length) {
  if (opts.json) console.log(JSON.stringify({ status: 'FAIL', pluginDir: opts.pluginDir, sanitizers, violations: all }, null, 2));
  else for (const v of all) console.error(`[check-log-sanitize] FAIL ${v.file}:${v.line} ${v.kinds.join(', ')} :: ${v.snippet}`);
  process.exit(1);
}
const summary = `[check-log-sanitize] PASS ${pkg.name ?? opts.pluginDir} (files=${files.length} sanitizers=${sanitizers.length})`;
if (opts.json) console.log(JSON.stringify({ status: 'PASS', pluginDir: opts.pluginDir, files: files.length, sanitizers, summary }, null, 2));
else console.log(summary);
process.exit(0);
