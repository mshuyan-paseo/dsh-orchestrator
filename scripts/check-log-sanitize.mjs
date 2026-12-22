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
 * Dispatch 143-M additions:
 *   M02  dual-package repos (agent-evolver) also walk the ROOT CLI src/ tree with the same rule.
 *   M03  the whitelist is no longer name-only: every declared sanitizer is executed in an isolated
 *        child with combined path/email/credential sentinels. A leaking function FAILs. A
 *        function that cannot be executed directly must declare a behavior test in package.json
 *        paseoGates.sanitizerTests[name] = { file, needle } (active test definition, literal
 *        needle, file mentions the sanitizer name); missing/invalid declaration FAILs.
 *   M07  String.raw`…` generated script bodies are masked as CODE (comments/strings stripped),
 *        not blanked as inert template text.
 *
 * Exit: 0 pass; 1 any violation / missing sanitizer declaration.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
  function isStringRawTag(backtickPos) {
    const before = src.slice(Math.max(0, backtickPos - 48), backtickPos);
    return /String\s*\.\s*raw\s*$/.test(before);
  }
  function skipString(quote) {
    const start = i;
    // Dispatch 143-M M07: a String.raw`…` template is a GENERATED SCRIPT BODY (dsh-launcher.ts),
    // not inert prose. Its literal text is scanned as code (comments/strings masked recursively),
    // so a bare err.message / raw process.stderr.write regression inside the generated launcher
    // is visible to the gate. Ordinary template literals keep the legacy blanking behavior.
    if (quote === '`' && isStringRawTag(start)) {
      let j = start + 1;
      while (j < n) {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '`') break;
        j++;
      }
      const content = src.slice(start + 1, j);
      const maskedContent = maskNonCode(content);
      for (let k = 0; k < maskedContent.length && start + 1 + k < n; k++) out[start + 1 + k] = maskedContent[k];
      i = Math.min(n, j + 1);
      return;
    }
    i++;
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

/* ------------------------------------------------------------------ */
/* M03 (dispatch 143-M): whitelisted names must PROVE redaction semantics                    */
/* ------------------------------------------------------------------ */

