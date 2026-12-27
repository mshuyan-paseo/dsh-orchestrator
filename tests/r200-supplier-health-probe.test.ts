import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SupplierStore } from "../server/supplier-store.ts";
import { SupplierHealthProbe } from "../server/supplier-health-probe.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

const MODEL = "deepseek-v4.1-flash-1214";
const DSH_USER_AGENT = "deepseek-harness/0.3.0-rc.4 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/acp";

interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
  json: Record<string, unknown> | null;
}

function sendSseSuccess(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
  res.write(
    `data: ${JSON.stringify({ id: "chatcmpl-ok", object: "chat.completion.chunk", created: 1_700_000_000, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({ id: "chatcmpl-ok", object: "chat.completion.chunk", created: 1_700_000_000, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

async function startProbeUpstream() {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = body ? JSON.parse(body) : null;
        json = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        json = null;
      }
      const path = req.url ?? "";
      requests.push({ method: req.method ?? "", path, headers: req.headers, body, json });
      const send = (status: number, payload: unknown, contentType = "application/json") => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(status, { "content-type": contentType });
        res.end(JSON.stringify(payload));
      };
      const wantsStream = json?.stream === true;
      if (path.startsWith("/slow/")) return;
      if (path.startsWith("/delayed/")) {
        if (!wantsStream) {
          send(400, { error: { code: "invalid_request_error", message: "stream must be true" } });
          return;
        }
        const timer = setTimeout(() => sendSseSuccess(res), 150);
        timer.unref?.();
        return;
      }
      if (path.startsWith("/dual/")) {
        if (wantsStream) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.write('data: {"id":"dual","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
          res.end("event: error\ndata: insufficient_quota: quota exhausted on streaming path\n\n");
          return;
        }
        send(200, { id: "chatcmpl-nonstream", choices: [{ message: { role: "assistant", content: "OK" } }] });
        return;
      }
      if (path.startsWith("/quota/")) {
        const auth = String(req.headers.authorization ?? "");
        const headerToken = String(req.headers["x-api-token"] ?? "");
        const tenant = String(req.headers["x-tenant"] ?? "");
        send(402, {
          error: {
            code: "insufficient_quota",
            message:
              `insufficient_quota: authorization=${auth}; x-api-token=${headerToken}; x-tenant=${tenant}; raw=sk-test-secret ` +
              "tail-".repeat(100),
          },
        });
        return;
      }
      if (path.startsWith("/quota400/")) {
        send(400, { error: { code: "insufficient_quota", message: "quota exhausted on this route" } });
        return;
      }
      if (path.startsWith("/503/")) {
        send(503, { error: { code: "service_unavailable", message: "Service temporarily unavailable" } });
        return;
      }
      if (path.startsWith("/429/")) {
        send(429, { error: { code: "rate_limit_exceeded", message: "Too many requests" } });
        return;
      }
      if (path.startsWith("/protocol400/")) {
        send(400, {
          error: {
            code: "invalid_request_error",
            message: "max_tokens is not accepted by this route; echoed Authorization: Bearer sk-test-secret",
          },
        });
        return;
      }
      if (path.startsWith("/fake200text/")) {
        send(
          200,
          { error: { code: "insufficient_quota", message: "disguised quota inside text/plain 200 for sk-test-secret" } },
          "text/plain; charset=utf-8",
        );
        return;
      }
      if (path.startsWith("/fake200quota/")) {
        send(200, { error: { code: "insufficient_quota", message: "disguised quota error inside HTTP 200" } });
        return;
      }
      if (path.startsWith("/fake200/")) {
        send(200, { code: 429, message: "disguised rate limit for sk-test-secret Bearer sk-test-secret" }, "text/plain");
        return;
      }
      if (path.startsWith("/invalidjson200/")) {
        send(200, "<html>OK</html>", "text/html");
        return;
      }
      if (path.startsWith("/empty200/")) {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end();
        }
        return;
      }
      if (path.startsWith("/sse-error-generic/")) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write('data: {"id":"sse","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
        res.end("event: error\ndata: upstream exploded without json\n\n");
        return;
      }
      if (path.startsWith("/sse-no-terminal/")) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write('data: {"id":"sse","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
        res.end();
        return;
      }
      // OpenAI-compatible streaming routes only: the captured real dsh client always sends stream:true.
      if (!wantsStream) {
        send(400, { error: { code: "invalid_request_error", message: "stream must be true" } });
        return;
      }
      sendSseSuccess(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeSupplier(id: string, baseURL: string, models: string[], overrides: Partial<ManagedSupplierConfig> = {}): ManagedSupplierConfig {
  return {
    id,
    displayName: `${id}-display`,
    enabled: true,
    api: "openai-completions",
    baseURL,
    compatPreset: "qwen_compat",
    compat: compatForPreset("qwen_compat"),
    headers: {},
    models: models.map((modelName) => {
      const d = inferModelDefaults(modelName);
      return {
        id: d.id,
        name: d.name,
        contextWindow: d.contextWindow,
        maxTokens: d.maxTokens,
        input: d.input,
        reasoningEfforts: d.reasoningEfforts,
      };
    }),
    ...overrides,
  };
}

interface FixtureOptions {
  clock?: { value: number };
  env?: Readonly<Record<string, string | undefined>>;
  dshHome?: string;
}

async function makeFixture(t: { after: (fn: () => Promise<void> | void) => void }, options: FixtureOptions = {}) {
  const clock = options.clock ?? { value: 1_700_300_000_000 };
  const dir = await mkdtemp(join(tmpdir(), "dsh-r200-probe-"));
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  const upstream = await startProbeUpstream();
  const env = options.env ?? {};
  const proxy = new LocalUpstreamProxy({ now: () => clock.value, env: {} });
  let disposed = false;
  const probe = new SupplierHealthProbe({
    supplierStore: store,
    proxy,
    dshHome: options.dshHome ?? join(dir, "dsh-home"),
    env,
    now: () => clock.value,
    isDisposed: () => disposed,
  });
  t.after(async () => {
    probe.dispose();
    await proxy.close();
    await upstream.close();
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const addSupplier = async (
    id: string,
    segment: string,
    models: string[],
    extra: { apiKey?: string; overrides?: Partial<ManagedSupplierConfig>; baseURL?: string } = {},
  ): Promise<void> => {
    await store.upsertSupplier({
      supplier: makeSupplier(id, extra.baseURL ?? `${upstream.origin}/${segment}/v1/`, models, extra.overrides),
      ...(extra.apiKey !== undefined ? { apiKey: extra.apiKey } : {}),
    });
  };
  return {
    dir,
    clock,
    store,
    upstream,
    proxy,
    probe,
    env,
    addSupplier,
    dispose() {
      disposed = true;
      probe.dispose();
    },
  };
}

async function waitForRequest(requests: RecordedRequest[], count = 1, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (requests.length < count) {
    if (Date.now() - started > timeoutMs) throw new Error("mock upstream did not receive the probe request");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function assertNoSecret(value: unknown, secrets: string[], label: string): void {
  const text = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), `${label} leaked secret ${secret}`);
}

function expectedMinimalBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: "user", content: [{ type: "text", text: "Reply OK" }] }],
    stream: true,
    stream_options: { include_usage: true },
    store: false,
    max_completion_tokens: 16,
  };
}

test("R200 probe: managed 200 OK -> available, canonical lookup, normalized endpoint/auth/headers/body, updates lastSuccessAt", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("Managed-A", "available", ["qwen4-max", MODEL], {
    apiKey: "sk-test-secret",
    overrides: { displayName: "Friendly Alias", headers: { "X-Tenant": "acme" } },
  });
  const result = await f.probe.probe({ supplierId: "  managed-a  " });
  assert.equal(result.ok, true);
  assert.equal(result.classification, "available");
  assert.equal(result.canonicalSupplierId, "managed-a");
  assert.equal(result.supplierId, "Managed-A");
  assert.equal(result.testedModel, MODEL);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.code, null);
  assert.equal(result.sanitizedReason, null);
  assert.ok(result.latencyMs >= 0);
  assert.equal(result.probedAt, f.clock.value);
  assert.equal(result.throttled, undefined);
  assertNoSecret(result, ["sk-test-secret"], "available probe result");

  assert.equal(f.upstream.requests.length, 1);
  const req = f.upstream.requests[0]!;
  assert.equal(req.method, "POST");
  assert.equal(req.path, "/available/v1/chat/completions");
  assert.equal(req.headers.authorization, "Bearer sk-test-secret");
  assert.equal(req.headers["x-tenant"], "acme");
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers.accept, "application/json");
  assert.equal(req.headers["user-agent"], DSH_USER_AGENT);
  assert.equal(req.headers["accept-encoding"], "identity");
  assert.deepEqual(req.json, expectedMinimalBody(MODEL));

  let fact = f.proxy.getSupplierFailureFacts(["Managed-A"]).suppliers.find((s) => s.canonicalSupplierId === "managed-a");
  assert.equal(fact?.supplierId, "Managed-A");
  assert.equal(fact?.lastSuccessAt, f.clock.value);
  assert.equal(fact?.activeFailure, null);

  const byDisplayName = await f.probe.probe({ supplierId: "Friendly Alias" });
  assert.equal(byDisplayName.ok, false);
  assert.equal(byDisplayName.classification, "config_error");
  assert.equal(byDisplayName.testedModel, null);
  assert.equal(f.upstream.requests.length, 1, "displayName must never be used to match a supplier");
});

test("R200 probe: 402/insufficient_quota -> quota_exhausted, credentials stay native and secrets are 100% redacted", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("quota-sup", "quota", [MODEL], {
    apiKey: "sk-test-secret",
    overrides: {
      headers: {
        "X-Api-Token": "custom-token-123",
        "X-Trace": "visible",
        "X-Tenant": "acme-corp-visible",
      },
    },
  });
  const result = await f.probe.probe({ supplierId: "QUOTA-SUP", timeoutMs: 1_500 });
  assert.equal(result.ok, false);
  assert.equal(result.classification, "quota_exhausted");
  assert.equal(result.canonicalSupplierId, "quota-sup");
  assert.equal(result.supplierId, "quota-sup");
  assert.equal(result.httpStatus, 402);
  assert.equal(result.code, "insufficient_quota");
  assert.ok(result.sanitizedReason);
  assert.ok(result.sanitizedReason.length <= 300);
  assert.ok(result.sanitizedReason.includes("acme-corp-visible"), "non-secret business header values must not be over-redacted");
  assertNoSecret(result, ["sk-test-secret", "custom-token-123", "Bearer sk-test-secret"], "quota result");

  const req = f.upstream.requests[0]!;
  assert.equal(req.headers.authorization, "Bearer sk-test-secret");
  assert.equal(req.headers["x-api-token"], "custom-token-123");
  assert.equal(req.headers["x-trace"], "visible");
  assert.equal(req.headers["x-tenant"], "acme-corp-visible");

  const fact = f.proxy.getSupplierFailureFacts(["quota-sup"]).suppliers.find((s) => s.canonicalSupplierId === "quota-sup");
  assert.equal(fact?.lastSuccessAt, null);
  assert.equal(fact?.activeFailure?.kind, "quota_exhausted");
  assert.equal(fact?.activeFailure?.httpStatus, 402);
  assert.equal(fact?.activeFailure?.code, "insufficient_quota");
  assert.equal(fact?.activeFailure?.occurredAt, f.clock.value);
  assert.ok((fact?.activeFailure?.sanitizedError.length ?? 999) <= 300);
  assert.ok(fact?.activeFailure?.sanitizedError.includes("acme-corp-visible"));
  assertNoSecret(fact, ["sk-test-secret", "custom-token-123"], "quota fact");

  await f.addSupplier("quota-400-sup", "quota400", [MODEL]);
  const q400 = await f.probe.probe({ supplierId: "quota-400-sup" });
  assert.equal(q400.classification, "quota_exhausted");
  assert.equal(q400.httpStatus, 400);
  assert.equal(q400.code, "insufficient_quota");
});

test("R200 probe: HTTP 503/429 and disguised 200 errors -> non_quota; disguised quota envelope -> quota_exhausted", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("down-503", "503", [MODEL]);
  await f.addSupplier("burst-429", "429", [MODEL]);
  await f.addSupplier("fake-200", "fake200", [MODEL], { apiKey: "sk-test-secret" });
  await f.addSupplier("fake-200-quota", "fake200quota", [MODEL]);
  await f.addSupplier("sse-generic-error", "sse-error-generic", [MODEL]);

  const r503 = await f.probe.probe({ supplierId: "down-503" });
  assert.equal(r503.ok, false);
  assert.equal(r503.classification, "non_quota");
  assert.equal(r503.httpStatus, 503);
  assert.equal(r503.code, "service_unavailable");
  assert.ok(r503.sanitizedReason && r503.sanitizedReason.length <= 300);
  const f503 = f.proxy.getSupplierFailureFacts(["down-503"]).suppliers.find((s) => s.canonicalSupplierId === "down-503");
  assert.equal(f503?.activeFailure?.kind, "supplier_unavailable");
  assert.equal(f503?.activeFailure?.httpStatus, 503);

  const r429 = await f.probe.probe({ supplierId: "burst-429" });
  assert.equal(r429.ok, false);
  assert.equal(r429.classification, "non_quota");
  assert.equal(r429.httpStatus, 429);
  assert.equal(r429.code, "rate_limit_exceeded");
  const f429 = f.proxy.getSupplierFailureFacts(["burst-429"]).suppliers.find((s) => s.canonicalSupplierId === "burst-429");
  assert.equal(f429?.activeFailure?.kind, "rate_limit_burst");
  assert.equal(f429?.activeFailure?.httpStatus, 429);

  const rFake = await f.probe.probe({ supplierId: "fake-200" });
  assert.equal(rFake.ok, false);
  assert.equal(rFake.classification, "non_quota");
  assert.equal(rFake.httpStatus, 200);
  assert.equal(rFake.code, "429");
  assert.ok(rFake.sanitizedReason && rFake.sanitizedReason.length <= 300);
  assertNoSecret(rFake, ["sk-test-secret"], "disguised 200 probe result");
  const fFake = f.proxy.getSupplierFailureFacts(["fake-200"]).suppliers.find((s) => s.canonicalSupplierId === "fake-200");
  assert.equal(fFake?.lastSuccessAt, null);
  assert.equal(fFake?.activeFailure?.kind, "rate_limit_burst");
  assert.equal(fFake?.activeFailure?.httpStatus, 200);

  const rFakeQuota = await f.probe.probe({ supplierId: "fake-200-quota" });
  assert.equal(rFakeQuota.ok, false);
  assert.equal(rFakeQuota.classification, "quota_exhausted");
  assert.equal(rFakeQuota.httpStatus, 200);
  assert.equal(rFakeQuota.code, "insufficient_quota");

  const rSseError = await f.probe.probe({ supplierId: "sse-generic-error" });
  assert.equal(rSseError.ok, false);
  assert.equal(rSseError.classification, "non_quota");
  assert.equal(rSseError.httpStatus, 200);
  assert.equal(rSseError.code, null);
  assert.ok(rSseError.sanitizedReason?.includes("upstream exploded"));
  const fSse = f.proxy.getSupplierFailureFacts(["sse-generic-error"]).suppliers.find((s) => s.canonicalSupplierId === "sse-generic-error");
  assert.equal(fSse?.lastSuccessAt, null);
  assert.equal(fSse?.activeFailure?.kind, "supplier_unavailable");
  assert.equal(fSse?.activeFailure?.httpStatus, 200);
});

test("R200 probe: HTTP 400 generic parameter error -> probe_protocol_error, redacted, never records a supplier fault", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("protocol-sup", "protocol400", [MODEL], { apiKey: "sk-test-secret" });
  const result = await f.probe.probe({ supplierId: "protocol-sup" });
  assert.equal(result.ok, false);
  assert.equal(result.classification, "probe_protocol_error");
  assert.equal(result.httpStatus, 400);
  assert.equal(result.code, null, "ignored HTTP 400 records no failure fact, so the probe exposes no classified vendor code");
  assert.ok(result.sanitizedReason && result.sanitizedReason.length <= 300);
  assertNoSecret(result, ["sk-test-secret", "Bearer sk-test-secret"], "protocol error result");

  const fact = f.proxy.getSupplierFailureFacts(["protocol-sup"]).suppliers.find((s) => s.canonicalSupplierId === "protocol-sup");
  assert.ok(fact);
  assert.equal(fact.lastSuccessAt, null);
  assert.equal(fact.activeFailure, null, "probe protocol error must not falsely mark the supplier unhealthy");
});

test("R200 probe: missing / disabled / empty-model / invalid-baseURL suppliers -> config_error without upstream traffic", async (t) => {
  const f = await makeFixture(t);
  const missing = await f.probe.probe({ supplierId: "missing-sup" });
  assert.equal(missing.ok, false);
  assert.equal(missing.classification, "config_error");
  assert.equal(missing.canonicalSupplierId, "missing-sup");
  assert.equal(missing.supplierId, "missing-sup");
  assert.equal(missing.testedModel, null);
  assert.equal(missing.httpStatus, null);
  assert.equal(missing.code, null);
  assert.ok(missing.sanitizedReason);
  assert.ok(missing.latencyMs >= 0);
  assert.equal(missing.probedAt, f.clock.value);
  assert.equal(f.upstream.requests.length, 0);

  await f.addSupplier("disabled-sup", "available", [MODEL], { apiKey: "sk-test-secret", overrides: { enabled: false } });
  const disabled = await f.probe.probe({ supplierId: "DISABLED-SUP" });
  assert.equal(disabled.classification, "config_error");
  assert.equal(disabled.testedModel, null);
  assertNoSecret(disabled, ["sk-test-secret"], "disabled config_error");

  await f.addSupplier("empty-models", "available", []);
  const empty = await f.probe.probe({ supplierId: "empty-models" });
  assert.equal(empty.classification, "config_error");
  assert.equal(empty.testedModel, null);
  assert.equal(f.upstream.requests.length, 0);

  const invalidSupplier = makeSupplier("bad-url", "ftp://bad.example/v1", [MODEL]);
  const stubStore = {
    getDocument: () => ({
      version: 1 as const,
      suppliers: [invalidSupplier],
      routingRoles: { defaultModel: "", fastModel: "", complexModel: "", schedulingModel: "" },
    }),
    getSecretsSnapshot: () => ({}),
    getSecret: () => undefined,
    resolveSchedulingModelName: () => null,
    hasActiveManagedSuppliers: () => true,
  };
  const invalidProbe = new SupplierHealthProbe({
    supplierStore: stubStore as never,
    proxy: f.proxy,
    dshHome: join(f.dir, "dsh-home"),
    env: {},
    now: () => f.clock.value,
    isDisposed: () => false,
  });
  try {
    const invalid = await invalidProbe.probe({ supplierId: "bad-url" });
    assert.equal(invalid.classification, "config_error");
    assert.equal(invalid.testedModel, null);
    assert.equal(f.upstream.requests.length, 0);
  } finally {
    invalidProbe.dispose();
  }
});

test("R200 probe: model selection reuses scheduling model when owned, else latest DeepSeek, else first model; explicit override wins", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("newer", "available", ["qwen4-max", MODEL]);
  await f.addSupplier("older", "available", ["glm-5.3", "deepseek-v4.0", "deepseek-v4.1-flash-1017"]);
  await f.addSupplier("plain", "available", ["glm-5.3", "qwen4-max"]);
  assert.equal(f.store.resolveSchedulingModelName(), MODEL);

  const rNewer = await f.probe.probe({ supplierId: "newer" });
  assert.equal(rNewer.classification, "available");
  assert.equal(rNewer.testedModel, MODEL);
  assert.equal(f.upstream.requests.at(-1)!.json?.model, MODEL);

  const rOlder = await f.probe.probe({ supplierId: "older" });
  assert.equal(rOlder.classification, "available");
  assert.equal(rOlder.testedModel, "deepseek-v4.1-flash-1017", "must fall back to this supplier's newest DeepSeek");
  assert.equal(f.upstream.requests.at(-1)!.json?.model, "deepseek-v4.1-flash-1017");

  const rPlain = await f.probe.probe({ supplierId: "plain" });
  assert.equal(rPlain.classification, "available");
  assert.equal(rPlain.testedModel, "glm-5.3", "must fall back to the first enabled model");
  assert.equal(f.upstream.requests.at(-1)!.json?.model, "glm-5.3");

  const rExplicit = await f.probe.probe({ supplierId: "newer", modelName: "manual-override-model" });
  assert.equal(rExplicit.classification, "available");
  assert.equal(rExplicit.testedModel, "manual-override-model");
  assert.equal(f.upstream.requests.at(-1)!.json?.model, "manual-override-model");
});

test("R200 probe: native auth contracts — stored key wins, custom Authorization works keyless, apiKeyEnv resolves from env", async (t) => {
  const env = { R200_PROBE_ENV_KEY: "sk-env-secret-456" };
  const f = await makeFixture(t, { env });
  await f.addSupplier("header-auth", "available", [MODEL], {
    overrides: { headers: { Authorization: "Bearer header-secret-xyz", "X-Tenant": "header-tenant" } },
  });
  await f.addSupplier("env-auth", "available", [MODEL], {
    overrides: { apiKeyEnv: "R200_PROBE_ENV_KEY", headers: { "X-Tenant": "env-tenant" } },
  });
  await f.addSupplier("stored-auth", "available", [MODEL], {
    apiKey: "sk-stored-secret-789",
    overrides: {
      headers: { Authorization: "Bearer should-not-win", "X-Api-Token": "custom-header-secret-000" },
    },
  });
  await f.addSupplier("env-custom-auth", "available", [MODEL], {
    overrides: {
      apiKeyEnv: "R200_PROBE_ENV_KEY",
      headers: { Authorization: "Bearer explicit-custom-wins", "X-Env-Tenant": "custom" },
    },
  });
  await f.addSupplier("hop-sup", "available", [MODEL], {
    apiKey: "sk-hop-stored",
    overrides: {
      headers: {
        "X-Tenant": "acme-corp",
        "Proxy-Authorization": "Basic cHJveHktc2VjcmV0",
        "Accept-Encoding": "gzip, br",
        "X-Api-Token": "header-secret-token",
      },
    },
  });

  assert.equal((await f.probe.probe({ supplierId: "header-auth" })).classification, "available");
  assert.equal(f.upstream.requests.at(-1)!.headers.authorization, "Bearer header-secret-xyz");
  assert.equal(f.upstream.requests.at(-1)!.headers["x-tenant"], "header-tenant");

  assert.equal((await f.probe.probe({ supplierId: "env-auth" })).classification, "available");
  assert.equal(f.upstream.requests.at(-1)!.headers.authorization, "Bearer sk-env-secret-456");
  assert.equal(f.upstream.requests.at(-1)!.headers["x-tenant"], "env-tenant");

  assert.equal((await f.probe.probe({ supplierId: "stored-auth" })).classification, "available");
  assert.equal(f.upstream.requests.at(-1)!.headers.authorization, "Bearer sk-stored-secret-789");
  assert.equal(f.upstream.requests.at(-1)!.headers["x-api-token"], "custom-header-secret-000");

  assert.equal((await f.probe.probe({ supplierId: "env-custom-auth" })).classification, "available");
  assert.equal(f.upstream.requests.at(-1)!.headers.authorization, "Bearer explicit-custom-wins");
  assert.equal(f.upstream.requests.at(-1)!.headers["x-env-tenant"], "custom");

  assert.equal((await f.probe.probe({ supplierId: "hop-sup" })).classification, "available");
  const hop = f.upstream.requests.at(-1)!;
  assert.equal(hop.headers.authorization, "Bearer sk-hop-stored");
  assert.equal(hop.headers["x-tenant"], "acme-corp");
  assert.equal(hop.headers["x-api-token"], "header-secret-token");
  assert.equal(hop.headers["proxy-authorization"], undefined, "HOP proxy-authorization must be stripped");
  assert.equal(hop.headers["accept-encoding"], "identity", "proxy owns accept-encoding like real sessions");
});

test("R200 probe: read-only non-managed ~/.dsh fallback (acp profile + credentials refs), no writes, secrets redacted", async (t) => {
  const f = await makeFixture(t);
  const dshHome = join(f.dir, "dsh-home");
  await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
  const profilePath = join(dshHome, "profiles", "acp", "cordis.patch.yml");
  const credentialsPath = join(dshHome, ".credentials.yaml");
  const profileText = [
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    "      LocalRoute:",
    "        api: openai-completions",
    "        displayName: Local Display Alias",
    `        baseURL: ${f.upstream.origin}/local/v1/`,
    "        apiKeyEnv: R200_LOCAL_KEY",
    "        headers:",
    "          X-Local-Header: local-header-value",
    "        models:",
    "          - id: qwen4-max",
    `          - id: ${MODEL}`,
    "      LocalQuota:",
    "        api: openai-completions",
    `        baseURL: ${f.upstream.origin}/quota/v1/`,
    "        apiKeyEnv: R200_LOCAL_KEY",
    "        models:",
    `          - id: ${MODEL}`,
    "",
  ].join("\n");
  const credentialsText = ["refs:", "  R200_LOCAL_KEY: sk-local-secret-abc123", ""].join("\n");
  await writeFile(profilePath, profileText, "utf8");
  await writeFile(credentialsPath, credentialsText, "utf8");
  const beforeProfile = await readFile(profilePath, "utf8");
  const beforeCredentials = await readFile(credentialsPath, "utf8");

  f.probe.dispose();
  const localProbe = new SupplierHealthProbe({
    supplierStore: f.store,
    proxy: f.proxy,
    dshHome,
    env: {},
    now: () => f.clock.value,
    isDisposed: () => false,
  });
  t.after(() => localProbe.dispose());
  const result = await localProbe.probe({ supplierId: "localroute" });
  assert.equal(result.ok, true);
  assert.equal(result.classification, "available");
  assert.equal(result.canonicalSupplierId, "localroute");
  assert.equal(result.supplierId, "LocalRoute");
  assert.equal(result.testedModel, MODEL);
  assert.equal(result.httpStatus, 200);
  assertNoSecret(result, ["sk-local-secret-abc123"], "local fallback result");
  const req = f.upstream.requests.at(-1)!;
  assert.equal(req.path, "/local/v1/chat/completions");
  assert.equal(req.headers.authorization, "Bearer sk-local-secret-abc123");
  assert.equal(req.headers["x-local-header"], "local-header-value");
  assert.deepEqual(req.json, expectedMinimalBody(MODEL));
  const fact = f.proxy.getSupplierFailureFacts(["LocalRoute"]).suppliers.find((s) => s.canonicalSupplierId === "localroute");
  assert.equal(fact?.supplierId, "LocalRoute");
  assert.equal(fact?.lastSuccessAt, f.clock.value);

  const display = await localProbe.probe({ supplierId: "Local Display Alias" });
  assert.equal(display.classification, "config_error", "local displayName alias must not match a route key");

  const quota = await localProbe.probe({ supplierId: "LOCALQUOTA" });
  assert.equal(quota.ok, false);
  assert.equal(quota.classification, "quota_exhausted");
  assert.equal(quota.httpStatus, 402);
  assert.ok(quota.sanitizedReason && quota.sanitizedReason.length <= 300);
  assertNoSecret(quota, ["sk-local-secret-abc123"], "local quota result");

  assert.equal(await readFile(profilePath, "utf8"), beforeProfile, "profile patch must stay byte-identical");
  assert.equal(await readFile(credentialsPath, "utf8"), beforeCredentials, "credentials file must stay byte-identical");
});

test("R200 probe: 5 concurrent calls for one canonical supplier are strict single-flight (1 upstream HTTP); later call runs again", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("single-sup", "delayed", [MODEL], { apiKey: "sk-test-secret" });
  const inputs = ["single-sup", " SINGLE-SUP ", "Single-Sup", "single-sup", "single-sup"].map((supplierId) => ({ supplierId }));
  const promises = inputs.map((input) => f.probe.probe(input));
  for (const promise of promises) assert.equal(promise, promises[0], "concurrent signal-less callers share the exact in-flight Promise");
  const results = await Promise.all(promises);
  assert.equal(f.upstream.requests.filter((req) => req.path === "/delayed/v1/chat/completions").length, 1);
  for (const result of results) {
    assert.equal(result.ok, true);
    assert.equal(result.classification, "available");
    assert.equal(result.canonicalSupplierId, "single-sup");
    assert.equal(result.supplierId, "single-sup");
  }
  const after = await f.probe.probe({ supplierId: "single-sup" });
  assert.equal(after.classification, "available");
  assert.equal(f.upstream.requests.filter((req) => req.path === "/delayed/v1/chat/completions").length, 2);
});

test("R200 probe: force:true within 10s returns cached result with throttled:true; auto probes bypass throttle; boundary is exclusive", async (t) => {
  const clock = { value: 1_700_310_000_000 };
  const f = await makeFixture(t, { clock });
  await f.addSupplier("throttle-sup", "available", [MODEL], { apiKey: "sk-test-secret" });
  const count = () => f.upstream.requests.filter((req) => req.path === "/available/v1/chat/completions").length;

  const first = await f.probe.probe({ supplierId: "throttle-sup", force: true });
  assert.equal(first.classification, "available");
  assert.equal(first.throttled, undefined);
  assert.equal(first.probedAt, clock.value);
  assert.equal(count(), 1);

  clock.value += 5_000;
  const throttled = await f.probe.probe({ supplierId: "throttle-sup", force: true });
  assert.equal(throttled.throttled, true);
  assert.equal(throttled.probedAt, first.probedAt);
  assert.equal(throttled.latencyMs, first.latencyMs);
  assert.equal(throttled.classification, "available");
  assert.equal(count(), 1, "manual force probe inside cooldown must not hit upstream");

  clock.value += 1_000;
  const auto = await f.probe.probe({ supplierId: "throttle-sup" });
  assert.equal(auto.throttled, undefined);
  assert.equal(auto.probedAt, clock.value);
  assert.equal(count(), 2, "non-force automatic probe is not throttled");

  clock.value += 1_000;
  const throttledAfterAuto = await f.probe.probe({ supplierId: "throttle-sup", force: true });
  assert.equal(throttledAfterAuto.throttled, true);
  assert.equal(throttledAfterAuto.probedAt, auto.probedAt);
  assert.equal(count(), 2);

  clock.value = auto.probedAt + 10_000;
  const boundary = await f.probe.probe({ supplierId: "throttle-sup", force: true });
  assert.equal(boundary.throttled, undefined);
  assert.equal(boundary.probedAt, clock.value);
  assert.equal(count(), 3, "a full 10s elapsed leaves the cooldown window");
});

test("R200 probe: connection refused reads proxy supplier_unavailable fact; hard client timeout is non_quota and writes no probe-side fact", { timeout: 10_000 }, async (t) => {
  const f = await makeFixture(t);
  const dead = createServer();
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", () => resolve()));
  const deadPort = (dead.address() as AddressInfo).port;
  await new Promise<void>((resolve) => dead.close(() => resolve()));

  await f.addSupplier("refused-sup", "unused", [MODEL], {
    apiKey: "sk-test-secret",
    baseURL: `http://127.0.0.1:${deadPort}/v1/`,
  });
  await f.addSupplier("timeout-sup", "slow", [MODEL], { apiKey: "sk-test-secret" });

  const refused = await f.probe.probe({ supplierId: "refused-sup", timeoutMs: 1_000 });
  assert.equal(refused.ok, false);
  assert.equal(refused.classification, "non_quota");
  assert.equal(refused.httpStatus, null);
  assert.equal(refused.code, "ECONNREFUSED");
  assert.ok(refused.sanitizedReason && refused.sanitizedReason.length <= 300);
  assertNoSecret(refused, ["sk-test-secret"], "refused probe result");
  const refusedFact = f.proxy.getSupplierFailureFacts(["refused-sup"]).suppliers.find((s) => s.canonicalSupplierId === "refused-sup");
  assert.equal(refusedFact?.activeFailure?.kind, "supplier_unavailable");
  assert.equal(refusedFact?.activeFailure?.httpStatus, null);

  const timeout = await f.probe.probe({ supplierId: "timeout-sup", timeoutMs: 1_000 });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.classification, "non_quota");
  assert.equal(timeout.httpStatus, null);
  assert.equal(timeout.code, "ETIMEDOUT");
  assert.ok(timeout.latencyMs >= 900, `expected a real ~1s timeout, got ${timeout.latencyMs}ms`);
  assert.match(timeout.sanitizedReason ?? "", /超时|timed out|timeout/i);
  assert.ok((timeout.sanitizedReason ?? "").length <= 300);
  const timeoutFact = f.proxy.getSupplierFailureFacts(["timeout-sup"]).suppliers.find((s) => s.canonicalSupplierId === "timeout-sup");
  assert.ok(timeoutFact);
  assert.equal(timeoutFact.lastSuccessAt, null);
  assert.equal(timeoutFact.activeFailure, null, "a local probe timeout is a client cancellation of the proxy request; no probe-side fault is fabricated");
});

