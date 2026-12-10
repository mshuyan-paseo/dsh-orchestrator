/**
 * S4 P2-3 回归：managed-provider close() 的 activeInner 路径有界超时。
 *
 * 修复前：activeInner 存在时 `await closeInnerOnce(activeInner)` 无超时 race，
 * 底层 inner.close() 挂起会无界阻塞插件卸载（inFlight 路径已有 2s race，不对称）。
 * 本用例注入永不 settle 的 inner.close：修复前挂死（测试超时失败），修复后 ~2s 完成清理。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";

test(
  "close() completes cleanup within the bounded 2s ceiling when activeInner.close never settles",
  { timeout: 15_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-close-budget-"));
    const proxy = new LocalUpstreamProxy();
    let processFinished = false;
    let closeStarted = false;
    try {
      const provider = createManagedDshProvider({
        proxy,
        dshHome: join(dir, ".dsh"),
        patchDir: join(dir, "patches"),
        onProcessFinished: () => {
          processFinished = true;
        },
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "fake",
          connect: async (): Promise<ProviderConnection> => ({
            version: 1,
            capabilities: ["prompt.message", "session.configure", "permission"],
            send: async (_input: ProviderInput) => undefined,
            onEvent: (_listener: (event: ProviderEvent) => void) => () => undefined,
            // 永不 settle：模拟底层 SDK close 挂起。
            close: () => {
              closeStarted = true;
              return new Promise<void>(() => undefined);
            },
          }),
        }),
      });

      const conn = await provider.connect({
        launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
        versions: [1],
        capabilities: ["prompt.message", "session.configure", "permission"],
      });

      const startedAt = Date.now();
      await conn.close();
      const elapsed = Date.now() - startedAt;

      assert.ok(closeStarted, "inner.close must have been attempted");
      assert.ok(elapsed < 5_000, `close() must be bounded by the 2s race, took ${elapsed}ms`);
      assert.ok(processFinished, "finishCleanup must run even when inner.close hangs");
      // 二次 close 幂等。
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);