const SENTINEL_INPUT = "EACCES: permission denied, open 'C:\\Users\\SentinelUser\\Private Dir\\secret.txt'; contact sentinel.person@example.invalid; Authorization: Bearer sentinelBearerToken0123456789; token=\"sentinelTokenValue123\"";
const SENTINEL_PATH_MARKERS = ['SentinelUser', 'Private Dir', 'secret.txt'];
const SENTINEL_EMAIL_MARKERS = ['sentinel.person@example.invalid'];
const SENTINEL_CREDENTIAL_MARKERS = ['sentinelBearerToken0123456789', 'sentinelTokenValue123'];
const TEST_DEF_RE = /\b(?:test|it|xit|xtest|check)\s*(?:\.\s*\w+)?\s*\(/;
const TEST_SKIP_PATTERNS = [/\b(?:test|it|describe)\s*\.\s*skip(?:If)?\s*\(/, /skip:\s*true/, /\b(?:xit|xtest)\s*\(/];

// Inline worker: import one exported production sanitizer (Node 24 type stripping) and call it
// with the combined path/email/credential sentinel. A resolve hook maps TS NodeNext style
// `.js` imports to the real `.ts` sibling so root CLI modules become executable too.
const PROBE_WORKER = String.raw`
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if ((specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) && context.parentURL) {
        const base = dirname(fileURLToPath(context.parentURL));
        const tries = [];
        if (specifier.endsWith('.js')) tries.push(specifier.slice(0, -3) + '.ts', specifier.slice(0, -3) + '.tsx', specifier.slice(0, -3) + '.mjs');
        tries.push(specifier + '.ts', specifier + '.tsx', specifier + '.mjs', specifier + '.js', specifier + '/index.ts', specifier + '/index.js');
        for (const rel of tries) {
          const abs = resolvePath(base, rel);
          if (existsSync(abs)) return { url: pathToFileURL(abs).href, shortCircuit: true };
        }
      }
      throw error;
    }
  },
});
const [file, name] = process.argv.slice(1);
const SAMPLE = "EACCES: permission denied, open 'C:\\Users\\SentinelUser\\Private Dir\\secret.txt'; contact sentinel.person@example.invalid; Authorization: Bearer sentinelBearerToken0123456789; token=\"sentinelTokenValue123\"";
const finish = (obj) => { console.log(JSON.stringify(obj)); process.exit(0); };
try {
  const mod = await import(pathToFileURL(resolvePath(file)).href);
  const fn = mod[name];
  if (typeof fn !== 'function') finish({ ok: false, reason: 'not an exported function' });
  const results = [];
  for (const input of [SAMPLE, new Error(SAMPLE)]) {
    try {
      let out = fn(input);
      if (out && typeof out.then === 'function') out = await out;
      if (typeof out === 'string') results.push(out);
    } catch (error) { /* a sanitizer may accept only one of the two input shapes */ }
  }
  if (results.length === 0) finish({ ok: false, reason: 'returned non-string or threw for both string and Error sentinel inputs' });
  const leaks = [];
  if (results.some((out) => /SentinelUser|Private Dir|secret\.txt/.test(out))) leaks.push('path');
  if (results.some((out) => out.includes('sentinel.person@example.invalid'))) leaks.push('email');
  if (results.some((out) => out.includes('sentinelBearerToken0123456789') || out.includes('sentinelTokenValue123'))) leaks.push('credential');
  finish({ ok: true, leaks, sample: results[0].slice(0, 160) });
} catch (error) {
  finish({ ok: false, reason: String(error && error.message ? error.message : error).slice(0, 220) });
}
`;

function probeSanitizer(absFile, name) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', PROBE_WORKER, absFile, name], {
    encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return { ok: false, reason: `probe process failed (${r.error ? r.error.message : 'exit ' + r.status})` };
  const line = String(r.stdout ?? '').trim().split('\n').filter(Boolean).pop();
  try {
    const parsed = JSON.parse(line);
    return parsed;
  } catch {
    return { ok: false, reason: 'probe produced no parsable result' };
  }
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Validate a declared behavior test for a non-directly-executable sanitizer:
 *   package.json paseoGates.sanitizerTests[name] = { file, needle }
 * `file` is an existing repo test file, `needle` is a literal title of an active (non-skipped)
 * test definition, and the file must mention the sanitizer by name. Anything less is a failure.
 */
function validateSanitizerTest(name, declaration, pluginDir, dualRoot) {
  if (declaration === undefined) {
    return { ok: false, reason: `package.json paseoGates.sanitizerTests["${name}"] missing (declare { file, needle } pointing to the behavior test)` };
  }
  if (declaration === null || typeof declaration !== 'object' || Array.isArray(declaration)
      || typeof declaration.file !== 'string' || !declaration.file.trim()
      || typeof declaration.needle !== 'string' || !declaration.needle.trim()) {
    return { ok: false, reason: `paseoGates.sanitizerTests["${name}"] must be { file, needle } with non-empty strings` };
  }
  const repoRoot = dualRoot ?? pluginDir;
  const bases = dualRoot ? [dualRoot, pluginDir] : [pluginDir];
  let abs = null;
  for (const base of bases) {
    const cand = resolve(base, declaration.file);
    const rel = relative(repoRoot, cand);
    if (isAbsolute(rel) || rel.startsWith('..')) continue;
    if (existsSync(cand) && statSync(cand).isFile()) { abs = cand; break; }
  }
  if (!abs) return { ok: false, reason: `declared behavior test file not found inside the repo: ${declaration.file}` };
  const src = readFileSync(abs, 'utf8');
  if (!src.includes(declaration.needle)) return { ok: false, reason: `declared behavior test needle not found literally in ${declaration.file}: ${declaration.needle}` };
  if (!new RegExp(`\\b${escapeRe(name)}\\b`).test(src)) return { ok: false, reason: `declared behavior test ${declaration.file} does not mention the sanitizer name ${name}` };
  const lines = src.split('\n');
  const hitIdxs = lines.map((l, i) => (l.includes(declaration.needle) ? i : -1)).filter((i) => i >= 0);
  const anchors = hitIdxs.filter((i) => TEST_DEF_RE.test(lines[i]) || (i > 0 && TEST_DEF_RE.test(lines[i - 1])) || (i < lines.length - 1 && TEST_DEF_RE.test(lines[i + 1])));
  if (anchors.length === 0) return { ok: false, reason: `declared behavior test needle is not anchored to an active test definition in ${declaration.file}` };
  for (const idx of anchors) {
    const window = lines.slice(Math.max(0, idx - 2), idx + 3).join('\n');
    if (TEST_SKIP_PATTERNS.some((re) => re.test(window))) return { ok: false, reason: `declared behavior test is skipped in ${declaration.file}` };
  }
  return { ok: true, file: declaration.file };
}

function evaluateSanitizers({ sanitizers, pkg, pluginDir, dualRoot, rootPkg, files }) {
  const declarations = {
    ...(pkg.paseoGates?.sanitizerTests ?? {}),
    ...(dualRoot ? (rootPkg?.paseoGates?.sanitizerTests ?? {}) : {}),
  };
  const checks = [];
  for (const name of sanitizers) {
    const defRe = new RegExp(`^\\s*export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${escapeRe(name)}\\b`, 'm');
    const candidates = files.filter((entry) => defRe.test(readFileSync(entry.abs, 'utf8')));
    const attempts = [];
    for (const cand of candidates) {
      const probe = probeSanitizer(cand.abs, name);
      attempts.push({ file: cand.label, ...probe });
      if (probe.ok && probe.leaks.length === 0) break;
    }
    const passAttempt = attempts.find((a) => a.ok && a.leaks.length === 0);
    if (passAttempt) {
      checks.push({ name, status: 'executed-pass', file: passAttempt.file });
      continue;
    }
    const leaking = attempts.filter((a) => a.ok);
    if (leaking.length > 0) {
      const leaks = [...new Set(leaking.flatMap((a) => a.leaks))];
      checks.push({
        name, status: 'executed-leaks', leaks, files: leaking.map((a) => a.file),
        problem: `sanitizer ${name} leaks ${leaks.join('/')} sentinel(s) when executed (${leaking.map((a) => a.file).join(', ')})`,
      });
      continue;
    }
    const why = candidates.length === 0
      ? 'no exported production definition found for direct execution'
      : `direct execution unavailable (${attempts.map((a) => `${a.file}: ${a.reason}`).join('; ')})`;
    const declaration = validateSanitizerTest(name, declarations[name], pluginDir, dualRoot);
    if (declaration.ok) {
      checks.push({ name, status: 'declared-behavior-test', reason: why, declaration: declarations[name], file: declaration.file });
    } else {
      checks.push({ name, status: 'missing-or-invalid-behavior-test', reason: why, declarationError: declaration.reason, problem: `sanitizer ${name} is not directly executable (${why}) and ${declaration.reason}` });
    }
  }
  return checks;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

const opts = parseArgs(process.argv.slice(2));
const pkgPath = join(opts.pluginDir, 'package.json');
if (!existsSync(pkgPath)) { console.error(`[check-log-sanitize] FAIL package.json missing: ${pkgPath}`); process.exit(1); }
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
const sanitizers = pkg.paseoGates?.sanitizers;
if (!Array.isArray(sanitizers)) {
  console.error(`[check-log-sanitize] FAIL ${pkg.name ?? opts.pluginDir}: package.json must declare paseoGates.sanitizers (array of this repo's genuine sanitizer names)`);
  process.exit(1);
}

// M02 (dispatch 143-M): dual-package repos (agent-evolver) also scan the ROOT CLI src/ tree.
let dualRoot = null;
let rootPkg = null;
if (basename(opts.pluginDir) === 'paseo-plugin') {
  const candidateRoot = dirname(opts.pluginDir);
  const rootPkgPath = join(candidateRoot, 'package.json');
  if (existsSync(rootPkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(rootPkgPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed.name === 'agent-evolver') { dualRoot = candidateRoot; rootPkg = parsed; }
    } catch { /* not a dual-package root */ }
  }
}
const scanRoots = [{ dir: opts.pluginDir, base: dualRoot ?? opts.pluginDir }];
if (dualRoot) {
  const rootSrc = join(dualRoot, 'src');
  if (existsSync(rootSrc) && statSync(rootSrc).isDirectory()) scanRoots.push({ dir: rootSrc, base: dualRoot });
}
const files = [];
for (const root of scanRoots) {
  for (const abs of walkFiles(root.dir)) {
    files.push({ abs, label: relative(root.base, abs).replace(/\\/g, '/') });
  }
}

const all = [];
for (const entry of files) {
  for (const v of analyzeFile(entry.abs, sanitizers)) all.push({ ...v, file: entry.label });
}
const sanitizerChecks = evaluateSanitizers({ sanitizers, pkg, pluginDir: opts.pluginDir, dualRoot, rootPkg, files });
const sanitizerProblems = sanitizerChecks.filter((c) => c.problem).map((c) => c.problem);

if (all.length || sanitizerProblems.length) {
  if (opts.json) {
    console.log(JSON.stringify({ status: 'FAIL', pluginDir: opts.pluginDir, sanitizers, violations: all, sanitizerChecks }, null, 2));
  } else {
    for (const v of all) console.error(`[check-log-sanitize] FAIL ${v.file}:${v.line} ${v.kinds.join(', ')} :: ${v.snippet}`);
    for (const p of sanitizerProblems) console.error(`[check-log-sanitize] FAIL ${p}`);
  }
  process.exit(1);
}
const summary = `[check-log-sanitize] PASS ${pkg.name ?? opts.pluginDir} (files=${files.length} sanitizers=${sanitizers.length})`;
if (opts.json) console.log(JSON.stringify({ status: 'PASS', pluginDir: opts.pluginDir, files: files.length, sanitizers, sanitizerChecks, summary }, null, 2));
else console.log(summary);
process.exit(0);