test("R200 probe: disposed and AbortSignal cancellation reject promptly and never record a fault", { timeout: 10_000 }, async (t) => {
  const pre = await makeFixture(t);
  pre.dispose();
  await pre.addSupplier("slow-sup", "slow", [MODEL], { apiKey: "sk-test-secret" });
  await assert.rejects(pre.probe.probe({ supplierId: "slow-sup", timeoutMs: 5_000 }), /disposed/i);
  assert.equal(pre.upstream.requests.length, 0);

  const aborted = await makeFixture(t);
  await aborted.addSupplier("slow-sup", "slow", [MODEL], { apiKey: "sk-test-secret" });
  const controller = new AbortController();
  const abortedPending = aborted.probe.probe({ supplierId: "slow-sup", timeoutMs: 5_000 }, controller.signal);
  await waitForRequest(aborted.upstream.requests, 1);
  controller.abort();
  await assert.rejects(abortedPending, (error: unknown) => (error as Error)?.name === "AbortError");
  const abortFact = aborted.proxy.getSupplierFailureFacts(["slow-sup"]).suppliers.find((s) => s.canonicalSupplierId === "slow-sup");
  assert.equal(abortFact?.activeFailure, null);

  const disposed = await makeFixture(t);
  await disposed.addSupplier("slow-sup", "slow", [MODEL], { apiKey: "sk-test-secret" });
  const disposedPending = disposed.probe.probe({ supplierId: "slow-sup", timeoutMs: 5_000 });
  await waitForRequest(disposed.upstream.requests, 1);
  const beforeDispose = Date.now();
  disposed.dispose();
  await assert.rejects(disposedPending, /disposed/i);
  assert.ok(Date.now() - beforeDispose < 1_000, "dispose must cancel the in-flight probe promptly");
  const disposedFact = disposed.proxy.getSupplierFailureFacts(["slow-sup"]).suppliers.find((s) => s.canonicalSupplierId === "slow-sup");
  assert.equal(disposedFact?.activeFailure, null);
});

