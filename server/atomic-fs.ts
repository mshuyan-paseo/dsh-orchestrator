import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
// Namespace import keeps the existing in-memory `node:fs/promises` test mock (which enumerates only
// the original atomic-write named exports) loadable; readFile is resolved from the namespace only
// when ensureStaticFileAtomically actually runs.
import * as fsPromises from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const DEFAULT_FS_RETRY_DELAYS_MS: readonly number[] = [40, 100, 200];

export function isRetryableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * Bounded backoff retry for transient Windows filesystem locks (EPERM/EBUSY/EACCES).
 * Shared by every fallible phase of the atomic write (temp-file write AND rename) so a
 * lock held during the write phase is retried exactly like one held during rename.
 * Non-retryable errors and exhausted schedules rethrow the original error untouched.
 */
export async function retryOnTransientFsError<T>(
  retryDelaysMs: readonly number[],
  op: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await op();
    } catch (error) {
      if (!isRetryableFsError(error) || attempt >= retryDelaysMs.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
}

export interface AtomicWriteOptions {
  /** Posix file mode passed on create and chmod (non-Windows). Defaults to 0o600. */
  mode?: number;
  /** Parent directory creation mode. Defaults to 0o700 when mode is restricted, otherwise 0o755. */
  dirMode?: number;
  /** Flush file contents to disk before renaming into place. */
  fsync?: boolean;
  /** Custom backoff schedule for transient Windows EPERM/EBUSY/EACCES rename locks. */
  retryDelaysMs?: readonly number[];
  /** Optional hook invoked before rename (e.g. StateStore generation/writable check). */
  beforeRename?: () => void;
  /** Optional custom tmp path instead of the generated one. */
  tmpPath?: string;
  /** Optional test double replacing default file write. Skips descriptor fsync when provided. */
  writeFileImpl?: (path: string, data: string, encoding: BufferEncoding) => Promise<void>;
}

/**
 * Atomically replaces `filePath` via a sibling temporary file and bounded Windows rename retries.
 * Cleans up the temporary file if any step fails before rename succeeds.
 */
export async function atomicWriteFileWithRetry(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const mode = options?.mode ?? 0o600;
  const dirMode = options?.dirMode ?? 0o700;
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_FS_RETRY_DELAYS_MS;
  const tmpPath = options?.tmpPath ?? `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

  await mkdir(dirname(filePath), { recursive: true, mode: dirMode });
  try {
    // Write phase: retried on transient locks just like rename. In fsync mode every attempt
    // opens its own handle and closes it in finally, so retries never leak descriptors.
    await retryOnTransientFsError(retryDelaysMs, async () => {
      if (options?.writeFileImpl) {
        await options.writeFileImpl(tmpPath, content, "utf8");
      } else if (options?.fsync) {
        const handle = await open(tmpPath, "w", mode);
        try {
          await handle.writeFile(content, { encoding: "utf8" });
          await handle.sync();
        } finally {
          await handle.close();
        }
      } else {
        await writeFile(tmpPath, content, { encoding: "utf8", mode });
      }
    });

    options?.beforeRename?.();

    await retryOnTransientFsError(retryDelaysMs, () => rename(tmpPath, filePath));

    if (process.platform !== "win32") {
      await chmod(filePath, mode).catch(() => undefined);
      if (options?.fsync) {
        // Persist the rename itself: fsync the parent directory so the new directory entry survives
        // a power loss. Some filesystems do not support directory sync; ignore those failures.
        try {
          const dirHandle = await open(dirname(filePath), "r");
          try {
            await dirHandle.sync();
          } finally {
            await dirHandle.close();
          }
        } catch {
          // Best-effort only; the file content is already durable.
        }
      }
    }
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

interface InFlightStaticFile {
  content: string;
  promise: Promise<void>;
}

/**
 * R266 F1: process-local in-flight operations keyed by canonical target path. A static helper
 * written by many concurrent session opens must converge to ONE disk write per process; different
 * content for the same path queues behind the current operation instead of racing it.
 */
const inFlightStaticFiles = new Map<string, InFlightStaticFile>();

function canonicalStaticFilePathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * R266 R2 F1: outer retry rounds around `atomicWriteFileWithRetry`'s own bounded schedule. Each
 * round already performs 4 rename attempts (initial + [40, 100, 200]ms), so 5 rounds = at most 20
 * rename attempts (~1.9s worst case with jitter). Base delays are multiplied by [0.6, 1.4) random
 * jitter to break phase-lock with concurrent reader handles on Windows.
 */
const STATIC_FILE_OUTER_RETRY_DELAYS_MS: readonly number[] = [15, 35, 65, 110];

function staticFileOuterRetryDelayMs(round: number): number {
  return STATIC_FILE_OUTER_RETRY_DELAYS_MS[round]! * (0.6 + Math.random() * 0.8);
}

async function staticFileMatches(filePath: string, content: string): Promise<boolean> {
  try {
    return (await fsPromises.readFile(filePath, "utf8")) === content;
  } catch {
    return false;
  }
}

async function writeStaticFileIfNeeded(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const maxRounds = STATIC_FILE_OUTER_RETRY_DELAYS_MS.length + 1;
  for (let round = 0; round < maxRounds; round += 1) {
    // Every round (and every failed atomic attempt below) checks whether the goal bytes already
    // exist: an unchanged/externally-landed static file returns without touching disk.
    if (await staticFileMatches(filePath, content)) return;
    try {
      await atomicWriteFileWithRetry(filePath, content, options);
      return;
    } catch (error) {
      // Real failures (EEXIST/ENOTDIR parent-is-file, ENOSPC, ...) are never retried or swallowed.
      if (!isRetryableFsError(error)) throw error;
      // Cross-process / external-reader convergence: another writer may have landed identical bytes
      // while our rename hit a transient Windows lock. Re-read immediately after the failure.
      if (await staticFileMatches(filePath, content)) return;
      if (round >= STATIC_FILE_OUTER_RETRY_DELAYS_MS.length) throw error;
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, staticFileOuterRetryDelayMs(round)));
    }
  }
}

function enqueueStaticFileWrite(
  key: string,
  previous: InFlightStaticFile | undefined,
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const entry: InFlightStaticFile = { content, promise: Promise.resolve() };
  const predecessor = previous
    ? previous.promise.then(
        () => undefined,
        () => undefined,
      )
    : Promise.resolve();
  const run = predecessor.then(() => writeStaticFileIfNeeded(filePath, content, options));
  const tracked = run.finally(() => {
    // Never cache settled/failed promises: only the latest entry for this key may remove itself.
    if (inFlightStaticFiles.get(key) === entry) inFlightStaticFiles.delete(key);
  });
  entry.promise = tracked;
  inFlightStaticFiles.set(key, entry);
  return tracked;
}

/**
 * Ensures a static helper file exists with exactly `content`.
 *
 * Within one process, callers for the same canonical path and identical content share one
 * in-flight promise (single-flight). Different content for the same path waits for the previous
 * operation to settle before running (serialized, never concurrent writes to one target). On
 * transient rename locks (EPERM/EBUSY/EACCES), each failed round immediately re-reads the target:
 * identical landed bytes converge as success; otherwise up to 4 bounded, jittered outer retries run
 * before the final original error is rethrown (fail-closed, never caching the failed promise).
 * An already-exact file is returned without touching disk, preserving its mtime.
 */
export function ensureStaticFileAtomically(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const key = canonicalStaticFilePathKey(filePath);
  const existing = inFlightStaticFiles.get(key);
  if (existing) {
    if (existing.content === content) return existing.promise;
    return enqueueStaticFileWrite(key, existing, filePath, content, options);
  }
  return enqueueStaticFileWrite(key, undefined, filePath, content, options);
}
