/**
 * R96 启动分段计时回归（先红后绿）：
 * - managed-provider 只在整次 session.open 超过阈值（生产默认 5000ms）时输出一条脱敏汇总，
 *   含上一代关闭/加载/探测连接/本地代理/写配置/发出打开请求/会话打开/就绪各阶段与子进程 PID；
 * - 启动器在首个 DSH 协议输出到达时写一份只含数字/PID 的 side-channel 记录（进程创建→首个响应），
 *   内部 trace 环境变量不得泄漏给 DSH 孙进程；
 * - 正常快启动不输出汇总，trace 文件用后清理。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { DSH_LAUNCHER_SOURCE, ensureLauncherFile } from "../server/dsh-launcher.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const TRACE_ENV = "DSH_ORCH_STARTUP_TRACE_FILE";
const SUMMARY_MARKER = "[dsh-orchestrator] dsh-managed slow startup summary";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean, timeoutMs = 3000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await sleep(stepMs);
  }
};

const makeManagedStore = async (dir: string, supplierId = "tp-r96"): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed R96",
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

const openInput = (requestId: string, sessionId: string, cwd: string): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model: '["tp-r96","deepseek-v4.1-flash-1017"]',
    settings: {},
    persist: true,
  },
});

const connectManaged = (provider: ReturnType<typeof createManagedDshProvider>): Promise<ProviderConnection> =>
  provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure"],
  });

interface StrictFake {
  inner: ProviderConnection;
  sent: ProviderInput[];
  registered: Set<string>;
  emit: (event: ProviderEvent) => void;
}

const makeStrictFake = (): StrictFake => {
  const sent: ProviderInput[] = [];
  const registered = new Set<string>();
  const listeners = new Set<(event: ProviderEvent) => void>();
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
    close: async () => undefined,
  };
  return {
    inner,
    sent,
    registered,
    emit: (event) => {
      for (const l of listeners) l(event);
    },
  };
};

const parseSummary = (line: string): Map<string, string> => {
  const fields = new Map<string, string>();
  for (const token of line.trim().split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  return fields;
};

const numericField = (fields: Map<string, string>, name: string): number => {
  const raw = fields.get(name);
  assert.ok(raw !== undefined, `summary missing field ${name}`);
  assert.match(raw!, /^\d+$/, `summary field ${name} must be a non-negative integer, got ${raw}`);
  return Number(raw);
};

test(
  "R96: slow open (> threshold) emits exactly one sanitized summary with all stage timings and launcher/DSH PIDs",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96-slow-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const store = await makeManagedStore(dir);
      await mkdir(join(dir, "patches"), { recursive: true });
      const fake = makeStrictFake();
      let probeTracePath = "";
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 60,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: async (request) => {
            const traceFile = request.launch?.env?.[TRACE_ENV];
            assert.equal(typeof traceFile, "string", "probe launch must carry the internal startup trace path");
            assert.ok(traceFile && traceFile.length > 0);
            assert.ok(request.launch?.env?.DSH_ORCH_EPHEMERAL_PROBE === "1");
            probeTracePath = traceFile;
            // 模拟启动器在首个协议输出时的 side-channel；附带的多余字段/秘密绝不能被回显。
            writeFileSync(
              traceFile,
              JSON.stringify({
                version: 1,
                launcherPid: 4101,
                childPid: 4102,
                bootMs: 21,
                spawnMs: 2,
                firstResponseMs: 55,
                note: "sk-ff-test Bearer abc123token",
              }),
              "utf8",
            );
            await sleep(70);
            return fake.inner;
          },
        }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      await conn.send(openInput("open-r96", "sess-r96", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-r96"));
      const openSent = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-r96") as Extract<
        ProviderInput,
        { type: "session.open" }
      >;
      const sessionTracePath = openSent.config.env[TRACE_ENV];
      assert.equal(typeof sessionTracePath, "string", "real session launch must carry its own startup trace path");
      assert.ok(sessionTracePath && sessionTracePath.length > 0);
      assert.notEqual(sessionTracePath, probeTracePath);
      writeFileSync(
        sessionTracePath,
        JSON.stringify({
          version: 1,
          launcherPid: 4201,
          childPid: 4202,
          bootMs: 24,
          spawnMs: 1,
          firstResponseMs: 77,
          secret: "sk-ff-test",
        }),
        "utf8",
      );
      await sleep(35);
      fake.emit({ type: "session.opened", requestId: "open-r96", sessionId: "sess-r96", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      await sleep(15);
      fake.emit({ type: "session.ready", requestId: "open-r96", sessionId: "sess-r96" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-r96"));

      const summaries = [...infoLines, ...warnLines].filter((line) => line.includes(SUMMARY_MARKER));
      await waitFor(() => summaries.length >= 1);
      assert.equal(summaries.length, 1, "slow open must emit exactly one summary line");
      const summary = summaries[0]!;
      assert.equal(/[\r\n]/.test(summary), false, "summary must be single-line");
      const fields = parseSummary(summary);

      assert.equal(fields.get("sessionId"), "sess-r96");
      assert.equal(fields.get("generation"), "1");
      assert.equal(fields.get("outcome"), "ready");
      for (const name of ["queueMs", "prevCloseMs", "loadMs", "probeMs", "probeConnectMs", "proxyMs", "configMs", "dispatchMs", "openedMs", "readyMs"]) {
        numericField(fields, name);
      }
      const totalMs = numericField(fields, "totalMs");
      const probeMs = numericField(fields, "probeMs");
      const probeConnectMs = numericField(fields, "probeConnectMs");
      const openedMs = numericField(fields, "openedMs");
      const readyMs = numericField(fields, "readyMs");
      assert.ok(totalMs >= 100, `total must cover probe wait + opened + ready, got ${totalMs}`);
      assert.ok(probeMs >= 60, `probe stage must include the slow base connect wait, got ${probeMs}`);
      assert.ok(probeConnectMs >= 60, `actual base connect time must be reported, got ${probeConnectMs}`);
      assert.ok(openedMs >= 30, `dispatch→opened stage must include the delayed session/open, got ${openedMs}`);
      assert.ok(readyMs >= 10, `opened→ready stage must include the delayed ready, got ${readyMs}`);

      assert.equal(fields.get("probeLauncherPid"), "4101");
      assert.equal(fields.get("probeChildPid"), "4102");
      assert.equal(fields.get("probeBootMs"), "21");
      assert.equal(fields.get("probeSpawnMs"), "2");
      assert.equal(fields.get("probeFirstResponseMs"), "55");
      assert.equal(fields.get("sessionLauncherPid"), "4201");
      assert.equal(fields.get("sessionChildPid"), "4202");
      assert.equal(fields.get("sessionBootMs"), "24");
      assert.equal(fields.get("sessionSpawnMs"), "1");
      assert.equal(fields.get("sessionFirstResponseMs"), "77");

      // 脱敏：secret/token/trace 路径/临时目录不得进入汇总。
      for (const forbidden of ["sk-ff-test", "abc123token", probeTracePath, sessionTracePath, dir]) {
        assert.equal(summary.includes(forbidden), false, `summary leaked forbidden material (${forbidden.length} chars)`);
      }
      await waitFor(() => !existsSync(probeTracePath) && !existsSync(sessionTracePath));
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96: fast open emits no summary, keeps existing lifecycle logs, and cleans up trace side-channel files",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96-fast-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const mod = (await import("../server/managed-provider.ts")) as Record<string, unknown>;
      assert.equal(mod.DSH_SLOW_STARTUP_THRESHOLD_MS, 5_000, "production slow-startup threshold must stay 5000ms");

      const store = await makeManagedStore(dir);
      await mkdir(join(dir, "patches"), { recursive: true });
      const fake = makeStrictFake();
      let probeTracePath = "";
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: async (request) => {
            const traceFile = request.launch?.env?.[TRACE_ENV];
            assert.equal(typeof traceFile, "string");
            probeTracePath = traceFile!;
            writeFileSync(
              traceFile!,
              JSON.stringify({ version: 1, launcherPid: 5101, childPid: 5102, bootMs: 15, spawnMs: 1, firstResponseMs: 40 }),
              "utf8",
            );
            return fake.inner;
          },
        }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await conn.send(openInput("open-fast", "sess-fast", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-fast"));
      const openSent = fake.sent.find((i) => i.type === "session.open" && i.requestId === "open-fast") as Extract<
        ProviderInput,
        { type: "session.open" }
      >;
      const sessionTracePath = openSent.config.env[TRACE_ENV]!;
      assert.ok(typeof sessionTracePath === "string" && sessionTracePath.length > 0);
      writeFileSync(
        sessionTracePath,
        JSON.stringify({ version: 1, launcherPid: 5201, childPid: 5202, bootMs: 18, spawnMs: 1, firstResponseMs: 44 }),
        "utf8",
      );
      fake.emit({ type: "session.opened", requestId: "open-fast", sessionId: "sess-fast", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-fast", sessionId: "sess-fast" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-fast"));
      await sleep(30);
      assert.equal([...infoLines, ...warnLines].some((line) => line.includes(SUMMARY_MARKER)), false, "fast open must not emit a slow summary");
      assert.ok(infoLines.some((line) => line.includes("[dsh-orchestrator] session open ready") && line.includes("sessionId=sess-fast") && /elapsedMs=\d+/.test(line)));
      await waitFor(() => !existsSync(probeTracePath) && !existsSync(sessionTracePath));
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96: slow failed open emits one redacted summary with the stages completed up to the failure",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96-fail-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const store = await makeManagedStore(dir);
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 30,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: async () => {
            await sleep(55);
            throw new Error("probe failed sk-ff-test Bearer abc123token");
          },
        }),
      });
      const conn = await connectManaged(provider);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await conn.send(openInput("open-fail", "sess-fail", dir));
      await waitFor(() => received.some((e) => e.type === "request.failed" && e.requestId === "open-fail"));
      const summaries = warnLines.filter((line) => line.includes(SUMMARY_MARKER));
      await waitFor(() => summaries.length >= 1);
      assert.equal([...infoLines, ...warnLines].filter((line) => line.includes(SUMMARY_MARKER)).length, 1);
      const summary = summaries[0]!;
      const fields = parseSummary(summary);
      assert.equal(fields.get("sessionId"), "sess-fail");
      assert.equal(fields.get("outcome"), "failed");
      assert.ok(numericField(fields, "totalMs") >= 45);
      assert.ok(numericField(fields, "probeMs") >= 45);
      assert.ok(numericField(fields, "probeConnectMs") >= 45);
      assert.equal(fields.get("proxyMs"), "-");
      assert.equal(fields.get("probeChildPid"), "-");
      assert.equal(fields.get("sessionChildPid"), "-");
      for (const forbidden of ["sk-ff-test", "abc123token", "probe failed"]) {
        assert.equal(summary.includes(forbidden), false, "failed summary must stay redacted");
      }
      await conn.close();
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

const R96_FAKE_AGENT = `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid));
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
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { list: true, resume: true } } } }) + "\\n");
      }, 80);
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test(
  "R96: launcher startup trace records launcher/DSH PIDs and creation→first protocol response; internal env is stripped from DSH",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96-launcher-"));
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await ensureLauncherFile(launcherPath);
    assert.equal(readFileSync(launcherPath, "utf8"), DSH_LAUNCHER_SOURCE);
    const agentPath = join(dir, "fake-agent.mjs");
    const childPidFile = join(dir, "agent-child.pid");
    const tracePath = join(dir, "startup-trace.json");
    await writeFile(agentPath, R96_FAKE_AGENT, "utf8");
    const child = spawn(process.execPath, [launcherPath, process.execPath, agentPath, childPidFile], {
      env: { ...process.env, DSH_ORCH_STARTUP_TRACE_FILE: tracePath },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
      await waitFor(() => stdout.includes('"id":1'), 8000, 10);
      assert.ok(existsSync(tracePath), `launcher must write its startup trace before forwarding the first response; stderr=${stderr}`);
      const rawTrace = readFileSync(tracePath, "utf8");
      const trace = JSON.parse(rawTrace) as Record<string, unknown>;
      assert.deepEqual(Object.keys(trace).sort(), ["bootMs", "childPid", "firstResponseMs", "launcherPid", "spawnMs", "version"]);
      assert.equal(trace.version, 1);
      assert.equal(trace.launcherPid, child.pid);
      const actualChildPid = Number(await readFile(childPidFile, "utf8"));
      assert.ok(Number.isInteger(actualChildPid) && actualChildPid > 0);
      assert.equal(trace.childPid, actualChildPid, "trace childPid must be the real DSH process, not the launcher");
      assert.notEqual(trace.childPid, trace.launcherPid);
      const bootMs = trace.bootMs as number;
      const spawnMs = trace.spawnMs as number;
      const firstResponseMs = trace.firstResponseMs as number;
      for (const value of [bootMs, spawnMs, firstResponseMs]) {
        assert.equal(typeof value, "number");
        assert.ok(Number.isFinite(value) && value >= 0);
      }
      assert.ok(firstResponseMs >= 80, `first response must include the agent's 80ms initialize delay, got ${firstResponseMs}`);
      assert.ok(bootMs <= firstResponseMs);
      assert.ok(spawnMs <= firstResponseMs);
      assert.equal(rawTrace.includes(dir), false, "trace must not contain filesystem paths");
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96: internal startup trace env is stripped before spawning the DSH child",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96-launcher-env-"));
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await ensureLauncherFile(launcherPath);
    const agentPath = join(dir, "env-probe.mjs");
    const observationPath = join(dir, "observation.json");
    const tracePath = join(dir, "must-not-be-written.json");
    await writeFile(
      agentPath,
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.argv[2], JSON.stringify({ trace: process.env.DSH_ORCH_STARTUP_TRACE_FILE ?? null, pid: process.pid }));',
        'process.stdin.resume();',
        'process.stdin.on("end", () => process.exit(0));',
      ].join("\n"),
      "utf8",
    );
    const child = spawn(process.execPath, [launcherPath, process.execPath, agentPath, observationPath], {
      env: { ...process.env, DSH_ORCH_STARTUP_TRACE_FILE: tracePath },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    try {
      await waitFor(() => existsSync(observationPath), 8000, 10);
      const observed = JSON.parse(await readFile(observationPath, "utf8")) as { trace: string | null; pid: number };
      assert.equal(observed.trace, null, "DSH grandchild must not inherit DSH_ORCH_STARTUP_TRACE_FILE");
      assert.ok(Number.isInteger(observed.pid) && observed.pid > 0);
      assert.notEqual(observed.pid, child.pid);
      assert.equal(existsSync(tracePath), false, "no protocol output => no trace record");
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  },
);
