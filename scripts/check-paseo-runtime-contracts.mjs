#!/usr/bin/env node
/**
 * check-paseo-runtime-contracts.mjs — AST-based static runtime-contract regression gate.
 *
 * Paseo 0.23.0 changed two host contracts that TypeScript's type checker cannot express and that
 * already caused real fleet incidents (R215 Batch A/C; R232 review round 1):
 *
 *   Rule A — scoped-paseo-escape (P-1)
 *     An RPC / subscription handler receives a caller-scoped `context.paseo`. The host disposes it
 *     as soon as the handler settles. The handler MAY use it directly inside its own awaited
 *     lifetime (e.g. `await handle(context.paseo)`), but MUST NOT store it in a module/closure/
 *     class/object field, wrap it in an object/array/template/return value or returned closure,
 *     hand it to a timer/Promise/event callback, or pass it to a long-lived sink or an un-awaited
 *     call.
 *
 *     Implementation is a REAL TypeScript AST analysis (`ts.createSourceFile`), never regex or
 *     line scanning:
 *       - locate RPC/subscription handlers registered via `server.handle(...)`, `addRpc(...)`,
 *         `addSubscription(...)` and wrapper helpers such as `handleSanitized(...)`;
 *       - bind the handler's SECOND formal parameter (arbitrary identifier, TS annotations,
 *         destructuring `{ paseo }` / `{ paseo: api }`, parameter default);
 *       - compute taint closure sets `contextTaints` / `paseoTaints` over handler-scope bindings
 *         (alias bindings `const c = ctx`, `let c; c = ctx`, destructured `const { paseo } = ctx`,
 *         `const p = ctx.paseo`, `const p = ctx?.paseo`, later assignments, chains);
 *       - inspect every escape form on the AST: outer/member assignments, object shorthand /
 *         arbitrary keys / arrays, returns including closures, template expressions, timers,
 *         microtasks, event listeners, Promise executors and `.then/.catch/.finally` callbacks
 *         (including optional chaining and tainted promise receiver chains), `void` background
 *         work/IIFEs, known long-lived sinks (`bind`, `attach*`, `start*`, `register*`, `*.set`,
 *         ...) and any un-awaited/un-returned call that touches tainted API.
 *
 *     DOCUMENTED BOUNDARIES (kept intentionally allowed; locked by selftest):
 *       - direct awaited or directly returned calls inside the handler lifetime, e.g.
 *         `await helper(ctx.paseo)`, `return helper(ctx.paseo)`, `await ctx.paseo.agents.list()`;
 *       - local taint aliases (`const p = ctx.paseo; await p.agents.list()`);
 *       - explicit 0.22.4 compatibility branches (`if (!servicePaseo) ...`, the `else` of
 *         `if (servicePaseo) ...`, `if (options.paseo) ... else ...`) and reviewed legacy seam
 *         methods whose name contains `Legacy` or `LongLived`;
 *       - hooks / agent-tool callbacks are NOT RPC/subscription handlers (the 0.23.0 host gives
 *         them the long-lived plugin-scope API).
 *
 *   Rule B — direct-paseo-storage (P-3)
 *     Production code must not construct or read the pre-0.23.0 internal `~/.paseo/agents` JSON
 *     directory (migrated to `agents.migrated` in 0.23.0). The AST rule tracks `path`/`node:path`
 *     imports, namespace aliases, named/aliased imports (`import { join as j }`), destructuring
 *     (`const { join: j } = path`), local function aliases (`const j = path.join`), same-scope
 *     const strings, binary concatenation, template literals and multi-stage path construction.
 *     It triggers ONLY on real path-construction calls, filesystem calls, or path-construction
 *     variable assignments — help/log/documentation text strings are never flagged.
 *
 *     Reviewed offline compatibility fallbacks may opt in with a strictly bound, auditable
 *     allowlist comment:
 *
 *       // paseo-runtime-contract-allow: legacy-json-fallback (agent-evolver)
 *
 *     Allowlist rules (R232 round 2):
 *       - Rule B ONLY. Rule A (`scoped-paseo-escape`) can NEVER be exempted.
 *       - Bound to exactly ONE adjacent AST statement: a leading comment exempts only the single
 *         statement immediately following it; a trailing comment exempts its statement only when
 *         that physical line contains exactly one independent statement. Two statements on one
 *         line or split across lines are never both exempted by one hint.
 *       - Every `paseo-runtime-contract-allow:` occurrence in a comment block must be well-formed
 *         and must actually match Rule B violations; malformed, dangling or surplus markers
 *         report L1.
 *       - Reason must be structured multi-word kebab-case and not a placeholder; scope must
 *         exactly equal the scanned repository name or plugin id.
 *
 * TypeScript resolution: target plugin `package.json` → repository root `package.json` → the
 * script's own neighbouring `node_modules`. Resolution failure is FAIL-CLOSED (non-zero error).
 *
 * Usage:
 *   node scripts/check-paseo-runtime-contracts.mjs [<pluginDir>] [--json] [--list-files]
 *
 * Exit codes: 0 pass; 1 any violation / invalid invocation / unresolved TypeScript.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULE_SCOPED_ESCAPE = 'scoped-paseo-escape';
export const RULE_DIRECT_STORAGE = 'direct-paseo-storage';
export const ALLOW_DIRECTIVE = 'paseo-runtime-contract-allow';
export const ALLOW_REASON_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
export const ALLOW_PLACEHOLDER_SEGMENTS = new Set([
  'temp', 'foo', 'bar', 'baz', 'test', 'reason', 'todo', 'fixme', 'placeholder', 'xxx', 'none', 'any',
  'allow', 'ignore', 'bypass', 'skip', 'ok', 'valid', 'example', 'demo', 'dummy', 'sample',
]);

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'coverage', '.work', '.cache',
  'tests', 'test', '__tests__', 'fixtures', '__fixtures__', 'scripts', 'docs', 'artifacts', '.github',
  '.vscode', '.idea', 'tmp', 'temp', 'generated', 'templates', 'template-approvals', 'r194-lite',
]);
const IGNORED_FILE_RE = /(?:\.d\.ts|\.test\.|\.spec\.|\.e2e\.|\.browser\.|\.structure\.|-selftest\.)/i;

/* --------------------------------------------------------------------------------------------- */
/* CLI                                                                                           */
/* --------------------------------------------------------------------------------------------- */

function usage() {
  console.log('Usage: node scripts/check-paseo-runtime-contracts.mjs [<pluginDir>] [--json] [--list-files]');
}

export function parseCliArgs(argv) {
  const opts = { pluginDir: null, json: false, listFiles: false, help: false };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--list-files') opts.listFiles = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (!arg.startsWith('-') && opts.pluginDir === null) opts.pluginDir = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

/* --------------------------------------------------------------------------------------------- */
/* Production file discovery                                                                     */
/* --------------------------------------------------------------------------------------------- */

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function walkSourceFiles(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.') continue;
      walkSourceFiles(abs, out);
    } else if (entry.isFile()) {
      if (!SOURCE_EXT_RE.test(entry.name) || IGNORED_FILE_RE.test(entry.name)) continue;
      out.push(abs);
    }
  }
  return out;
}

