import type { PluginSessionOpenCapabilities } from "@getpaseo/plugin/server";
import type { AvailableModel } from "../shared/contracts.ts";
import type { RoutingRoles } from "../shared/suppliers.ts";
import { compareDeepSeekModelNames, isDeepSeekModelName } from "../shared/suppliers.ts";
import { SCHEDULING_DISPATCH_DEFAULT_SEMANTICS, SCHEDULING_THINKING_TIERS, type OrchestratorSettingsValues } from "../shared/settings.ts";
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

/**
 * 派单 166（R65）难题升级口径：默认仍固定 DeepSeek，唯一程序化换模型通道是经程序核验的升级，
 * 不恢复 AI 自由选模型。千问 max 从实时目录解析，不写死带日期的型号名；升级链不含 GLM；
 * 千问之后再不行由主会话接手（有跨主机规则时转标准 Gemini Neon），不再换第三个 DSH 模型。
 */
const SCHEDULING_ESCALATION_EXCEPTION =
  "唯一程序化换模型例外是难题升级：原 DeepSeek 任务属于当前会话、已结束且目标为 DeepSeek，并在实时目录该模型实际声明的最高档上正常结束至少两轮（首轮或返工都算；限流、断网、取消、报错轮次不计）且从未升级过时，可在 dsh_dispatch 传 escalateFromJobId 与 escalationReason（1～500 字，写明换模型原因），由程序核验后新建会话升级到实时目录最新千问 max（qwen<版本>-max，多版本取最新；省略推理档仍默认 high）。任一条件不满足返回 escalation_rejected 并写明缺项，目录没有千问 max 返回 escalation_unavailable；两者均不创建任务、不回落 DeepSeek。升级链只含千问 max，不含 GLM；升级任务钉定同一千问型号，返工仍只调推理等级；其全部供应商耗尽或返工两轮仍不达标时由主会话接手，不再换第三个 DSH 模型（有跨主机规则时按规则转 Gemini Neon）。";

/**
 * 派单 141 / 154-A：调度模型由程序固定为 DeepSeek，提示词只提供“当前实时解析到哪个 DeepSeek 模型、
 * 它实际声明了哪些推理档位”以及两仓共用的分级文字。绝不列其他模型的擅长项，也不引导 AI
 * 自选/改选模型；模型名来自实时目录并做单行清洗，不含写死的日期后缀。
 * `dispatchEntry` 仅在 dsh_dispatch 派发的提示词/工具描述上传 true，用来追加派发入口专属的
 * 省略默认 high 语义；dsh_followup 与跨主机主控（手动 create_agent）不经过该默认语义。
 */
function buildSchedulingGuidance(context?: DynamicPromptContext, options: { dispatchEntry?: boolean } = {}): string {
  const dispatchDefault = options.dispatchEntry ? SCHEDULING_DISPATCH_DEFAULT_SEMANTICS : "";
  const decisionPolicy = `推理等级由你根据任务复杂度自主决定（只决定 \`thinkingOptionId\`，不选择模型）：${SCHEDULING_THINKING_TIERS}${dispatchDefault}`;
  const models = context?.availableModels;
  const deepSeekModels = (models ?? [])
    .filter((model) => isDeepSeekModelName(model.modelName))
    .slice()
    .sort((left, right) => compareDeepSeekModelNames(left.modelName, right.modelName));
  const fixed =
    "调度模型固定为 DeepSeek（默认，由插件从实时模型目录解析：设置中指定了可用 DeepSeek 时优先使用，否则自动取最新版本，不写死带日期的模型名）。通常你只决定推理等级，不选择也不能改选模型；旧调用若传入 model 会被忽略且不会报错，返回值会写明实际使用的模型。" +
    SCHEDULING_ESCALATION_EXCEPTION;
  if (!models || models.length === 0) {
    return `${fixed}具体模型以派发时的实时目录为准。${decisionPolicy}`;
  }
  if (deepSeekModels.length === 0) {
    return `${fixed}当前实时目录未发现可用的 DeepSeek 模型：派发会返回 \`no_models\`，不会改用其他模型，请由主会话直接接手。${decisionPolicy}`;
  }
  const preferred = context?.routingRoles?.schedulingModel?.trim() ?? "";
  const chosen =
    deepSeekModels.find((model) => model.modelName === preferred) ??
    deepSeekModels.find((model) => model.modelName.toLowerCase() === preferred.toLowerCase()) ??
    deepSeekModels[0]!;
  const safeName = sanitizePromptConfigText(chosen.modelName);
  const safeLevels = chosen.thinkingOptionIds.map(sanitizePromptConfigText).filter(Boolean);
  const levelText = safeLevels.length ? safeLevels.join("/") : "以模型实际声明为准";
  const sourceText = preferred && isDeepSeekModelName(preferred)
    ? chosen.modelName.toLowerCase() === preferred.toLowerCase()
      ? "已采用设置指定的可用 DeepSeek"
      : "设置指定的 DeepSeek 当前不可用，已自动取实时目录最新版本"
    : "未指定时自动取实时目录最新版本";
  return `${fixed}当前实时解析到 \`${safeName}\`（${chosen.suppliers.length} 个供应商，已声明推理档位：${levelText}；${sourceText}）。${decisionPolicy}`;
}

