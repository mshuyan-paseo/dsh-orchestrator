// 240-DO-r116-r2（先红后绿）：复审 r2 必修 R2-F01（session.notice）/R2-F02（嵌套 failed tool_call.error）、
// 修复引入 R2-REG-01（succeeded 交付摘要原样透传）与两项 O-01 纵深建议。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types.ts";
import type { ProviderConnectRequest, ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { DshOrchestrator } from "../server/engine.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { ModelCatalogCache } from "../server/models.ts";
import { SettingsGate } from "../server/settings-gate.ts";
import { StateStore, type JobPhase, type ManagedJob } from "../server/state-store.ts";
import { createEngineHarness, toolContext, type EngineHarness, type FakeAgentState, type FakePaseo } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const SK_KEY = "sk-live-AUDITR2PROBE1234567890";
const BEARER_TOKEN = "eyJhbGciOiJIUzI1NiJ9.r2auditBearerPayload0123456789";
const URL_PASSWORD = "r2UrlPassw0rd";
const EMAIL = "owner.r2audit@example.invalid";
const HOME_MARKER = "AuditR2Private";
const WIN_PATH = `C:\\Users\\${HOME_MARKER}\\secret-folder\\notes.txt`;
const RAW_CREDENTIALS = [
  `upstream echoed ${SK_KEY}`,
  `Authorization: Bearer ${BEARER_TOKEN}`,
  `via https://alice:${URL_PASSWORD}@proxy.invalid:8080/v1`,
  `contact ${EMAIL}`,
  `file ${WIN_PATH}`,
].join(" ");
const LEAK_TOKENS = [SK_KEY, BEARER_TOKEN, URL_PASSWORD, EMAIL, HOME_MARKER];

function assertNoLeak(text: string, label: string): void {
  for (const token of LEAK_TOKENS) {
    assert.equal(text.includes(token), false, `${label} leaked ${token}: ${text.slice(0, 800)}`);
  }
}

function hookAgent(state: Pick<FakeAgentState, "id" | "metadata">) {
  return {
    id: state.id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: "dsh-managed/deepseek",
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: state.metadata as never,
  };
}

/** Only parent-1 notification sends reject; everything else stays live. */
function parentSendFailingApi(paseo: FakePaseo): PaseoApi {
  const base = paseo.asApi() as unknown as { agents: { ref: (id: string) => Record<string, unknown> } };
  const baseRef = base.agents.ref.bind(base.agents);
  return {
    ...(base as unknown as Record<string, unknown>),
    agents: {
      ...(base.agents as unknown as Record<string, unknown>),
      ref: (agentId: string) => {
        const handle = baseRef(agentId);
        if (agentId !== "parent-1") return handle;
        return {
          ...handle,
          send: async () => {
            throw new Error("stale handle closed by host");
          },
        };
      },
    },
  } as unknown as PaseoApi;
}

async function createManagedHarness(): Promise<{
  dir: string;
  received: ProviderEvent[];
  emitInner: (event: ProviderEvent) => void;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r116-r2-managed-"));
  const proxy = new LocalUpstreamProxy();
  const dshHome = join(dir, ".dsh");
  const acpDir = join(dshHome, "profiles", "acp");
  const patchDir = join(dir, "patches");
  await mkdir(acpDir, { recursive: true });
  await writeFile(
    join(acpDir, "cordis.patch.yml"),
    `- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n      supplier-b:\n        baseURL: https://up2.invalid/v1\n`,
    "utf8",
  );
  const innerListeners = new Set<(e: ProviderEvent) => void>();
  const emitInner = (event: ProviderEvent) => {
    for (const listener of [...innerListeners]) listener(event);
  };
  const provider = createManagedDshProvider({
    proxy,
    dshHome,
    patchDir,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DeepSeek Harness (Managed)",
      connect: async (_req: ProviderConnectRequest): Promise<ProviderConnection> => ({
        version: 1,
        capabilities: ["prompt.message", "session.configure", "permission"],
        send: async (_input: ProviderInput) => undefined,
        onEvent: (listener) => {
          innerListeners.add(listener);
          return () => innerListeners.delete(listener);
        },
        close: async () => undefined,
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
    requestId: "req-open",
    sessionId: "sess-r2",
    history: "skip",
    config: {
      cwd: dir,
      env: {},
      mcpServers: {},
      model: '["supplier-a","deepseek-v4.1-flash-1017"]',
      settings: {},
      providerOptions: {},
      persist: true,
    },
  });
  emitInner({
    type: "session.opened",
    requestId: "req-open",
    sessionId: "sess-r2",
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd: dir,
  });
  emitInner({ type: "session.ready", requestId: "req-open", sessionId: "sess-r2" });
  return {
    dir,
    received,
    emitInner,
    cleanup: async () => {
      try {
        emitInner({ type: "session.closed", sessionId: "sess-r2" });
      } catch {
        // best effort
      }
      await conn.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("240-DO-r116-r2 R2-F01: managed provider redacts session.notice error/warning title, description, message and extra fields without mutating the inner notice", async () => {
  const harness = await createManagedHarness();
  try {
    const before = harness.received.length;
    const errorNotice = {
      id: "acp:steer-error:1",
      severity: "error" as const,
      title: `Follow-up prompt failed ${SK_KEY}`,
      description: `EmitSteerFailure ${RAW_CREDENTIALS}`,
      dismissed: false,
      message: `nested extra notice message Bearer ${BEARER_TOKEN}`,
      details: { hint: `url https://alice:${URL_PASSWORD}@proxy.invalid/v1`, attempts: 2, retry: true },
    };
    harness.emitInner({ type: "session.notice", sessionId: "sess-r2", notice: errorNotice } as unknown as ProviderEvent);
    const warningNotice = {
      id: "acp:notice:warn",
      severity: "warning" as const,
      title: "Upstream warning",
      description: `warning echoed ${SK_KEY} for ${EMAIL}`,
    };
    harness.emitInner({ type: "session.notice", sessionId: "sess-r2", notice: warningNotice });
    const infoNotice = {
      id: "acp:notice:info",
      severity: "info" as const,
      title: "Session ready",
      description: "normal informational notice",
    };
    harness.emitInner({ type: "session.notice", sessionId: "sess-r2", notice: infoNotice });

    const notices = harness.received
      .slice(before)
      .filter((event): event is Extract<ProviderEvent, { type: "session.notice" }> => event.type === "session.notice");
    assert.equal(notices.length, 3, "all session.notice events must still be forwarded to the host");
    const errorOut = notices[0]!.notice as unknown as Record<string, unknown>;
    assert.equal(errorOut.id, "acp:steer-error:1", "structural notice id must be preserved");
    assert.equal(errorOut.severity, "error");
    assert.equal(errorOut.dismissed, false);
    const errorText = JSON.stringify(notices[0]);
    assertNoLeak(errorText, "session.notice error");
    assert.ok(errorText.includes("[REDACTED]"), `error notice must carry placeholders: ${errorText}`);
    assert.ok(String(errorOut.title).includes("Follow-up prompt failed"), "non-sensitive title context is preserved");
    assert.ok(errorText.includes("nested extra notice message"), "extra error text field is kept but redacted");
    const details = errorOut.details as Record<string, unknown>;
    assert.equal(details.attempts, 2, "non-string notice metadata preserved");
    assert.equal(details.retry, true, "non-string notice metadata preserved");
    assert.ok(String(details.hint).includes("[REDACTED]"), "nested notice hint redacted");

    const warningOut = notices[1]!.notice;
    assertNoLeak(JSON.stringify(notices[1]), "session.notice warning");
    assert.ok((warningOut.description ?? "").includes("[REDACTED]"));
    assert.equal(warningOut.title, "Upstream warning");
    assert.deepEqual(notices[2]!.notice, infoNotice, "clean informational notice is forwarded unchanged");

    // The inner SDK event object must not be mutated in place.
    assert.ok(errorNotice.description.includes(SK_KEY), "inner error notice description stays untouched");
    assert.ok(errorNotice.title.includes(SK_KEY), "inner error notice title stays untouched");
    assert.ok(warningNotice.description.includes(SK_KEY), "inner warning notice description stays untouched");
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r2 R2-F02: failed tool_call.error recursively redacts every nested string while preserving non-string JSON values and normal user content", async () => {
  const harness = await createManagedHarness();
  try {
    const before = harness.received.length;
    const mcpError = {
      content: [
        { type: "text", text: `MCP tool failed: ${RAW_CREDENTIALS}` },
        { type: "image", mimeType: "image/png", data: "YWJjZA==" },
        { type: "resource", nested: [1, `Authorization: Bearer ${BEARER_TOKEN}`, { note: `email ${EMAIL}` }] },
      ],
      stderr: `Authorization: Bearer ${BEARER_TOKEN}`,
      stack: `Error: stack echo ${SK_KEY}\n at tool`,
      details: {
        attempts: 3,
        ok: false,
        nothing: null,
        retries: [1, 2, { deep: { deeper: [`https://alice:${URL_PASSWORD}@proxy.invalid/v1`, WIN_PATH] } }],
      },
      isError: true,
      code: 42,
    };
    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "tool-mcp", type: "tool_call", callId: "call-mcp", name: "mcp__demo__run", status: "failed", error: mcpError, detail: { type: "unknown", input: {}, output: { stderr: `raw output ${SK_KEY}`, exitCode: 2 } } },
    } as unknown as ProviderEvent);

    const withTopLevel = {
      message: `top level failed ${SK_KEY}`,
      diagnostic: `top diagnostic Bearer ${BEARER_TOKEN}`,
      output: { stdout: "ok", stderr: `stderr ${EMAIL}`, exitCode: 7 },
      errors: [`first ${SK_KEY}`, 5, false, null, { nestedArray: [`https://alice:${URL_PASSWORD}@proxy.invalid/v1`] }],
      code: "E_TOOL",
    };
    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "tool-top", type: "tool_call", callId: "call-top", name: "shell", status: "failed", error: withTopLevel, detail: { type: "shell", command: "run", output: `shell failed ${SK_KEY} Bearer ${BEARER_TOKEN}`, exitCode: 1 } },
    } as unknown as ProviderEvent);

    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "tool-string", type: "tool_call", callId: "call-string", name: "fetch", status: "failed", error: `string tool failure ${RAW_CREDENTIALS}` },
    } as unknown as ProviderEvent);

    const normalAssistant = `交付物：C:\\Users\\Public\\report.txt；副本 /srv/app/report.txt；联系人 alice@example.com；结果 OK`;
    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "assistant-ok", type: "assistant_message", text: normalAssistant },
    } as unknown as ProviderEvent);

    const items = harness.received
      .slice(before)
      .filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> => event.type === "timeline.item");
    assert.equal(items.length, 4);
    const outMcp = items[0]!.item as Extract<typeof items[number]["item"], { type: "tool_call" }>;
    assert.equal(outMcp.status, "failed");
    assertNoLeak(JSON.stringify(items[0]), "nested failed tool_call.error");
    const mcpOutError = outMcp.error as recordLike;
    assert.equal(mcpOutError.isError, true, "boolean leaf preserved");
    assert.equal(mcpOutError.code, 42, "number leaf preserved");
    const contentOut = mcpOutError.content as Array<Record<string, unknown>>;
    assert.equal(contentOut[1]!.data, "YWJjZA==", "normal base64 image data preserved");
    assert.equal(contentOut[1]!.mimeType, "image/png", "non-string fields preserved");
    const detailsOut = mcpOutError.details as Record<string, unknown>;
    assert.equal(detailsOut.attempts, 3);
    assert.equal(detailsOut.ok, false);
    assert.equal(detailsOut.nothing, null);
    assert.ok(JSON.stringify(mcpOutError.stderr).includes("[REDACTED]"));
    assert.ok(JSON.stringify(mcpOutError.stack).includes("[REDACTED]"));
    assert.ok(JSON.stringify(detailsOut.retries).includes("[REDACTED]"));
    const detailOut = outMcp.detail as { output?: { stderr?: string; exitCode?: number } };
    assert.equal(detailOut.output?.exitCode, 2, "failed tool detail non-string fields preserved");
    assert.ok(String(detailOut.output?.stderr).includes("[REDACTED]"), "failed tool unknown output redacted");

    const outTop = items[1]!.item as Extract<typeof items[number]["item"], { type: "tool_call" }>;
    assertNoLeak(JSON.stringify(items[1]), "failed tool_call with top-level error");
    const topErr = outTop.error as recordLike;
    assert.ok(String(topErr.message).includes("[REDACTED]"));
    assert.ok(String(topErr.diagnostic).includes("[REDACTED]"));
    const topOutput = topErr.output as Record<string, unknown>;
    assert.equal(topOutput.stdout, "ok");
    assert.equal(topOutput.exitCode, 7);
    assert.ok(String(topOutput.stderr).includes("[邮箱已隐藏]"), "nested email is masked with the shared email placeholder");
    assert.ok(!String(topOutput.stderr).includes(EMAIL));
    const shellDetail = outTop.detail as { output?: string; exitCode?: number };
    assert.equal(shellDetail.exitCode, 1);
    assert.ok(String(shellDetail.output).includes("[REDACTED]"), "failed shell output detail redacted");

    const outString = items[2]!.item as Extract<typeof items[number]["item"], { type: "tool_call" }>;
    assertNoLeak(JSON.stringify(items[2]), "failed tool_call string error");
    assert.ok(typeof outString.error === "string" && outString.error.includes("[REDACTED]"));

    const normalOut = items[3]!.item as Extract<typeof items[number]["item"], { type: "assistant_message" }>;
    assert.equal(normalOut.text, normalAssistant, "normal assistant delivery text is never altered by timeline error sanitization");

    // The inner error object must remain untouched (wrapper only emits a sanitized copy).
    assert.ok(mcpError.stderr.includes(BEARER_TOKEN));
    assert.ok(withTopLevel.message.includes(SK_KEY));
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r2 R2-F02: managed provider redacts timeline error, error notification, [System Error] and failed tool call string variants while normal content stays intact", async () => {
  const harness = await createManagedHarness();
  try {
    const before = harness.received.length;
    const normalText = "交付物：C:\\Users\\Public\\report.txt；联系人 alice@example.com；结果 OK";
    harness.emitInner({ type: "timeline.item", sessionId: "sess-r2", item: { id: "err-1", type: "error", message: `timeline error ${RAW_CREDENTIALS}` } });
    harness.emitInner({ type: "timeline.item", sessionId: "sess-r2", item: { id: "notif-1", type: "notification", level: "error", message: `notification error ${RAW_CREDENTIALS}` } });
    harness.emitInner({ type: "timeline.item", sessionId: "sess-r2", item: { id: "sys-1", type: "assistant_message", text: `[System Error] runtime echo ${RAW_CREDENTIALS}` } });
    harness.emitInner({ type: "timeline.item", sessionId: "sess-r2", item: { id: "assistant-normal", type: "assistant_message", text: normalText } });
    harness.emitInner({ type: "timeline.item", sessionId: "sess-r2", item: { id: "user-normal", type: "user_message", text: normalText } });
    harness.emitInner({ type: "timeline.item", sessionId: "sess-r2", item: { id: "notif-info", type: "notification", level: "info", message: normalText } });

    const items = harness.received
      .slice(before)
      .filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> => event.type === "timeline.item");
    assert.equal(items.length, 6);
    for (const index of [0, 1, 2]) {
      assertNoLeak(JSON.stringify(items[index]), `managed timeline error item #${index}`);
      assert.ok(JSON.stringify(items[index]).includes("[REDACTED]"), `managed timeline error item #${index} must use placeholders`);
    }
    assert.equal((items[3]!.item as { text: string }).text, normalText, "normal assistant timeline content stays verbatim");
    assert.equal((items[4]!.item as { text: string }).text, normalText, "normal user timeline content stays verbatim");
    assert.equal((items[5]!.item as { message: string }).message, normalText, "normal info notification content stays verbatim");
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r2 R2-F02: cyclic, over-depth and oversized failed tool error payloads fail closed without stack overflow or raw credential leaks", async () => {
  const harness = await createManagedHarness();
  try {
    const before = harness.received.length;
    const cyclicError: Record<string, unknown> = { stderr: `Authorization: Bearer ${BEARER_TOKEN}` };
    cyclicError.self = cyclicError;
    cyclicError.list = [cyclicError, `key ${SK_KEY}`];
    let deepError: Record<string, unknown> = { leaf: `deep echo ${SK_KEY} Bearer ${BEARER_TOKEN}` };
    for (let index = 0; index < 48; index += 1) deepError = { next: deepError };
    const hugeText = `${"A".repeat(300 * 1024)} tail ${RAW_CREDENTIALS}`;
    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "tool-cyclic", type: "tool_call", callId: "call-cyclic", name: "cyclic", status: "failed", error: cyclicError },
    } as unknown as ProviderEvent);
    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "tool-deep", type: "tool_call", callId: "call-deep", name: "deep", status: "failed", error: deepError },
    } as unknown as ProviderEvent);
    harness.emitInner({
      type: "timeline.item",
      sessionId: "sess-r2",
      item: { id: "tool-huge", type: "tool_call", callId: "call-huge", name: "huge", status: "failed", error: { message: "huge output", stdout: hugeText } },
    } as unknown as ProviderEvent);

    const items = harness.received
      .slice(before)
      .filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> => event.type === "timeline.item");
    assert.equal(items.length, 3);
    for (const [index, label] of ["cyclic", "over-depth", "oversized"].entries()) {
      let serialized = "";
      assert.doesNotThrow(() => { serialized = JSON.stringify(items[index]); }, `${label} error payload must be emitted as an acyclic JSON value`);
      assertNoLeak(serialized, `failed tool_call ${label} error`);
      assert.ok(serialized.includes("[REDACTED]") || serialized.includes("[Circular]"), `${label} payload must use fail-closed placeholders: ${serialized.slice(0, 300)}`);
    }
    const cyclicOut = (items[0]!.item as { error: Record<string, unknown> }).error;
    assert.equal(cyclicOut.self, "[Circular]", "back-reference is replaced by a safe placeholder");
    assert.ok(String(cyclicOut.stderr).includes("[REDACTED]"));
    assert.equal(Array.isArray(cyclicOut.list), true);
    assert.equal((cyclicOut.list as unknown[])[0], "[Circular]");
    assert.ok(String((cyclicOut.list as unknown[])[1]).includes("[REDACTED]"));
  } finally {
    await harness.cleanup();
  }
});

