// R138 r2 返工（D4 必修缺陷｜提前释放旧密钥）：打开预算超时且已 dispatch 时，内层会话尚未确认终止，
// 不得在 cleanupOpenFailure 释放 pinned secrets；startAutoClose 期间内层迟到的 session.runtime_failed
// 仍必须用旧密钥/旧秘密头集合脱敏，直到确认终止后才释放且不泄漏内存引用。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import {
  connectR138Managed,
  makeFakeInner,
  makeR138Provider,
  makeR138Store,
  openInputR138,
  waitFor,
  type FakeInner,
} from "./r138-harness.ts";

const SUPPLIER_ID = "tp-r138";
const SESSION_ID = "sess-r138-r2-d4";
const OLD_KEY = "PinnedLegacyKeyR2D4Alpha9";
const OLD_HEADER = "PinnedHeaderLegacyR2D4Beta";
const NEW_KEY = "PinnedRotatedKeyR2D4Gamma";
const NEW_HEADER = "PinnedHeaderRotatedR2D4Delta";

test("R138 r2 D4: open-budget timeout after dispatch keeps pinned secrets through startAutoClose so a late inner session.runtime_failed is redacted; released only on confirmed termination", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  t.mock.method(console, "info", () => undefined);
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-r2-d4-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID, apiKey: OLD_KEY, headers: { "X-Auth-Token": OLD_HEADER } });
    const fake: FakeInner = makeFakeInner();
    const provider = makeR138Provider({ dir, proxy, store, fake, extra: { openSetupTimeoutMs: 400, startupSummaryThresholdMs: 20 } });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // Dispatch session.open: the route is registered/pinned with OLD key/header, but inner never
    // sends opened/ready, so the end-to-end open budget expires while the inner child is unconfirmed.
    await conn.send(openInputR138("open-r2-d4", SESSION_ID, dir));
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-r2-d4"), 2000, "open dispatched");
    assert.ok(proxy.getActivePinnedSecrets().includes(OLD_KEY));
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_KEY));

    // Rotate supplier secrets while the dispatched generation is still alive.
    const existing = store.getDocument().suppliers.find((supplier) => supplier.id === SUPPLIER_ID)!;
    await store.upsertSupplier({ supplier: { ...existing, headers: { "X-Auth-Token": NEW_HEADER } }, apiKey: NEW_KEY });
    assert.equal(Object.values(store.getSecretsSnapshot()).includes(OLD_KEY), false, "store current secret is rotated to NEW");
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_KEY), "old key stays pinned before timeout");
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_HEADER), "old header stays pinned before timeout");

    // Budget timeout settles the open as failed and starts auto-close. The inner session is NOT
    // confirmed gone yet: its pinned secrets must remain retained for any late inner event.
    await waitFor(
      () => received.some((event) => event.type === "request.failed" && event.requestId === "open-r2-d4"),
      3000,
      "open budget failure",
    );
    await waitFor(
      () => fake.sent.some((input) => input.type === "session.close" && input.sessionId === SESSION_ID),
      2000,
      "auto-close session.close dispatched",
    );
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_KEY), "timeout cleanup must NOT release old key before inner termination is confirmed");
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_HEADER), "timeout cleanup must NOT release old header before inner termination is confirmed");
    assert.ok(store.getRedactionSecretsSnapshot().includes(OLD_KEY));
    assert.ok(store.getRedactionSecretsSnapshot().includes(OLD_HEADER));

    // Late inner runtime failure arrives while startAutoClose is still awaiting confirmation.
    fake.emit({
      type: "session.runtime_failed",
      sessionId: SESSION_ID,
      error: { message: `late runtime failure echoed ${OLD_KEY} and ${OLD_HEADER} after timeout` },
    });
    await waitFor(
      () => received.some((event) => event.type === "session.runtime_failed" && event.sessionId === SESSION_ID),
      2000,
      "late runtime_failed forwarded to host",
    );
    const late = received.find(
      (event): event is Extract<ProviderEvent, { type: "session.runtime_failed" }> =>
        event.type === "session.runtime_failed" && event.sessionId === SESSION_ID,
    );
    assert.ok(late);
    assert.equal(late.error.message.includes(OLD_KEY), false, `late runtime_failed leaked rotated-out old API key: ${late.error.message}`);
    assert.equal(late.error.message.includes(OLD_HEADER), false, `late runtime_failed leaked rotated-out old header: ${late.error.message}`);
    assert.ok(late.error.message.includes("[REDACTED]"), `late runtime_failed must carry redaction marker: ${late.error.message}`);

    // The late runtime_failed is the confirmed terminal for this generation: only now are the
    // pinned secrets released, with no lingering store/proxy/redaction entries.
    await waitFor(() => store.getPinnedSecretsSnapshot().length === 0, 2000, "pins released after confirmed termination");
    assert.deepEqual(store.getPinnedSecretsSnapshot(), []);
    assert.deepEqual(proxy.getActivePinnedSecrets(), []);
    const after = store.getRedactionSecretsSnapshot();
    assert.equal(after.includes(OLD_KEY), false, "old key must be released after confirmed termination");
    assert.equal(after.includes(OLD_HEADER), false, "old header must be released after confirmed termination");
    assert.ok(after.includes(NEW_KEY), "current rotated key remains protected");
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
