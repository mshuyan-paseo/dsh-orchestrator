import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { classifyTurnFailure, extractRetryAfterMsFromText } from "../server/errors.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { requireRealDshCli } from "./helpers.ts";

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 30_000,
): Promise<ProviderEvent> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const match = events.find(predicate);
    if (match) return match;
    // S4 返工 3：已出现 predicate 不接受的 request.failed 时，期望事件不可能再到达
    // （如 dsh spawn 失败），立即失败并带出失败原文，不再空等预算。
    const failed = events.find((e) => e.type === "request.failed" && !predicate(e));
    if (failed && failed.type === "request.failed") {
      throw new Error(
        `request.failed observed while waiting: requestId=${failed.requestId} error=${failed.error?.message}. Seen: ${events.map((e) => e.type).join(", ")}`,
      );
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for event. Seen: ${events.map((e) => e.type).join(", ")}`);
}

test(
  "real dsh --profile acp --patch E2E covers dual-supplier in-place switch across gzip 429, 402, 503 quota prose, and 200 SSE",
  { timeout: 300_000 },
  async () => {
    requireRealDshCli();
    const dir = await mkdtemp(join(tmpdir(), "dsh-real-cli-e2e-"));
    const proxy = new LocalUpstreamProxy();

    let scenario: "gzip-429" | "http-402" | "http-503-quota-prose" | "sse-200" = "gzip-429";
    const observedRequests: Array<{ path: string; auth: string | undefined }> = [];

    const mockOpenAi = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      const urlPath = req.url ?? "";
      if (req.method === "POST" && urlPath.endsWith("/chat/completions")) {
        observedRequests.push({
          path: urlPath,
          auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        });
        if (scenario === "gzip-429") {
          const gz = gzipSync(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "Mock rate limit" } }));
          res.writeHead(429, {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "retry-after": "120",
          });
          res.end(gz);
          return;
        }
        if (scenario === "http-402") {
          res.writeHead(402, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "AllocationQuota", message: "Mock quota exceeded" } }));
          return;
        }
        if (scenario === "http-503-quota-prose") {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Service temporarily unavailable: quota exceeded" } }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        const chunk1 = {
          id: "chatcmpl-mock-1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: "mock-deepseek",
          choices: [{ index: 0, delta: { role: "assistant", content: "MOCK_OK" }, finish_reason: null }],
        };
        const chunk2 = {
          id: "chatcmpl-mock-1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: "mock-deepseek",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":{"message":"Not found"}}');
    });
    await new Promise<void>((resolve) => mockOpenAi.listen(0, "127.0.0.1", () => resolve()));
    const mockPort = (mockOpenAi.address() as AddressInfo).port;

    let conn: Awaited<ReturnType<ReturnType<typeof createManagedDshProvider>["connect"]>> | null = null;
    try {
      const dshHome = join(dir, ".dsh");
      const acpDir = join(dshHome, "profiles", "acp");
      const patchDir = join(dir, "patches");
      const workDir = join(dir, "workspace");
      await mkdir(acpDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      await writeFile(
        join(acpDir, "cordis.patch.yml"),
        [
          "- id: llm-pi-ai",
          "  config:",
          "    providers:",
          "      localmock1:",
          "        api: openai-completions",
          `        baseURL: http://127.0.0.1:${mockPort}/up1/v1`,
          "        apiKeyEnv: DSH_E2E_KEY_1",
          "        models:",
          "          - id: mock-deepseek",
          "            name: Mock DeepSeek 1",
          "            contextWindow: 128000",
          "            maxTokens: 4096",
          "        retryPolicy:",
          "          mode: normal",
          "          maxRetries: 0",
          "          backoff:",
          "            initialDelayMs: 10",
          "            maxDelayMs: 100",
          "            jitterRatio: 0",
          "      localmock2:",
          "        api: openai-completions",
          `        baseURL: http://127.0.0.1:${mockPort}/up2/v1`,
          "        apiKeyEnv: DSH_E2E_KEY_2",
          "        models:",
          "          - id: mock-deepseek",
          "            name: Mock DeepSeek 2",
          "            contextWindow: 128000",
          "            maxTokens: 4096",
          "        retryPolicy:",
          "          mode: normal",
          "          maxRetries: 0",
          "          backoff:",
          "            initialDelayMs: 10",
          "            maxDelayMs: 100",
          "            jitterRatio: 0",
          "- id: acp",
          "  config:",
          "    provider: localmock1",
          "    model: mock-deepseek",
          "",
        ].join("\n"),
        "utf8",
      );

      const dshCmd = process.platform === "win32" ? "dsh.cmd" : "dsh";
      const provider = createManagedDshProvider({
        proxy,
        dshHome,
        patchDir,
        // 测试夹具预算：真 dsh 完整 boot 在负载/冷文件缓存下实测 56-82s（S4 P1-A 探针），
        // 生产默认 60s 不变，仅测试注入更大 initialize 预算。
        startupTimeoutMs: 180_000,
      });

      const launchEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") {
          launchEnv[k] = v;
        }
      }
      launchEnv.DSH_HOME = dshHome;
      launchEnv.DSH_E2E_KEY_1 = "e2e-dummy-key-1";
      launchEnv.DSH_E2E_KEY_2 = "e2e-dummy-key-2";
      launchEnv.HTTP_PROXY = "";
      launchEnv.HTTPS_PROXY = "";
      launchEnv.ALL_PROXY = "";
      launchEnv.http_proxy = "";
      launchEnv.https_proxy = "";
      launchEnv.all_proxy = "";
      launchEnv.NO_PROXY = "127.0.0.1,localhost";
      launchEnv.no_proxy = "127.0.0.1,localhost";

      conn = await provider.connect({
        launch: {
          command: dshCmd,
          args: ["--profile", "acp"],
          env: launchEnv,
        },
        versions: [1],
        capabilities: ["prompt.message", "session.configure", "permission"],
      });

      const events: ProviderEvent[] = [];
      conn.onEvent((event) => {
        events.push(event);
      });

      await conn.send({
        type: "session.open",
        requestId: "req-open",
        sessionId: "sess-dsh-e2e",
        history: "skip",
        config: {
          cwd: workDir,
          env: {},
          mcpServers: {},
          model: '["localmock1","mock-deepseek"]',
          providerOptions: { auto_accept: true },
          settings: {},
          persist: true,
        },
      });

      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "sess-dsh-e2e", 150_000);

      // 1. Gzip HTTP 429 on localmock1
      scenario = "gzip-429";
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-dsh-e2e",
        prompt: {
          clientMessageId: "e2e-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Trigger gzip 429 on supplier 1" }] },
        },
      });

      const turn1Failed = await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "sess-dsh-e2e" && e.state === "failed",
        30_000,
      );
      assert.ok(turn1Failed.type === "session.turn");
      assert.equal(observedRequests.length, 1);
      assert.deepEqual(observedRequests[0], {
        path: "/up1/v1/chat/completions",
        auth: "Bearer e2e-dummy-key-1",
      });
      assert.equal(turn1Failed.error?.code, "dsh_rate_limit_burst");
      assert.ok(
        turn1Failed.error?.message.includes("[HTTP 429 Throttling.RateQuota retryAfter=120s]"),
        `Unexpected 429 error message: ${turn1Failed.error?.message}`,
      );
      assert.equal(extractRetryAfterMsFromText(turn1Failed.error?.message), 120_000);

      // 2. In-place switch via session.configure from localmock1 -> localmock2
      const eventIndexBeforeSwitch = events.length;
      await conn.send({
        type: "session.configure",
        requestId: "req-switch-2",
        sessionId: "sess-dsh-e2e",
        changes: { model: '["localmock2","mock-deepseek"]' },
      });

      await waitForEvent(
        events,
        (e) => e.type === "request.completed" && e.requestId === "req-switch-2",
        20_000,
      );
      await waitForEvent(
        events.slice(eventIndexBeforeSwitch),
        (e) =>
          e.type === "session.config" &&
          e.sessionId === "sess-dsh-e2e" &&
          e.config.model === '["localmock2","mock-deepseek"]',
        20_000,
      );

      // 3. HTTP 402 AllocationQuota on localmock2 (must hit /up2/v1 with key 2)
      scenario = "http-402";
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-dsh-e2e",
        prompt: {
          clientMessageId: "e2e-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Trigger 402 on supplier 2" }] },
        },
      });

      const turn2Failed = await waitForEvent(
        events,
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === "sess-dsh-e2e" &&
          e.turnId !== turn1Failed.turnId &&
          (e.state === "failed" || e.state === "completed"),
        30_000,
      );
      assert.ok(turn2Failed.type === "session.turn");
      assert.equal(observedRequests.length, 2);
      assert.deepEqual(observedRequests[1], {
        path: "/up2/v1/chat/completions",
        auth: "Bearer e2e-dummy-key-2",
      });
      assert.equal(turn2Failed.state, "failed");
      assert.equal(turn2Failed.error?.code, "dsh_quota_exhausted");
      assert.ok(
        turn2Failed.error?.message.includes("[HTTP 402 AllocationQuota]"),
        `Unexpected 402 error message: ${turn2Failed.error?.message}`,
      );

      // 4. HTTP 503 with misleading "quota exceeded" prose on localmock2 -> dsh_non_quota_error + lossless stripped-code classification
      scenario = "http-503-quota-prose";
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-dsh-e2e",
        prompt: {
          clientMessageId: "e2e-3",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Trigger 503 quota prose" }] },
        },
      });

      const turn3Failed = await waitForEvent(
        events,
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === "sess-dsh-e2e" &&
          e.turnId !== turn1Failed.turnId &&
          e.turnId !== turn2Failed.turnId &&
          (e.state === "failed" || e.state === "completed"),
        30_000,
      );
      assert.ok(turn3Failed.type === "session.turn");
      assert.equal(observedRequests.length, 3);
      assert.deepEqual(observedRequests[2], {
        path: "/up2/v1/chat/completions",
        auth: "Bearer e2e-dummy-key-2",
      });
      assert.equal(turn3Failed.state, "failed");
      assert.equal(turn3Failed.error?.code, "dsh_non_quota_error");
      assert.match(turn3Failed.error?.message ?? "", /^\[HTTP 503\b/);
      assert.equal(
        classifyTurnFailure({
          outcomeMessage: turn3Failed.error?.message,
          entries: [{ turnId: "t-noisy", item: { type: "error", message: "quota exceeded" } }],
          turnId: "t-noisy",
        }),
        "none",
      );

      // 5. Clean 200 SSE "MOCK_OK" on localmock2
      scenario = "sse-200";
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-dsh-e2e",
        prompt: {
          clientMessageId: "e2e-4",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Reply MOCK_OK" }] },
        },
      });

      const turn4Done = await waitForEvent(
        events,
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === "sess-dsh-e2e" &&
          e.turnId !== turn1Failed.turnId &&
          e.turnId !== turn2Failed.turnId &&
          e.turnId !== turn3Failed.turnId &&
          (e.state === "completed" || e.state === "failed"),
        30_000,
      );
      assert.ok(turn4Done.type === "session.turn");
      assert.equal(observedRequests.length, 4);
      assert.deepEqual(observedRequests[3], {
        path: "/up2/v1/chat/completions",
        auth: "Bearer e2e-dummy-key-2",
      });
      assert.equal(turn4Done.state, "completed", `Unexpected turn 4 failure: ${turn4Done.error?.message}`);
      const assistantText = events
        .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
        .map((e) => ("text" in e.item && typeof e.item.text === "string" ? e.item.text : ""))
        .join("\n");
      assert.ok(assistantText.includes("MOCK_OK"), `Missing MOCK_OK in assistant output: ${assistantText}`);

      await conn.send({
        type: "session.close",
        requestId: "req-close",
        sessionId: "sess-dsh-e2e",
      });
      await waitForEvent(events, (e) => e.type === "session.closed" && e.sessionId === "sess-dsh-e2e", 20_000);
      await conn.close();
      conn = null;

      const patchCleanupDeadline = Date.now() + 5_000;
      for (;;) {
        const remaining = (await readdir(patchDir)).filter((name) => name.endsWith(".yml"));
        if (remaining.length === 0) break;
        if (Date.now() > patchCleanupDeadline) throw new Error("timed out waiting for patch cleanup after close");
        await new Promise((r) => setTimeout(r, 10));
      }
      const remainingPatchFiles = (await readdir(patchDir)).filter((name) => name.endsWith(".yml"));
      assert.equal(remainingPatchFiles.length, 0);
    } finally {
      if (conn) {
        await conn.close().catch(() => undefined);
      }
      await proxy.close();
      mockOpenAi.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAi.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "real dsh --profile acp --patch E2E works from SupplierStore even when ~/.dsh acp/cordis.patch.yml has broken deleted-provider and leaks no secret",
  { timeout: 300_000 },
  async () => {
    requireRealDshCli();
    const dir = await mkdtemp(join(tmpdir(), "dsh-managed-e2e-"));
    const proxy = new LocalUpstreamProxy();
    const realSecret = "sk-e2e-managed-secret-do-not-write";
    const observedRequests: Array<{
      path: string;
      auth: string | undefined;
      custom: string | undefined;
      reasoningEffort: unknown;
    }> = [];

    const mockOpenAi = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const urlPath = req.url ?? "";
      if (req.method === "POST" && urlPath.endsWith("/chat/completions")) {
        let body: { reasoning_effort?: unknown } | null = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reasoning_effort?: unknown };
        } catch {
          body = null;
        }
        observedRequests.push({
          path: urlPath,
          auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          custom: typeof req.headers["x-managed-e2e"] === "string" ? req.headers["x-managed-e2e"] : undefined,
          reasoningEffort: body?.reasoning_effort,
        });
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        const chunk1 = {
          id: "chatcmpl-managed-1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: "mock-deepseek",
          choices: [{ index: 0, delta: { role: "assistant", content: "MANAGED_E2E_OK" }, finish_reason: null }],
        };
        const chunk2 = {
          id: "chatcmpl-managed-1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: "mock-deepseek",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":{"message":"Not found"}}');
    });
    await new Promise<void>((resolve) => mockOpenAi.listen(0, "127.0.0.1", () => resolve()));
    const mockPort = (mockOpenAi.address() as AddressInfo).port;

    let conn: Awaited<ReturnType<ReturnType<typeof createManagedDshProvider>["connect"]>> | null = null;
    try {
      const dshHome = join(dir, ".dsh");
      const acpDir = join(dshHome, "profiles", "acp");
      const patchDir = join(dir, "patches");
      const workDir = join(dir, "workspace");
      await mkdir(acpDir, { recursive: true });
      await mkdir(workDir, { recursive: true });

      // Simulate broken CC Switch acp config pointing to a deleted provider (reproduces user's screenshot scenario)
      await writeFile(
        join(acpDir, "cordis.patch.yml"),
        [
          "- id: llm-pi-ai",
          "  config:",
          "    providers: {}",
          "- id: acp",
          "  config:",
          "    provider: deleted-provider-causing-internal-error",
          "    model: nonexistent-model",
          "",
        ].join("\n"),
        "utf8",
      );
      // dsh 0.3.0 shadowing hazard: a user provider row for the SAME route key in the home patch
      // beats any dictionary entry (the dict sits at the adapter row's position). The managed
      // overlay must insert its own row (last in the composed list) or traffic bypasses the proxy
      // and hits this dead endpoint.
      await writeFile(
        join(dshHome, "cordis.patch.yml"),
        [
          "- insert:",
          "    - id: user-row-managedmock",
          "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
          "      config:",
          "        provider: managedmock",
          "        api: openai-completions",
          "        baseURL: http://127.0.0.1:9/shadow/v1",
          "        apiKeyEnv: SHADOW_KEY_UNSET",
          "        models:",
          "          - id: mock-deepseek",
          "",
        ].join("\n"),
        "utf8",
      );

      const store = new SupplierStore({
        providersFilePath: join(dir, "providers.json"),
        secretsFilePath: join(dir, "secrets.json"),
      });
      await store.load();
      const baseModel = inferModelDefaults("deepseek-v4.1-flash-1017");
      await store.upsertSupplier({
        supplier: {
          id: "managedmock",
          displayName: "Managed Mock",
          enabled: true,
          api: "openai-completions",
          baseURL: `http://127.0.0.1:${mockPort}/managed/v1`,
          compatPreset: "qwen_compat",
          compat: compatForPreset("qwen_compat"),
          headers: { "x-managed-e2e": "yes" },
          models: [
            {
              id: "mock-deepseek",
              name: "Mock Managed DeepSeek",
              contextWindow: baseModel.contextWindow,
              maxTokens: baseModel.maxTokens,
              input: ["text"],
              reasoningEfforts: { off: null, high: "high" },
            },
          ],
        },
        apiKey: realSecret,
      });

      const dshCmd = process.platform === "win32" ? "dsh.cmd" : "dsh";
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        dshHome,
        patchDir,
        startupTimeoutMs: 180_000,
      });

      const launchEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") {
          launchEnv[k] = v;
        }
      }
      launchEnv.DSH_HOME = dshHome;
      launchEnv.HTTP_PROXY = "";
      launchEnv.HTTPS_PROXY = "";
      launchEnv.ALL_PROXY = "";
      launchEnv.http_proxy = "";
      launchEnv.https_proxy = "";
      launchEnv.all_proxy = "";
      launchEnv.NO_PROXY = "127.0.0.1,localhost";
      launchEnv.no_proxy = "127.0.0.1,localhost";

      conn = await provider.connect({
        launch: { command: dshCmd, args: ["--profile", "acp"], env: launchEnv },
        versions: [1],
        capabilities: ["prompt.message", "session.configure", "permission"],
      });
      const events: ProviderEvent[] = [];
      conn.onEvent((event) => events.push(event));

      // 1. Catalog returns instantly without Internal error despite broken ~/.dsh/profiles/acp/cordis.patch.yml
      await conn.send({ type: "catalog", requestId: "cat-managed" });
      const catEvent = (await waitForEvent(
        events,
        (e) => e.type === "catalog" && e.requestId === "cat-managed",
        5_000,
      )) as Extract<ProviderEvent, { type: "catalog" }>;
      assert.equal(catEvent.catalog.models.length, 1);
      assert.equal(catEvent.catalog.defaultModel, JSON.stringify(["managedmock", "mock-deepseek"]));

      // 2. Real session boots with --patch overlay bypassing deleted-provider and routes through proxy
      await conn.send({
        type: "session.open",
        requestId: "open-managed",
        sessionId: "sess-managed-e2e",
        history: "skip",
        config: {
          cwd: workDir,
          env: {},
          mcpServers: {},
          model: JSON.stringify(["managedmock", "mock-deepseek"]),
          providerOptions: { auto_accept: true },
          settings: {},
          persist: true,
        },
      });
      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "sess-managed-e2e", 150_000);

      // Inspect patch file on disk: must use proxy placeholder env and NEVER contain realSecret
      const activePatches = (await readdir(patchDir)).filter((n) => n.endsWith(".yml"));
      assert.equal(activePatches.length, 1);
      const patchText = await readFile(join(patchDir, activePatches[0]!), "utf8");
      assert.equal(patchText.includes(realSecret), false, "Real secret leaked into patch file");
      assert.ok(patchText.includes("DSH_ORCH_PROXY_KEY"));

      await conn.send({
        type: "session.prompt",
        sessionId: "sess-managed-e2e",
        prompt: {
          clientMessageId: "managed-e2e-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Reply MANAGED_E2E_OK" }] },
        },
      });

      const doneTurn = await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "sess-managed-e2e" && (e.state === "completed" || e.state === "failed"),
        30_000,
      );
      assert.ok(doneTurn.type === "session.turn");
      assert.equal(doneTurn.state, "completed", `Unexpected managed turn failure: ${doneTurn.error?.message}`);
      // reasoningEffort: the open named no thinking level, so the catalog default (highest
      // declared level, "high") is applied explicitly — dsh 0.3.0 would otherwise run at `off`.
      assert.deepEqual(observedRequests, [
        {
          path: "/managed/v1/chat/completions",
          auth: `Bearer ${realSecret}`,
          custom: "yes",
          reasoningEffort: "high",
        },
      ]);

      await conn.send({ type: "session.close", requestId: "close-managed", sessionId: "sess-managed-e2e" });
      await waitForEvent(events, (e) => e.type === "session.closed" && e.sessionId === "sess-managed-e2e", 20_000);
      await conn.close();
      conn = null;
    } finally {
      if (conn) await conn.close().catch(() => undefined);
      await proxy.close();
      mockOpenAi.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAi.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
