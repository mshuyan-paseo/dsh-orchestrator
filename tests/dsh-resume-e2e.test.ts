/**
 * v0.4.0 深度修复 §二：6 层真全链路跨重启续聊 E2E。
 *
 * 真实链路（无任何 mock 内层）：
 *   createManagedDshProvider（deferred 模式）
 *   → @getpaseo/plugin runAcpProvider（真实 SDK，每会话 spawn）
 *   → 本仓库新生成的 dsh-launcher.mjs（session/load↔session/resume 桥接）
 *   → 真实 dsh.CMD（>= 0.3.0-rc.2，全局安装；托管 overlay 为 provider row）
 *   → LocalUpstreamProxy（每代独立端口）
 *   → loopback mock OpenAI SSE 上游（127.0.0.1，零外网）。
 *
 * 隔离不变量：DSH_HOME / patchDir / workspace / SupplierStore 文件全部位于 os.tmpdir() 下
 * 新建隔离目录；绝不触碰真实 ~/.dsh；代理环境变量清空，NO_PROXY 指向 loopback。
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect as netConnect, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider, DEFAULT_DEFERRED_CAPABILITIES } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset } from "../shared/suppliers.ts";
import { requireRealDshCli } from "./helpers.ts";

// ---------------------------------------------------------------------------
// 基础设施：loopback mock OpenAI SSE 上游（捕获完整请求体）
// ---------------------------------------------------------------------------

interface ObservedRequest {
  path: string;
  auth: string | undefined;
  body: { model?: string; messages?: Array<{ role?: string; content?: unknown }> } | null;
}

/** Flattens every message's text (string content or content-block arrays) for history assertions. */
function messageTexts(body: ObservedRequest["body"]): string[] {
  const out: string[] = [];
  for (const msg of body?.messages ?? []) {
    if (typeof msg.content === "string") {
      out.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && typeof block === "object" && "text" in block && typeof (block as { text?: unknown }).text === "string") {
          out.push((block as { text: string }).text);
        }
      }
    }
  }
  return out;
}

function replyFor(body: ObservedRequest["body"]): string {
  const texts = messageTexts(body);
  const joined = texts.join("\n");
  if (joined.includes("REMEMBER_TOKEN=ALPHA-42")) return "ACK_ALPHA_42";
  if (joined.includes("REPEAT_TOKEN")) return "REPEAT_OK";
  return "MOCK_OK";
}

async function startMockOpenAi(observed: ObservedRequest[]): Promise<{ server: Server; port: number }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = req.url ?? "";
    if (req.method === "POST" && urlPath.endsWith("/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let body: ObservedRequest["body"] = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ObservedRequest["body"];
        } catch {
          // keep null; assertions on body will fail loudly if a malformed request arrives
        }
        observed.push({
          path: urlPath,
          auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          body,
        });
        const reply = replyFor(body);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        const chunk1 = {
          id: "chatcmpl-resume-1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: body?.model ?? "mock-text",
          choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
        };
        const chunk2 = {
          id: "chatcmpl-resume-1",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: body?.model ?? "mock-text",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.end("data: [DONE]\n\n");
      });
      return;
    }
    req.resume();
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":{"message":"Not found"}}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { server, port: (server.address() as AddressInfo).port };
}

