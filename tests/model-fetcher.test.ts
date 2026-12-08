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
} from "../server/model-fetcher.ts";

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
