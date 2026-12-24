/**
 * v0.3.9 · 4.2 / DISPATCH 第 5 节 + 审查「修正 3」：managed-provider 会话生命周期不变量随机交错测试。
 *
 * 假下层严格遵守 `@getpaseo/plugin@0.20.2` (`dist/server/acp-internal/connection.js`) 真实契约：
 * - `send()` 同步执行 `validateAdmission()` 后经 `Promise.resolve().then(dispatch)` 立即返回；
 * - 未登记会话收到 `configure`/`prompt`/`interrupt`/`close`/`permission` 时同步抛出 `Unknown session: <id>`；
 * - 已登记会话收到 `session.open` 时同步抛出 `Session already exists: <id>`；
 * - 仅在待发池真正发出 `session.ready` 那一刻才登记会话；
 * - 正常 `session.close` 执行时先发 `session.closed`（并发出时刻注销登记），再发 `request.completed`；
 * - 支持无 `close` 请求的随机运行时主动退役（先注销登记，带 `error` 的 `session.closed` 入待发池延迟投递）；
 * - 支持随机省略可选 `requestId`（覆盖 `dist/server/provider.d.ts:738-758`）与 `throwOnSend` 故障注入；
 * - 全部下层响应/事件进入待发事件池（`pendingEvents`），由带种子调度器跨会话乱序/延迟取出发送。
 *
 * 测试两组各 500 个固定种子（每场景 >= 30 步）：
 * 1) 探针 + 随机交错（500 种子）
 * 2) 关闭探针、纯随机交错（500 种子）
 *
 * 约束：仅使用 Node 内置模块；自写 Mulberry32；不引入任何 npm 依赖；不读取真实凭据。
 * 运行：node --test --experimental-test-module-mocks tests/managed-provider.invariants.test.ts
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { mock, test } from "node:test";
import type {
  ProviderConnection,
  ProviderConnectRequest,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";

// ---------------------------------------------------------------------------
// 内存化 fs（CHECKPOINT2-REVIEW-1 §3.4）：消除真实文件读写 / libuv 线程池时序漂移，
// 保证测试完全确定、可复现（两次全量逐字节一致；孤立种子 == 全量中该种子）。
// 需以 --experimental-test-module-mocks 运行（已加入 package.json test 脚本）。
// 仅 mock node:fs/promises；provider/store/dsh-patch 经动态导入在 mock 之后加载，故全部走内存 fs。
// ---------------------------------------------------------------------------
const memFiles = new Map<string, string>();
const memDirs = new Set<string>();
let mkdtempSeq = 0;
const enoent = (p: string) => {
  const e = new Error(`ENOENT: no such file or directory, ${p}`) as NodeJS.ErrnoException;
  e.code = "ENOENT";
  return e;
};
const norm = (p: unknown) => String(p);
const memReaddir = (p: string, opts?: { withFileTypes?: boolean }) => {
  const children = new Map<string, boolean>();
  for (const k of memFiles.keys()) if (dirname(k) === p) children.set(basename(k), false);
  for (const k of memDirs.keys()) if (k !== p && dirname(k) === p) children.set(basename(k), true);
  const names = [...children.keys()].sort();
  if (opts?.withFileTypes) {
    return names.map((name) => ({
      name,
      isFile: () => children.get(name) === false,
      isDirectory: () => children.get(name) === true,
      isSymbolicLink: () => false,
    }));
  }
  return names;
};
const memStat = (p: string) => {
  if (!memFiles.has(p) && !memDirs.has(p)) throw enoent(p);
  return {
    isFile: () => memFiles.has(p),
    isDirectory: () => memDirs.has(p),
    isSymbolicLink: () => false,
    mtimeMs: 0,
    size: memFiles.get(p)?.length ?? 0,
  };
};
mock.module("node:fs/promises", {
  exports: {
    readFile: async (p: unknown, enc?: string) => {
      const k = norm(p);
      if (!memFiles.has(k)) throw enoent(k);
      const v = memFiles.get(k)!;
      return enc ? v : Buffer.from(v);
    },
    writeFile: async (p: unknown, data: string | Buffer) => {
      const k = norm(p);
      memFiles.set(k, String(data));
      memDirs.add(dirname(k));
    },
    appendFile: async (p: unknown, data: string) => {
      const k = norm(p);
      memFiles.set(k, (memFiles.get(k) ?? "") + String(data));
    },
    mkdir: async (p: unknown) => {
      memDirs.add(norm(p));
    },
    mkdtemp: async (prefix: string) => {
      const d = `${prefix}${mkdtempSeq++}`;
      memDirs.add(d);
      return d;
    },
    readdir: async (p: unknown, opts?: { withFileTypes?: boolean }) => memReaddir(norm(p), opts),
    rm: async (p: unknown) => {
      const k = norm(p);
      for (const f of [...memFiles.keys()]) if (f === k || f.startsWith(k + "\\") || f.startsWith(k + "/")) memFiles.delete(f);
      for (const d of [...memDirs.keys()]) if (d === k || d.startsWith(k + "\\") || d.startsWith(k + "/")) memDirs.delete(d);
    },
    rmdir: async (p: unknown) => {
      memDirs.delete(norm(p));
    },
    rename: async (a: unknown, b: unknown) => {
      const ka = norm(a);
      const kb = norm(b);
      if (!memFiles.has(ka)) throw enoent(ka);
      memFiles.set(kb, memFiles.get(ka)!);
      memFiles.delete(ka);
      memDirs.add(dirname(kb));
    },
    unlink: async (p: unknown) => {
      const k = norm(p);
      if (!memFiles.has(k)) throw enoent(k);
      memFiles.delete(k);
    },
    stat: async (p: unknown) => memStat(norm(p)),
    lstat: async (p: unknown) => memStat(norm(p)),
    access: async (p: unknown) => {
      const k = norm(p);
      if (!memFiles.has(k) && !memDirs.has(k)) throw enoent(k);
    },
    chmod: async () => {},
    copyFile: async (a: unknown, b: unknown) => {
      const ka = norm(a);
      if (!memFiles.has(ka)) throw enoent(ka);
      memFiles.set(norm(b), memFiles.get(ka)!);
    },
    open: async (p: unknown) => {
      const k = norm(p);
      return {
        writeFile: async (d: string) => {
          memFiles.set(k, String(d));
        },
        sync: async () => {},
        close: async () => {},
      };
    },
  },
});

const { mkdtemp, mkdir, readdir, rm } = await import("node:fs/promises");
const { createManagedDshProvider } = await import("../server/managed-provider.ts");
const { SupplierStore } = await import("../server/supplier-store.ts");
const { LocalUpstreamProxy } = await import("../server/upstream-proxy.ts");
const { compatForPreset, inferModelDefaults } = await import("../shared/suppliers.ts");
type UpstreamRouteConfig = import("../server/upstream-proxy.ts").UpstreamRouteConfig;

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
// 可控假定时器：替换 globalThis.setTimeout/clearTimeout，确定性推进并统计泄漏（I4）。
// ---------------------------------------------------------------------------
interface FakeTimer { id: number; at: number; fn: () => void }
class FakeClock {
  private timers = new Map<number, FakeTimer>();
  private nextId = 1;
  private now = 0;
  private origSet = globalThis.setTimeout;
  private origClear = globalThis.clearTimeout;

  realDelay(ms: number): Promise<void> {
    return new Promise((resolve) => this.origSet(resolve, ms));
  }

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

  runAll(maxFirings = 1000): void {
    for (let i = 0; i < maxFirings; i++) {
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

async function drain(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// ---------------------------------------------------------------------------
// 严格建模 SDK 0.20.2 (`acp-internal/connection.js`) 的假下层 + 待发事件池
// ---------------------------------------------------------------------------
interface PoolEvent {
  id: number;
  sessionId: string | null;
  kind:
    | "opened"
    | "ready"
    | "open_failed"
    | "closed_from_close"
    | "closed_spontaneous"
    | "close_completed"
    | "close_failed"
    | "cfg_done"
    | "prompt_done"
    | "int_done"
    | "transient_done";
  afterEventId: number | null;
  cancelRequestId?: string;
  openMeta?: { genTag: string; openRequestId: string };
  retireGenTag?: string;
  event: ProviderEvent;
}

interface AdmissionRejection {
  kind: "unknown_session" | "session_already_exists";
  sessionId: string;
  input: ProviderInput;
  isInternalAutoClose: boolean;
  idx: number;
}

class FakeAcpInnerConnection implements ProviderConnection {
  readonly version = 1;
  readonly capabilities: readonly string[] = ["prompt.message", "session.configure", "permission"];

  /** 已接纳转发（通过 validateAdmission 且未在 send 前抛错）的输入序列。 */
  readonly sent: { input: ProviderInput; idx: number; registeredOpenRequestId?: string }[] = [];
  /** 同步准入拒绝记录（Unknown session / Session already exists）。 */
  readonly admissionRejections: AdmissionRejection[] = [];
  /** 当前已在下层登记、尚未注销的 sessionId（`connection.js:391` 新增，`:124` 删除）。 */
  readonly registeredSessions = new Set<string>();
  /** 当前在下层登记中的代次标记。 */
  readonly registeredGenTags = new Map<string, { genTag: string; openRequestId: string }>();
  /** 待发事件池（跨会话乱序/延迟取出）。 */
  readonly pendingEvents: PoolEvent[] = [];
  readonly emittedEventIds = new Set<number>();

  private listeners = new Set<(e: ProviderEvent) => void>();
  onBeforeDeliver?: (item: PoolEvent) => void;
  closed = false;
  closeCount = 0;

  /** 脚本注入：按 requestId 让 send 抛错，或让异步 dispatch 失败、或省略 opened/ready 的 requestId。 */
  throwOnSend = new Map<string, "sync" | "async">();
  asyncFailRequests = new Set<string>();
  omitOptionalReqId = new Set<string>();

  private step = 0;
  private nextPoolId = 1;
  private innerGenSeq = 0;
  private readonly rnd: () => number;

  constructor(rnd: () => number) {
    this.rnd = rnd;
  }

  private enqueue(item: Omit<PoolEvent, "id">): PoolEvent {
    const full: PoolEvent = { id: this.nextPoolId++, ...item };
    this.pendingEvents.push(full);
    return full;
  }

  async send(input: ProviderInput): Promise<void> {
    if (this.closed) {
      throw new Error("ACP provider connection is closed");
    }

    // 同步 validateAdmission()（acp-internal/connection.js:141, 197-210）
    if (input.type === "session.open") {
      if (this.registeredSessions.has(input.sessionId)) {
        const idx = this.step++;
        this.admissionRejections.push({
          kind: "session_already_exists",
          sessionId: input.sessionId,
          input,
          isInternalAutoClose: false,
          idx,
        });
        throw new Error(`Session already exists: ${input.sessionId}`);
      }
    } else if (
      input.type === "session.configure" ||
      input.type === "session.prompt" ||
      input.type === "session.interrupt" ||
      input.type === "session.close" ||
      input.type === "session.permission"
    ) {
      if (!this.registeredSessions.has(input.sessionId)) {
        const idx = this.step++;
        const isInternalAutoClose =
          input.type === "session.close" && input.requestId.startsWith("dsh-orch-auto-close-");
        this.admissionRejections.push({
          kind: "unknown_session",
          sessionId: input.sessionId,
          input,
          isInternalAutoClose,
          idx,
        });
        throw new Error(`Unknown session: ${input.sessionId}`);
      }
    }

    if (input.type === "request.cancel") {
      // connection.js:142-145：直接取消待发池中同 reqId 的 catalog/sessions
      for (let i = this.pendingEvents.length - 1; i >= 0; i--) {
        if (this.pendingEvents[i].cancelRequestId === input.requestId) {
          this.pendingEvents.splice(i, 1);
        }
      }
      return;
    }

    const idx = this.step++;
    // CHECKPOINT2-REVIEW-2 §2.2：记录发送时刻登记在下层的代次，供 auto-close 精确归属（避免处理滞后误判）。
    this.sent.push({
      input,
      idx,
      ...(input.type === "session.close"
        ? { registeredOpenRequestId: this.registeredGenTags.get(input.sessionId)?.openRequestId }
        : {}),
    });

    const rid = "requestId" in input ? input.requestId : input.type === "session.prompt" ? input.prompt.clientMessageId : undefined;
    const throwMode = rid ? this.throwOnSend.get(rid) : undefined;
    if (throwMode === "sync") {
      throw new Error(`fake inner send sync failure for ${rid}`);
    }
    if (throwMode === "async") {
      await Promise.resolve();
      throw new Error(`fake inner send async failure for ${rid}`);
    }

    // 校验通过：立即返回（仅将响应/事件放入 pendingEvents，不立即 emit）
    if (input.type === "session.open") {
      if (this.asyncFailRequests.has(input.requestId)) {
        this.enqueue({
          sessionId: input.sessionId,
          kind: "open_failed",
          afterEventId: null,
          event: { type: "request.failed", requestId: input.requestId, error: { message: "async inner open failed" } },
        });
        return;
      }
      const genTag = `ig-${++this.innerGenSeq}`;
      const stripReqId = this.omitOptionalReqId.has(input.requestId);
      const evOpened = this.enqueue({
        sessionId: input.sessionId,
        kind: "opened",
        afterEventId: null,
        openMeta: { genTag, openRequestId: input.requestId },
        event: {
          type: "session.opened",
          ...(stripReqId ? {} : { requestId: input.requestId }),
          sessionId: input.sessionId,
          capabilities: ["prompt.message"],
          restoration: "core",
          cwd: input.config.cwd,
        },
      });
      this.enqueue({
        sessionId: input.sessionId,
        kind: "ready",
        afterEventId: evOpened.id,
        openMeta: { genTag, openRequestId: input.requestId },
        event: {
          type: "session.ready",
          ...(stripReqId ? {} : { requestId: input.requestId }),
          sessionId: input.sessionId,
        },
      });
      return;
    }

    if (input.type === "session.close") {
      if (this.asyncFailRequests.has(input.requestId)) {
        this.enqueue({
          sessionId: input.sessionId,
          kind: "close_failed",
          afterEventId: null,
          event: { type: "request.failed", requestId: input.requestId, error: { message: "async inner close failed" } },
        });
        return;
      }
      const meta = this.registeredGenTags.get(input.sessionId);
      // SDK 契约（connection.js:266-268 & :124-128）：先发 session.closed，再发 request.completed
      const evClosed = this.enqueue({
        sessionId: input.sessionId,
        kind: "closed_from_close",
        afterEventId: null,
        ...(meta ? { openMeta: meta, retireGenTag: meta.genTag } : {}),
        event: { type: "session.closed", sessionId: input.sessionId },
      });
      this.enqueue({
        sessionId: input.sessionId,
        kind: "close_completed",
        afterEventId: evClosed.id,
        event: { type: "request.completed", requestId: input.requestId },
      });
      return;
    }

    if (input.type === "session.configure") {
      const failed = this.asyncFailRequests.has(input.requestId);
      this.enqueue({
        sessionId: input.sessionId,
        kind: "cfg_done",
        afterEventId: null,
        event: failed
          ? { type: "request.failed", requestId: input.requestId, error: { message: "async inner configure failed" } }
          : { type: "request.completed", requestId: input.requestId },
      });
      return;
    }

    if (input.type === "session.prompt") {
      const failed = this.asyncFailRequests.has(input.prompt.clientMessageId);
      this.enqueue({
        sessionId: input.sessionId,
        kind: "prompt_done",
        afterEventId: null,
        event: {
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: failed ? { type: "failed", error: { message: "async inner prompt failed" } } : { type: "completed" },
        },
      });
      return;
    }

    if (input.type === "session.interrupt") {
      const failed = this.asyncFailRequests.has(input.requestId);
      this.enqueue({
        sessionId: input.sessionId,
        kind: "int_done",
        afterEventId: null,
        event: failed
          ? { type: "request.failed", requestId: input.requestId, error: { message: "async inner interrupt failed" } }
          : { type: "request.completed", requestId: input.requestId },
      });
      return;
    }

    if (input.type === "catalog" || input.type === "sessions") {
      const failed = this.asyncFailRequests.has(input.requestId);
      this.enqueue({
        sessionId: null,
        kind: "transient_done",
        afterEventId: null,
        cancelRequestId: input.requestId,
        event: failed
          ? { type: "request.failed", requestId: input.requestId, error: { message: `async inner ${input.type} failed` } }
          : input.type === "catalog"
            ? { type: "catalog", requestId: input.requestId, catalog: { models: [], modes: [] } }
            : { type: "sessions", requestId: input.requestId, sessions: [] },
      });
    }
  }

  /** 运行时自发退役（connection.js:120-129 原子语义）：仅入池；注销登记 + 发 closed 在投递时原子完成。 */
  triggerSpontaneousRetirement(sessionId: string): boolean {
    if (this.closed || !this.registeredSessions.has(sessionId)) return false;
    const meta = this.registeredGenTags.get(sessionId);
    if (!meta) return false;
    this.enqueue({
      sessionId,
      kind: "closed_spontaneous",
      afterEventId: null,
      openMeta: meta,
      retireGenTag: meta.genTag,
      event: { type: "session.closed", sessionId, error: { message: "spontaneous runtime exit" } },
    });
    return true;
  }

  /** 从待发池随机挑选一个满足前置因果依赖（afterEventId 已发出）的事件并 emit。 */
  emitRandomFromPool(filter?: (item: PoolEvent) => boolean): PoolEvent | null {
    if (this.closed) return null;
    const eligible = this.pendingEvents.filter(
      (item) =>
        (item.afterEventId === null || this.emittedEventIds.has(item.afterEventId)) &&
        (!filter || filter(item)),
    );
    if (eligible.length === 0) return null;
    const picked = eligible[Math.floor(this.rnd() * eligible.length)];
    const pos = this.pendingEvents.indexOf(picked);
    if (pos >= 0) this.pendingEvents.splice(pos, 1);
    this.deliverPoolItem(picked);
    return picked;
  }

  /** 按因果顺序排空待发池（用于场景结束前）。 */
  drainPool(): PoolEvent[] {
    const out: PoolEvent[] = [];
    while (!this.closed && this.pendingEvents.length > 0) {
      const idx = this.pendingEvents.findIndex(
        (item) => item.afterEventId === null || this.emittedEventIds.has(item.afterEventId),
      );
      if (idx < 0) break;
      const [item] = this.pendingEvents.splice(idx, 1);
      this.deliverPoolItem(item);
      out.push(item);
    }
    return out;
  }

  private deliverPoolItem(item: PoolEvent): void {
    if (this.closed) return;
    this.emittedEventIds.add(item.id);
    if (item.kind === "ready" && item.sessionId && item.openMeta) {
      // connection.js:391-396：发出 session.ready 前一刻才登记 session（原子）
      if (this.registeredSessions.has(item.sessionId)) {
        // 若并发双 open 到达此步：按底层冲突处理，避免覆盖后隐蔽崩溃
        this.emitEvent({
          type: "request.failed",
          requestId: item.openMeta.openRequestId,
          error: { message: `Session already exists at ready: ${item.sessionId}` },
        });
        return;
      }
      this.registeredSessions.add(item.sessionId);
      this.registeredGenTags.set(item.sessionId, item.openMeta);
    } else if (
      (item.kind === "closed_from_close" || item.kind === "closed_spontaneous") &&
      item.sessionId
    ) {
      // SDK 原子退役（connection.js:120-129）：投递时若该代次仍在登记中，注销 + 发 closed 原子完成；
      // 每次登记最多一条 closed。登记已不存在（已先退役）或已是不同代次时不发 closed；
      // closed_from_close 对应的 request.completed 仍经 emittedEventIds 解锁后正常投递。
      const cur = this.registeredGenTags.get(item.sessionId);
      const genTag = item.openMeta?.genTag;
      const matches =
        this.registeredSessions.has(item.sessionId) &&
        cur !== undefined &&
        genTag !== undefined &&
        cur.genTag === genTag;
      if (!matches) return;
      this.registeredSessions.delete(item.sessionId);
      this.registeredGenTags.delete(item.sessionId);
    }
    this.onBeforeDeliver?.(item);
    this.emitEvent(item.event);
  }

  emitEvent(event: ProviderEvent): void {
    if (this.closed) return;
    for (const l of Array.from(this.listeners)) l(event);
  }

  onEvent(listener: (e: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closeCount++;
    this.pendingEvents.length = 0;
    this.listeners.clear();
  }

  hasPendingEventFor(sessionId: string, kind: PoolEvent["kind"]): boolean {
    return this.pendingEvents.some((p) => p.sessionId === sessionId && p.kind === kind);
  }

  isSessionOpenAdmitted(requestId: string): boolean {
    return this.sent.some((s) => s.input.type === "session.open" && s.input.requestId === requestId);
  }

  isPromptAdmitted(clientMessageId: string): boolean {
    return this.sent.some(
      (s) => s.input.type === "session.prompt" && s.input.prompt.clientMessageId === clientMessageId,
    );
  }

  isReqAdmitted(requestId: string): boolean {
    return this.sent.some((s) => "requestId" in s.input && s.input.requestId === requestId);
  }
}

