// 派单 143-A（audit-142-z1 §3.3）：DSH02 既有 DeepSeek 任务钉定 / DSH06 非推理模型不伪造档位。
// 先红后绿：本文件在基线 bdba71d 上落盘并跑出红基线，再实施修复。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseDshModelEntry, resolveSchedulingThinkingOption } from "../server/models.ts";
import { StateStore } from "../server/state-store.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { compatForPreset } from "../shared/suppliers.ts";
import { assistantTimeline, createEngineHarness, toolContext, type EngineHarness, type FakeAgentState } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const DS_OLD = "deepseek-v4.1-flash-1017";
const DS_NEW = "deepseek-v4.1-flash-1214";
const DS_LEVELS = ["low", "high", "max"] as const;
const QWEN_LEVELS = ["off", "low", "high", "xhigh"] as const;

function entry(supplier: string, modelName: string, levels: readonly string[] = DS_LEVELS) {
  return {
    id: JSON.stringify([supplier, modelName]),
    label: modelName,
    metadata: { group: supplier },
    thinkingOptions: levels.map((id) => ({ id })),
  };
}
const modelId = (supplier: string, modelName: string) => JSON.stringify([supplier, modelName]);

function hookAgent(state: Pick<FakeAgentState, "id" | "metadata">) {
  return {
    id: state.id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: `dsh-managed/${DS_OLD}`,
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: state.metadata as never,
  };
}

/** Dispatches a job, completes it through the turn hook, and idles the child for follow-up reuse. */
async function dispatchAndComplete(harness: EngineHarness, input: { title: string; prompt: string; thinkingOptionId?: "low" | "high" | "max" }) {
  const dispatched = await harness.engine.dispatchJob(input, toolContext(harness.paseo), harness.settings);
  assert.equal(dispatched.status, "dispatched");
  if (dispatched.status !== "dispatched") throw new Error("unreachable");
  const jobId = dispatched.jobId;
  const job = harness.store.getJob(jobId)!;
  const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
  const child = harness.paseo.agents.get(childId)!;
  child.timeline = assistantTimeline(job.phase.kind === "running" ? job.phase.activeAttempt.promptMessageId : "", "done");
  await harness.engine.handleTurnAfter(
    { agent: hookAgent(child), turnId: "turn-1", outcome: { kind: "completed" } },
    { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
    harness.settings,
  );
  assert.equal(harness.store.getJob(jobId)?.phase.kind, "terminal");
  child.status = "idle";
  child.activeTurn = null;
  return { dispatched, jobId, childId };
}

test("DSH02: 既有 DeepSeek 任务返工只改推理等级——任务期间出现更新 DeepSeek 版本仍钉定原 job.targetModel", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", DS_OLD),
      entry("tp2", DS_OLD),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ],
  });
  try {
    const { dispatched, jobId, childId } = await dispatchAndComplete(harness, { title: "pin-old", prompt: "task", thinkingOptionId: "high" });
    assert.equal(dispatched.modelId, modelId("tp1", DS_OLD));
    assert.equal(harness.daemon.switched.length, 0);

    // 任务完成前目录新增更新 DeepSeek 版本：自动模式若不钉定会重新解析到 DS_NEW 并静默换型号。
    harness.paseo.models = [
      entry("tp1", DS_OLD),
      entry("tp2", DS_OLD),
      entry("tp1", DS_NEW),
      entry("tp2", DS_NEW),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ];

    const reworked = await harness.engine.followupJob(
      { jobId, prompt: "只提高推理等级", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(reworked.status, "dispatched");
    if (reworked.status !== "dispatched") return;
    assert.equal(reworked.modelId, modelId("tp1", DS_OLD), "返工必须留在原 job.targetModel，不得漂移到更新版本");
    assert.equal(reworked.model, DS_OLD);
    assert.equal(reworked.modelName, DS_OLD);
    assert.equal(reworked.targetModel, DS_OLD);
    assert.equal(reworked.reusedChild, true);
    assert.equal(reworked.switchedSupplier, false);
    assert.equal(reworked.thinkingOptionId, "max");
    assert.equal((reworked as { thinkingEnabled?: boolean }).thinkingEnabled, true);
    assert.equal(harness.paseo.created.length, 1, "不得创建替换子代理");
    assert.equal(harness.daemon.switched.length, 1, "只做一次原地档位切换");
    assert.equal(harness.daemon.switched[0]?.agentId, childId);
    assert.equal(harness.daemon.switched[0]?.modelId, modelId("tp1", DS_OLD));
    assert.equal(harness.daemon.switched[0]?.thinkingOptionId, "max");
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, DS_OLD);
    assert.equal(after.requestedThinkingOptionId, "max");
    assert.equal(after.followupCount, 1);
    assert.equal(after.phase.kind === "running" ? after.phase.runtime.modelId : "", modelId("tp1", DS_OLD));
    assert.equal(after.phase.kind === "running" ? after.phase.runtime.thinkingOptionId : "", "max");
  } finally {
    await harness.cleanup();
  }
});

