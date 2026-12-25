// 240-DO-r116-r3（先红后绿）：递归净化器特殊对象边界矩阵——
// R3-01 访问器/可调用成员 fail-closed、R3-02 Map/Set/Error/BigInt/Date/RegExp/自定义类/未知对象白名单、
// R3-03 __proto__ 自有键/原型安全与稀疏/原始值大数组预算。全部经公开 connect()/onEvent() 验证。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnectRequest, ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";

const SK_KEY = "sk-live-AUDITR3BOUNDARY1234567890";
const BEARER_TOKEN = "eyJhbGciOiJIUzI1NiJ9.r3auditBearerPayload0123456789";
const URL_PASSWORD = "r3UrlPassw0rd";
const EMAIL = "owner.r3audit@example.invalid";
const HOME_MARKER = "AuditR3Private";
const WIN_PATH = `C:\\Users\\${HOME_MARKER}\\secret-folder\\notes.txt`;
const RAW_CREDENTIALS = [
  `upstream echoed ${SK_KEY}`,
  `Authorization: Bearer ${BEARER_TOKEN}`,
  `via https://alice:${URL_PASSWORD}@proxy.invalid:8080/v1`,
  `contact ${EMAIL}`,
  `file ${WIN_PATH}`,
].join(" ");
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
  const dir = await mkdtemp(join(tmpdir(), "dsh-r116-r3-managed-"));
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
    sessionId: "sess-r3",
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
    sessionId: "sess-r3",
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd: dir,
  });
  emitInner({ type: "session.ready", requestId: "req-open", sessionId: "sess-r3" });
  return {
    received,
    emitInner,
    cleanup: async () => {
      try {
        emitInner({ type: "session.closed", sessionId: "sess-r3" });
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
    sessionId: "sess-r3",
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

test("240-DO-r116-r3 R3-01: throwing and credential-returning getters never escape the event boundary or get invoked; accessors fail closed in objects, arrays and notices", async () => {
  const harness = await createManagedHarness();
  try {
    let getterCalls = 0;
    const payload: Record<string, unknown> = { safe: "ok", message: `Bearer ${BEARER_TOKEN}` };
    Object.defineProperty(payload, "boom", {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        throw new Error(`getter threw raw ${SK_KEY} Bearer ${BEARER_TOKEN}`);
      },
    });
    Object.defineProperty(payload, "peek", {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return `Bearer ${BEARER_TOKEN} ${RAW_CREDENTIALS}`;
      },
    });
    Object.defineProperty(payload, "setterOnly", {
      enumerable: true,
      configurable: true,
      set() {
        getterCalls += 1;
      },
    });
    const sparseGetterArray = new Array(3);
    sparseGetterArray[0] = "plain";
    Object.defineProperty(sparseGetterArray, 1, {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        throw new Error(`array getter threw raw ${SK_KEY}`);
      },
    });
    payload.sparseGetterArray = sparseGetterArray;
    payload.proxyThrows = new Proxy(
      { secret: `Bearer ${BEARER_TOKEN}` },
      {
        ownKeys() {
          throw new Error(`proxy ownKeys threw raw ${SK_KEY}`);
        },
        getOwnPropertyDescriptor() {
          throw new Error(`proxy descriptor threw raw ${SK_KEY}`);
        },
      },
    );

    const before = harness.received.length;
    assert.doesNotThrow(
      () => harness.emitInner(failedToolEvent("tool-getter", payload)),
      "a throwing getter inside failed tool error must never escape into the inner event emitter",
    );
    assert.equal(harness.received.length, before + 1, "sanitized tool event must still be forwarded to the host");
    const outItem = lastTimelineItem(harness.received.slice(before));
    const outError = (outItem.item as { error: Record<string, unknown> }).error;
    assert.equal(getterCalls, 0, "sanitizer must never invoke accessor getters/setters");
    assert.equal(outError.boom, PLACEHOLDER, "throwing getter value is replaced by a fixed placeholder");
    assert.equal(outError.peek, PLACEHOLDER, "credential-returning getter value is replaced without invocation");
    assert.equal(outError.setterOnly, PLACEHOLDER, "setter-only accessor fails closed too");
    assert.equal(outError.safe, "ok");
    assert.ok(String(outError.message).includes(PLACEHOLDER));
    assert.equal(outError.proxyThrows, PLACEHOLDER, "throwing proxy traps fail closed to placeholder");
    const outArray = outError.sparseGetterArray as unknown[];
    assert.equal(outArray.length, 3);
    assert.equal(Object.hasOwn(outArray, 0), true);
    assert.equal(outArray[1], PLACEHOLDER, "array accessor slot fails closed without invoking getter");
    assert.equal(Object.hasOwn(outArray, 2), false, "hole in sparse array stays a hole");
    let serializedTool = "";
    assert.doesNotThrow(() => { serializedTool = JSON.stringify(outItem); });
    assertNoLeak(serializedTool, "getter tool event");
    assert.equal(getterCalls, 0);

    // session.notice with an accessor description must also fail closed instead of throwing.
    let noticeGetterCalls = 0;
    const notice: Record<string, unknown> = { id: "acp:notice:getter", severity: "error", title: "Notice getter" };
    Object.defineProperty(notice, "description", {
      enumerable: true,
      configurable: true,
      get() {
        noticeGetterCalls += 1;
        throw new Error(`notice getter threw ${RAW_CREDENTIALS}`);
      },
    });
    assert.doesNotThrow(
      () => harness.emitInner({ type: "session.notice", sessionId: "sess-r3", notice } as unknown as ProviderEvent),
      "notice accessor must never escape the event boundary",
    );
    const noticeEvents = harness.received
      .slice(before)
      .filter((event): event is Extract<ProviderEvent, { type: "session.notice" }> => event.type === "session.notice");
    assert.equal(noticeEvents.length, 1);
    assert.equal(noticeGetterCalls, 0, "notice getter must not be invoked");
    const outNotice = noticeEvents[0]!.notice as unknown as Record<string, unknown>;
    assert.equal(outNotice.description, PLACEHOLDER);
    assert.equal(outNotice.id, "acp:notice:getter");
    assertNoLeak(JSON.stringify(noticeEvents[0]), "getter notice event");
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r3 R3-01: callable members including own toJSON() and prototype methods are never copied or invoked; sanitized output JSON.stringify cannot re-expose credentials", async () => {
  const harness = await createManagedHarness();
  try {
    let toJSONCalls = 0;
    const payload: Record<string, unknown> = {
      message: `Bearer ${BEARER_TOKEN}`,
      toJSON() {
        toJSONCalls += 1;
        return `toJSON returned raw ${SK_KEY} Bearer ${BEARER_TOKEN}`;
      },
      nested: [
        {
          toJSON() {
            toJSONCalls += 1;
            return SK_KEY;
          },
          note: `note ${EMAIL}`,
        },
      ],
      callable: () => `arrow ${SK_KEY}`,
      symbolValue: Symbol(`symbol ${SK_KEY}`),
      undefinedValue: undefined,
    };
    class CustomPayload {
      field = `Bearer ${BEARER_TOKEN}`;
      count = 7;
      toJSON() {
        toJSONCalls += 1;
        return `custom toJSON ${SK_KEY}`;
      }
    }
    payload.custom = new CustomPayload();
    const nonEnumerableToJSON: Record<string, unknown> = { message: `Bearer ${BEARER_TOKEN}` };
    Object.defineProperty(nonEnumerableToJSON, "toJSON", {
      enumerable: false,
      configurable: true,
      value() {
        toJSONCalls += 1;
        return `hidden toJSON ${SK_KEY}`;
      },
    });
    payload.nonEnumerableToJSON = nonEnumerableToJSON;
    class OnlyPrototypeToJSON {
      note = "plain";
      toJSON() {
        toJSONCalls += 1;
        return `prototype only toJSON ${SK_KEY}`;
      }
    }
    payload.onlyPrototypeToJSON = new OnlyPrototypeToJSON();
    const arrayWithOwnToJSON: unknown[] = [1, 2, 3];
    Object.defineProperty(arrayWithOwnToJSON, "toJSON", {
      enumerable: false,
      configurable: true,
      value() {
        toJSONCalls += 1;
        return `array toJSON ${SK_KEY}`;
      },
    });
    payload.arrayWithOwnToJSON = arrayWithOwnToJSON;

    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-tojson", payload)));
    const outItem = lastTimelineItem(harness.received.slice(before));
    const outError = (outItem.item as { error: Record<string, unknown> }).error;

    assert.equal(toJSONCalls, 0, "sanitizer must not invoke user toJSON/functions");
    assert.notEqual(typeof outError.toJSON, "function", "own toJSON function must not survive into sanitized output");
    assert.equal(typeof outError.callable, "string");
    assert.equal(outError.callable, PLACEHOLDER);
    assert.equal(typeof outError.symbolValue, "string");
    assert.equal(outError.symbolValue, PLACEHOLDER);
    assert.equal(outError.undefinedValue, PLACEHOLDER);
    assert.ok(String(outError.message).includes(PLACEHOLDER));
    const nestedOut = outError.nested as Array<Record<string, unknown>>;
    assert.notEqual(typeof nestedOut[0]!.toJSON, "function");
    assert.ok(String(nestedOut[0]!.note).includes("[邮箱已隐藏]"));
    const customOut = outError.custom as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(customOut), Object.prototype, "custom class instance becomes plain object");
    assert.equal(customOut.count, 7);
    assert.ok(String(customOut.field).includes(PLACEHOLDER));
    assert.equal(typeof customOut.toJSON, "undefined", "prototype toJSON is never copied onto plain output");
    const nonEnumOut = outError.nonEnumerableToJSON as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(nonEnumOut), Object.prototype);
    assert.equal(Object.hasOwn(nonEnumOut, "toJSON"), false, "non-enumerable own toJSON is dropped from fresh clone");
    assert.ok(String(nonEnumOut.message).includes(PLACEHOLDER));
    const onlyProtoOut = outError.onlyPrototypeToJSON as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(onlyProtoOut), Object.prototype, "class with only prototype toJSON becomes plain object");
    assert.equal(onlyProtoOut.note, "plain");
    assert.equal(typeof onlyProtoOut.toJSON, "undefined");
    assert.deepEqual(outError.arrayWithOwnToJSON, [1, 2, 3], "array own members are stripped into a plain array");
    assert.equal(typeof (outError.arrayWithOwnToJSON as unknown as { toJSON?: unknown }).toJSON, "undefined");

    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); }, "sanitized event must be JSON.stringify-safe");
    assertNoLeak(serialized, "toJSON sanitized event");
    assert.equal(toJSONCalls, 0, "host serialization must not find any callable toJSON to execute");
    assert.equal(serialized.includes("toJSON returned"), false);
    assert.equal(serialized.includes("custom toJSON"), false);
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r3 R3-02: Map/Set/Error/BigInt/Date/RegExp/custom-class/unknown objects convert to redacted JSON-safe pure values without native instance pass-through", async () => {
  const harness = await createManagedHarness();
  try {
    const nestedMap = new Map<unknown, unknown>([["secret", SK_KEY]]);
    const map = new Map<unknown, unknown>([
      ["token", `Bearer ${BEARER_TOKEN}`],
      ["nested", nestedMap],
      ["objectKey", { value: SK_KEY }],
    ]);
    const set = new Set<unknown>([SK_KEY, { contact: EMAIL }, 7n]);
    const error = new Error(`boom ${RAW_CREDENTIALS}`) as Error & { code?: string; details?: unknown; cause?: unknown };
    error.name = `AuthError ${SK_KEY}`;
    error.code = "E_AUTH";
    error.details = { secret: `Bearer ${BEARER_TOKEN}`, retries: 2 };
    error.cause = new Error(`cause ${EMAIL} Bearer ${BEARER_TOKEN}`);
    const regex = new RegExp(SK_KEY, "gi");
    const spoofedMap = new Map<string, string>([["token", `Bearer ${BEARER_TOKEN}`]]);
    Object.defineProperty(spoofedMap, Symbol.toStringTag, { value: "Object", configurable: true });
    const spoofedSet = new Set<string>([SK_KEY]);
    Object.defineProperty(spoofedSet, Symbol.toStringTag, { value: "Object", configurable: true });
    const spoofedError = new Error(`spoofed error ${SK_KEY}`);
    Object.defineProperty(spoofedError, Symbol.toStringTag, { value: "Object", configurable: true });
    const spoofedDate = new Date("2026-12-25T00:00:00.000Z");
    Object.defineProperty(spoofedDate, Symbol.toStringTag, { value: "Object", configurable: true });
    const spoofedRegExp = new RegExp(SK_KEY, "i");
    Object.defineProperty(spoofedRegExp, Symbol.toStringTag, { value: "Object", configurable: true });
    class CustomPayload {
      field = `Bearer ${BEARER_TOKEN}`;
      count = 5;
      toJSON() {
        return `custom raw ${SK_KEY}`;
      }
    }
    const payload = {
      map,
      set,
      error,
      big: 9007199254740993123456789n,
      nestedBig: [10n, { deeper: 20n }],
      custom: new CustomPayload(),
      date: new Date("2026-12-25T00:00:00.000Z"),
      regex,
      spoofedMap,
      spoofedSet,
      spoofedError,
      spoofedDate,
      spoofedRegExp,
      promise: Promise.resolve(SK_KEY),
      bytes: new Uint8Array([1, 2, 3]),
      symbolValue: Symbol(`symbol ${SK_KEY}`),
      fn: () => SK_KEY,
      undef: undefined,
      plain: { safe: "ok", email: EMAIL, count: 3, flag: false, nothing: null },
    };

    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-special", payload)));
    const outItem = lastTimelineItem(harness.received.slice(before));
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); }, "sanitized event with BigInt/special objects must serialize without TypeError");
    assertNoLeak(serialized, "special object sanitized event");
    const outError = (outItem.item as { error: Record<string, unknown> }).error;

    const outMap = outError.map as unknown[];
    assert.equal(Array.isArray(outMap), true, "Map becomes a pure array of entries");
    assert.equal(outMap instanceof Map, false);
    assert.deepEqual(outMap[0], ["token", `Bearer ${PLACEHOLDER}`]);
    const nestedOutMap = outMap[1] as [string, unknown[]];
    assert.equal(nestedOutMap[0], "nested");
    assert.equal(Array.isArray(nestedOutMap[1]), true);
    assert.deepEqual(nestedOutMap[1], [["secret", PLACEHOLDER]]);
    assert.deepEqual(outMap[2], ["objectKey", { value: PLACEHOLDER }]);

    const outSet = outError.set as unknown[];
    assert.equal(Array.isArray(outSet), true, "Set becomes a pure array of elements");
    assert.equal(outSet instanceof Set, false);
    assert.equal(outSet[0], PLACEHOLDER);
    assert.ok(JSON.stringify(outSet[1]).includes("[邮箱已隐藏]"));
    assert.equal(outSet[2], "7", "BigInt set element becomes redacted string");

    const outErrorValue = outError.error as Record<string, unknown>;
    assert.equal(outErrorValue instanceof Error, false, "Error instance never passes through");
    assert.equal(Object.getPrototypeOf(outErrorValue), Object.prototype);
    assert.ok(String(outErrorValue.name).includes("AuthError"));
    assert.ok(String(outErrorValue.name).includes(PLACEHOLDER));
    assert.ok(String(outErrorValue.message).includes("boom"));
    assert.ok(String(outErrorValue.message).includes(PLACEHOLDER));
    assert.ok(typeof outErrorValue.stack === "string" && outErrorValue.stack.includes(PLACEHOLDER), "Error.stack is extracted and redacted");
    assert.equal(outErrorValue.code, "E_AUTH");
    assert.deepEqual(outErrorValue.details, { secret: `Bearer ${PLACEHOLDER}`, retries: 2 });
    const outCause = outErrorValue.cause as Record<string, unknown>;
    assert.equal(outCause instanceof Error, false);
    assert.equal(typeof outCause, "object");
    assert.ok(String(outCause.message).includes("[邮箱已隐藏]"));
    assert.ok(String(outCause.message).includes(PLACEHOLDER));

    assert.equal(typeof outError.big, "string", "BigInt becomes a JSON-safe string");
    assert.equal(outError.big, "9007199254740993123456789");
    assert.deepEqual(outError.nestedBig, ["10", { deeper: "20" }]);
    const customOut = outError.custom as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(customOut), Object.prototype);
    assert.equal(typeof customOut.field, "string");
    assert.ok(String(customOut.field).includes(PLACEHOLDER));
    assert.equal(customOut.count, 5);
    assert.equal(outError.date, "2026-12-25T00:00:00.000Z");
    assert.equal(typeof outError.regex, "string");
    assert.equal(outError.regex instanceof RegExp, false);
    assert.ok(String(outError.regex).includes(PLACEHOLDER) || String(outError.regex).includes("[路径已隐藏]"), `regex literal must be redacted: ${String(outError.regex)}`);
    assert.deepEqual(outError.spoofedMap, [["token", `Bearer ${PLACEHOLDER}`]], "real Map with spoofed Symbol.toStringTag is still branded and converted");
    assert.deepEqual(outError.spoofedSet, [PLACEHOLDER], "real Set with spoofed Symbol.toStringTag is still branded and converted");
    const spoofedErrorOut = outError.spoofedError as Record<string, unknown>;
    assert.equal(spoofedErrorOut instanceof Error, false);
    assert.ok(String(spoofedErrorOut.message).includes("spoofed error"));
    assert.ok(String(spoofedErrorOut.message).includes(PLACEHOLDER));
    assert.equal(outError.spoofedDate, "2026-12-25T00:00:00.000Z");
    assert.equal(typeof outError.spoofedRegExp, "string");
    assert.equal(outError.spoofedRegExp instanceof RegExp, false);
    assert.ok(String(outError.spoofedRegExp).includes(PLACEHOLDER) || String(outError.spoofedRegExp).includes("[路径已隐藏]"));
    assert.equal(outError.promise, PLACEHOLDER, "unknown Promise fails closed");
    assert.equal(outError.bytes, PLACEHOLDER, "unknown typed array fails closed");
    assert.equal(outError.symbolValue, PLACEHOLDER);
    assert.equal(outError.fn, PLACEHOLDER);
    assert.equal(outError.undef, PLACEHOLDER);
    assert.deepEqual(outError.plain, { safe: "ok", email: "[邮箱已隐藏]", count: 3, flag: false, nothing: null });
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r3 R3-03: own JSON __proto__ key stays an own sanitized data property and never changes the prototype or inherits attacker fields", async () => {
  const harness = await createManagedHarness();
  try {
    const rawText = `{"__proto__":{"inherited":"polluted-${SK_KEY}","secret":"Bearer ${BEARER_TOKEN}"},"message":"Bearer ${BEARER_TOKEN}","safe":"ok"}`;
    const raw = JSON.parse(rawText) as Record<string, unknown>;
    assert.equal(Object.hasOwn(raw, "__proto__"), true, "input fixture really owns a JSON __proto__ data property");
    const before = harness.received.length;
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-proto", raw)));
    const outItem = lastTimelineItem(harness.received.slice(before));
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); });
    assertNoLeak(serialized, "proto payload");
    const out = (outItem.item as { error: Record<string, unknown> }).error;
    assert.equal(Object.getPrototypeOf(out), Object.prototype, "clone prototype must stay Object.prototype");
    assert.equal(Object.hasOwn(out, "__proto__"), true, "JSON own __proto__ must survive as an own data property");
    const protoDescriptor = Object.getOwnPropertyDescriptor(out, "__proto__");
    assert.ok(protoDescriptor && "value" in protoDescriptor && protoDescriptor.enumerable === true && protoDescriptor.writable === true && protoDescriptor.configurable === true);
    assert.equal("inherited" in out, false, "attacker fields must not leak through the prototype chain");
    assert.equal(out.inherited, undefined);
    assert.equal(Object.hasOwn(out, "inherited"), false);
    assert.deepEqual(out.__proto__, { inherited: `polluted-${PLACEHOLDER}`, secret: `Bearer ${PLACEHOLDER}` });
    assert.equal(out.safe, "ok");
    assert.ok(String(out.message).includes(PLACEHOLDER));
    assert.equal(Object.hasOwn(out, "polluted"), false);
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r3 R3-03: sparse arrays preserve holes and huge sparse/primitive arrays fail closed within the node budget without scanning or expanding holes", async () => {
  const harness = await createManagedHarness();
  try {
    const small = new Array(4);
    small[1] = `Bearer ${BEARER_TOKEN}`;
    const hugeSparse = new Array(1_000_000);
    hugeSparse[0] = `first ${SK_KEY}`;
    hugeSparse[999_999] = `last Bearer ${BEARER_TOKEN}`;
    const hugePrimitive = new Array(1_000_000);
    hugePrimitive[0] = 1;
    hugePrimitive[999_999] = 2;
    const payload = { message: `Bearer ${BEARER_TOKEN}`, small, hugeSparse, hugePrimitive };
    const before = harness.received.length;
    const startedAt = Date.now();
    assert.doesNotThrow(() => harness.emitInner(failedToolEvent("tool-sparse", payload)));
    const elapsedMs = Date.now() - startedAt;
    const outItem = lastTimelineItem(harness.received.slice(before));
    const out = (outItem.item as { error: Record<string, unknown> }).error;

    const outSmall = out.small as unknown[];
    assert.equal(outSmall.length, 4);
    assert.equal(Object.hasOwn(outSmall, 0), false, "hole at index 0 must stay a hole, never become own undefined");
    assert.equal(Object.hasOwn(outSmall, 1), true);
    assert.equal(Object.hasOwn(outSmall, 2), false, "hole at index 2 must stay a hole");
    assert.equal(Object.hasOwn(outSmall, 3), false, "hole at index 3 must stay a hole");
    assert.ok(String(outSmall[1]).includes(PLACEHOLDER));
    assert.equal(out.hugeSparse, PLACEHOLDER, "array longer than node budget fails closed as placeholder instead of scanning/expanding");
    assert.equal(out.hugePrimitive, PLACEHOLDER, "primitive-only huge sparse arrays consume slot budget too");
    let serialized = "";
    assert.doesNotThrow(() => { serialized = JSON.stringify(outItem); });
    assertNoLeak(serialized, "sparse array event");
    assert.ok(serialized.length < 10_000, `sanitized payload must stay budget-bounded, got length ${serialized.length}`);
    assert.ok(elapsedMs < 1_500, `huge sparse arrays must fail closed quickly, took ${elapsedMs}ms`);
  } finally {
    await harness.cleanup();
  }
});
