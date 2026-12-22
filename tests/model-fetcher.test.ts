import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  buildModelsEndpointUrl,
  fetchUpstreamModels,
  parseUpstreamModelsPayload,
  redactSecretFromError,
  summarizeHttpErrorBody,
} from "../server/model-fetcher.ts";
import { PLUGIN_VERSION } from "../shared/version.ts";

test("fetchUpstreamModels parses OpenAI /v1/models (including gzip + Bearer + custom headers) and enriches known presets", async () => {
  let seenAuth: string | undefined;
  let seenHeader: string | undefined;
  let seenPath = "";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    seenAuth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    seenHeader = typeof req.headers["x-tenant"] === "string" ? req.headers["x-tenant"] : undefined;
    seenPath = req.url ?? "";

    const payload = JSON.stringify({
      object: "list",
      data: [
        { id: "custom-model-z", context_length: 64_000, max_tokens: 4096 },
        { id: "qwen4-max" },
        { id: "deepseek-v4.1-flash-1017" },
      ],
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    res.end(gzipSync(payload));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await fetchUpstreamModels({
      baseURL: `http://127.0.0.1:${port}/compatible-mode/v1/`,
      apiKey: "sk-fetch-secret-key",
      headers: { "x-tenant": "acme", Authorization: "should-be-ignored" },
      env: { NO_PROXY: "127.0.0.1" },
    });
    assert.equal(seenPath, "/compatible-mode/v1/models");
    assert.equal(seenAuth, "Bearer sk-fetch-secret-key");
    assert.equal(seenHeader, "acme");
    assert.equal(result.models.length, 3);
    assert.equal(result.models[0]?.id, "deepseek-v4.1-flash-1017");
    assert.equal(result.models[0]?.presetMatched, true);
    assert.equal(result.models[1]?.id, "qwen4-max");
    assert.equal(result.models[2]?.id, "custom-model-z");
    assert.equal(result.models[2]?.presetMatched, false);
    assert.equal(result.models[2]?.contextWindow, 64_000);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels redacts secrets from HTTP errors and rejects malformed responses", async () => {
  const secret = "sk-very-sensitive-token-xyz";
  let mode: "error-secret" | "html" = "error-secret";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    if (mode === "error-secret") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Invalid token Bearer ${secret} (${secret})` } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>not json</html>");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          apiKey: secret,
          env: {},
        }),
      (err: Error) => {
        assert.match(err.message, /HTTP 401/);
        assert.equal(err.message.includes(secret), false, "Thrown error leaked API key");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    mode = "html";
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          env: {},
        }),
      /非 JSON 响应/,
    );

    assert.equal(buildModelsEndpointUrl("https://api.example.com/v1").toString(), "https://api.example.com/v1/models");
    assert.equal(redactSecretFromError(`fail ${secret} Bearer other-tok`, secret), "fail [REDACTED] Bearer [REDACTED]");
    assert.throws(() => parseUpstreamModelsPayload(JSON.stringify({ ok: true })), /缺少 data/);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels sends default User-Agent, retries transient 503 HTML once, and cleans persistent HTML errors", async () => {
  const seenUAs: Array<string | undefined> = [];
  let hits = 0;
  let alwaysFail503 = false;
  let force401 = false;

  const nginxHtml =
    "<html>\n<head><title>503 Service Temporarily Unavailable</title></head>\n<body>\n<center><h1>503 Service Temporarily Unavailable</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    seenUAs.push(typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined);
    hits += 1;
    if (force401) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad key" } }));
      return;
    }
    if (alwaysFail503 || hits === 1) {
      res.writeHead(503, { "content-type": "text/html" });
      res.end(nginxHtml);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen4-max" }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    // 1. Transient 503 succeeds automatically on 2nd attempt + sends default User-Agent
    const recovered = await fetchUpstreamModels({
      baseURL: `http://127.0.0.1:${port}/v1`,
      retryDelayMs: 10,
      env: {},
    });
    assert.equal(hits, 2);
    assert.equal(recovered.models[0]?.id, "qwen4-max");
    assert.match(seenUAs[0] ?? "", /^dsh-orchestrator\//);

    // 2. Persistent 503 HTML error strips HTML tags and mentions nginx + actionable guidance
    alwaysFail503 = true;
    hits = 0;
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: { "User-Agent": "custom-client/1.0" },
          retryDelayMs: 10,
          env: {},
        }),
      (err: Error) => {
        assert.equal(err.message.includes("<html>"), false);
        assert.match(err.message, /HTTP 503/);
        assert.match(err.message, /503 Service Temporarily Unavailable \(nginx\)/);
        assert.match(err.message, /手动添加模型 ID/);
        return true;
      },
    );
    assert.equal(hits, 2);
    assert.equal(seenUAs.at(-1), "custom-client/1.0");

    // 3. HTTP 401 does NOT trigger retry
    alwaysFail503 = false;
    force401 = true;
    hits = 0;
    await assert.rejects(
      () => fetchUpstreamModels({ baseURL: `http://127.0.0.1:${port}/v1`, retryDelayMs: 10, env: {} }),
      /HTTP 401：bad key/,
    );
    assert.equal(hits, 1);
    assert.equal(summarizeHttpErrorBody(404, "<html><title>404 Not Found</title></html>").includes("<html>"), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("redactSecretFromError covers Bearer tokens with +/= and custom authorization values", () => {
  const secret = "sk-abc+/=token";
  assert.equal(
    redactSecretFromError(`fail ${secret} Bearer ${secret}`, secret),
    "fail [REDACTED] Bearer [REDACTED]",
  );
  assert.equal(
    redactSecretFromError("auth Bearer abc+/==def", undefined, ["abc+/==def"]),
    "auth Bearer [REDACTED]",
  );
  assert.equal(
    redactSecretFromError("custom Basic abc123", undefined, ["Basic abc123"]),
    "custom [REDACTED]",
  );
});

test("fetchUpstreamModels keeps custom Authorization when apiKey is empty and redacts it from errors", async () => {
  const customAuth = "Basic dXNlcjpwYXNz";
  let hit = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    hit += 1;
    if (hit === 1) {
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      if (auth === customAuth) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "custom-model" }] }));
        return;
      }
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `bad ${customAuth}` } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await fetchUpstreamModels({
      baseURL: `http://127.0.0.1:${port}/v1`,
      headers: { Authorization: customAuth },
      env: {},
    });
    assert.equal(result.models.length, 1);
    assert.equal(result.models[0]?.id, "custom-model");

    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: { Authorization: customAuth },
          env: {},
        }),
      (err: Error) => {
        assert.equal(err.message.includes(customAuth), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels retries once on transient network errors when budget allows", async () => {
  let hits = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    hits += 1;
    if (hits === 1) {
      res.destroy();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen4-max" }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await fetchUpstreamModels({
      baseURL: `http://127.0.0.1:${port}/v1`,
      retryDelayMs: 10,
      env: {},
    });
    assert.equal(hits, 2);
    assert.equal(result.models[0]?.id, "qwen4-max");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels redacts bare Bearer token echoed in upstream error without apiKey", async () => {
  const bareToken = "custom-secret-token-99";
  const customAuth = `Bearer ${bareToken}`;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `unauthorized: ${bareToken}` } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: { Authorization: customAuth },
          env: {},
        }),
      (err: Error) => {
        assert.equal(err.message.includes(bareToken), false, "bare token leaked");
        assert.equal(err.message.includes("[REDACTED]"), true, "bare token should be redacted");
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels redacts custom header secrets such as x-api-key", async () => {
  let capturedAuth: string | undefined;
  let capturedApiKey: string | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    capturedAuth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    capturedApiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized", message: "Bearer sk-auth-token; x-api-key=sk-from-header-key; api-key=sk-from-api-key" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          apiKey: "sk-from-api-key",
          headers: {
            "x-api-key": "sk-from-header-key",
            Authorization: "Bearer sk-auth-token",
            "x-tenant": "acme",
          },
          env: {},
        }),
      (err: Error) => {
        assert.equal(err.message.includes("sk-from-header-key"), false, "x-api-key header leaked");
        assert.equal(err.message.includes("sk-auth-token"), false, "authorization header leaked");
        assert.equal(err.message.includes("sk-from-api-key"), false, "apiKey leaked");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
    assert.equal(capturedApiKey, "sk-from-header-key");
    assert.equal(capturedAuth, "Bearer sk-from-api-key");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels reports dynamic size limit in error message", async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    const big = "x".repeat(9 * 1024 * 1024);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: big }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          env: {},
        }),
      (err: Error) => {
        assert.match(err.message, /超过 8MB/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels does not mangle short-value sensitive headers like X-Auth-Version", async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    const apiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "rate limit", message: `HTTP 429 retry after 2 seconds; x-api-key=${apiKey}` }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: {
            "X-Auth-Version": "2",
            "X-Api-Key": "sk-from-header-key",
          },
          env: {},
        }),
      (err: Error) => {
        assert.match(err.message, /HTTP 429/);
        assert.equal(err.message.includes("seconds"), true, "short auth header value should not mangle error body");
        assert.equal(err.message.includes("sk-from-header-key"), false, "long x-api-key should still be redacted");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels redacts Cookie header values from HTTP errors", async () => {
  const cookieValue = "session=very-secret-cookie-value-123";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `auth failed for ${cookieValue}` } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: { Cookie: cookieValue },
          env: {},
        }),
      (err: Error) => {
        assert.match(err.message, /HTTP 401/);
        assert.equal(err.message.includes(cookieValue), false, "Cookie value should be redacted from error");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels does not treat X-Max-Tokens as a secret and reports HTTP 429 normally", async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "rate limit exceeded" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: { "X-Max-Tokens": "4096" },
          env: {},
        }),
      (err: Error) => {
        assert.match(err.message, /HTTP 429/);
        assert.equal(err.message.includes("[REDACTED]"), false, "X-Max-Tokens should not be treated as a secret");
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels sends a user-agent with the package version", async () => {
  let userAgent: string | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen4-max" }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fetchUpstreamModels({
      baseURL: `http://127.0.0.1:${port}/v1`,
      env: {},
    });
    assert.ok(userAgent);
    assert.equal(userAgent!, `dsh-orchestrator/${PLUGIN_VERSION}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("summarizeHttpErrorBody redacts before truncation so boundary-straddling secrets never leak", () => {
  const secret = "sk-boundary-secret-9876543210";
  // 密钥横跨 240 字符截断边界：先截断后脱敏会残留半截密钥。
  const body = `${"A".repeat(235)}${secret} trailing text`;
  const summary = summarizeHttpErrorBody(500, body, secret);
  assert.match(summary, /HTTP 500/);
  assert.equal(summary.includes(secret), false);
  assert.equal(summary.includes(secret.slice(0, 10)), false, "partial secret leaked across the 240-char boundary");
  assert.equal(summary.includes(secret.slice(0, 5)), false);

  // 完整位于截断窗口内的密钥仍被整体替换。
  const near = summarizeHttpErrorBody(401, `bad key ${secret} echoed`, secret);
  assert.equal(near.includes(secret), false);
  assert.match(near, /\[REDACTED\]/);

  // 先脱敏不破坏 JSON 错误消息提取。
  const jsonBody = JSON.stringify({ error: { message: `Invalid API key ${secret} provided` } });
  const jsonSummary = summarizeHttpErrorBody(401, jsonBody, secret);
  assert.match(jsonSummary, /Invalid API key \[REDACTED\] provided/);
  assert.equal(jsonSummary.includes(secret), false);
});

test("fetchUpstreamModels redacts 6-char secret-bearing header values from upstream errors", async () => {
  const shortSecret = "abc123"; // 恰好 6 字符：与 redactSecretFromError 内部阈值一致
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    const seen = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `invalid key ${seen}` } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          headers: { "x-api-key": shortSecret },
          env: {},
        }),
      (err: Error) => {
        assert.equal(err.message.includes(shortSecret), false, "6-char header secret leaked");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchUpstreamModels retry wait is cancelled by signal/isDisposed and never fires the retry request", async () => {
  let hits = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    hits += 1;
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("gateway temporarily down");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    // signal 在重试等待期间 abort：立刻取消，不再发第二次请求。
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 50);
    const startedAt = Date.now();
    await assert.rejects(
      fetchUpstreamModels({
        baseURL: `http://127.0.0.1:${port}/v1`,
        timeoutMs: 30_000,
        retryDelayMs: 5_000,
        env: {},
        signal: controller.signal,
      }),
      /取消/,
    );
    clearTimeout(abortTimer);
    assert.ok(Date.now() - startedAt < 2_000, "abort must not wait out the full retry delay");
    assert.equal(hits, 1);

    // isDisposed 在重试等待期间翻转：定时器到期即拒绝，不再发第二次请求。
    let disposed = false;
    const disposeTimer = setTimeout(() => {
      disposed = true;
    }, 50);
    await assert.rejects(
      fetchUpstreamModels({
        baseURL: `http://127.0.0.1:${port}/v1`,
        timeoutMs: 30_000,
        retryDelayMs: 300,
        env: {},
        isDisposed: () => disposed,
      }),
      /disposed/,
    );
    clearTimeout(disposeTimer);
    // 第二阶段自身的首次请求计入 hits（1→2）；被取消的是重试，绝不允许出现第 3 次请求。
    assert.equal(hits, 2);

    // 已 abort / 已停机：入口直接拒绝，一次请求都不发。
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      fetchUpstreamModels({
        baseURL: `http://127.0.0.1:${port}/v1`,
        env: {},
        signal: preAborted.signal,
      }),
      /取消/,
    );
    await assert.rejects(
      fetchUpstreamModels({
        baseURL: `http://127.0.0.1:${port}/v1`,
        env: {},
        isDisposed: () => true,
      }),
      /disposed/,
    );
    assert.equal(hits, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DSH-04: redactSecretFromError strips URL userinfo, sensitive query params, and common key prefixes while keeping valid JSON", () => {
  const proxyErr = "connect failed via http://alice:superpass@proxy.local:8080/tunnel";
  const redactedProxy = redactSecretFromError(proxyErr);
  assert.equal(redactedProxy.includes("alice"), false);
  assert.equal(redactedProxy.includes("superpass"), false);
  assert.equal(redactedProxy, "connect failed via http://[REDACTED]@proxy.local:8080/tunnel");

  const queryErr =
    "GET https://api.example.com/v1?api-version=2024-06-01&key=secret123&api_key=abc456&token=tok789&secret=sec000&auth=au111 failed";
  const redactedQuery = redactSecretFromError(queryErr);
  // 144-A：共享 URL 规则整段隐藏查询串（比旧仅遮敏感参数更强），不再保留任何查询参数键值。
  assert.ok(redactedQuery.includes("?[REDACTED]") && !redactedQuery.includes("api-version"), `query string hidden: ${redactedQuery}`);
  for (const leaked of ["secret123", "abc456", "tok789", "sec000", "au111"]) {
    assert.equal(redactedQuery.includes(leaked), false, `query secret ${leaked} must be redacted: ${redactedQuery}`);
  }

  const samples = [
    "sk-live1234567890abcdef",
    "AIzaSyA12345678901234567890",
    "ghp_12345678901234567890123456",
    "AKIAIOSFODNN7EXAMPLE",
  ];
  const jsonBody = JSON.stringify({ error: { message: `bad keys ${samples.join(" ")} http://bob:pw99@proxy.local:8080` } });
  const redactedJson = redactSecretFromError(jsonBody);
  const parsed = JSON.parse(redactedJson) as { error: { message: string } };
  for (const leaked of [...samples, "bob", "pw99"]) {
    assert.equal(parsed.error.message.includes(leaked), false, `token ${leaked} leaked: ${parsed.error.message}`);
  }
  assert.match(parsed.error.message, /\[REDACTED\]/);
});
