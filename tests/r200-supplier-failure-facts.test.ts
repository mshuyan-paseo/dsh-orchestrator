import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import test from "node:test";
import {
  LocalUpstreamProxy,
  canonicalSupplierId,
  isErrorEnvelope,
  sanitizeSupplierFailureError,
  type SupplierFailureFactsSnapshot,
} from "../server/upstream-proxy.ts";

async function startMockUpstream(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function sendViaProxy(
  proxyBaseUrl: string,
  token: string,
  supplierId: string,
  path = "chat/completions",
): Promise<number> {
  const res = await fetch(
    `${proxyBaseUrl}/s/${encodeURIComponent(token)}/${encodeURIComponent(supplierId)}/${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer client-placeholder" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-1214", messages: [] }),
    },
  );
  await res.arrayBuffer();
  return res.status;
}

function supplierFacts(facts: SupplierFailureFactsSnapshot, canonical: string) {
  return facts.suppliers.find((entry) => entry.canonicalSupplierId === canonical);
}

test("R200 proxy facts: canonical id + 402 AllocationQuota -> quota_exhausted, 400 none ignored, sanitized <=300", async (t) => {
  let mode: "quota" | "bad" = "quota";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "quota") {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "AllocationQuota",
            message:
              "AllocationQuota exhausted: key=sk-test-secret header=sk-header-secret-123 authorization=Bearer sk-test-secret " +
              "long-tail-".repeat(80),
          },
        }),
      );
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "invalid_request_error", message: "bad parameter" } }));
  });
  let now = 1_700_200_000_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, env: {} });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  const { baseUrl } = await proxy.ensureStarted();
  const supplierId = "  TokenPlan  ";
  proxy.registerSessionRoutes(
    "tok-quota",
    "sess-quota",
    new Map([[supplierId, { baseUrl: upstream.baseUrl, apiKey: "sk-test-secret", headers: { "X-Api-Key": "sk-header-secret-123" } }]]),
  );
  proxy.registerSessionRoutes("tok-only-bad", "sess-only-bad", new Map([["only-bad", upstream.baseUrl]]));

  assert.equal(await sendViaProxy(baseUrl, "tok-quota", supplierId), 402);
  const facts1 = proxy.getSupplierFailureFacts();
  const first = supplierFacts(facts1, "tokenplan");
  assert.ok(first, "canonical supplier entry must exist");
  assert.equal(first.canonicalSupplierId, "tokenplan");
  assert.equal(first.supplierId, "TokenPlan");
  assert.equal(first.lastSuccessAt, null);
  assert.ok(first.activeFailure);
  assert.equal(first.activeFailure.kind, "quota_exhausted");
  assert.equal(first.activeFailure.httpStatus, 402);
  assert.equal(first.activeFailure.code, "AllocationQuota");
  assert.equal(first.activeFailure.occurredAt, now);
  assert.ok(first.activeFailure.eventId.length > 0);
  assert.ok(first.activeFailure.sanitizedError.length > 0);
  assert.ok(first.activeFailure.sanitizedError.length <= 300);
  for (const secret of ["sk-test-secret", "sk-header-secret-123", "Bearer sk-test-secret"]) {
    assert.ok(!first.activeFailure.sanitizedError.includes(secret), `fact leaked ${secret}`);
  }
  const firstEventId = first.activeFailure.eventId;

  now += 1_000;
  mode = "bad";
  assert.equal(await sendViaProxy(baseUrl, "tok-quota", supplierId), 400);
  assert.equal(await sendViaProxy(baseUrl, "tok-only-bad", "only-bad"), 400);
  const facts2 = proxy.getSupplierFailureFacts();
  assert.equal(supplierFacts(facts2, "tokenplan")?.activeFailure?.eventId, firstEventId, "400 none must not overwrite or add a fault");
  assert.equal(supplierFacts(facts2, "only-bad"), undefined, "400 none must not record a supplier fault");
});

test("R200 proxy facts: 503 -> supplier_unavailable, 429 -> rate_limit_burst, only latest fault per supplier with unique eventId", async (t) => {
  let mode: "503" | "429" = "503";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (mode === "503") {
      res.writeHead(503);
      res.end(JSON.stringify({ error: { code: "service_unavailable", message: "Service temporarily unavailable" } }));
    } else {
      res.writeHead(429);
      res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Too many requests" } }));
    }
  });
  let now = 1_700_200_100_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, env: {} });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  const { baseUrl } = await proxy.ensureStarted();
  proxy.registerSessionRoutes("tok-status", "sess-status", new Map([["Status-Supplier", upstream.baseUrl]]));

  assert.equal(await sendViaProxy(baseUrl, "tok-status", "Status-Supplier"), 503);
  const f503 = supplierFacts(proxy.getSupplierFailureFacts(), "status-supplier")?.activeFailure;
  assert.ok(f503);
  assert.equal(f503.kind, "supplier_unavailable");
  assert.equal(f503.httpStatus, 503);
  assert.equal(f503.code, "service_unavailable");
  assert.equal(f503.occurredAt, now);

  now += 250;
  mode = "429";
  assert.equal(await sendViaProxy(baseUrl, "tok-status", "Status-Supplier"), 429);
  const snapshot = proxy.getSupplierFailureFacts();
  const entries = snapshot.suppliers.filter((entry) => entry.canonicalSupplierId === "status-supplier");
  assert.equal(entries.length, 1, "one canonical entry per supplier");
  const f429 = entries[0]!.activeFailure;
  assert.ok(f429);
  assert.equal(f429.kind, "rate_limit_burst");
  assert.equal(f429.httpStatus, 429);
  assert.equal(f429.code, "rate_limit_exceeded");
  assert.equal(f429.occurredAt, now);
  assert.notEqual(f429.eventId, f503.eventId, "each recorded fault gets a fresh stable id");
  assert.equal(entries[0]!.lastSuccessAt, null);
});

test("R200 proxy facts: 429 then real 200 1.5s later clears activeFailure; disguised 200 error is not success", async (t) => {
  let mode: "429" | "ok" | "fake-200" = "429";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "429") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "ok") {
      res.end(JSON.stringify({ id: "chatcmpl-real", choices: [{ message: { role: "assistant", content: "OK" } }] }));
      return;
    }
    res.end(
      JSON.stringify({
        code: 429,
        message: "disguised rate limit for sk-test-secret Bearer sk-test-secret " + "z".repeat(500),
      }),
    );
  });
  let now = 1_700_200_200_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, env: {} });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  const { baseUrl } = await proxy.ensureStarted();
  proxy.registerSessionRoutes(
    "tok-retry",
    "sess-retry",
    new Map([["retry-supplier", { baseUrl: upstream.baseUrl, apiKey: "sk-test-secret" }]]),
  );

  assert.equal(await sendViaProxy(baseUrl, "tok-retry", "retry-supplier"), 429);
  const failed = supplierFacts(proxy.getSupplierFailureFacts(), "retry-supplier");
  assert.ok(failed?.activeFailure);
  assert.equal(failed.activeFailure.kind, "rate_limit_burst");
  const failedEventId = failed.activeFailure.eventId;
  const failedAt = failed.activeFailure.occurredAt;

  // Simulate DSH's built-in retry: the first attempt was 429, 1.5 seconds later the retry is a real 200.
  now += 1_500;
  mode = "ok";
  const successAt = now;
  assert.equal(await sendViaProxy(baseUrl, "tok-retry", "retry-supplier"), 200);
  const recovered = supplierFacts(proxy.getSupplierFailureFacts(), "retry-supplier");
  assert.equal(recovered?.lastSuccessAt, successAt);
  assert.ok(recovered!.lastSuccessAt! > failedAt);
  assert.equal(recovered?.activeFailure, null, "success after 429 must never leave a cooling fault active");

  // A 200 HTTP response carrying an error envelope is not a success: lastSuccessAt must stay put.
  now += 500;
  mode = "fake-200";
  assert.equal(await sendViaProxy(baseUrl, "tok-retry", "retry-supplier"), 200);
  const disguised = supplierFacts(proxy.getSupplierFailureFacts(), "retry-supplier");
  assert.equal(disguised?.lastSuccessAt, successAt, "disguised 200 error must not update lastSuccessAt");
  assert.ok(disguised?.activeFailure, "disguised 200 error must expose an activeFailure");
  assert.equal(disguised.activeFailure.kind, "rate_limit_burst");
  assert.equal(disguised.activeFailure.httpStatus, 200);
  assert.equal(disguised.activeFailure.code, "429");
  assert.equal(disguised.activeFailure.occurredAt, now);
  assert.notEqual(disguised.activeFailure.eventId, failedEventId);
  assert.ok(disguised.activeFailure.sanitizedError.length <= 300);
  assert.ok(!disguised.activeFailure.sanitizedError.includes("sk-test-secret"));

  now += 10;
  mode = "ok";
  assert.equal(await sendViaProxy(baseUrl, "tok-retry", "retry-supplier"), 200);
  const healed = supplierFacts(proxy.getSupplierFailureFacts(), "retry-supplier");
  assert.equal(healed?.lastSuccessAt, now);
  assert.equal(healed?.activeFailure, null);
});

test("R200 proxy facts: refused, timeout and TLS reset transport failures are only supplier_unavailable (httpStatus null)", { timeout: 15_000 }, async (t) => {
  const dead = createServer();
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", () => resolve()));
  const deadPort = (dead.address() as AddressInfo).port;
  await new Promise<void>((resolve) => dead.close(() => resolve()));

  const hanging = createServer((req, _res) => {
    req.resume();
  });
  await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", () => resolve()));
  const hangPort = (hanging.address() as AddressInfo).port;

  const resetting = createNetServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.resetAndDestroy();
    });
  });
  await new Promise<void>((resolve) => resetting.listen(0, "127.0.0.1", () => resolve()));
  const resetPort = (resetting.address() as AddressInfo).port;

  let now = 1_700_200_300_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, requestTimeoutMs: 150, connectTimeoutMs: 150, env: {} });
  t.after(async () => {
    await proxy.close();
    hanging.closeAllConnections?.();
    await new Promise<void>((resolve) => hanging.close(() => resolve()));
    await new Promise<void>((resolve) => resetting.close(() => resolve()));
  });
  const { baseUrl } = await proxy.ensureStarted();
  proxy.registerSessionRoutes("tok-net", "sess-net", new Map([
    ["refused", `http://127.0.0.1:${deadPort}/v1`],
    ["timeout", `http://127.0.0.1:${hangPort}/v1`],
    ["tls-reset", `https://127.0.0.1:${resetPort}/v1`],
  ]));

  assert.equal(await sendViaProxy(baseUrl, "tok-net", "refused"), 502);
  now += 1_000;
  assert.equal(await sendViaProxy(baseUrl, "tok-net", "timeout"), 502);
  now += 1_000;
  assert.equal(await sendViaProxy(baseUrl, "tok-net", "tls-reset"), 502);

  const facts = proxy.getSupplierFailureFacts();
  for (const [supplier, expectedCode] of [["refused", "ECONNREFUSED"], ["timeout", null], ["tls-reset", null]] as const) {
    const entry = supplierFacts(facts, supplier);
    assert.ok(entry?.activeFailure, `${supplier} must have an active failure fact`);
    assert.equal(entry.activeFailure.kind, "supplier_unavailable", `${supplier} must never be quota_exhausted`);
    assert.equal(entry.activeFailure.httpStatus, null, `${supplier} had no HTTP response`);
    assert.equal(entry.lastSuccessAt, null);
    assert.ok(entry.activeFailure.sanitizedError.length > 0 && entry.activeFailure.sanitizedError.length <= 300);
    if (expectedCode !== null) assert.equal(entry.activeFailure.code, expectedCode);
  }
  assert.match(supplierFacts(facts, "timeout")!.activeFailure!.sanitizedError, /timed out/i);
  assert.equal(facts.generatedAt, now);
});

