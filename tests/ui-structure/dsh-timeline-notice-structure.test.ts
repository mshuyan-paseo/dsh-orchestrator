/**
 * B-DSH-1 (#13453) G2 运行时结构场景：dsh-orchestrator.notice 单行提示条渲染器。
 * 用 react-test-renderer 真实渲染 client/timeline-notice.tsx（宿主 SDK/RN 由 canonical-v3
 * 忠实替身经 node-test-adapter 重定向），断言：
 *  - 单行紧凑提示条：单个 Text、numberOfLines=1、绝不嵌套 Pressable、结构卫生 clean；
 *  - 颜色全部来自 theme.colors 语义令牌（foregroundMuted），字号取 theme.fontSize.sm；
 *  - 桌面宽布局与移动 compact 布局均正确；暗色主题随语义令牌变化，无硬编码颜色；
 *  - 渲染器数据契约（DshTimelineNoticeSchema）拒绝非法载荷，kind/version 与注册常量一致。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { assertCleanStructure, renderStructure, unmountStructure, type JsonNode } from "../../scripts/ui-structure/structure-check.ts";
import { DshTimelineNoticeLine } from "../../client/timeline-notice.tsx";
import { DSH_TIMELINE_NOTICE_KIND, DSH_TIMELINE_NOTICE_VERSION, DshTimelineNoticeSchema, type DshTimelineNotice } from "../../shared/contracts.ts";

const lightTheme = {
  colors: {
    accent: "#00aa66", accentForeground: "#ffffff", border: "#333333",
    foreground: "#000000", foregroundMuted: "#666666", statusDanger: "#ff0000",
    statusSuccess: "#00aa00", statusWarning: "#ffaa00", surface0: "#ffffff",
    surface1: "#f5f5f5", surface2: "#eeeeee",
  },
  fontSize: { sm: 12, base: 14 },
} as any;

const darkTheme = {
  colors: { ...lightTheme.colors, foreground: "#eeeeee", foregroundMuted: "#999999", surface0: "#000000", surface1: "#111111", surface2: "#222222" },
  fontSize: { sm: 12, base: 14 },
} as any;

const notice: DshTimelineNotice = {
  event: "supplier_switch",
  summary: "供应商已切换：tp-a → tp-b（故障转移）",
  at: "2026-12-16T08:30:00.000Z",
  fromSupplier: "tp-a",
  toSupplier: "tp-b",
  reason: "failover",
};

function props(theme: any, compact: boolean, data: DshTimelineNotice = notice) {
  return {
    theme,
    host: { id: "host-1", label: "测试主机" },
    layout: { compact, platform: compact ? "ios" : "web" },
    agentId: "agent-1",
    item: { type: "plugin", kind: DSH_TIMELINE_NOTICE_KIND, version: DSH_TIMELINE_NOTICE_VERSION, data },
    timestamp: new Date(data.at),
  } as any;
}

function textsOf(node: JsonNode | Array<JsonNode | string> | string | null, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

function flattenStyle(style: any): any {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flattenStyle));
  return style;
}

test("notice: 桌面宽布局渲染单行提示条（单 Text、numberOfLines=1、语义色、结构 clean）", async () => {
  const renderer = await renderStructure(h(DshTimelineNoticeLine, props(lightTheme, false)));
  const tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  assert.equal(tree.type, "View");
  const texts = renderer.root.findAll((n: any) => n.type === "Text");
  assert.equal(texts.length, 1, "紧凑单行：只有一个 Text");
  assert.equal(texts[0]!.props.numberOfLines, 1, "绝不换行撑高流式消息");
  assert.equal(flattenStyle(texts[0]!.props.style).color, lightTheme.colors.foregroundMuted);
  assert.equal(flattenStyle(texts[0]!.props.style).fontSize, 12);
  assert.ok(textsOf(tree).includes(notice.summary));
  assert.equal(tree.props.accessibilityLabel, notice.summary, "读屏可达");
  assert.equal(renderer.root.findAll((n: any) => n.type === "Pressable").length, 0, "提示条无交互，不嵌套 Pressable");
  const rowStyle = flattenStyle(tree.props.style);
  assert.equal(rowStyle.flexDirection, "row");
  assert.equal(rowStyle.paddingHorizontal, 12);
  await unmountStructure(renderer);
});

test("notice: 移动 compact 布局收窄内边距且保持单行", async () => {
  const renderer = await renderStructure(h(DshTimelineNoticeLine, props(lightTheme, true)));
  const tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  assert.equal(flattenStyle(tree.props.style).paddingHorizontal, 8);
  const texts = renderer.root.findAll((n: any) => n.type === "Text");
  assert.equal(texts.length, 1);
  assert.equal(texts[0]!.props.numberOfLines, 1);
  await unmountStructure(renderer);
});

test("notice: 暗色主题随语义令牌变化，无硬编码颜色", async () => {
  const renderer = await renderStructure(h(DshTimelineNoticeLine, props(darkTheme, false)));
  const tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  const texts = renderer.root.findAll((n: any) => n.type === "Text");
  assert.equal(flattenStyle(texts[0]!.props.style).color, darkTheme.colors.foregroundMuted);
  await unmountStructure(renderer);
});

test("notice: 续跑事件与超长摘要仍渲染为单行", async () => {
  const resume: DshTimelineNotice = {
    event: "auto_resume",
    summary: `已自动续跑（当前供应商：${"tp-".repeat(60)}）`,
    at: "2026-12-16T08:31:00.000Z",
    supplier: "tp-a",
  };
  const renderer = await renderStructure(h(DshTimelineNoticeLine, props(lightTheme, true, resume)));
  const tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  const texts = renderer.root.findAll((n: any) => n.type === "Text");
  assert.equal(texts.length, 1);
  assert.equal(texts[0]!.props.numberOfLines, 1);
  assert.ok(textsOf(tree).some((text) => text.startsWith("已自动续跑")));
  await unmountStructure(renderer);
});

test("notice: 数据契约拒绝非法载荷，kind/version 与注册常量一致", () => {
  assert.equal(DSH_TIMELINE_NOTICE_KIND, "dsh-orchestrator.notice");
  assert.equal(DSH_TIMELINE_NOTICE_VERSION, 1);
  assert.equal(DshTimelineNoticeSchema.safeParse(notice).success, true);
  assert.equal(DshTimelineNoticeSchema.safeParse({ ...notice, event: "unknown" }).success, false);
  assert.equal(DshTimelineNoticeSchema.safeParse({ ...notice, summary: "" }).success, false);
  assert.equal(DshTimelineNoticeSchema.safeParse({ ...notice, at: "" }).success, false);
  const { summary: _summary, ...missing } = notice;
  assert.equal(DshTimelineNoticeSchema.safeParse(missing).success, false);
});