test("240-DO-r116-r2 R2-REG-01: completed delivery summary keeps business paths, email and example URL verbatim in parent notification, state.json, reload and restart delivery", async () => {
  const harness = await createEngineHarness({ notifyRetryDelaysMs: [60_000] });
  let reloaded: StateStore | undefined;
  let engine2: DshOrchestrator | undefined;
  try {
    const dispatched = await harness.engine.dispatchJob({ title: "r2-success-delivery", prompt: "task" }, toolContext(harness.paseo), harness.settings);
    assert.equal(dispatched.status, "dispatched", JSON.stringify(dispatched));
    if (dispatched.status !== "dispatched") return;
    const jobId = dispatched.jobId;
    const job = harness.store.getJob(jobId)!;
    const phase = job.phase as Extract<JobPhase, { kind: "running" }>;
    const child = harness.paseo.agents.get(phase.runtime.childAgentId)!;
    const successText = [
      "交付物：C:\\Users\\Public\\report.txt",
      "副本：/srv/app/report.txt",
      "联系人：alice@example.com",
      "示例：https://alice:samplepass@example.com/docs",
      "结果 OK",
    ].join("\n");
    child.timeline = [
      { turnId: "r2-success-turn", seqEnd: 1, item: { type: "user_message", messageId: phase.activeAttempt.promptMessageId } },
      { turnId: "r2-success-turn", seqEnd: 2, item: { type: "assistant_message", text: successText } },
    ];
    child.status = "idle";
    child.activeTurn = null;

    // Parent delivery is temporarily failing so the pending success notification is observable
    // in memory and on disk after the terminal save.
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "r2-success-turn", outcome: { kind: "completed" } as never },
      { paseo: parentSendFailingApi(harness.paseo), signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    const final = harness.store.getJob(jobId)!;
    assert.equal(final.phase.kind, "terminal");
    if (final.phase.kind !== "terminal") return;
    assert.equal(final.phase.status, "completed");
    assert.ok(final.phase.notification, "completed terminal retains pending notification after failed delivery attempt");
    assert.ok(final.phase.notification!.text.includes(successText), `in-memory completed notification must preserve summary verbatim: ${final.phase.notification!.text}`);
    assert.ok(final.phase.notification!.text.includes("C:\\Users\\Public\\report.txt"));
    assert.ok(final.phase.notification!.text.includes("alice@example.com"));
    assert.ok(final.phase.notification!.text.includes("https://alice:samplepass@example.com/docs"));

    await harness.store.flush();
    const rawState = await readFile(harness.store.filePath, "utf8");
    const persisted = JSON.parse(rawState).jobs[jobId] as ManagedJob;
    assert.equal(persisted.phase.kind, "terminal");
    if (persisted.phase.kind !== "terminal") return;
    assert.equal(persisted.phase.notification?.text.includes(successText), true, "state.json completed pending notification must keep business summary verbatim");
    assert.ok(rawState.includes("C:\\\\Users\\\\Public\\\\report.txt"), "state.json keeps the Windows delivery path (JSON escaped)");

    reloaded = new StateStore(harness.store.filePath);
    await reloaded.load();
    const loaded = reloaded.getJob(jobId)!;
    assert.equal(loaded.phase.kind, "terminal");
    if (loaded.phase.kind !== "terminal") return;
    assert.equal(loaded.phase.status, "completed");
    assert.equal(loaded.phase.notification?.text.includes(successText), true, `reload must not rewrite pending success summary: ${loaded.phase.notification?.text}`);
    assert.ok(loaded.phase.notification?.text.includes("alice@example.com"));
    assert.ok(loaded.phase.notification?.text.includes("C:\\Users\\Public\\report.txt"));
    const rawAfterLoad = await readFile(harness.store.filePath, "utf8");
    assert.ok(rawAfterLoad.includes("C:\\\\Users\\\\Public\\\\report.txt"), "load must not rewrite the success summary on disk into placeholders");

    // Restart delivery: reconcile flushes the pending notification through the normal parent send path.
    engine2 = new DshOrchestrator({
      store: reloaded,
      catalog: new ModelCatalogCache(0),
      daemon: harness.daemon as never,
      now: () => Date.now(),
      notifyRetryDelaysMs: [60_000],
      rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
    });
    await engine2.reconcile(harness.api, harness.settings, { force: true });
    const delivered = harness.paseo.sends.filter((send) => send.agentId === "parent-1");
    assert.equal(delivered.length, 1, "restart reconcile delivers the pending completed notification once");
    assert.ok(delivered[0]!.text.includes(successText), `delivered success summary must stay verbatim: ${delivered[0]!.text}`);
    assert.ok(delivered[0]!.text.includes("C:\\Users\\Public\\report.txt"));
    assert.ok(delivered[0]!.text.includes("alice@example.com"));
    assert.ok(delivered[0]!.text.includes("https://alice:samplepass@example.com/docs"));
  } finally {
    if (engine2) await engine2.dispose();
    reloaded?.dispose();
    await harness.cleanup();
  }
});

