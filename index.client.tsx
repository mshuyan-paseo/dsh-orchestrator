import type { PluginClientContext } from "@getpaseo/plugin/client";
import { OrchestratorSettingsScreen } from "./client/settings-screen";

const settingsId = "dsh-orchestrator";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: settingsId,
    title: "DSH 智能调度",
    icon: "Workflow",
    Component: OrchestratorSettingsScreen,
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
    removeSettings();
  };
}
