// DSH-02（派单 134-C，audit-133-g1 可选优化）：base connect / 启动器诊断日志的 OS 主目录路径脱敏。
// 先红后绿：旧代码 base connect 完成/宽限降级两条日志原样拼接 baseCmd（含 OS 用户名的完整
// npm 全局路径），launcher spawn 失败 stderr 原样输出 targetCmd。修复后统一归一为 ~ 记法。
// 注意：redactHomePath 只作用于 cmd/路径诊断拼接段，绝不并入全局 redactLogSecrets/sanitizeLogText
// （Windows 下 os.tmpdir() 位于 os.homedir() 内部，全局改写会误伤既有测试断言）。
// 断言消息一律静态文案，绝不回显原始主目录路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { ProviderConnection } from "@getpaseo/plugin/server/provider";
import { DSH_LAUNCHER_SOURCE, ensureLauncherFile } from "../server/dsh-launcher.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";

const waitFor = async (cond: () => boolean, timeoutMs = 4000, stepMs = 10): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
};

test("DSH-02-U1: redactHomePath 将主目录前缀归一为 ~（平台大小写/双分隔符），并脱敏其他用户 home 段；144-A 起日志全局同语义", async () => {
  const { redactHomePath, sanitizeLogText } = await import("../server/log-sanitize.ts");
  // 注入 homeDir 的确定性向量（跨平台可跑）。140-A 补充契约升级：主目录类绝对路径整段归一 ~
  // （统一验收样例要求文件名/尾段不得残留），强于旧前缀替换契约。
  assert.equal(redactHomePath("C:\\Users\\Alice\\AppData\\Roaming\\npm\\dsh.CMD", "C:\\Users\\Alice"), "~");
  assert.equal(redactHomePath("c:\\users\\alice\\x", "C:\\Users\\Alice"), "~", "Windows 前缀大小写不敏感");
  assert.equal(redactHomePath("C:/Users/Alice/AppData", "C:\\Users\\Alice"), "~", "兼容 / 分隔符");
  assert.equal(redactHomePath("C:\\Users\\Alice", "C:\\Users\\Alice"), "~", "恰好等于主目录");
  assert.equal(redactHomePath("/home/alice/dev", "/home/alice"), "~");
  assert.equal(redactHomePath("/home/Alice/dev", "/home/alice"), "~", "其他用户 home 段同样脱敏");
  // 其他用户 home 段安全脱敏（非当前用户）。
  assert.equal(redactHomePath("C:\\Users\\Bob\\AppData", "C:\\Users\\Alice"), "~");
  assert.equal(redactHomePath("/home/bob/x", "/home/alice"), "~");
  assert.equal(redactHomePath("/Users/carol/x", "/home/alice"), "~");
  assert.ok(!redactHomePath("C:\\Users\\Alice2\\x", "C:\\Users\\Alice").includes("Alice2"), "相似用户名不误留原文");
  // 非 home 文本零改写。
  assert.equal(redactHomePath("dsh", "C:\\Users\\Alice"), "dsh");
  assert.equal(redactHomePath("https://example.test/x", "C:\\Users\\Alice"), "https://example.test/x");
  // 真实 os.homedir() 前缀（本机平台规则）。
  const real = join(homedir(), "AppData", "Roaming", "npm", "dsh.CMD");
  const cleaned = redactHomePath(real);
  assert.ok(cleaned.startsWith("~"), "真实主目录前缀归一为 ~");
  assert.ok(!cleaned.includes(homedir()), "脱敏后绝不残留原始主目录前缀");
  // 派单 144-A：所有日志出口统一接入共享全路径脱敏，旧的“全局日志不做 home 路径改写”假设已撤销。
  const globallySanitized = sanitizeLogText("path " + join(homedir(), "x"));
  assert.ok(!globallySanitized.includes(homedir()) && globallySanitized.includes("~"), "全局日志漏斗同样遮主目录并保留 ~ 记法");
});

