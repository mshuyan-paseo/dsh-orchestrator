// v0.7.5 (#13415): REAL OS-level local IPC integration tests (IPC-CONTRACT section 3).
// No fake WebSocket: node:http + the `ws` WebSocketServer listen on a REAL Windows named
// pipe (win32) or a REAL Unix domain socket file (linux), and the plugin's actual
// LocalDaemonClient dials through @getpaseo/client 0.22.0 (A-DSH-1: createLeanHostClient,
// envelope-level parsing without the 11.5 MB AOT validator). The fake daemon answers hello
// with a minimal server_info status so the real SDK handshake completes.
//
// Scenarios:
//   A  — new-daemon owner IPC: no localCredential in hello even when the file exists;
//   B  — no ownerEndpoint + no local-credential: TCP loopback connects, never throws ENOENT;
//   C  — stale ownerEndpoint (nothing listens) + live loopback listen: automatic one-shot
//        fallback inside #openClient, and the fallback hello carries the file token;
//   C2 — daemon restart publishes a NEW random pipe: the next open re-reads paseo.pid and
//        dials the new endpoint (never reuses the dead pipe name);
//   D  — forward safety: remote IPs / remote UNC / traversal / non-local forms are rejected;
//   forward contract — exactly one guarded local-credential read, owner IPC never sends it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import {
  LocalDaemonClient,
  normalizeLocalIpcEndpoint,
  readLocalCredentialSafe,
  resolveLocalDaemonEndpoint,
} from "../server/local-daemon.ts";
import { waitFor } from "./helpers.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
// Backslash built from its char code so this source file contains no escape-sequence
// ambiguity (the pipe namespace prefix is two backslashes, dot, backslash, "pipe", backslash).
const BS = String.fromCharCode(92);
const PIPE_NAMESPACE = BS + BS + "." + BS + "pipe" + BS;

function pipePath(name: string): string {
  return PIPE_NAMESPACE + name;
}

function randomHex(): string {
  return randomBytes(8).toString("hex");
}

interface DaemonHandle {
  /** Every hello envelope received over the REAL socket, in arrival order. */
  hellos: Array<Record<string, unknown>>;
  connections: number;
  /** Pipe path / unix socket path / 127.0.0.1:port the daemon actually listens on. */
  address: string;
  close: () => Promise<void>;
}

async function startDaemon(
  t: { after: (fn: () => Promise<void> | void) => void },
  mode: "ipc" | "tcp",
): Promise<DaemonHandle> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  const handle: DaemonHandle = {
    hellos: [],
    connections: 0,
    address: "",
    close: async () => {
      for (const client of wss.clients) client.terminate();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  wss.on("connection", (socket: WebSocket) => {
    handle.connections += 1;
    socket.on("message", (data: unknown) => {
      const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type !== "hello") return;
      handle.hellos.push(msg);
      // The SDK only accepts daemon messages inside the {type:"session",message:...}
      // envelope; server_info inside a status message resolves connect().
      socket.send(JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "ipc-test-daemon",
            version: "0.21.4-test",
            protocolVersion: 1,
            features: {},
          },
        },
      }));
    });
  });

  let socketDir: string | null = null;
  if (mode === "tcp") {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    handle.address = `127.0.0.1:${addr.port}`;
  } else if (process.platform === "win32") {
    handle.address = pipePath(`paseo-test-${randomHex()}`);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(handle.address, () => resolve());
    });
  } else {
    socketDir = await mkdtemp(join(tmpdir(), "dsh-ipc-test-"));
    handle.address = join(socketDir, `owner-${randomHex()}.sock`);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(handle.address, () => resolve());
    });
  }
  t.after(async () => {
    await handle.close();
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
  });
  return handle;
}

async function makeHome(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "dsh-ipc-home-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

test("scenario A: owner IPC real handshake never sends localCredential (even when the file exists)", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);
  const daemon = await startDaemon(t, "ipc");
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: daemon.address }), "utf8");
  // The credential file EXISTS but the owner track must neither read nor send it.
  await writeFile(join(home, "local-credential"), "FAKE_OWNER_TOKEN_MARKER", "utf8");
  const client = new LocalDaemonClient({ home });
  t.after(async () => {
    await client.dispose();
  });

  await client.connect();
  assert.ok(daemon.hellos.length >= 1, "the real IPC daemon must receive a hello");
  assert.equal(daemon.connections, 1);
  const hello = daemon.hellos[0]!;
  assert.equal(hello.type, "hello");
  assert.match(String(hello.clientId), /^dsh-orchestrator-/);
  assert.equal(hello.auth, undefined, "owner IPC hello must NOT carry localCredential");
});

