// R138 D4（242-DO，建议安全纵深）：供应商密钥轮换/清除后，活动路由创建时钉住的旧密钥
// 在整个路由生命周期内持续参与错误/日志脱敏；路由全部真正注销后引用释放，不无限累积。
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
  openAndReadyR138,
  openInputR138,
  sleep,
  waitFor,
  waitForFileRemoved,
} from "./r138-harness.ts";

const SUPPLIER_ID = "tp-r138";
// Deliberately plain, sub-32-char secrets: the generic shared redactor cannot mask them by shape,
// so protection must come from the pinned known-secret set.
const OLD_KEY = "PinnedLegacyKeyR138A9";
const OLD_HEADER = "PinnedHeaderLegacyR138B";
const NEW_KEY = "PinnedRotatedKeyR138C";
const NEW_HEADER = "PinnedHeaderRotatedR138D";

const timelineErrorId = (sessionId: string): ProviderEvent => ({
  type: "timeline.item",
  sessionId,
  item: { type: "error", id: `err-${sessionId}`, message: `upstream rejected credential ${OLD_KEY} with header ${OLD_HEADER} for ${sessionId}` },
});

const getTimelineErrorText = (received: ProviderEvent[], sessionId: string): string => {
  const event = [...received]
    .reverse()
    .find((candidate) => candidate.type === "timeline.item" && candidate.item.type === "error" && candidate.item.id === `err-${sessionId}`);
  assert.ok(event && event.type === "timeline.item" && event.item.type === "error", `timeline error event for ${sessionId} missing`);
  return event.item.message;
};

const assertScrubbed = (text: string, label: string): void => {
  assert.equal(text.includes(OLD_KEY), false, `${label}: rotated-out API key leaked: ${text}`);
  assert.equal(text.includes(OLD_HEADER), false, `${label}: rotated-out secret header leaked: ${text}`);
  assert.ok(text.includes("[REDACTED]"), `${label}: expected redaction placeholder: ${text}`);
};

