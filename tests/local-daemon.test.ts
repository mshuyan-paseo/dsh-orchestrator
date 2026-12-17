import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { createLeanHostClient } from "@getpaseo/client/node/lean";
import {
  defaultLocalDaemonClientFactory,
  expandPaseoHomePrefix,
  LocalDaemonClient,
  type LocalDaemonClientOptions,
} from "../server/local-daemon.ts";
import { waitFor } from "./helpers.ts";

test("PASEO_HOME with a leading ~ expands to homedir (v0.7.2)", () => {
  assert.equal(expandPaseoHomePrefix("~"), homedir());
  assert.equal(expandPaseoHomePrefix("~/custom-paseo"), join(homedir(), "custom-paseo"));
  assert.equal(expandPaseoHomePrefix("~\\custom-paseo"), join(homedir(), "custom-paseo"));
  assert.equal(expandPaseoHomePrefix("/abs/path"), "/abs/path");
  assert.equal(expandPaseoHomePrefix("C:\\paseo-home"), "C:\\paseo-home");
  assert.equal(expandPaseoHomePrefix("~user/relative"), "~user/relative");

  const prev = process.env.PASEO_HOME;
  try {
    process.env.PASEO_HOME = "~/dsh-orch-test-home";
    assert.equal(new LocalDaemonClient().home, join(homedir(), "dsh-orch-test-home"));
    process.env.PASEO_HOME = "~\\dsh-orch-test-home";
    assert.equal(new LocalDaemonClient().home, join(homedir(), "dsh-orch-test-home"));
    process.env.PASEO_HOME = "~";
    assert.equal(new LocalDaemonClient().home, homedir());
    // Explicit home injection keeps priority over the environment variable.
    assert.equal(new LocalDaemonClient({ home: "/explicit" }).home, "/explicit");
  } finally {
    if (prev === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prev;
  }
});

test("LocalDaemonClient enforces switchAgentModelInPlace timeout and rejects calls after dispose", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-timeout-"));
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // Intentionally never respond so daemon handshake hangs until timeoutMs triggers.
  });

  const prevPaseoHome = process.env.PASEO_HOME;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");

    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ daemon: { listen: `127.0.0.1:${address.port}` } }),
      "utf8",
    );
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    process.env.PASEO_HOME = dir;
    const client = new LocalDaemonClient();

    await assert.rejects(
      () => client.switchAgentModelInPlace("agent-1", '["supplier-a","deepseek-v4.1-flash-1017"]', "high", { timeoutMs: 80 }),
      /timed out after 80ms/,
    );

    await client.dispose();
    await assert.rejects(() => client.connect(), /disposed/);
  } finally {
    if (prevPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = prevPaseoHome;
    }
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalDaemonClient isolates concurrent switches so one timeout does not tear down another job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-concurrent-"));
  try {
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767" } }), "utf8");
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    const clientIds: string[] = [];
    const closedIds = new Set<string>();
    const completedOps: string[] = [];

    const client = new LocalDaemonClient({
      home: dir,
      createClient: ((_listen: string, opts: { clientId?: string }) => {
        const clientId = opts.clientId ?? "";
        clientIds.push(clientId);
        let resolveHang: (() => void) | undefined;
        return {
          getConnectionState: () => ({ status: "connected" }),
          connect: async () => undefined,
          setAgentModel: async (agentId: string, modelId: string) => {
            if (agentId === "agent-hang") {
              // Explicitly bind the hang to this agent and this client only.
              await new Promise<void>((resolve) => {
                resolveHang = resolve;
              });
              if (closedIds.has(clientId)) throw new Error("Daemon client closed");
              return;
            }
            if (closedIds.has(clientId)) throw new Error("Daemon client closed");
            await new Promise((resolve) => setTimeout(resolve, 40));
            completedOps.push(`model:${agentId}:${modelId}`);
          },
          setAgentThinkingOption: async (agentId: string, thinking: string) => {
            if (closedIds.has(clientId)) throw new Error("Daemon client closed");
            completedOps.push(`thinking:${agentId}:${thinking}`);
          },
          close: async () => {
            closedIds.add(clientId);
            resolveHang?.();
          },
        };
      }) as unknown as NonNullable<import("../server/local-daemon.ts").LocalDaemonClientOptions["createClient"]>,
    });

    const slowHanging = client.switchAgentModelInPlace("agent-hang", "m1", "high", { timeoutMs: 2_000 });
    const healthyConcurrent = client.switchAgentModelInPlace("agent-ok", "m2", "high", { timeoutMs: 3_000 });

    const [r1, r2] = await Promise.allSettled([slowHanging, healthyConcurrent]);
    assert.equal(r1.status, "rejected");
    assert.match(String(r1.reason), /timed out after 2000ms/);
    assert.equal(r2.status, "fulfilled");
    assert.equal(closedIds.size, 2); // Both clients closed cleanly, including the timed-out one.
    assert.deepEqual(completedOps, ["model:agent-ok:m2", "thinking:agent-ok:high"]);
    assert.equal(clientIds.length, 2);
    assert.notEqual(clientIds[0], clientIds[1]);

    await client.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalDaemonClient skips setAgentModel and setAgentThinkingOption if timeout fires before connect resolves", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-preabort-"));
  try {
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767" } }), "utf8");
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((r) => {
      releaseConnect = r;
    });
    let setModelCalls = 0;
    let setThinkingCalls = 0;
    let closeCalls = 0;

    const client = new LocalDaemonClient({
      home: dir,
      createClient: (() => ({
        getConnectionState: () => ({ status: "disconnected" }),
        connect: async () => {
          await connectGate;
        },
        setAgentModel: async () => {
          setModelCalls += 1;
        },
        setAgentThinkingOption: async () => {
          setThinkingCalls += 1;
        },
        close: async () => {
          closeCalls += 1;
        },
      })) as unknown as NonNullable<import("../server/local-daemon.ts").LocalDaemonClientOptions["createClient"]>,
    });

    await assert.rejects(
      () => client.switchAgentModelInPlace("agent-1", "m1", "high", { timeoutMs: 25 }),
      /timed out after 25ms/,
    );

    releaseConnect();
    await waitFor(() => closeCalls >= 1);

    assert.equal(setModelCalls, 0);
    assert.equal(setThinkingCalls, 0);
    assert.ok(closeCalls >= 1);

    await client.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalDaemonClient dispose() immediately rejects in-flight switchAgentModelInPlace without dangling 8s timer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-dispose-fast-"));
  try {
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767" } }), "utf8");
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    let connectStartedResolve!: () => void;
    const connectStarted = new Promise<void>((r) => {
      connectStartedResolve = r;
    });

    const client = new LocalDaemonClient({
      home: dir,
      createClient: (() => ({
        getConnectionState: () => ({ status: "connecting" }),
        connect: async () => {
          connectStartedResolve();
          await new Promise(() => undefined);
        },
        close: async () => undefined,
      })) as unknown as NonNullable<import("../server/local-daemon.ts").LocalDaemonClientOptions["createClient"]>,
    });

    const startedAt = Date.now();
    const pending = client.switchAgentModelInPlace("agent-1", "m1", "high", { timeoutMs: 8_000 });
    await connectStarted;
    await client.dispose();

    await assert.rejects(() => pending, /disposed/);
    assert.ok(Date.now() - startedAt < 500, `Expected immediate reject, took ${Date.now() - startedAt}ms`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalDaemonClient maps wildcard 0.0.0.0/[::] to loopback, defaults missing config.json, and uses atomic applyAgentConfig when supported", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-listen-atomic-"));
  try {
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    const observedListens: string[] = [];
    const applyCalls: Array<{ agentId: string; config: unknown }> = [];
    const legacyCalls: string[] = [];
    let allowApplyFeature: boolean | null = true;

    const createMockClient = (listen: string) => {
      observedListens.push(listen);
      return {
        getConnectionState: () => ({ status: "connected" }),
        getLastServerInfoMessage: () =>
          allowApplyFeature === null ? null : { features: { agentConfigApply: allowApplyFeature } },
        connect: async () => undefined,
        applyAgentConfig: async (agentId: string, config: unknown) => {
          applyCalls.push({ agentId, config });
          return null;
        },
        setAgentModel: async (agentId: string, modelId: string) => {
          legacyCalls.push(`model:${agentId}:${modelId}`);
        },
        setAgentThinkingOption: async (agentId: string, thinkingOptionId: string) => {
          legacyCalls.push(`thinking:${agentId}:${thinkingOptionId}`);
          return null;
        },
        close: async () => undefined,
      };
    };

    const client = new LocalDaemonClient({
      home: dir,
      createClient: createMockClient as unknown as NonNullable<
        import("../server/local-daemon.ts").LocalDaemonClientOptions["createClient"]
      >,
    });

    // Missing config.json (ENOENT) -> falls back to 127.0.0.1:6767 and invokes atomic applyAgentConfig.
    await client.switchAgentModelInPlace("agent-1", "model-a", "high");
    assert.equal(observedListens[0], "127.0.0.1:6767");
    assert.deepEqual(applyCalls, [{ agentId: "agent-1", config: { modelId: "model-a", thinkingOptionId: "high" } }]);
    assert.deepEqual(legacyCalls, []);

    // 0.0.0.0:7878 -> normalized to 127.0.0.1:7878; when agentConfigApply is false, falls back to two-step calls.
    allowApplyFeature = false;
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "0.0.0.0:7878" } }), "utf8");
    await client.switchAgentModelInPlace("agent-2", "model-b", "max");
    assert.equal(observedListens[1], "127.0.0.1:7878");
    assert.deepEqual(legacyCalls, ["model:agent-2:model-b", "thinking:agent-2:max"]);

    // [::]:7979 -> normalized to [::1]:7979.
    allowApplyFeature = null;
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "[::]:7979" } }), "utf8");
    await client.switchAgentModelInPlace("agent-3", "model-c", "low");
    assert.equal(observedListens[2], "[::1]:7979");
    assert.equal(applyCalls.length, 2);

    // Non-loopback host must remain strictly rejected.
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "192.168.1.10:6767" } }), "utf8");
    await assert.rejects(() => client.switchAgentModelInPlace("agent-4", "model-d", "high"), /Only loopback/);

    await client.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalDaemonClient.withPaseoApi manages short-lived PaseoApi lifecycle and aborts cleanly on dispose()", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-with-api-"));
  try {
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767" } }), "utf8");
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    const events: string[] = [];
    let observedSignal: AbortSignal | undefined;
    let releaseSlowFn!: () => void;

    const client = new LocalDaemonClient({
      home: dir,
      createClient: (() => ({
        getConnectionState: () => ({ status: "connected" }),
        connect: async () => {
          events.push("connect");
        },
        close: async () => {
          events.push("client.close");
        },
      })) as unknown as NonNullable<import("../server/local-daemon.ts").LocalDaemonClientOptions["createClient"]>,
      createApi: ((_daemonClient: unknown, scopeOptions?: { signal?: AbortSignal }) => {
        observedSignal = scopeOptions?.signal;
        return {
          dispose: async () => {
            events.push("api.dispose");
          },
          agents: {
            list: async () => ({ entries: [] }),
          },
        };
      }) as unknown as NonNullable<import("../server/local-daemon.ts").LocalDaemonClientOptions["createApi"]>,
    });

    const res = await client.withPaseoApi(async (paseo) => {
      assert.equal(observedSignal?.aborted, false);
      const listed = await paseo.agents.list();
      return listed.entries.length;
    });
    assert.equal(res, 0);
    assert.deepEqual(events, ["connect", "api.dispose", "client.close"]);

    // When dispose() is called while fn(paseo) is suspended, signal aborts and withPaseoApi rejects immediately.
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    const slowPromise = client.withPaseoApi(
      async () => {
        enteredResolve();
        await new Promise<void>((resolve) => {
          releaseSlowFn = resolve;
        });
      },
      { timeoutMs: 8_000 },
    );
    await entered;
    const disposedAt = Date.now();
    await client.dispose();
    await assert.rejects(() => slowPromise, /disposed/);
    releaseSlowFn?.();
    assert.equal(observedSignal?.aborted, true);
    assert.ok(Date.now() - disposedAt < 500);
    assert.ok(events.includes("api.dispose"));
    assert.ok(events.includes("client.close"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A-DSH-1: default client factory is the official createLeanHostClient and completes a real loopback handshake", { timeout: 30_000 }, async () => {
  // Factory identity + injectable type contract (the option type must BE the lean factory type).
  assert.equal(defaultLocalDaemonClientFactory, createLeanHostClient);
  const injected: NonNullable<LocalDaemonClientOptions["createClient"]> = createLeanHostClient;
  assert.equal(typeof injected, "function");

  // Real envelope-level handshake through the DEFAULT factory (no injection): the lean client
  // must parse the server_info status envelope and resolve connect() without the AOT validator.
  const dir = await mkdtemp(join(tmpdir(), "dsh-daemon-lean-"));
  const httpServer = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer });
  const hellos: Array<Record<string, unknown>> = [];
  wss.on("connection", (socket) => {
    socket.on("message", (data: unknown) => {
      const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type !== "hello") return;
      hellos.push(msg);
      socket.send(JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "lean-test-daemon",
            version: "0.21.5-test",
            protocolVersion: 1,
            features: {},
          },
        },
      }));
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = httpServer.address();
    assert.ok(address && typeof address === "object");
    await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: `127.0.0.1:${address.port}` } }), "utf8");
    await writeFile(join(dir, "local-credential"), "test-cred", "utf8");

    const client = new LocalDaemonClient({ home: dir });
    try {
      const conn = await client.connect();
      assert.equal(conn.getConnectionState().status, "connected");
      assert.ok(hellos.length >= 1, "the lean default factory must complete the real hello handshake");
      assert.match(String(hellos[0]!.clientId), /^dsh-orchestrator-/);
      assert.deepEqual(hellos[0]!.auth, { kind: "localCredential", token: "test-cred" });
    } finally {
      await client.dispose();
    }
  } finally {
    for (const socket of wss.clients) socket.terminate();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
