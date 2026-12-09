/**
 * v0.4.0 归零修复 2（deferred prompt.image 能力对齐 + 每会话请求级图片预检）
 * 与修复 1 托管侧（session.persistence 静态能力、恢复失败诚实边界）回归测试。
 *
 * 使用真实 SupplierStore + LocalUpstreamProxy + 假内层连接（严格遵守 SDK 事件契约），
 * 全部临时目录隔离，无外部网络请求，不触碰真实 ~/.dsh。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ProviderConnectRequest,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import {
  createManagedDshProvider,
  DEFAULT_DEFERRED_CAPABILITIES,
  hasAnyImageCapableManagedModel,
} from "../server/managed-provider.ts";
import { findEnabledManagedModel, resolveEffectiveManagedModel } from "../server/dsh-patch.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset } from "../shared/suppliers.ts";

const waitFor = async (cond: () => boolean, timeoutMs = 4000, stepMs = 10): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};

interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
  openError: Error | null;
}

const makeFakeInner = (): FakeInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const fake: FakeInner = {
    sent,
    openError: null,
    emit: (event) => {
      for (const l of listeners) l(event);
    },
    inner: {
      version: 1,
      capabilities: ["prompt.message", "session.configure", "permission"],
      send: async (input: ProviderInput) => {
        sent.push(input);
        if (fake.openError && input.type === "session.open") throw fake.openError;
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close: async () => undefined,
    },
  };
  return fake;
};

async function makeStore(
  dir: string,
  models: Array<{ id: string; input: Array<"text" | "image"> }>,
  supplierId = "tp-img",
): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Image Preflight Test",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://img-test.invalid/v1",
      compatPreset: "qwen_compat",
      compat: compatForPreset("qwen_compat"),
      headers: {},
      models: models.map((m) => ({
        id: m.id,
        name: m.id,
        contextWindow: 128_000,
        maxTokens: 16_384,
        input: m.input,
        reasoningEfforts: { off: null, high: "high" } as const,
      })),
    },
    apiKey: "sk-img-test",
  });
  return store;
}

const openInput = (requestId: string, sessionId: string, cwd: string, model: string): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: { cwd, env: {}, mcpServers: {}, model, settings: {}, persist: true },
});

const imagePrompt = (sessionId: string, cmid: string): ProviderInput => ({
  type: "session.prompt",
  sessionId,
  prompt: {
    clientMessageId: cmid,
    delivery: "auto",
    input: {
      type: "message",
      content: [
        { type: "text", text: "看看这张图" },
        { type: "image", data: Buffer.from("fake-png").toString("base64"), mimeType: "image/png" },
      ],
    },
  },
});

const textPrompt = (sessionId: string, cmid: string): ProviderInput => ({
  type: "session.prompt",
  sessionId,
  prompt: {
    clientMessageId: cmid,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "纯文本" }] },
  },
});

async function openAndReady(
  conn: ProviderConnection,
  fake: FakeInner,
  requestId: string,
  sessionId: string,
  cwd: string,
  model: string,
  openedCapabilities: string[],
): Promise<void> {
  await conn.send(openInput(requestId, sessionId, cwd, model));
  await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === requestId));
  fake.emit({ type: "session.opened", requestId, sessionId, capabilities: openedCapabilities, restoration: "core", cwd });
  fake.emit({ type: "session.ready", requestId, sessionId });
}

test("hasAnyImageCapableManagedModel: only enabled suppliers with image-input models count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-helper-"));
  try {
    const store = await makeStore(dir, [{ id: "m-text", input: ["text"] }]);
    assert.equal(hasAnyImageCapableManagedModel(store.getDocument()), false);
    await store.upsertSupplier({
      supplier: {
        id: "tp-disabled",
        displayName: "Disabled Image",
        enabled: false,
        api: "openai-completions",
        baseURL: "https://disabled.invalid/v1",
        compatPreset: "qwen_compat",
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [{ id: "m-image", name: "m-image", contextWindow: 128_000, maxTokens: 16_384, input: ["text", "image"], reasoningEfforts: false }],
      },
    });
    assert.equal(hasAnyImageCapableManagedModel(store.getDocument()), false, "disabled supplier must not count");
    await store.toggleSupplier("tp-disabled", true);
    assert.equal(hasAnyImageCapableManagedModel(store.getDocument()), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复1: DEFAULT_DEFERRED_CAPABILITIES includes session.persistence and deferred managed connect advertises it", async () => {
  assert.ok((DEFAULT_DEFERRED_CAPABILITIES as readonly string[]).includes("session.persistence"));
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-persistence-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-image", input: ["text", "image"] }]);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest) => ({ ...fake.inner, capabilities: [...(req.capabilities ?? [])] }),
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
    } as unknown as ProviderConnectRequest);
    assert.ok(conn.capabilities.includes("session.persistence"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: no image-capable enabled model drops prompt.image from deferred set and inner capabilities, no probe boost flag", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-drop-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-text", input: ["text"] }]);
    const fake = makeFakeInner();
    let seenInnerCapabilities: readonly string[] | undefined;
    let seenLaunchEnv: Record<string, string> | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest) => {
          seenInnerCapabilities = req.capabilities;
          seenLaunchEnv = req.launch?.env;
          return { ...fake.inner, capabilities: [...(req.capabilities ?? [])] };
        },
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: [...DEFAULT_DEFERRED_CAPABILITIES],
    });
    assert.equal(conn.capabilities.includes("prompt.image"), false);
    // Force the inner connect (session.open drives ensureInner) so the forwarded static set
    // and launch env are observable; managed catalog requests never spawn the inner.
    await conn.send(openInput("open-drop", "sess-drop", dir, '["tp-img","m-text"]'));
    await waitFor(() => seenInnerCapabilities !== undefined);
    assert.equal(seenInnerCapabilities!.includes("prompt.image"), false);
    assert.equal(seenLaunchEnv!.DSH_ORCH_ALLOW_PROBE_IMAGE, undefined);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: an image-capable enabled model keeps prompt.image and sets DSH_ORCH_ALLOW_PROBE_IMAGE=1 for the probe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-keep-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-image", input: ["text", "image"] }]);
    const fake = makeFakeInner();
    let seenLaunchEnv: Record<string, string> | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest) => {
          seenLaunchEnv = req.launch?.env;
          return { ...fake.inner, capabilities: [...(req.capabilities ?? [])] };
        },
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: [...DEFAULT_DEFERRED_CAPABILITIES],
    });
    assert.ok(conn.capabilities.includes("prompt.image"));
    await conn.send(openInput("open-keep", "sess-keep", dir, '["tp-img","m-image"]'));
    await waitFor(() => seenLaunchEnv !== undefined);
    assert.equal(seenLaunchEnv!.DSH_ORCH_ALLOW_PROBE_IMAGE, "1");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: image prompt on a text-only managed model fails fast with Chinese guidance and never reaches inner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-deny-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-text", input: ["text"] }]);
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));
    await openAndReady(conn, fake, "open-deny", "sess-deny", dir, '["tp-img","m-text"]', ["prompt.message"]);

    await conn.send(imagePrompt("sess-deny", "cmid-deny"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-deny"));
    const result = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-deny") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(result.result.type, "failed");
    if (result.result.type === "failed") {
      assert.match(result.result.error.message, /不支持图片输入/);
      assert.match(result.result.error.message, /移除图片附件或切换到支持图片的模型/);
    }
    assert.equal(fake.sent.some((i) => i.type === "session.prompt"), false, "denied image prompt must not be forwarded");

    // Text prompts on the same session still flow normally.
    await conn.send(textPrompt("sess-deny", "cmid-text"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-text"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: image prompt on an image-capable managed model is forwarded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-allow-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-image", input: ["text", "image"] }]);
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
    } as unknown as ProviderConnectRequest);
    await openAndReady(conn, fake, "open-allow", "sess-allow", dir, '["tp-img","m-image"]', ["prompt.message", "prompt.image"]);
    await conn.send(imagePrompt("sess-allow", "cmid-allow"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-allow"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: configure model switch (request.completed and session.config) updates the preflight model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-switch-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [
      { id: "m-image", input: ["text", "image"] },
      { id: "m-text", input: ["text"] },
    ]);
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));
    await openAndReady(conn, fake, "open-switch", "sess-switch", dir, '["tp-img","m-image"]', ["prompt.message", "prompt.image"]);

    // Switch to the text-only model; the pending model applies on request.completed.
    await conn.send({ type: "session.configure", requestId: "cfg-to-text", sessionId: "sess-switch", changes: { model: '["tp-img","m-text"]' } });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-to-text"));
    fake.emit({ type: "request.completed", requestId: "cfg-to-text" });
    await conn.send(imagePrompt("sess-switch", "cmid-after-text"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-after-text"));
    const denied = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-after-text") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(denied.result.type, "failed");

    // Switch back via a session.config event (inner authoritative config push).
    await conn.send({ type: "session.configure", requestId: "cfg-to-image", sessionId: "sess-switch", changes: { model: '["tp-img","m-image"]' } });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-to-image"));
    fake.emit({
      type: "session.config",
      sessionId: "sess-switch",
      config: { model: '["tp-img","m-image"]', models: [], modes: [], thinkingOptions: [], controls: [], providerOptions: {} },
    });
    fake.emit({ type: "request.completed", requestId: "cfg-to-image" });
    await conn.send(imagePrompt("sess-switch", "cmid-after-image"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-after-image"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: unmatched managed model falls back to inner opened capabilities for the image preflight", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-unmatched-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-text", input: ["text"] }]);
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));
    // Plain model id that matches no enabled managed model record.
    await openAndReady(conn, fake, "open-unmatched", "sess-unmatched", dir, "ghost-model", ["prompt.message"]);
    await conn.send(imagePrompt("sess-unmatched", "cmid-unmatched"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-unmatched"));
    const denied = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-unmatched") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(denied.result.type, "failed");
    if (denied.result.type === "failed") assert.match(denied.result.error.message, /未协商图片输入能力/);
    assert.equal(fake.sent.some((i) => i.type === "session.prompt"), false);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复2: non-managed mode preflight relies on inner opened capabilities (deny without, allow with)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-legacy-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      legacy:\n        baseURL: https://legacy.invalid/v1\n",
      "utf8",
    );
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));

    await openAndReady(conn, fake, "open-legacy-1", "sess-legacy-1", dir, "", ["prompt.message"]);
    await conn.send(imagePrompt("sess-legacy-1", "cmid-legacy-deny"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-legacy-deny"));
    const denied = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-legacy-deny") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(denied.result.type, "failed");
    if (denied.result.type === "failed") assert.match(denied.result.error.message, /未协商图片输入能力/);

    await openAndReady(conn, fake, "open-legacy-2", "sess-legacy-2", dir, "", ["prompt.message", "prompt.image"]);
    await conn.send(imagePrompt("sess-legacy-2", "cmid-legacy-allow"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-legacy-allow"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("修复1: DSH resume rejection surfaces honestly as request.failed — no silent session/new fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-resume-honest-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-image", input: ["text", "image"] }]);
    const fake = makeFakeInner();
    fake.openError = new Error("session cwd does not match: E:\\elsewhere");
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));

    const resumeOpen: ProviderInput = {
      type: "session.open",
      requestId: "open-resume",
      sessionId: "sess-resume",
      history: "skip",
      persistence: { version: 1, data: { sessionId: "native-old" } },
      config: { cwd: dir, env: {}, mcpServers: {}, model: '["tp-img","m-image"]', settings: {}, persist: true },
    };
    await conn.send(resumeOpen);
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-resume"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-resume") as Extract<ProviderEvent, { type: "request.failed" }>;
    assert.match(failed.error.message, /session cwd does not match/);
    // The persistence header reached the inner SDK untouched, and exactly ONE open was attempted.
    const opens = fake.sent.filter((i) => i.type === "session.open");
    assert.equal(opens.length, 1);
    assert.deepEqual((opens[0] as Extract<ProviderInput, { type: "session.open" }>).persistence, { version: 1, data: { sessionId: "native-old" } });
    assert.equal(received.some((e) => e.type === "session.opened" || e.type === "session.ready"), false);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 第 2 轮精修 3：空 activeModelId 的单一权威默认模型解析
// ---------------------------------------------------------------------------

test("精修3: resolveEffectiveManagedModel is the single authority (explicit → routingRoles.defaultModel → first enabled model)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-effective-model-"));
  try {
    const store = await makeStore(dir, [
      { id: "m-text", input: ["text"] },
      { id: "m-image", input: ["text", "image"] },
    ]);
    const doc = store.getDocument();
    // Explicit tuple selection wins.
    assert.equal(resolveEffectiveManagedModel(doc, '["tp-img","m-image"]')?.model.id, "m-image");
    // Explicit plain id wins.
    assert.equal(resolveEffectiveManagedModel(doc, "m-text")?.model.id, "m-text");
    // Empty selection + empty defaultModel → first enabled supplier's first model.
    assert.equal(doc.routingRoles.defaultModel, "");
    assert.equal(resolveEffectiveManagedModel(doc, undefined)?.model.id, "m-text");
    assert.equal(resolveEffectiveManagedModel(doc, "")?.model.id, "m-text");
    // Unmatched explicit selection also falls back to the effective default (overlay semantics).
    assert.equal(resolveEffectiveManagedModel(doc, "ghost-model")?.model.id, "m-text");
    // routingRoles.defaultModel takes precedence over the first model.
    await store.updateRoutingRoles({ defaultModel: "m-image", fastModel: "", complexModel: "" });
    assert.equal(resolveEffectiveManagedModel(store.getDocument(), undefined)?.model.id, "m-image");
    // findEnabledManagedModel stays exact (no fallback): the preflight's miss path.
    assert.equal(findEnabledManagedModel(store.getDocument(), "ghost-model"), null);
    // No enabled suppliers → null.
    await store.toggleSupplier("tp-img", false);
    assert.equal(resolveEffectiveManagedModel(store.getDocument(), undefined), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("精修3: empty activeModelId + empty defaultModel preflights the overlay's actual first (text-only) model, not the image-capable second model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-empty-model-"));
  const proxy = new LocalUpstreamProxy();
  try {
    // First enabled model is text-only; the second supports images; routingRoles.defaultModel empty.
    const store = await makeStore(dir, [
      { id: "m-text", input: ["text"] },
      { id: "m-image", input: ["text", "image"] },
    ]);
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));

    // Open WITHOUT a model: activeModelId === "" and the overlay launches the first (text-only)
    // model. Even though the inner opened capabilities include prompt.image (the store has an
    // image-capable model), the preflight must deny based on the REAL effective default model.
    await openAndReady(conn, fake, "open-empty", "sess-empty", dir, "", ["prompt.message", "prompt.image"]);
    const emptyOpen = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-empty") as Extract<ProviderInput, { type: "session.open" }>;
    assert.equal(emptyOpen.config.env.DSH_ORCH_PATCH_FILE !== undefined, true);
    await conn.send(imagePrompt("sess-empty", "cmid-empty"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-empty"));
    const denied = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-empty") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(denied.result.type, "failed");
    if (denied.result.type === "failed") {
      assert.match(denied.result.error.message, /不支持图片输入/);
      assert.match(denied.result.error.message, /m-text/, "denial must name the actual effective default model");
    }
    assert.equal(fake.sent.some((i) => i.type === "session.prompt"), false);

    // Point routingRoles.defaultModel at the image model: a NEW model-less session now resolves
    // the same effective default as the overlay and the image prompt is forwarded.
    await store.updateRoutingRoles({ defaultModel: "m-image", fastModel: "", complexModel: "" });
    await openAndReady(conn, fake, "open-empty-2", "sess-empty-2", dir, "", ["prompt.message", "prompt.image"]);
    await conn.send(imagePrompt("sess-empty-2", "cmid-empty-2"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-empty-2"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 深度缺陷 A：启动模型图片通道二层中文预检（dsh-acp imagePromptEnabled 终身闭包）
// ---------------------------------------------------------------------------

test("深度缺陷A 用例1: 纯文本模型启动后切到图片模型，附图被二层中文预检拦截且不发往内层，纯文本仍可用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-launch-text-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [
      { id: "m-text", input: ["text"] },
      { id: "m-image", input: ["text", "image"] },
    ]);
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));

    // Launch with the TEXT-ONLY model: the real managed overlay records acpDefaultImageCapable=false.
    await openAndReady(conn, fake, "open-lt", "sess-lt", dir, '["tp-img","m-text"]', ["prompt.message", "prompt.image"]);
    const openSent = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-lt") as Extract<ProviderInput, { type: "session.open" }>;
    assert.ok(openSent.config.env.DSH_ORCH_PATCH_FILE, "managed overlay must be written for the launch model");

    // Switch to the image-capable model of the SAME enabled supplier; commit via request.completed.
    await conn.send({ type: "session.configure", requestId: "cfg-lt-image", sessionId: "sess-lt", changes: { model: '["tp-img","m-image"]' } });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-lt-image"));
    fake.emit({ type: "request.completed", requestId: "cfg-lt-image" });

    // Image prompt: layer 1 passes (active model accepts images) but layer 2 must deny in Chinese
    // because the DSH ACP process was launched text-only and never recomputes imagePromptEnabled.
    await conn.send(imagePrompt("sess-lt", "cmid-lt-image"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-lt-image"));
    const denied = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-lt-image") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(denied.result.type, "failed");
    if (denied.result.type === "failed") {
      assert.equal(
        denied.result.error.message,
        '当前模型 "m-image" 支持图片输入，但本会话启动时 DSH ACP 进程未开启图片通道；请新建会话并直接选择该模型后再发送图片',
      );
      assert.equal(denied.result.error.message.includes("inline image prompts were not advertised"), false);
    }
    assert.equal(fake.sent.some((i) => i.type === "session.prompt"), false, "layer-2 denied image must never reach the inner SDK");

    // The session stays alive: a plain text prompt still flows.
    await conn.send(textPrompt("sess-lt", "cmid-lt-text"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-lt-text"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("深度审计: Windows 混合大小写陈旧 DSH_ORCH_ALLOW_PROBE_IMAGE 必须从 launch env 全大小写剥离", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-env-case-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [{ id: "m-text", input: ["text"] }]);
    const fake = makeFakeInner();
    let seenLaunchEnv: Record<string, string> | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest) => {
          seenLaunchEnv = req.launch?.env;
          return { ...fake.inner, capabilities: [...(req.capabilities ?? [])] };
        },
      }),
    });
    const conn = await provider.connect({
      launch: {
        command: "dsh",
        args: ["--profile", "acp"],
        // Stale host-provided flag in a mixed casing: on Windows the launcher would read it
        // case-insensitively and dishonestly boost the probe image without this stripping.
        env: { Dsh_Orch_Allow_Probe_Image: "1" },
      },
      versions: [1],
      capabilities: [...DEFAULT_DEFERRED_CAPABILITIES],
    });
    assert.equal(conn.capabilities.includes("prompt.image"), false);
    await conn.send(openInput("open-envcase", "sess-envcase", dir, '["tp-img","m-text"]'));
    await waitFor(() => seenLaunchEnv !== undefined);
    assert.equal(
      Object.keys(seenLaunchEnv!).some((k) => k.toLowerCase() === "dsh_orch_allow_probe_image"),
      false,
      "every casing of the stale probe-image flag must be stripped from the launch env",
    );
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("深度缺陷A 用例2: 多模态模型启动后切另一多模态模型附图放行；切回纯文本模型附图触发一层中文拦截", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-img-launch-image-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir, [
      { id: "m-image", input: ["text", "image"] },
      { id: "m-image2", input: ["text", "image"] },
      { id: "m-text", input: ["text"] },
    ]);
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
    } as unknown as ProviderConnectRequest);
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));

    // Launch with an IMAGE-capable model: acpDefaultImageCapable=true.
    await openAndReady(conn, fake, "open-li", "sess-li", dir, '["tp-img","m-image"]', ["prompt.message", "prompt.image"]);

    // Switch to ANOTHER image-capable model: the launch channel stays open, images must pass.
    await conn.send({ type: "session.configure", requestId: "cfg-li-image2", sessionId: "sess-li", changes: { model: '["tp-img","m-image2"]' } });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-li-image2"));
    fake.emit({ type: "request.completed", requestId: "cfg-li-image2" });
    await conn.send(imagePrompt("sess-li", "cmid-li-image2"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.prompt" && i.prompt.clientMessageId === "cmid-li-image2"));

    // Switch back to the text-only model: layer 1 (model itself) must deny, not layer 2.
    await conn.send({ type: "session.configure", requestId: "cfg-li-text", sessionId: "sess-li", changes: { model: '["tp-img","m-text"]' } });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-li-text"));
    fake.emit({ type: "request.completed", requestId: "cfg-li-text" });
    await conn.send(imagePrompt("sess-li", "cmid-li-text"));
    await waitFor(() => received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-li-text"));
    const denied = received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cmid-li-text") as Extract<ProviderEvent, { type: "session.prompt_result" }>;
    assert.equal(denied.result.type, "failed");
    if (denied.result.type === "failed") {
      assert.match(denied.result.error.message, /不支持图片输入/);
      assert.match(denied.result.error.message, /m-text/);
      assert.equal(denied.result.error.message.includes("未开启图片通道"), false, "text-only active model must hit layer 1, not layer 2");
    }
    // Exactly ONE image prompt (the allowed one) reached the inner SDK.
    assert.equal(fake.sent.filter((i) => i.type === "session.prompt").length, 1);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});