test("R200 probe suggestion-5: per-waiter AbortSignal — one waiter cancelling rejects only itself; shared flight completes for the others", { timeout: 10_000 }, async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("single-sup", "delayed", [MODEL], { apiKey: "sk-test-secret" });
  const delayedCount = () => f.upstream.requests.filter((req) => req.path === "/delayed/v1/chat/completions").length;

  // Later joiner cancels: only it rejects, the original signal-less waiter still gets available.
  const first = f.probe.probe({ supplierId: "single-sup" });
  const lateController = new AbortController();
  const lateJoiner = f.probe.probe({ supplierId: "single-sup" }, lateController.signal);
  assert.notEqual(lateJoiner, first, "a signal-bearing joiner gets a per-waiter cancellation promise");
  await waitForRequest(f.upstream.requests, 1);
  lateController.abort();
  await assert.rejects(lateJoiner, (error: unknown) => (error as Error)?.name === "AbortError");
  assert.equal((await first).classification, "available");
  assert.equal(delayedCount(), 1);

  // First waiter cancels: the joiner without signal still gets the shared result.
  const earlyController = new AbortController();
  const early = f.probe.probe({ supplierId: "single-sup" }, earlyController.signal);
  const second = f.probe.probe({ supplierId: "single-sup" });
  await waitForRequest(f.upstream.requests, 2);
  earlyController.abort();
  await assert.rejects(early, (error: unknown) => (error as Error)?.name === "AbortError");
  assert.equal((await second).classification, "available");
  assert.equal(delayedCount(), 2);
});

