/**
 * B-DSH-1 (#13453) G2 运行时结构场景：notice 单行提示条渲染器（kind 为裸小写连字符标识）。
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
import contribute from "../../index.client.tsx";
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
  assert.equal(DSH_TIMELINE_NOTICE_KIND, "notice");
  assert.ok(/^[a-z][a-z0-9-]*$/.test(DSH_TIMELINE_NOTICE_KIND), "kind 必须满足客户端加载器 /^[a-z][a-z0-9-]*$/ 校验");
  assert.equal(DSH_TIMELINE_NOTICE_VERSION, 1);
  assert.equal(DshTimelineNoticeSchema.safeParse(notice).success, true);
  assert.equal(DshTimelineNoticeSchema.safeParse({ ...notice, event: "unknown" }).success, false);
  assert.equal(DshTimelineNoticeSchema.safeParse({ ...notice, summary: "" }).success, false);
  assert.equal(DshTimelineNoticeSchema.safeParse({ ...notice, at: "" }).success, false);
  const { summary: _summary, ...missing } = notice;
  assert.equal(DshTimelineNoticeSchema.safeParse(missing).success, false);
});

// R18 真实入口回归：按 Paseo 0.21.5 web-ui module 878 的注册校验规则构造严格客户端，
// 直接执行 index.client.tsx 的默认导出 contribute(strictClient)，验证 v0.9.1 注册完全通过且正常清理。
function makeStrictClient() {
  const BARE = /^[a-z][a-z0-9-]*$/;
  const k = (value: string, label: string) => { const n = value.trim(); if (!BARE.test(n)) throw new Error(`Invalid ${label}: ${value}`); return n; };
  const registered = { settings: new Set<string>(), renderer: new Set<string>(), command: new Set<string>() };
  const client = {
    addSettingsScreen(e: any) {
      const id = k(e.id, "settings screen id");
      if (registered.settings.has(id)) throw new Error(`Duplicate settings screen: ${id}`);
      if (typeof e.title !== "string" || !e.title.trim()) throw new Error(`Invalid settings screen: ${id}`);
      registered.settings.add(id);
      return () => registered.settings.delete(id);
    },
    addTimelineRenderer(e: any) {
      const kind = k(e.kind, "timeline renderer kind");
      if (!Number.isInteger(e.version) || e.version < 1) throw new Error(`Timeline renderer ${kind} has invalid version`);
      const key = `${kind}/${e.version}`;
      if (registered.renderer.has(key)) throw new Error(`Duplicate timeline renderer: ${key}`);
      if (!e.schema || typeof e.schema.safeParse !== "function") throw new Error(`Timeline renderer ${key} has no schema`);
      if (typeof e.Component !== "function") throw new Error(`Timeline renderer ${key} is not a component`);
      registered.renderer.add(key);
      return () => registered.renderer.delete(key);
    },
    addCommandCenterItem(e: any) {
      const id = k(e.id, "Command Center item id");
      if (registered.command.has(id)) throw new Error(`Duplicate Command Center item: ${id}`);
      if (!("action" in e)) {
        if (typeof e.title !== "string" || !e.title.trim()) throw new Error(`Command Center item ${id} has no title`);
        if (!["global", "workspace", "agent"].includes(e.context)) throw new Error(`Command Center item ${id} has invalid context`);
        if (typeof e.onSelect !== "function") throw new Error(`Command Center item ${id} has no callback`);
      }
      registered.command.add(id);
      return () => registered.command.delete(id);
    },
  };
  return { client, registered };
}

test("notice: 真实入口 contribute(strictClient) 注册完全通过并正常清理（v0.9.1）", () => {
  const { client, registered } = makeStrictClient();
  const cleanup = contribute(client as any);
  assert.equal(typeof cleanup, "function", "contribute 必须同步返回 cleanup 函数");
  assert.ok(registered.settings.has("dsh-orchestrator"), "设置屏注册成功");
  assert.ok(registered.renderer.has("notice/1"), "时间线渲染器以裸 kind notice 注册成功");
  assert.ok(registered.command.has("open-dsh-orchestrator"), "Command Center 项注册成功");
  cleanup();
  assert.equal(registered.settings.size, 0, "清理后设置屏已移除");
  assert.equal(registered.renderer.size, 0, "清理后渲染器已移除");
  assert.equal(registered.command.size, 0, "清理后 Command Center 项已移除");
});

test("notice: 反例——含点号 kind 被严格校验拒绝（module 878 规则）", () => {
  const { client } = makeStrictClient();
  assert.throws(
    () => client.addTimelineRenderer({ kind: "dsh-orchestrator.notice", version: 1, schema: DshTimelineNoticeSchema, Component: DshTimelineNoticeLine }),
    /Invalid timeline renderer kind: dsh-orchestrator\.notice/,
  );
});
