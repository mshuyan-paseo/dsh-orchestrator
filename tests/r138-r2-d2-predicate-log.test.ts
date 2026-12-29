// R138 r2 返工（D2 修复引入 3/4）：判定谓词必须严格 fail-closed，只认 taskkill 上下文下确凿的
// PID 不存在语义；收敛日志 reason 必须结构化提取并脱敏，绝不出现 [object Object]。
import assert from "node:assert/strict";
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
} from "./r138-harness.ts";

const SESSION_ID = "sess-r138-r2-d2";
const SUPPLIER_ID = "tp-r138";

const VALID_ALREADY_EXITED: Array<{ name: string; error: unknown }> = [
  {
    name: "English taskkill ERROR process not found",
    error: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n',
  },
  {
    name: "English taskkill no running instance reason",
    error:
      "Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process with PID 4321 could not be terminated.\r\nReason: There is no running instance of the task.\r\n",
  },
  {
    name: "Chinese localized taskkill process not found",
    error: 'Command failed: taskkill.exe /PID 4321 /T /F\n错误: 没有找到进程 "4321"。\r\n',
  },
  {
    name: "structured taskkill ProviderError message+code 255 with exact not-found",
    error: { message: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n', code: 255 },
  },
  {
    name: "structured known taskkill not-found exit code 128 in taskkill context",
    error: { message: "taskkill.exe /PID 4321 /T /F", code: 128 },
  },
];

const INVALID_MUST_NOT_SWALLOW: Array<{ name: string; error: unknown }> = [
  {
    name: "French localized access denied with 255",
    error: { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nERREUR : Accès refusé.", code: 255 },
  },
  {
    name: "German localized access denied with 255",
    error: { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nFEHLER: Zugriff verweigert.", code: 255 },
  },
  {
    name: "Japanese localized access denied with 255",
    error: { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nエラー: アクセスが拒否されました。", code: 255 },
  },
  {
    name: "taskkill Invalid argument/option with 255",
    error: { message: "taskkill.exe /PID 4321 /INVALID /T /F\nERROR: Invalid argument/option - '255'.", code: 255 },
  },
  {
    name: "bare explicit exit code 255 is not proof of a gone PID",
    error: "taskkill.exe /PID 4321 /T /F exited with code 255",
  },
  {
    name: "structured code 255 without not-found semantics",
    error: { message: "taskkill.exe /PID 4321 /T /F failed", code: 255 },
  },
  {
    name: "ordinary message Session process not found with code 1",
    error: { message: "Session process not found", code: "1" },
  },
  {
    name: "generic The process is not found with no taskkill context",
    error: "The process is not found",
  },
  {
    name: "taskkill prefix plus generic The process is not found (no PID identity)",
    error: "taskkill.exe /PID 4321 /T /F\nThe process is not found",
  },
  {
    name: "English access denied with taskkill and 255",
    error: { message: "taskkill.exe /PID 4321 /T /F exited with code 255\nERROR: Access is denied.", code: 255 },
  },
  {
    name: "timeout with taskkill context and 255",
    error: { message: "taskkill.exe /PID 4321 /T /F timed out after 5000ms (code 255)", code: 255 },
  },
  {
    name: "still running with taskkill context and 255",
    error: "taskkill.exe /PID 4321 /T /F exit code 255: process is still running",
  },
  {
    name: "taskkill exact not-found phrase contradicted by EPERM code",
    error: { message: 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.', code: "EPERM" },
  },
  {
    name: "empty/null/malformed",
    error: null,
  },
];

test("R138 r2 D2 predicate: only certain taskkill PID-not-found semantics return true; localized denial/invalid option/bare 255/generic not-found all fail closed", () => {
  const mismatches: string[] = [];
  for (const item of INVALID_MUST_NOT_SWALLOW) {
    if (isBenignTaskkillAlreadyExitedError(item.error) !== false) mismatches.push(`invalid case wrongly returned true: ${item.name}`);
  }
  for (const item of VALID_ALREADY_EXITED) {
    if (isBenignTaskkillAlreadyExitedError(item.error) !== true) mismatches.push(`valid case wrongly returned false: ${item.name}`);
  }
  assert.deepEqual(mismatches, [], `predicate mismatch(es): ${mismatches.join("; ")}`);
});

test("R138 r2 D2 log: benign convergence reason is extracted from structured ProviderError (message/code), sanitized, and never [object Object]", async (t) => {
  const infoLines: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    infoLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "warn", () => undefined);
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-r2-d2-log-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: SUPPLIER_ID });
    const failure = 'Command failed: taskkill.exe /PID 4321 /T /F\nERROR: The process "4321" not found.\r\n';
    const fake = makeFaithfulSdkInner({ closeFailures: [failure] });
    // R219 R1 M1: deterministic gone proof for the fake taskkill PID 4321 (the host PID table may
    // legitimately contain an unrelated live process with that numeric id).
    const provider = makeR138Provider({ dir, proxy, store, fake, extra: { taskkillProcessGoneProbe: () => true } });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await openAndReadyR138(conn, fake, "open-r2-log", SESSION_ID, dir, received);
    const started = infoLines.length;
    await conn.send({ type: "session.close", requestId: "close-r2-log", sessionId: SESSION_ID });
    await waitFor(() => received.some((event) => event.type === "request.completed" && event.requestId === "close-r2-log"));
    const convergenceLogs = infoLines.slice(started).filter((line) => line.includes("[dsh-orchestrator] Inner session.close"));
    assert.ok(convergenceLogs.length >= 1, `expected an inner session.close convergence log, got ${JSON.stringify(infoLines.slice(started))}`);
    for (const line of convergenceLogs) {
      assert.equal(line.includes("[object Object]"), false, `structured ProviderError was stringified as [object Object]: ${line}`);
    }
    assert.ok(
      convergenceLogs.some((line) => /taskkill/i.test(line) && /(not found|already gone|already-gone|already exited)/i.test(line)),
      `convergence log must carry the structured ProviderError message, got ${JSON.stringify(convergenceLogs)}`,
    );
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
