/**
 * fix-r4 F3 回归（先红后绿）：managed-provider open 阶段单次结算 + auto-close Layer A 扫尾。
 *
 * 缺陷 D1（P1, C4/C3）：端到端预算先到点结算后，派发前 await 随后【拒绝】时三处 catch 缺世代守卫
 *   → 二次 cleanupOpenFailure：宿主重复 request.failed(open)、重复 session open failed warn。
 *   对照：同一 await【成功 resolve】走已升级的恢复守卫 → 恰一次结算。
 * 缺陷 D2（P2, C4）：auto-close 通用错误出口（重试耗尽 / request.failed 非 Unknown session）把记录移出
 *   awaitingCloseById 却不调度 Layer A，close() 的 allRecords 漏掉 → 被推迟的 ephemeral 原生残留永不回收。
 *   自查新实例：request.failed(auto-close) 的 "Unknown session + seenReady" 分支同样漏掉 Layer A。
 *
 * 确定性交错：用可手动 resolve/reject 的 deferred 控制派发前 await；先 waitFor 观测预算结算事件，再触发
 *   晚到 reject/resolve，从而确定性地枚举"预算先 / SDK 先"两种先后，绝不以 sleep 赌时序。
 * 替身贴合 @getpaseo/plugin@0.20.3 真实契约：send fire-and-forget；session.close 未登记同步抛 Unknown session；
 *   open 失败 SDK 先 runtime.close() 再 request.failed。Layer A 夹具仅写本用例临时目录。
 */
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const waitFor = async (predicate: () => boolean, timeoutMs = 4000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 5));
};
const exists = async (p: string): Promise<boolean> => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeManagedStore = async (dir: string): Promise<SupplierStore> => {
  const store = new SupplierStore({
    providersFilePath: join(dir, "tp-ff-providers.json"),
    secretsFilePath: join(dir, "tp-ff-secrets.json"),
  });
  await store.load();
  const model = inferModelDefaults("deepseek-v4.1-flash-1017");
  await store.upsertSupplier({
    supplier: {
      id: "tp-ff",
      displayName: "Managed Settle",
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

const openInput = (requestId: string, sessionId: string, cwd: string, persist = true): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: { cwd, env: {}, mcpServers: {}, model: '["tp-ff","deepseek-v4.1-flash-1017"]', settings: {}, persist },
});

/** 契约替身：send fire-and-forget；session.close 未登记同步抛 Unknown session；可配置 close 故障。 */
const makeInner = (closeBehavior: "unknown-session" | "generic" | "ok" = "unknown-session") => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  const registered = new Set<string>();
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      if (input.type === "session.close") {
        if (closeBehavior === "generic") throw new Error("transport broken (simulated)");
        if (closeBehavior === "unknown-session" && !registered.has(input.sessionId)) {
          throw new Error(`Unknown session ${input.sessionId}`);
        }
      }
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
    emit: (event: ProviderEvent) => {
      for (const l of listeners) l(event);
    },
  };
};

const connectManaged = (provider: ReturnType<typeof createManagedDshProvider>): Promise<ProviderConnection> =>
  provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: ["prompt.message", "session.configure"],
  });

