import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConfigState,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import {
  assessDshVersion,
  compareDshVersions,
  DSH_UPGRADE_COMMAND,
  explainDshCompatError,
  MIN_DSH_VERSION,
  parseDshVersion,
} from "../server/dsh-version.ts";
import { createManagedDshProvider, restrictToManagedSuppliers } from "../server/managed-provider.ts";
import { MANAGED_DSH_PROVIDER_ID } from "../server/models.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import {
  compatForPreset,
  inferModelDefaults,
  inferOfficialThinkingProfile,
  modelThinkingOptions,
  reasoningEffortsFromLevels,
  type ReasoningEffortsValue,
} from "../shared/suppliers.ts";

/**
 * dsh 0.3.0 adaptation contract (v0.8.1):
 * - version gate: provider rows need dsh >= MIN_DSH_VERSION; status() reports older CLIs honestly;
 * - thinking defaults: thinking models get the catalog's advertised default (highest declared
 *   level) on a managed open without a level and on a "default" reset; non-thinking models
 *   (`reasoningEfforts: false`) expose no `thought_level` at all, so the managed boundary omits
 *   thinkingOption at open and treats a thinking reset as a local no-op (D1);
 * - session picker: rows coexist with the user's routes, so managed state lists managed suppliers only.
 */

test("dsh version helpers follow SemVer precedence including prereleases", () => {
  assert.equal(parseDshVersion("0.3.0-rc.2\n"), "0.3.0-rc.2");
  assert.equal(parseDshVersion("dsh version 0.2.2-rc.5 (node 24)"), "0.2.2-rc.5");
  assert.equal(parseDshVersion("unknown"), null);
  assert.equal(compareDshVersions("0.3.0-rc.2", "0.3.0-rc.2"), 0);
  assert.equal(compareDshVersions("0.3.0-rc.10", "0.3.0-rc.2"), 1);
  assert.equal(compareDshVersions("0.3.0", "0.3.0-rc.2"), 1);
  assert.equal(compareDshVersions("0.3.0-alpha.1", "0.3.0-rc.1"), -1);
  assert.equal(compareDshVersions("0.2.3-alpha.4", MIN_DSH_VERSION), -1);
  assert.equal(compareDshVersions("1.0.0", "0.9.9"), 1);
  // rc.4 (current fleet target) must pass the unchanged rc.2 minimum (SemVer prerelease order).
  assert.equal(compareDshVersions("0.3.0-rc.4", MIN_DSH_VERSION), 1);

  assert.deepEqual(assessDshVersion("0.3.0-rc.2\n"), { ok: true, version: "0.3.0-rc.2" });
  assert.deepEqual(assessDshVersion("0.3.0-rc.4\n"), { ok: true, version: "0.3.0-rc.4" });
  assert.deepEqual(assessDshVersion("0.3.1\n"), { ok: true, version: "0.3.1" });
  assert.deepEqual(assessDshVersion("custom wrapper"), { ok: true, version: null });
  const old = assessDshVersion("0.2.2-rc.5\n");
  assert.equal(old.ok, false);
  assert.ok(!old.ok && old.diagnostic.includes("0.2.2-rc.5") && old.diagnostic.includes(DSH_UPGRADE_COMMAND));
  // Lock the native-module allow-list literally: npm 11 skips dependency scripts without it.
  assert.ok(
    !old.ok &&
      old.diagnostic.includes("--allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs"),
  );

  const raw = 'Internal error: no adapter registered for provider "tp1"';
  assert.ok(explainDshCompatError(raw).startsWith(raw));
  assert.ok(explainDshCompatError(raw).includes(MIN_DSH_VERSION));
  assert.ok(explainDshCompatError(raw).includes(DSH_UPGRADE_COMMAND));
  assert.equal(explainDshCompatError(explainDshCompatError(raw)), explainDshCompatError(raw), "idempotent");
  assert.equal(explainDshCompatError("other failure"), "other failure");
});

