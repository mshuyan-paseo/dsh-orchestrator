/**
 * verify:ui — dsh-orchestrator real-browser E2E gate (dispatch 82-B2 / 120-C).
 *
 * REAL react + react-dom render the production settings screen + supplier
 * manager inside the faithful 0.22.2 PageLayout shell. Supplier CRUD and breaker
 * snapshot/clear-breaker/reset-state RPCs are bridged to the REAL server
 * SupplierStore + StateStore (temporary directory, never ~/.dsh), so [REDACTED]
 * redaction, cross-origin rejection, persistence, breaker badges/cooldown/lastError
 * and clear-breaker flows all run through production server code. Fetch/test RPCs
 * return delayed fixture results (documented-minimal; upstream network tests cover them).
 *
 * Run: node --experimental-strip-types tests/ui-e2e/verify-ui.mjs
 */
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessBrowser } from './launch-browser.mjs';
import { createBoundedTeardown } from './teardown.ts';
import { createServerContribution } from '../../index.server.ts';
import { SupplierStore } from '../../server/supplier-store.ts';
import { StateStore, QUOTA_RESET_POLICY, RATE_LIMIT_COOLDOWN_MS } from '../../server/state-store.ts';
import { DEFAULT_SETTINGS } from '../../shared/settings.ts';
import { compareDeepSeekModelNames, inferModelDefaults, isDeepSeekModelName } from '../../shared/suppliers.ts';
import { FakePaseo } from '../helpers.ts';

const REAL_API_KEY = 'sk-test-secret-key-1234567890abcd';
const REAL_SECRET_HEADER = 'header-secret-value-98765';
const MASKED_KEY = 'sk-t****abcd'; // maskApiKey: first4 + **** + last4
const BASE_URL = 'https://api.example.com/v1';
const CROSS_ORIGIN_URL = 'https://other.example.com/v1';

// 140-A（DSH-F1）：fs 故障注入开关——开启后 StateStore 的写盘测试替身抛出与生产同形的
// EACCES 错误（message 含真实主目录路径），复现瞬时文件锁/权限失败经 RPC→宿主→toast 的泄漏链。
let fsFault = false;
const FAULT_HOME_PATH = join(homedir(), '.paseo', 'plugin-data', 'dsh-orchestrator', 'state.json');
const fsFaultError = () => Object.assign(new Error(`EACCES: permission denied, open '${FAULT_HOME_PATH}'`), { code: 'EACCES' });

// ---- Node side: REAL SupplierStore + REAL StateStore behind the RPC bridge ----
// S1 (dispatch 137-A): every handle is created inside the main try below, so a setup
// failure (e.g. browser launch) still reaches the bounded finally teardown — no leak.
let tempDir;
let store;
let stateStore;
let server;
let browser;
let page;
let url;
// 140-A（DSH-F1）：reset-state/clear-breaker 经真实 createServerContribution 注册边界 handler
// 路由（含统一脱敏包装），不再由桥重复实现 handler 逻辑——UI 泄漏断言绑定真实生产边界。
let contributionCleanup;
const boundaryRpcs = new Map();
const uiPaseo = new FakePaseo();

const fixtureModels = [inferModelDefaults('qwen4-max'), inferModelDefaults('deepseek-v4.1-flash-1017')];
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const buildLiveSnapshot = (requestedModel) => {
  const now = Date.now();
  const doc = store.getDocument();
  const enabledSuppliers = doc.suppliers.filter((s) => s.enabled && s.models.length > 0);
  const modelMap = new Map();
  for (const s of enabledSuppliers) {
    for (const m of s.models) {
      const existing = modelMap.get(m.id) ?? {
        modelName: m.id,
        suppliers: [],
        thinkingOptionIds: m.thinkingLevels ?? [],
        highestThinkingOptionId: (m.thinkingLevels ?? []).at(-1) ?? 'auto',
      };
      if (!existing.suppliers.includes(s.id)) existing.suppliers.push(s.id);
      modelMap.set(m.id, existing);
    }
  }
  const availableModels = [...modelMap.values()];
  // 与真实引擎一致（派单 141）：自动目标只解析 DeepSeek（设置指定可用 DeepSeek 优先，否则最新）；
  // requestedModel 仅用于熔断查看器的特定模型查询。旧 defaultModel 不再影响自动调度目标。
  const schedulingPreference = doc.routingRoles?.schedulingModel?.trim() ?? '';
  const deepSeekNames = availableModels.map((m) => m.modelName).filter(isDeepSeekModelName).sort(compareDeepSeekModelNames);
  const preferredDeepSeek = schedulingPreference && isDeepSeekModelName(schedulingPreference)
    ? deepSeekNames.find((name) => name === schedulingPreference) ?? deepSeekNames.find((name) => name.toLowerCase() === schedulingPreference.toLowerCase())
    : undefined;
  const targetModel = requestedModel?.trim() || preferredDeepSeek || deepSeekNames[0] || 'deepseek';
  const candidates = enabledSuppliers
    .filter((s) => s.models.some((m) => m.id === targetModel))
    .map((s) => ({
      modelId: JSON.stringify([s.id, targetModel]),
      supplier: s.id,
      modelName: targetModel,
    }));
  const availableCandidates = stateStore.listAvailableCandidates(candidates, now);
  const statuses = stateStore.buildSupplierStatuses(candidates, now, targetModel);
  const nextResetAt = statuses
    .filter((s) => s.state === 'open' && typeof s.resetAt === 'number')
    .reduce((min, s) => Math.min(min, s.resetAt), QUOTA_RESET_POLICY.nextResetAt(now));
  return {
    updatedAt: now,
    targetModel,
    nextResetAt,
    canDispatch: availableCandidates.length > 0,
    availabilityReason: candidates.length === 0 ? 'no_models' : availableCandidates.length > 0 ? 'available' : 'all_exhausted',
    availableCount: availableCandidates.length,
    availableSuppliers: [...new Set(availableCandidates.map((c) => c.supplier))],
    effectiveThinkingOptionId: availableModels.find((m) => m.modelName === targetModel)?.thinkingOptionIds.includes('high')
      ? 'high'
      : availableModels.find((m) => m.modelName === targetModel)?.highestThinkingOptionId ?? 'high',
    availableModels,
    suppliers: statuses,
    recentJobs: stateStore.listRecentJobs(10),
    discoveryError: null,
    persistenceError: stateStore.persistenceError,
    failedNotificationCount: 0,
  };
};
const registryResult = () => ({ registry: store.getRegistryState(), catalogRefreshed: false });

