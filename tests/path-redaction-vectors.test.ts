// 派单 140-A 补充（统一验收样例）：错误文本路径脱敏按 path-redaction-vectors.json 20 条合成样例验收。
// 夹具为本仓 tests/fixtures 内副本（不运行时引用仓外文件）。双层策略：
// - 显示级（界面/工具返回/RPC 抛错与展示字段）：全部绝对路径遮罩（含非主目录、UNC、\\?\、file://、
//   引号整段、无引号跨空格、全角标点硬边界）；
// - 日志级（daemon 日志）：主目录类样例必须达标，非主目录绝对路径可保留用于排障（出口表写明）。
// 每条断言 mustNotContain / mustContain / 幂等；另补长前缀使路径跨越本仓截断边界（200/500），
// 截断后仍不得残留 mustNotContain；未截断全文 mustContain 必须保留（引导文案不被吞）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { redactHomePath, sanitizeLogText } from "../server/log-sanitize.ts";
import { sanitizeDisplayText } from "../server/rpc-boundary.ts";
import { redactPrivateText } from "../shared/private-text-redaction.ts";

interface Vector {
  id: string;
  input: string;
  mustNotContain: string[];
  mustContain: string[];
  options?: Parameters<typeof redactPrivateText>[1];
  expectedOutput?: string;
}
const { vectors } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "path-redaction-vectors.json"), "utf8"),
) as { vectors: Vector[] };

const display = (text: string): string => sanitizeDisplayText(text);
// 派单 143-A DSH07：显式透传 cap 给真实日志出口。旧 helper 固定用默认 cap=200，再对结果
// slice(0,500) 只是截短已截到 201 字的结果，从未真正触及 500 字边界。
const log = (text: string, cap?: number): string => sanitizeLogText(redactHomePath(text), cap);
/** 主目录类样例：含 Users/home 段（含 file:// 与 \\?\ 形态），日志级也必须达标。 */
const isHomeVector = (v: Vector): boolean => /Users[\\/]|\/home\/|\/Users\//.test(v.input);
const CAPS = [200, 500];
// 229-1 added explicit-options vectors (e.g. U5 opt-in network profiles and custom inert
// placeholders). DSH declares no network option (default off) and its funnels keep their fixed
// placeholders, so verify those d229-* vectors on the master with their exact options; all old
// vectors and plain new vectors keep exercising the real DSH display/log funnels.
const isExplicitNetworkVector = (v: Vector): boolean => v.id.startsWith("d229-") && v.options !== undefined;

function assertNoForbidden(text: string, v: Vector, label: string): void {
  for (const bad of v.mustNotContain) {
    assert.ok(!text.includes(bad), `${label} ${v.id}: 不得残留「${bad}」 -> ${text}`);
  }
}
function assertRequired(text: string, v: Vector, label: string): void {
  for (const good of v.mustContain) {
    // 144-A：DSH 日志/显示统一遮邮箱（M03 要求）；母版默认“邮箱保留”样例的期望按本仓实际占位符适配。
    const expected = good.replaceAll("sentinel.person@example.invalid", "[邮箱已隐藏]");
    assert.ok(text.includes(expected), `${label} ${v.id}: 必须保留「${expected}」 -> ${text}`);
  }
}

