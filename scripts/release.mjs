import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEV = 'refs/heads/dev';
const MAIN = 'refs/heads/main';
const PACKAGE = 'package.json';
const MANIFEST = 'paseo-plugin.json';
const LOCK = 'package-lock.json';
const VERSION_TS = 'shared/version.ts';
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const oldPrefix = /^(?:v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\s*·\s*)+/i;
const bumps = ['major', 'minor', 'patch'];
// 64 MiB: avoid Node's 1 MiB default spawnSync maxBuffer ENOBUFS when git reads large tracked blobs
// such as package-lock.json or CHANGELOG.md.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
let cwd = process.cwd();
let activeTarget = null;

export function formatChildFailure(label, result) {
  if (result.error) {
    const code = result.error.code ? ' (' + result.error.code + ')' : '';
    return label + ' failed to run' + code + ': ' + result.error.message;
  }
  if (result.signal) {
    return label + ' failed: terminated by signal ' + result.signal;
  }
  if (result.status === null || result.status === undefined) {
    return label + ' failed with unknown exit status (' + String(result.status) + ')';
  }
  return label + ' failed with status ' + result.status;
}

function git(args, { input, env = process.env, trim = true } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error) {
    const code = result.error.code ? ' (' + result.error.code + ')' : '';
    throw new Error('git ' + args[0] + ' failed to run' + code + ': ' + result.error.message);
  }
  if (result.signal) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error('git ' + args[0] + ' failed: terminated by signal ' + result.signal + (detail ? ': ' + detail : ''));
  }
  if (result.status !== 0) {
    throw new Error('git ' + args[0] + ' failed: ' + (result.stderr || result.stdout || 'exit ' + result.status).trim());
  }
  return trim ? result.stdout.trimEnd() : result.stdout;
}

function runGateCommand(label, command, args, workdir) {
  // Stream gate stdout/stderr directly to the parent without Node's 1 MiB spawnSync pipe buffer
  // (avoids ENOBUFS false failures on verbose test suites) while keeping stdin closed/non-interactive.
  const result = spawnSync(command, args, {
    cwd: workdir,
    shell: false,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  if (result.error || result.signal || result.status !== 0) {
    throw new Error(formatChildFailure(label, result));
  }
}

function runNpmScript(scriptName, workdir) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && /\.(?:c|m)?js$/i.test(npmExecPath)) {
    runGateCommand(scriptName, process.execPath, [npmExecPath, 'run', scriptName], workdir);
  } else if (process.platform === 'win32') {
    runGateCommand(scriptName, process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', 'run', scriptName], workdir);
  } else {
    runGateCommand(scriptName, 'npm', ['run', scriptName], workdir);
  }
}

function runWorkspaceChecks(workdir) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(workdir, PACKAGE), 'utf8'));
  } catch (error) {
    throw new Error('Cannot read ' + PACKAGE + ': ' + error.message);
  }
  const scripts = pkg.scripts ?? {};
  if (scripts.typecheck) runNpmScript('typecheck', workdir);
  if (scripts['build:check']) runNpmScript('build:check', workdir);
  // G1-11: the real host-compile gate (--managed-install) is mandatory whenever synced into the repo;
  // a non-zero exit blocks the release. There is no bypass flag (dispatch 143-M M01).
  const hostCompileGate = join(workdir, 'scripts', 'check-host-compile.mjs');
  if (existsSync(hostCompileGate)) {
    runGateCommand('check-host-compile.mjs --managed-install', process.execPath, [hostCompileGate, '--managed-install'], workdir);
  }
  if (scripts.test) runNpmScript('test', workdir);
  // Standalone UI gates run only when `test` does not already invoke them, so a
  // repository whose test chain includes the UI gate never runs it twice.
  if (scripts['test:ui-structure'] && !String(scripts.test ?? '').includes('ui-structure')) runNpmScript('test:ui-structure', workdir);
  if (scripts['verify:ui'] && !String(scripts.test ?? '').includes('verify:ui')) runNpmScript('verify:ui', workdir);
  // Dispatch 53 / R20: when the requirements gate is synced into the repo, run it before publishing;
  // a non-zero exit blocks the release. There is no bypass flag (dispatch 143-M M01).
  const reqGate = join(workdir, 'scripts', 'check-requirements.mjs');
  if (existsSync(reqGate)) {
    runGateCommand('check-requirements.mjs', process.execPath, [reqGate, workdir], workdir);
  }
  // Dispatch 65-E (C1/C2) + R232 D-C10: the deterministic docs/version-drift, error-log hygiene
  // and Paseo runtime-contract gates are mandatory pre-release checks whenever synced into the
  // repo (same contract as check-requirements; no bypass flag).
  for (const gate of ['check-docs.mjs', 'check-log-sanitize.mjs', 'check-paseo-runtime-contracts.mjs']) {
    const gatePath = join(workdir, 'scripts', gate);
    if (!existsSync(gatePath)) continue;
    runGateCommand(gate, process.execPath, [gatePath, workdir], workdir);
  }
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a JSON object');
  }
  return value;
}