/** Resolve scan roots for a plugin directory, including the dual-package root `src/`. */
export function resolveScanRoots(pluginDirInput) {
  let pluginDir = resolve(pluginDirInput);
  let dualRoot = null;
  if (!existsSync(join(pluginDir, 'package.json')) && isDir(join(pluginDir, 'paseo-plugin'))) {
    const nested = join(pluginDir, 'paseo-plugin');
    if (existsSync(join(nested, 'package.json'))) {
      dualRoot = pluginDir;
      pluginDir = nested;
    }
  }
  if (!existsSync(join(pluginDir, 'package.json'))) {
    throw new Error(`package.json missing in plugin directory: ${pluginDir}`);
  }
  let manifest = {};
  try { manifest = JSON.parse(readFileSync(join(pluginDir, 'paseo-plugin.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { manifest = {}; }
  const parent = dirname(pluginDir);
  const isDual = basename(pluginDir) === 'paseo-plugin'
    && (manifest.id === 'agent-evolver' || existsSync(join(parent, 'src')))
    && existsSync(join(parent, 'package.json'));
  if (isDual) dualRoot = parent;
  const roots = [];
  if (dualRoot) {
    if (isDir(join(dualRoot, 'src'))) roots.push({ dir: join(dualRoot, 'src'), base: dualRoot });
    roots.push({ dir: pluginDir, base: pluginDir });
  } else {
    roots.push({ dir: pluginDir, base: pluginDir });
  }
  return { pluginDir, repoRoot: dualRoot ?? pluginDir, dual: Boolean(dualRoot), roots, manifest };
}

export function listProductionFiles(pluginDirInput) {
  const info = resolveScanRoots(pluginDirInput);
  const seen = new Set();
  const files = [];
  for (const { dir, base } of info.roots) {
    for (const abs of walkSourceFiles(dir)) {
      const relFromBase = relative(base, abs);
      if (relFromBase.split(sep).slice(0, -1).some((seg) => IGNORED_DIRS.has(seg))) continue;
      if (seen.has(abs)) continue;
      seen.add(abs);
      files.push({ abs, rel: relative(info.repoRoot, abs).replace(/\\/g, '/') });
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { ...info, files };
}

/* --------------------------------------------------------------------------------------------- */
/* TypeScript module resolution (fail-closed)                                                    */
/* --------------------------------------------------------------------------------------------- */

const SCRIPT_FILE = fileURLToPath(import.meta.url);

export function resolveTypeScript(pluginDir, repoRoot) {
  const anchors = [];
  for (const dir of [pluginDir, repoRoot]) {
    if (dir) anchors.push({ label: `plugin package.json (${dir})`, anchor: join(dir, 'package.json') });
  }
  anchors.push({ label: 'gate script location', anchor: SCRIPT_FILE });
  anchors.push({ label: 'gate script package.json', anchor: join(dirname(SCRIPT_FILE), 'package.json') });
  const tried = [];
  const seen = new Set();
  for (const { label, anchor } of anchors) {
    if (seen.has(anchor)) continue;
    seen.add(anchor);
    try {
      const req = createRequire(anchor);
      const resolved = req.resolve('typescript');
      const loaded = req(resolved);
      const ts = loaded?.default ?? loaded;
      if (typeof ts?.createSourceFile !== 'function') {
        tried.push(`${label}: resolved ${resolved} but it does not export createSourceFile`);
        continue;
      }
      return { ts, resolved, label };
    } catch (error) {
      tried.push(`${label}: ${error?.code ?? error?.message ?? error}`);
    }
  }
  throw new Error(`unable to resolve TypeScript ('typescript') for AST runtime-contract scan (fail-closed; never silently passes). Tried: ${tried.join(' | ')}. Ensure typescript is installed in the plugin/repository node_modules.`);
}

/* --------------------------------------------------------------------------------------------- */
/* AST utilities                                                                                 */
/* --------------------------------------------------------------------------------------------- */

function scriptKindFor(ts, filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function offsetToLine(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function lineOfNode(ts, sf, starts, node) {
  return offsetToLine(starts, node.getStart(sf));
}

function buildParentMap(ts, sf) {
  const parent = new Map();
  const visit = (node) => {
    ts.forEachChild(node, (child) => {
      parent.set(child, node);
      visit(child);
    });
  };
  visit(sf);
  return parent;
}

function unwrapExpr(ts, node) {
  let cur = node;
  for (;;) {
    if (!cur) return cur;
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)
      || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    return cur;
  }
}

function isFunctionLike(ts, node) {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)
    || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node);
}

function isStatementNode(ts, node) {
  return ts.isVariableStatement(node) || ts.isExpressionStatement(node) || ts.isReturnStatement(node)
    || ts.isIfStatement(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
    || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isSwitchStatement(node) || ts.isTryStatement(node)
    || ts.isThrowStatement(node) || ts.isBreakStatement(node) || ts.isContinueStatement(node)
    || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isImportDeclaration(node)
    || ts.isExportDeclaration(node) || ts.isExportAssignment(node) || ts.isModuleDeclaration(node)
    || ts.isLabeledStatement(node) || ts.isWithStatement(node) || ts.isEmptyStatement(node) || ts.isDebuggerStatement(node)
    || ts.isBlock(node) || (typeof ts.isExpressionStatement === 'function' && ts.isExpressionStatement(node));
}

/* --------------------------------------------------------------------------------------------- */
/* Comment collection (TypeScript scanner; used ONLY for allowlist directives)                   */
/* --------------------------------------------------------------------------------------------- */

function collectComments(ts, text) {
  const comments = [];
  void ts;
  // Lexical comment extraction only (never used for rule decisions). A small state machine is used
  // instead of ts.createScanner because the raw scanner needs parser-driven template rescanning;
  // without it a trailing comment after a template literal could be swallowed.
  const n = text.length;
  const regexPrefixChars = new Set(['', '=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>']);
  const regexPrefixWords = new Set(['return', 'case', 'throw', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'yield', 'await', 'else', 'do']);
  let i = 0;
  let lastSig = '';
  let lastWord = '';
  while (i < n) {
    const c = text[i];
    const d = i + 1 < n ? text[i + 1] : '';
    if (c === '/' && d === '/') {
      const start = i;
      while (i < n && text[i] !== '\n') i += 1;
      comments.push({ start, end: i, text: text.slice(start, i) });
      continue;
    }
    if (c === '/' && d === '*') {
      const start = i;
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      comments.push({ start, end: i, text: text.slice(start, i) });
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      i += 1;
      while (i < n) {
        const ch = text[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) { i += 1; break; }
        if (ch === '\n') { i += 1; break; }
        i += 1;
      }
      lastSig = quote; lastWord = '';
      continue;
    }
    if (c === '`') {
      i += 1;
      while (i < n) {
        const ch = text[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '`') { i += 1; break; }
        i += 1;
      }
      lastSig = '`'; lastWord = '';
      continue;
    }
    if (c === '/') {
      const regexAllowed = regexPrefixChars.has(lastSig) || regexPrefixWords.has(lastWord);
      if (regexAllowed) {
        i += 1;
        let inClass = false;
        while (i < n) {
          const ch = text[i];
          if (ch === '\\') { i += 2; continue; }
          if (ch === '\n') break;
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          if (ch === '/' && !inClass) { i += 1; break; }
          i += 1;
        }
        while (i < n && /[a-z]/i.test(text[i])) i += 1;
        lastSig = '/'; lastWord = '';
        continue;
      }
    }
    if (!/\s/.test(c)) {
      lastSig = c;
      if (/[A-Za-z0-9_$]/.test(c)) lastWord += c;
      else lastWord = '';
    }
    i += 1;
  }
  return comments;
}

/* --------------------------------------------------------------------------------------------- */
/* Lexical binding model (shared by Rule A taint closure and Rule B symbol evaluation)           */
/* --------------------------------------------------------------------------------------------- */

function buildBindingModel(ts, sf) {
  const nodeScope = new Map();
  const fnScopeByNode = new Map();
  const bindingByDecl = new Map();
  const bindings = [];
  let nextId = 0;
  const rootScope = { parent: null, node: sf, isFunction: false, bindings: new Map(), id: 0 };
  const declare = (scope, name, declNode, kind, extra = {}) => {
    if (!scope.bindings.has(name)) {
      const binding = {
        id: ++nextId, name, scope, kind, flags: { context: false, paseo: false, pathNamespace: false, fsNamespace: false },
        pathFn: null, fsFn: null, declaration: null, bindingElement: null, importModule: null, importedName: null,
      };
      scope.bindings.set(name, binding);
      bindings.push(binding);
    }
    const binding = scope.bindings.get(name);
    Object.assign(binding, extra);
    if (declNode) {
      bindingByDecl.set(declNode, binding);
      nodeScope.set(declNode, scope);
    }
    return binding;
  };
  const nearestFunctionScope = (scope) => {
    let cur = scope;
    while (cur && !cur.isFunction) cur = cur.parent;
    return cur ?? rootScope;
  };
  const declarePattern = (scope, nameNode, declaration, bindingElement = null) => {
    if (!nameNode) return;
    if (ts.isIdentifier(nameNode)) {
      declare(scope, nameNode.text, nameNode, 'variable', { declaration, bindingElement });
      return;
    }
    if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) {
        if (ts.isOmittedExpression(el)) continue;
        if (ts.isBindingElement(el)) {
          declarePattern(scope, el.name, declaration, bindingElement ?? el);
        }
      }
    }
  };
  const declareParams = (fnScope, fnNode) => {
    for (const param of fnNode.parameters ?? []) {
      let nameNode = param.name;
      if (ts.isIdentifier(nameNode)) {
        const b = declare(fnScope, nameNode.text, nameNode, 'param', { declaration: param });
        b.paramOwner = fnNode;
        b.paramIndex = fnNode.parameters.indexOf(param);
      } else {
        declarePattern(fnScope, nameNode, param);
        for (const el of (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) ? nameNode.elements : []) {
          if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
            const b = bindingByDecl.get(el.name);
            if (b) { b.kind = 'param'; b.paramOwner = fnNode; b.paramIndex = fnNode.parameters.indexOf(param); }
          }
        }
      }
      // Mark parameter node + type subtree scope for completeness.
      nodeScope.set(param, fnScope);
    }
  };
  const visit = (node, scope) => {
    if (!node) return;
    nodeScope.set(node, scope);
    if (ts.isImportDeclaration(node)) {
      const moduleText = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
      const clause = node.importClause;
      if (clause) {
        if (clause.name) declare(scope, clause.name.text, clause.name, 'import', { importModule: moduleText, importedName: 'default' });
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            declare(scope, clause.namedBindings.name.text, clause.namedBindings.name, 'import', { importModule: moduleText, importedName: '*' });
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              const imported = spec.propertyName ? spec.propertyName.text : spec.name.text;
              declare(scope, spec.name.text, spec.name, 'import', { importModule: moduleText, importedName: imported });
            }
          }
        }
      }
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      const isVar = list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Var) !== 0;
      const declScope = isVar ? nearestFunctionScope(scope) : scope;
      declarePattern(declScope, node.name, node);
      if (node.initializer) visit(node.initializer, scope);
      return;
    }
    if (ts.isFunctionDeclaration(node)) {
      if (node.name) declare(scope, node.name.text, node.name, 'function', { declaration: node });
      const fnScope = { parent: scope, node, isFunction: true, bindings: new Map(), id: bindings.length + 1 };
      fnScopeByNode.set(node, fnScope);
      nodeScope.set(node, fnScope);
      declareParams(fnScope, node);
      if (node.body) visit(node.body, fnScope);
      return;
    }
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
      || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node)) {
      const fnScope = { parent: scope, node, isFunction: true, bindings: new Map(), id: bindings.length + 1 };
      fnScopeByNode.set(node, fnScope);
      nodeScope.set(node, fnScope);
      if ((ts.isFunctionExpression(node)) && node.name) declare(fnScope, node.name.text, node.name, 'function', { declaration: node });
      declareParams(fnScope, node);
      if (node.body) visit(node.body, fnScope);
      return;
    }
    if (ts.isBlock(node)) {
      const blockScope = { parent: scope, node, isFunction: false, bindings: new Map(), id: bindings.length + 1 };
      for (const stmt of node.statements) visit(stmt, blockScope);
      return;
    }
    if (ts.isCatchClause(node)) {
      const catchScope = { parent: scope, node, isFunction: false, bindings: new Map(), id: bindings.length + 1 };
      if (node.variableDeclaration) declarePattern(catchScope, node.variableDeclaration.name, node.variableDeclaration);
      if (node.block) visit(node.block, catchScope);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(sf, rootScope);
  const resolveBinding = (identifierNode) => {
    if (!identifierNode || !ts.isIdentifier(identifierNode)) return null;
    let scope = nodeScope.get(identifierNode) ?? nodeScope.get(identifierNode.parent);
    while (scope) {
      const b = scope.bindings.get(identifierNode.text);
      if (b) return b;
      scope = scope.parent;
    }
    return null;
  };
  const bindingIsWithinScope = (binding, ancestorScope) => {
    let s = binding?.scope;
    while (s) {
      if (s === ancestorScope) return true;
      s = s.parent;
    }
    return false;
  };
  return { rootScope, nodeScope, fnScopeByNode, bindingByDecl, bindings, resolveBinding, bindingIsWithinScope };
}

/* --------------------------------------------------------------------------------------------- */
/* Allowlist directive parsing/validation/statement binding                                    */
/* --------------------------------------------------------------------------------------------- */

const ALLOW_HINT_RE = new RegExp(`${ALLOW_DIRECTIVE}\\s*:`, 'g');

function validateReason(reason) {
  if (!reason || !ALLOW_REASON_RE.test(reason)) return false;
  return !reason.split('-').some((segment) => ALLOW_PLACEHOLDER_SEGMENTS.has(segment));
}

function scopeCandidatesFor(pluginDir, repoRoot, manifest) {
  const candidates = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (!v) return;
    if (['repo', 'paseo-plugin', 'src', 'dist', 'app', 'lib', 'root', 'package'].includes(v)) return;
    candidates.add(v);
  };
  add(manifest?.id);
  for (const dir of [pluginDir, repoRoot]) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
      add(pkg.name);
      if (typeof pkg.name === 'string') {
        let normalized = pkg.name.replace(/^@[^/]+\//, '');
        normalized = normalized.replace(/^paseo-plugin-/, '').replace(/^paseo-/, '');
        add(normalized);
      }
    } catch { /* ignore */ }
    add(basename(dir));
  }
  return candidates;
}

function parseAllowHints(comments, text, starts) {
  const hints = [];
  for (const comment of comments) {
    ALLOW_HINT_RE.lastIndex = 0;
    const markers = [...comment.text.matchAll(ALLOW_HINT_RE)];
    if (markers.length === 0) continue;
    const startLine = offsetToLine(starts, comment.start);
    const endLine = offsetToLine(starts, Math.max(comment.start, comment.end - 1));
    for (let i = 0; i < markers.length; i += 1) {
      const marker = markers[i];
      const after = marker.index + marker[0].length;
      const nextStart = i + 1 < markers.length ? markers[i + 1].index : comment.text.length;
      let segment = comment.text.slice(after, nextStart);
      if (comment.text.startsWith('/*')) segment = segment.replace(/\*\/\s*$/, '');
      segment = segment.trim();
      const m = /^([A-Za-z][A-Za-z0-9._-]*)\s+\(([^()\r\n]+)\)$/.exec(segment);
      const reason = m ? m[1] : null;
      const scope = m ? m[2].trim() : null;
      hints.push({
        id: hints.length,
        comment,
        start: comment.start,
        end: comment.end,
        startLine,
        endLine,
        rawSegment: segment,
        reason,
        scope,
        formatValid: Boolean(m),
        valid: false,
        invalidReason: null,
        targetStatement: null,
        matched: false,
        matchCount: 0,
      });
    }
  }
  return hints;
}

function gapIsOnlyTrivia(text, start, end, comments) {
  if (end < start) return false;
  let pos = start;
  for (const comment of comments) {
    if (comment.end <= start) continue;
    if (comment.start >= end) break;
    if (comment.start > pos && /\S/.test(text.slice(pos, Math.min(comment.start, end)))) return false;
    pos = Math.max(pos, comment.end);
    if (pos >= end) return true;
  }
  return !/\S/.test(text.slice(pos, end));
}

