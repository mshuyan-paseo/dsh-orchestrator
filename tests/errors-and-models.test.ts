import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyStructuredUpstreamFailure,
  classifySupplierFailure,
  classifyTurnFailure,
  extractRetryAfterMsFromText,
  formatHttpFailureTag,
  inspectAttemptTimeline,
  isUncertainTransportError,
  parsePersistedHttpFailureTag,
  parseRetryAfterMs,
  summarizeTimeline,
} from "../server/errors.ts";
import {
  ModelCatalogCache,
  filterMatchingCandidates,
  parseDshModelEntry,
  resolveDefaultTargetModel,
  resolveHighestThinkingOption,
  resolveManualDefaultModel,
  resolveSchedulingModel,
  resolveSchedulingThinkingOption,
  resolveThinkingOptionForCandidate,
  summarizeAvailableModels,
} from "../server/models.ts";
import {
  buildDispatchToolDescription,
  buildFollowupToolDescription,
  buildOrchestratorPrompt,
  ORCHESTRATOR_TOOL_NAMES,
  selectOrchestratorTools,
  shouldInjectOrchestrator,
} from "../server/prompt.ts";
import { SettingsGate } from "../server/settings-gate.ts";
import {
  DEFAULT_SETTINGS,
  DEFAULT_TARGET_MODEL,
  DEFAULT_THINKING_OPTION,
  type OrchestratorSettingsValues,
} from "../shared/settings.ts";
import * as schedulingSettings from "../shared/settings.ts";
import { compareDeepSeekModelNames, isDeepSeekModelName } from "../shared/suppliers.ts";

test("structured failure classification covers auth, 5xx, ambiguous and hard quota", () => {
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 401, rawMessage: "invalid_api_key" }), "supplier_unavailable");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 503, rawMessage: "overloaded" }), "supplier_unavailable");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 403, rawMessage: "permission denied" }), "supplier_unavailable");
  assert.equal(
    classifyStructuredUpstreamFailure({ httpStatus: 429, rawCode: "resource_exhausted", rawMessage: "please retry in 10 seconds" }),
    "rate_limit_burst",
  );
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 429, rawMessage: "insufficient_quota" }), "quota_exhausted");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 402, rawMessage: "payment required" }), "quota_exhausted");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 400, rawMessage: "not a quota error" }), "none");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 400, rawMessage: "context_length_exceeded" }), "none");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 500, rawMessage: "temporary upstream incident" }), "supplier_unavailable");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 500, rawMessage: "quota service degraded" }), "none");
});

test("legacy text classification still distinguishes hard quota from short bursts", () => {
  assert.equal(classifySupplierFailure({ message: "AllocationQuota.FreeTierOnly" }), "quota_exhausted");
  assert.equal(classifySupplierFailure({ message: "rate limit exceeded, try again in 5 seconds" }), "rate_limit_burst");
  assert.equal(classifySupplierFailure({ message: "Throttling.RateQuota" }), "rate_limit_burst");
  assert.equal(classifySupplierFailure({ message: "model_not_found" }), "supplier_unavailable");
  assert.equal(classifySupplierFailure({ message: "maximum context length exceeded" }), "none");
  assert.equal(classifySupplierFailure({ code: "ETIMEDOUT", message: "fetch failed" }), "supplier_unavailable");
  assert.equal(isUncertainTransportError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);
  assert.equal(isUncertainTransportError(new Error("invalid request")), false);
});

test("DSH-01: transport/gateway 5xx failures classify as supplier_unavailable and round-trip [HTTP 502 upstream_proxy_error]", () => {
  assert.equal(
    classifyStructuredUpstreamFailure({
      httpStatus: 502,
      rawCode: "upstream_proxy_error",
      rawMessage: "connect ETIMEDOUT 203.0.113.10:443",
    }),
    "supplier_unavailable",
  );
  for (const status of [502, 503, 504]) {
    for (const prose of [
      "connect ETIMEDOUT 203.0.113.10:443",
      "TLS handshake timeout",
      "socket hang up",
      "connect ECONNREFUSED 127.0.0.1:443",
    ]) {
      assert.equal(
        classifyStructuredUpstreamFailure({ httpStatus: status, rawMessage: prose }),
        "supplier_unavailable",
        `HTTP ${status} with ${prose}`,
      );
    }
  }
  const tag = formatHttpFailureTag({
    httpStatus: 502,
    rawCode: "upstream_proxy_error",
    rawType: null,
    retryAfterMs: null,
    fromStream: false,
    failureKind: "supplier_unavailable",
  });
  assert.equal(tag, "[HTTP 502 upstream_proxy_error]");
  assert.equal(tag.includes("[HTTP 0"), false);
  const parsed = parsePersistedHttpFailureTag(`${tag} connect ETIMEDOUT 203.0.113.10:443`);
  assert.ok(parsed);
  assert.equal(parsed.httpStatus, 502);
  assert.equal(parsed.rawCode, "upstream_proxy_error");
  assert.equal(classifyStructuredUpstreamFailure(parsed), "supplier_unavailable");

  // Task-level errors stay "none", and ambiguous 5xx quota prose still avoids monthly quota lock.
  for (const code of ["context_length_exceeded", "content_filter", "DataInspectionFailed", "aborted", "canceled"]) {
    assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 400, rawCode: code, rawMessage: code }), "none");
  }
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 500, rawMessage: "quota service degraded" }), "none");
  assert.equal(classifyStructuredUpstreamFailure({ httpStatus: 503, rawMessage: "Service overloaded: quota check unreachable" }), "none");
});

test("Retry-After parsing and persisted HTTP tag round-trip", () => {
  assert.equal(parseRetryAfterMs("12"), 12_000);
  assert.equal(parseRetryAfterMs("0"), null);
  const future = new Date(1_700_000_060_000).toUTCString();
  assert.equal(parseRetryAfterMs(future, 1_700_000_000_000), 60_000);
  const tag = formatHttpFailureTag({
    httpStatus: 429,
    rawCode: "Throttling.RateQuota",
    rawType: null,
    retryAfterMs: 75_000,
    fromStream: true,
    failureKind: "rate_limit_burst",
  });
  assert.equal(tag, "[HTTP 429 Throttling.RateQuota retryAfter=75s stream]");
  const parsed = parsePersistedHttpFailureTag(`${tag} upstream burst`);
  assert.deepEqual(parsed, {
    httpStatus: 429,
    rawCode: "Throttling.RateQuota",
    retryAfterMs: 75_000,
    fromStream: true,
    rawMessage: "upstream burst",
  });
  assert.equal(extractRetryAfterMsFromText(`prefix ${tag}`), 75_000);
});

