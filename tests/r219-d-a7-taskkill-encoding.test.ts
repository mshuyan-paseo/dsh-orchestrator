// R219 Wave 2A D-A7 (protective, mandatory): Windows zh-CN `taskkill.exe` writes GBK/CP936
// bytes to a redirected pipe. Node's default UTF-8 decoding turns those bytes into U+FFFD
// mojibake, so a pure text predicate can never recognize "already gone" output. The fix must
// prove the target PID is objectively absent (ESRCH via process.kill(pid, 0)) and decode raw
// bytes with a GBK fallback, while never swallowing a live/EPERM target or real failure.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { isBenignTaskkillAlreadyExitedError } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import {
  connectR138Managed,
  makeFaithfulSdkInner,
  makeR138Provider,
  makeR138Store,
  openAndReadyR138,
  waitFor,
  waitForFileRemoved,
} from "./r138-harness.ts";

// Real GBK/CP936 bytes produced by zh-CN taskkill.exe:
//   错误: 没有找到进程 "999999"。\r\n
//   错误: 无法终止 PID 为 999999 的进程。\r\n原因: 没有此任务的运行实例。\r\n
const GBK_MISSING_HEX = "b4edcef33a20c3bbd3d0d5d2b5bdbdf8b3cc202239393939393922a1a30d0a";
const GBK_NO_INSTANCE_HEX =
  "b4edcef33a20cedeb7a8d6d5d6b92050494420ceaa2039393939393920b5c4bdf8b3cca1a30d0ad4add2f23a20c3bbd3d0b4cbc8cecef1b5c4d4cbd0d0cab5c0fda1a30d0a";
const SESSION_ID = "sess-r219-d-a7";
const SUPPLIER_ID = "tp-r138";

const getDeadPid = (): Promise<number> =>
  new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    const pid = child.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      reject(new Error("failed to obtain a child PID"));
      return;
    }
    child.once("error", reject);
    child.once("exit", () => resolve(pid));
  });

const gbkFixture = (hex: string, pid: number | string): string =>
  new TextDecoder("gbk").decode(Buffer.from(hex, "hex")).replaceAll("999999", String(pid));

const gbkBytesFor = (hex: string, pid: number | string): Buffer =>
  Buffer.from(Buffer.from(hex, "hex").toString("latin1").replaceAll("999999", String(pid)), "latin1");

/** Exactly what the SDK's Node execFile(..., {encoding:"utf8"}) hands to the wrapper on zh-CN Windows. */
const garbledFromGbk = (hex: string, pid: number | string): string =>
  Buffer.from(hex, "hex").toString("utf8").replaceAll("999999", String(pid));

test("R219 D-A7 predicate: U+FFFD-corrupted zh-CN taskkill output with exit code 128/255 and an ESRCH target is benign", async () => {
  const deadPid = await getDeadPid();
  assert.notEqual(deadPid, 999999, "fixture replacement expects a distinct ephemeral PID");
  const garbledMissing = garbledFromGbk(GBK_MISSING_HEX, deadPid);
  const garbledNoInstance = garbledFromGbk(GBK_NO_INSTANCE_HEX, deadPid);
  assert.ok(garbledMissing.includes("\uFFFD"), "fixture must reproduce Node UTF-8 decoding damage");
  assert.ok(garbledNoInstance.includes("\uFFFD"), "fixture must reproduce Node UTF-8 decoding damage");
  const missingMessage = `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${garbledMissing}`;
  const noInstanceMessage = `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${garbledNoInstance}`;

  // The managed-provider call sites enable liveness probing; a garbled error also enables the
  // zero-dependency default probe by itself because text matching is impossible on mojibake.
  assert.equal(isBenignTaskkillAlreadyExitedError(missingMessage), true);
  assert.equal(isBenignTaskkillAlreadyExitedError(noInstanceMessage), true);
  for (const code of [128, 255, "128", "255"]) {
    assert.equal(isBenignTaskkillAlreadyExitedError({ message: missingMessage, code }, { enableLivenessProbe: true }), true);
    assert.equal(isBenignTaskkillAlreadyExitedError({ message: noInstanceMessage, code }), true);
  }
  // Explicit injected probe proves the target is gone even for a non-garbled structured 255.
  assert.equal(
    isBenignTaskkillAlreadyExitedError(
      { message: `taskkill.exe /PID ${deadPid} /T /F failed`, code: 255 },
      { enableLivenessProbe: true, isProcessGone: (pid) => pid === deadPid },
    ),
    true,
  );
  // Raw GBK bytes (e.g. our own execFile with encoding:"buffer") decode to readable Chinese.
  assert.equal(
    isBenignTaskkillAlreadyExitedError({
      message: `Command failed: taskkill.exe /PID ${deadPid} /T /F`,
      code: 128,
      stderr: gbkBytesFor(GBK_MISSING_HEX, deadPid),
    }),
    true,
  );
  assert.equal(
    isBenignTaskkillAlreadyExitedError(
      {
        message: `Command failed: taskkill.exe /PID ${deadPid} /T /F`,
        code: 255,
        stderr: gbkBytesFor(GBK_NO_INSTANCE_HEX, deadPid),
      },
      { enableLivenessProbe: true },
    ),
    true,
  );
  // Non-garbled readable Chinese (both documented zh-CN benign shapes) keeps matching.
  assert.equal(
    isBenignTaskkillAlreadyExitedError({ message: `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${gbkFixture(GBK_MISSING_HEX, deadPid)}`, code: 128 }),
    true,
  );
  assert.equal(
    isBenignTaskkillAlreadyExitedError({ message: `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${gbkFixture(GBK_NO_INSTANCE_HEX, deadPid)}`, code: 255 }),
    true,
  );
});

