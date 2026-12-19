// Dispatch 65-B (C3) red baselines: R2-G2-01 in-flight RETRY cancellation, R2-G2-05 stderr maxBuffer.
// These FAIL before the fix and turn green after. Real HTTP servers / real .cmd+node process trees
// mirror the Paseo 0.22.0 SDK contract (spawnProcess/terminateProcess, openProxiedHttpRequest).
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { fetchUpstreamModels } from "../server/model-fetcher.ts";
import { execVersionWithTreeKill } from "../server/dsh-installation.ts";

const execFileAsync = promisify(execFile);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const killTree = async (pid: number) => { try { await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); } catch { /* already gone */ } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// R2-G2-01: a 502 first response triggers a retry; aborting while the RETRY is in flight must
// cancel promptly (the retry call must carry signal/isDisposed, not just the first request).
test("R2-G2-01 fetchUpstreamModels abort cancels in-flight RETRY request promptly", async () => {
  let requestCount = 0;
  let retryStartedResolve!: () => void;
  const retryStarted = new Promise<void>((r) => { retryStartedResolve = r; });
  const server: Server = createServer((_req, res) => {
    requestCount += 1;
    if (requestCount === 1) { res.writeHead(502); res.end("bad gateway"); return; }
    retryStartedResolve(); // retry arrived; never respond (hang) so only abort can end it
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const ac = new AbortController();
  const started = Date.now();
  const pending = fetchUpstreamModels({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k", timeoutMs: 6000, signal: ac.signal, retryDelayMs: 50 });
  try {
    await retryStarted; // wait until the retry request is actually in flight
    ac.abort();
    await assert.rejects(() => pending);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `retry abort must cancel promptly, took ${elapsed}ms (full timeout means signal not wired into retry)`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// R2-G2-05: stderr exceeding maxBuffer must tree-kill and reject with the maxBuffer code,
// mirroring the stdout branch (Node execFile maxBuffer covers stdout AND stderr).
test("R2-G2-05 execVersionWithTreeKill stderr over maxBuffer tree-kills and rejects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-65b-stderr-"));
  const pidFile = join(dir, "pids.json");
  const flood = join(dir, "stderr-flood.mjs");
  const stub = join(dir, "stub.cmd");
  await writeFile(flood, [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, ppid: process.ppid }));',
    'process.stderr.write("E".repeat(20000));',
    'setTimeout(() => {}, 60000);',
  ].join("\n"), "utf8");
  await writeFile(stub, `@echo off\r\nnode "%~dp0stderr-flood.mjs" "%~dp0pids.json"\r\n`, "utf8");
  let pids: { pid: number; ppid: number } | null = null;
  try {
    await assert.rejects(
      () => execVersionWithTreeKill(stub, ["--version"], { timeout: 5000, maxBuffer: 1024, env: {} }),
      (e: NodeJS.ErrnoException) => e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    );
    const p = JSON.parse(await readFile(pidFile, "utf8")) as { pid: number; ppid: number };
    pids = p;
    const deadline = Date.now() + 5000;
    while ((alive(p.pid) || alive(p.ppid)) && Date.now() < deadline) await sleep(100);
    assert.ok(!alive(p.pid), "node grandchild must be terminated after stderr overflow");
    assert.ok(!alive(p.ppid), "cmd.exe child must be terminated after stderr overflow");
  } finally {
    if (pids) { await killTree(pids.ppid); await killTree(pids.pid); }
    await rm(dir, { recursive: true, force: true });
  }
});