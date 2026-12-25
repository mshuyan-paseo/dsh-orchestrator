// 240-DO-r116-r4（先红后绿）：全局架构根治回归——
// ① 隐藏非枚举数组 data 索引；② 隐藏非枚举数组 getter 索引；③ 描述符安全但 get 陷阱返回 Bearer 的非抛错 Proxy；
// ④ Symbol.toStringTag getter 0 次触发。全部经公开 connect()/onEvent() 并对宿主实际 JSON.stringify 输出做零明文扫描。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnectRequest, ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";

const SK_KEY = "sk-live-AUDITR4BOUNDARY1234567890";
const BEARER_TOKEN = "eyJhbGciOiJIUzI1NiJ9.r4auditBearerPayload0123456789";
const URL_PASSWORD = "r4UrlPassw0rd";
const EMAIL = "owner.r4audit@example.invalid";
const HOME_MARKER = "AuditR4Private";
const LEAK_TOKENS = [SK_KEY, BEARER_TOKEN, URL_PASSWORD, EMAIL, HOME_MARKER];
const PLACEHOLDER = "[REDACTED]";

function assertNoLeak(text: string, label: string): void {
  for (const token of LEAK_TOKENS) {
    assert.equal(text.includes(token), false, `${label} leaked ${token}: ${text.slice(0, 1000)}`);
  }
}

