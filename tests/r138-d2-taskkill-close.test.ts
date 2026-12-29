// R138 D2（242-DO + r2 返工）：owner.kind === "close" 的进程树关闭仅在真实 taskkill 明确表明 PID 已不存在
// （且非权限拒绝/超时/仍存活/非法参数/其他退出码）时归一为已关闭并驱动内层 SDK 会话真正退役；
// 权限拒绝、超时、本地化拒绝、非确凿 255、非法参数、仍存活必须保留显式报错与告警。
//
// r2: 替身改为 makeFaithfulSdkInner，忠实维护真实 @getpaseo/plugin@0.22.4 的 inner state.sessions
// 注册表：close 操作抛错时保留注册（后续同 id session.open 必须 Session already exists），只有真正
// 成功的 session.close 才删除注册并依次发 session.closed/request.completed。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  waitForFileRemoved,
  type FaithfulSdkInner,
  type FaithfulSdkInnerOptions,
} from "./r138-harness.ts";

const SESSION_ID = "sess-r138-d2";
const SUPPLIER_ID = "tp-r138";

interface OpenCase {
  dir: string;
  proxy: LocalUpstreamProxy;
  received: ProviderEvent[];
  fake: FaithfulSdkInner;
  conn: Awaited<ReturnType<typeof connectR138Managed>>;
  patchFilePath: string;
  cleanup: () => Promise<void>;
}

const openCase = async (fakeOptions: FaithfulSdkInnerOptions = {}): Promise<OpenCase> => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-d2-"));
  const proxy = new LocalUpstreamProxy();
  let conn: OpenCase["conn"] | null = null;
  const cleanup = async () => {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID });
    const fake = makeFaithfulSdkInner(fakeOptions);
    // R219 R1 M1: the fake taskkill PID 4321 is not tied to the host PID table; inject deterministic
    // ESRCH proof for cases that simulate an already-exited target (negative cases still fail on their
    // explicit denial/timeout/still-alive/255 evidence before any probe).
    const provider = makeR138Provider({ dir, proxy, store, fake, extra: { taskkillProcessGoneProbe: () => true } });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-r138-d2", SESSION_ID, dir, received);
    assert.deepEqual(fake.sessionsSnapshot(), [SESSION_ID], "faithful inner registers the opened session");
    const open = fake.sent.find((input) => input.type === "session.open");
    assert.ok(open && open.type === "session.open");
    const patchFilePath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchFilePath, "managed overlay must reserve a patch file");
    await readFile(patchFilePath!, "utf8");
    return { dir, proxy, received, fake, conn, patchFilePath: patchFilePath!, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
};

const sendClose = async (c: OpenCase, closeRequestId: string): Promise<void> => {
  await c.conn.send({ type: "session.close", requestId: closeRequestId, sessionId: SESSION_ID });
  await waitFor(
    () => c.fake.sent.some((input) => input.type === "session.close" && input.requestId === closeRequestId),
    2000,
    "inner session.close dispatch",
  );
};

const ALREADY_GONE_SHAPES: Array<{ name: string; message: string }> = [
  {
    name: "taskkill process not found",
    message: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n',
  },
  {
    name: "no running instance of the task",
    message:
      "Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process with PID 4321 could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
  },
  {
    name: "localized taskkill not-found",
    message: 'Command failed: taskkill.exe /PID 4321 /T /F\n错误: 没有找到进程 "4321"。\r\n',
  },
];

