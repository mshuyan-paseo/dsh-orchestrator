/**
 * v0.3.9 · 4.2 / DISPATCH 第 5 节：managed-provider 会话生命周期不变量随机交错测试。
 *
 * 设计依据：evidence/managed-provider-session-design.md（SessionRecord + 代次隔离 + 无绕过队列）。
 * 本文件在 v0.3.8 原代码上应当 FAIL（取证 M1=I2 热路径抢跑、M2=I1 自动关闭后迟到 ready 透传），
 * 在按设计重设计后的代码上应当全部通过。
 *
 * 约束：仅用 Node 内置 node:test / node:assert/strict / fs / os / path；自写 Mulberry32 带种子伪随机；
 * 不引入任何 npm 依赖；不修改 server/shared/client 源码；不读取真实凭据（store 用占位测试 key）。
 *
 * 运行：node --test tests/managed-provider.invariants.test.ts
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ProviderConnection,
  ProviderConnectRequest,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy, type UpstreamRouteConfig } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

// ---------------------------------------------------------------------------
// 自写 Mulberry32 带种子伪随机生成器（无外部依赖）
// ---------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 可控假定时器：替换 globalThis.setTimeout/clearTimeout，提供确定性推进与存活计数（I4）。
// 代理已预先 ensureStarted（缓存），managed 模式 connect 不走 grace，故场景内定时器主要是
// fallbackCloseTimer(50ms) 与 auto-close 重试；全部由本时钟确定性驱动。
// ---------------------------------------------------------------------------
interface FakeTimer { id: number; at: number; fn: () => void }
class FakeClock {
  private timers = new Map<number, FakeTimer>();
  private nextId = 1;
  private now = 0;
  private origSet = globalThis.setTimeout;
  private origClear = globalThis.clearTimeout;

  install(): void {
    const self = this;
    globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const id = self.nextId++;
      const at = self.now + (typeof delay === "number" && delay > 0 ? delay : 0);
      self.timers.set(id, { id, at, fn: () => fn(...args) });
      const handle = { unref() {}, ref() {}, [Symbol.toPrimitive]: () => id };
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      if (handle == null) return;
      const id =
        typeof handle === "number"
          ? handle
          : Number((handle as { [Symbol.toPrimitive]?: () => number })[Symbol.toPrimitive]?.());
      if (Number.isFinite(id)) self.timers.delete(id);
    }) as typeof clearTimeout;
  }

  uninstall(): void {
    globalThis.setTimeout = this.origSet;
    globalThis.clearTimeout = this.origClear;
  }

  /** 推进 ms，按到期顺序触发（含触发中新建的定时器）。 */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let next: FakeTimer | null = null;
      for (const t of this.timers.values()) {
        if (t.at <= target && (next === null || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (!next) break;
      this.now = next.at;
      this.timers.delete(next.id);
      next.fn();
    }
    this.now = target;
  }

  /** 触发所有剩余定时器（用于终态清理校验前）。 */
  runAll(): void {
    for (;;) {
      let next: FakeTimer | null = null;
      for (const t of this.timers.values()) {
        if (next === null || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t;
      }
      if (!next) break;
      this.now = next.at;
      this.timers.delete(next.id);
      next.fn();
    }
  }

  pending(): number {
    return this.timers.size;
  }
}

/** 排空微任务与已完成的真实 I/O（setImmediate 未被假时钟替换）。 */
async function drain(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// ---------------------------------------------------------------------------
// 可控假下层连接：记录 send 序列与步序；支持脚本化抛错；事件由调度器显式 emit。
// ---------------------------------------------------------------------------
class FakeInnerConnection implements ProviderConnection {
  readonly version = 1;
  readonly capabilities: readonly string[] = ["prompt.message", "session.configure", "permission"];
  readonly sent: { input: ProviderInput; idx: number }[] = [];
  private listeners = new Set<(e: ProviderEvent) => void>();
  closeCount = 0;
  /** 脚本：对某 requestId 的 send 抛错（同步/异步）。 */
  throwOnSend = new Map<string, "sync" | "async">();
  private step = 0;

  async send(input: ProviderInput): Promise<void> {
    const idx = this.step++;
    this.sent.push({ input, idx });
    const rid = (input as { requestId?: string }).requestId;
    const mode = rid ? this.throwOnSend.get(rid) : undefined;
    if (mode === "sync") throw new Error(`fake inner send sync failure for ${rid}`);
    if (mode === "async") {
      await Promise.resolve();
      throw new Error(`fake inner send async failure for ${rid}`);
    }
  }

  emit(event: ProviderEvent): void {
    for (const l of Array.from(this.listeners)) l(event);
  }

  onEvent(listener: (e: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closeCount++;
  }

  /** 找到某 requestId 最近一次 send 的序号。 */
  idxOf(requestId: string): number | null {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      if ((this.sent[i].input as { requestId?: string }).requestId === requestId) return this.sent[i].idx;
    }
    return null;
  }
}

/** 追踪路由注册/注销，供 I4 校验无残留代理路由。 */
class RecordingProxy extends LocalUpstreamProxy {
  readonly activeTokens = new Set<string>();
  override registerSessionRoutes(
    routeToken: string,
    sessionId: string,
    routes: ReadonlyMap<string, string | UpstreamRouteConfig>,
  ): void {
    super.registerSessionRoutes(routeToken, sessionId, routes);
    this.activeTokens.add(routeToken);
  }
  override unregisterSessionRoutes(routeToken: string): void {
    super.unregisterSessionRoutes(routeToken);
    this.activeTokens.delete(routeToken);
  }
}

/** 可门控 ensureLoaded 的存储：制造慢 open 挂起窗口（M1 热路径并发）。 */
class GatedStore extends SupplierStore {
  gate: Promise<void> | null = null;
  override async ensureLoaded(): Promise<void> {
    const g = this.gate;
    if (g) await g;
    await super.ensureLoaded();
  }
}

// ---------------------------------------------------------------------------
// 输入构造（干净合规模型 ID，无控制字符/反引号，兼容 4.3 schema）
// ---------------------------------------------------------------------------
const SUPPLIER = "tp-inv";
const MODEL_A = "qwen4-max";
const MODEL_B = "deepseek-v4-pro";
const tuple = (m: string): string => JSON.stringify([SUPPLIER, m]);

function openInput(sessionId: string, requestId: string, cwd: string, model = MODEL_A): ProviderInput {
  return {
    type: "session.open",
    requestId,
    sessionId,
    history: "skip",
    config: { cwd, env: {}, mcpServers: {}, model: tuple(model), settings: {}, persist: true },
  };
}
function configureInput(sessionId: string, requestId: string, model = MODEL_B): ProviderInput {
  return { type: "session.configure", requestId, sessionId, changes: { model: tuple(model) } };
}
function promptInput(sessionId: string, clientMessageId: string): ProviderInput {
  return {
    type: "session.prompt",
    sessionId,
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "invariant probe" }] },
    },
  };
}
function closeInput(sessionId: string, requestId: string): ProviderInput {
  return { type: "session.close", requestId, sessionId };
}
function interruptInput(sessionId: string, requestId: string): ProviderInput {
  return { type: "session.interrupt", requestId, sessionId };
}