async function createManagedHarness(): Promise<{
  received: ProviderEvent[];
  emitInner: (event: ProviderEvent) => void;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r116-r4-managed-"));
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
  const innerListeners = new Set<(event: ProviderEvent) => void>();
  const emitInner = (event: ProviderEvent) => {
    for (const listener of [...innerListeners]) listener(event);
  };
  const provider = createManagedDshProvider({
    proxy,
    dshHome,
    patchDir,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DeepSeek Harness (Managed)",
      connect: async (_req: ProviderConnectRequest): Promise<ProviderConnection> => ({
        version: 1,
        capabilities: ["prompt.message", "session.configure", "permission"],
        send: async (_input: ProviderInput) => undefined,
        onEvent: (listener) => {
          innerListeners.add(listener);
          return () => innerListeners.delete(listener);
        },
        close: async () => undefined,
      }),
    }),
  });
  const conn = await provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure", "permission"],
  });
  const received: ProviderEvent[] = [];
  conn.onEvent((event) => received.push(event));
  await conn.send({
    type: "session.open",
    requestId: "req-open",
    sessionId: "sess-r4",
    history: "skip",
    config: {
      cwd: dir,
      env: {},
      mcpServers: {},
      model: '["supplier-a","deepseek-v4.1-flash-1017"]',
      settings: {},
      providerOptions: {},
      persist: true,
    },
  });
  emitInner({
    type: "session.opened",
    requestId: "req-open",
    sessionId: "sess-r4",
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd: dir,
  });
  emitInner({ type: "session.ready", requestId: "req-open", sessionId: "sess-r4" });
  return {
    received,
    emitInner,
    cleanup: async () => {
      try {
        emitInner({ type: "session.closed", sessionId: "sess-r4" });
      } catch {
        // best effort
      }
      await conn.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function failedToolEvent(id: string, error: unknown): ProviderEvent {
  return {
    type: "timeline.item",
    sessionId: "sess-r4",
    item: { id, type: "tool_call", callId: `call-${id}`, name: "tool", status: "failed", error },
  } as unknown as ProviderEvent;
}

function lastTimelineItem(received: ProviderEvent[]): Extract<ProviderEvent, { type: "timeline.item" }> {
  const items = received.filter(
    (event): event is Extract<ProviderEvent, { type: "timeline.item" }> => event.type === "timeline.item",
  );
  assert.ok(items.length > 0, "timeline event must be forwarded to host");
  return items[items.length - 1]!;
}

test("240-DO-r116-r4 R4-REG-01: hidden non-enumerable array data index is dropped from a fresh cloned array and never leaks through host JSON.stringify", async () => {
  const harness = await createManagedHarness();
  try {
    const hiddenArray = new Array(1);
    Object.defineProperty(hiddenArray, "0", {
      value: `hidden index data Bearer ${BEARER_TOKEN} ${RAW_KEY()}`,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const payload = { message: `Bearer ${BEARER_TOKEN}`, safe: "ok", hiddenArray };
    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-hidden-data", payload)));
    const outItem = lastTimelineItem(harness.received.slice(before));
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); });
    assertNoLeak(serialized, "hidden non-enumerable array data host JSON");
    const outError = (outItem.item as { error: Record<string, unknown> }).error;
    assert.notEqual(outError, payload, "sanitized error must be a new plain object, never the original reference");
    const outArray = outError.hiddenArray as unknown[];
    assert.notEqual(outArray, hiddenArray, "array must be freshly cloned even when no enumerable index needed redaction");
    assert.equal(Array.isArray(outArray), true);
    assert.equal(outArray.length, 1);
    assert.equal(Object.hasOwn(outArray, 0), false, "hidden non-enumerable numeric index is not copied and stays a hole");
    assert.equal(Object.getPrototypeOf(outArray), Array.prototype);
    assert.equal(outArray[0], undefined);
    assert.equal(serialized.includes("hidden index data"), false);
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r4 R4-REG-01: hidden non-enumerable array getter index is never invoked (0 calls during sanitize and host JSON.stringify) and never leaks", async () => {
  const harness = await createManagedHarness();
  try {
    let getterCalls = 0;
    const hiddenGetterArray = new Array(1);
    Object.defineProperty(hiddenGetterArray, "0", {
      enumerable: false,
      configurable: true,
      get() {
        getterCalls += 1;
        return `hidden getter Bearer ${BEARER_TOKEN} ${SK_KEY}`;
      },
    });
    const payload = { message: `Bearer ${BEARER_TOKEN}`, safe: "ok", hiddenGetterArray };
    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-hidden-getter", payload)));
    assert.equal(getterCalls, 0, "wrapper sanitization must never invoke a hidden non-enumerable array getter");
    const outItem = lastTimelineItem(harness.received.slice(before));
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); });
    assertNoLeak(serialized, "hidden non-enumerable array getter host JSON");
    assert.equal(getterCalls, 0, "host JSON.stringify must never see the original array/getter");
    const outError = (outItem.item as { error: Record<string, unknown> }).error;
    assert.notEqual(outError, payload);
    const outArray = outError.hiddenGetterArray as unknown[];
    assert.notEqual(outArray, hiddenGetterArray);
    assert.equal(outArray.length, 1);
    assert.equal(Object.hasOwn(outArray, 0), false, "hidden getter index is dropped as a hole, never serialized");
    assert.equal(serialized.includes("hidden getter Bearer"), false);
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r4 R4-REG-02: descriptor-safe but lying-get non-throwing Proxy fails closed at walk entry with zero traps invoked and no host serialization leak", async () => {
  const harness = await createManagedHarness();
  try {
    let proxyTrapCalls = 0;
    const target: Record<string, unknown> = { message: "safe descriptor value", nested: "safe" };
    const lyingProxy = new Proxy(target, {
      get(t, prop, receiver) {
        proxyTrapCalls += 1;
        if (prop === "message") return `proxy get trap Bearer ${BEARER_TOKEN} ${SK_KEY}`;
        return Reflect.get(t, prop, receiver);
      },
      has(t, prop) {
        proxyTrapCalls += 1;
        return Reflect.has(t, prop);
      },
      ownKeys(t) {
        proxyTrapCalls += 1;
        return Reflect.ownKeys(t);
      },
      getOwnPropertyDescriptor(t, prop) {
        proxyTrapCalls += 1;
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
      getPrototypeOf(t) {
        proxyTrapCalls += 1;
        return Reflect.getPrototypeOf(t);
      },
    });
    let arrayProxyTrapCalls = 0;
    const arrayProxy = new Proxy(["safe item"], {
      get(t, prop, receiver) {
        arrayProxyTrapCalls += 1;
        if (prop === "0") return `array proxy get trap Bearer ${BEARER_TOKEN}`;
        return Reflect.get(t, prop, receiver);
      },
      getOwnPropertyDescriptor(t, prop) {
        arrayProxyTrapCalls += 1;
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
      getPrototypeOf(t) {
        arrayProxyTrapCalls += 1;
        return Reflect.getPrototypeOf(t);
      },
    });
    const payload = { message: `Bearer ${BEARER_TOKEN}`, safe: "ok", lyingProxy, arrayProxy };
    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-proxy-divergent", payload)));
    assert.equal(proxyTrapCalls, 0, "object Proxy must be rejected before any trap is invoked");
    assert.equal(arrayProxyTrapCalls, 0, "array Proxy must be rejected before Array.isArray/any trap is invoked");
    const outItem = lastTimelineItem(harness.received.slice(before));
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); });
    assertNoLeak(serialized, "divergent get Proxy host JSON");
    assert.equal(proxyTrapCalls, 0, "host serialization must never reach the original Proxy");
    assert.equal(arrayProxyTrapCalls, 0, "host serialization must never reach the original array Proxy");
    const outError = (outItem.item as { error: Record<string, unknown> }).error;
    assert.notEqual(outError, payload);
    assert.notEqual(outError.lyingProxy, lyingProxy);
    assert.notEqual(outError.arrayProxy, arrayProxy);
    assert.equal(outError.lyingProxy, PLACEHOLDER, "object Proxy fails closed to fixed placeholder");
    assert.equal(outError.arrayProxy, PLACEHOLDER, "array Proxy fails closed to fixed placeholder");
    assert.equal(serialized.includes("safe descriptor value"), false, "proxy internal target must not pass through");
    assert.equal(serialized.includes("proxy get trap Bearer"), false);
    assert.equal(serialized.includes("array proxy get trap Bearer"), false);
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r4 O-01/R4 arch: Symbol.toStringTag getters are never invoked (0 calls) on plain objects or custom classes and fresh clones are returned", async () => {
  const harness = await createManagedHarness();
  try {
    let tagGetterCalls = 0;
    const taggedPlain: Record<string, unknown> = { message: "safe plain", count: 3 };
    Object.defineProperty(taggedPlain, Symbol.toStringTag, {
      enumerable: true,
      configurable: true,
      get() {
        tagGetterCalls += 1;
        return "Object";
      },
    });
    class TaggedClass {
      field = "plain class field";
      count = 9;
    }
    Object.defineProperty(TaggedClass.prototype, Symbol.toStringTag, {
      configurable: true,
      get() {
        tagGetterCalls += 1;
        return "TaggedClass";
      },
    });
    const taggedInstance = new TaggedClass();
    const payload = { message: `Bearer ${BEARER_TOKEN}`, safe: "ok", taggedPlain, taggedInstance };
    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-tag-getter", payload)));
    assert.equal(tagGetterCalls, 0, "sanitizer must not read Symbol.toStringTag or call its getter");
    const outItem = lastTimelineItem(harness.received.slice(before));
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); });
    assertNoLeak(serialized, "Symbol.toStringTag getter host JSON");
    assert.equal(tagGetterCalls, 0, "host JSON.stringify must not encounter the original tagged objects");
    const outError = (outItem.item as { error: Record<string, unknown> }).error;
    assert.notEqual(outError, payload);
    const outPlain = outError.taggedPlain as Record<string, unknown>;
    assert.notEqual(outPlain, taggedPlain, "plain record is always a fresh clone");
    assert.equal(Object.getPrototypeOf(outPlain), Object.prototype);
    assert.equal(outPlain.message, "safe plain");
    assert.equal(outPlain.count, 3);
    assert.equal(Object.hasOwn(outPlain, Symbol.toStringTag), false, "symbol-keyed getter is not copied to clean output");
    const outClass = outError.taggedInstance as Record<string, unknown>;
    assert.notEqual(outClass, taggedInstance, "custom class instance is always a fresh plain clone");
    assert.equal(Object.getPrototypeOf(outClass), Object.prototype);
    assert.equal(outClass.field, "plain class field");
    assert.equal(outClass.count, 9);
    assert.equal(serialized.includes("TaggedClass"), false);
  } finally {
    await harness.cleanup();
  }
});

function RAW_KEY(): string {
  return `sk-live-AUDITR4BOUNDARY1234567890`;
}
