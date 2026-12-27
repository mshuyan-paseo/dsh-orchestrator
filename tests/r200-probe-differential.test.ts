import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildManagedSessionPatchOverlay, buildSessionPatchOverlay } from "../server/dsh-patch.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { SupplierHealthProbe } from "../server/supplier-health-probe.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

/**
 * Differential contract fixture. The stable client header template below was captured from a real
 * `--profile acp` dsh 0.3.0-rc.4 / pi-ai 1.10.0 / OpenAI SDK 7.59.0 request forwarded by this
 * proxy (see artifacts logs/capture-real-request.log): same accept, stainless, attribution
 * user-agent, accept-language and sec-fetch-mode. Authorization is supplied per route here; the
 * probe relies on the shared route table instead of inventing its own credential precedence.
 */
function capturedDshClientHeaders(authorization?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: "application/json",
    "x-stainless-retry-count": "0",
    "x-stainless-lang": "js",
    "x-stainless-package-version": "7.59.0",
    "x-stainless-os": process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "MacOS" : "Linux",
    "x-stainless-arch": process.arch,
    "x-stainless-runtime": "node",
    "x-stainless-runtime-version": process.version,
    ...(authorization ? { authorization } : {}),
    "user-agent": "deepseek-harness/0.3.0-rc.4 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/acp",
    "content-type": "application/json",
    "accept-language": "*",
    "sec-fetch-mode": "cors",
    ...extra,
  };
}

/** Minimal streaming-equivalent of the captured real request body (stream:true + captured fields). */
function dshMinimalStreamingBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: "user", content: [{ type: "text", text: "Reply OK" }] }],
    stream: true,
    stream_options: { include_usage: true },
    store: false,
    max_completion_tokens: 16,
  };
}

interface CapturedUpstreamRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  rawBody: string;
  body: Record<string, unknown> | null;
}

async function startUpstream(expectedAuthorization?: string) {
  const requests: CapturedUpstreamRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      try {
        body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, rawBody, body });
      if (expectedAuthorization && req.headers.authorization !== expectedAuthorization) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "invalid_api_key", message: "wrong credential for this upstream" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl-diff", object: "chat.completion.chunk", created: 1_700_000_000, model: "diff-model", choices: [{ index: 0, delta: { role: "assistant", content: "O" }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl-diff", object: "chat.completion.chunk", created: 1_700_000_000, model: "diff-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function makeSupplierStore(dir: string): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  return store;
}