test("R200 helpers: canonicalSupplierId, isErrorEnvelope authority and sanitize cap", () => {
  assert.equal(canonicalSupplierId("  TokenPlan  "), "tokenplan");
  assert.equal(canonicalSupplierId("MiXeD.Id"), "mixed.id");
  assert.equal(isErrorEnvelope({ code: 429, message: "rate" }), true);
  assert.equal(isErrorEnvelope({ status: "error", message: "failed" }), true);
  assert.equal(isErrorEnvelope({ error: { code: "insufficient_quota" } }), true);
  assert.equal(isErrorEnvelope({ code: 201, message: "created" }), false);
  assert.equal(isErrorEnvelope({ id: "ok", choices: [] }), false);
  const safe = sanitizeSupplierFailureError(`prefix sk-test-secret ${"x".repeat(1_000)}`, "sk-test-secret");
  assert.ok(safe.length <= 300);
  assert.ok(!safe.includes("sk-test-secret"));
});

test("R200 proxy facts v2: SSE success requires a clean terminal marker ([DONE] or finish_reason); EOF without terminal is not success", async (t) => {
  let mode: "429" | "done" | "finish" | "no-terminal" = "429";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "429") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"O"},"finish_reason":null}]}\n\n');
    if (mode === "done") {
      res.end("data: [DONE]\n\n");
      return;
    }
    if (mode === "finish") {
      res.end('data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":2}}\n\n');
      return;
    }
    // Clean socket EOF, but neither [DONE] nor a finish_reason: positive completion is unproven.
    res.end();
  });
  let now = 1_700_400_100_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, env: {} });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  const { baseUrl } = await proxy.ensureStarted();
  proxy.registerSessionRoutes("tok-sse-terminal", "sess-sse-terminal", new Map([["stream-terminal", upstream.baseUrl]]));

  assert.equal(await sendViaProxy(baseUrl, "tok-sse-terminal", "stream-terminal"), 429);
  assert.equal(supplierFacts(proxy.getSupplierFailureFacts(), "stream-terminal")?.activeFailure?.kind, "rate_limit_burst");

  now += 1_000;
  mode = "done";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-terminal", "stream-terminal"), 200);
  let fact = supplierFacts(proxy.getSupplierFailureFacts(), "stream-terminal");
  assert.equal(fact?.lastSuccessAt, now, "[DONE] with no error frame proves a clean terminal stream");
  assert.equal(fact?.activeFailure, null);

  now += 1_000;
  mode = "429";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-terminal", "stream-terminal"), 429);
  now += 1_000;
  mode = "finish";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-terminal", "stream-terminal"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "stream-terminal");
  assert.equal(fact?.lastSuccessAt, now, "normal finish_reason proves a clean terminal stream even without [DONE]");
  assert.equal(fact?.activeFailure, null);

  const successBeforeTruncated = now;
  now += 1_000;
  mode = "429";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-terminal", "stream-terminal"), 429);
  now += 1_000;
  mode = "no-terminal";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-terminal", "stream-terminal"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "stream-terminal");
  assert.equal(fact?.lastSuccessAt, successBeforeTruncated, "SSE EOF without terminal evidence must not update lastSuccessAt");
  assert.ok(fact?.activeFailure, "the prior active failure must remain active after an unproven stream");
  assert.equal(fact.activeFailure.kind, "rate_limit_burst");
});

