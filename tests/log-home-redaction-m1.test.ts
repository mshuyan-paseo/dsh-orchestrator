// M1（派单 137-A，audit-136-z1 必修）：主目录路径脱敏全仓横扫回归。
// 先红后绿：旧代码在 ephemeral-cleanup / dsh-patch / state-store / dsh-sync / engine /
// managed-provider / models / index.server 的路径诊断出口裸拼完整 home 路径（含 UI 展示链
// #loadBlockedError/#runtimeWriteDegradedError → persistenceError → 设置屏 hint），本文件
// 先在旧代码上跑红，修复后全绿。redactHomePath 绝不并入全局 sanitizeLogText 漏斗
// （Windows tmpdir ⊂ homedir，全局改写误伤既有临时目录断言）——逐出口包裹。
// 夹具确定性：homeBase 保证位于真实 homedir 内（Windows 默认 tmpdir 即在 home 内；
// 若 TMP 被重定向或 POSIX 平台则直接在 home 下建临时子目录），finally 必清理，
// 绝不触碰真实 ~/.dsh 用户数据。断言消息一律静态文案，绝不回显原始主目录路径。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { cleanupEphemeralDshSession } from "../server/dsh-ephemeral-cleanup.ts";
import { buildSessionPatchOverlay, cleanupPatchFile } from "../server/dsh-patch.ts";
import { StateStore } from "../server/state-store.ts";
import { createManagedDshProvider } from "../server/managed-provider.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { ModelCatalogCache } from "../server/models.ts";

const HOME = homedir();
const TMP = tmpdir();
const tmpUnderHome =
  process.platform === "win32"
    ? TMP.toLowerCase().startsWith(HOME.toLowerCase())
    : TMP === HOME || TMP.startsWith(HOME + "/");
/** Fixture root guaranteed to sit inside the real home directory on every platform. */
const homeBase = tmpUnderHome ? TMP : HOME;

const tempHomeDir = (prefix: string) => mkdtemp(join(homeBase, prefix));
const SESSION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const errno = (code: string, message: string): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code });

const readSource = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

