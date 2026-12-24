import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import type { ProviderInstallationContext, ProviderUpdateCheckContext } from "@getpaseo/plugin/server/provider";
import {
  DSH_NPM_PACKAGE_URL,
  checkDshUpdates,
  fetchDshDistTags,
  inspectDshInstallation,
} from "../server/dsh-installation.ts";
import { isPrereleaseDshVersion, resolveDshUpdateCandidate } from "../server/dsh-version.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { MANAGED_DSH_PROVIDER_ID } from "../server/models.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";

/**
 * Dispatch 44-Y / B1-2: dsh-managed declares the 0.22.0 `installation` surface
 * (inspect + checkForUpdates + two public URLs, deliberately NO update).
 * inspect must probe the SAME resolved launch a session would use; checkForUpdates
 * compares npm dist-tags (prerelease installs compare against the newer of next/latest)
 * and degrades to `unknown` instead of throwing.
 */

const signal = () => new AbortController().signal;

function ctx(launch?: ProviderInstallationContext["launch"]): ProviderInstallationContext {
  return { launch, signal: signal() };
}

function updateCtx(installedVersion?: string): ProviderUpdateCheckContext {
  return { installedVersion, signal: signal() };
}

const resolvedLaunch = { command: "dsh", args: ["--profile", "acp"], env: { PATH: "/usr/bin" }, resolved: true };

// --- inspect ---------------------------------------------------------------------------------

test("inspect probes the resolved launch with --version and reports the parsed version", async () => {
  const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const exec = async (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, env: options?.env });
    return { stdout: "0.3.0-rc.4\n", stderr: "" };
  };
  const result = await inspectDshInstallation(ctx({ ...resolvedLaunch, command: "/opt/dsh-node24/dsh" }), exec as never);
  assert.deepEqual(result, { status: "installed", version: "0.3.0-rc.4" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.command, "/opt/dsh-node24/dsh", "must use the daemon-resolved launch, not a hardcoded dsh");
  assert.deepEqual(calls[0]!.args, ["--version"]);
  assert.deepEqual(calls[0]!.env, { PATH: "/usr/bin" });
});

test("inspect reports not_installed without probing when the executable was not resolved", async () => {
  const exec = async () => {
    throw new Error("must not be called");
  };
  const result = await inspectDshInstallation(ctx({ ...resolvedLaunch, resolved: false }), exec as never);
  assert.deepEqual(result, { status: "not_installed" });
});

test("inspect reports not_installed when no launch is provided", async () => {
  const exec = async () => {
    throw new Error("must not be called");
  };
  const result = await inspectDshInstallation(ctx(undefined), exec as never);
  assert.deepEqual(result, { status: "not_installed" });
});

test("inspect reports not_installed on ENOENT (binary vanished after resolution)", async () => {
  const exec = async () => {
    throw Object.assign(new Error("spawn dsh ENOENT"), { code: "ENOENT" });
  };
  const result = await inspectDshInstallation(ctx(resolvedLaunch), exec as never);
  assert.deepEqual(result, { status: "not_installed" });
});

test("inspect reports installed without version when the probe fails for a non-ENOENT reason", async () => {
  const exec = async () => {
    throw new Error("version probe crashed");
  };
  const result = await inspectDshInstallation(ctx(resolvedLaunch), exec as never);
  assert.deepEqual(result, { status: "installed" });
});

test("inspect reports installed without version for an unparseable banner", async () => {
  const exec = async () => ({ stdout: "custom wrapper build 42", stderr: "" });
  const result = await inspectDshInstallation(ctx(resolvedLaunch), exec as never);
  assert.deepEqual(result, { status: "installed" });
});

// --- pure update decision --------------------------------------------------------------------

test("isPrereleaseDshVersion distinguishes prerelease from stable", () => {
  assert.equal(isPrereleaseDshVersion("0.3.0-rc.4"), true);
  assert.equal(isPrereleaseDshVersion("0.3.0"), false);
  assert.equal(isPrereleaseDshVersion("garbage"), false);
});

test("resolveDshUpdateCandidate: stable installs compare against latest only", () => {
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0", { latest: "0.4.0", next: "0.5.0-rc.1" }), { kind: "available", candidate: "0.4.0" });
  assert.deepEqual(resolveDshUpdateCandidate("0.4.0", { latest: "0.4.0", next: "0.5.0-rc.1" }), { kind: "current" });
  assert.deepEqual(resolveDshUpdateCandidate("0.5.0", { latest: "0.4.0" }), { kind: "current" });
});

