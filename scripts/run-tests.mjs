#!/usr/bin/env node
/**
 * S4 P1-A：两阶段测试 runner（npm test 入口）。
 *
 * 阶段 1（并行）：除串行组外的全部测试文件，保持既有 node --test 默认并行度。
 * 阶段 2（串行，--test-concurrency=1）：启动真实 dsh CLI 的 E2E 与紧计时敏感文件。
 *
 * 为什么分组（2026-12-10 审计 group1 P1 + 本轮实测）：
 * - 真 dsh 每次进程启动都要完整挂载 acp profile 插件树：空闲实测 ~17-19s，
 *   并行负载/冷文件缓存下实测 56-82s（evidence/dsh-orchestrator/cold-start-*.log）。
 *   与 30 个单测文件并行时多次超过生产 60s initialize 预算，产生门禁假失败。
 * - DSH_HOME 新旧不是主因（同 home 热启动实测 81.8s ≈ 冷启动 70.5s），预热 home 无效；
 *   因此不采用共享预热 home，而是串行消除自致竞争 + 测试夹具注入更大启动预算
 *   （createManagedDshProvider 的 startupTimeoutMs 注入点，生产默认值不变）。
 * - local-daemon.test.ts 不启动真 dsh，但断言 25ms/80ms 级紧计时预算，
 *   并行负载下曾抖动（审计串行重跑转绿），一并纳入串行组。
 *
 * 新增测试文件自动进入并行阶段；只有显式列入 SERIAL_GROUP 的文件才串行。
 */
import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = join(root, "tests");

const SERIAL_GROUP = new Set([
  "dsh-e2e.test.ts",
  "dsh-resume-e2e.test.ts",
  "local-daemon.test.ts",
  // v0.7.5: real named-pipe/Unix-socket IPC integration with reconnect-backoff timing;
  // keep it out of the parallel load like the other daemon-connection timing tests.
  "local-daemon-ipc.test.ts",
]);

const all = (await readdir(testsDir)).filter((name) => name.endsWith(".test.ts")).sort();
const parallelFiles = all.filter((name) => !SERIAL_GROUP.has(name));
const serialFiles = all.filter((name) => SERIAL_GROUP.has(name));
const missing = [...SERIAL_GROUP].filter((name) => !all.includes(name));
if (missing.length > 0) {
  console.error(`run-tests: serial group files missing from tests/: ${missing.join(", ")}`);
  process.exit(1);
}

const baseArgs = ["--test", "--no-warnings", "--experimental-test-module-mocks"];

function runPhase(args, label) {
  return new Promise((resolve) => {
    console.log(`\n=== ${label} ===`);
    const startedAt = Date.now();
    const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit", windowsHide: true });
    child.once("error", (err) => {
      console.error(`run-tests: failed to spawn node: ${err.message}`);
      resolve(1);
    });
    child.once("exit", (code) => {
      console.log(`=== ${label} finished: exit=${code ?? 1} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s ===`);
      resolve(code ?? 1);
    });
  });
}

const parallelExit = await runPhase(
  [...baseArgs, ...parallelFiles.map((name) => join("tests", name))],
  `phase 1: parallel unit suite (${parallelFiles.length} files)`,
);
const serialExit = await runPhase(
  [...baseArgs, "--test-concurrency=1", ...serialFiles.map((name) => join("tests", name))],
  `phase 2: serial real-dsh / timing-sensitive group (${serialFiles.length} files)`,
);

if (parallelExit !== 0 || serialExit !== 0) {
  console.error(`run-tests: FAILED (parallel exit=${parallelExit}, serial exit=${serialExit})`);
  process.exit(1);
}
console.log("run-tests: all phases passed");