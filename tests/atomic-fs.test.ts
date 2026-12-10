/**
 * v0.4.0 归零修复 4 回归测试（DISPATCH §一.4）：atomic-fs 写盘阶段与 rename 阶段
 * 统一有界退避重试。内存化 node:fs/promises（--experimental-test-module-mocks），
 * 注入 EPERM/EBUSY/EACCES 瞬态错误，验证：
 * - writeFileImpl / fsync(open+writeFile+sync+close) / 普通 writeFile 三条写盘路径均重试；
 * - fsync 模式每次重试成对关闭句柄，不泄漏；
 * - beforeRename 仍在写盘完成后、rename 前恰好执行一次；
 * - 任何阶段最终失败都清理临时文件并原样抛出原错误；
 * - 非瞬态错误不重试。
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";

const memFiles = new Map<string, string>();
const memDirs = new Set<string>();
const counters = { open: 0, close: 0, write: 0, rename: 0, unlink: 0 };
const inject = {
  writeFailures: 0,
  writeErrorCode: "EPERM",
  renameFailures: 0,
  renameErrorCode: "EBUSY",
  openFailures: 0,
};

const errno = (code: string, op: string, p: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: simulated ${op} failure on ${p}`), { code });

function resetFs(): void {
  memFiles.clear();
  memDirs.clear();
  counters.open = 0;
  counters.close = 0;
  counters.write = 0;
  counters.rename = 0;
  counters.unlink = 0;
  inject.writeFailures = 0;
  inject.writeErrorCode = "EPERM";
  inject.renameFailures = 0;
  inject.renameErrorCode = "EBUSY";
  inject.openFailures = 0;
}

mock.module("node:fs/promises", {
  exports: {
    mkdir: async (p: string) => {
      memDirs.add(p);
    },
    writeFile: async (p: string, data: string) => {
      counters.write += 1;
      if (inject.writeFailures > 0) {
        inject.writeFailures -= 1;
        throw errno(inject.writeErrorCode, "write", p);
      }
      memFiles.set(p, data);
      memDirs.add(dirname(p));
    },
    open: async (p: string) => {
      counters.open += 1;
      if (inject.openFailures > 0) {
        inject.openFailures -= 1;
        throw errno("EPERM", "open", p);
      }
      return {
        writeFile: async (data: string) => {
          counters.write += 1;
          if (inject.writeFailures > 0) {
            inject.writeFailures -= 1;
            throw errno(inject.writeErrorCode, "write", p);
          }
          memFiles.set(p, data);
        },
        sync: async () => undefined,
        close: async () => {
          counters.close += 1;
        },
      };
    },
    rename: async (a: string, b: string) => {
      counters.rename += 1;
      if (inject.renameFailures > 0) {
        inject.renameFailures -= 1;
        throw errno(inject.renameErrorCode, "rename", a);
      }
      if (!memFiles.has(a)) throw errno("ENOENT", "rename", a);
      memFiles.set(b, memFiles.get(a)!);
      memFiles.delete(a);
      memDirs.add(dirname(b));
    },
    unlink: async (p: string) => {
      counters.unlink += 1;
      memFiles.delete(p);
    },
    chmod: async () => undefined,
  },
});

const {
  atomicWriteFileWithRetry,
  retryOnTransientFsError,
  isRetryableFsError,
  DEFAULT_FS_RETRY_DELAYS_MS,
} = await import("../server/atomic-fs.ts");

const VDIR = "C:\\virtual-atomic-fs";
const target = join(VDIR, "state.json");
const tmpPath = join(VDIR, "state.json.tmp-test");

test("修复4: default retry schedule and retryable error classification stay unchanged", () => {
  assert.deepEqual([...DEFAULT_FS_RETRY_DELAYS_MS], [40, 100, 200]);
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    assert.equal(isRetryableFsError(Object.assign(new Error("x"), { code })), true);
  }
  for (const code of ["ENOSPC", "ENOENT", "EIO"]) {
    assert.equal(isRetryableFsError(Object.assign(new Error("x"), { code })), false);
  }
  assert.equal(isRetryableFsError(null), false);
});

test("修复4: retryOnTransientFsError retries transient errors with the bounded schedule and rethrows others untouched", async () => {
  let attempts = 0;
  const result = await retryOnTransientFsError([1, 1, 1], async () => {
    attempts += 1;
    if (attempts < 3) throw errno("EPERM", "op", "p");
    return "ok";
  });
  assert.equal(result, "ok");
  assert.equal(attempts, 3);

  attempts = 0;
  const nonRetryable = errno("ENOSPC", "op", "p");
  await assert.rejects(
    () =>
      retryOnTransientFsError([1, 1, 1], async () => {
        attempts += 1;
        throw nonRetryable;
      }),
    (err: unknown) => err === nonRetryable,
  );
  assert.equal(attempts, 1, "non-retryable errors must not be retried");

  attempts = 0;
  const exhausted = errno("EACCES", "op", "p");
  await assert.rejects(
    () =>
      retryOnTransientFsError([1, 1], async () => {
        attempts += 1;
        throw exhausted;
      }),
    (err: unknown) => err === exhausted,
  );
  assert.equal(attempts, 3, "initial attempt + one per delay slot");
});

test("修复4: writeFileImpl write phase retries transient EPERM and keeps beforeRename exactly once", async () => {
  resetFs();
  let writeAttempts = 0;
  let beforeRenameCalls = 0;
  await atomicWriteFileWithRetry(target, "payload-impl", {
    tmpPath,
    retryDelaysMs: [1, 1, 1],
    beforeRename: () => {
      beforeRenameCalls += 1;
      // The temp content must already be fully written when beforeRename runs.
      assert.equal(memFiles.get(tmpPath), "payload-impl");
    },
    writeFileImpl: async (p, data) => {
      writeAttempts += 1;
      if (writeAttempts < 3) throw errno("EPERM", "write", p);
      memFiles.set(p, data);
    },
  });
  assert.equal(writeAttempts, 3);
  assert.equal(beforeRenameCalls, 1);
  assert.equal(counters.rename, 1);
  assert.equal(memFiles.get(target), "payload-impl");
  assert.equal(memFiles.has(tmpPath), false);
});

test("修复4: plain writeFile phase retries transient locks (no writeFileImpl, no fsync)", async () => {
  resetFs();
  inject.writeFailures = 2;
  await atomicWriteFileWithRetry(target, "payload-plain", { tmpPath, retryDelaysMs: [1, 1, 1] });
  assert.equal(counters.write, 3);
  assert.equal(memFiles.get(target), "payload-plain");
  assert.equal(memFiles.has(tmpPath), false);
});

test("修复4: fsync mode retries pair every opened handle with close (no descriptor leak)", async () => {
  // POSIX fsync 在 rename 后额外打开父目录句柄做一次目录 fsync（server/atomic-fs.ts），
  // Windows 没有这一步。期望句柄数按平台推导；核心不变量——每个成功打开的句柄都被
  // 恰好关闭一次——在两个平台上都显式断言，不削弱（S4 返工 1）。
  const dirFsyncHandles = process.platform === "win32" ? 0 : 1;

  // First attempt: handle.writeFile fails with EPERM; second attempt succeeds.
  resetFs();
  inject.writeFailures = 1;
  await atomicWriteFileWithRetry(target, "payload-fsync", { tmpPath, fsync: true, retryDelaysMs: [1, 1] });
  assert.equal(counters.open, 2 + dirFsyncHandles);
  assert.equal(counters.close, 2 + dirFsyncHandles, "each retried attempt must close its own handle");
  assert.equal(counters.close, counters.open, "no descriptor leak: every successful open is closed");
  assert.equal(counters.write, 2);
  assert.equal(memFiles.get(target), "payload-fsync");

  // open() itself fails transiently: retried, and only successful opens own a close.
  resetFs();
  inject.openFailures = 2;
  await atomicWriteFileWithRetry(target, "payload-open", { tmpPath, fsync: true, retryDelaysMs: [1, 1, 1] });
  assert.equal(counters.open, 3 + dirFsyncHandles);
  assert.equal(counters.close, 1 + dirFsyncHandles, "only successful opens own a close");
  assert.equal(memFiles.get(target), "payload-open");
});

test("修复4: rename phase still retries transient EBUSY/EACCES locks", async () => {
  resetFs();
  inject.renameFailures = 2;
  inject.renameErrorCode = "EBUSY";
  await atomicWriteFileWithRetry(target, "payload-rename", { tmpPath, retryDelaysMs: [1, 1, 1] });
  assert.equal(counters.rename, 3);
  assert.equal(memFiles.get(target), "payload-rename");
  assert.equal(memFiles.has(tmpPath), false);
});

test("修复4: non-retryable write failure cleans the temp file and rethrows the original error", async () => {
  resetFs();
  inject.writeFailures = 1;
  inject.writeErrorCode = "ENOSPC";
  const original = errno("ENOSPC", "write", tmpPath);
  await assert.rejects(
    () => atomicWriteFileWithRetry(target, " doomed", {
      tmpPath,
      retryDelaysMs: [1, 1, 1],
      writeFileImpl: async () => {
        throw original;
      },
    }),
    (err: unknown) => err === original,
  );
  assert.equal(counters.rename, 0);
  assert.ok(counters.unlink >= 1, "temp cleanup must run on write failure");
  assert.equal(memFiles.has(tmpPath), false);
  assert.equal(memFiles.has(target), false);
});

test("修复4: exhausted rename retries clean the temp file and rethrow the original error", async () => {
  resetFs();
  inject.renameFailures = 99;
  inject.renameErrorCode = "EACCES";
  await assert.rejects(
    () => atomicWriteFileWithRetry(target, "payload-exhaust", { tmpPath, retryDelaysMs: [1, 1] }),
    (err: unknown) => (err as NodeJS.ErrnoException).code === "EACCES",
  );
  assert.equal(counters.rename, 3, "initial + 2 delay slots");
  assert.ok(counters.unlink >= 1);
  assert.equal(memFiles.has(tmpPath), false);
  assert.equal(memFiles.has(target), false);
});

test("修复4: beforeRename failure aborts before rename, cleans temp, and propagates untouched", async () => {
  resetFs();
  const guardError = new Error("generation changed");
  await assert.rejects(
    () =>
      atomicWriteFileWithRetry(target, "payload-guard", {
        tmpPath,
        retryDelaysMs: [1],
        beforeRename: () => {
          throw guardError;
        },
      }),
    (err: unknown) => err === guardError,
  );
  assert.equal(counters.rename, 0);
  assert.ok(counters.unlink >= 1);
  assert.equal(memFiles.has(tmpPath), false);
});