test("R200 probe misjudgment-1: real streaming session fails with SSE quota while non-stream path would return 200 — probe now follows streaming path and never clears the real failure", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("dual-stream", "dual", [MODEL], { apiKey: "sk-test-secret" });
  const t0 = f.clock.value;
  const { baseUrl } = await f.proxy.ensureStarted();
  f.proxy.registerSessionRoutes("r200-dual-reference", "r200-dual-reference-session", new Map([
    ["dual-stream", { baseUrl: `${f.upstream.origin}/dual/v1/`, apiKey: "sk-test-secret" }],
  ]));
  const referenceRes = await fetch(`${baseUrl}/s/r200-dual-reference/dual-stream/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Reply OK" }], stream: true, max_completion_tokens: 16 }),
  });
  assert.equal(referenceRes.status, 200);
  await referenceRes.text();
  const beforeProbe = f.proxy.getSupplierFailureFacts(["dual-stream"]).suppliers.find((s) => s.canonicalSupplierId === "dual-stream");
  assert.equal(beforeProbe?.activeFailure?.kind, "quota_exhausted");
  assert.equal(beforeProbe?.activeFailure?.occurredAt, t0);
  assert.equal(beforeProbe?.lastSuccessAt, null);

  f.clock.value += 1_500;
  const result = await f.probe.probe({ supplierId: "dual-stream", modelName: MODEL });
  assert.equal(result.ok, false);
  assert.equal(result.classification, "quota_exhausted");
  assert.equal(result.httpStatus, 200);
  assert.equal(result.code, null, "non-JSON SSE error frame has no structured vendor code; classification comes from the proxy fact");
  assert.equal(f.upstream.requests.at(-1)!.json?.stream, true, "probe must use the real streaming request shape");
  const afterProbe = f.proxy.getSupplierFailureFacts(["dual-stream"]).suppliers.find((s) => s.canonicalSupplierId === "dual-stream");
  assert.equal(afterProbe?.lastSuccessAt, null, "probe must not write a success that clears the streaming session's active failure");
  assert.equal(afterProbe?.activeFailure?.kind, "quota_exhausted");
  assert.equal(afterProbe?.activeFailure?.occurredAt, f.clock.value);
});

test("R200 probe misjudgment-4: text/plain HTTP 200 carrying a JSON quota error is failure for both proxy and probe, never a real-proxy success", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("fake-text-200", "fake200text", [MODEL], { apiKey: "sk-test-secret" });
  const { baseUrl } = await f.proxy.ensureStarted();
  f.proxy.registerSessionRoutes("r200-text-plain-ref", "r200-text-plain-ref-session", new Map([
    ["fake-text-200", { baseUrl: `${f.upstream.origin}/fake200text/v1/`, apiKey: "sk-test-secret" }],
  ]));
  const referenceRes = await fetch(`${baseUrl}/s/r200-text-plain-ref/fake-text-200/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Reply OK" }], stream: true }),
  });
  assert.equal(referenceRes.status, 200);
  await referenceRes.text();
  let fact = f.proxy.getSupplierFailureFacts(["fake-text-200"]).suppliers.find((s) => s.canonicalSupplierId === "fake-text-200");
  assert.equal(fact?.activeFailure?.kind, "quota_exhausted");
  assert.equal(fact?.lastSuccessAt, null, "the real proxy path must not treat a text/plain fake 200 as success");

  f.clock.value += 1_000;
  const result = await f.probe.probe({ supplierId: "fake-text-200" });
  assert.equal(result.ok, false);
  assert.equal(result.classification, "quota_exhausted");
  assert.equal(result.httpStatus, 200);
  assert.equal(result.code, "insufficient_quota");
  fact = f.proxy.getSupplierFailureFacts(["fake-text-200"]).suppliers.find((s) => s.canonicalSupplierId === "fake-text-200");
  assert.equal(fact?.lastSuccessAt, null);
  assert.equal(fact?.activeFailure?.kind, "quota_exhausted");
  assert.equal(f.clock.value - fact!.activeFailure!.occurredAt, 0, "probe classification follows the fault recorded by its own proxied request");
});