class RecordingProxy extends LocalUpstreamProxy {
  readonly activeTokens = new Set<string>();
  // 内存化（CHECKPOINT2-REVIEW-1 §3.4）：不启动真实 HTTP 服务器，消除 net/libuv 时序漂移。
  // 不变量测试不发真实 HTTP 请求，路由/失败缓存仅用内存表。
  override async ensureStarted(): Promise<{ port: number; baseUrl: string }> {
    return { port: 0, baseUrl: "http://127.0.0.1:0" };
  }
  override async close(): Promise<void> {}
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

class GatedStore extends SupplierStore {
  gate: Promise<void> | null = null;
  releaseGate: (() => void) | null = null;

  pause(): void {
    if (this.gate) return;
    let rel!: () => void;
    this.gate = new Promise<void>((r) => { rel = r; });
    this.releaseGate = rel;
  }

  unpause(): void {
    const rel = this.releaseGate;
    this.releaseGate = null;
    this.gate = null;
    rel?.();
  }

  override async ensureLoaded(): Promise<void> {
    const g = this.gate;
    if (g) await g;
    await super.ensureLoaded();
  }
}

// ---------------------------------------------------------------------------
// 输入构造（符合 4.3 schema）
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
function autoAcceptConfigureInput(sessionId: string, requestId: string, allow: boolean): ProviderInput {
  return { type: "session.configure", requestId, sessionId, changes: { providerOptions: { auto_accept: allow } } };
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
// 代次 oracle 与 I1-I6 校验
// ---------------------------------------------------------------------------
type InvariantId = "I1" | "I2" | "I3" | "I4" | "I5" | "I6";
interface Violation { invariant: InvariantId; tag: string; detail: string }

interface Gen {
  sessionId: string;
  genIndex: number;
  openRequestId: string;
  openAdmittedByInner: boolean;
  innerReadyEmitted: boolean;
  innerClosedEmitted: boolean;
  hostCloseRequested: boolean;
  autoCloseAttempted: boolean;
  hostClosedCount: number;
  hostReadyOrOpenedCount: number;
  hostOpenFailedCount: number;
  sendThrew: boolean;
  closedAtHost: boolean;
}

interface HostRequest {
  requestId: string;
  kind: "open" | "configure" | "close" | "interrupt" | "catalog" | "sessions";
  sessionId: string | null;
  targetGenIndex: number | null;
  isPureAutoAccept?: boolean;
  completed: number;
  failed: number;
  opened: number;
  ready: number;
  transientResult: number;
  sendThrew: boolean;
}

const SEED_COUNT = 500;
// 可选：INV_SEED=<n> 仅运行单个种子（用于验证孤立运行与全量运行结果一致，§3.4）。
const ONLY_SEED = process.env.INV_SEED ? Number(process.env.INV_SEED) : null;
const MIN_STEPS = 30;
const SESSION_POOL = ["s0", "s1", "s2", "s3"];

interface ScenarioResult {
  seed: number;
  violations: Violation[];
  ops: string[];
  steps: number;
}

async function runScenario(seed: number, useProbes: boolean): Promise<ScenarioResult> {
  const rnd = mulberry32(seed + (useProbes ? 0 : 100_000));
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)];
  const chance = (p: number): boolean => rnd() < p;