async function dispatch(name, input) {
  switch (name) {
    case 'dsh-orchestrator.suppliers.get':
      return store.getRegistryState();
    case 'dsh-orchestrator.suppliers.upsert':
      await store.upsertSupplier(input);
      return { ...registryResult(), warning: null };
    case 'dsh-orchestrator.suppliers.delete':
      await store.deleteSupplier(input.supplierId);
      return registryResult();
    case 'dsh-orchestrator.suppliers.toggle':
      await store.toggleSupplier(input.supplierId, input.enabled);
      return registryResult();
    case 'dsh-orchestrator.suppliers.reorder':
      await store.reorderSupplier(input.supplierId, input.direction);
      return registryResult();
    case 'dsh-orchestrator.suppliers.routing-roles':
      await store.updateRoutingRoles(input.routingRoles);
      return registryResult();
    case 'dsh-orchestrator.suppliers.fetch-models':
      await delay(400); // observable loading window
      return { models: fixtureModels, latencyMs: 400 };
    case 'dsh-orchestrator.suppliers.test':
      await delay(400);
      return { ok: true, latencyMs: 400, modelCount: fixtureModels.length, error: null };
    case 'dsh-orchestrator.snapshot':
      return buildLiveSnapshot(input?.model);
    case 'dsh-orchestrator.clear-breaker':
      return boundaryRpcs.get('dsh-orchestrator.clear-breaker')(input ?? {}, { paseo: uiPaseo.asApi() });
    case 'dsh-orchestrator.reset-state':
      return boundaryRpcs.get('dsh-orchestrator.reset-state')(input ?? {}, { paseo: uiPaseo.asApi() });
    default:
      throw new Error(`verify:ui fixture has no RPC impl for ${name}`);
  }
}

// ---- Bundle the REAL client with esbuild (SDK aliased to faithful DOM doubles) ----
const hostDomPath = resolve('tests/ui-e2e/host-dom.tsx');
const bundle = await build({
  entryPoints: ['tests/ui-e2e/fixture.tsx'],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  sourcemap: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{
    name: 'browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: hostDomPath }));
    },
  }],
});

const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:14px system-ui;background:#f5f5f6;color:#222}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`;
const pageErrors = [];

let count = 0;
async function test(name, fn) {
  await fn();
  count += 1;
  console.log(`PASS ${count}: ${name}`);
}

const rectOf = (selector) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}, selector);
const toastWith = (text) => page.evaluate((t) => {
  const el = [...document.querySelectorAll('[data-toast-host] [role="alert"]')].find((n) => n.textContent.includes(t));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { text: el.textContent, height: r.height, width: r.width };
}, text);
const supplierIds = () => page.evaluate(() =>
  [...document.querySelectorAll('[data-testid^="dsh-managed-supplier-"]')].map((el) => el.getAttribute('data-testid').replace('dsh-managed-supplier-', '')));
const fillEditor = async ({ name, baseURL, apiKey, headers }) => {
  if (name !== undefined) await page.locator('[data-testid="dsh-editor-display-name"]').fill(name);
  if (baseURL !== undefined) await page.locator('[data-testid="dsh-editor-base-url"]').fill(baseURL);
  if (apiKey !== undefined) await page.locator('[data-testid="dsh-editor-api-key"]').fill(apiKey);
  if (headers !== undefined) await page.locator('[data-testid="dsh-editor-headers"]').fill(headers);
};
const addManualModel = async (modelId) => {
  await page.locator('[data-testid="dsh-editor-manual-model"]').fill(modelId);
  await page.locator('[data-testid="dsh-editor-add-manual-model"]').click();
};
const saveEditor = () => page.locator('[data-testid="dsh-editor-save"]').click();
const quietRpc = () => page.waitForFunction(() => window.fixture.rpcPending === 0);

