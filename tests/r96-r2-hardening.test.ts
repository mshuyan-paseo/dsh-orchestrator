/**
 * R96 方案 B 集中根治回归（240-M-r2；先红后绿）。
 *
 * 覆盖家-pc 240-M2 审查 R1–R4 与 S1：
 * - R1：打开派发后 close()、打开中 runtime_failed / session.closed、retireUnconfirmedAutoClose、
 *   预热 pending 时 close() 的 session/probe trace 残留与失败汇总；
 * - R2：预算超时结算时 trace 尚不存在、随后 launcher 晚到首包写出 → 必须先保留路径，确认终结/关闭后再次幂等删除；
 *   launcher 自身退出必须自清 trace；
 * - R3：预热完成后并发第二 open / 首开校验失败后的第二 open 在 ensureLoaded/ensureStarted 挂起时，
 *   预算结算必须解除 send(session.open) 阻塞，绝不永久挂起；
 * - R4：纯后台预热连续失败被节流后，交互式首开加入同一 pending 预热失败仍必须输出一次脱敏限长警告；
 * - S1：预热失败后成功必须重置节流（再次失败重新记录）；baseProvider.connect() 同步 throw 必须转为受控 rejection。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { ensureLauncherFile } from "../server/dsh-launcher.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const TRACE_ENV = "DSH_ORCH_STARTUP_TRACE_FILE";
const SUMMARY_MARKER = "[dsh-orchestrator] dsh-managed slow startup summary";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate: () => boolean, timeoutMs = 4000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await sleep(stepMs);
  }
};

const makeManagedStore = async (dir: string, supplierId = "tp-r96h"): Promise<SupplierStore> => {
  await mkdir(join(dir, "patches"), { recursive: true });
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed R96H",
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

const openInput = (requestId: string, sessionId: string, cwd: string, model = '["tp-r96h","deepseek-v4.1-flash-1017"]'): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model,
    settings: {},
    persist: true,
  },
});

const connectManaged = (provider: ReturnType<typeof createManagedDshProvider>): Promise<ProviderConnection> =>
  provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.command",
      "session.configure",
      "permission",
      "prompt.image",
      "session.list",
      "session.persistence",
      "session.launch_wrap",
      "request.cancel",
      "timeline.plugin",
    ],
  });

const writeTrace = (path: string): void => {
  writeFileSync(path, JSON.stringify({ version: 1, launcherPid: 6101, childPid: 6102, bootMs: 20, spawnMs: 2, firstResponseMs: 55 }), "utf8");
};

interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
  closeCount: () => number;
}

const makeFakeInner = (onSend?: (input: ProviderInput) => Promise<void> | void): FakeInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closes = 0;
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      sent.push(input);
      if (onSend) await onSend(input);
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
      for (const listener of Array.from(listeners)) listener(event);
    },
    closeCount: () => closes,
  };
};

const captureLogs = (t: { mock: { method: (obj: object, name: string, impl: (...args: unknown[]) => void) => unknown } }) => {
  const info: string[] = [];
  const warn: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => { info.push(args.map(String).join(" ")); });
  t.mock.method(console, "warn", (...args: unknown[]) => { warn.push(args.map(String).join(" ")); });
  return { info, warn };
};
const summaries = (logs: { info: string[]; warn: string[] }): string[] => [...logs.info, ...logs.warn].filter((l) => l.includes(SUMMARY_MARKER));
const summaryFields = (line: string): Map<string, string> => {
  const fields = new Map<string, string>();
  for (const token of line.trim().split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  return fields;
};

const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const baseProviderFor = (connect: () => Promise<ProviderConnection>) => () => ({ id: "dsh-managed", label: "DSH", connect });

test(
  "R96H-R1a: close() after dispatch removes a late-written session trace and finalizes a slow opening as outcome=failed",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-close-open-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      let tracePath = "";
      const fake = makeFakeInner((input) => {
        if (input.type === "session.open") {
          tracePath = input.config.env[TRACE_ENV] ?? "";
          if (tracePath) writeTrace(tracePath);
        }
      });
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(15);
      await conn.send(openInput("open-close-open", "sess-close-open", dir));
      await waitFor(() => tracePath !== "" && existsSync(tracePath));
      await sleep(35);
      await conn.close();
      await waitFor(() => !existsSync(tracePath));
      const failed = summaries(logs).filter((l) => l.includes("outcome=failed"));
      assert.equal(failed.length, 1, "slow open aborted by connection close must emit exactly one failed summary");
      assert.equal(fake.closeCount(), 1);
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R1b: session.runtime_failed while opening removes the session trace and emits one outcome=failed summary for a slow open",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-runtimefail-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      let tracePath = "";
      const fake = makeFakeInner((input) => {
        if (input.type === "session.open") {
          tracePath = input.config.env[TRACE_ENV] ?? "";
          if (tracePath) writeTrace(tracePath);
        }
      });
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(15);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await conn.send(openInput("open-rtf", "sess-rtf", dir));
      await waitFor(() => tracePath !== "" && existsSync(tracePath));
      await sleep(35);
      fake.emit({ type: "session.runtime_failed", sessionId: "sess-rtf", error: { message: "runtime crashed while opening" } });
      await waitFor(() => summaries(logs).some((l) => l.includes("outcome=failed")));
      await waitFor(() => !existsSync(tracePath));
      const failed = summaries(logs).filter((l) => l.includes("outcome=failed"));
      assert.equal(failed.length, 1);
      assert.match(failed[0]!, /sessionId=sess-rtf/);
      assert.ok(received.some((e) => e.type === "session.runtime_failed"));
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R1c: session.closed while opening removes the session trace and emits one outcome=failed summary for a slow open",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-closed-open-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      let tracePath = "";
      const fake = makeFakeInner((input) => {
        if (input.type === "session.open") {
          tracePath = input.config.env[TRACE_ENV] ?? "";
          if (tracePath) writeTrace(tracePath);
        }
      });
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(15);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await conn.send(openInput("open-closed", "sess-closed", dir));
      await waitFor(() => tracePath !== "" && existsSync(tracePath));
      await sleep(35);
      fake.emit({ type: "session.closed", sessionId: "sess-closed" });
      await waitFor(() => summaries(logs).some((l) => l.includes("outcome=failed")));
      await waitFor(() => !existsSync(tracePath));
      assert.equal(summaries(logs).filter((l) => l.includes("outcome=failed")).length, 1);
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R1d: close() while prewarm probe is pending deletes the probe trace immediately and again after a late settle rewrite",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-probe-close-"));
    const proxy = new LocalUpstreamProxy();
    captureLogs(t);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const gate = defer<ProviderConnection>();
    const fake = makeFakeInner();
    let probePath = "";
    let resolved = false;
    try {
      const store = await makeManagedStore(dir);
      const provider2 = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: (request) => {
            probePath = request.launch?.env?.[TRACE_ENV] ?? "";
            if (probePath) writeTrace(probePath);
            return gate.promise;
          },
        }),
      });
      const conn = await connectManaged(provider2);
      assert.ok(probePath.length > 0 && existsSync(probePath), "pending prewarm probe trace must exist before close");
      await conn.close();
      await waitFor(() => !existsSync(probePath), 3000, 10);
      // Simulate launcher writing its first packet after close already unlinked the first attempt.
      writeTrace(probePath);
      resolved = true;
      gate.resolve(fake.inner);
      await waitFor(() => !existsSync(probePath), 3000, 10);
      await waitFor(() => fake.closeCount() === 1, 3000, 10);
      await sleep(30);
      assert.equal(fake.closeCount(), 1);
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (!resolved) gate.resolve(fake.inner);
      await sleep(20);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R1e/R2b: retireUnconfirmedAutoClose after timeout removes a session trace written late by an auto-close attempt (no orphan)",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-retire-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      let tracePath = "";
      let closeAttempts = 0;
      const fake = makeFakeInner((input) => {
        if (input.type === "session.open") {
          tracePath = input.config.env[TRACE_ENV] ?? "";
          return;
        }
        if (input.type === "session.close") {
          closeAttempts += 1;
          // Late first packet from the still-running launcher: trace appears after timeout settlement.
          if (tracePath) writeTrace(tracePath);
          return Promise.reject(new Error("generic auto-close transport failure"));
        }
        return;
      });
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        openSetupTimeoutMs: 40,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(15);
      await conn.send(openInput("open-retire", "sess-retire", dir));
      await waitFor(() => summaries(logs).some((l) => l.includes("outcome=failed")), 2000, 10);
      assert.equal(summaries(logs).filter((l) => l.includes("outcome=failed")).length, 1);
      await waitFor(() => closeAttempts >= 5, 5000, 20);
      await sleep(80);
      assert.ok(tracePath.length > 0);
      await waitFor(() => !existsSync(tracePath), 2000, 10);
      assert.equal(summaries(logs).filter((l) => l.includes("outcome=failed")).length, 1, "late terminal retry must not emit a second summary");
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R2a: budget timeout before first packet keeps the trace path pending; a late first packet written by launcher is removed on confirmGenerationClosed without a second summary",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-late-trace-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      let tracePath = "";
      const fake = makeFakeInner((input) => {
        if (input.type === "session.open") tracePath = input.config.env[TRACE_ENV] ?? "";
      });
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        openSetupTimeoutMs: 40,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(15);
      await conn.send(openInput("open-late", "sess-late", dir));
      await waitFor(() => summaries(logs).some((l) => l.includes("outcome=failed")), 2000, 10);
      assert.ok(tracePath.length > 0);
      assert.equal(existsSync(tracePath), false, "trace did not exist at timeout settlement");
      assert.equal(summaries(logs).length, 1);
      // Launcher finally emits its first packet after the timeout summary already ran.
      writeTrace(tracePath);
      assert.equal(existsSync(tracePath), true);
      fake.emit({ type: "session.closed", sessionId: "sess-late" });
      await waitFor(() => !existsSync(tracePath), 2000, 10);
      await sleep(30);
      assert.equal(existsSync(tracePath), false, "retained generation/connection path must delete the late trace");
      assert.equal(summaries(logs).length, 1, "confirmGenerationClosed must not emit a duplicate summary");
      await conn.close();
      assert.equal(existsSync(tracePath), false);
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

const R96H_FAKE_AGENT = `
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { list: true, resume: true } } } }) + "\\n");
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test(
  "R96H-R2c: launcher removes its own startup trace on exit (late first packet cannot leave a permanent orphan)",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-launcher-exit-"));
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await ensureLauncherFile(launcherPath);
    const agentPath = join(dir, "fake-agent.mjs");
    const tracePath = join(dir, "startup-trace.json");
    await writeFile(agentPath, R96H_FAKE_AGENT, "utf8");
    const child = spawn(process.execPath, [launcherPath, process.execPath, agentPath], {
      env: { ...process.env, DSH_ORCH_STARTUP_TRACE_FILE: tracePath },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
      await waitFor(() => stdout.includes('"id":1'), 8000, 10);
      assert.ok(existsSync(tracePath), "trace is written on first protocol output");
      assert.equal(JSON.parse(readFileSync(tracePath, "utf8")).version, 1);
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
      await waitFor(() => !existsSync(tracePath), 2000, 10);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R3a: on a prewarmed connection, concurrent opens hanging in pre-setup must have their send() released when the budget settles",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-r3a-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        openSetupTimeoutMs: 60,
        startupSummaryThresholdMs: 10_000,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(20); // prewarm completed -> activeInner non-null
      (proxy as unknown as { ensureStarted: () => Promise<{ port: number; baseUrl: string }> }).ensureStarted = () => new Promise(() => undefined);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      const send1 = conn.send(openInput("open-r3a-1", "sess-r3a-1", dir));
      const send2 = conn.send(openInput("open-r3a-2", "sess-r3a-2", dir));
      await waitFor(() => received.filter((e) => e.type === "request.failed").length >= 2, 1500, 10);
      const allResolved = await Promise.race([
        Promise.all([send1, send2]).then(() => true),
        sleep(400).then(() => false),
      ]);
      assert.equal(allResolved, true, "every send(session.open) must resolve after its budget failure; second concurrent open must not hang");
      assert.equal(fake.sent.filter((i) => i.type === "session.open").length, 0, "hung pre-setup opens never dispatch to inner");
      assert.equal(logs.warn.filter((l) => l.includes("session open failed")).length, 2);
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R3b: after the first open fails model validation, a later open hanging in pre-setup must have send() released on budget settlement",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-r3b-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        openSetupTimeoutMs: 60,
        startupSummaryThresholdMs: 10_000,
        createBaseProvider: baseProviderFor(async () => fake.inner),
      });
      const conn = await connectManaged(provider);
      await sleep(20);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      const first = conn.send(openInput("open-bad", "sess-bad", dir, "[tokenplan,qwen4-max]"));
      const firstResolved = await Promise.race([first.then(() => true), sleep(500).then(() => false)]);
      assert.equal(firstResolved, true, "invalid-model first open must not hang send()");
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-bad"), 1000, 10);
      assert.equal(fake.sent.filter((i) => i.type === "session.open").length, 0);

      (proxy as unknown as { ensureStarted: () => Promise<{ port: number; baseUrl: string }> }).ensureStarted = () => new Promise(() => undefined);
      const second = conn.send(openInput("open-after-bad", "sess-after-bad", dir));
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-after-bad"), 1500, 10);
      const secondResolved = await Promise.race([second.then(() => true), sleep(400).then(() => false)]);
      assert.equal(secondResolved, true, "second valid open must be released by budget settlement after the first attempt failed validation");
      assert.equal(fake.sent.filter((i) => i.type === "session.open").length, 0);
      assert.ok(logs.warn.some((l) => l.includes("session open failed") && l.includes("sess-after-bad")));
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-R4: an interactive first open joining a throttled pending prewarm failure still gets exactly one redacted bounded warning",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-r4-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = await makeManagedStore(dir);
      let calls = 0;
      const third = defer<ProviderConnection>();
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        createBaseProvider: baseProviderFor(() => {
          calls += 1;
          if (calls <= 2) return Promise.reject(new Error(`background prewarm failure #${calls} sk-ff-test Bearer abc123token`));
          return third.promise;
        }),
      });
      // Two consecutive pure-background prewarm failures: first logged, second throttled.
      const conn1 = await connectManaged(provider);
      await waitFor(() => logs.warn.some((l) => l.includes("base connect failed")), 1000, 5);
      await conn1.close();
      const conn2 = await connectManaged(provider);
      await sleep(40);
      assert.equal(logs.warn.filter((l) => l.includes("base connect failed")).length, 1, "second pure background failure is throttled");
      await conn2.close();

      // Third attempt is pending background prewarm; the interactive first open joins it as a waiter.
      const conn3 = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn3.onEvent((event) => received.push(event));
      await conn3.send(openInput("open-r4", "sess-r4", dir));
      await waitFor(() => logs.info.some((l) => l.includes("session open started") && l.includes("sess-r4")), 1000, 5);
      await sleep(20);
      third.reject(new Error(`third prewarm failed sk-ff-test Bearer abc123token ${"Z".repeat(400)}`));
      await waitFor(() => logs.warn.filter((l) => l.includes("base connect failed")).length === 2, 1500, 5);
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-r4"), 1500, 5);
      await sleep(30);
      const warnings = logs.warn.filter((l) => l.includes("base connect failed"));
      assert.equal(warnings.length, 2, "interactive waiter must force one warning even though the pure-background streak would be throttled");
      const latest = warnings[1]!;
      assert.equal(/[\r\n]/.test(latest), false);
      assert.ok(latest.length <= 320, `interactive warning must stay bounded, got ${latest.length}`);
      for (const forbidden of ["sk-ff-test", "abc123token", "Z".repeat(80)]) {
        assert.equal(latest.includes(forbidden), false);
      }
      assert.equal(unhandled.length, 0);
      await conn3.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-S1-M5: a successful prewarm resets the failure throttle so a later failure is logged again as the first of a new streak",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-m5-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      let calls = 0;
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        createBaseProvider: baseProviderFor(() => {
          calls += 1;
          if (calls === 1) return Promise.reject(new Error("first failure sk-ff-test"));
          if (calls === 2) return Promise.resolve(fake.inner);
          return Promise.reject(new Error("post-success failure sk-ff-test"));
        }),
      });
      const conn1 = await connectManaged(provider);
      await waitFor(() => logs.warn.filter((l) => l.includes("base connect failed")).length === 1, 1000, 5);
      await conn1.close();
      const conn2 = await connectManaged(provider);
      await waitFor(() => calls === 2 && logs.info.some((l) => l.includes("base connect completed")), 1000, 5);
      await sleep(15);
      await conn2.close();
      const conn3 = await connectManaged(provider);
      await waitFor(() => calls === 3 && logs.warn.filter((l) => l.includes("base connect failed")).length === 2, 1500, 5);
      await conn3.close();
      const warnings = logs.warn.filter((l) => l.includes("base connect failed"));
      assert.equal(warnings.length, 2, "success must reset the throttle; failure after success logs again");
      for (const line of warnings) assert.equal(line.includes("sk-ff-test"), false);
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96H-S1-M6: a synchronous baseProvider.connect() throw is converted into a controlled background rejection (no connect throw, no unhandledRejection, redacted warn, first open retries)",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96h-m6-"));
    const proxy = new LocalUpstreamProxy();
    const logs = captureLogs(t);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      let calls = 0;
      const provider = createManagedDshProvider({
        proxy, supplierStore: store, patchDir: join(dir, "patches"), launcherPath: join(dir, "unused.mjs"), activePatchFiles: new Set<string>(),
        createBaseProvider: baseProviderFor(() => {
          calls += 1;
          if (calls === 1) throw new Error(`sync spawn failure sk-ff-test Bearer abc123token ${"W".repeat(400)}`);
          return Promise.resolve(fake.inner);
        }),
      });
      const conn = await connectManaged(provider);
      assert.equal(calls, 1, "connect() must return static capabilities even when prewarm baseProvider.connect throws synchronously");
      await waitFor(() => logs.warn.filter((l) => l.includes("base connect failed")).length === 1, 1000, 5);
      await sleep(30);
      assert.equal(unhandled.length, 0, "synchronous throw must not escape as unhandledRejection");
      const warning = logs.warn.find((l) => l.includes("base connect failed"))!;
      assert.equal(warning.includes("sk-ff-test"), false);
      assert.equal(warning.includes("abc123token"), false);
      assert.equal(warning.includes("W".repeat(80)), false);
      assert.ok(warning.length <= 320);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await conn.send(openInput("open-m6", "sess-m6", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-m6"));
      assert.equal(calls, 2, "first open retries after synchronous prewarm failure");
      fake.emit({ type: "session.opened", requestId: "open-m6", sessionId: "sess-m6", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-m6", sessionId: "sess-m6" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-m6"));
      assert.equal(unhandled.length, 0);
      await conn.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