test("scenario B: no ownerEndpoint and no local-credential connects over loopback without ENOENT", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);
  const daemon = await startDaemon(t, "tcp");
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: daemon.address }), "utf8");
  // Deliberately NO local-credential file and NO config.json.
  const client = new LocalDaemonClient({ home });
  t.after(async () => {
    await client.dispose();
  });

  await client.connect();
  assert.ok(daemon.hellos.length >= 1);
  assert.equal(daemon.hellos[0]!.auth, undefined, "credential-less hello omits auth entirely");
});

test("scenario C: stale ownerEndpoint falls back once to the live loopback listen (with file token)", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);
  const tcp = await startDaemon(t, "tcp");
  const stale = process.platform === "win32"
    ? pipePath(`paseo-test-stale-${randomHex()}`)
    : join(tmpdir(), `paseo-test-stale-${randomHex()}.sock`);
  await writeFile(
    join(home, "paseo.pid"),
    JSON.stringify({ ownerEndpoint: stale, listen: tcp.address }),
    "utf8",
  );
  await writeFile(join(home, "local-credential"), "FAKE_FALLBACK_TOKEN_MARKER", "utf8");
  const client = new LocalDaemonClient({ home });
  t.after(async () => {
    await client.dispose();
  });

  await client.connect();
  assert.ok(tcp.hellos.length >= 1, "the loopback fallback daemon must receive the hello");
  assert.deepEqual(tcp.hellos[0]!.auth, {
    kind: "localCredential",
    token: "FAKE_FALLBACK_TOKEN_MARKER",
  }, "the TCP fallback track authenticates with the safely-read file token");
});

test("scenario C2: daemon restart with a NEW random pipe — the next open re-reads paseo.pid", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);
  const first = await startDaemon(t, "ipc");
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: first.address }), "utf8");
  const client = new LocalDaemonClient({ home });
  t.after(async () => {
    await client.dispose();
  });
  const firstConn = await client.connect();
  assert.ok(first.hellos.length >= 1);

  // Simulate the daemon restart: the old pipe dies and a NEW random pipe is published.
  await first.close();
  const second = await startDaemon(t, "ipc");
  assert.notEqual(second.address, first.address);
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: second.address }), "utf8");

  // Reconnect is disabled per client; the next connect() opens a fresh client that must
  // re-resolve paseo.pid and dial the NEW pipe (never the dead one).
  await waitFor(() => firstConn.getConnectionState().status !== "connected", 10_000);
  const reopened = await client.connect();
  assert.ok(second.hellos.length >= 1, "the new pipe must receive the hello");
  assert.equal(second.hellos[0]!.auth, undefined);
  assert.equal(reopened.getConnectionState().status, "connected");
});