test("catalog cache preserves last-known-good data on an empty page and clears errors on recovery", async () => {
  let models: Array<{ id: string; label: string }> = [{ id: "m1", label: "m1" }];
  let error: string | null = null;
  const paseo = {
    providers: {
      listModels: async () => ({ models, error }),
      refresh: async () => undefined,
    },
  } as never;
  const cache = new ModelCatalogCache(0);

  assert.deepEqual((await cache.getModels(paseo)).models.map((model) => model.id), ["m1"]);
  models = [];
  const empty = await cache.getModels(paseo, { forceRefresh: true });
  assert.equal(empty.models.length, 1);
  assert.match(empty.error ?? "", /保留上次成功缓存/);

  models = [{ id: "m2", label: "m2" }];
  const recovered = await cache.getModels(paseo, { forceRefresh: true });
  assert.deepEqual(recovered.models.map((model) => model.id), ["m2"]);
  assert.equal(recovered.error, null);
  assert.equal(cache.peek().models[0]?.id, "m2");
});

test("per-caller abort and timeout never kill the shared in-flight catalog fetch", async () => {
  let release!: (value: { models: Array<{ id: string; label: string }>; error: null }) => void;
  const pending = new Promise<{ models: Array<{ id: string; label: string }>; error: null }>((resolve) => {
    release = resolve;
  });
  const paseo = {
    providers: {
      listModels: () => pending,
      refresh: async () => undefined,
    },
  } as never;
  const cache = new ModelCatalogCache(0);
  const controller = new AbortController();
  const abortedCaller = cache.getModels(paseo, { signal: controller.signal });
  const timeoutCaller = cache.getModels(paseo, { timeoutMs: 20 });
  const survivor = cache.getModels(paseo, { timeoutMs: 2_000 });

  controller.abort();
  await assert.rejects(abortedCaller, (error: unknown) => (error as Error).name === "AbortError");
  await assert.rejects(timeoutCaller, (error: unknown) => (error as Error).name === "TimeoutError");

  release({ models: [{ id: "m1", label: "m1" }], error: null });
  assert.deepEqual((await survivor).models.map((model) => model.id), ["m1"]);
});

test("candidate matching is trimmed, case-insensitive on fallback, and priority ordered", () => {
  const raw = [
    { id: "m-a", label: "DeepSeek-V4", metadata: { group: "slow" } },
    { id: "m-b", label: "deepseek-v4", metadata: { group: "fast" } },
    { id: "m-c", label: "deepseek-v4", metadata: { group: "mid" } },
  ];
  const exact = filterMatchingCandidates(raw, "DeepSeek-V4", "mid,fast");
  assert.deepEqual(exact.map((candidate) => candidate.supplier), ["slow"]);
  const prioritized = filterMatchingCandidates(raw, "deepseek-v4", "mid,fast");
  assert.deepEqual(prioritized.map((candidate) => candidate.supplier), ["mid", "fast"]);
  const folded = filterMatchingCandidates(raw, " DEEPSEEK-V4 ", "");
  assert.equal(folded.length, 3);
});

test("timeline slice falls back to the widened tail when an initial anchor scrolls out", async () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({
    turnId: null,
    seqEnd: index + 1,
    item: { type: "assistant_message", text: `part-${index}` },
  }));
  const paseo = {
    agents: {
      ref: () => ({ timeline: { refetch: async () => ({ entries }) } }),
    },
  } as never;
  const job = {
    phase: {
      kind: "running",
      runtime: { childAgentId: "child", providerId: "p", modelId: "m", supplier: "s" },
      activeAttempt: { promptMessageId: "anchor-scrolled-out", attempt: 1 },
      resumeMessageId: null,
      afterSeq: null,
      priorTurnIds: [],
    },
  };
  const inspection = await inspectAttemptTimeline(paseo, "child", job);
  assert.ok(inspection);
  assert.equal(inspection?.scopedEntries.length, 80);
  assert.equal(inspection?.judgment, "completed");
});

test("timeline slice defers instead of treating 80 old entries as a resumed turn", async () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({
    turnId: null,
    seqEnd: index + 1,
    item: { type: "assistant_message", text: `old-part-${index}` },
  }));
  const paseo = {
    agents: { ref: () => ({ timeline: { refetch: async () => ({ entries }) } }) },
  } as never;
  const job = {
    phase: {
      kind: "running",
      runtime: { childAgentId: "child", providerId: "p", modelId: "m", supplier: "s" },
      activeAttempt: { promptMessageId: "anchor-scrolled-out", attempt: 2 },
      resumeMessageId: "resume-missing-anchor",
      afterSeq: null,
      priorTurnIds: [],
    },
  };
  const inspection = await inspectAttemptTimeline(paseo, "child", job);
  assert.ok(inspection);
  assert.equal(inspection?.scopedEntries.length, 0);
  assert.equal(inspection?.judgment, "defer");
});

test("timeline summary keeps the earlier head without a cut marker", () => {
  const earlier = `EARLY_HEAD_SENTINEL${"x".repeat(600)}`;
  const entries = [
    { turnId: "t1", item: { type: "assistant_message", text: earlier } },
    { turnId: "t1", item: { type: "assistant_message", text: "FINAL_ANSWER" } },
  ];
  const summary = summarizeTimeline(entries, "t1", 120);
  assert.match(summary, /^EARLY_HEAD_SENTINEL/);
  assert.doesNotMatch(summary, /前文已截断/);
  assert.match(summary, /FINAL_ANSWER$/);
});