for (const v of vectors) {
  test(`140-A 样例 ${v.id}：显示级全路径遮罩 + mustContain + 幂等`, () => {
    if (isExplicitNetworkVector(v)) {
      const out = redactPrivateText(v.input, v.options);
      assert.equal(out, v.expectedOutput, `network explicit ${v.id}: master exact output`);
      assertNoForbidden(out, v, "network explicit");
      assert.equal(redactPrivateText(out, v.options), out, `network explicit ${v.id}: idempotent`);
      return;
    }
    const out = display(v.input);
    assertNoForbidden(out, v, "display");
    assertRequired(out, v, "display");
    assert.equal(display(out), out, `display ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：日志级主目录类达标 + mustContain + 幂等`, () => {
    if (isExplicitNetworkVector(v)) {
      // Same explicit-options target as above; default-off DSH funnels must not invent a profile.
      const out = redactPrivateText(v.input, v.options);
      assert.equal(out, v.expectedOutput, `network explicit log ${v.id}: master exact output`);
      assertNoForbidden(out, v, "network explicit log");
      assert.equal(redactPrivateText(out, v.options), out, `network explicit log ${v.id}: idempotent`);
      return;
    }
    const out = log(v.input);
    if (isHomeVector(v)) assertNoForbidden(out, v, "log(home-class)");
    // 派单 228-M：新增 PEM 公钥保留对照长 390 字，超过日志出口默认 cap=200；合法截断会去掉尾部
    // mustContain。先以足够大的 cap 核验完整脱敏日志保留全部原文，再锁定默认输出严格等于其
    // 200 字截断视图（短向量两者相同，旧断言强度不变）。
    const fullOut = log(v.input, v.input.length + 1024);
    assertRequired(fullOut, v, "log(full)");
    if (out !== fullOut) {
      assert.equal(out, `${fullOut.slice(0, 200)}…`, `log ${v.id}: default cap=200 is the truncated view of the full sanitized log`);
    }
    assert.equal(log(out), out, `log ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：长前缀跨 ${CAPS.join("/")} 字截断边界仍不残留`, () => {
    if (isExplicitNetworkVector(v)) {
      const out = redactPrivateText(v.input, v.options);
      assertNoForbidden(out, v, "network explicit long");
      assert.equal(redactPrivateText(out, v.options), out, `network explicit long ${v.id}: idempotent`);
      return;
    }
    for (const cap of CAPS) {
      // 前缀让路径起点落在 cap 边界之内；尾部填充保证脱敏/压缩后总长仍超过 cap，真实触发截断。
      // 填充用短词+空格，避免被 LONG_SECRET_RUN（连续 32+ 凭据样式字符）先行归并而缩短到 cap 以下。
      const prefix = "wx ".repeat(Math.ceil((cap - 20) / 3)).slice(0, cap - 20);
      // 共享路径扫描器对无引号路径后的纯字母尾词会宁多遮；用分号硬边界中止路径，再以普通短词填充到超过 cap。
      const suffix = "; zz".repeat(cap);
      const long = `${prefix} ${v.input}${suffix}`;
      const cappedDisplay = display(long).slice(0, cap);
      assertNoForbidden(cappedDisplay, v, `display cap=${cap}`);
      // 未截断全文：引导/功能文案必须保留（脱敏不得吞掉路径后的散文）。
      assertRequired(display(long), v, `display full cap=${cap}`);
      // 手工 slice 可能落在多字符占位符中间（如 "[REDACT"）：共享再次运行会补完整占位符，这不是泄漏；
      // 仅在截断没有切进占位符时断言严格幂等（真实日志 cap 由 shared maxLength 保证不切半）。
      // 229-1: a raw manual slice may split a placeholder or preserved P2 token, so it is not a
      // supported cap and is only probed for privacy above. The supported shared maxLength cap
      // (marker counted inside) is bounded, private and idempotent on already-redacted text.
      const safeCappedDisplay = redactPrivateText(display(long), { mode: "all", maxLength: cap, truncationMarker: "…" });
      assert.ok(safeCappedDisplay.length <= cap, `display safe cap=${cap}: bounded (${safeCappedDisplay.length})`);
      assertNoForbidden(safeCappedDisplay, v, `display safe cap=${cap}`);
      assert.equal(
        redactPrivateText(safeCappedDisplay, { mode: "all", maxLength: cap, truncationMarker: "…" }),
        safeCappedDisplay,
        `display cap=${cap}: shared safe cap is idempotent`,
      );

      // 日志出口：真实调用 sanitizeLogText(redactHomePath(long), cap)。229-1 起最终截断由
      // 共享母版 maxLength=cap+1（marker 计入）完成：若 cap 边界落在占位符/P2 包坐标内部，
      // 母版会回退到安全边界整体保留，因此长度可以小于 cap+1，但必须是完整全文的真前缀+…。
      const cappedLog = log(long, cap);
      const fullLog = log(long, long.length + 1024);
      assert.ok(cappedLog.length > 1 && cappedLog.length <= cap + 1, `log cap=${cap}: capped length must stay within marker-counted budget: ${cappedLog.length}`);
      const visible = cappedLog.slice(0, -1);
      if (fullLog.length > cap + 1) {
        assert.ok(cappedLog.endsWith("…"), `log cap=${cap}: over-budget text must end with the ellipsis marker`);
        assert.ok(visible.length > 0 && visible.length <= cap, `log cap=${cap}: visible part must be non-empty and within cap`);
        assert.equal(cappedLog, `${fullLog.slice(0, visible.length)}…`, `log cap=${cap}: must be a true prefix of the full sanitized log cut at a safe boundary`);
      } else {
        // 229-1 U1: unclosed domain literals / quoted spans can swallow the synthetic suffix,
        // so some formerly over-budget vectors now legitimately redact to <= cap+1 chars.
        assert.equal(cappedLog, fullLog, `log cap=${cap}: within marker-counted budget, no truncation is needed`);
      }
      if (isHomeVector(v)) assertNoForbidden(cappedLog, v, `log cap=${cap}`);
      assert.equal(log(cappedLog, cap), cappedLog, `log cap=${cap}: 截断结果重复脱敏幂等`);

      // 不截断的完整日志（显式大 cap）仍保留全部引导/功能文案，供对照证明上面的长度来自真实 cap。
      assertRequired(fullLog, v, `log full cap=${cap}`);
      if (cappedLog !== fullLog) assert.ok(fullLog.length > cap + 1, `log full cap=${cap}: 真正截断时原始脱敏文本必超过 cap+1`);
      if (isHomeVector(v)) assertNoForbidden(fullLog, v, `log full cap=${cap}`);
    }
  });
}