interface LogCapture {
  info: string[];
  warn: string[];
  restore: () => void;
}
const captureLogs = (): LogCapture => {
  const info: string[] = [];
  const warn: string[] = [];
  const origInfo = console.info;
  const origWarn = console.warn;
  console.info = (...args: unknown[]) => {
    info.push(args.map((a) => String(a)).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    warn.push(args.map((a) => String(a)).join(" "));
  };
  return {
    info,
    warn,
    restore: () => {
      console.info = origInfo;
      console.warn = origWarn;
    },
  };
};
const failedOpenCount = (events: ProviderEvent[], requestId: string): number =>
  events.filter((e) => e.type === "request.failed" && e.requestId === requestId).length;
const openFailedWarnCount = (logs: LogCapture, sessionId: string): number =>
  logs.warn.filter((l) => l.includes("session open failed") && l.includes(`sessionId=${sessionId}`)).length;

// ---------------------------------------------------------------------------
// D1：预算先到点，派发前 await 随后拒绝/兑现 → 恰一次结算
// ---------------------------------------------------------------------------

/**
 * 通用 D1 场景：注入小预算，控制派发前某个 await 在预算结算后才 reject/resolve。
 * triggerLate 在"观测到预算已结算"之后被调用，从而确定性地构造"预算先、结果晚"交错。
 */
async function runD1Scenario(
  name: string,
  opts: {
    budgetMs: number;
    makeConnect: (inner: ReturnType<typeof makeInner>) => () => Promise<ProviderConnection>;
    proxyEnsureStarted?: () => Promise<{ port: number; baseUrl: string }>;
    storeEnsureLoadedAfterFirst?: () => Promise<void>;
    triggerLate: () => void;
  },
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-settle-d1-"));
  const proxy = new LocalUpstreamProxy();
  await proxy.ensureStarted();
  if (opts.proxyEnsureStarted) {
    (proxy as unknown as { ensureStarted: () => Promise<{ port: number; baseUrl: string }> }).ensureStarted =
      opts.proxyEnsureStarted;
  }
  const activePatchFiles = new Set<string>();
  const logs = captureLogs();
  const fake = makeInner();
  let conn: ProviderConnection | undefined;
  try {
    const store = await makeManagedStore(dir);
    if (opts.storeEnsureLoadedAfterFirst) {
      const realEnsureLoaded = store.ensureLoaded.bind(store);
      let calls = 0;
      store.ensureLoaded = async () => {
        calls += 1;
        if (calls === 1) return realEnsureLoaded();
        return opts.storeEnsureLoadedAfterFirst!();
      };
    }
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles,
      openSetupTimeoutMs: opts.budgetMs,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: opts.makeConnect(fake) }),
    });
    conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send(openInput("open-d1", "sess-d1", dir));
    // 确定性顺序：先观测预算结算（宿主收到唯一 failed），再触发晚到结果。
    await waitFor(() => failedOpenCount(events, "open-d1") >= 1);
    assert.equal(failedOpenCount(events, "open-d1"), 1, `${name}: budget must settle exactly once`);

    // 预算已结算，openSetup 仍悬挂在受控 await；现在触发晚到 reject/resolve。
    opts.triggerLate();
    await flush();
    assert.equal(failedOpenCount(events, "open-d1"), 1, `${name}: late result must not re-settle open`);
    assert.equal(openFailedWarnCount(logs, "sess-d1"), 1, `${name}: exactly one session open failed warn`);
    assert.equal(activePatchFiles.size, 0, `${name}: no patch resource leak`);
    assert.equal(
      events.some((e) => e.type === "session.ready" && e.requestId === "open-d1"),
      false,
      `${name}: late ready must not be forwarded`,
    );
    await conn.close();
  } finally {
    logs.restore();
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

test("D1-S1 ensureInner: budget settles first, late connect reject does not re-settle (single failed/warn)", { timeout: 15_000 }, async () => {
  const gate = deferred<ProviderConnection>();
  await runD1Scenario("S1", {
    budgetMs: 60,
    makeConnect: () => () => gate.promise,
    triggerLate: () => gate.reject(new Error("ACP provider dsh-managed did not initialize (simulated)")),
  });
});

test("D1-S2 proxy.ensureStarted: budget settles first, late proxy reject does not re-settle", { timeout: 15_000 }, async () => {
  const gate = deferred<{ port: number; baseUrl: string }>();
  await runD1Scenario("S2", {
    budgetMs: 60,
    makeConnect: (fake) => async () => fake.inner,
    proxyEnsureStarted: () => gate.promise,
    triggerLate: () => gate.reject(new Error("proxy listen failed (simulated)")),
  });
});

test("D1-S3 store.ensureLoaded: budget settles first, late store reject does not re-settle", { timeout: 15_000 }, async () => {
  const gate = deferred<void>();
  await runD1Scenario("S3", {
    budgetMs: 60,
    makeConnect: (fake) => async () => fake.inner,
    storeEnsureLoadedAfterFirst: () => gate.promise,
    triggerLate: () => gate.reject(new Error("store load failed (simulated)")),
  });
});

test("D1-S4 control: budget settles first, late connect resolve is silently torn down (single settlement)", { timeout: 15_000 }, async () => {
  const gate = deferred<ProviderConnection>();
  const fake = makeInner();
  await runD1Scenario("S4", {
    budgetMs: 60,
    makeConnect: () => () => gate.promise,
    triggerLate: () => gate.resolve(fake.inner),
  });
});

test("D1 ordering: SDK initialize timeout BEFORE budget settles once with the SDK reason", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-settle-sdkfirst-"));
  const proxy = new LocalUpstreamProxy();
  await proxy.ensureStarted();
  const logs = captureLogs();
  const fake = makeInner();
  const gate = deferred<ProviderConnection>();
  let conn: ProviderConnection | undefined;
  try {
    const store = await makeManagedStore(dir);
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles: new Set<string>(),
      openSetupTimeoutMs: 1000, // 预算远大于 SDK 拒绝时刻 → SDK 先结算
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: () => gate.promise }),
    });
    conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    await conn.send(openInput("open-sdk", "sess-sdk", dir));
    // SDK initialize 超时先于预算：立即拒绝 connect。
    gate.reject(new Error("ACP provider dsh-managed did not initialize (simulated)"));
    await waitFor(() => failedOpenCount(events, "open-sdk") >= 1);
    await flush();
    assert.equal(failedOpenCount(events, "open-sdk"), 1);
    assert.equal(openFailedWarnCount(logs, "sess-sdk"), 1);
    const failed = events.find((e) => e.type === "request.failed" && e.requestId === "open-sdk");
    assert.ok(failed && failed.type === "request.failed");
    assert.match(failed.error.message, /did not initialize/);
    await conn.close();
  } finally {
    logs.restore();
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D2：auto-close 各错误出口 → close() 扫尾调度 Layer A，原生残留被回收
// ---------------------------------------------------------------------------

const setupNativeArtifacts = async (dshHome: string, uuid: string) => {
  const transcript = join(dshHome, "sessions", "proj-slug", uuid);
  const projcache = join(dshHome, "storages", "session_projcache", "sessions", `${uuid}.json`);
  await mkdir(transcript, { recursive: true });
  await mkdir(dirname(projcache), { recursive: true });
  await writeFile(join(transcript, "session.v4.jsonl.zstd"), "dummy-header");
  await writeFile(projcache, "{}");
  return { transcript, projcache };
};

/** 已派发后预算到点（deferEphemeralCleanup=true）→ auto-close；返回 conn 与夹具。 */
async function setupDispatchedEphemeral(
  closeBehavior: "unknown-session" | "generic" | "ok",
  budgetMs = 300,
) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-settle-d2-"));
  const dshHome = join(dir, "dshhome");
  const uuid = randomUUID();
  const { transcript, projcache } = await setupNativeArtifacts(dshHome, uuid);
  const proxy = new LocalUpstreamProxy();
  await proxy.ensureStarted();
  const store = await makeManagedStore(dir);
  const fake = makeInner(closeBehavior);
  const provider = createManagedDshProvider({
    proxy,
    supplierStore: store,
    dshHome,
    patchDir: join(dir, "patches"),
    launcherPath: join(dir, "unused-launcher.mjs"),
    activePatchFiles: new Set<string>(),
    openSetupTimeoutMs: budgetMs,
    createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
  });
  const conn = await connectManaged(provider);
  const events: ProviderEvent[] = [];
  conn.onEvent((e) => events.push(e));
  await conn.send(openInput("open-d2", "sess-d2", dir, false));
  await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-d2"));
  fake.emit({
    type: "session.opened",
    requestId: "open-d2",
    sessionId: "sess-d2",
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd: dir,
    persistence: { version: 1, data: { sessionId: uuid } },
  });
  // 永不 ready → 预算在已派发后到点 → startAutoClose（Layer A 推迟）。
  await waitFor(() => failedOpenCount(events, "open-d2") >= 1);
  return { dir, dshHome, uuid, transcript, projcache, proxy, conn, fake, events };
}

