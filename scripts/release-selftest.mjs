import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

// S6 (dispatch 137-M): release.mjs is CO-LOCATED with this selftest both in the master
// templates/ directory and in every synced repo scripts/ directory, so the sibling URL
// resolves correctly from either location (the former '../scripts/release.mjs' resolved
// to scripts/scripts/release.mjs from the template location and failed all 33 cases).
const script = fileURLToPath(new URL('./release.mjs', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + '\n';
// M04 (dispatch 143-M): release.mjs stamps "today" with the LOCAL calendar date. Tests compute
// the same local date (never toISOString(), which is UTC and flips to yesterday between 00:00
// and 08:00 in UTC+8 or randomly at UTC midnight).
const localDateStamp = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

function buildChildEnv(baseEnv, overrides) {
  if (!overrides) return baseEnv;
  const merged = { ...baseEnv };
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower) delete merged[existing];
    }
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function fixture(t, options = {}) {
  const temp = realpathSync(tmpdir());
  const cwd = realpathSync(mkdtempSync(join(temp, 'paseo-release-test-')));
  t.after(() => {
    assert.equal(dirname(realpathSync(cwd)), temp);
    assert.match(basename(cwd), /^paseo-release-test-/);
    rmSync(cwd, { recursive: true });
  });
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.git', 'empty-global') };
  const git = (...args) => {
    const p = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(p.status, 0, p.stderr || p.error?.message);
    return p.stdout.trim();
  };
  const write = (file, value) => writeFileSync(join(cwd, file), json(value));
  const writeText = (file, value) => {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const read = (file) => JSON.parse(readFileSync(join(cwd, file), 'utf8'));
  const readText = (file) => readFileSync(join(cwd, file), 'utf8');
  git('init', '-q', '-b', 'dev');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.hooksPath', join(cwd, '.git', 'hooks'));
  write('package.json', {
    name: 'test-plugin',
    ...(options.noVersion ? {} : { version: '0.2.3' }),
    ...(options.scripts ? { scripts: options.scripts } : {}),
  });
  if (!options.noLock) {
    write('package-lock.json', options.lockfile ?? {
      name: 'test-plugin', version: '0.2.3', lockfileVersion: 3,
      packages: { '': { name: 'test-plugin', version: '0.2.3' }, 'node_modules/example': { version: '8.0.0' } },
    });
  }
  write('paseo-plugin.json', {
    id: 'test-plugin',
    description: options.description ?? 'v0.1.0 · v0.2.3 · Root description',
    translations: {
      'zh-CN': { name: '示例', description: 'v0.2.3 · 中文描述' },
      fr: { name: 'Exemple' },
    },
  });
  if (options.versionTs) {
    writeText('shared/version.ts', options.versionTs);
  }
  if (options.reqGate !== undefined) {
    // Stub requirements gate synced into the repo: exit code controlled by the test.
    writeText('scripts/check-requirements.mjs', `process.exit(${options.reqGate});\n`);
  }
  // Dispatch 65-E (C1/C2): stub docs/version-drift and error-log hygiene gates.
  if (options.docsGate !== undefined) {
    writeText('scripts/check-docs.mjs', `process.exit(${options.docsGate});\n`);
  }
  if (options.logGate !== undefined) {
    writeText('scripts/check-log-sanitize.mjs', `process.exit(${options.logGate});\n`);
  }
  // R232 D-C10: runtime-contract static gate is part of the mandatory pre-release chain. The
  // stub records 'R' when invoked so positive/negative cases prove it ran exactly once.
  if (options.runtimeContractsGate !== undefined) {
    writeText('scripts/check-paseo-runtime-contracts.mjs', [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync('.git/gate-runs', 'R');",
      `process.exit(${options.runtimeContractsGate});`,
      '',
    ].join('\n'));
  }
  // G1-11: stub host-compile gate. Records 'H' when invoked WITH --managed-install ('h' otherwise)
  // and exits with the test-controlled code ONLY for the managed-install invocation, so the negative
  // case proves release.mjs both passes the flag and blocks on its failure.
  if (options.hostCompileGate !== undefined) {
    writeText('scripts/check-host-compile.mjs', [
      "import { appendFileSync } from 'node:fs';",
      "const managed = process.argv.includes('--managed-install');",
      "appendFileSync('.git/gate-runs', managed ? 'H' : 'h');",
      `process.exit(managed ? ${options.hostCompileGate} : 0);`,
      '',
    ].join('\n'));
  }
  // Single version-history source: root CHANGELOG.md when present, else OVERVIEW.md Version notes.
  if (options.changelog !== undefined) {
    writeText('CHANGELOG.md', options.changelog);
  }
  if (!options.noHistory) {
    writeText('OVERVIEW.md', options.history ?? '# Test plugin\n\nPresent-tense overview.\n\n## Version notes\n\n### Unreleased\n\n- dev changes\n\n### v0.2.3 (2026-01-01) — baseline\n');
  }
  if (options.extraFiles) {
    for (const [file, value] of Object.entries(options.extraFiles)) writeText(file, value);
  }
  git('add', '.');
  git('commit', '-qm', 'Initial fixture');
  const before = git('rev-parse', 'HEAD');
  if (options.mainBranch) {
    git('branch', 'main');
  }
  const run = (argument, extraArgs = [], envOverrides = null) => spawnSync(
    process.execPath,
    [script, ...extraArgs, argument],
    { cwd, env: buildChildEnv(env, envOverrides), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const unchanged = (tags = '') => {
    assert.equal(git('rev-parse', 'HEAD'), before);
    assert.equal(git('tag', '--list'), tags);
    assert.equal(git('status', '--porcelain'), '');
    if (options.mainBranch) {
      assert.equal(git('rev-parse', 'refs/heads/main'), before, 'main must not move on a refused release');
    }
  };
  return { cwd, git, read, readText, writeText, run, unchanged, before };
}

test('releases metadata and an annotated tag, atomically advances dev AND main, and repeating an explicit version is a no-op', (t) => {
  const { git, read, run, before } = fixture(t, { mainBranch: true });
  const first = run('v0.2.4');
  assert.equal(first.status, 0, first.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.notEqual(commit, before);
  assert.equal(git('rev-parse', 'refs/heads/main'), commit, 'main fast-forwards to the release commit in the same transaction');
  assert.equal(git('cat-file', '-t', 'v0.2.4'), 'tag');
  assert.equal(git('rev-parse', 'v0.2.4^{}'), commit);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(read('package.json').version, '0.2.4');
  const lock = read('package-lock.json');
  assert.equal(lock.version, '0.2.4');
  assert.equal(lock.packages[''].version, '0.2.4');
  assert.equal(lock.packages['node_modules/example'].version, '8.0.0');
  const manifest = read('paseo-plugin.json');
  assert.equal(manifest.description, 'v0.2.4 · Root description');
  assert.deepEqual(manifest.translations, {
    'zh-CN': { name: '示例', description: 'v0.2.4 · 中文描述' },
    fr: { name: 'Exemple' },
  });
  const tag = git('rev-parse', 'v0.2.4');
  const again = run('0.2.4');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('rev-parse', 'refs/heads/main'), commit);
  assert.equal(git('rev-parse', 'v0.2.4'), tag);
});

test('creates main at the release commit when main does not exist yet', (t) => {
  const { git, run } = fixture(t);
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/heads/main'), '');
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'refs/heads/main'), commit, 'main is created inside the same atomic transaction');
  assert.equal(git('rev-parse', 'refs/heads/dev'), commit);
  assert.equal(git('cat-file', '-t', 'v0.2.4'), 'tag');
});

test('relative versions reset the appropriate components', (t) => {
  const { read, run, git, readText, writeText } = fixture(t, { mainBranch: true });
  // Each release is preceded by dev changes documented under Unreleased (consumed by the promotion).
  const ensureUnreleased = () => {
    const ov = readText('OVERVIEW.md');
    if (/^### Unreleased/m.test(ov)) return;
    writeText('OVERVIEW.md', ov.replace('## Version notes\n', '## Version notes\n\n### Unreleased\n\n- dev changes\n'));
    git('add', 'OVERVIEW.md');
    git('commit', '-qm', 'dev changes');
  };
  for (const [bump, expected] of [['patch', '0.2.4'], ['minor', '0.3.0'], ['major', '1.0.0']]) {
    ensureUnreleased();
    const result = run(bump);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('package.json').version, expected);
    assert.equal(git('rev-parse', 'refs/heads/main'), git('rev-parse', 'HEAD'), 'main follows every release');
  }
});

test('adds a missing version without creating a lockfile', (t) => {
  const { git, read, run } = fixture(t, { noVersion: true, noLock: true });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.0.1');
  assert.doesNotMatch(git('ls-tree', '--name-only', 'HEAD'), /package-lock/);
});

test('rejects an invalid version and an unrelated pre-existing tag before making changes', (t) => {
  const { git, run, unchanged } = fixture(t);
  assert.match(run('00.2.4').stderr, /version/i);
  unchanged();
  git('tag', 'v0.2.4');
  assert.match(run('0.2.4').stderr, /tag.*exists/i);
  unchanged('v0.2.4');
});

test('refuses a wrong branch, dirty tree, or missing description', (t) => {
  const { cwd, git, run, unchanged } = fixture(t, { description: '' });
  git('switch', '-qc', 'other');
  assert.match(run('patch').stderr, /\bdev\b/);
  unchanged();
  git('switch', '-q', 'dev');
  const userFile = join(cwd, 'user-notes.txt');
  writeFileSync(userFile, 'keep me');
  assert.match(run('patch').stderr, /clean/i);
  assert.equal(readFileSync(userFile, 'utf8'), 'keep me');
  git('add', 'user-notes.txt');
  git('commit', '-qm', 'User notes');
  const head = git('rev-parse', 'HEAD');
  assert.match(run('patch').stderr, /description/i);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('tag', '--list'), '');
  assert.equal(git('status', '--porcelain'), '');
});

test('refuses to release when main has diverged from dev and moves no ref at all', (t) => {
  const { cwd, git, read, run, before } = fixture(t, { mainBranch: true });
  git('switch', '-q', 'main');
  writeFileSync(join(cwd, 'main-only.txt'), 'divergence');
  git('add', 'main-only.txt');
  git('commit', '-qm', 'Main-only commit');
  const divergedMain = git('rev-parse', 'refs/heads/main');
  git('switch', '-q', 'dev');
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main.*diverged/i);
  assert.equal(git('rev-parse', 'HEAD'), before, 'dev did not move');
  assert.equal(git('rev-parse', 'refs/heads/main'), divergedMain, 'main did not move');
  assert.equal(git('tag', '--list'), '', 'no tag was created');
  assert.equal(git('status', '--porcelain'), '', 'no half-applied worktree changes');
  assert.equal(read('package.json').version, '0.2.3');
  assert.equal(read('package-lock.json').packages[''].version, '0.2.3');
});

