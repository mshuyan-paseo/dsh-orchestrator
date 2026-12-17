import type { PluginClientContext } from "@getpaseo/plugin/client";
import { OrchestratorSettingsScreen } from "./client/settings-screen";
import { DshTimelineNoticeLine } from "./client/timeline-notice";
import { DSH_TIMELINE_NOTICE_KIND, DSH_TIMELINE_NOTICE_VERSION, DshTimelineNoticeSchema } from "./shared/contracts";

const settingsId = "dsh-orchestrator";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: settingsId,
    title: "DSH 智能调度",
    icon: "Workflow",
    Component: OrchestratorSettingsScreen,
  });

  // B-DSH-1 (#13453): 托管会话流中切换/续跑的单行提示条渲染器（官方 addTimelineRenderer，
  // 仅匹配本插件 kind/version，绝不触碰内置流式消息）。
  const removeNoticeRenderer = client.addTimelineRenderer({
    kind: DSH_TIMELINE_NOTICE_KIND,
    version: DSH_TIMELINE_NOTICE_VERSION,
    schema: DshTimelineNoticeSchema,
    Component: DshTimelineNoticeLine,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-dsh-orchestrator",
    title: "DSH 智能调度设置",
    icon: "Workflow",
    context: "global",
    keywords: ["dsh", "deepseek", "qwen", "glm", "模型", "熔断", "调度", "failover"],
    onSelect: ({ openSettings }) => {
      openSettings(settingsId);
    },
  });

  return () => {
    removeCommand();
    removeNoticeRenderer();
    removeSettings();
  };
}
