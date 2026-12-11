/**
 * fix-r4 F3 主控验收返工（C2）：共享 base connect 的 SDK initialize 超时不得由某个 open 的剩余预算决定。
 *
 * 违例模式（COMMON 第 2 节 C2 / R4 antigravity-accounts P1 同构）：ensureInner 单飞下把
 *   baseAcpOptions.startupTimeoutMs 临时改成"发起者这次 open 的剩余预算"。base connect 是整条连接
 *   所有会话共享的单飞操作；发起者预算很小会把共享 connect 的初始化窗口缩短，随后加入的其他 open
 *   与连接级调用方被提前判失败。
 *
 * 契约：共享 connect 始终使用自身的 SDK 超时（startupTimeoutMs）；open 的端到端预算只结算"本次 open
 *   对共享 connect 的等待"（settleOpen 闩），共享 connect 继续运行，晚到成功供后续 open 复用。
 *
 * 替身贴合 @getpaseo/plugin@0.20.3 真实契约：base connect 在 connect 时读取 acpOptions.startupTimeoutMs，
 *   并让 initialize 与该超时竞速（connection.js AcpRuntime.start withTimeout）。
 * 确定性：initialize 完成由 deferred 手动控制；断言"捕获的共享 connect 超时 === 完整 startupTimeoutMs"
 *   与"A 预算到期只结算 A、B 随后正常 ready"，不以 sleep 赌时序。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import type { RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const waitFor = async (predicate: () => boolean, timeoutMs = 6000, stepMs = 5): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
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
      displayName: "Managed Shared",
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
  config: { cwd, env: {}, mcpServers: {}, model: '["tp-ff","deepseek-v4.1-flash-1017"]', settings: {}, persist: true },
});

const makeInner = () => {
  const sent: ProviderInput[] = [];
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
  return { inner, sent, emit: (event: ProviderEvent) => { for (const l of listeners) l(event); } };
};

/**
 * 契约 faithful base provider：connect 时读取 acpOptions.startupTimeoutMs（与真实 SDK 一致），
 * initialize 由 initGate 手动完成，并与读取到的超时竞速；超时即拒绝 "did not initialize"。
 * captured 记录每次 connect 读到的 initialize 超时，供"共享 connect 不被某 open 预算缩短"断言。
 */
const makeSdkFaithfulBase = (initGate: Deferred<ProviderConnection>, captured: number[]) => {
  return (opts: RunAcpProviderOptions) => ({
    id: "dsh-managed",
    label: "DSH",
    connect: (): Promise<ProviderConnection> => {
      const timeoutMs = opts.acpOptions?.startupTimeoutMs ?? 10_000;
      captured.push(timeoutMs);
      return new Promise<ProviderConnection>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("ACP provider dsh-managed did not initialize (simulated)")),
          timeoutMs,
        );
        timer.unref?.();
        initGate.promise.then(
          (inner) => {
            clearTimeout(timer);
            resolve(inner);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    },
  });
};

const failedCount = (events: ProviderEvent[], requestId: string): number =>
  events.filter((e) => e.type === "request.failed" && e.requestId === requestId).length;

test(
  "C2: shared base connect keeps its own SDK initialize timeout; a small-budget initiator only settles itself, late success is reused by a joiner",
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-shared-connect-"));
    const proxy = new LocalUpstreamProxy();
    await proxy.ensureStarted();
    const activePatchFiles = new Set<string>();
    const initGate = deferred<ProviderConnection>();
    const captured: number[] = [];
    const fake = makeInner();
    let conn: ProviderConnection | undefined;
    try {
      const store = await makeManagedStore(dir);
      const provider = createManagedDshProvider({
        proxy,
        supplierStore: store,
        patchDir: join(dir, "patches"),
        launcherPath: join(dir, "unused-launcher.mjs"),
        activePatchFiles,
        // 发起者 A 的端到端预算远小于 SDK 自身初始化超时：若用 A 的剩余预算封顶共享 connect，
        // 捕获到的初始化超时会被缩短到 ~1000ms 而非完整 5000ms。
        openSetupTimeoutMs: 1000,
        startupTimeoutMs: 5000,
        createBaseProvider: makeSdkFaithfulBase(initGate, captured),
      });
      conn = await provider.connect({
        launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
        versions: [1],
        capabilities: ["prompt.message", "session.configure"],
      });
      const events: ProviderEvent[] = [];
      conn.onEvent((e) => events.push(e));

      // A 发起共享 connect（activeInner 为空，单飞 innerPromise 由 A 创建）。
      await conn.send(openInput("open-A", "sess-A", dir));
      await waitFor(() => captured.length >= 1);
      // 共享 connect 必须使用自身完整 SDK 超时，与发起者 A 的剩余预算无关（C2）。
      assert.equal(captured[0], 5000, "shared base connect must use its own full startupTimeoutMs, not the initiator's remaining budget");

      // B 随后加入同一在飞共享 connect（不同 sessionId，无 prev-wait）。
      await new Promise((r) => setTimeout(r, 300));
      await conn.send(openInput("open-B", "sess-B", dir));

      // A 的端到端预算到期：只结算 A（failed 恰 1），共享 connect 不被中止、继续运行。
      await waitFor(() => failedCount(events, "open-A") >= 1);
      assert.equal(failedCount(events, "open-A"), 1, "A budget expiry settles A exactly once");

      // 晚到成功：共享 connect 完成，供后续 open 复用；B 正常 ready（不被提前判失败）。
      initGate.resolve(fake.inner);
      await waitFor(() => fake.sent.some((i) => i.type === "session.open" && i.requestId === "open-B"));
      fake.emit({ type: "session.ready", requestId: "open-B", sessionId: "sess-B" });
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.requestId === "open-B"));
      assert.equal(failedCount(events, "open-B"), 0, "joiner B must not be prematurely failed by the initiator's budget");
      assert.equal(captured.length, 1, "B reuses the single shared connect (no second connect spawned)");

      await conn.close();
    } finally {
      initGate.resolve(fake.inner);
      if (conn) await conn.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);