// ---------------------------------------------------------------------------
// 代次 oracle 与不变量校验
// ---------------------------------------------------------------------------
interface Gen {
  sessionId: string;
  genIndex: number;
  openRequestId: string;
  openSent: boolean;         // 该代次 open 是否已下发下层
  openFailed: boolean;       // open 失败（send 抛错或收到 request.failed）
  autoClosed: boolean;       // 观察到内部 auto-close
  closedReported: boolean;   // 宿主已收到归属本代次的 session.closed
  hostClosedCount: number;
}
type InvariantId = "I1" | "I2" | "I3" | "I4" | "I5";
interface Violation { invariant: InvariantId; detail: string }

interface HostRequest {
  requestId: string;
  kind: "open" | "configure" | "close" | "interrupt" | "catalog" | "sessions";
  sessionId: string | null;
  completed: number;
  failed: number;
  opened: number;
  ready: number;
  transientResult: number; // catalog/sessions 事件
}

const SEED_COUNT = 500;
const MIN_STEPS = 30;
const SESSION_POOL = ["s0", "s1", "s2", "s3"];

interface ScenarioResult {
  seed: number;
  violations: Violation[];
  ops: string[];
  steps: number;
}

async function runScenario(seed: number): Promise<ScenarioResult> {
  const rnd = mulberry32(seed);
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)];
  const chance = (p: number): boolean => rnd() < p;

  const ops: string[] = [];
  const violations: Violation[] = [];
  const flag = (invariant: InvariantId, detail: string): void => {
    violations.push({ invariant, detail });
    ops.push(`!! ${invariant}: ${detail}`);
  };
  const log = (s: string): void => { ops.push(s); };

  const dir = await mkdtemp(join(tmpdir(), `dsh-inv-${seed}-`));
  const patchDir = join(dir, "patches");
  await mkdir(patchDir, { recursive: true });
  const clock = new FakeClock();
  const proxy = new RecordingProxy();
  const inner = new FakeInnerConnection();
  const hostLog: ProviderEvent[] = [];
  const gens = new Map<string, Gen[]>();
  const hostRequests = new Map<string, HostRequest>();
  const promptRequests = new Map<string, { sessionId: string; resultCount: number }>();
  const emittedSettlement = new Set<string>();
  const emittedPromptSettlement = new Set<string>();
  let reqCounter = 0;
  const nextReq = (prefix: string): string => `${prefix}-${seed}-${reqCounter++}`;
  let steps = 0;

  const currentGen = (sessionId: string): Gen | undefined => {
    const list = gens.get(sessionId);
    return list && list.length ? list[list.length - 1] : undefined;
  };

  // 记录每个 configure/prompt 在「宿主发送时」的目标代次，供 I2 精确归属（避免误用观察时的最新代次）。
  const requestTargetGen = new Map<string, Gen>();

  // 宿主事件捕获 + I3 计数 + I1 迟到事件检测
  const onHostEvent = (e: ProviderEvent): void => {
    hostLog.push(e);
    if (e.type === "request.completed" || e.type === "request.failed") {
      const hr = hostRequests.get(e.requestId);
      if (hr) {
        if (e.type === "request.completed") {
          hr.completed++;
        } else {
          hr.failed++;
          if (hr.kind === "open" && hr.sessionId) {
            const g = gens.get(hr.sessionId)?.find((x) => x.openRequestId === e.requestId);
            if (g) g.openFailed = true;
          }
        }
      }
    } else if (e.type === "session.opened" || e.type === "session.ready") {
      if (e.requestId) {
        const hr = hostRequests.get(e.requestId);
        if (hr && hr.kind === "open") {
          if (e.type === "session.opened") hr.opened++;
          else hr.ready++;
        }
      }
    } else if (e.type === "catalog" || e.type === "sessions") {
      const hr = hostRequests.get(e.requestId);
      if (hr) hr.transientResult++;
    } else if (e.type === "session.prompt_result") {
      const pr = promptRequests.get(e.clientMessageId);
      if (pr) pr.resultCount++;
    } else if (e.type === "session.closed") {
      const g = currentGen(e.sessionId);
      if (g) {
        g.hostClosedCount++;
        g.closedReported = true;
      }
    }
  };

  // 记录宿主请求
  const registerHostInput = (input: ProviderInput): void => {
    if (input.type === "session.open") {
      const list = gens.get(input.sessionId) ?? [];
      const g: Gen = {
        sessionId: input.sessionId,
        genIndex: list.length + 1,
        openRequestId: input.requestId,
        openSent: false,
        openFailed: false,
        autoClosed: false,
        closedReported: false,
        hostClosedCount: 0,
      };
      list.push(g);
      gens.set(input.sessionId, list);
      hostRequests.set(input.requestId, {
        requestId: input.requestId, kind: "open", sessionId: input.sessionId,
        completed: 0, failed: 0, opened: 0, ready: 0, transientResult: 0,
      });
    } else if (input.type === "session.configure" || input.type === "session.close" || input.type === "session.interrupt") {
      hostRequests.set(input.requestId, {
        requestId: input.requestId, kind: input.type === "session.configure" ? "configure" : input.type === "session.close" ? "close" : "interrupt",
        sessionId: input.sessionId, completed: 0, failed: 0, opened: 0, ready: 0, transientResult: 0,
      });
      const tg = currentGen(input.sessionId);
      if (tg) requestTargetGen.set(input.requestId, tg);
    } else if (input.type === "catalog" || input.type === "sessions") {
      hostRequests.set(input.requestId, {
        requestId: input.requestId, kind: input.type, sessionId: null,
        completed: 0, failed: 0, opened: 0, ready: 0, transientResult: 0,
      });
    } else if (input.type === "session.prompt") {
      promptRequests.set(input.prompt.clientMessageId, { sessionId: input.sessionId, resultCount: 0 });
      const tg = currentGen(input.sessionId);
      if (tg) requestTargetGen.set(input.prompt.clientMessageId, tg);
    }
  };

  // 观察 fake.sent：仅处理「新增」的 send（游标推进），在该 send 发生的当下按当前代次判定，
  // 避免把历史 configure/prompt 误归属到后续新代次而重复/错误触发 I2。
  let observedCursor = 0;
  const observeInnerSent = (): void => {
    for (; observedCursor < inner.sent.length; observedCursor++) {
      const { input } = inner.sent[observedCursor];
      if (input.type === "session.open") {
        const g = gens.get(input.sessionId)?.find((x) => x.openRequestId === input.requestId);
        if (g) g.openSent = true;
      } else if (input.type === "session.close" && input.requestId.startsWith("dsh-orch-auto-close-")) {
        const g = currentGen(input.sessionId);
        if (g) g.autoClosed = true;
      } else if (input.type === "session.configure" || input.type === "session.prompt") {
        const key = input.type === "session.configure" ? input.requestId : input.prompt.clientMessageId;
        const g = requestTargetGen.get(key) ?? currentGen(input.sessionId);
        // I2：目标代次 open 尚未下发，configure/prompt 不得先穿透下层（M1 热路径绕过）
        if (g && !g.openSent) {
          flag("I2", `M1 热路径抢跑：${input.type}(${input.sessionId}) 先于 session.open 下发下层（gen${g.genIndex} openSent=false）`);
        }
      }
    }
  };

  // 去重 I2（同一代次只记一次）
  const dedupeViolations = (): void => {
    const seen = new Set<string>();
    for (let i = violations.length - 1; i >= 0; i--) {
      const key = `${violations[i].invariant}|${violations[i].detail}`;
      if (seen.has(key)) violations.splice(i, 1);
      else seen.add(key);
    }
  };

  const store = new GatedStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  const mA = inferModelDefaults(MODEL_A);
  const mB = inferModelDefaults(MODEL_B);
  await store.upsertSupplier({
    supplier: {
      id: SUPPLIER, displayName: "Invariant TP", enabled: true, api: "openai-completions",
      baseURL: "https://inv.invalid/v1", compatPreset: "qwen_compat", compat: compatForPreset("qwen_compat"),
      headers: {},
      models: [
        { id: mA.id, name: mA.name, contextWindow: mA.contextWindow, maxTokens: mA.maxTokens, input: mA.input, reasoningEfforts: mA.reasoningEfforts },
        { id: mB.id, name: mB.name, contextWindow: mB.contextWindow, maxTokens: mB.maxTokens, input: mB.input, reasoningEfforts: mB.reasoningEfforts },
      ],
    },
    apiKey: "sk-invariant-test",
  });

  // 预启动代理（真实时钟），避免场景内假时钟干扰 net listen
  await proxy.ensureStarted();

  let conn: ProviderConnection | null = null;
  let connClosed = false;
  const activePatchFiles = new Set<string>();
  const provider2 = createManagedDshProvider({
    proxy,
    supplierStore: store,
    patchDir,
    launcherPath: join(dir, "unused-launcher.mjs"),
    activePatchFiles,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DSH",
      connect: async (): Promise<ProviderConnection> => inner,
    }),
  });

  try {
    conn = await provider2.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    conn.onEvent(onHostEvent);
    clock.install();

    const sendHost = async (input: ProviderInput): Promise<void> => {
      registerHostInput(input);
      log(`host ${input.type}${"requestId" in input ? ` ${input.requestId}` : ""}${"sessionId" in input ? ` ${input.sessionId}` : ""}`);
      steps++;
      try {
        await conn!.send(input);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`host-send-threw ${input.type}${"requestId" in input ? ` ${input.requestId}` : ""}: ${msg}`);
        if (input.type === "session.open") {
          const g = gens.get(input.sessionId)?.find((x) => x.openRequestId === input.requestId);
          if (g) g.openFailed = true;
        }
      }
      await drain();
      observeInnerSent();
    };
    const emitInner = (e: ProviderEvent, label: string): void => {
      log(`inner ${label}`);
      steps++;
      inner.emit(e);
    };
    const openedEvent = (sessionId: string, requestId: string): ProviderEvent => ({
      type: "session.opened", requestId, sessionId, capabilities: ["prompt.message"], restoration: "core", cwd: dir,
    });
    const readyEvent = (sessionId: string, requestId: string): ProviderEvent => ({ type: "session.ready", requestId, sessionId });
    const closedEvent = (sessionId: string): ProviderEvent => ({ type: "session.closed", sessionId });

    const freeSession = (): string | null => {
      for (const s of SESSION_POOL) {
        const g = currentGen(s);
        if (!g || g.autoClosed || g.closedReported || g.openFailed) return s;
      }
      return null;
    };

    // ---- 锚点会话：建立 activeInner 并排空队列（使后续 send 命中热路径）----
    // 确定性等待：循环排空直到条件成立（真实 fs I/O 终会完成），消除负载相关的时序漂移。
    const waitFor = async (cond: () => boolean, maxRounds = 400): Promise<void> => {
      for (let i = 0; i < maxRounds && !cond(); i++) await drain(4);
    };

    {
      const s = "anchor";
      const rid = nextReq("open");
      await sendHost(openInput(s, rid, dir));
      // 锚点走队列路径，conn.send 入队即返回；必须等 open 真正下发下层（activeInner 建立、队列排空），
      // 后续探针才能稳定命中热路径。用 waitFor 保证确定性。
      await waitFor(() => inner.sent.some((x) => x.input.type === "session.open" && (x.input as { requestId?: string }).requestId === rid));
      emitInner(openedEvent(s, rid), `opened ${s}`);
      emitInner(readyEvent(s, rid), `ready ${s}`);
      await drain();
      observeInnerSent();
    }

    // ---- 定向探针 ----
    const probeM1 = async (): Promise<boolean> => {
      const s = freeSession();
      if (!s) return false;
      const rid = nextReq("open");
      const cfg = nextReq("cfg");
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      store.gate = gate;
      log(`probeM1 begin ${s}`);
      const openP = sendHost(openInput(s, rid, dir)); // 不 await：慢 open 挂起于 ensureLoaded
      await drain(); // open 到达门控挂起；activeInner 已建立、queuedCount=0
      // 并发 configure（也不立即阻塞等待）：v0.3.8 热路径绕过→抢跑穿透（I2/M1）；重设计后在会话队列等待 open。
      const cfgP = sendHost(configureInput(s, cfg));
      await drain();
      observeInnerSent();
      release();
      store.gate = null;
      await openP;
      await cfgP;
      await drain();
      emitInner(openedEvent(s, rid), `opened ${s}`);
      emitInner(readyEvent(s, rid), `ready ${s}`);
      await drain();
      if (inner.idxOf(cfg) !== null) {
        inner.emit({ type: "request.completed", requestId: cfg });
        emittedSettlement.add(cfg);
      }
      await drain();
      observeInnerSent();
      log(`probeM1 end ${s}`);
      return true;
    };

    const probeM2 = async (): Promise<boolean> => {
      const s = freeSession();
      if (!s) return false;
      const rid = nextReq("open");
      const closeReq = nextReq("close");
      log(`probeM2 begin ${s}`);
      await sendHost(openInput(s, rid, dir));
      await sendHost(closeInput(s, closeReq)); // opening 期间挂起 close
      emitInner(readyEvent(s, rid), `ready ${s} (触发 auto-close)`);
      await drain();
      observeInnerSent(); // 标记 autoClosed
      // 迟到 ready：v0.3.8 透传宿主（I1/M2）
      const before = hostLog.length;
      emitInner(readyEvent(s, rid), `LATE ready ${s}`);
      await drain();
      const leaked = hostLog.slice(before).some(
        (e) => (e.type === "session.ready" || e.type === "session.opened") && e.sessionId === s,
      );
      if (leaked) flag("I1", `M2 自动关闭后迟到 session.ready 透传宿主（${s} gen${currentGen(s)?.genIndex}）`);
      log(`probeM2 end ${s}`);
      return true;
    };

    const probeI5 = async (): Promise<boolean> => {
      const s = freeSession();
      if (!s) return false;
      const rid1 = nextReq("open");
      const closeReq = nextReq("close");
      log(`probeI5 begin ${s}`);
      await sendHost(openInput(s, rid1, dir));
      await sendHost(closeInput(s, closeReq));
      emitInner(readyEvent(s, rid1), `ready ${s} gen1 auto-close`);
      await drain();
      observeInnerSent();
      // 同 id 重开 gen2
      const rid2 = nextReq("open");
      await sendHost(openInput(s, rid2, dir));
      emitInner(openedEvent(s, rid2), `opened ${s} gen2`);
      emitInner(readyEvent(s, rid2), `ready ${s} gen2`);
      await drain();
      observeInnerSent();
      const g2 = currentGen(s);
      // 旧代次迟到 ready / closed：不得污染或误关 gen2
      const before = hostLog.length;
      emitInner(readyEvent(s, rid1), `LATE gen1 ready ${s}`);
      emitInner(closedEvent(s), `LATE gen1 closed ${s}`);
      await drain();
      observeInnerSent();
      const newHost = hostLog.slice(before);
      const polluted = newHost.some(
        (e) => (e.type === "session.closed" || e.type === "session.ready" || e.type === "session.opened") && e.sessionId === s,
      );
      const g2Now = currentGen(s);
      if (polluted || (g2 && g2Now && g2Now.autoClosed)) {
        flag("I5", `旧代次迟到事件污染/误关新代次（${s} gen2 open=${rid2}）`);
      }
      log(`probeI5 end ${s}`);
      return true;
    };

    const randomOp = async (): Promise<void> => {
      const s = pick(SESSION_POOL);
      const g = currentGen(s);
      const roll = rnd();
      if (roll < 0.2 || !g || g.autoClosed || g.closedReported || g.openFailed) {
        const free = freeSession();
        if (free) {
          const rid = nextReq("open");
          const injectFail = chance(0.08);
          if (injectFail) inner.throwOnSend.set(rid, chance(0.5) ? "sync" : "async");
          await sendHost(openInput(free, rid, dir));
          if (!injectFail && chance(0.7)) {
            emitInner(openedEvent(free, rid), `opened ${free}`);
            emitInner(readyEvent(free, rid), `ready ${free}`);
            await drain();
            observeInnerSent();
          }
        }
        return;
      }
      if (roll < 0.35) {
        const cfgReq = nextReq("cfg");
        if (chance(0.08)) inner.throwOnSend.set(cfgReq, chance(0.5) ? "sync" : "async");
        await sendHost(configureInput(s, cfgReq));
        if (inner.idxOf(cfgReq) !== null && !inner.throwOnSend.has(cfgReq) && chance(0.8)) {
          inner.emit({ type: "request.completed", requestId: cfgReq });
          emittedSettlement.add(cfgReq);
          await drain();
        }
      } else if (roll < 0.5) {
        const cmid = nextReq("prompt");
        await sendHost(promptInput(s, cmid));
        const promptSent = inner.sent.some(
          (x) => x.input.type === "session.prompt" && x.input.prompt.clientMessageId === cmid,
        );
        if (promptSent && chance(0.8)) {
          inner.emit({ type: "session.prompt_result", sessionId: s, clientMessageId: cmid, result: { type: "turn", turnId: `t-${cmid}` } });
          emittedPromptSettlement.add(cmid);
          await drain();
        }
      } else if (roll < 0.62) {
        await sendHost(interruptInput(s, nextReq("int")));
      } else if (roll < 0.78) {
        const cr = nextReq("close");
        if (chance(0.06)) inner.throwOnSend.set(cr, chance(0.5) ? "sync" : "async");
        await sendHost(closeInput(s, cr));
        if (inner.idxOf(cr) !== null && !inner.throwOnSend.has(cr) && chance(0.7)) {
          inner.emit({ type: "request.completed", requestId: cr });
          emittedSettlement.add(cr);
          emitInner(closedEvent(s), `closed ${s}`);
          await drain();
          observeInnerSent();
        }
      } else if (roll < 0.88) {
        if (g.openSent && !g.autoClosed && !g.closedReported && !g.openFailed) {
          emitInner(readyEvent(s, g.openRequestId), `ready ${s}`);
          await drain();
          observeInnerSent();
        }
      } else {
        clock.advance(60);
        await drain();
      }
    };

    const connectionOp = async (): Promise<void> => {
      // managed 模式下 catalog 由 store 即时短路结算（不下发下层）；仅当宿主仍未收到终态时才补发内层事件，
      // 避免对即时 catalog 重复补发造成 I3 假重复。
      if (chance(0.5)) {
        const rid = nextReq("cat");
        await sendHost({ type: "catalog", requestId: rid });
        await drain();
        const hr = hostRequests.get(rid);
        if (hr && hr.transientResult === 0 && hr.completed === 0 && hr.failed === 0) {
          inner.emit({ type: "catalog", requestId: rid, catalog: { models: [], modes: [] } });
          await drain();
        }
      } else {
        const rid = nextReq("sess");
        await sendHost({ type: "sessions", requestId: rid });
        await drain();
        const hr = hostRequests.get(rid);
        if (hr && hr.transientResult === 0 && hr.completed === 0 && hr.failed === 0) {
          inner.emit({ type: "sessions", requestId: rid, sessions: [] });
          await drain();
        }
      }
    };

    // ---- 随机交错主循环（≥30 步）----
    // 每轮计一步；探针无空闲会话时回退到连接级操作，保证每轮都有真实推进。
    const LOOP = 32;
    for (let i = 0; i < LOOP; i++) {
      steps++;
      const roll = rnd();
      let did = true;
      if (roll < 0.22) did = await probeM1();
      else if (roll < 0.44) did = await probeM2();
      else if (roll < 0.54) did = await probeI5();
      else if (roll < 0.64) await connectionOp();
      else await randomOp();
      if (!did) await connectionOp();
      dedupeViolations();
    }

    // ---- 终态：仅对「已转发但宿主尚未收到任何终态」的请求补一次结算，避免重复结算。
    // 已用 opened/ready/completed/failed 结算过的 open 不再补 completed（防止 I3 误报重复）。
    const settledOnce = new Set<string>();
    for (const { input } of inner.sent) {
      if (input.type === "session.prompt") {
        const pr = promptRequests.get(input.prompt.clientMessageId);
        if (pr && pr.resultCount === 0 && !settledOnce.has(input.prompt.clientMessageId)) {
          inner.emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId, result: { type: "completed" } });
          settledOnce.add(input.prompt.clientMessageId);
        }
        continue;
      }
      const rid = (input as { requestId?: string }).requestId;
      if (!rid || settledOnce.has(rid) || inner.throwOnSend.has(rid)) continue;
      const hr = hostRequests.get(rid);
      if (!hr) continue; // 内部 auto-close 等非宿主请求不结算
      const already =
        hr.kind === "open"
          ? hr.opened > 0 || hr.ready > 0 || hr.completed > 0 || hr.failed > 0
          : hr.completed > 0 || hr.failed > 0 || hr.transientResult > 0;
      if (already) continue;
      if (hr.kind === "catalog") inner.emit({ type: "catalog", requestId: rid, catalog: { models: [], modes: [] } });
      else if (hr.kind === "sessions") inner.emit({ type: "sessions", requestId: rid, sessions: [] });
      else inner.emit({ type: "request.completed", requestId: rid });
      settledOnce.add(rid);
    }
    await drain();

    // 连接 close()（I3 未决结算 / I4 清理）
    await conn.close();
    connClosed = true;
    await drain();
    clock.runAll();
    await drain();

    // ---- I3：每宿主请求恰好一次终态 ----
    for (const hr of hostRequests.values()) {
      if (hr.kind === "open") {
        const success = hr.opened > 0 || hr.ready > 0 || hr.completed > 0;
        const failure = hr.failed > 0;
        if (!success && !failure) flag("I3", `open ${hr.requestId} 无任何终态（丢失）`);
        if (success && failure) flag("I3", `open ${hr.requestId} 同时成功与失败`);
        if (hr.completed > 1 || hr.failed > 1) flag("I3", `open ${hr.requestId} 终态重复 completed=${hr.completed} failed=${hr.failed}`);
      } else {
        const terminals = hr.completed + hr.failed + hr.transientResult;
        if (terminals === 0) flag("I3", `${hr.kind} ${hr.requestId} 无终态（丢失/连接关闭未结算）`);
        if (terminals > 1) flag("I3", `${hr.kind} ${hr.requestId} 终态重复=${terminals}`);
      }
    }
    for (const [cmid, pr] of promptRequests) {
      if (pr.resultCount === 0) flag("I3", `prompt ${cmid} 无 prompt_result（丢失）`);
      if (pr.resultCount > 1) flag("I3", `prompt ${cmid} prompt_result 重复=${pr.resultCount}`);
    }

    // ---- I4：清理完毕、无定时器/路由/补丁残留 ----
    if (activePatchFiles.size !== 0) flag("I4", `activePatchFiles 残留=${activePatchFiles.size}`);
    if (proxy.activeTokens.size !== 0) flag("I4", `代理路由残留=${proxy.activeTokens.size}`);
    if (clock.pending() !== 0) flag("I4", `存活定时器泄漏=${clock.pending()}`);
    const leftover = await readdir(patchDir).catch(() => [] as string[]);
    if (leftover.filter((f) => f.endsWith(".yml")).length !== 0) flag("I4", `补丁文件残留=${leftover.filter((f) => f.endsWith(".yml")).length}`);

    dedupeViolations();
    if (steps < MIN_STEPS) flag("I4", `步数不足 ${steps}<${MIN_STEPS}`);
  } finally {
    clock.uninstall();
    if (conn && !connClosed) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  return { seed, violations, ops, steps };
}

