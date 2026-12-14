import { execCommand } from "@getpaseo/plugin/server";
import type { Dirent } from "node:fs";
import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/**
 * Orphan cleanup for the per-run `dsh-acl-skill-*` scratch directories that the
 * Windows sandbox ACL diagnosis skill extracts into the system temp dir. A run
 * that is killed before it can tidy up leaves these behind; this module removes
 * only the ones that are provably abandoned, and never follows a link/junction.
 */
export const DSH_ACL_SKILL_DIR_PATTERN = /^dsh-acl-skill-[A-Za-z0-9_-]{6}$/;

const SKILL_MARKER_FILE = "SKILL.md";
const SCRIPTS_DIR_NAME = "scripts";
const DIAGNOSE_SCRIPT_NAME = "diagnose-windows-sandbox-acl.ps1";

export type LiveDshProbeResult = { ok: true; earliestStartMs: number | null } | { ok: false };

export interface DshAclSkillCleanupResult {
  removed: number;
  skipped: number;
  probeOk: boolean;
}

export interface CleanupOrphanDshAclSkillDirsOptions {
  tempDir?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  safetyWindowMs?: number;
  liveProcessGraceMs?: number;
  /**
   * Absolute age cap (default 7 days). A DSH process that stays alive for weeks must not shield
   * its scratch residue forever: directories older than this cap are cleaned even while the
   * process that created them is still running. The safety window always wins over a smaller cap.
   */
  maxAgeMs?: number;
  probeLiveDsh?: () => Promise<LiveDshProbeResult>;
}

export interface DshAclSkillCleanupSchedulerOptions extends CleanupOrphanDshAclSkillDirsOptions {
  debounceMs?: number;
}

export interface DshAclSkillCleanupScheduler {
  schedule(): void;
  runNow(): Promise<DshAclSkillCleanupResult>;
  dispose(): void;
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code;
}

async function unlinkIgnoringEnoent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (err) {
    if (errnoCode(err) !== "ENOENT") throw err;
  }
}

async function rmdirIgnoringEnoent(dirPath: string): Promise<void> {
  try {
    await rmdir(dirPath);
  } catch (err) {
    if (errnoCode(err) !== "ENOENT") throw err;
  }
}

/**
 * Reads the dirent for `targetPath` from its parent directory. This is the
 * trustworthy way to detect a reparse point on Windows: Node's `lstat` reports a
 * junction as a plain directory (`isSymbolicLink() === false`) and `readlink`
 * rejects it with EINVAL, while `readdir(..., { withFileTypes: true })` marks it
 * `isSymbolicLink() === true`. Returns undefined when the entry is gone.
 */
async function direntAt(targetPath: string): Promise<Dirent | undefined> {
  const entries = await readdir(dirname(targetPath), { withFileTypes: true });
  const name = basename(targetPath);
  return entries.find((entry) => entry.name === name);
}

/**
 * Strict structural verification of a candidate skill scratch directory. Every
 * entry must be part of the known skill bundle and must be a plain (non-link)
 * file/dir; any symlink, junction, or unexpected entry makes it fail so the
 * caller skips it. Bottom-up deletion afterwards never recurses through links.
 */
export async function isVerifiedDshAclSkillDir(dirPath: string): Promise<boolean> {
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;

    // lstat alone does not flag Windows junctions; confirm via the parent dirent.
    const self = await direntAt(dirPath);
    if (!self || self.isSymbolicLink() || !self.isDirectory()) return false;

    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === SKILL_MARKER_FILE) {
        if (entry.isSymbolicLink() || !entry.isFile()) return false;
      } else if (entry.name === SCRIPTS_DIR_NAME) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
        const scriptEntries = await readdir(join(dirPath, SCRIPTS_DIR_NAME), { withFileTypes: true });
        for (const scriptEntry of scriptEntries) {
          if (scriptEntry.name !== DIAGNOSE_SCRIPT_NAME) return false;
          if (scriptEntry.isSymbolicLink() || !scriptEntry.isFile()) return false;
        }
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes a verified directory strictly bottom-up: unlink the two known leaf
 * files, then rmdir `scripts`, then rmdir the directory itself. `unlink` never
 * follows a symlink and `rmdir` never recurses, so even a racing swap cannot
 * turn this into a recursive delete through a link. ENOENT is ignored.
 */