test("DSH-02-U2: base connect 完成/宽限降级日志的 cmd 归一为 ~，不含原始主目录前缀", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh02-base-connect-"));
  const proxy = new LocalUpstreamProxy();
  try {
    const dshHome = join(dir, ".dsh");
    const patchDir = join(dir, "patches");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(
      join(dshHome, "profiles", "acp", "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      supplier-a:\n        baseURL: https://up1.invalid/v1\n",
      "utf8",
    );
    let resolveInner!: (c: ProviderConnection) => void;
    const innerPromise = new Promise<ProviderConnection>((resolve) => { resolveInner = resolve; });
    const provider = createManagedDshProvider({
      proxy, dshHome, patchDir, connectGraceMs: 30,
      createBaseProvider: () => ({ id: "dsh-managed", label: "DSH", connect: () => innerPromise }),
    });
    const infos: string[] = [];
    const warns: string[] = [];
    t.mock.method(console, "info", (...args: unknown[]) => { infos.push(args.map(String).join(" ")); });
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });

    const homeCmd = join(homedir(), "AppData", "Roaming", "npm", "dsh.CMD");
    const conn = await provider.connect({
      launch: { command: homeCmd, args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    });
    // 宽限降级 warn 已触发（base connect 仍在途）。
    const grace = warns.find((l) => l.includes("grace window"));
    assert.ok(grace, "宽限降级诊断必须存在");
    resolveInner({
      version: 1,
      capabilities: ["prompt.message"],
      send: async () => {},
      onEvent: () => () => {},
      close: async () => {},
    });
    await waitFor(() => infos.some((l) => l.includes("base connect completed")));
    const completion = infos.find((l) => l.includes("base connect completed"))!;
    for (const line of [grace!, completion]) {
      assert.ok(!line.includes(homedir()), "base connect 诊断不得含原始主目录前缀（OS 用户名）");
      assert.ok(line.includes("cmd=~"), "cmd 必须归一为 ~ 记法");
    }
    await conn.close();
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("DSH-02-U3: 真实 launcher spawn 失败 stderr 的 targetCmd 与错误文本归一为 ~（进程级）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh02-launcher-"));
  try {
    const launcherPath = join(dir, "dsh-launcher.mjs");
    await ensureLauncherFile(launcherPath);
    // 不存在的主目录内目标（含路径分隔符 → 直接 spawn → ENOENT → child.on("error") 出口）。
    const homeTarget = join(homedir(), "dsh-missing-target-134c.exe");
    const child = spawn(process.execPath, [launcherPath, homeTarget], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderrText = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderrText += chunk; });
    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 1);
    assert.match(stderrText, /failed to spawn/, "可行动诊断必须保留");
    assert.ok(!stderrText.includes(homedir()), "spawn 失败 stderr 绝不泄露原始主目录前缀（含 err.message 内的路径）");
    assert.ok(stderrText.includes("~"), "targetCmd 归一为 ~ 记法");
    for (const line of stderrText.split("\n").filter(Boolean)) {
      assert.ok(line.length <= 201, "脱敏后仍限长 200");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DSH-02-U4: launcher body 内嵌同构 redactHomePath，spawn/清理路径诊断整段经其脱敏", async () => {
  const body = DSH_LAUNCHER_SOURCE;
  const start = body.indexOf("function redactHomePath(");
  assert.ok(start >= 0, "launcher body 必须内嵌零依赖 redactHomePath（修复前不存在 → 红）");
  const end = body.indexOf("\n}", start);
  assert.ok(end > start);
  const snippet = body.slice(start, end + 2);
  const moduleUrl = "data:text/javascript," + encodeURIComponent("import { homedir } from \"node:os\";\n" + snippet + "\nexport { redactHomePath };\n");
  const { redactHomePath } = (await import(moduleUrl)) as { redactHomePath(text: string): string };
  const real = join(homedir(), "AppData", "Roaming", "npm", "dsh.CMD");
  assert.ok(redactHomePath(real).startsWith("~"), "body 版与 TS 版行为同构：真实主目录归一为 ~");
  assert.ok(!redactHomePath(real).includes(homedir()), "body 版不残留原始主目录");
  assert.equal(redactHomePath("C:\\Users\\Bob\\x"), "~", "其他用户 home 段同样脱敏（140-A 整段契约）");
  assert.equal(redactHomePath("/home/bob/x"), "~");
  assert.equal(redactHomePath("dsh"), "dsh", "非 home 文本零改写");
  // spawn 失败出口整段（targetCmd + err.message）经 redactHomePath。
  const spawnWrite = body.split("\n").find((l) => l.includes("failed to spawn"));
  assert.ok(spawnWrite, "spawn 失败诊断出口存在");
  assert.ok(spawnWrite!.includes("redactHomePath("), "spawn 失败诊断必须经 redactHomePath");
});

test("DSH-02-U5 wiring: managed-provider 两条 baseCmd 诊断均经 redactHomePath", () => {
  const source = readFileSync(fileURLToPath(new URL("../server/managed-provider.ts", import.meta.url)), "utf8");
  const hits = source.match(/cmd=\$\{redactHomePath\(baseCmd\)\}/g) ?? [];
  assert.equal(hits.length, 2, "base connect 完成与宽限降级两处 cmd 诊断必须脱敏");
  assert.ok(!source.includes("cmd=${baseCmd}"), "不得残留原样拼接 baseCmd 的诊断");
});