test("M1-U1: ephemeral transcript 清理失败 warn 的 victim 与 err.message 归一为 ~（零 home 泄漏）", async (t) => {
  const dir = await tempHomeDir("dsh-m1-eph-");
  try {
    const dshHome = join(dir, ".dsh");
    const victim = join(dshHome, "sessions", "proj-slug", SESSION_ID);
    await mkdir(victim, { recursive: true });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    const result = await cleanupEphemeralDshSession(SESSION_ID, {
      dshHome,
      retryDelaysMs: [0],
      removeTree: async (target: string) => { throw errno("EBUSY", `EBUSY: resource busy or locked, rm '${target}'`); },
    });
    assert.equal(result.deleted, false, "失败不得结算 deleted（语义不变）");
    const line = warns.find((l) => l.includes("Ephemeral transcript cleanup failed"));
    assert.ok(line, "transcript 清理失败诊断必须存在");
    assert.ok(line!.includes("~"), "victim/错误文本必须归一为 ~ 记法");
    assert.ok(!line!.includes(HOME), "transcript 清理 warn 绝不泄露原始主目录前缀（OS 用户名）");
    assert.ok(!line!.includes(victim), "不得残留原始 victim 完整路径");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U2: ephemeral projcache 清理失败 warn 的 target 与 err.message 归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-proj-");
  try {
    const dshHome = join(dir, ".dsh");
    const target = join(dshHome, "storages", "session_projcache", "sessions", `${SESSION_ID}.json`);
    await mkdir(join(dshHome, "storages", "session_projcache", "sessions"), { recursive: true });
    await writeFile(target, "{}", "utf8");
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    const result = await cleanupEphemeralDshSession(SESSION_ID, {
      dshHome,
      retryDelaysMs: [0],
      unlinkFile: async (p: string) => { throw errno("EBUSY", `EBUSY: resource busy or locked, unlink '${p}'`); },
    });
    assert.equal(result.deleted, false);
    const line = warns.find((l) => l.includes("Ephemeral projcache cleanup failed"));
    assert.ok(line, "projcache 清理失败诊断必须存在");
    assert.ok(line!.includes("~"), "target/错误文本必须归一为 ~ 记法");
    assert.ok(!line!.includes(HOME), "projcache 清理 warn 绝不泄露原始主目录前缀");
    assert.ok(!line!.includes(target), "不得残留原始 target 完整路径");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U3a: dsh-patch 畸形 YAML parse 失败 warn 的 filePath 与错误文本归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-patch-parse-");
  try {
    const dshHome = join(dir, ".dsh");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(join(dshHome, "profiles", "acp", "cordis.patch.yml"), "a: [1, 2", "utf8");
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    const result = await buildSessionPatchOverlay({
      routeToken: "tok", proxyBaseUrl: "http://127.0.0.1:9/v1", dshHome, patchDir: join(dir, "patches"),
    });
    assert.equal(result.skippedReason, "profile_patch_unreadable", "畸形 YAML 语义不变");
    const line = warns.find((l) => l.includes("Failed to parse DSH patch file"));
    assert.ok(line, "parse 失败诊断必须存在");
    assert.ok(line!.includes("~"), "filePath 必须归一为 ~ 记法");
    assert.ok(!line!.includes(HOME), "parse 失败 warn 绝不泄露原始主目录前缀");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U3b: dsh-patch 非数组 YAML warn 的 filePath 归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-patch-array-");
  try {
    const dshHome = join(dir, ".dsh");
    await mkdir(join(dshHome, "profiles", "acp"), { recursive: true });
    await writeFile(join(dshHome, "profiles", "acp", "cordis.patch.yml"), "foo: bar", "utf8");
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    const result = await buildSessionPatchOverlay({
      routeToken: "tok", proxyBaseUrl: "http://127.0.0.1:9/v1", dshHome, patchDir: join(dir, "patches"),
    });
    assert.equal(result.skippedReason, "profile_patch_unreadable");
    const line = warns.find((l) => l.includes("Expected YAML array in DSH patch file"));
    assert.ok(line, "非数组诊断必须存在");
    assert.ok(line!.includes("~"), "filePath 必须归一为 ~ 记法");
    assert.ok(!line!.includes(HOME), "非数组 warn 绝不泄露原始主目录前缀");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U3c: cleanupPatchFile unlink 失败 warn 的 patchFilePath 与错误文本归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-patch-rm-");
  try {
    // 目录占位使 unlink 确定性失败（Windows EPERM / POSIX EISDIR），非 ENOENT → 走 warn 出口。
    const patchFilePath = join(dir, "patches", "tok.yml");
    await mkdir(patchFilePath, { recursive: true });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    await cleanupPatchFile(patchFilePath);
    const line = warns.find((l) => l.includes("Failed to remove runtime patch file"));
    assert.ok(line, "删除失败诊断必须存在");
    assert.ok(line!.includes("~"), "patchFilePath 必须归一为 ~ 记法");
    assert.ok(!line!.includes(HOME), "删除失败 warn 绝不泄露原始主目录前缀");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U4: state-store 根损坏隔离 backup 路径归一为 ~（persistenceError → 设置屏 UI 链源头）", async (t) => {
  const dir = await tempHomeDir("dsh-m1-state-quar-");
  try {
    const filePath = join(dir, "state.json");
    await writeFile(filePath, "{ not json", "utf8");
    const store = new StateStore(filePath, { retryDelaysMs: [0] });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    try {
      await store.load();
      assert.match(store.loadBlockedError ?? "", /Refusing to overwrite corrupted state file/, "隔离语义不变");
      assert.ok(store.loadBlockedError!.includes("~"), "backup 完整路径必须归一为 ~ 记法");
      assert.ok(!store.loadBlockedError!.includes(HOME), "loadBlockedError 绝不泄露原始主目录前缀");
      assert.equal(store.persistenceError, store.loadBlockedError, "persistenceError 是 UI 展示单源");
      assert.ok(!store.persistenceError!.includes(HOME), "persistenceError（设置屏 hint）零 home 泄漏");
      const backups = (await readdir(dir)).filter((n) => n.includes(".corrupt-") && n.endsWith(".bak"));
      assert.equal(backups.length, 1, "隔离备份行为不变");
      await assert.rejects(() => store.save(), /Refusing to overwrite/, "写保护语义不变");
      const line = warns.find((l) => l.includes("Failed to load state file"));
      assert.ok(line, "加载失败 warn 必须存在");
      assert.ok(!line!.includes(HOME), "加载失败 warn 的错误文本同样不得含 home 路径");
    } finally {
      store.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U5: state-store 读失败（EACCES 含 home 路径）loadBlockedError 与 warn 均归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-state-read-");
  try {
    const filePath = join(dir, "state.json");
    const store = new StateStore(filePath, {
      retryDelaysMs: [0],
      readFile: async () => { throw errno("EACCES", `EACCES: permission denied, open '${filePath}'`); },
    });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    try {
      await store.load();
      assert.match(store.loadBlockedError ?? "", /Refusing to overwrite state file after read failure/);
      assert.ok(store.loadBlockedError!.includes("~"), "fs 错误内 home 路径必须归一为 ~");
      assert.ok(!store.loadBlockedError!.includes(HOME), "读失败 loadBlockedError 零 home 泄漏");
      assert.ok(!store.persistenceError!.includes(HOME), "persistenceError（UI 链）零 home 泄漏");
      const line = warns.find((l) => l.includes("Failed to read state file"));
      assert.ok(line, "读失败 warn 必须存在");
      assert.ok(line!.includes("~"), "warn 错误文本归一为 ~");
      assert.ok(!line!.includes(HOME), "读失败 warn 零 home 泄漏");
    } finally {
      store.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U6: state-store 连续写失败降级 runtimeWriteDegradedError 归一为 ~（persistenceError UI 链另一源头）", async (t) => {
  const dir = await tempHomeDir("dsh-m1-state-degr-");
  try {
    const filePath = join(dir, "state.json");
    const store = new StateStore(filePath, { retryDelaysMs: [0] });
    try {
      await store.load();
      // 目录占位使原子 rename 确定性失败（同既有降级用例机制）。
      await mkdir(filePath);
      for (let i = 0; i < 3; i += 1) await assert.rejects(() => store.save());
      assert.match(store.runtimeWriteDegradedError ?? "", /degraded after 3/, "降级语义不变");
      assert.ok(store.runtimeWriteDegradedError!.includes("~"), "fs 错误内 home 路径必须归一为 ~");
      assert.ok(!store.runtimeWriteDegradedError!.includes(HOME), "写降级错误零 home 泄漏");
      assert.ok(!store.persistenceError!.includes(HOME), "persistenceError（设置屏 hint）零 home 泄漏");
    } finally {
      store.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U6b: state-store load 后净化持久化失败 warn（:277 同类）归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-state-persist-");
  try {
    const filePath = join(dir, "state.json");
    // 结构合法但含无效 breaker 条目 → load 丢弃后触发一次性净化 save。
    await writeFile(filePath, JSON.stringify({ version: 1, breakers: { bad: 42 }, jobs: {} }), "utf8");
    const store = new StateStore(filePath, {
      retryDelaysMs: [0],
      writeFile: async () => { throw errno("EPERM", `EPERM: operation not permitted, open '${filePath}'`); },
    });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    try {
      await store.load();
      const line = warns.find((l) => l.includes("Failed to persist sanitized state after load"));
      assert.ok(line, "净化持久化失败 warn 必须存在");
      assert.ok(line!.includes("~"), "错误文本内 home 路径必须归一为 ~");
      assert.ok(!line!.includes(HOME), "净化持久化失败 warn 零 home 泄漏");
    } finally {
      store.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U7: managed-provider base connect 失败 warn 的错误文本（含 home cmd 路径）归一为 ~", async (t) => {
  const dir = await tempHomeDir("dsh-m1-connect-");
  const proxy = new LocalUpstreamProxy();
  try {
    const homeCmd = join(HOME, "AppData", "Roaming", "npm", "dsh.CMD");
    const provider = createManagedDshProvider({
      proxy,
      dshHome: join(dir, ".dsh"),
      patchDir: join(dir, "patches"),
      connectGraceMs: 30,
      createBaseProvider: () => ({
        id: "dsh-managed",
        label: "DSH",
        connect: () => Promise.reject(errno("ENOENT", `spawn ${homeCmd} ENOENT`)),
      }),
    });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args.map(String).join(" ")); });
    await assert.rejects(() => provider.connect({
      launch: { command: homeCmd, args: ["--profile", "acp"], env: {} },
      versions: [1],
      capabilities: ["prompt.message"],
    }));
    const line = warns.find((l) => l.includes("base connect failed"));
    assert.ok(line, "base connect 失败诊断必须存在");
    assert.ok(line!.includes("~"), "错误文本内 home cmd 路径必须归一为 ~");
    assert.ok(!line!.includes(HOME), "base connect 失败 warn 零 home 泄漏");
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-U8: models catalog 错误（reject 与 result.error 两路）归一为 ~（discoveryError → 设置屏 UI 展示边界）", async () => {
  const homePath = join(HOME, ".dsh", "models-cache.json");
  const cache = new ModelCatalogCache(0);
  const rejecting = {
    providers: { listModels: async () => { throw new Error(`failed to read ${homePath}: EACCES`); } },
  };
  const r1 = await cache.getModels(rejecting as never);
  assert.ok(r1.error, "catalog 错误必须可见");
  assert.ok(r1.error!.includes("~"), "reject 错误文本内 home 路径必须归一为 ~");
  assert.ok(!r1.error!.includes(HOME), "catalog reject 错误零 home 泄漏");

  const cache2 = new ModelCatalogCache(0);
  const stringError = {
    providers: { listModels: async () => ({ models: [], error: `cannot open ${homePath}` }) },
  };
  const r2 = await cache2.getModels(stringError as never);
  assert.ok(r2.error, "result.error 字符串必须可见");
  assert.ok(r2.error!.includes("~"), "result.error 内 home 路径必须归一为 ~");
  assert.ok(!r2.error!.includes(HOME), "catalog result.error 零 home 泄漏");
});

test("M1-W1 wiring: 全仓同类出口横扫——各路径诊断出口必须经 redactHomePath，无裸拼残留", () => {
  const ephemeral = readSource("../server/dsh-ephemeral-cleanup.ts");
  for (const line of ephemeral.split("\n").filter((l) => l.includes("cleanup failed for"))) {
    assert.ok(line.includes("redactHomePath("), `ephemeral 清理失败出口必须脱敏: ${line.trim().slice(0, 80)}`);
  }
  assert.ok(!ephemeral.includes("for ${victim}:"), "不得残留裸拼 victim");
  assert.ok(!ephemeral.includes("for ${target}:"), "不得残留裸拼 target");

  const patch = readSource("../server/dsh-patch.ts");
  for (const line of patch.split("\n").filter((l) => l.includes("DSH patch file") || l.includes("runtime patch file"))) {
    assert.ok(line.includes("redactHomePath("), `dsh-patch 诊断出口必须脱敏: ${line.trim().slice(0, 80)}`);
  }
  assert.ok(!patch.includes("(${filePath})"), "不得残留裸拼 filePath");
  assert.ok(!patch.includes(": ${filePath}"), "不得残留裸拼 filePath（非数组出口）");
  assert.ok(!patch.includes("(${patchFilePath})"), "不得残留裸拼 patchFilePath");

  const stateStore = readSource("../server/state-store.ts");
  assert.ok(stateStore.includes("quarantined to ${redactAbsolutePaths(backup)}"), "隔离 backup 路径必须脱敏（140-A 显示级）");
  assert.ok(!stateStore.includes("quarantined to ${backup}"), "不得残留裸拼 backup");
  assert.ok((stateStore.match(/redactAbsolutePaths\(describeError\(/g) ?? []).length >= 2, "读失败/备份失败两处 describeError 必须脱敏（140-A 显示级）");
  // 写降级经 :391 的 message 变量包裹（下方独立断言），三处合计语义全覆盖。
  assert.ok((stateStore.match(/sanitizeLogText\(redactHomePath\(/g) ?? []).length >= 3, "三处 warn 错误文本必须先脱敏后截断（M1-U10 顺序契约）");
  assert.ok(stateStore.includes("write failures: ${redactAbsolutePaths(message)}"), "写降级错误文本必须脱敏（persistenceError UI 链，140-A 显示级）");

  const sync = readSource("../server/dsh-sync.ts");
  for (const marker of ["清理陈旧备份目录失败", "备份清理轮转失败"]) {
    const line = sync.split("\n").find((l) => l.includes(marker));
    assert.ok(line, `dsh-sync 出口存在: ${marker}`);
    assert.ok(line!.includes("redactHomePath("), `dsh-sync 出口必须脱敏: ${marker}`);
  }

  const engine = readSource("../server/engine.ts");
  const persistLine = engine.split("\n").find((l) => l.includes("Failed to persist state"));
  assert.ok(persistLine && persistLine.includes("redactHomePath("), "engine 持久化失败出口必须脱敏");

  const managed = readSource("../server/managed-provider.ts");
  for (const marker of ["base connect failed", "Failed to build proxy patch overlay"]) {
    const line = managed.split("\n").find((l) => l.includes(marker));
    assert.ok(line, `managed-provider 出口存在: ${marker}`);
    assert.ok(line!.includes("redactHomePath("), `managed-provider 出口必须脱敏: ${marker}`);
  }

  const entry = readSource("../index.server.ts");
  for (const marker of ["Background recovery pass failed", "Initialization error"]) {
    const line = entry.split("\n").find((l) => l.includes(marker));
    assert.ok(line, `index.server 出口存在: ${marker}`);
    assert.ok(line!.includes("redactHomePath("), `index.server 出口必须脱敏: ${marker}`);
  }

  const models = readSource("../server/models.ts");
  assert.ok(models.includes("redactAbsolutePaths(result.error.trim())"), "catalog result.error 必须脱敏（discoveryError UI 链，140-A 显示级）");
  assert.ok(models.includes("error: redactAbsolutePaths(error instanceof Error"), "catalog reject 错误必须脱敏（discoveryError UI 链，140-A 显示级）");
});

test("M1-U10: 自定义主目录路径跨 200 字截断边界必须先脱敏后截断，全仓零倒序残留（验收返工）", async () => {
  const { redactHomePath, sanitizeLogText } = await import("../server/log-sanitize.ts");
  // 非标准主目录（通用 X:\Users / /home / /Users 规则不覆盖），注入 homeDir 保证跨平台确定性。
  const customHome = "D:\\MyUser";
  const tail = `${customHome}\\projects\\state.json`;
  // 散文式填充：空格打断 ≥32 位长秘密串规则，防止 redactLogSecrets 吞掉填充使边界位移。
  const words = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu ";
  let padding = "";
  while (padding.length < 193) padding += words;
  padding = padding.slice(0, 193);
  const text = `${padding} ${tail}`; // home 前缀自第 194 字符开始，200 帽恰截在 home 前缀内部（D:\MyU…）

  // 派单 144-A：sanitizeLogText 的共享全路径脱敏已独立覆盖自定义 D:\MyUser（非通用 Users/home 形状），
  // 即便不注入 customHome 也不再等旧“先截断后漏用户名残片”的前提；保留更强的正反断言。
  const truncatedFirst = redactHomePath(sanitizeLogText(text), customHome);
  assert.ok(!truncatedFirst.includes("MyU"), "全局日志脱敏已先行遮住自定义主目录的用户名/尾段");
  assert.ok(truncatedFirst.includes("[路径已隐"), "共享 mode=all 对非通用主目录路径从路径起点整段遮罩（截断只可能落在占位符尾部，不含任何用户名残片）");
  // 契约：先脱敏后截断 → 零用户名残片、~ 记法保留、200 字诊断预算不被 home 前缀浪费。
  const redactedFirst = sanitizeLogText(redactHomePath(text, customHome));
  assert.ok(!redactedFirst.includes("MyU"), "先脱敏后截断不得留用户名残片");
  assert.ok(redactedFirst.includes("~"), "先脱敏后截断保留 ~ 记法");

  // 生产接线：全部 M1 出口必须 sanitizeLogText(redactHomePath(...))（87677ab 16 处倒序 → 红）。
  const files = [
    "../server/dsh-ephemeral-cleanup.ts",
    "../server/dsh-patch.ts",
    "../server/state-store.ts",
    "../server/dsh-sync.ts",
    "../server/engine.ts",
    "../server/managed-provider.ts",
    "../index.server.ts",
  ];
  let correctOrder = 0;
  for (const rel of files) {
    const src = readSource(rel);
    assert.ok(!src.includes("redactHomePath(sanitizeLogText("), `${rel}: 倒序（先截断后脱敏）残留`);
    correctOrder += (src.match(/sanitizeLogText\(redactHomePath\(/g) ?? []).length;
  }
  assert.ok(correctOrder >= 16, `16 处 M1 出口必须先脱敏后截断，当前 ${correctOrder}`);
});
