import type { Dirent } from "node:fs";
import { lstat, readdir, rm, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { redactHomePath, sanitizeLogText } from "./log-sanitize.ts";

/**
 * Ephemeral native DSH session self-cleanup (Layer A of the two-layer design).
 *
 * DSH leaves a header-only `<500B` transcript shell behind for capability probes
 * (`catalog`), non-persisted throwaway sessions (`persist: false`, not a resume),
 * and sessions closed before the first prompt:
 *   `<dshHome>/sessions/<project-slug>/<sessionId>/session.v4.jsonl.zstd`
 *   `<dshHome>/storages/session_projcache/sessions/<sessionId>.json` (and `.<sessionId>.tmp`)
 *
 * This module removes ONLY those provably-ephemeral native session artifacts.
 * Hard safety invariants (mirrored by the zero-dependency launcher body in
 * `dsh-launcher.ts`, which handles probe launches that never emit `session.opened`):
 * - never delete a persisted or resumed session (callers decide ephemerality;
 *   `!DSH_ORCH_PATCH_FILE` is NOT a deletion criterion — the no-patch direct
 *   fallback can be fully persistent);
 * - never read, write, or lock `~/.dsh/storages/workspace.json`;
 * - respect the effective `DSH_HOME`;
 * - validate the native session ID against `DSH_SESSION_ID_SHAPE` (rejects path
 *   traversal, separators, and unknown shapes), verify path containment, and
 *   refuse to follow symlinks/junctions;
 * - best-effort only: bounded Windows `EBUSY`/`EPERM`/`ENOTEMPTY` retries,
 *   warnings instead of throws, idempotent on missing targets.
 */

/**
 * Accepted native DSH session ID shapes:
 * - plain UUID (any hex casing);
 * - lowercase-prefixed UUID, e.g. `session-<uuid>` (`^(?:[a-z][a-z0-9-]*-)?<UUID>$`);
 * - `orchestrator-<32hex>` / `worker-<32hex>`.
 * Path separators, `..`, whitespace, and any other character are rejected.
 * NOTE: the launcher body in `dsh-launcher.ts` carries a 1:1 copy of this regex
 * (it must stay zero-dependency); a mirror-guard test asserts they never drift.
 */
export const DSH_SESSION_ID_SHAPE =
  /^(?:(?:[a-z][a-z0-9-]*-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|(?:orchestrator|worker)-[0-9a-fA-F]{32})$/;

/** Defensive length cap so a hostile multi-MB string never reaches the regex. */
const MAX_SESSION_ID_LENGTH = 128;

/** Plain boolean shape check for already-typed strings (no type-predicate narrowing). */
function matchesDshSessionIdShape(id: string): boolean {
  return id.length > 0 && id.length <= MAX_SESSION_ID_LENGTH && DSH_SESSION_ID_SHAPE.test(id);
}

export function isSafeDshSessionId(id: unknown): id is string {
  return typeof id === "string" && matchesDshSessionIdShape(id);
}

export function assertSafeDshSessionId(id: string): void {
  if (!isSafeDshSessionId(id)) {
    throw new Error(`Unsafe DSH native session ID rejected: ${JSON.stringify(id)}`);
  }
}

/**
 * Extracts the native DSH session ID from a `session.opened` persistence handle.
 * Compatible with every observed/declared shape:
 * - a direct ID string;
 * - `{ sessionId, nativeHandle }` (prefers `nativeHandle ?? sessionId`);
 * - the SDK's `ProviderPersistence` envelope `{ version: 1, data: { sessionId } }`;
 * - a `plugin:{"version":1,"data":{"sessionId":"..."}}` string envelope (and a
 *   bare JSON-stringified envelope).
 * Every candidate passes `isSafeDshSessionId`; anything unsafe yields `null`
 * (fail-closed: an unvalidatable ID is never used for deletion).
 */
export function extractDshNativeSessionId(persistence: unknown): string | null {
  return extractNativeSessionIdInner(persistence, 0);
}

function extractNativeSessionIdInner(value: unknown, depth: number): string | null {
  if (depth > 4) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("plugin:")) {
      try {
        return extractNativeSessionIdInner(JSON.parse(trimmed.slice("plugin:".length)), depth + 1);
      } catch {
        return null;
      }
    }
    if (matchesDshSessionIdShape(trimmed)) return trimmed;
    if (trimmed.startsWith("{")) {
      try {
        return extractNativeSessionIdInner(JSON.parse(trimmed), depth + 1);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if ("data" in record) {
    const fromData = extractNativeSessionIdInner(record.data, depth + 1);
    if (fromData) return fromData;
  }
  const nativeHandle = typeof record.nativeHandle === "string" ? record.nativeHandle.trim() : "";
  if (nativeHandle && matchesDshSessionIdShape(nativeHandle)) return nativeHandle;
  const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  if (sessionId && matchesDshSessionIdShape(sessionId)) return sessionId;
  return null;
}

/**
 * Resolves the effective DSH home: a non-empty trimmed `DSH_HOME` wins (any
 * casing on Windows, where env keys are case-insensitive; exact key on POSIX),
 * otherwise `~/.dsh`.
 */
export function resolveDshHome(env?: Record<string, string | undefined>): string {
  const source = env ?? process.env;
  let value: string | undefined;
  if (process.platform === "win32") {
    for (const [key, candidate] of Object.entries(source)) {
      if (key.toLowerCase() === "dsh_home" && typeof candidate === "string" && candidate.trim()) {
        value = candidate;
        break;
      }
    }
  } else {
    value = source.DSH_HOME;
  }
  return value?.trim() || join(homedir(), ".dsh");
}

export interface EphemeralDshCleanupResult {
  deleted: boolean;
}

export interface CleanupEphemeralDshSessionOptions {
  /** Effective DSH home; defaults to {@link resolveDshHome} (env `DSH_HOME` or `~/.dsh`). */
  dshHome?: string;
  /** Bounded Windows transient-lock retry backoff (default `50ms, 150ms, 300ms`). */
  retryDelaysMs?: readonly number[];
  /**
   * Injection point for tests: overrides the recursive directory removal (default
   * `fs.rm(target, { recursive: true })`). Real Windows CWD/handle locks are not
   * deterministic, so retry coverage injects transient EBUSY/EPERM/ENOTEMPTY failures.
   */
  removeTree?: (target: string) => Promise<void>;
  /** Injection point for tests: overrides the file unlink (default `fs.unlink`). */
  unlinkFile?: (target: string) => Promise<void>;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [50, 150, 300];

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code;
}

function isTransientLockError(code: string | undefined): boolean {
  return code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** `rm -r` with bounded transient-lock retries; ENOENT (already gone) → false. */
async function removeTreeWithRetry(
  target: string,
  delays: readonly number[],
  remove: (target: string) => Promise<void>,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove(target);
      return true;
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") return false;
      if (isTransientLockError(code) && attempt < delays.length) {
        await sleep(delays[attempt]!);
        continue;
      }
      throw err;
    }
  }
}

/** `unlink` with bounded transient-lock retries; ENOENT (already gone) → false. */
async function unlinkFileWithRetry(
  target: string,
  delays: readonly number[],
  remove: (target: string) => Promise<void>,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove(target);
      return true;
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") return false;
      if (isTransientLockError(code) && attempt < delays.length) {
        await sleep(delays[attempt]!);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Removes the transcript directory and projcache files of ONE validated native
 * session ID across every first-level project slug. Never derives a cwd slug,
 * never touches `workspace.json`, never follows a symlink/junction, and never
 * throws: unexpected failures log a warning and leave the residue in place.
 * Missing targets are an idempotent `{ deleted: false }`.
 */
export async function cleanupEphemeralDshSession(
  nativeSessionId: string,
  options?: CleanupEphemeralDshSessionOptions,
): Promise<EphemeralDshCleanupResult> {
  if (!isSafeDshSessionId(nativeSessionId)) return { deleted: false };
  const dshHome = options?.dshHome?.trim() || resolveDshHome();
  const delays = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const removeTree = options?.removeTree ?? ((target: string) => rm(target, { recursive: true }));
  const unlinkFile = options?.unlinkFile ?? ((target: string) => unlink(target));
  // `session-<uuid>` handles may name the on-disk artifacts either with or
  // without the prefix; try both, deduplicated.
  const candidates = [...new Set([nativeSessionId, nativeSessionId.replace(/^session-/, "")])];
  let deleted = false;

  const sessionsRoot = join(dshHome, "sessions");
  const resolvedSessionsRoot = resolve(sessionsRoot);
  let slugs: Dirent[] = [];
  try {
    slugs = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    // No sessions root: nothing to clean (projcache may still exist).
  }
  for (const slug of slugs) {
    // Dirent flags Windows junctions that lstat misses; only plain directories.
    if (!slug.isDirectory() || slug.isSymbolicLink()) continue;
    const slugDir = join(sessionsRoot, slug.name);
    const resolvedSlugDir = resolve(slugDir);
    if (!resolvedSlugDir.startsWith(resolvedSessionsRoot + sep)) continue;
    let entries: Dirent[];
    try {
      entries = await readdir(slugDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const candidate of candidates) {
      const entry = entries.find((e) => e.name === candidate);
      if (!entry || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const victim = join(slugDir, candidate);
      const resolvedVictim = resolve(victim);
      if (!resolvedVictim.startsWith(resolvedSlugDir + sep)) continue;
      // Fail-closed on internal links: rm never recurses through a junction, but
      // refuse the whole directory so a racing swap cannot redirect the delete.
      let inner: Dirent[];
      try {
        inner = await readdir(victim, { withFileTypes: true });
      } catch {
        continue;
      }
      if (inner.some((e) => e.isSymbolicLink())) continue;
      try {
        if (await removeTreeWithRetry(victim, delays, removeTree)) deleted = true;
      } catch (err) {
        // M1（派单 137-A）：victim 位于用户 home 内，路径与 fs 错误文本整段经 redactHomePath 归一 ~。
        console.warn(`[dsh-orchestrator] Ephemeral transcript cleanup failed for ${redactHomePath(victim)}: ${redactHomePath(sanitizeLogText(err instanceof Error ? err.message : String(err)))}`);
      }
    }
  }

  const projcacheDir = join(dshHome, "storages", "session_projcache", "sessions");
  const resolvedProjcacheDir = resolve(projcacheDir);
  for (const candidate of candidates) {
    for (const name of [`${candidate}.json`, `.${candidate}.tmp`]) {
      const target = join(projcacheDir, name);
      if (!resolve(target).startsWith(resolvedProjcacheDir + sep)) continue;
      try {
        const info = await lstat(target);
        // A Windows junction reports as a directory here; either way !isFile() skips it.
        if (info.isSymbolicLink() || !info.isFile()) continue;
      } catch {
        continue;
      }
      try {
        if (await unlinkFileWithRetry(target, delays, unlinkFile)) deleted = true;
      } catch (err) {
        console.warn(`[dsh-orchestrator] Ephemeral projcache cleanup failed for ${redactHomePath(target)}: ${redactHomePath(sanitizeLogText(err instanceof Error ? err.message : String(err)))}`);
      }
    }
  }
  return { deleted };
}

export interface EphemeralDshCleanerOptions {
  /** Cap on remembered (settled) schedule keys; oldest settled entries evict first. */
  maxTrackedIds?: number;
  /** Injection point for tests; defaults to {@link cleanupEphemeralDshSession}. */
  cleanup?: (
    nativeSessionId: string,
    options?: CleanupEphemeralDshSessionOptions,
  ) => Promise<EphemeralDshCleanupResult>;
}

export interface EphemeralDshCleaner {
  /**
   * Schedules one cleanup per (dshHome, nativeSessionId) key: a duplicate call
   * joins the already-scheduled promise instead of deleting twice. Jobs run
   * serially; the returned promise never rejects (failures warn and resolve
   * `{ deleted: false }`).
   */
  schedule(nativeSessionId: string, options?: CleanupEphemeralDshSessionOptions): Promise<EphemeralDshCleanupResult>;
  /** Currently remembered schedule keys (bounded by `maxTrackedIds` plus in-flight jobs). */
  readonly trackedCount: number;
}

/**
 * Lightweight serial/dedup controller around {@link cleanupEphemeralDshSession}.
 * The settled-key memory is bounded so a long-lived connection never grows an
 * unbounded ID set; an evicted ID can be scheduled again later (cleanup is
 * idempotent, so a repeat pass over missing targets is a cheap no-op).
 */
export function createEphemeralDshCleaner(options?: EphemeralDshCleanerOptions): EphemeralDshCleaner {
  const maxTrackedIds = options?.maxTrackedIds ?? 256;
  const run = options?.cleanup ?? cleanupEphemeralDshSession;
  const scheduled = new Map<string, Promise<EphemeralDshCleanupResult>>();
  const settledKeys = new Set<string>();
  let tail: Promise<void> = Promise.resolve();

  const evictSettled = (): void => {
    for (const key of settledKeys) {
      if (scheduled.size <= maxTrackedIds) break;
      scheduled.delete(key);
      settledKeys.delete(key);
    }
  };

  return {
    get trackedCount(): number {
      return scheduled.size;
    },
    schedule(nativeSessionId: string, scheduleOptions?: CleanupEphemeralDshSessionOptions): Promise<EphemeralDshCleanupResult> {
      const key = `${scheduleOptions?.dshHome ?? ""}\u0000${nativeSessionId}`;
      const existing = scheduled.get(key);
      if (existing) return existing;
      settledKeys.delete(key);
      const job: Promise<EphemeralDshCleanupResult> = tail.then(async () => {
        try {
          return await run(nativeSessionId, scheduleOptions);
        } catch (err) {
          console.warn(`[dsh-orchestrator] Ephemeral DSH session cleanup failed for ${nativeSessionId}: ${redactHomePath(sanitizeLogText(err instanceof Error ? err.message : String(err)))}`);
          return { deleted: false };
        }
      });
      tail = job.then(
        () => undefined,
        () => undefined,
      );
      scheduled.set(key, job);
      const markSettled = (): void => {
        settledKeys.add(key);
        evictSettled();
      };
      void job.then(markSettled, markSettled);
      return job;
    },
  };
}