export function buildDispatchToolDescription(
  settings: OrchestratorSettingsValues,
  catalogContext?: DynamicPromptContext,
  allowedToolNames: readonly string[] = ORCHESTRATOR_TOOL_NAMES,
): string {
  const permission = settings.autoAccept ? "自动批准权限 (auto_accept)" : "按默认权限流确认";
  // Only point at dsh_pool_status when the session can actually call it.
  const availability = allowedToolNames.includes("dsh_pool_status")
    ? "默认 DeepSeek 调度模型、已声明档位与各供应商健康状态以 dsh_pool_status 返回的 targetModel / effectiveThinkingOptionId / suppliers 为准（升级任务的钉定千问型号、原因与结局见 recentJobs 的 escalation / rounds / status）；" +
      "可随时调用 dsh_pool_status 获取权威实时可用性（canDispatch / availableCount / availableSuppliers / availabilityReason），派发前先看 canDispatch；"
    : "派发结果会写明实际使用的 DeepSeek 模型、生效推理等级与可用性；";
  return (
    "将常规检索、编码实现、重构、排障或测试验证委托给 DSH 子代理以节省主会话额度。" +
    `${buildSchedulingGuidance(catalogContext, { dispatchEntry: true })}` +
    `插件会按供应商健康度与优先级为同一模型选源（${permission}），在 429 限流或配额耗尽时只在同一 DeepSeek 模型（升级任务则只在同一钉定千问型号）的其他可用供应商间自动切源。` +
    "DSH 的 DeepSeek 供应商额度充裕、无需顾虑调用费用，你只需根据任务复杂度选择 thinkingOptionId：宁可一次给足推理深度避免降档返工，但不要一律拉满。" +
    availability +
    "若该模型的全部供应商耗尽会返回 all_exhausted 并附 <nextResetAt> 作为预计自动恢复参考；在本机经 dsh_dispatch 派发的任务中此时必须由主会话直接接手，绝不改选其他模型；升级后的千问 max 任务全部供应商耗尽时同样交回主会话，不再换第三个 DSH 模型（若当前会话同时带有跨主机主控规则，跨主机主控用 create_agent 派往其他主机的会话及全部耗尽后的降级按跨主机主控规则执行，升级任务按规则转标准 Gemini Neon）。" +
    "请在 prompt 中写明清晰范围、约束、验收命令，以及要求汇报“修改了哪些文件 + 实际运行了什么验证命令与结果”。"
  );
}