async function removeVerifiedDshAclSkillDir(dirPath: string): Promise<void> {
  await unlinkIgnoringEnoent(join(dirPath, SCRIPTS_DIR_NAME, DIAGNOSE_SCRIPT_NAME));
  await unlinkIgnoringEnoent(join(dirPath, SKILL_MARKER_FILE));
  await rmdirIgnoringEnoent(join(dirPath, SCRIPTS_DIR_NAME));
  await rmdirIgnoringEnoent(dirPath);
}

const LIVE_DSH_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe' OR Name='dsh.exe'"
$matched = @($procs | Where-Object {
  $_.Name -ieq 'dsh.exe' -or
  ($_.Name -ieq 'node.exe' -and $_.CommandLine -match '(@deepseek-ai[\\/]+dsh[\\/]|dsh-launcher\.mjs)') -or
  ($_.Name -ieq 'cmd.exe' -and $_.CommandLine -match '(^|[\s"''\\/])dsh(\.cmd|\.bat)?([\s"''&]|$)')
})
$earliest = $null
foreach ($p in $matched) {
  $ms = [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds()
  if ($null -eq $earliest -or $ms -lt $earliest) { $earliest = $ms }
}
@{ earliestStartMs = $earliest } | ConvertTo-Json -Compress
`;

/** Exported for unit tests: malformed / empty output must fail closed. */
export function parseLiveDshProbeOutput(stdout: string): LiveDshProbeResult {
  try {
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: false };
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return { ok: false };
    const value = (parsed as { earliestStartMs?: unknown }).earliestStartMs;
    if (value === null) return { ok: true, earliestStartMs: null };
    if (typeof value === "number" && Number.isFinite(value)) return { ok: true, earliestStartMs: value };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Queries live DSH-related Windows processes and returns the earliest start time
 * (Unix ms) among them, or null when none match. Any error, timeout, or malformed
 * output yields `{ ok: false }` so the caller fails closed and deletes nothing.
 */
export async function probeLiveDshWindows(timeoutMs = 5_000): Promise<LiveDshProbeResult> {
  // SDK execCommand keeps the historical semantics: windowsHide is applied internally, the
  // timeout kills the child and rejects, and any non-zero exit / spawn failure rejects — every
  // such error fails closed ({ ok: false }) so the caller deletes nothing.
  try {
    const { stdout } = await execCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", LIVE_DSH_PROBE_SCRIPT],
      { timeout: timeoutMs },
    );
    return parseLiveDshProbeOutput(stdout);
  } catch {
    return { ok: false };
  }
}

/**
 * Removes orphan `dsh-acl-skill-*` directories that are older than a safety
 * cutoff. The cutoff keeps a margin behind "now" and, when a live DSH process is
 * detected, also behind that process's start (minus a grace), so directories a
 * running session may still be using are never touched. Fail-closed on probe
 * failure; a no-op on non-Windows unless a probe is injected.
 */
export async function cleanupOrphanDshAclSkillDirs(
  options?: CleanupOrphanDshAclSkillDirsOptions,
): Promise<DshAclSkillCleanupResult> {
  const tempDir = options?.tempDir ?? tmpdir();
  const platform = options?.platform ?? process.platform;
  const now = options?.now ?? Date.now;
  const safetyWindowMs = options?.safetyWindowMs ?? 5_000;
  const liveProcessGraceMs = options?.liveProcessGraceMs ?? 60_000;
  const probeLiveDsh = options?.probeLiveDsh ?? (platform === "win32" ? probeLiveDshWindows : undefined);

  if (platform !== "win32" && !options?.probeLiveDsh) {
    return { removed: 0, skipped: 0, probeOk: true };
  }

  let dirents: Dirent[];
  try {
    dirents = await readdir(tempDir, { withFileTypes: true });
  } catch {
    return { removed: 0, skipped: 0, probeOk: true };
  }
  const candidates = dirents.filter((entry) => DSH_ACL_SKILL_DIR_PATTERN.test(entry.name));
  if (candidates.length === 0) {
    return { removed: 0, skipped: 0, probeOk: true };
  }

  const probeStartedAtMs = now();
  const probe = await (probeLiveDsh ? probeLiveDsh() : Promise.resolve<LiveDshProbeResult>({ ok: false }));
  if (!probe.ok) {
    return { removed: 0, skipped: candidates.length, probeOk: false };
  }

  const cutoffMs =
    probe.earliestStartMs === null
      ? probeStartedAtMs - safetyWindowMs
      : Math.min(probe.earliestStartMs - liveProcessGraceMs, probeStartedAtMs - safetyWindowMs);
  // Long-lived-process backstop: never protect residue older than maxAgeMs (default 7 days), but
  // also never tighten the cutoff below the ordinary safety window. With no live process (or a
  // recent one) and maxAgeMs >= safetyWindowMs this collapses to exactly cutoffMs.
  const maxAgeMs =
    typeof options?.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs)
      ? options.maxAgeMs
      : 7 * 24 * 60 * 60 * 1000;
  const absoluteCutoffMs = probeStartedAtMs - maxAgeMs;
  const effectiveCutoffMs = Math.min(
    probeStartedAtMs - safetyWindowMs,
    Math.max(cutoffMs, absoluteCutoffMs),
  );

  let removed = 0;
  let skipped = 0;
  for (const entry of candidates) {
    const fullPath = join(tempDir, entry.name);
    try {
      // Dirent flags junctions that lstat misses; require a plain directory here.
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        skipped += 1;
        continue;
      }
      const info = await lstat(fullPath);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        skipped += 1;
        continue;
      }
      if (Math.max(info.mtimeMs, info.birthtimeMs) >= effectiveCutoffMs) {
        skipped += 1;
        continue;
      }
      if (!(await isVerifiedDshAclSkillDir(fullPath))) {
        skipped += 1;
        continue;
      }
      await removeVerifiedDshAclSkillDir(fullPath);
      removed += 1;
    } catch {
      skipped += 1;
    }
  }
  return { removed, skipped, probeOk: true };
}

/**
 * Debounced, single-flight scheduler around {@link cleanupOrphanDshAclSkillDirs}.
 * `schedule()` coalesces rapid triggers into one run; a trigger during an active
 * run queues exactly one follow-up pass. `runNow()` runs immediately or joins the
 * in-flight run. `dispose()` cancels the pending timer and suppresses later work.
 */
export function createDshAclSkillCleanupScheduler(
  options?: DshAclSkillCleanupSchedulerOptions,
): DshAclSkillCleanupScheduler {
  const debounceMs = options?.debounceMs ?? 7_500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let running: Promise<DshAclSkillCleanupResult> | null = null;
  let followUp = false;

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const startRun = (): Promise<DshAclSkillCleanupResult> => {
    if (running) return running;
    const promise = (async () => {
      try {
        let result = await cleanupOrphanDshAclSkillDirs(options);
        while (followUp && !disposed) {
          followUp = false;
          result = await cleanupOrphanDshAclSkillDirs(options);
        }
        return result;
      } finally {
        running = null;
      }
    })();
    running = promise;
    return promise;
  };

  return {
    schedule(): void {
      if (disposed) return;
      clearTimer();
      if (running) {
        followUp = true;
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        void startRun().catch(() => undefined);
      }, debounceMs);
      timer.unref?.();
    },
    runNow(): Promise<DshAclSkillCleanupResult> {
      if (disposed) return Promise.resolve({ removed: 0, skipped: 0, probeOk: true });
      clearTimer();
      return startRun();
    },
    dispose(): void {
      disposed = true;
      followUp = false;
      clearTimer();
    },
  };
}