test("R138 D2 positive: owner.kind=close normalizes explicit already-exited taskkill failures to closed and completes every cleanup step", async () => {
  for (const [index, shape] of ALREADY_GONE_SHAPES.entries()) {
    // First session.close operation fails exactly like the real SDK taskkill race (registry stays);
    // the retry driven by the wrapper succeeds through the real SDK retire path.
    const c = await openCase({ closeFailures: [shape.message] });
    try {
      const closeRequestId = `close-r138-d2-ok-${index}`;
      await sendClose(c, closeRequestId);
      await waitFor(
        () => c.received.some((event) => event.type === "request.completed" && event.requestId === closeRequestId),
        2000,
        `request.completed for ${shape.name}`,
      );
      assert.equal(
        c.received.some((event) => event.type === "request.failed" && event.requestId === closeRequestId),
        false,
        `${shape.name}: benign already-exited taskkill must not surface as request.failed`,
      );
      assert.ok(
        c.received.some((event) => event.type === "session.closed" && event.sessionId === SESSION_ID),
        `${shape.name}: host must receive session.closed`,
      );
      // R2: the inner SDK registry must really lose the session id, not just the wrapper map.
      assert.deepEqual(c.fake.sessionsSnapshot(), [], `${shape.name}: inner SDK state.sessions must be retired`);
      assert.equal(c.fake.closeAttempts(), 2, `${shape.name}: one failed close + one successful SDK retire retry`);
      assert.equal(
        c.received.some((event) => event.type === "request.completed" && event.requestId.startsWith("dsh-orch-retire-close-")),
        false,
        `${shape.name}: internal SDK-retire request ids must never leak to the host`,
      );
      await waitForFileRemoved(c.patchFilePath);
      assert.equal(c.fake.closeCount(), 0, `${shape.name}: underlying logical connection must stay open`);
      // The same inner connection + same sessionId must be openable again immediately.
      await openAndReadyR138(c.conn, c.fake, `reopen-r138-d2-${index}`, SESSION_ID, c.dir, c.received);
      assert.deepEqual(c.fake.sessionsSnapshot(), [SESSION_ID], `${shape.name}: same-id reopen registers a fresh SDK session`);
    } finally {
      await c.cleanup();
    }
  }
});

test("R138 D2 positive: a direct inner.send(session.close) rejection carrying an already-exited taskkill error also converges through owner.kind=close", async () => {
  const c = await openCase({
    rejectCloseSends: 1,
    rejectCloseMessage: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n',
  });
  try {
    const closeRequestId = "close-r138-d2-direct";
    await c.conn.send({ type: "session.close", requestId: closeRequestId, sessionId: SESSION_ID }).catch(() => undefined);
    await waitFor(
      () => c.received.some((event) => event.type === "request.completed" && event.requestId === closeRequestId),
      2000,
      "request.completed after direct rejection",
    );
    assert.equal(c.received.some((event) => event.type === "request.failed" && event.requestId === closeRequestId), false);
    await waitForFileRemoved(c.patchFilePath);
    assert.deepEqual(c.fake.sessionsSnapshot(), [], "direct-send rejection path must still drive the SDK retire to completion");
    assert.equal(c.fake.closeAttempts(), 1);
    await openAndReadyR138(c.conn, c.fake, "reopen-r138-d2-direct", SESSION_ID, c.dir, c.received);
    assert.deepEqual(c.fake.sessionsSnapshot(), [SESSION_ID]);
  } finally {
    await c.cleanup();
  }
});

