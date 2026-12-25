import assert from "node:assert/strict";
import { createServer, validateHeaderName, validateHeaderValue } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fetchUpstreamModels } from "../server/model-fetcher.ts";
import { LocalUpstreamProxy, openProxiedHttpRequest } from "../server/upstream-proxy.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { classifyStructuredUpstreamFailure } from "../server/errors.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

/** 240-O R106 D3：共享请求头校验、旧数据配置错误不计熔断、同步异常清理定时器。 */

function nodeAcceptsHeaderName(name: string): boolean {
  try {
    validateHeaderName(name);
    return true;
  } catch {
    return false;
  }
}

function nodeAcceptsHeaderValue(value: string): boolean {
  try {
    validateHeaderValue("X-Test", value);
    return true;
  } catch {
    return false;
  }
}

function makeSupplier(id: string, overrides: Partial<ManagedSupplierConfig> = {}): ManagedSupplierConfig {
  const model = inferModelDefaults("qwen4-max");
  return {
    id,
    displayName: `${id}-display`,
    enabled: true,
    api: "openai-completions",
    baseURL: `https://${id}.example.com/v1`,
    compatPreset: "qwen_compat",
    compat: compatForPreset("qwen_compat"),
    headers: {},
    models: [{ id: model.id, name: model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens, input: model.input, reasoningEfforts: model.reasoningEfforts }],
    ...overrides,
  };
}

test("240-O R106 D3: shared header validation matches Node's actual header name and value rules", async () => {
  const mod = (await import("../shared/suppliers.ts")) as Record<string, unknown>;
  const isValidName = mod.isValidHttpHeaderName as ((name: string) => boolean) | undefined;
  const isValidValue = mod.isValidHttpHeaderValue as ((value: string) => boolean) | undefined;
  const findInvalid = mod.findInvalidHttpHeaders as
    | ((headers: Readonly<Record<string, string>>) => Array<{ name: string; reason: string }>)
    | undefined;
  assert.equal(typeof isValidName, "function");
  assert.equal(typeof isValidValue, "function");
  assert.equal(typeof findInvalid, "function");

  const names = [
    "X-Good", "X_Ok", "X|Pipe", "X~Tilde", "x-api-key", "Bad Name", "Bad:Name", "X-Café", "X@At", "X(1)", "",
    "X-Tab\tName", "X\nNewline", "中文头",
  ];
  for (const name of names) {
    assert.equal(isValidName!(name), nodeAcceptsHeaderName(name), `name ${JSON.stringify(name)} must follow node:http`);
  }
  const values = [
    "ok", "tab\there", "line\nbreak", "cr\rhere", "nul\u0000", "del\u007f", "cjk中文", "latiné", " leading",
    "trailing ", "", "emoji😀", "ctl\u0001", "\u0085next",
  ];
  for (const value of values) {
    assert.equal(isValidValue!(value), nodeAcceptsHeaderValue(value), `value ${JSON.stringify(value)} must follow node:http`);
  }
  const invalid = findInvalid!({
    "X-Good": "ok",
    "Bad Name": "value",
    "X-Line": "line\nbreak",
    "X-CJK": "中文值",
    "X-Also-Bad:": "x",
  });
  assert.deepEqual(invalid, [
    { name: "Bad Name", reason: "invalid_name" },
    { name: "X-Line", reason: "invalid_value" },
    { name: "X-CJK", reason: "invalid_value" },
    { name: "X-Also-Bad:", reason: "invalid_name" },
  ]);
});

test("240-O R106 D3: save and every import entry reject invalid header names/values naming the header and writing nothing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r106-d3-store-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  await store.upsertSupplier({ supplier: makeSupplier("good", { headers: { "X-Good": "ok" } }) });
  const providersPath = join(dir, "providers.json");
  const secretsPath = join(dir, "secrets.json");
  const beforeProviders = await readFile(providersPath, "utf8");
  const beforeSecrets = await readFile(secretsPath, "utf8");

  // Save: invalid name and invalid value are both rejected with the concrete header named.
  await assert.rejects(
    () => store.upsertSupplier({ supplier: makeSupplier("bad-name", { headers: { "Bad Name": "x" } }) }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Bad Name/);
      assert.match(err.message, /不合法|名称/);
      return true;
    },
  );
  await assert.rejects(
    () => store.upsertSupplier({ supplier: makeSupplier("bad-value", { headers: { "X-Line": "secretprefix\nleak" } }) }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /X-Line/);
      assert.equal(err.message.includes("secretprefix"), false, "must not echo the header value");
      assert.equal(err.message.includes("leak"), false);
      return true;
    },
  );
  // Editing an existing supplier with an invalid header is rejected too.
  await assert.rejects(
    () => store.upsertSupplier({ previousId: "good", supplier: makeSupplier("good", { headers: { "X-Bad:Name": "x" } }) }),
    /X-Bad:Name/,
  );
  assert.equal(await readFile(providersPath, "utf8"), beforeProviders);
  assert.equal(await readFile(secretsPath, "utf8"), beforeSecrets);

  // importSuppliers (local ~/.dsh style) rejects and names the concrete header.
  await assert.rejects(
    () => store.importSuppliers({ suppliers: [makeSupplier("imp1", { headers: { "Bad Header": "v" } })], mode: "merge" }),
    /Bad Header/,
  );
  // importBundleJson (external JSON bundle) rejects and names the concrete header.
  const bundle = {
    version: 1,
    exportedAt: 1,
    includeSecrets: false,
    suppliers: [makeSupplier("imp2", { headers: { "X-Ok": "ok", "X-Value-Bad": "bad\u0001value" } })],
    routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
  };
  await assert.rejects(() => store.importBundleJson(JSON.stringify(bundle), "merge"), /X-Value-Bad/);
  assert.equal(await readFile(providersPath, "utf8"), beforeProviders);
  assert.equal(await readFile(secretsPath, "utf8"), beforeSecrets);
  assert.deepEqual(store.getDocument().suppliers.map((s) => s.id), ["good"]);
});