test("R200 probe suggestion-4: unprovable 2xx responses (HTML/non-JSON, empty body, SSE without terminal) are probe_protocol_error and never available", async (t) => {
  const f = await makeFixture(t);
  await f.addSupplier("html-200", "invalidjson200", [MODEL]);
  await f.addSupplier("empty-200", "empty200", [MODEL]);
  await f.addSupplier("sse-no-terminal", "sse-no-terminal", [MODEL]);
  for (const [supplierId, httpStatus] of [["html-200", 200], ["empty-200", 200], ["sse-no-terminal", 200]] as const) {
    const result = await f.probe.probe({ supplierId });
    assert.equal(result.ok, false, supplierId);
    assert.equal(result.classification, "probe_protocol_error", supplierId);
    assert.equal(result.httpStatus, httpStatus, supplierId);
    assert.ok(result.sanitizedReason && result.sanitizedReason.length <= 300, supplierId);
    const fact = f.proxy.getSupplierFailureFacts([supplierId]).suppliers.find((s) => s.canonicalSupplierId === supplierId);
    assert.equal(fact?.lastSuccessAt, null, supplierId);
    assert.equal(fact?.activeFailure, null, `${supplierId}: protocol uncertainty must not invent a supplier fault`);
  }
  assert.equal(f.upstream.requests.length, 3);
});