test("DSH02: 既有 DeepSeek 任务原型号下架时返工明确失败并说明，绝不换到更新型号或旧 qwen", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", DS_OLD),
      entry("tp2", DS_OLD),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ],
  });
  try {
    const { jobId } = await dispatchAndComplete(harness, { title: "removed-before-rework", prompt: "task", thinkingOptionId: "high" });
    // 原型号整体下架，目录仍有更新的 DeepSeek 与旧 qwen。
    harness.paseo.models = [
      entry("tp1", DS_NEW),
      entry("tp2", DS_NEW),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ];

    const result = await harness.engine.followupJob(
      { jobId, prompt: "返工", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    const failure = result as { status: string; targetModel?: string; message?: string; jobId?: string };
    assert.equal(result.status, "pinned_model_unavailable", "必须与成功派发区分，明确返回原型号不可用");
    assert.equal(failure.targetModel, DS_OLD);
    assert.equal(failure.jobId, jobId);
    assert.match(String(failure.message), new RegExp(DS_OLD.replaceAll(".", "\\.")), "说明必须点名原任务钉定的型号");
    assert.match(String(failure.message), /不可用|不在|下架/);
    assert.match(String(failure.message), /不会|不静默|不更换|不换型号/);

    assert.equal(harness.daemon.switched.length, 0, "不得原地切到另一型号");
    assert.equal(harness.paseo.created.length, 1, "不得新造替换子代理");
    assert.equal(harness.paseo.archives.length, 0);
    const after = harness.store.getJob(jobId)!;
    assert.equal(after.targetModel, DS_OLD, "失败不得改写任务钉定型号");
    assert.equal(after.followupCount, 0, "失败不得污染返工计数");
    assert.equal(after.followupHistory.length, 0, "失败不得写入返工历史");
    assert.equal(after.prompt, "task");
    assert.equal(after.requestedThinkingOptionId, "high");
    assert.equal(after.phase.kind, "terminal");
    if (after.phase.kind === "terminal") assert.equal(after.phase.status, "completed");
  } finally {
    await harness.cleanup();
  }
});

test("DSH02: 既有 DeepSeek 任务额度失败切源时原型号下架——终态 failed 并说明，不切到新版本/其他厂商", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", DS_OLD),
      entry("tp2", DS_OLD),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ],
  });
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "removed-before-failover", prompt: "task", thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    if (dispatched.status !== "dispatched") return;
    assert.equal(dispatched.modelId, modelId("tp1", DS_OLD));
    const job = harness.store.getJob(dispatched.jobId)!;
    const childId = job.phase.kind === "running" ? job.phase.runtime.childAgentId : "";
    const child = harness.paseo.agents.get(childId)!;

    // 失败结算前刷新目录：原型号已下架，新版本接管目录第一名。
    harness.paseo.models = [
      entry("tp1", DS_NEW),
      entry("tp2", DS_NEW),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ];
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-quota", outcome: { kind: "failed", error: { message: "429 rate limit exceeded, retry in 10 seconds" } } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );

    const after = harness.store.getJob(dispatched.jobId)!;
    assert.equal(after.targetModel, DS_OLD, "切源失败不得把任务目标改写成 DS_NEW");
    assert.equal(harness.daemon.switched.length, 0, "不得静默原地换到另一型号");
    assert.equal(harness.paseo.created.length, 1, "不得创建替换子代理");
    assert.equal(after.phase.kind, "terminal", `原型号不可用必须明确终止而不是继续到另一型号：${after.phase.kind}`);
    if (after.phase.kind === "terminal") {
      assert.equal(after.phase.status, "failed");
      assert.equal(after.phase.runtime?.modelId, modelId("tp1", DS_OLD), "终态记录保留失败发生时的原型号运行时");
      assert.equal(after.phase.runtime?.supplier, "tp1");
    }
    const detail = `${after.lastError ?? ""} ${after.phase.kind === "terminal" ? after.phase.notificationError ?? "" : ""}`;
    assert.match(after.lastError ?? "", new RegExp(DS_OLD.replaceAll(".", "\\.")));
    assert.match(after.lastError ?? "", /不可用|不在|下架/);
    assert.match(after.lastError ?? "", /不会|不静默|不更换|不换型号/);
    assert.ok(!detail.includes("qwen"), "不得回落旧 qwen");
  } finally {
    await harness.cleanup();
  }
});

