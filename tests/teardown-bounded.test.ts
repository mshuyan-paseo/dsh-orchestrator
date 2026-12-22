// S1（派单 137-A，audit-136-z1 SW-01 同类跨仓横扫遗漏）：浏览器/服务器有界收尾回归。
// 先红后绿：旧 verify-ui.mjs finally 为无界 `await browser.close().catch` + 裸 server.close，
// 负载下浏览器意外退出/keep-alive 连接可致 worker 永久挂起；旧代码无 teardown 模块（import 红）
// 且无界模式由证据目录 s1-unbounded-demo.mjs watchdog 实证。修复移植 session-workbench SW-01：
// 5s 超时帽 + SIGKILL 兜底 + closeAllConnections + try/catch 故障隔离，不吞主失败、不翻退出码。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { createBoundedTeardown } from "./ui-e2e/teardown.ts";

const neverSettle = (): Promise<void> => new Promise<void>(() => {});

test("S1-U1: 永不 settle 的 close 被超时帽有界拒绝并触发 SIGKILL 兜底（onTimeout 恰一次）", async () => {
  const t = createBoundedTeardown();
  let kills = 0;
  const startedAt = Date.now();
  await t.closeWithTimeout("browser.close", neverSettle, { ms: 120, onTimeout: () => { kills += 1; } });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1500, `超时必须快速兜底而非挂起: ${elapsed}ms`);
  assert.equal(kills, 1, "超时兜底必须强杀残留进程恰一次");
  assert.equal(t.notes.length, 1, "超时诊断必须记录");
  assert.ok(t.notes[0].includes("timed out"), t.notes[0]);
});

test("S1-U1b: 默认超时帽为 5s（SW-01 契约），永不 settle 亦在帽内退出", async () => {
  const t = createBoundedTeardown();
  const startedAt = Date.now();
  await t.closeWithTimeout("browser.close", neverSettle);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 4500 && elapsed < 9000, `默认 5s 超时帽: ${elapsed}ms`);
  assert.equal(t.notes.length, 1);
});

test("S1-U2: close 抛错故障隔离（不抛出、记诊断）；正常 close 零诊断", async () => {
  const t = createBoundedTeardown();
  await t.closeWithTimeout("browser.close", async () => { throw new Error("close race rejected"); });
  assert.equal(t.notes.length, 1, "拒绝必须被隔离并记录");
  assert.ok(t.notes[0].includes("close race rejected"));
  await t.closeWithTimeout("server.close", async () => {});
  assert.equal(t.notes.length, 1, "正常 close 不新增诊断");
});

test("S1-U3: onTimeout 自身抛错亦被 best-effort 隔离，收尾不抛出", async () => {
  const t = createBoundedTeardown();
  await t.closeWithTimeout("browser.close", neverSettle, {
    ms: 100,
    onTimeout: () => { throw new Error("process already gone"); },
  });
  assert.equal(t.notes.length, 1);
});

test("S1-U4: 收尾诊断经 home 脱敏 + 限长，绝不回显原始主目录路径", async () => {
  const t = createBoundedTeardown();
  const homePath = join(homedir(), "dsh-teardown-fixture");
  await t.closeWithTimeout("rm tempDir", async () => { throw new Error(`ENOTEMPTY: directory not empty, rm '${homePath}'`); });
  assert.equal(t.notes.length, 1);
  assert.ok(t.notes[0].includes("~"), "诊断内 home 路径归一为 ~");
  assert.ok(!t.notes[0].includes(homedir()), "诊断零 home 泄漏");
});

test("S1-W1 wiring: verify-ui.mjs 收尾必须为 SW-01 有界模式（超时帽/SIGKILL/closeAllConnections/故障隔离）", () => {
  const src = readFileSync(fileURLToPath(new URL("./ui-e2e/verify-ui.mjs", import.meta.url)), "utf8");
  assert.ok(src.includes("createBoundedTeardown"), "必须使用有界收尾助手");
  assert.ok(src.includes("closeAllConnections"), "server.close 前必须关闭 keep-alive 连接");
  assert.ok(src.includes("SIGKILL"), "浏览器超时/拒绝必须强杀兜底");
  assert.ok(!/await browser\.close\(\)\.catch\(\(\) => \{\}\);/.test(src), "不得残留无界 browser.close 模式");
  assert.ok(!/await new Promise\(\(r\) => server\.close\(r\)\);/.test(src), "不得残留无界 server.close 模式");
  // 顶层 setup（浏览器启动）必须在 try 内，setup 抛错时 finally 同样清理 server 句柄。
  const tryIdx = src.indexOf("\ntry {");
  const launchIdx = src.indexOf("launchHeadlessBrowser()");
  assert.ok(tryIdx >= 0 && launchIdx > tryIdx, "浏览器启动必须位于 try 内（setup 失败亦收尾）");
});