test("R200 probe suggestion-6: disabled managed id falls back to active local route only when no managed supplier is active", async (t) => {
  const env = { R200_FALLBACK_KEY: "sk-fallback-secret" };
  const f = await makeFixture(t, { env });
  const dshHome = join(f.dir, "dsh-home");
  await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
  await writeFile(
    join(dshHome, "profiles", "acp", "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      LocalFallback:",
      "        api: openai-completions",
      `        baseURL: ${f.upstream.origin}/local/v1/`,
      "        apiKeyEnv: R200_FALLBACK_KEY",
      "        models:",
      `          - id: ${MODEL}`,
      "",
    ].join("\n"),
    "utf8",
  );
  await f.addSupplier("LocalFallback", "available", [MODEL], {
    apiKey: "sk-managed-fallback-secret",
    baseURL: "http://127.0.0.1:1/v1/",
    overrides: { enabled: false },
  });
  assert.equal(f.store.hasActiveManagedSuppliers(), false);
  const probe = new SupplierHealthProbe({ supplierStore: f.store, proxy: f.proxy, dshHome, env, now: () => f.clock.value, isDisposed: () => false });
  t.after(() => probe.dispose());
  const local = await probe.probe({ supplierId: "localFallback" });
  assert.equal(local.ok, true);
  assert.equal(local.classification, "available");
  assert.equal(local.supplierId, "LocalFallback");
  assert.equal(f.upstream.requests.length, 1);
  assert.equal(f.upstream.requests[0]!.path, "/local/v1/chat/completions");
  assert.equal(f.upstream.requests[0]!.headers.authorization, "Bearer sk-fallback-secret");
  assertNoSecret(local, ["sk-managed-fallback-secret", "sk-fallback-secret"], "disabled-managed local fallback");

  // Once any managed supplier is active, real sessions are in managed mode and disabled ids must not resurrect a local route.
  await f.addSupplier("other-active", "available", [MODEL], { apiKey: "sk-other-secret" });
  assert.equal(f.store.hasActiveManagedSuppliers(), true);
  const masked = await probe.probe({ supplierId: "LocalFallback" });
  assert.equal(masked.ok, false);
  assert.equal(masked.classification, "config_error");
  assert.equal(f.upstream.requests.length, 1, "no local fallback in managed mode");
});