test("prompt injection is limited to root interactive non-DSH sessions", () => {
  const settings = { enabled: true, delegationEnabled: true };
  assert.equal(shouldInjectOrchestrator({ provider: "claude", background: false, purpose: "interactive", labels: {} }, settings), true);
  assert.equal(shouldInjectOrchestrator({ provider: "dsh-managed/model", background: false, purpose: "interactive", labels: {} }, settings), false);
  assert.equal(shouldInjectOrchestrator({ provider: "claude", background: true, purpose: "interactive", labels: {} }, settings), false);
  assert.equal(shouldInjectOrchestrator({ provider: "claude", background: false, purpose: "history", labels: {} }, settings), false);
  assert.equal(
    shouldInjectOrchestrator({ provider: "claude", background: false, purpose: "interactive", labels: { "dsh-orchestrator.role": "worker" } }, settings),
    false,
  );
  assert.equal(
    shouldInjectOrchestrator({ provider: "claude", background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "p1" } }, settings),
    false,
  );
});

test("orchestrator prompt describes native subagent tools for the opening provider", () => {
  const toolSelectionLine = (description: string) =>
    `3. 工具选择：常规代码检索、源码摸底、独立实现与测试验证优先用 \`dsh_dispatch\`，不要优先使用${description}；后者只留给生图或确实需要主会话强推理/原生专用能力的子任务。`;
  const cases = [
    {
      provider: "antigravity",
      description: "当前端内置的 `invoke_subagent`（`research`/`self`）等消耗主会话额度的原生子代理工具",
    },
    {
      provider: "codex/gpt-6.2-sol",
      description: "当前端内置的 `spawn_agent` 等消耗主会话额度的 Codex 原生子代理工具",
    },
    {
      provider: "claude",
      description: "当前端内置的 `Agent` / `Task` 等消耗主会话额度的 Claude 原生子代理工具",
    },
    {
      provider: "opencode",
      description: "当前端内置的 `subagent` / `task` 等消耗主会话额度的 OpenCode 原生子代理工具",
    },
    {
      provider: "future-cli",
      description:
        "当前客户端内置的消耗主会话额度的原生子代理/委派工具（如 `invoke_subagent`、`spawn_agent`、`Agent`/`Task`、`subagent`/`task` 等）",
    },
  ];

  for (const { provider, description } of cases) {
    const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, provider);
    assert.ok(prompt.includes(toolSelectionLine(description)), `provider ${provider} should match its native subagent guidance`);
  }

  const fallbackDescription =
    "当前客户端内置的消耗主会话额度的原生子代理/委派工具（如 `invoke_subagent`、`spawn_agent`、`Agent`/`Task`、`subagent`/`task` 等）";
  const omittedProviderPrompt = buildOrchestratorPrompt(DEFAULT_SETTINGS);
  assert.ok(omittedProviderPrompt.includes(toolSelectionLine(fallbackDescription)), "omitted provider should use the generic fallback");
});

test("orchestrator prompt carries DeepSeek lock, reset anchor and pool status guidance", () => {
  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS);
  assert.match(prompt, /省额度优先/);
  assert.match(prompt, /canDispatch/);
  assert.match(prompt, /dsh_pool_status/);
  assert.match(prompt, /<nextResetAt>/);
  assert.match(prompt, /主会话/);
  assert.doesNotMatch(prompt, /之前禁止重试/);
  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  assert.match(dispatch, /固定为 DeepSeek/);
  assert.ok(dispatch.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!dispatch.includes("省略时默认 high"));
  assert.match(dispatch, /effectiveThinkingOptionId/);
  assert.match(dispatch, /canDispatch/);
  assert.match(dispatch, /availableSuppliers/);
  assert.doesNotMatch(dispatch, /thinkingOptionId=auto/);
  assert.ok(prompt.includes("7. 推理等级自主决策（仅适用于本机、经本插件 `dsh_dispatch` 派发的本机任务（含其返工）"));
  assert.match(prompt, /只决定 `thinkingOptionId`/);
  assert.doesNotMatch(prompt, /thinkingOptionId=auto/);
  assert.match(buildFollowupToolDescription(DEFAULT_SETTINGS), /jobId/);
});

