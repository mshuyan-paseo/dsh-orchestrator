/**
 * 派单 J（TASK-J）Layer A 回归测试：临时/探测原生 DSH 会话自清理。
 *
 * 覆盖：
 * - DSH_SESSION_ID_SHAPE / isSafeDshSessionId / assertSafeDshSessionId（UUID、前缀 UUID、
 *   orchestrator-/worker- 32hex；拒绝路径穿越、分隔符、未知形态）；
 * - extractDshNativeSessionId（直接字符串、{sessionId,nativeHandle}、SDK {version,data} 信封、
 *   plugin:{"version":1,"data":{...}} 字符串信封；不安全值一律 null）；
 * - resolveDshHome（DSH_HOME trim、空值回退 ~/.dsh、Windows 大小写不敏感）；
 * - cleanupEphemeralDshSession（多 slug 目录 + projcache 精准清理、session- 前缀候选、
 *   幂等 missing、符号链接/junction 拒绝、Windows 真实目录锁短退避重试、
 *   workspace.json 字节级零修改）；
 * - createEphemeralDshCleaner（并发去重、串行执行、失败不拒绝、内存上限）。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertSafeDshSessionId,
  cleanupEphemeralDshSession,
  createEphemeralDshCleaner,
  DSH_SESSION_ID_SHAPE,
  extractDshNativeSessionId,
  isSafeDshSessionId,
  resolveDshHome,
} from "../server/dsh-ephemeral-cleanup.ts";

const NATIVE_ID = "2c376bd9-d367-491b-b22e-5d7171f0424c";
const OTHER_ID = "04e0dc44-58c4-4a95-93ba-98d4350d2be4";
const ORCH_ID = "orchestrator-eb5a487ccbd797c0e8f0a5379d25302b";
const WORKER_ID = "worker-f4d4191c3bda3a28d90d851c378de0e8";
const TRANSCRIPT_NAME = "session.v4.jsonl.zstd";
const WORKSPACE_JSON_BYTES = Buffer.from('{"workspaces":[{"id":"ws-1","path":"E:\\\\work"}],"version":3}\n', "utf8");

// ---------------------------------------------------------------------------
// ID 形态校验
// ---------------------------------------------------------------------------

test("DSH_SESSION_ID_SHAPE accepts plain UUIDs, lowercase-prefixed UUIDs, and orchestrator-/worker- 32hex IDs", () => {
  const accepted = [
    NATIVE_ID,
    NATIVE_ID.toUpperCase(),
    `session-${NATIVE_ID}`,
    `my-prefix-2-${NATIVE_ID}`,
    ORCH_ID,
    WORKER_ID,
    "orchestrator-EB5A487CCBD797C0E8F0A5379D25302B",
  ];
  for (const id of accepted) {
    assert.equal(isSafeDshSessionId(id), true, `must accept ${id}`);
    assert.ok(DSH_SESSION_ID_SHAPE.test(id));
    assertSafeDshSessionId(id); // must not throw
  }
});

test("isSafeDshSessionId rejects traversal, separators, unknown shapes, and hostile lengths; assert throws", () => {
  const rejected = [
    "../../evil",
    "..",
    ".",
    `${NATIVE_ID}/..`,
    `session-../../evil`,
    "a/b",
    "a\\b",
    "C:\\evil",
    `Session-${NATIVE_ID}`, // uppercase prefix is not the lowercase-prefix shape
    `- ${NATIVE_ID}`,
    `-${NATIVE_ID}`, // prefix must start with a letter
    "orchestrator-nothexnothexnothexnothexnothex12",
    "orchestrator-eb5a487ccbd797c0e8f0a5379d25302", // 31 hex
    "orchestrator-eb5a487ccbd797c0e8f0a5379d25302bb", // 33 hex
    "worker-eb5a487ccbd797c0e8f0a5379d25302", // 31 hex
    "unknown-eb5a487ccbd797c0e8f0a5379d25302b",
    "session-",
    "",
    " ",
    "x".repeat(200),
    `${NATIVE_ID} `,
    null,
    undefined,
    42,
    {},
  ];
  for (const id of rejected) {
    assert.equal(isSafeDshSessionId(id), false, `must reject ${JSON.stringify(id)}`);
  }
  assert.throws(() => assertSafeDshSessionId("../../evil"), /Unsafe DSH native session ID/);
});

// ---------------------------------------------------------------------------
// persistence 提取
// ---------------------------------------------------------------------------

test("extractDshNativeSessionId handles direct strings, sessionId/nativeHandle objects, and the SDK envelope", () => {
  assert.equal(extractDshNativeSessionId(NATIVE_ID), NATIVE_ID);
  assert.equal(extractDshNativeSessionId(`session-${NATIVE_ID}`), `session-${NATIVE_ID}`);
  assert.equal(extractDshNativeSessionId(ORCH_ID), ORCH_ID);
  assert.equal(extractDshNativeSessionId({ sessionId: NATIVE_ID }), NATIVE_ID);
  // nativeHandle wins over sessionId when both are present and safe.
  assert.equal(extractDshNativeSessionId({ sessionId: OTHER_ID, nativeHandle: NATIVE_ID }), NATIVE_ID);
  // An unsafe nativeHandle falls back to the safe sessionId (never returns an unsafe ID).
  assert.equal(extractDshNativeSessionId({ sessionId: NATIVE_ID, nativeHandle: "../../evil" }), NATIVE_ID);
  // Real SDK 0.20.2 runtime shape: nativePersistence(sessionId) = {version:1,data:{sessionId}}.
  assert.equal(extractDshNativeSessionId({ version: 1, data: { sessionId: NATIVE_ID } }), NATIVE_ID);
  assert.equal(extractDshNativeSessionId({ version: 1, data: { sessionId: ORCH_ID } }), ORCH_ID);
});

test("extractDshNativeSessionId handles plugin: string envelopes and bare JSON envelopes", () => {
  const envelope = `plugin:{"version":1,"data":{"sessionId":"${NATIVE_ID}"}}`;
  assert.equal(extractDshNativeSessionId(envelope), NATIVE_ID);
  assert.equal(extractDshNativeSessionId(JSON.stringify({ version: 1, data: { sessionId: NATIVE_ID } })), NATIVE_ID);
  // data itself may be a stringified envelope.
  assert.equal(extractDshNativeSessionId({ version: 1, data: envelope }), NATIVE_ID);
  assert.equal(extractDshNativeSessionId({ version: 1, data: { nativeHandle: ORCH_ID, sessionId: OTHER_ID } }), ORCH_ID);
});

test("extractDshNativeSessionId returns null for unsafe, malformed, or absent handles (fail-closed)", () => {
  const unsafe = [
    null,
    undefined,
    42,
    "",
    "   ",
    "../../evil",
    { sessionId: "../../evil" },
    { sessionId: "a\\b" },
    { nativeHandle: "../escape" },
    { version: 1, data: { sessionId: "../../evil" } },
    { version: 1, data: null },
    { version: 1, data: [NATIVE_ID] },
    `plugin:{"version":1,"data":{"sessionId":"../../evil"}}`,
    "plugin:{broken json",
    "plugin:",
    { sessionId: "" },
    {},
    [NATIVE_ID],
  ];
  for (const value of unsafe) {
    assert.equal(extractDshNativeSessionId(value), null, `must yield null for ${JSON.stringify(value)}`);
  }
});

// ---------------------------------------------------------------------------
// DSH_HOME 解析
// ---------------------------------------------------------------------------

test("resolveDshHome honors a non-empty trimmed DSH_HOME and falls back to ~/.dsh", () => {
  assert.equal(resolveDshHome({ DSH_HOME: "E:\\custom\\.dsh" }), "E:\\custom\\.dsh");
  assert.equal(resolveDshHome({ DSH_HOME: "  E:\\custom\\.dsh  " }), "E:\\custom\\.dsh");
  assert.equal(resolveDshHome({ DSH_HOME: "   " }), join(homedir(), ".dsh"));
  assert.equal(resolveDshHome({ DSH_HOME: "" }), join(homedir(), ".dsh"));
  assert.equal(resolveDshHome({}), join(homedir(), ".dsh"));
  assert.equal(resolveDshHome(), join(homedir(), ".dsh"));
  if (process.platform === "win32") {
    // Windows env keys are case-insensitive: a mixed-case variant is the SAME variable.
    assert.equal(resolveDshHome({ Dsh_Home: "E:\\mixed\\.dsh" }), "E:\\mixed\\.dsh");
  } else {
    // POSIX keys are case-sensitive: only the exact DSH_HOME counts.
    assert.equal(resolveDshHome({ Dsh_Home: "E:\\mixed\\.dsh" }), join(homedir(), ".dsh"));
  }
});

// ---------------------------------------------------------------------------
// 精准清理（目录 + projcache + workspace.json 零修改）
// ---------------------------------------------------------------------------

interface DshHomeFixture {
  dshHome: string;
  victimDirs: string[];
  survivorDir: string;
  victimProjcache: string[];
  survivorProjcache: string;
  workspaceJsonPath: string;
}

async function makeDshHomeFixture(root: string, id: string = NATIVE_ID): Promise<DshHomeFixture> {
  const dshHome = join(root, ".dsh");
  const victimDirs = [
    join(dshHome, "sessions", "--E-work-proj-a--", id),
    join(dshHome, "sessions", "--E-work-proj-b--", id),
  ];
  for (const dir of victimDirs) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, TRANSCRIPT_NAME), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x09, 0x00, 0x00]));
  }
  const survivorDir = join(dshHome, "sessions", "--E-work-proj-a--", OTHER_ID);
  await mkdir(survivorDir, { recursive: true });
  await writeFile(join(survivorDir, TRANSCRIPT_NAME), "keep-me");
  const projcacheDir = join(dshHome, "storages", "session_projcache", "sessions");
  await mkdir(projcacheDir, { recursive: true });
  const victimProjcache = [join(projcacheDir, `${id}.json`), join(projcacheDir, `.${id}.tmp`)];
  for (const file of victimProjcache) await writeFile(file, '{"headerOnly":true}');
  const survivorProjcache = join(projcacheDir, `${OTHER_ID}.json`);
  await writeFile(survivorProjcache, '{"keep":true}');
  const workspaceJsonPath = join(dshHome, "storages", "workspace.json");
  await writeFile(workspaceJsonPath, WORKSPACE_JSON_BYTES);
  return { dshHome, victimDirs, survivorDir, victimProjcache, survivorProjcache, workspaceJsonPath };
}

test("cleanupEphemeralDshSession removes the transcript dirs across every slug and both projcache files, byte-preserving workspace.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-clean-"));
  try {
    const fx = await makeDshHomeFixture(root);
    const workspaceBefore = await readFile(fx.workspaceJsonPath);
    const result = await cleanupEphemeralDshSession(NATIVE_ID, { dshHome: fx.dshHome });
    assert.deepEqual(result, { deleted: true });
    for (const dir of fx.victimDirs) assert.equal(existsSync(dir), false, `victim dir must be gone: ${dir}`);
    for (const file of fx.victimProjcache) assert.equal(existsSync(file), false, `projcache must be gone: ${file}`);
    // Unrelated persisted session artifacts survive untouched.
    assert.ok(existsSync(join(fx.survivorDir, TRANSCRIPT_NAME)));
    assert.ok(existsSync(fx.survivorProjcache));
    // workspace.json: byte-level zero modification.
    const workspaceAfter = await readFile(fx.workspaceJsonPath);
    assert.equal(Buffer.compare(workspaceBefore, workspaceAfter), 0, "workspace.json bytes must be identical");
    assert.equal(Buffer.compare(workspaceAfter, WORKSPACE_JSON_BYTES), 0);
    // Idempotent: a second pass over missing targets reports deleted:false and throws nothing.
    assert.deepEqual(await cleanupEphemeralDshSession(NATIVE_ID, { dshHome: fx.dshHome }), { deleted: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupEphemeralDshSession tries both session- prefixed and stripped candidates", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-prefix-"));
  try {
    // On-disk artifacts named WITHOUT the prefix; handle carries `session-<uuid>`.
    const fx = await makeDshHomeFixture(root, NATIVE_ID);
    const result = await cleanupEphemeralDshSession(`session-${NATIVE_ID}`, { dshHome: fx.dshHome });
    assert.deepEqual(result, { deleted: true });
    for (const dir of fx.victimDirs) assert.equal(existsSync(dir), false);
    for (const file of fx.victimProjcache) assert.equal(existsSync(file), false);
    assert.ok(existsSync(fx.survivorDir));

    // On-disk artifacts named WITH the full prefixed ID are matched by the first candidate.
    const fx2 = await makeDshHomeFixture(join(root, "second"), `session-${OTHER_ID}`);
    const result2 = await cleanupEphemeralDshSession(`session-${OTHER_ID}`, { dshHome: fx2.dshHome });
    assert.deepEqual(result2, { deleted: true });
    for (const dir of fx2.victimDirs) assert.equal(existsSync(dir), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupEphemeralDshSession handles orchestrator-/worker- IDs and a missing DSH home idempotently", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-orch-"));
  try {
    const fx = await makeDshHomeFixture(root, ORCH_ID);
    assert.deepEqual(await cleanupEphemeralDshSession(ORCH_ID, { dshHome: fx.dshHome }), { deleted: true });
    for (const dir of fx.victimDirs) assert.equal(existsSync(dir), false);
    // Missing home / missing sessions root: no throw, deleted:false.
    assert.deepEqual(await cleanupEphemeralDshSession(WORKER_ID, { dshHome: join(root, "does-not-exist") }), { deleted: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupEphemeralDshSession refuses unsafe IDs without touching anything", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-unsafe-"));
  try {
    const fx = await makeDshHomeFixture(root);
    for (const bad of ["../../evil", "..", "a/b", "a\\b", ""]) {
      assert.deepEqual(await cleanupEphemeralDshSession(bad, { dshHome: fx.dshHome }), { deleted: false });
    }
    for (const dir of fx.victimDirs) assert.ok(existsSync(dir));
    for (const file of fx.victimProjcache) assert.ok(existsSync(file));
    assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_JSON_BYTES), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupEphemeralDshSession skips top-level junctions/symlinks, internal links, and non-directory entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-links-"));
  try {
    const fx = await makeDshHomeFixture(root);
    const slugDir = join(fx.dshHome, "sessions", "--E-work-proj-links--");
    await mkdir(slugDir, { recursive: true });

    // Top-level junction named like the victim, pointing at real content elsewhere.
    const realTarget = join(root, "real-target");
    await mkdir(realTarget, { recursive: true });
    await writeFile(join(realTarget, "precious.txt"), "do-not-delete");
    await symlink(realTarget, join(slugDir, NATIVE_ID), "junction");

    // A plain FILE named like the victim in another slug: never a deletion candidate.
    const fileSlug = join(fx.dshHome, "sessions", "--E-work-proj-file--");
    await mkdir(fileSlug, { recursive: true });
    await writeFile(join(fileSlug, NATIVE_ID), "not-a-dir");

    // Internal junction inside an otherwise valid victim directory: fail-closed skip.
    const innerSlug = join(fx.dshHome, "sessions", "--E-work-proj-inner--");
    const innerVictim = join(innerSlug, NATIVE_ID);
    await mkdir(innerVictim, { recursive: true });
    await writeFile(join(innerVictim, TRANSCRIPT_NAME), "header");
    await symlink(realTarget, join(innerVictim, "linked"), "junction");

    const result = await cleanupEphemeralDshSession(NATIVE_ID, { dshHome: fx.dshHome });
    // The two plain victim dirs from the fixture are still deleted.
    assert.deepEqual(result, { deleted: true });
    for (const dir of fx.victimDirs) assert.equal(existsSync(dir), false);
    // Junction target content survives; the junction itself is untouched.
    assert.ok(existsSync(join(realTarget, "precious.txt")));
    assert.ok(existsSync(join(slugDir, NATIVE_ID)));
    assert.ok(existsSync(join(fileSlug, NATIVE_ID)));
    // Internal-link victim is skipped entirely (transcript still present).
    assert.ok(existsSync(join(innerVictim, TRANSCRIPT_NAME)));
    assert.ok(existsSync(join(innerVictim, "linked")));
    assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_JSON_BYTES), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupEphemeralDshSession skips projcache symlinks and never touches workspace.json even as a name collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-projlink-"));
  try {
    const fx = await makeDshHomeFixture(root);
    // A workspace.json inside the projcache sessions dir must never be a candidate:
    // only <candidate>.json / .<candidate>.tmp names are considered.
    const projcacheDir = join(fx.dshHome, "storages", "session_projcache", "sessions");
    await writeFile(join(projcacheDir, "workspace.json"), "decoy");
    const result = await cleanupEphemeralDshSession(NATIVE_ID, { dshHome: fx.dshHome });
    assert.deepEqual(result, { deleted: true });
    assert.ok(existsSync(join(projcacheDir, "workspace.json")));
    assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_JSON_BYTES), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Windows transient-lock retry coverage. Real OS locks (child CWD / open handles) are NOT
// deterministic on modern Windows (libuv shares DELETE; CWD references may not block
// RemoveDirectory), so the retry/backoff logic is exercised through the injected fs removal
// hooks with synthetic EBUSY/EPERM/ENOTEMPTY failures — the exact errno codes a locked
// transcript directory produces on Windows. Real deletion runs in the launcher E2E tests.
for (const lockCode of ["EBUSY", "EPERM", "ENOTEMPTY"] as const) {
  test(`cleanup retries transient ${lockCode} with bounded backoff and succeeds once the lock clears`, async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-retry-"));
    try {
      const fx = await makeDshHomeFixture(root);
      let attempts = 0;
      const perTarget = new Map<string, number>();
      const startedAt = Date.now();
      const result = await cleanupEphemeralDshSession(NATIVE_ID, {
        dshHome: fx.dshHome,
        retryDelaysMs: [20, 40],
        removeTree: async (target) => {
          attempts += 1;
          const n = (perTarget.get(target) ?? 0) + 1;
          perTarget.set(target, n);
          // The first victim fails twice with the transient lock, then succeeds; the
          // second victim succeeds immediately (per-target counters are order-independent).
          if (target === fx.victimDirs[0] && n <= 2) {
            const err = new Error(`synthetic ${lockCode}`) as NodeJS.ErrnoException;
            err.code = lockCode;
            throw err;
          }
          await rm(target, { recursive: true });
        },
      });
      assert.deepEqual(result, { deleted: true });
      assert.equal(attempts, 4, "victim1: fail/fail/succeed + victim2: succeed");
      assert.ok(Date.now() - startedAt >= 55, "both backoff sleeps (20+40ms) must have elapsed");
      for (const dir of fx.victimDirs) assert.equal(existsSync(dir), false);
      for (const file of fx.victimProjcache) assert.equal(existsSync(file), false);
      assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_JSON_BYTES), 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("cleanup exhausts transient-lock retries fail-closed (warn, keep residue) and still cleans projcache; non-transient errors never retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-exhaust-"));
  try {
    const fx = await makeDshHomeFixture(root);
    let lockedAttempts = 0;
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      const result = await cleanupEphemeralDshSession(NATIVE_ID, {
        dshHome: fx.dshHome,
        retryDelaysMs: [1, 1],
        removeTree: async () => {
          lockedAttempts += 1;
          const err = new Error("still locked") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        },
      });
      // 2 victims × (1 initial + 2 retries) = 6 attempts, then fail-closed per directory.
      assert.equal(lockedAttempts, 6);
      // projcache was still cleaned → overall deleted:true; transcript residue survives.
      assert.deepEqual(result, { deleted: true });
      for (const dir of fx.victimDirs) assert.ok(existsSync(dir), "locked transcript must be left in place");
      for (const file of fx.victimProjcache) assert.equal(existsSync(file), false);
      assert.equal(warnings.length, 2, "one warning per failed directory");

      // Non-transient errno (EACCES): exactly one attempt per victim, no retry.
      let hardAttempts = 0;
      const result2 = await cleanupEphemeralDshSession(NATIVE_ID, {
        dshHome: fx.dshHome,
        retryDelaysMs: [1, 1],
        removeTree: async () => {
          hardAttempts += 1;
          const err = new Error("permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        },
      });
      assert.equal(hardAttempts, 2);
      assert.deepEqual(result2, { deleted: false });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), WORKSPACE_JSON_BYTES), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanupEphemeralDshSession respects an explicit DSH_HOME and the process env fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-home-"));
  const previous = process.env.DSH_HOME;
  try {
    const fx = await makeDshHomeFixture(root);
    // Explicit option wins over the process env.
    process.env.DSH_HOME = join(root, "wrong-home");
    assert.deepEqual(await cleanupEphemeralDshSession(NATIVE_ID, { dshHome: fx.dshHome }), { deleted: true });
    for (const dir of fx.victimDirs) assert.equal(existsSync(dir), false);

    // Without the option, the effective process env DSH_HOME is used.
    const fx2 = await makeDshHomeFixture(join(root, "env-home"));
    process.env.DSH_HOME = fx2.dshHome;
    assert.deepEqual(await cleanupEphemeralDshSession(NATIVE_ID), { deleted: true });
    for (const dir of fx2.victimDirs) assert.equal(existsSync(dir), false);
    assert.equal(existsSync(join(root, "wrong-home")), false, "the wrong home must never be created or touched");
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 串行/去重控制器
// ---------------------------------------------------------------------------

test("createEphemeralDshCleaner dedups concurrent schedules, runs serially, and never rejects", async () => {
  const calls: string[] = [];
  let releaseFirst: (() => void) | null = null;
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const cleaner = createEphemeralDshCleaner({
    cleanup: async (id) => {
      calls.push(id);
      if (id === NATIVE_ID) {
        releaseFirst!();
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      }
      if (id === "boom") throw new Error("synthetic cleanup failure");
      return { deleted: true };
    },
  });
  try {
    const jobA1 = cleaner.schedule(NATIVE_ID, { dshHome: "H" });
    const jobA2 = cleaner.schedule(NATIVE_ID, { dshHome: "H" });
    assert.equal(jobA1, jobA2, "a duplicate schedule must join the same promise");
    const jobB = cleaner.schedule(OTHER_ID, { dshHome: "H" });
    await firstStarted;
    // Serial: while job A is in flight, job B must not have started.
    assert.deepEqual(calls, [NATIVE_ID]);
    const [resultA, resultB] = await Promise.all([jobA1, jobB]);
    assert.deepEqual(resultA, { deleted: true });
    assert.deepEqual(resultB, { deleted: true });
    assert.deepEqual(calls, [NATIVE_ID, OTHER_ID]);

    // A different dshHome is a different key (not deduped against the first).
    await cleaner.schedule(NATIVE_ID, { dshHome: "OTHER" });
    assert.equal(calls.filter((id) => id === NATIVE_ID).length, 2);

    // Failure resolves {deleted:false} with a warning instead of rejecting.
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      assert.deepEqual(await cleaner.schedule("boom"), { deleted: false });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    // The serial chain survives a failed job.
    assert.deepEqual(await cleaner.schedule(WORKER_ID), { deleted: true });
  } finally {
    // nothing to dispose: all jobs settled above
  }
});

test("createEphemeralDshCleaner bounds remembered keys via maxTrackedIds (oldest settled evicted first)", async () => {
  let runs = 0;
  const cleaner = createEphemeralDshCleaner({
    maxTrackedIds: 2,
    cleanup: async () => {
      runs += 1;
      return { deleted: true };
    },
  });
  const ids = [NATIVE_ID, OTHER_ID, ORCH_ID, WORKER_ID, `session-${NATIVE_ID}`];
  for (const id of ids) {
    await cleaner.schedule(id);
    assert.ok(cleaner.trackedCount <= 2, `trackedCount must stay bounded, got ${cleaner.trackedCount}`);
  }
  assert.equal(runs, ids.length);
  // An evicted ID can be scheduled again (idempotent cleanup semantics).
  await cleaner.schedule(NATIVE_ID);
  assert.equal(runs, ids.length + 1);
  assert.ok(cleaner.trackedCount <= 2);
});

test("cleanup fixture sanity: readdir-based slug enumeration never derives a cwd slug", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-ephemeral-slugs-"));
  try {
    const fx = await makeDshHomeFixture(root);
    // Add a slug whose name is unrelated to any cwd; the victim inside must still be found.
    const extraSlug = join(fx.dshHome, "sessions", "--totally-unrelated-slug--", NATIVE_ID);
    await mkdir(extraSlug, { recursive: true });
    await writeFile(join(extraSlug, TRANSCRIPT_NAME), "header");
    // A non-directory entry at the sessions root must be ignored.
    await writeFile(join(fx.dshHome, "sessions", "stray-file"), "x");
    const result = await cleanupEphemeralDshSession(NATIVE_ID, { dshHome: fx.dshHome });
    assert.deepEqual(result, { deleted: true });
    assert.equal(existsSync(extraSlug), false);
    const remaining = await readdir(join(fx.dshHome, "sessions"));
    assert.ok(remaining.includes("stray-file"));
    await lstat(fx.survivorDir); // survivor intact
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
