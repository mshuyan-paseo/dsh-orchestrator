import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { extractRetryAfterMsFromText } from "../server/errors.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";

const FAKE_ACP_AGENT_SCRIPT = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

function findPatchFile(argv) {
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === "--patch") return argv[i + 1];
  }
  return null;
}

const patchPath = findPatchFile(process.argv.slice(2));
const patchDocs = patchPath ? JSON.parse(readFileSync(patchPath, "utf8")) : [];
const providerRows = Array.isArray(patchDocs) ? patchDocs.flatMap((d) => (d && Array.isArray(d.insert) ? d.insert : [])) : [];
const tp1BaseUrl = providerRows.find((row) => row?.config?.provider === "tp1")?.config?.baseURL ?? "";

let currentModel = '["tp1","m1"]';
let currentReasoning = "high";
let nextReqId = 1;
const pendingRequests = new Map();

function sendJson(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function sendRequest(method, params) {
  const id = "agent-req-" + nextReqId++;
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    sendJson({ jsonrpc: "2.0", id, method, params });
  });
}

function buildConfigOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        {
          group: "tp1",
          name: "tp1",
          options: [{ value: '["tp1","m1"]', name: "m1" }],
        },
      ],
    },
    {
      id: "reasoning",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: currentReasoning,
      options: [
        { value: "", name: "Provider default" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function promptTextFromParams(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
    .join(" ")
    .trim();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingRequests.get(msg.id);
    if (waiter) {
      pendingRequests.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || "RPC error"));
      else waiter.resolve(msg.result);
    }
    return;
  }

  try {
    if (msg.method === "initialize") {
      sendJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
        },
      });
      return;
    }

    if (msg.method === "session/new") {
      sendJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "native-1",
          configOptions: buildConfigOptions(),
        },
      });
      return;
    }

    if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "model" && typeof msg.params.value === "string") {
        currentModel = msg.params.value;
      } else if (msg.params?.configId === "reasoning" && typeof msg.params.value === "string") {
        currentReasoning = msg.params.value;
      }
      sendJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: buildConfigOptions() },
      });
      return;
    }

    if (msg.method === "session/prompt") {
      const promptText = promptTextFromParams(msg.params);
      if (!tp1BaseUrl) {
        sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Missing rewritten baseURL" } });
        return;
      }

      if (promptText.includes("perm-then-429")) {
        const permRes = await sendRequest("session/request_permission", {
          sessionId: "native-1",
          toolCall: {
            toolCallId: "tc-perm-1",
            name: "shell",
            title: "Run check",
            status: "pending",
            rawInput: { cmd: "echo ok" },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        if (permRes?.outcome?.outcome !== "selected" || permRes?.outcome?.optionId !== "allow-once") {
          sendJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: "Unexpected permission decision: " + JSON.stringify(permRes) },
          });
          return;
        }

        const resp = await fetch(tp1BaseUrl.replace(/\\/+$/, "") + "/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        await resp.text();
        sendJson({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "Internal error" },
        });
        return;
      }

      if (promptText.includes("disguised-402")) {
        const resp = await fetch(tp1BaseUrl.replace(/\\/+$/, "") + "/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        await resp.text();
        sendJson({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "native-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg-disguised-402",
              content: { type: "text", text: "done" },
            },
          },
        });
        sendJson({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
        return;
      }

      sendJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (msg.method === "session/cancel") {
      if (msg.id !== undefined) {
        sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
      return;
    }

    if (msg.id !== undefined) {
      sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
    }
  } catch (err) {
    if (msg.id !== undefined) {
      sendJson({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }
});
`;

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 15_000,
): Promise<ProviderEvent> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const match = events.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for event. Seen: ${events.map((e) => e.type).join(", ")}`);
}

test(
  "real runAcpProvider integration: opens session, auto-approves permission, handles gzip 429 and disguised 402, cleans up patch on session.closed",
  { timeout: 30_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-real-acp-int-"));
    const proxy = new LocalUpstreamProxy();

    let upstreamMode: "gzip-429" | "http-402" = "gzip-429";
    const mockUpstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      if (upstreamMode === "gzip-429") {
        const gz = gzipSync(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "burst" } }));
        res.writeHead(429, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "retry-after": "180",
        });
        res.end(gz);
        return;
      }
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "AllocationQuota", message: "quota out" } }));
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
    const mockPort = (mockUpstream.address() as AddressInfo).port;

    let conn: Awaited<ReturnType<ReturnType<typeof createManagedDshProvider>["connect"]>> | null = null;
    try {
      const dshHome = join(dir, ".dsh");
      const acpDir = join(dshHome, "profiles", "acp");
      const patchDir = join(dir, "patches");
      await mkdir(acpDir, { recursive: true });
      await writeFile(
        join(acpDir, "cordis.patch.yml"),
        `- id: llm-pi-ai\n  config:\n    providers:\n      tp1:\n        baseURL: http://127.0.0.1:${mockPort}/v1\n`,
        "utf8",
      );

      const fakeAcpScriptPath = join(dir, "fake-acp-agent.mjs");
      await writeFile(fakeAcpScriptPath, FAKE_ACP_AGENT_SCRIPT, "utf8");

      const provider = createManagedDshProvider({
        proxy,
        dshHome,
        patchDir,
      });

      conn = await provider.connect({
        launch: {
          command: process.execPath,
          args: [fakeAcpScriptPath],
          env: {
            ...process.env,
            HTTP_PROXY: "",
            HTTPS_PROXY: "",
            ALL_PROXY: "",
            http_proxy: "",
            https_proxy: "",
            all_proxy: "",
            NO_PROXY: "127.0.0.1,localhost",
          },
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
        sessionId: "sess-real-int",
        history: "skip",
        config: {
          cwd: dir,
          env: {},
          mcpServers: {},
          providerOptions: { auto_accept: true },
          settings: {},
          persist: true,
        },
      });

      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "sess-real-int");
      assert.ok(events.some((e) => e.type === "session.opened" && e.sessionId === "sess-real-int"));
      const cfgEvent = events.find((e) => e.type === "session.config" && e.sessionId === "sess-real-int");
      assert.ok(cfgEvent && cfgEvent.type === "session.config");
      assert.deepEqual(
        cfgEvent.config.thinkingOptions.map((o) => o.id),
        ["high"],
      );
      assert.deepEqual(cfgEvent.config.models[0]?.metadata, { group: "tp1" });

      const ymlFilesBeforeClose = (await readdir(patchDir)).filter((name) => name.endsWith(".yml"));
      assert.equal(ymlFilesBeforeClose.length, 1);

      // 1. Real session/request_permission -> auto_accept approves silently -> gzip HTTP 429 Retry-After=180 -> failed
      upstreamMode = "gzip-429";
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-real-int",
        prompt: {
          clientMessageId: "cmsg-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "perm-then-429" }] },
        },
      });

      const turn1Failed = await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "sess-real-int" && e.state === "failed",
      );
      assert.ok(turn1Failed.type === "session.turn");
      assert.equal(events.some((e) => e.type === "session.permission"), false);
      assert.equal(turn1Failed.error?.code, "dsh_rate_limit_burst");
      assert.ok(
        turn1Failed.error?.message.includes("[HTTP 429 Throttling.RateQuota retryAfter=180s]"),
        `Unexpected error message: ${turn1Failed.error?.message}`,
      );
      assert.equal(extractRetryAfterMsFromText(turn1Failed.error?.message), 180_000);

      // 2. Disguised HTTP 402 with stopReason=end_turn -> converted to session.turn(failed) at Provider boundary
      upstreamMode = "http-402";
      const turn1Count = events.filter((e) => e.type === "session.turn" && e.state === "failed").length;
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-real-int",
        prompt: {
          clientMessageId: "cmsg-2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "disguised-402" }] },
        },
      });

      const turn2Failed = await waitForEvent(
        events,
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === "sess-real-int" &&
          e.turnId !== turn1Failed.turnId &&
          (e.state === "failed" || e.state === "completed"),
      );
      assert.ok(turn2Failed.type === "session.turn");
      assert.equal(turn2Failed.state, "failed");
      assert.equal(turn2Failed.error?.code, "dsh_quota_exhausted");
      assert.ok(
        turn2Failed.error?.message.includes("[HTTP 402 AllocationQuota]"),
        `Unexpected error message: ${turn2Failed.error?.message}`,
      );
      assert.equal(
        events.filter((e) => e.type === "session.turn" && e.state === "failed").length,
        turn1Count + 1,
      );

      // 3. session.close keeps patch file synchronously right after conn.send, deletes only once session.closed arrives
      await conn.send({
        type: "session.close",
        requestId: "req-close",
        sessionId: "sess-real-int",
      });
      const ymlRightAfterSendClose = (await readdir(patchDir)).filter((name) => name.endsWith(".yml"));
      assert.equal(ymlRightAfterSendClose.length, 1);

      await waitForEvent(events, (e) => e.type === "session.closed" && e.sessionId === "sess-real-int");
      const patchCleanupDeadline = Date.now() + 5_000;
      for (;;) {
        const remaining = (await readdir(patchDir)).filter((name) => name.endsWith(".yml"));
        if (remaining.length === 0) break;
        if (Date.now() > patchCleanupDeadline) throw new Error("timed out waiting for patch cleanup after session.closed");
        await new Promise((r) => setTimeout(r, 10));
      }
      const ymlAfterClosed = (await readdir(patchDir)).filter((name) => name.endsWith(".yml"));
      assert.equal(ymlAfterClosed.length, 0);

      await conn.close();
      conn = null;
      assert.ok(await readFile(fakeAcpScriptPath, "utf8"));
    } finally {
      if (conn) {
        await conn.close().catch(() => undefined);
      }
      await proxy.close();
      mockUpstream.closeAllConnections?.();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("managed provider advertises on_demand refresh and shares one launch-scoped catalog cache key across workspaces", async () => {
  const proxy = new LocalUpstreamProxy();
  try {
    // The wrapper must advertise on_demand even over the real runAcpProvider base.
    const realProvider = createManagedDshProvider({ proxy });
    assert.equal(realProvider.catalogRefresh, "on_demand");

    // A base without its own cache key forces the buildManagedDshCatalogCacheKey fallback.
    const provider = createManagedDshProvider({
      proxy,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (): Promise<ProviderConnection> => {
          throw new Error("connect is not used in this test");
        },
      }),
    });
    assert.equal(provider.catalogRefresh, "on_demand");
    assert.ok(provider.getCatalogCacheKey);

    const launch = { command: "dsh", args: ["--profile", "acp"], env: { B: "2", A: "1" } };
    const globalKey = await provider.getCatalogCacheKey!({ scope: "global", launch });
    const wsAlpha = await provider.getCatalogCacheKey!({ scope: "workspace", cwd: "workspace-alpha", launch });
    const wsBeta = await provider.getCatalogCacheKey!({ scope: "workspace", cwd: "workspace-beta", launch });
    assert.ok(globalKey);
    assert.equal(globalKey, wsAlpha);
    assert.equal(wsAlpha, wsBeta);

    // Env key order must not matter; env values, command, and args must.
    const reordered = await provider.getCatalogCacheKey!({ scope: "global", launch: { ...launch, env: { A: "1", B: "2" } } });
    assert.equal(globalKey, reordered);
    const changedEnv = await provider.getCatalogCacheKey!({ scope: "global", launch: { ...launch, env: { A: "1", B: "3" } } });
    assert.notEqual(globalKey, changedEnv);
    const changedArgs = await provider.getCatalogCacheKey!({ scope: "global", launch: { ...launch, args: ["--profile", "other"] } });
    assert.notEqual(globalKey, changedArgs);

    // No launch -> stable connector key.
    assert.equal(await provider.getCatalogCacheKey!({ scope: "global" }), "dsh-managed:connector");
  } finally {
    await proxy.close();
  }
});

