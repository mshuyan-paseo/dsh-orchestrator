import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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