const MUST_NOT_SWALLOW: Array<{ name: string; message: string; evidence: RegExp }> = [
  {
    name: "access denied",
    message:
      "Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process with PID 4321 could not be terminated.\r\nReason: Access is denied.\r\n",
    evidence: /Access is denied/,
  },
  {
    name: "access denied even when exit code 255 is also present",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255: ERROR: Access is denied (ERROR_ACCESS_DENIED)",
    evidence: /Access is denied|ERROR_ACCESS_DENIED/,
  },
  {
    name: "bare explicit exit code 255 without PID-not-found semantics",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255",
    // Shared path redaction masks the `/PID ...` tail; the taskkill command identity stays visible
    // and the wrapper must still forward an explicit request.failed instead of faking success.
    evidence: /taskkill\.exe/,
  },
  {
    name: "French localized access denied with 255",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255\nERREUR : Accès refusé.",
    evidence: /Accès refusé/,
  },
  {
    name: "German localized access denied with 255",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255\nFEHLER: Zugriff verweigert.",
    evidence: /Zugriff verweigert/,
  },
  {
    name: "Japanese localized access denied with 255",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255\nエラー: アクセスが拒否されました。",
    evidence: /アクセスが拒否されました/,
  },
  {
    name: "taskkill invalid argument/option with 255",
    message: "taskkill.exe /PID 4321 /INVALID /T /F\nERROR: Invalid argument/option - '255'.",
    evidence: /Invalid argument\/option/,
  },
  {
    name: "timeout",
    message: "Command failed: taskkill.exe /PID 4321 /T /F\nError: taskkill timed out after 5000ms (ETIMEDOUT)",
    evidence: /timed out|ETIMEDOUT/,
  },
  {
    name: "EPERM permission failure",
    message: "taskkill.exe /PID 4321 /T /F failed: EPERM operation not permitted",
    evidence: /EPERM|not permitted/,
  },
  {
    name: "generic non-255 taskkill failure",
    message:
      "Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process with PID 4321 could not be terminated.\r\nReason: This process can only be terminated forcefully.\r\n",
    evidence: /could not be terminated|forcefully/,
  },
  {
    name: "ambiguous could-not-be-terminated with exit 255 but no no-running-instance reason",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255\nERROR: The process with PID 4321 could not be terminated.",
    evidence: /could not be terminated/,
  },
  {
    name: "process still alive",
    message: "taskkill.exe /PID 4321 /T /F exit code 255: process is still running and did not terminate",
    evidence: /still running|did not terminate/,
  },
  {
    name: "Session process not found with code 1 and no taskkill context",
    message: "Session process not found",
    evidence: /Session process not found/,
  },
];

test("R138 D2 negative: permission denial, timeout, EPERM, non-255 and still-alive failures are never swallowed; explicit error + warning preserved and cleanup not faked", async (t) => {
  const warnLines: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "info", () => undefined);
  for (const [index, shape] of MUST_NOT_SWALLOW.entries()) {
    const c = await openCase({ persistentCloseFailure: shape.message });
    try {
      const closeRequestId = `close-r138-d2-bad-${index}`;
      const before = warnLines.length;
      await sendClose(c, closeRequestId);
      await waitFor(
        () => c.received.some((event) => event.type === "request.failed" && event.requestId === closeRequestId),
        2000,
        `request.failed for ${shape.name}`,
      );
      const failed = c.received.find(
        (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
          event.type === "request.failed" && event.requestId === closeRequestId,
      );
      assert.ok(failed);
      assert.match(failed.error.message, shape.evidence, `${shape.name}: original failure evidence must stay visible`);
      assert.equal(
        c.received.some((event) => event.type === "request.completed" && event.requestId === closeRequestId),
        false,
        `${shape.name}: must not be reported as completed`,
      );
      assert.equal(
        c.received.some((event) => event.type === "session.closed" && event.sessionId === SESSION_ID),
        false,
        `${shape.name}: must not synthesize session.closed`,
      );
      // No internal retire retry may be issued for a non-benign failure.
      await sleep(30);
      assert.equal(c.fake.closeAttempts(), 1, `${shape.name}: non-benign failure must not trigger SDK retire retries`);
      assert.deepEqual(c.fake.sessionsSnapshot(), [SESSION_ID], `${shape.name}: SDK still owns the live session`);
      // The close failed: the patched generation stays routable for an explicit retry, so the patch remains.
      assert.ok((await readFile(c.patchFilePath, "utf8")).length > 0, `${shape.name}: failed close must keep the patch file for retry`);
      const warnings = warnLines.slice(before);
      assert.ok(
        warnings.some((line) => line.includes("Inner session.close failed") && line.includes(SESSION_ID)),
        `${shape.name}: an explicit sanitized warning must be logged, got ${JSON.stringify(warnings)}`,
      );
      assert.equal(warnings.some((line) => line.includes("[object Object]")), false, `${shape.name}: warning reason must not be [object Object]`);
    } finally {
      await c.cleanup();
    }
  }
});