test("status() marks a pre-0.3.0 dsh unavailable with an upgrade diagnostic", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-030-status-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const fakeDsh = async (version: string) => {
      if (process.platform === "win32") {
        const file = join(dir, `dsh-${version}.cmd`);
        await writeFile(file, `@echo ${version}\r\n`, "utf8");
        return file;
      }
      const file = join(dir, `dsh-${version}`);
      await writeFile(file, `#!/bin/sh\necho ${version}\n`, "utf8");
      await chmod(file, 0o755);
      return file;
    };
    const provider = createManagedDshProvider({ proxy });
    const oldStatus = await provider.status!({ launch: { command: await fakeDsh("0.2.2-rc.5"), args: [], env: {} } } as never);
    assert.equal(oldStatus.available, false);
    assert.match(String((oldStatus as { diagnostic?: string }).diagnostic), /0\.2\.2-rc\.5.*0\.3\.0-rc\.2/);
    const newStatus = await provider.status!({ launch: { command: await fakeDsh("0.3.0-rc.2"), args: [], env: {} } } as never);
    assert.deepEqual(newStatus, { available: true });
    const rc4Status = await provider.status!({ launch: { command: await fakeDsh("0.3.0-rc.4"), args: [], env: {} } } as never);
    assert.deepEqual(rc4Status, { available: true });
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeStore(dir: string): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  const model = (id: string, reasoningEfforts: ReasoningEffortsValue) => ({
    id,
    name: id,
    contextWindow: 128_000,
    maxTokens: 16_384,
    input: ["text" as const],
    reasoningEfforts,
  });
  await store.upsertSupplier({
    supplier: {
      id: "tp1",
      displayName: "TP1",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://tp1.invalid/v1",
      compatPreset: "qwen_compat",
      compat: compatForPreset("qwen_compat"),
      headers: {},
      models: [
        model("thinker", { off: null, low: "low", high: "high", xhigh: "xhigh" }),
        model("plain", false),
      ],
    },
    apiKey: "sk-tp1",
  });
  return store;
}