test("onProcessFinished fires on session.closed and again on connection.close()", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-finished-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      tp1:\n        baseURL: https://up.invalid/v1\n`,
      "utf8",
    );

    let finishedCalls = 0;
    const innerListeners = new Set<(event: ProviderEvent) => void>();
    const emitInner = (event: ProviderEvent) => {
      for (const listener of innerListeners) listener(event);
    };
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      onProcessFinished: () => {
        finishedCalls += 1;
      },
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (): Promise<ProviderConnection> => ({
          version: 1,
          capabilities: ["prompt.message", "session.configure", "permission"],
          send: async () => undefined,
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
    conn.onEvent(() => undefined);

    await conn.send({
      type: "session.open",
      requestId: "open-fin",
      sessionId: "sess-fin",
      history: "skip",
      config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    assert.equal(finishedCalls, 0);

    emitInner({ type: "session.closed", sessionId: "sess-fin" });
    await waitForCondition(() => finishedCalls >= 1);
    const afterSessionClosed = finishedCalls;

    // No live session remains, but close()'s finally still reports completion.
    await conn.close();
    assert.ok(finishedCalls >= afterSessionClosed + 1);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("onProcessFinished fires when connection.close() cleans up a still-open session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-close-live-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      tp1:\n        baseURL: https://up.invalid/v1\n`,
      "utf8",
    );

    let finishedCalls = 0;
    const innerListeners = new Set<(event: ProviderEvent) => void>();
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      onProcessFinished: () => {
        finishedCalls += 1;
      },
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (): Promise<ProviderConnection> => ({
          version: 1,
          capabilities: ["prompt.message", "session.configure", "permission"],
          send: async () => undefined,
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
    conn.onEvent(() => undefined);

    await conn.send({
      type: "session.open",
      requestId: "open-live",
      sessionId: "sess-live",
      history: "skip",
      config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    assert.equal(finishedCalls, 0);
    assert.equal((await readdir(patchDir)).filter((name) => name.endsWith(".yml")).length, 1);

    // Close without a prior session.closed: the finally block cleans the live session.
    await conn.close();
    assert.ok(finishedCalls >= 1);
    assert.equal((await readdir(patchDir)).filter((name) => name.endsWith(".yml")).length, 0);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("onProcessFinished fires on one-shot catalog, sessions, and failed discovery without closing the connection", async () => {
  const proxy = new LocalUpstreamProxy();
  try {
    let finishedCalls = 0;
    const innerListeners = new Set<(event: ProviderEvent) => void>();
    const emitInner = (event: ProviderEvent) => {
      for (const listener of innerListeners) listener(event);
    };
    const provider = createManagedDshProvider({
      proxy,
      onProcessFinished: () => {
        finishedCalls += 1;
      },
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (): Promise<ProviderConnection> => ({
          version: 1,
          capabilities: ["prompt.message", "session.list"],
          send: async () => undefined,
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
      capabilities: ["prompt.message", "session.list"],
    });
    conn.onEvent(() => undefined);

    await conn.send({ type: "catalog", requestId: "cat-ok" });
    emitInner({ type: "catalog", requestId: "cat-ok", catalog: { models: [], modes: [] } });
    assert.equal(finishedCalls, 1);

    await conn.send({ type: "sessions", requestId: "sess-ok" });
    emitInner({ type: "sessions", requestId: "sess-ok", sessions: [] });
    assert.equal(finishedCalls, 2);

    await conn.send({ type: "catalog", requestId: "cat-fail" });
    emitInner({ type: "request.failed", requestId: "cat-fail", error: { message: "boom" } });
    assert.equal(finishedCalls, 3);

    // Unrelated non-transient request failure must not trigger transient process cleanup.
    emitInner({ type: "request.failed", requestId: "unrelated-req", error: { message: "ignored" } });
    assert.equal(finishedCalls, 3);
  } finally {
    await proxy.close();
  }
});