test("DSH02: 新任务规则不变——目录出现新 DeepSeek 后新建任务仍按唯一解析取最新版本", async () => {
  const harness = await createEngineHarness({
    models: [
      entry("tp1", DS_OLD),
      entry("tp2", DS_OLD),
      entry("tp1", DS_NEW),
      entry("tp1", "qwen4-max", QWEN_LEVELS),
    ],
  });
  try {
    const fresh = await harness.engine.dispatchJob({ title: "fresh", prompt: "p", thinkingOptionId: "high" }, toolContext(harness.paseo), harness.settings);
    assert.equal(fresh.status, "dispatched");
    if (fresh.status === "dispatched") {
      assert.equal(fresh.modelId, modelId("tp1", DS_NEW));
      assert.equal(fresh.targetModel, DS_NEW);
      assert.equal(harness.store.getJob(fresh.jobId)?.targetModel, DS_NEW);
    }
  } finally {
    await harness.cleanup();
  }
});

test("DSH06: 真实 SupplierStore 仅非推理 DeepSeek 时派发返回值/任务记录/快照均不伪造 high，原子切换不发送 thinking", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-143a-nonthinking-"));
  assert.ok(resolve(dir).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()), "测试临时目录必须位于系统临时目录下");
  const supplierStore = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await supplierStore.load();
  await supplierStore.upsertSupplier({
    supplier: {
      id: "tp1",
      displayName: "TP1",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://tp1.invalid/v1",
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: {},
      models: [
        {
          id: "deepseek-chat",
          name: "DeepSeek Chat",
          contextWindow: 128_000,
          maxTokens: 16_384,
          input: ["text"],
          reasoningEfforts: false,
        },
      ],
    },
    apiKey: "sk-143a-nonthinking-test",
  });
  const rawModels = supplierStore.buildRawProviderModels();
  assert.equal(rawModels.length, 1, "真实 store 只提供一个非推理 DeepSeek 模型");
  const harness = await createEngineHarness({ models: rawModels, supplierStore });
  let reloaded: StateStore | undefined;
  try {
    const dispatched = await harness.engine.dispatchJob(
      { title: "non-thinking-dispatch", prompt: "p", thinkingOptionId: "high" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(dispatched.status, "dispatched");
    if (dispatched.status !== "dispatched") return;
    const desc = dispatched as unknown as Record<string, unknown>;
    assert.equal(dispatched.model, "deepseek-chat");
    assert.equal(desc.thinkingOptionId, null, "返回值不得写名义 high");
    assert.equal(desc.thinkingEnabled, false, "返回值必须如实标明推理未启用");
    assert.equal(dispatched.thinkingOptionId, null);

    const spawnedConfig = (harness.paseo.created[0]?.config ?? {}) as Record<string, unknown>;
    assert.equal(Object.hasOwn(spawnedConfig, "thinkingOptionId"), false, "不支持推理的模型不得收到 high/任何 thinkingOptionId");

    const job = harness.store.getJob(dispatched.jobId)!;
    assert.equal(job.targetModel, "deepseek-chat");
    assert.equal(job.requestedThinkingOptionId, undefined, "任务记录不得保留名义 high 请求档");
    assert.equal(job.phase.kind, "running");
    if (job.phase.kind !== "running") return;
    const runtime = job.phase.runtime as unknown as Record<string, unknown>;
    assert.equal(Object.hasOwn(runtime, "thinkingOptionId"), false, "运行时记录不得写 high");
    assert.equal(runtime.thinkingEnabled, false, "运行时记录必须标明未启用推理");
    const childId = job.phase.runtime.childAgentId;

    const snapshot = await harness.engine.buildSnapshot(harness.api, harness.settings, { refreshModels: false });
    assert.equal(snapshot.effectiveThinkingOptionId as unknown, null, "快照不得声称有效档位 high");
    assert.equal((snapshot as unknown as Record<string, unknown>).thinkingEnabled, false);

    // 落盘后重新加载仍保留“未启用”事实，而非恢复名义 high。
    await harness.store.save();
    reloaded = new StateStore(harness.store.filePath);
    await reloaded.load();
    const persisted = reloaded.getJob(dispatched.jobId)!;
    assert.equal(reloaded.getJob(dispatched.jobId)?.targetModel, "deepseek-chat");
    assert.equal(persisted.requestedThinkingOptionId, undefined);
    assert.equal(persisted.phase.kind, "running");
    if (persisted.phase.kind === "running") {
      const persistedRuntime = persisted.phase.runtime as unknown as Record<string, unknown>;
      assert.equal(Object.hasOwn(persistedRuntime, "thinkingOptionId"), false);
      assert.equal(persistedRuntime.thinkingEnabled, false);
    }

    // 完成回合后显式返工 max：复用同一非推理型号，不伪造档位；原子切换不携带 thinking。
    const child = harness.paseo.agents.get(childId)!;
    child.timeline = assistantTimeline(job.phase.activeAttempt.promptMessageId, "done");
    await harness.engine.handleTurnAfter(
      { agent: hookAgent(child), turnId: "turn-nonthinking", outcome: { kind: "completed" } },
      { paseo: harness.api, signal: new AbortController().signal, ...TEST_HOOK_CALLER },
      harness.settings,
    );
    assert.equal(harness.store.getJob(dispatched.jobId)?.phase.kind, "terminal");
    child.status = "idle";
    child.activeTurn = null;

    const reworked = await harness.engine.followupJob(
      { jobId: dispatched.jobId, prompt: "再试一次", thinkingOptionId: "max" },
      toolContext(harness.paseo),
      harness.settings,
    );
    assert.equal(reworked.status, "dispatched");
    if (reworked.status !== "dispatched") return;
    const reworkedDesc = reworked as unknown as Record<string, unknown>;
    assert.equal(reworked.reusedChild, true);
    assert.equal(reworked.model, "deepseek-chat");
    assert.equal(reworkedDesc.thinkingOptionId, null);
    assert.equal(reworkedDesc.thinkingEnabled, false);
    assert.equal(harness.daemon.switched.length, 1);
    assert.equal((harness.daemon.switched[0] as unknown as { thinkingOptionId: unknown }).thinkingOptionId, null, "不支持推理时原地切换不得发送 high/max");
    const after = harness.store.getJob(dispatched.jobId)!;
    assert.equal(after.targetModel, "deepseek-chat");
    assert.equal(after.requestedThinkingOptionId, undefined);
    assert.equal(after.followupCount, 1);
    assert.equal(after.phase.kind, "running");
    if (after.phase.kind === "running") {
      const rt = after.phase.runtime as unknown as Record<string, unknown>;
      assert.equal(Object.hasOwn(rt, "thinkingOptionId"), false);
      assert.equal(rt.thinkingEnabled, false);
    }
    assert.equal(harness.paseo.created.length, 1, "非推理返工复用原子会话不再造子代理");
  } finally {
    if (reloaded) await reloaded.dispose();
    await harness.cleanup();
    await supplierStore.dispose();
    const realDir = resolve(dir);
    assert.ok(realDir.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()));
    await rm(realDir, { recursive: true, force: true });
  }
});