  const ops: string[] = [];
  const violations: Violation[] = [];
  const flag = (invariant: InvariantId, tag: string, detail: string): void => {
    violations.push({ invariant, tag, detail });
    ops.push(`!! ${invariant}[${tag}]: ${detail}`);
  };
  const log = (s: string): void => { ops.push(s); };

  const dir = await mkdtemp(join(tmpdir(), `dsh-inv-${useProbes ? "p" : "r"}-${seed}-`));
  const patchDir = join(dir, "patches");
  await mkdir(patchDir, { recursive: true });
  const clock = new FakeClock();
  const proxy = new RecordingProxy();
  const inner = new FakeAcpInnerConnection(rnd);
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

  await proxy.ensureStarted();

  const gens = new Map<string, Gen[]>();
  const hostRequests = new Map<string, HostRequest>();
  const promptRequests = new Map<string, { sessionId: string; resultCount: number; sendThrew: boolean }>();
  const hostLog: ProviderEvent[] = [];
  const requestTargetGen = new Map<string, Gen>();
  const pendingSendPromises: Promise<void>[] = [];
  const gatedSendPromises: Promise<void>[] = [];
  let reqCounter = 0;
  let steps = 0;
  let connClosed = false;
  let conn: ProviderConnection | null = null;

  const nextReq = (prefix: string): string => `${prefix}-${seed}-${reqCounter++}`;
  const currentGen = (sessionId: string): Gen | undefined => {
    const list = gens.get(sessionId);
    return list && list.length ? list[list.length - 1] : undefined;
  };
  // CHECKPOINT2-REVIEW-2 §2：下层侧事件归属到“当前登记在下层的代次”（openAdmittedByInner && !innerClosedEmitted，
  // 按 SDK 契约最多一个），而非宿主侧最新代次 currentGen。
  const innerRegisteredGen = (sessionId: string): Gen | undefined => {
    const list = gens.get(sessionId);
    return list?.find((x) => x.openAdmittedByInner && !x.innerClosedEmitted);
  };
  const findGenForOpenReq = (sessionId: string, reqId?: string): Gen | undefined => {
    const list = gens.get(sessionId);
    if (!list || list.length === 0) return undefined;
    if (reqId) {
      const byReq = list.find((x) => x.openRequestId === reqId);
      if (byReq) return byReq;
    }
    // 修正 2 单代次模型下无 reqId 时按最近代次归属
    return list[list.length - 1];
  };