test("resolveDshUpdateCandidate: prerelease installs compare against the newer of next and latest", () => {
  // latest stable outranks a same-core prerelease.
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0-rc.4", { latest: "0.3.0", next: "0.3.0-rc.5" }), { kind: "available", candidate: "0.3.0" });
  // next prerelease newer than an older stable latest.
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0-rc.4", { latest: "0.2.9", next: "0.3.0-rc.5" }), { kind: "available", candidate: "0.3.0-rc.5" });
  // installed prerelease already newer than both tags.
  assert.deepEqual(resolveDshUpdateCandidate("0.4.0-rc.1", { latest: "0.3.0", next: "0.3.9-rc.9" }), { kind: "current" });
  // equal to the chosen candidate.
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0-rc.4", { latest: "0.2.9", next: "0.3.0-rc.4" }), { kind: "current" });
});

test("resolveDshUpdateCandidate: unparseable installed or missing tags degrade to unknown", () => {
  assert.deepEqual(resolveDshUpdateCandidate("garbage", { latest: "0.4.0" }), { kind: "unknown" });
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0", {}), { kind: "unknown" });
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0", { latest: "not-a-version" }), { kind: "unknown" });
  assert.deepEqual(resolveDshUpdateCandidate("0.3.0-rc.4", { latest: 42, next: null }), { kind: "unknown" });
});

// --- checkForUpdates -------------------------------------------------------------------------

test("checkForUpdates returns available with the candidate version", async () => {
  const result = await checkDshUpdates(updateCtx("0.3.0"), async () => ({ latest: "0.4.0", next: "0.4.1-rc.1" }));
  assert.equal(result.status, "available");
  assert.deepEqual(result.status === "available" ? result.versions : undefined, ["0.4.0"]);
});

test("checkForUpdates returns current when installed matches latest", async () => {
  const result = await checkDshUpdates(updateCtx("0.4.0"), async () => ({ latest: "0.4.0" }));
  assert.equal(result.status, "current");
});

test("DSH-02: prerelease next update notification targets the advertised candidate, not @latest", async () => {
  // Installed rc.4, latest still rc.4, next rc.5: the old notification told the user to run
  // `@latest`, which reinstalled rc.4 forever. The command must come from the SAME decision
  // candidate/channel that produced `available`, and keep the allow-scripts + interrupt warning.
  const result = await checkDshUpdates(updateCtx("0.3.0-rc.4"), async () => ({
    latest: "0.3.0-rc.4",
    next: "0.3.0-rc.5",
  }));
  assert.equal(result.status, "available");
  if (result.status !== "available") return;
  assert.deepEqual(result.versions, ["0.3.0-rc.5"]);
  const message = result.message ?? "";
  assert.ok(
    message.includes("@deepseek-ai/dsh@0.3.0-rc.5") || message.includes("@deepseek-ai/dsh@next"),
    `update command must target the next candidate/channel: ${message}`,
  );
  assert.equal(
    message.includes("@deepseek-ai/dsh@latest"),
    false,
    `must never suggest @latest when it would install an older version: ${message}`,
  );
  assert.ok(message.includes("--allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs"));
  assert.match(message, /会打断运行中的 DSH 会话/);
  assert.match(message, /插件不代为执行|不代执行/);
});

test("DSH-02: stable latest update notification installs the available stable candidate (regression)", async () => {
  const result = await checkDshUpdates(updateCtx("0.3.0"), async () => ({
    latest: "0.4.0",
    next: "0.4.1-rc.1",
  }));
  assert.equal(result.status, "available");
  if (result.status !== "available") return;
  assert.deepEqual(result.versions, ["0.4.0"]);
  const message = result.message ?? "";
  assert.ok(
    message.includes("@deepseek-ai/dsh@0.4.0") || message.includes("@deepseek-ai/dsh@latest"),
    `stable latest update must stay installable: ${message}`,
  );
  assert.equal(message.includes("0.4.1-rc.1"), false, "stable installs must not be sent to next prerelease");
  assert.ok(message.includes("--allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs"));
  assert.match(message, /会打断运行中的 DSH 会话/);
});