test("R200 proxy facts v2: non-JSON/primitive SSE event:error and error frames never record success and are classified conservatively", async (t) => {
  let mode: "generic" | "quota" | "primitive" | "malformed" = "generic";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
    if (mode === "generic") {
      res.end("event: error\ndata: upstream exploded without json\n\n");
    } else if (mode === "quota") {
      res.end("event: error\ndata: insufficient_quota: streaming quota exhausted\n\ndata: [DONE]\n\n");
    } else if (mode === "primitive") {
      res.end('event: error\ndata: "plain stream failure"\n\ndata: [DONE]\n\n');
    } else {
      // A malformed data frame without event:error is not positive completion evidence either.
      res.end("data: upstream exploded without json\n\ndata: [DONE]\n\n");
    }
  });
  let now = 1_700_400_200_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, env: {} });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  const { baseUrl } = await proxy.ensureStarted();
  proxy.registerSessionRoutes("tok-sse-error", "sess-sse-error", new Map([["sse-error", upstream.baseUrl]]));

  assert.equal(await sendViaProxy(baseUrl, "tok-sse-error", "sse-error"), 200);
  let fact = supplierFacts(proxy.getSupplierFailureFacts(), "sse-error");
  assert.equal(fact?.lastSuccessAt, null, "non-JSON event:error must never update lastSuccessAt");
  assert.equal(fact?.activeFailure?.kind, "supplier_unavailable");
  assert.equal(fact?.activeFailure?.httpStatus, 200);
  assert.ok(fact?.activeFailure?.sanitizedError.includes("upstream exploded"));

  now += 1_000;
  mode = "quota";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-error", "sse-error"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "sse-error");
  assert.equal(fact?.lastSuccessAt, null);
  assert.equal(fact?.activeFailure?.kind, "quota_exhausted");
  assert.equal(fact?.activeFailure?.httpStatus, 200);

  now += 1_000;
  mode = "primitive";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-error", "sse-error"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "sse-error");
  assert.equal(fact?.lastSuccessAt, null);
  assert.equal(fact?.activeFailure?.kind, "supplier_unavailable");
  assert.ok(fact?.activeFailure?.sanitizedError.includes("plain stream failure"));

  proxy.registerSessionRoutes("tok-sse-malformed", "sess-sse-malformed", new Map([["sse-malformed", upstream.baseUrl]]));
  now += 1_000;
  mode = "malformed";
  assert.equal(await sendViaProxy(baseUrl, "tok-sse-malformed", "sse-malformed"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "sse-malformed");
  // No error event was emitted: do not invent a supplier fault, but never claim success either.
  assert.equal(fact?.lastSuccessAt ?? null, null);
  assert.equal(fact?.activeFailure ?? null, null);
});

