import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types.ts";
import { ModelCatalogCache } from "../server/models.ts";

/**
 * Dispatch 44-Y / B1-3: the catalog-refresh callback must not silently swallow a
 * synchronous throw. Failures are logged with a redacted, length-capped message and
 * throttled by failure count (first failure, then every 10th); a successful callback
 * resets the streak. The catalog result itself is unaffected either way.
 */

function fakePaseo(): PaseoApi {
  return {
    providers: {
      listModels: async () => ({ models: [{ id: '["tp1","m1"]', label: "m1" }] }),
    },
  } as unknown as PaseoApi;
}

async function captureWarn(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

test("a throwing catalog-refresh callback is logged once with a capped message and does not break the catalog", async () => {
  const cache = new ModelCatalogCache(0, {
    onCatalogRefreshed: () => {
      throw new Error("callback boom " + "x".repeat(400));
    },
  });
  const lines = await captureWarn(async () => {
    const result = await cache.getModels(fakePaseo());
    assert.equal(result.models.length, 1, "catalog result must survive the callback throw");
    assert.equal(result.error, null);
  });
  assert.equal(lines.length, 1, "first failure logs exactly one line");
  assert.ok(lines[0]!.includes("[dsh-orchestrator]"), "module prefix");
  assert.ok(lines[0]!.includes("callback boom"), "error message included");
  assert.ok(lines[0]!.length <= 320, "message must be length-capped");
  assert.ok(!lines[0]!.includes("x".repeat(300)), "long message truncated");
});

test("repeated callback failures are throttled by failure count (first, then every 10th)", async () => {
  const cache = new ModelCatalogCache(0, {
    onCatalogRefreshed: () => {
      throw new Error("persistent boom");
    },
  });
  const lines = await captureWarn(async () => {
    for (let i = 0; i < 10; i += 1) {
      cache.invalidate();
      await cache.getModels(fakePaseo());
    }
  });
  assert.equal(lines.length, 2, "10 consecutive failures log at #1 and #10 only");
  assert.ok(lines[1]!.includes("10"), "the throttled line carries the failure count");
});

test("callback failure log redacts Bearer secrets before the 200-char cap", async () => {
  const secret = "sk-live-SECRET1234567890abcdef";
  const cache = new ModelCatalogCache(0, {
    onCatalogRefreshed: () => {
      throw new Error(`upstream rejected Authorization: Bearer ${secret} while refreshing`);
    },
  });
  const lines = await captureWarn(async () => {
    const result = await cache.getModels(fakePaseo());
    assert.equal(result.models.length, 1, "catalog result must survive the callback throw");
  });
  assert.equal(lines.length, 1, "first failure logs exactly one line");
  assert.ok(!lines[0]!.includes(secret), "Bearer secret must never reach the log");
  // 144-A：共享凭据规则把 Authorization 整值（含 Bearer 前缀与令牌）统一遮为 [REDACTED]，不再保留 Bearer 字样。
  assert.ok(lines[0]!.includes("Authorization: [REDACTED]"), "Authorization/Bearer token replaced with the shared redaction marker");
  assert.ok(lines[0]!.length <= 320, "message still length-capped after redaction");
});

test("a successful callback resets the failure streak", async () => {
  let fail = true;
  const cache = new ModelCatalogCache(0, {
    onCatalogRefreshed: () => {
      if (fail) throw new Error("boom again");
    },
  });
  const lines = await captureWarn(async () => {
    await cache.getModels(fakePaseo()); // failure #1 -> log
    fail = false;
    cache.invalidate();
    await cache.getModels(fakePaseo()); // success -> reset
    fail = true;
    cache.invalidate();
    await cache.getModels(fakePaseo()); // failure #1 again -> log
  });
  assert.equal(lines.length, 2, "failure after a success logs again as a first failure");
});