test('rolls back metadata and leaves dev, main and tag unchanged if Git rejects publishing refs', (t) => {
  const { cwd, read, run, unchanged } = fixture(t, { mainBranch: true });
  const hookDir = join(cwd, '.git', 'hooks');
  mkdirSync(hookDir, { recursive: true });
  const hook = join(hookDir, 'reference-transaction');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" != prepared ]\n');
  chmodSync(hook, 0o755);
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /reference-transaction hook|ref updates aborted by hook/i);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
  assert.equal(read('package-lock.json').packages[''].version, '0.2.3');
});

test('blocks release when test script fails and leaves worktree, HEAD and tags untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    scripts: { test: 'node -e "process.exit(1)"' },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('blocks release when build:check fails and leaves worktree, HEAD and tags untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /build:check failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('completes release when typecheck, build:check and test scripts pass', (t) => {
  const { read, run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('completes release when typecheck and test scripts pass', (t) => {
  const { read, run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('re-releasing an already released version skips workspace checks', (t) => {
  // Each gate script passes on its first invocation and fails afterwards. The first release runs
  // both once; the repeat of the explicit same version must return before running any gate.
  const once = (marker) =>
    `node -e "const fs=require('fs');const p='.git/${marker}-runs';const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;fs.writeFileSync(p,String(n+1));process.exit(n===0?0:1)"`;
  const { cwd, run, git } = fixture(t, {
    scripts: {
      typecheck: once('tc'),
      test: once('t'),
    },
  });
  const first = run('patch');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(cwd, '.git', 'tc-runs'), 'utf8'), '1');
  assert.equal(readFileSync(join(cwd, '.git', 't-runs'), 'utf8'), '1');
  const commit = git('rev-parse', 'HEAD');
  const tag = git('rev-parse', 'v0.2.4');

  const second = run('0.2.4');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('rev-parse', 'v0.2.4'), tag);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(readFileSync(join(cwd, '.git', 'tc-runs'), 'utf8'), '1', 'typecheck must not rerun for an already released version');
  assert.equal(readFileSync(join(cwd, '.git', 't-runs'), 'utf8'), '1', 'test must not rerun for an already released version');
});

test('M01: refuses --skip-checks outright even when every gate would pass, moving no ref', (t) => {
  const { run, git, read, unchanged } = fixture(t, {
    mainBranch: true,
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch', ['--skip-checks']);
  assert.notEqual(result.status, 0, 'release must refuse --skip-checks');
  assert.match(result.stderr, /--skip-checks is forbidden/);
  assert.equal(result.stderr.includes('WARNING: --skip-checks BYPASSES'), false, 'the bypass warning must be retired');
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('M01: refuses --skip-checks before creating a release with failing gates', (t) => {
  const { run } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(1)"',
      'build:check': 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(1)"',
    },
  });
  const result = run('patch', ['--skip-checks']);
  assert.notEqual(result.status, 0, 'failing gates plus --skip-checks must still be refused');
  assert.match(result.stderr, /--skip-checks is forbidden/);
  assert.doesNotMatch(result.stderr, /WARNING: --skip-checks BYPASSES|\[skip-checks\] WILL BE RECORDED/);
});

test('a normal release carries no [skip-checks] marker and runs the gates', (t) => {
  const { run, git } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.includes('[skip-checks]'), false);
  assert.equal(result.stderr.includes('WARNING: --skip-checks'), false);
  const commitMsg = git('log', '-1', '--format=%B');
  assert.equal(commitMsg.includes('[skip-checks]'), false);
  const tagMsg = git('tag', '-l', '--format=%(contents)', 'v0.2.4');
  assert.equal(tagMsg.includes('[skip-checks]'), false);
});

test('npm run scripts do not emit DEP0190 warnings', (t) => {
  const { run } = fixture(t, {
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.includes('DEP0190'), false, 'release should not produce DEP0190 warnings');
});

test('releases update shared/version.ts and repeating the same version skips with matching check', (t) => {
  const { git, readText, run } = fixture(t, {
    versionTs: 'export const PLUGIN_VERSION = "0.2.3";\n',
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const first = run('patch');
  assert.equal(first.status, 0, first.stderr);
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(readText('shared/version.ts'), 'export const PLUGIN_VERSION = "0.2.4";\n');

  const again = run('0.2.4');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already released/);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(readText('shared/version.ts'), 'export const PLUGIN_VERSION = "0.2.4";\n');
});

test('rejects malformed shared/version.ts and leaves worktree, HEAD and tags untouched', (t) => {
  const { run, unchanged } = fixture(t, {
    versionTs: 'export const PLUGIN_VERSION = `0.2.3`;',
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PLUGIN_VERSION/);
  unchanged();
});

// --- Standalone UI gates (G2) ------------------------------------------------
// Each gate appends one byte to .git/gate-runs (inside .git, so the worktree
// stays clean), proving exactly which gates ran and how often.
const markU = 'node -e "require(\'fs\').appendFileSync(\'.git/gate-runs\',\'U\')"';
const markV = 'node -e "require(\'fs\').appendFileSync(\'.git/gate-runs\',\'V\')"';
const markT = 'node -e "require(\'fs\').appendFileSync(\'.git/gate-runs\',\'T\')"';

test('runs standalone test:ui-structure and verify:ui when the test script does not include them', (t) => {
  const { cwd, run } = fixture(t, {
    scripts: {
      test: 'node -e "process.exit(0)"',
      'test:ui-structure': markU,
      'verify:ui': markV,
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, '.git', 'gate-runs'), 'utf8'), 'UV', 'both standalone UI gates ran exactly once, in order');
});

test('does not rerun UI gates that the test script already invokes', (t) => {
  const { cwd, run } = fixture(t, {
    scripts: {
      test: markT + ' && npm run test:ui-structure && npm run verify:ui',
      'test:ui-structure': markU,
      'verify:ui': markV,
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, '.git', 'gate-runs'), 'utf8'), 'TUV', 'each gate ran exactly once via the test chain');
});

test('blocks release when a standalone verify:ui gate fails and leaves refs untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    scripts: {
      test: 'node -e "process.exit(0)"',
      'verify:ui': 'node -e "process.exit(1)"',
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /verify:ui failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

// --- Requirements gate (dispatch 53 / R20) ----------------------------------

test('blocks release when the check-requirements gate fails and leaves dev/main/tag untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    mainBranch: true,
    reqGate: 1,
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /check-requirements\.mjs failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('completes release when the check-requirements gate passes', (t) => {
  const { read, run, git } = fixture(t, {
    reqGate: 0,
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('M01: --skip-checks never bypasses a failing check-requirements gate', (t) => {
  const { run, read, unchanged } = fixture(t, {
    reqGate: 1,
    scripts: {
      typecheck: 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(1)"',
    },
  });
  const result = run('patch', ['--skip-checks']);
  assert.notEqual(result.status, 0, '--skip-checks must never bypass a failing check-requirements gate');
  assert.match(result.stderr, /--skip-checks is forbidden/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

// --- Dispatch 65-E (C1): Unreleased auto-promotion + single version-history source --------------

test('promotes Unreleased to the released version with today’s date, preserves heading level, keeps worktree clean', (t) => {
  const { git, run, readText } = fixture(t, { mainBranch: true });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  const date = localDateStamp();
  const ov = readText('OVERVIEW.md');
  assert.ok(ov.includes(`### v0.2.4（${date}）`), 'Unreleased promoted to ### v0.2.4 with today’s date');
  assert.ok(!/^### Unreleased/m.test(ov), 'no Unreleased heading remains after release');
  assert.equal(git('status', '--porcelain'), '', 'worktree clean after release');
  assert.ok(git('show', 'HEAD:OVERVIEW.md').includes(`### v0.2.4（${date}）`), 'promotion is in the release commit');
});

test('refuses release when neither Unreleased nor the target version entry exists, moving no ref', (t) => {
  const { run, unchanged } = fixture(t, {
    mainBranch: true,
    history: '# T\n\nPresent-tense.\n\n## Version notes\n\n### v0.2.3 (2026-01-01) — baseline\n',
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /neither an Unreleased section nor a v0\.2\.4/);
  unchanged();
});

test('passes without rewriting when the target version entry is already hand-written', (t) => {
  const { run, git, readText } = fixture(t, {
    history: '# T\n\nPresent-tense.\n\n## Version notes\n\n### v0.2.4 (2026-01-01) — pre-written\n\n### v0.2.3 (2026-01-01) — baseline\n',
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  const ov = readText('OVERVIEW.md');
  assert.ok(ov.includes('### v0.2.4 (2026-01-01) — pre-written'), 'pre-written target entry preserved verbatim');
  assert.ok(!/Unreleased/.test(ov), 'no Unreleased was introduced');
  assert.equal(git('status', '--porcelain'), '');
});

test('promotes Unreleased in root CHANGELOG.md when it is the single version-history source', (t) => {
  const { git, run, readText } = fixture(t, {
    mainBranch: true,
    changelog: '# Changelog\n\n## Unreleased\n\n- dev changes\n\n## v0.2.3\n\n- baseline\n',
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  const date = localDateStamp();
  const cl = readText('CHANGELOG.md');
  assert.ok(cl.includes(`## v0.2.4（${date}）`), 'CHANGELOG Unreleased promoted preserving ## level');
  assert.ok(!/^## Unreleased/m.test(cl), 'no Unreleased remains in CHANGELOG');
  assert.equal(git('status', '--porcelain'), '');
});

// --- Dispatch 65-E (C1/C2): docs + log-sanitize gates wired into release ------------------------

test('blocks release when the check-docs gate fails and leaves dev/main/tag untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    mainBranch: true,
    docsGate: 1,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /check-docs\.mjs failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('blocks release when the check-log-sanitize gate fails and leaves dev/main/tag untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    mainBranch: true,
    logGate: 1,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /check-log-sanitize\.mjs failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('completes release when check-docs and check-log-sanitize gates pass', (t) => {
  const { read, run, git } = fixture(t, {
    docsGate: 0,
    logGate: 0,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

// --- R232 D-C10: Paseo runtime-contract static gate wired into the mandatory release chain ----

test('blocks release when check-paseo-runtime-contracts fails and leaves dev/main/tag untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    mainBranch: true,
    runtimeContractsGate: 1,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /check-paseo-runtime-contracts\.mjs failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('completes release when check-paseo-runtime-contracts passes, running it exactly once', (t) => {
  const { cwd, read, run, git } = fixture(t, {
    runtimeContractsGate: 0,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(readFileSync(join(cwd, '.git', 'gate-runs'), 'utf8'), 'R', 'runtime-contract gate ran exactly once');
});

// --- G1-11: check-host-compile --managed-install gate wired into release ----------------------

test('blocks release when check-host-compile --managed-install fails and leaves dev/main/tag untouched', (t) => {
  const { read, run, unchanged } = fixture(t, {
    mainBranch: true,
    hostCompileGate: 1,
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /check-host-compile\.mjs --managed-install failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('completes release when check-host-compile --managed-install passes, running it exactly once WITH the flag', (t) => {
  const { cwd, read, run, git } = fixture(t, {
    hostCompileGate: 0,
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      'build:check': 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(readFileSync(join(cwd, '.git', 'gate-runs'), 'utf8'), 'H', 'host-compile ran exactly once WITH --managed-install');
});

test('M01: --skip-checks never bypasses a failing check-host-compile --managed-install gate', (t) => {
  const { run, read, unchanged } = fixture(t, {
    hostCompileGate: 1,
    scripts: {
      typecheck: 'node -e "process.exit(1)"',
      test: 'node -e "process.exit(1)"',
    },
  });
  const result = run('patch', ['--skip-checks']);
  assert.notEqual(result.status, 0, '--skip-checks must never bypass a failing check-host-compile gate');
  assert.match(result.stderr, /--skip-checks is forbidden/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

// --- R141 / AE-242A4-02: release gates must inspect the REAL pending target tree ------------------

const targetConsistencySource = (marker) => [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "const pkg = JSON.parse(readFileSync('package.json', 'utf8'));",
  "const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));",
  "const manifest = JSON.parse(readFileSync('paseo-plugin.json', 'utf8'));",
  "const versionTs = readFileSync('shared/version.ts', 'utf8');",
  "const changelog = readFileSync('CHANGELOG.md', 'utf8');",
  `const marker = ${JSON.stringify(marker)};`,
  "const seen = [",
  "  pkg.version,",
  "  lock.version,",
  "  lock.packages[''].version,",
  "  manifest.description,",
  "  manifest.translations['zh-CN'].description,",
  "  versionTs.includes('PLUGIN_VERSION = \"0.2.4\"') ? 'vts-ok' : 'vts-old',",
  "  changelog.startsWith('# Changelog') && /^## v0\\.2\\.4（/m.test(changelog) && !/^## Unreleased/m.test(changelog) ? 'history-ok' : 'history-old',",
  "].join('|');",
  "appendFileSync(marker, seen + '\\n');",
  "const expected = '0.2.4|0.2.4|0.2.4|v0.2.4 · Root description|v0.2.4 · 中文描述|vts-ok|history-ok';",
  "if (seen !== expected) { console.error('target-tree version mismatch: ' + seen); process.exit(1); }",
  '',
].join('\n');
const TARGET_SEEN = '0.2.4|0.2.4|0.2.4|v0.2.4 · Root description|v0.2.4 · 中文描述|vts-ok|history-ok\n';
const versionSensitiveGateSource = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "const pkg = JSON.parse(readFileSync('package.json', 'utf8'));",
  "const req = readFileSync('REQUIREMENTS.md', 'utf8');",
  "appendFileSync('.git/version-gate-observed', pkg.version + '\\n');",
  "if (!req.includes('current=' + pkg.version)) { console.error('version drift: requirements current != package ' + pkg.version); process.exit(1); }",
  '',
].join('\n');
const versionSensitiveTestSource = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "const pkg = JSON.parse(readFileSync('package.json', 'utf8'));",
  "const req = readFileSync('REQUIREMENTS.md', 'utf8');",
  "appendFileSync('.git/version-test-observed', pkg.version + '\\n');",
  "if (!req.includes('current=' + pkg.version)) { console.error('version drift: requirements current != package ' + pkg.version); process.exit(1); }",
  '',
].join('\n');

test('R141/AE-242A4-02: blocks release when a synced gate is green on the old base tree but fails on the pending target tree', (t) => {
  const { cwd, read, run, unchanged } = fixture(t, {
    mainBranch: true,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
    extraFiles: {
      'REQUIREMENTS.md': '# Requirements\n\n- version: current=0.2.3\n',
      'scripts/check-docs.mjs': versionSensitiveGateSource,
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0, `release must fail on target-tree version drift: ${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /check-docs\.mjs failed/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3', 'original worktree metadata must stay untouched');
  assert.equal(read('package-lock.json').packages[''].version, '0.2.3');
  assert.equal(readFileSync(join(cwd, '.git', 'version-gate-observed'), 'utf8'), '0.2.4\n', 'gate must observe the pending target version, not the base version');
  assert.deepEqual(readdirSync(join(cwd, '.git')).filter((name) => name.startsWith('paseo-release-target-')), [], 'temporary target tree must be cleaned up after refusal');
});

test('R141/AE-242A4-02: blocks release when npm test is green on the old base tree but fails on the pending target tree', (t) => {
  const { cwd, read, run, unchanged } = fixture(t, {
    mainBranch: true,
    scripts: { test: 'node scripts/version-sync.test.mjs' },
    extraFiles: {
      'REQUIREMENTS.md': '# Requirements\n\n- version: current=0.2.3\n',
      'scripts/version-sync.test.mjs': versionSensitiveTestSource,
    },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0, `release must fail on target-tree version-sensitive test: ${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /test failed with status 1/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
  assert.equal(readFileSync(join(cwd, '.git', 'version-test-observed'), 'utf8'), '0.2.4\n', 'npm test must observe the pending target version');
  assert.deepEqual(readdirSync(join(cwd, '.git')).filter((name) => name.startsWith('paseo-release-target-')), [], 'temporary target tree must be cleaned up after refusal');
});

test('R141/AE-242A4-02: runs every mandatory check against the fully materialized pending target tree and then commits it', (t) => {
  const { cwd, git, read, run } = fixture(t, {
    mainBranch: true,
    versionTs: 'export const PLUGIN_VERSION = "0.2.3";\n',
    changelog: '# Changelog\n\n## Unreleased\n\n- dev changes\n\n## v0.2.3\n\n- baseline\n',
    scripts: {
      typecheck: 'node scripts/target-typecheck.mjs',
      'build:check': 'node scripts/target-build-check.mjs',
      test: 'node scripts/target-consistency.test.mjs',
    },
    extraFiles: {
      'scripts/check-docs.mjs': targetConsistencySource('.git/target-gate-observed'),
      'scripts/target-typecheck.mjs': targetConsistencySource('.git/target-typecheck-observed'),
      'scripts/target-build-check.mjs': targetConsistencySource('.git/target-buildcheck-observed'),
      'scripts/target-consistency.test.mjs': targetConsistencySource('.git/target-test-observed'),
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(git('status', '--porcelain'), '');
  for (const marker of ['target-gate-observed', 'target-typecheck-observed', 'target-buildcheck-observed', 'target-test-observed']) {
    assert.equal(readFileSync(join(cwd, '.git', marker), 'utf8'), TARGET_SEEN, `${marker}: check must have read the pending target metadata`);
  }
  assert.deepEqual(readdirSync(join(cwd, '.git')).filter((name) => name.startsWith('paseo-release-target-')), [], 'temporary target tree must be cleaned up after success');
  assert.deepEqual(readdirSync(cwd).filter((name) => name.startsWith('paseo-release-')), [], 'no temporary release artifacts may leak into the worktree');
});

test('R141/AE-242A4-02: refuses release when a gate mutates the checked target tree after passing', (t) => {
  const mutate = 'node -e "require(\'fs\').appendFileSync(\'package.json\',\' \')"';
  const { cwd, read, run, unchanged } = fixture(t, {
    mainBranch: true,
    scripts: { typecheck: 'node -e "process.exit(0)"', test: mutate },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0, `release must refuse bytes changed after checks: ${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /modified the materialized target tree/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3', 'original worktree package.json must remain untouched');
  assert.deepEqual(readdirSync(join(cwd, '.git')).filter((name) => name.startsWith('paseo-release-target-')), [], 'temporary target tree must be cleaned up after mutation refusal');
});

// --- Child output buffer overflow (ENOBUFS) & child error/signal diagnostics --------------------

const largeOutputScript = (marker) => [
  "const line = 'x'.repeat(1023) + '\\n';",
  'for (let i = 0; i < 1536; i += 1) process.stdout.write(line);',
  `process.stdout.write(${JSON.stringify(marker + '\n')});`,
  '',
].join('\n');

test('ENOBUFS fix: completes release when npm test emits >1 MiB stdout and exits 0', (t) => {
  const { git, read, run } = fixture(t, {
    mainBranch: true,
    scripts: { test: 'node scripts/big-test-output.mjs' },
    extraFiles: {
      'scripts/big-test-output.mjs': largeOutputScript('BIG_NPM_TEST_COMPLETE'),
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, `release must not fail with ENOBUFS on >1 MiB npm test output:\n${result.stderr}`);
  assert.ok(result.stdout.includes('BIG_NPM_TEST_COMPLETE'), 'full >1 MiB npm test stdout must stream through');
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
  assert.equal(git('status', '--porcelain'), '');
});

test('ENOBUFS fix: completes release when a synced node gate emits >1 MiB stdout and exits 0', (t) => {
  const { git, read, run } = fixture(t, {
    mainBranch: true,
    scripts: { test: 'node -e "process.exit(0)"' },
    extraFiles: {
      'scripts/check-docs.mjs': largeOutputScript('BIG_GATE_OUTPUT_COMPLETE'),
    },
  });
  const result = run('patch');
  assert.equal(result.status, 0, `release must not fail with ENOBUFS on >1 MiB gate output:\n${result.stderr}`);
  assert.ok(result.stdout.includes('BIG_GATE_OUTPUT_COMPLETE'), 'full >1 MiB gate stdout must stream through');
  assert.equal(read('package.json').version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('ENOBUFS fix: git() handles >1 MiB tracked package-lock.json without maxBuffer overflow', (t) => {
  const packages = { '': { name: 'test-plugin', version: '0.2.3' } };
  const padding = 'p'.repeat(400);
  for (let i = 0; i < 3000; i += 1) {
    packages[`node_modules/pkg-${String(i).padStart(4, '0')}`] = { version: '1.0.0', integrity: padding };
  }
  const { git, read, run } = fixture(t, {
    mainBranch: true,
    lockfile: { name: 'test-plugin', version: '0.2.3', lockfileVersion: 3, packages },
  });
  const result = run('patch');
  assert.equal(result.status, 0, `git() must read >1 MiB package-lock.json without ENOBUFS:\n${result.stderr}`);
  const lock = read('package-lock.json');
  assert.equal(lock.version, '0.2.4');
  assert.equal(lock.packages[''].version, '0.2.4');
  assert.equal(git('tag', '--list'), 'v0.2.4');
});

test('blocks release on non-zero child exit code with readable status and preserves child stderr', (t) => {
  const { read, run, unchanged } = fixture(t, {
    mainBranch: true,
    scripts: { test: 'node -e "console.error(\'intentional-test-failure\'); process.exit(2)"' },
  });
  const result = run('patch');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /test failed with status 2/);
  assert.match(result.stderr, /intentional-test-failure/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('blocks release on child spawn failure (ENOENT) and reports the error code instead of status null', (t) => {
  const { cwd, read, run, unchanged } = fixture(t, {
    mainBranch: true,
    scripts: { test: 'node -e "process.exit(0)"' },
  });
  let envOverrides;
  if (process.platform === 'win32') {
    envOverrides = {
      npm_execpath: undefined,
      ComSpec: join(cwd, 'definitely-missing-shell-for-selftest.exe'),
    };
  } else {
    const whichGit = spawnSync('which', ['git'], { encoding: 'utf8' });
    assert.equal(whichGit.status, 0, 'which git must succeed on POSIX');
    const gitBin = whichGit.stdout.trim();
    const binOnly = mkdtempSync(join(realpathSync(tmpdir()), 'paseo-release-git-only-'));
    t.after(() => rmSync(binOnly, { recursive: true, force: true }));
    symlinkSync(gitBin, join(binOnly, 'git'));
    envOverrides = { npm_execpath: undefined, PATH: binOnly };
  }
  const result = run('patch', [], envOverrides);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /test failed to run \(ENOENT\)/, `expected ENOENT diagnostic, got:\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /failed with status null/);
  unchanged();
  assert.equal(read('package.json').version, '0.2.3');
});

test('blocks release when a child process is killed and formatChildFailure distinguishes signal, spawn error and exit code', async (t) => {
  if (process.platform !== 'win32') {
    const { read, run, unchanged } = fixture(t, {
      mainBranch: true,
      scripts: { test: 'node -e "process.kill(process.pid, \'SIGTERM\')"' },
    });
    const result = run('patch');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /test failed: terminated by signal SIGTERM/);
    unchanged();
    assert.equal(read('package.json').version, '0.2.3');
  } else {
    // On Windows, TerminateProcess maps SIGTERM to exit code 1 (no POSIX signal field);
    // verify release still blocks cleanly and verify signal/error formatting via formatChildFailure.
    const { read, run, unchanged } = fixture(t, {
      mainBranch: true,
      scripts: { test: 'node -e "process.kill(process.pid, \'SIGTERM\')"' },
    });
    const result = run('patch');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /test failed/);
    unchanged();
    assert.equal(read('package.json').version, '0.2.3');
  }
  const src = readFileSync(script, 'utf8');
  assert.match(src, /export function formatChildFailure\b/, 'release.mjs must export formatChildFailure');
  const { formatChildFailure } = await import(pathToFileURL(script).href);
  assert.equal(
    formatChildFailure('test', { status: 2, signal: null, error: undefined }),
    'test failed with status 2',
  );
  assert.equal(
    formatChildFailure('test', { status: null, signal: 'SIGTERM', error: undefined }),
    'test failed: terminated by signal SIGTERM',
  );
  assert.equal(
    formatChildFailure('check-docs.mjs', { status: null, signal: 'SIGKILL', error: undefined }),
    'check-docs.mjs failed: terminated by signal SIGKILL',
  );
  assert.equal(
    formatChildFailure('test', { status: null, signal: null, error: Object.assign(new Error('spawnSync npm ENOENT'), { code: 'ENOENT' }) }),
    'test failed to run (ENOENT): spawnSync npm ENOENT',
  );
  assert.equal(
    formatChildFailure('test', { status: null, signal: null, error: Object.assign(new Error('spawnSync npm ENOBUFS'), { code: 'ENOBUFS' }) }),
    'test failed to run (ENOBUFS): spawnSync npm ENOBUFS',
  );
  assert.equal(
    formatChildFailure('test', { status: null, signal: null, error: undefined }),
    'test failed with unknown exit status (null)',
  );
});
