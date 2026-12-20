/**
 * verify:ui — dsh-orchestrator real-browser E2E gate (dispatch 82-B2, G6).
 *
 * REAL react + react-dom render the production settings screen + supplier
 * manager inside the faithful 0.22.1 PageLayout shell. Supplier CRUD RPCs are
 * bridged to the REAL server SupplierStore (temporary directory, never ~/.dsh),
 * so [REDACTED] redaction, cross-origin rejection and persistence are exercised
 * through production server code. Fetch/test RPCs return delayed fixture results
 * (documented-minimal; the upstream network stack has its own server tests).
 *
 * Run: node --experimental-strip-types tests/ui-e2e/verify-ui.mjs
 */
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessBrowser } from './launch-browser.mjs';
import { SupplierStore } from '../../server/supplier-store.ts';
import { inferModelDefaults } from '../../shared/suppliers.ts';

const REAL_API_KEY = 'sk-test-secret-key-1234567890abcd';
const REAL_SECRET_HEADER = 'header-secret-value-98765';
const MASKED_KEY = 'sk-t****abcd'; // maskApiKey: first4 + **** + last4
const BASE_URL = 'https://api.example.com/v1';
const CROSS_ORIGIN_URL = 'https://other.example.com/v1';

// ---- Node side: the REAL SupplierStore behind the RPC bridge ----
const tempDir = await mkdtemp(join(tmpdir(), 'dsh-ui-e2e-'));
const store = new SupplierStore({
  providersFilePath: join(tempDir, 'providers.json'),
  secretsFilePath: join(tempDir, 'secrets.json'),
});
await store.load();

const fixtureModels = [inferModelDefaults('qwen4-max'), inferModelDefaults('deepseek-v4.1-flash-1017')];
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const minimalSnapshot = () => ({
  updatedAt: Date.now(),
  targetModel: 'qwen4-max',
  nextResetAt: Date.now() + 86_400_000,
  canDispatch: true,
  availabilityReason: 'available',
  availableCount: 0,
  availableSuppliers: [],
  effectiveThinkingOptionId: 'auto',
  availableModels: [],
  suppliers: [],
  recentJobs: [],
  discoveryError: null,
});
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
    case 'dsh-orchestrator.clear-breaker':
    case 'dsh-orchestrator.reset-state':
      return minimalSnapshot();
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
const server = createServer(async (req, res) => {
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
const url = `http://127.0.0.1:${server.address().port}`;

const browser = await launchHeadlessBrowser();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(10000);
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
page.on('console', (msg) => { if (msg.type() === 'error') pageErrors.push(msg.text()); });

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
  await page.goto(url);
  await page.waitForSelector('[data-testid="dsh-supplier-manager-section"]');
  await quietRpc();

  await test('设置屏真实渲染于 0.22.1 PageLayout 滚动壳体，供应商管理节与空态可见', async () => {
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
    // Expand all 7 tiers when the official profile is narrower.
    const allToggle = page.locator('[data-testid="dsh-model-all-thinking-qwen4-max"]');
    if (await allToggle.count() > 0) {
      await allToggle.click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="dsh-model-thinking-qwen4-max-"]').length >= 7);
    }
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

  await test('全程零页面错误', async () => {
    assert.deepEqual(pageErrors, []);
  });

  console.log(`[verify:ui] dsh-orchestrator ${count}/${count} checks PASS (real React/DOM, real SupplierStore, trusted clicks, pixel assertions)`);
} catch (error) {
  console.error(`[verify:ui] FAIL after ${count} checks: ${error?.stack ?? error}`);
  process.exitCode = 1;
} finally {
  await page.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await store.dispose().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}