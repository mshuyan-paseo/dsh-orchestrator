// B-DSH-2（默认关闭）：官方 UsageSourceRegistration 池状态源契约测试。
// 覆盖：注册字段、默认关闭 discover()=[]、开关动态生效（无需重建/重启）、会话 scope 过滤、
// fetch 诚实报告（windows 恒 []、无伪造百分比）、凭据零泄露、无效输入与读取失败降级。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildDshPoolHealthView,
  buildDshUsageReport,
  createDshUsageSource,
  DSH_POOL_ACCOUNT_KEY,
  DSH_USAGE_SOURCE_ID,
  type DshPoolHealthView,
} from "../server/usage-source.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import type { SupplierStatus } from "../shared/contracts.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

const upsert = async (store: SupplierStore, id: string, modelIds: string[], apiKey: string): Promise<void> => {
  await store.upsertSupplier({
    supplier: {
      id,
      displayName: `Supplier ${id}`,
      enabled: true,
      api: "openai-completions",
      baseURL: `https://${id}.invalid/v1`,
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: {},
      models: modelIds.map((modelId) => {
        const model = inferModelDefaults(modelId);
        return {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoningEfforts: model.reasoningEfforts,
        };
      }),
    },
    apiKey,
  });
};

const status = (supplier: string, modelName: string, state: SupplierStatus["state"]): SupplierStatus => ({
  modelId: JSON.stringify([supplier, modelName]),
  supplier,
  modelName,
  state,
  tripKind: state === "open" ? "quota" : null,
  trippedAt: state === "open" ? 1_000 : null,
  resetAt: state === "open" ? 9_000_000 : null,
  lastError: null,
  tripCount: state === "open" ? 1 : 0,
  probeInFlightJobId: null,
  lastSuccessAt: null,
});

test("B-DSH-2: registration carries the exact official contract fields", () => {
  const source = createDshUsageSource({ isEnabled: () => false, readPool: () => { throw new Error("unused"); } });
  assert.equal(source.id, DSH_USAGE_SOURCE_ID);
  assert.equal(source.id, "dsh-orchestrator-pool");
  assert.equal(source.label, "DeepSeek Harness (DSH)");
  assert.equal(source.provider, "dsh-managed");
  assert.deepEqual(source.providers, ["dsh-managed"]);
  assert.equal(source.refresh, "automatic");
  assert.equal(source.cacheTtlMs, 60_000);
  assert.ok(source.input);
});

test("B-DSH-2: default OFF discover returns [] and the toggle takes effect dynamically without restart", async () => {
  let enabled = false;
  const view: DshPoolHealthView = {
    observedAt: 1_765_000_000_000,
    totalSupplierCount: 2,
    enabledSupplierCount: 2,
    modelChannelCount: 3,
    availableChannelCount: 2,
    trippedChannelCount: 1,
    availableSupplierCount: 2,
    defaultModelName: "qwen4-max",
    defaultModelAvailableSuppliers: 1,
    defaultModelTotalSuppliers: 2,
    degraded: false,
  };
  const source = createDshUsageSource({ isEnabled: () => enabled, readPool: () => view });

  // 默认态：原生面板零条目、零拉取。
  assert.deepEqual(await source.discover({ kind: "global" }), []);
  const offReport = await source.fetch({ mode: "pool" });
  assert.equal(offReport.status, "unavailable");

  // 打开开关：同一注册实例动态生效（无需重启插件）。
  enabled = true;
  const accounts = await source.discover({ kind: "global" });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.key, DSH_POOL_ACCOUNT_KEY);
  assert.equal(accounts[0]!.key, "dsh-pool");
  assert.equal(accounts[0]!.provider, "dsh-managed");
  assert.deepEqual(accounts[0]!.input, { mode: "pool" });

  const report = await source.fetch({ mode: "pool" });
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.equal(report.planLabel, "DSH 供应商池");
  assert.deepEqual(report.windows, [], "无数值余量：绝不伪造窗口/进度条");
  assert.equal(report.observedAt, new Date(view.observedAt).toISOString());
  const details = report.details ?? [];
  const byId = new Map(details.map((detail) => [detail.id, detail]));
  assert.equal(byId.get("pool_suppliers")!.value, "2/2");
  assert.equal(byId.get("pool_channels")!.value, "2/3");
  assert.equal(byId.get("pool_tripped")!.value, "1");
  assert.equal(byId.get("pool_tripped")!.tone, "warning");
  assert.ok(byId.get("pool_route")!.value.includes("qwen4-max"));
  assert.equal(byId.get("pool_note")!.value, "当前供应商不提供数值余量，仅展示池健康状态");
  // 诚实性：任何 detail 都不含百分比伪造。
  assert.equal(details.some((detail) => detail.id !== "pool_note" && /\d+%/.test(detail.value)), false);

  // 再次关闭：立即回到零条目。
  enabled = false;
  assert.deepEqual(await source.discover({ kind: "global" }), []);
});

