import type { PluginSessionOpenCapabilities } from "@getpaseo/plugin/server";
import type { AvailableModel } from "../shared/contracts.ts";
import type { RoutingRoles } from "../shared/suppliers.ts";
import { DEFAULT_TARGET_MODEL, type OrchestratorSettingsValues } from "../shared/settings.ts";
import { isDshProvider } from "./models.ts";

/** Orchestrator tools the plugin can attach to a session, in injection order. */
export const ORCHESTRATOR_TOOL_NAMES = ["dsh_dispatch", "dsh_followup", "dsh_pool_status"] as const;
export type OrchestratorToolName = (typeof ORCHESTRATOR_TOOL_NAMES)[number];

/**
 * Orchestrator tool names this open may deliver: none when the host does not deliver
 * plugin tools, otherwise minus the names blocked by provider tool policy.
 */
export function selectOrchestratorTools(
  capabilities: Pick<PluginSessionOpenCapabilities, "tools" | "disabledTools">,
): OrchestratorToolName[] {
  if (!capabilities.tools) return [];
  const disabled = new Set(capabilities.disabledTools);
  return ORCHESTRATOR_TOOL_NAMES.filter((name) => !disabled.has(name));
}

export interface DynamicPromptContext {
  availableModels: readonly AvailableModel[];
  routingRoles?: Partial<RoutingRoles>;
}

export interface AgentOpenFilterInput {
  provider: string;
  background: boolean;
  purpose: string;
  labels?: Readonly<Record<string, unknown>> | null;
}

/**
 * Injects orchestration instructions only into user-facing root sessions. DSH workers, background
 * agents, history opens, and nested subagents must never receive a second orchestration prompt.
 */
export function shouldInjectOrchestrator(
  request: AgentOpenFilterInput,
  settings: Pick<OrchestratorSettingsValues, "enabled" | "delegationEnabled">,
): boolean {
  // Master switch plus the independent delegation sub-switch (v0.7.2): a cross-host slave can
  // turn off local prompt/tool injection while the dsh-managed execution base stays alive.
  if (!settings.enabled || !settings.delegationEnabled) return false;
  if (isDshProvider(request.provider)) return false;
  if (request.background || request.purpose !== "interactive") return false;
  if (request.labels?.["dsh-orchestrator.role"] === "worker") return false;

  const parentLabel = request.labels?.["paseo.parent-agent-id"];
  return !(typeof parentLabel === "string" && parentLabel.trim().length > 0);
}

/**
 * Complexity-tiered model/thinking selection reference shared by the orchestrator prompt and the
 * dispatch tool description. DSH suppliers have ample quota, so the main session should pick by
 * task complexity rather than worry about call cost.
 */
const MODEL_SELECTION_TIERS =
  "确定性高的只读摸底 / 跨目录检索 / 简单机械修改：`model: \"deepseek-v4.1-flash-1017\", thinkingOptionId: \"high\"`（质量有把握前提下提速）；" +
  "中等功能实现 / 重构 / 写单测 / 常规排障：`model: \"qwen4-max\", thinkingOptionId: \"xhigh\"`（质量优先，避免降档返工）；" +
  "复杂跨模块架构 / 棘手深层 Bug / 严苛算法边界：`model: \"qwen4-max\", thinkingOptionId: \"max\"`（最高质量）；" +
  "其他已启用的编程/通用模型可作备选，或某模型全源受限时切换。";

const CONTROL_CHARACTERS_PATTERN = /[\u0000-\u001F\u007F-\u009F]/g;

/**
 * 将来自配置目录 / 外部输入的可配置字符串压缩为安全的单行文本，
 * 用于插入系统提示词、工具描述与完成通知，防止换行、控制字符、
 * 反引号等破坏 prompt 结构或被利用为注入向量。
 */