function bindHintsToStatements(ts, sf, text, comments, starts, hints) {
  const statements = [];
  const collect = (node) => {
    if (isStatementNode(ts, node)) statements.push(node);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  statements.sort((a, b) => a.getStart(sf) - b.getStart(sf));
  const parentMap = buildParentMap(ts, sf);
  for (const hint of hints) {
    const commentStart = hint.comment.start;
    const commentLine = hint.startLine;
    // Trailing comment: statement ends before the comment on the same physical line.
    let trailingCandidate = null;
    for (const stmt of statements) {
      const end = stmt.getEnd();
      if (end > commentStart) continue;
      if (offsetToLine(starts, Math.max(stmt.getStart(sf), end - 1)) !== commentLine) continue;
      if (!gapIsOnlyTrivia(text, end, commentStart, comments.filter((c) => c.end <= commentStart))) continue;
      if (!trailingCandidate || end > trailingCandidate.getEnd()) trailingCandidate = stmt;
    }
    if (trailingCandidate) {
      // Physical line must contain exactly one independent sibling statement.
      const parent = parentMap.get(trailingCandidate);
      const siblings = [];
      if (parent && typeof ts.forEachChild === 'function') {
        ts.forEachChild(parent, (child) => { if (isStatementNode(ts, child)) siblings.push(child); });
      } else {
        siblings.push(trailingCandidate);
      }
      const onLine = siblings.filter((s) => {
        const sStart = offsetToLine(starts, s.getStart(sf));
        const sEnd = offsetToLine(starts, Math.max(s.getStart(sf), s.getEnd() - 1));
        return sStart <= commentLine && commentLine <= sEnd;
      });
      if (onLine.length === 1 && onLine[0] === trailingCandidate) hint.targetStatement = trailingCandidate;
      if (hint.targetStatement) continue;
    }
    // Leading comment: only the single next AST statement when the gap is pure trivia.
    const next = statements.find((s) => s.getStart(sf) >= hint.comment.end);
    if (next && gapIsOnlyTrivia(text, hint.comment.end, next.getStart(sf), comments)) {
      hint.targetStatement = next;
    }
  }
}

/* --------------------------------------------------------------------------------------------- */
/* Rule A — scoped context.paseo escape (taint closure over handler bindings)                    */
/* --------------------------------------------------------------------------------------------- */

const REGISTRATION_NAMES = new Set([
  'handle', 'handleSanitized', 'handleSanitizedSubscription', 'subscribe', 'addSubscription',
  'registerSubscription', 'registerRpc', 'addRpc', 'registerHandler', 'addHandler',
  'registerMethod', 'addMethod', 'onRequest', 'defineRpc', 'defineSubscription',
]);
const TIMER_NAMES = new Set(['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'requestAnimationFrame']);
const EVENT_METHOD_NAMES = new Set(['on', 'once', 'addListener', 'addEventListener', 'subscribe', 'watch', 'observe', 'prependListener', 'prependOnceListener']);
const PROMISE_CALLBACK_METHODS = new Set(['then', 'catch', 'finally']);
const HARD_SINK_RE = /^(?:bind|rebind|bindPaseo|attach\w*|capture\w*|track\w*|remember\w*|cache\w*|store\w*|save\w*|persist\w*|adopt\w*|set|setPaseo|setApi\w*|start|start\w*|launch\w*|enqueue\w*|queue\w*|dispatch\w*|fire\w*|wake\w*|background\w*|runBackground\w*|runInBackground\w*|register\w*|subscribe\w*|schedule\w*|push|unshift|add|put|assign)$/i;
const LEGACY_SAFE_NAME_RE = /(?:Legacy|LongLived)/;
const LEGACY_SAFE_RECEIVER_RE = /^(?:servicePaseo|paseoSource|longLivedPaseo|serverPaseo)$/;

function calleeName(ts, callee) {
  const node = unwrapExpr(ts, callee);
  if (!node) return null;
  if (ts.isIdentifier(node)) return { raw: node.text, last: node.text, receiver: null };
  if (ts.isPropertyAccessExpression(node)) {
    let last = node.name.text;
    let receiver = null;
    const base = unwrapExpr(ts, node.expression);
    if (base && ts.isIdentifier(base)) receiver = base.text;
    else if (base && ts.isPropertyAccessExpression(base)) receiver = base.name.text;
    return { raw: node.getText ? undefined : undefined, last, receiver };
  }
  if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)) {
    const last = node.argumentExpression.text;
    const base = unwrapExpr(ts, node.expression);
    const receiver = base && ts.isIdentifier(base) ? base.text : null;
    return { raw: undefined, last, receiver };
  }
  return null;
}

function propertyNameText(ts, node) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  if (ts.isPrivateIdentifier && ts.isPrivateIdentifier(node)) return node.text;
  return null;
}

