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

interface Vector {
  id: string;
  input: string;
  mustNotContain: string[];
  mustContain: string[];
}
const { vectors } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "path-redaction-vectors.json"), "utf8"),
) as { vectors: Vector[] };

const display = (text: string): string => sanitizeDisplayText(text);
const log = (text: string): string => sanitizeLogText(redactHomePath(text));
/** 主目录类样例：含 Users/home 段（含 file:// 与 \\?\ 形态），日志级也必须达标。 */
const isHomeVector = (v: Vector): boolean => /Users[\\/]|\/home\/|\/Users\//.test(v.input);
const CAPS = [200, 500];

function assertNoForbidden(text: string, v: Vector, label: string): void {
  for (const bad of v.mustNotContain) {
    assert.ok(!text.includes(bad), `${label} ${v.id}: 不得残留「${bad}」 -> ${text}`);
  }
}
function assertRequired(text: string, v: Vector, label: string): void {
  for (const good of v.mustContain) {
    assert.ok(text.includes(good), `${label} ${v.id}: 必须保留「${good}」 -> ${text}`);
  }
}

for (const v of vectors) {
  test(`140-A 样例 ${v.id}：显示级全路径遮罩 + mustContain + 幂等`, () => {
    const out = display(v.input);
    assertNoForbidden(out, v, "display");
    assertRequired(out, v, "display");
    assert.equal(display(out), out, `display ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：日志级主目录类达标 + mustContain + 幂等`, () => {
    const out = log(v.input);
    if (isHomeVector(v)) assertNoForbidden(out, v, "log(home-class)");
    assertRequired(out, v, "log");
    assert.equal(log(out), out, `log ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：长前缀跨 ${CAPS.join("/")} 字截断边界仍不残留`, () => {
    for (const cap of CAPS) {
      const long = `${"x".repeat(cap - 20)} ${v.input}`;
      const cappedDisplay = display(long).slice(0, cap);
      assertNoForbidden(cappedDisplay, v, `display cap=${cap}`);
      // 未截断全文：引导/功能文案必须保留（脱敏不得吞掉路径后的散文）。
      assertRequired(display(long), v, `display full cap=${cap}`);
      if (isHomeVector(v)) {
        const cappedLog = log(long).slice(0, cap);
        assertNoForbidden(cappedLog, v, `log cap=${cap}`);
      }
    }
  });
}