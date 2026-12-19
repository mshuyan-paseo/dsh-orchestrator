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