function supplierConfig(id: string, baseURL: string, models: string[], overrides: Partial<ManagedSupplierConfig> = {}): ManagedSupplierConfig {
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

async function sendDshReference(options: {
  proxyBaseUrl: string;
  routeToken: string;
  supplierId: string;
  model: string;
  authorization?: string;
  extraHeaders?: Record<string, string>;
}): Promise<number> {
  const body = JSON.stringify(dshMinimalStreamingBody(options.model));
  const headers = capturedDshClientHeaders(options.authorization, {
    ...(options.extraHeaders ?? {}),
    "content-length": String(Buffer.byteLength(body)),
  });
  const url = new URL(
    `/s/${encodeURIComponent(options.routeToken)}/${encodeURIComponent(options.supplierId)}/chat/completions`,
    options.proxyBaseUrl,
  );
  return new Promise<number>((resolve, reject) => {
    const req = request(url.toString(), { method: "POST", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function withDifferentialFixture(
  t: { after: (fn: () => Promise<void> | void) => void },
  run: (ctx: {
    dir: string;
    upstream: Awaited<ReturnType<typeof startUpstream>>;
    proxy: LocalUpstreamProxy;
    proxyBaseUrl: string;
    store: SupplierStore;
  }) => Promise<void>,
  expectedAuthorization?: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r200-diff-"));
  const upstream = await startUpstream(expectedAuthorization);
  const proxy = new LocalUpstreamProxy({ env: {} });
  const store = await makeSupplierStore(dir);
  t.after(async () => {
    await proxy.close();
    await upstream.close();
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const { baseUrl } = await proxy.ensureStarted();
  await run({ dir, upstream, proxy, proxyBaseUrl: baseUrl, store });
}

const MODEL = "deepseek-v4.1-flash-1214";

test("R200 differential: managed stored key — real overlay route and probe send byte-for-byte the same streaming request upstream", async (t) => {
  await withDifferentialFixture(t, async ({ dir, upstream, proxy, proxyBaseUrl, store }) => {
    await store.upsertSupplier({
      supplier: supplierConfig("diff-managed", `${upstream.origin}/managed/v1/`, [MODEL], {
        headers: { "X-Tenant": "acme", Authorization: "Bearer should-not-win" },
      }),
      apiKey: "sk-diff-stored-secret",
    });
    const overlay = await buildManagedSessionPatchOverlay({
      routeToken: "real-managed",
      proxyBaseUrl,
      document: store.getDocument(),
      secrets: store.getSecretsSnapshot(),
      dshHome: join(dir, "dsh-home"),
      env: {},
      patchDir: join(dir, "patches"),
    });
    proxy.registerSessionRoutes("real-managed", "real-managed-session", overlay.routes);
    const refStatus = await sendDshReference({
      proxyBaseUrl,
      routeToken: "real-managed",
      supplierId: "diff-managed",
      model: MODEL,
      authorization: "Bearer proxy-managed",
    });
    assert.equal(refStatus, 200);

    const probe = new SupplierHealthProbe({ supplierStore: store, proxy, dshHome: join(dir, "dsh-home"), env: {} });
    t.after(() => probe.dispose());
    const result = await probe.probe({ supplierId: "diff-managed" });
    assert.equal(result.classification, "available");
    assert.equal(upstream.requests.length, 2);
    const [reference, probed] = upstream.requests;
    assert.deepEqual(probed, reference, "probe outbound request must equal the real-session-shaped request on every captured field");
    assert.equal(probed.method, "POST");
    assert.equal(probed.url, "/managed/v1/chat/completions");
    assert.equal(probed.headers.authorization, "Bearer sk-diff-stored-secret");
    assert.equal(probed.headers["x-tenant"], "acme");
    assert.equal(probed.headers["user-agent"], capturedDshClientHeaders()["user-agent"]);
    assert.equal(probed.headers.accept, "application/json");
    assert.equal(probed.headers["x-stainless-lang"], "js");
    assert.equal(probed.headers["x-stainless-runtime-version"], process.version);
    assert.equal(probed.headers["accept-encoding"], "identity");
    assert.equal(probed.body?.stream, true);
    assert.equal(probed.body?.max_completion_tokens, 16);
    assert.deepEqual(probed.body, dshMinimalStreamingBody(MODEL));
  });
});

test("R200 differential: managed apiKeyEnv + custom Authorization — shared route makes both real path and probe use the custom header", async (t) => {
  await withDifferentialFixture(
    t,
    async ({ dir, upstream, proxy, proxyBaseUrl, store }) => {
      const env = { R200_DIFF_ENV_KEY: "sk-stale-env-key" };
      await store.upsertSupplier({
        supplier: supplierConfig("diff-env-custom", `${upstream.origin}/env-custom/v1/`, [MODEL], {
          apiKeyEnv: "R200_DIFF_ENV_KEY",
          headers: { Authorization: "Bearer custom-header-wins", "X-Env-Tenant": "custom" },
        }),
      });
      const overlay = await buildManagedSessionPatchOverlay({
        routeToken: "real-env-custom",
        proxyBaseUrl,
        document: store.getDocument(),
        secrets: store.getSecretsSnapshot(),
        dshHome: join(dir, "dsh-home"),
        env,
        patchDir: join(dir, "patches"),
      });
      proxy.registerSessionRoutes("real-env-custom", "real-env-custom-session", overlay.routes);
      assert.equal(
        await sendDshReference({
          proxyBaseUrl,
          routeToken: "real-env-custom",
          supplierId: "diff-env-custom",
          model: MODEL,
          authorization: "Bearer sk-stale-env-key",
        }),
        200,
      );
      const probe = new SupplierHealthProbe({ supplierStore: store, proxy, dshHome: join(dir, "dsh-home"), env });
      t.after(() => probe.dispose());
      const result = await probe.probe({ supplierId: "diff-env-custom" });
      assert.equal(result.classification, "available");
      assert.equal(upstream.requests.length, 2);
      const [reference, probed] = upstream.requests;
      assert.deepEqual(probed, reference);
      assert.equal(probed.headers.authorization, "Bearer custom-header-wins");
      assert.equal(probed.headers["x-env-tenant"], "custom");
      assert.equal(probed.body?.stream, true);
    },
    "Bearer custom-header-wins",
  );
});

test("R200 differential: apiKeyEnv-only and env key rejected by upstream — real/probe always agree (no probe-only healthy verdict)", async (t) => {
  await withDifferentialFixture(
    t,
    async ({ dir, upstream, proxy, proxyBaseUrl, store }) => {
      const env = { R200_DIFF_ENV_KEY: "sk-valid-env-key" };
      await store.upsertSupplier({
        supplier: supplierConfig("diff-env-only", `${upstream.origin}/env-only/v1/`, [MODEL], {
          apiKeyEnv: "R200_DIFF_ENV_KEY",
        }),
      });
      const overlay = await buildManagedSessionPatchOverlay({
        routeToken: "real-env-only",
        proxyBaseUrl,
        document: store.getDocument(),
        secrets: store.getSecretsSnapshot(),
        dshHome: join(dir, "dsh-home"),
        env,
        patchDir: join(dir, "patches"),
      });
      proxy.registerSessionRoutes("real-env-only", "real-env-only-session", overlay.routes);
      // Upstream intentionally expects a different credential: both callers must observe 401.
      assert.equal(
        await sendDshReference({
          proxyBaseUrl,
          routeToken: "real-env-only",
          supplierId: "diff-env-only",
          model: MODEL,
          authorization: "Bearer sk-valid-env-key",
        }),
        401,
      );
      const probe = new SupplierHealthProbe({ supplierStore: store, proxy, dshHome: join(dir, "dsh-home"), env });
      t.after(() => probe.dispose());
      const result = await probe.probe({ supplierId: "diff-env-only" });
      assert.equal(result.ok, false);
      assert.equal(result.classification, "non_quota");
      assert.equal(result.httpStatus, 401);
      assert.equal(upstream.requests.length, 2);
      assert.deepEqual(upstream.requests[1], upstream.requests[0]);
      assert.equal(upstream.requests[1]!.headers.authorization, "Bearer sk-valid-env-key");
    },
    "Bearer upstream-expects-a-different-key",
  );
});

test("R200 differential: non-managed ~/.dsh route goes through the same local proxy route builder; auth/custom headers match and HOP headers are stripped", async (t) => {
  await withDifferentialFixture(t, async ({ dir, upstream, proxy, proxyBaseUrl, store }) => {
    const dshHome = join(dir, "dsh-home");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      LocalDiff:",
        "        api: openai-completions",
        `        baseURL: ${upstream.origin}/local/v1/`,
        "        apiKeyEnv: R200_LOCAL_DIFF_KEY",
        "        headers:",
        "          X-Local-Tenant: from-local",
        "          Proxy-Authorization: Basic cHJveHktc2VjcmV0",
        "        models:",
        `          - id: ${MODEL}`,
        "            name: Diff Model",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(dshHome, ".credentials.yaml"),
      ["refs:", "  R200_LOCAL_DIFF_KEY: sk-local-diff-secret", ""].join("\n"),
      "utf8",
    );
    const overlay = await buildSessionPatchOverlay({
      routeToken: "real-local",
      proxyBaseUrl,
      dshHome,
      env: {},
      patchDir: join(dir, "patches"),
    });
    assert.ok(overlay.routes.get("LocalDiff"), "local route exists in real overlay");
    proxy.registerSessionRoutes("real-local", "real-local-session", overlay.routes);
    assert.equal(
      await sendDshReference({
        proxyBaseUrl,
        routeToken: "real-local",
        supplierId: "LocalDiff",
        model: MODEL,
        authorization: "Bearer sk-local-diff-secret",
        extraHeaders: {
          "x-local-tenant": "from-local",
          "proxy-authorization": "Basic cHJveHktc2VjcmV0",
        },
      }),
      200,
    );
    const probe = new SupplierHealthProbe({ supplierStore: store, proxy, dshHome, env: {} });
    t.after(() => probe.dispose());
    const result = await probe.probe({ supplierId: "localdiff" });
    assert.equal(result.classification, "available");
    assert.equal(result.canonicalSupplierId, "localdiff");
    assert.equal(result.supplierId, "LocalDiff");
    assert.equal(upstream.requests.length, 2);
    const [reference, probed] = upstream.requests;
    assert.deepEqual(probed, reference);
    assert.equal(probed.headers.authorization, "Bearer sk-local-diff-secret");
    assert.equal(probed.headers["x-local-tenant"], "from-local");
    assert.equal(probed.headers["proxy-authorization"], undefined);
    assert.equal(probed.headers["accept-encoding"], "identity");
    assert.equal(probed.body?.stream, true);
  });
});

test("R200 probe suggestion-6: non-managed non-openai-completions local route returns config_error without touching upstream", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r200-nonopenai-"));
  const upstream = await startUpstream();
  const proxy = new LocalUpstreamProxy({ env: {} });
  const store = await makeSupplierStore(dir);
  t.after(async () => {
    await proxy.close();
    await upstream.close();
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  await proxy.ensureStarted();
  const dshHome = join(dir, "dsh-home");
  await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
  await writeFile(
    join(dshHome, "profiles", "acp", "cordis.patch.yml"),
    [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      AnthropicLocal:",
      "        api: anthropic-messages",
      `        baseURL: ${upstream.origin}/anthropic/v1`,
      "        apiKeyEnv: R200_LOCAL_ANTHROPIC_KEY",
      "        models:",
      "          - id: claude-local",
      "",
    ].join("\n"),
    "utf8",
  );
  const probe = new SupplierHealthProbe({ supplierStore: store, proxy, dshHome, env: { R200_LOCAL_ANTHROPIC_KEY: "sk-anthropic-fake" } });
  t.after(() => probe.dispose());
  const result = await probe.probe({ supplierId: "AnthropicLocal" });
  assert.equal(result.ok, false);
  assert.equal(result.classification, "config_error");
  assert.equal(result.testedModel, null);
  assert.equal(upstream.requests.length, 0, "unsupported local protocol must never be hit by an OpenAI-shaped probe");
});

test("R200 regression: non-OpenAI local routes keep baseline passthrough — no proxy-injected Bearer, native x-api-key untouched", async (t) => {
  await withDifferentialFixture(t, async ({ dir, upstream, proxy, proxyBaseUrl }) => {
    const dshHome = join(dir, "dsh-home");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    const envBaseUrl = `${upstream.origin}/native-env/v1`;
    const literalBaseUrl = `${upstream.origin}/native-literal/v1`;
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      AnthropicEnv:",
        "        api: anthropic-messages",
        `        baseURL: ${envBaseUrl}`,
        "        apiKeyEnv: R200_NATIVE_ANTHROPIC_KEY",
        "        headers:",
        '          anthropic-version: "2023-06-01"',
        "        models:",
        "          - id: claude-native-env",
        "      AnthropicLiteral:",
        "        api: anthropic-messages",
        `        baseURL: ${literalBaseUrl}`,
        "        apiKey: sk-native-literal-secret",
        "        models:",
        "          - id: claude-native-literal",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(dshHome, ".credentials.yaml"),
      ["refs:", "  R200_NATIVE_ANTHROPIC_KEY: sk-native-env-secret", ""].join("\n"),
      "utf8",
    );
    const overlay = await buildSessionPatchOverlay({
      routeToken: "real-native",
      proxyBaseUrl,
      dshHome,
      env: {},
      patchDir: join(dir, "patches"),
    });
    const envRoute = overlay.routes.get("AnthropicEnv");
    const literalRoute = overlay.routes.get("AnthropicLiteral");
    assert.ok(envRoute, "env-authenticated non-OpenAI route exists in the real overlay");
    assert.ok(literalRoute, "literal-key non-OpenAI route exists in the real overlay");
    proxy.registerSessionRoutes("real-native", "real-native-session", overlay.routes);
    assert.equal(
      await sendDshReference({
        proxyBaseUrl,
        routeToken: "real-native",
        supplierId: "AnthropicEnv",
        model: "claude-native-env",
        extraHeaders: { "x-api-key": "sk-native-env-secret", "anthropic-version": "2023-06-01" },
      }),
      200,
    );
    assert.equal(
      await sendDshReference({
        proxyBaseUrl,
        routeToken: "real-native",
        supplierId: "AnthropicLiteral",
        model: "claude-native-literal",
        extraHeaders: { "x-api-key": "sk-native-literal-secret", "anthropic-version": "2023-06-01" },
      }),
      200,
    );
    assert.equal(upstream.requests.length, 2);
    const [envReq, literalReq] = upstream.requests;
    assert.equal(envReq!.url, "/native-env/v1/chat/completions");
    assert.equal(literalReq!.url, "/native-literal/v1/chat/completions");
    for (const [label, req, nativeKey] of [
      ["apiKeyEnv", envReq!, "sk-native-env-secret"],
      ["literal apiKey", literalReq!, "sk-native-literal-secret"],
    ] as const) {
      assert.equal(req.headers.authorization, undefined, `${label}: proxy must not inject Authorization for anthropic-messages`);
      assert.equal(req.headers["x-api-key"], nativeKey, `${label}: DSH native x-api-key must arrive unchanged`);
      assert.equal(req.headers["anthropic-version"], "2023-06-01", `${label}: native protocol header must be forwarded unchanged`);
    }
    // Baseline b56f65ae registered these routes as baseURL only; non-OpenAI protocols must keep that shape.
    assert.deepEqual(envRoute, { baseUrl: envBaseUrl });
    assert.deepEqual(literalRoute, { baseUrl: literalBaseUrl });
  });
});

test("R200 regression guard: openai-completions local and managed routes still inject proxy Bearer Authorization", async (t) => {
  await withDifferentialFixture(t, async ({ dir, upstream, proxy, proxyBaseUrl, store }) => {
    await store.upsertSupplier({
      supplier: supplierConfig("reg-managed", `${upstream.origin}/managed-regression/v1/`, [MODEL]),
      apiKey: "sk-reg-managed-secret",
    });
    const managedOverlay = await buildManagedSessionPatchOverlay({
      routeToken: "reg-managed-real",
      proxyBaseUrl,
      document: store.getDocument(),
      secrets: store.getSecretsSnapshot(),
      dshHome: join(dir, "managed-home"),
      env: {},
      patchDir: join(dir, "patches"),
    });
    assert.equal(managedOverlay.routes.get("reg-managed")?.apiKey, "sk-reg-managed-secret");
    proxy.registerSessionRoutes("reg-managed-real", "reg-managed-real-session", managedOverlay.routes);
    assert.equal(
      await sendDshReference({
        proxyBaseUrl,
        routeToken: "reg-managed-real",
        supplierId: "reg-managed",
        model: MODEL,
        authorization: "Bearer proxy-managed",
      }),
      200,
    );

    const dshHome = join(dir, "dsh-home");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      OpenAICompatLocal:",
        "        api: openai-completions",
        `        baseURL: ${upstream.origin}/local-openai-regression/v1/`,
        "        apiKeyEnv: R200_REGRESSION_OPENAI_KEY",
        "        models:",
        `          - id: ${MODEL}`,
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(dshHome, ".credentials.yaml"),
      ["refs:", "  R200_REGRESSION_OPENAI_KEY: sk-reg-local-secret", ""].join("\n"),
      "utf8",
    );
    const localOverlay = await buildSessionPatchOverlay({
      routeToken: "reg-local-real",
      proxyBaseUrl,
      dshHome,
      env: {},
      patchDir: join(dir, "patches"),
    });
    assert.equal(localOverlay.routes.get("OpenAICompatLocal")?.apiKey, "sk-reg-local-secret");
    proxy.registerSessionRoutes("reg-local-real", "reg-local-real-session", localOverlay.routes);
    assert.equal(
      await sendDshReference({
        proxyBaseUrl,
        routeToken: "reg-local-real",
        supplierId: "OpenAICompatLocal",
        model: MODEL,
        authorization: "Bearer client-placeholder-must-be-replaced",
      }),
      200,
    );
    assert.equal(upstream.requests.length, 2);
    assert.equal(upstream.requests[0]!.url, "/managed-regression/v1/chat/completions");
    assert.equal(upstream.requests[0]!.headers.authorization, "Bearer sk-reg-managed-secret");
    assert.equal(upstream.requests[1]!.url, "/local-openai-regression/v1/chat/completions");
    assert.equal(upstream.requests[1]!.headers.authorization, "Bearer sk-reg-local-secret");
  });
});