test("D2 exit request.failed(auto-close) generic: close() sweeps deferred Layer A, residue removed", { timeout: 20_000 }, async () => {
  const s = await setupDispatchedEphemeral("ok");
  const logs = captureLogs();
  try {
    await waitFor(() => s.fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-d2"));
    const autoClose = s.fake.sent.find((i) => i.type === "session.close" && i.sessionId === "sess-d2");
    assert.ok(autoClose && autoClose.type === "session.close");
    // inner 以通用传输错误拒绝 auto-close（非 Unknown session）→ 通用错误出口。
    s.fake.emit({ type: "request.failed", requestId: autoClose.requestId, error: { message: "transport broken (simulated)" } });
    await flush();
    assert.equal(await exists(s.transcript), true, "residue must remain before close (child unconfirmed)");
    await s.conn.close();
    const deadline = Date.now() + 6000;
    while ((await exists(s.transcript)) || (await exists(s.projcache))) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(await exists(s.transcript), false, "close() must sweep deferred Layer A transcript");
    assert.equal(await exists(s.projcache), false, "close() must sweep deferred Layer A projcache");
    assert.equal(failedOpenCount(s.events, "open-d2"), 1);
  } finally {
    logs.restore();
    await s.conn.close().catch(() => undefined);
    await s.proxy.close().catch(() => undefined);
    await rm(s.dir, { recursive: true, force: true });
  }
});

test("D2 exit retry-exhausted: close() sweeps deferred Layer A after backoff exhaustion", { timeout: 25_000 }, async () => {
  const s = await setupDispatchedEphemeral("generic");
  const logs = captureLogs();
  try {
    // session.close 持续通用错误 → 5 次退避重试耗尽（~1.2s）→ failedExhausted 出口。
    await waitFor(() => logs.warn.some((l) => l.includes("Failed to auto-close canceled opening session sess-d2")), 8000);
    assert.equal(await exists(s.transcript), true, "residue must remain before close (child unconfirmed)");
    await s.conn.close();
    await flush();
    assert.equal(await exists(s.transcript), false, "close() must sweep transcript after exhaustion");
    assert.equal(await exists(s.projcache), false, "close() must sweep projcache after exhaustion");
    assert.equal(failedOpenCount(s.events, "open-d2"), 1);
  } finally {
    logs.restore();
    await s.conn.close().catch(() => undefined);
    await s.proxy.close().catch(() => undefined);
    await rm(s.dir, { recursive: true, force: true });
  }
});

test("D2 new instance Unknown-session+seenReady: confirmed-closed exit schedules Layer A (residue removed)", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-settle-d2unknown-"));
  const dshHome = join(dir, "dshhome");
  const uuid = randomUUID();
  const { transcript, projcache } = await setupNativeArtifacts(dshHome, uuid);
  const proxy = new LocalUpstreamProxy();
  await proxy.ensureStarted();
  const logs = captureLogs();
  let conn: ProviderConnection | undefined;
  try {
    const store = await makeManagedStore(dir);
    const fake = makeInner("ok");
    const provider = createManagedDshProvider({
      proxy,
      supplierStore: store,
      dshHome,
      patchDir: join(dir, "patches"),
      launcherPath: join(dir, "unused-launcher.mjs"),
      activePatchFiles: new Set<string>(),
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: async () => fake.inner }),
    });
    conn = await connectManaged(provider);
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    await conn.send(openInput("open-u", "sess-u", dir, false));
    await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-u"));
    // opening 期间宿主 close → ready 触发 auto-close（seenReady=true）。
    await conn.send({ type: "session.close", requestId: "close-u", sessionId: "sess-u" });
    fake.emit({
      type: "session.opened",
      requestId: "open-u",
      sessionId: "sess-u",
      capabilities: ["prompt.message"],
      restoration: "core",
      cwd: dir,
      persistence: { version: 1, data: { sessionId: uuid } },
    });
    fake.emit({ type: "session.ready", requestId: "open-u", sessionId: "sess-u" });
    await waitFor(() => fake.sent.some((i) => i.type === "session.close" && i.sessionId === "sess-u"));
    const autoClose = fake.sent.find((i) => i.type === "session.close" && i.sessionId === "sess-u");
    assert.ok(autoClose && autoClose.type === "session.close");
    // inner 确认无登记残留（Unknown session）且 seenReady=true → 确认关闭出口。
    fake.emit({ type: "request.failed", requestId: autoClose.requestId, error: { message: "Unknown session" } });
    await flush();
    await conn.close();
    await flush();
    assert.equal(await exists(transcript), false, "confirmed-closed exit must schedule Layer A transcript");
    assert.equal(await exists(projcache), false, "confirmed-closed exit must schedule Layer A projcache");
    assert.equal(events.some((e) => e.type === "request.failed" && e.requestId === autoClose.requestId), false);
  } finally {
    logs.restore();
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});