test("SupplierStore.defaultThinkingOptionFor mirrors the catalog default and skips non-reasoning models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-030-store-"));
  try {
    const store = await makeStore(dir);
    const catalog = store.buildProviderCatalog();
    const thinker = catalog.models.find((m) => m.id === '["tp1","thinker"]');
    assert.equal(thinker?.defaultThinkingOptionId, "xhigh");
    assert.equal(store.defaultThinkingOptionFor('["tp1","thinker"]'), "xhigh");
    assert.equal(store.defaultThinkingOptionFor("thinker"), "xhigh");
    assert.equal(store.defaultThinkingOptionFor('["tp1","plain"]'), null);
    // Same resolution as the overlay: an unmatched tuple is not a managed model (open-time remapping happens earlier).
    assert.equal(store.defaultThinkingOptionFor('["other","thinker"]'), null);
    assert.equal(store.defaultThinkingOptionFor('["user-route","gpt-x"]'), null);
    assert.equal(store.defaultThinkingOptionFor(""), null);
    assert.deepEqual([...store.activeSupplierIds()], ["tp1"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("restrictToManagedSuppliers keeps managed models and the current selection only", () => {
  const state: ProviderConfigState = {
    model: '["user-route","gpt-x"]',
    models: [
      { id: '["tp1","thinker"]', label: "thinker" },
      { id: '["user-route","gpt-x"]', label: "gpt-x" },
      { id: '["user-route","gpt-y"]', label: "gpt-y" },
      { id: '["deepseek-official","deepseek-v4-flash"]', label: "flash" },
    ],
    modes: [],
    thinkingOptions: [],
  };
  const store = { hasActiveManagedSuppliers: () => true, activeSupplierIds: () => new Set(["tp1"]) };
  assert.deepEqual(
    restrictToManagedSuppliers(state, store).models.map((m) => m.id),
    ['["tp1","thinker"]', '["user-route","gpt-x"]'],
  );
  const inactive = { hasActiveManagedSuppliers: () => false, activeSupplierIds: () => new Set<string>() };
  assert.equal(restrictToManagedSuppliers(state, inactive), state);
  assert.equal(restrictToManagedSuppliers(state, undefined), state);
});

function makeFakeInner() {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(e: ProviderEvent) => void>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input) => {
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };
  return { inner, sent };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("managed session.open applies the catalog thinking default when the host names none; configure maps 'default' likewise", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-030-open-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir);
    const fake = makeFakeInner();
    let captured: RunAcpProviderOptions | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      createBaseProvider: (opts) => {
        captured = opts;
        return { id: MANAGED_DSH_PROVIDER_ID, label: "DSH", connect: async () => fake.inner };
      },
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const open = (sessionId: string, extra: Record<string, unknown>) =>
      conn.send({
        type: "session.open",
        requestId: `req-${sessionId}`,
        sessionId,
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true, ...extra },
      } as ProviderInput);
    const forwarded = async (sessionId: string) => {
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === sessionId));
      const hit = fake.sent.find((i) => i.type === "session.open" && i.sessionId === sessionId);
      assert.ok(hit && hit.type === "session.open");
      return hit.config;
    };

    await open("s-default", { model: '["tp1","thinker"]' });
    assert.equal((await forwarded("s-default")).thinkingOption, "xhigh");

    await open("s-explicit", { model: '["tp1","thinker"]', thinkingOption: "low" });
    assert.equal((await forwarded("s-explicit")).thinkingOption, "low");

    await open("s-plain", { model: '["tp1","plain"]' });
    assert.equal(Object.hasOwn(await forwarded("s-plain"), "thinkingOption"), false);

    // No model at all: the overlay's acp default (first enabled model) decides the thinking default.
    await open("s-nomodel", {});
    assert.equal((await forwarded("s-nomodel")).thinkingOption, "xhigh");

    const transformer = captured?.transformers?.[0];
    assert.ok(transformer?.configure);
    const applied: unknown[] = [];
    const context = (model: string) =>
      ({
        config: { read: async () => ({ model }), set: async () => undefined },
        apply: async (change: unknown) => {
          applied.push(change);
        },
      }) as never;
    assert.equal(await transformer.configure({ target: "thinking", value: "" }, context('["tp1","thinker"]')), "handled");
    assert.equal(await transformer.configure({ target: "thinking", value: null }, context('["user-route","x"]')), "handled");
    assert.deepEqual(applied, [
      { target: "thinking", value: "xhigh" },
      { target: "thinking", value: "" },
    ]);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-thinking managed models expose no thinking tier and never forward/apply a thinking option (D1)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-030-nonthinking-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeStore(dir);
    // 1. Catalog: a non-thinking model (reasoningEfforts:false) advertises no thinking options
    //    and no default; a thinking model still advertises its levels and highest default.
    const catalog = store.buildProviderCatalog();
    const plain = catalog.models.find((m) => m.id === '["tp1","plain"]');
    assert.ok(plain);
    assert.equal(plain.thinkingOptions, undefined);
    assert.equal(plain.defaultThinkingOptionId, undefined);
    assert.equal(store.isNonThinkingManagedModel('["tp1","plain"]'), true);
    assert.equal(store.isNonThinkingManagedModel('["tp1","thinker"]'), false);
    const thinker = catalog.models.find((m) => m.id === '["tp1","thinker"]');
    assert.equal(thinker?.defaultThinkingOptionId, "xhigh");
    assert.ok(thinker?.thinkingOptions && thinker.thinkingOptions.length > 0);

    const fake = makeFakeInner();
    let captured: RunAcpProviderOptions | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      createBaseProvider: (opts) => {
        captured = opts;
        return { id: MANAGED_DSH_PROVIDER_ID, label: "DSH", connect: async () => fake.inner };
      },
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const open = (sessionId: string, extra: Record<string, unknown>) =>
      conn.send({
        type: "session.open",
        requestId: `req-${sessionId}`,
        sessionId,
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true, ...extra },
      } as ProviderInput);
    const forwarded = async (sessionId: string) => {
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === sessionId));
      const hit = fake.sent.find((i) => i.type === "session.open" && i.sessionId === sessionId);
      assert.ok(hit && hit.type === "session.open");
      return hit.config;
    };

    // 2. An explicit legacy "off", the engine's "max" auto-fallback, and "" on a non-thinking
    //    managed model are never forwarded to the inner connection.
    await open("s-off", { model: '["tp1","plain"]', thinkingOption: "off" });
    assert.equal(Object.hasOwn(await forwarded("s-off"), "thinkingOption"), false);
    await open("s-max", { model: '["tp1","plain"]', thinkingOption: "max" });
    assert.equal(Object.hasOwn(await forwarded("s-max"), "thinkingOption"), false);
    await open("s-empty", { model: '["tp1","plain"]', thinkingOption: "" });
    assert.equal(Object.hasOwn(await forwarded("s-empty"), "thinkingOption"), false);

    // 3. A thinking reset ("off"/""/null) on a non-thinking managed model is a local no-op:
    //    transformer.configure returns "handled" without calling the inner context.apply.
    const transformer = captured?.transformers?.[0];
    assert.ok(transformer?.configure);
    const applied: unknown[] = [];
    const context = (model: string) =>
      ({
        config: { read: async () => ({ model }), set: async () => undefined },
        apply: async (change: unknown) => {
          applied.push(change);
        },
      }) as never;
    assert.equal(await transformer.configure({ target: "thinking", value: "" }, context('["tp1","plain"]')), "handled");
    assert.equal(await transformer.configure({ target: "thinking", value: null }, context('["tp1","plain"]')), "handled");
    assert.equal(await transformer.configure({ target: "thinking", value: "off" }, context('["tp1","plain"]')), "handled");
    assert.deepEqual(applied, []);
    // A thinking model still resolves the empty reset to its catalog default (regression guard).
    assert.equal(await transformer.configure({ target: "thinking", value: "" }, context('["tp1","thinker"]')), "handled");
    assert.deepEqual(applied, [{ target: "thinking", value: "xhigh" }]);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("R41: managed thinking model without off (glm-5.4) maps off to lowest active level and undeclared levels to highest in open and configure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r41-thinking-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    await store.upsertSupplier({
      supplier: {
        id: "tp1",
        displayName: "TP1",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://tp1.invalid/v1",
        compatPreset: "qwen_compat",
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [
          {
            id: "glm-5.4",
            name: "glm-5.4",
            contextWindow: 1_000_000,
            maxTokens: 131_072,
            input: ["text", "image"],
            reasoningEfforts: { low: "low", high: "high", max: "max" },
          },
          {
            id: "thinker",
            name: "thinker",
            contextWindow: 128_000,
            maxTokens: 16_384,
            input: ["text"],
            reasoningEfforts: { off: null, low: "low", high: "high", xhigh: "xhigh" },
          },
          {
            id: "plain",
            name: "plain",
            contextWindow: 128_000,
            maxTokens: 16_384,
            input: ["text"],
            reasoningEfforts: false,
          },
        ],
      },
      apiKey: "sk-tp1",
    });

    // 1. Direct SupplierStore resolution contract
    const resolver = (store as unknown as {
      resolveThinkingOptionFor?: (modelId: string | null | undefined, requested: string | null | undefined) => string | null;
    }).resolveThinkingOptionFor;
    assert.equal(typeof resolver, "function", "SupplierStore.resolveThinkingOptionFor must exist");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', "off"), "low");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', "medium"), "max");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', ""), "max");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', undefined), "max");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', null), "max");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', "low"), "low");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', "high"), "high");
    assert.equal(store.resolveThinkingOptionFor('["tp1","glm-5.4"]', "max"), "max");
    assert.equal(store.resolveThinkingOptionFor('["tp1","thinker"]', "off"), "off");
    assert.equal(store.resolveThinkingOptionFor('["tp1","thinker"]', "medium"), "xhigh");
    assert.equal(store.resolveThinkingOptionFor('["tp1","plain"]', "off"), null);
    assert.equal(store.resolveThinkingOptionFor('["tp1","plain"]', "high"), null);

    // 2. session.open forwarding contract
    const fake = makeFakeInner();
    let captured: RunAcpProviderOptions | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      createBaseProvider: (opts) => {
        captured = opts;
        return { id: MANAGED_DSH_PROVIDER_ID, label: "DSH", connect: async () => fake.inner };
      },
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const open = (sessionId: string, extra: Record<string, unknown>) =>
      conn.send({
        type: "session.open",
        requestId: `req-${sessionId}`,
        sessionId,
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true, ...extra },
      } as ProviderInput);
    const forwarded = async (sessionId: string) => {
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === sessionId));
      const hit = fake.sent.find((i) => i.type === "session.open" && i.sessionId === sessionId);
      assert.ok(hit && hit.type === "session.open");
      return hit.config;
    };

    await open("r41-off", { model: '["tp1","glm-5.4"]', thinkingOption: "off" });
    assert.equal((await forwarded("r41-off")).thinkingOption, "low");
    await open("r41-medium", { model: '["tp1","glm-5.4"]', thinkingOption: "medium" });
    assert.equal((await forwarded("r41-medium")).thinkingOption, "max");
    await open("r41-omit", { model: '["tp1","glm-5.4"]' });
    assert.equal((await forwarded("r41-omit")).thinkingOption, "max");
    for (const lvl of ["low", "high", "max"] as const) {
      await open(`r41-${lvl}`, { model: '["tp1","glm-5.4"]', thinkingOption: lvl });
      assert.equal((await forwarded(`r41-${lvl}`)).thinkingOption, lvl);
    }
    await open("r41-thinker-off", { model: '["tp1","thinker"]', thinkingOption: "off" });
    assert.equal((await forwarded("r41-thinker-off")).thinkingOption, "off");

    // 3. transformer.configure contract
    const transformer = captured?.transformers?.[0];
    assert.ok(transformer?.configure);
    const applied: unknown[] = [];
    const context = (model: string) =>
      ({
        config: { read: async () => ({ model }), set: async () => undefined },
        apply: async (change: unknown) => {
          applied.push(change);
        },
      }) as never;

    assert.equal(await transformer.configure({ target: "thinking", value: "off" }, context('["tp1","glm-5.4"]')), "handled");
    assert.equal(await transformer.configure({ target: "thinking", value: "medium" }, context('["tp1","glm-5.4"]')), "handled");
    assert.equal(await transformer.configure({ target: "thinking", value: "" }, context('["tp1","glm-5.4"]')), "handled");
    assert.equal(await transformer.configure({ target: "thinking", value: null }, context('["tp1","glm-5.4"]')), "handled");
    assert.deepEqual(applied, [
      { target: "thinking", value: "low" },
      { target: "thinking", value: "max" },
      { target: "thinking", value: "max" },
      { target: "thinking", value: "max" },
    ]);
    for (const lvl of ["low", "high", "max"] as const) {
      assert.equal(await transformer.configure({ target: "thinking", value: lvl }, context('["tp1","glm-5.4"]')), "pass");
    }
    assert.equal(await transformer.configure({ target: "thinking", value: "off" }, context('["tp1","thinker"]')), "pass");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("R44: qwen4-max excludes minimal from official profile and maps explicit minimal safely to highest declared level", async () => {
  // 1. 官方画像与推断默认值均不得暴露 minimal（供应商实测 HTTP 400：level "minimal" not supported）。
  const profile = inferOfficialThinkingProfile("qwen4-max");
  assert.equal(profile.supportsReasoning, true);
  assert.ok(!profile.supportedLevels.includes("minimal"), "official qwen4-max profile must not declare minimal");
  const defaults = inferModelDefaults("qwen4-max");
  assert.ok(defaults.reasoningEfforts !== false && !("minimal" in defaults.reasoningEfforts));
  assert.ok(!modelThinkingOptions(defaults).some((option) => option.id === "minimal"));

  // 2. 以官方 supportedLevels 构建的托管 qwen4-max 模型：目录不暴露 minimal，
  //    显式 minimal 必须安全映射为最高已声明档位（max），而非透传给内层连接。
  const dir = await mkdtemp(join(tmpdir(), "dsh-r44-qwen-minimal-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    await store.upsertSupplier({
      supplier: {
        id: "tp1",
        displayName: "TP1",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://tp1.invalid/v1",
        compatPreset: "qwen_compat",
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [
          {
            id: "qwen4-max",
            name: "qwen4-max",
            contextWindow: 1_000_000,
            maxTokens: 262_144,
            input: ["text", "image"],
            reasoningEfforts: reasoningEffortsFromLevels(profile.supportedLevels),
          },
        ],
      },
      apiKey: "sk-tp1",
    });
    const managed = store.getDocument().suppliers[0]?.models[0];
    assert.ok(managed, "managed qwen4-max model must persist");
    assert.ok(!modelThinkingOptions(managed).some((option) => option.id === "minimal"));
    assert.equal(store.resolveThinkingOptionFor('["tp1","qwen4-max"]', "minimal"), "max");
    assert.equal(store.resolveThinkingOptionFor("qwen4-max", "minimal"), "max");
    for (const lvl of ["off", "low", "medium", "high", "xhigh", "max"] as const) {
      assert.equal(store.resolveThinkingOptionFor('["tp1","qwen4-max"]', lvl), lvl);
    }

    // 3. session.open 转发契约：显式 minimal 不得透传，缺省解析为最高已声明档位。
    const fake = makeFakeInner();
    let captured: RunAcpProviderOptions | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      createBaseProvider: (opts) => {
        captured = opts;
        return { id: MANAGED_DSH_PROVIDER_ID, label: "DSH", connect: async () => fake.inner };
      },
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const open = (sessionId: string, extra: Record<string, unknown>) =>
      conn.send({
        type: "session.open",
        requestId: `req-${sessionId}`,
        sessionId,
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true, ...extra },
      } as ProviderInput);
    const forwarded = async (sessionId: string) => {
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === sessionId));
      const hit = fake.sent.find((i) => i.type === "session.open" && i.sessionId === sessionId);
      assert.ok(hit && hit.type === "session.open");
      return hit.config;
    };

    await open("r44-minimal", { model: '["tp1","qwen4-max"]', thinkingOption: "minimal" });
    assert.equal((await forwarded("r44-minimal")).thinkingOption, "max");
    await open("r44-omit", { model: '["tp1","qwen4-max"]' });
    assert.equal((await forwarded("r44-omit")).thinkingOption, "max");
    await open("r44-xhigh", { model: '["tp1","qwen4-max"]', thinkingOption: "xhigh" });
    assert.equal((await forwarded("r44-xhigh")).thinkingOption, "xhigh");

    // 4. transformer.configure 契约：显式 minimal 映射为 max（handled），已声明档位透传（pass）。
    const transformer = captured?.transformers?.[0];
    assert.ok(transformer?.configure);
    const applied: unknown[] = [];
    const context = (model: string) =>
      ({
        config: { read: async () => ({ model }), set: async () => undefined },
        apply: async (change: unknown) => {
          applied.push(change);
        },
      }) as never;
    assert.equal(await transformer.configure({ target: "thinking", value: "minimal" }, context('["tp1","qwen4-max"]')), "handled");
    assert.deepEqual(applied, [{ target: "thinking", value: "max" }]);
    assert.equal(await transformer.configure({ target: "thinking", value: "xhigh" }, context('["tp1","qwen4-max"]')), "pass");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});
