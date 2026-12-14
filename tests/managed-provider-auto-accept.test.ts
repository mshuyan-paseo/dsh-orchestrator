/**
 * v0.7.3 regressions (DISPATCH-C4 §四):
 * 1. opening-phase auto_accept race: a pure auto_accept configure confirmed while the session is
 *    still `opening` (base connect suspended) must survive openSetup's asynchronous resumption —
 *    the record is initialized from input.config at creation and never re-derived afterwards.
 * 2. applyLocalAutoAccept for a closed/unknown session fails honestly (request.failed), instead of
 *    reporting request.completed for a session that does not exist.
 * 3. prepareConfigure strips an all-null providerOptions cleanup patch (PR #13199 shape) so a pure
 *    auto_accept toggle settles locally without forwarding meaningless null options to the inner
 *    ACP; a mixed patch (any non-null value) still passes through.
 *
 * Deterministic: the opening window is held open by a manually-resolved base connect promise
 * (connectGraceMs injected tiny so provider.connect degrades to the deferred handshake); no
 * sleeps race the setup. The inner double follows the SDK contract (opened+ready before config).
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";

const waitFor = async (predicate: () => boolean, timeoutMs = 6000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};

const MODEL = '["supplier-a","deepseek-v4.1-flash-1017"]';

function makeInner() {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => { sent.push(input); },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };
  return { inner, sent, emit: (event: ProviderEvent) => { for (const l of listeners) l(event); } };
}

async function makeFixture(t: { after: (fn: () => Promise<void>) => void }, connect: () => Promise<ProviderConnection>) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-aa-race-"));
  const proxy = new LocalUpstreamProxy();
  const dshHome = join(dir, ".dsh");
  const acpDir = join(dshHome, "profiles", "acp");
  const patchDir = join(dir, "patches");
  await mkdir(acpDir, { recursive: true });
  await writeFile(
    join(acpDir, "cordis.patch.yml"),
    `- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n      supplier-b:\n        baseURL: https://up2.invalid/v1\n`,
    "utf8",
  );
  const provider = createManagedDshProvider({
    proxy,
    dshHome,
    patchDir,
    connectGraceMs: 20,
    startupTimeoutMs: 30_000,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DeepSeek Harness (Managed)",
      connect: async () => connect(),
    }),
  });
  const conn = await provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure", "permission"],
  });
  const received: ProviderEvent[] = [];
  conn.onEvent((event) => received.push(event));
  t.after(async () => {
    await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, conn, received };
}

function openInput(dir: string, sessionId: string, requestId: string, autoAccept: boolean): ProviderInput {
  return {
    type: "session.open",
    requestId,
    sessionId,
    history: "skip",
    config: {
      cwd: dir,
      env: {},
      mcpServers: {},
      model: MODEL,
      settings: {},
      providerOptions: { auto_accept: autoAccept },
      persist: true,
    },
  };
}

function configEvent(sessionId: string): ProviderEvent {
  return {
    type: "session.config",
    sessionId,
    config: { model: MODEL, models: [], modes: [], thinkingOptions: [], controls: [], providerOptions: {} },
  };
}

function permissionEvent(sessionId: string, id: string): ProviderEvent {
  return {
    type: "session.permission",
    sessionId,
    request: {
      id,
      name: "shell",
      kind: "tool",
      actions: [{ id: "allow-once", label: "Allow once", behavior: "allow" }],
    },
  };
}

test("opening-phase auto_accept false→true survives the async openSetup resumption", async (t) => {
  const { inner, sent, emit } = makeInner();
  let resolveConnect!: (conn: ProviderConnection) => void;
  const connectPromise = new Promise<ProviderConnection>((resolve) => { resolveConnect = resolve; });
  const { dir, conn, received } = await makeFixture(t, () => connectPromise);

  await conn.send(openInput(dir, "sess-1", "req-open", false));
  // The record exists (phase opening) while openSetup is suspended at ensureInner().
  await conn.send({
    type: "session.configure",
    requestId: "req-aa",
    sessionId: "sess-1",
    changes: { providerOptions: { auto_accept: true } },
  });
  assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "req-aa"),
    "the pure toggle settles locally during opening");
  assert.equal(sent.length, 0, "nothing reaches the inner ACP before the connect resolves");

  resolveConnect(inner);
  await waitFor(() => sent.some((i) => i.type === "session.open"));
  emit({ type: "session.opened", requestId: "req-open", sessionId: "sess-1", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
  emit({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });
  emit(configEvent("sess-1"));

  const cfg = received.find((e) => e.type === "session.config");
  assert.ok(cfg && cfg.type === "session.config");
  assert.equal(cfg.config.providerOptions?.auto_accept, true,
    "the confirmed opening-phase toggle must not be overwritten by the original open config");

  // Runtime proof: a permission is auto-approved only when record.autoAccept is true.
  const before = received.length;
  emit(permissionEvent("sess-1", "perm-1"));
  await waitFor(() => sent.some((i) => i.type === "session.permission"));
  assert.equal(received.length, before, "the permission is swallowed, not surfaced");
  const reply = sent.find((i) => i.type === "session.permission");
  assert.ok(reply && reply.type === "session.permission");
  assert.equal(reply.response.selectedActionId, "allow-once");
});

test("opening-phase auto_accept true→false survives the async openSetup resumption", async (t) => {
  const { inner, sent, emit } = makeInner();
  let resolveConnect!: (conn: ProviderConnection) => void;
  const connectPromise = new Promise<ProviderConnection>((resolve) => { resolveConnect = resolve; });
  const { dir, conn, received } = await makeFixture(t, () => connectPromise);

  await conn.send(openInput(dir, "sess-1", "req-open", true));
  await conn.send({
    type: "session.configure",
    requestId: "req-aa",
    sessionId: "sess-1",
    changes: { providerOptions: { auto_accept: false } },
  });
  assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "req-aa"));

  resolveConnect(inner);
  await waitFor(() => sent.some((i) => i.type === "session.open"));
  emit({ type: "session.opened", requestId: "req-open", sessionId: "sess-1", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
  emit({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });
  emit(configEvent("sess-1"));

  const cfg = received.find((e) => e.type === "session.config");
  assert.ok(cfg && cfg.type === "session.config");
  assert.equal(cfg.config.providerOptions?.auto_accept, false,
    "the opening-phase off toggle must survive; the initial true from input.config must not win");

  // Runtime proof: with autoAccept false the permission surfaces to the host UI.
  emit(permissionEvent("sess-1", "perm-1"));
  await waitFor(() => received.some((e) => e.type === "session.permission" && e.request.id === "perm-1"));
});

test("a pure auto_accept configure for an unknown/closed session fails instead of completing", async (t) => {
  const { inner } = makeInner();
  const { conn, received } = await makeFixture(t, async () => inner);

  await conn.send({
    type: "session.configure",
    requestId: "req-ghost",
    sessionId: "ghost-session",
    changes: { providerOptions: { auto_accept: true } },
  });
  const failed = received.find((e) => e.type === "request.failed" && e.requestId === "req-ghost");
  assert.ok(failed && failed.type === "request.failed", "an empty session must not report success");
  assert.match(failed.error.message, /不存在或已关闭/);
  assert.ok(!received.some((e) => e.type === "request.completed" && e.requestId === "req-ghost"));
});

test("an all-null providerOptions cleanup patch settles locally with the auto_accept toggle", async (t) => {
  const { inner, sent, emit } = makeInner();
  const { dir, conn, received } = await makeFixture(t, async () => inner);

  await conn.send(openInput(dir, "sess-1", "req-open", false));
  emit({ type: "session.opened", requestId: "req-open", sessionId: "sess-1", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
  emit({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });
  emit(configEvent("sess-1"));
  const sentBefore = sent.length;

  // PR #13199 shape: auto_accept plus only-null cleanup keys.
  await conn.send({
    type: "session.configure",
    requestId: "req-cleanup",
    sessionId: "sess-1",
    changes: { providerOptions: { auto_accept: true, stale_option: null, another_stale: null } },
  });
  assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "req-cleanup"));
  assert.equal(sent.length, sentBefore, "null cleanup keys must not be forwarded to the inner ACP");
  const cfgs = received.filter((e) => e.type === "session.config");
  const last = cfgs.at(-1);
  assert.ok(last && last.type === "session.config");
  assert.equal(last.config.providerOptions?.auto_accept, true);
});

test("a mixed providerOptions patch (non-null value present) still forwards to the inner ACP", async (t) => {
  const { inner, sent, emit } = makeInner();
  const { dir, conn, received } = await makeFixture(t, async () => inner);

  await conn.send(openInput(dir, "sess-1", "req-open", false));
  emit({ type: "session.opened", requestId: "req-open", sessionId: "sess-1", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
  emit({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });
  const sentBefore = sent.length;

  await conn.send({
    type: "session.configure",
    requestId: "req-mixed",
    sessionId: "sess-1",
    changes: { providerOptions: { auto_accept: true, real_option: "keep", stale_option: null } },
  });
  const forwarded = sent.slice(sentBefore).find((i) => i.type === "session.configure");
  assert.ok(forwarded && forwarded.type === "session.configure", "a real option change must reach the inner");
  assert.equal(Object.hasOwn(forwarded.changes.providerOptions ?? {}, "auto_accept"), false,
    "auto_accept stays plugin-managed even in a mixed patch");
  assert.equal(forwarded.changes.providerOptions?.real_option, "keep");
  assert.equal(forwarded.changes.providerOptions?.stale_option, null, "mixed patches keep their null keys");
  emit({ type: "request.completed", requestId: "req-mixed" });
  assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "req-mixed"));
});

test("an all-null cleanup patch during opening also settles locally (no inner noise)", async (t) => {
  const { inner, sent, emit } = makeInner();
  let resolveConnect!: (conn: ProviderConnection) => void;
  const connectPromise = new Promise<ProviderConnection>((resolve) => { resolveConnect = resolve; });
  const { dir, conn, received } = await makeFixture(t, () => connectPromise);

  await conn.send(openInput(dir, "sess-1", "req-open", false));
  await conn.send({
    type: "session.configure",
    requestId: "req-cleanup-opening",
    sessionId: "sess-1",
    changes: { providerOptions: { auto_accept: true, stale_option: null } },
  });
  assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "req-cleanup-opening"));
  assert.equal(sent.length, 0);

  resolveConnect(inner);
  await waitFor(() => sent.some((i) => i.type === "session.open"));
  emit({ type: "session.opened", requestId: "req-open", sessionId: "sess-1", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
  emit({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });
  emit(configEvent("sess-1"));
  const cfg = received.find((e) => e.type === "session.config");
  assert.ok(cfg && cfg.type === "session.config");
  assert.equal(cfg.config.providerOptions?.auto_accept, true);
});