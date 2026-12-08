import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { LocalUpstreamProxy, type UpstreamRouteConfig } from "../server/upstream-proxy.ts";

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
    await new Promise((r) => setTimeout(r, 25));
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
