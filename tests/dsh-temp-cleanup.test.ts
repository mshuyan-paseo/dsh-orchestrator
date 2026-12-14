import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cleanupOrphanDshAclSkillDirs,
  createDshAclSkillCleanupScheduler,
  isVerifiedDshAclSkillDir,
  parseLiveDshProbeOutput,
  probeLiveDshWindows,
  type LiveDshProbeResult,
} from "../server/dsh-temp-cleanup.ts";

const DIAGNOSE_SCRIPT = "diagnose-windows-sandbox-acl.ps1";

async function makeSkillContent(dir: string): Promise<void> {
  await mkdir(join(dir, "scripts"), { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "# skill\n", "utf8");
  await writeFile(join(dir, "scripts", DIAGNOSE_SCRIPT), "# script\n", "utf8");
}

async function makeSkillDir(tempDir: string, suffix: string): Promise<string> {
  const dir = join(tempDir, `dsh-acl-skill-${suffix}`);
  await makeSkillContent(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("removes a verified orphan older than the safety window when no live DSH process exists", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const dir = await makeSkillDir(tempDir, "aaa001");
    const baseNow = Date.now();
    let probeCalls = 0;
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => baseNow + 100_000,
      safetyWindowMs: 5_000,
      probeLiveDsh: async () => {
        probeCalls += 1;
        return { ok: true, earliestStartMs: null };
      },
    });
    assert.equal(probeCalls, 1);
    assert.deepEqual(result, { removed: 1, skipped: 0, probeOk: true });
    await assert.rejects(() => lstat(dir));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("protects a directory created within the safety window", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const dir = await makeSkillDir(tempDir, "aaa002");
    const baseNow = Date.now();
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => baseNow,
      safetyWindowMs: 5_000,
      probeLiveDsh: async () => ({ ok: true, earliestStartMs: null }),
    });
    assert.deepEqual(result, { removed: 0, skipped: 1, probeOk: true });
    await lstat(dir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("with a live DSH process, deletes only residue older than earliestStart minus grace", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const oldDir = await makeSkillDir(tempDir, "aaa003");
    const oldStat = await lstat(oldDir);
    const t0 = Math.max(oldStat.mtimeMs, oldStat.birthtimeMs);
    const newDir = await makeSkillDir(tempDir, "aaa004");
    // Give newDir a deterministically newer effective timestamp than oldDir.
    await utimes(newDir, new Date(t0 + 1_000), new Date(t0 + 1_000));

    const grace = 60_000;
    const safetyWindow = 5_000;
    const cutoffTarget = t0 + 500; // strictly between oldDir (t0) and newDir (t0 + 1000)
    const earliestStartMs = cutoffTarget + grace;
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => cutoffTarget + safetyWindow + 1_000,
      safetyWindowMs: safetyWindow,
      liveProcessGraceMs: grace,
      probeLiveDsh: async () => ({ ok: true, earliestStartMs }),
    });
    assert.deepEqual(result, { removed: 1, skipped: 1, probeOk: true });
    await assert.rejects(() => lstat(oldDir));
    await lstat(newDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fails closed and deletes nothing when the live-process probe fails", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const dir = await makeSkillDir(tempDir, "aaa005");
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => Date.now() + 1_000_000,
      safetyWindowMs: 5_000,
      probeLiveDsh: async () => ({ ok: false }),
    });
    assert.deepEqual(result, { removed: 0, skipped: 1, probeOk: false });
    await lstat(dir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("ignores directories whose names do not match the strict pattern and never probes", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const badNames = [
      "dsh-acl-skill-abc",
      "dsh-acl-skill-abcdefg",
      "dsh-acl-skill-ab!def",
      "dsh-acl-skill-",
      "other-dir",
    ];
    for (const name of badNames) await mkdir(join(tempDir, name), { recursive: true });
    let probeCalls = 0;
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => Date.now() + 1_000_000,
      probeLiveDsh: async () => {
        probeCalls += 1;
        return { ok: true, earliestStartMs: null };
      },
    });
    assert.equal(probeCalls, 0);
    assert.deepEqual(result, { removed: 0, skipped: 0, probeOk: true });
    for (const name of badNames) await lstat(join(tempDir, name));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("skips valid-named dirs with unexpected entries, symlinks, or junctions and never traverses them", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const candidates: string[] = [];

    const extraFile = await makeSkillDir(tempDir, "bbb001");
    await writeFile(join(extraFile, "unexpected.txt"), "x", "utf8");
    candidates.push(extraFile);

    const extraSubdir = await makeSkillDir(tempDir, "bbb002");
    await mkdir(join(extraSubdir, "extra-sub"));
    candidates.push(extraSubdir);

    const extraScript = await makeSkillDir(tempDir, "bbb003");
    await writeFile(join(extraScript, "scripts", "other.ps1"), "x", "utf8");
    candidates.push(extraScript);

    // Top-level junction pointing at valid skill content under a non-candidate name.
    const realTarget = join(tempDir, "real-target");
    await makeSkillContent(realTarget);
    const topJunction = join(tempDir, "dsh-acl-skill-bbb004");
    await symlink(realTarget, topJunction, "junction");
    candidates.push(topJunction);

    // Internal junction: `scripts` is a junction to a real scripts dir elsewhere.
    const realScripts = join(tempDir, "real-scripts");
    await mkdir(realScripts, { recursive: true });
    await writeFile(join(realScripts, DIAGNOSE_SCRIPT), "x", "utf8");
    const innerJunction = join(tempDir, "dsh-acl-skill-bbb005");
    await mkdir(innerJunction, { recursive: true });
    await writeFile(join(innerJunction, "SKILL.md"), "x", "utf8");
    await symlink(realScripts, join(innerJunction, "scripts"), "junction");
    candidates.push(innerJunction);

    // Optional internal file symlink (may require privilege on Windows; junctions above already cover links).
    let fileLink: string | null = null;
    try {
      const realSkillFile = join(tempDir, "real-skill.md");
      await writeFile(realSkillFile, "x", "utf8");
      fileLink = join(tempDir, "dsh-acl-skill-bbb006");
      await mkdir(join(fileLink, "scripts"), { recursive: true });
      await writeFile(join(fileLink, "scripts", DIAGNOSE_SCRIPT), "x", "utf8");
      await symlink(realSkillFile, join(fileLink, "SKILL.md"), "file");
      candidates.push(fileLink);
    } catch {
      // File symlinks need SeCreateSymbolicLinkPrivilege; drop the partial dir so it
      // does not linger as a valid-named (and deletable) candidate when unavailable.
      if (fileLink) await rm(fileLink, { recursive: true, force: true }).catch(() => undefined);
    }

    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => Date.now() + 1_000_000,
      safetyWindowMs: 5_000,
      probeLiveDsh: async () => ({ ok: true, earliestStartMs: null }),
    });
    assert.equal(result.removed, 0);
    assert.equal(result.skipped, candidates.length);
    assert.equal(result.probeOk, true);
    for (const path of candidates) await lstat(path);
    // Junction targets must remain intact: cleanup must not traverse into them.
    await lstat(join(realTarget, "SKILL.md"));
    await lstat(join(realScripts, DIAGNOSE_SCRIPT));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("does not invoke the probe when there are no candidate directories", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    let probeCalls = 0;
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      probeLiveDsh: async () => {
        probeCalls += 1;
        return { ok: true, earliestStartMs: null };
      },
    });
    assert.equal(probeCalls, 0);
    assert.deepEqual(result, { removed: 0, skipped: 0, probeOk: true });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("is a no-op on non-Windows when no probe is injected", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const dir = await makeSkillDir(tempDir, "ccc001");
    const result = await cleanupOrphanDshAclSkillDirs({ tempDir, platform: "linux" });
    assert.deepEqual(result, { removed: 0, skipped: 0, probeOk: true });
    await lstat(dir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("isVerifiedDshAclSkillDir accepts a plain bundle and rejects a top-level junction", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const good = await makeSkillDir(tempDir, "eee001");
    assert.equal(await isVerifiedDshAclSkillDir(good), true);
    const realTarget = join(tempDir, "real-target-verify");
    await makeSkillContent(realTarget);
    const junction = join(tempDir, "dsh-acl-skill-eee002");
    await symlink(realTarget, junction, "junction");
    assert.equal(await isVerifiedDshAclSkillDir(junction), false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler merges concurrent runNow() calls into a single flight", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-sched-"));
  try {
    await makeSkillDir(tempDir, "ddd001"); // kept (protected) so each pass only probes
    const baseNow = Date.now();
    let probeCalls = 0;
    const resolvers: Array<(result: LiveDshProbeResult) => void> = [];
    const scheduler = createDshAclSkillCleanupScheduler({
      tempDir,
      platform: "win32",
      now: () => baseNow,
      safetyWindowMs: 60_000,
      debounceMs: 50,
      probeLiveDsh: () => {
        probeCalls += 1;
        return new Promise<LiveDshProbeResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    try {
      const p1 = scheduler.runNow();
      const p2 = scheduler.runNow();
      await waitFor(() => probeCalls >= 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(probeCalls, 1);
      assert.equal(resolvers.length, 1);
      resolvers[0]!({ ok: true, earliestStartMs: null });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.deepEqual(r1, { removed: 0, skipped: 1, probeOk: true });
      assert.deepEqual(r2, r1);
      assert.equal(probeCalls, 1);
    } finally {
      scheduler.dispose();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler coalesces rapid schedule() calls into one debounced run", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-sched-"));
  try {
    await makeSkillDir(tempDir, "ddd002");
    const baseNow = Date.now();
    let probeCalls = 0;
    const scheduler = createDshAclSkillCleanupScheduler({
      tempDir,
      platform: "win32",
      now: () => baseNow,
      safetyWindowMs: 60_000,
      debounceMs: 40,
      probeLiveDsh: async () => {
        probeCalls += 1;
        return { ok: true, earliestStartMs: null };
      },
    });
    try {
      scheduler.schedule();
      scheduler.schedule();
      scheduler.schedule();
      assert.equal(probeCalls, 0);
      await waitFor(() => probeCalls >= 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(probeCalls, 1);
    } finally {
      scheduler.dispose();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler queues exactly one follow-up pass when schedule() lands during a run", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-sched-"));
  try {
    await makeSkillDir(tempDir, "ddd003");
    const baseNow = Date.now();
    let probeCalls = 0;
    const resolvers: Array<(result: LiveDshProbeResult) => void> = [];
    const scheduler = createDshAclSkillCleanupScheduler({
      tempDir,
      platform: "win32",
      now: () => baseNow,
      safetyWindowMs: 60_000,
      debounceMs: 1_000,
      probeLiveDsh: () => {
        probeCalls += 1;
        return new Promise<LiveDshProbeResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    try {
      const p1 = scheduler.runNow();
      await waitFor(() => resolvers.length >= 1);
      assert.equal(probeCalls, 1);
      scheduler.schedule(); // during the active run -> one follow-up
      resolvers[0]!({ ok: true, earliestStartMs: null });
      await waitFor(() => resolvers.length >= 2);
      assert.equal(probeCalls, 2);
      resolvers[1]!({ ok: true, earliestStartMs: null });
      const r1 = await p1;
      assert.deepEqual(r1, { removed: 0, skipped: 1, probeOk: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(probeCalls, 2);
    } finally {
      scheduler.dispose();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler dispose() suppresses later schedule() and runNow()", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-sched-"));
  try {
    await makeSkillDir(tempDir, "ddd004");
    let probeCalls = 0;
    const scheduler = createDshAclSkillCleanupScheduler({
      tempDir,
      platform: "win32",
      now: () => Date.now(),
      safetyWindowMs: 60_000,
      debounceMs: 30,
      probeLiveDsh: async () => {
        probeCalls += 1;
        return { ok: true, earliestStartMs: null };
      },
    });
    scheduler.dispose();
    scheduler.schedule();
    const result = await scheduler.runNow();
    assert.deepEqual(result, { removed: 0, skipped: 0, probeOk: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(probeCalls, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler dispose() cancels a pending debounced run", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-sched-"));
  try {
    await makeSkillDir(tempDir, "ddd005");
    let probeCalls = 0;
    const scheduler = createDshAclSkillCleanupScheduler({
      tempDir,
      platform: "win32",
      now: () => Date.now(),
      safetyWindowMs: 60_000,
      debounceMs: 40,
      probeLiveDsh: async () => {
        probeCalls += 1;
        return { ok: true, earliestStartMs: null };
      },
    });
    scheduler.schedule();
    scheduler.dispose();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(probeCalls, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("a 10-day-old long-lived DSH process no longer shields residue older than the 7-day absolute cap", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const baseNow = Date.now();
    const oldDir = await makeSkillDir(tempDir, "fff001");
    const recentDir = await makeSkillDir(tempDir, "fff002");
    // utimes only moves mtime; Windows birthtime stays at the real creation time. The injected
    // clock therefore sits 10 days ahead of creation, and mtime places the directories 8 / 2 days
    // before "now" while max(mtime, birthtime) stays exactly the intended effective age.
    await utimes(oldDir, new Date(baseNow + 2 * dayMs), new Date(baseNow + 2 * dayMs));
    await utimes(recentDir, new Date(baseNow + 8 * dayMs), new Date(baseNow + 8 * dayMs));
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => baseNow + 10 * dayMs,
      safetyWindowMs: 5_000,
      liveProcessGraceMs: 60_000,
      probeLiveDsh: async () => ({ ok: true, earliestStartMs: baseNow }),
    });
    assert.deepEqual(result, { removed: 1, skipped: 1, probeOk: true });
    await assert.rejects(() => lstat(oldDir));
    await lstat(recentDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("an explicit maxAgeMs cleans older residue under a long-lived process while the safety window still protects fresh dirs", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const baseNow = Date.now();
    const agedDir = await makeSkillDir(tempDir, "fff003");
    const freshDir = await makeSkillDir(tempDir, "fff004");
    const nowMs = baseNow + 5 * dayMs;
    await utimes(agedDir, new Date(baseNow + 3 * dayMs), new Date(baseNow + 3 * dayMs));
    await utimes(freshDir, new Date(nowMs - 1_000), new Date(nowMs - 1_000));
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => nowMs,
      safetyWindowMs: 5_000,
      liveProcessGraceMs: 60_000,
      maxAgeMs: dayMs,
      probeLiveDsh: async () => ({ ok: true, earliestStartMs: baseNow }),
    });
    assert.deepEqual(result, { removed: 1, skipped: 1, probeOk: true });
    await assert.rejects(() => lstat(agedDir));
    await lstat(freshDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("parseLiveDshProbeOutput accepts valid JSON and fails closed on empty/malformed output", () => {
  assert.deepEqual(parseLiveDshProbeOutput('{"earliestStartMs":1765000000000}'), { ok: true, earliestStartMs: 1765000000000 });
  assert.deepEqual(parseLiveDshProbeOutput('  {"earliestStartMs":null}  '), { ok: true, earliestStartMs: null });
  assert.deepEqual(parseLiveDshProbeOutput(""), { ok: false });
  assert.deepEqual(parseLiveDshProbeOutput("   "), { ok: false });
  assert.deepEqual(parseLiveDshProbeOutput("not json"), { ok: false });
  assert.deepEqual(parseLiveDshProbeOutput('{"earliestStartMs":"1765"}'), { ok: false });
  assert.deepEqual(parseLiveDshProbeOutput('{"earliestStartMs":Infinity}'), { ok: false });
  assert.deepEqual(parseLiveDshProbeOutput("[1,2,3]"), { ok: false });
});

test("probeLiveDshWindows fails closed when the SDK execCommand timeout kills the probe", async (t) => {
  if (process.platform !== "win32") {
    t.skip("powershell.exe probe is Windows-only");
    return;
  }
  // A 1ms budget can never complete a real powershell.exe CIM query: execCommand rejects on
  // timeout and the probe must translate that into { ok: false } (delete nothing), exactly the
  // historical execFile error semantics.
  const result = await probeLiveDshWindows(1);
  assert.deepEqual(result, { ok: false });
});

test("a maxAgeMs smaller than the safety window never tightens the cutoff below the safety window", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "dsh-acl-clean-"));
  try {
    const baseNow = Date.now();
    const dir = await makeSkillDir(tempDir, "fff005");
    // Injected "now" is 2s after creation: inside the 5s safety window but past the 1s age cap.
    // The outer safety-window floor must keep the directory protected.
    const result = await cleanupOrphanDshAclSkillDirs({
      tempDir,
      platform: "win32",
      now: () => baseNow + 2_000,
      safetyWindowMs: 5_000,
      maxAgeMs: 1_000,
      probeLiveDsh: async () => ({ ok: true, earliestStartMs: null }),
    });
    assert.deepEqual(result, { removed: 0, skipped: 1, probeOk: true });
    await lstat(dir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