test("R200 proxy facts v2: non-JSON media 2xx is sniffed for error envelopes regardless of content-type; plain non-JSON 200 is never success", async (t) => {
  let mode: "textplain-quota" | "html-burst" | "plain-ok" = "textplain-quota";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "textplain-quota") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: { code: "insufficient_quota", message: "disguised quota for sk-test-secret Bearer sk-test-secret" },
        }),
      );
      return;
    }
    if (mode === "html-burst") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('{"code":429,"message":"disguised burst in html"}');
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("OK but not JSON");
  });
  let now = 1_700_400_300_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, env: {} });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  const { baseUrl } = await proxy.ensureStarted();
  proxy.registerSessionRoutes(
    "tok-media",
    "sess-media",
    new Map([["media-sup", { baseUrl: upstream.baseUrl, apiKey: "sk-test-secret" }]]),
  );
  proxy.registerSessionRoutes("tok-plain", "sess-plain", new Map([["plain-sup", upstream.baseUrl]]));

  assert.equal(await sendViaProxy(baseUrl, "tok-media", "media-sup"), 200);
  let fact = supplierFacts(proxy.getSupplierFailureFacts(), "media-sup");
  assert.equal(fact?.lastSuccessAt, null, "text/plain 200 carrying a quota error envelope is not success");
  assert.equal(fact?.activeFailure?.kind, "quota_exhausted");
  assert.equal(fact?.activeFailure?.httpStatus, 200);
  assert.equal(fact?.activeFailure?.code, "insufficient_quota");
  assert.ok(fact?.activeFailure?.sanitizedError.length <= 300);
  assert.ok(!fact?.activeFailure?.sanitizedError.includes("sk-test-secret"));

  now += 1_000;
  mode = "html-burst";
  assert.equal(await sendViaProxy(baseUrl, "tok-media", "media-sup"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "media-sup");
  assert.equal(fact?.lastSuccessAt, null);
  assert.equal(fact?.activeFailure?.kind, "rate_limit_burst");
  assert.equal(fact?.activeFailure?.httpStatus, 200);
  assert.equal(fact?.activeFailure?.code, "429");

  now += 1_000;
  mode = "plain-ok";
  assert.equal(await sendViaProxy(baseUrl, "tok-plain", "plain-sup"), 200);
  fact = supplierFacts(proxy.getSupplierFailureFacts(), "plain-sup");
  assert.equal(fact?.lastSuccessAt ?? null, null, "plain non-JSON 200 must not be recorded as success");
  assert.equal(fact?.activeFailure ?? null, null);
});
