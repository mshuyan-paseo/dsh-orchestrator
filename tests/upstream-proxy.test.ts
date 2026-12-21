import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import test from "node:test";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import {
  LocalUpstreamProxy,
  MAX_DEFLATE_FALLBACK_BUFFER_BYTES,
  buildProxyAuthorization,
  createDeflateDecoderWithRawFallback,
  createResponseDecompressor,
  isLoopbackHost,
  resolveOutboundProxy,
  resolveTlsServerName,
  safeDecodeProxyCredential,
  type UpstreamRouteConfig,
} from "../server/upstream-proxy.ts";
import { waitFor } from "./helpers.ts";

async function startMockUpstream(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/compatible-mode/v1`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("LocalUpstreamProxy streams responses, classifies 402/429/Aliyun/503/SSE errors, clears on 200, and blocks SSRF", async () => {
  let mode = "ok";
  let seenAuthHeader: string | undefined;
  let seenPath = "";

  const upstream = await startMockUpstream((req, res) => {
    seenAuthHeader = req.headers.authorization;
    seenPath = req.url ?? "";
    req.resume();

    if (mode === "ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl-ok", choices: [{ message: { content: "hello" } }] }));
      return;
    }
    if (mode === "402") {
      res.writeHead(402, { "content-type": "application/json", "x-request-id": "req-402" });
      res.end(JSON.stringify({ error: { code: "Arrearage", message: "Payment required" } }));
      return;
    }
    if (mode === "429-burst") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "90" });
      res.end(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "RPM exceeded" } }));
      return;
    }
    if (mode === "429-quota") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "Throttling.AllocationQuota", message: "Allocation exhausted" } }));
      return;
    }
    if (mode === "503-quota-prose") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Service unavailable near quota checker" } }));
      return;
    }
    if (mode === "sse-error") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      res.write('event: error\ndata: {"error":{"code":"insufficient_quota","message":"SSE quota exhausted"}}\n\n');
      res.end();
      return;
    }
    if (mode === "sse-ok") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    }
  });

  let now = 1_700_000_000_000;
  const proxy = new LocalUpstreamProxy({ now: () => now });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-a", "sess-a", new Map([["supplier-a", upstream.baseUrl]]));
    proxy.registerSessionRoutes("tok-b", "sess-b", new Map([["supplier-a", upstream.baseUrl]]));

    // 1. Path traversal / SSRF & unknown route rejections
    const badPath = await fetch(`${baseUrl}/s/tok-a/supplier-a/..%2Fsecret`);
    assert.equal(badPath.status, 400);
    const unknownTok = await fetch(`${baseUrl}/s/unknown/supplier-a/chat/completions`);
    assert.equal(unknownTok.status, 404);

    // 2. Clean 200 JSON forwarding preserves Authorization header without mutating telemetry
    const okRes = await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer test-dummy-key", "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-1017" }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(seenAuthHeader, "Bearer test-dummy-key");
    assert.equal(seenPath, "/compatible-mode/v1/chat/completions");
    assert.equal(proxy.consumeLatestFailure("sess-a", "supplier-a"), null);

    // 3. HTTP 402 captured accurately per session (sess-b remains isolated)
    mode = "402";
    const res402 = await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res402.status, 402);
    assert.equal(proxy.consumeLatestFailure("sess-b", "supplier-a"), null);
    const f402 = proxy.consumeLatestFailure("sess-a", "supplier-a");
    assert.equal(f402?.httpStatus, 402);
    assert.equal(f402?.rawCode, "Arrearage");
    assert.equal(f402?.requestId, "req-402");
    assert.equal(f402?.failureKind, "quota_exhausted");

    // 4. HTTP 429 + Retry-After captured with rate_limit_burst
    mode = "429-burst";
    const res429 = await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res429.status, 429);
    const f429 = proxy.consumeLatestFailure("sess-a", "supplier-a");
    assert.equal(f429?.retryAfterMs, 90_000);
    assert.equal(f429?.failureKind, "rate_limit_burst");

    // 5. Aliyun Throttling.AllocationQuota -> hard quota
    mode = "429-quota";
    await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    const fAlloc = proxy.consumeLatestFailure("sess-a", "supplier-a");
    assert.equal(fAlloc?.failureKind, "quota_exhausted");

    // 6. HTTP 503 with misleading quota prose -> none
    mode = "503-quota-prose";
    await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    const f503 = proxy.consumeLatestFailure("sess-a", "supplier-a");
    assert.equal(f503?.httpStatus, 503);
    assert.equal(f503?.failureKind, "none");

    // 7. Mid-stream SSE error frame sets fromStream: true and preserves failure; clean SSE 200 clears stale failure
    mode = "sse-error";
    const sseErrRes = await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    await sseErrRes.text();
    const fSse = proxy.consumeLatestFailure("sess-a", "supplier-a");
    assert.equal(fSse?.fromStream, true);
    assert.equal(fSse?.rawCode, "insufficient_quota");
    assert.equal(fSse?.failureKind, "quota_exhausted");

    // Leave another 402 then follow with clean SSE 200 -> clears previous failure
    mode = "402";
    await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    mode = "sse-ok";
    const sseOkRes = await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`, { method: "POST", body: "{}" });
    await sseOkRes.text();
    assert.equal(proxy.consumeLatestFailure("sess-a", "supplier-a"), null);

    // 8. Unregistering route removes route & failures cleanly
    proxy.unregisterSessionRoutes("tok-a");
    const closedRes = await fetch(`${baseUrl}/s/tok-a/supplier-a/chat/completions`);
    assert.equal(closedRes.status, 404);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("LocalUpstreamProxy decompresses gzip 402/429/SSE, captures early-aborted 429 headers, guards stale 200 clears, and honors HTTP_PROXY/NO_PROXY", async () => {
  let seenAcceptEncoding: string | undefined;
  let scenario = "gzip-429";
  let releaseDelayed200!: () => void;
  let signalDelayed200Started!: () => void;
  const delayed200Started = new Promise<void>((resolve) => {
    signalDelayed200Started = resolve;
  });

  const upstream = await startMockUpstream((req, res) => {
    seenAcceptEncoding = typeof req.headers["accept-encoding"] === "string" ? req.headers["accept-encoding"] : undefined;
    req.resume();

    if (scenario === "gzip-429") {
      const gz = gzipSync(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "Gzip burst" } }));
      res.writeHead(429, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "retry-after": "90",
      });
      res.end(gz);
      return;
    }
    if (scenario === "gzip-402") {
      const gz = gzipSync(JSON.stringify({ error: { code: "AllocationQuota", message: "Gzip quota out" } }));
      res.writeHead(402, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gz);
      return;
    }
    if (scenario === "gzip-sse-error") {
      const sse =
        'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' +
        'event: error\ndata: {"error":{"code":"insufficient_quota","message":"Gzip SSE out"}}\n\n';
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      res.end(gzipSync(sse));
      return;
    }
    if (scenario === "early-abort-429") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "75" });
      res.flushHeaders();
      req.on("close", () => res.destroy());
      return;
    }
    if (scenario === "delayed-200") {
      new Promise<void>((resolve) => {
        releaseDelayed200 = resolve;
        signalDelayed200Started();
      }).then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
      return;
    }
    res.writeHead(402, { "content-type": "application/json" });
    res.end('{"error":{"code":"Arrearage","message":"Newer 402"}}');
  });

  const now = 1_700_000_100_000;
  const proxy = new LocalUpstreamProxy({ now: () => now });

  // Mock external HTTP forward proxy server
  const forwardSeenUrls: string[] = [];
  let connectRejectionSeen = false;
  const mockForwardProxy = createServer((req, res) => {
    forwardSeenUrls.push(req.url ?? "");
    req.resume();
    res.writeHead(429, { "content-type": "application/json", "retry-after": "33" });
    res.end(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "Via forward proxy" } }));
  });
  mockForwardProxy.on("connect", (req, socket) => {
    connectRejectionSeen = req.url === "secure-upstream.invalid:443" && Boolean(req.headers["proxy-authorization"]);
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
  });
  await new Promise<void>((r) => mockForwardProxy.listen(0, "127.0.0.1", () => r()));
  const forwardPort = (mockForwardProxy.address() as AddressInfo).port;

  const proxiedEngine = new LocalUpstreamProxy({
    now: () => now,
    env: {
      http_proxy: `http://u:p@127.0.0.1:${forwardPort}`,
      https_proxy: `http://u:p@127.0.0.1:${forwardPort}`,
      no_proxy: "bypassed.invalid",
    },
  });

  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok", "sess-gz", new Map([["tp1", upstream.baseUrl]]));

    // 1. Proxy forces accept-encoding: identity AND still decodes forced gzip 429/402/SSE
    scenario = "gzip-429";
    const r429 = await fetch(`${baseUrl}/s/tok/tp1/chat/completions`, {
      method: "POST",
      headers: { "accept-encoding": "gzip, br" },
      body: "{}",
    });
    assert.equal(r429.status, 429);
    assert.equal(seenAcceptEncoding, "identity");
    await r429.text();
    const f429 = proxy.consumeLatestFailure("sess-gz", "tp1");
    assert.equal(f429?.rawCode, "Throttling.RateQuota");
    assert.equal(f429?.retryAfterMs, 90_000);
    assert.equal(f429?.failureKind, "rate_limit_burst");

    scenario = "gzip-402";
    const r402 = await fetch(`${baseUrl}/s/tok/tp1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r402.status, 402);
    await r402.text();
    const f402 = proxy.consumeLatestFailure("sess-gz", "tp1");
    assert.equal(f402?.rawCode, "AllocationQuota");
    assert.equal(f402?.failureKind, "quota_exhausted");

    scenario = "gzip-sse-error";
    const rSse = await fetch(`${baseUrl}/s/tok/tp1/chat/completions`, { method: "POST", body: "{}" });
    await rSse.text();
    const fSse = proxy.consumeLatestFailure("sess-gz", "tp1");
    assert.equal(fSse?.fromStream, true);
    assert.equal(fSse?.rawCode, "insufficient_quota");
    assert.equal(fSse?.failureKind, "quota_exhausted");

    // 2. Client aborts immediately after 429 headers -> baseline failure + retryAfterMs still preserved
    scenario = "early-abort-429";
    await new Promise<void>((resolve, reject) => {
      const clientReq = httpRequest(`${baseUrl}/s/tok/tp1/chat/completions`, { method: "POST" }, (clientRes) => {
        assert.equal(clientRes.statusCode, 429);
        clientRes.destroy();
        clientReq.destroy();
        resolve();
      });
      clientReq.on("error", (err) => {
        if (err.message.includes("aborted") || err.message.includes("destroyed")) resolve();
        else reject(err);
      });
      clientReq.end("{}");
    });
    await waitFor(() => proxy.peekLatestFailure("sess-gz", "tp1")?.httpStatus === 429);
    const abortedFail = proxy.consumeLatestFailure("sess-gz", "tp1");
    assert.equal(abortedFail?.httpStatus, 429);
    assert.equal(abortedFail?.retryAfterMs, 75_000);
    assert.equal(abortedFail?.failureKind, "rate_limit_burst");

    // 3. Stale concurrent 200 started earlier must NOT erase a newer 402
    scenario = "delayed-200";
    const pDelayed = fetch(`${baseUrl}/s/tok/tp1/chat/completions`, { method: "POST", body: "{}" });
    // Deterministic latch: wait until the stale request actually reached the upstream handler.
    await delayed200Started;
    scenario = "newer-402";
    const rNewer = await fetch(`${baseUrl}/s/tok/tp1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(rNewer.status, 402);
    await rNewer.text();
    releaseDelayed200();
    const rDelayed = await pDelayed;
    assert.equal(rDelayed.status, 200);
    await rDelayed.text();
    const preserved = proxy.peekLatestFailure("sess-gz", "tp1");
    assert.equal(preserved?.httpStatus, 402);
    assert.equal(preserved?.rawCode, "Arrearage");

    // 4. Outbound HTTP_PROXY, HTTPS CONNECT, and NO_PROXY routing
    const { baseUrl: pBase } = await proxiedEngine.ensureStarted();
    proxiedEngine.registerSessionRoutes(
      "ptok",
      "sess-proxy",
      new Map([
        ["remoteHttp", "http://remote-upstream.invalid/v1"],
        ["remoteHttps", "https://secure-upstream.invalid/v1"],
      ]),
    );
    const viaProxyRes = await fetch(`${pBase}/s/ptok/remoteHttp/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(viaProxyRes.status, 429);
    await viaProxyRes.text();
    assert.equal(forwardSeenUrls[0], "http://remote-upstream.invalid/v1/chat/completions");
    assert.equal(proxiedEngine.consumeLatestFailure("sess-proxy", "remoteHttp")?.retryAfterMs, 33_000);

    const httpsConnectErrRes = await fetch(`${pBase}/s/ptok/remoteHttps/chat/completions`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(httpsConnectErrRes.status, 502);
    await httpsConnectErrRes.text();
    assert.equal(connectRejectionSeen, true);
  } finally {
    await proxiedEngine.close();
    mockForwardProxy.closeAllConnections?.();
    await new Promise<void>((r) => mockForwardProxy.close(() => r()));
    await proxy.close();
    await upstream.close();
  }
});

test("LocalUpstreamProxy terminates truncated gzip responses without hanging and clears failures across wall-clock rollback", async () => {
  let scenario: "truncated-gzip-429" | "http-402" | "http-200" = "truncated-gzip-429";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (scenario === "truncated-gzip-429") {
      const partialGz = gzipSync('{"error":{"code":"Throttling.RateQuota","message":"Truncated"}}').subarray(0, 12);
      res.writeHead(429, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "retry-after": "88",
      });
      res.write(partialGz);
      // Simulate abrupt upstream socket drop without res.end()
      setTimeout(() => {
        res.socket?.destroy();
      }, 15);
      return;
    }
    if (scenario === "http-402") {
      res.writeHead(402, { "content-type": "application/json" });
      res.end('{"error":{"code":"AllocationQuota","message":"Out of quota"}}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });

  let now = 1_700_000_500_000;
  const proxy = new LocalUpstreamProxy({ now: () => now, requestTimeoutMs: 5_000 });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-trunc", "sess-trunc", new Map([["tp1", upstream.baseUrl]]));

    // 1. Truncated gzip stream aborts downstream promptly (well below timeout) while preserving HTTP 429 + Retry-After
    const startedAt = Date.now();
    await assert.rejects(async () => {
      const r = await fetch(`${baseUrl}/s/tok-trunc/tp1/chat/completions`, { method: "POST", body: "{}" });
      await r.text();
    });
    assert.ok(Date.now() - startedAt < 2_500, "Truncated compressed upstream hung downstream response");
    const truncFail = proxy.consumeLatestFailure("sess-trunc", "tp1");
    assert.equal(truncFail?.httpStatus, 429);
    assert.equal(truncFail?.retryAfterMs, 88_000);
    assert.equal(truncFail?.failureKind, "rate_limit_burst");

    // 2. Wall-clock jumps backwards between 402 and subsequent 200 -> monotonic seq still clears failure
    scenario = "http-402";
    const r402 = await fetch(`${baseUrl}/s/tok-trunc/tp1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r402.status, 402);
    await r402.text();
    assert.equal(proxy.peekLatestFailure("sess-trunc", "tp1")?.httpStatus, 402);

    now -= 60_000; // NTP / wall-clock rollback
    scenario = "http-200";
    const r200 = await fetch(`${baseUrl}/s/tok-trunc/tp1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r200.status, 200);
    await r200.text();
    assert.equal(proxy.consumeLatestFailure("sess-trunc", "tp1"), null);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("LocalUpstreamProxy contains post-listen server errors, recovers if server closes unexpectedly, and stays closed after explicit close()", async () => {
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const serverErrors: Error[] = [];
  const createdServers: ReturnType<typeof createServer>[] = [];
  const proxy = new LocalUpstreamProxy({
    onServerError: (err) => serverErrors.push(err),
    createServer: (listener) => {
      const server = createServer(listener);
      createdServers.push(server);
      return server;
    },
  });

  try {
    const first = await proxy.ensureStarted();
    assert.equal(createdServers.length, 1);

    // Post-listen error should be caught by onServerError without throwing unhandled 'error'.
    createdServers[0]!.emit("error", new Error("synthetic listener error"));
    assert.equal(serverErrors.length, 1);
    assert.equal(serverErrors[0]?.message, "synthetic listener error");

    // Simulate unexpected socket/server shutdown without explicit proxy.close().
    await new Promise<void>((resolve) => createdServers[0]!.close(() => resolve()));
    const second = await proxy.ensureStarted();
    assert.equal(createdServers.length, 2);
    assert.notEqual(second.port, 0);

    proxy.registerSessionRoutes("tok-recover", "sess-recover", new Map([["s1", upstream.baseUrl]]));
    const res = await fetch(`${second.baseUrl}/s/tok-recover/s1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.ok(first.baseUrl.startsWith("http://127.0.0.1:"));

    await proxy.close();
    await assert.rejects(() => proxy.ensureStarted(), /LocalUpstreamProxy has been closed/);
  } finally {
    await proxy.close().catch(() => undefined);
    await upstream.close();
  }
});