test("checkForUpdates returns unknown without installedVersion", async () => {
  const result = await checkDshUpdates(updateCtx(undefined), async () => ({ latest: "0.4.0" }));
  assert.equal(result.status, "unknown");
});

test("checkForUpdates degrades to unknown on registry failure instead of throwing", async () => {
  const result = await checkDshUpdates(updateCtx("0.3.0"), async () => {
    throw new Error("ECONNREFUSED registry.npmjs.org:443");
  });
  assert.equal(result.status, "unknown");
  assert.ok(typeof result.message === "string" && result.message.length > 0);
  assert.ok(result.message!.length <= 260, "failure message must be length-capped");
});

test("checkForUpdates degrades to unknown when dist-tags are unusable", async () => {
  const result = await checkDshUpdates(updateCtx("0.3.0"), async () => ({}));
  assert.equal(result.status, "unknown");
});

// --- fetchDshDistTags (real HTTP against a local server, no proxy) ----------------------------

async function withServer(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void, fn: (url: string) => Promise<void>): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}/-/package/@deepseek-ai%2Fdsh/dist-tags`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("fetchDshDistTags parses a 200 dist-tags document", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ latest: "0.3.0", next: "0.3.1-rc.1" }));
    },
    async (url) => {
      const tags = await fetchDshDistTags(signal(), { url, env: {} });
      assert.deepEqual(tags, { latest: "0.3.0", next: "0.3.1-rc.1" });
    },
  );
});

test("fetchDshDistTags rejects on non-200 and on invalid JSON", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(503);
      res.end("unavailable");
    },
    async (url) => {
      await assert.rejects(() => fetchDshDistTags(signal(), { url, env: {} }));
    },
  );
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("<html>not json</html>");
    },
    async (url) => {
      await assert.rejects(() => fetchDshDistTags(signal(), { url, env: {} }));
    },
  );
});

test("fetchDshDistTags honours an already-aborted signal and a mid-flight abort", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => fetchDshDistTags(controller.signal, { url: "http://127.0.0.1:1/x", env: {} }));
  await withServer(
    (_req, res) => {
      // Never respond; the abort must cancel the request promptly.
      setTimeout(() => {
        res.writeHead(200);
        res.end("{}");
      }, 5_000).unref();
    },
    async (url) => {
      const mid = new AbortController();
      const pending = fetchDshDistTags(mid.signal, { url, env: {} });
      setTimeout(() => mid.abort(), 50).unref();
      await assert.rejects(() => pending);
    },
  );
});

test("fetchDshDistTags rejects within the overall timeout window against a silent server", async () => {
  // R17 R2-5: the whole-request timer (not just the socket idle timeout) must fire
  // when the server accepts the connection but never responds.
  const server: Server = createServer(() => {
    // Intentionally never respond.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    const startedAt = Date.now();
    await assert.rejects(
      () => fetchDshDistTags(signal(), { url: `http://127.0.0.1:${port}/dist-tags`, env: {}, timeoutMs: 200 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /超时/);
        assert.match(error.message, /200ms/);
        return true;
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2_000, `must reject near the injected 200ms window, not the 10s default (took ${elapsed}ms)`);
  } finally {
    // Close the listener AND any lingering sockets so no handle keeps the test process alive.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// --- registration surface --------------------------------------------------------------------

test("dsh-managed registration declares installation inspect/checkForUpdates/URLs and NO update", async () => {
  const proxy = new LocalUpstreamProxy();
  try {
    const provider = createManagedDshProvider({
      proxy,
      createBaseProvider: () => ({
        id: MANAGED_DSH_PROVIDER_ID,
        label: "DSH",
        connect: async () => ({
          version: 1,
          capabilities: [],
          send: async () => undefined,
          onEvent: () => () => undefined,
          close: async () => undefined,
        }),
      }),
    });
    const installation = provider.installation;
    assert.ok(installation, "installation must be declared");
    assert.equal(installation!.installUrl, DSH_NPM_PACKAGE_URL);
    assert.equal(installation!.updateUrl, DSH_NPM_PACKAGE_URL);
    assert.ok(/^https:\/\//.test(installation!.installUrl!));
    assert.equal(typeof installation!.inspect, "function");
    assert.equal(typeof installation!.checkForUpdates, "function");
    assert.equal(installation!.update, undefined, "update is deliberately not implemented (dispatch 44-Y)");
  } finally {
    await proxy.close();
  }
});
