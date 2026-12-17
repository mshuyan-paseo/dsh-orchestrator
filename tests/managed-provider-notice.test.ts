// B-DSH-1 (#13453): managed-provider mid-stream notice emission contract.
// Covers: timeline.plugin capability negotiation (deferred + immediate inner paths),
// supplier-switch notices with observable reason classification (failover vs config),
// auto-resume notices on the authoritative `dsh-orch:resume:` prompt anchor, silence for
// ordinary/follow-up prompts, the capability guard, and credential redaction of notice data.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnectRequest, ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider, DEFAULT_DEFERRED_CAPABILITIES } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { DSH_TIMELINE_NOTICE_KIND, DSH_TIMELINE_NOTICE_VERSION, DshTimelineNoticeSchema } from "../shared/contracts.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { waitFor } from "./helpers.ts";

interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
}

const makeFakeInner = (): FakeInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };
  return {
    inner,
    sent,
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
};

const MODEL_NAME = "deepseek-v4.1-flash-1017";

const upsertSupplier = async (store: SupplierStore, id: string, displayName: string, apiKey: string): Promise<void> => {
  const model = inferModelDefaults(MODEL_NAME);
  await store.upsertSupplier({
    supplier: {
      id,
      displayName,
      enabled: true,
      api: "openai-completions",
      baseURL: `https://${id}.invalid/v1`,
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: {},
      models: [{
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        input: model.input,
        reasoningEfforts: model.reasoningEfforts,
      }],
    },
    apiKey,
  });
};

const makeTwoSupplierStore = async (dir: string): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, "notice-providers.json"),
    secretsFilePath: join(dir, "notice-secrets.json"),
  });
  await store.load();
  await upsertSupplier(store, "tp-a", "Supplier A", "sk-notice-secret-a");
  await upsertSupplier(store, "tp-b", "Supplier B", "sk-notice-secret-b");
  return store;
};

const openInput = (requestId: string, sessionId: string, cwd: string, supplier: string): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model: JSON.stringify([supplier, MODEL_NAME]),
    settings: {},
    persist: true,
  },
});

const noticesOf = (received: ProviderEvent[]) =>
  received.filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
    event.type === "timeline.item" && event.item.type === "plugin");

/** Open a managed session on tp-a and reach ready; returns the event log. */
async function openManagedSession(
  conn: ProviderConnection,
  fake: FakeInner,
  dir: string,
  sessionId: string,
  offered: string[],
): Promise<ProviderEvent[]> {
  const received: ProviderEvent[] = [];
  conn.onEvent((event) => received.push(event));
  const requestId = `open-${sessionId}`;
  await conn.send(openInput(requestId, sessionId, dir, "tp-a"));
  await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === requestId));
  fake.emit({
    type: "session.opened",
    requestId,
    sessionId,
    capabilities: ["prompt.message", "session.configure"],
    restoration: "core",
    cwd: dir,
  });
  fake.emit({ type: "session.ready", requestId, sessionId });
  await waitFor(() => received.some((event) => event.type === "session.ready" && event.requestId === requestId));
  // Track the active supplier through the inner config report (production attribution path).
  fake.emit({
    type: "session.config",
    sessionId,
    config: {
      model: JSON.stringify(["tp-a", MODEL_NAME]),
      models: [],
      modes: [],
      thinkingOptions: [],
      controls: [],
      providerOptions: {},
    },
  });
  await waitFor(() => received.some((event) => event.type === "session.config"));
  void offered;
  return received;
}