export function sanitizePromptConfigText(value: string): string {
  return value
    .replace(/\r/g, " ")
    .replace(/\n/g, " ")
    .replace(CONTROL_CHARACTERS_PATTERN, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 对清洗后的单行值生成安全的 JSON 字面量字符串（含双引号），
 * 可直接放入 `model: "..."` 示例与列表文本中，避免双引号或反斜杠逃逸。
 */
export function quotePromptJsonLiteral(value: string): string {
  return JSON.stringify(sanitizePromptConfigText(value));
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Generic suffix tokens must keep strict separator boundaries on BOTH sides: "max" must never hit
 * "minimax-*" and "mini" must never hit "gemini-*". Pure-letter family words (qwen/deepseek/glm/
 * kimi/claude/gemini/llama/minimax/gpt/o/...) additionally allow a version digit right after the
 * family prefix, so "qwen" matches "qwen4-max" / "qwen3-coder-plus" while the leading boundary
 * stays strict for every token.
 */
const GENERIC_SUFFIX_TOKENS = new Set(["max", "mini", "flash", "pro", "reasoner", "lite", "turbo", "plus", "air", "nano", "ultra"]);

function matchesModelToken(modelName: string, token: string): boolean {
  const normalized = token.toLowerCase();
  const familyPrefix = /^[a-z]+$/.test(normalized) && !GENERIC_SUFFIX_TOKENS.has(normalized);
  const tailBoundary = familyPrefix ? "(?:$|[-_./\\s]|\\d)" : "(?:$|[-_./\\s])";
  const pattern = new RegExp(`(?:^|[-_./\\s])${escapeRegExp(normalized)}${tailBoundary}`);
  return pattern.test(modelName.toLowerCase());
}

function pickRoleModel(
  configured: string | undefined,
  models: readonly AvailableModel[],
  preferredFallbacks: readonly string[],
): AvailableModel | undefined {
  const clean = configured?.trim();
  if (clean) {
    const exact = models.find((m) => m.modelName === clean) ?? models.find((m) => m.modelName.toLowerCase() === clean.toLowerCase());
    if (exact) return exact;
  }
  for (const fallback of preferredFallbacks) {
    const hit = models.find((m) => m.modelName === fallback) ?? models.find((m) => matchesModelToken(m.modelName, fallback));
    if (hit) return hit;
  }
  return models[0];
}

function qualityThinkingForMedium(m: AvailableModel): string {
  if (m.thinkingOptionIds.includes("xhigh")) return "xhigh";
  if (m.thinkingOptionIds.includes("max")) return "max";
  if (m.thinkingOptionIds.includes("high")) return "high";
  return m.highestThinkingOptionId || "high";
}

export function inferModelSpecialty(modelName: string): string {
  if (/^deepseek-v4(?:\.\d+)?-flash/i.test(modelName)) return "高速只读摸底、跨目录检索、简单机械修改";
  if (/^deepseek-v4(?:\.\d+)?-pro|^deepseek-(?:reasoner|r1)/i.test(modelName)) return "深度推理、复杂排障与算法分析";
  if (/^deepseek-chat/i.test(modelName)) return "轻量通用文本与快速问答";
  if (/^kimi-k(?:2\.7|3)|^kimi-k2/i.test(modelName)) return "多文件编码实现、重构与前端/工程落地";
  if (/^qwen4-max/i.test(modelName)) return "复杂跨模块架构、棘手深层 Bug、严苛逻辑推理";
  if (/^qwen/i.test(modelName)) return "通用编码实现、重构与排障";
  if (/^glm-5/i.test(modelName)) return "通用编码实现、单测编写与常规排障";
  if (/^minimax-m2/i.test(modelName)) return "长上下文理解与常规编码";
  if (/^(?:o[134]|gpt-[56])/i.test(modelName)) return "高难推理、代码审查与复杂调试";
  return "通用任务执行";
}

function buildDynamicModelSelectionTiers(context?: DynamicPromptContext): string {
  const models = context?.availableModels;
  if (!models || models.length === 0) return MODEL_SELECTION_TIERS;

  const roles = context?.routingRoles;
  const defaultM = pickRoleModel(roles?.defaultModel, models, [DEFAULT_TARGET_MODEL, "qwen", "deepseek"]);
  const fastM = pickRoleModel(roles?.fastModel, models, ["deepseek-v4.1-flash-1017", "flash", "mini"]) ?? defaultM!;
  const codingM = roles?.defaultModel?.trim()
    ? defaultM!
    : (pickRoleModel(undefined, models, ["kimi-k2.7-code", "kimi-k2", DEFAULT_TARGET_MODEL, "glm-5", "qwen"]) ?? defaultM!);
  const complexM = pickRoleModel(roles?.complexModel, models, ["qwen4-max", "max", "reasoner"]) ?? defaultM!;

  const highOrBest = (m: AvailableModel) =>
    m.thinkingOptionIds.includes("high") ? "high" : m.highestThinkingOptionId || "high";
  const maxOrBest = (m: AvailableModel) => m.highestThinkingOptionId || "high";

  const modelSummary = models
    .map((m) => {
      const safeModelName = sanitizePromptConfigText(m.modelName);
      const safeHighest = sanitizePromptConfigText(m.highestThinkingOptionId);
      const safeThinkingIds = m.thinkingOptionIds.map(sanitizePromptConfigText).filter(Boolean);
      const safeSpecialty = inferModelSpecialty(safeModelName);
      return `\`${safeModelName}\`（${m.suppliers.length} 源，最高 \`${safeHighest}\`）[档位: ${safeThinkingIds.length ? safeThinkingIds.join("/") : safeHighest || "auto"}；擅长: ${safeSpecialty}]`;
    })
    .join("、");

  return (
    `复杂跨模块架构 / 棘手深层 Bug / 严苛算法边界：\`model: ${quotePromptJsonLiteral(complexM.modelName)}, thinkingOptionId: ${quotePromptJsonLiteral(maxOrBest(complexM))}\`（最高质量）；` +
    `中等功能实现 / 重构 / 写单测 / 常规排障：\`model: ${quotePromptJsonLiteral(codingM.modelName)}, thinkingOptionId: ${quotePromptJsonLiteral(qualityThinkingForMedium(codingM))}\`（质量优先，避免降档返工）；` +
    `确定性高的只读摸底 / 跨目录检索 / 简单机械修改：\`model: ${quotePromptJsonLiteral(fastM.modelName)}, thinkingOptionId: ${quotePromptJsonLiteral(highOrBest(fastM))}\`（质量有把握前提下提速）。` +
    `当前已启用模型：${modelSummary}，请按任务特性自主选用最匹配模型，某模型全源受限时可改选其他可用模型。`
  );
}

export function buildDispatchToolDescription(
  settings: OrchestratorSettingsValues,
  catalogContext?: DynamicPromptContext,
  allowedToolNames: readonly string[] = ORCHESTRATOR_TOOL_NAMES,
): string {
  const permission = settings.autoAccept ? "自动批准权限 (auto_accept)" : "按默认权限流确认";
  // Only point at dsh_pool_status when the session can actually call it.
  const availability = allowedToolNames.includes("dsh_pool_status")
    ? "当前各可用模型、供应商数量及支持档位以 dsh_pool_status 返回的 targetModel / effectiveThinkingOptionId / availableModels 为准；" +
      "可随时调用 dsh_pool_status 获取权威实时可用性（canDispatch / availableCount / availableSuppliers / availabilityReason），" +
      "派发前先看 canDispatch；"
    : "派发结果会返回目标模型、生效推理等级与可用性；";
  return (
    "将常规检索、编码实现、重构、排障或测试验证委托给低成本 DSH 子代理以节省主会话额度。" +
    `插件会按供应商健康度选源、自动匹配所选模型的最高合理推理等级（${permission}），在 429 限流或配额耗尽时自动切源；` +
    "DSH 配置的多个供应商额度充裕、无需顾虑调用费用，请根据任务复杂度自主传入可选 model 与 thinkingOptionId 选型（省略则自动使用默认模型及该模型最高推理档），优先保证质量，其次保证速度（宁可一次给足模型能力与思考深度，避免降档返工）。" +
    `分级选型参考：${buildDynamicModelSelectionTiers(catalogContext)}` +
    availability +
    "若明确指定的模型返回 all_exhausted，可改选其他可用模型，全源耗尽会返回 all_exhausted 并附 <nextResetAt> 作为预计自动恢复参考，此时由主会话直接接手。" +
    "请在 prompt 中写明清晰范围、约束、验收命令，以及要求汇报“修改了哪些文件 + 实际运行了什么验证命令与结果”。"
  );
}

export function buildFollowupToolDescription(_settings: OrchestratorSettingsValues): string {
  return (
    "对已结束的 DSH 任务（传入 jobId）发起验收返工或微调，优先复用原子代理上下文继续执行，" +
    "同时保留插件的自动切源、熔断保护与完成回调。" +
    "可按需传入可选 model / thinkingOptionId 调整该任务的模型与推理等级（省略则沿用原任务选型）；" +
    "无论复用还是切换子代理，新选型都会真实生效。DSH 供应商额度充裕、无需顾虑调用费用；返工时优先保证质量，其次保证速度、一次改对，必要时直接提高思考等级或切换更擅长该任务的模型。" +
    "建议同一任务最多返工 1~2 轮；若仍不达标或明显超出其能力，请由主会话直接接手。"
  );
}

export function buildCompletionNotificationBody(params: {
  title: string;
  jobId: string;
  childAgentId: string;
  supplier: string;
  attempts: number;
  followupCount?: number;
  summary: string;
  reconciled?: boolean;
}): string {
  const followupCount = params.followupCount ?? 0;
  const safeSupplier = sanitizePromptConfigText(params.supplier);
  const header = [
    params.reconciled ? "对账补偿" : "",
    `任务：${params.title}`,
    `jobId：${params.jobId}`,
    `子代理：${params.childAgentId}`,
    `供应商：${safeSupplier}`,
    `尝试次数：${params.attempts}`,
    followupCount > 0 ? `返工轮次：${followupCount}` : "",
  ].filter(Boolean);

  const summary = params.summary
    ? `\n--- 子代理输出摘要 ---\n${params.summary}`
    : "\n（未在时间线中找到文本摘要，可按需读取该子代理输出或检查工作区变更。）";

  const acceptance =
    followupCount >= 2
      ? `\n[验收提示] 该任务已返工 ${followupCount} 轮（jobId: ${params.jobId}）。请务必核查真实文件改动（如 git diff）与测试证据；若仍不满足要求，建议由主会话直接接手完成，不再继续追加返工。`
      : `\n[验收提示] 请核查真实文件改动（如 git diff）或测试命令结果后再向用户交付；若有明确偏差，可调用 dsh_followup(jobId="${params.jobId}") 复用原上下文返工（建议最多 1~2 轮），超出其能力则由主会话直接接手。`;

  return `[dsh-orchestrator] DSH 子任务已完成（${header.join(" | ")}）。${summary}${acceptance}`;
}

interface DelegationTier {
  title: string;
  direct: string;
  delegate: string;
  readThreshold: string;
  smallEdit: string;
}

const TIERS: Record<string, DelegationTier> = {
  cost_first: {
    title: "省额度优先",
    direct:
      "纯问答/架构讨论/方案评审；只需读 1~2 个文件即可答复的问题；单文件约 10~15 行以内的确定性小改；需要向用户追问澄清的回合。",
    delegate:
      "涉及读取 ≥ 3 个文件或跨目录检索、多文件或中等以上功能实现/重构/常规 bug 修复、编写并运行测试、批处理修改、多路不冲突并行调研。",
    readThreshold: "≥ 3 个文件",
    smallEdit: "单文件约 10~15 行以内确定性小改",
  },
  balanced: {
    title: "均衡",
    direct:
      "纯问答/架构讨论/方案评审；只需读 1~4 个文件即可定位的问题；单文件约 30~50 行以内的确定性修改；需要向用户追问澄清的回合。",
    delegate:
      "预计读取 ≥ 5 个文件或跨目录检索、多文件功能实现/重构/常规排障、编写与运行单元测试、批处理改动、多路并行摸底。",
    readThreshold: "≥ 5 个文件",
    smallEdit: "单文件约 30~50 行以内确定性修改",
  },
  heavy_only: {
    title: "仅重型拆分",
    direct:
      "问答讨论、只读 1~4 个文件的常规排查、单文件中小幅修改（约 30~50 行以内）及需向用户澄清的问题。",
    delegate:
      "需要先独立规划/拆解，且子任务耗上下文或耗工具轮次：大范围代码库审计（≥ 5 个文件）、独立模块开发与重构、编写并跑通测试套件、批处理修改、多路互不冲突并行调研。",
    readThreshold: "≥ 5 个文件",
    smallEdit: "单文件约 30~50 行以内修改",
  },
};

export function describeBuiltinSubagentTools(provider?: string): string {
  const base = typeof provider === "string" ? provider.trim().toLowerCase().split("/")[0] ?? "" : "";
  if (base === "antigravity" || base.startsWith("antigravity-")) {
    return "当前端内置的 `invoke_subagent`（`research`/`self`）等消耗主会话额度的原生子代理工具";
  }
  if (base === "codex" || base.startsWith("codex-")) {
    return "当前端内置的 `spawn_agent` 等消耗主会话额度的 Codex 原生子代理工具";
  }
  if (base === "claude" || base.startsWith("claude-")) {
    return "当前端内置的 `Agent` / `Task` 等消耗主会话额度的 Claude 原生子代理工具";
  }
  if (base === "opencode" || base.startsWith("opencode-")) {
    return "当前端内置的 `subagent` / `task` 等消耗主会话额度的 OpenCode 原生子代理工具";
  }
  return "当前客户端内置的消耗主会话额度的原生子代理/委派工具（如 `invoke_subagent`、`spawn_agent`、`Agent`/`Task`、`subagent`/`task` 等）";
}

/**
 * Builds the orchestration system prompt. `allowedToolNames` is the set of orchestrator
 * tools the session can actually call; every section only describes those, so the prompt
 * never steers the model toward a tool blocked for this open. With the default (all three
 * tools) the output is byte-identical to the historical prompt.
 */
export function buildOrchestratorPrompt(
  settings: OrchestratorSettingsValues,
  provider?: string,
  catalogContext?: DynamicPromptContext,
  allowedToolNames: readonly string[] = ORCHESTRATOR_TOOL_NAMES,
): string {
  const tier = TIERS[settings.delegationMode] ?? TIERS.cost_first!;
  const permission = settings.autoAccept ? "自动批准权限" : "按默认权限确认";
  const allowed = new Set(allowedToolNames);
  const canDispatch = allowed.has("dsh_dispatch");
  const canFollowup = allowed.has("dsh_followup");
  const canCheckPool = allowed.has("dsh_pool_status");

  // Without the delegation tool the collaboration spec would only steer the model toward a
  // tool it cannot call; say so and describe only what the remaining tools can do.
  if (!canDispatch) {
    const remaining = [
      canFollowup ? "`dsh_followup`（仅对会话中已有 `jobId` 的 DSH 任务发起验收返工）" : "",
      canCheckPool ? "`dsh_pool_status`（查看 DSH 供应商熔断池与可用模型状态）" : "",
    ].filter(Boolean);
    return [
      `【DSH 多 Agent 协作规范（当前模式：${tier.title}）】`,
      "当前会话的策略未开放 DSH 委派工具，无法委派新的 DSH 子任务；调研与实现全部由主会话直接完成，不要尝试委派。"
        + (remaining.length ? `当前仍可用：${remaining.join("、")}。` : ""),
    ].join("\n");
  }

  const channel = canFollowup ? "`dsh_dispatch` / `dsh_followup`" : "`dsh_dispatch`";
  const rework = canFollowup
    ? "功能偏差或测试未过，调用 `dsh_followup`（实际工具名如 `mcp_paseo_dsh_followup`，传入 `jobId`）复用原上下文返工（同一任务建议最多 1~2 轮）；反复改不对或超出其能力时，立即由主会话直接接手。"
    : "功能偏差或测试未过时不要重复派发同一任务，由主会话直接接手修正。";
  const poolCheck = canCheckPool
    ? "`dsh_pool_status` 是权威实时检查（默认强制刷新供应商目录，可用 `refreshModels: false` 复用缓存）：根据其返回的 `canDispatch`（以及 `availableCount` / `availableSuppliers` / `availabilityReason` / `availableModels`）判断当前是否可调用 DSH，不要仅凭历史印象猜测。"
    : "DSH 可用性以 `dsh_dispatch` 的返回为准：派发前无需额外检查，返回 `all_exhausted` 即表示当前不可用。";
  const recheck = canCheckPool
    ? "后续新任务需要委托前请先调用 `dsh_pool_status()` 检查 `canDispatch`：`true` 则正常派发，`false` 则主会话直接处理。"
    : "后续新任务可直接再次尝试派发，并按其返回判断是否可用。";
  const modelSource = canCheckPool ? "从 `dsh_pool_status` 返回的 `availableModels` " : "";

  return [
    `【DSH 多 Agent 协作规范（当前模式：${tier.title}）】`,
    `1. 分工原则：主会话模型能力强但额度有限、单价高；这里省的是主会话高单价额度。DSH 子代理是低成本执行代理，其本身额度充裕、无需顾虑调用费用。目标是在保证正确性的前提下，把耗上下文、耗工具轮次的调研与执行尽量委托出去，主会话专注理解意图、架构规划、验收把关与疑难兜底。为子代理选型时只按“优先保证质量，其次保证速度”决策。`,
    `2. 触发分界线：\n   - 主会话直接做：${tier.direct}\n   - 默认优先委托 \`dsh_dispatch\`（实际工具名如 \`mcp_paseo_dsh_dispatch\`）：${tier.delegate}`,
    `3. 工具选择：常规代码检索、源码摸底、独立实现与测试验证优先用 \`dsh_dispatch\`，不要优先使用${describeBuiltinSubagentTools(provider)}；后者只留给生图或确实需要主会话强推理/原生专用能力的子任务。`,
    `4. 规划/执行双阶段：\n   - 规划阶段（只读取证）：需要大范围阅读源码或日志（${tier.readThreshold}）时，直接调用 \`dsh_dispatch\` 派发只读摸底（明确严禁改文件，要求按“文件路径 + 行号 + 结论”精简回报），保护规划上下文。\n   - 执行阶段：${tier.smallEdit}由原生执行阶段直接改；中等及以上修改/新建功能/跑测试，必须在执行计划中写清“调用 \`dsh_dispatch\` 委派实施 + 完成后检查 diff 与测试验收”，禁止跳过委派自己逐个编辑。`,
    `5. 交接单与验收闭环（主会话对最终结果负责）：\n   - 派发 brief 写明：任务目标、目标文件/范围、约束边界、验收命令、“遇到歧义或阻塞立刻停手汇报不要瞎猜”，以及要求汇报“修改了哪些文件 + 实际运行了什么验证命令与结果”。\n   - 子代理回报后，主会话必须核查真实文件改动（如 \`git diff\`）或测试证据，不可轻信口头摘要。只有 1~5 行明显笔误可直接顺手修完；${rework}`,
    `6. 池状态与可用性检查：\n   - ${poolCheck}\n   - 严禁对 \`dsh\` / \`dsh-managed\` 手动调用 \`create_agent\`，也严禁直接用 \`send_agent_prompt\` 追问 DSH 子代理——必须通过 ${channel}，以按任务自动选定模型与推理等级、${permission}与自动切源。\n   - 成功派发后立即结束本轮等待自动唤醒，不要轮询；互不修改同一文件的并行任务可在同一轮连续派发后一起等回调。\n   - 一旦派发返回 \`status: "all_exhausted"\` 或收到全耗尽通知，**当前任务**立即交回主会话直接完成，不要死循环重试；由于用户随时可能增删改供应商或手动清熔断，**不要据此永久放弃 DSH**（\`<nextResetAt>\` 仅作为当前已熔断源的预计自动恢复参考）。${recheck}`,
    `7. 模型与推理等级自动决策（优先保证质量，其次保证速度、不计 DSH 成本）：DSH 配置的多个供应商额度充裕，无需顾虑调用费用；请由你根据任务复杂度在 ${channel} 中${modelSource}自主决策 \`model\` 与 \`thinkingOptionId\`（省略参数则自动回退默认模型并采用该模型支持的最高推理档）。分级选型参考：${buildDynamicModelSelectionTiers(catalogContext)} 宁可一次给足模型与思考档位避免返工，仅对确定性高的只读摸底/检索/机械修改才选用快速模型提速。若你明确指定的某模型返回 \`all_exhausted\`，可改选其他可用模型再试一次；若所有可用模型都耗尽，立即由主会话直接接手，不要死循环重试。`,
  ].join("\n");
}