function subtreeMatches(ts, node, predicate) {
  let found = false;
  const visit = (n) => {
    if (found || !n) return;
    if (predicate(n)) { found = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function analyzeRuleA(ts, sf, fileInfo, model, parentMap, pluginId, addViolation) {
  const text = fileInfo.text;
  const starts = fileInfo.lineStarts;
  const fnNodes = new Set();

  const addFunctionNode = (node) => {
    if (node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))) fnNodes.add(node);
  };
  // Class/object methods referenced through `obj.method` or `obj.method.bind(c)` (R2 B-R2-02).
  const classMethods = new Map();
  const collectClassMethods = (node) => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const className = node.name?.text;
      if (className) {
        const methods = new Map();
        for (const member of node.members ?? []) {
          const memberName = member.name ? propertyNameText(ts, member.name) : null;
          if (!memberName) continue;
          if (ts.isMethodDeclaration(member)) methods.set(memberName, member);
          else if (ts.isPropertyDeclaration(member) && member.initializer) {
            const init = unwrapExpr(ts, member.initializer);
            if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) methods.set(memberName, init);
          }
        }
        classMethods.set(className, methods);
      }
    }
    ts.forEachChild(node, collectClassMethods);
  };
  collectClassMethods(sf);
  const findObjectMethod = (objLiteral, methodName) => {
    for (const prop of objLiteral.properties ?? []) {
      const propName = prop.name ? propertyNameText(ts, prop.name) : null;
      const key = propName ?? (ts.isShorthandPropertyAssignment(prop) ? prop.name.text : null);
      if (key !== methodName) continue;
      if (ts.isMethodDeclaration(prop)) return prop;
      if (ts.isPropertyAssignment(prop)) {
        const val = unwrapExpr(ts, prop.initializer);
        if (val && (ts.isArrowFunction(val) || ts.isFunctionExpression(val))) return val;
      }
    }
    return null;
  };
  const resolveClassMethodFromExpr = (classExpr, methodName) => {
    const cls = unwrapExpr(ts, classExpr);
    if (!cls) return null;
    if (ts.isIdentifier(cls)) return classMethods.get(cls.text)?.get(methodName) ?? null;
    if (ts.isClassExpression(cls)) {
      for (const member of cls.members ?? []) {
        if (ts.isMethodDeclaration(member) && member.name && propertyNameText(ts, member.name) === methodName) return member;
      }
    }
    return null;
  };
  const resolveMethodReference = (baseExpr, methodName) => {
    const base = unwrapExpr(ts, baseExpr);
    if (!base) return null;
    if (ts.isObjectLiteralExpression(base)) return findObjectMethod(base, methodName);
    if (ts.isNewExpression(base)) return resolveClassMethodFromExpr(base.expression, methodName);
    if (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
      const baseProp = propertyNameText(ts, ts.isPropertyAccessExpression(base) ? base.name : base.argumentExpression);
      if (baseProp === 'prototype') return resolveClassMethodFromExpr(base.expression, methodName);
    }
    if (ts.isIdentifier(base)) {
      const b = model.resolveBinding(base);
      const decl = b?.declaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        const init = unwrapExpr(ts, decl.initializer);
        if (init && ts.isObjectLiteralExpression(init)) return findObjectMethod(init, methodName);
        if (init && ts.isNewExpression(init)) return resolveClassMethodFromExpr(init.expression, methodName);
        if (init && ts.isClassExpression(init)) return resolveClassMethodFromExpr(init, methodName);
      }
      if (decl && ts.isClassDeclaration(decl)) return resolveClassMethodFromExpr(decl.name, methodName);
    }
    return null;
  };
  const resolveFunctionReference = (expr) => {
    const node = unwrapExpr(ts, expr);
    if (!node) return null;
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node;
    if (ts.isIdentifier(node)) {
      const b = model.resolveBinding(node);
      if (!b) return null;
      if (b.declaration && (ts.isFunctionDeclaration(b.declaration) || ts.isFunctionExpression(b.declaration) || ts.isArrowFunction(b.declaration))) return b.declaration;
      if (b.declaration && ts.isVariableDeclaration(b.declaration) && b.declaration.initializer) {
        const init = unwrapExpr(ts, b.declaration.initializer);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || ts.isFunctionDeclaration(init) || ts.isMethodDeclaration(init))) return init;
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const methodName = propertyNameText(ts, ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression);
      if (methodName) return resolveMethodReference(node.expression, methodName);
      return null;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(ts, node.expression);
      if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === 'bind') {
        const target = unwrapExpr(ts, callee.expression);
        if (target && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) {
          const methodName = propertyNameText(ts, ts.isPropertyAccessExpression(target) ? target.name : target.argumentExpression);
          if (methodName) {
            const method = resolveMethodReference(target.expression, methodName);
            if (method) return method;
          }
        }
        return resolveFunctionReference(callee.expression);
      }
    }
    return null;
  };
  const collectFunctionLikeInside = (ts, node, out) => {
    if (!node) return;
    if (ts.isTypeNode(node)) return;
    const unwrapped = unwrapExpr(ts, node);
    if (unwrapped && (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped))) { out.add(unwrapped); return; }
    ts.forEachChild(node, (child) => collectFunctionLikeInside(ts, child, out));
  };

  // (1) Registration calls.
  const visitForRegistrations = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(ts, node.expression);
      let name = null;
      if (callee && ts.isIdentifier(callee)) name = callee.text;
      else if (callee && ts.isPropertyAccessExpression(callee)) name = callee.name.text;
      if (name && REGISTRATION_NAMES.has(name)) {
        for (const arg of node.arguments) {
          const resolved = resolveFunctionReference(arg);
          if (resolved) { addFunctionNode(resolved); continue; }
          const tmp = new Set();
          collectFunctionLikeInside(ts, arg, tmp);
          for (const fn of tmp) addFunctionNode(fn);
        }
      }
    }
    ts.forEachChild(node, visitForRegistrations);
  };
  visitForRegistrations(sf);

  // (2) Functions/methods explicitly typed with the SDK handler/subscription context types.
  const visitTypedHandlers = (node) => {
    if (isFunctionLike(ts, node)) {
      const params = node.parameters ?? [];
      if (params.length >= 2 && params[1].type) {
        const typeText = params[1].type.getText(sf);
        if (/Plugin(?:Handler|Subscription)Context|HandlerContext|SubscriptionContext/.test(typeText)) addFunctionNode(node);
      }
    }
    ts.forEachChild(node, visitTypedHandlers);
  };
  visitTypedHandlers(sf);

  const legacySafeCall = (nameInfo) => {
    if (!nameInfo) return false;
    if (LEGACY_SAFE_NAME_RE.test(nameInfo.last ?? '')) return true;
    if (nameInfo.receiver && LEGACY_SAFE_RECEIVER_RE.test(nameInfo.receiver)) return true;
    return false;
  };

  const isLongLivedHandleExpr = (ts, expr) => {
    const node = unwrapExpr(ts, expr);
    if (!node) return false;
    if (ts.isIdentifier(node)) return ['servicePaseo', 'serverPaseo', 'longLivedPaseo'].includes(node.text);
    if (ts.isPropertyAccessExpression(node)) {
      const base = unwrapExpr(ts, node.expression);
      const baseName = base && ts.isIdentifier(base) ? base.text : '';
      return (node.name.text === 'paseo' && ['options', 'server', 'opt', 'config'].includes(baseName));
    }
    return false;
  };
  // Collect explicit 0.22.4 compatibility branch ranges on the whole file.
  const legacyRanges = [];
  const collectLegacy = (node) => {
    if (ts.isIfStatement(node)) {
      const cond = unwrapExpr(ts, node.expression);
      let absence = false;
      let presence = false;
      if (cond && ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken) {
        absence = isLongLivedHandleExpr(ts, cond.operand);
      } else if (cond && ts.isBinaryExpression(cond)
        && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(cond.operatorToken.kind)) {
        const leftHandle = isLongLivedHandleExpr(ts, cond.left);
        const rightHandle = isLongLivedHandleExpr(ts, cond.right);
        const leftNull = (ts.isIdentifier(unwrapExpr(ts, cond.left)) && ['undefined', 'null'].includes(unwrapExpr(ts, cond.left).text)) || (unwrapExpr(ts, cond.left).kind === ts.SyntaxKind.NullKeyword);
        const rightNull = (ts.isIdentifier(unwrapExpr(ts, cond.right)) && ['undefined', 'null'].includes(unwrapExpr(ts, cond.right).text)) || (unwrapExpr(ts, cond.right).kind === ts.SyntaxKind.NullKeyword);
        if ((leftHandle && rightNull) || (rightHandle && leftNull)) {
          if (cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) absence = true;
          else presence = true;
        }
      } else if (isLongLivedHandleExpr(ts, cond)) {
        presence = true;
      }
      if (absence && node.thenStatement) legacyRanges.push([node.thenStatement.getStart(sf), node.thenStatement.getEnd()]);
      if (presence && node.elseStatement) legacyRanges.push([node.elseStatement.getStart(sf), node.elseStatement.getEnd()]);
    }
    ts.forEachChild(node, collectLegacy);
  };
  collectLegacy(sf);
  const inLegacyRange = (node) => {
    const start = node.getStart(sf);
    return legacyRanges.some(([s, e]) => start >= s && start < e);
  };

  for (const handlerNode of fnNodes) {
    if (inLegacyRange(handlerNode)) continue;
    const params = handlerNode.parameters ?? [];
    if (params.length < 2) continue;
    const handlerScope = model.fnScopeByNode.get(handlerNode);
    if (!handlerScope) continue;
    const parentParam = params[1];
    const contextTaints = new Set();
    const paseoTaints = new Set();
    const bindFromPattern = (pattern, set, keyFilter) => {
      if (!pattern) return;
      if (ts.isIdentifier(pattern)) { const b = model.bindingByDecl.get(pattern); if (b) set.add(b); return; }
      if (ts.isObjectBindingPattern(pattern)) {
        for (const el of pattern.elements) {
          if (!ts.isBindingElement(el)) continue;
          const keyName = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
            : (ts.isIdentifier(el.name) ? el.name.text : null);
          if (el.dotDotDotToken) { bindFromPattern(el.name, set, null); continue; }
          if (!keyFilter || keyFilter(keyName)) bindFromPattern(el.name, set, null);
        }
      }
    };
    let secondName = parentParam.name;
    if (ts.isIdentifier(secondName)) {
      const b = model.bindingByDecl.get(secondName);
      if (b) contextTaints.add(b);
    } else if (ts.isObjectBindingPattern(secondName)) {
      for (const el of secondName.elements) {
        if (!ts.isBindingElement(el)) continue;
        const keyName = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
          : (ts.isIdentifier(el.name) ? el.name.text : null);
        if (el.dotDotDotToken) { bindFromPattern(el.name, contextTaints, null); continue; }
        if (keyName === 'paseo') bindFromPattern(el.name, paseoTaints, null);
        else if (ts.isObjectBindingPattern(el.name) && keyName === 'paseo') bindFromPattern(el.name, paseoTaints, null);
      }
    }

    const unwrap = (n) => unwrapExpr(ts, n);
    const isContextExpr = (expr) => {
      const node = unwrap(expr);
      if (!node) return false;
      if (ts.isIdentifier(node)) { const b = model.resolveBinding(node); return Boolean(b && contextTaints.has(b)); }
      if (ts.isConditionalExpression(node)) return isContextExpr(node.whenTrue) || isContextExpr(node.whenFalse);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) return isContextExpr(node.right);
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
        return isContextExpr(node.left) || isContextExpr(node.right);
      }
      return false;
    };
    const isPaseoExpr = (expr) => {
      const node = unwrap(expr);
      if (!node) return false;
      if (ts.isIdentifier(node)) { const b = model.resolveBinding(node); return Boolean(b && paseoTaints.has(b)); }
      if (ts.isPropertyAccessExpression(node)) {
        if (node.name.text === 'paseo' && isContextExpr(node.expression)) return true;
        return isPaseoExpr(node.expression);
      }
      if (ts.isElementAccessExpression(node)) {
        const arg = node.argumentExpression;
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === 'paseo' && isContextExpr(node.expression)) return true;
        return isPaseoExpr(node.expression);
      }
      if (ts.isAwaitExpression(node)) return isPaseoExpr(node.expression);
      if (ts.isConditionalExpression(node)) return isPaseoExpr(node.whenTrue) || isPaseoExpr(node.whenFalse);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) return isPaseoExpr(node.right);
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
        return isPaseoExpr(node.left) || isPaseoExpr(node.right);
      }
      return false;
    };

    // Gather nodes inside the handler for the taint fixed point.
    const varDecls = [];
    const assignments = [];
    const walkCollect = (n) => {
      if (ts.isVariableDeclaration(n)) varDecls.push(n);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) assignments.push(n);
      ts.forEachChild(n, walkCollect);
    };
    if (handlerNode.body) walkCollect(handlerNode.body);
    const isLocalBinding = (binding) => Boolean(binding && model.bindingIsWithinScope(binding, handlerScope));

    let changed = true;
    let guard = 0;
    while (changed && guard < 30) {
      changed = false;
      guard += 1;
      const addContext = (binding) => { if (binding && isLocalBinding(binding) && !contextTaints.has(binding)) { contextTaints.add(binding); changed = true; } };
      const addPaseo = (binding) => { if (binding && isLocalBinding(binding) && !paseoTaints.has(binding)) { paseoTaints.add(binding); changed = true; } };
      for (const decl of varDecls) {
        if (!decl.initializer) continue;
        if (ts.isIdentifier(decl.name)) {
          const b = model.bindingByDecl.get(decl.name);
          if (!b) continue;
          if (isContextExpr(decl.initializer)) addContext(b);
          if (isPaseoExpr(decl.initializer)) addPaseo(b);
        } else if (ts.isObjectBindingPattern(decl.name)) {
          const srcContext = isContextExpr(decl.initializer);
          const srcPaseo = isPaseoExpr(decl.initializer);
          if (!srcContext && !srcPaseo) continue;
          for (const el of decl.name.elements) {
            if (!ts.isBindingElement(el)) continue;
            const keyName = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
              : (ts.isIdentifier(el.name) ? el.name.text : null);
            const targetSet = [];
            const collectBound = (n) => {
              if (!n) return;
              if (ts.isIdentifier(n)) { const b = model.bindingByDecl.get(n); if (b) targetSet.push(b); }
              else if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) for (const e of n.elements) if (ts.isBindingElement(e)) collectBound(e.name);
            };
            if (el.dotDotDotToken) { collectBound(el.name); for (const b of targetSet) addContext(b); continue; }
            if (keyName === 'paseo' && (srcContext || srcPaseo)) { collectBound(el.name); for (const b of targetSet) addPaseo(b); }
            else if (srcPaseo) { collectBound(el.name); for (const b of targetSet) addPaseo(b); }
            else if (srcContext && ts.isObjectBindingPattern(el.name)) { collectBound(el.name); for (const b of targetSet) addContext(b); }
          }
        }
      }
      for (const assign of assignments) {
        const left = unwrap(assign.left);
        if (!left) continue;
        if (ts.isIdentifier(left)) {
          const b = model.resolveBinding(left);
          if (!b) continue;
          if (isContextExpr(assign.right)) addContext(b);
          if (isPaseoExpr(assign.right)) addPaseo(b);
          continue;
        }
        // R2 B-R2-03: post-destructuring assignment `({ paseo } = ctx)` / `({ paseo: api } = ctx)`
        // and rest `({ ...rest } = ctx)` propagate taint into assignment target bindings.
        if (ts.isObjectLiteralExpression(left)) {
          const srcContext = isContextExpr(assign.right);
          const srcPaseo = isPaseoExpr(assign.right);
          if (!srcContext && !srcPaseo) continue;
          for (const prop of left.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) {
              const b = model.resolveBinding(prop.name);
              if (!b) continue;
              if (srcPaseo || prop.name.text === 'paseo') addPaseo(b);
              else addContext(b);
            } else if (ts.isPropertyAssignment(prop)) {
              const keyName = propertyNameText(ts, prop.name);
              const targets = [];
              const collectTargets = (n) => {
                const target = unwrap(n);
                if (!target) return;
                if (ts.isIdentifier(target)) {
                  const b = model.resolveBinding(target);
                  if (b) targets.push(b);
                } else if (ts.isObjectLiteralExpression(target)) {
                  for (const inner of target.properties) {
                    if (ts.isShorthandPropertyAssignment(inner)) collectTargets(inner.name);
                    else if (ts.isPropertyAssignment(inner)) collectTargets(inner.initializer);
                    else if (ts.isSpreadAssignment(inner)) collectTargets(inner.expression);
                  }
                }
              };
              collectTargets(prop.initializer);
              for (const b of targets) {
                if (srcPaseo || keyName === 'paseo') addPaseo(b);
                else addContext(b);
              }
            } else if (ts.isSpreadAssignment(prop)) {
              const target = unwrap(prop.expression);
              const b = target && ts.isIdentifier(target) ? model.resolveBinding(target) : null;
              if (b) addContext(b);
            }
          }
        }
      }
    }

    // R2 B-R2-01: named local closures capturing context/paseo taint become tainted function
    // bindings themselves (`closureTaints`), including alias propagation; escaping the identifier
    // as a value (return/assignment/object/array/callback/sink argument) is then intercepted.
    const isIdentifierValueReference = (identifierNode) => {
      if (!identifierNode || !ts.isIdentifier(identifierNode)) return false;
      const p = parentMap.get(identifierNode);
      if (!p) return true;
      if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.name === identifierNode) return false;
      if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === identifierNode) return false;
      if (ts.isBindingElement(p) && (p.name === identifierNode || p.propertyName === identifierNode)) return false;
      if (ts.isVariableDeclaration(p) && p.name === identifierNode) return false;
      if (ts.isParameter(p) && p.name === identifierNode) return false;
      if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p)) && p.name === identifierNode) return false;
      if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
      if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false;
      return true;
    };
    // Whole-context taint is the context value itself passed around (e.g. `helper(context)`,
    // `consume(rest)`), NOT legitimate member access on the context (`context.push(...)`,
    // `context.signal`, `context.paseo` — the last is tracked separately as paseo taint).
    const isWholeContextIdentifier = (identifierNode) => {
      if (!identifierNode || !ts.isIdentifier(identifierNode) || !isIdentifierValueReference(identifierNode)) return false;
      const b = model.resolveBinding(identifierNode);
      if (!b || !contextTaints.has(b)) return false;
      const p = parentMap.get(identifierNode);
      if (p && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === identifierNode) return false;
      return true;
    };
    const closureTaints = new Set();
    const closureSources = new Map();
    const addClosureSource = (binding, fnNode) => {
      if (!binding || !isLocalBinding(binding) || !fnNode) return;
      if (!(ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode) || ts.isFunctionDeclaration(fnNode))) return;
      if (!closureSources.has(binding)) closureSources.set(binding, new Set());
      closureSources.get(binding).add(fnNode);
    };
    for (const decl of varDecls) {
      if (!decl.initializer || !ts.isIdentifier(decl.name)) continue;
      const init = unwrap(decl.initializer);
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) addClosureSource(model.bindingByDecl.get(decl.name), init);
    }
    for (const binding of model.bindings) {
      if (binding.kind === 'function' && binding.declaration && ts.isFunctionDeclaration(binding.declaration) && isLocalBinding(binding)) {
        addClosureSource(binding, binding.declaration);
      }
    }
    for (const assign of assignments) {
      const left = unwrap(assign.left);
      if (!left || !ts.isIdentifier(left)) continue;
      const init = unwrap(assign.right);
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) addClosureSource(model.resolveBinding(left), init);
    }
    const subtreeCapturesTaint = (fnNode) => {
      let found = false;
      const visitFn = (n) => {
        if (found || !n) return;
        if (isPaseoExpr(n)) { found = true; return; }
        if (ts.isIdentifier(n) && isIdentifierValueReference(n)) {
          const b = model.resolveBinding(n);
          if (b && paseoTaints.has(b)) { found = true; return; }
          if (b && contextTaints.has(b) && isWholeContextIdentifier(n)) { found = true; return; }
          // Transitive local wrapper closures (`const wrap = () => tick`) are tainted too, but a
          // direct invocation (`() => void pushCurrent()`) inside another local callback is not
          // passing the closure as a value (dsh-orchestrator subscription status pump relies on it).
          if (b && closureTaints.has(b)) {
            const p = parentMap.get(n);
            if (!(p && ts.isCallExpression(p) && p.expression === n)) { found = true; return; }
          }
        }
        ts.forEachChild(n, visitFn);
      };
      if (fnNode.body) visitFn(fnNode.body);
      return found;
    };
    let closureChanged = true;
    let closureGuard = 0;
    while (closureChanged && closureGuard < 30) {
      closureChanged = false;
      closureGuard += 1;
      for (const [binding, fns] of closureSources) {
        if (closureTaints.has(binding)) continue;
        for (const fnNode of fns) {
          if (subtreeCapturesTaint(fnNode)) { closureTaints.add(binding); closureChanged = true; break; }
        }
      }
      for (const decl of varDecls) {
        if (!decl.initializer || !ts.isIdentifier(decl.name)) continue;
        const init = unwrap(decl.initializer);
        if (!init || !ts.isIdentifier(init)) continue;
        const src = model.resolveBinding(init);
        const target = model.bindingByDecl.get(decl.name);
        if (src && target && closureTaints.has(src) && isLocalBinding(target) && !closureTaints.has(target)) {
          closureTaints.add(target); closureChanged = true;
        }
      }
      for (const assign of assignments) {
        const left = unwrap(assign.left);
        if (!left || !ts.isIdentifier(left)) continue;
        const right = unwrap(assign.right);
        if (!right || !ts.isIdentifier(right)) continue;
        const src = model.resolveBinding(right);
        const target = model.resolveBinding(left);
        if (src && target && closureTaints.has(src) && isLocalBinding(target) && !closureTaints.has(target)) {
          closureTaints.add(target); closureChanged = true;
        }
      }
    }
    const isClosureIdentifier = (node) => {
      const n = unwrap(node);
      if (!n || !ts.isIdentifier(n) || !isIdentifierValueReference(n)) return false;
      const b = model.resolveBinding(n);
      return Boolean(b && closureTaints.has(b));
    };
    const subtreeHasClosure = (node) => subtreeMatches(ts, node, (n) => isClosureIdentifier(n));

    const legacySafeNameInfo = (callee) => {
      const info = calleeName(ts, callee);
      if (!info) return null;
      return info;
    };
    const isLegacySafeCall = (callExpr) => {
      const info = legacySafeNameInfo(callExpr.expression);
      return Boolean(info && legacySafeCall(info));
    };
    const subtreeHasPaseo = (node) => subtreeMatches(ts, node, (n) => {
      if (!n) return false;
      if (isPaseoExpr(n) || isClosureIdentifier(n)) return true;
      if (ts.isIdentifier(n) && isIdentifierValueReference(n)) {
        const b = model.resolveBinding(n);
        if (!b) return false;
        if (paseoTaints.has(b)) return true;
        if (contextTaints.has(b)) return isWholeContextIdentifier(n);
      }
      return false;
    });
    const isFunctionExprNode = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
    const valueEscapesPaseo = (expr, depth = 0) => {
      if (!expr || depth > 40) return false;
      const node = unwrap(expr);
      if (!node) return false;
      if (isPaseoExpr(node) || isClosureIdentifier(node)) return true;
      if (ts.isIdentifier(node) && isWholeContextIdentifier(node)) return true;
      if (ts.isObjectLiteralExpression(node)) return objectEscapesPaseo(node, depth + 1);
      if (ts.isArrayLiteralExpression(node)) return node.elements.some((el) => (ts.isSpreadElement(el) ? valueEscapesPaseo(el.expression, depth + 1) : valueEscapesPaseo(el, depth + 1)));
      if (ts.isTemplateExpression(node)) return node.templateSpans.some((span) => valueEscapesPaseo(span.expression, depth + 1) || subtreeHasPaseo(span.expression));
      if (ts.isConditionalExpression(node)) return valueEscapesPaseo(node.whenTrue, depth + 1) || valueEscapesPaseo(node.whenFalse, depth + 1);
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (op === ts.SyntaxKind.CommaToken) return valueEscapesPaseo(node.right, depth + 1);
        if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.QuestionQuestionToken) {
          return valueEscapesPaseo(node.left, depth + 1) || valueEscapesPaseo(node.right, depth + 1);
        }
        return false;
      }
      if (ts.isAwaitExpression(node)) return valueEscapesPaseo(node.expression, depth + 1);
      if (ts.isSpreadElement(node)) return valueEscapesPaseo(node.expression, depth + 1);
      if (ts.isCallExpression(node)) {
        // R2 B-R2-03: Promise.resolve/reject(...) (and static combinators) wrapping the scoped
        // API in a returned/assigned expression must be treated as an escaping taint wrapper.
        const callee = unwrap(node.expression);
        if (callee && ts.isPropertyAccessExpression(callee)) {
          const base = unwrap(callee.expression);
          if (base && ts.isIdentifier(base) && base.text === 'Promise'
            && ['resolve', 'reject', 'all', 'allSettled', 'race', 'any'].includes(callee.name.text)) {
            return node.arguments.some((arg) => valueEscapesPaseo(arg, depth + 1) || subtreeHasPaseo(arg));
          }
        }
        return false;
      }
      if (isFunctionExprNode(node)) return subtreeHasPaseo(node);
      return false;
    };
    const objectEscapesPaseo = (obj, depth = 0) => {
      for (const prop of obj.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          if (valueEscapesPaseo(prop.name, depth + 1)) return true;
        } else if (ts.isPropertyAssignment(prop)) {
          if (valueEscapesPaseo(prop.initializer, depth + 1)) return true;
        } else if (ts.isSpreadAssignment(prop)) {
          const spreadExpr = unwrap(prop.expression);
          const spreadWholeContext = spreadExpr && ts.isIdentifier(spreadExpr) && isWholeContextIdentifier(spreadExpr);
          if (!spreadWholeContext && valueEscapesPaseo(prop.expression, depth + 1)) return true;
        } else if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
          if (subtreeHasPaseo(prop)) return true;
        }
      }
      return false;
    };
    const isCallConsumed = (callNode) => {
      let cur = callNode;
      for (;;) {
        const p = parentMap.get(cur);
        if (!p) return false;
        if (ts.isAwaitExpression(p)) return true;
        if (ts.isReturnStatement(p)) return true;
        if (p === handlerNode && ts.isArrowFunction(handlerNode) && handlerNode.body && !ts.isBlock(handlerNode.body)) return true;
        if (isFunctionLike(ts, p)) return false;
        if (isStatementNode(ts, p) && !ts.isBlock(p) && !ts.isExpressionStatement(p)) return false;
        cur = p;
      }
    };
    const isCallPartOfOuterCalleeChain = (callNode) => {
      let cur = callNode;
      for (;;) {
        const p = parentMap.get(cur);
        if (!p) return false;
        if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || ts.isParenthesizedExpression(p) || ts.isSatisfiesExpression(p)) {
          cur = p;
          continue;
        }
        if (ts.isCallExpression(p) && p.expression === cur) return true;
        return false;
      }
    };
    const chainTouchesPaseo = (expr) => {
      if (!expr) return false;
      const node = unwrap(expr);
      if (!node) return false;
      if (isPaseoExpr(node)) return true;
      if (ts.isCallExpression(node)) {
        return chainTouchesPaseo(node.expression);
      }
      if (ts.isPropertyAccessExpression(node)) return chainTouchesPaseo(node.expression) || node.name.text === 'paseo';
      if (ts.isElementAccessExpression(node)) return chainTouchesPaseo(node.expression);
      if (ts.isAwaitExpression(node)) return chainTouchesPaseo(node.expression);
      if (ts.isConditionalExpression(node)) return chainTouchesPaseo(node.whenTrue) || chainTouchesPaseo(node.whenFalse);
      return false;
    };
    const isIifeCalleeWithPaseo = (calleeNode) => {
      const node = unwrap(calleeNode);
      if (!node) return false;
      return isFunctionExprNode(node) && subtreeHasPaseo(node);
    };
    const isCallDirectlyAwaited = (callNode) => {
      let cur = callNode;
      let p = parentMap.get(cur);
      while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || ts.isSatisfiesExpression(p))) {
        cur = p;
        p = parentMap.get(cur);
      }
      return Boolean(p && ts.isAwaitExpression(p));
    };
    // Effective sink for `.call(...)` / `.apply(...)` indirection (R2 B-R2-03 / EA18).
    const effectiveSinkInfo = (callee) => {
      const raw = unwrap(callee);
      const info = calleeName(ts, raw) ?? { raw: null, last: null, receiver: null };
      let last = info.last;
      let receiver = info.receiver;
      let indirect = false;
      if ((last === 'call' || last === 'apply') && raw && ts.isPropertyAccessExpression(raw)) {
        const inner = unwrap(raw.expression);
        const innerInfo = calleeName(ts, inner);
        if (innerInfo && innerInfo.last && HARD_SINK_RE.test(innerInfo.last)) {
          last = innerInfo.last;
          receiver = innerInfo.receiver;
          indirect = true;
        }
      }
      return { raw, info, last, receiver, indirect };
    };
    // R2 B-R2-04: object/array literal taint directly passed as an argument of an awaited,
    // non-long-lived call is a compliant handler-lifetime handoff (e.g. spawnChild({ paseo })).
    const compliantAwaitedContainerArg = (node) => {
      let cur = node;
      let p = parentMap.get(cur);
      while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || ts.isSatisfiesExpression(p) || ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p) || ts.isSpreadElement(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p))) {
        cur = p;
        p = parentMap.get(cur);
      }
      if (!p || !ts.isCallExpression(p)) return false;
      if (!p.arguments.includes(cur)) return false;
      if (!isCallDirectlyAwaited(p)) return false;
      const sink = effectiveSinkInfo(p.expression);
      if (sink.last && HARD_SINK_RE.test(sink.last)) return false;
      if (legacySafeCall(sink.info)) return false;
      return true;
    };
    const containerContainsTaintClosure = (node) => subtreeMatches(ts, node, (n) => {
      if (!n) return false;
      if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n)) return subtreeHasPaseo(n);
      return false;
    });
    const isContextReceiverOnly = (identifierNode) => {
      let cur = identifierNode;
      let p = parentMap.get(cur);
      while (p && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) {
        cur = p;
        p = parentMap.get(cur);
      }
      return Boolean(p && ts.isCallExpression(p) && p.expression === cur);
    };
    const voidUsesScopedApi = (expr) => {
      const unwrapped = unwrap(expr);
      // `void context;` is the fleet's intentional unused-parameter marker (R220 in
      // antigravity-accounts), not background work; bare context value is not an escape.
      if (unwrapped && ts.isIdentifier(unwrapped) && isWholeContextIdentifier(unwrapped)) return false;
      if (valueEscapesPaseo(expr)) return true;
      return subtreeMatches(ts, expr, (n) => {
        if (!n) return false;
        if (isPaseoExpr(n)) return true;
        if (isClosureIdentifier(n)) {
          const p = parentMap.get(n);
          // Direct invocation of a local closure (`void pushCurrent()`) is not passing the
          // closure as a value to a sink; dsh-orchestrator's subscription status pump relies on it.
          return !(p && ts.isCallExpression(p) && p.expression === n);
        }
        if (ts.isIdentifier(n) && isIdentifierValueReference(n)) {
          const b = model.resolveBinding(n);
          if (!b) return false;
          if (paseoTaints.has(b)) return true;
          if (closureTaints.has(b)) {
            const p = parentMap.get(n);
            return !(p && ts.isCallExpression(p) && p.expression === n);
          }
          if (contextTaints.has(b)) return isWholeContextIdentifier(n) && !isContextReceiverOnly(n);
        }
        return false;
      });
    };
    const report = (node, code, message, hint) => {
      const ln = lineOfNode(ts, sf, starts, node);
      const lineStart = starts[ln - 1] ?? 0;
      const lineEnd = ln < starts.length ? starts[ln] - 1 : undefined;
      addViolation({
        rule: RULE_SCOPED_ESCAPE,
        code,
        file: fileInfo.rel,
        line: ln,
        column: node.getStart(sf) - lineStart + 1,
        evidence: text.slice(lineStart, lineEnd).replace(/\r$/, '').trim().slice(0, 200),
        message,
        hint,
        node,
      });
    };

    const visitBody = (node) => {
      if (!node) return;
      if (inLegacyRange(node)) return;
      const start = node.getStart(sf);
      if (start < handlerNode.body.getStart(sf) || node.getEnd() > handlerNode.body.getEnd()) return;

      if (ts.isVoidExpression(node)) {
        if (voidUsesScopedApi(node.expression)) {
          report(node, 'A5', 'scoped context.paseo used inside fire-and-forget `void` background work', 'Await the work inside the handler, or perform background work with the long-lived server.paseo identity.');
        }
      } else if (ts.isReturnStatement(node)) {
        if (node.expression && valueEscapesPaseo(node.expression)) {
          report(node, 'A2', 'scoped context.paseo returned out of the handler lifetime (tainted value/object/array/closure)', 'Return plain data; the caller-scoped API and closures capturing it are disposed when the handler settles.');
        }
      } else if (ts.isThrowStatement(node)) {
        if (node.expression && valueEscapesPaseo(node.expression)) {
          report(node, 'A2', 'scoped context.paseo thrown/embedded out of the handler lifetime', 'Do not expose the scoped API through errors.');
        }
      } else if (ts.isYieldExpression(node) && node.expression) {
        if (valueEscapesPaseo(node.expression)) {
          report(node, 'A2', 'scoped context.paseo yielded out of the handler closure', 'Keep the scoped API within the awaited handler body.');
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const isSimpleAssign = node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        const rhsEscapes = valueEscapesPaseo(node.right) || (node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && subtreeHasPaseo(node.right));
        if (rhsEscapes) {
          const left = unwrap(node.left);
          if (isSimpleAssign && left && ts.isIdentifier(left)) {
            const b = model.resolveBinding(left);
            if (!b || !isLocalBinding(b)) {
              report(node, 'A1', `scoped context.paseo assigned to outer/module variable "${left.text}"`, 'Use server.paseo (or servicePaseo injected at contribute()) for anything outliving the handler.');
            }
          } else if (left && (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left) || ts.isNonNullExpression(left))) {
            report(node, 'A1', 'scoped context.paseo stored into object property / class field', 'Never store the caller-scoped API on an object or field; capture server.paseo once at contribute() for long-lived use.');
          } else if (left && ts.isIdentifier(left)) {
            const b = model.resolveBinding(left);
            if (!b || !isLocalBinding(b)) report(node, 'A1', `scoped context.paseo assigned to outer/module variable "${left.text}"`, 'Use server.paseo for long-lived state.');
          }
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        const compliant = compliantAwaitedContainerArg(node) && !containerContainsTaintClosure(node);
        if (objectEscapesPaseo(node) && !compliant) {
          report(node, 'A3', 'scoped context.paseo embedded in an object literal (shorthand/arbitrary key/spread/method closure)', 'Never wrap or store the caller-scoped API in an object; use the long-lived server.paseo identity for background work.');
        }
      } else if (ts.isArrayLiteralExpression(node)) {
        const compliant = compliantAwaitedContainerArg(node) && !containerContainsTaintClosure(node);
        if (!compliant && node.elements.some((el) => valueEscapesPaseo(el) || (ts.isSpreadElement(el) && valueEscapesPaseo(el.expression)))) {
          report(node, 'A3', 'scoped context.paseo embedded in an array literal', 'Keep the scoped API as a direct awaited argument only.');
        }
      } else if (ts.isTemplateExpression(node)) {
        if (node.templateSpans.some((span) => valueEscapesPaseo(span.expression) || subtreeHasPaseo(span.expression))) {
          report(node, 'A3', 'scoped context.paseo interpolated into a template literal expression', 'Await API calls and interpolate their plain results instead of the scoped API object.');
        }
      } else if (ts.isCallExpression(node)) {
        const info = calleeName(ts, node.expression) ?? { raw: null, last: null, receiver: null };
        const sinkInfo = effectiveSinkInfo(node.expression);
        const sinkLast = sinkInfo.last;
        const rawCallee = unwrap(node.expression);
        const calleeId = rawCallee && ts.isIdentifier(rawCallee) ? rawCallee.text : null;
        const receiverExpr = rawCallee && ts.isPropertyAccessExpression(rawCallee) ? rawCallee.expression : null;
        const parent = parentMap.get(node);
        const isDirectVoid = parent && ts.isVoidExpression(parent);
        const legacySafe = isLegacySafeCall(node) || legacySafeCall({ last: sinkLast, receiver: sinkInfo.receiver });

        // Timer / microtask / event / Promise callbacks.
        let callbackKind = null;
        if (calleeId && TIMER_NAMES.has(calleeId)) callbackKind = calleeId;
        else if (info.last === 'nextTick' && info.receiver === 'process') callbackKind = 'process.nextTick';
        else if (info.last && EVENT_METHOD_NAMES.has(info.last)) callbackKind = `.${info.last}`;
        else if (info.last && PROMISE_CALLBACK_METHODS.has(info.last)) callbackKind = `.${info.last}`;
        if (callbackKind) {
          const argsTouch = node.arguments.some((arg) => subtreeHasPaseo(arg) || valueEscapesPaseo(arg));
          if (argsTouch) {
            report(node, 'A4', `scoped context.paseo captured by callback/closure (${callbackKind})`, 'Callbacks/timers outlive the handler; resolve and use the long-lived server.paseo identity instead.');
          }
          if (info.last && PROMISE_CALLBACK_METHODS.has(info.last)) {
            if (receiverExpr && chainTouchesPaseo(receiverExpr) && !isCallConsumed(node)) {
              report(node, 'A5', `un-awaited scoped API promise chain (.${info.last})`, 'Await/return the whole promise chain inside the handler lifetime, or switch to server.paseo.');
            }
          }
        }

        // Known long-lived sinks (even when awaited: awaiting does not prevent storage).
        const touchesPaseoCall = node.arguments.some((arg) => subtreeHasPaseo(arg) || valueEscapesPaseo(arg))
          || chainTouchesPaseo(node.expression) || isIifeCalleeWithPaseo(node.expression);
        const argsHaveClosure = node.arguments.some((arg) => subtreeHasClosure(arg) || valueEscapesPaseo(arg) && subtreeHasClosure(arg));
        if (touchesPaseoCall && sinkLast && HARD_SINK_RE.test(sinkLast) && !legacySafe) {
          report(node, 'A6', `scoped context.paseo passed to long-lived storage/background sink "${sinkLast}(...)"`, 'Resolve the long-lived owner from server.paseo; never hand the handler-scoped API to bind/attach/start/register/*.set sinks.');
        } else if (argsHaveClosure && !legacySafe) {
          report(node, 'A8', `scoped handler closure passed to call "${sinkLast ?? info.last ?? '<anonymous>'}(...)"`, 'A named closure capturing the handler-scoped API must stay inside the awaited handler body; never pass it as a callback/sink argument or store/return it.');
        } else if (touchesPaseoCall && !legacySafe && !isCallConsumed(node) && !isDirectVoid) {
          // Any un-awaited/un-returned call touching the scoped API (including callee receiver chain or IIFE).
          report(node, 'A7', `scoped context.paseo passed to un-awaited call "${sinkLast ?? info.last ?? '<anonymous>'}(...)"`, 'Only direct awaited/returned calls may touch context.paseo inside the handler; background work must use server.paseo.');
        }
      } else if (ts.isNewExpression(node)) {
        const callee = unwrap(node.expression);
        if (callee && ts.isIdentifier(callee) && callee.text === 'Promise' && node.arguments && node.arguments.some((arg) => subtreeHasPaseo(arg))) {
          report(node, 'A4', 'scoped context.paseo captured by new Promise executor closure', 'Promise executors run later; use the long-lived server.paseo identity.');
        }
      }
      ts.forEachChild(node, visitBody);
    };
    if (handlerNode.body) visitBody(handlerNode.body);
  }
}