test("R219 D-A7 decoder: raw taskkill bytes prefer strict UTF-8 and fall back to GBK/CP936", async () => {
  const mod = (await import("../server/taskkill.ts")) as {
    decodeTaskkillOutput?: (data: Uint8Array) => string;
  };
  assert.equal(typeof mod.decodeTaskkillOutput, "function", "taskkill output decoder must be exported");
  assert.equal(mod.decodeTaskkillOutput!(gbkBytesFor(GBK_MISSING_HEX, 999999)), '错误: 没有找到进程 "999999"。\r\n');
  assert.equal(mod.decodeTaskkillOutput!(gbkBytesFor(GBK_NO_INSTANCE_HEX, 999999)), '错误: 无法终止 PID 为 999999 的进程。\r\n原因: 没有此任务的运行实例。\r\n');
  const utf8 = Buffer.from("错误: 拒绝访问。\r\n", "utf8");
  assert.equal(mod.decodeTaskkillOutput!(utf8), "错误: 拒绝访问。\r\n");
});

test("R219 D-A7 negative adversarial: live target, EPERM/injected not-gone probe, denial, timeout and invalid options are never swallowed", async () => {
  const livePid = process.pid;
  const deadPid = await getDeadPid();
  const garbledLive = garbledFromGbk(GBK_MISSING_HEX, livePid);
  const garbledNoInstanceLive = garbledFromGbk(GBK_NO_INSTANCE_HEX, livePid);
  const garbledDead = garbledFromGbk(GBK_MISSING_HEX, deadPid);
  // The target PID is this live test process: objective ESRCH proof fails, so even an explicit
  // 128/255 exit code or garbled taskkill body must stay a real failure.
  for (const code of [128, 255]) {
    for (const body of [garbledLive, garbledNoInstanceLive]) {
      assert.equal(
        isBenignTaskkillAlreadyExitedError({ message: `Command failed: taskkill.exe /PID ${livePid} /T /F\n${body}`, code }, { enableLivenessProbe: true }),
        false,
      );
      assert.equal(isBenignTaskkillAlreadyExitedError({ message: `Command failed: taskkill.exe /PID ${livePid} /T /F\n${body}`, code }), false);
    }
  }
  // Injected EPERM / unknown probe result (false) blocks even a genuinely dead PID.
  assert.equal(
    isBenignTaskkillAlreadyExitedError(
      { message: `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${garbledDead}`, code: 255 },
      { enableLivenessProbe: true, isProcessGone: () => false },
    ),
    false,
  );
  // Structured EPERM contradicts both benign text and a gone probe.
  assert.equal(
    isBenignTaskkillAlreadyExitedError(
      { message: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.', code: "EPERM" },
      { enableLivenessProbe: true, isProcessGone: () => true },
    ),
    false,
  );
  // Readable localized denial, still-running, timeout, invalid option and non-benign code all fail closed.
  const contradictions: unknown[] = [
    { message: "taskkill.exe /PID 4321 /T /F exited with code 255\n错误: 拒绝访问。", code: 255 },
    { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nERROR: Access is denied.", code: 255 },
    { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nprocess is still running", code: 255 },
    { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nError: taskkill timed out after 5000ms (ETIMEDOUT)", code: 255 },
    { message: "taskkill.exe /PID 4321 /INVALID /T /F\nERROR: Invalid argument/option - '255'.", code: 255 },
    { message: `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${garbledDead}`, code: 1 },
    { message: `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${garbledDead}`, code: "EPERM" },
    { message: "taskkill.exe /PID 4321 /T /F exited with code 1", code: 1 },
    { message: "Session process not found", code: "1" },
    { message: "The process is not found", code: 128 },
  ];
  for (const error of contradictions) {
    assert.equal(
      isBenignTaskkillAlreadyExitedError(error, { enableLivenessProbe: true, isProcessGone: () => true }),
      false,
      `must not swallow: ${JSON.stringify(error)}`,
    );
  }
});

test("R219 D-A7 integration: garbled zh-CN already-exited close emits no stderr/warning and drives the real SDK retire retry", async (t) => {
  const deadPid = await getDeadPid();
  const warnLines: string[] = [];
  const errorLines: string[] = [];
  const infoLines: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "error", (...args: unknown[]) => {
    errorLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "info", (...args: unknown[]) => {
    infoLines.push(args.map(String).join(" "));
  });
  const dir = await mkdtemp(join(tmpdir(), "dsh-r219-d-a7-ok-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID });
    const garbled = `Command failed: taskkill.exe /PID ${deadPid} /T /F\n${garbledFromGbk(GBK_NO_INSTANCE_HEX, deadPid)}`;
    assert.ok(garbled.includes("\uFFFD"));
    const fake = makeFaithfulSdkInner({ closeFailures: [garbled] });
    const provider = makeR138Provider({ dir, proxy, store, fake });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-r219-d-a7-ok", SESSION_ID, dir, received);
    const opened = fake.sent.find((input) => input.type === "session.open");
    assert.ok(opened && opened.type === "session.open");
    const patchFilePath = opened.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchFilePath);
    const warnBefore = warnLines.length;
    const errorBefore = errorLines.length;
    const infoBefore = infoLines.length;
    const closeRequestId = "close-r219-d-a7-ok";
    await conn.send({ type: "session.close", requestId: closeRequestId, sessionId: SESSION_ID });
    await waitFor(
      () => received.some((event) => (event.type === "request.completed" || event.type === "request.failed") && event.requestId === closeRequestId),
      3000,
      "host close terminal event",
    );
    assert.equal(
      received.some((event) => event.type === "request.completed" && event.requestId === closeRequestId),
      true,
      "benign already-exited taskkill close must complete",
    );
    assert.equal(
      received.some((event) => event.type === "request.failed" && event.requestId === closeRequestId),
      false,
      "benign already-exited taskkill close must never surface request.failed",
    );
    assert.ok(received.some((event) => event.type === "session.closed" && event.sessionId === SESSION_ID));
    assert.deepEqual(fake.sessionsSnapshot(), [], "the real SDK registry entry must be retired by the internal retry");
    assert.equal(fake.closeAttempts(), 2, "one failed close + one successful SDK retire retry");
    const closeWarnings = warnLines.slice(warnBefore).filter((line) => line.includes("Inner session.close failed"));
    assert.deepEqual(closeWarnings, [], `already-exited close must not write failure warnings/stderr: ${JSON.stringify(closeWarnings)}`);
    assert.equal(errorLines.length, errorBefore, `already-exited close must not write console.error/stderr: ${JSON.stringify(errorLines.slice(errorBefore))}`);
    for (const line of infoLines.slice(infoBefore).filter((entry) => entry.includes("Inner session.close"))) {
      assert.equal(line.includes("\uFFFD"), false, `convergence info log must be readable without mojibake: ${line}`);
    }
    await waitForFileRemoved(patchFilePath);
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R219 D-A7 integration negative: a garbled taskkill failure for a live target is not swallowed and its warning/summary is readable without U+FFFD", async (t) => {
  const livePid = process.pid;
  const warnLines: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "info", () => undefined);
  const dir = await mkdtemp(join(tmpdir(), "dsh-r219-d-a7-live-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID });
    const garbled = `Command failed: taskkill.exe /PID ${livePid} /T /F\n${garbledFromGbk(GBK_MISSING_HEX, livePid)}`;
    assert.ok(garbled.includes("\uFFFD"));
    const fake = makeFaithfulSdkInner({ persistentCloseFailure: garbled });
    const provider = makeR138Provider({ dir, proxy, store, fake });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-r219-d-a7-live", SESSION_ID, dir, received);
    const warnBefore = warnLines.length;
    const closeRequestId = "close-r219-d-a7-live";
    await conn.send({ type: "session.close", requestId: closeRequestId, sessionId: SESSION_ID });
    await waitFor(
      () => received.some((event) => event.type === "request.failed" && event.requestId === closeRequestId),
      3000,
      "explicit request.failed for live target",
    );
    assert.equal(received.some((event) => event.type === "request.completed" && event.requestId === closeRequestId), false);
    const failed = received.find(
      (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
        event.type === "request.failed" && event.requestId === closeRequestId,
    );
    assert.ok(failed);
    assert.match(failed.error.message, /taskkill/i);
    assert.equal(failed.error.message.includes("\uFFFD"), false, "host-facing failure summary must not contain replacement mojibake");
    const warning = warnLines.slice(warnBefore).find((line) => line.includes("Inner session.close failed") && line.includes(SESSION_ID));
    assert.ok(warning, `expected explicit close failure warning, got: ${JSON.stringify(warnLines.slice(warnBefore))}`);
    assert.match(warning!, /taskkill/i);
    assert.equal(warning!.includes("\uFFFD"), false, `warning must be readable without replacement mojibake: ${warning}`);
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R219 D-A7 launcher: generated taskkill invocation requests raw bytes for GBK decoding and checks PID liveness before reporting benign already-exited", async () => {
  const { DSH_LAUNCHER_SOURCE } = await import("../server/dsh-launcher.ts");
  assert.match(DSH_LAUNCHER_SOURCE, /execFile\("taskkill\.exe"[\s\S]{0,240}encoding:\s*"buffer"/);
  assert.match(DSH_LAUNCHER_SOURCE, /function decodeTaskkillOutput\(/);
  assert.match(DSH_LAUNCHER_SOURCE, /function isTaskkillProcessGone\(/);
});