try {
  tempDir = await mkdtemp(join(tmpdir(), 'dsh-ui-e2e-'));
  store = new SupplierStore({
    providersFilePath: join(tempDir, 'providers.json'),
    secretsFilePath: join(tempDir, 'secrets.json'),
  });
  await store.load();
  stateStore = new StateStore(join(tempDir, 'state.json'), {
    writeFile: async (path, data, encoding) => {
      if (fsFault) throw fsFaultError();
      await writeFile(path, data, encoding);
    },
  });
  await stateStore.load();

  // 真实注册边界：注入同一对 store，捕获 handler 供 reset/clear 路由；其余 RPC 沿用既有桥。
  const boundaryServer = {
    registerSettings: () => ({
      read: async () => ({ status: 'ready', revision: '1', values: { ...DEFAULT_SETTINGS } }),
      subscribe: () => () => {},
    }),
    addHook: () => () => {},
    handle: (contract, handler) => { boundaryRpcs.set(contract.name, handler); },
    registerProvider: () => {},
    registerUsageSource: () => {},
    notifications: { send: async () => ({ status: 'sent', notificationId: 'ui-n' }) },
  };
  contributionCleanup = createServerContribution({
    createDaemonClient: () => ({ switchAgentModelInPlace: async () => {}, withPaseoApi: async () => {}, dispose: async () => {} }),
    supplierStore: store,
    stateStore,
    dshHome: tempDir,
    recoveryDelaysMs: [60_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: () => ({ schedule: () => {}, runNow: async () => ({ removed: 0, skipped: 0, probeOk: true }), dispose: () => {} }),
  })(boundaryServer);

  server = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/rpc') {
      let body = '';
      for await (const chunk of req) body += chunk;
      try {
        const { name, input } = JSON.parse(body);
        const result = await dispatch(name, input);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;

  browser = await launchHeadlessBrowser();
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
  page.on('console', (msg) => { if (msg.type() === 'error') pageErrors.push(msg.text()); });

  await page.goto(url);
  await page.waitForSelector('[data-testid="dsh-supplier-manager-section"]');
  await quietRpc();

  await test('设置屏真实渲染于 0.22.2 PageLayout 滚动壳体，供应商管理节与空态可见', async () => {
    const shell = await rectOf('[data-testid="settings-detail-scroll-body"]');
    assert.ok(shell && shell.height > 0, `scroll shell pixels: ${JSON.stringify(shell)}`);
    const section = await rectOf('[data-testid="dsh-supplier-manager-section"]');
    assert.ok(section && section.height > 0, `manager section pixels: ${JSON.stringify(section)}`);
    assert.ok(await page.locator('[data-testid="dsh-supplier-empty"]').isVisible());
    // The shell is a real scroll container with bounded height.
    const scrollable = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="settings-detail-scroll-body"]');
      return el.scrollHeight >= el.clientHeight && getComputedStyle(el).overflowY === 'auto';
    });
    assert.ok(scrollable, 'PageLayout body is a real bounded scroll container');
  });

  await test('添加供应商（名称/baseURL/密钥/敏感头）+ 手动模型 → 真实保存成功', async () => {
    await page.locator('[data-testid="dsh-add-supplier-btn"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]');
    await fillEditor({ name: 'TokenPlan Alpha', baseURL: BASE_URL, apiKey: REAL_API_KEY, headers: `X-Api-Key: ${REAL_SECRET_HEADER}` });
    await addManualModel('custom-model-x');
    await saveEditor();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-toast-host] [role="alert"]')].some((n) => n.textContent.includes('已保存供应商')));
    await page.waitForSelector('[data-testid="dsh-managed-supplier-tokenplan-alpha"]');
    const view = store.getPublicView().find((s) => s.id === 'tokenplan-alpha');
    assert.ok(view, 'real store persisted the supplier');
    assert.equal(view.hasApiKey, true);
    assert.equal(view.apiKeyMasked, MASKED_KEY);
    assert.deepEqual(view.headers, { 'X-Api-Key': '[REDACTED]' }, 'real store redacts secret headers');
  });

  await test('重开编辑器：密钥输入框真实 value 恒空、占位提示沿用，敏感头恒为 [REDACTED]，全页零明文', async () => {
    await page.locator('[data-testid="dsh-edit-supplier-tokenplan-alpha"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]');
    const keyInput = page.locator('[data-testid="dsh-editor-api-key"]');
    assert.equal(await keyInput.inputValue(), '', 'the stored key never fills the input');
    assert.equal(await keyInput.getAttribute('placeholder'), '留空保持原密钥不变');
    assert.equal(await page.locator('[data-testid="dsh-editor-headers"]').inputValue(), 'X-Api-Key: [REDACTED]');
    const editorText = await page.locator('[data-testid="dsh-supplier-editor"]').textContent();
    assert.ok(editorText.includes(`已保存 ${MASKED_KEY}`), `masked key shown: ${editorText.slice(0, 200)}`);
    // Zero plaintext across rendered text AND every input/textarea value.
    const leak = await page.evaluate(({ key, header }) => {
      const texts = [document.body.textContent ?? ''];
      for (const el of document.querySelectorAll('input, textarea')) texts.push(el.value ?? '');
      return texts.some((t) => t.includes(key) || t.includes(header));
    }, { key: REAL_API_KEY, header: REAL_SECRET_HEADER });
    assert.equal(leak, false, 'no plaintext secret anywhere in the real DOM');
  });

  await test('跨 origin 修改 baseURL 保存被拒：错误文案真实渲染可见（像素高度>0），存储不变', async () => {
    await fillEditor({ baseURL: CROSS_ORIGIN_URL });
    await saveEditor();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-toast-host] [role="alert"]')].some((n) => n.textContent.includes('修改服务器地址后请重新填写以下敏感请求头')));
    const toast = await toastWith('修改服务器地址后请重新填写以下敏感请求头');
    assert.ok(toast && toast.height > 0, `rejection toast pixels: ${JSON.stringify(toast)}`);
    assert.ok(toast.text.includes('X-Api-Key'), `names the headers to re-enter: ${toast.text}`);
    const view = store.getPublicView().find((s) => s.id === 'tokenplan-alpha');
    assert.equal(view.baseURL, BASE_URL, 'cross-origin save persisted nothing');
    assert.deepEqual(view.headers, { 'X-Api-Key': '[REDACTED]' });
  });

  await test('240-O R106 D1：跨源改地址后密钥留空被拒，界面不再显示留空沿用，拒绝保存且磁盘不变', async () => {
    const editorText = await page.locator('[data-testid="dsh-supplier-editor"]').textContent();
    assert.equal(editorText.includes('留空则沿用'), false, `cross-origin editor must not keep the keep-on-blank wording: ${editorText}`);
    const keyInput = page.locator('[data-testid="dsh-editor-api-key"]');
    const placeholder = (await keyInput.getAttribute('placeholder')) ?? '';
    assert.notEqual(placeholder, '留空保持原密钥不变', 'cross-origin key placeholder must change');
    assert.equal(placeholder.includes('留空'), false, `cross-origin placeholder must not hint keep-on-blank: ${placeholder}`);
    const toast = await toastWith('修改服务器地址后请重新填写 API Key，或选择清除后再保存');
    assert.ok(toast && toast.height > 0, `API Key re-entry prompt must be rendered with real pixels: ${JSON.stringify(toast)}`);
    assert.ok(toast.text.includes('X-Api-Key'), `combined rejection keeps naming the header: ${toast.text}`);
    assert.equal(store.getDocument().suppliers.find((s) => s.id === 'tokenplan-alpha').baseURL, BASE_URL, 'cross-origin key-blank save persisted nothing');
    assert.equal(store.getSecret('tokenplan-alpha'), REAL_API_KEY, 'stored key remains bound to the old origin');
    const providersRaw = await readFile(join(tempDir, 'providers.json'), 'utf8');
    assert.equal(providersRaw.includes(CROSS_ORIGIN_URL), false, 'providers.json untouched by rejected save');
    const secretsRaw = await readFile(join(tempDir, 'secrets.json'), 'utf8');
    assert.ok(secretsRaw.includes(REAL_API_KEY), 'secrets.json untouched by rejected save');
  });

  await test('同 origin 恢复保存成功：占位敏感头由真实存储回填', async () => {
    await fillEditor({ baseURL: BASE_URL });
    await saveEditor();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-toast-host] [role="alert"]')].some((n) => n.textContent.includes('已保存供应商')));
    await quietRpc();
    const view = store.getPublicView().find((s) => s.id === 'tokenplan-alpha');
    assert.equal(view.baseURL, BASE_URL);
    // The real store backfilled the placeholder from the stored secret header.
    assert.equal(store.getDocument().suppliers.find((s) => s.id === 'tokenplan-alpha').headers['X-Api-Key'], REAL_SECRET_HEADER);
  });

  await test('240-O R106 D3：真实浏览器保存非法请求头被拒并指出具体请求头，编辑器保留且存储不变', async () => {
    const providersBefore = await readFile(join(tempDir, 'providers.json'), 'utf8');
    const secretsBefore = await readFile(join(tempDir, 'secrets.json'), 'utf8');
    await page.locator('[data-testid="dsh-add-supplier-btn"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]');
    await fillEditor({
      name: 'Bad Header Probe',
      baseURL: 'https://bad-header.example.com/v1',
      apiKey: 'sk-fake-ui-invalid-header-key-0001',
      headers: 'Bad Name: value',
    });
    await addManualModel('bad-header-model');
    const inlineError = page.locator('[data-testid="dsh-editor-headers-error"]');
    await inlineError.waitFor({ state: 'visible' });
    const inlineText = await inlineError.textContent();
    const inlineRect = await rectOf('[data-testid="dsh-editor-headers-error"]');
    assert.ok(inlineText.includes('Bad Name'), `inline header error must name the concrete header: ${inlineText}`);
    assert.ok(inlineRect && inlineRect.height > 0, `inline header error must be visible with real pixels: ${JSON.stringify(inlineRect)}`);
    await saveEditor();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-toast-host] [role="alert"]')].some((n) => n.textContent.includes('Bad Name')));
    const toast = await toastWith('Bad Name');
    assert.ok(toast && toast.height > 0, `rejected save toast must render with real pixels: ${JSON.stringify(toast)}`);
    await quietRpc();
    assert.equal(await page.locator('[data-testid="dsh-managed-supplier-bad-header-probe"]').count(), 0, 'invalid header supplier must never be saved');
    assert.equal(await readFile(join(tempDir, 'providers.json'), 'utf8'), providersBefore, 'providers.json unchanged');
    assert.equal(await readFile(join(tempDir, 'secrets.json'), 'utf8'), secretsBefore, 'secrets.json unchanged');
    assert.ok(await page.locator('[data-testid="dsh-supplier-editor"]').isVisible(), 'editor stays open for correction');
    // Change the header to a valid token and cancel: nothing from this rejected draft persists.
    await page.locator('[data-testid="dsh-editor-headers"]').fill('X-Good: value');
    await inlineError.waitFor({ state: 'detached' });
    await page.locator('[data-testid="dsh-editor-cancel"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]', { state: 'detached' });
  });

  await test('真实点击「测试连通性」：loading 在途无结果 → 结果态文本像素可见', async () => {
    await page.locator('[data-testid="dsh-edit-supplier-tokenplan-alpha"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]');
    await quietRpc();
    await page.locator('[data-testid="dsh-editor-test-conn"]').click();
    await page.waitForFunction(() => window.fixture.rpcPending > 0);
    const duringFlight = await page.evaluate(() => document.body.textContent.includes('连通正常'));
    assert.equal(duringFlight, false, 'no result while the request is in flight');
    await page.waitForFunction(() => document.body.textContent.includes('连通正常'));
    const resultRect = await page.evaluate(() => {
      const el = [...document.querySelectorAll('span')].find((n) => n.textContent.startsWith('连通正常'));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { height: r.height, text: el.textContent };
    });
    assert.ok(resultRect && resultRect.height > 0, `result pixels: ${JSON.stringify(resultRect)}`);
    assert.ok(resultRect.text.includes('2 个模型'), resultRect.text);
  });

  await test('真实点击「获取可用模型」：loading → 模型目录真实渲染', async () => {
    await quietRpc();
    await page.locator('[data-testid="dsh-editor-fetch-models"]').click();
    await page.waitForFunction(() => window.fixture.rpcPending > 0);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="dsh-model-check-"]').length >= 3);
    assert.ok(await page.locator('[data-testid="dsh-model-check-qwen4-max"]').isVisible());
    assert.ok(await page.locator('[data-testid="dsh-model-check-deepseek-v4.1-flash-1017"]').isVisible());
    const toast = await toastWith('获取到 2 个模型');
    assert.ok(toast && toast.height > 0);
  });

  await test('真实点击模型勾选、推理档展开与勾选、手动添加模型 ID', async () => {
    // Select the discovered qwen4-max via its real checkbox.
    await page.locator('[data-testid="dsh-model-check-qwen4-max"]').click();
    assert.equal(await page.locator('[data-testid="dsh-model-check-qwen4-max"]').getAttribute('aria-checked'), 'true');
    await page.waitForFunction(() => document.body.textContent.includes('当前已勾选 2 个模型'));
    // Expand the model config: numeric inputs + thinking levels render.
    await page.locator('[data-testid="dsh-model-config-toggle-qwen4-max"]').click();
    await page.waitForSelector('[data-testid="dsh-model-context-window-qwen4-max"]');
    const thinkingHigh = page.locator('[data-testid="dsh-model-thinking-qwen4-max-high"]');
    await thinkingHigh.waitFor({ state: 'visible' });
    const beforeIcon = await thinkingHigh.locator('[data-icon]').getAttribute('data-icon');
    await thinkingHigh.click();
    await page.waitForFunction((before) => {
      const el = document.querySelector('[data-testid="dsh-model-thinking-qwen4-max-high"] [data-icon]');
      return el && el.getAttribute('data-icon') !== before;
    }, beforeIcon);
    // R44 (派单 131-C)：qwen4-max 官方档位不含 minimal —— 未展开时不得渲染 minimal 芯片，
    // 且官方列表窄于全局 7 档时必须出现「显示全部 7 档」开关；点击后才展开全部 7 档。
    assert.equal(await page.locator('[data-testid="dsh-model-thinking-qwen4-max-minimal"]').count(), 0);
    const allToggle = page.locator('[data-testid="dsh-model-all-thinking-qwen4-max"]');
    assert.equal(await allToggle.count(), 1);
    await allToggle.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid^="dsh-model-thinking-qwen4-max-"]').length >= 7);
    // Manual model id addition through the real input + button.
    await addManualModel('another-manual-model');
    await page.waitForSelector('[data-testid="dsh-model-check-another-manual-model"]');
    assert.equal(await page.locator('[data-testid="dsh-model-check-another-manual-model"]').getAttribute('aria-checked'), 'true');
    // Cancel the editor; nothing of this draft session should persist.
    await page.locator('[data-testid="dsh-editor-cancel"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]', { state: 'detached' });
  });

  await test('供应商上下移排序：真实点击改变渲染顺序与真实存储顺序', async () => {
    await page.locator('[data-testid="dsh-add-supplier-btn"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]');
    await fillEditor({ name: 'TokenPlan Beta', baseURL: 'https://beta.example.com/v1' });
    await addManualModel('beta-model');
    await saveEditor();
    await page.waitForSelector('[data-testid="dsh-managed-supplier-tokenplan-beta"]');
    await quietRpc();
    assert.deepEqual(await supplierIds(), ['tokenplan-alpha', 'tokenplan-beta']);
    await page.locator('[data-testid="dsh-move-up-tokenplan-beta"]').click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid^="dsh-managed-supplier-"]')].map((el) => el.getAttribute('data-testid'));
      return ids[0] === 'dsh-managed-supplier-tokenplan-beta';
    });
    assert.deepEqual(await supplierIds(), ['tokenplan-beta', 'tokenplan-alpha']);
    assert.deepEqual(store.getDocument().suppliers.map((s) => s.id), ['tokenplan-beta', 'tokenplan-alpha']);
    await page.locator('[data-testid="dsh-move-down-tokenplan-beta"]').click();
    await page.waitForFunction(() => {
      const ids = [...document.querySelectorAll('[data-testid^="dsh-managed-supplier-"]')].map((el) => el.getAttribute('data-testid'));
      return ids[0] === 'dsh-managed-supplier-tokenplan-alpha';
    });
    assert.deepEqual(await supplierIds(), ['tokenplan-alpha', 'tokenplan-beta']);
  });

  await test('派单 141：无 DeepSeek 模型时桌面与 390 宽都给出清楚提示，只渲染“自动”选项且不横向溢出', async () => {
    const readScheduling = () => page.evaluate(() => {
      const row = document.querySelector('div[data-testid="dsh-role-schedulingModel"]');
      const select = document.querySelector('select[data-testid="dsh-role-schedulingModel"]');
      const rRow = row?.getBoundingClientRect();
      const rSelect = select?.getBoundingClientRect();
      const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
      return {
        rowText: row?.textContent ?? '',
        options: select ? [...select.querySelectorAll('option')].map((o) => ({ value: o.value, label: o.textContent })) : [],
        value: select?.value ?? null,
        rowRect: rRow ? { left: rRow.left, right: rRow.right, width: rRow.width, height: rRow.height } : null,
        selectRect: rSelect ? { left: rSelect.left, right: rSelect.right, width: rSelect.width, height: rSelect.height } : null,
        docScrollWidth: document.documentElement.scrollWidth,
        shellScrollWidth: shell?.scrollWidth ?? 0,
        shellClientWidth: shell?.clientWidth ?? 0,
      };
    });
    const assertNoDeepSeekHint = (view, label, maxWidth) => {
      assert.ok(view.rowRect && view.rowRect.height > 0, `${label}: scheduling row has pixels ${JSON.stringify(view.rowRect)}`);
      assert.ok(view.rowRect.left >= -1 && view.rowRect.right <= maxWidth + 1, `${label}: row bounds ${JSON.stringify(view.rowRect)}`);
      assert.ok(view.rowText.includes('调度模型（DeepSeek）'), `${label}: label visible`);
      assert.ok(view.rowText.includes('未发现可用的 DeepSeek 模型'), `${label}: explicit no-DeepSeek hint ${view.rowText}`);
      assert.ok(view.rowText.includes('不会改用其他模型'), `${label}: explains no fallback to other models`);
      assert.deepEqual(view.options, [{ value: '', label: '自动（DeepSeek 最新版本）' }], `${label}: only 自动 option without DeepSeek`);
      assert.equal(view.value, '', `${label}: defaults to auto`);
      assert.ok(view.selectRect && view.selectRect.height > 0 && view.selectRect.left >= -1 && view.selectRect.right <= maxWidth + 1, `${label}: select visible in viewport ${JSON.stringify(view.selectRect)}`);
      assert.ok(view.docScrollWidth <= maxWidth, `${label}: no document horizontal overflow ${view.docScrollWidth}`);
      assert.ok(view.shellScrollWidth <= view.shellClientWidth + 1, `${label}: no shell horizontal overflow`);
    };
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForSelector('select[data-testid="dsh-role-schedulingModel"]');
    assertNoDeepSeekHint(await readScheduling(), 'desktop', 1280);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(100);
    assertNoDeepSeekHint(await readScheduling(), 'mobile390', 390);
    // 旧三角色控件不存在。
    for (const legacy of ['defaultModel', 'fastModel', 'complexModel']) {
      assert.equal(await page.locator(`select[data-testid="dsh-role-${legacy}"]`).count(), 0, `legacy role ${legacy} must be removed`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(100);
  });

  await test('派单 141：真实浏览器桌面选择调度模型→保存→重开保留，只列 DeepSeek 与自动', async () => {
    // 通过真实 SupplierStore 给现有供应商追加模型（含 qwen 和两个 DeepSeek 版本），再重开页面读取。
    const alpha = store.getDocument().suppliers.find((s) => s.id === 'tokenplan-alpha');
    assert.ok(alpha, 'fixture supplier exists');
    await store.upsertSupplier({
      supplier: {
        ...alpha,
        models: [
          ...alpha.models,
          inferModelDefaults('qwen4-max'),
          inferModelDefaults('deepseek-v4.1-flash-1017'),
          inferModelDefaults('deepseek-v4.1-flash-1214'),
        ],
      },
    });
    await page.reload();
    await page.waitForSelector('select[data-testid="dsh-role-schedulingModel"]');
    await quietRpc();
    const readSelect = () => page.evaluate(() => {
      const row = document.querySelector('div[data-testid="dsh-role-schedulingModel"]');
      const select = document.querySelector('select[data-testid="dsh-role-schedulingModel"]');
      const r = row?.getBoundingClientRect();
      return {
        options: select ? [...select.querySelectorAll('option')].map((o) => ({ value: o.value, label: o.textContent })) : [],
        value: select?.value ?? null,
        rowText: row?.textContent ?? '',
        rect: r ? { left: r.left, right: r.right, height: r.height } : null,
        docScrollWidth: document.documentElement.scrollWidth,
        shellScrollWidth: document.querySelector('[data-testid="settings-detail-scroll-body"]')?.scrollWidth ?? 0,
        shellClientWidth: document.querySelector('[data-testid="settings-detail-scroll-body"]')?.clientWidth ?? 0,
      };
    });
    const waitStoredSchedulingModel = async (expected) => {
      for (let i = 0; i < 120; i += 1) {
        if (store.getDocument().routingRoles.schedulingModel === expected) return;
        await delay(50);
      }
      throw new Error(`store did not persist schedulingModel=${expected}`);
    };
    const expectedOptions = [
      { value: '', label: '自动（DeepSeek 最新版本）' },
      { value: 'deepseek-v4.1-flash-1017', label: 'deepseek-v4.1-flash-1017' },
      { value: 'deepseek-v4.1-flash-1214', label: 'deepseek-v4.1-flash-1214' },
    ];
    let view = await readSelect();
    assert.deepEqual(view.options, expectedOptions, '只列 DeepSeek（含自动），qwen/custom 不得出现');
    assert.ok(!view.options.some((o) => o.value.includes('qwen') || o.value.includes('custom') || o.value.includes('beta')));
    assert.ok(view.rowText.includes('调度默认固定使用 DeepSeek'), '派单 166：默认仍固定 DeepSeek');
    assert.ok(view.rowText.includes('最高档连续两轮未完成主体'), '派单 166：设置说明同步最高档连续两轮条件');
    assert.ok(view.rowText.includes('程序核验') && view.rowText.includes('千问 max'), '派单 166：设置说明同步程序核验后升级千问 max');
    assert.ok(!view.rowText.includes('调度固定使用 DeepSeek'), '派单 166：不得残留旧的“固定使用”绝对措辞');
    assert.ok(!view.rowText.includes('未发现可用的 DeepSeek 模型'));
    assert.equal(view.value, '', '未选择时显示自动');

    await page.locator('select[data-testid="dsh-role-schedulingModel"]').selectOption('deepseek-v4.1-flash-1017');
    await waitStoredSchedulingModel('deepseek-v4.1-flash-1017');
    await quietRpc();
    assert.equal(await page.locator('select[data-testid="dsh-role-schedulingModel"]').inputValue(), 'deepseek-v4.1-flash-1017');
    const saved = store.getDocument().routingRoles;
    assert.equal(saved.schedulingModel, 'deepseek-v4.1-flash-1017');
    assert.equal(saved.defaultModel, '', '旧 defaultModel 未被调度选择污染');
    assert.equal(saved.fastModel, '');
    assert.equal(saved.complexModel, '');
    const persisted = JSON.parse(await readFile(join(tempDir, 'providers.json'), 'utf8'));
    assert.equal(persisted.routingRoles.schedulingModel, 'deepseek-v4.1-flash-1017', '真实落盘文件包含调度模型');
    assert.deepEqual(persisted.routingRoles, { defaultModel: '', fastModel: '', complexModel: '', schedulingModel: 'deepseek-v4.1-flash-1017' });

    // 重开页面：从真实磁盘存储重新加载，选择保留。
    await page.reload();
    await page.waitForSelector('select[data-testid="dsh-role-schedulingModel"]');
    await quietRpc();
    view = await readSelect();
    assert.equal(view.value, 'deepseek-v4.1-flash-1017', '桌面重开后保留用户选择的 DeepSeek');
    assert.deepEqual(view.options, expectedOptions, '重开后仍只列 DeepSeek 与自动');
    assert.ok(view.rect && view.rect.height > 0 && view.rect.left >= -1 && view.rect.right <= 1281);
    assert.ok(view.docScrollWidth <= 1280 && view.shellScrollWidth <= view.shellClientWidth + 1);
  });

  await test('派单 141：390×844 窄屏真实选择另一个 DeepSeek→保存→重开保留，无裁切无横向溢出', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('select[data-testid="dsh-role-schedulingModel"]');
    await page.waitForTimeout(100);
    const before = await page.evaluate(() => {
      const row = document.querySelector('div[data-testid="dsh-role-schedulingModel"]');
      const select = document.querySelector('select[data-testid="dsh-role-schedulingModel"]');
      const rRow = row?.getBoundingClientRect();
      const rSelect = select?.getBoundingClientRect();
      return {
        value: select?.value ?? null,
        options: select ? [...select.querySelectorAll('option')].map((o) => o.value) : [],
        row: rRow ? { left: rRow.left, right: rRow.right, height: rRow.height } : null,
        select: rSelect ? { left: rSelect.left, right: rSelect.right, height: rSelect.height } : null,
        docScrollWidth: document.documentElement.scrollWidth,
        shellScrollWidth: document.querySelector('[data-testid="settings-detail-scroll-body"]')?.scrollWidth ?? 0,
        shellClientWidth: document.querySelector('[data-testid="settings-detail-scroll-body"]')?.clientWidth ?? 0,
      };
    });
    assert.equal(before.value, 'deepseek-v4.1-flash-1017', '切到 390 宽仍保留桌面保存的选择');
    assert.deepEqual(before.options, ['', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214']);
    assert.ok(before.row && before.row.height > 0 && before.row.left >= -1 && before.row.right <= 391, `mobile row clipped: ${JSON.stringify(before.row)}`);
    assert.ok(before.select && before.select.height > 0 && before.select.left >= -1 && before.select.right <= 391, `mobile select clipped: ${JSON.stringify(before.select)}`);
    assert.ok(before.docScrollWidth <= 390 && before.shellScrollWidth <= before.shellClientWidth + 1, `mobile overflow: ${JSON.stringify(before)}`);

    await page.locator('select[data-testid="dsh-role-schedulingModel"]').selectOption('deepseek-v4.1-flash-1214');
    for (let i = 0; i < 120; i += 1) {
      if (store.getDocument().routingRoles.schedulingModel === 'deepseek-v4.1-flash-1214') break;
      await delay(50);
    }
    assert.equal(store.getDocument().routingRoles.schedulingModel, 'deepseek-v4.1-flash-1214', '390 宽真实选择已写入真实 Store');
    await quietRpc();
    assert.equal(await page.locator('select[data-testid="dsh-role-schedulingModel"]').inputValue(), 'deepseek-v4.1-flash-1214');

    await page.reload();
    await page.waitForSelector('select[data-testid="dsh-role-schedulingModel"]');
    await quietRpc();
    await page.waitForTimeout(100);
    const after = await page.evaluate(() => {
      const row = document.querySelector('div[data-testid="dsh-role-schedulingModel"]');
      const select = document.querySelector('select[data-testid="dsh-role-schedulingModel"]');
      const rRow = row?.getBoundingClientRect();
      const rSelect = select?.getBoundingClientRect();
      return {
        value: select?.value ?? null,
        row: rRow ? { left: rRow.left, right: rRow.right, height: rRow.height } : null,
        select: rSelect ? { left: rSelect.left, right: rSelect.right, height: rSelect.height } : null,
        docScrollWidth: document.documentElement.scrollWidth,
        shellScrollWidth: document.querySelector('[data-testid="settings-detail-scroll-body"]')?.scrollWidth ?? 0,
        shellClientWidth: document.querySelector('[data-testid="settings-detail-scroll-body"]')?.clientWidth ?? 0,
      };
    });
    assert.equal(after.value, 'deepseek-v4.1-flash-1214', '390 宽重开后保留手机端保存的选择');
    assert.ok(after.row && after.row.height > 0 && after.row.left >= -1 && after.row.right <= 391, `mobile reload row clipped: ${JSON.stringify(after.row)}`);
    assert.ok(after.select && after.select.left >= -1 && after.select.right <= 391, `mobile reload select clipped: ${JSON.stringify(after.select)}`);
    assert.ok(after.docScrollWidth <= 390 && after.shellScrollWidth <= after.shellClientWidth + 1, `mobile reload overflow: ${JSON.stringify(after)}`);
    const persisted = JSON.parse(await readFile(join(tempDir, 'providers.json'), 'utf8'));
    assert.equal(persisted.routingRoles.schedulingModel, 'deepseek-v4.1-flash-1214');
    for (const legacy of ['defaultModel', 'fastModel', 'complexModel']) assert.ok(Object.hasOwn(persisted.routingRoles, legacy), `legacy field ${legacy} stays persisted`);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(100);
  });

  await test('真实 StateStore 熔断态渲染（supplier_unavailable 短冷却 / quota / half-open + lastError）与真实点击清除熔断', async () => {
    const modelName = 'shared-breaker-model';
    await store.upsertSupplier({
      supplier: {
        id: 'sup-unavail',
        displayName: 'Sup Unavail',
        enabled: true,
        baseURL: 'https://unavail.example.com/v1',
        models: [inferModelDefaults(modelName)],
      },
    });
    await store.upsertSupplier({
      supplier: {
        id: 'sup-quota',
        displayName: 'Sup Quota',
        enabled: true,
        baseURL: 'https://quota.example.com/v1',
        models: [inferModelDefaults(modelName)],
      },
    });
    await store.upsertSupplier({
      supplier: {
        id: 'sup-half',
        displayName: 'Sup Half',
        enabled: true,
        baseURL: 'https://half.example.com/v1',
        models: [inferModelDefaults(modelName)],
      },
    });
    await store.updateRoutingRoles({ defaultModel: modelName, fastModel: modelName, complexModel: modelName });
    const now = Date.now();
    await stateStore.saveBreakerMutation((draft) => {
      draft[JSON.stringify(['sup-unavail', modelName])] = {
        modelId: JSON.stringify(['sup-unavail', modelName]),
        supplier: 'sup-unavail',
        modelName,
        state: 'open',
        tripKind: 'supplier_unavailable',
        trippedAt: now - 5_000,
        resetAt: now + RATE_LIMIT_COOLDOWN_MS,
        lastError: '[HTTP 502 upstream_proxy_error] connect ETIMEDOUT 203.0.113.10:443',
        tripCount: 1,
        consecutiveBurstTrips: 0,
        probeInFlightJobId: null,
        probeLeaseExpiresAt: null,
        lastSuccessAt: null,
      };
      draft[JSON.stringify(['sup-quota', modelName])] = {
        modelId: JSON.stringify(['sup-quota', modelName]),
        supplier: 'sup-quota',
        modelName,
        state: 'open',
        tripKind: 'quota',
        trippedAt: now - 10_000,
        resetAt: now + 86_400_000,
        lastError: '[HTTP 402 AllocationQuota] insufficient balance',
        tripCount: 2,
        consecutiveBurstTrips: 0,
        probeInFlightJobId: null,
        probeLeaseExpiresAt: null,
        lastSuccessAt: null,
      };
      draft[JSON.stringify(['sup-half', modelName])] = {
        modelId: JSON.stringify(['sup-half', modelName]),
        supplier: 'sup-half',
        modelName,
        state: 'open',
        tripKind: 'supplier_unavailable',
        trippedAt: now - 180_000,
        resetAt: now - 1_000,
        lastError: '[HTTP 502 upstream_proxy_error] socket hang up',
        tripCount: 1,
        consecutiveBurstTrips: 0,
        probeInFlightJobId: null,
        probeLeaseExpiresAt: null,
        lastSuccessAt: null,
      };
    });

    await page.locator('[data-testid="dsh-refresh-models"]').click();
    // 派单 141：旧 defaultModel 不再决定自动调度目标；熔断查看器通过真实的模型查看筛选
    // 选择 shared-breaker-model，随后 clear-breaker 的 viewModel 与该查询一致。
    await page.waitForFunction((targetModelName) => {
      const select = document.querySelector('select[data-testid="dsh-breaker-model-filter"]');
      return select && [...select.options].some((option) => option.value === targetModelName);
    }, modelName);
    await page.locator('select[data-testid="dsh-breaker-model-filter"]').selectOption(modelName);
    await page.waitForSelector('[data-testid="dsh-supplier-sup-unavail"]');
    await page.waitForSelector('[data-testid="dsh-supplier-sup-quota"]');
    await page.waitForSelector('[data-testid="dsh-supplier-sup-half"]');

    const unavailText = await page.locator('[data-testid="dsh-supplier-sup-unavail"]').textContent();
    assert.ok(unavailText.includes('冷却中'), unavailText);
    assert.ok(unavailText.includes('上游网络/网关不可达（短冷却）'), unavailText);
    assert.ok(unavailText.includes('connect ETIMEDOUT'), unavailText);
    const quotaText = await page.locator('[data-testid="dsh-supplier-sup-quota"]').textContent();
    assert.ok(quotaText.includes('已熔断'), quotaText);
    assert.ok(quotaText.includes('AllocationQuota'), quotaText);
    const halfText = await page.locator('[data-testid="dsh-supplier-sup-half"]').textContent();
    assert.ok(halfText.includes('待试探'), halfText);

    // Single-source clear restores only sup-unavail in real StateStore.
    await page.locator('[data-testid="dsh-clear-sup-unavail"]').click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="dsh-supplier-sup-unavail"]');
      return el && el.textContent.includes('正常');
    });
    assert.equal(stateStore.effectiveState(JSON.stringify(['sup-unavail', modelName])), 'closed');
    assert.equal(stateStore.effectiveState(JSON.stringify(['sup-quota', modelName])), 'open');

    // Clear all restores remaining tripped suppliers in real StateStore.
    await page.locator('[data-testid="dsh-clear-all-breakers"] button').click();
    await page.waitForFunction(() => {
      const q = document.querySelector('[data-testid="dsh-supplier-sup-quota"]');
      const h = document.querySelector('[data-testid="dsh-supplier-sup-half"]');
      return q && h && q.textContent.includes('正常') && h.textContent.includes('正常');
    });
    assert.equal(stateStore.effectiveState(JSON.stringify(['sup-quota', modelName])), 'closed');
    assert.equal(stateStore.effectiveState(JSON.stringify(['sup-half', modelName])), 'closed');
  });

  await test('390×844 移动端窄屏渲染无水平溢出', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(100);
    const layout = await page.evaluate(() => {
      const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
      const section = document.querySelector('[data-testid="dsh-supplier-manager-section"]');
      const refresh = document.querySelector('[data-testid="dsh-refresh-models"]');
      const rShell = shell?.getBoundingClientRect();
      const rSec = section?.getBoundingClientRect();
      const rRefresh = refresh?.getBoundingClientRect();
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        shellScrollWidth: shell?.scrollWidth ?? 0,
        shellClientWidth: shell?.clientWidth ?? 0,
        shellHeight: rShell?.height ?? 0,
        secRight: rSec?.right ?? 0,
        secHeight: rSec?.height ?? 0,
        refreshRight: rRefresh?.right ?? 0,
        refreshHeight: rRefresh?.height ?? 0,
      };
    });
    assert.ok(layout.docScrollWidth <= 390, `document overflows horizontally: ${JSON.stringify(layout)}`);
    assert.ok(layout.shellScrollWidth <= layout.shellClientWidth + 1, `scroll shell overflows: ${JSON.stringify(layout)}`);
    assert.ok(layout.secHeight > 0 && layout.secRight <= 391, `manager section clipped: ${JSON.stringify(layout)}`);
    assert.ok(layout.refreshHeight > 0 && layout.refreshRight <= 391, `refresh button clipped: ${JSON.stringify(layout)}`);
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  await test('390×844 供应商编辑器展开态：真实点击展开模型参数与推理档芯片无裁切无横向溢出', async () => {
    // O8 (dispatch 137-A): the mobile viewport must also cover the EXPANDED supplier editor
    // (model config + flexWrap thinking chips), not just the collapsed manager section.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(100);
    await page.locator('[data-testid="dsh-edit-supplier-tokenplan-alpha"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]');
    await quietRpc();
    const editorRect = await rectOf('[data-testid="dsh-supplier-editor"]');
    assert.ok(editorRect && editorRect.height > 0, `editor pixels: ${JSON.stringify(editorRect)}`);
    assert.ok(editorRect.left >= -1 && editorRect.left + editorRect.width <= 391, `editor clipped: ${JSON.stringify(editorRect)}`);
    // Expand the saved model's config through a real click.
    await page.locator('[data-testid="dsh-model-config-toggle-custom-model-x"]').click();
    await page.waitForSelector('[data-testid="dsh-model-context-window-custom-model-x"]');
    for (const id of ['dsh-model-context-window-custom-model-x', 'dsh-model-max-tokens-custom-model-x']) {
      const r = await rectOf(`[data-testid="${id}"]`);
      assert.ok(r && r.height > 0 && r.left >= -1 && r.left + r.width <= 391, `numeric input clipped: ${id} ${JSON.stringify(r)}`);
    }
    // Every flexWrap thinking chip stays inside the viewport with real pixels.
    const chips = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid^="dsh-model-thinking-custom-model-x-"], [data-testid="dsh-model-no-thinking-custom-model-x"]')].map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.getAttribute('data-testid'), left: r.left, right: r.right, height: r.height };
      }));
    assert.ok(chips.length >= 2, `thinking chips rendered: ${chips.length}`);
    for (const c of chips) {
      assert.ok(c.height > 0 && c.left >= -1 && c.right <= 391, `chip clipped/overflow: ${JSON.stringify(c)}`);
    }
    // Real click toggles a chip's checked state in the expanded mobile editor. The thinking
    // chips express checked state via the CheckSquare/Square icon (no accessibilityState),
    // so assert the icon flip — same mechanism as the desktop chip test above.
    const chipId = chips[0].id;
    const iconSel = `[data-testid="${chipId}"] [data-icon]`;
    const before = await page.locator(iconSel).getAttribute('data-icon');
    await page.locator(`[data-testid="${chipId}"]`).click();
    await page.waitForFunction(({ sel, prev }) =>
      document.querySelector(sel)?.getAttribute('data-icon') !== prev, { sel: iconSel, prev: before });
    // Zero horizontal overflow with the editor fully expanded.
    const layout = await page.evaluate(() => {
      const shell = document.querySelector('[data-testid="settings-detail-scroll-body"]');
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        shellScrollWidth: shell?.scrollWidth ?? 0,
        shellClientWidth: shell?.clientWidth ?? 0,
      };
    });
    assert.ok(layout.docScrollWidth <= 390, `document overflows horizontally (expanded editor): ${JSON.stringify(layout)}`);
    assert.ok(layout.shellScrollWidth <= layout.shellClientWidth + 1, `scroll shell overflows (expanded editor): ${JSON.stringify(layout)}`);
    await page.locator('[data-testid="dsh-editor-cancel"]').click();
    await page.waitForSelector('[data-testid="dsh-supplier-editor"]', { state: 'detached' });
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  await test('真实 StateStore 损坏隔离 → 设置屏写保护降级 hint 主目录脱敏 → 真实点击隔离并重建恢复', async () => {
    // M1-U9 (dispatch 137-A): the persistenceError UI display boundary — the real server
    // StateStore quarantines a corrupt file and the settings screen renders the degraded
    // hint with the backup path normalized to ~ (zero OS username / home prefix leakage).
    await writeFile(stateStore.filePath, '{ not json', 'utf8');
    await stateStore.load();
    assert.ok(stateStore.persistenceError, 'corruption must quarantine into write-protected degradation');
    await page.locator('[data-testid="dsh-refresh-models"]').click();
    await page.waitForSelector('[data-testid="dsh-persistence-degraded"]');
    const rowText = await page.locator('[data-testid="dsh-persistence-degraded"]').textContent();
    assert.ok(rowText.includes('~'), `backup path must be normalized to ~ in the settings UI: ${rowText}`);
    assert.ok(!rowText.includes(homedir()), 'settings UI must never leak the OS home prefix (username)');
    assert.ok(!rowText.includes(tempDir), 'settings UI must never leak the raw fixture path');
    // Real click through the confirm flow restores a clean state (recovery loop).
    await page.locator('[data-testid="dsh-reset-state-btn"] button').click();
    await page.waitForSelector('[data-testid="dsh-reset-state-confirm"]');
    await page.locator('[data-testid="dsh-reset-state-confirm-yes"]').click();
    await page.waitForSelector('[data-testid="dsh-persistence-degraded"]', { state: 'detached' });
    assert.equal(stateStore.persistenceError, null);
  });

  await test('140-A DSH-F1：重建状态/清除熔断失败 toast 主目录脱敏且仍可读（真实浏览器点击流）', async () => {
    // 构造运行时写降级（reset 按钮渲染条件；clearBreaker 带 allowRuntimeDegradedRetry 可直达写盘故障）
    // + 内存熔断（clear-all 按钮渲染条件），再开启 fs 故障。不用损坏隔离态：其 preflight 会先抛
    // loadBlockedError（M1 已脱敏文案），覆盖不到写盘 fs 错误出口。
    stateStore.recordFailure(
      { modelId: JSON.stringify(['sup-quota', 'shared-breaker-model']), supplier: 'sup-quota', modelName: 'shared-breaker-model' },
      'quota_exhausted',
      'seed quota exhausted for 140-A',
    );
    fsFault = true;
    try {
      for (let i = 0; i < 3; i += 1) await stateStore.save().catch(() => undefined);
      assert.ok(stateStore.persistenceError, 'three consecutive write failures must enter runtime degradation');
      await page.locator('[data-testid="dsh-refresh-models"]').click();
      await page.waitForSelector('[data-testid="dsh-reset-state-btn"]');
      await page.waitForSelector('[data-testid="dsh-clear-all-breakers"]');
      // 真实点击「隔离并重建」→ 确认 → fs 故障 → toast 渲染错误文本。
      await page.locator('[data-testid="dsh-reset-state-btn"] button').click();
      await page.waitForSelector('[data-testid="dsh-reset-state-confirm"]');
      await page.locator('[data-testid="dsh-reset-state-confirm-yes"]').click();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-toast-host] [role="alert"]')].some((n) => n.textContent.includes('EACCES')));
      // 真实点击「全部清除」→ fs 故障 → 第二条错误 toast。
      await page.locator('[data-testid="dsh-clear-all-breakers"] button').click();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-toast-host] [role="alert"]')].filter((n) => n.textContent.includes('EACCES')).length >= 2);
      const errToasts = await page.evaluate(() =>
        [...document.querySelectorAll('[data-toast-host] [role="alert"]')]
          .filter((n) => n.textContent.includes('EACCES'))
          .map((n) => ({ text: n.textContent, height: n.getBoundingClientRect().height })));
      assert.ok(errToasts.length >= 2, `reset+clear failure toasts rendered: ${JSON.stringify(errToasts)}`);
      for (const t of errToasts) {
        assert.ok(t.height > 0, `failure toast must be pixel-visible: ${JSON.stringify(t)}`);
        assert.ok(t.text.includes('EACCES'), `error code stays readable: ${t.text}`);
        assert.ok(!t.text.includes(homedir()), `toast must never leak the OS home prefix: ${t.text}`);
        assert.ok(!t.text.includes(basename(homedir())), `toast must never leak the OS username: ${t.text}`);
        assert.ok(!t.text.includes(tempDir), `toast must never leak the raw fixture path: ${t.text}`);
      }
    } finally {
      fsFault = false;
    }
    // 故障清除后真实点击重建恢复仍可用（降级态退出闭环不被包装破坏）。
    await page.locator('[data-testid="dsh-reset-state-btn"] button').click();
    await page.waitForSelector('[data-testid="dsh-reset-state-confirm"]');
    await page.locator('[data-testid="dsh-reset-state-confirm-yes"]').click();
    await page.waitForSelector('[data-testid="dsh-persistence-degraded"]', { state: 'detached' });
    assert.equal(stateStore.persistenceError, null);
  });

  await test('全程零页面错误', async () => {
    assert.deepEqual(pageErrors, []);
  });

  console.log(`[verify:ui] dsh-orchestrator ${count}/${count} checks PASS (real React/DOM, real SupplierStore + StateStore, trusted clicks, pixel & 390x844 assertions)`);
} catch (error) {
  console.error(`[verify:ui] FAIL after ${count} checks: ${error?.stack ?? error}`);
  process.exitCode = 1;
} finally {
  // S1 (dispatch 137-A, SW-01 port): bounded, fault-isolated teardown. A close race never
  // flips the main exit code and never swallows the main failure (catch above already set it).
  const teardown = createBoundedTeardown();
  const killBrowser = () => browser?.process()?.kill('SIGKILL');
  if (page) await teardown.closeWithTimeout('page.close', () => page.close());
  if (browser) {
    await teardown.closeWithTimeout('browser.close', async () => {
      try {
        await browser.close();
      } catch (err) {
        try { killBrowser(); } catch { /* process may already be gone */ }
        throw err;
      }
    }, { onTimeout: killBrowser });
  }
  if (server) {
    server.closeAllConnections?.();
    await teardown.closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  }
  // contribution.dispose 内部已密封 engine/store/supplierStore/proxy/daemon，避免二次 dispose。
  if (contributionCleanup) {
    await teardown.closeWithTimeout('contribution.dispose', () => contributionCleanup());
  } else {
    if (stateStore) await teardown.closeWithTimeout('stateStore.dispose', async () => stateStore.dispose());
    if (store) await teardown.closeWithTimeout('store.dispose', () => store.dispose());
  }
  if (tempDir) {
    // 220-B supplement: same bounded Windows retry as other fixtures; teardown only resolves after retries are exhausted.
    await teardown.closeWithTimeout('rm tempDir', () => rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    // 220-B (219-Z1-03 sweep): the temp fixture root is mandatory cleanup; its failure must fail the run
    // (other bounded close diagnostics stay non-fatal so a primary failure is never masked).
    if (teardown.notes.some((note) => note.startsWith('rm tempDir:'))) {
      console.error('[verify:ui] temp fixture cleanup failed; marking the run as failed');
      process.exitCode = 1;
    }
  }
  teardown.report('[verify:ui]');
}