export function buildFollowupToolDescription(_settings: OrchestratorSettingsValues): string {
  return (
    "对已结束的 DSH 任务（传入 jobId）发起验收返工或微调，优先复用原子代理上下文继续执行，" +
    "同时保留插件的自动切源、熔断保护与完成回调。" +
    "调度模型同样固定为 DeepSeek（默认；实时目录解析，设置指定可用 DeepSeek 时优先，否则取最新版本）。dsh_followup 不接受 model 选择：旧调用传入的 model 会被忽略且不会报错，返回值写明实际使用的模型。" +
    `返工只能调整推理等级：可按需传入 \`thinkingOptionId\` 提高该任务的等级，省略则沿用原任务等级（旧任务缺失/auto 时默认 high）。${SCHEDULING_THINKING_TIERS}` +
    "对普通 DeepSeek 任务返工只提高推理等级、不更换模型；已升级的千问 max 任务钉定同一千问型号，返工只调整档位、不漂移也不换第三个 DSH 模型（目录下架或全部供应商耗尽时明确失败并由主会话接手）。" +
    "难题升级只能通过 dsh_dispatch 传 escalateFromJobId 与 escalationReason 新建会话来换模型，不能靠 dsh_followup 换模型；已是该模型最高档仍不达标时，由主会话重审方案、按规则升级或直接接手，不要反复同配硬磨。" +
    "建议同一任务最多返工 1~2 轮。"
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
  const escalationGuide =
    "若原 DeepSeek 任务已在实时目录该模型实际声明的最高档上正常结束至少两轮仍未完成主体，不要继续同配硬磨：主会话先重审派单是否过大、设计是否不够细并细化派单，再用 `dsh_dispatch` 传 `escalateFromJobId` 与 `escalationReason`（1～500 字，写明换模型原因），由程序核验后新建会话升级到实时目录最新千问 max（`qwen<版本>-max`，不含 GLM）；不满足条件会返回 `escalation_rejected` 或 `escalation_unavailable` 并说明缺项，不会回落 DeepSeek。升级任务复用原会话返工时仍钉定同一千问型号、只调整 `thinkingOptionId`；千问全部供应商耗尽或返工两轮仍不达标时由主会话接手（有跨主机规则时按规则转标准 Gemini Neon），不再换第三个 DSH 模型。";
  const rework = canFollowup
    ? `功能偏差或测试未过，调用 \`dsh_followup\`（实际工具名如 \`mcp_paseo_dsh_followup\`，传入 \`jobId\`）复用原上下文返工（同一任务建议最多 1~2 轮）；返工升级只提高 \`thinkingOptionId\`，不更换模型。${escalationGuide}`
    : `功能偏差或测试未过时不要重复派发同一任务，由主会话直接接手修正。${escalationGuide}`;
  const poolCheck = canCheckPool
    ? "`dsh_pool_status` 是权威实时检查（默认强制刷新供应商目录，可用 `refreshModels: false` 复用缓存）：根据其返回的 `canDispatch`（以及 `availableCount` / `availableSuppliers` / `availabilityReason` / `availableModels`）判断当前是否可调用 DSH，不要仅凭历史印象猜测。"
    : "DSH 可用性以 `dsh_dispatch` 的返回为准：派发前无需额外检查，返回 `all_exhausted` 即表示当前不可用。";
  const recheck = canCheckPool
    ? "后续新任务需要委托前请先调用 `dsh_pool_status()` 检查 `canDispatch`：`true` 则正常派发，`false` 则主会话直接处理。"
    : "后续新任务可直接再次尝试派发，并按其返回判断是否可用。";
  const upgradePoolNote = canCheckPool
    ? "\n   - 升级后的千问 max 任务钉定同一型号：全部供应商耗尽或返工两轮仍不达标时交回主会话（有跨主机规则时按规则转标准 Gemini Neon），不再换第三个 DSH 模型；可在 `dsh_pool_status` 的近期记录查看升级来源、原因、结局与逐轮等级/结局。"
    : "\n   - 升级后的千问 max 任务钉定同一型号：全部供应商耗尽或返工两轮仍不达标时交回主会话（有跨主机规则时按规则转标准 Gemini Neon），不再换第三个 DSH 模型。";
  return [
    `【DSH 多 Agent 协作规范（当前模式：${tier.title}）】`,
    `1. 分工原则：主会话模型能力强但额度有限、单价高；这里省的是主会话高单价额度。DSH 子代理是低成本执行代理，其本身额度充裕、无需顾虑调用费用。目标是在保证正确性的前提下，把耗上下文、耗工具轮次的调研与执行尽量委托出去，主会话专注理解意图、架构规划、验收把关与疑难兜底。DSH 调度模型固定为 DeepSeek（默认，由插件按实时目录锁定）；主会话通常只需按任务复杂度决定推理等级（见第 7 条），唯一程序化换模型例外是第 5、7 条所述难题升级（由程序核验后新建会话改用实时目录最新千问 max，不含 GLM）。`,
    `2. 触发分界线：\n   - 主会话直接做：${tier.direct}\n   - 默认优先委托 \`dsh_dispatch\`（实际工具名如 \`mcp_paseo_dsh_dispatch\`）：${tier.delegate}`,
    `3. 工具选择：常规代码检索、源码摸底、独立实现与测试验证优先用 \`dsh_dispatch\`，不要优先使用${describeBuiltinSubagentTools(provider)}；后者只留给生图或确实需要主会话强推理/原生专用能力的子任务。`,
    `4. 规划/执行双阶段：\n   - 规划阶段（只读取证）：需要大范围阅读源码或日志（${tier.readThreshold}）时，直接调用 \`dsh_dispatch\` 派发只读摸底（明确严禁改文件，要求按“文件路径 + 行号 + 结论”精简回报），保护规划上下文。\n   - 执行阶段：${tier.smallEdit}由原生执行阶段直接改；中等及以上修改/新建功能/跑测试，必须在执行计划中写清“调用 \`dsh_dispatch\` 委派实施 + 完成后检查 diff 与测试验收”，禁止跳过委派自己逐个编辑。`,
    `5. 交接单与验收闭环（主会话对最终结果负责）：\n   - 派发 brief 写明：任务目标、目标文件/范围、约束边界、验收命令、“遇到歧义或阻塞立刻停手汇报不要瞎猜”，以及要求汇报“修改了哪些文件 + 实际运行了什么验证命令与结果”。\n   - 子代理回报后，主会话必须核查真实文件改动（如 \`git diff\`）或测试证据，不可轻信口头摘要。只有 1~5 行明显笔误可直接顺手修完；${rework}`,
    `6. 池状态与可用性检查（以下第 6、7 条约束只针对本机、经本插件 \`dsh_dispatch\` 派发的本机任务（含其返工）；若会话同时带有跨主机主控规则，用 \`create_agent\` 派往其他主机的会话及全部耗尽后的降级按跨主机主控规则执行）：\n   - ${poolCheck}\n   - 在本机经本插件调度 DSH 的任务中，严禁对 \`dsh\` / \`dsh-managed\` 手动调用 \`create_agent\`，也严禁直接用 \`send_agent_prompt\` 追问由本插件派出的 DSH 子代理——本机调度必须通过 ${channel}，由插件自动锁定 DeepSeek 调度模型、按任务选择推理等级、${permission}与自动切源。\n   - 成功派发后立即结束本轮等待自动唤醒，不要轮询；互不修改同一文件的并行任务可在同一轮连续派发后一起等回调。\n   - 本机 ${channel} 一旦返回 \`status: "all_exhausted"\` 或 \`status: "no_models"\`（本机目录没有可用 DeepSeek，或其全部供应商耗尽）或收到全耗尽通知，**当前本机任务**立即交回主会话直接完成，不要死循环重试，也绝不改用其他模型；由于用户随时可能增删改供应商或手动清熔断，**不要据此永久放弃 DSH**（\`<nextResetAt>\` 仅作为当前已熔断源的预计自动恢复参考）。若当前会话同时带有跨主机主控规则，本插件的本机约束不覆盖跨主机主控：主控用 \`create_agent\` 派往其他主机的 \`dsh-managed\` 执行会话，以及本机 DSH 不可用/无可用 DeepSeek/全部供应商耗尽后的降级，均按跨主机主控规则执行（包括按跨主机主控规则降级到其指定的备选执行器）。${recheck}${upgradePoolNote}`,
    `7. 推理等级自主决策（仅适用于本机、经本插件 \`dsh_dispatch\` 派发的本机任务（含其返工）；调度模型默认固定为 DeepSeek，只按任务选档位；唯一换模型例外是程序核验的难题升级）：${buildSchedulingGuidance(catalogContext, { dispatchEntry: true })} DSH 的 DeepSeek 供应商额度充裕、无需顾虑调用费用；宁可一次给足推理档位避免返工，但不要一律拉满，拿不准用 high。若本机经 ${channel} 派发或返工返回 \`all_exhausted\`（该任务钉定模型——DeepSeek 或升级后的千问 max——的全部供应商均已熔断或耗尽）或 \`no_models\`（实时目录没有可用 DeepSeek），该本机任务立即由主会话直接接手，绝不改选其他模型，也不要死循环重试；升级后的千问 max 任务全部供应商耗尽或返工两轮仍不达标时同样由主会话直接接手（有跨主机规则时按规则转标准 Gemini Neon），不再换第三个 DSH 模型。若当前会话同时带有跨主机主控规则，本插件的约束不覆盖跨主机主控：用 \`create_agent\` 派往其他主机的 \`dsh-managed\` 执行会话及其推理等级按跨主机主控规则执行，本机 DSH 不可用/该 DeepSeek 全部供应商耗尽后的降级也按跨主机主控规则执行（包括按跨主机主控规则降级到其指定的备选执行器）。`,
  ].join("\n");
}