test("B-DSH-1: deferred managed connect advertises timeline.plugin and opened capabilities carry it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-notice-cap-"));
  const proxy = new LocalUpstreamProxy();
  try {
    assert.ok((DEFAULT_DEFERRED_CAPABILITIES as readonly string[]).includes("timeline.plugin"));
    const store = await makeTwoSupplierStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "timeline.plugin"],
    });
    assert.ok(conn.capabilities.includes("timeline.plugin"));

    const received = await openManagedSession(conn, fake, dir, "sess-cap", ["timeline.plugin"]);
    const opened = received.find((event) => event.type === "session.opened");
    assert.ok(opened && opened.type === "session.opened");
    assert.ok(opened.capabilities.includes("timeline.plugin"), "wrapper-emitted notices require the session to report the capability");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-DSH-1: supplier switch after a failed turn emits one redacted failover notice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-notice-failover-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeTwoSupplierStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "timeline.plugin"],
    });
    const received = await openManagedSession(conn, fake, dir, "sess-fo", ["timeline.plugin"]);

    // A turn genuinely fails (no structured proxy failure registered: plain failed event).
    fake.emit({ type: "session.turn", sessionId: "sess-fo", turnId: "t1", state: "started" });
    fake.emit({ type: "session.turn", sessionId: "sess-fo", turnId: "t1", state: "failed", error: { message: "upstream quota exhausted" } });

    await conn.send({
      type: "session.configure",
      requestId: "cfg-fo",
      sessionId: "sess-fo",
      changes: { model: JSON.stringify(["tp-b", MODEL_NAME]) },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.configure" && input.requestId === "cfg-fo"));
    fake.emit({ type: "request.completed", requestId: "cfg-fo" });

    const notices = noticesOf(received);
    assert.equal(notices.length, 1, "exactly one notice per confirmed supplier switch");
    const item = notices[0]!.item;
    assert.equal(item.type, "plugin");
    if (item.type !== "plugin") return;
    assert.equal(item.pluginId, "dsh-orchestrator");
    assert.equal(item.kind, DSH_TIMELINE_NOTICE_KIND);
    // R18: the client loader forces addTimelineRenderer.kind through /^[a-z][a-z0-9-]*$/;
    // the emitted item must carry the plugin attribution AND a bare lowercase-hyphen kind.
    assert.ok(/^[a-z][a-z0-9-]*$/.test(item.kind), `notice kind must be a bare lowercase-hyphen id, got ${item.kind}`);
    assert.equal(item.version, DSH_TIMELINE_NOTICE_VERSION);
    const data = DshTimelineNoticeSchema.parse(item.data);
    assert.equal(data.event, "supplier_switch");
    assert.equal(data.reason, "failover");
    assert.equal(data.fromSupplier, "tp-a");
    assert.equal(data.toSupplier, "tp-b");
    assert.ok(data.summary.includes("故障转移"));
    assert.ok(data.summary.includes("tp-a"));
    assert.ok(data.summary.includes("tp-b"));
    assert.ok(Number.isFinite(Date.parse(data.at)));
    assert.equal(notices[0]!.timestamp, data.at);

    // Redaction: the whole emitted event must not carry secrets, base URLs or credential keys.
    const serialized = JSON.stringify(notices[0]);
    assert.equal(serialized.includes("sk-notice-secret"), false);
    assert.equal(serialized.includes(".invalid"), false);
    assert.equal(serialized.includes("apiKey"), false);
    assert.equal(serialized.includes("upstream quota exhausted"), false, "error text is not part of the notice");

    // A model-only change within the SAME supplier emits no additional notice.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-same",
      sessionId: "sess-fo",
      changes: { model: JSON.stringify(["tp-b", MODEL_NAME]) },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.configure" && input.requestId === "cfg-same"));
    fake.emit({ type: "request.completed", requestId: "cfg-same" });
    assert.equal(noticesOf(received).length, 1);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-DSH-1: supplier switch without a prior failure is classified as config, and a later failure re-arms failover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-notice-config-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeTwoSupplierStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "timeline.plugin"],
    });
    const received = await openManagedSession(conn, fake, dir, "sess-cfg", ["timeline.plugin"]);

    await conn.send({
      type: "session.configure",
      requestId: "cfg-1",
      sessionId: "sess-cfg",
      changes: { model: JSON.stringify(["tp-b", MODEL_NAME]) },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.configure" && input.requestId === "cfg-1"));
    fake.emit({ type: "request.completed", requestId: "cfg-1" });
    let notices = noticesOf(received);
    assert.equal(notices.length, 1);
    assert.equal(DshTimelineNoticeSchema.parse(notices[0]!.item.type === "plugin" ? notices[0]!.item.data : {}).reason, "config");

    // A successful turn clears the failure flag; a later failure re-arms failover classification.
    fake.emit({ type: "session.turn", sessionId: "sess-cfg", turnId: "t-ok", state: "started" });
    fake.emit({ type: "session.turn", sessionId: "sess-cfg", turnId: "t-ok", state: "completed" });
    fake.emit({ type: "session.turn", sessionId: "sess-cfg", turnId: "t-bad", state: "started" });
    fake.emit({ type: "session.turn", sessionId: "sess-cfg", turnId: "t-bad", state: "failed", error: { message: "rate limited" } });
    await conn.send({
      type: "session.configure",
      requestId: "cfg-2",
      sessionId: "sess-cfg",
      changes: { model: JSON.stringify(["tp-a", MODEL_NAME]) },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.configure" && input.requestId === "cfg-2"));
    fake.emit({ type: "request.completed", requestId: "cfg-2" });
    notices = noticesOf(received);
    assert.equal(notices.length, 2);
    const second = notices[1]!.item;
    assert.equal(second.type, "plugin");
    if (second.type !== "plugin") return;
    assert.equal(DshTimelineNoticeSchema.parse(second.data).reason, "failover");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-DSH-1: auto-resume anchor emits one notice; ordinary and follow-up prompts stay silent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-notice-resume-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeTwoSupplierStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "timeline.plugin"],
    });
    const received = await openManagedSession(conn, fake, dir, "sess-resume", ["timeline.plugin"]);

    const prompt = (clientMessageId: string): ProviderInput => ({
      type: "session.prompt",
      sessionId: "sess-resume",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "继续完成任务" }] },
      },
    });

    // Ordinary user prompt: no notice.
    await conn.send(prompt("user-msg-1"));
    assert.equal(noticesOf(received).length, 0);
    // Follow-up round anchor: user-driven rework, not automatic resume — no notice.
    await conn.send(prompt(`dsh-orch:followup:job-1:1:${MODEL_NAME}`));
    assert.equal(noticesOf(received).length, 0);
    // Automatic failover resume anchor: exactly one notice.
    await conn.send(prompt("dsh-orch:resume:job-1:2"));
    const notices = noticesOf(received);
    assert.equal(notices.length, 1);
    const item = notices[0]!.item;
    assert.equal(item.type, "plugin");
    if (item.type !== "plugin") return;
    const data = DshTimelineNoticeSchema.parse(item.data);
    assert.equal(data.event, "auto_resume");
    assert.equal(data.supplier, "tp-a");
    assert.ok(data.summary.includes("已自动续跑"));
    assert.ok(Number.isFinite(Date.parse(data.at)));
    assert.equal(JSON.stringify(notices[0]).includes("sk-notice-secret"), false);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-DSH-1: without timeline.plugin offered the wrapper never emits plugin notices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-notice-guard-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeTwoSupplierStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    assert.equal(conn.capabilities.includes("timeline.plugin"), false);
    const received = await openManagedSession(conn, fake, dir, "sess-guard", []);
    const opened = received.find((event) => event.type === "session.opened");
    assert.ok(opened && opened.type === "session.opened");
    assert.equal(opened.capabilities.includes("timeline.plugin"), false);

    fake.emit({ type: "session.turn", sessionId: "sess-guard", turnId: "t1", state: "failed", error: { message: "boom" } });
    await conn.send({
      type: "session.configure",
      requestId: "cfg-guard",
      sessionId: "sess-guard",
      changes: { model: JSON.stringify(["tp-b", MODEL_NAME]) },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.configure" && input.requestId === "cfg-guard"));
    fake.emit({ type: "request.completed", requestId: "cfg-guard" });
    await conn.send({
      type: "session.prompt",
      sessionId: "sess-guard",
      prompt: {
        clientMessageId: "dsh-orch:resume:job-guard:2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "继续" }] },
      },
    });
    assert.equal(noticesOf(received).length, 0, "capability guard: no plugin items without negotiation");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("B-DSH-1: immediate inner connect unions timeline.plugin when the host offers it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-notice-inner-"));
  const proxy = new LocalUpstreamProxy();
  try {
    // Non-managed mode (no supplier store): the base connect resolves within the grace window,
    // so the connection reports the inner capabilities plus the wrapper's own timeline.plugin.
    const dshHome = join(dir, ".dsh");
    const acpDir = join(dshHome, "profiles", "acp");
    await mkdir(acpDir, { recursive: true });
    await writeFile(
      join(acpDir, "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n      supplier-b:\n        baseURL: https://up2.invalid/v1\n",
      "utf8",
    );
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir: join(dir, "patches"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "timeline.plugin"],
    } as ProviderConnectRequest);
    assert.ok(conn.capabilities.includes("timeline.plugin"));
    assert.ok(conn.capabilities.includes("prompt.message"));

    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await conn.send(openInput("open-inner", "sess-inner", dir, "supplier-a"));
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-inner"));
    fake.emit({
      type: "session.opened",
      requestId: "open-inner",
      sessionId: "sess-inner",
      capabilities: ["prompt.message", "session.configure"],
      restoration: "core",
      cwd: dir,
    });
    fake.emit({ type: "session.ready", requestId: "open-inner", sessionId: "sess-inner" });
    await waitFor(() => received.some((event) => event.type === "session.ready"));
    const opened = received.find((event) => event.type === "session.opened");
    assert.ok(opened && opened.type === "session.opened");
    assert.ok(opened.capabilities.includes("timeline.plugin"));

    fake.emit({
      type: "session.config",
      sessionId: "sess-inner",
      config: {
        model: JSON.stringify(["supplier-a", MODEL_NAME]),
        models: [],
        modes: [],
        thinkingOptions: [],
        controls: [],
        providerOptions: {},
      },
    });
    await conn.send({
      type: "session.configure",
      requestId: "cfg-inner",
      sessionId: "sess-inner",
      changes: { model: JSON.stringify(["supplier-b", MODEL_NAME]) },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.configure" && input.requestId === "cfg-inner"));
    fake.emit({ type: "request.completed", requestId: "cfg-inner" });
    const notices = noticesOf(received);
    assert.equal(notices.length, 1);
    const item = notices[0]!.item;
    assert.equal(item.type, "plugin");
    if (item.type !== "plugin") return;
    const data = DshTimelineNoticeSchema.parse(item.data);
    assert.equal(data.event, "supplier_switch");
    assert.equal(data.fromSupplier, "supplier-a");
    assert.equal(data.toSupplier, "supplier-b");
    assert.equal(data.reason, "config");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});