test("DSH06: 推理能力未知/已声明的模型保持旧行为——推理模型映射 high/max，未知空档位不误判为不支持", async () => {
  // 纯函数边界：真实 store 的非推理模型带显式能力标记；未标记的未知能力模型保持 R51 旧语义。
  const harness = await createEngineHarness({
    models: [
      entry("tp1", DS_OLD),
      entry("tp2", "deepseek-chat", [] as string[]),
    ],
  });
  try {
    // 未知能力空档位（旧目录形状）仍按旧语义保留请求档，避免把元数据缺失误判为明确不支持。
    const fallback = await harness.engine.dispatchJob({ title: "unknown", prompt: "p", thinkingOptionId: "max" }, toolContext(harness.paseo), harness.settings);
    assert.equal(fallback.status, "dispatched");
    if (fallback.status === "dispatched") {
      // DS_OLD 更新，优先；确认常规推理模型仍映射 high/max 不变。
      assert.equal(fallback.model, DS_OLD);
      assert.equal(fallback.thinkingOptionId, "max");
    }
    const unknown = parseDshModelEntry({ id: JSON.stringify(["tp2", "legacy-empty"]), label: "legacy-empty" });
    assert.equal(resolveSchedulingThinkingOption("max", unknown), "max", "未知能力不得被误判为明确不支持");
    assert.equal(resolveSchedulingThinkingOption("high", unknown), "high");
    const declared = parseDshModelEntry(entry("tp1", "declared"));
    assert.equal(resolveSchedulingThinkingOption("auto", declared), "high");
    assert.equal(resolveSchedulingThinkingOption("medium", declared), "high");
    assert.equal(resolveSchedulingThinkingOption("xhigh", declared), "max");
  } finally {
    await harness.cleanup();
  }
});