  let sentCursor = 0;
  let rejectionCursor = 0;
  let lastDeliveredPoolItem: PoolEvent | null = null;

  inner.onBeforeDeliver = (item) => {
    lastDeliveredPoolItem = item;
    if (item.kind === "ready" && item.sessionId) {
      const g = findGenForOpenReq(item.sessionId, item.openMeta?.openRequestId);
      if (g) g.innerReadyEmitted = true;
    } else if ((item.kind === "closed_from_close" || item.kind === "closed_spontaneous") && item.sessionId) {
      const list = gens.get(item.sessionId);
      if (list && list.length > 0) {
        const target =
          (item.openMeta?.openRequestId
            ? list.find((x) => x.openRequestId === item.openMeta!.openRequestId)
            : undefined) ??
          [...list].reverse().find((x) => !x.innerClosedEmitted && (x.innerReadyEmitted || x.autoCloseAttempted || x.openAdmittedByInner)) ??
          list[list.length - 1];
        target.innerClosedEmitted = true;
      }
    }
  };

  const onHostEvent = (e: ProviderEvent): void => {
    hostLog.push(e);
    if (e.type === "request.completed" || e.type === "request.failed") {
      const hr = hostRequests.get(e.requestId);
      if (hr) {
        if (e.type === "request.completed") hr.completed++;
        else {
          hr.failed++;
          if (hr.kind === "open" && hr.sessionId) {
            const g = findGenForOpenReq(hr.sessionId, e.requestId);
            if (g) {
              g.hostOpenFailedCount++;
              g.closedAtHost = true;
            }
          }
        }
      }
    } else if (e.type === "session.opened" || e.type === "session.ready") {
      const fallbackOpenId =
        lastDeliveredPoolItem?.sessionId === e.sessionId &&
        (lastDeliveredPoolItem.kind === "opened" || lastDeliveredPoolItem.kind === "ready")
          ? lastDeliveredPoolItem.openMeta?.openRequestId
          : undefined;
      const g = findGenForOpenReq(e.sessionId, e.requestId ?? fallbackOpenId);
      const targetReqId = e.requestId ?? g?.openRequestId;
      if (targetReqId) {
        const hr = hostRequests.get(targetReqId);
        if (hr && hr.kind === "open") {
          if (e.type === "session.opened") hr.opened++;
          else hr.ready++;
        }
      }
      if (g) {
        g.hostReadyOrOpenedCount++;
        // I1(M2)：若该代次已向宿主报告关闭或已完成 auto-close，仍透传 opened/ready -> I1 + M2
        if (g.autoCloseAttempted || g.closedAtHost) {
          flag("I1", "M2:late_ready_after_auto_close", `已关闭/自动关闭代次仍收到 ${e.type}(${e.sessionId} gen${g.genIndex})`);
        }
      } else {
        flag("I1", "orphan_ready_without_gen", `无活跃代次却收到 ${e.type}(${e.sessionId})`);
      }
    } else if (e.type === "catalog" || e.type === "sessions") {
      const hr = hostRequests.get(e.requestId);
      if (hr) hr.transientResult++;
    } else if (e.type === "session.prompt_result") {
      const pr = promptRequests.get(e.clientMessageId);
      if (pr) pr.resultCount++;
    } else if (e.type === "session.closed") {
      const list = gens.get(e.sessionId) ?? [];
      const deliveredOpenReqId =
        lastDeliveredPoolItem?.sessionId === e.sessionId &&
        (lastDeliveredPoolItem.kind === "closed_from_close" || lastDeliveredPoolItem.kind === "closed_spontaneous")
          ? lastDeliveredPoolItem.openMeta?.openRequestId
          : undefined;
      const g =
        (deliveredOpenReqId ? list.find((x) => x.openRequestId === deliveredOpenReqId) : undefined) ??
        list.find((x) => x.openAdmittedByInner && !x.closedAtHost) ??
        currentGen(e.sessionId);
      if (g) {
        g.hostClosedCount++;
        g.closedAtHost = true;
        if (g.hostClosedCount > 1) {
          flag("I1", "duplicate_session_closed", `同一代次向宿主转发了多次 session.closed(${e.sessionId} gen${g.genIndex})`);
        }
        // 若旧代次已被新代次替代、且新代次已经在下层 ready，旧代次迟到 closed 未被吞而误关当前活跃代次 -> I5
        const latest = currentGen(e.sessionId);
        if (latest && latest.genIndex > g.genIndex && latest.innerReadyEmitted && !latest.hostCloseRequested && !latest.closedAtHost) {
          flag("I5", "stale_closed_killed_new_gen", `旧代次 gen${g.genIndex} session.closed 漏吞误杀新代次 gen${latest.genIndex}(${e.sessionId})`);
        }
      }
    } else if (e.type === "session.runtime_failed") {
      const g = currentGen(e.sessionId);
      if (g) g.closedAtHost = true;
    } else if (e.type === "session.config" || e.type === "session.permission" || e.type === "timeline.item" || e.type === "session.turn") {
      const g = currentGen(e.sessionId);
      if (g && (g.autoCloseAttempted || (g.closedAtHost && !g.hostCloseRequested && g.hostClosedCount > 0))) {
        flag("I1", "late_content_after_close", `已关闭代次收到内容事件 ${e.type}(${e.sessionId} gen${g.genIndex})`);
      }
    }
  };