async function waitForEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 150_000,
): Promise<ProviderEvent> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const match = events.find(predicate);
    if (match) return match;
    // S4 返工 3：已出现 predicate 不接受的 request.failed 时，期望事件不可能再到达
    // （如 dsh spawn 失败），立即失败并带出失败原文，不再空等预算。
    // 等待 request.failed 本身的用例（E2E 2）predicate 命中该事件，不会自触发。
    const failed = events.find((e) => e.type === "request.failed" && !predicate(e));
    if (failed && failed.type === "request.failed") {
      throw new Error(
        `request.failed observed while waiting: requestId=${failed.requestId} error=${failed.error?.message}. Seen: ${events.map((e) => e.type).join(", ")}`,
      );
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for event. Seen: ${events.map((e) => e.type).join(", ")}`);
}

// ---------------------------------------------------------------------------
// 基础设施：隔离目录 / SupplierStore / 每代 provider+proxy
// ---------------------------------------------------------------------------

const SUPPLIER_ID = "resumemock";
const TEXT_MODEL = "mock-text";
const IMAGE_MODEL = "mock-image";
const TEXT_MODEL_ID = JSON.stringify([SUPPLIER_ID, TEXT_MODEL]);
const IMAGE_MODEL_ID = JSON.stringify([SUPPLIER_ID, IMAGE_MODEL]);

function makeLaunchEnv(dshHome: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.DSH_HOME = dshHome;
  env.HTTP_PROXY = "";
  env.HTTPS_PROXY = "";
  env.ALL_PROXY = "";
  env.http_proxy = "";
  env.https_proxy = "";
  env.all_proxy = "";
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  return env;
}

async function makeResumeStore(dir: string, mockPort: number): Promise<SupplierStore> {
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  await store.upsertSupplier({
    supplier: {
      id: SUPPLIER_ID,
      displayName: "Resume Mock",
      enabled: true,
      api: "openai-completions",
      baseURL: `http://127.0.0.1:${mockPort}/resume/v1`,
      compatPreset: "qwen_compat",
      compat: compatForPreset("qwen_compat"),
      headers: {},
      models: [
        { id: TEXT_MODEL, name: "Mock Text", contextWindow: 128_000, maxTokens: 4096, input: ["text"], reasoningEfforts: false },
        { id: IMAGE_MODEL, name: "Mock Image", contextWindow: 128_000, maxTokens: 4096, input: ["text", "image"], reasoningEfforts: false },
      ],
    },
    apiKey: "sk-resume-e2e-dummy",
  });
  return store;
}

interface Generation {
  conn: ProviderConnection;
  proxy: LocalUpstreamProxy;
  events: ProviderEvent[];
  port: number;
}

async function startGeneration(options: {
  store: SupplierStore;
  dshHome: string;
  patchDir: string;
  launchEnv: Record<string, string>;
}): Promise<Generation> {
  const proxy = new LocalUpstreamProxy();
  const { port } = await proxy.ensureStarted();
  const provider = createManagedDshProvider({
    proxy,
    supplierStore: options.store,
    dshHome: options.dshHome,
    patchDir: options.patchDir,
    // 测试夹具预算：每会话 spawn 都是一次完整 dsh boot，负载下实测 56-82s（S4 P1-A 探针）；
    // 生产默认 60s 不变，仅测试注入更大 initialize 预算。
    startupTimeoutMs: 180_000,
  });
  const dshCmd = process.platform === "win32" ? "dsh.cmd" : "dsh";
  let conn: ProviderConnection;
  try {
    conn = await provider.connect({
      launch: { command: dshCmd, args: ["--profile", "acp"], env: options.launchEnv },
      versions: [1],
      capabilities: [...DEFAULT_DEFERRED_CAPABILITIES],
    });
  } catch (err) {
    // Never leak a listening proxy when connect fails before the generation is registered.
    await proxy.close().catch(() => undefined);
    throw err;
  }
  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));
  return { conn, proxy, events, port };
}

async function stopGeneration(gen: Generation): Promise<void> {
  await gen.conn.close().catch(() => undefined);
  await gen.proxy.close().catch(() => undefined);
}

function openInput(options: {
  requestId: string;
  sessionId: string;
  cwd: string;
  model: string;
  persistence?: ProviderPersistence;
  history?: "replay" | "skip";
}) {
  return {
    type: "session.open" as const,
    requestId: options.requestId,
    sessionId: options.sessionId,
    history: options.history ?? ("skip" as const),
    ...(options.persistence ? { persistence: options.persistence } : {}),
    config: {
      cwd: options.cwd,
      env: {},
      mcpServers: {},
      model: options.model,
      providerOptions: { auto_accept: true },
      settings: {},
      persist: true,
    },
  };
}