test("240-O R106 D3: legacy persisted invalid headers still load, but upstream proxy reports a configuration error without any upstream call or breaker trip", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r106-d3-legacy-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const legacyDoc = {
    version: 1,
    suppliers: [makeSupplier("legacy", { headers: { "Bad Name": "old-value", "X-Good": "ok" } })],
    routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
  };
  await writeFile(join(dir, "providers.json"), JSON.stringify(legacyDoc, null, 2), "utf8");
  const store = new SupplierStore({ providersFilePath: join(dir, "providers.json"), secretsFilePath: join(dir, "secrets.json") });
  await store.load();
  assert.equal(store.getDocument().suppliers[0]!.headers["Bad Name"], "old-value", "legacy data must remain readable");

  let upstreamHits = 0;
  const upstream = createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalUpstreamProxy({ now: () => 1_700_001_000_000 });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-legacy", "sess-legacy", new Map([
      ["legacy", { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, ...(store.getDocument().suppliers[0]!.headers ? { headers: { ...store.getDocument().suppliers[0]!.headers } } : {}) }],
    ]));
    const res = await fetch(`${baseUrl}/s/tok-legacy/legacy/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 400, "invalid legacy header config is a client-side configuration error, not an upstream 502");
    const payload = (await res.json()) as { error?: { code?: string; message?: string } };
    assert.equal(payload.error?.code, "invalid_upstream_config");
    assert.match(payload.error?.message ?? "", /Bad Name/);
    assert.equal(upstreamHits, 0, "no request may be sent upstream with an invalid header config");
    const failure = proxy.consumeLatestFailure("sess-legacy", "legacy");
    assert.ok(failure);
    assert.equal(failure!.failureKind, "none", "configuration error must not be classified as supplier_unavailable");
    assert.equal(failure!.httpStatus, 400);
    assert.equal(failure!.rawCode, "invalid_upstream_config");
    assert.match(failure!.rawMessage, /Bad Name/);
    assert.equal(classifyStructuredUpstreamFailure(failure!), "none");
  } finally {
    await proxy.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

function captureGlobalTimers() {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const active = new Set<unknown>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const timer = originalSetTimeout(fn, delay, ...args);
    active.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
    active.delete(timer);
    return originalClearTimeout(timer);
  }) as typeof clearTimeout;
  return {
    active,
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      for (const timer of active) originalClearTimeout(timer as ReturnType<typeof setTimeout>);
      active.clear();
    },
  };
}

test("240-O R106 D3: openProxiedHttpRequest clears its connect timer when request setup throws synchronously", () => {
  const timers = captureGlobalTimers();
  try {
    for (const env of [{}, { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" }]) {
      assert.throws(() =>
        openProxiedHttpRequest({
          targetUrl: new URL("http://127.0.0.1:9/v1/chat/completions"),
          method: "POST",
          headers: { "Bad Name": "x" },
          timeoutMs: 5_000,
          connectTimeoutMs: 1_000,
          env,
          onResponse: () => undefined,
          onError: () => undefined,
          onClientRequest: () => undefined,
        }),
      );
      assert.equal(timers.active.size, 0, `synchronous setup failure must clear the connect timer (env=${JSON.stringify(env)})`);
    }
  } finally {
    timers.restore();
  }
});

test("240-O R106 D3: fetchUpstreamModels rejects invalid stored/request headers before any transport and leaves no timers behind", async () => {
  const timers = captureGlobalTimers();
  try {
    for (const headers of [{ "Bad Name": "x" }, { "X-Line": "line\nbreak" }] as Array<Record<string, string>>) {
      await assert.rejects(
        () =>
          fetchUpstreamModels({
            baseURL: "http://127.0.0.1:9/v1",
            headers,
            timeoutMs: 1_000,
            retryDelayMs: 0,
            env: {},
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          const badName = Object.keys(headers)[0]!;
          assert.ok(err.message.includes(badName), `error must name ${badName}: ${err.message}`);
          assert.match(err.message, /请求头|header/i);
          return true;
        },
      );
      assert.equal(timers.active.size, 0, `invalid header must not leave overall/dispose timers (${JSON.stringify(headers)})`);
    }
  } finally {
    timers.restore();
  }
});
