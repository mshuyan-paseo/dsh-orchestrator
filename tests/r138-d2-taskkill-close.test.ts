// R138 D2（242-DO，建议修复）：owner.kind === "close" 的进程树关闭仅在 taskkill 明确表明目标已退出
// （退出码 255 / 进程不存在且非权限拒绝、非超时、非仍存活）时归一为已关闭并继续清理；
// 权限拒绝、超时、非 255 失败必须保留显式报错与告警。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  sleep,
  waitFor,
  waitForFileRemoved,
  type FakeInnerOptions,
} from "./r138-harness.ts";

const SESSION_ID = "sess-r138-d2";
const SUPPLIER_ID = "tp-r138";

interface OpenCase {
  dir: string;
  proxy: LocalUpstreamProxy;
  received: ProviderEvent[];
  fake: ReturnType<typeof makeFakeInner>;
  conn: Awaited<ReturnType<typeof connectR138Managed>>;
  patchFilePath: string;
  cleanup: () => Promise<void>;
}

const openCase = async (fakeOptions: FakeInnerOptions = {}): Promise<OpenCase> => {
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
    const fake = makeFakeInner(fakeOptions);
    const provider = makeR138Provider({ dir, proxy, store, fake });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-r138-d2", SESSION_ID, dir, received);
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

const sendCloseAndEmitFailure = async (c: OpenCase, closeRequestId: string, message: string): Promise<void> => {
  await c.conn.send({ type: "session.close", requestId: closeRequestId, sessionId: SESSION_ID });
  await waitFor(
    () => c.fake.sent.some((input) => input.type === "session.close" && input.requestId === closeRequestId),
    2000,
    "inner session.close",
  );
  c.fake.emit({ type: "request.failed", requestId: closeRequestId, error: { message } });
  await sleep(20);
};

const ALREADY_GONE_SHAPES: Array<{ name: string; message: string }> = [
  {
    name: "taskkill exit 255 / process not found",
    message: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n',
  },
  {
    name: "explicit exit code 255",
    message: "taskkill.exe /PID 4321 /T /F exited with code 255",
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
  for (const shape of ALREADY_GONE_SHAPES) {
    const c = await openCase();
    try {
      const closeRequestId = "close-r138-d2-ok";
      await sendCloseAndEmitFailure(c, closeRequestId, shape.message);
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
      // Resource cleanup must continue exactly like a confirmed close: patch file removed from disk.
      await waitForFileRemoved(c.patchFilePath);
      assert.equal(c.fake.closeCount(), 0, `${shape.name}: underlying logical connection must stay open`);
    } finally {
      await c.cleanup();
    }
  }
});

test("R138 D2 positive: a direct inner.send(session.close) rejection carrying an already-exited taskkill error also converges through owner.kind=close", async () => {
  const c = await openCase({
    onSend: async (input) => {
      if (input.type === "session.close") {
        throw new Error('Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n');
      }
    },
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
];

test("R138 D2 negative: permission denial, timeout, EPERM, non-255 and still-alive failures are never swallowed; explicit error + warning preserved and cleanup not faked", async (t) => {
  const warnLines: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "info", () => undefined);
  for (const shape of MUST_NOT_SWALLOW) {
    const c = await openCase();
    try {
      const closeRequestId = "close-r138-d2-bad";
      const before = warnLines.length;
      await sendCloseAndEmitFailure(c, closeRequestId, shape.message);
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
      // The close failed: the patched generation stays routable for an explicit retry, so the patch remains.
      await sleep(30);
      assert.ok((await readFile(c.patchFilePath, "utf8")).length > 0, `${shape.name}: failed close must keep the patch file for retry`);
      const warnings = warnLines.slice(before);
      assert.ok(
        warnings.some((line) => line.includes("Inner session.close failed") && line.includes(SESSION_ID)),
        `${shape.name}: an explicit sanitized warning must be logged, got ${JSON.stringify(warnings)}`,
      );
    } finally {
      await c.cleanup();
    }
  }
});