/* --------------------------------------------------------------------------------------------- */
/* Rule B — direct legacy ~/.paseo/agents storage (AST symbol evaluation)                        */
/* --------------------------------------------------------------------------------------------- */

const PATH_MODULES = new Set(['path', 'node:path', 'path/posix', 'path/win32', 'node:path/posix', 'node:path/win32']);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'graceful-fs']);
const PASEO_HOME_NAMES = new Set(['paseoDir', 'paseoHome', 'PASEO_HOME', 'paseoRoot', 'paseoHomeDir', 'paseoDataDir']);
const LEGACY_DIR_NAMES = new Set(['paseoAgentsDir', 'legacyAgentsDir', 'legacyPaseoAgentsDir']);
const PASEO_HOME_FN_RE = /^(?:resolvePaseoHome|resolvePaseoHomeDir|resolvePaseoDir|getPaseoHome|resolvePaseoRoot)$/;
const FS_GLOBAL_NAMES = new Set([
  'readFileSync', 'readFile', 'readdirSync', 'readdir', 'existsSync', 'exists', 'statSync', 'stat', 'lstatSync', 'lstat',
  'accessSync', 'access', 'openSync', 'open', 'opendirSync', 'opendir', 'readlinkSync', 'readlink', 'realpathSync', 'realpath', 'createReadStream',
]);