  const observeInnerActivity = (): void => {
    for (; sentCursor < inner.sent.length; sentCursor++) {
      const { input, registeredOpenRequestId } = inner.sent[sentCursor];
      if (input.type === "session.open") {
        const list = gens.get(input.sessionId) ?? [];
        const g = list.find((x) => x.openRequestId === input.requestId);
        if (!g) {
          flag("I5", "open_for_unknown_gen", `下层接收了未知代次的 open ${input.sessionId} ${input.requestId}`);
        } else {
          g.openAdmittedByInner = true;
          // CHECKPOINT2-REVIEW-2 §2.1：prev = g 之前最近一个曾被下层接收过 open 的代次（被宿主拒绝、从未下发的不参与）。
          const idx = list.indexOf(g);
          let prev: Gen | undefined;
          for (let i = idx - 1; i >= 0; i--) {
            if (list[i].openAdmittedByInner) {
              prev = list[i];
              break;
            }
          }
          if (prev && !prev.innerClosedEmitted && prev.hostOpenFailedCount === 0) {
            flag(
              "I5",
              "reopen_before_prev_closed",
              `上一代次尚未收到 session.closed 即向下层重开 ${input.sessionId}（prev=gen${prev.genIndex}, curr=${input.requestId}）`,
            );
          }
        }
      } else if (input.type === "session.close" && input.requestId.startsWith("dsh-orch-auto-close-")) {
        // CHECKPOINT2-REVIEW-2 §2.2：auto-close 归属到发送时刻登记在下层的代次，并收紧判定。
        const list = gens.get(input.sessionId) ?? [];
        const g = registeredOpenRequestId
          ? list.find((x) => x.openRequestId === registeredOpenRequestId)
          : undefined;
        if (!g) {
          flag("I5", "auto_close_without_registered_gen", `auto-close 时无下层登记代次 ${input.sessionId}`);
        } else {
          g.autoCloseAttempted = true;
          if (!g.hostCloseRequested) {
            flag("I5", "unexpected_auto_close", `代次 gen${g.genIndex}(${input.sessionId}) 从未收到宿主 close 却被自动关闭`);
          }
        }
      } else if (input.type === "session.configure" || input.type === "session.prompt" || input.type === "session.permission") {
        const key =
          input.type === "session.configure"
            ? input.requestId
            : input.type === "session.prompt"
              ? input.prompt.clientMessageId
              : "";
        const g = (key ? requestTargetGen.get(key) : undefined) ?? innerRegisteredGen(input.sessionId);
        if (g && !g.innerReadyEmitted) {
          const tag = g.openAdmittedByInner ? "M1:before_ready" : "M1:before_open_sent";
          flag(
            "I2",
            tag,
            `修正1违规：${input.type}(${input.sessionId}) 在代次 gen${g.genIndex} 发出 session.ready 前转发到下层（openAdmitted=${g.openAdmittedByInner}）`,
          );
        }
      }
    }

    for (; rejectionCursor < inner.admissionRejections.length; rejectionCursor++) {
      const rej = inner.admissionRejections[rejectionCursor];
      if (rej.isInternalAutoClose) {
        // 内部 auto-close 重试探测按测试 21 语义处理，但若抛出 Session already exists 仍非法
        if (rej.kind === "session_already_exists") {
          flag("I6", "internal_session_already_exists", `内部请求竟触发 Session already exists (${rej.sessionId})`);
        }
        continue;
      }
      // 其余全部属于包装层完全可控却把关失败 -> 严格计入 I6
      flag(
        "I6",
        rej.kind,
        `包装层未能把门，下层同步抛出 ${rej.kind}: ${rej.input.type}(${rej.sessionId})`,
      );
    }
  };