function readJson(commit, name) {
  let value;
  try {
    value = JSON.parse(git(['cat-file', 'blob', commit + ':' + name]).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error('Cannot read ' + name + ': ' + error.message);
  }
  return requireObject(value, name);
}

function readOptionalText(rev, filePath) {
  try {
    return git(['cat-file', 'blob', rev + ':' + filePath], { trim: false });
  } catch {
    return null;
  }
}

function formatJson(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

function tagFields(ref) {
  return git(['for-each-ref', '--format=%(objecttype) %(objectname) %(*objectname)', ref]).split(' ');
}

function versionParts(value) {
  if (typeof value !== 'string' || !stableVersion.test(value)) {
    throw new Error('Expected a stable version X.Y.Z, got ' + JSON.stringify(value));
  }
  return value.split('.').map(BigInt);
}

function targetVersion(current, input) {
  const parts = versionParts(current ?? '0.0.0');
  const bump = bumps.indexOf(input);
  if (bump !== -1) {
    parts[bump] += 1n;
    return parts.map((value, index) => index > bump ? '0' : value.toString()).join('.');
  }
  const next = input.replace(/^v/, '');
  const firstDifferent = versionParts(next).map((n, index) => n - parts[index]).find((n) => n !== 0n);
  if (firstDifferent < 0n) throw new Error('Target version is older than package.json');
  return next;
}

function prefixDescription(doc, version, label) {
  if (typeof doc.description !== 'string') throw new Error(label + '.description must be a string');
  const original = doc.description.trim().replace(oldPrefix, '').trim();
  if (!original) throw new Error(label + '.description must contain a description after the version');
  doc.description = 'v' + version + ' · ' + original;
}

function prepareMetadata(base, input) {
  const pkg = readJson(base, PACKAGE);
  const current = pkg.version;
  const version = targetVersion(current, input);
  const manifest = readJson(base, MANIFEST);
  prefixDescription(manifest, version, MANIFEST);
  if (Object.hasOwn(manifest, 'translations')) {
    for (const [locale, doc] of Object.entries(requireObject(manifest.translations, 'translations'))) {
      const label = 'translations.' + locale;
      requireObject(doc, label);
      if (Object.hasOwn(doc, 'description')) prefixDescription(doc, version, label);
    }
  }
  pkg.version = version;
  const edits = [[PACKAGE, pkg], [MANIFEST, manifest]];
  if (git(['ls-tree', '--name-only', base, '--', LOCK]) === LOCK) {
    const lock = readJson(base, LOCK);
    lock.version = version;
    if (Object.hasOwn(lock, 'packages')) {
      const packages = requireObject(lock.packages, LOCK + '.packages');
      requireObject(packages[''], LOCK + '.packages[""]').version = version;
    }
    edits.push([LOCK, lock]);
  }
  const versionTsText = readOptionalText(base, VERSION_TS);
  if (versionTsText !== null) {
    const versionPattern = /(PLUGIN_VERSION\s*=\s*)["'][^"']+["']/;
    if (!versionPattern.test(versionTsText)) {
      throw new Error('Cannot locate PLUGIN_VERSION constant in ' + VERSION_TS);
    }
    const updatedVersionTs = versionTsText.replace(
      /(PLUGIN_VERSION\s*=\s*)["'][^"']+["']/,
      `$1"${version}"`,
    );
    if (updatedVersionTs !== versionTsText) {
      edits.push([VERSION_TS, updatedVersionTs]);
    }
  }
  return { version, current, edits };
}

function createTree(base, edits) {
  // Build and validate the release tree without staging anything in the caller's index.
  const temp = mkdtempSync(join(tmpdir(), 'paseo-release-index-'));
  const index = join(temp, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    git(['read-tree', base], { env });
    for (const [file, value] of edits) {
      const mode = git(['ls-tree', base, '--', file]).split(' ')[0];
      if (mode !== '100644' && mode !== '100755') throw new Error('Expected a tracked regular file: ' + file);
      const input = typeof value === 'string' ? value : formatJson(value);
      const blob = git(['hash-object', '-w', '--stdin', '--path=' + file], { input });
      git(['update-index', '--cacheinfo', mode + ',' + blob + ',' + file], { env });
    }
    return git(['write-tree'], { env });
  } finally {
    if (existsSync(index)) unlinkSync(index);
    rmdirSync(temp);
  }
}

/* ------------------------------------------------------------------ */
/* R141 / AE-242A4-02: check the real target tree, not the old base    */
/* ------------------------------------------------------------------ */

/**
 * Materialize the COMPLETE pending release tree (base tracked files + every prepared release edit:
 * package.json, package-lock.json, paseo-plugin.json, shared/version.ts, CHANGELOG/OVERVIEW …)
 * in an independent temporary directory BEFORE any mandatory gate runs. The caller's worktree,
 * index and refs are never touched here: a private temporary index feeds `git checkout-index`
 * and edited files are written only under the temp prefix. `tmp` lives under the repository's
 * git metadata directory so Node/npm dependency resolution still reaches the repo's node_modules
 * without copying or linking dependencies.
 *
 * Child scripts that intentionally write `.git/<marker>` during tests (and any tool that reads
 * repository metadata relative to its cwd) see a link to the original `.git` directory; the link
 * is removed WITHOUT following it during cleanup. Real gate scripts only inspect the target tree.
 */
function createTargetWorkspace(base, edits) {
  const gitDir = resolve(cwd, git(['rev-parse', '--git-dir']));
  const parent = mkdtempSync(join(gitDir, 'paseo-release-target-'));
  const dir = join(parent, 'tree');
  try {
    mkdirSync(dir, { recursive: true });
    const indexDir = join(parent, 'index');
    mkdirSync(indexDir, { recursive: true });
    const tempIndex = join(indexDir, 'index');
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    git(['read-tree', base], { env });
    const prefix = dir.replace(/\\/g, '/').replace(/\/?$/, '/');
    git(['checkout-index', '--all', '--force', '--prefix=' + prefix], { env });
    for (const [file, value] of edits) {
      const dest = join(dir, ...file.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, typeof value === 'string' ? value : formatJson(value), 'utf8');
    }
    try {
      const originalDotGit = resolve(cwd, '.git');
      const st = lstatSync(originalDotGit);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        symlinkSync(originalDotGit, join(dir, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { parent, dir };
  } catch (error) {
    try {
      cleanupTargetWorkspace({ parent, dir });
    } catch {
      // preserve the original materialization error
    }
    throw error;
  }
}

function cleanupTargetWorkspace(target) {
  if (!target || !existsSync(target.parent)) return;
  const dotGit = join(target.dir, '.git');
  try {
    const st = lstatSync(dotGit);
    if (st.isSymbolicLink()) {
      if (process.platform === 'win32') rmdirSync(dotGit);
      else unlinkSync(dotGit);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  rmSync(target.parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function cleanupActiveTarget() {
  if (!activeTarget) return;
  const target = activeTarget;
  activeTarget = null;
  try {
    cleanupTargetWorkspace(target);
  } catch {
    // exit-time best effort; normal paths report cleanup failures synchronously in release()
  }
}

let cleanupHooksInstalled = false;
function installCleanupHooks() {
  if (cleanupHooksInstalled) return;
  cleanupHooksInstalled = true;
  process.once('exit', cleanupActiveTarget);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.once(signal, () => {
      cleanupActiveTarget();
      process.exit(code);
    });
  }
}

function snapshotTargetTree(dir) {
  const out = new Map();
  const walk = (absBase, relBase) => {
    for (const entry of readdirSync(absBase, { withFileTypes: true })) {
      if (relBase === '' && entry.name === '.git') continue; // metadata link is not part of the release tree
      const rel = relBase === '' ? entry.name : relBase + '/' + entry.name;
      const abs = join(absBase, entry.name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        out.set(rel, { type: 'symlink', target: readlinkSync(abs) });
      } else if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        out.set(rel, { type: 'file', size: st.size, sha256: createHash('sha256').update(readFileSync(abs)).digest('hex') });
      } else {
        out.set(rel, { type: 'other' });
      }
    }
  };
  walk(dir, '');
  return out;
}

function verifyTargetTreeUnchanged(dir, snapshot) {
  const after = snapshotTargetTree(dir);
  const problems = [];
  for (const [rel, before] of snapshot) {
    const now = after.get(rel);
    if (!now) {
      problems.push(rel + ' (missing)');
    } else if (before.type !== now.type || before.sha256 !== now.sha256 || before.target !== now.target) {
      problems.push(rel + ' (modified)');
    }
  }
  if (problems.length > 0) {
    throw new Error(
      'Pre-release checks modified the materialized target tree: ' + problems.slice(0, 8).join(', ') +
      (problems.length > 8 ? ' (+' + (problems.length - 8) + ' more)' : ''),
    );
  }
}

function requireCleanDev() {
  if (git(['branch', '--show-current']) !== 'dev') throw new Error('Run from branch dev');
  for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']) {
    if (existsSync(resolve(cwd, git(['rev-parse', '--git-path', state])))) {
      throw new Error('Finish the in-progress Git operation before releasing: ' + state);
    }
  }
  if (git(['status', '--porcelain=v1', '--untracked-files=normal'])) {
    throw new Error('A clean worktree and index are required');
  }
}

function publishLocalRefs(base, commit, tagRef, tagObject) {
  // Apply only the checked fast-forward. dev, main and the tag then move in ONE
  // atomic ref transaction, so main can never lag behind a published release.
  requireCleanDev();
  if (git(['rev-parse', 'HEAD']) !== base) throw new Error('dev moved while preparing the release');
  // main must be absent (created at the release commit) or fast-forwardable from
  // base. A diverged main aborts BEFORE any worktree or ref change.
  const oldMain = git(['for-each-ref', '--format=%(objectname)', MAIN]);
  if (oldMain) {
    try {
      git(['merge-base', '--is-ancestor', MAIN, base]);
    } catch {
      throw new Error('refs/heads/main has diverged from dev; release refused (main only fast-forwards, no ref was moved)');
    }
  }
  const mainUpdate = oldMain
    ? 'update ' + MAIN + ' ' + commit + ' ' + oldMain
    : 'create ' + MAIN + ' ' + commit;
  git(['read-tree', '-m', '-u', base, commit]);
  try {
    git(['update-ref', '--stdin'], {
      input: ['start', 'update ' + DEV + ' ' + commit + ' ' + base,
        mainUpdate,
        'create ' + tagRef + ' ' + tagObject, 'prepare', 'commit', ''].join('\n'),
    });
  } catch (error) {
    // Git's two-tree update refuses to overwrite intervening worktree changes.
    if (git(['branch', '--show-current']) !== 'dev' || git(['rev-parse', 'HEAD']) !== base) {
      throw new Error(error.message + '\nRepository changed concurrently; inspect its state before retrying.');
    }
    const recovery = '\nTo recover manually, run: git reset --hard ' + base;
    try {
      git(['read-tree', '-m', '-u', commit, base]);
    } catch (rollbackError) {
      throw new Error(error.message + recovery + '\nRollback failed: ' + rollbackError.message);
    }
    throw new Error(error.message + recovery);
  }
}

function release(input) {
  if (process.env.GIT_INDEX_FILE) throw new Error('Unset GIT_INDEX_FILE before releasing');
  cwd = git(['rev-parse', '--show-toplevel']);
  requireCleanDev();
  const base = git(['rev-parse', 'HEAD']);
  const { version, current, edits } = prepareMetadata(base, input);
  const tag = 'v' + version;
  const tagRef = 'refs/tags/' + tag;
  const [existingType, , existingCommit] = tagFields(tagRef);
  if (existingType) {
    const metadataMatches = edits.every(([name, value]) => {
      if (typeof value === 'string') {
        return readOptionalText(base, name) === value;
      }
      return JSON.stringify(readJson(base, name)) === JSON.stringify(value);
    });
    if (current === version && metadataMatches && existingType === 'tag' && existingCommit === base) {
      console.log(tag + ' already released at ' + base + ' (no changes)');
      return;
    }
    throw new Error('Tag ' + tag + ' already exists without a matching release at HEAD');
  }
  if (version === current) throw new Error('This version is already in package.json without a matching release tag');

  // Dispatch 65-E (C1): promote Unreleased -> vX.Y.Z (or validate an existing entry) before checks/tree.
  prepareHistoryEdit(base, version, edits);

  // R141 / AE-242A4-02: every pre-release gate is mandatory and now runs against the REAL pending
  // target tree with all release edits already applied. The commit/tag are created only after the
  // checked bytes are proven unchanged and every gate passed; the temporary tree is always removed.
  installCleanupHooks();
  let target = null;
  try {
    target = createTargetWorkspace(base, edits);
    activeTarget = target;
    const targetSnapshot = snapshotTargetTree(target.dir);
    // Dispatch 143-M M01: every pre-release gate is mandatory. No parameter can bypass them.
    runWorkspaceChecks(target.dir);
    verifyTargetTreeUnchanged(target.dir, targetSnapshot);
  } finally {
    activeTarget = null;
    if (target) cleanupTargetWorkspace(target);
  }
  const tree = createTree(base, edits);
  const message = 'Release ' + tag;
  const commit = git(['commit-tree', tree, '-p', base, '-m', message]);
  git(['-c', 'core.whitespace=cr-at-eol', 'diff', '--check', base, commit]);
  const tagger = git(['var', 'GIT_COMMITTER_IDENT']);
  const tagObject = git(['mktag'], {
    input: ['object ' + commit, 'type commit', 'tag ' + tag, 'tagger ' + tagger, '', message, ''].join('\n'),
  });
  publishLocalRefs(base, commit, tagRef, tagObject);
  console.log(tag + ' created at ' + commit);
}

/**
 * Dispatch 65-E (C1): deterministically promote the version-history "Unreleased" heading to the
 * released version. Single source: root CHANGELOG.md when tracked, else OVERVIEW.md (Version notes).
 * NEVER creates a CHANGELOG.md. The rewritten file joins the release tree edits; publishLocalRefs'
 * `read-tree -m -u` syncs the worktree, so the post-release worktree stays clean.
 *  - target vX.Y.Z heading already present -> pass, no rewrite;
 *  - top Unreleased heading present -> rewrite preserving its level (## / ###) with today's date;
 *  - neither -> refuse the release with a clear error.
 */
function prepareHistoryEdit(base, version, edits) {
  const historyFile = git(['ls-tree', '--name-only', base, '--', 'CHANGELOG.md']) === 'CHANGELOG.md'
    ? 'CHANGELOG.md'
    : 'OVERVIEW.md';
  const text = readOptionalText(base, historyFile);
  if (text === null) throw new Error('Release refused: no version-history file (CHANGELOG.md or OVERVIEW.md) at ' + historyFile);
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp('^#{2,3}\\s+\\[?v' + esc + '\\]?\\b', 'm').test(text)) return; // target entry already hand-written
  const unreleased = /^(#{2,3})[ \t]+Unreleased[ \t]*$/mi;
  if (!unreleased.test(text)) {
    throw new Error('Release refused: ' + historyFile + ' has neither an Unreleased section nor a v' + version + ' entry; document the release first');
  }
  // Dispatch 143-M M04: "today" is the LOCAL calendar date (toISOString() is UTC and wrote
  // yesterday's date between 00:00 and 08:00 in UTC+8).
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const rewritten = text.replace(unreleased, (_full, level) => level + ' v' + version + '（' + date + '）');
  edits.push([historyFile, rewritten]);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  if (args.includes('--skip-checks')) {
    // Dispatch 143-M M01: reject outright before touching git, metadata or any gate.
    console.error('Release failed: --skip-checks is forbidden; all pre-release gates are mandatory.');
    process.exitCode = 1;
  } else {
    const positional = args;
    const argument = positional[0];
    if (!argument || positional.length !== 1 || argument === '--help' || argument === '-h') {
      console.log('Usage: node scripts/release.mjs <X.Y.Z|patch|minor|major>');
      process.exitCode = (argument === '--help' || argument === '-h') && positional.length <= 1 ? 0 : 1;
    } else {
      try {
        release(argument);
      } catch (error) {
        console.error('Release failed: ' + error.message);
        process.exitCode = 1;
      }
    }
  }
}