test("scenario D: normalizeLocalIpcEndpoint accepts only local IPC forms and rejects remote/injected ones", { timeout: 30_000 }, () => {
  assert.deepEqual(normalizeLocalIpcEndpoint(pipePath("paseo-owner-abc123")), {
    kind: "pipe",
    socketPath: pipePath("paseo-owner-abc123"),
  });
  assert.deepEqual(normalizeLocalIpcEndpoint(`pipe://${pipePath("x")}`), {
    kind: "pipe",
    socketPath: pipePath("x"),
  });
  assert.deepEqual(normalizeLocalIpcEndpoint("/run/paseo/owner-abc.sock"), {
    kind: "unix",
    socketPath: "/run/paseo/owner-abc.sock",
  });
  assert.deepEqual(normalizeLocalIpcEndpoint("unix:///tmp/owner.sock"), {
    kind: "unix",
    socketPath: "/tmp/owner.sock",
  });
  assert.deepEqual(normalizeLocalIpcEndpoint(`${BS}${BS}.${BS}PIPE${BS}name`), {
    kind: "pipe",
    socketPath: pipePath("name"),
  });

  const rejected = [
    `${BS}${BS}other-host${BS}pipe${BS}x`,
    `pipe://${BS}${BS}other-host${BS}pipe${BS}x`,
    `${BS}${BS}.host${BS}pipe${BS}x`,
    pipePath(""),
    pipePath("."),
    pipePath(".."),
    pipePath(`a${BS}b`),
    pipePath("a/b"),
    pipePath(`..${BS}evil`),
    "/tmp/../etc/passwd",
    "/../owner.sock",
    "/",
    "unix://relative/owner.sock",
    "unix://~/.paseo/owner.sock",
    "~/.paseo/owner.sock",
    "relative/owner.sock",
    `C:${BS}paseo${BS}owner.sock`,
    "127.0.0.1:6767",
    "ws://127.0.0.1:6767/ws",
    "https://daemon.example.com",
    "",
    "   ",
    pipePath(`x${String.fromCharCode(0)}y`),
    `/tmp/owner${String.fromCharCode(10)}.sock`,
    42,
    null,
    undefined,
    { ownerEndpoint: pipePath("x") },
  ];
  for (const value of rejected) {
    assert.equal(normalizeLocalIpcEndpoint(value), null, `must reject: ${JSON.stringify(value)}`);
  }
});

test("scenario D: resolveLocalDaemonEndpoint keeps the loopback-only boundary and legacy semantics", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);

  // A remote UNC ownerEndpoint is rejected and the validated loopback fallback is used.
  await writeFile(
    join(home, "paseo.pid"),
    JSON.stringify({
      ownerEndpoint: `${BS}${BS}other-host${BS}pipe${BS}evil`,
      listen: "127.0.0.1:6767",
    }),
    "utf8",
  );
  const resolved = await resolveLocalDaemonEndpoint(home);
  assert.equal(resolved.isOwnerIpc, false);
  assert.equal(resolved.endpoint, "127.0.0.1:6767");

  // Remote-only config without a pid file: fail closed with the legacy message.
  await rm(join(home, "paseo.pid"));
  await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: "192.0.2.10:6767" } }), "utf8");
  await assert.rejects(() => resolveLocalDaemonEndpoint(home), /Only loopback/);

  // Wildcard mapping is preserved on the fallback track.
  await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: "0.0.0.0:7878" } }), "utf8");
  const mapped = await resolveLocalDaemonEndpoint(home);
  assert.equal(mapped.endpoint, "127.0.0.1:7878");

  // pid.listen wins over config.json.
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: "localhost:7777" }), "utf8");
  const pidWins = await resolveLocalDaemonEndpoint(home);
  assert.equal(pidWins.endpoint, "localhost:7777");

  // Missing pid AND config: the documented 127.0.0.1:6767 default.
  await rm(join(home, "paseo.pid"));
  await rm(join(home, "config.json"));
  const fallback = await resolveLocalDaemonEndpoint(home);
  assert.equal(fallback.endpoint, "127.0.0.1:6767");
  assert.equal(fallback.isOwnerIpc, false);

  // A valid ownerEndpoint exposes the loopback fallback for the stale-endpoint downgrade.
  await writeFile(
    join(home, "paseo.pid"),
    JSON.stringify({ ownerEndpoint: pipePath("owner-1"), listen: "127.0.0.1:6767" }),
    "utf8",
  );
  const owner = await resolveLocalDaemonEndpoint(home);
  assert.equal(owner.isOwnerIpc, true);
  assert.equal(owner.endpoint, pipePath("owner-1"));
  assert.equal(owner.fallbackListen, "127.0.0.1:6767");
});

