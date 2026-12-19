// Dispatch 27 regression for the shared local-daemon-connection module.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DaemonNotReadyError,
  NoLocalAddressError,
  assertResolutionReady,
  resolveLocalDaemonCandidates,
  strictOwnerValidator,
} from "../server/local-daemon-connection.ts";
import { resolveLocalDaemonEndpoint } from "../server/local-daemon.ts";

async function makeHome(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-conn-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const writePid = (home: string, obj: unknown) => writeFile(join(home, "paseo.pid"), JSON.stringify(obj), "utf8");
const writeConfig = (home: string, listen: string) =>
  writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen } }), "utf8");

test("multi-listen config is comma-split when pid.listen is null (cage restart)", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: null });
  await writeConfig(home, "127.0.0.1:6767,127.0.0.1:6768");
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "ready");
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
  assert.deepEqual(r.candidates, ["127.0.0.1:6767", "127.0.0.1:6768"]);
  assert.equal((await resolveLocalDaemonEndpoint(home)).endpoint, "127.0.0.1:6767");
});

test("pid.listen null with no config is not-ready (wait), not a config error", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: null });
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "not-ready");
  assert.throws(() => assertResolutionReady(r), DaemonNotReadyError);
});

test("non-loopback listen is rejected as no-address with the loopback boundary message", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: "192.168.1.5:6767" });
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "no-address");
  assert.throws(() => assertResolutionReady(r), NoLocalAddressError);
  await assert.rejects(() => resolveLocalDaemonEndpoint(home), /Only loopback/);
});

test("owner IPC takes priority over loopback listen (strict validator)", async (t) => {
  const home = await makeHome(t);
  const BS = String.fromCharCode(92);
  const pipe = BS + BS + "." + BS + "pipe" + BS + "paseo-owner-abc";
  await writePid(home, { ownerEndpoint: pipe, listen: "127.0.0.1:6767" });
  const r = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  assert.equal(r.owner?.address, pipe);
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
  const resolved = await resolveLocalDaemonEndpoint(home);
  assert.equal(resolved.isOwnerIpc, true);
  assert.equal(resolved.endpoint, pipe);
  assert.equal(resolved.fallbackListen, "127.0.0.1:6767");
});

test("missing pid and config default to 127.0.0.1:6767", async (t) => {
  const home = await makeHome(t);
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "ready");
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
});

// Dispatch 34-S5: COMPAT(legacySupervisorOwnerEndpoint) — a ≤0.21.6 supervisor
// keeps paseo.pid without ownerEndpoint while the 0.22.0 worker publishes
// worker-owner-endpoint.json. Adoption is fail-closed (supervisorPid + serverId
// match, worker alive, same local-IPC validation); TCP fallback stays intact.
const COMPAT_PIPE = "\\\\.\\pipe\\paseo-owner-compat-abc";
const COMPAT_PID = { pid: 4242, serverId: "srv-compat", listen: "127.0.0.1:6767" };
const COMPAT_RECORD = {
  pid: 99991,
  supervisorPid: 4242,
  serverId: "srv-compat",
  ownerEndpoint: COMPAT_PIPE,
  startedAt: "2026-12-19T00:00:00.000Z",
};
const writeRecord = (home: string, obj: unknown) =>
  writeFile(join(home, "worker-owner-endpoint.json"), JSON.stringify(obj), "utf8");
const alive = { isProcessAlive: () => true };

test("compat record adopted when pid has listen but no ownerEndpoint; pid ownerEndpoint wins", async (t) => {
  const home = await makeHome(t);
  await writePid(home, COMPAT_PID);
  await writeRecord(home, COMPAT_RECORD);
  const r = resolveLocalDaemonCandidates(home, strictOwnerValidator, alive);
  assert.equal(r.readiness, "ready");
  assert.equal(r.owner?.address, COMPAT_PIPE);
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
  // The real (non-injected) liveness probe accepts this running process.
  await writeRecord(home, { ...COMPAT_RECORD, pid: process.pid });
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator).owner?.address, COMPAT_PIPE);
  // paseo.pid ownerEndpoint takes precedence over the compat record.
  await writePid(home, { ...COMPAT_PID, ownerEndpoint: "\\\\.\\pipe\\paseo-owner-pid" });
  const r2 = resolveLocalDaemonCandidates(home, strictOwnerValidator, alive);
  assert.equal(r2.owner?.address, "\\\\.\\pipe\\paseo-owner-pid");
});

test("compat record with mismatched supervisorPid/serverId or a dead worker is ignored", async (t) => {
  const home = await makeHome(t);
  await writePid(home, COMPAT_PID);
  await writeRecord(home, { ...COMPAT_RECORD, supervisorPid: 1 });
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner, null);
  await writeRecord(home, { ...COMPAT_RECORD, serverId: "srv-other" });
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner, null);
  await writeRecord(home, COMPAT_RECORD);
  const dead = resolveLocalDaemonCandidates(home, strictOwnerValidator, { isProcessAlive: () => false });
  assert.equal(dead.owner, null);
  assert.equal(dead.fallbackListen, "127.0.0.1:6767");
});

test("remote/invalid record endpoints and malformed records are never dialed", async (t) => {
  const home = await makeHome(t);
  await writePid(home, COMPAT_PID);
  for (const ownerEndpoint of ["\\\\other-host\\pipe\\paseo", "192.168.1.5:6767", "pipe://a/b"]) {
    await writeRecord(home, { ...COMPAT_RECORD, ownerEndpoint });
    const r = resolveLocalDaemonCandidates(home, strictOwnerValidator, alive);
    assert.equal(r.owner, null);
    assert.equal(r.fallbackListen, "127.0.0.1:6767");
  }
  const { startedAt: _startedAt, ...noStartedAt } = COMPAT_RECORD;
  await writeRecord(home, noStartedAt);
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner, null);
  await writeRecord(home, { ...COMPAT_RECORD, pid: "99991" });
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner, null);
});

test("no supervisor pid/serverId or listen:null in paseo.pid never adopts the compat record", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: "127.0.0.1:6767" });
  await writeRecord(home, COMPAT_RECORD);
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner, null);
  await writePid(home, { pid: 4242, serverId: "srv-compat", listen: null });
  assert.equal(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner, null);
});
