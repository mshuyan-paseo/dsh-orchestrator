/**
 * R96-B（方案 B：managed deferred connect 后台提前完成探测）行为与生命周期回归（先红后绿）。
 *
 * 覆盖：
 * 1. connect() 立即返回静态 deferred 能力，同时同步启动恰好一次后台 single-flight ensureInner；
 *    catalog 不等待 probe；预热命中首开 probeMs/probeConnectMs≈0，probeWarmMs 保留真实后台探测耗时。
 * 2. 首开在预热进行中到达：复用同一个 innerPromise，绝不起第二个 probe；首开分段记录同步等待耗时。
 * 3. 预热失败：无 unhandledRejection，既有脱敏/限长 warn，仅节流窗口内单次；innerPromise 重置，首开重试成功。
 * 4. 预热途中 close()/dispose：close 有界返回；晚到成功立刻关闭底层 runtime（真实子进程被终止，close 恰好一次）；
 *    晚到失败不产生 unhandledRejection。
 * 5. 预热成功且超过 SDK 5 秒 warmProbe 空闲回收窗口：SDK 只回收 probe 子 runtime，外层逻辑连接保持可用；
 *    首开仍命中已预热逻辑连接并成功，probeConnectMs≈0，绝不发起第二次 base probe。
 * 6. 预热成功后底层探针异常断开：真实 SDK 的 probe emit 为 noop（绝不向外层连接投递事件）；
 *    首开丢弃不可用 warmProbe 后仍按既有 ensureInner 契约成功，不退回冷启动第二次 base probe。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const SUMMARY_MARKER = "[dsh-orchestrator] dsh-managed slow startup summary";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean, timeoutMs = 4000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await sleep(stepMs);
  }
};

const makeManagedStore = async (dir: string, supplierId = "tp-r96b"): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed R96B",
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
    model: '["tp-r96b","deepseek-v4.1-flash-1017"]',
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

interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
  closeCount: () => number;
}

const makeFakeInner = (closeImpl?: () => Promise<void>): FakeInner => {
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
      if (closeImpl) await closeImpl();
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

// R138 D5: faithful model of @getpaseo/plugin@0.22.4 `createAcpProviderConnection`
// (node_modules/@getpaseo/plugin/dist/server/acp-internal/connection.js):
// - lines 20, 79-110: after connect the initialized capability probe is kept as `warmProbe` with an
//   unref'd 5000ms timer; the timer / discardWarmProbe closes ONLY the probe runtime (errors swallowed)
//   and clears the slot; the returned outer ProviderConnection stays alive;
// - lines 43-50: the probe is started with `emit: () => undefined`, so probe runtime events/loss are
//   never delivered to outer connection listeners and the probe is never registered in `sessions`;
// - lines 376-380: every real `session.open` first calls `discardWarmProbe()` and then starts a fresh
//   AcpRuntime for the session; warmProbe is never reused for session.open (only catalog/sessions may
//   claim it); if the probe already died, discard closes the unusable runtime without touching outer;
// - lines 180-200: outer `close()` disposes any still-warm probe and closes active session runtimes.
// The fake exposes the separate probe lifecycle so B7/B8 assert the real contract instead of treating
// the probe and the outer logical connection as the same object.
const SDK_WARM_PROBE_IDLE_MS = 5000;
type WarmProbeState = "absent" | "warm" | "lost" | "closed";
interface FaithfulWarmProbeFake extends FakeInner {
  startWarmProbe: () => void;
  loseWarmProbeAbnormally: () => void;
  probeCloseCount: () => number;
  probeState: () => WarmProbeState;
  warmProbeWasDiscardedOnOpen: () => boolean;
}

const makeFaithfulWarmProbeInner = (): FaithfulWarmProbeFake => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  let outerCloses = 0;
  let probeState: WarmProbeState = "absent";
  let probeCloses = 0;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let discardedOnOpen = false;
  const disposeWarmProbe = () => {
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
    if (probeState === "warm" || probeState === "lost") {
      // Real disposeWarmProbe(): warmProbe = null; runtime.close().catch(() => undefined).
      probeState = "closed";
      probeCloses += 1;
    }
  };
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      if (input.type === "session.open") {
        // openSession() line 379: discardWarmProbe() before starting the fresh session runtime.
        if (probeState === "warm" || probeState === "lost") discardedOnOpen = true;
        disposeWarmProbe();
      }
      sent.push(input);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      outerCloses += 1;
      disposeWarmProbe();
    },
  };
  return {
    inner,
    sent,
    emit: (event) => {
      for (const listener of Array.from(listeners)) listener(event);
    },
    closeCount: () => outerCloses,
    startWarmProbe: () => {
      if (probeState !== "absent") throw new Error("warmProbe already started");
      probeState = "warm";
      probeTimer = setTimeout(() => {
        probeTimer = null;
        disposeWarmProbe();
      }, SDK_WARM_PROBE_IDLE_MS);
      probeTimer.unref?.();
    },
    loseWarmProbeAbnormally: () => {
      if (probeState !== "warm") throw new Error("warmProbe is not warm");
      // The real probe runtime was created with emit: () => undefined: its death is visible only
      // as runtime.isUsable() === false inside claim/discard, never as an outer ProviderEvent.
      probeState = "lost";
    },
    probeCloseCount: () => probeCloses,
    probeState: () => probeState,
    warmProbeWasDiscardedOnOpen: () => discardedOnOpen,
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

const openAndReady = async (conn: ProviderConnection, fake: FakeInner, requestId: string, sessionId: string, dir: string, received: ProviderEvent[], beforeReadyMs = 0): Promise<void> => {
  await conn.send(openInput(requestId, sessionId, dir));
  await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === requestId));
  if (beforeReadyMs > 0) await sleep(beforeReadyMs);
  fake.emit({ type: "session.opened", requestId, sessionId, capabilities: ["prompt.message"], restoration: "core", cwd: dir });
  await sleep(1);
  fake.emit({ type: "session.ready", requestId, sessionId });
  await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === requestId));
};

test(
  "R96-B1: deferred connect returns static capabilities immediately while starting exactly one background prewarm; catalog does not wait; warm-hit first open reports probeMs/probeConnectMs≈0",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-hit-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      let resolveWarm!: (c: ProviderConnection) => void;
      const warmDeferred = new Promise<ProviderConnection>((resolve) => { resolveWarm = resolve; });
      let connectCalls = 0;
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            return warmDeferred;
          },
        }),
      });

      const t0 = performance.now();
      const conn = await connectManaged(provider);
      const connectMs = performance.now() - t0;
      assert.equal(connectCalls, 1, "connect() must kick background single-flight prewarm before returning");
      assert.ok(connectMs < 500, `connect() must not await the pending probe; took ${connectMs.toFixed(1)}ms`);
      assert.ok(conn.capabilities.includes("session.persistence"), "static deferred capabilities must be returned immediately");

      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      const catStart = performance.now();
      await conn.send({ type: "catalog", requestId: "cat-warm" });
      await waitFor(() => received.some((e) => e.type === "catalog" && e.requestId === "cat-warm"));
      assert.ok(performance.now() - catStart < 500, "catalog must be served locally without waiting for prewarm probe");
      assert.equal(connectCalls, 1, "catalog must not start a second probe");
      assert.equal(fake.sent.length, 0);

      // Let the background probe run measurably long, then finish successfully.
      await sleep(60);
      resolveWarm(fake.inner);
      await waitFor(() => infoLines.some((l) => l.includes("dsh-managed base connect completed")));
      assert.equal(connectCalls, 1, "completed prewarm is single-flight");
      assert.equal(fake.closeCount(), 0);

      await openAndReady(conn, fake, "open-hit", "sess-hit", dir, received, 30);
      await waitFor(() => infoLines.some((l) => l.includes(SUMMARY_MARKER)));
      const summaries = [...infoLines, ...warnLines].filter((l) => l.includes(SUMMARY_MARKER));
      assert.equal(summaries.length, 1);
      const fields = parseSummary(summaries[0]!);
      assert.equal(fields.get("outcome"), "ready");
      assert.ok(numericField(fields, "totalMs") >= 20);
      assert.ok(numericField(fields, "probeMs") <= 2, `warm hit must not wait for probe; probeMs=${fields.get("probeMs")}`);
      assert.ok(numericField(fields, "probeConnectMs") <= 2, `warm hit probeConnectMs must be ~0; got ${fields.get("probeConnectMs")}`);
      assert.ok(numericField(fields, "probeWarmMs") >= 40, `background probe duration must stay visible; got ${fields.get("probeWarmMs")}`);
      assert.ok(numericField(fields, "openedMs") >= 20, "real-session wait must be attributed to openedMs");
      assert.equal(connectCalls, 1, "first open hitting the warm probe must not spawn another probe");

      await conn.close();
      assert.equal(fake.closeCount(), 1);
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B2: first open arriving during prewarm joins the same single-flight probe (never a second probe) and reports its synchronous wait",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-join-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      let resolveWarm!: (c: ProviderConnection) => void;
      const warmDeferred = new Promise<ProviderConnection>((resolve) => { resolveWarm = resolve; });
      let connectCalls = 0;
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
          connect: () => {
            connectCalls += 1;
            return warmDeferred;
          },
        }),
      });

      const conn = await connectManaged(provider);
      assert.equal(connectCalls, 1, "connect() must already have the background prewarm in flight");
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));

      const openStartedAt = performance.now();
      await conn.send(openInput("open-join", "sess-join", dir));
      await waitFor(() => infoLines.some((l) => l.includes("session open started") && l.includes("sessionId=sess-join")));
      await sleep(75);
      assert.equal(connectCalls, 1, "open during prewarm must reuse the in-flight probe, never start a second one");
      assert.equal(fake.sent.length, 0, "open must wait for the shared probe before dispatching session.open");
      assert.ok(performance.now() - openStartedAt >= 70);

      resolveWarm(fake.inner);
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-join"));
      assert.equal(connectCalls, 1, "single base provider connect across prewarm + first open");
      fake.emit({ type: "session.opened", requestId: "open-join", sessionId: "sess-join", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-join", sessionId: "sess-join" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-join"));
      await waitFor(() => infoLines.some((l) => l.includes(SUMMARY_MARKER)));
      const summary = [...infoLines, ...warnLines].find((l) => l.includes(SUMMARY_MARKER))!;
      const fields = parseSummary(summary);
      const probeMs = numericField(fields, "probeMs");
      const probeConnectMs = numericField(fields, "probeConnectMs");
      const probeWarmMs = numericField(fields, "probeWarmMs");
      assert.ok(probeMs >= 55, `open must report the remaining synchronous probe wait; probeMs=${probeMs}`);
      assert.ok(probeConnectMs >= 55, `synchronous probe wait must not look like a warm hit; probeConnectMs=${probeConnectMs}`);
      assert.ok(probeWarmMs >= 55, `background probe total duration expected >=55ms; got ${probeWarmMs}`);
      await conn.close();
      assert.equal(fake.closeCount(), 1);
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B3: prewarm failure avoids unhandledRejection, logs one redacted bounded throttled warning, resets innerPromise, and first open retries successfully",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-fail-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFakeInner();
      let connectCalls = 0;
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 5000,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            if (connectCalls === 1) {
              return Promise.reject(new Error(`warm boom sk-ff-test Bearer abc123token ${"X".repeat(400)}`));
            }
            return Promise.resolve(fake.inner);
          },
        }),
      });

      const conn = await connectManaged(provider);
      assert.equal(connectCalls, 1, "prewarm must be attempted during connect");
      await waitFor(() => warnLines.some((l) => l.includes("base connect failed")));
      await sleep(40);
      assert.equal(unhandled.length, 0, "failed background prewarm must never become unhandledRejection");
      const failedWarnings = warnLines.filter((l) => l.includes("dsh-managed base connect failed"));
      assert.equal(failedWarnings.length, 1, "a single prewarm failure emits exactly one warning");
      const warning = failedWarnings[0]!;
      assert.match(warning, /base connect failed after \d+ms/);
      assert.equal(/[\r\n]/.test(warning), false, "warning must be single-line");
      assert.ok(warning.length <= 320, `warning must stay bounded, got ${warning.length}`);
      for (const forbidden of ["sk-ff-test", "abc123token", "X".repeat(80)]) {
        assert.equal(warning.includes(forbidden), false, "prewarm failure warning must be redacted/capped");
      }

      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await conn.send(openInput("open-retry", "sess-retry", dir));
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-retry"));
      assert.equal(connectCalls, 2, "first open after prewarm failure must trigger a fresh probe attempt");
      fake.emit({ type: "session.opened", requestId: "open-retry", sessionId: "sess-retry", capabilities: ["prompt.message"], restoration: "core", cwd: dir });
      fake.emit({ type: "session.ready", requestId: "open-retry", sessionId: "sess-retry" });
      await waitFor(() => received.some((e) => e.type === "session.ready" && e.requestId === "open-retry"));
      assert.equal(unhandled.length, 0);
      await conn.close();
      assert.equal(fake.closeCount(), 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B4: repeated prewarm failures are throttled to first + every tenth without unhandledRejection, while each connection still returns static capabilities",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-throttle-"));
    const proxy = new LocalUpstreamProxy();
    const warnLines: string[] = [];
    t.mock.method(console, "info", () => undefined);
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = await makeManagedStore(dir);
      let connectCalls = 0;
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            return Promise.reject(new Error(`dsh temporarily unavailable sk-ff-test ${"Y".repeat(300)}`));
          },
        }),
      });

      for (let attempt = 1; attempt <= 11; attempt += 1) {
        const conn = await connectManaged(provider);
        assert.equal(connectCalls, attempt, `attempt ${attempt}: connect() returns static capabilities without awaiting rejection`);
        assert.ok(conn.capabilities.includes("session.persistence"));
        await sleep(15);
        await conn.close();
      }
      await sleep(40);
      assert.equal(connectCalls, 11);
      const warnings = warnLines.filter((l) => l.includes("dsh-managed base connect failed"));
      assert.equal(warnings.length, 2, "throttle must log the 1st and 10th consecutive prewarm failure only");
      assert.equal(unhandled.length, 0, "no background prewarm rejection may escape as unhandledRejection");
      for (const line of warnings) {
        assert.equal(line.includes("sk-ff-test"), false);
        assert.equal(line.includes("Y".repeat(80)), false);
        assert.ok(line.length <= 320);
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B5: close() during pending prewarm is bounded, and a late probe success immediately terminates the underlying runtime/child exactly once",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-close-"));
    const proxy = new LocalUpstreamProxy();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    // Holder object: child is assigned inside the fake base provider's connect callback.
    const holder: { child: ChildProcess | null; exitPromise: Promise<void> | null } = { child: null, exitPromise: null };
    try {
      const store = await makeManagedStore(dir);
      let resolveWarm!: (c: ProviderConnection) => void;
      const warmDeferred = new Promise<ProviderConnection>((resolve) => { resolveWarm = resolve; });
      let connectCalls = 0;
      let closes = 0;
      const inner: ProviderConnection = {
        version: 1,
        capabilities: ["prompt.message", "session.configure", "permission"],
        send: async () => undefined,
        onEvent: () => () => undefined,
        close: async () => {
          closes += 1;
          const running = holder.child;
          if (running && running.exitCode === null && running.signalCode === null) {
            const exited = new Promise<void>((resolveExit) => running.once("exit", () => resolveExit()));
            running.kill();
            await exited;
          }
        },
      };
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            // Fake underlying SDK probe process: stays alive until inner.close() kills it.
            const spawned = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore", windowsHide: true });
            holder.child = spawned;
            holder.exitPromise = new Promise<void>((resolveExit) => spawned.once("exit", () => resolveExit()));
            return warmDeferred;
          },
        }),
      });

      const conn = await connectManaged(provider);
      assert.equal(connectCalls, 1, "prewarm probe must have been started before connect returned");
      assert.ok(holder.child && holder.child.pid !== undefined && holder.child.exitCode === null, "probe runtime process must be alive while pending");
      const closeStart = performance.now();
      await conn.close();
      const closeElapsed = performance.now() - closeStart;
      assert.ok(closeElapsed < 3500, `close() during pending probe must be bounded, took ${closeElapsed.toFixed(0)}ms`);
      assert.equal(closes, 0, "underlying runtime cannot be closed before it exists");
      await conn.close();

      // The in-flight SDK probe resolves late: attachInner must observe closed and close it immediately.
      resolveWarm(inner);
      await Promise.race([
        holder.exitPromise!,
        sleep(5000).then(() => { throw new Error("late probe runtime child was not terminated within 5s"); }),
      ]);
      assert.ok(holder.child!.exitCode !== null || holder.child!.signalCode !== null, "late-resolved probe child must be terminated (no orphan process)");
      await waitFor(() => closes === 1);
      await sleep(30);
      assert.equal(closes, 1, "late inner must be closed exactly once");
      assert.equal(unhandled.length, 0, "close during pending prewarm must not leak rejections or throw");

      // Underlying child process is a real process started by this test only; verify gone.
      assert.throws(() => process.kill(holder.child!.pid!, 0), /ESRCH/);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (holder.child && holder.child.exitCode === null && holder.child.signalCode === null) {
        try { holder.child.kill(); } catch { /* ignore */ }
      }
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B6: close() during pending prewarm followed by a late rejection stays handled, bounded and idempotent",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-closerej-"));
    const proxy = new LocalUpstreamProxy();
    t.mock.method(console, "info", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = await makeManagedStore(dir);
      let rejectWarm!: (err: Error) => void;
      const warmDeferred = new Promise<ProviderConnection>((_, reject) => { rejectWarm = reject; });
      let connectCalls = 0;
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            return warmDeferred;
          },
        }),
      });
      const conn = await connectManaged(provider);
      assert.equal(connectCalls, 1);
      const closeStart = performance.now();
      await conn.close();
      assert.ok(performance.now() - closeStart < 3500, "close must stay bounded while probe is pending");
      rejectWarm(new Error("late probe failure sk-ff-test Bearer abc123token"));
      await sleep(60);
      assert.equal(unhandled.length, 0, "late prewarm rejection after close must stay handled");
      await conn.close();
      assert.equal(connectCalls, 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B7: after the SDK warmProbe idle window closes only the probe runtime, the warmed logical connection remains usable; first open reports probeMs/probeConnectMs≈0 without a second base probe",
  { timeout: 25_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-idle-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFaithfulWarmProbeInner();
      let resolveWarm!: (c: ProviderConnection) => void;
      const warmDeferred = new Promise<ProviderConnection>((resolve) => { resolveWarm = resolve; });
      let connectCalls = 0;
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            return warmDeferred;
          },
        }),
      });

      const conn = await connectManaged(provider);
      assert.equal(connectCalls, 1);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      await sleep(40);
      // SDK connect() returns the outer logical connection after starting the warmProbe timer.
      fake.startWarmProbe();
      resolveWarm(fake.inner);
      await waitFor(() => infoLines.some((l) => l.includes("dsh-managed base connect completed")));
      assert.equal(fake.closeCount(), 0);
      assert.equal(fake.probeState(), "warm");

      // Real 5s window from SDK WARM_PROBE_IDLE_MS: the SDK closes only the warm probe runtime.
      // The outer logical connection stays open and usable, and no second base connect is spawned.
      await sleep(5200);
      assert.equal(connectCalls, 1);
      assert.equal(fake.closeCount(), 0);
      assert.equal(fake.probeState(), "closed");
      assert.equal(fake.probeCloseCount(), 1, "SDK warmProbe idle timer must reclaim the probe runtime exactly once");

      await openAndReady(conn, fake, "open-idle", "sess-idle", dir, received, 30);
      await waitFor(() => infoLines.some((l) => l.includes(SUMMARY_MARKER)));
      const fields = parseSummary([...infoLines, ...warnLines].find((l) => l.includes(SUMMARY_MARKER))!);
      assert.equal(fields.get("outcome"), "ready");
      assert.ok(numericField(fields, "probeMs") <= 2, `idle-expired warm hit must still be a hit; probeMs=${fields.get("probeMs")}`);
      assert.ok(numericField(fields, "probeConnectMs") <= 2, `idle-expired warm hit must report probeConnectMs≈0; got ${fields.get("probeConnectMs")}`);
      assert.ok(numericField(fields, "openedMs") >= 20);
      assert.equal(connectCalls, 1, "first open after idle window reuses prewarmed base connection");
      assert.equal(fake.warmProbeWasDiscardedOnOpen(), false, "probe was already reclaimed by the idle timer before open");
      assert.equal(fake.probeCloseCount(), 1, "outer session.open must not double-close the already reclaimed probe");
      await conn.close();
      assert.equal(fake.closeCount(), 1);
      assert.equal(fake.probeCloseCount(), 1, "outer close must not double-close the already reclaimed probe");
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "R96-B8: abnormal warmProbe loss is invisible to the outer connection (probe emit is a no-op); first open discards the unusable probe and still succeeds without a second base probe",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-r96b-abnormal-"));
    const proxy = new LocalUpstreamProxy();
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infoLines.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); });
    try {
      const store = await makeManagedStore(dir);
      const fake = makeFaithfulWarmProbeInner();
      let resolveWarm!: (c: ProviderConnection) => void;
      const warmDeferred = new Promise<ProviderConnection>((resolve) => { resolveWarm = resolve; });
      let connectCalls = 0;
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles: new Set<string>(),
        startupSummaryThresholdMs: 20,
        createBaseProvider: () => ({
          id: "dsh-managed",
          label: "DSH",
          connect: () => {
            connectCalls += 1;
            return warmDeferred;
          },
        }),
      });

      const conn = await connectManaged(provider);
      assert.equal(connectCalls, 1);
      const received: ProviderEvent[] = [];
      conn.onEvent((event) => received.push(event));
      fake.startWarmProbe();
      resolveWarm(fake.inner);
      await waitFor(() => infoLines.some((l) => l.includes("dsh-managed base connect completed")));
      assert.equal(fake.probeState(), "warm");
      assert.equal(fake.probeCloseCount(), 0);

      // The SDK-side probe runtime can die/disconnect after the capability probe already returned.
      // Real SDK contract: the probe was started with emit: () => undefined and is not registered in
      // `sessions`, so no ProviderEvent reaches the outer connection or the managed wrapper.
      fake.loseWarmProbeAbnormally();
      await sleep(25);
      assert.equal(connectCalls, 1);
      assert.equal(fake.probeState(), "lost");
      assert.equal(fake.probeCloseCount(), 0, "raw probe loss alone does not call the SDK discard path");
      assert.equal(
        received.some((event) => event.type === "session.runtime_failed" || (event.type === "session.closed" && event.sessionId === "capability-probe")),
        false,
        "SDK must never forward probe-runtime loss through the outer connection",
      );

      await openAndReady(conn, fake, "open-abnormal", "sess-abnormal", dir, received, 30);
      assert.equal(fake.warmProbeWasDiscardedOnOpen(), true, "real session.open always discards the warmProbe slot first");
      assert.equal(fake.probeState(), "closed");
      assert.equal(fake.probeCloseCount(), 1, "unusable warm probe runtime is closed exactly once by discardWarmProbe");
      await waitFor(() => infoLines.some((l) => l.includes(SUMMARY_MARKER)));
      const fields = parseSummary([...infoLines, ...warnLines].find((l) => l.includes(SUMMARY_MARKER))!);
      assert.equal(fields.get("outcome"), "ready");
      assert.ok(numericField(fields, "probeMs") <= 2);
      assert.ok(numericField(fields, "probeConnectMs") <= 2, "abnormal probe loss must not turn a warmed hit into a cold probe wait");
      assert.equal(connectCalls, 1, "outer connection remains valid; no second probe is spawned");
      await conn.close();
      assert.equal(fake.closeCount(), 1);
      assert.equal(fake.probeCloseCount(), 1);
    } finally {
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