test("scenario D2 (B-P2-4): corrupt config.json never blocks a valid owner IPC or the loopback fallback", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);

  // Malformed JSON + valid ownerEndpoint: owner IPC still resolves (previously the parse threw).
  await writeFile(join(home, "config.json"), "{ this is not valid JSON", "utf8");
  await writeFile(
    join(home, "paseo.pid"),
    JSON.stringify({ ownerEndpoint: pipePath("owner-corrupt"), listen: "127.0.0.1:6767" }),
    "utf8",
  );
  const owner = await resolveLocalDaemonEndpoint(home);
  assert.equal(owner.isOwnerIpc, true);
  assert.equal(owner.endpoint, pipePath("owner-corrupt"));
  assert.equal(owner.fallbackListen, "127.0.0.1:6767");

  // Malformed JSON + pid.listen: the pid fallback track still works.
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: "localhost:7777" }), "utf8");
  const pidWins = await resolveLocalDaemonEndpoint(home);
  assert.equal(pidWins.isOwnerIpc, false);
  assert.equal(pidWins.endpoint, "localhost:7777");

  // Malformed JSON + no pid: the documented default loopback fallback.
  await rm(join(home, "paseo.pid"));
  const fallback = await resolveLocalDaemonEndpoint(home);
  assert.equal(fallback.isOwnerIpc, false);
  assert.equal(fallback.endpoint, "127.0.0.1:6767");

  // Non-object JSON shapes are equally fail-safe (aligned with antigravity readJsonFileSafe).
  await writeFile(join(home, "config.json"), "[]", "utf8");
  assert.equal((await resolveLocalDaemonEndpoint(home)).endpoint, "127.0.0.1:6767");
  await writeFile(join(home, "config.json"), "null", "utf8");
  assert.equal((await resolveLocalDaemonEndpoint(home)).endpoint, "127.0.0.1:6767");

  // Security boundary intact: a VALID config with a remote listen still fails closed.
  await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: "192.0.2.10:6767" } }), "utf8");
  await assert.rejects(() => resolveLocalDaemonEndpoint(home), /Only loopback/);
});

test("readLocalCredentialSafe tolerates ENOENT, empty and whitespace-only files", { timeout: 30_000 }, async (t) => {
  const home = await makeHome(t);
  assert.equal(await readLocalCredentialSafe(home), undefined);
  await writeFile(join(home, "local-credential"), "", "utf8");
  assert.equal(await readLocalCredentialSafe(home), undefined);
  await writeFile(join(home, "local-credential"), "   \n", "utf8");
  assert.equal(await readLocalCredentialSafe(home), undefined);
  await writeFile(join(home, "local-credential"), "  token-value  \n", "utf8");
  assert.equal(await readLocalCredentialSafe(home), "token-value");
});

test("forward contract: local-credential has exactly one guarded read and owner IPC never sends it", { timeout: 30_000 }, async () => {
  const source = await readFile(join(repoRoot, "server", "local-daemon.ts"), "utf8");
  // Strip block comments and full-line comments so string literals like "pipe://" survive.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/[^\n]*/gm, "");
  const reads = code.match(/"local-credential"/g) ?? [];
  assert.equal(reads.length, 1, "exactly one local-credential read site may exist");
  const fnStart = code.indexOf("export async function readLocalCredentialSafe");
  assert.ok(fnStart >= 0, "the single read must live in readLocalCredentialSafe");
  const fnBody = code.slice(fnStart, code.indexOf("\n}", fnStart));
  assert.match(fnBody, /try \{/, "the read must be wrapped in try/catch");
  assert.match(fnBody, /catch \{/, "the read must be wrapped in try/catch");
  assert.match(fnBody, /return undefined;/, "failure/ENOENT must resolve undefined, never throw");
  // Owner IPC never attaches a localCredential reader at all.
  assert.match(code, /endpoint\.isOwnerIpc\s*\?\s*undefined/, "owner IPC must skip the credential boundary");
  // The upstream-removed HostTransportOptions.localCredential entry must never be used.
  assert.equal(/HostTransportOptions/.test(code), false);
  // Every open re-resolves the endpoint (Windows random pipe restart contract).
  assert.match(code, /resolveLocalDaemonEndpoint\(this\.home\)/, "#openClient must re-read paseo.pid");
  // IPC dialing must use the createConnection shape proven stable on Windows named pipes,
  // and failures must unwrap the ErrorEvent so the errno survives for the fallback decision.
  assert.match(code, /createConnection: \(\) => netConnect\(socketPath\)/, "IPC must dial via net.connect createConnection");
  assert.match(code, /\.error \?\? event/, "transport failures must unwrap ErrorEvent to reach .code");
});