function normalizePathValue(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+/g, '/');
}

export function isLegacyPaseoPathValue(value) {
  const v = normalizePathValue(value);
  if (!v) return false;
  if (/\.paseo\/+agents(?:\/|$)/i.test(v)) return true;
  if (/(?:^|\/)PASEO_HOME\/+agents(?:\/|$)/.test(v)) return true;
  if (/agents\.migrated(?:\/|$)/i.test(v)) return true;
  if (/paseoAgentsDir/i.test(v)) return true;
  return false;
}

function analyzeRuleB(ts, sf, fileInfo, model, parentMap, addViolation) {
  const { text, lineStarts: starts } = fileInfo;
  // 1) Special bindings: path/fs namespaces, named/aliased functions, local aliases.
  const pathNamespaces = new Set();
  const fsNamespaces = new Set();
  const pathFns = new Map(); // binding -> 'join' | 'resolve'
  const fsFns = new Set();
  const moduleOfInit = (expr) => {
    const node = unwrapExpr(ts, expr);
    if (!node) return null;
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(ts, node.expression);
      if (callee && ts.isIdentifier(callee) && callee.text === 'require' && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) return node.arguments[0].text;
    }
    return null;
  };
  const isSpecialModule = (mod, set) => typeof mod === 'string' && set.has(mod);
  // imports
  for (const b of model.bindings) {
    if (b.kind === 'import') {
      if (isSpecialModule(b.importModule, PATH_MODULES)) {
        if (b.importedName === 'default' || b.importedName === '*') pathNamespaces.add(b);
        else if (b.importedName === 'join' || b.importedName === 'resolve' || b.importedName === 'normalize') pathFns.set(b, b.importedName);
        else if (b.importedName === 'posix' || b.importedName === 'win32') pathNamespaces.add(b);
      } else if (isSpecialModule(b.importModule, FS_MODULES)) {
        if (b.importedName === 'default' || b.importedName === '*') fsNamespaces.add(b);
        else fsFns.add(b);
      }
    }
  }
  const variableDeclarations = [];
  const collectVars = (n) => { if (ts.isVariableDeclaration(n)) variableDeclarations.push(n); ts.forEachChild(n, collectVars); };
  collectVars(sf);
  // require(...) namespaces / destructuring
  for (const decl of variableDeclarations) {
    if (!decl.initializer) continue;
    const mod = moduleOfInit(decl.initializer);
    if (ts.isIdentifier(decl.name) && mod) {
      const b = model.bindingByDecl.get(decl.name);
      if (b && isSpecialModule(mod, PATH_MODULES)) pathNamespaces.add(b);
      if (b && isSpecialModule(mod, FS_MODULES)) fsNamespaces.add(b);
    } else if (ts.isObjectBindingPattern(decl.name) && mod) {
      for (const el of decl.name.elements) {
        if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
        const b = model.bindingByDecl.get(el.name);
        if (!b) continue;
        const key = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null) : el.name.text;
        if (isSpecialModule(mod, PATH_MODULES) && (key === 'join' || key === 'resolve' || key === 'normalize')) pathFns.set(b, key);
        if (isSpecialModule(mod, PATH_MODULES) && (key === 'posix' || key === 'win32')) pathNamespaces.add(b);
        if (isSpecialModule(mod, FS_MODULES)) fsFns.add(b);
      }
    }
  }
  const assignmentExprs = [];
  const collectAssigns = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) assignmentExprs.push(n);
    ts.forEachChild(n, collectAssigns);
  };
  collectAssigns(sf);
  const isRequireModuleCall = (node, mods) => {
    const n = unwrapExpr(ts, node);
    if (!n || !ts.isCallExpression(n)) return false;
    const callee = unwrapExpr(ts, n.expression);
    if (!callee || !ts.isIdentifier(callee) || callee.text !== 'require' || n.arguments.length !== 1) return false;
    const arg = unwrapExpr(ts, n.arguments[0]);
    return Boolean(arg && ts.isStringLiteral(arg) && mods.has(arg.text));
  };
  const isPathNamespaceExpr = (expr) => {
    const node = unwrapExpr(ts, expr);
    if (!node) return false;
    if (ts.isIdentifier(node)) { const b = model.resolveBinding(node); return Boolean(b && pathNamespaces.has(b)); }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const prop = propertyNameText(ts, ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression);
      if (prop === 'posix' || prop === 'win32') return isPathNamespaceExpr(node.expression);
      return false;
    }
    if (ts.isCallExpression(node)) return isRequireModuleCall(node, PATH_MODULES);
    return false;
  };
  const isFsNamespaceExpr = (expr) => {
    const node = unwrapExpr(ts, expr);
    if (!node) return false;
    if (ts.isIdentifier(node)) { const b = model.resolveBinding(node); return Boolean(b && fsNamespaces.has(b)); }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const prop = propertyNameText(ts, ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression);
      if (prop === 'promises') return isFsNamespaceExpr(node.expression);
      return false;
    }
    if (ts.isCallExpression(node)) return isRequireModuleCall(node, FS_MODULES);
    return false;
  };
  const pathMethodKindOf = (expr) => {
    const node = unwrapExpr(ts, expr);
    if (!node) return null;
    if (ts.isIdentifier(node)) {
      const b = model.resolveBinding(node);
      return b && pathFns.has(b) ? pathFns.get(b) : null;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const prop = propertyNameText(ts, ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression);
      if (prop && (prop === 'join' || prop === 'resolve' || prop === 'normalize') && isPathNamespaceExpr(node.expression)) return prop;
      return null;
    }
    if (ts.isCallExpression(node)) return pathMethodKindOfCall(node);
    return null;
  };
  const pathMethodKindOfCall = (callExpr) => {
    const callee = unwrapExpr(ts, callExpr.expression);
    if (!callee) return null;
    // R2 EB04: path.join.bind(path) returns a bound path function.
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'bind') return pathMethodKindOf(callee.expression);
    return pathMethodKindOf(callee);
  };
  const applyAliasFromInit = (binding, initRaw) => {
    const init = unwrapExpr(ts, initRaw);
    if (!binding || !init) return false;
    let did = false;
    if (isPathNamespaceExpr(init) && !pathNamespaces.has(binding)) { pathNamespaces.add(binding); did = true; }
    if (isFsNamespaceExpr(init) && !fsNamespaces.has(binding)) { fsNamespaces.add(binding); did = true; }
    if (ts.isIdentifier(init)) {
      const src = model.resolveBinding(init);
      if (src) {
        if (pathFns.has(src) && pathFns.get(binding) !== pathFns.get(src)) { pathFns.set(binding, pathFns.get(src)); did = true; }
        if (fsFns.has(src) && !fsFns.has(binding)) { fsFns.add(binding); did = true; }
      }
      return did;
    }
    const kind = pathMethodKindOf(init);
    if (kind) {
      if (pathFns.get(binding) !== kind) { pathFns.set(binding, kind); did = true; }
      return did;
    }
    if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
      if (isFsNamespaceExpr(init.expression) && !fsFns.has(binding)) { fsFns.add(binding); did = true; }
    }
    return did;
  };

  // Destructuring from namespace + local aliases + post-assignment aliases, fixed point.
  let changed = true;
  let guard = 0;
  while (changed && guard < 30) {
    changed = false;
    guard += 1;
    for (const decl of variableDeclarations) {
      if (!decl.initializer) continue;
      const init = unwrapExpr(ts, decl.initializer);
      if (!init) continue;
      if (ts.isObjectBindingPattern(decl.name)) {
        const srcPathNs = isPathNamespaceExpr(init);
        const srcFsNs = isFsNamespaceExpr(init);
        if (!srcPathNs && !srcFsNs) continue;
        for (const el of decl.name.elements) {
          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
          const b = model.bindingByDecl.get(el.name);
          if (!b) continue;
          const key = propertyNameText(ts, el.propertyName) ?? el.name.text;
          if (srcPathNs && (key === 'join' || key === 'resolve' || key === 'normalize') && pathFns.get(b) !== key) { pathFns.set(b, key); changed = true; }
          if (srcPathNs && (key === 'posix' || key === 'win32')) { if (!pathNamespaces.has(b)) { pathNamespaces.add(b); changed = true; } }
          if (srcFsNs && !fsFns.has(b)) { fsFns.add(b); changed = true; }
        }
        continue;
      }
      if (!ts.isIdentifier(decl.name)) continue;
      const b = model.bindingByDecl.get(decl.name);
      if (b && applyAliasFromInit(b, init)) changed = true;
    }
    for (const assign of assignmentExprs) {
      const left = unwrapExpr(ts, assign.left);
      if (!left || !ts.isIdentifier(left)) continue;
      const b = model.resolveBinding(left);
      if (b && applyAliasFromInit(b, assign.right)) changed = true;
    }
  }
  const pathCallKind = (callExpr) => pathMethodKindOfCall(callExpr);
  const isFsCall = (callExpr) => {
    const callee = unwrapExpr(ts, callExpr.expression);
    if (!callee) return false;
    if (ts.isIdentifier(callee)) {
      const b = model.resolveBinding(callee);
      if (b && fsFns.has(b)) return true;
      if (!b && FS_GLOBAL_NAMES.has(callee.text)) return true;
      return false;
    }
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const base = unwrapExpr(ts, callee.expression);
      if (isFsNamespaceExpr(base)) return true;
      const prop = propertyNameText(ts, ts.isPropertyAccessExpression(callee) ? callee.name : callee.argumentExpression);
      // direct fs method without tracked namespace but base text is fs and method known
      if (base && ts.isIdentifier(base) && base.text === 'fs' && prop && FS_GLOBAL_NAMES.has(prop)) return true;
    }
    return false;
  };

  // 2) Symbolic path evaluation with lightweight same-scope const resolution.
  const evalCache = new Map();
  const evaluating = new Set();
  const unknown = '<?>';
  const joinParts = (parts) => {
    let out = '';
    for (const rawPart of parts) {
      const part = rawPart.value;
      if (part === unknown || part === '') { if (part === unknown) out = out ? `${out.replace(/\/$/, '')}/${unknown}` : unknown; continue; }
      if (out === '') out = part;
      else out = `${out.replace(/\/+$/, '')}/${part.replace(/^\/+/, '')}`;
    }
    return normalizePathValue(out);
  };
  const evalPath = (expr, depth = 0) => {
    if (!expr || depth > 50) return { value: unknown, kind: 'unknown' };
    const node = unwrapExpr(ts, expr);
    if (!node) return { value: unknown, kind: 'unknown' };
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { value: node.text, kind: 'literal' };
    if (ts.isNumericLiteral(node)) return { value: node.text, kind: 'literal' };
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const part = evalPath(span.expression, depth + 1);
        result += part.value;
        result += span.literal.text;
      }
      return { value: normalizePathValue(result), kind: 'constructed' };
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evalPath(node.left, depth + 1);
      const right = evalPath(node.right, depth + 1);
      return { value: left.value + right.value, kind: (left.kind === 'literal' && right.kind === 'literal') ? 'constructed' : (left.kind === 'unknown' && right.kind === 'unknown' ? 'unknown' : 'constructed') };
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      let propName = null;
      if (ts.isPropertyAccessExpression(node)) propName = node.name.text;
      else if (node.argumentExpression && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))) propName = node.argumentExpression.text;
      if (propName && LEGACY_DIR_NAMES.has(propName)) return { value: `${unknown}/.paseo/agents`, kind: 'constructed' };
      if (propName && PASEO_HOME_NAMES.has(propName)) return { value: 'PASEO_HOME', kind: 'constructed' };
      return { value: unknown, kind: 'unknown' };
    }
    if (ts.isIdentifier(node)) {
      if (LEGACY_DIR_NAMES.has(node.text)) return { value: `${unknown}/.paseo/agents`, kind: 'constructed' };
      if (PASEO_HOME_NAMES.has(node.text)) return { value: 'PASEO_HOME', kind: 'constructed' };
      const b = model.resolveBinding(node);
      if (b) {
        if (evalCache.has(b)) return evalCache.get(b);
        if (evaluating.has(b)) return { value: unknown, kind: 'unknown' };
        const decl = b.declaration;
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
          evaluating.add(b);
          const val = evalPath(decl.initializer, depth + 1);
          evaluating.delete(b);
          evalCache.set(b, val);
          return val;
        }
      }
      return { value: unknown, kind: 'unknown' };
    }
    if (ts.isCallExpression(node)) {
      const kind = pathCallKind(node);
      if (kind === 'normalize') {
        const first = evalPath(node.arguments[0], depth + 1);
        return { value: normalizePathValue(first.value), kind: 'constructed' };
      }
      if (kind === 'join' || kind === 'resolve') {
        const parts = node.arguments.map((arg) => evalPath(arg, depth + 1));
        return { value: joinParts(parts), kind: 'constructed' };
      }
      const callee = unwrapExpr(ts, node.expression);
      if (callee && ts.isIdentifier(callee) && PASEO_HOME_FN_RE.test(callee.text)) return { value: 'PASEO_HOME', kind: 'constructed' };
      return { value: unknown, kind: 'unknown' };
    }
    if (ts.isConditionalExpression(node)) {
      const a = evalPath(node.whenTrue, depth + 1);
      const b = evalPath(node.whenFalse, depth + 1);
      return isLegacyPaseoPathValue(a.value) ? a : (isLegacyPaseoPathValue(b.value) ? b : a);
    }
    return { value: unknown, kind: 'unknown' };
  };

  const report = (node, code, message, hint) => {
    const ln = lineOfNode(ts, sf, starts, node);
    const lineStart = starts[ln - 1] ?? 0;
    const lineEnd = ln < starts.length ? starts[ln] - 1 : undefined;
    addViolation({
      rule: RULE_DIRECT_STORAGE,
      code,
      file: fileInfo.rel,
      line: ln,
      column: node.getStart(sf) - lineStart + 1,
      evidence: text.slice(lineStart, lineEnd).replace(/\r$/, '').trim().slice(0, 200),
      message,
      hint,
      node,
    });
  };

  const visit = (node) => {
    if (!node) return;
    if (ts.isCallExpression(node)) {
      const pathKind = pathCallKind(node);
      if (pathKind) {
        const args = node.arguments.map((arg) => evalPath(arg));
        const value = joinParts(args);
        if (isLegacyPaseoPathValue(value)) {
          report(node, 'B3', `legacy ~/.paseo/agents path constructed via aliased path.${pathKind}()`, 'Do not read the pre-0.23.0 agents/*.json layout directly. Use the public host API / plugin-data; a reviewed offline fallback needs an adjacent allowlist directive.');
        }
      } else if (isFsCall(node)) {
        const legacyArg = node.arguments.map((arg) => evalPath(arg)).find((v) => isLegacyPaseoPathValue(v.value));
        if (legacyArg) {
          report(node, 'B6', 'filesystem call reads the legacy Paseo agents directory', 'Only a reviewed offline compatibility fallback may read the legacy JSON directory, and it must carry the statement-level allowlist directive.');
        }
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      if (LEGACY_DIR_NAMES.has(node.name.text)) {
        report(node, 'B7', `uses legacy Paseo agents directory reference "${node.name.text}"`, 'Do not feed the legacy JSON directory into new production paths; an approved legacy fallback needs the statement-level allowlist directive.');
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(ts, node.initializer);
      if (init) {
        // Trigger on path-construction variable assignments (template, binary concat, path call,
        // constructed alias), never on plain string-literal help/documentation text.
        const constructedForm = ts.isTemplateExpression(init)
          || (ts.isBinaryExpression(init) && init.operatorToken.kind === ts.SyntaxKind.PlusToken)
          || ts.isPropertyAccessExpression(init)
          || (ts.isIdentifier(init) && (() => { const b = model.resolveBinding(init); if (!b) return LEGACY_DIR_NAMES.has(init.text) || PASEO_HOME_NAMES.has(init.text); if (!b.declaration || !ts.isVariableDeclaration(b.declaration) || !b.declaration.initializer) return false; const inner = unwrapExpr(ts, b.declaration.initializer); return !(inner && (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))); })());
        if (constructedForm) {
          const val = evalPath(init);
          // Constructed path assignments only: prose in template-literal help/log messages (which
          // contains whitespace and merely mentions the old layout) must never be reported.
          if (isLegacyPaseoPathValue(val.value) && val.kind !== 'literal' && !/\s/.test(val.value)) {
            report(node, 'B5', 'variable holds a constructed legacy ~/.paseo/agents path', 'Keep legacy JSON access confined to an explicitly allowlisted offline fallback statement.');
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/* --------------------------------------------------------------------------------------------- */
/* Main analysis (AST + statement-bound allowlist)                                               */
/* --------------------------------------------------------------------------------------------- */

export function analyzeSourceText(ts, filePath, text, rel, context) {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindFor(ts, filePath));
  const lineStarts = buildLineStarts(text);
  const parentMap = buildParentMap(ts, sf);
  const model = buildBindingModel(ts, sf);
  const fileInfo = { path: filePath, rel, text, lineStarts, sf };
  const rawViolations = [];
  const addViolation = (v) => rawViolations.push(v);
  analyzeRuleA(ts, sf, fileInfo, model, parentMap, context.pluginId, addViolation);
  analyzeRuleB(ts, sf, fileInfo, model, parentMap, addViolation);

  // ---- Allowlist: Rule B only, strict AST Statement binding, all hints consumed ----
  const comments = collectComments(ts, text);
  const hints = parseAllowHints(comments, text, lineStarts);
  for (const hint of hints) {
    if (!hint.formatValid) { hint.invalidReason = 'malformed directive: expected `paseo-runtime-contract-allow: <reason> (<scope>)`'; continue; }
    if (!validateReason(hint.reason)) { hint.invalidReason = `invalid reason "${hint.reason}" (must be structured multi-word kebab-case, no placeholder segments)`; continue; }
    if (!context.scopeCandidates.has(hint.scope)) { hint.invalidReason = `scope "(${hint.scope})" does not match scanned repository name / plugin id (${[...context.scopeCandidates].join(', ')})`; continue; }
    hint.valid = true;
  }
  bindHintsToStatements(ts, sf, text, comments, lineStarts, hints);
  const ownerStatementOf = (node) => {
    let cur = node;
    while (cur) {
      if (isStatementNode(ts, cur)) return cur;
      cur = parentMap.get(cur);
    }
    return null;
  };
  const ruleB = rawViolations.filter((v) => v.rule === RULE_DIRECT_STORAGE);
  const ruleA = rawViolations.filter((v) => v.rule === RULE_SCOPED_ESCAPE);
  for (const v of ruleB) v.ownerStatement = ownerStatementOf(v.node);
  const hintsByTarget = new Map();
  for (const hint of hints) {
    if (!hint.valid || !hint.targetStatement) continue;
    if (!hintsByTarget.has(hint.targetStatement)) hintsByTarget.set(hint.targetStatement, []);
    hintsByTarget.get(hint.targetStatement).push(hint);
  }
  const violations = [];
  const allowlisted = [];
  const ruleBByOwner = new Map();
  for (const v of ruleB) {
    if (v.ownerStatement) {
      if (!ruleBByOwner.has(v.ownerStatement)) ruleBByOwner.set(v.ownerStatement, []);
      ruleBByOwner.get(v.ownerStatement).push(v);
    }
  }
  for (const v of ruleB) {
    const owner = v.ownerStatement;
    const boundHints = owner ? (hintsByTarget.get(owner) ?? []) : [];
    if (boundHints.length > 0) {
      const h = boundHints[0];
      allowlisted.push({ ...stripInternal(v), allowReason: h.reason, allowScope: h.scope });
    } else {
      violations.push(v);
    }
  }
  const l1 = [];
  let matchedHints = 0;
  for (const hint of hints) {
    if (!hint.valid || !hint.targetStatement) continue;
    const count = (ruleBByOwner.get(hint.targetStatement) ?? []).length;
    // Each hint must correspond to a distinct Rule B violation; a surplus hint is dangling.
    hint.matchCount = count;
    if (count > 0 && hint.matched === false) {
      const group = hintsByTarget.get(hint.targetStatement) ?? [];
      const index = group.indexOf(hint);
      if (index < count) { hint.matched = true; matchedHints += 1; }
    }
  }
  for (const hint of hints) {
    if (!hint.valid) {
      l1.push(makeL1(ts, sf, text, lineStarts, fileInfo, hint.startLine, hint.invalidReason ?? 'invalid allowlist directive'));
    } else if (!hint.targetStatement) {
      l1.push(makeL1(ts, sf, text, lineStarts, fileInfo, hint.startLine, 'dangling allowlist directive: not bound to an adjacent single AST statement'));
    } else if (!hint.matched) {
      l1.push(makeL1(ts, sf, text, lineStarts, fileInfo, hint.startLine, 'dangling allowlist directive: bound statement has no remaining Rule B violation to exempt (surplus marker)'));
    }
  }
  if (matchedHints !== hints.length && l1.length === 0) {
    l1.push(makeL1(ts, sf, text, lineStarts, fileInfo, hints[0]?.startLine ?? 1, `allowlist directives consumed ${matchedHints}/${hints.length}`));
  }
  // Rule A can never be exempted; allowlist hints never touch ruleA violations.
  violations.push(...ruleA, ...l1);
  return { violations, allowlisted, hints };
}

function stripInternal(v) {
  const { node, ownerStatement, ...rest } = v;
  void node; void ownerStatement;
  return rest;
}

function makeL1(ts, sf, text, starts, fileInfo, line, message) {
  const start = starts[line - 1] ?? 0;
  const end = line < starts.length ? starts[line] - 1 : undefined;
  return {
    rule: 'allowlist-directive',
    code: 'L1',
    file: fileInfo.rel,
    line,
    column: 1,
    evidence: text.slice(start, end).replace(/\r$/, '').trim().slice(0, 200),
    message,
    hint: 'Use exactly `// paseo-runtime-contract-allow: <multi-word-kebab-reason> (<exact-repo-or-plugin-id>)` immediately before the single Rule B statement. Rule A cannot be allowlisted.',
  };
}

export function analyzePlugin(pluginDirInput, options = {}) {
  const listing = listProductionFiles(pluginDirInput);
  const tsInfo = options.typescript
    ? { ts: options.typescript, resolved: '<injected>', label: 'injected' }
    : resolveTypeScript(listing.pluginDir, listing.repoRoot);
  const ts = tsInfo.ts;
  let id = basename(listing.pluginDir);
  let pkgName = null;
  try {
    const pkg = JSON.parse(readFileSync(join(listing.pluginDir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (typeof pkg.name === 'string' && pkg.name) { id = pkg.name; pkgName = pkg.name; }
  } catch { /* keep basename */ }
  const scopeCandidates = scopeCandidatesFor(listing.pluginDir, listing.repoRoot, listing.manifest);
  const violations = [];
  const allowlisted = [];
  const files = [];
  for (const entry of listing.files) {
    const text = readFileSync(entry.abs, 'utf8');
    const res = analyzeSourceText(ts, entry.abs, text, entry.rel, { pluginId: id, pkgName, scopeCandidates });
    violations.push(...res.violations);
    allowlisted.push(...res.allowlisted);
    files.push(entry.rel);
  }
  violations.sort((a, b) => (a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || String(a.code).localeCompare(String(b.code))));
  const cleanViolations = violations.map(stripInternal);
  const byRule = (rule) => cleanViolations.filter((v) => v.rule === rule);
  const scoped = byRule(RULE_SCOPED_ESCAPE);
  const direct = byRule(RULE_DIRECT_STORAGE);
  const allowlistViolations = byRule('allowlist-directive');
  return {
    schema: 'paseo-runtime-contracts/v2-ast',
    analysis: 'typescript-ast',
    typescript: { version: ts.version ?? null, resolvedFrom: tsInfo.label },
    status: cleanViolations.length === 0 ? 'PASS' : 'FAIL',
    id,
    pluginDir: listing.pluginDir,
    repoRoot: listing.repoRoot,
    dual: listing.dual,
    scannedFiles: files.length,
    files,
    rules: {
      [RULE_SCOPED_ESCAPE]: { count: scoped.length, violations: scoped },
      [RULE_DIRECT_STORAGE]: { count: direct.length, violations: direct },
      'allowlist-directive': { count: allowlistViolations.length, violations: allowlistViolations },
    },
    allowlisted,
    counts: { total: cleanViolations.length, scopedEscape: scoped.length, directStorage: direct.length, allowlistDirective: allowlistViolations.length },
  };
}

function formatHuman(result) {
  const lines = [];
  if (result.status === 'PASS') {
    lines.push(`[check-paseo-runtime-contracts] PASS ${result.id} (files=${result.scannedFiles} violations=0 allowlisted=${result.allowlisted.length} analyzer=${result.analysis} ts=${result.typescript?.version ?? '?'})`);
    return lines.join('\n');
  }
  for (const v of Object.values(result.rules).flatMap((r) => r.violations)) {
    lines.push(`[check-paseo-runtime-contracts] FAIL ${v.rule}${v.code ? `/${v.code}` : ''} ${v.file}:${v.line}:${v.column} ${v.message}`);
    if (v.evidence) lines.push(`    ${v.evidence}`);
    if (v.hint) lines.push(`    hint: ${v.hint}`);
  }
  lines.push(`[check-paseo-runtime-contracts] FAIL ${result.id}: ${result.counts.total} violation(s) (scoped-paseo-escape=${result.counts.scopedEscape}, direct-paseo-storage=${result.counts.directStorage}, allowlist-directive=${result.counts.allowlistDirective}) across ${result.scannedFiles} file(s)`);
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    console.error(`[check-paseo-runtime-contracts] FAIL ${error.message}`);
    return 1;
  }
  if (opts.help) {
    usage();
    return 0;
  }
  const defaultDir = resolve(dirname(SCRIPT_FILE), '..');
  const target = resolve(opts.pluginDir ?? defaultDir);
  let result;
  try {
    result = analyzePlugin(target);
  } catch (error) {
    console.error(`[check-paseo-runtime-contracts] FAIL ${error.message}`);
    return 1;
  }
  if (opts.json) {
    console.log(JSON.stringify(opts.listFiles ? result : { ...result, files: undefined }, null, 2));
  } else {
    if (opts.listFiles) for (const f of result.files) console.log(f);
    console.log(formatHuman(result));
  }
  return result.status === 'PASS' ? 0 : 1;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === SCRIPT_FILE;
if (isDirectRun) process.exitCode = runCli();