test("LocalUpstreamProxy injects route apiKey + custom headers and strips placeholder authorization for keyless routes", async () => {
  const seenHeaders: Array<{ path: string; auth: string | undefined; custom: string | undefined }> = [];
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    seenHeaders.push({
      path: req.url ?? "",
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      custom: typeof req.headers["x-custom-hdr"] === "string" ? req.headers["x-custom-hdr"] : undefined,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes(
      "tok-auth",
      "sess-auth",
      new Map<string, UpstreamRouteConfig>([
        [
          "secured",
          {
            baseUrl: `${upstream.baseUrl}/secured/v1`,
            apiKey: "sk-real-injected-999",
            headers: { "x-custom-hdr": "from-route", authorization: "Bearer should-not-win" },
          },
        ],
        [
          "keyless",
          {
            baseUrl: `${upstream.baseUrl}/keyless/v1`,
            stripAuthorization: true,
            headers: { "x-custom-hdr": "ollama-local" },
          },
        ],
      ]),
    );

    const resSecured = await fetch(`${baseUrl}/s/tok-auth/secured/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer proxy-managed" },
      body: "{}",
    });
    assert.equal(resSecured.status, 200);
    await resSecured.text();

    const resKeyless = await fetch(`${baseUrl}/s/tok-auth/keyless/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer proxy-managed" },
      body: "{}",
    });
    assert.equal(resKeyless.status, 200);
    await resKeyless.text();

    assert.deepEqual(seenHeaders, [
      { path: "/compatible-mode/v1/secured/v1/chat/completions", auth: "Bearer sk-real-injected-999", custom: "from-route" },
      { path: "/compatible-mode/v1/keyless/v1/chat/completions", auth: undefined, custom: "ollama-local" },
    ]);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("joinUpstreamUrl preserves Azure api-version / gateway key query params, merges request overrides, and omits bare '?'", async () => {
  let seenUrl = "";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    seenUrl = req.url ?? "";
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes(
      "tok-q",
      "sess-q",
      new Map([
        ["azure", `${upstream.baseUrl}?api-version=2024-06-01&key=base-key`],
        ["plain", upstream.baseUrl],
      ]),
    );

    // Request params override same-name base params; other base params survive.
    const r1 = await fetch(`${baseUrl}/s/tok-q/azure/chat/completions?api-version=override&extra=1`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(r1.status, 200);
    await r1.text();
    const u1 = new URL(seenUrl, "http://upstream.invalid");
    assert.equal(u1.pathname, "/compatible-mode/v1/chat/completions");
    assert.equal(u1.searchParams.get("api-version"), "override");
    assert.equal(u1.searchParams.get("key"), "base-key");
    assert.equal(u1.searchParams.get("extra"), "1");

    // No request query -> base query fully preserved.
    const r2 = await fetch(`${baseUrl}/s/tok-q/azure/chat/completions`, { method: "POST", body: "{}" });
    await r2.text();
    const u2 = new URL(seenUrl, "http://upstream.invalid");
    assert.equal(u2.searchParams.get("api-version"), "2024-06-01");
    assert.equal(u2.searchParams.get("key"), "base-key");

    // Multi-value request params are all kept.
    const r3 = await fetch(`${baseUrl}/s/tok-q/azure/chat/completions?tag=a&tag=b`, { method: "POST", body: "{}" });
    await r3.text();
    const u3 = new URL(seenUrl, "http://upstream.invalid");
    assert.deepEqual(u3.searchParams.getAll("tag"), ["a", "b"]);

    // Neither side has params -> no bare "?" appended.
    const r4 = await fetch(`${baseUrl}/s/tok-q/plain/chat/completions`, { method: "POST", body: "{}" });
    await r4.text();
    assert.equal(seenUrl, "/compatible-mode/v1/chat/completions");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("NO_PROXY honors IPv4/IPv6 CIDR plus legacy domain/wildcard/port rules, and loopback normalization covers expanded IPv6", () => {
  const proxyEnv = { http_proxy: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9" };
  const withNoProxy = (noProxy: string) => ({ ...proxyEnv, no_proxy: noProxy });

  // IPv4 CIDR
  assert.equal(resolveOutboundProxy(new URL("http://10.1.2.3/v1"), withNoProxy("10.0.0.0/8"), null), null);
  assert.ok(resolveOutboundProxy(new URL("http://11.1.2.3/v1"), withNoProxy("10.0.0.0/8"), null));
  assert.equal(resolveOutboundProxy(new URL("http://192.168.5.9/"), withNoProxy("192.168.0.0/16"), null), null);
  assert.ok(resolveOutboundProxy(new URL("http://192.169.0.1/"), withNoProxy("192.168.0.0/16"), null));
  // IPv6 CIDR (ULA fc00::/7 and fd00::/8)
  assert.equal(resolveOutboundProxy(new URL("http://[fd12:3456::1]/"), withNoProxy("fc00::/7"), null), null);
  assert.ok(resolveOutboundProxy(new URL("http://[2001:db8::1]/"), withNoProxy("fc00::/7"), null));
  assert.equal(resolveOutboundProxy(new URL("http://[fd00::1]/"), withNoProxy("fd00::/8"), null), null);
  assert.ok(resolveOutboundProxy(new URL("http://[fe80::1]/"), withNoProxy("fd00::/8"), null));
  // IPv4-mapped IPv6 target matches an IPv4 CIDR entry.
  assert.equal(resolveOutboundProxy(new URL("http://[::ffff:10.1.2.3]/"), withNoProxy("10.0.0.0/8"), null), null);
  // Legacy domain / wildcard / port behavior preserved.
  assert.equal(resolveOutboundProxy(new URL("http://api.corp.example/"), withNoProxy("*.corp.example"), null), null);
  assert.equal(resolveOutboundProxy(new URL("http://corp.example/"), withNoProxy(".corp.example"), null), null);
  assert.ok(resolveOutboundProxy(new URL("http://other.example/"), withNoProxy("corp.example"), null));
  assert.equal(resolveOutboundProxy(new URL("http://10.1.2.3:8080/"), withNoProxy("10.0.0.0/8:8080"), null), null);
  assert.ok(resolveOutboundProxy(new URL("http://10.1.2.3:9090/"), withNoProxy("10.0.0.0/8:8080"), null));
  assert.equal(resolveOutboundProxy(new URL("http://anything.example/"), withNoProxy("*"), null), null);

  // Expanded / zoned IPv6 loopback normalization.
  assert.equal(isLoopbackHost("0:0:0:0:0:ffff:7f00:1"), true);
  assert.equal(isLoopbackHost("::ffff:7f00:1"), true);
  assert.equal(isLoopbackHost("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackHost("[::ffff:127.0.0.1]"), true);
  assert.equal(isLoopbackHost("0:0:0:0:0:0:0:1"), true);
  assert.equal(isLoopbackHost("::1%eth0"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::ffff:8.8.8.8"), false);
  assert.equal(isLoopbackHost("10.0.0.1"), false);
  assert.equal(isLoopbackHost("fe80::1%25eth0"), false);
  assert.equal(resolveOutboundProxy(new URL("http://[0:0:0:0:0:ffff:7f00:1]/"), proxyEnv, null), null);

  // Hard constraint: enterprise intranet (10.x) and local Ollama addresses are NOT blacklisted.
  assert.ok(resolveOutboundProxy(new URL("http://10.0.0.5/v1"), proxyEnv, null));
  const proxy = new LocalUpstreamProxy();
  proxy.registerSessionRoutes(
    "tok-intranet",
    "sess-intranet",
    new Map([
      ["ollama", "http://127.0.0.1:11434/v1"],
      ["intranet", "http://10.0.0.5/v1"],
    ]),
  );
});

test("SSE inspection decodes UTF-8 across TCP chunk splits, joins multi-line data frames, and catches top-level code errors", async () => {
  let scenario: "split-chinese" | "multiline" | "toplevel" | "clean" = "split-chinese";
  const frame1 = 'data: {"choices":[{"delta":{"content":"中文思考内容"}}]}\n\n';
  const frame2 = 'event: error\ndata: {"error":{"code":"insufficient_quota","message":"额度已用尽"}}\n\n';
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (scenario === "split-chinese") {
      // Write raw HTTP framing so the body is guaranteed to split inside a multi-byte character.
      const body = Buffer.from(frame1 + frame2, "utf8");
      const splitAt = Buffer.from('data: {"choices":[{"delta":{"content":"', "utf8").length + 1;
      const socket = res.socket!;
      socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n");
      socket.write(body.subarray(0, splitAt));
      setTimeout(() => {
        socket.write(body.subarray(splitAt));
        socket.end();
      }, 30);
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (scenario === "multiline") {
      res.write('event: error\ndata: {"error":{"code":"insufficient_quota",\ndata: "message":"多行帧配额"}}\n\n');
      res.end();
      return;
    }
    if (scenario === "toplevel") {
      res.write('data: {"code":429,"message":"顶层限流"}\n\n');
      res.end();
      return;
    }
    res.write('data: {"choices":[{"delta":{"content":"正常"}}]}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-sse", "sess-sse", new Map([["sup", upstream.baseUrl]]));

    // 1. Chinese characters split across TCP chunks arrive intact (no U+FFFD) and the error frame
    //    message is decoded correctly for telemetry.
    const r1 = await fetch(`${baseUrl}/s/tok-sse/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r1.status, 200);
    const text1 = await r1.text();
    assert.equal(text1, frame1 + frame2);
    assert.equal(text1.includes("\uFFFD"), false);
    const f1 = proxy.consumeLatestFailure("sess-sse", "sup");
    assert.equal(f1?.fromStream, true);
    assert.equal(f1?.rawCode, "insufficient_quota");
    assert.equal(f1?.rawMessage, "额度已用尽");
    assert.equal(f1?.failureKind, "quota_exhausted");

    // 2. Multi-line data: frames are joined with "\n" before JSON.parse.
    scenario = "multiline";
    const r2 = await fetch(`${baseUrl}/s/tok-sse/sup/chat/completions`, { method: "POST", body: "{}" });
    await r2.text();
    const f2 = proxy.consumeLatestFailure("sess-sse", "sup");
    assert.equal(f2?.rawCode, "insufficient_quota");
    assert.equal(f2?.rawMessage, "多行帧配额");
    assert.equal(f2?.failureKind, "quota_exhausted");

    // 3. Top-level {"code":429,...} without nested error or event: error is still captured.
    scenario = "toplevel";
    const r3 = await fetch(`${baseUrl}/s/tok-sse/sup/chat/completions`, { method: "POST", body: "{}" });
    await r3.text();
    const f3 = proxy.consumeLatestFailure("sess-sse", "sup");
    assert.equal(f3?.rawCode, "429");
    assert.equal(f3?.failureKind, "rate_limit_burst");

    // 4. Clean SSE clears stale failures.
    scenario = "clean";
    const r4 = await fetch(`${baseUrl}/s/tok-sse/sup/chat/completions`, { method: "POST", body: "{}" });
    await r4.text();
    assert.equal(proxy.consumeLatestFailure("sess-sse", "sup"), null);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("non-SSE 2xx application/json bodies get a bounded error bypass check without altering forwarding", async () => {
  let scenario: "nested" | "toplevel" | "status-error" | "clean" | "code-zero" = "nested";
  const bodies: Record<"nested" | "toplevel" | "status-error" | "clean" | "code-zero", string> = {
    nested: '{"error":{"code":"Arrearage","message":"欠费停机"}}',
    toplevel: '{"code":429,"message":"请求过于频繁"}',
    "status-error": '{"status":"error","message":"供应商内部错误"}',
    clean: '{"id":"cmpl-ok","choices":[{"message":{"content":"hello"}}]}',
    "code-zero": '{"code":0,"data":{"ok":true}}',
  };
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(bodies[scenario]);
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-json", "sess-json", new Map([["sup", upstream.baseUrl]]));

    const run = async () => {
      const res = await fetch(`${baseUrl}/s/tok-json/sup/chat/completions`, { method: "POST", body: "{}" });
      assert.equal(res.status, 200);
      return res.text();
    };

    // Nested error inside a 200 JSON response is recorded while the body is forwarded verbatim.
    const t1 = await run();
    assert.equal(t1, bodies.nested);
    const f1 = proxy.consumeLatestFailure("sess-json", "sup");
    assert.equal(f1?.httpStatus, 200);
    assert.equal(f1?.fromStream, false);
    assert.equal(f1?.rawCode, "Arrearage");
    assert.equal(f1?.failureKind, "quota_exhausted");

    scenario = "toplevel";
    const t2 = await run();
    assert.equal(t2, bodies.toplevel);
    const f2 = proxy.consumeLatestFailure("sess-json", "sup");
    assert.equal(f2?.rawCode, "429");
    assert.equal(f2?.failureKind, "rate_limit_burst");

    scenario = "status-error";
    await run();
    const f3 = proxy.consumeLatestFailure("sess-json", "sup");
    assert.ok(f3);
    assert.equal(f3?.rawMessage, "供应商内部错误");

    // Success envelopes ({"code":0} / plain completion) are not flagged and clear stale failures.
    scenario = "code-zero";
    await run();
    assert.equal(proxy.consumeLatestFailure("sess-json", "sup"), null);
    scenario = "clean";
    await run();
    assert.equal(proxy.consumeLatestFailure("sess-json", "sup"), null);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("long-thinking SSE idle phases survive requestTimeoutMs while connection-phase timeout still fires", async () => {
  let scenario: "slow-sse" | "never-respond" = "slow-sse";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (scenario === "slow-sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"开始思考"}}]}\n\n');
      // Idle gap far beyond requestTimeoutMs simulates a long-thinking model before the next token.
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"思考结束"}}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
      }, 350);
      return;
    }
    // Accept the request but never send response headers.
  });
  const proxy = new LocalUpstreamProxy({ requestTimeoutMs: 120 });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-slow", "sess-slow", new Map([["sup", upstream.baseUrl]]));

    const startedAt = Date.now();
    const res = await fetch(`${baseUrl}/s/tok-slow/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(Date.now() - startedAt >= 300, "stream should have waited through the idle phase");
    assert.ok(text.includes("开始思考"));
    assert.ok(text.includes("思考结束"));
    assert.equal(proxy.consumeLatestFailure("sess-slow", "sup"), null);

    // Without response headers the timeout must still protect the connection/first-byte wait.
    scenario = "never-respond";
    const t0 = Date.now();
    const res2 = await fetch(`${baseUrl}/s/tok-slow/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res2.status, 502);
    const errBody = (await res2.json()) as { error: { message: string } };
    assert.match(errBody.error.message, /timed out/i);
    assert.ok(Date.now() - t0 < 1_500);
    const transportFail = proxy.consumeLatestFailure("sess-slow", "sup");
    assert.equal(transportFail?.failureKind, "supplier_unavailable");
    assert.equal(transportFail?.httpStatus, 502);
    assert.equal(transportFail?.rawCode, "upstream_proxy_error");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("createResponseDecompressor decodes multi-encoding chains in reverse order and raw/zlib deflate", async () => {
  const errorJson = '{"error":{"code":"Throttling.RateQuota","message":"压缩限流"}}';
  let scenario: "gzip-br" | "deflate-zlib" | "deflate-raw" = "gzip-br";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (scenario === "gzip-br") {
      // Applied gzip first, then br -> header "gzip, br"; decoding must run br first, gzip last.
      const body = brotliCompressSync(gzipSync(errorJson));
      res.writeHead(429, { "content-type": "application/json", "content-encoding": "gzip, br", "retry-after": "12" });
      res.end(body);
      return;
    }
    const body = scenario === "deflate-zlib" ? deflateSync(errorJson) : deflateRawSync(errorJson);
    res.writeHead(429, { "content-type": "application/json", "content-encoding": "deflate" });
    res.end(body);
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-enc", "sess-enc", new Map([["sup", upstream.baseUrl]]));

    for (const mode of ["gzip-br", "deflate-zlib", "deflate-raw"] as const) {
      scenario = mode;
      const res = await fetch(`${baseUrl}/s/tok-enc/sup/chat/completions`, { method: "POST", body: "{}" });
      assert.equal(res.status, 429);
      await res.arrayBuffer();
      const failure = proxy.consumeLatestFailure("sess-enc", "sup");
      assert.equal(failure?.rawCode, "Throttling.RateQuota", `encoding scenario ${mode}`);
      assert.equal(failure?.rawMessage, "压缩限流", `encoding scenario ${mode}`);
      assert.equal(failure?.failureKind, "rate_limit_burst", `encoding scenario ${mode}`);
      if (mode === "gzip-br") assert.equal(failure?.retryAfterMs, 12_000);
    }
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("transport failures before response headers record canonical 502 supplier_unavailable", async () => {
  // Reserve a port then release it so connect() is refused deterministically.
  const tmp = createServer();
  await new Promise<void>((resolve) => tmp.listen(0, "127.0.0.1", () => resolve()));
  const deadPort = (tmp.address() as AddressInfo).port;
  await new Promise<void>((resolve) => tmp.close(() => resolve()));

  let now = 1_700_000_900_000;
  const proxy = new LocalUpstreamProxy({ now: () => now });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-dead", "sess-dead", new Map([["sup", `http://127.0.0.1:${deadPort}/v1`]]));
    const res = await fetch(`${baseUrl}/s/tok-dead/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 502);
    await res.text();
    const failure = proxy.consumeLatestFailure("sess-dead", "sup");
    assert.ok(failure);
    assert.equal(failure?.failureKind, "supplier_unavailable");
    assert.equal(failure?.httpStatus, 502);
    assert.equal(failure?.rawCode, "upstream_proxy_error");
    assert.equal(failure?.fromStream, false);
    assert.equal(failure?.observedAt, now);
    assert.match(failure?.rawMessage ?? "", /ECONNREFUSED/i);
  } finally {
    await proxy.close();
  }
});

test("close() does not hang on a never-settling startup promise (bounded 2s wait)", async () => {
  const stubServer = Object.assign(new EventEmitter(), {
    listen: () => undefined,
    close: (cb?: () => void) => {
      cb?.();
    },
    address: () => null,
    listening: false,
  }) as unknown as Server;
  const proxy = new LocalUpstreamProxy({ createServer: () => stubServer });
  const pendingStart = proxy.ensureStarted();
  pendingStart.catch(() => undefined);
  const startedAt = Date.now();
  await proxy.close();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 1_900, `close should wait for the bounded race, took ${elapsed}ms`);
  assert.ok(elapsed < 2_600, `close must not hang on pending startup, took ${elapsed}ms`);
  await assert.rejects(() => proxy.ensureStarted(), /LocalUpstreamProxy has been closed/);
});

test("raw-deflate fallback releases a parked drain callback instead of hanging (backpressure + Z_DATA_ERROR)", { timeout: 8_000 }, async () => {
  // Incompressible payload so the bare RFC1951 stream is large enough to backpressure the inner
  // inflate stream on the very first write (write() returns false -> callback parked on "drain").
  const payload = randomBytes(96 * 1024);
  const raw = deflateRawSync(payload);
  const decoder = createResponseDecompressor({ "content-encoding": "deflate" });
  assert.ok(decoder);
  const chunks: Buffer[] = [];
  decoder.on("data", (c: Buffer) => chunks.push(c));
  const settled = new Promise<void>((resolve, reject) => {
    decoder.on("end", () => resolve());
    decoder.on("error", reject);
  });
  // One oversized chunk parks the transform callback on the inflate stream's "drain"; the first
  // packet then fails Z_DATA_ERROR and the fallback destroys that stream. The callback must be
  // handed to the raw decoder (or released) rather than lost, or the pipeline hangs forever.
  decoder.write(raw);
  decoder.end();
  await settled;
  assert.deepEqual(Buffer.concat(chunks), payload);
});

test("chunked large raw-deflate 200/429 responses terminate without hanging and 429 extracts the structured error", { timeout: 15_000 }, async () => {
  let mode: "200" | "429-bounded" | "429-oversized" = "200";
  const bigJson = JSON.stringify({ data: randomBytes(48 * 1024).toString("hex") });
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "200") {
      // No Content-Length -> chunked transfer; bare raw-deflate body (no zlib header).
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
      res.end(deflateRawSync(bigJson));
      return;
    }
    const payloadSize = mode === "429-bounded" ? 5 * 1024 : 32 * 1024;
    const errJson = JSON.stringify({
      error: { code: "Throttling.RateQuota", message: randomBytes(payloadSize).toString("hex") },
    });
    res.writeHead(429, { "content-type": "application/json", "content-encoding": "deflate", "retry-after": "45" });
    const compressed = deflateRawSync(errJson);
    const mid = Math.floor(compressed.length / 2);
    res.write(compressed.subarray(0, mid));
    res.end(compressed.subarray(mid));
  });
  const proxy = new LocalUpstreamProxy({ requestTimeoutMs: 8_000 });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-raw", "sess-raw", new Map([["sup", upstream.baseUrl]]));

    // 200: a large chunked raw-deflate body must terminate promptly (no hang) and keep status 200.
    mode = "200";
    const r200 = await fetch(`${baseUrl}/s/tok-raw/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r200.status, 200);
    await r200.arrayBuffer();
    assert.equal(proxy.consumeLatestFailure("sess-raw", "sup"), null);

    // 429 within MAX_ERROR_BODY_BYTES: terminates without hanging and extracts full JSON error fields.
    mode = "429-bounded";
    const r429Bounded = await fetch(`${baseUrl}/s/tok-raw/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r429Bounded.status, 429);
    await r429Bounded.arrayBuffer();
    const fBounded = proxy.consumeLatestFailure("sess-raw", "sup");
    assert.equal(fBounded?.httpStatus, 429);
    assert.equal(fBounded?.rawCode, "Throttling.RateQuota");
    assert.equal(fBounded?.retryAfterMs, 45_000);
    assert.equal(fBounded?.failureKind, "rate_limit_burst");

    // 429 larger than MAX_ERROR_BODY_BYTES: still terminates without hanging and preserves HTTP 429 baseline.
    mode = "429-oversized";
    const r429Large = await fetch(`${baseUrl}/s/tok-raw/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r429Large.status, 429);
    await r429Large.arrayBuffer();
    const fLarge = proxy.consumeLatestFailure("sess-raw", "sup");
    assert.equal(fLarge?.httpStatus, 429);
    assert.equal(fLarge?.retryAfterMs, 45_000);
    assert.equal(fLarge?.failureKind, "rate_limit_burst");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("oversized SSE events are skipped for inspection (bounded) while forwarding and later events stay intact", async () => {
  let scenario: "many-lines" | "many-bytes" = "many-lines";
  const shortLines: string[] = [];
  for (let i = 0; i < 600; i++) shortLines.push(`data: {"choices":[{"delta":{"content":"l${i}"}}]}`);
  const manyLinesEvent = shortLines.join("\n") + "\n\n";
  const fatLines: string[] = [];
  for (let i = 0; i < 100; i++) fatLines.push("data: " + "x".repeat(1000));
  const manyBytesEvent = fatLines.join("\n") + "\n\n";
  const errorEvent = 'event: error\ndata: {"error":{"code":"insufficient_quota","message":"after oversized"}}\n\n';
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(scenario === "many-lines" ? manyLinesEvent : manyBytesEvent);
    res.write(errorEvent);
    res.end();
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-big", "sess-big", new Map([["sup", upstream.baseUrl]]));
    for (const mode of ["many-lines", "many-bytes"] as const) {
      scenario = mode;
      const res = await fetch(`${baseUrl}/s/tok-big/sup/chat/completions`, { method: "POST", body: "{}" });
      assert.equal(res.status, 200);
      const text = await res.text();
      const expected = (mode === "many-lines" ? manyLinesEvent : manyBytesEvent) + errorEvent;
      // Main HTTP forwarding is unaffected: the full oversized body is delivered verbatim.
      assert.equal(text, expected, `forwarding intact for ${mode}`);
      // The oversized event is skipped, but the next normal error event is still caught (the blank
      // line reset inspection), proving the protection does not permanently disable the side-channel.
      const f = proxy.consumeLatestFailure("sess-big", "sup");
      assert.equal(f?.rawCode, "insufficient_quota", `later error caught for ${mode}`);
      assert.equal(f?.rawMessage, "after oversized");
      assert.equal(f?.fromStream, true);
    }
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("top-level numeric code bound: 20000 success is not flagged, while 429/500 within HTTP range still are", async () => {
  let body = '{"code":429,"message":"rate limited"}';
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-code", "sess-code", new Map([["sup", upstream.baseUrl]]));
    const run = async () => {
      const r = await fetch(`${baseUrl}/s/tok-code/sup/chat/completions`, { method: "POST", body: "{}" });
      assert.equal(r.status, 200);
      await r.text();
    };

    // A genuine HTTP-range code is still captured.
    body = '{"code":429,"message":"rate limited"}';
    await run();
    assert.equal(proxy.consumeLatestFailure("sess-code", "sup")?.rawCode, "429");

    // A large vendor success code must NOT be misclassified; it even clears the stale failure.
    body = '{"code":20000,"message":"success"}';
    await run();
    assert.equal(proxy.consumeLatestFailure("sess-code", "sup"), null);

    // 500 within range is still error-like.
    body = '{"code":500,"message":"internal"}';
    await run();
    assert.ok(proxy.consumeLatestFailure("sess-code", "sup"));
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("consumeLatestFailure honors minObservedAt to exclude failures older than the turn start", async () => {
  let now = 1_000_000;
  const proxy = new LocalUpstreamProxy({ now: () => now });
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "burst" } }));
  });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-min", "sess-min", new Map([["sup", upstream.baseUrl]]));
    await (await fetch(`${baseUrl}/s/tok-min/sup/chat/completions`, { method: "POST", body: "{}" })).text();
    assert.equal(proxy.peekLatestFailure("sess-min", "sup")?.observedAt, now);

    // A turn that started AFTER the failure was observed must not consume it.
    assert.equal(proxy.consumeLatestFailure("sess-min", "sup", now + 1_000), null);
    assert.ok(proxy.peekLatestFailure("sess-min", "sup"));

    // A turn that started BEFORE the failure was observed consumes it normally.
    assert.ok(proxy.consumeLatestFailure("sess-min", "sup", now - 1_000));
    assert.equal(proxy.peekLatestFailure("sess-min", "sup"), null);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("top-level numeric code window: 200 JSON with code 201/302 is not a session failure, while 429/503 still are", async () => {
  let body = '{"code":201,"message":"created"}';
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-window", "sess-window", new Map([["sup", upstream.baseUrl]]));
    const run = async () => {
      const r = await fetch(`${baseUrl}/s/tok-window/sup/chat/completions`, { method: "POST", body: "{}" });
      assert.equal(r.status, 200);
      await r.text();
    };

    // 2xx/3xx business codes inside a 200 JSON envelope are success-like: no session failure is
    // recorded, and a clean response clears any stale failure.
    body = '{"code":201,"message":"created"}';
    await run();
    assert.equal(proxy.consumeLatestFailure("sess-window", "sup"), null);
    body = '{"code":302,"message":"ok"}';
    await run();
    assert.equal(proxy.consumeLatestFailure("sess-window", "sup"), null);

    // Genuine HTTP error codes within 400-599 are still captured.
    body = '{"code":429}';
    await run();
    const f429 = proxy.consumeLatestFailure("sess-window", "sup");
    assert.equal(f429?.rawCode, "429");
    assert.equal(f429?.failureKind, "rate_limit_burst");
    body = '{"code":503}';
    await run();
    const f503 = proxy.consumeLatestFailure("sess-window", "sup");
    assert.equal(f503?.rawCode, "503");
    assert.equal(f503?.failureKind, "supplier_unavailable");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("buildProxyAuthorization tolerates malformed percent-encoding without URIError and still decodes valid escapes", () => {
  // Malformed escapes (%ZZ / %ss) must not throw; they degrade to the raw literal credential so the
  // outbound path keeps working instead of crashing with URIError.
  const bad = new URL("http://user%ZZ:p%ss@proxy:3128");
  let header: string | undefined;
  assert.doesNotThrow(() => {
    header = buildProxyAuthorization(bad);
  });
  assert.equal(header, `Basic ${Buffer.from("user%ZZ:p%ss", "utf8").toString("base64")}`);
  assert.equal(safeDecodeProxyCredential("user%ZZ"), "user%ZZ");
  assert.equal(safeDecodeProxyCredential("p%ss"), "p%ss");

  // Valid percent-encoding still decodes normally (no regression to the happy path).
  const good = new URL("http://us%65r:p%40ss@proxy:3128");
  assert.equal(buildProxyAuthorization(good), `Basic ${Buffer.from("user:p@ss", "utf8").toString("base64")}`);
  assert.equal(safeDecodeProxyCredential("us%65r"), "user");

  // Credential-less proxy URL yields no Authorization header.
  assert.equal(buildProxyAuthorization(new URL("http://proxy:3128")), undefined);
});

test("resolveTlsServerName strips IPv6 brackets and returns undefined SNI for IP literals, bare hostname otherwise", () => {
  // WHATWG URL.hostname keeps brackets around IPv6; net.isIP returns 0 for the bracketed form, so
  // the brackets must be stripped before the IP check to avoid an illegal bracketed SNI.
  assert.equal(resolveTlsServerName("[2001:db8::1]"), undefined);
  assert.equal(resolveTlsServerName("[::1]"), undefined);
  assert.equal(resolveTlsServerName("2001:db8::1"), undefined);
  assert.equal(resolveTlsServerName("::1"), undefined);
  assert.equal(resolveTlsServerName("127.0.0.1"), undefined);
  assert.equal(resolveTlsServerName("secure-upstream.invalid"), "secure-upstream.invalid");
  assert.equal(resolveTlsServerName("api.example.com"), "api.example.com");
});

// Extracts the SNI host_name from a raw TLS ClientHello record, or null when no SNI extension exists.
function extractClientHelloSni(buf: Buffer): string | null {
  if (buf.length < 5 || buf[0] !== 0x16) return null; // TLS handshake record
  const recordLen = buf.readUInt16BE(3);
  const hs = buf.subarray(5, 5 + recordLen);
  if (hs.length < 4 || hs[0] !== 0x01) return null; // ClientHello
  let p = 4; // handshake header: type(1) + length(3)
  p += 2 + 32; // client_version + random
  if (p >= hs.length) return null;
  const sessionIdLen = hs[p]!;
  p += 1 + sessionIdLen;
  if (p + 2 > hs.length) return null;
  const cipherLen = hs.readUInt16BE(p);
  p += 2 + cipherLen;
  if (p + 1 > hs.length) return null;
  const compLen = hs[p]!;
  p += 1 + compLen;
  if (p + 2 > hs.length) return null;
  const extLen = hs.readUInt16BE(p);
  p += 2;
  const extEnd = Math.min(p + extLen, hs.length);
  while (p + 4 <= extEnd) {
    const extType = hs.readUInt16BE(p);
    const extDataLen = hs.readUInt16BE(p + 2);
    const extData = hs.subarray(p + 4, p + 4 + extDataLen);
    if (extType === 0x0000) {
      // server_name extension: list_len(2), name_type(1)=0 host_name, name_len(2), name bytes.
      if (extData.length < 5) return null;
      const nameType = extData[2];
      const nameLen = extData.readUInt16BE(3);
      if (nameType === 0) return extData.subarray(5, 5 + nameLen).toString("utf8");
      return null;
    }
    p += 4 + extDataLen;
  }
  return null;
}

test("HTTPS CONNECT tunnel to an IPv6 literal keeps bracketed authority and sends no illegal bracketed SNI", { timeout: 10_000 }, async () => {
  let connectAuthoritySeen = "";
  let sniSeen: string | null = null;
  let clientHelloCaptured = false;

  // Mock CONNECT proxy: accept the tunnel, then read the raw ClientHello the client sends and parse
  // its SNI. No certificate is needed because we inspect the wire bytes before any handshake completes.
  const mockConnectProxy = createServer((req, res) => {
    req.resume();
    res.writeHead(502, { "content-type": "application/json" });
    res.end("{}");
  });
  mockConnectProxy.on("connect", (req, socket) => {
    connectAuthoritySeen = req.url ?? "";
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    let acc = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length >= 5) {
        const recordLen = acc.readUInt16BE(3);
        if (acc.length >= 5 + recordLen) {
          sniSeen = extractClientHelloSni(acc);
          clientHelloCaptured = true;
          socket.destroy();
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => mockConnectProxy.listen(0, "127.0.0.1", () => r()));
  const connectPort = (mockConnectProxy.address() as AddressInfo).port;

  const proxy = new LocalUpstreamProxy({
    env: {
      http_proxy: `http://127.0.0.1:${connectPort}`,
      https_proxy: `http://127.0.0.1:${connectPort}`,
    },
  });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    // Non-loopback IPv6 literal so resolveOutboundProxy actually selects the CONNECT proxy ([::1]
    // would be bypassed as loopback and never tunnel).
    proxy.registerSessionRoutes(
      "tok-v6",
      "sess-v6",
      new Map([["sup-v6", "https://[2001:db8::1]:11434/v1"]]),
    );
    const res = await fetch(`${baseUrl}/s/tok-v6/sup-v6/chat/completions`, { method: "POST", body: "{}" });
    // The mock terminates the tunnel right after the ClientHello, so the request surfaces as a 502.
    assert.equal(res.status, 502);
    await res.text();
    assert.equal(clientHelloCaptured, true);
    // CONNECT authority keeps the IPv6 brackets exactly once.
    assert.equal(connectAuthoritySeen, "[2001:db8::1]:11434");
    // IP literal target must not carry an SNI (undefined), never the illegal bracketed "[2001:db8::1]".
    assert.equal(sniSeen, null);
  } finally {
    await proxy.close();
    mockConnectProxy.closeAllConnections?.();
    await new Promise<void>((r) => mockConnectProxy.close(() => r()));
  }
});

test("createDeflateDecoderWithRawFallback(64) aborts immediately when the inspection buffer exceeds the cap", { timeout: 8_000 }, async () => {
  assert.equal(MAX_DEFLATE_FALLBACK_BUFFER_BYTES, 1024 * 1024);
  // zlib 2-byte header + an unfinished dynamic-Huffman block header: inflate consumes these bytes
  // without producing any output, so the fallback inspection buffer keeps growing until the cap.
  const bits: number[] = [];
  const push = (value: number, count: number) => {
    for (let i = 0; i < count; i += 1) bits.push((value >> i) & 1);
  };
  push(1, 1); // BFINAL
  push(2, 2); // BTYPE = dynamic
  push(29, 5); // HLIT = 286 codes
  push(29, 5); // HDIST = 30 codes
  push(15, 4); // HCLEN = 19 code-length codes
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  for (const sym of order) push(sym <= 3 ? 2 : 0, 3); // 4-symbol code-length tree, 2 bits per symbol
  for (let i = 0; i < 300; i += 1) push(0, 2); // 300 of 316 code lengths: the header stays unfinished
  const body = Buffer.alloc(Math.ceil(bits.length / 8));
  bits.forEach((bit, index) => {
    if (bit) body[index >> 3] |= 1 << (index & 7);
  });
  const prefix = Buffer.concat([Buffer.from([0x78, 0x9c]), body]);
  assert.ok(prefix.length > 64);

  const decoder = createDeflateDecoderWithRawFallback(64);
  const chunks: Buffer[] = [];
  decoder.on("data", (chunk: Buffer) => chunks.push(chunk));
  const writeOutcome: { error?: Error } = {};
  const errored = new Promise<Error>((resolve) => decoder.once("error", resolve));
  decoder.write(prefix, (err) => { if (err) writeOutcome.error = err; });
  const error = await errored;
  assert.match(error.message, /Deflate fallback inspection buffer exceeded 64 bytes/);
  // The parked write lane is released with the same error instead of hanging.
  assert.equal(writeOutcome.error?.message, error.message);
  assert.equal(decoder.destroyed, true);
  // The buffered input was dropped: nothing was replayed or emitted downstream.
  assert.deepEqual(chunks, []);
});

test("createDeflateDecoderWithRawFallback keeps zlib, raw-deflate fallback and flush working under the cap", { timeout: 8_000 }, async () => {
  const payload = Buffer.from("small payload that stays under the inspection cap");
  for (const compressed of [deflateSync(payload), deflateRawSync(payload)]) {
    const decoder = createDeflateDecoderWithRawFallback(64);
    const chunks: Buffer[] = [];
    decoder.on("data", (chunk: Buffer) => chunks.push(chunk));
    const settled = new Promise<void>((resolve, reject) => {
      decoder.on("end", () => resolve());
      decoder.on("error", reject);
    });
    decoder.write(compressed.subarray(0, 5));
    decoder.write(compressed.subarray(5));
    decoder.end();
    await settled;
    assert.deepEqual(Buffer.concat(chunks), payload);
  }
});

test("a hostile deflate body over the 1 MiB inspection cap aborts only the side channel; main forwarding completes intact", { timeout: 20_000 }, async () => {
  // Endless empty dynamic-Huffman blocks: each block parses a full header and ends at EOB without
  // emitting a single output byte, so an uncapped fallback inspection buffer would grow forever.
  const blockCount = 26_000; // ~1.04 MiB of headers > MAX_DEFLATE_FALLBACK_BUFFER_BYTES
  const bitsPerBlock = 334;
  const stream = Buffer.alloc(2 + Math.ceil((blockCount * bitsPerBlock) / 8));
  stream[0] = 0x78;
  stream[1] = 0x9c;
  let bitPos = 16;
  const push = (value: number, count: number) => {
    for (let i = 0; i < count; i += 1) {
      if ((value >> i) & 1) stream[bitPos >> 3] |= 1 << (bitPos & 7);
      bitPos += 1;
    }
  };
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  for (let block = 0; block < blockCount; block += 1) {
    push(0, 1); // BFINAL = 0
    push(2, 2); // BTYPE = dynamic
    push(0, 5); // HLIT = 257 codes
    push(1, 5); // HDIST = 2 codes
    push(15, 4); // HCLEN = 19
    for (const sym of order) push(sym === 0 || sym === 1 ? 1 : 0, 3);
    push(1, 1); // literal/length symbol 0 -> length 1
    for (let i = 0; i < 255; i += 1) push(0, 1);
    push(1, 1); // symbol 256 (EOB) -> length 1
    push(1, 1); // distance code 0 -> length 1
    push(1, 1); // distance code 1 -> length 1
    push(1, 1); // block body: EOB (canonical code 1)
  }
  const hostile = stream.subarray(0, Math.ceil(bitPos / 8));
  assert.ok(hostile.length > MAX_DEFLATE_FALLBACK_BUFFER_BYTES);

  let mode: "hostile" | "clean" = "hostile";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "clean") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
    for (let offset = 0; offset < hostile.length; offset += 64 * 1024) {
      res.write(hostile.subarray(offset, offset + 64 * 1024));
    }
    res.end();
  });
  const proxy = new LocalUpstreamProxy({ requestTimeoutMs: 10_000 });
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-cap", "sess-cap", new Map([["sup", upstream.baseUrl]]));

    // Use a raw HTTP client: fetch/undici would auto-decompress the forwarded content-encoding
    // body client-side, which is outside the forwarding contract under test (and pathological
    // for this hostile stream). The proxy must deliver the encoded bytes untouched.
    const res = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const req = httpRequest(`${baseUrl}/s/tok-cap/sup/chat/completions`, { method: "POST" }, (upstreamRes) => {
        const chunks: Buffer[] = [];
        upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
        upstreamRes.on("end", () => resolve({ status: upstreamRes.statusCode ?? 0, body: Buffer.concat(chunks) }));
        upstreamRes.on("error", reject);
      });
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(res.status, 200);
    // Main forwarding is byte-for-byte intact even though the inspection decoder was destroyed.
    assert.deepEqual(res.body, hostile);
    assert.equal(proxy.consumeLatestFailure("sess-cap", "sup"), null);

    // The proxy survives the aborted inspection and keeps serving normal traffic.
    mode = "clean";
    const after = await fetch(`${baseUrl}/s/tok-cap/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(after.status, 200);
    assert.deepEqual(await after.json(), { ok: true });
    assert.equal(proxy.consumeLatestFailure("sess-cap", "sup"), null);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("session failure rawMessage redacts route apiKey and secret header values across HTTP/SSE/2xx-JSON paths", async () => {
  const apiKey = "sk-route-main-secret-abcdef";
  const headerSecret = "hdr-secret-value-123456";
  let mode = "http-json";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    if (mode === "http-json") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${apiKey} / ${headerSecret}` } }));
      return;
    }
    if (mode === "http-text") {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end(`upstream echo ${apiKey} ${headerSecret}`);
      return;
    }
    if (mode === "sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: error\ndata: ${JSON.stringify({ error: { code: "insufficient_quota", message: `quota exhausted for ${apiKey} ${headerSecret}` } })}\n\n`,
      );
      res.end();
      return;
    }
    // 非 SSE 2xx JSON 伪装错误
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "Arrearage", message: `account in debt for ${apiKey} ${headerSecret}` } }));
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    const routeConfig: UpstreamRouteConfig = {
      baseUrl: upstream.baseUrl,
      apiKey,
      headers: { "x-api-key": headerSecret },
    };
    proxy.registerSessionRoutes("tok-redact", "sess-redact", new Map([["sup", routeConfig]]));
    const send = async () => {
      const res = await fetch(`${baseUrl}/s/tok-redact/sup/chat/completions`, { method: "POST", body: "{}" });
      await res.text();
    };
    const assertRedacted = (rawMessage: string) => {
      assert.equal(rawMessage.includes(apiKey), false, "rawMessage leaked route apiKey");
      assert.equal(rawMessage.includes(headerSecret), false, "rawMessage leaked secret header value");
      assert.match(rawMessage, /\[REDACTED\]/);
    };

    // HTTP 错误体（JSON）：脱敏且保留错误码/分类语义。
    await send();
    const fHttp = proxy.consumeLatestFailure("sess-redact", "sup");
    assert.ok(fHttp);
    assertRedacted(fHttp!.rawMessage);
    assert.equal(fHttp!.httpStatus, 401);
    assert.equal(fHttp!.failureKind, "supplier_unavailable");

    // HTTP 错误体（纯文本回退路径）。
    mode = "http-text";
    await send();
    const fText = proxy.consumeLatestFailure("sess-redact", "sup");
    assert.ok(fText);
    assertRedacted(fText!.rawMessage);
    assert.equal(fText!.httpStatus, 503);

    // SSE 报错帧：脱敏且保留 insufficient_quota 分类。
    mode = "sse";
    await send();
    const fSse = proxy.consumeLatestFailure("sess-redact", "sup");
    assert.ok(fSse);
    assertRedacted(fSse!.rawMessage);
    assert.equal(fSse!.fromStream, true);
    assert.equal(fSse!.rawCode, "insufficient_quota");
    assert.equal(fSse!.failureKind, "quota_exhausted");

    // 非 SSE 2xx JSON 报错：脱敏且保留 Arrearage 欠费分类。
    mode = "json-2xx";
    await send();
    const fJson = proxy.consumeLatestFailure("sess-redact", "sup");
    assert.ok(fJson);
    assertRedacted(fJson!.rawMessage);
    assert.equal(fJson!.httpStatus, 200);
    assert.equal(fJson!.rawCode, "Arrearage");
    assert.equal(fJson!.failureKind, "quota_exhausted");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("HTTP error body redaction precedes the 500-char truncation (no partial key leak)", async () => {
  const apiKey = "sk-boundary-route-secret-xyz";
  const upstream = await startMockUpstream((req, res) => {
    req.resume();
    res.writeHead(429, { "content-type": "text/plain" });
    res.end("B".repeat(490) + apiKey);
  });
  const proxy = new LocalUpstreamProxy();
  try {
    const { baseUrl } = await proxy.ensureStarted();
    proxy.registerSessionRoutes("tok-boundary", "sess-boundary", new Map([["sup", { baseUrl: upstream.baseUrl, apiKey } satisfies UpstreamRouteConfig]]));
    const res = await fetch(`${baseUrl}/s/tok-boundary/sup/chat/completions`, { method: "POST", body: "{}" });
    await res.text();
    const failure = proxy.consumeLatestFailure("sess-boundary", "sup");
    assert.ok(failure);
    assert.equal(failure!.rawMessage.length <= 500, true);
    assert.equal(failure!.rawMessage.includes(apiKey), false);
    assert.equal(failure!.rawMessage.includes(apiKey.slice(0, 12)), false, "partial key leaked across the 500-char boundary");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("registerSessionRoutes throws after close()", async () => {
  const proxy = new LocalUpstreamProxy();
  await proxy.ensureStarted();
  await proxy.close();
  assert.throws(
    () => proxy.registerSessionRoutes("tok-late", "sess-late", new Map([["sup", "https://example.com/v1"]])),
    /closed/,
  );
});

test("DSH-03: two-phase connect timeout fails hung CONNECT and TLS handshakes fast without cutting slow first byte", { timeout: 15_000 }, async () => {
  const trackSockets = (srv: Server) => {
    const sockets = new Set<Socket>();
    const add = (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    };
    srv.on("connection", add);
    return {
      add,
      destroyAll: () => {
        for (const s of sockets) s.destroy();
        sockets.clear();
      },
    };
  };

  // 1. Proxy accepts TCP and stalls forever before answering CONNECT.
  const hungConnectProxy = createServer((req, res) => {
    req.resume();
    res.writeHead(502);
    res.end();
  });
  const hcSockets = trackSockets(hungConnectProxy);
  hungConnectProxy.on("connect", (_req, socket) => {
    hcSockets.add(socket as Socket);
    socket.on("error", () => {});
    // Intentionally never reply to CONNECT.
  });
  await new Promise<void>((r) => hungConnectProxy.listen(0, "127.0.0.1", () => r()));
  const hungConnectPort = (hungConnectProxy.address() as AddressInfo).port;

  // 2. Proxy confirms CONNECT tunnel, then stalls TLS handshake without ServerHello.
  const hungTlsProxy = createServer((req, res) => {
    req.resume();
    res.writeHead(502);
    res.end();
  });
  const htSockets = trackSockets(hungTlsProxy);
  hungTlsProxy.on("connect", (_req, socket) => {
    htSockets.add(socket as Socket);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.on("error", () => {});
    socket.resume();
    // Intentionally never send TLS ServerHello.
  });
  await new Promise<void>((r) => hungTlsProxy.listen(0, "127.0.0.1", () => r()));
  const hungTlsPort = (hungTlsProxy.address() as AddressInfo).port;

  // 3. Fast TCP connect + slow first byte (600ms > connectTimeoutMs 250ms, < requestTimeoutMs 2500ms).
  const slowFirstByteUpstream = await startMockUpstream((req, res) => {
    req.resume();
    const timer = setTimeout(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    }, 600);
    res.on("close", () => {
      if (!res.writableEnded) clearTimeout(timer);
    });
  });

  const makeProxy = (env: Record<string, string | undefined>, opts: { requestTimeoutMs: number; connectTimeoutMs: number }) =>
    new LocalUpstreamProxy({ env, ...opts });

  const proxyConnect = makeProxy(
    { https_proxy: `http://127.0.0.1:${hungConnectPort}` },
    { requestTimeoutMs: 2_500, connectTimeoutMs: 250 },
  );
  const proxyTls = makeProxy(
    { https_proxy: `http://127.0.0.1:${hungTlsPort}` },
    { requestTimeoutMs: 2_500, connectTimeoutMs: 250 },
  );
  const proxySlow = makeProxy({}, { requestTimeoutMs: 2_500, connectTimeoutMs: 250 });
  try {
    const c1 = await proxyConnect.ensureStarted();
    proxyConnect.registerSessionRoutes("tok-hc", "sess-hc", new Map([["sup", "https://example.invalid/v1"]]));
    const t0 = Date.now();
    const r1 = await fetch(`${c1.baseUrl}/s/tok-hc/sup/chat/completions`, { method: "POST", body: "{}" });
    const e1 = Date.now() - t0;
    assert.equal(r1.status, 502);
    await r1.text();
    assert.ok(e1 < 1_200, `hung CONNECT must fail fast under connectTimeoutMs, took ${e1}ms`);
    const f1 = proxyConnect.consumeLatestFailure("sess-hc", "sup");
    assert.equal(f1?.httpStatus, 502);
    assert.equal(f1?.failureKind, "supplier_unavailable");

    const c2 = await proxyTls.ensureStarted();
    proxyTls.registerSessionRoutes("tok-ht", "sess-ht", new Map([["sup", "https://example.invalid/v1"]]));
    const t1 = Date.now();
    const r2 = await fetch(`${c2.baseUrl}/s/tok-ht/sup/chat/completions`, { method: "POST", body: "{}" });
    const e2 = Date.now() - t1;
    assert.equal(r2.status, 502);
    await r2.text();
    assert.ok(e2 < 1_200, `hung TLS handshake must fail fast under connectTimeoutMs, took ${e2}ms`);
    const f2 = proxyTls.consumeLatestFailure("sess-ht", "sup");
    assert.equal(f2?.httpStatus, 502);
    assert.equal(f2?.failureKind, "supplier_unavailable");

    const c3 = await proxySlow.ensureStarted();
    proxySlow.registerSessionRoutes("tok-slow", "sess-slow", new Map([["sup", slowFirstByteUpstream.baseUrl]]));
    const r3 = await fetch(`${c3.baseUrl}/s/tok-slow/sup/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r3.status, 200, "slow first byte after fast connect must survive connectTimeoutMs");
    assert.deepEqual(await r3.json(), { ok: true });
  } finally {
    await proxyConnect.close();
    await proxyTls.close();
    await proxySlow.close();
    await slowFirstByteUpstream.close();
    hcSockets.destroyAll();
    htSockets.destroyAll();
    hungConnectProxy.closeAllConnections?.();
    hungTlsProxy.closeAllConnections?.();
    await new Promise<void>((r) => hungConnectProxy.close(() => r()));
    await new Promise<void>((r) => hungTlsProxy.close(() => r()));
  }
});
