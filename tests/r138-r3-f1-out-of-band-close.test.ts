// R138 r3 F1（修复引入）：良性 taskkill 失败后处于首次 0ms 内部退役重试等待窗口时，若 out-of-band
// session.runtime_failed / session.closed 抢在 timer 前到达并确认终态，必须清理 timer 与 CloseRetireState，
// 并按单次语义补齐原宿主 close requestId 的 request.completed（不重复发 session.closed）。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import {
  connectR138Managed,
  makeFaithfulSdkInner,
  makeR138Provider,
  makeR138Store,
  openAndReadyR138,
  sleep,
  waitFor,
} from "./r138-harness.ts";

const SESSION_ID = "sess-r138-r3-f1";
const SUPPLIER_ID = "tp-r138";
const TASKILL_NOT_FOUND = 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n';

const runOutOfBandRace = async (variant: "runtime_failed" | "session.closed"): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-r3-f1-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID });
    const fake = makeFaithfulSdkInner({
      closeFailures: [TASKILL_NOT_FOUND],
      afterCloseFailure: (innerFake) => {
        // Executed synchronously inside the fake's first failed close microtask AFTER the wrapper
        // handled request.failed and armed its 0ms internal-retire timer, but BEFORE that timer fires.
        if (variant === "runtime_failed") {
          innerFake.emit({
            type: "session.runtime_failed",
            sessionId: SESSION_ID,
            error: { message: "out-of-band runtime failure before first internal retire attempt" },
          });
        } else {
          innerFake.emit({ type: "session.closed", sessionId: SESSION_ID });
        }
      },
    });
    // R219 R1 M1: deterministic gone proof for the fake taskkill PID 4321 so the 0ms retire window
    // outcome does not depend on whether the host happens to own that numeric PID.
    const provider = makeR138Provider({ dir, proxy, store, fake, extra: { taskkillProcessGoneProbe: () => true } });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-r3-f1", SESSION_ID, dir, received);

    const originalCloseId = "close-r3-f1";
    await conn.send({ type: "session.close", requestId: originalCloseId, sessionId: SESSION_ID });
    await waitFor(
      () => received.some((event) => event.type === "request.completed" && event.requestId === originalCloseId),
      1000,
      `original host close completion after out-of-band ${variant}`,
    );
    // Let any stale 0ms timer fire if it was not cancelled; no internal retry may be dispatched.
    await sleep(40);
    assert.equal(fake.closeAttempts(), 1, "out-of-band terminal must cancel the 0ms internal retire timer before it sends");
    assert.equal(
      fake.sent.some((input) => input.type === "session.close" && input.requestId.startsWith("dsh-orch-retire-close-")),
      false,
      "no internal retire request may be dispatched after out-of-band confirmation",
    );
    assert.equal(
      received.filter((event) => event.type === "request.completed" && event.requestId === originalCloseId).length,
      1,
      "original host close must complete exactly once",
    );
    assert.equal(
      received.some((event) => event.type === "request.failed" && event.requestId === originalCloseId),
      false,
      "original host close must not report failure after out-of-band confirmation",
    );
    assert.equal(
      received.some((event) => event.type === "request.completed" && event.requestId.startsWith("dsh-orch-retire-close-")),
      false,
      "internal retire request ids must never leak",
    );
    const closedEvents = received.filter((event) => event.type === "session.closed" && event.sessionId === SESSION_ID);
    if (variant === "session.closed") {
      assert.equal(closedEvents.length, 1, "out-of-band session.closed must be forwarded exactly once (no duplicate)");
    } else {
      assert.equal(closedEvents.length, 0, "runtime_failed confirmation must not synthesize a duplicate session.closed");
      assert.equal(
        received.filter((event) => event.type === "session.runtime_failed" && event.sessionId === SESSION_ID).length,
        1,
        "the out-of-band runtime_failed must be forwarded exactly once",
      );
    }
    assert.deepEqual(store.getPinnedSecretsSnapshot(), [], "confirmed close releases pinned secrets");
    assert.deepEqual(proxy.getActivePinnedSecrets(), [], "confirmed close releases proxy routes");
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
};

test("R138 r3 F1: out-of-band session.runtime_failed during the 0ms retire window completes the original host close exactly once without duplicate session.closed", async (t) => {
  t.mock.method(console, "info", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  await runOutOfBandRace("runtime_failed");
});

test("R138 r3 F1: out-of-band session.closed during the 0ms retire window completes the original host close exactly once without duplicate session.closed", async (t) => {
  t.mock.method(console, "info", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  await runOutOfBandRace("session.closed");
});