test("240-DO-r116-r2 O-01: managed-provider status catch diagnostic and SettingsGate invalid error use the shared display redaction funnel", async () => {
  const proxy = new LocalUpstreamProxy();
  try {
    const provider = createManagedDshProvider({
      proxy,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DeepSeek Harness (Managed)",
        connect: async (): Promise<ProviderConnection> => {
          throw new Error("not used by status");
        },
      }),
    });
    const bogusCommand = join(tmpdir(), `${HOME_MARKER}-status`, SK_KEY, "missing-dsh.exe");
    assert.equal(typeof provider.status, "function");
    const status = await provider.status!({ launch: { command: bogusCommand, args: [], env: {} } } as never);
    assert.equal(status.available, false);
    assert.ok(status.diagnostic && status.diagnostic.length > 0);
    assertNoLeak(status.diagnostic ?? "", "managed-provider status diagnostic");
    assert.ok(!(status.diagnostic ?? "").includes(HOME_MARKER), "status diagnostic hides private path");

    const rawInvalid = `settings invalid: ${RAW_CREDENTIALS}`;
    const handle = {
      read: async () => ({ status: "invalid", error: rawInvalid }),
      subscribe: () => () => undefined,
    };
    const gate = new SettingsGate({ handle: handle as never, isDisposed: () => false });
    await gate.refresh();
    assert.equal(gate.status, "invalid");
    assert.ok(gate.error, "invalid state error visible through gate");
    assertNoLeak(gate.error ?? "", "SettingsGate refresh invalid error");
    assert.ok((gate.error ?? "").includes("[REDACTED]"));

    let listener: ((state: { status: "invalid"; error: string | null }) => void) | undefined;
    const handle2 = {
      read: async () => ({ status: "invalid", error: rawInvalid }),
      subscribe: (cb: (state: { status: "invalid"; error: string | null }) => void) => {
        listener = cb;
        return () => undefined;
      },
    };
    const gate2 = new SettingsGate({ handle: handle2 as never, isDisposed: () => false });
    gate2.subscribe(() => undefined);
    assert.equal(typeof listener, "function");
    listener!({ status: "invalid", error: rawInvalid });
    assert.equal(gate2.status, "invalid");
    assertNoLeak(gate2.error ?? "", "SettingsGate subscribe invalid error");
    assert.ok((gate2.error ?? "").includes("[REDACTED]"));
  } finally {
    await proxy.close().catch(() => undefined);
  }
});

type recordLike = Record<string, unknown>;
void (null as unknown as EngineHarness);
