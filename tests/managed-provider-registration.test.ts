import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ProviderConnectRequest,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { MANAGED_DSH_PROVIDER_ID } from "../server/models.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";

/**
 * 0.20.3 registration-contract tests (TASK-dsh-orchestrator v0.6.0 item 1):
 * - the snapshot declares `launchWrap: true` and the official `catalogRefresh` field;
 * - a host-provided `config.wrap` passes through the wrapper untouched;
 * - the real SDK ACP runtime offers `session.launch_wrap` on the immediate path;
 * - structured MCP identity (#12492) filled by the SDK's `parseMcpToolName` flows through
 *   the wrapper on both tool_call timeline items and permission requests.
 */

function makeFakeInner() {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(e: ProviderEvent) => void>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission", "session.launch_wrap"],
    send: async (input: ProviderInput) => {
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };
  return {
    inner,
    sent,
    emit: (event: ProviderEvent) => {
      for (const listener of listeners) listener(event);
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("registration snapshot declares launchWrap and the official 0.20.3 catalogRefresh field", async () => {
  const proxy = new LocalUpstreamProxy();
  try {
    const provider = createManagedDshProvider({
      proxy,
      createBaseProvider: () => ({
        id: MANAGED_DSH_PROVIDER_ID,
        label: "DSH",
        connect: async () => makeFakeInner().inner,
      }),
    });
    // Compile-time contract: the registration is a plain 0.20.3 ProviderRegistration
    // (catalogRefresh is official; no intersection hack is needed anymore).
    const registration: ProviderRegistration = provider;
    assert.equal(registration.id, MANAGED_DSH_PROVIDER_ID);
    assert.equal(registration.launchWrap, true);
    assert.equal(registration.catalogRefresh, "on_demand");
    assert.deepEqual(registration.command, ["dsh", "--profile", "acp"]);
  } finally {
    await proxy.close();
  }
});

test("session.open forwards a host launch wrap to the inner SDK untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-wrap-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      createBaseProvider: () => ({
        id: MANAGED_DSH_PROVIDER_ID,
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "session.launch_wrap"],
    });
    assert.ok(conn.capabilities.includes("session.launch_wrap"));

    const wrap = [join(dir, "sandbox-wrapper.exe"), "--allow-network"] as const;
    await conn.send({
      type: "session.open",
      requestId: "req-wrap",
      sessionId: "sess-wrap",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
        wrap,
      },
    });
    await waitFor(() => fake.sent.some((input) => input.type === "session.open"));
    const forwarded = fake.sent.find((input) => input.type === "session.open");
    assert.ok(forwarded && forwarded.type === "session.open");
    assert.deepEqual(forwarded.config.wrap, wrap);
    await conn.close();
  } finally {
    await proxy.close();
    // Windows: the spawned launcher/agent handles can linger briefly after close under load;
    // retry like the sibling real-process e2e suites instead of failing on EBUSY.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

/**
 * Minimal real-SDK wire harness: the generated launcher spawns this fake ACP agent as the
 * "dsh" process, so runAcpProvider's real connection/session code runs end to end.
 * The agent answers initialize/session/new and runs one prompt turn that exercises an MCP
 * tool call (configured server "team"), a plain local tool, and an MCP-shaped name whose
 * server was NOT supplied to the session (must stay unclassified).
 */
const FAKE_MCP_ACP_AGENT_SCRIPT = `
import { createInterface } from "node:readline";

function sendJson(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let nextReqId = 1;
const pendingRequests = new Map();
function sendRequest(method, params) {
  const id = "agent-req-" + nextReqId++;
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    sendJson({ jsonrpc: "2.0", id, method, params });
  });
}

function update(sessionId, payload) {
  sendJson({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: payload } });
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
      sendJson({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      return;
    }
    if (msg.method === "session/new") {
      sendJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "native-mcp-1" } });
      return;
    }
    if (msg.method === "session/set_config_option") {
      sendJson({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
      return;
    }
    if (msg.method === "session/prompt") {
      const sessionId = msg.params?.sessionId ?? "native-mcp-1";
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-mcp",
        name: "mcp__team__search",
        title: "Team search",
        kind: "other",
        status: "in_progress",
        rawInput: { query: "paseo" },
      });
      const decision = await sendRequest("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "tc-mcp",
          name: "mcp__team__search",
          title: "Team search",
          status: "pending",
          rawInput: { query: "paseo" },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      if (decision?.outcome?.outcome !== "selected" || decision?.outcome?.optionId !== "allow-once") {
        sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "permission not allowed: " + JSON.stringify(decision) } });
        return;
      }
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-mcp",
        status: "completed",
        rawOutput: { hits: 1 },
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-plain",
        name: "local_tool",
        title: "Local tool",
        kind: "other",
        status: "completed",
        rawInput: {},
        rawOutput: { ok: true },
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-ghost",
        name: "mcp__ghost__tool",
        title: "Unconfigured MCP-shaped name",
        kind: "other",
        status: "completed",
        rawInput: {},
        rawOutput: { ok: true },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg-mcp-1",
        content: { type: "text", text: "done" },
      });
      sendJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (msg.method === "session/cancel") {
      if (msg.id !== undefined) sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.id !== undefined) {
      sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
    }
  } catch (err) {
    if (msg.id !== undefined) {
      sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
    }
  }
});
`;

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 20_000,
): Promise<ProviderEvent> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const match = events.find(predicate);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for event. Seen: ${events.map((e) => e.type).join(", ")}`);
}

test(
  "real SDK wire: immediate connect offers session.launch_wrap and MCP identity (#12492) passes through the wrapper",
  { timeout: 60_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-wire-"));
    const proxy = new LocalUpstreamProxy();
    let conn: ProviderConnection | null = null;
    try {
      const fakeAcpScriptPath = join(dir, "fake-mcp-acp-agent.mjs");
      await writeFile(fakeAcpScriptPath, FAKE_MCP_ACP_AGENT_SCRIPT, "utf8");

      const provider = createManagedDshProvider({
        proxy,
        dshHome: join(dir, ".dsh"),
        patchDir: join(dir, "patches"),
      });
      assert.equal(provider.launchWrap, true);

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
        capabilities: ["prompt.message", "session.configure", "permission", "session.launch_wrap", "request.cancel"],
      });
      // The daemon's requireLaunchWrap() precondition: a registration declaring launchWrap
      // must connect with session.launch_wrap offered on the immediate path too.
      assert.ok(conn.capabilities.includes("session.launch_wrap"));

      const events: ProviderEvent[] = [];
      conn.onEvent((event) => events.push(event));

      await conn.send({
        type: "session.open",
        requestId: "req-mcp-open",
        sessionId: "sess-mcp",
        history: "skip",
        config: {
          cwd: dir,
          env: {},
          // Only "team" is supplied to the session; parseMcpToolName must not classify
          // MCP-shaped names for any other server.
          mcpServers: { team: { type: "http", url: "http://127.0.0.1:9/mcp" } },
          settings: {},
          persist: true,
        },
      });
      await waitForEvent(events, (e) => e.type === "session.ready" && e.sessionId === "sess-mcp");

      await conn.send({
        type: "session.prompt",
        sessionId: "sess-mcp",
        prompt: {
          clientMessageId: "cmsg-mcp-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run the mcp tool" }] },
        },
      });

      // Permission request carries the structured MCP identity filled by the SDK.
      const permission = await waitForEvent(
        events,
        (e) => e.type === "session.permission" && e.sessionId === "sess-mcp",
      );
      assert.ok(permission.type === "session.permission");
      assert.deepEqual(permission.request.mcp, { server: "team", tool: "search" });
      assert.equal(permission.request.name, "mcp__team__search");
      const allowAction = permission.request.actions?.find((action) => action.behavior === "allow");
      assert.ok(allowAction);
      await conn.send({
        type: "session.permission",
        sessionId: "sess-mcp",
        permissionId: permission.request.id,
        response: { behavior: "allow", selectedActionId: allowAction.id },
      });

      const turnCompleted = await waitForEvent(
        events,
        (e) => e.type === "session.turn" && e.sessionId === "sess-mcp" && e.state === "completed",
      );
      assert.ok(turnCompleted.type === "session.turn");

      const toolItems = events.filter(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" && e.sessionId === "sess-mcp" && e.item.type === "tool_call",
      );
      const lastByCallId = new Map<string, Extract<ProviderEvent, { type: "timeline.item" }>>();
      for (const event of toolItems) {
        if (event.item.type === "tool_call") lastByCallId.set(event.item.callId, event);
      }
      const mcpItem = lastByCallId.get("tc-mcp");
      assert.ok(mcpItem && mcpItem.item.type === "tool_call");
      assert.deepEqual(mcpItem.item.mcp, { server: "team", tool: "search" });
      assert.equal(mcpItem.item.status, "completed");

      // A plain local tool and an MCP-shaped name for an unconfigured server stay unclassified.
      const plainItem = lastByCallId.get("tc-plain");
      assert.ok(plainItem && plainItem.item.type === "tool_call");
      assert.equal(Object.hasOwn(plainItem.item, "mcp"), false);
      const ghostItem = lastByCallId.get("tc-ghost");
      assert.ok(ghostItem && ghostItem.item.type === "tool_call");
      assert.equal(Object.hasOwn(ghostItem.item, "mcp"), false);

      await conn.close();
      conn = null;
    } finally {
      if (conn) await conn.close().catch(() => undefined);
      await proxy.close();
      // Windows: the spawned launcher/agent handles can linger briefly after close under load;
      // retry like the sibling real-process e2e suites instead of failing on EBUSY.
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);
