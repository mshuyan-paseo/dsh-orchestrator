import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { DshTimelineNotice } from "../shared/contracts";

/**
 * B-DSH-1 (#13453): compact single-line notice bar for a managed session's mid-stream
 * supplier switch / auto-resume. Renders ONLY this plugin's `notice` item kind (the outer
 * timeline item already carries pluginId "dsh-orchestrator"; the loader requires a bare
 * lowercase-hyphen kind); built-in streaming messages are untouched (the host merges assistant chunks across
 * plugin items). Colors come from theme semantic tokens so light/dark and mobile/desktop
 * all stay readable; the line never wraps (numberOfLines=1) and never pushes the stream.
 */
export function DshTimelineNoticeLine({ item, theme, layout }: PluginTimelineItemProps<DshTimelineNotice>) {
  const fontSize = theme.fontSize?.sm ?? 12;
  return (
    <View
      accessibilityLabel={item.data.summary}
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 2,
        paddingHorizontal: layout.compact ? 8 : 12,
      }}
    >
      <Text
        numberOfLines={1}
        style={{ color: theme.colors.foregroundMuted, fontSize, flexShrink: 1 }}
      >
        {item.data.summary}
      </Text>
    </View>
  );
}
