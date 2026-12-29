/**
 * S4 P2-3 回归：本地目录 forceRefresh 的有界超时/abort 预算。
 *
 * 修复前：localCatalogProvider 分支的 forceRefresh 直接 await providers.refresh，
 * 无 waitForCaller 预算；refresh RPC 挂起会无界楔住 dispatchJob 的目录获取。
 * 本用例注入永不 settle 的 refresh：修复前挂死（测试超时失败），修复后按预算返回本地快照。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";

const SNAPSHOT: RawProviderModel[] = [{ id: '["localsupplier","local-model"]', label: "local-model" }];

function hangingRefreshApi(onRefresh?: () => void): PaseoApi {
  return {
    providers: {
      refresh: () => {
        onRefresh?.();
        return new Promise(() => undefined);
      },
      listModels: async () => ({ models: [] }),
    },
  } as unknown as PaseoApi;
}

test(
  "local forceRefresh returns the snapshot within the caller budget when providers.refresh hangs",
  { timeout: 10_000 },
  async () => {
    const cache = new ModelCatalogCache(0, { localCatalogProvider: () => ({ models: SNAPSHOT }) });
    let refreshStarted = false;
    const startedAt = Date.now();
    const result = await cache.getModels(hangingRefreshApi(() => { refreshStarted = true; }), {
      forceRefresh: true,
      timeoutMs: 80,
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(refreshStarted, "refresh must have been attempted");
    assert.ok(elapsed < 2_000, `bounded wait expected, took ${elapsed}ms`);
    assert.equal(result.error, null);
    assert.deepEqual(result.models, SNAPSHOT, "the local snapshot stays authoritative");
  },
);

test(
  "local forceRefresh honors an already-aborted caller signal without waiting for refresh",
  { timeout: 10_000 },
  async () => {
    const cache = new ModelCatalogCache(0, { localCatalogProvider: () => ({ models: SNAPSHOT }) });
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();
    const result = await cache.getModels(hangingRefreshApi(), {
      forceRefresh: true,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    assert.ok(Date.now() - startedAt < 1_000, "aborted caller must not wait");
    assert.deepEqual(result.models, SNAPSHOT);
  },
);

test("local forceRefresh still returns the snapshot when refresh rejects (existing honesty)", async () => {
  const cache = new ModelCatalogCache(0, { localCatalogProvider: () => ({ models: SNAPSHOT }) });
  const api = {
    providers: {
      refresh: async () => {
        throw new Error("daemon refresh failed");
      },
      listModels: async () => ({ models: [] }),
    },
  } as unknown as PaseoApi;
  const result = await cache.getModels(api, { forceRefresh: true, timeoutMs: 1_000 });
  assert.equal(result.error, null);
  assert.deepEqual(result.models, SNAPSHOT);
});
