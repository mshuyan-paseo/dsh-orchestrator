import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderConnectRequest, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { patchRouteProfile } from "./helpers.ts";

// Kept as literals so this file also exercises the real managed-provider assembly on the red baseline
// (where server/dsh-system-prompt-plugin.ts does not exist yet).
const PLUGIN_FILENAME = "paseo-system-prompt-plugin.mjs";
const PLUGIN_ID = "paseo-system-prompt";
const MANAGED_MODEL = '["tp-r266","deepseek-v4.1-flash-1017"]';
const isPosix = process.platform !== "win32";

type OpenInput = Extract<ProviderInput, { type: "session.open" }>;

const waitFor = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const waitForGone = async (filePath: string, timeoutMs = 5_000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await readFile(filePath, "utf8");
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitForGone: file still exists: ${filePath}`);
};

async function makeActiveStore(dir: string): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: "tp-r266",
      displayName: "R266 Managed",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://r266.invalid/v1",
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: {},
      models: [
        {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoningEfforts: model.reasoningEfforts,
        },
      ],
    },
    apiKey: "sk-r266-test-key",
  });
  return store;
}

async function makeEmptyStore(dir: string): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, "empty-providers.json"),
    secretsFilePath: join(dir, "empty-secrets.json"),
  });
  await store.load();
  return store;
}

interface FakeInnerOptions {
  onSend?: (input: ProviderInput) => Promise<void> | void;
}

interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
}

function makeFakeInner(options: FakeInnerOptions = {}): FakeInner {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sent: ProviderInput[] = [];
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      sent.push(input);
      await options.onSend?.(input);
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
      for (const listener of [...listeners]) listener(event);
    },
  };
}

type ManagedProvider = ReturnType<typeof createManagedDshProvider>;

async function connectManaged(provider: ManagedProvider): Promise<ProviderConnection> {
  return provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure", "permission"],
  });
}

function sessionOpen(options: {
  requestId: string;
  sessionId: string;
  cwd: string;
  model?: string;
  systemPrompt?: string;
  persist?: boolean;
}): ProviderInput {
  return {
    type: "session.open",
    requestId: options.requestId,
    sessionId: options.sessionId,
    history: "skip",
    config: {
      cwd: options.cwd,
      env: {},
      mcpServers: {},
      ...(options.model !== undefined ? { model: options.model } : {}),
      settings: {},
      persist: options.persist ?? true,
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
    },
  };
}

function findOpen(fake: FakeInner, requestId: string): OpenInput {
  const found = fake.sent.find((input) => input.type === "session.open" && input.requestId === requestId);
  assert.ok(found && found.type === "session.open", `session.open ${requestId} was not dispatched to inner`);
  return found;
}

async function markOpenReady(
  fake: FakeInner,
  events: ProviderEvent[],
  requestId: string,
  sessionId: string,
  cwd: string,
): Promise<void> {
  fake.emit({
    type: "session.opened",
    requestId,
    sessionId,
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd,
  });
  fake.emit({ type: "session.ready", requestId, sessionId });
  await waitFor(() => events.some((event) => event.type === "session.ready" && event.requestId === requestId));
}

async function closeAndConfirm(fake: FakeInner, conn: ProviderConnection, sessionId: string): Promise<void> {
  const requestId = `close-${sessionId}`;
  await conn.send({ type: "session.close", requestId, sessionId });
  await waitFor(() => fake.sent.some((input) => input.type === "session.close" && input.sessionId === sessionId));
  fake.emit({ type: "session.closed", sessionId });
}

async function writeUserRoutePatch(dshHome: string): Promise<void> {
  const acpDir = join(dshHome, "profiles", "acp");
  await mkdir(acpDir, { recursive: true });
  await writeFile(
    join(acpDir, "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      supplier-a:",
      "        api: openai-completions",
      "        baseURL: https://up-r266.invalid/v1",
      "        models:",
      "          - id: deepseek-v4.1-flash-1017",
      "            name: deepseek-v4.1-flash-1017",
      "",
    ].join("\n"),
    "utf8",
  );
}

test("R266 managed open forwards input.config.systemPrompt into the per-session patch; close removes the .yml overlay only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-managed-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeActiveStore(dir);
    const fake = makeFakeInner();
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    let probeLaunchEnv: Readonly<Record<string, string>> | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest) => {
          probeLaunchEnv = req.launch?.env;
          return fake.inner;
        },
      }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));

    // Probe/catalog launches carry PROBE=1 and must never create the prompt plugin or a .yml overlay.
    await waitFor(() => probeLaunchEnv !== undefined);
    assert.equal(probeLaunchEnv?.DSH_ORCH_EPHEMERAL_PROBE, "1");
    assert.equal(existsSync(pluginPath), false, "probe connect must not write the prompt plugin");
    await conn.send({ type: "catalog", requestId: "cat-r266" });
    await waitFor(() => events.some((event) => event.type === "catalog" && event.requestId === "cat-r266"));
    assert.equal(existsSync(pluginPath), false, "catalog must not write the prompt plugin");
    assert.equal(existsSync(patchDir) ? (await readdir(patchDir)).some((name) => name.endsWith(".yml")) : false, false);
    assert.equal(probeLaunchEnv?.DSH_ORCH_EPHEMERAL_PROBE, "1");

    const rawPrompt = "  Paseo 规则：中文标题 {{model}} 与畸形 {{broken 原文保留  \n";
    const normalizedPrompt = rawPrompt.trim();
    await conn.send(
      sessionOpen({
        requestId: "open-r266",
        sessionId: "sess-r266",
        cwd: dir,
        model: MANAGED_MODEL,
        systemPrompt: rawPrompt,
      }),
    );
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-r266"));
    const open = findOpen(fake, "open-r266");
    const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchPath && patchPath.endsWith(".yml"));
    assert.equal(open.config.env.DSH_ORCH_EPHEMERAL_PROBE, "0");

    assert.equal(existsSync(pluginPath), true, "session open materializes the shared plugin file");
    const pluginText = await readFile(pluginPath, "utf8");
    assert.match(pluginText, /export const name = "paseo-system-prompt";/);
    assert.match(pluginText, /export const inject = \["systemPrompt"\];/);
    assert.match(pluginText, /interpolate: false/);
    if (isPosix) assert.equal((await stat(pluginPath)).mode & 0o777, 0o600);

    const rawOverlay = await readFile(patchPath, "utf8");
    const written = JSON.parse(rawOverlay) as Array<Record<string, unknown>>;
    assert.equal(written.length, 2);
    assert.deepEqual(written[1], {
      id: "acp",
      config: { provider: "tp-r266", model: "deepseek-v4.1-flash-1017" },
    });
    const rows = (written[0] as { insert: Array<Record<string, unknown>> }).insert;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.id, "dsh-orch-provider-tp-r266");
    assert.equal(rows[0]?.name, "@deepseek-ai/dsh-llm-pi-ai/provider");
    assert.deepEqual(rows[1], {
      id: PLUGIN_ID,
      name: pluginPath,
      config: { text: normalizedPrompt },
    });
    assert.ok(patchRouteProfile(written, "tp-r266"));
    assert.ok(rawOverlay.includes("{{model}}"));
    assert.ok(rawOverlay.includes("{{broken"));
    if (isPosix) assert.equal((await stat(patchPath)).mode & 0o777, 0o600);
    assert.equal(activePatchFiles.size, 1);

    await markOpenReady(fake, events, "open-r266", "sess-r266", dir);
    await closeAndConfirm(fake, conn, "sess-r266");
    await waitForGone(patchPath);
    await waitFor(() => activePatchFiles.size === 0);
    assert.equal(existsSync(pluginPath), true, "generated plugin persists across session cleanup");
    assert.equal(await readFile(pluginPath, "utf8"), pluginText);
    await conn.close();
  } finally {
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 absent or whitespace systemPrompt injects no row and never writes the plugin file (managed open)", async () => {
  for (const [label, systemPrompt] of [
    ["absent", undefined],
    ["whitespace", "  \n\t "],
  ] as const) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-r266-blank-${label}-`));
    const proxy = new LocalUpstreamProxy();
    const activePatchFiles = new Set<string>();
    try {
      const store = await makeActiveStore(dir);
      const fake = makeFakeInner();
      const patchDir = join(dir, "patches");
      const pluginPath = join(patchDir, PLUGIN_FILENAME);
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir,
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
      });
      const conn = await connectManaged(provider);
      const events: ProviderEvent[] = [];
      conn.onEvent((event) => events.push(event));
      const requestId = `open-${label}`;
      const sessionId = `sess-${label}`;
      await conn.send(
        sessionOpen({
          requestId,
          sessionId,
          cwd: dir,
          model: MANAGED_MODEL,
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        }),
      );
      await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === requestId));
      const open = findOpen(fake, requestId);
      const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
      assert.ok(patchPath);
      const rawOverlay = await readFile(patchPath, "utf8");
      assert.equal(rawOverlay.includes(PLUGIN_ID), false, `${label}: no paseo-system-prompt row`);
      assert.equal(rawOverlay.includes("paseo:append-system-prompt"), false);
      const written = JSON.parse(rawOverlay) as Array<{ insert?: Array<{ id: string }> }>;
      assert.equal(written.length, 2);
      assert.equal(written[0]?.insert?.length, 1);
      assert.equal(written[0]?.insert?.[0]?.id, "dsh-orch-provider-tp-r266");
      assert.equal(existsSync(pluginPath), false, `${label}: plugin file must not be written`);
      assert.equal(activePatchFiles.size, 1);
      await markOpenReady(fake, events, requestId, sessionId, dir);
      await closeAndConfirm(fake, conn, sessionId);
      await waitForGone(patchPath);
      await waitFor(() => activePatchFiles.size === 0);
      assert.equal(existsSync(pluginPath), false);
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("R266 non-managed open with user routes appends the prompt row after a proxied provider row and cleans up on close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-user-routes-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const dshHome = join(dir, ".dsh");
    await writeUserRoutePatch(dshHome);
    const store = await makeEmptyStore(dir);
    const fake = makeFakeInner();
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome,
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    const prompt = "用户路由规则：中文标题 {{model}} 与畸形 {{broken 原文";
    await conn.send(
      sessionOpen({
        requestId: "open-routes",
        sessionId: "sess-routes",
        cwd: dir,
        model: "deepseek-v4.1-flash-1017",
        systemPrompt: `  ${prompt}  `,
      }),
    );
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-routes"));
    const open = findOpen(fake, "open-routes");
    const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchPath && patchPath.endsWith(".yml"));
    assert.equal(existsSync(pluginPath), true);
    const rawOverlay = await readFile(patchPath, "utf8");
    const written = JSON.parse(rawOverlay) as Array<Record<string, unknown>>;
    assert.equal(written.length, 2);
    const rows = (written[0] as { insert: Array<{ id: string; config: Record<string, unknown> }> }).insert;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, "dsh-orch-proxy-supplier-a");
    assert.ok(String(rows[0]?.config.baseURL).includes("/s/"));
    assert.ok(String(rows[0]?.config.baseURL).endsWith("/supplier-a"));
    assert.equal(rows[0]?.config.provider, "supplier-a");
    assert.deepEqual(written[1], {
      insert: [{ id: PLUGIN_ID, name: pluginPath, config: { text: prompt } }],
    });
    assert.ok(rawOverlay.includes("{{model}}"));
    assert.ok(rawOverlay.includes("{{broken"));
    assert.equal(activePatchFiles.size, 1);
    await markOpenReady(fake, events, "open-routes", "sess-routes", dir);
    await closeAndConfirm(fake, conn, "sess-routes");
    await waitForGone(patchPath);
    await waitFor(() => activePatchFiles.size === 0);
    assert.equal(existsSync(pluginPath), true, "generated plugin is not removed with the per-session overlay");
    await conn.close();
  } finally {
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 non-managed open with zero rewritable routes still writes and forwards a prompt-only overlay, then cleans it up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-no-routes-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeEmptyStore(dir);
    const fake = makeFakeInner();
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome: join(dir, "no-dsh-home"),
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    const prompt = "无路由仍透传：{{model}} 与 {{broken 中文";
    await conn.send(
      sessionOpen({
        requestId: "open-no-routes",
        sessionId: "sess-no-routes",
        cwd: dir,
        systemPrompt: prompt,
      }),
    );
    await waitFor(() =>
      fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-no-routes"),
    );
    const open = findOpen(fake, "open-no-routes");
    const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchPath && patchPath.endsWith(".yml"), "prompt-only overlay must still be handed to DSH");
    assert.equal(existsSync(patchPath), true);
    assert.equal(existsSync(pluginPath), true);
    assert.deepEqual(JSON.parse(await readFile(patchPath, "utf8")), [
      { insert: [{ id: PLUGIN_ID, name: pluginPath, config: { text: prompt } }] },
    ]);
    assert.equal(activePatchFiles.size, 1, "pre-reserved patch key stays tracked while the prompt-only overlay is live");
    await markOpenReady(fake, events, "open-no-routes", "sess-no-routes", dir);
    await closeAndConfirm(fake, conn, "sess-no-routes");
    await waitForGone(patchPath);
    await waitFor(() => activePatchFiles.size === 0);
    assert.equal(existsSync(pluginPath), true);
    await conn.close();
  } finally {
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 non-managed direct fallback (proxy unavailable) writes a prompt-only overlay, keeps the reserved key until close, and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-direct-"));
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeEmptyStore(dir);
    const fake = makeFakeInner();
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    const provider = createManagedDshProvider({
      proxy: closedProxy,
      supplierStore: store,
      dshHome: join(dir, "no-dsh-home"),
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    const prompt = "直连降级规则：中文标题 {{model}} 与畸形 {{broken 原文";
    await conn.send(
      sessionOpen({
        requestId: "open-direct",
        sessionId: "sess-direct",
        cwd: dir,
        systemPrompt: `  ${prompt}  `,
      }),
    );
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-direct"));
    const open = findOpen(fake, "open-direct");
    const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchPath && patchPath.endsWith(".yml"), "direct fallback must still export DSH_ORCH_PATCH_FILE");
    assert.equal(existsSync(patchPath), true);
    assert.equal(existsSync(pluginPath), true);
    assert.deepEqual(JSON.parse(await readFile(patchPath, "utf8")), [
      { insert: [{ id: PLUGIN_ID, name: pluginPath, config: { text: prompt } }] },
    ]);
    assert.ok((await readFile(patchPath, "utf8")).includes("{{broken"));
    if (isPosix) assert.equal((await stat(patchPath)).mode & 0o777, 0o600);
    assert.equal(activePatchFiles.size, 1, "pre-reserved key must not be released while the written overlay is live");
    await markOpenReady(fake, events, "open-direct", "sess-direct", dir);
    await closeAndConfirm(fake, conn, "sess-direct");
    await waitForGone(patchPath);
    await waitFor(() => activePatchFiles.size === 0);
    assert.equal(existsSync(pluginPath), true);
    await conn.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 direct fallback without a prompt keeps legacy behavior: no overlay, reserved key released, no plugin file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-direct-legacy-"));
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeEmptyStore(dir);
    const fake = makeFakeInner();
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    const provider = createManagedDshProvider({
      proxy: closedProxy,
      supplierStore: store,
      dshHome: join(dir, "no-dsh-home"),
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send(
      sessionOpen({
        requestId: "open-direct-legacy",
        sessionId: "sess-direct-legacy",
        cwd: dir,
      }),
    );
    await waitFor(() =>
      fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-direct-legacy"),
    );
    const open = findOpen(fake, "open-direct-legacy");
    assert.equal(open.config.env.DSH_ORCH_PATCH_FILE, undefined);
    assert.equal(activePatchFiles.size, 0);
    assert.equal(existsSync(pluginPath), false);
    assert.deepEqual(await readdir(patchDir).catch(() => [] as string[]), []);
    await markOpenReady(fake, events, "open-direct-legacy", "sess-direct-legacy", dir);
    await closeAndConfirm(fake, conn, "sess-direct-legacy");
    await waitFor(() => fake.sent.some((input) => input.type === "session.close"));
    await conn.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 open failure in the direct prompt-only branch removes the .yml overlay and reserved key while retaining the plugin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-fail-"));
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeEmptyStore(dir);
    const fake = makeFakeInner({
      onSend: (input) => {
        if (input.type === "session.open") throw new Error("simulated inner open dispatch failure");
      },
    });
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    const provider = createManagedDshProvider({
      proxy: closedProxy,
      supplierStore: store,
      dshHome: join(dir, "no-dsh-home"),
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send(
      sessionOpen({
        requestId: "open-fail",
        sessionId: "sess-fail",
        cwd: dir,
        systemPrompt: "失败也要清理的规则 {{model}} {{broken",
      }),
    );
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-fail"));
    const open = findOpen(fake, "open-fail");
    const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchPath);
    await waitFor(() =>
      events.some((event) => event.type === "request.failed" && event.requestId === "open-fail"),
    );
    const failed = events.find((event) => event.type === "request.failed" && event.requestId === "open-fail");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /simulated inner open dispatch failure/);
    await waitForGone(patchPath);
    await waitFor(() => activePatchFiles.size === 0);
    assert.equal(existsSync(pluginPath), true, "shared plugin survives failed session cleanup");
    await conn.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R266 connection close during a dispatched prompt-forwarded open cleans the .yml overlay and reserved key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r266-abort-"));
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeEmptyStore(dir);
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const fake = makeFakeInner({
      onSend: async (input) => {
        if (input.type === "session.open") await sendGate;
      },
    });
    const patchDir = join(dir, "patches");
    const pluginPath = join(patchDir, PLUGIN_FILENAME);
    const provider = createManagedDshProvider({
      proxy: closedProxy,
      supplierStore: store,
      dshHome: join(dir, "no-dsh-home"),
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    const sendPromise = conn.send(
      sessionOpen({
        requestId: "open-abort",
        sessionId: "sess-abort",
        cwd: dir,
        systemPrompt: "连接关闭也要清理 {{model}} {{broken",
      }),
    );
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-abort"));
    const open = findOpen(fake, "open-abort");
    const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patchPath && existsSync(patchPath));
    assert.equal(activePatchFiles.size, 1);
    const closePromise = conn.close();
    releaseSend();
    await Promise.all([sendPromise, closePromise]);
    await waitForGone(patchPath);
    await waitFor(() => activePatchFiles.size === 0);
    assert.equal(existsSync(pluginPath), true, "plugin file is shared state, not a per-session temp overlay");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "R266 F1 real provider entry: 24 distinct prompt-forwarded session.open calls x 10 cold rounds never fail, each gets its own overlay, and cleanup leaves only the shared plugin",
  { timeout: 180_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r266-f1-provider-"));
    const proxy = new LocalUpstreamProxy();
    try {
      const store = await makeActiveStore(dir);
      const sessionCount = 24;
      for (let round = 0; round < 10; round += 1) {
        const patchDir = join(dir, `round-${round}`, "patches");
        const pluginPath = join(patchDir, PLUGIN_FILENAME);
        const activePatchFiles = new Set<string>();
        const fake = makeFakeInner();
        let baseConnectCalls = 0;
        const provider = createManagedDshProvider({
          proxy,
          supplierStore: store,
          patchDir,
          launcherPath: join(dir, `round-${round}`, "unused-launcher.mjs"),
          activePatchFiles,
          createBaseProvider: () => ({
            id: "dsh-managed",
            label: "DSH",
            connect: async () => {
              baseConnectCalls += 1;
              return fake.inner;
            },
          }),
        });
        let conn: ProviderConnection | null = null;
        try {
          conn = await connectManaged(provider);
          const events: ProviderEvent[] = [];
          conn.onEvent((event) => events.push(event));
          await waitFor(() => baseConnectCalls >= 1);
          // Let the background prewarm settle so all 24 session.open calls race on the cold plugin.
          await new Promise((resolve) => setTimeout(resolve, 20));

          const prompts = Array.from(
            { length: sessionCount },
            (_, index) => `  第${round}轮会话${index}：中文标题 {{model}} 与 {{broken 原文${index}  \n`,
          );
          const requestIds = prompts.map((_, index) => `open-f1-${round}-${index}`);
          const sessionIds = prompts.map((_, index) => `sess-f1-${round}-${index}`);
          await Promise.all(
            requestIds.map((requestId, index) =>
              conn!.send(
                sessionOpen({
                  requestId,
                  sessionId: sessionIds[index]!,
                  cwd: dir,
                  model: MANAGED_MODEL,
                  systemPrompt: prompts[index]!,
                }),
              ),
            ),
          );
          const openRequestIds = new Set(requestIds);
          await waitFor(
            () =>
              requestIds.every(
                (requestId) =>
                  fake.sent.some((input) => input.type === "session.open" && input.requestId === requestId) ||
                  events.some((event) => event.type === "request.failed" && event.requestId === requestId),
              ),
            20_000,
          );
          const failedEvents = events.filter(
            (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
              event.type === "request.failed" && openRequestIds.has(event.requestId),
          );
          assert.equal(
            failedEvents.length,
            0,
            `round ${round}: ${failedEvents.length}/${sessionCount} concurrent opens failed: ${failedEvents
              .slice(0, 4)
              .map((event) => event.error.message)
              .join(" | ")}`,
          );

          const opens = requestIds.map((requestId) => findOpen(fake, requestId));
          const patchPaths = opens.map((open) => {
            const patchPath = open.config.env.DSH_ORCH_PATCH_FILE;
            assert.ok(patchPath && patchPath.endsWith(".yml"));
            return patchPath;
          });
          assert.equal(new Set(patchPaths).size, sessionCount, `round ${round}: every session needs its own .yml`);
          assert.equal(activePatchFiles.size, sessionCount, `round ${round}: every live overlay must stay tracked`);
          for (let index = 0; index < sessionCount; index += 1) {
            const open = opens[index]!;
            assert.equal(open.config.env.DSH_ORCH_EPHEMERAL_PROBE, "0");
            const rawOverlay = await readFile(patchPaths[index]!, "utf8");
            const written = JSON.parse(rawOverlay) as Array<Record<string, unknown>>;
            assert.equal(written.length, 2);
            const rows = (written[0] as { insert: Array<{ id: string; name: string; config: { text?: string } }> }).insert;
            assert.equal(rows.length, 2, `round ${round} session ${index}: provider row + prompt row`);
            const promptRow = rows.find((row) => row.id === PLUGIN_ID);
            assert.ok(promptRow, `round ${round} session ${index}: missing paseo-system-prompt row`);
            assert.equal(promptRow.name, pluginPath);
            assert.equal(promptRow.config.text, prompts[index]!.trim());
            assert.equal(written[1]?.id, "acp");
          }

          assert.equal(existsSync(pluginPath), true, `round ${round}: shared plugin must exist after cold opens`);
          const pluginText = await readFile(pluginPath, "utf8");
          assert.match(pluginText, /export const name = "paseo-system-prompt";/);
          assert.match(pluginText, /interpolate: false/);
          assert.deepEqual(
            (await readdir(patchDir)).filter((name) => name.includes(".tmp-")),
            [],
            `round ${round}: no temp residue beside the shared plugin`,
          );

          for (let index = 0; index < sessionCount; index += 1) {
            fake.emit({
              type: "session.opened",
              requestId: requestIds[index]!,
              sessionId: sessionIds[index]!,
              capabilities: ["prompt.message"],
              restoration: "core",
              cwd: dir,
            });
          }
          for (let index = 0; index < sessionCount; index += 1) {
            fake.emit({ type: "session.ready", requestId: requestIds[index]!, sessionId: sessionIds[index]! });
          }
          await waitFor(
            () => events.filter((event) => event.type === "session.ready").length === sessionCount,
            20_000,
          );

          await Promise.all(
            sessionIds.map((sessionId, index) =>
              conn!.send({
                type: "session.close",
                requestId: `close-f1-${round}-${index}`,
                sessionId,
              }),
            ),
          );
          await waitFor(
            () => fake.sent.filter((input) => input.type === "session.close").length === sessionCount,
            20_000,
          );
          for (const sessionId of sessionIds) fake.emit({ type: "session.closed", sessionId });
          await Promise.all(patchPaths.map((patchPath) => waitForGone(patchPath, 15_000)));
          await waitFor(() => activePatchFiles.size === 0, 15_000);
          const leftovers = await readdir(patchDir);
          assert.deepEqual(
            leftovers.filter((name) => name.endsWith(".yml")),
            [],
            `round ${round}: no per-session .yml overlay may remain`,
          );
          assert.deepEqual(
            leftovers.filter((name) => name.includes(".tmp-")),
            [],
            `round ${round}: no temporary files may remain`,
          );
          assert.ok(leftovers.includes(PLUGIN_FILENAME), `round ${round}: shared .mjs plugin must remain`);
          assert.equal(await readFile(pluginPath, "utf8"), pluginText, `round ${round}: shared plugin stays intact`);
        } finally {
          if (conn) await conn.close().catch(() => undefined);
        }
      }
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
