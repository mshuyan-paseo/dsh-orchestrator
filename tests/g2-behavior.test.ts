// Dispatch 51-B red baselines (behavioral, existing public API): G2-1 orphan grandchild,
// G2-4 abort-listener accumulation, G2-5 in-flight cancellation. These FAIL before the fix.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getEventListeners } from "node:events";
import test from "node:test";
import { execVersionWithTreeKill, fetchDshDistTags } from "../server/dsh-installation.ts";
import { fetchUpstreamModels } from "../server/model-fetcher.ts";

const execFileAsync = promisify(execFile);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const killTree = async (pid: number) => { try { await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); } catch { /* already gone */ } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// G2-1: a hung `dsh --version` behind a .cmd must not leave the node grandchild (or cmd child) alive.
test("G2-1 inspect timeout tree-kills cmd child and node grandchild (no orphan)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-g2-"));
  const pidFile = join(dir, "pids.json");
  const hang = join(dir, "hang.mjs");
  const stub = join(dir, "stub.cmd");
  await writeFile(hang, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify({ pid: process.pid, ppid: process.ppid }));\nsetTimeout(() => {}, 60000);\n`, "utf8");
  await writeFile(stub, `@echo off\r\nnode "%~dp0hang.mjs" "%~dp0pids.json"\r\n`, "utf8");
  let pids: { pid: number; ppid: number } | null = null;
  try {
    await assert.rejects(() => execVersionWithTreeKill(stub, ["--version"], { timeout: 1500, env: {} }), (e: NodeJS.ErrnoException) => e.code === "ETIMEDOUT");
    const p = JSON.parse(await readFile(pidFile, "utf8")) as { pid: number; ppid: number };
    pids = p;
    // terminateProcess (taskkill /T) is async; under parallel load allow a bounded grace window.
    const deadline = Date.now() + 5000;
    while ((alive(p.pid) || alive(p.ppid)) && Date.now() < deadline) await sleep(100);
    assert.ok(!alive(p.pid), "node grandchild must be terminated after probe timeout");
    assert.ok(!alive(p.ppid), "cmd.exe child must be terminated after probe timeout");
  } finally {
    if (pids) { await killTree(pids.ppid); await killTree(pids.pid); }
    await rm(dir, { recursive: true, force: true });
  }
});

// G2-4: repeated whole-request timeouts on ONE long-lived signal must not accumulate abort listeners.
test("G2-4 fetchDshDistTags overall timeout removes its abort listener (no accumulation)", async () => {
  const server: Server = createServer(() => { /* never respond */ });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const ac = new AbortController();
  try {
    for (let i = 0; i < 6; i += 1) {
      await assert.rejects(() => fetchDshDistTags(ac.signal, { url: `http://127.0.0.1:${port}/x`, env: {}, timeoutMs: 120 }));
    }
    assert.equal(getEventListeners(ac.signal, "abort").length, 0, "timeout path must detach its abort listener");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// G2-5: aborting mid-flight must cancel the outbound request promptly (not wait the full timeout).
test("G2-5 fetchUpstreamModels abort cancels in-flight request promptly", async () => {
  const server: Server = createServer(() => { /* never respond */ });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const ac = new AbortController();
  const started = Date.now();
  const pending = fetchUpstreamModels({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k", timeoutMs: 4000, signal: ac.signal, retryDelayMs: 0 });
  setTimeout(() => ac.abort(), 100).unref();
  try {
    await assert.rejects(() => pending);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `abort must cancel promptly, took ${elapsed}ms`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