test("prompt and tool descriptions guide thinking-level-only selection under the fixed DeepSeek model", () => {
  const prompt = buildOrchestratorPrompt(DEFAULT_SETTINGS);
  assert.match(prompt, /无需顾虑调用费用/);
  assert.ok(prompt.includes(schedulingSettings.SCHEDULING_THINKING_TIERS), "协作规范必须逐字携带两仓共用分级文字");
  assert.match(prompt, /只决定 `thinkingOptionId`/);
  assert.ok(prompt.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!prompt.includes("省略时默认 high"));
  assert.match(prompt, /绝不改选其他模型/);
  assert.match(prompt, /all_exhausted/);
  assert.doesNotMatch(prompt, /thinkingOptionId=auto/);
  // 不再写死任何带日期的模型名，也不列 qwen/glm 等其他模型或“改选/擅长项”旧口径。
  assert.doesNotMatch(prompt, /1017|1214/);
  for (const stale of ["qwen4-max", "glm-5", "kimi-k", "其他已启用的编程/通用模型可作备选", "可改选其他可用模型", "自主决策 `model`", "更擅长该任务的模型"]) {
    assert.ok(!prompt.includes(stale), `stale prompt wording: ${stale}`);
  }

  const dispatch = buildDispatchToolDescription(DEFAULT_SETTINGS);
  assert.match(dispatch, /无需顾虑调用费用/);
  assert.match(dispatch, /调度模型固定为 DeepSeek/);
  assert.match(dispatch, /thinkingOptionId/);
  assert.ok(dispatch.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
  assert.ok(dispatch.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!dispatch.includes("省略时默认 high"));
  assert.match(dispatch, /旧调用若传入 model 会被忽略且不会报错/);
  assert.doesNotMatch(dispatch, /1017|1214|qwen4-max|glm-5/);
  assert.doesNotMatch(dispatch, /可选 model|可选目标模型|自主选择模型/);
  assert.doesNotMatch(dispatch, /thinkingOptionId=auto/);
  assert.doesNotMatch(dispatch, /默认模型及该模型最高推理档/);

  const followup = buildFollowupToolDescription(DEFAULT_SETTINGS);
  assert.ok(followup.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
  assert.ok(!followup.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
  assert.ok(!followup.includes("省略时默认 high"));
  assert.match(followup, /调度模型同样固定为 DeepSeek/);
  assert.match(followup, /thinkingOptionId/);
  assert.match(followup, /省略则沿用原任务等级/);
  assert.match(followup, /旧调用传入的 model 会被忽略且不会报错/);
  assert.match(followup, /只提高推理等级、不更换模型/);
  assert.doesNotMatch(followup, /可选 model|切换更擅长该任务的模型|真实生效/);
});

test("selectOrchestratorTools honours tools: false and disabledTools", () => {
  const caps = (patch: Partial<{ tools: boolean; disabledTools: readonly string[] }>) => ({ tools: true, disabledTools: [], ...patch });
  assert.deepEqual(selectOrchestratorTools(caps({})), [...ORCHESTRATOR_TOOL_NAMES]);
  assert.deepEqual(selectOrchestratorTools(caps({ tools: false })), []);
  assert.deepEqual(selectOrchestratorTools(caps({ disabledTools: ["dsh_followup"] })), ["dsh_dispatch", "dsh_pool_status"]);
  assert.deepEqual(selectOrchestratorTools(caps({ disabledTools: [...ORCHESTRATOR_TOOL_NAMES] })), []);
  // Unknown blocked names never remove an orchestrator tool.
  assert.deepEqual(selectOrchestratorTools(caps({ disabledTools: ["other_plugin_tool"] })), [...ORCHESTRATOR_TOOL_NAMES]);
});

test("prompt and dispatch description only describe the tools an open keeps", () => {
  const all = [...ORCHESTRATOR_TOOL_NAMES];
  // Default allowed set: byte-identical to the historical prompt and description.
  assert.equal(buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", undefined, all), buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude"));
  assert.equal(buildDispatchToolDescription(DEFAULT_SETTINGS, undefined, all), buildDispatchToolDescription(DEFAULT_SETTINGS));
  const fullPrompt = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude");
  // Plain backticks around tool names: an escaped `\\`` leaking into the prompt would corrupt the Markdown.
  assert.doesNotMatch(fullPrompt, /\\`/);
  assert.match(fullPrompt, /调用 `dsh_followup`（实际工具名如 `mcp_paseo_dsh_followup`，传入 `jobId`）复用原上下文返工/);
  assert.match(fullPrompt, /请先调用 `dsh_pool_status\(\)` 检查 `canDispatch`：`true` 则正常派发，`false` 则主会话直接处理。/);

  const noPool = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", undefined, ["dsh_dispatch", "dsh_followup"]);
  assert.doesNotMatch(noPool, /dsh_pool_status/);
  assert.match(noPool, /调用 `dsh_followup`/);
  assert.match(noPool, /派发结果|`dsh_dispatch` 的返回/);
  assert.match(noPool, /只决定 `thinkingOptionId`/);
  assert.match(noPool, /调度模型固定为 DeepSeek/);
  const dispatchNoPool = buildDispatchToolDescription(DEFAULT_SETTINGS, undefined, ["dsh_dispatch", "dsh_followup"]);
  assert.doesNotMatch(dispatchNoPool, /dsh_pool_status/);
  assert.match(dispatchNoPool, /all_exhausted/);

  const noFollowup = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", undefined, ["dsh_dispatch", "dsh_pool_status"]);
  assert.doesNotMatch(noFollowup, /dsh_followup/);
  assert.match(noFollowup, /dsh_pool_status/);
  assert.match(noFollowup, /由主会话直接接手修正/);
  assert.match(noFollowup, /必须通过 `dsh_dispatch`，/);

  // Without the delegation tool the prompt stops delegating and only names what remains.
  const noDispatch = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", undefined, ["dsh_followup", "dsh_pool_status"]);
  assert.doesNotMatch(noDispatch, /dsh_dispatch/);
  assert.match(noDispatch, /无法委派新的 DSH 子任务/);
  assert.match(noDispatch, /`dsh_followup`/);
  assert.match(noDispatch, /`dsh_pool_status`/);
  assert.doesNotMatch(noDispatch, /默认优先委托/);
  const onlyStatus = buildOrchestratorPrompt(DEFAULT_SETTINGS, "claude", undefined, ["dsh_pool_status"]);
  assert.doesNotMatch(onlyStatus, /dsh_followup|dsh_dispatch/);
  assert.match(onlyStatus, /`dsh_pool_status`/);
});

test("scheduling defaults follow DeepSeek metadata while manual new-session defaults stay unchanged", () => {
  assert.equal(DEFAULT_TARGET_MODEL, "deepseek");
  assert.equal(DEFAULT_THINKING_OPTION, "high");
  assert.equal(resolveDefaultTargetModel([]), "deepseek");
  assert.equal(
    resolveDefaultTargetModel([
      { id: JSON.stringify(["tp1", "glm-5.3"]), label: "glm-5.3", isDefault: true },
      { id: JSON.stringify(["tp2", "qwen4-max"]), label: "qwen4-max" },
    ]),
    "deepseek",
    "没有 DeepSeek 时调度解析不得回退 glm/qwen",
  );
  const deepseekOld = "deepseek-v4.1-flash-1017";
  const deepseekNew = "deepseek-v4.1-flash-1214";
  const schedulingCatalog = [
    { id: JSON.stringify(["tp1", "glm-5.3"]), label: "glm-5.3", isDefault: true },
    { id: JSON.stringify(["tp2", deepseekOld]), label: deepseekOld },
    { id: JSON.stringify(["tp1", deepseekNew]), label: deepseekNew },
  ];
  assert.equal(resolveDefaultTargetModel(schedulingCatalog), deepseekNew);
  assert.deepEqual(resolveSchedulingModel(schedulingCatalog).availableDeepSeekModels, [deepseekNew, deepseekOld]);
  assert.equal(resolveSchedulingModel(schedulingCatalog, { preferred: deepseekOld }).modelName, deepseekOld);
  assert.equal(resolveSchedulingModel(schedulingCatalog, { preferred: "qwen4-max" }).modelName, deepseekNew);
  assert.equal(resolveSchedulingModel(schedulingCatalog, { preferred: "deepseek-v9-not-installed" }).modelName, deepseekNew);
  assert.equal(resolveSchedulingModel([{ id: JSON.stringify(["tp1", "glm-5.3"]), label: "glm-5.3" }]).modelName, null);
  assert.equal(resolveDefaultTargetModel(schedulingCatalog, deepseekOld), deepseekOld);

  // 手动新建会话的旧默认解析未变：旧 defaultModel 优先，其次历史 qwen4-max，其次 isDefault/首个。
  assert.equal(resolveManualDefaultModel([]), "qwen4-max");
  assert.equal(
    resolveManualDefaultModel([
      { id: JSON.stringify(["tp1", "glm-5.3"]), label: "glm-5.3", isDefault: true },
      { id: JSON.stringify(["tp2", "qwen4-max"]), label: "qwen4-max" },
    ]),
    "qwen4-max",
  );
  assert.equal(resolveManualDefaultModel(schedulingCatalog, "glm-5.3"), "glm-5.3");
  assert.equal(resolveManualDefaultModel([
    { id: JSON.stringify(["tp1", "glm-5.3"]), label: "glm-5.3", isDefault: true },
    { id: JSON.stringify(["tp2", deepseekNew]), label: deepseekNew },
  ]), "glm-5.3");

  assert.equal(resolveHighestThinkingOption({ thinkingOptionIds: ["off", "low", "high", "xhigh"] }), "xhigh");
  assert.equal(resolveHighestThinkingOption({ thinkingOptionIds: ["low", "high", "max"] }), "max");
  assert.equal(resolveHighestThinkingOption({ thinkingOptionIds: ["off", "low", "high", "max"] }), "max");
  // Unknown ids keep the last declared non-empty value instead of inventing a known level.
  assert.equal(resolveHighestThinkingOption({ thinkingOptionIds: ["turbo", "ultra"] }), "ultra");
  assert.equal(resolveHighestThinkingOption({ thinkingOptionIds: [], defaultThinkingOptionId: "medium" }), "medium");
  assert.equal(resolveHighestThinkingOption(), "max");

  const qwen = { supplier: "tp1", modelName: "qwen4-max", thinkingOptionIds: ["off", "low", "high", "xhigh"] };
  const glm = { supplier: "tp2", modelName: "glm-5.3", thinkingOptionIds: ["low", "high", "max"] };
  const deepseek = { supplier: "tp2", modelName: "deepseek-v4.1-flash-1017", thinkingOptionIds: ["off", "low", "high", "max"] };
  assert.equal(resolveThinkingOptionForCandidate("auto", qwen), "xhigh");
  assert.equal(resolveThinkingOptionForCandidate("low", qwen), "low");
  assert.equal(resolveThinkingOptionForCandidate("auto", glm), "max");
  assert.equal(resolveThinkingOptionForCandidate("auto", deepseek), "max");

  // An unsupported explicit level must never reach the provider; it safely falls back to the highest.
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    assert.equal(resolveThinkingOptionForCandidate("xhigh", glm), "max");
  } finally {
    console.warn = originalWarn;
  }

  // Candidates that report no thinking ids keep explicit levels but resolve auto from their default.
  const noIds = { supplier: "supplier-a", modelName: "custom-model", thinkingOptionIds: [] as string[], defaultThinkingOptionId: "medium" };
  assert.equal(resolveThinkingOptionForCandidate("high", noIds), "high");
  assert.equal(resolveThinkingOptionForCandidate("auto", noIds), "medium");
  assert.equal(resolveThinkingOptionForCandidate("auto", { supplier: "supplier-b", modelName: "unknown", thinkingOptionIds: [] as string[] }), "max");

  // 调度专用档位解析：省略/auto 默认 high；未声明档位取最近已声明档，等距取更高档。
  const deepseekSched = { supplier: "tp2", modelName: deepseekNew, thinkingOptionIds: ["low", "high", "max"] };
  assert.equal(resolveSchedulingThinkingOption(undefined, deepseekSched), "high");
  assert.equal(resolveSchedulingThinkingOption("", deepseekSched), "high");
  assert.equal(resolveSchedulingThinkingOption("auto", deepseekSched), "high");
  assert.equal(resolveSchedulingThinkingOption("low", deepseekSched), "low");
  assert.equal(resolveSchedulingThinkingOption("high", deepseekSched), "high");
  assert.equal(resolveSchedulingThinkingOption("max", deepseekSched), "max");
  assert.equal(resolveSchedulingThinkingOption("medium", deepseekSched), "high");
  assert.equal(resolveSchedulingThinkingOption("xhigh", deepseekSched), "max");
  assert.equal(resolveSchedulingThinkingOption("minimal", deepseekSched), "low");
  assert.equal(resolveSchedulingThinkingOption("off", deepseekSched), "low");
  const highMax = { supplier: "tp1", modelName: "deepseek-x", thinkingOptionIds: ["high", "max"] };
  assert.equal(resolveSchedulingThinkingOption("low", highMax), "high");
  assert.equal(resolveSchedulingThinkingOption("max", highMax), "max");
  const lowMax = { supplier: "tp1", modelName: "deepseek-y", thinkingOptionIds: ["low", "max"] };
  assert.equal(resolveSchedulingThinkingOption(undefined, lowMax), "max", "high 未声明时等距取更高档");
  const defaultOnly = { supplier: "tp1", modelName: "deepseek-z", thinkingOptionIds: [] as string[], defaultThinkingOptionId: "medium" };
  assert.equal(resolveSchedulingThinkingOption(undefined, defaultOnly), "medium");
  assert.equal(resolveSchedulingThinkingOption("xhigh", { modelName: "no-ids", thinkingOptionIds: [] as string[] }), "xhigh");
});

test("summarizeAvailableModels groups by model name with deduped suppliers and ordered thinking ids", () => {
  const parsed = parseDshModelEntry({
    id: '["tp1","custom-model"]',
    metadata: { group: "tp1" },
    thinkingOptions: [{ id: "low" }],
    defaultThinkingOptionId: "medium",
  });
  assert.equal(parsed.defaultThinkingOptionId, "medium");

  const models = summarizeAvailableModels([
    {
      id: '["tp1","qwen4-max"]',
      label: "qwen4-max",
      metadata: { group: "tp1" },
      thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }],
    },
    {
      id: '["tp2","glm-5.3"]',
      label: "glm-5.3",
      metadata: { group: "tp2" },
      thinkingOptions: [{ id: "low" }, { id: "high" }, { id: "max" }],
    },
    {
      id: '["tp2","qwen4-max"]',
      label: "qwen4-max",
      metadata: { group: "tp2" },
      thinkingOptions: [{ id: "xhigh" }, { id: "off" }, { id: "medium" }],
    },
    {
      id: '["tp1","qwen4-max"]',
      label: "qwen4-max",
      metadata: { group: "tp1" },
      thinkingOptions: [{ id: "low" }, { id: "custom-a" }],
    },
    {
      id: '["tp3","deepseek-v4.1-flash-1017"]',
      label: "deepseek-v4.1-flash-1017",
      metadata: { group: "tp3" },
      thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "max" }],
    },
  ]);

  assert.deepEqual(models.map((model) => model.modelName), ["qwen4-max", "glm-5.3", "deepseek-v4.1-flash-1017"]);
  assert.deepEqual(models[0], {
    modelName: "qwen4-max",
    suppliers: ["tp1", "tp2"],
    thinkingOptionIds: ["off", "low", "medium", "high", "xhigh", "custom-a"],
    highestThinkingOptionId: "xhigh",
  });
  assert.deepEqual(models[1]?.suppliers, ["tp2"]);
  assert.deepEqual(models[1]?.thinkingOptionIds, ["low", "high", "max"]);
  assert.equal(models[1]?.highestThinkingOptionId, "max");
  assert.equal(models[2]?.highestThinkingOptionId, "max");
});

test("a hung in-flight catalog fetch is cleared by the watchdog and never poisons the bucket", async () => {
  let listCalls = 0;
  let release!: (value: { models: Array<{ id: string; label: string }>; error: null }) => void;
  const hung = new Promise<{ models: Array<{ id: string; label: string }>; error: null }>((resolve) => { release = resolve; });
  const paseo = {
    providers: {
      listModels: () => {
        listCalls += 1;
        return listCalls === 1 ? hung : Promise.resolve({ models: [{ id: "m2", label: "m2" }], error: null });
      },
      refresh: async () => undefined,
    },
  } as never;
  const cache = new ModelCatalogCache(0, { inFlightTimeoutMs: 30 });

  await assert.rejects(
    cache.getModels(paseo, { timeoutMs: 500 }),
    (error: unknown) => (error as Error).name === "TimeoutError",
  );
  assert.match(cache.peek().error ?? "", /挂起超过 30ms/);

  // The bucket self-heals: a new fetch starts instead of reusing the hung promise forever.
  const recovered = await cache.getModels(paseo, { timeoutMs: 500 });
  assert.deepEqual(recovered.models.map((model) => model.id), ["m2"]);
  assert.equal(cache.peek().error, null);
  assert.equal(listCalls, 2);

  // The late-settling hung worker must not clobber the newer cache.
  release({ models: [{ id: "late", label: "late" }], error: null });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(cache.peek().models.map((model) => model.id), ["m2"]);
});

test("the in-flight watchdog keeps the last-known-good catalog when a force refresh hangs", async () => {
  let listCalls = 0;
  let release!: (value: { models: Array<{ id: string; label: string }>; error: null }) => void;
  const hung = new Promise<{ models: Array<{ id: string; label: string }>; error: null }>((resolve) => { release = resolve; });
  const paseo = {
    providers: {
      listModels: () => {
        listCalls += 1;
        return listCalls === 1
          ? Promise.resolve({ models: [{ id: "m1", label: "m1" }], error: null })
          : hung;
      },
      refresh: async () => undefined,
    },
  } as never;
  const cache = new ModelCatalogCache(0, { inFlightTimeoutMs: 30 });

  assert.deepEqual((await cache.getModels(paseo)).models.map((model) => model.id), ["m1"]);
  await assert.rejects(
    cache.getModels(paseo, { forceRefresh: true, timeoutMs: 500 }),
    (error: unknown) => (error as Error).name === "TimeoutError",
  );
  // Last-known-good data survives the hung force refresh; the error is recorded, not fatal.
  assert.deepEqual(cache.peek().models.map((model) => model.id), ["m1"]);
  assert.match(cache.peek().error ?? "", /挂起/);
  release({ models: [], error: null });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(cache.peek().models.map((model) => model.id), ["m1"]);
});

test("DeepSeek family matching uses token boundaries and version comparison is natural and deterministic", () => {
  for (const name of ["deepseek", "deepseek-v4.1-flash-1214", "DeepSeek-V3", "deepseek-reasoner", "pro/deepseek-ai/DeepSeek-R1"]) {
    assert.equal(isDeepSeekModelName(name), true, name);
  }
  for (const name of ["qwen4-max", "glm-5.4", "kimi-k2.7-code", "minimax-m2", "notdeepseek", "deepseekless", "gemini-2.5-pro"]) {
    assert.equal(isDeepSeekModelName(name), false, name);
  }
  const sortNewestFirst = (names: string[]) => [...names].sort(compareDeepSeekModelNames);
  assert.deepEqual(
    sortNewestFirst(["deepseek-v4.1-flash-1017", "deepseek-v4.0-pro-1231", "deepseek-v4.1-flash-1214"]),
    ["deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017", "deepseek-v4.0-pro-1231"],
  );
  // 自然数值比较：v4.10 > v4.9，且更高版本优先于同系列的旧版本。
  assert.deepEqual(sortNewestFirst(["deepseek-v4.9-flash-1231", "deepseek-v4.10-flash-0101"]), ["deepseek-v4.10-flash-0101", "deepseek-v4.9-flash-1231"]);
  assert.equal(compareDeepSeekModelNames("deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1214"), 0);
});

test("scheduling prompt ignores non-DeepSeek catalogs and never recommends other models", () => {
  const onlyQwen = buildDispatchToolDescription(DEFAULT_SETTINGS, {
    availableModels: [
      { modelName: "qwen3-coder-plus", suppliers: ["tp1"], thinkingOptionIds: ["low", "high"], highestThinkingOptionId: "high" },
      { modelName: "gemini-2.5-pro", suppliers: ["tp2"], thinkingOptionIds: ["low", "high"], highestThinkingOptionId: "high" },
    ],
    routingRoles: {},
  });
  assert.ok(onlyQwen.includes("未发现可用的 DeepSeek 模型"));
  assert.ok(onlyQwen.includes("不会改用其他模型"));
  assert.ok(!onlyQwen.includes("qwen3-coder-plus"));
  assert.ok(!onlyQwen.includes("gemini-2.5-pro"));
  assert.ok(onlyQwen.includes(schedulingSettings.SCHEDULING_THINKING_TIERS));
  assert.ok(onlyQwen.includes(schedulingSettings.SCHEDULING_DISPATCH_DEFAULT_SEMANTICS));
});

/** Minimal timeline harness for attempt-inspection judgment tests. */
function toolTimelinePaseo(entries: Array<{ turnId: string; seqEnd: number; item: Record<string, unknown> }>) {
  return {
    agents: { ref: () => ({ timeline: { refetch: async () => ({ entries }) } }) },
  } as never;
}
const toolAttemptJob = {
  phase: {
    kind: "running",
    runtime: { childAgentId: "child", providerId: "p", modelId: "m", supplier: "s" },
    activeAttempt: { promptMessageId: "pm-tool", attempt: 1 },
    resumeMessageId: null,
    afterSeq: null,
    priorTurnIds: [],
  },
};
const toolUserEntry = { turnId: "turn-1", seqEnd: 1, item: { type: "user_message", messageId: "pm-tool" } };

test("timeline judges a turn ending on a failed/canceled tool call as failed, never completed", async () => {
  const failed = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "failed", name: "bash", error: "ENOENT: no such file or directory" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(failed);
  assert.equal(failed.judgment, "failed");
  assert.equal(failed.isPureToolTurn, false);
  assert.ok(failed.unrecoveredErrors.some((text) => text.includes("ENOENT")));

  // A canceled last tool call without any error payload still forces failed via the fallback label.
  const canceled = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "canceled", name: "bash" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(canceled);
  assert.equal(canceled.judgment, "failed");
  assert.equal(canceled.isPureToolTurn, false);
  assert.ok(canceled.unrecoveredErrors.some((text) => /bash/.test(text) && /canceled/.test(text)));

  // Structured error objects are unwrapped to their message.
  const objectError = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "failed", error: { message: "permission denied" } } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(objectError);
  assert.equal(objectError.judgment, "failed");
  assert.ok(objectError.unrecoveredErrors.some((text) => text.includes("permission denied")));
});

test("a normal final reply after a failed tool call self-heals to completed; earlier text does not", async () => {
  const healed = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "failed", name: "bash", error: "transient glitch" } },
      { turnId: "turn-1", seqEnd: 3, item: { type: "assistant_message", text: "已改用其他方式完成任务，结果如下。" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(healed);
  assert.equal(healed.judgment, "completed");
  assert.deepEqual(healed.unrecoveredErrors, []);

  // Normal text BEFORE the failed tool call is not self-healing: the turn ends broken.
  const notHealed = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "assistant_message", text: "我先检查一下文件。" } },
      { turnId: "turn-1", seqEnd: 3, item: { type: "tool_call", status: "failed", name: "bash", error: "ENOENT" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(notHealed);
  assert.equal(notHealed.judgment, "failed");
  assert.ok(notHealed.unrecoveredErrors.some((text) => text.includes("ENOENT")));
});

test("clean pure-tool turns still complete and running tool calls still defer", async () => {
  const pureTool = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "completed", name: "read" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(pureTool);
  assert.equal(pureTool.judgment, "completed");
  assert.equal(pureTool.isPureToolTurn, true);

  const runningTool = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "running", name: "bash" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(runningTool);
  assert.equal(runningTool.judgment, "defer");
  assert.equal(runningTool.isPureToolTurn, false);
});

test("pure-tool self-healing boundary: a later completed tool heals an earlier failure, but an earlier completion never heals a later failure", async () => {
  // failed -> completed (no assistant text): the completed tool proves recovery from the earlier
  // failure, so the pure-tool turn judges completed.
  const healedByTool = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "failed", name: "bash", error: "transient glitch" } },
      { turnId: "turn-1", seqEnd: 3, item: { type: "tool_call", status: "completed", name: "read" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(healedByTool);
  assert.equal(healedByTool.judgment, "completed");
  assert.equal(healedByTool.isPureToolTurn, true);
  assert.deepEqual(healedByTool.unrecoveredErrors, []);

  // canceled -> completed (no text) heals the same way.
  const healedAfterCancel = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "canceled", name: "bash" } },
      { turnId: "turn-1", seqEnd: 3, item: { type: "tool_call", status: "completed", name: "read" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(healedAfterCancel);
  assert.equal(healedAfterCancel.judgment, "completed");
  assert.deepEqual(healedAfterCancel.unrecoveredErrors, []);

  // completed -> failed (no text): the turn ends on a broken tool with no subsequent completion,
  // so the earlier success must NOT self-heal it — judgment stays failed.
  const endedBroken = await inspectAttemptTimeline(
    toolTimelinePaseo([
      toolUserEntry,
      { turnId: "turn-1", seqEnd: 2, item: { type: "tool_call", status: "completed", name: "read" } },
      { turnId: "turn-1", seqEnd: 3, item: { type: "tool_call", status: "failed", name: "bash", error: "ENOENT" } },
    ]),
    "child",
    toolAttemptJob,
  );
  assert.ok(endedBroken);
  assert.equal(endedBroken.judgment, "failed");
  assert.equal(endedBroken.isPureToolTurn, false);
  assert.ok(endedBroken.unrecoveredErrors.some((text) => text.includes("ENOENT")));
});

test("SettingsGate.refresh ignores a stale concurrent read that resolves after a newer one", async () => {
  type ReadState = { status: "ready"; values: OrchestratorSettingsValues };
  const makeHandle = () => {
    const resolvers: Array<(state: ReadState) => void> = [];
    const rejecters: Array<(error: Error) => void> = [];
    const handle = {
      read: () => new Promise<ReadState>((resolve, reject) => { resolvers.push(resolve); rejecters.push(reject); }),
      subscribe: () => () => undefined,
    };
    return { handle, resolvers, rejecters };
  };

  // Out-of-order success: the older read must not overwrite the newer applied values.
  const first = makeHandle();
  const gate = new SettingsGate({ handle: first.handle as never, isDisposed: () => false });
  const older = gate.refresh();
  const newer = gate.refresh();
  first.resolvers[1]!({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: false } });
  await newer;
  assert.equal(gate.values.enabled, false);
  first.resolvers[0]!({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true } });
  await older;
  assert.equal(gate.values.enabled, false);
  assert.equal(gate.status, "ready");

  // Out-of-order failure: a superseded read error must not degrade a newer ready state either.
  const second = makeHandle();
  const gate2 = new SettingsGate({ handle: second.handle as never, isDisposed: () => false });
  const olderFailing = gate2.refresh();
  const newerReady = gate2.refresh();
  second.resolvers[1]!({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true } });
  await newerReady;
  second.rejecters[0]!(new Error("stale read exploded"));
  await olderFailing;
  assert.equal(gate2.status, "ready");
  assert.equal(gate2.error, null);
  assert.equal(gate2.values.enabled, true);
});

test("plain-text English authentication failures classify as supplier_unavailable", () => {
  const messages = [
    "Incorrect API key provided: sk-xxx",
    "Invalid API key",
    "authentication failed",
  ];
  for (const message of messages) {
    assert.equal(classifySupplierFailure({ message }), "supplier_unavailable", message);
    assert.equal(
      classifyTurnFailure({ outcomeMessage: message, entries: [], turnId: null }),
      "supplier_unavailable",
      message,
    );
  }
});

test("widened fallback and unattributed-anchor slices keep inspectAttemptTimeline and classifyTurnFailure consistent", async () => {
  const runningJob = (promptMessageId: string) => ({
    phase: {
      kind: "running",
      runtime: { childAgentId: "child", providerId: "p", modelId: "m", supplier: "s" },
      activeAttempt: { promptMessageId, attempt: 1 },
      resumeMessageId: null,
      afterSeq: null,
      priorTurnIds: [],
    },
  });
  const timelinePaseo = (entries: Array<{ turnId: string | null; seqEnd: number; item: Record<string, unknown> }>) =>
    ({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries }) } }) } }) as never;
  const errorCases = [
    ["429 rate limit exceeded, retry in 10 seconds", "rate_limit_burst"],
    ["Incorrect API key provided: sk-xxx", "supplier_unavailable"],
  ] as const;

  // 1. Widened initial-turn fallback (resolvedTurnId === null, anchor scrolled out of the window):
  //    a trailing unattributed 429/auth error must fail the turn in both readers, never be swallowed.
  for (const [errorText, expectedKind] of errorCases) {
    const entries = [
      ...Array.from({ length: 79 }, (_, index) => ({
        turnId: null,
        seqEnd: index + 1,
        item: { type: "assistant_message", text: `part-${index}` },
      })),
      { turnId: null, seqEnd: 80, item: { type: "error", message: errorText } },
    ];
    const inspection = await inspectAttemptTimeline(timelinePaseo(entries), "child", runningJob("anchor-scrolled-out"));
    assert.ok(inspection);
    assert.equal(inspection.resolvedTurnId, null);
    assert.equal(inspection.foundAnchor, false);
    assert.equal(inspection.judgment, "failed");
    assert.ok(inspection.unrecoveredErrors.includes(errorText));
    assert.equal(
      classifyTurnFailure({
        entries: inspection.scopedEntries,
        turnId: inspection.resolvedTurnId,
        options: { allowLatestFallback: inspection.resolvedTurnId === null, includeUnattributed: inspection.foundAnchor },
        fallbackToAllTurnErrors: true,
      }),
      expectedKind,
    );
  }

  // 2. Anchor user_message without a turnId (foundAnchor: true): an unattributed error mixed with a
  //    turnId-attributed completed tool resolves to that single turnId; the unattributed error must
  //    still be included instead of being filtered out by the exact-turnId slice.
  for (const [errorText, expectedKind] of errorCases) {
    const entries = [
      { turnId: null, seqEnd: 1, item: { type: "user_message", messageId: "pm-anchor" } },
      { turnId: null, seqEnd: 2, item: { type: "error", message: errorText } },
      { turnId: "turn-a", seqEnd: 3, item: { type: "tool_call", status: "completed", name: "read" } },
    ];
    const inspection = await inspectAttemptTimeline(timelinePaseo(entries), "child", runningJob("pm-anchor"));
    assert.ok(inspection);
    assert.equal(inspection.foundAnchor, true);
    assert.equal(inspection.resolvedTurnId, "turn-a");
    assert.equal(inspection.judgment, "failed");
    assert.ok(inspection.unrecoveredErrors.includes(errorText));
    assert.equal(
      classifyTurnFailure({
        entries: inspection.scopedEntries,
        turnId: inspection.resolvedTurnId,
        options: { allowLatestFallback: inspection.resolvedTurnId === null, includeUnattributed: inspection.foundAnchor },
        fallbackToAllTurnErrors: true,
      }),
      expectedKind,
    );
  }

  // 3. Anchor without turnId and two distinct attributed turnIds: resolvedTurnId stays null with
  //    foundAnchor true, so the latest-turn fallback plus unattributed inclusion must keep the error.
  const mixedEntries = [
    { turnId: null, seqEnd: 1, item: { type: "user_message", messageId: "pm-anchor" } },
    { turnId: null, seqEnd: 2, item: { type: "error", message: "authentication failed" } },
    { turnId: "turn-a", seqEnd: 3, item: { type: "tool_call", status: "completed", name: "read" } },
    { turnId: "turn-b", seqEnd: 4, item: { type: "tool_call", status: "completed", name: "grep" } },
  ];
  const mixed = await inspectAttemptTimeline(timelinePaseo(mixedEntries), "child", runningJob("pm-anchor"));
  assert.ok(mixed);
  assert.equal(mixed.foundAnchor, true);
  assert.equal(mixed.resolvedTurnId, null);
  assert.equal(mixed.judgment, "failed");
  assert.ok(mixed.unrecoveredErrors.includes("authentication failed"));
  assert.equal(
    classifyTurnFailure({
      entries: mixed.scopedEntries,
      turnId: mixed.resolvedTurnId,
      options: { allowLatestFallback: mixed.resolvedTurnId === null, includeUnattributed: mixed.foundAnchor },
      fallbackToAllTurnErrors: true,
    }),
    "supplier_unavailable",
  );
});
