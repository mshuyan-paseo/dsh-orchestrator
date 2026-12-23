// 派单 166（R65）：实时目录中千问 max 的独立片段识别与版本选择。
import assert from "node:assert/strict";
import test from "node:test";
import { resolveEscalationModel, type RawProviderModel } from "../server/models.ts";
import { isQwenMaxModelName } from "../shared/suppliers.ts";

function entry(supplier: string, modelName: string): RawProviderModel {
  return { id: JSON.stringify([supplier, modelName]), label: modelName, metadata: { group: supplier }, thinkingOptions: [{ id: "high" }] };
}

test("R65: qwen<版本>-max 型号识别正例（大小写、供应商路径前缀、日期后缀）", () => {
  const positives = [
    "qwen4-max",
    "QWEN4-MAX",
    "Qwen3-Max",
    "qwen3.5-max",
    "qwen4.1-max",
    "qwen4-max-20260101",
    "qwen4-max_20260101",
    "qwen4-max-2026-01-01",
    "qwen4-max-2026-1-1",
    "Qwen3-Max-2025-09-23",
    "qwen4-max-2026-01",
    "qwen4-max-2026",
    "dashscope/qwen4-max",
    "siliconflow/qwen4-max-20260101",
    "openrouter:qwen4-max-2026-01-01",
    "alibaba/qwen4-max",
    "vendor_qwen4-max",
    "vendor-qwen4-max",
    "  qwen4-max  ",
  ];
  for (const name of positives) {
    assert.equal(isQwenMaxModelName(name), true, `应识别为千问 max：${JSON.stringify(name)}`);
  }
});

test("R65: qwen<版本>-max 型号识别反例（qwen-plus、notqwen4-max、qwen4-maxi、非日期后缀）", () => {
  const negatives = [
    "",
    "qwen",
    "qwen-plus",
    "qwen4-plus",
    "qwen-max",
    "qwen4max",
    "qwen4-maxi",
    "qwen4-max2",
    "qwen4-maxx",
    "notqwen4-max",
    "xqwen4-max",
    "myqwen4-max",
    "qwen4-mini-max",
    "qwen4-max-preview",
    "qwen4-max-pro",
    "qwen4-max-latest",
    "qwen4-max-instruct",
    "qwen4-max-20260101-preview",
    "qwen4-max-123",
    "qwen4-max-202601011",
    "qwen4-max20260101x",
    "glm-5.4",
    "deepseek-v4.1-flash-1214",
    "qwen4-max/qwen-plus",
    null,
    undefined,
    42,
  ];
  for (const name of negatives) {
    assert.equal(isQwenMaxModelName(name as never), false, `不得误认为千问 max：${JSON.stringify(name)}`);
  }
});

test("R65: 千问 max 多版本复用 DeepSeek 比较器取最新且与目录顺序无关", () => {
  const models = [
    entry("a", "qwen3-max"),
    entry("b", "qwen4-max"),
    entry("c", "qwen4.10-max"),
    entry("d", "qwen4.9-max"),
    entry("e", "qwen4-max-20250101"),
    entry("f", "qwen4-max-20260101"),
    entry("g", "notqwen9-max"),
    entry("h", "qwen9-plus"),
    entry("i", "qwen9-maxi"),
    entry("j", "qwen9-max-preview"),
    entry("tp1", "deepseek-v4.1-flash-1214"),
  ];
  for (const order of [models, [...models].reverse(), [...models].sort((left, right) => left.id.localeCompare(right.id))]) {
    const resolved = resolveEscalationModel(order);
    assert.equal(resolved.modelName, "qwen4.10-max", "自然版本比较：qwen4.10 新于 qwen4.9 / qwen4-max；忽略非千问 max 名称");
    assert.deepEqual(resolved.availableQwenMaxModels, ["qwen4.10-max", "qwen4.9-max", "qwen4-max-20260101", "qwen4-max-20250101", "qwen4-max", "qwen3-max"]);
  }
  // 同版本用日期后缀决胜；大小写不同以原始文本决胜但结果确定。
  const sameVersion = [entry("x", "qwen4-max-20250101"), entry("y", "qwen4-max-20260101"), entry("z", "qwen4-max")];
  assert.equal(resolveEscalationModel(sameVersion).modelName, "qwen4-max-20260101");
  assert.equal(resolveEscalationModel([...sameVersion].reverse()).modelName, "qwen4-max-20260101");
  // 目录没有任何千问 max（只有 qwen-plus/glm/deepseek/近似误认名）时返回 null。
  const noQwenMax = [
    entry("g", "notqwen9-max"),
    entry("h", "qwen9-plus"),
    entry("i", "qwen9-maxi"),
    entry("j", "qwen9-max-preview"),
    entry("tp1", "deepseek-v4.1-flash-1214"),
    entry("glm", "glm-5.4"),
  ];
  assert.equal(resolveEscalationModel(noQwenMax).modelName, null);
  assert.deepEqual(resolveEscalationModel(noQwenMax).availableQwenMaxModels, []);
  assert.equal(resolveEscalationModel([]).modelName, null);
});