function textPrompt(sessionId: string, clientMessageId: string, text: string) {
  return {
    type: "session.prompt" as const,
    sessionId,
    prompt: {
      clientMessageId,
      delivery: "auto" as const,
      input: { type: "message" as const, content: [{ type: "text" as const, text }] },
    },
  };
}

/** Runs gen1 (open + REMEMBER turn + abrupt daemon-stop close) and returns its persistence handle. */
async function runFirstGeneration(options: {
  dir: string;
  dshHome: string;
  patchDir: string;
  workDir: string;
  launchEnv: Record<string, string>;
  mockPort: number;
  observed: ObservedRequest[];
  gens: Generation[];
  sessionId: string;
}): Promise<{ persistence: ProviderPersistence; port: number; requestCount: number }> {
  const store = await makeResumeStore(options.dir, options.mockPort);
  const gen = await startGeneration({
    store,
    dshHome: options.dshHome,
    patchDir: options.patchDir,
    launchEnv: options.launchEnv,
  });
  options.gens.push(gen);
  await gen.conn.send(
    openInput({ requestId: "open-g1", sessionId: options.sessionId, cwd: options.workDir, model: TEXT_MODEL_ID }),
  );
  const opened = (await waitForEvent(
    gen.events,
    (e) => e.type === "session.opened" && e.sessionId === options.sessionId,
  )) as Extract<ProviderEvent, { type: "session.opened" }>;
  assert.ok(
    opened.capabilities.includes("session.persistence"),
    `gen1 session.opened capabilities must include session.persistence: ${JSON.stringify(opened.capabilities)}`,
  );
  const persistence = opened.persistence;
  assert.ok(persistence, "gen1 session.opened must carry a persistence handle");
  await waitForEvent(gen.events, (e) => e.type === "session.ready" && e.sessionId === options.sessionId);

  await gen.conn.send(textPrompt(options.sessionId, "g1-remember", "REMEMBER_TOKEN=ALPHA-42"));
  const turn = (await waitForEvent(
    gen.events,
    (e) =>
      e.type === "session.turn" &&
      e.sessionId === options.sessionId &&
      (e.state === "completed" || e.state === "failed"),
  )) as Extract<ProviderEvent, { type: "session.turn" }>;
  assert.equal(turn.state, "completed", `gen1 REMEMBER turn failed: ${turn.error?.message}`);
  assert.ok(options.observed.length >= 1, "gen1 must have hit the mock upstream");
  assert.ok(
    messageTexts(options.observed[0]!.body).some((t) => t.includes("REMEMBER_TOKEN=ALPHA-42")),
    "gen1 upstream request must carry the REMEMBER prompt",
  );
  const assistantText = gen.events
    .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
    .map((e) => ("text" in e.item && typeof e.item.text === "string" ? e.item.text : ""))
    .join("\n");
  assert.ok(assistantText.includes("ACK_ALPHA_42"), `missing ACK_ALPHA_42 in gen1 output: ${assistantText}`);

  const port = gen.port;
  const requestCount = options.observed.length;
  // Simulate daemon stop: abrupt conn.close() (kills the DSH process tree) + Proxy1.close().
  await stopGeneration(gen);
  await new Promise((r) => setTimeout(r, 100));
  return { persistence, port, requestCount };
}

async function assertPortClosed(port: number): Promise<void> {
  const closed = await new Promise<boolean>((resolve) => {
    const sock = netConnect({ host: "127.0.0.1", port });
    sock.setTimeout(2_000, () => {
      sock.destroy();
      resolve(false);
    });
    sock.once("error", () => resolve(true));
    sock.once("connect", () => {
      sock.destroy();
      resolve(false);
    });
  });
  assert.ok(closed, `port ${port} must be closed (Proxy1 stopped)`);
}