  const startSend = (input: ProviderInput): Promise<void> => {
    // 登记宿主请求（重复 open 且当前活跃未关闭时仅记录本次请求以便 I3 检查它是否收到 fail）
    if (input.type === "session.open") {
      const list = gens.get(input.sessionId) ?? [];
      const top = list[list.length - 1];
      const isDuplicateWhileOpen =
        top !== undefined &&
        !top.closedAtHost &&
        !top.hostCloseRequested &&
        !top.autoCloseAttempted &&
        !top.sendThrew &&
        !top.innerClosedEmitted;
      if (!isDuplicateWhileOpen) {
        const g: Gen = {
          sessionId: input.sessionId,
          genIndex: list.length + 1,
          openRequestId: input.requestId,
          openAdmittedByInner: false,
          innerReadyEmitted: false,
          innerClosedEmitted: false,
          hostCloseRequested: false,
          autoCloseAttempted: false,
          hostClosedCount: 0,
          hostReadyOrOpenedCount: 0,
          hostOpenFailedCount: 0,
          sendThrew: false,
          closedAtHost: false,
        };
        list.push(g);
        gens.set(input.sessionId, list);
      }
      hostRequests.set(input.requestId, {
        requestId: input.requestId,
        kind: "open",
        sessionId: input.sessionId,
        targetGenIndex: list[list.length - 1]?.genIndex ?? null,
        completed: 0,
        failed: 0,
        opened: 0,
        ready: 0,
        transientResult: 0,
        sendThrew: false,
      });
    } else if (
      input.type === "session.configure" ||
      input.type === "session.close" ||
      input.type === "session.interrupt"
    ) {
      const tg = currentGen(input.sessionId);
      if (input.type === "session.close" && tg) tg.hostCloseRequested = true;
      hostRequests.set(input.requestId, {
        requestId: input.requestId,
        kind: input.type === "session.configure" ? "configure" : input.type === "session.close" ? "close" : "interrupt",
        sessionId: input.sessionId,
        targetGenIndex: tg?.genIndex ?? null,
        isPureAutoAccept:
          input.type === "session.configure" &&
          input.changes.model === undefined &&
          input.changes.mode === undefined &&
          input.changes.thinkingOption === undefined &&
          input.changes.settings === undefined,
        completed: 0,
        failed: 0,
        opened: 0,
        ready: 0,
        transientResult: 0,
        sendThrew: false,
      });
      if (tg) requestTargetGen.set(input.requestId, tg);
    } else if (input.type === "catalog" || input.type === "sessions") {
      hostRequests.set(input.requestId, {
        requestId: input.requestId,
        kind: input.type,
        sessionId: null,
        targetGenIndex: null,
        completed: 0,
        failed: 0,
        opened: 0,
        ready: 0,
        transientResult: 0,
        sendThrew: false,
      });
    } else if (input.type === "session.prompt") {
      promptRequests.set(input.prompt.clientMessageId, {
        sessionId: input.sessionId,
        resultCount: 0,
        sendThrew: false,
      });
      const tg = currentGen(input.sessionId);
      if (tg) requestTargetGen.set(input.prompt.clientMessageId, tg);
    }

    log(`host ${input.type}${"requestId" in input ? ` ${input.requestId}` : ""}${"sessionId" in input ? ` ${input.sessionId}` : ""}`);
    steps++;

    const p = (async () => {
      try {
        await conn!.send(input);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`host-send-threw ${input.type}${"requestId" in input ? ` ${input.requestId}` : ""}: ${msg}`);
        if ("requestId" in input) {
          const hr = hostRequests.get(input.requestId);
          if (hr) hr.sendThrew = true;
        } else if (input.type === "session.prompt") {
          const pr = promptRequests.get(input.prompt.clientMessageId);
          if (pr) pr.sendThrew = true;
        }
        if (input.type === "session.open") {
          const g = findGenForOpenReq(input.sessionId, input.requestId);
          if (g && g.openRequestId === input.requestId) {
            g.sendThrew = true;
            g.closedAtHost = true;
          }
        }
      }
    })();
    pendingSendPromises.push(p);
    return p;
  };

  const sendHost = async (input: ProviderInput): Promise<void> => {
    await startSend(input);
    await settle();
    observeInnerActivity();
  };

  const unpauseAndFlush = async (): Promise<void> => {
    store.unpause();
    const pending = gatedSendPromises.splice(0);
    if (pending.length > 0) await Promise.allSettled(pending);
    await settle();
    observeInnerActivity();
  };

  const popEvents = (maxCount: number, filter?: (item: PoolEvent) => boolean): number => {
    let popped = 0;
    for (let i = 0; i < maxCount; i++) {
      const ev = inner.emitRandomFromPool(filter);
      if (!ev) break;
      popped++;
      steps++;
      log(`pool -> ${ev.kind}${ev.sessionId ? ` ${ev.sessionId}` : ""}`);
    }
    return popped;
  };

  const waitFor = async (cond: () => boolean, maxRounds = 400): Promise<void> => {
    for (let i = 0; i < maxRounds && !cond(); i++) await drain(4);
  };

  // 排空到稳定状态（CHECKPOINT2-REVIEW-1 §3.4）：仅用 setImmediate 冲刷真实 fs/libuv 与微任务，
  // 直到可观测状态连续多轮不变；不提前触发假定时器（保留探针/随机步骤的时钟语义）。
  const settle = async (): Promise<void> => {
    let prev = "";
    let stable = 0;
    for (let i = 0; i < 400 && stable < 3; i++) {
      await drain(6);
      const sig = `${inner.sent.length}|${activePatchFiles.size}|${inner.pendingEvents.length}|${proxy.activeTokens.size}`;
      if (sig === prev) stable++;
      else {
        stable = 0;
        prev = sig;
      }
    }
  };

  const freeSession = (): string | null => {
    for (const s of SESSION_POOL) {
      const g = currentGen(s);
      if (
        !g ||
        (g.closedAtHost && !inner.registeredSessions.has(s) && !inner.hasPendingEventFor(s, "ready"))
      ) {
        return s;
      }
    }
    return null;
  };

  const activePatchFiles = new Set<string>();
  const provider = createManagedDshProvider({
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
    conn = await provider.connect({
      launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission"],
    });
    conn.onEvent(onHostEvent);
    clock.install();

    // 锚点会话：按真实 SDK 顺序完成 anchor open + opened + ready，建立 activeInner 与空队列
    {
      const s = "anchor";
      const rid = nextReq("open");
      await sendHost(openInput(s, rid, dir));
      await waitFor(() => inner.isSessionOpenAdmitted(rid));
      popEvents(1, (e) => e.sessionId === s && e.kind === "opened");
      popEvents(1, (e) => e.sessionId === s && e.kind === "ready");
      await settle();
      observeInnerActivity();
    }

    // ---- 定向探针（仅当 useProbes=true 时启用）----
    const probeM1 = async (): Promise<boolean> => {
      const s = freeSession();
      if (!s) return false;
      if (store.gate) await unpauseAndFlush();
      const rid = nextReq("open");
      const cfg = nextReq("cfg");
      store.pause();
      log(`probeM1 begin ${s}`);
      const openP = startSend(openInput(s, rid, dir));
      await settle();
      const cfgP = startSend(configureInput(s, cfg));
      await settle();
      observeInnerActivity();
      store.unpause();
      await openP;
      await cfgP;
      await settle();
      observeInnerActivity();
      popEvents(1, (e) => e.sessionId === s && e.kind === "opened");
      popEvents(1, (e) => e.sessionId === s && e.kind === "ready");
      await settle();
      observeInnerActivity();
      popEvents(4, (e) => e.sessionId === s);
      await settle();
      observeInnerActivity();
      log(`probeM1 end ${s}`);
      return true;
    };

    const probeM2 = async (): Promise<boolean> => {
      const s = freeSession();
      if (!s) return false;
      if (store.gate) await unpauseAndFlush();
      const rid = nextReq("open");
      const closeReq = nextReq("close");
      log(`probeM2 begin ${s}`);
      await sendHost(openInput(s, rid, dir));
      await sendHost(closeInput(s, closeReq));
      // 先只放出 opened、触发 50ms fallbackCloseTimer 后再放出 ready（模拟延迟 ready）
      popEvents(1, (e) => e.sessionId === s && e.kind === "opened");
      await settle();
      clock.advance(60);
      await settle();
      observeInnerActivity();
      popEvents(1, (e) => e.sessionId === s && e.kind === "ready");
      await settle();
      observeInnerActivity();
      // 若触发了 autoClose，推进并排空关闭事件
      clock.advance(120);
      await settle();
      popEvents(4, (e) => e.sessionId === s);
      await settle();
      observeInnerActivity();
      log(`probeM2 end ${s}`);
      return true;
    };

    const probeI5 = async (): Promise<boolean> => {
      const s = freeSession();
      if (!s) return false;
      if (store.gate) await unpauseAndFlush();
      const rid1 = nextReq("open");
      const closeReq = nextReq("close");
      const rid2 = nextReq("open");
      log(`probeI5 begin ${s}`);
      await sendHost(openInput(s, rid1, dir));
      await sendHost(closeInput(s, closeReq));
      popEvents(1, (e) => e.sessionId === s && e.kind === "opened");
      popEvents(1, (e) => e.sessionId === s && e.kind === "ready");
      await settle();
      observeInnerActivity();
      // 此时 gen1 正在 autoClose（尚未收到 session.closed），尝试同 id 重开 gen2
      const gen2OpenP = startSend(openInput(s, rid2, dir));
      await settle();
      observeInnerActivity();
      // 推进时钟让 autoClose 送达假下层（含可能的重试）并排出 closed
      clock.advance(200);
      await settle();
      popEvents(1, (e) => e.sessionId === s && e.kind === "closed_from_close");
      await settle();
      observeInnerActivity();
      await gen2OpenP;
      await settle();
      observeInnerActivity();
      popEvents(4, (e) => e.sessionId === s);
      await settle();
      observeInnerActivity();
      // 检查 gen2 若正常完成打开，是否被 gen1 迟到 closed 误杀。
      // CHECKPOINT2-REVIEW-2 §2.1：被宿主拒绝（sendThrew）或从未下发（!openAdmittedByInner）的 open 不参与比较。
      const g2 = currentGen(s);
      if (g2 && g2.openRequestId === rid2 && g2.openAdmittedByInner && !g2.sendThrew && g2.closedAtHost && !g2.hostCloseRequested && g2.hostOpenFailedCount === 0) {
        flag("I5", "stale_closed_killed_new_gen", `gen1 关闭余波误杀同 id 新代次(${s} gen2)`);
      }
      log(`probeI5 end ${s}`);
      return true;
    };

    // ---- 纯随机动作（支持带探针混合模式 & 关闭探针纯随机模式）----
    const randomStep = async (): Promise<void> => {
      const s = pick(SESSION_POOL);
      const g = currentGen(s);
      const roll = rnd();

      // 控制门控节奏：纯随机下也自然产生异步 ensureLoaded 挂起窗口（无探针也能覆盖 M1）
      if (store.gate && chance(0.45)) {
        log("gate unpause");
        await unpauseAndFlush();
        return;
      }

      const sendDeterministicOrGated = async (input: ProviderInput): Promise<void> => {
        if (store.gate) {
          const p = startSend(input);
          gatedSendPromises.push(p);
          await settle();
          observeInnerActivity();
        } else {
          await sendHost(input);
        }
      };

      if (roll < 0.22) {
        // 发起 open：同一时刻至多 1 个 open 滞留于 store.gate，避免释放门控时多路真实 fs I/O 竞争线程池顺序导致统计漂移
        if (store.gate) await unpauseAndFlush();
        const target = freeSession() ?? s;
        const rid = nextReq("open");
        if (chance(0.18)) inner.omitOptionalReqId.add(rid);
        if (chance(0.06)) inner.asyncFailRequests.add(rid);
        else if (chance(0.05)) inner.throwOnSend.set(rid, chance(0.5) ? "sync" : "async");

        const shouldPause = chance(0.3);
        if (shouldPause) store.pause();
        if (store.gate) {
          const p = startSend(openInput(target, rid, dir));
          gatedSendPromises.push(p);
          await settle();
          observeInnerActivity();
          if (shouldPause && chance(0.35)) {
            await unpauseAndFlush();
          }
        } else {
          await sendHost(openInput(target, rid, dir));
        }
        return;
      }

      if (roll < 0.42) {
        const crid = nextReq("cfg");
        if (chance(0.08)) inner.throwOnSend.set(crid, chance(0.5) ? "sync" : "async");
        else if (chance(0.08)) inner.asyncFailRequests.add(crid);
        const input = chance(0.15) ? autoAcceptConfigureInput(s, crid, chance(0.5)) : configureInput(s, crid);
        await sendDeterministicOrGated(input);
        return;
      }

      if (roll < 0.56) {
        const cmid = nextReq("prompt");
        if (chance(0.08)) inner.asyncFailRequests.add(cmid);
        await sendDeterministicOrGated(promptInput(s, cmid));
        return;
      }

      if (roll < 0.68) {
        const isClose = chance(0.65);
        if (isClose) {
          const cr = nextReq("close");
          if (chance(0.05)) inner.throwOnSend.set(cr, chance(0.5) ? "sync" : "async");
          else if (chance(0.06)) inner.asyncFailRequests.add(cr);
          await sendDeterministicOrGated(closeInput(s, cr));
        } else {
          const ir = nextReq("int");
          if (chance(0.06)) inner.asyncFailRequests.add(ir);
          await sendDeterministicOrGated(interruptInput(s, ir));
        }
        return;
      }

      if (roll < 0.88) {
        // 从待发池跨会话乱序弹出 1~3 个满足因果的事件（可延迟或制造 opened->fallback->ready 竞态）
        const n = 1 + Math.floor(rnd() * 3);
        const count = popEvents(n);
        if (count === 0 && store.gate) {
          log("gate unpause (empty pool)");
          await unpauseAndFlush();
          return;
        }
        await settle();
        observeInnerActivity();
        return;
      }

      if (roll < 0.94) {
        // 运行时主动退役（无宿主 close，下层自发关闭并延迟投递带 error 的 session.closed）
        const regIds = [...inner.registeredSessions].filter((id) => id !== "anchor");
        if (regIds.length > 0) {
          const target = pick(regIds);
          if (inner.triggerSpontaneousRetirement(target)) {
            log(`inner spontaneous retire queued ${target}`);
            steps++;
            return;
          }
        }
        // 退化为连接级操作（门控暂停时不阻塞调度循环）
        const connReq: ProviderInput = chance(0.5)
          ? { type: "catalog", requestId: nextReq("cat") }
          : { type: "sessions", requestId: nextReq("sess") };
        await sendDeterministicOrGated(connReq);
        return;
      }

      // 推进假时钟或发连接级请求/取消
      if (chance(0.65)) {
        log("clock advance 60ms");
        steps++;
        clock.advance(60);
        await settle();
        observeInnerActivity();
      } else if (g && chance(0.3) && hostRequests.size > 0) {
        const reqIds = [...hostRequests.keys()];
        await sendDeterministicOrGated({ type: "request.cancel", requestId: pick(reqIds) });
      } else {
        await sendDeterministicOrGated({ type: "sessions", requestId: nextReq("sess") });
      }
    };

    const LOOP = useProbes ? 32 : 44;
    for (let i = 0; i < LOOP; i++) {
      steps++;
      if (useProbes) {
        const roll = rnd();
        let did = true;
        if (roll < 0.16) did = await probeM1();
        else if (roll < 0.34) did = await probeM2();
        else if (roll < 0.44) did = await probeI5();
        else await randomStep();
        if (!did) await randomStep();
      } else {
        await randomStep();
      }
    }

    // 场景收尾：先解开任何残余 store 门控，再按一定比例排空待发池与时钟以覆盖「正常排空」和「带在途 close()」两种结尾
    if (store.gate) store.unpause();
    await Promise.allSettled(pendingSendPromises);
    await settle();
    observeInnerActivity();

    if (chance(0.65)) {
      for (let round = 0; round < 12; round++) {
        inner.drainPool();
        clock.advance(300);
        await settle();
        observeInnerActivity();
        if (inner.pendingEvents.length === 0) break;
      }
    }

    // 连接 close()：统一清理并补齐未决请求失败（I3 / I4）
    await conn.close();
    connClosed = true;
    await drain(8);
    clock.runAll();
    await drain(12);
    if (activePatchFiles.size !== 0 || (await readdir(patchDir).catch(() => [] as string[])).some((f) => f.endsWith(".yml"))) {
      await clock.realDelay(25);
      await drain(8);
    }
    observeInnerActivity();

    // ---- I3：每宿主请求恰好一种结算方式（主控裁定，HANDOFF-CP2 第 1 步）----
    // 要么 conn.send 被拒（sendThrew 本身就是合法失败结算：SDK acp-internal/connection.js:137-169
    // 同步 validateAdmission 被拒直接抛错，不会再经 emitOperationFailure 补发 request.failed；
    // 宿主 plugin-provider.js 的 complete()/prompt()/openSession() 均把 send 被拒作为请求失败上抛），
    // 要么收到恰好一个结束事件（completed/failed/对应的结果事件）；两者都有算重复，两者都没有算遗漏。
    for (const hr of hostRequests.values()) {
      if (hr.kind === "open") {
        // open 成功态 = ready 或 completed（对假下层仅发 opened 触发 auto-close 且无失败的场景也视作 opened 覆盖）
        const success = hr.ready > 0 || hr.completed > 0 || (hr.opened > 0 && hr.failed === 0);
        const failure = hr.failed > 0;
        const settledByEvent = success || failure;
        if (hr.sendThrew) {
          // send 已被拒即已结算；此后又发任何结束事件属于重复结算
          if (settledByEvent) {
            flag("I3", "send_threw_then_terminal", `open ${hr.requestId} send 已被拒却又收到结束事件（重复结算）`);
          }
        } else {
          if (!settledByEvent) {
            flag("I3", "open_unsettled_missing", `open ${hr.requestId} 无任何终态（丢失）`);
          }
          if (success && failure) flag("I3", "open_both_success_and_fail", `open ${hr.requestId} 同时成功与失败`);
          if (hr.ready > 1 || hr.completed > 1 || hr.failed > 1) {
            flag("I3", "duplicate_terminal", `open ${hr.requestId} 终态重复 ready=${hr.ready} completed=${hr.completed} failed=${hr.failed}`);
          }
        }
      } else {
        const terminals = hr.completed + hr.failed + hr.transientResult;
        if (hr.sendThrew) {
          if (terminals > 0) {
            flag("I3", "send_threw_then_terminal", `${hr.kind} ${hr.requestId} send 已被拒却又收到结束事件（重复结算）=${terminals}`);
          }
        } else {
          if (terminals === 0) {
            flag("I3", "conn_close_unsettled", `${hr.kind} ${hr.requestId} 无终态（丢失）`);
          }
          if (terminals > 1) {
            flag("I3", "duplicate_terminal", `${hr.kind} ${hr.requestId} 终态重复=${terminals}`);
          }
        }
      }
    }
    for (const [cmid, pr] of promptRequests) {
      if (pr.sendThrew) {
        if (pr.resultCount > 0) {
          flag("I3", "send_threw_then_terminal", `prompt ${cmid} send 已被拒却又收到 prompt_result（重复结算）=${pr.resultCount}`);
        }
      } else {
        if (pr.resultCount === 0) {
          flag("I3", "prompt_unsettled_missing", `prompt ${cmid} 无 prompt_result（丢失）`);
        }
        if (pr.resultCount > 1) {
          flag("I3", "duplicate_terminal", `prompt ${cmid} prompt_result 重复=${pr.resultCount}`);
        }
      }
    }

    // ---- I4：终态清理完全 ----
    if (activePatchFiles.size !== 0) flag("I4", "patch_set_leak", `activePatchFiles 残留=${activePatchFiles.size}`);
    if (proxy.activeTokens.size !== 0) flag("I4", "route_leak", `代理路由残留=${proxy.activeTokens.size}`);
    if (clock.pending() !== 0) flag("I4", "timer_leak", `存活定时器泄漏=${clock.pending()}`);
    const leftover = await readdir(patchDir).catch(() => [] as string[]);
    if (leftover.filter((f) => f.endsWith(".yml")).length !== 0) {
      flag("I4", "patch_file_leak", `补丁文件残留=${leftover.filter((f) => f.endsWith(".yml")).length}`);
    }
    if (steps < MIN_STEPS) flag("I4", "insufficient_steps", `步数不足 ${steps}<${MIN_STEPS}`);
  } finally {
    if (store.gate) store.unpause();
    clock.uninstall();
    if (conn && !connClosed) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    // 220-B (219-Z1-03 sweep): bounded retry absorbs transient Windows locks; exhausted retries still fail the test.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  // 去重同 seed 同标签同明细违规
  const seen = new Set<string>();
  const deduped: Violation[] = [];
  for (const v of violations) {
    const k = `${v.invariant}|${v.tag}|${v.detail}`;
    if (!seen.has(k)) {
      seen.add(k);
      deduped.push(v);
    }
  }
  return { seed, violations: deduped, ops, steps };
}

function summarizeSuite(modeLabel: string, results: readonly ScenarioResult[]): { summary: string; failingCount: number } {
  const failing = results.filter((r) => r.violations.length > 0);
  const byInvariant = new Map<InvariantId, number[]>();
  const byTag = new Map<string, Set<number>>();
  for (const r of failing) {
    const invs = new Set(r.violations.map((v) => v.invariant));
    for (const id of invs) {
      const list = byInvariant.get(id) ?? [];
      list.push(r.seed);
      byInvariant.set(id, list);
    }
    for (const v of r.violations) {
      const key = `${v.invariant}[${v.tag}]`;
      let s = byTag.get(key);
      if (!s) { s = new Set<number>(); byTag.set(key, s); }
      s.add(r.seed);
    }
  }

  const lines: string[] = [];
  lines.push(`[${modeLabel}] seeds=${SEED_COUNT} failingSeeds=${failing.length}`);
  for (const id of ["I1", "I2", "I3", "I4", "I5", "I6"] as const) {
    const seeds = byInvariant.get(id) ?? [];
    lines.push(`${id}: ${seeds.length} seeds -> [${seeds.slice(0, 30).join(", ")}${seeds.length > 30 ? ", …" : ""}]`);
  }
  const tagSummary = [...byTag.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, s]) => `${k}=${s.size}`)
    .join(" | ");
  lines.push(`tags: ${tagSummary || "none"}`);

  const m1Seeds = byInvariant.get("I2") ?? [];
  const i6Seeds = byInvariant.get("I6") ?? [];
  const m2Seeds = [...(byTag.get("I1[M2:late_ready_after_auto_close]") ?? new Set<number>())];
  lines.push(`M1(I2 ready前转发) seeds(${m1Seeds.length}): [${m1Seeds.slice(0, 20).join(", ")}]`);
  lines.push(`I6(包装层漏门抛Unknown/Exists) seeds(${i6Seeds.length}): [${i6Seeds.slice(0, 20).join(", ")}]`);
  lines.push(`M2(I1 auto-close后迟到ready) seeds(${m2Seeds.length}): [${m2Seeds.slice(0, 20).join(", ")}]`);

  const showcase = [...new Set([...m1Seeds.slice(0, 1), ...i6Seeds.slice(0, 1), ...m2Seeds.slice(0, 1), ...failing.slice(0, 2).map((x) => x.seed)])].slice(0, 3);
  for (const seed of showcase) {
    const r = results.find((x) => x.seed === seed)!;
    lines.push(`\n===== ${modeLabel} seed ${seed} ops (steps=${r.steps}) =====`);
    lines.push(...r.ops);
  }
  return { summary: lines.join("\n"), failingCount: failing.length };
}