test("R138 D4 rotation lifecycle: old key/header stay redacted while any route pinned them, survive closing one route, and are released once all routes close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-d4-rotate-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID, apiKey: OLD_KEY, headers: { "X-Auth-Token": OLD_HEADER } });
    const fake = makeFakeInner();
    const provider = makeR138Provider({ dir, proxy, store, fake });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await openAndReadyR138(conn, fake, "open-a", "sess-d4-a", dir, received);
    await openAndReadyR138(conn, fake, "open-b", "sess-d4-b", dir, received);
    assert.equal(fake.sent.filter((input) => input.type === "session.open").length, 2);

    // Rotate the supplier key and its secret header while both routes remain alive.
    const existing = store.getDocument().suppliers.find((supplier) => supplier.id === SUPPLIER_ID)!;
    await store.upsertSupplier({
      supplier: { ...existing, headers: { "X-Auth-Token": NEW_HEADER } },
      apiKey: NEW_KEY,
    });
    assert.equal(store.getSecretsSnapshot()[SUPPLIER_ID], NEW_KEY);
    assert.equal(Object.values(store.getSecretsSnapshot()).includes(OLD_KEY), false, "current store only knows the rotated key");

    // An error routed through the still-live session must scrub the old pinned credentials.
    fake.emit(timelineErrorId("sess-d4-b"));
    await waitFor(() => received.some((event) => event.type === "timeline.item" && event.item.type === "error" && event.item.id === "err-sess-d4-b"));
    assertScrubbed(getTimelineErrorText(received, "sess-d4-b"), "active route after rotation");
    assert.ok(proxy.getActivePinnedSecrets().includes(OLD_KEY), "active route must pin its apiKey");
    assert.ok(proxy.getActivePinnedSecrets().includes(OLD_HEADER), "active route must pin its secret-bearing header");
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_KEY));
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_HEADER));
    const currentRedactionSet = store.getRedactionSecretsSnapshot();
    assert.ok(currentRedactionSet.includes(NEW_KEY), "current rotated key is protected");
    assert.ok(currentRedactionSet.includes(OLD_KEY), "rotated-out key must stay pinned for active routes");
    assert.ok(currentRedactionSet.includes(OLD_HEADER), "rotated-out secret header must stay pinned for active routes");

    // Close route A. Route B still pins both old values, so they must remain protected.
    await conn.send({ type: "session.close", requestId: "close-d4-a", sessionId: "sess-d4-a" });
    await waitFor(() => fake.sent.some((input) => input.type === "session.close" && input.requestId === "close-d4-a"));
    fake.emit({ type: "session.closed", sessionId: "sess-d4-a" });
    fake.emit({ type: "request.completed", requestId: "close-d4-a" });
    await waitFor(() => received.some((event) => event.type === "session.closed" && event.sessionId === "sess-d4-a"));
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_KEY), "old key stays pinned while route B is still active");
    assert.ok(store.getPinnedSecretsSnapshot().includes(OLD_HEADER), "old header stays pinned while route B is still active");
    assert.ok(proxy.getActivePinnedSecrets().includes(OLD_KEY), "route B still pins the old key");

    fake.emit(timelineErrorId("sess-d4-b"));
    await sleep(20);
    assert.equal(received.filter((event) => event.type === "timeline.item" && event.item.type === "error" && event.item.id === "err-sess-d4-b").length, 2);
    assertScrubbed(getTimelineErrorText(received, "sess-d4-b"), "remaining active route after sibling close");

    // Close the last route: the reference count reaches zero and every pinned slot is released.
    await conn.send({ type: "session.close", requestId: "close-d4-b", sessionId: "sess-d4-b" });
    await waitFor(() => fake.sent.some((input) => input.type === "session.close" && input.requestId === "close-d4-b"));
    fake.emit({ type: "session.closed", sessionId: "sess-d4-b" });
    fake.emit({ type: "request.completed", requestId: "close-d4-b" });
    await waitFor(() => received.some((event) => event.type === "session.closed" && event.sessionId === "sess-d4-b"));
    await waitFor(() => store.getPinnedSecretsSnapshot().length === 0, 2000, "store pinned secrets released");
    assert.deepEqual(store.getPinnedSecretsSnapshot(), []);
    assert.deepEqual(proxy.getActivePinnedSecrets(), []);
    const afterClose = store.getRedactionSecretsSnapshot();
    assert.equal(afterClose.includes(OLD_KEY), false, "old key must not accumulate after all routes closed");
    assert.equal(afterClose.includes(OLD_HEADER), false, "old header must not accumulate after all routes closed");
    assert.ok(afterClose.includes(NEW_KEY), "current store key remains protected after release");
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R138 D4 clear lifecycle: clearing the stored key/header keeps old values protected on the active route and releases them after route close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-d4-clear-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID, apiKey: OLD_KEY, headers: { "X-Auth-Token": OLD_HEADER } });
    const fake = makeFakeInner();
    const provider = makeR138Provider({ dir, proxy, store, fake });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-clear", "sess-d4-clear", dir, received);

    const existing = store.getDocument().suppliers.find((supplier) => supplier.id === SUPPLIER_ID)!;
    await store.upsertSupplier({ supplier: { ...existing, headers: {} }, clearApiKey: true });
    assert.equal(store.getSecretsSnapshot()[SUPPLIER_ID], undefined, "stored key cleared");
    assert.deepEqual(store.getDocument().suppliers.find((supplier) => supplier.id === SUPPLIER_ID)!.headers, {}, "stored secret header cleared");

    fake.emit(timelineErrorId("sess-d4-clear"));
    await waitFor(() => received.some((event) => event.type === "timeline.item" && event.item.type === "error" && event.item.id === "err-sess-d4-clear"));
    assertScrubbed(getTimelineErrorText(received, "sess-d4-clear"), "active route after clear");
    assert.ok(store.getRedactionSecretsSnapshot().includes(OLD_KEY), "cleared key remains pinned while route active");
    assert.ok(store.getRedactionSecretsSnapshot().includes(OLD_HEADER), "cleared header remains pinned while route active");

    await conn.send({ type: "session.close", requestId: "close-d4-clear", sessionId: "sess-d4-clear" });
    await waitFor(() => fake.sent.some((input) => input.type === "session.close" && input.requestId === "close-d4-clear"));
    fake.emit({ type: "session.closed", sessionId: "sess-d4-clear" });
    fake.emit({ type: "request.completed", requestId: "close-d4-clear" });
    await waitFor(() => store.getPinnedSecretsSnapshot().length === 0 && proxy.getActivePinnedSecrets().length === 0);
    const afterClose = store.getRedactionSecretsSnapshot();
    assert.equal(afterClose.includes(OLD_KEY), false);
    assert.equal(afterClose.includes(OLD_HEADER), false);
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R138 D4 open-failure log: a route that pinned the old key then fails after rotation logs only redacted text and still releases pins after cleanup", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-d4-log-"));
  const proxy = new LocalUpstreamProxy();
  const warnLines: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "info", () => undefined);
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID, apiKey: OLD_KEY, headers: { "X-Auth-Token": OLD_HEADER } });
    let rejectOpen!: (error: Error) => void;
    const openGate = new Promise<void>((_resolve, reject) => {
      rejectOpen = reject;
    });
    const fake = makeFakeInner({
      onSend: async (input) => {
        if (input.type === "session.open") await openGate;
      },
    });
    const provider = makeR138Provider({ dir, proxy, store, fake });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await conn.send(openInputR138("open-d4-log", "sess-d4-log", dir));
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-d4-log"));
    // Route is registered and pinned BEFORE inner.session.open is dispatched; rotate right now.
    const existing = store.getDocument().suppliers.find((supplier) => supplier.id === SUPPLIER_ID)!;
    await store.upsertSupplier({ supplier: { ...existing, headers: { "X-Auth-Token": NEW_HEADER } }, apiKey: NEW_KEY });
    rejectOpen(new Error(`dial failed with rotated-out credential ${OLD_KEY} and header ${OLD_HEADER}`));
    await waitFor(() => received.some((event) => event.type === "request.failed" && event.requestId === "open-d4-log"));
    const failed = received.find(
      (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
        event.type === "request.failed" && event.requestId === "open-d4-log",
    );
    assert.ok(failed);
    assertScrubbed(failed.error.message, "open failure event");
    await waitFor(() => warnLines.some((line) => line.includes("session open failed") && line.includes("sessionId=sess-d4-log")), 2000, "open failure warning");
    const failureWarning = warnLines.find((line) => line.includes("session open failed") && line.includes("sessionId=sess-d4-log"))!;
    assert.equal(failureWarning.includes(OLD_KEY), false, `open failure log leaked old key: ${failureWarning}`);
    assert.equal(failureWarning.includes(OLD_HEADER), false, `open failure log leaked old header: ${failureWarning}`);
    assert.ok(failureWarning.includes("[REDACTED]"), `open failure log must keep redaction marker: ${failureWarning}`);
    // The generation is finalized after the log: pin count and route table return to empty.
    await waitFor(() => store.getPinnedSecretsSnapshot().length === 0 && proxy.getActivePinnedSecrets().length === 0);
    const open = fake.sent.find((input) => input.type === "session.open");
    assert.ok(open && open.type === "session.open");
    const patchFilePath = open.config.env.DSH_ORCH_PATCH_FILE!;
    await waitForFileRemoved(patchFilePath);
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