// ---------------------------------------------------------------------------
// E2E 1：真跨重启续聊（Proxy1 端口 P1 → Proxy2 新端口 P2）
// ---------------------------------------------------------------------------

test(
  "6层E2E 1: 真跨重启续聊 — 全新 Proxy2/新端口恢复会话，历史消息真实加载并经 P2 发往上游",
  { timeout: 600_000 },
  async () => {
    requireRealDshCli();
    const dir = await mkdtemp(join(tmpdir(), "dsh-resume-e2e-cross-"));
    const dshHome = join(dir, ".dsh");
    assert.notEqual(dshHome, join(homedir(), ".dsh"), "isolation invariant: never the real ~/.dsh");
    const patchDir = join(dir, "patches");
    const workDir = join(dir, "workspace");
    await mkdir(dshHome, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const observed: ObservedRequest[] = [];
    const { server: mock, port: mockPort } = await startMockOpenAi(observed);
    const gens: Generation[] = [];
    try {
      const launchEnv = makeLaunchEnv(dshHome);
      const gen1 = await runFirstGeneration({
        dir, dshHome, patchDir, workDir, launchEnv, mockPort, observed, gens,
        sessionId: "sess-resume-cross",
      });
      await assertPortClosed(gen1.port);

      // Generation 2: brand-new proxy (new port), brand-new provider + reloaded store,
      // SAME isolated DSH_HOME / patchDir / workspace.
      const store2 = new SupplierStore({
        providersFilePath: join(dir, "providers.json"),
        secretsFilePath: join(dir, "secrets.json"),
      });
      await store2.load();
      const gen2 = await startGeneration({ store: store2, dshHome, patchDir, launchEnv });
      gens.push(gen2);
      assert.notEqual(gen2.port, gen1.port, "Proxy2 must listen on a NEW port P2 !== P1");

      await gen2.conn.send(
        openInput({
          requestId: "open-g2",
          sessionId: "sess-resume-cross",
          cwd: workDir,
          model: TEXT_MODEL_ID,
          persistence: gen1.persistence,
          history: "replay",
        }),
      );
      const opened2 = (await waitForEvent(
        gen2.events,
        (e) => e.type === "session.opened" && e.sessionId === "sess-resume-cross",
      )) as Extract<ProviderEvent, { type: "session.opened" }>;
      assert.ok(
        opened2.capabilities.includes("session.persistence"),
        `gen2 session.opened capabilities must include session.persistence: ${JSON.stringify(opened2.capabilities)}`,
      );
      await waitForEvent(gen2.events, (e) => e.type === "session.ready" && e.sessionId === "sess-resume-cross");

      await gen2.conn.send(textPrompt("sess-resume-cross", "g2-repeat", "REPEAT_TOKEN"));
      const turn2 = (await waitForEvent(
        gen2.events,
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === "sess-resume-cross" &&
          (e.state === "completed" || e.state === "failed"),
      )) as Extract<ProviderEvent, { type: "session.turn" }>;
      assert.equal(turn2.state, "completed", `gen2 REPEAT turn failed: ${turn2.error?.message}`);

      // Exactly ONE new upstream request, and it MUST carry the real gen1 history.
      assert.equal(observed.length, gen1.requestCount + 1, "gen2 must issue exactly one upstream request");
      const body2 = observed[observed.length - 1]!.body;
      const texts2 = messageTexts(body2);
      assert.ok(
        texts2.some((t) => t.includes("REMEMBER_TOKEN=ALPHA-42")),
        `resumed history must contain the gen1 user message; got: ${JSON.stringify(texts2).slice(0, 800)}`,
      );
      assert.ok(
        texts2.some((t) => t.includes("ACK_ALPHA_42")),
        `resumed history must contain the gen1 assistant message; got: ${JSON.stringify(texts2).slice(0, 800)}`,
      );
      assert.ok(texts2.some((t) => t.includes("REPEAT_TOKEN")), "gen2 prompt must be present");
      assert.equal(observed[observed.length - 1]!.path, "/resume/v1/chat/completions");
      // P1 is dead and the turn still completed through the mock: traffic necessarily used P2.
      await assertPortClosed(gen1.port);
    } finally {
      for (const gen of gens) await stopGeneration(gen);
      mock.closeAllConnections?.();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);

// ---------------------------------------------------------------------------
// E2E 2：跨重启异 cwd 诚实失败
// ---------------------------------------------------------------------------

test(
  "6层E2E 2: 跨重启异 cwd 诚实失败 — request.failed 携带 DSH 原文，无 opened/ready，上游零请求",
  { timeout: 600_000 },
  async () => {
    requireRealDshCli();
    const dir = await mkdtemp(join(tmpdir(), "dsh-resume-e2e-badcwd-"));
    const dshHome = join(dir, ".dsh");
    assert.notEqual(dshHome, join(homedir(), ".dsh"), "isolation invariant: never the real ~/.dsh");
    const patchDir = join(dir, "patches");
    const workDir = join(dir, "workspace");
    const otherDir = join(dir, "workspace-other");
    await mkdir(dshHome, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    const observed: ObservedRequest[] = [];
    const { server: mock, port: mockPort } = await startMockOpenAi(observed);
    const gens: Generation[] = [];
    try {
      const launchEnv = makeLaunchEnv(dshHome);
      const gen1 = await runFirstGeneration({
        dir, dshHome, patchDir, workDir, launchEnv, mockPort, observed, gens,
        sessionId: "sess-resume-badcwd",
      });

      const store2 = new SupplierStore({
        providersFilePath: join(dir, "providers.json"),
        secretsFilePath: join(dir, "secrets.json"),
      });
      await store2.load();
      const gen2 = await startGeneration({ store: store2, dshHome, patchDir, launchEnv });
      gens.push(gen2);
      assert.notEqual(gen2.port, gen1.port);

      // Reopen the SAME persisted session from a DIFFERENT cwd: DSH must reject honestly.
      await gen2.conn.send(
        openInput({
          requestId: "open-badcwd",
          sessionId: "sess-resume-badcwd",
          cwd: otherDir,
          model: TEXT_MODEL_ID,
          persistence: gen1.persistence,
          history: "replay",
        }),
      );
      const failed = (await waitForEvent(
        gen2.events,
        (e) => e.type === "request.failed" && e.requestId === "open-badcwd",
      )) as Extract<ProviderEvent, { type: "request.failed" }>;
      assert.match(failed.error.message, /cwd does not match/i, "must surface DSH's original cwd-mismatch text");
      // 派单 144-A DSH01：内层原始 ProviderEvent 离开包装器前必须净化 cwd 绝对路径；保留 DSH 的
      // cwd-mismatch 原文语义（上方断言），但拒绝目录只以共享占位符呈现，绝不再回显真实目录。
      assert.ok(!failed.error.message.includes(otherDir), `rejected cwd must be redacted: ${failed.error.message}`);
      assert.ok(failed.error.message.includes("~") || failed.error.message.includes("[路径已隐藏]"), `rejected cwd keeps shared placeholder: ${failed.error.message}`);
      assert.equal(
        gen2.events.some((e) => e.type === "session.opened" || e.type === "session.ready"),
        false,
        "a rejected resume must never produce session.opened / session.ready",
      );
      assert.equal(observed.length, gen1.requestCount, "gen2 rejected resume must issue ZERO upstream requests");
      // No silent fallback session: the wrapper forwarded exactly one open and settled it failed.
      assert.equal(
        gen2.events.filter((e) => e.type === "request.completed" && e.requestId === "open-badcwd").length,
        0,
      );
    } finally {
      for (const gen of gens) await stopGeneration(gen);
      mock.closeAllConnections?.();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);

// ---------------------------------------------------------------------------
// E2E 3：纯文本启动 → 切多模态模型附图被二层中文预检精准拦截（真链路）
// ---------------------------------------------------------------------------

test(
  "6层E2E 3: 纯文本启动切多模态附图 — 二层中文预检精准拦截（非 DSH 英文报错），会话保持存活",
  { timeout: 360_000 },
  async () => {
    requireRealDshCli();
    const dir = await mkdtemp(join(tmpdir(), "dsh-resume-e2e-img-"));
    const dshHome = join(dir, ".dsh");
    assert.notEqual(dshHome, join(homedir(), ".dsh"), "isolation invariant: never the real ~/.dsh");
    const patchDir = join(dir, "patches");
    const workDir = join(dir, "workspace");
    await mkdir(dshHome, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const observed: ObservedRequest[] = [];
    const { server: mock, port: mockPort } = await startMockOpenAi(observed);
    const gens: Generation[] = [];
    try {
      const launchEnv = makeLaunchEnv(dshHome);
      const store = await makeResumeStore(dir, mockPort);
      const gen = await startGeneration({ store, dshHome, patchDir, launchEnv });
      gens.push(gen);
      const sessionId = "sess-img-layer2";

      // Launch with the TEXT-ONLY model on the real chain.
      await gen.conn.send(openInput({ requestId: "open-img", sessionId, cwd: workDir, model: TEXT_MODEL_ID }));
      const opened = (await waitForEvent(
        gen.events,
        (e) => e.type === "session.opened" && e.sessionId === sessionId,
      )) as Extract<ProviderEvent, { type: "session.opened" }>;
      assert.ok(opened.capabilities.includes("session.persistence"));
      await waitForEvent(gen.events, (e) => e.type === "session.ready" && e.sessionId === sessionId);

      // Switch to the image-capable model of the SAME enabled supplier (real DSH config switch).
      await gen.conn.send({
        type: "session.configure",
        requestId: "cfg-img",
        sessionId,
        changes: { model: IMAGE_MODEL_ID },
      });
      await waitForEvent(gen.events, (e) => e.type === "request.completed" && e.requestId === "cfg-img");
      await waitForEvent(
        gen.events,
        (e) => e.type === "session.config" && e.sessionId === sessionId && e.config.model === IMAGE_MODEL_ID,
      );

      const requestsBefore = observed.length;
      // 1x1 transparent PNG.
      const pngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      await gen.conn.send({
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId: "img-layer2",
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "text", text: "看看这张图" },
              { type: "image", data: pngBase64, mimeType: "image/png" },
            ],
          },
        },
      });
      const result = (await waitForEvent(
        gen.events,
        (e) => e.type === "session.prompt_result" && e.clientMessageId === "img-layer2",
        30_000,
      )) as Extract<ProviderEvent, { type: "session.prompt_result" }>;
      assert.equal(result.result.type, "failed", "image prompt must fail fast at the wrapper boundary");
      if (result.result.type === "failed") {
        assert.equal(
          result.result.error.message,
          `当前模型 "${IMAGE_MODEL}" 支持图片输入，但本会话启动时 DSH ACP 进程未开启图片通道；请新建会话并直接选择该模型后再发送图片`,
        );
        assert.equal(
          result.result.error.message.includes("inline image prompts were not advertised"),
          false,
          "must never surface the DSH English rejection",
        );
      }
      assert.equal(observed.length, requestsBefore, "denied image prompt must never reach the upstream");

      // The session stays alive: a plain text prompt still completes through the real chain.
      await gen.conn.send(textPrompt(sessionId, "txt-after-img", "REPEAT_TOKEN"));
      const turn = (await waitForEvent(
        gen.events,
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === sessionId &&
          (e.state === "completed" || e.state === "failed"),
      )) as Extract<ProviderEvent, { type: "session.turn" }>;
      assert.equal(turn.state, "completed", `text follow-up failed: ${turn.error?.message}`);
      assert.equal(observed.length, requestsBefore + 1);
    } finally {
      for (const gen of gens) await stopGeneration(gen);
      mock.closeAllConnections?.();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);