test(
  "managed-provider session lifecycle invariants I1-I6 across 500 seeded interleavings (probes + random)",
  { timeout: 240_000 },
  async () => {
    const origInfo = console.info;
    const origWarn = console.warn;
    console.info = () => undefined;
    console.warn = () => undefined;
    const results: ScenarioResult[] = [];
    try {
      for (let seed = 1; seed <= SEED_COUNT; seed++) {
        if (ONLY_SEED !== null && seed !== ONLY_SEED) continue;
        results.push(await runScenario(seed, true));
      }
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
    }
    const { summary, failingCount } = summarizeSuite("inv-probes-random", results);
    console.error(`\n${summary}\n`);
    if (failingCount > 0) {
      assert.fail(`不变量违规（探针+随机）：${failingCount}/${SEED_COUNT} 个种子失败。\n${summary}`);
    }
    assert.equal(failingCount, 0);
  },
);

test(
  "managed-provider session lifecycle invariants I1-I6 across 500 seeded interleavings (pure random, probes OFF)",
  { timeout: 240_000 },
  async () => {
    const origInfo = console.info;
    const origWarn = console.warn;
    console.info = () => undefined;
    console.warn = () => undefined;
    const results: ScenarioResult[] = [];
    try {
      for (let seed = 1; seed <= SEED_COUNT; seed++) {
        if (ONLY_SEED !== null && seed !== ONLY_SEED) continue;
        results.push(await runScenario(seed, false));
      }
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
    }
    const { summary, failingCount } = summarizeSuite("inv-pure-random", results);
    console.error(`\n${summary}\n`);
    if (failingCount > 0) {
      assert.fail(`不变量违规（纯随机无探针）：${failingCount}/${SEED_COUNT} 个种子失败。\n${summary}`);
    }
    assert.equal(failingCount, 0);
  },
);