// ---------------------------------------------------------------------------
// 主测试：500 固定种子。正确实现应零违规；v0.3.8 应命中 M1(I2)/M2(I1)。
// ---------------------------------------------------------------------------
test(
  "managed-provider session lifecycle invariants I1-I5 across 500 seeded random interleavings",
  { timeout: 240_000 },
  async () => {
    const results: ScenarioResult[] = [];
    // 抑制每种子重复的 base-connect info 日志，让取证输出聚焦于不变量违规（warn/诊断仍保留）。
    const origInfo = console.info;
    console.info = () => undefined;
    try {
      for (let seed = 1; seed <= SEED_COUNT; seed++) {
        results.push(await runScenario(seed));
      }
    } finally {
      console.info = origInfo;
    }

    const failing = results.filter((r) => r.violations.length > 0);
    const byInvariant = new Map<InvariantId, number[]>();
    for (const r of failing) {
      const ids = new Set(r.violations.map((v) => v.invariant));
      for (const id of ids) {
        const list = byInvariant.get(id) ?? [];
        list.push(r.seed);
        byInvariant.set(id, list);
      }
    }

    // 诊断输出：失败种子、触发不变量、完整操作序列
    const lines: string[] = [];
    lines.push(`seeds=${SEED_COUNT} failingSeeds=${failing.length}`);
    for (const [id, seeds] of [...byInvariant.entries()].sort()) {
      lines.push(`${id}: ${seeds.length} seeds -> [${seeds.slice(0, 40).join(", ")}${seeds.length > 40 ? ", …" : ""}]`);
    }
    const m1Seeds = byInvariant.get("I2") ?? [];
    const m2Seeds = byInvariant.get("I1") ?? [];
    lines.push(`M1(I2 热路径抢跑) seeds: [${m1Seeds.slice(0, 30).join(", ")}]`);
    lines.push(`M2(I1 迟到 ready 透传) seeds: [${m2Seeds.slice(0, 30).join(", ")}]`);
    // 打印前若干 M1/M2 种子的完整操作序列以便复现
    const showcase = [...new Set([...m1Seeds.slice(0, 2), ...m2Seeds.slice(0, 2)])];
    for (const seed of showcase) {
      const r = results.find((x) => x.seed === seed)!;
      lines.push(`\n===== seed ${seed} ops (steps=${r.steps}) =====`);
      lines.push(...r.ops);
    }
    const summary = lines.join("\n");
    // 无论成败都输出诊断，便于取证
    console.error(`\n[inv-baseline]\n${summary}\n`);

    if (failing.length > 0) {
      assert.fail(
        `不变量违规：${failing.length}/${SEED_COUNT} 个种子失败。\n` +
        summary +
        `\n（v0.3.8 预期失败：M1=I2 热路径绕过队列抢跑；M2=I1 自动关闭后迟到 ready 透传。重设计后应全部通过。）`,
      );
    }
    assert.equal(failing.length, 0);
  },
);