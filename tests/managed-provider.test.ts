import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import type { ProviderConnectRequest, ProviderConnection, ProviderEvent, ProviderInput, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { ensureLauncherFile, quoteWindowsCmdArg } from "../server/dsh-launcher.ts";
import { createManagedDshProvider, DEFAULT_DEFERRED_CAPABILITIES, DSH_LAUNCHER_SOURCE } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy, type UpstreamRouteConfig } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";
import { patchRouteProfile } from "./helpers.ts";

const execFileAsync = promisify(execFile);

test("createManagedDshProvider strips auto_accept, auto-approves permissions, injects HTTP error codes, and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-provider-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    const acpDir = join(dshHome, "profiles", "acp");
    const patchDir = join(dir, "patches");
    await mkdir(acpDir, { recursive: true });
    await writeFile(
      join(acpDir, "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n      supplier-b:\n        baseURL: https://up2.invalid/v1\n`,
      "utf8",
    );

    const sentToInner: ProviderInput[] = [];
    const innerListeners = new Set<(e: ProviderEvent) => void>();
    const emitInner = (event: ProviderEvent) => {
      for (const l of innerListeners) l(event);
    };

    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DeepSeek Harness (Managed)",
        connect: async (req: ProviderConnectRequest): Promise<ProviderConnection> => {
          assert.equal(req.launch?.command, process.execPath);
          assert.ok(req.launch?.args[0]?.endsWith("dsh-launcher.mjs"));
          return {
            version: 1,
            capabilities: ["prompt.message", "session.configure", "permission"],
            send: async (input: ProviderInput) => {
              sentToInner.push(input);
            },
            onEvent: (listener) => {
              innerListeners.add(listener);
              return () => innerListeners.delete(listener);
            },
            close: async () => undefined,
          };
        },
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });

    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // 1. session.open strips auto_accept from settings and providerOptions and injects DSH_ORCH_PATCH_FILE
    await conn.send({
      type: "session.open",
      requestId: "req-open",
      sessionId: "sess-1",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["supplier-a","deepseek-v4.1-flash-1017"]',
        settings: { auto_accept: true },
        providerOptions: { auto_accept: true, otherFlag: "keep" },
        persist: true,
      },
    });
    const forwardedOpen = sentToInner[0]!;
    assert.equal(forwardedOpen.type, "session.open");
    if (forwardedOpen.type !== "session.open") return;
    assert.equal(Object.hasOwn(forwardedOpen.config.settings, "auto_accept"), false);
    assert.equal(Object.hasOwn(forwardedOpen.config.providerOptions ?? {}, "auto_accept"), false);
    assert.equal(forwardedOpen.config.providerOptions?.otherFlag, "keep");
    assert.ok(forwardedOpen.config.env.DSH_ORCH_PATCH_FILE?.endsWith(".yml"));

    // 修正 1（CHECKPOINT1-REVIEW，DISPATCH §1F）：真实 SDK 仅在 session.ready 前一刻才登记会话
    // （@getpaseo/plugin@0.20.2 acp-internal/connection.js:141,208,391-396），ready 之前的
    // configure/permission 会被同步拒绝 Unknown session。补发 opened+ready 以符合 SDK 契约。
    emitInner({
      type: "session.opened",
      requestId: "req-open",
      sessionId: "sess-1",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    emitInner({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });

    // 2. session.config adds auto_accept control with active value
    emitInner({
      type: "session.config",
      sessionId: "sess-1",
      config: {
        model: '["supplier-a","deepseek-v4.1-flash-1017"]',
        models: [],
        modes: [],
        thinkingOptions: [],
        controls: [],
        providerOptions: {},
      },
    });
    const cfgEvent = received.find((e) => e.type === "session.config");
    assert.ok(cfgEvent && cfgEvent.type === "session.config");
    assert.equal(cfgEvent.config.providerOptions?.auto_accept, true);
    assert.ok(cfgEvent.config.controls?.some((c) => c.key === "auto_accept"));

    // 3. session.permission is auto-approved with allow-once when autoAccept === true and hidden from listeners
    const beforePermCount = received.length;
    emitInner({
      type: "session.permission",
      sessionId: "sess-1",
      request: {
        id: "perm-1",
        name: "shell",
        kind: "tool",
        actions: [
          { id: "allow-once", label: "Allow once", behavior: "allow" },
          { id: "reject", label: "Reject", behavior: "deny" },
        ],
      },
    });
    await waitFor(() => sentToInner.some((i) => i.type === "session.permission"));
    assert.equal(received.length, beforePermCount);
    const permReply = sentToInner.find((i) => i.type === "session.permission");
    assert.ok(permReply && permReply.type === "session.permission");
    assert.equal(permReply.response.behavior, "allow");
    assert.equal(permReply.response.selectedActionId, "allow-once");

    // 4. session.configure({ providerOptions: { auto_accept: false } }) resolves locally without touching inner ACP
    const sentCountBeforeCfg = sentToInner.length;
    await conn.send({
      type: "session.configure",
      requestId: "req-cfg-aa",
      sessionId: "sess-1",
      changes: { providerOptions: { auto_accept: false } },
    });
    assert.equal(sentToInner.length, sentCountBeforeCfg);
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "req-cfg-aa"));

    // Subsequent permission now forwards to Paseo UI
    emitInner({
      type: "session.permission",
      sessionId: "sess-1",
      request: {
        id: "perm-2",
        name: "shell",
        kind: "tool",
        actions: [{ id: "allow-once", label: "Allow", behavior: "allow" }],
      },
    });
    assert.ok(received.some((e) => e.type === "session.permission" && e.request.id === "perm-2"));

    // 5. Turn failure enriches ProviderError with canonical code and records turn telemetry via proxy
    // Seed failure via actual proxy request to registered route
    const patchUrl = `http://127.0.0.1:${proxy.port}`;
    assert.ok(patchUrl);
    // Simulate a structured failure captured on sess-1 / supplier-b after switching model in place
    await conn.send({
      type: "session.configure",
      requestId: "req-model",
      sessionId: "sess-1",
      changes: { model: '["supplier-b","deepseek-v4.1-flash-1017"]' },
    });
    emitInner({ type: "request.completed", requestId: "req-model" });
    // Trigger an unknown route/error? Better: directly verify proxy turn enrichment via record -> emitInner using a real failed response
    const { baseUrl } = await proxy.ensureStarted();
    const failingUpstream = await import("node:http").then(async ({ createServer }) => {
      const srv = createServer((req, res) => {
        req.resume();
        res.writeHead(429, { "content-type": "application/json", "retry-after": "240" });
        res.end(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "Burst capped" } }));
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      return srv;
    });
    try {
      const upPort = (failingUpstream.address() as { port: number }).port;
      proxy.registerSessionRoutes("manual-tok", "sess-1", new Map([["supplier-b", `http://127.0.0.1:${upPort}`]]));
      await fetch(`${baseUrl}/s/manual-tok/supplier-b/v1/chat/completions`, { method: "POST", body: "{}" });
    } finally {
      await new Promise<void>((r) => failingUpstream.close(() => r()));
    }

    emitInner({
      type: "session.turn",
      sessionId: "sess-1",
      turnId: "acp:msg-1",
      state: "failed",
      error: { message: "turn failed: generic -32603" },
    });

    const failedTurn = received.find((e) => e.type === "session.turn" && e.state === "failed");
    assert.ok(failedTurn && failedTurn.type === "session.turn");
    assert.equal(failedTurn.error?.code, "dsh_rate_limit_burst");
    assert.match(failedTurn.error?.message ?? "", /^\[HTTP 429 Throttling\.RateQuota retryAfter=240s\]/);

    // 5b. Disguised session.turn(completed) with unrecovered HTTP 402 is converted to session.turn(failed);
    // whereas genuine HTTP 200 retry recovery clears the failure and stays completed.
    let srv402Mode: "402" | "200" = "402";
    const srv402 = await import("node:http").then(async ({ createServer }) => {
      const srv = createServer((req, res) => {
        req.resume();
        if (srv402Mode === "200") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
          return;
        }
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "AllocationQuota", message: "Quota exhausted" } }));
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      return srv;
    });
    try {
      const upPort = (srv402.address() as { port: number }).port;
      proxy.registerSessionRoutes("manual-tok", "sess-1", new Map([["supplier-b", `http://127.0.0.1:${upPort}`]]));
      emitInner({ type: "session.turn", sessionId: "sess-1", turnId: "acp:msg-2", state: "started" });
      await (await fetch(`${baseUrl}/s/manual-tok/supplier-b/v1/chat/completions`, { method: "POST", body: "{}" })).text();
      emitInner({
        type: "timeline.item",
        sessionId: "sess-1",
        item: { type: "assistant_message", id: "m-err", text: "[System Error] Quota out" },
      });
      emitInner({ type: "session.turn", sessionId: "sess-1", turnId: "acp:msg-2", state: "completed" });

      const convertedFail = received.find(
        (e) => e.type === "session.turn" && e.turnId === "acp:msg-2" && e.state !== "started",
      );
      assert.ok(convertedFail && convertedFail.type === "session.turn");
      assert.equal(convertedFail.state, "failed");
      assert.equal(convertedFail.error?.code, "dsh_quota_exhausted");
      assert.match(convertedFail.error?.message ?? "", /^\[HTTP 402 AllocationQuota\] \[System Error\] Quota out$/);

      // Now simulate internal retry recovery: initial 402 followed by clean HTTP 200 before assistant reply
      emitInner({ type: "session.turn", sessionId: "sess-1", turnId: "acp:msg-3", state: "started" });
      srv402Mode = "402";
      await (await fetch(`${baseUrl}/s/manual-tok/supplier-b/v1/chat/completions`, { method: "POST", body: "{}" })).text();
      srv402Mode = "200";
      await (await fetch(`${baseUrl}/s/manual-tok/supplier-b/v1/chat/completions`, { method: "POST", body: "{}" })).text();
      emitInner({
        type: "timeline.item",
        sessionId: "sess-1",
        item: { type: "assistant_message", id: "m-ok", text: "Recovered and done." },
      });
      emitInner({ type: "session.turn", sessionId: "sess-1", turnId: "acp:msg-3", state: "completed" });
      const recoveredTurn = received.find(
        (e) => e.type === "session.turn" && e.turnId === "acp:msg-3" && e.state !== "started",
      );
      assert.ok(recoveredTurn && recoveredTurn.type === "session.turn");
      assert.equal(recoveredTurn.state, "completed");
    } finally {
      await new Promise<void>((r) => srv402.close(() => r()));
    }

    // 6. session.close waits for session.closed before deleting patch file
    const patchFilePath = forwardedOpen.config.env.DSH_ORCH_PATCH_FILE!;
    await conn.send({ type: "session.close", requestId: "req-close", sessionId: "sess-1" });
    assert.ok(await readFile(patchFilePath, "utf8"));
    emitInner({ type: "session.closed", sessionId: "sess-1" });
    await waitForFileRemoved(patchFilePath);
    await assert.rejects(() => readFile(patchFilePath, "utf8"));
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("DSH_LAUNCHER_SOURCE passes node --check, strips Electron env, and quotes Windows spaces/(x86)/&/Chinese paths without ^ corruption", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-sync-"));
  try {
    const launcherPath = join(dir, "dsh-launcher.mjs");
    const targetScript = join(dir, "echo-env.mjs");
    await writeFile(launcherPath, DSH_LAUNCHER_SOURCE, "utf8");
    await writeFile(
      targetScript,
      `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), electron: process.env.ELECTRON_RUN_AS_NODE ?? null, stripFlag: process.env.DSH_ORCH_STRIP_ELECTRON_ENV ?? null, patchEnv: process.env.DSH_ORCH_PATCH_FILE ?? null }));\n`,
      "utf8",
    );

    await execFileAsync(process.execPath, ["--check", launcherPath]);

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [launcherPath, process.execPath, targetScript, "--profile", "acp"],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          DSH_ORCH_STRIP_ELECTRON_ENV: "1",
          DSH_ORCH_PATCH_FILE: join(dir, "overlay.yaml"),
        },
      },
    );
    assert.equal(stderr.includes("DEP0190"), false);
    const parsed = JSON.parse(stdout) as {
      argv: string[];
      electron: string | null;
      stripFlag: string | null;
      patchEnv: string | null;
    };
    assert.deepEqual(parsed.argv, ["--profile", "acp", "--patch", join(dir, "overlay.yaml")]);
    assert.equal(parsed.electron, null);
    assert.equal(parsed.stripFlag, null);
    assert.equal(parsed.patchEnv, null);

    if (process.platform === "win32") {
      assert.equal(quoteWindowsCmdArg("C:\\Program Files (x86)\\R&D\\dsh.cmd"), '"C:\\Program Files (x86)\\R&D\\dsh.cmd"');
      assert.equal(quoteWindowsCmdArg("C:\\Program Files (x86)\\R&D\\").includes("^"), false);

      const specialDir = join(dir, "Program Files (x86) & 测试");
      await mkdir(specialDir, { recursive: true });
      const cmdPath = join(specialDir, "dsh & wrapper (x86).cmd");
      const argProbe = join(dir, "arg-probe.mjs");
      const patchSpecial = join(specialDir, "patch (1) & 2.yml");
      await writeFile(argProbe, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");
      await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${argProbe}" %*\r\n`, "utf8");
      const cmdRes = await execFileAsync(
        process.execPath,
        [launcherPath, cmdPath, "--profile", "acp"],
        {
          env: {
            ...process.env,
            DSH_ORCH_PATCH_FILE: patchSpecial,
          },
        },
      );
      assert.equal(cmdRes.stderr.includes("DEP0190"), false);
      assert.deepEqual(JSON.parse(cmdRes.stdout), ["--profile", "acp", "--patch", patchSpecial]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createManagedDshProvider filters empty thinking option IDs, preserves group metadata, and delegates default clearing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-thinking-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n`,
      "utf8",
    );

    const sentToInner: ProviderInput[] = [];
    const innerListeners = new Set<(e: ProviderEvent) => void>();
    const emitInner = (event: ProviderEvent) => {
      for (const l of innerListeners) l(event);
    };
    let capturedOptions: RunAcpProviderOptions | undefined;

    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      createBaseProvider: (opts) => {
        capturedOptions = opts;
        return {
          id: "dsh-managed",
          label: "DeepSeek Harness (Managed)",
          connect: async (): Promise<ProviderConnection> => ({
            version: 1,
            capabilities: ["prompt.message", "session.configure", "permission"],
            send: async (input: ProviderInput) => {
              sentToInner.push(input);
            },
            onEvent: (listener) => {
              innerListeners.add(listener);
              return () => innerListeners.delete(listener);
            },
            close: async () => undefined,
          }),
        };
      },
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((e) => received.push(e));

    // 1. catalog filters out id === "", omits empty defaults, and populates metadata.group
    emitInner({
      type: "catalog",
      requestId: "req-cat",
      catalog: {
        modes: [],
        defaultThinkingOption: "",
        thinkingOptions: [
          { id: "", label: "Provider default", isDefault: true },
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
        models: [
          {
            id: '["supplier-a","deepseek-v4.1-flash-1017"]',
            label: "deepseek-v4.1-flash-1017",
            defaultThinkingOptionId: "",
            thinkingOptions: [
              { id: "", label: "Provider default", isDefault: true },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
              { id: "max", label: "Max" },
            ],
          },
        ],
      },
    });

    const catEvent = received.find((e) => e.type === "catalog");
    assert.ok(catEvent && catEvent.type === "catalog");
    assert.deepEqual(
      catEvent.catalog.thinkingOptions?.map((o) => o.id),
      ["low", "high", "max"],
    );
    assert.equal(Object.hasOwn(catEvent.catalog, "defaultThinkingOption"), false);
    assert.deepEqual(
      catEvent.catalog.models[0]?.thinkingOptions?.map((o) => o.id),
      ["low", "high", "max"],
    );
    assert.equal(Object.hasOwn(catEvent.catalog.models[0] ?? {}, "defaultThinkingOptionId"), false);
    assert.deepEqual(catEvent.catalog.models[0]?.metadata, { group: "supplier-a" });

    // 2. session.config filters out id === "" and omits empty thinkingOption
    emitInner({
      type: "session.config",
      sessionId: "sess-orphan",
      config: {
        model: '["supplier-a","deepseek-v4.1-flash-1017"]',
        thinkingOption: "",
        modes: [],
        thinkingOptions: [
          { id: "", label: "Provider default", isDefault: true },
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
        models: [
          {
            id: '["supplier-a","deepseek-v4.1-flash-1017"]',
            label: "deepseek-v4.1-flash-1017",
            defaultThinkingOptionId: "",
            thinkingOptions: [
              { id: "", label: "Provider default", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    });

    const cfgEvent = received.find((e) => e.type === "session.config");
    assert.ok(cfgEvent && cfgEvent.type === "session.config");
    assert.deepEqual(
      cfgEvent.config.thinkingOptions.map((o) => o.id),
      ["low", "high", "max"],
    );
    assert.equal(Object.hasOwn(cfgEvent.config, "thinkingOption"), false);
    assert.deepEqual(cfgEvent.config.models[0]?.metadata, { group: "supplier-a" });

    // 4. session.open with thinkingOption: "" omits thinkingOption and cleans up on session.closed
    await conn.send({
      type: "session.open",
      requestId: "req-open",
      sessionId: "sess-1",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["supplier-a","deepseek-v4.1-flash-1017"]',
        thinkingOption: "",
        settings: {},
        persist: true,
      },
    });

    const openInput = sentToInner.find((e) => e.type === "session.open");
    assert.ok(openInput && openInput.type === "session.open");
    assert.equal(Object.hasOwn(openInput.config, "thinkingOption"), false);

    // 修正 1（CHECKPOINT1-REVIEW，DISPATCH §1F）：SDK 仅在 session.ready 前一刻登记会话
    // （acp-internal/connection.js:141,208,391-396）；ready 前的 configure 会被拒绝 Unknown session。
    // 补发 opened+ready 使后续 configure 符合真实 SDK 契约。
    emitInner({
      type: "session.opened",
      requestId: "req-open",
      sessionId: "sess-1",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    emitInner({ type: "session.ready", requestId: "req-open", sessionId: "sess-1" });

    // 4. session.configure with thinkingOption: "" maps to null, and transformer.configure handles clearing
    await conn.send({
      type: "session.configure",
      requestId: "req-cfg-clear",
      sessionId: "sess-1",
      changes: { thinkingOption: "" },
    });
    const cfgInput = sentToInner.find((e) => e.type === "session.configure");
    assert.ok(cfgInput && cfgInput.type === "session.configure");
    assert.equal(cfgInput.changes.thinkingOption, null);

    const transformer = capturedOptions?.transformers?.[0];
    assert.ok(transformer?.configure);
    const applied: Array<{ target: string; value: string | null }> = [];
    const fakeContext = {
      sessionId: "sess-1",
      config: { read: async () => ({}), set: async () => undefined },
      request: async () => null,
      catalog: () => ({ models: [], modes: [] }),
      apply: async (change: { target: string; value: string | null }) => {
        applied.push(change);
      },
    };
    assert.equal(
      await transformer.configure({ target: "thinking", value: null }, fakeContext as never),
      "handled",
    );
    assert.equal(
      await transformer.configure({ target: "thinking", value: "" }, fakeContext as never),
      "handled",
    );
    assert.equal(
      await transformer.configure({ target: "thinking", value: "high" }, fakeContext as never),
      "pass",
    );
    assert.deepEqual(applied, [
      { target: "thinking", value: "" },
      { target: "thinking", value: "" },
    ]);

    await conn.send({ type: "session.close", requestId: "req-close", sessionId: "sess-1" });
    emitInner({ type: "session.closed", sessionId: "sess-1" });
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createManagedDshProvider protects duplicate session.open, cleans up on session.runtime_failed with HTTP error, and honors env DSH_HOME", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-lifecycle-"));
  const proxy = new LocalUpstreamProxy();
  const mockHttp = await import("node:http").then(async ({ createServer }) => {
    const srv = createServer((req, res) => {
      req.resume();
      res.writeHead(429, { "content-type": "application/json", "retry-after": "150" });
      res.end(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "Burst during crash" } }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    return srv;
  });

  try {
    const mockPort = (mockHttp.address() as { port: number }).port;
    const sessionDshHome = join(dir, "session-dsh-home");
    const baseDshHome = join(dir, "base-dsh-home");
    const patchDir = join(dir, "patches");

    await mkdir(join(sessionDshHome, "profiles", "acp"), { recursive: true });
    await mkdir(join(baseDshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(sessionDshHome, "profiles", "acp", "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      sessup:\n        baseURL: http://127.0.0.1:${mockPort}/v1\n`,
      "utf8",
    );
    await writeFile(
      join(baseDshHome, "profiles", "acp", "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      baseup:\n        baseURL: https://base.invalid/v1\n`,
      "utf8",
    );

    const { readdir } = await import("node:fs/promises");
    const sentToInner: ProviderInput[] = [];
    const innerListeners = new Set<(event: ProviderEvent) => void>();
    const emitInner = (event: ProviderEvent) => {
      for (const l of innerListeners) l(event);
    };

    const provider = createManagedDshProvider({
      proxy,
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        description: "desc",
        command: ["dsh"],
        status: async () => ({ available: true }),
        connect: async (): Promise<ProviderConnection> => ({
          version: 1,
          capabilities: ["prompt.message", "session.configure", "permission"],
          async send(input: ProviderInput) {
            sentToInner.push(input);
          },
          onEvent(listener) {
            innerListeners.add(listener);
            return () => innerListeners.delete(listener);
          },
          async close() {
            innerListeners.clear();
          },
        }),
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: { DSH_HOME: baseDshHome } },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // 1. Open sess-env with session-level DSH_HOME overriding baseEnv.DSH_HOME
    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "sess-env",
      history: "skip",
      config: {
        cwd: dir,
        env: { DSH_HOME: sessionDshHome },
        mcpServers: {},
        model: '["sessup","deepseek-v4.1-flash-1017"]',
        settings: {},
        persist: true,
      },
    });
    emitInner({
      type: "session.opened",
      requestId: "open-1",
      sessionId: "sess-env",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    emitInner({ type: "session.ready", requestId: "open-1", sessionId: "sess-env" });

    const open1 = sentToInner[0];
    assert.ok(open1 && open1.type === "session.open");
    const patch1 = open1.config.env.DSH_ORCH_PATCH_FILE;
    assert.ok(patch1);
    const patchJson1 = JSON.parse(await readFile(patch1, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    const rewrittenUrl = patchRouteProfile(patchJson1, "sessup")?.baseURL ?? "";
    assert.match(rewrittenUrl, /\/s\/.*\/sessup$/);
    assert.equal(patchRouteProfile(patchJson1, "baseup"), undefined);

    // 2. Duplicate session.open for active sess-env is rejected (never forwarded bare), and the live
    //    route/patch stay intact (Track 2 single-flight contract). Per the real SDK contract
    //    (acp-internal/connection.js:199-200,371-372) a duplicate open of a registered id is rejected
    //    synchronously ("Session already exists"), i.e. conn.send rejects; that rejection is itself the
    //    request's single settlement (DISPATCH §1F / CHECKPOINT1-REVIEW 修正 3, I3 send-rejection口径).
    await assert.rejects(
      () =>
        conn.send({
          type: "session.open",
          requestId: "open-dup",
          sessionId: "sess-env",
          history: "skip",
          config: {
            cwd: dir,
            env: { DSH_HOME: sessionDshHome },
            mcpServers: {},
            settings: {},
            persist: true,
          },
        }),
      /拒绝重复打开会话 sess-env/,
    );
    assert.equal(sentToInner.length, 1);
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "open-dup"), false);
    assert.equal((await readdir(patchDir)).filter((f) => f.endsWith(".yml")).length, 1);
    assert.ok(await readFile(patch1, "utf8"));
    const liveReqAfterDupFail = await fetch(`${rewrittenUrl}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(liveReqAfterDupFail.status, 429);
    await liveReqAfterDupFail.text();

    // 3. session.runtime_failed enriches error with pending HTTP failure BEFORE deleting route & patch file
    emitInner({
      type: "session.runtime_failed",
      sessionId: "sess-env",
      error: { message: "Child ACP exited unexpectedly" },
    });
    await waitForFileRemoved(patch1);

    const runtimeFailed = received.find((e) => e.type === "session.runtime_failed");
    assert.ok(runtimeFailed && runtimeFailed.type === "session.runtime_failed");
    assert.equal(runtimeFailed.error.code, "dsh_rate_limit_burst");
    assert.match(runtimeFailed.error.message, /^\[HTTP 429 Throttling\.RateQuota retryAfter=150s\]/);
    await assert.rejects(() => readFile(patch1, "utf8"));
    const afterCrashRes = await fetch(`${rewrittenUrl}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(afterCrashRes.status, 404);
    await afterCrashRes.text();

    // 4. Omitting session env.DSH_HOME falls back to launch baseEnv.DSH_HOME
    await conn.send({
      type: "session.open",
      requestId: "open-base",
      sessionId: "sess-base",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    const openBase = sentToInner.find((e) => e.type === "session.open" && e.sessionId === "sess-base");
    assert.ok(openBase && openBase.type === "session.open" && openBase.config.env.DSH_ORCH_PATCH_FILE);
    const patchJsonBase = JSON.parse(await readFile(openBase.config.env.DSH_ORCH_PATCH_FILE, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    assert.match(patchRouteProfile(patchJsonBase, "baseup")?.baseURL ?? "", /\/s\/.*\/baseup$/);

    emitInner({ type: "session.closed", sessionId: "sess-base" });
    await conn.close();
  } finally {
    mockHttp.closeAllConnections?.();
    await new Promise<void>((r) => mockHttp.close(() => r()));
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createManagedDshProvider turns unrecovered HTTP 503 completed turn into failed and keeps 503->200 recovery completed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-503-"));
  const proxy = new LocalUpstreamProxy();
  let mode: "503" | "200" = "503";
  const upstream = await import("node:http").then(async ({ createServer }) => {
    const srv = createServer((req, res) => {
      req.resume();
      if (mode === "200") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Service overloaded: quota check unreachable" } }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    return srv;
  });

  try {
    const upPort = (upstream.address() as { port: number }).port;
    const dshHome = join(dir, ".dsh");
    const acpDir = join(dshHome, "profiles", "acp");
    const patchDir = join(dir, "patches");
    await mkdir(acpDir, { recursive: true });
    await writeFile(
      join(acpDir, "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      tp503:\n        baseURL: http://127.0.0.1:${upPort}/v1\n`,
      "utf8",
    );

    const innerListeners = new Set<(event: ProviderEvent) => void>();
    const emitInner = (event: ProviderEvent) => {
      for (const l of innerListeners) l(event);
    };
    let patchFilePath = "";

    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        description: "desc",
        command: ["dsh"],
        status: async () => ({ available: true }),
        connect: async (): Promise<ProviderConnection> => ({
          version: 1,
          capabilities: ["prompt.message", "session.configure", "permission"],
          async send(input: ProviderInput) {
            if (input.type === "session.open") {
              patchFilePath = input.config.env.DSH_ORCH_PATCH_FILE ?? "";
            }
          },
          onEvent(listener) {
            innerListeners.add(listener);
            return () => innerListeners.delete(listener);
          },
          async close() {
            innerListeners.clear();
          },
        }),
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({
      type: "session.open",
      requestId: "open-503",
      sessionId: "sess-503",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["tp503","deepseek-v4.1-flash-1017"]',
        settings: {},
        persist: true,
      },
    });
    emitInner({
      type: "session.opened",
      requestId: "open-503",
      sessionId: "sess-503",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    emitInner({ type: "session.ready", requestId: "open-503", sessionId: "sess-503" });

    const patchJson = JSON.parse(await readFile(patchFilePath, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    const proxyTarget = patchRouteProfile(patchJson, "tp503")?.baseURL ?? "";
    assert.ok(proxyTarget);

    // 1. Unrecovered 503 disguised as completed turn must become failed with dsh_non_quota_error + [HTTP 503]
    emitInner({ type: "session.turn", sessionId: "sess-503", turnId: "t-503-fail", state: "started" });
    mode = "503";
    await (await fetch(`${proxyTarget}/chat/completions`, { method: "POST", body: "{}" })).text();
    emitInner({ type: "session.turn", sessionId: "sess-503", turnId: "t-503-fail", state: "completed" });

    const disguised503 = received.find(
      (e) => e.type === "session.turn" && e.turnId === "t-503-fail" && e.state !== "started",
    );
    assert.ok(disguised503 && disguised503.type === "session.turn");
    assert.equal(disguised503.state, "failed");
    assert.equal(disguised503.error?.code, "dsh_non_quota_error");
    assert.match(disguised503.error?.message ?? "", /^\[HTTP 503\]/);

    // 2. 503 followed by internal retry HTTP 200 clears proxy failure and stays completed
    emitInner({ type: "session.turn", sessionId: "sess-503", turnId: "t-503-ok", state: "started" });
    mode = "503";
    await (await fetch(`${proxyTarget}/chat/completions`, { method: "POST", body: "{}" })).text();
    mode = "200";
    await (await fetch(`${proxyTarget}/chat/completions`, { method: "POST", body: "{}" })).text();
    emitInner({
      type: "timeline.item",
      sessionId: "sess-503",
      item: { type: "assistant_message", id: "msg-ok", text: "Recovered OK" },
    });
    emitInner({ type: "session.turn", sessionId: "sess-503", turnId: "t-503-ok", state: "completed" });

    const recovered503 = received.find(
      (e) => e.type === "session.turn" && e.turnId === "t-503-ok" && e.state !== "started",
    );
    assert.ok(recovered503 && recovered503.type === "session.turn");
    assert.equal(recovered503.state, "completed");

    emitInner({ type: "session.closed", sessionId: "sess-503" });
    await conn.close();
  } finally {
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Deferred-handshake (slow-start) behavior. These use a controllable base
// connect promise plus a tiny connectGraceMs so the degrade path is deterministic.
// ---------------------------------------------------------------------------

const waitFor = async (cond: () => boolean, timeoutMs = 4000, stepMs = 10): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};

const waitForFileRemoved = async (filePath: string, timeoutMs = 4000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await readFile(filePath, "utf8");
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitForFileRemoved: file still exists: ${filePath}`);
};

interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
  closeCount: () => number;
}

const makeFakeInner = (): FakeInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closes = 0;
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      closes += 1;
    },
  };
  return {
    inner,
    sent,
    emit: (event) => {
      for (const l of listeners) l(event);
    },
    closeCount: () => closes,
  };
};

const writeSupplierPatch = async (dshHome: string, supplier: string, baseURL: string): Promise<void> => {
  const acpDir = join(dshHome, "profiles", "acp");
  await mkdir(acpDir, { recursive: true });
  await writeFile(
    join(acpDir, "cordis.patch.yml"),
    `- id: llm-pi-ai\n  config:\n    providers:\n      ${supplier}:\n        baseURL: ${baseURL}\n`,
    "utf8",
  );
};

test("deferred handshake: slow base connect degrades within grace, queues FIFO, then forwards events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-defer-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");

    const fake = makeFakeInner();
    let resolveInner!: (c: ProviderConnection) => void;
    const innerConnectPromise = new Promise<ProviderConnection>((resolve) => {
      resolveInner = resolve;
    });
    let connectCalls = 0;

    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      connectGraceMs: 40,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => {
          connectCalls += 1;
          return innerConnectPromise;
        },
      }),
    });

    const offered = ["prompt.message", "session.configure", "permission", "session.list", "not.a.real.cap"];
    const startedAt = Date.now();
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: offered,
    });
    const elapsed = Date.now() - startedAt;

    // Returned via the grace window while the base connect is still pending.
    assert.equal(connectCalls, 1);
    assert.equal(fake.sent.length, 0);
    assert.ok(elapsed < 1500, `connect should return within grace, took ${elapsed}ms`);
    assert.equal(conn.version, 1);
    assert.deepEqual(
      conn.capabilities,
      offered.filter((cap) => (DEFAULT_DEFERRED_CAPABILITIES as readonly string[]).includes(cap)),
    );

    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // Both sends resolve immediately (enqueued) even though inner is not ready.
    await conn.send({ type: "catalog", requestId: "cat-1" });
    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "sess-1",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["supplier-a","deepseek-v4.1-flash-1017"]',
        settings: {},
        persist: true,
      },
    });
    assert.equal(fake.sent.length, 0);

    // Inner becomes ready: queued requests flush in FIFO order.
    resolveInner(fake.inner);
    await waitFor(() => fake.sent.length >= 2);
    assert.equal(fake.sent[0]?.type, "catalog");
    assert.equal(fake.sent[1]?.type, "session.open");

    // Events emitted by the late inner are forwarded to conn listeners.
    fake.emit({ type: "catalog", requestId: "cat-1", catalog: { models: [], modes: [] } });
    assert.ok(received.some((e) => e.type === "catalog" && e.requestId === "cat-1"));

    fake.emit({ type: "session.closed", sessionId: "sess-1" });
    await waitFor(() => true);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred handshake failure: queued requests get request.failed, state cleaned, then auto-reconnects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-deferfail-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  let finishedCount = 0;
  try {
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");

    const fake = makeFakeInner();
    let rejectInner!: (err: Error) => void;
    const firstConnect = new Promise<ProviderConnection>((_, reject) => {
      rejectInner = reject;
    });
    let connectCalls = 0;

    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      activePatchFiles,
      connectGraceMs: 40,
      onProcessFinished: () => {
        finishedCount += 1;
      },
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => {
          connectCalls += 1;
          return connectCalls === 1 ? firstConnect : Promise.resolve(fake.inner);
        },
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({ type: "catalog", requestId: "cat-f" });
    await conn.send({
      type: "session.open",
      requestId: "open-f",
      sessionId: "sess-f",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    assert.equal(fake.sent.length, 0);

    // Handshake fails after the requests were queued.
    rejectInner(new Error("boom: cold start failed"));
    await waitFor(() => received.filter((e) => e.type === "request.failed").length >= 2);

    const failedCat = received.find((e) => e.type === "request.failed" && e.requestId === "cat-f");
    const failedOpen = received.find((e) => e.type === "request.failed" && e.requestId === "open-f");
    assert.ok(failedCat && failedCat.type === "request.failed");
    assert.ok(failedOpen && failedOpen.type === "request.failed");
    assert.match(failedCat.error.message, /boom: cold start failed/);
    assert.match(failedOpen.error.message, /boom: cold start failed/);

    // No leaked patch files / routes / counters after the failed deferred sends.
    assert.equal(activePatchFiles.size, 0);
    assert.ok(finishedCount >= 1);
    const { readdir } = await import("node:fs/promises");
    const leftover = await readdir(patchDir).catch(() => [] as string[]);
    assert.equal(leftover.filter((f) => f.endsWith(".yml")).length, 0);

    // A fresh send re-invokes base connect and recovers.
    await conn.send({ type: "catalog", requestId: "cat-recover" });
    await waitFor(() => fake.sent.length >= 1 && connectCalls >= 2);
    assert.equal(connectCalls, 2);
    assert.equal(fake.sent[0]?.type, "catalog");
    if (fake.sent[0]?.type === "catalog") assert.equal(fake.sent[0].requestId, "cat-recover");

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("fast-path failure: base connect rejecting within grace makes connect() reject immediately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-fastfail-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const provider = createManagedDshProvider({
      proxy,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      connectGraceMs: 40,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => Promise.reject(new Error("fast fail: spawn dsh")),
      }),
    });

    await assert.rejects(
      () =>
        provider.connect({
          launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
          versions: [1],
          capabilities: ["prompt.message", "session.configure", "permission"],
        }),
      /fast fail: spawn dsh/,
    );
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("close during deferred handshake auto-closes the late inner without leaking the process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-deferclose-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const fake = makeFakeInner();
    let resolveInner!: (c: ProviderConnection) => void;
    const innerConnectPromise = new Promise<ProviderConnection>((resolve) => {
      resolveInner = resolve;
    });

    const provider = createManagedDshProvider({
      proxy,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      connectGraceMs: 40,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => innerConnectPromise,
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });

    // Close while the base connect is still pending; must not hang or leak.
    await conn.close();
    assert.equal(fake.closeCount(), 0);

    // The base connect resolves only after close() completed.
    resolveInner(fake.inner);
    await waitFor(() => fake.closeCount() >= 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.closeCount(), 1);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred handshake failure with no queued sends avoids unhandledRejection and recovers on later send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-defersilent-"));
  const proxy = new LocalUpstreamProxy();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const fake = makeFakeInner();
    let rejectFirst!: (err: Error) => void;
    const firstConnect = new Promise<ProviderConnection>((_, reject) => {
      rejectFirst = reject;
    });
    let connectCalls = 0;

    const provider = createManagedDshProvider({
      proxy,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      connectGraceMs: 30,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => {
          connectCalls += 1;
          return connectCalls === 1 ? firstConnect : Promise.resolve(fake.inner);
        },
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });

    // Reject after grace expired with zero queued sends.
    rejectFirst(new Error("late connect failure"));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0);

    // Subsequent send should trigger a fresh reconnect attempt and succeed.
    await conn.send({ type: "catalog", requestId: "cat-after-silent-fail" });
    await waitFor(() => fake.sent.length === 1 && connectCalls === 2);
    assert.equal(connectCalls, 2);
    assert.equal(fake.sent[0]?.type, "catalog");

    await conn.close();
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createManagedDshProvider falls back to direct connection when proxy fails to start or overlay creation throws", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-fallback-"));
  const dshHome = join(dir, ".dsh");
  const acpDir = join(dshHome, "profiles", "acp");
  await mkdir(acpDir, { recursive: true });
  await writeFile(
    join(acpDir, "cordis.patch.yml"),
    `- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n`,
    "utf8",
  );

  // Case 1: proxy.ensureStarted() rejects -> session.open proceeds directly without DSH_ORCH_PATCH_FILE
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  try {
    const sent1: ProviderInput[] = [];
    const listeners1 = new Set<(e: ProviderEvent) => void>();
    const provider1 = createManagedDshProvider({
      proxy: closedProxy,
      dshHome,
      patchDir: join(dir, "patches-1"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => ({
          version: 1,
          capabilities: ["prompt.message"],
          send: async (input) => {
            sent1.push(input);
            if (input.type === "session.open") {
              for (const l of listeners1) l({ type: "request.completed", requestId: input.requestId });
            }
          },
          onEvent: (l) => {
            listeners1.add(l);
            return () => listeners1.delete(l);
          },
          close: async () => undefined,
        }),
      }),
    });

    const conn1 = await provider1.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn1.send({
      type: "session.open",
      requestId: "open-direct-1",
      sessionId: "sess-direct-1",
      history: "skip",
      config: { cwd: dir, env: { EXISTING: "1" }, mcpServers: {}, settings: {}, persist: true },
    });
    const openSent1 = sent1.find((m) => m.type === "session.open");
    assert.ok(openSent1 && openSent1.type === "session.open");
    assert.equal(openSent1.config.env.DSH_ORCH_PATCH_FILE, undefined);
    assert.equal(openSent1.config.env.EXISTING, "1");
    await conn1.send({ type: "session.close", requestId: "close-1", sessionId: "sess-direct-1" });
    await conn1.close();

    // Case 2: overlay build throws (patchDir becomes a regular file after connect) -> session.open still succeeds directly
    const badPatchDir = join(dir, "patches-2");
    const liveProxy = new LocalUpstreamProxy();
    try {
      const sent2: ProviderInput[] = [];
      const listeners2 = new Set<(e: ProviderEvent) => void>();
      const provider2 = createManagedDshProvider({
        proxy: liveProxy,
        dshHome,
        patchDir: badPatchDir,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: async () => ({
            version: 1,
            capabilities: ["prompt.message"],
            send: async (input) => {
              sent2.push(input);
              if (input.type === "session.open") {
                for (const l of listeners2) l({ type: "request.completed", requestId: input.requestId });
              }
            },
            onEvent: (l) => {
              listeners2.add(l);
              return () => listeners2.delete(l);
            },
            close: async () => undefined,
          }),
        }),
      });

      const conn2 = await provider2.connect({
        launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
        versions: [1],
        capabilities: ["prompt.message"],
      });
      await rm(badPatchDir, { recursive: true, force: true });
      await writeFile(badPatchDir, "blocking-file", "utf8");
      await conn2.send({
        type: "session.open",
        requestId: "open-direct-2",
        sessionId: "sess-direct-2",
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      const openSent2 = sent2.find((m) => m.type === "session.open");
      assert.ok(openSent2 && openSent2.type === "session.open");
      assert.equal(openSent2.config.env.DSH_ORCH_PATCH_FILE, undefined);
      await conn2.close();
    } finally {
      await liveProxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createManagedDshProvider serves instant catalog from SupplierStore without awaiting the background prewarm probe and updates cache key cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-store-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    const model = inferModelDefaults("qwen4-max");
    await store.upsertSupplier({
      supplier: {
        id: "tp-managed",
        displayName: "Managed TP",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://tp.example.com/v1",
        compatPreset: "qwen_compat",
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [
          {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            reasoningEfforts: model.reasoningEfforts,
          },
        ],
      },
      apiKey: "sk-store-key",
    });

    // Simulate fresh cold SupplierStore instance that hasn't awaited load() yet.
    const coldStore = new SupplierStore({
      providersFilePath: store.providersFilePath,
      secretsFilePath: store.secretsFilePath,
    });
    let baseConnectCalls = 0;
    let resolveWarmProbe!: (connection: ProviderConnection) => void;
    let warmClosed = 0;
    const warmProbeConnection: ProviderConnection = {
      version: 1,
      capabilities: ["prompt.message", "session.configure", "permission"],
      send: async () => undefined,
      onEvent: () => () => undefined,
      close: async () => {
        warmClosed += 1;
      },
    };
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: coldStore,
      patchDir: join(dir, "patches"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        getCatalogCacheKey: async () => "legacy-cache-key",
        connect: () => {
          baseConnectCalls += 1;
          // R96-B: prewarm starts non-blockingly at connect(); catalog must stay instant even while it is pending.
          return new Promise<ProviderConnection>((resolve) => {
            resolveWarmProbe = resolve;
          });
        },
      }),
    });

    const key1 = await provider.getCatalogCacheKey?.({ launch: { command: "dsh", args: ["--profile", "acp"], env: {} } } as never);
    assert.ok(key1 && key1 !== "legacy-cache-key");
    assert.equal(coldStore.isLoaded, true);

    const startedAt = Date.now();
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({ type: "catalog", requestId: "cat-1" });
    await waitFor(() => events.some((e) => e.type === "catalog" && e.requestId === "cat-1"), 1000, 5);
    assert.ok(Date.now() - startedAt < 1000);
    assert.equal(baseConnectCalls, 1, "background prewarm starts exactly one probe without blocking connect()/catalog");

    const catEvent = events.find((e) => e.type === "catalog") as Extract<ProviderEvent, { type: "catalog" }>;
    assert.equal(catEvent.catalog.defaultModel, JSON.stringify(["tp-managed", "qwen4-max"]));
    // Late prewarm success is adopted by the still-open connection; close then tears it down once.
    resolveWarmProbe(warmProbeConnection);
    await new Promise((r) => setTimeout(r, 20));
    await conn.close();
    assert.equal(baseConnectCalls, 1);
    assert.equal(warmClosed, 1);

    // Mutate catalog -> cache key changes; remove suppliers -> falls back to legacy key
    await coldStore.toggleSupplier("tp-managed", false);
    const key2 = await provider.getCatalogCacheKey?.({ launch: { command: "dsh", args: ["--profile", "acp"], env: {} } } as never);
    assert.equal(key2, "legacy-cache-key");
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("managed SupplierStore deferred connect negotiates session.launch_wrap and request.cancel and clips unoffered capabilities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-cap-bound-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    const model = inferModelDefaults("deepseek-v4.1-flash-1017");
    await store.upsertSupplier({
      supplier: {
        id: "tp-cap",
        displayName: "TokenPlan Cap",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://cap.invalid/v1",
        compatPreset: "deepseek_official",
        compat: compatForPreset("deepseek_official"),
        headers: {},
        models: [
          {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            reasoningEfforts: model.reasoningEfforts,
          },
        ],
      },
      apiKey: "sk-cap-test",
    });

    const fake = makeFakeInner();
    let seenInnerCapabilities: readonly string[] | undefined;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest): Promise<ProviderConnection> => {
          seenInnerCapabilities = req.capabilities;
          return {
            ...fake.inner,
            capabilities: [...req.capabilities],
          };
        },
      }),
    });

    const offered = [
      "prompt.message",
      "prompt.command",
      "session.configure",
      "permission",
      "prompt.image",
      "session.list",
      "session.launch_wrap",
      "request.cancel",
      "session.future_cap",
    ];
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: offered,
    });

    assert.ok(conn.capabilities.includes("session.launch_wrap"));
    assert.ok(conn.capabilities.includes("request.cancel"));
    assert.equal(conn.capabilities.includes("session.future_cap"), false);

    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({
      type: "session.open",
      requestId: "open-cap-1",
      sessionId: "sess-cap-1",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["tp-cap","deepseek-v4.1-flash-1017"]',
        settings: {},
        persist: true,
      },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));
    assert.deepEqual(seenInnerCapabilities, conn.capabilities);

    // Even if inner forcefully emits unoffered capabilities in session.opened, clip them to conn.capabilities.
    fake.emit({
      type: "session.opened",
      requestId: "open-cap-1",
      sessionId: "sess-cap-1",
      capabilities: [...conn.capabilities, "session.persistence", "session.future_cap"],
      restoration: "core",
      cwd: dir,
    });

    const opened = received.find((e) => e.type === "session.opened") as Extract<ProviderEvent, { type: "session.opened" }>;
    assert.ok(opened);
    assert.deepEqual(opened.capabilities, conn.capabilities);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("slow-start deferred grace fallback clips extra capabilities emitted by late inner session.opened", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-grace-clip-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const fake = makeFakeInner();
    let resolveInner!: (conn: ProviderConnection) => void;
    const innerPromise = new Promise<ProviderConnection>((resolve) => {
      resolveInner = resolve;
    });

    const provider = createManagedDshProvider({
      proxy,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      connectGraceMs: 30,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => innerPromise,
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "session.launch_wrap"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({
      type: "session.open",
      requestId: "open-grace-1",
      sessionId: "sess-grace-1",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });

    resolveInner(fake.inner);
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));

    fake.emit({
      type: "session.opened",
      requestId: "open-grace-1",
      sessionId: "sess-grace-1",
      capabilities: ["prompt.message", "session.launch_wrap", "session.persistence", "session.future_cap"],
      restoration: "core",
      cwd: dir,
    });

    const opened = received.find((e) => e.type === "session.opened") as Extract<ProviderEvent, { type: "session.opened" }>;
    assert.ok(opened);
    assert.deepEqual(opened.capabilities, ["prompt.message", "session.launch_wrap"]);
    for (const cap of opened.capabilities) {
      assert.ok(conn.capabilities.includes(cap));
    }
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy host capability intersection excludes newer deferred caps and request.cancel skips duplicate failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-legacy-cancel-"));
  const proxy = new LocalUpstreamProxy();
  try {
    let rejectInner!: (err: Error) => void;
    const provider = createManagedDshProvider({
      proxy,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      connectGraceMs: 30,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () =>
          new Promise<ProviderConnection>((_, reject) => {
            rejectInner = reject;
          }),
      }),
    });

    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    assert.deepEqual(conn.capabilities, ["prompt.message", "session.configure", "permission"]);
    assert.equal(conn.capabilities.includes("session.launch_wrap"), false);
    assert.equal(conn.capabilities.includes("request.cancel"), false);

    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({ type: "catalog", requestId: "cat-cancel-target" });
    await conn.send({ type: "request.cancel", requestId: "cat-cancel-target" } as unknown as ProviderInput);
    rejectInner(new Error("boom: connect aborted"));

    await waitFor(() => received.some((e) => e.type === "request.failed"));
    await new Promise((r) => setTimeout(r, 30));
    const failures = received.filter(
      (e) => e.type === "request.failed" && e.requestId === "cat-cancel-target",
    );
    assert.equal(failures.length, 1);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Track 2: pure managed fail-fast, single-flight open/close races, capability
// empty-array boundary, and launcher hardening.
// ---------------------------------------------------------------------------

const makeManagedStore = async (dir: string, supplierId = "tp-ff"): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed FailFast",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://ff.invalid/v1",
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: {},
      models: [
        {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoningEfforts: model.reasoningEfforts,
        },
      ],
    },
    apiKey: "sk-ff-test",
  });
  return store;
};

const managedOpenInput = (requestId: string, sessionId: string, cwd: string): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model: '["tp-ff","deepseek-v4.1-flash-1017"]',
    settings: {},
    persist: true,
  },
});

test("pure managed fail-fast: proxy startup failure refuses unpatched direct open to global ~/.dsh", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-ff-proxy-"));
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy: closedProxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-ff", "sess-ff", dir));
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-ff"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-ff");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /托管模式初始化失败/);
    assert.match(failed.error.message, /本地上游代理启动失败/);
    // No unpatched session.open may reach the inner SDK, and no patch state may leak.
    assert.equal(fake.sent.length, 0);
    assert.equal(activePatchFiles.size, 0);
    const leftover = await readdir(join(dir, "patches")).catch(() => [] as string[]);
    assert.equal(leftover.filter((f) => f.endsWith(".yml")).length, 0);
    await conn.close();
  } finally {
    await closedProxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("pure managed fail-fast: overlay build throw refuses direct open and cleans reserved patch state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-ff-overlay-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const blockedPatchDir = join(dir, "patches-blocked");
    await writeFile(blockedPatchDir, "blocking-file", "utf8");
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: blockedPatchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-ff2", "sess-ff2", dir));
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-ff2"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-ff2");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /托管模式初始化失败/);
    assert.match(failed.error.message, /托管会话补丁构建失败/);
    assert.equal(fake.sent.length, 0);
    assert.equal(activePatchFiles.size, 0);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("pure managed fail-fast: empty managed overlay (no routes) refuses direct open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-ff-empty-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    // Store reports managed mode but holds no enabled suppliers, forcing an empty overlay result.
    class AlwaysManagedStore extends SupplierStore {
      override hasActiveManagedSuppliers(): boolean {
        return true;
      }
    }
    const store = new AlwaysManagedStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-ff3", "sess-ff3", dir));
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-ff3"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-ff3");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /托管模式初始化失败/);
    assert.match(failed.error.message, /未生成有效路由/);
    assert.match(failed.error.message, /no_active_managed_suppliers/);
    assert.equal(fake.sent.length, 0);
    assert.equal(activePatchFiles.size, 0);
    const leftover = await readdir(join(dir, "patches")).catch(() => [] as string[]);
    assert.equal(leftover.filter((f) => f.endsWith(".yml")).length, 0);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("single-flight: duplicate open mid-opening is rejected; parked close auto-closes the session once opened", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-race-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-race", "sess-race", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));
    const openSent = fake.sent.find((i) => i.type === "session.open");
    assert.ok(openSent && openSent.type === "session.open");
    const patchPath = openSent.config.env.DSH_ORCH_PATCH_FILE!;
    assert.ok(patchPath);
    const patchJson = JSON.parse(await readFile(patchPath, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    const routeUrl = patchRouteProfile(patchJson, "tp-ff")?.baseURL ?? "";
    assert.ok(routeUrl);

    // Duplicate open while the first is still opening: rejected, nothing extra forwarded. Per the real
    // SDK contract (acp-internal/connection.js:199-200,371-372) a duplicate open is rejected synchronously
    // ("Session already exists") → conn.send rejects, which is the request's single settlement
    // (DISPATCH §1F / CHECKPOINT1-REVIEW 修正 3, I3 send-rejection口径).
    await assert.rejects(
      () => conn.send(managedOpenInput("open-race-dup", "sess-race", dir)),
      /拒绝重复打开会话 sess-race/,
    );
    assert.equal(fake.sent.filter((i) => i.type === "session.open").length, 1);
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "open-race-dup"), false);

    // Close arrives mid-opening: parked, not sent to the not-yet-ready SDK.
    await conn.send({ type: "session.close", requestId: "close-early", sessionId: "sess-race" });
    assert.equal(fake.sent.length, 1);
    assert.equal(received.some((e) => e.type === "request.completed" && e.requestId === "close-early"), false);

    // Open completes -> wrapper must auto-close the freshly spawned child and clean everything up.
    fake.emit({
      type: "session.opened",
      requestId: "open-race",
      sessionId: "sess-race",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close"));
    const autoClose = fake.sent.find((i) => i.type === "session.close");
    assert.ok(autoClose && autoClose.type === "session.close");
    assert.equal(autoClose.sessionId, "sess-race");
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-early"));
    assert.ok(received.some((e) => e.type === "session.opened" && e.sessionId === "sess-race"));
    await waitFor(() => activePatchFiles.size === 0);
    await waitForFileRemoved(patchPath);
    const routeRes = await fetch(`${routeUrl}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(routeRes.status, 404);
    await routeRes.text();
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("internal dsh-orch-auto-close-* request.completed and request.failed are swallowed and not forwarded to listeners", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-auto-close-swallow-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-auto-close-fail", "sess-auto-close-fail", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === "sess-auto-close-fail"));

    // Close arrives mid-opening so it will be auto-closed once the session opens.
    await conn.send({ type: "session.close", requestId: "close-auto-close-fail", sessionId: "sess-auto-close-fail" });

    fake.emit({
      type: "session.opened",
      requestId: "open-auto-close-fail",
      sessionId: "sess-auto-close-fail",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-auto-close-fail"));
    const autoCloseFail = fake.sent.find((i) => i.type === "session.close" && i.sessionId === "sess-auto-close-fail");
    assert.ok(autoCloseFail);
    const autoCloseFailRequestId = (autoCloseFail as { requestId: string }).requestId;
    assert.ok(autoCloseFailRequestId.startsWith("dsh-orch-auto-close-"));

    // Emit request.failed for the first internal auto-close request; it must be swallowed.
    fake.emit({
      type: "request.failed",
      requestId: autoCloseFailRequestId,
      error: { message: "auto-close failed" },
    });

    // Trigger a second canceled opening session to verify request.completed swallowing too.
    await conn.send(managedOpenInput("open-auto-close-ok", "sess-auto-close-ok", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === "sess-auto-close-ok"));
    await conn.send({ type: "session.close", requestId: "close-auto-close-ok", sessionId: "sess-auto-close-ok" });
    fake.emit({
      type: "session.opened",
      requestId: "open-auto-close-ok",
      sessionId: "sess-auto-close-ok",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-auto-close-ok"));
    const autoCloseOk = fake.sent.find((i) => i.type === "session.close" && i.sessionId === "sess-auto-close-ok");
    assert.ok(autoCloseOk);
    const autoCloseOkRequestId = (autoCloseOk as { requestId: string }).requestId;
    assert.ok(autoCloseOkRequestId.startsWith("dsh-orch-auto-close-"));
    assert.notEqual(autoCloseOkRequestId, autoCloseFailRequestId);

    fake.emit({ type: "request.completed", requestId: autoCloseOkRequestId });

    // A fresh external request still flows through (ordered after both internal emissions).
    fake.emit({ type: "request.completed", requestId: "external-completed" });
    await waitFor(() => received.some((e) => e.type === "request.completed" && e.requestId === "external-completed"));

    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === autoCloseFailRequestId), false);
    assert.equal(received.some((e) => e.type === "request.completed" && e.requestId === autoCloseOkRequestId), false);

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("single-flight: strict-admission SDK — parked close waits for ready, then retries bounded until registration admits it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-strict-close-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const store = await makeManagedStore(dir);
    // Strict-admission fake mirroring the real SDK: session.close is rejected with "Unknown session"
    // until the session is registered (sessions.set), which completes only around session.ready.
    const sent: ProviderInput[] = [];
    const closeAttempts = new Map<string, number>();
    const registered = new Set<string>();
    const listeners = new Set<(event: ProviderEvent) => void>();
    const inner: ProviderConnection = {
      version: 1,
      capabilities: ["prompt.message", "session.configure", "permission"],
      send: async (input: ProviderInput) => {
        if (input.type === "session.close") {
          closeAttempts.set(input.sessionId, (closeAttempts.get(input.sessionId) ?? 0) + 1);
          if (!registered.has(input.sessionId)) throw new Error(`Unknown session ${input.sessionId}`);
        }
        sent.push(input);
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close: async () => undefined,
    };
    const emit = (event: ProviderEvent) => {
      for (const listener of listeners) listener(event);
    };
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // Scenario A: registration completes exactly at ready -> the parked close is admitted on the
    // first attempt, and nothing was sent during the opened -> ready window.
    await conn.send(managedOpenInput("open-strict-a", "sess-strict-a", dir));
    await waitFor(() => sent.some((i) => i.type === "session.open" && i.sessionId === "sess-strict-a"));
    const openA = sent.find((i) => i.type === "session.open" && i.sessionId === "sess-strict-a");
    assert.ok(openA && openA.type === "session.open");
    const patchPathA = openA.config.env.DSH_ORCH_PATCH_FILE!;
    await conn.send({ type: "session.close", requestId: "close-strict-a", sessionId: "sess-strict-a" });
    assert.equal(sent.some((i) => i.type === "session.close"), false);
    emit({
      type: "session.opened",
      requestId: "open-strict-a",
      sessionId: "sess-strict-a",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    assert.ok(received.some((e) => e.type === "session.opened" && e.sessionId === "sess-strict-a"));
    // opened alone must NOT trigger a close against the strict SDK (it would throw and leak).
    assert.equal(sent.some((i) => i.type === "session.close"), false);
    registered.add("sess-strict-a");
    emit({ type: "session.ready", requestId: "open-strict-a", sessionId: "sess-strict-a" });
    await waitFor(() => sent.some((i) => i.type === "session.close" && i.sessionId === "sess-strict-a"));
    assert.equal(closeAttempts.get("sess-strict-a"), 1);
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-strict-a"));
    await waitForFileRemoved(patchPathA);

    // Scenario B: registration lags ~120ms past ready (slow SDK). The first close attempt at ready
    // is rejected; bounded backoff retries (100ms, 150ms, ...) must eventually admit it.
    await conn.send(managedOpenInput("open-strict-b", "sess-strict-b", dir));
    await waitFor(() => sent.some((i) => i.type === "session.open" && i.sessionId === "sess-strict-b"));
    const openB = sent.find((i) => i.type === "session.open" && i.sessionId === "sess-strict-b");
    assert.ok(openB && openB.type === "session.open");
    const patchPathB = openB.config.env.DSH_ORCH_PATCH_FILE!;
    await conn.send({ type: "session.close", requestId: "close-strict-b", sessionId: "sess-strict-b" });
    emit({
      type: "session.opened",
      requestId: "open-strict-b",
      sessionId: "sess-strict-b",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    emit({ type: "session.ready", requestId: "open-strict-b", sessionId: "sess-strict-b" });
    const registrationTimer = setTimeout(() => registered.add("sess-strict-b"), 120);
    registrationTimer.unref?.();
    await waitFor(() => sent.some((i) => i.type === "session.close" && i.sessionId === "sess-strict-b"));
    // Initial attempt (t=0, rejected) + retry 1 (t~100ms, rejected) + retry 2 (t~250ms, admitted).
    assert.equal(closeAttempts.get("sess-strict-b"), 3);
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-strict-b"));
    await waitFor(() => activePatchFiles.size === 0);
    await waitForFileRemoved(patchPathB);
    // No double-close from the opened-stage fallback timer and no extra retries after success.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(closeAttempts.get("sess-strict-b"), 3);
    assert.equal(closeAttempts.get("sess-strict-a"), 1);
    assert.equal(warnings.length, 0);
    await conn.close();
  } finally {
    console.warn = originalWarn;
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("single-flight: interrupt during opening is parked, acknowledged on ready, and keeps the session alive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-int-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-int", "sess-int", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));
    // Interrupt mid-opening is parked (not forwarded to a not-yet-ready session) and must NOT be
    // treated as a close: it may not kill the session.
    await conn.send({ type: "session.interrupt", requestId: "int-early", sessionId: "sess-int" });
    assert.equal(fake.sent.length, 1);
    assert.equal(received.some((e) => e.type === "request.completed" && e.requestId === "int-early"), false);

    fake.emit({
      type: "session.opened",
      requestId: "open-int",
      sessionId: "sess-int",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    fake.emit({ type: "session.ready", requestId: "open-int", sessionId: "sess-int" });

    // The parked interrupt is acknowledged, but no session.close is auto-forwarded: the session
    // stays alive (patch/routes intact) and can continue the conversation.
    await waitFor(() => received.some((e) => e.type === "request.completed" && e.requestId === "int-early"));
    assert.equal(fake.sent.some((i) => i.type === "session.close"), false);
    assert.equal(activePatchFiles.size, 1);

    // Session remains interactive: a follow-up interrupt now goes straight to the inner SDK.
    await conn.send({ type: "session.interrupt", requestId: "int-late", sessionId: "sess-int" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.interrupt" && i.requestId === "int-late"));

    // An explicit close still terminates and cleans up normally.
    await conn.send({ type: "session.close", requestId: "close-int", sessionId: "sess-int" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-int"));
    fake.emit({ type: "session.closed", sessionId: "sess-int" });
    await waitFor(() => activePatchFiles.size === 0);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("single-flight: open failure completes the parked close request and releases patch/routes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-openfail-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-fail", "sess-fail", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));
    const openSent = fake.sent.find((i) => i.type === "session.open");
    assert.ok(openSent && openSent.type === "session.open");
    const patchPath = openSent.config.env.DSH_ORCH_PATCH_FILE!;
    await conn.send({ type: "session.close", requestId: "close-parked", sessionId: "sess-fail" });
    assert.equal(fake.sent.length, 1);

    fake.emit({
      type: "request.failed",
      requestId: "open-fail",
      error: { message: "session.open failed inside SDK" },
    });
    await waitFor(() => received.some((e) => e.type === "request.completed" && e.requestId === "close-parked"));
    assert.ok(received.some((e) => e.type === "request.failed" && e.requestId === "open-fail"));
    await waitFor(() => activePatchFiles.size === 0);
    await waitForFileRemoved(patchPath);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("single-flight: close in the opened -> ready gap is parked and honored on ready without leaking", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-gap-close-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-gap", "sess-gap", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));
    const openSent = fake.sent.find((i) => i.type === "session.open");
    assert.ok(openSent && openSent.type === "session.open");
    const patchPath = openSent.config.env.DSH_ORCH_PATCH_FILE!;
    assert.ok(patchPath);

    // Opened arrives with no close parked yet: opening bookkeeping is retained until session.ready.
    fake.emit({
      type: "session.opened",
      requestId: "open-gap",
      sessionId: "sess-gap",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    assert.ok(received.some((e) => e.type === "session.opened" && e.sessionId === "sess-gap"));

    // Close arrives in the opened -> ready gap: it must be parked, not dropped or forwarded early.
    await conn.send({ type: "session.close", requestId: "close-gap", sessionId: "sess-gap" });
    assert.equal(fake.sent.some((i) => i.type === "session.close"), false);
    assert.equal(received.some((e) => e.type === "request.completed" && e.requestId === "close-gap"), false);

    // Ready settles the open: the parked close is honored -> auto-close + full cleanup, no leak.
    fake.emit({ type: "session.ready", requestId: "open-gap", sessionId: "sess-gap" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-gap"));
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-gap"));
    await waitFor(() => activePatchFiles.size === 0);
    await waitForFileRemoved(patchPath);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failManagedOpen completes a close parked mid-open and releases reserved patch state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-ff-parked-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const patchDir = join(dir, "patches");
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // First open succeeds and connects the inner so later sends use the non-queued fast path.
    await conn.send(managedOpenInput("open-a", "sess-a", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.sessionId === "sess-a"));
    fake.emit({
      type: "session.opened",
      requestId: "open-a",
      sessionId: "sess-a",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    fake.emit({ type: "session.ready", requestId: "open-a", sessionId: "sess-a" });

    // Sabotage patchDir so the next managed overlay build throws -> failManagedOpen.
    await rm(patchDir, { recursive: true, force: true });
    await writeFile(patchDir, "blocking-file", "utf8");

    // Start open B (fast path) without awaiting yet; it parks at an await inside dispatch. Then park
    // a close for B while it is still opening (before the failure is reached).
    const openBPromise = conn.send(managedOpenInput("open-b", "sess-b", dir));
    await conn.send({ type: "session.close", requestId: "close-b", sessionId: "sess-b" });
    assert.equal(received.some((e) => e.type === "request.completed" && e.requestId === "close-b"), false);
    await openBPromise;

    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-b"));
    // failManagedOpen must complete the parked close (no hang) and never forward an unpatched open.
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-b"));
    assert.equal(fake.sent.some((i) => i.type === "session.open" && i.sessionId === "sess-b"), false);

    // Release session A so no reserved patch state remains.
    fake.emit({ type: "session.closed", sessionId: "sess-a" });
    await waitFor(() => activePatchFiles.size === 0);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("turn attribution: a failure observed before the current turn started cannot flip a completed turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-turn-attr-"));
  let fakeNow = Date.now();
  const proxy = new LocalUpstreamProxy({ now: () => fakeNow });
  const upstream = await import("node:http").then(async ({ createServer }) => {
    const srv = createServer((req, res) => {
      req.resume();
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end(JSON.stringify({ error: { code: "Throttling.RateQuota", message: "stale burst" } }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    return srv;
  });
  try {
    const upPort = (upstream.address() as { port: number }).port;
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      `- id: llm-pi-ai\n  config:\n    providers:\n      tpattr:\n        baseURL: http://127.0.0.1:${upPort}/v1\n`,
      "utf8",
    );
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir,
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({
      type: "session.open",
      requestId: "open-attr",
      sessionId: "sess-attr",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["tpattr","deepseek-v4.1-flash-1017"]',
        settings: {},
        persist: true,
      },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.open"));
    const openSent = fake.sent.find((i) => i.type === "session.open");
    assert.ok(openSent && openSent.type === "session.open");
    const patchJson = JSON.parse(await readFile(openSent.config.env.DSH_ORCH_PATCH_FILE!, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    const proxyTarget = patchRouteProfile(patchJson, "tpattr")?.baseURL ?? "";
    assert.ok(proxyTarget);
    fake.emit({
      type: "session.opened",
      requestId: "open-attr",
      sessionId: "sess-attr",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
    });
    fake.emit({ type: "session.ready", requestId: "open-attr", sessionId: "sess-attr" });

    // Start the current turn: records activeTurnStartedAt and clears the failure cache.
    fake.emit({ type: "session.turn", sessionId: "sess-attr", turnId: "t-attr", state: "started" });
    const turnStartedAt = Date.now();

    // Record a failure whose observedAt is BEFORE the turn started (stale/unrelated) by rewinding the
    // proxy clock. It is recorded after `started`, so it survives the turn-start clear.
    fakeNow = turnStartedAt - 120_000;
    await (await fetch(`${proxyTarget}/chat/completions`, { method: "POST", body: "{}" })).text();
    fakeNow = Date.now();

    // The turn genuinely completes; the stale failure must NOT re-judge it as failed.
    fake.emit({ type: "session.turn", sessionId: "sess-attr", turnId: "t-attr", state: "completed" });
    const settled = received.find(
      (e) => e.type === "session.turn" && e.turnId === "t-attr" && e.state !== "started",
    );
    assert.ok(settled && settled.type === "session.turn");
    assert.equal(settled.state, "completed");

    fake.emit({ type: "session.closed", sessionId: "sess-attr" });
    await conn.close();
  } finally {
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("capability negotiation respects an explicit empty array and keeps session.launch_wrap / request.cancel defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-cap-empty-"));
  const proxy = new LocalUpstreamProxy();
  try {
    assert.ok((DEFAULT_DEFERRED_CAPABILITIES as readonly string[]).includes("session.launch_wrap"));
    assert.ok((DEFAULT_DEFERRED_CAPABILITIES as readonly string[]).includes("request.cancel"));
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async (req: ProviderConnectRequest): Promise<ProviderConnection> => ({
          ...fake.inner,
          capabilities: [...req.capabilities],
        }),
      }),
    });

    // Explicit [] is respected as an empty capability set (no silent full-default fallback).
    const connEmpty = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: [],
    });
    assert.deepEqual(connEmpty.capabilities, []);
    await connEmpty.close();

    // Omitted capabilities (legacy host) still fall back to the full default set.
    const connDefault = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
    } as unknown as ProviderConnectRequest);
    assert.deepEqual(connDefault.capabilities, [...DEFAULT_DEFERRED_CAPABILITIES]);
    await connDefault.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureLauncherFile writes atomically: concurrent upgrades never expose a half-written launcher", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-atomic-"));
  try {
    const launcherPath = join(dir, "nested", "dsh-launcher.mjs");
    let stopReader = false;
    let successfulReads = 0;
    const reader = (async () => {
      // S4 返工 2：先读后查 stop——看到 stop 标志的那轮读取已经完成并计数，保证写入
      // 全部完成后读者至少再完成一次成功读。旧 while(!stopReader) 先查后读：Linux 上
      // 8 个并发写可能快于读者首次 5ms 轮询，stop 置位后读者一次都没读就退出，
      // successfulReads 恒 0 偶发失败（v0.6.0 同样 4/8）。ENOENT 轮不可能看到 stop
      // （stop 仅在全部写完成后置位，而 ENOENT 意味着首个 rename 尚未发生，且读取与
      // stop 检查在同一同步段内），因此循环必然以一次成功读收尾。
      // 核心不变量不变：任何成功读到的内容必须等于完整 launcher（绝不读到半写）。
      for (;;) {
        try {
          const content = await readFile(launcherPath, "utf8");
          assert.equal(content, DSH_LAUNCHER_SOURCE, "reader observed a partial launcher write");
          successfulReads += 1;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (stopReader) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    try {
      const writeWithSharingRetry = async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            await ensureLauncherFile(launcherPath);
            return;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            // Windows may refuse rename while a concurrent reader holds the target open;
            // production recovers on the next connect attempt, so emulate bounded retries here.
            if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < 12) {
              await new Promise((resolve) => setTimeout(resolve, 60));
              continue;
            }
            throw err;
          }
        }
      };
      await Promise.all(Array.from({ length: 8 }, () => writeWithSharingRetry()));
    } finally {
      stopReader = true;
      await reader;
    }
    assert.ok(successfulReads > 0, "reader should have observed the completed launcher");
    assert.equal(await readFile(launcherPath, "utf8"), DSH_LAUNCHER_SOURCE);
    const leftovers = (await readdir(join(dir, "nested"))).filter((f) => f.includes(".tmp-"));
    assert.equal(leftovers.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("launcher propagates child exit codes and diagnoses signal termination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-launcher-exit-"));
  try {
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await ensureLauncherFile(launcherPath);
    const exitScript = join(dir, "exit-7.mjs");
    await writeFile(exitScript, "process.exit(7);\n", "utf8");
    await assert.rejects(
      () => execFileAsync(process.execPath, [launcherPath, process.execPath, exitScript]),
      (err: unknown) => (err as { code?: number }).code === 7,
    );

    if (process.platform !== "win32") {
      // POSIX: SIGTERM to the launcher forwards to the child; the child dies by signal and the
      // launcher must report the signal and exit with 128+signo instead of silently exiting 0/1.
      const sleepScript = join(dir, "sleep.mjs");
      await writeFile(sleepScript, "setTimeout(() => {}, 30000);\n", "utf8");
      const launcher = spawn(process.execPath, [launcherPath, process.execPath, sleepScript], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      launcher.stderr!.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      launcher.kill("SIGTERM");
      const exitInfo = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        launcher.on("close", (code, signal) => resolve({ code, signal }));
      });
      assert.equal(exitInfo.code, 143);
      assert.match(stderr, /terminated by signal SIGTERM/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("generation guard: late session.closed for an auto-closed opening does not tear down a same-id reopened session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-reopen-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // S1 opens and a close is parked mid-opening.
    await conn.send(managedOpenInput("open-s1", "sess-reopen", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-s1"));
    await conn.send({ type: "session.close", requestId: "close-s1", sessionId: "sess-reopen" });

    // S1 reaches ready -> auto-close dispatches session.close and cleans the OLD generation by token.
    fake.emit({ type: "session.ready", requestId: "open-s1", sessionId: "sess-reopen" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-reopen"));
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-s1"));
    await waitFor(() => activePatchFiles.size === 0);

    // 修正 2（CHECKPOINT1-REVIEW，DISPATCH §1F）：S1 的 session.closed 尚未到达时，同 id 的 S2 重开
    // 必须在该会话队列里等待，不得提前向下层发 open——真实 SDK 对已登记 id 再次 open 会同步抛
    // Session already exists（acp-internal/connection.js:199-200,371-372）。先不 await open-s2，验证挂起。
    const s2OpenPromise = conn.send(managedOpenInput("open-s2", "sess-reopen", dir));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-s2"), false);

    // S1 迟到的 session.closed 到达：必须被吞掉（不外发、不拆 S2），并唤醒等待中的 S2 重开。
    fake.emit({ type: "session.closed", sessionId: "sess-reopen" });
    await s2OpenPromise;
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-s2"));
    assert.equal(received.some((e) => e.type === "session.closed" && e.sessionId === "sess-reopen"), false);
    const s2Open = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-s2");
    assert.ok(s2Open && s2Open.type === "session.open");
    const s2PatchPath = s2Open.config.env.DSH_ORCH_PATCH_FILE!;
    assert.ok(s2PatchPath);
    const s2PatchJson = JSON.parse(await readFile(s2PatchPath, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    const s2RouteUrl = patchRouteProfile(s2PatchJson, "tp-ff")?.baseURL ?? "";
    assert.ok(s2RouteUrl);
    fake.emit({ type: "session.ready", requestId: "open-s2", sessionId: "sess-reopen" });
    await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-s2"));
    assert.equal(activePatchFiles.size, 1);

    // S2's patch and proxy route remain fully intact.
    assert.equal(activePatchFiles.size, 1);
    await readFile(s2PatchPath, "utf8"); // throws if the stale close removed it
    const routeRes = await fetch(`${s2RouteUrl}/chat/completions`, { method: "POST", body: "{}" });
    assert.notEqual(routeRes.status, 404); // route still registered, not unregistered by the stale close
    await routeRes.text();

    // S2 still accepts an in-place configure forwarded to the inner SDK (session fully usable).
    await conn.send({
      type: "session.configure",
      requestId: "cfg-s2",
      sessionId: "sess-reopen",
      changes: { thinkingOption: "high" },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-s2"));
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "cfg-s2"), false);

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("in-place configure to a supplier hot-added after open is rejected locally without forwarding to inner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-hot-supplier-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir); // registers supplier A = "tp-ff"
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // Open with supplier A and reach ready: registeredSuppliers is frozen to { "tp-ff" }.
    await conn.send(managedOpenInput("open-hot", "sess-hot", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-hot"));
    fake.emit({ type: "session.ready", requestId: "open-hot", sessionId: "sess-hot" });
    await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-hot"));

    // Hot-add supplier B to the store AFTER the session opened.
    const modelB = inferModelDefaults("deepseek-v4.1-flash-1017");
    await store.upsertSupplier({
      supplier: {
        id: "tp-hot-added",
        displayName: "Hot Added",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://hot.invalid/v1",
        compatPreset: "deepseek_official",
        compat: compatForPreset("deepseek_official"),
        headers: {},
        models: [
          {
            id: modelB.id,
            name: modelB.name,
            contextWindow: modelB.contextWindow,
            maxTokens: modelB.maxTokens,
            input: modelB.input,
            reasoningEfforts: modelB.reasoningEfforts,
          },
        ],
      },
      apiKey: "sk-hot-test",
    });

    // In-place configure to supplier B must be rejected locally and never forwarded to the inner SDK.
    const sentBefore = fake.sent.length;
    await conn.send({
      type: "session.configure",
      requestId: "cfg-hot",
      sessionId: "sess-hot",
      changes: { model: '["tp-hot-added","deepseek-v4.1-flash-1017"]' },
    });
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "cfg-hot"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "cfg-hot");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /未注册供应商 "tp-hot-added"/);
    assert.equal(fake.sent.length, sentBefore);
    assert.equal(fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-hot"), false);

    // A legitimate switch to an already-registered supplier (A) still forwards: no over-blocking.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-ok",
      sessionId: "sess-hot",
      changes: { model: '["tp-ff","deepseek-v4.1-flash-1017"]' },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-ok"));
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "cfg-ok"), false);

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("in-place configure with a plain model id on a managed session is not misrejected as supplier \"default\"", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-plain-model-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir); // registers supplier "tp-ff"
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // Managed session reaches ready: registeredSuppliers is frozen to { "tp-ff" }.
    await conn.send(managedOpenInput("open-plain", "sess-plain", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-plain"));
    fake.emit({ type: "session.ready", requestId: "open-plain", sessionId: "sess-plain" });
    await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-plain"));

    // A plain (non-tuple) model id carries no explicit supplier: the hot-add guard must not misread
    // parseDshModelEntry's "default" fallback as an unregistered supplier and reject the configure.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-plain",
      sessionId: "sess-plain",
      changes: { model: "deepseek-v4.1-flash-1017" },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-plain"));
    const forwarded = fake.sent.find((i) => i.type === "session.configure" && i.requestId === "cfg-plain");
    assert.ok(forwarded && forwarded.type === "session.configure");
    assert.equal(forwarded.changes.model, "deepseek-v4.1-flash-1017");
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "cfg-plain"), false);

    // The successful response still flows back to the host untouched.
    fake.emit({ type: "request.completed", requestId: "cfg-plain" });
    await waitFor(() => received.some((e) => e.type === "request.completed" && e.requestId === "cfg-plain"));

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy session opened before managed suppliers existed rejects in-place switch to a hot-added managed supplier", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-legacy-hot-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    // Empty store: no active managed suppliers at open time -> the session opens in legacy mode
    // (registeredSuppliers === null). dshHome points at an empty temp dir, never the real ~/.dsh.
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    assert.equal(store.hasActiveManagedSuppliers(), false);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send({
      type: "session.open",
      requestId: "open-legacy",
      sessionId: "sess-legacy",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: "deepseek-v4.1-flash-1017",
        settings: {},
        persist: true,
      },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-legacy"));
    fake.emit({ type: "session.ready", requestId: "open-legacy", sessionId: "sess-legacy" });
    await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-legacy"));

    // Plain model id on the legacy session passes through before any managed supplier exists.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-legacy-plain",
      sessionId: "sess-legacy",
      changes: { model: "deepseek-v4.1-flash-1017" },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-legacy-plain"));
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "cfg-legacy-plain"), false);

    // Hot-add an enabled managed supplier AFTER the legacy session opened.
    const model = inferModelDefaults("qwen4-max");
    await store.upsertSupplier({
      supplier: {
        id: "tp-hot",
        displayName: "Hot Managed",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://hot.invalid/v1",
        compatPreset: "qwen_compat",
        compat: compatForPreset("qwen_compat"),
        headers: {},
        models: [
          {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            reasoningEfforts: model.reasoningEfforts,
          },
        ],
      },
      apiKey: "sk-hot-test",
    });
    assert.equal(store.hasActiveManagedSuppliers(), true);

    // In-place switch to the hot-added managed tuple must fail locally, never reach the inner SDK.
    const sentBefore = fake.sent.length;
    await conn.send({
      type: "session.configure",
      requestId: "cfg-legacy-hot",
      sessionId: "sess-legacy",
      changes: { model: '["tp-hot","qwen4-max"]' },
    });
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "cfg-legacy-hot"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "cfg-legacy-hot");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /旧版配置启动/);
    assert.match(failed.error.message, /托管供应商 "tp-hot"/);
    assert.equal(fake.sent.length, sentBefore);
    assert.equal(fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-legacy-hot"), false);

    // Plain id still passes after the hot-add: the guard keys off explicit tuples only.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-legacy-plain-2",
      sessionId: "sess-legacy",
      changes: { model: "deepseek-v4.1-flash-1017" },
    });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-legacy-plain-2"));
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "cfg-legacy-plain-2"), false);

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-close request.failed rolls back the pending count: same-id reopen closes cleanly with session.closed forwarded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-auto-close-rollback-"));
  const proxy = new LocalUpstreamProxy();
  const activePatchFiles = new Set<string>();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // G1 opens, a close is parked mid-opening, ready triggers the internal auto-close.
    await conn.send(managedOpenInput("open-rb-1", "sess-rollback", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-rb-1"));
    await conn.send({ type: "session.close", requestId: "close-rb-1", sessionId: "sess-rollback" });
    fake.emit({ type: "session.ready", requestId: "open-rb-1", sessionId: "sess-rollback" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-rollback"));
    const autoClose = fake.sent.find((i) => i.type === "session.close" && i.sessionId === "sess-rollback");
    assert.ok(autoClose && autoClose.type === "session.close");
    const autoCloseRequestId = autoClose.requestId;
    assert.ok(autoCloseRequestId.startsWith("dsh-orch-auto-close-"));
    assert.ok(received.some((e) => e.type === "request.completed" && e.requestId === "close-rb-1"));
    await waitFor(() => activePatchFiles.size === 0);

    // The inner SDK asynchronously FAILS the internal close: the host must never see that failure,
    // and the expected late-close count must be rolled back (no session.closed will ever arrive).
    fake.emit({
      type: "request.failed",
      requestId: autoCloseRequestId,
      error: { message: "Unknown session" },
    });
    fake.emit({ type: "request.completed", requestId: "rb-external-flush" });
    await waitFor(() => received.some((e) => e.type === "request.completed" && e.requestId === "rb-external-flush"));
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === autoCloseRequestId), false);

    // G2 reopens with the SAME sessionId and reaches ready (a new generation / routeToken).
    await conn.send(managedOpenInput("open-rb-2", "sess-rollback", dir));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-rb-2"));
    const g2Open = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-rb-2");
    assert.ok(g2Open && g2Open.type === "session.open");
    const g2PatchPath = g2Open.config.env.DSH_ORCH_PATCH_FILE!;
    assert.ok(g2PatchPath);
    const g2PatchJson = JSON.parse(await readFile(g2PatchPath, "utf8")) as Array<{
      config?: { providers?: Record<string, { baseURL?: string }> };
    }>;
    const g2RouteUrl = patchRouteProfile(g2PatchJson, "tp-ff")?.baseURL ?? "";
    assert.ok(g2RouteUrl);
    fake.emit({ type: "session.ready", requestId: "open-rb-2", sessionId: "sess-rollback" });
    await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-rb-2"));
    assert.equal(activePatchFiles.size, 1);

    // A normal close on the settled G2 session goes straight to the inner SDK.
    await conn.send({ type: "session.close", requestId: "close-rb-2", sessionId: "sess-rollback" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.requestId === "close-rb-2"));
    fake.emit({ type: "request.completed", requestId: "close-rb-2" });
    fake.emit({ type: "session.closed", sessionId: "sess-rollback" });

    // The REAL session.closed must reach the host (not swallowed by a leaked auto-close count)
    // and the new generation must be fully cleaned up: patch removed, proxy route unregistered.
    await waitFor(() => received.some((e) => e.type === "session.closed" && e.sessionId === "sess-rollback"));
    await waitFor(() => activePatchFiles.size === 0);
    await waitForFileRemoved(g2PatchPath);
    const routeRes = await fetch(`${g2RouteUrl}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(routeRes.status, 404);
    await routeRes.text();

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

class RecordingProxy extends LocalUpstreamProxy {
  readonly registeredTokens: string[] = [];
  override registerSessionRoutes(
    routeToken: string,
    sessionId: string,
    routes: ReadonlyMap<string, string | UpstreamRouteConfig>,
  ): void {
    this.registeredTokens.push(routeToken);
    super.registerSessionRoutes(routeToken, sessionId, routes);
  }
}

const withGateTimeout = <T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`gate timeout: ${label}`)), ms);
      timer.unref?.();
    }),
  ]);

test("session.open: close() during ensureStarted suspension aborts without patch, routes, or inner send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-close-start-"));
  const activePatchFiles = new Set<string>();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let signalEntered!: () => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  let signalFinished!: () => void;
  const finished = new Promise<void>((resolve) => { signalFinished = resolve; });
  class GatedStartProxy extends RecordingProxy {
    override async ensureStarted(): Promise<{ port: number; baseUrl: string }> {
      signalEntered();
      await gate;
      try {
        return await super.ensureStarted();
      } finally {
        signalFinished();
      }
    }
  }
  const proxy = new GatedStartProxy();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    await conn.send(managedOpenInput("open-close-1", "sess-close-1", dir));
    await withGateTimeout(entered, "ensureStarted entered");
    await conn.close();
    releaseGate();
    await withGateTimeout(finished, "ensureStarted finished");
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 恢复后必须干净结束：不写补丁、不注册路由、不发 innerConn.send、无残留事件。
    assert.equal(fake.sent.length, 0);
    assert.equal(activePatchFiles.size, 0);
    assert.equal(proxy.registeredTokens.length, 0);
    assert.equal(received.some((e) => e.type === "session.opened" || e.type === "session.ready"), false);
    const leftover = await readdir(join(dir, "patches")).catch(() => [] as string[]);
    assert.equal(leftover.length, 0);
  } finally {
    releaseGate();
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("session.open: close() during ensureLoaded suspension releases reserved patch state without routes or inner send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-close-load-"));
  const activePatchFiles = new Set<string>();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let signalEntered!: () => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  let signalFinished!: () => void;
  const finished = new Promise<void>((resolve) => { signalFinished = resolve; });
  class GatedLoadStore extends SupplierStore {
    gate: Promise<void> | null = null;
    override async ensureLoaded(): Promise<void> {
      if (this.gate) {
        signalEntered();
        await this.gate;
        try {
          await super.ensureLoaded();
        } finally {
          signalFinished();
        }
        return;
      }
      await super.ensureLoaded();
    }
  }
  const proxy = new RecordingProxy();
  try {
    const store = new GatedLoadStore({
      providersFilePath: join(dir, "tp-ff-providers.json"),
      secretsFilePath: join(dir, "tp-ff-secrets.json"),
    });
    await store.load();
    const model = inferModelDefaults("deepseek-v4.1-flash-1017");
    await store.upsertSupplier({
      supplier: {
        id: "tp-ff",
        displayName: "Managed CloseLoad",
        enabled: true,
        api: "openai-completions",
        baseURL: "https://ff.invalid/v1",
        compatPreset: "deepseek_official",
        compat: compatForPreset("deepseek_official"),
        headers: {},
        models: [
          {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            reasoningEfforts: model.reasoningEfforts,
          },
        ],
      },
      apiKey: "sk-ff-test",
    });

    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    // connect() 自身会调用 ensureLoaded：门控必须在其后设置，只拦截 session.open 内的那次。
    store.gate = gate;
    await conn.send(managedOpenInput("open-close-2", "sess-close-2", dir));
    await withGateTimeout(entered, "ensureLoaded entered");
    // 挂起期间补丁占位已登记；close() 后恢复必须将其释放。
    assert.equal(activePatchFiles.size, 1);
    await conn.close();
    releaseGate();
    await withGateTimeout(finished, "ensureLoaded finished");
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(fake.sent.length, 0);
    assert.equal(activePatchFiles.size, 0);
    assert.equal(proxy.registeredTokens.length, 0);
    assert.equal(received.some((e) => e.type === "session.opened" || e.type === "session.ready"), false);
    const leftover = await readdir(join(dir, "patches")).catch(() => [] as string[]);
    assert.equal(leftover.length, 0);
  } finally {
    releaseGate();
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 派单 J（TASK-J）Layer A：临时业务会话兜底自清理
// （persist:false 且非恢复；终态点触发；绝不触碰持久化/恢复会话与 workspace.json）
// ---------------------------------------------------------------------------

const EPHEMERAL_NATIVE_ID = "6ef5b124-897a-47b2-bef5-5ce7d02e94ab";
const EPHEMERAL_RESUME_ID = "2b7e51e9-8263-4f40-8cd1-79b0781197f9";
const EPHEMERAL_SURVIVOR_ID = "4e19754e-86b5-4e8d-894a-928886ec5378";
const EPHEMERAL_WORKSPACE_BYTES = Buffer.from('{"workspaces":[{"id":"ws-keep"}],"version":7}\n', "utf8");

/** Platform-aware env presence: Windows keys are case-insensitive, POSIX keys are exact. */
const envHasKey = (env: Readonly<Record<string, string>>, key: string): boolean => {
  if (process.platform !== "win32") return env[key] !== undefined;
  const lower = key.toLowerCase();
  return Object.keys(env).some((k) => k.toLowerCase() === lower);
};

const waitForPathRemoved = async (target: string, timeoutMs = 4000): Promise<void> => {
  const start = Date.now();
  while (existsSync(target)) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitForPathRemoved: still exists: ${target}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

interface EphemeralVictimFixture {
  victimDir: string;
  projcacheJson: string;
  projcacheTmp: string;
  survivorDir: string;
  workspaceJsonPath: string;
}

const makeEphemeralVictim = async (dshHome: string, id: string): Promise<EphemeralVictimFixture> => {
  const victimDir = join(dshHome, "sessions", "--E-work-proj--", id);
  await mkdir(victimDir, { recursive: true });
  await writeFile(join(victimDir, "session.v4.jsonl.zstd"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
  const survivorDir = join(dshHome, "sessions", "--E-work-proj--", EPHEMERAL_SURVIVOR_ID);
  await mkdir(survivorDir, { recursive: true });
  await writeFile(join(survivorDir, "session.v4.jsonl.zstd"), "keep-me");
  const projcacheDir = join(dshHome, "storages", "session_projcache", "sessions");
  await mkdir(projcacheDir, { recursive: true });
  const projcacheJson = join(projcacheDir, `${id}.json`);
  const projcacheTmp = join(projcacheDir, `.${id}.tmp`);
  await writeFile(projcacheJson, '{"headerOnly":true}');
  await writeFile(projcacheTmp, '{"headerOnly":true}');
  const workspaceJsonPath = join(dshHome, "storages", "workspace.json");
  await writeFile(workspaceJsonPath, EPHEMERAL_WORKSPACE_BYTES);
  return { victimDir, projcacheJson, projcacheTmp, survivorDir, workspaceJsonPath };
};

const assertEphemeralVictimIntact = async (fx: EphemeralVictimFixture): Promise<void> => {
  assert.ok(existsSync(join(fx.victimDir, "session.v4.jsonl.zstd")), "victim transcript must survive");
  assert.ok(existsSync(fx.projcacheJson));
  assert.ok(existsSync(fx.projcacheTmp));
  assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")));
  assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), EPHEMERAL_WORKSPACE_BYTES), 0);
};

const assertEphemeralVictimCleaned = async (fx: EphemeralVictimFixture): Promise<void> => {
  await waitForPathRemoved(fx.victimDir);
  await waitForPathRemoved(fx.projcacheJson);
  await waitForPathRemoved(fx.projcacheTmp);
  assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")), "unrelated persisted session must survive");
  assert.equal(
    Buffer.compare(await readFile(fx.workspaceJsonPath), EPHEMERAL_WORKSPACE_BYTES),
    0,
    "workspace.json bytes must be identical",
  );
};

const ephemeralOpenInput = (
  requestId: string,
  sessionId: string,
  cwd: string,
  options?: {
    persist?: boolean;
    persistence?: { version: number; data: { sessionId: string } };
    env?: Record<string, string>;
  },
): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  ...(options?.persistence ? { persistence: options.persistence } : {}),
  config: {
    cwd,
    env: options?.env ?? {},
    mcpServers: {},
    settings: {},
    persist: options?.persist ?? false,
  },
});

const ephemeralOpened = (requestId: string, sessionId: string, cwd: string, nativeId: string | null): ProviderEvent => ({
  type: "session.opened",
  requestId,
  sessionId,
  capabilities: ["prompt.message"],
  restoration: "core",
  cwd,
  ...(nativeId ? { persistence: { version: 1, data: { sessionId: nativeId } } } : {}),
});

const makeEphemeralProvider = (options: {
  proxy: LocalUpstreamProxy;
  dshHome: string;
  patchDir: string;
  fake: FakeInner;
  onConnect?: (req: ProviderConnectRequest) => void;
  openSendThrows?: boolean;
}) =>
  createManagedDshProvider({
    proxy: options.proxy,
    dshHome: options.dshHome,
    patchDir: options.patchDir,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DSH",
      connect: async (req: ProviderConnectRequest): Promise<ProviderConnection> => {
        options.onConnect?.(req);
        if (options.openSendThrows) {
          return {
            ...options.fake.inner,
            send: async (input: ProviderInput) => {
              if (input.type === "session.open") throw new Error("synthetic open dispatch failure");
              await options.fake.inner.send(input);
            },
          };
        }
        return options.fake.inner;
      },
    }),
  });

test("Layer A: wrappedLaunch.env always carries DSH_ORCH_EPHEMERAL_PROBE=1 and strips residual ephemeral flags (any casing)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-env-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fake = makeFakeInner();
    const captured: { env: Record<string, string> | null } = { env: null };
    const provider = makeEphemeralProvider({
      proxy,
      dshHome,
      patchDir: join(dir, "patches"),
      fake,
      onConnect: (req) => {
        captured.env = req.launch?.env ?? null;
      },
    });
    const staleEnv: Record<string, string> = { DSH_ORCH_EPHEMERAL_SESSION: "1" };
    if (process.platform === "win32") staleEnv.Dsh_Orch_Ephemeral_Probe = "stale";
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: staleEnv },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const launchEnv = captured.env;
    assert.ok(launchEnv, "base connect must receive wrappedLaunch.env");
    assert.equal(launchEnv.DSH_ORCH_EPHEMERAL_PROBE, "1");
    assert.equal(envHasKey(launchEnv, "DSH_ORCH_EPHEMERAL_SESSION"), false, "residual session flag must be stripped");
    if (process.platform === "win32") {
      assert.equal(
        Object.keys(launchEnv).filter((k) => k.toLowerCase() === "dsh_orch_ephemeral_probe").length,
        1,
        "exactly one canonical probe key after mixed-case stripping",
      );
    }
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: persistent session.open explicitly neutralizes both ephemeral flags to 0 on the managed AND no-patch fallback paths", async () => {
  const staleEnv: Record<string, string> = {
    DSH_ORCH_EPHEMERAL_PROBE: "1",
    DSH_ORCH_EPHEMERAL_SESSION: "1",
    KEEP_ME: "1",
  };
  if (process.platform === "win32") staleEnv.Dsh_Orch_Ephemeral_Session = "1";

  // Managed path (live proxy + patch overlay).
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-persist-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-p", "sess-p", dir, { persist: true, env: staleEnv }));
    const sent = fake.sent.find((m) => m.type === "session.open");
    assert.ok(sent && sent.type === "session.open");
    // TASK-J2: the SDK merge ({...launch.env, ...config.env}) is override-only, so the
    // session env must carry EXPLICIT "0" values — a deleted key would inherit PROBE="1".
    assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_PROBE, "0");
    assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_SESSION, "0");
    assert.equal(sent.config.env.DSH_ORCH_ALLOW_PROBE_IMAGE, "0", "session launches never boost probe image capability");
    if (process.platform === "win32") {
      for (const key of ["dsh_orch_ephemeral_probe", "dsh_orch_ephemeral_session", "dsh_orch_allow_probe_image"]) {
        assert.equal(Object.keys(sent.config.env).filter((k) => k.toLowerCase() === key).length, 1, `exactly one canonical key: ${key}`);
      }
    }
    assert.equal(sent.config.env.KEEP_ME, "1");
    assert.ok(sent.config.env.DSH_ORCH_PATCH_FILE, "managed path keeps its patch overlay");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }

  // No-patch direct fallback (proxy already closed): persistent, flag-free, patch-free.
  const dir2 = await mkdtemp(join(tmpdir(), "dsh-managed-eph-fallback-"));
  const closedProxy = new LocalUpstreamProxy();
  await closedProxy.close();
  try {
    const dshHome = join(dir2, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy: closedProxy, dshHome, patchDir: join(dir2, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-f", "sess-f", dir2, { persist: true, env: staleEnv }));
    const sent = fake.sent.find((m) => m.type === "session.open");
    assert.ok(sent && sent.type === "session.open");
    assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_PROBE, "0", "fallback must explicitly override the connection-level probe flag");
    assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_SESSION, "0");
    assert.equal(sent.config.env.DSH_ORCH_ALLOW_PROBE_IMAGE, "0");
    assert.equal(sent.config.env.DSH_ORCH_PATCH_FILE, undefined);
    assert.equal(sent.config.env.KEEP_ME, "1");
    await conn.close();
  } finally {
    await closedProxy.close().catch(() => undefined);
    await rm(dir2, { recursive: true, force: true });
  }
});

test("Layer A: persist:false without persistence injects DSH_ORCH_EPHEMERAL_SESSION=1 (managed and fallback)", async () => {
  for (const mode of ["managed", "fallback"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-managed-eph-inject-${mode}-`));
    const proxy = new LocalUpstreamProxy();
    if (mode === "fallback") await proxy.close();
    try {
      const dshHome = join(dir, ".dsh");
      await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
      const fake = makeFakeInner();
      const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
      const conn = await provider.connect({
        launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
        versions: [1],
        capabilities: ["prompt.message"],
      });
      await conn.send(ephemeralOpenInput("open-e", "sess-e", dir));
      const sent = fake.sent.find((m) => m.type === "session.open");
      assert.ok(sent && sent.type === "session.open");
      assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_SESSION, "1", `${mode}: ephemeral session flag injected`);
      assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_PROBE, "0", `${mode}: probe flag explicitly off per-session`);
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("Layer A: a resume carrying persistence is NEVER ephemeral even with persist:false — no flag, no cleanup, ever", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-resume-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_RESUME_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(
      ephemeralOpenInput("open-r", "sess-r", dir, {
        persist: false,
        persistence: { version: 1, data: { sessionId: EPHEMERAL_RESUME_ID } },
      }),
    );
    const sent = fake.sent.find((m) => m.type === "session.open");
    assert.ok(sent && sent.type === "session.open");
    assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_SESSION, "0", "resume must not be flagged ephemeral");
    assert.equal(sent.config.env.DSH_ORCH_EPHEMERAL_PROBE, "0");
    fake.emit(ephemeralOpened("open-r", "sess-r", dir, EPHEMERAL_RESUME_ID));
    fake.emit({ type: "session.ready", requestId: "open-r", sessionId: "sess-r" });
    fake.emit({ type: "session.closed", sessionId: "sess-r" });
    await new Promise((r) => setTimeout(r, 80));
    await assertEphemeralVictimIntact(fx);
    await conn.close();
    await new Promise((r) => setTimeout(r, 40));
    await assertEphemeralVictimIntact(fx);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: session.opened caches the native id; session.closed triggers cleanup — never while the session is open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-closed-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-c", "sess-c", dir));
    fake.emit(ephemeralOpened("open-c", "sess-c", dir, EPHEMERAL_NATIVE_ID));
    fake.emit({ type: "session.ready", requestId: "open-c", sessionId: "sess-c" });
    await new Promise((r) => setTimeout(r, 60));
    await assertEphemeralVictimIntact(fx); // open session: absolutely no early cleanup
    fake.emit({ type: "session.closed", sessionId: "sess-c" });
    await assertEphemeralVictimCleaned(fx);
    // A duplicate late closed event is swallowed and never deletes twice.
    fake.emit({ type: "session.closed", sessionId: "sess-c" });
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: session.runtime_failed triggers ephemeral cleanup at the terminal point", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-runtime-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-rt", "sess-rt", dir));
    fake.emit(ephemeralOpened("open-rt", "sess-rt", dir, EPHEMERAL_NATIVE_ID));
    fake.emit({ type: "session.ready", requestId: "open-rt", sessionId: "sess-rt" });
    fake.emit({ type: "session.runtime_failed", sessionId: "sess-rt", error: { message: "runtime crashed" } });
    await assertEphemeralVictimCleaned(fx);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: a late request.failed for the open request cleans the captured ephemeral native session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-openfail-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-lf", "sess-lf", dir));
    // opened arrived (native id captured) but the open request then fails before ready.
    fake.emit(ephemeralOpened("open-lf", "sess-lf", dir, EPHEMERAL_NATIVE_ID));
    fake.emit({ type: "request.failed", requestId: "open-lf", error: { message: "late open failure" } });
    await assertEphemeralVictimCleaned(fx);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: close() sweeps still-registered ephemeral generations after inner close and waits (bounded) for cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-close-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-cl", "sess-cl", dir));
    fake.emit(ephemeralOpened("open-cl", "sess-cl", dir, EPHEMERAL_NATIVE_ID));
    // No ready / closed events: the generation is still registered when close() lands.
    await assertEphemeralVictimIntact(fx);
    await conn.close();
    // close() awaited the bounded pendingCleanups window: the victim is already gone.
    assert.equal(existsSync(fx.victimDir), false);
    assert.equal(existsSync(fx.projcacheJson), false);
    assert.equal(existsSync(fx.projcacheTmp), false);
    assert.ok(existsSync(join(fx.survivorDir, "session.v4.jsonl.zstd")));
    assert.equal(Buffer.compare(await readFile(fx.workspaceJsonPath), EPHEMERAL_WORKSPACE_BYTES), 0);
    assert.equal(fake.closeCount(), 1, "inner connection closed exactly once");
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: startAutoClose NEVER cleans early — cleanup waits for the confirming session.closed (ready-driven and timer-driven)", async () => {
  // Scenario 1: close parked during opening, released at session.ready → startAutoClose.
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-autoclose-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-ac", "sess-ac", dir));
    await conn.send({ type: "session.close", requestId: "close-ac", sessionId: "sess-ac" });
    fake.emit(ephemeralOpened("open-ac", "sess-ac", dir, EPHEMERAL_NATIVE_ID));
    fake.emit({ type: "session.ready", requestId: "open-ac", sessionId: "sess-ac" });
    // startAutoClose ran synchronously at ready; the inner close was dispatched...
    assert.ok(fake.sent.some((m) => m.type === "session.close" && m.sessionId === "sess-ac"));
    await new Promise((r) => setTimeout(r, 80));
    // ...but the child has NOT confirmed exit: residue must still be untouched.
    await assertEphemeralVictimIntact(fx);
    fake.emit({ type: "session.closed", sessionId: "sess-ac" });
    await assertEphemeralVictimCleaned(fx);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }

  // Scenario 2: opened-stage fallback timer (50ms) drives startAutoClose without ready.
  const dir2 = await mkdtemp(join(tmpdir(), "dsh-managed-eph-autoclose-timer-"));
  const proxy2 = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir2, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy: proxy2, dshHome, patchDir: join(dir2, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-ac2", "sess-ac2", dir2));
    await conn.send({ type: "session.close", requestId: "close-ac2", sessionId: "sess-ac2" });
    fake.emit(ephemeralOpened("open-ac2", "sess-ac2", dir2, EPHEMERAL_NATIVE_ID));
    await waitFor(() => fake.sent.some((m) => m.type === "session.close" && m.sessionId === "sess-ac2")); // fallback timer fired → startAutoClose
    assert.ok(fake.sent.some((m) => m.type === "session.close" && m.sessionId === "sess-ac2"));
    await assertEphemeralVictimIntact(fx); // still no early cleanup
    fake.emit({ type: "session.closed", sessionId: "sess-ac2" });
    await assertEphemeralVictimCleaned(fx);
    await conn.close();
  } finally {
    await proxy2.close();
    await rm(dir2, { recursive: true, force: true });
  }
});

test("Layer A: open dispatch failure settles honestly; without a captured native id nothing is deleted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-dispatch-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake, openSendThrows: true });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    await conn.send(ephemeralOpenInput("open-df", "sess-df", dir));
    assert.ok(
      received.some((e) => e.type === "request.failed" && e.requestId === "open-df"),
      "dispatch failure must settle the open request as failed",
    );
    await new Promise((r) => setTimeout(r, 60));
    // session.opened never arrived → no native id → fail-closed: nothing deleted.
    await assertEphemeralVictimIntact(fx);
    await conn.close();
    await assertEphemeralVictimIntact(fx);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.7.2 regression: providerOptions containing ONLY auto_accept never leaks into the inner open config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-aa-only-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir: join(dir, "patches"),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => fake.inner,
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    // Exactly the reported leak shape: providerOptions carries ONLY auto_accept, so the
    // stripped remainder is undefined and must not re-introduce the original record.
    await conn.send({
      type: "session.open",
      requestId: "open-aa-only",
      sessionId: "sess-aa-only",
      history: "skip",
      config: {
        cwd: dir,
        env: {},
        mcpServers: {},
        model: '["supplier-a","deepseek-v4.1-flash-1017"]',
        settings: { auto_accept: true },
        providerOptions: { auto_accept: true },
        persist: true,
      },
    });
    const forwarded = fake.sent.find((i) => i.type === "session.open");
    assert.ok(forwarded && forwarded.type === "session.open");
    assert.equal(Object.hasOwn(forwarded.config, "providerOptions"), false);
    assert.equal(Object.hasOwn(forwarded.config.settings, "auto_accept"), false);
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.7.2: transformer.configure gates setting targets against plugin-managed/malformed/undeclared keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-setting-gate-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fake = makeFakeInner();
    let capturedOptions: RunAcpProviderOptions | undefined;
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir: join(dir, "patches"),
      createBaseProvider: (opts) => {
        capturedOptions = opts;
        return { id: "dsh-managed", label: "DSH", connect: async () => fake.inner };
      },
    });
    await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const transformer = capturedOptions?.transformers?.[0];
    assert.ok(transformer?.configure);

    const applied: unknown[] = [];
    const makeContext = (declared: Record<string, unknown>, readThrows = false) => ({
      sessionId: "sess-gate",
      config: {
        read: async () => {
          if (readThrows) throw new Error("config read failed");
          return declared;
        },
        set: async () => undefined,
      },
      request: async () => null,
      catalog: () => ({ models: [], modes: [] }),
      apply: async (change: unknown) => {
        applied.push(change);
      },
    });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      // The exact reported malformed key must be swallowed without touching the inner ACP.
      assert.equal(
        await transformer.configure({ target: "setting", id: 'auto_accept"', value: true }, makeContext({}) as never),
        "handled",
      );
      // Plugin-managed canonical key and whitespace/quote variants are equally blocked.
      assert.equal(
        await transformer.configure({ target: "setting", id: "auto_accept", value: true }, makeContext({}) as never),
        "handled",
      );
      assert.equal(
        await transformer.configure({ target: "setting", id: " auto_accept ", value: true }, makeContext({}) as never),
        "handled",
      );
      // Undeclared keys never reach setSessionConfigOption (dsh-acp declares no native settings).
      assert.equal(
        await transformer.configure({ target: "setting", id: "mystery_flag", value: true }, makeContext({}) as never),
        "handled",
      );
      // A read failure fails closed instead of forwarding an unverifiable key.
      assert.equal(
        await transformer.configure({ target: "setting", id: "declared_flag", value: true }, makeContext({}, true) as never),
        "handled",
      );
      // A legitimately declared dsh-acp setting still passes through untouched.
      assert.equal(
        await transformer.configure(
          { target: "setting", id: "declared_flag", value: true },
          makeContext({ declared_flag: false }) as never,
        ),
        "pass",
      );
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(applied.length, 0);
    assert.ok(warnings.length >= 5, "each ignored setting change logs one sanitized warning");
    assert.ok(warnings.every((w) => !w.includes('auto_accept"')), "warnings must not echo the raw malformed key");
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.7.2: auto-approved permissions never broadcast a ghost permission_resolved; explicit toolPolicy defers to the host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-ghost-perm-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fake = makeFakeInner();
    const provider = createManagedDshProvider({
      proxy,
      dshHome,
      patchDir: join(dir, "patches"),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));

    const openSession = async (sessionId: string, requestId: string, extraConfig?: Partial<ProviderSessionConfig>) => {
      await conn.send({
        type: "session.open",
        requestId,
        sessionId,
        history: "skip",
        config: {
          cwd: dir,
          env: {},
          mcpServers: {},
          model: '["supplier-a","deepseek-v4.1-flash-1017"]',
          settings: {},
          providerOptions: { auto_accept: true },
          persist: true,
          ...extraConfig,
        },
      });
      fake.emit({
        type: "session.opened",
        requestId,
        sessionId,
        capabilities: ["prompt.message"],
        restoration: "core",
        cwd: dir,
      });
      fake.emit({ type: "session.ready", requestId, sessionId });
    };
    const permissionEvent = (sessionId: string, permissionId: string): ProviderEvent => ({
      type: "session.permission",
      sessionId,
      request: {
        id: permissionId,
        name: "shell",
        kind: "tool",
        actions: [
          { id: "allow-once", label: "Allow once", behavior: "allow" },
          { id: "reject", label: "Reject", behavior: "deny" },
        ],
      },
    });

    // 1. Normal auto_accept full-auto run: permission swallowed, approval sent inward.
    await openSession("sess-ghost", "open-ghost");
    fake.emit(permissionEvent("sess-ghost", "perm-g1"));
    await waitFor(() => fake.sent.some((i) => i.type === "session.permission" && i.permissionId === "perm-g1"));
    assert.equal(received.some((e) => e.type === "session.permission"), false);

    // 2. The paired inner resolution must NOT be broadcast (ghost fix).
    fake.emit({ type: "session.permission_resolved", sessionId: "sess-ghost", permissionId: "perm-g1" });
    assert.equal(received.some((e) => e.type === "session.permission_resolved"), false);

    // 3. A resolution for a host-visible permission still passes through.
    await conn.send({
      type: "session.configure",
      requestId: "cfg-ghost-off",
      sessionId: "sess-ghost",
      changes: { providerOptions: { auto_accept: false } },
    });
    fake.emit(permissionEvent("sess-ghost", "perm-g2"));
    assert.ok(received.some((e) => e.type === "session.permission" && e.request.id === "perm-g2"));
    fake.emit({ type: "session.permission_resolved", sessionId: "sess-ghost", permissionId: "perm-g2" });
    assert.ok(
      received.some((e) => e.type === "session.permission_resolved" && e.permissionId === "perm-g2"),
      "host-visible permission resolutions keep their pairing",
    );

    // 4. Close clears the auto-approval bookkeeping: after a same-id reopen, a late resolution
    //    carrying the OLD generation's auto-approved id is forwarded, never silently swallowed.
    await conn.send({ type: "session.close", requestId: "close-ghost", sessionId: "sess-ghost" });
    fake.emit({ type: "session.closed", sessionId: "sess-ghost" });
    await openSession("sess-ghost", "open-ghost-2");
    fake.emit({ type: "session.permission_resolved", sessionId: "sess-ghost", permissionId: "perm-g1" });
    assert.ok(
      received.some((e) => e.type === "session.permission_resolved" && e.permissionId === "perm-g1"),
      "a stale auto-approved id from a closed generation must not swallow a new resolution",
    );

    // 5. Explicit toolPolicy boundary: even with auto_accept:true the wrapper does not swallow
    //    permissions internally — the Daemon keeps its toolPolicy decision authority.
    await openSession("sess-policy", "open-policy", { toolPolicy: { preapproved: [] } });
    const sentBeforePolicyPerm = fake.sent.length;
    fake.emit(permissionEvent("sess-policy", "perm-p1"));
    assert.ok(
      received.some((e) => e.type === "session.permission" && e.request.id === "perm-p1"),
      "explicit toolPolicy sessions forward permissions to the host",
    );
    assert.equal(
      fake.sent.slice(sentBeforePolicyPerm).some((i) => i.type === "session.permission"),
      false,
      "no internal auto-approval when an explicit toolPolicy is present",
    );

    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Layer A: an unsafe native id in session.opened persistence disables cleanup (fail-closed)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-eph-unsafe-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    await writeSupplierPatch(dshHome, "supplier-a", "https://up1.invalid/v1");
    const fx = await makeEphemeralVictim(dshHome, EPHEMERAL_NATIVE_ID);
    const fake = makeFakeInner();
    const provider = makeEphemeralProvider({ proxy, dshHome, patchDir: join(dir, "patches"), fake });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await conn.send(ephemeralOpenInput("open-us", "sess-us", dir));
    fake.emit(ephemeralOpened("open-us", "sess-us", dir, "../../evil"));
    fake.emit({ type: "session.ready", requestId: "open-us", sessionId: "sess-us" });
    fake.emit({ type: "session.closed", sessionId: "sess-us" });
    await new Promise((r) => setTimeout(r, 80));
    await assertEphemeralVictimIntact(fx);
    await conn.close();
    await assertEphemeralVictimIntact(fx);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("managed open remaps a stale supplier id to the same model and fails fast for a model no supplier offers without extra inner connects beyond the prewarm probe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-stale-model-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    let connects = 0;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles: new Set<string>(),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => {
          connects += 1;
          return fake.inner;
        },
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    // R96-B: the single background prewarm probe is already in flight/completed; invalid opens
    // must neither dispatch session.open nor start another base connect.
    assert.equal(connects, 1, "exactly one background prewarm probe started at connect()");

    // A model nobody offers: fails with an actionable reason without any session.open/extra inner connect.
    const gone = managedOpenInput("open-gone", "sess-gone", dir);
    await conn.send({ ...gone, config: { ...(gone as Extract<ProviderInput, { type: "session.open" }>).config, model: '["ali1","no-such-model"]' } } as ProviderInput);
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-gone"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-gone");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /已不在任何启用的托管供应商中/);
    assert.equal(fake.sent.filter((input) => input.type === "session.open").length, 0);
    assert.equal(connects, 1);

    // A renamed supplier: the open reaches dsh with the same model under the enabled supplier.
    const stale = managedOpenInput("open-stale", "sess-stale", dir);
    await conn.send({ ...stale, config: { ...(stale as Extract<ProviderInput, { type: "session.open" }>).config, model: '["ali1","deepseek-v4.1-flash-1017"]' } } as ProviderInput);
    await waitFor(() => fake.sent.some((input) => input.type === "session.open"));
    const opened = fake.sent.find((input) => input.type === "session.open");
    assert.ok(opened && opened.type === "session.open");
    assert.equal(opened.config.model, '["tp-ff","deepseek-v4.1-flash-1017"]');
    assert.equal(connects, 1, "valid open reuses the prewarmed single-flight base connection");
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 派单 100-C DSH-1（audit-98-g2 高价值优化，真实线上案例 [tokenplan,qwen4-max]）：
 * 畸形模型元组在 openSetup（早于 ensureInner，零进程开销）与 session.configure 统一快速失败，
 * 报错含收到的畸形串与正确格式指引 ["供应商","模型"]；合法元组与普通模型 ID 行为 100% 不变。
 * 修复前：畸形串按普通 ID 放行 → 内层连接启动后才被上游晚拒（~6s）→ 本用例红。
 */
test("DSH-1: a malformed model tuple fails open and configure fast with an actionable format hint, zero additional inner connects beyond the prewarm probe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-managed-malformed-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const store = await makeManagedStore(dir);
    const fake = makeFakeInner();
    let connects = 0;
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles: new Set<string>(),
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: async () => {
          connects += 1;
          return fake.inner;
        },
      }),
    });
    const conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    // R96-B: the background prewarm probe starts at connect(); malformed opens/configure must not
    // trigger any additional base connect and must never reach inner session.open/configure.
    assert.equal(connects, 1, "exactly one background prewarm probe started at connect()");

    // 畸形串打开：除已预热的单个 probe 外不增加内层连接即失败，报错列出收到串与格式指引。
    const bad = managedOpenInput("open-malformed", "sess-malformed", dir);
    await conn.send({ ...bad, config: { ...(bad as Extract<ProviderInput, { type: "session.open" }>).config, model: "[tokenplan,qwen4-max]" } } as ProviderInput);
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-malformed"));
    const failed = received.find((e) => e.type === "request.failed" && e.requestId === "open-malformed");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /\[tokenplan,qwen4-max\]/);
    assert.match(failed.error.message, /\["供应商","模型"\]/);
    assert.equal(fake.sent.filter((input) => input.type === "session.open").length, 0);
    assert.equal(connects, 1);

    // 合法元组行为 100% 不变：正常打开到达内层并就绪。
    await conn.send(managedOpenInput("open-valid", "sess-valid", dir));
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-valid"));
    assert.equal(connects, 1, "valid open reuses the prewarmed base connection");
    const opened = fake.sent.find((input) => input.type === "session.open" && input.requestId === "open-valid");
    assert.ok(opened && opened.type === "session.open");
    assert.equal(opened.config.model, '["tp-ff","deepseek-v4.1-flash-1017"]');
    fake.emit({ type: "session.ready", requestId: "open-valid", sessionId: "sess-valid" });
    await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-valid"));

    // 中途 configure 同一畸形串：本地立即失败，绝不转发内层晚拒。
    const sentBefore = fake.sent.length;
    await conn.send({ type: "session.configure", requestId: "cfg-malformed", sessionId: "sess-valid", changes: { model: "[tokenplan,qwen4-max]" } });
    await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "cfg-malformed"));
    const cfgFailed = received.find((e) => e.type === "request.failed" && e.requestId === "cfg-malformed");
    assert.ok(cfgFailed && cfgFailed.type === "request.failed");
    assert.match(cfgFailed.error.message, /\[tokenplan,qwen4-max\]/);
    assert.match(cfgFailed.error.message, /\["供应商","模型"\]/);
    assert.equal(fake.sent.slice(sentBefore).some((i) => i.type === "session.configure"), false);

    // 合法元组 configure 行为不变：照常转发内层。
    await conn.send({ type: "session.configure", requestId: "cfg-valid", sessionId: "sess-valid", changes: { model: '["tp-ff","deepseek-v4.1-flash-1017"]' } });
    await waitFor(() => fake.sent.some((i) => i.type === "session.configure" && i.requestId === "cfg-valid"));
    assert.equal(received.some((e) => e.type === "request.failed" && e.requestId === "cfg-valid"), false);

    await conn.close();
    assert.equal(connects, 1);
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});