test("B-DSH-2: session scope only discovers for dsh-managed", async () => {
  const source = createDshUsageSource({
    isEnabled: () => true,
    readPool: () => { throw new Error("unused"); },
  });
  assert.deepEqual(await source.discover({ kind: "session", provider: "claude", env: {} }), []);
  const accounts = await source.discover({ kind: "session", provider: "dsh-managed", env: {} });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.key, DSH_POOL_ACCOUNT_KEY);
});

test("B-DSH-2: pool health view counts breakers honestly and the report never leaks credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-usage-pool-"));
  try {
    const store = new SupplierStore({
      providersFilePath: join(dir, "providers.json"),
      secretsFilePath: join(dir, "secrets.json"),
    });
    await store.load();
    await upsert(store, "tp-a", ["qwen4-max", "glm-5.3"], "sk-usage-secret-a");
    await upsert(store, "tp-b", ["qwen4-max"], "sk-usage-secret-b");

    const statuses: SupplierStatus[] = [
      status("tp-a", "qwen4-max", "closed"),
      status("tp-a", "glm-5.3", "open"),
      status("tp-b", "qwen4-max", "closed"),
    ];
    const view = buildDshPoolHealthView({
      document: store.getDocument(),
      statuses,
      defaultModelName: store.resolveEffectiveDefaultModelName(),
      degraded: false,
      nowMs: 1_765_000_000_000,
    });
    assert.equal(view.totalSupplierCount, 2);
    assert.equal(view.enabledSupplierCount, 2);
    assert.equal(view.modelChannelCount, 3);
    assert.equal(view.availableChannelCount, 2);
    assert.equal(view.trippedChannelCount, 1);
    assert.equal(view.availableSupplierCount, 2);
    assert.equal(view.defaultModelName, "qwen4-max");
    assert.equal(view.defaultModelTotalSuppliers, 2);
    assert.equal(view.defaultModelAvailableSuppliers, 2);

    const report = buildDshUsageReport(view);
    assert.equal(report.status, "available");
    if (report.status !== "available") return;
    assert.deepEqual(report.windows, []);
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("sk-usage-secret"), false);
    assert.equal(serialized.includes(".invalid"), false);
    assert.equal(serialized.includes("apiKey"), false);
    assert.equal(serialized.includes("@"), false, "no email material");

    // half-open 计入熔断中（与设置屏口径一致）。
    const halfOpenView = buildDshPoolHealthView({
      document: store.getDocument(),
      statuses: [status("tp-a", "qwen4-max", "half-open"), status("tp-a", "glm-5.3", "closed"), status("tp-b", "qwen4-max", "closed")],
      defaultModelName: "qwen4-max",
      degraded: false,
      nowMs: 1_765_000_000_000,
    });
    assert.equal(halfOpenView.trippedChannelCount, 1);
    assert.equal(halfOpenView.availableChannelCount, 2);
    assert.equal(halfOpenView.defaultModelAvailableSuppliers, 1);

    // 降级保护如实提示。
    const degradedReport = buildDshUsageReport({ ...view, degraded: true });
    assert.equal(degradedReport.status, "available");
    if (degradedReport.status !== "available") return;
    assert.ok((degradedReport.details ?? []).some((detail) => detail.id === "pool_degraded"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 派单 143-A DSH03：面板“当前活跃路由”语义是实际调度模型（DeepSeek），不是旧手动默认。
test("DSH03: 有启用供应商但无可用 DeepSeek 调度模型时路由如实显示未找到，不冒充无启用供应商", () => {
  const base: DshPoolHealthView = {
    observedAt: 1_765_000_000_000,
    totalSupplierCount: 2,
    enabledSupplierCount: 2,
    modelChannelCount: 2,
    availableChannelCount: 2,
    trippedChannelCount: 0,
    availableSupplierCount: 2,
    defaultModelName: null,
    defaultModelAvailableSuppliers: 0,
    defaultModelTotalSuppliers: 0,
    degraded: false,
  };
  const withoutDeepSeek = buildDshUsageReport(base);
  assert.equal(withoutDeepSeek.status, "available");
  if (withoutDeepSeek.status !== "available") return;
  const route = (withoutDeepSeek.details ?? []).find((detail) => detail.id === "pool_route");
  assert.equal(route?.label, "当前活跃路由");
  assert.equal(route?.value, "无可用 DeepSeek 调度模型");

  const emptyPool = buildDshUsageReport({ ...base, totalSupplierCount: 0, enabledSupplierCount: 0, modelChannelCount: 0, availableChannelCount: 0, availableSupplierCount: 0 });
  assert.equal(emptyPool.status, "available");
  if (emptyPool.status !== "available") return;
  assert.equal((emptyPool.details ?? []).find((detail) => detail.id === "pool_route")?.value, "无启用供应商");
});

test("B-DSH-2: invalid input and read failures degrade to unavailable without blocking the panel", async () => {
  const source = createDshUsageSource({
    isEnabled: () => true,
    readPool: () => { throw new Error("boom"); },
  });
  const invalid = await source.fetch({ mode: "other" });
  assert.equal(invalid.status, "unavailable");
  const failed = await source.fetch({ mode: "pool" });
  assert.equal(failed.status, "unavailable");
  if (failed.status !== "unavailable") return;
  assert.equal(failed.problem.kind, "no_quota");
});
