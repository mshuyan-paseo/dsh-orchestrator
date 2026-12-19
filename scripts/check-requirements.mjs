#!/usr/bin/env node
/**
 * check-requirements.mjs — deterministic REQUIREMENTS.md gate (R20, requirements-spec.md §三).
 *
 * Zero third-party dependencies; Node stable builtins only; LF line endings; standalone executable:
 *   node scripts/check-requirements.mjs [<pluginDir>] [--json]
 * When synced into <pluginDir>/scripts/, the default <pluginDir> is the repository root (parent of
 * scripts/). Validates the original-needs archive so every active requirement stays traceable and
 * bound to real, non-skipped tests — never silently passing on a distorted mock or a placeholder.
 *
 * Rules (requirements-spec.md §三):
 *   1. REQUIREMENTS.md exists; top `- 插件 ID：` equals sibling paseo-plugin.json `id`; `- 最后更新：`
 *      is a YYYY-MM-DD date.
 *   2. >= 1 `### REQ-XX：` (REQ-\d{2,}), unique ids; required fields present (状态 active/retired,
 *      来源, 原始需求; active also 验收场景与真实宿主契约 with >= 1 item; retired also 退役原因);
 *      tail sections `## 非目标与显式取舍` and `## 需求变更记录` retained.
 *   3. active entries contain no TODO / TBD / FIXME / 待补充.
 *   4. each active entry (unless 验证级别 manual-only/device-only with a non-empty reason) has >= 1
 *      `- `<relPath>` :: `<needle>` binding; relPath resolves relative to pluginDir and stays inside
 *      the owning repo root (agent-evolver may use ../test/... for root CLI tests); the file exists,
 *      the needle appears literally, and the test definition line (and 2 preceding lines) carries no
 *      .skip( / skip: true / xit( / xtest( skip marker.
 *   5. prints `[check-requirements] PASS <id> (active=N retired=M bindings=K hybrid=H manual=P)` and a
 *      prominent reminder for every hybrid / manual-only / device-only entry (never silent).
 * Exit: 0 pass; 1 any violation.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_TAIL = ['## 非目标与显式取舍', '## 需求变更记录'];
const PLACEHOLDERS = ['TODO', 'TBD', 'FIXME', '待补充'];
// Dispatch 65-E (C6): definition-time skip markers only. A runtime platform guard inside the test
// body (e.g. `if (win32) t.skip(...)`) is NOT a definition skip — the test is active and runs on its
// target platform — so it must not be flagged. `.skip(` is anchored to test/it/describe receivers.
const SKIP_PATTERNS = [
  /\b(?:test|it|describe)\s*\.\s*skip(?:If)?\s*\(/,
  /skip:\s*true/,
  /\b(?:xit|xtest)\s*\(/,
];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(msg) {
  console.error(`[check-requirements] FAIL ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  let pluginDir = null;
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-requirements.mjs [<pluginDir>] [--json]');
      process.exit(0);
    } else if (!arg.startsWith('-') && pluginDir === null) pluginDir = arg;
    else fail(`unknown argument: ${arg}`);
  }
  const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return { pluginDir: resolve(pluginDir ?? defaultDir), json };
}

function validate(pluginDir) {
  const errors = [];
  const reminders = [];
  const reqFile = join(pluginDir, 'REQUIREMENTS.md');
  if (!existsSync(reqFile)) return { errors: [`REQUIREMENTS.md 不存在: ${reqFile}`], reminders };
  const text = readFileSync(reqFile, 'utf8');
  const manifestPath = join(pluginDir, 'paseo-plugin.json');
  if (!existsSync(manifestPath)) return { errors: [`paseo-plugin.json 不存在: ${manifestPath}`], reminders };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  // agent-evolver is dual-package: pluginDir is paseo-plugin/, repo root is its parent.
  const repoRoot = manifest.id === 'agent-evolver' ? dirname(pluginDir) : pluginDir;

  const idMatch = text.match(/^- 插件 ID：`([^`]+)`/m);
  if (!idMatch) errors.push('缺少顶栏 `- 插件 ID：`');
  else if (idMatch[1] !== manifest.id) errors.push(`插件 ID 不一致: ${idMatch[1]} != ${manifest.id}`);
  const dateMatch = text.match(/^- 最后更新：`([^`]+)`/m);
  if (!dateMatch) errors.push('缺少顶栏 `- 最后更新：`');
  else if (!DATE_RE.test(dateMatch[1])) errors.push(`最后更新非 YYYY-MM-DD: ${dateMatch[1]}`);

  const reqBlocks = [...text.matchAll(/^### (REQ-\d{2,})：(.+)$/gm)];
  if (reqBlocks.length === 0) errors.push('无 REQ-XX 条目');
  const ids = reqBlocks.map((m) => m[1]);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) errors.push(`重复编号: ${[...new Set(dup)].join(',')}`);
  for (const tail of REQUIRED_TAIL) if (!text.includes(tail)) errors.push(`缺少尾部章节 ${tail}`);

  const sections = text.split(/^### REQ-\d{2,}：/m).slice(1);
  const heads = reqBlocks.map((m) => `${m[1]}：${m[2]}`);
  let active = 0;
  let retired = 0;
  let bindings = 0;
  let hybrid = 0;
  let manual = 0;
  sections.forEach((body, idx) => {
    const head = heads[idx];
    const status = (body.match(/^- 状态：`([^`]+)`/m) || [])[1];
    if (!status) errors.push(`${head} 缺少状态`);
    else if (!['active', 'retired'].includes(status)) errors.push(`${head} 非法状态 ${status}`);
    if (!/^- 来源：\S/m.test(body)) errors.push(`${head} 缺少来源`);
    if (!/^- 原始需求：\S/m.test(body)) errors.push(`${head} 缺少原始需求`);
    if (status === 'retired') {
      retired++;
      if (!/^- 退役原因：\S/m.test(body)) errors.push(`${head} retired 缺少退役原因`);
      return;
    }
    if (status !== 'active') return;
    active++;
    for (const p of PLACEHOLDERS) if (body.includes(p)) errors.push(`${head} 含占位符 ${p}`);
    const acceptSection = body.split('- 验收场景与真实宿主契约：')[1];
    const acceptItems = acceptSection ? [...acceptSection.split(/\n(?=- )/)[0].matchAll(/^\s*\d+\.\s+\S/gm)] : [];
    if (!acceptSection || acceptItems.length === 0) errors.push(`${head} active 缺少验收场景与真实宿主契约（至少 1 项）`);
    const level = (body.match(/^- 验证级别：`([^`]+)`/m) || [])[1] || 'auto';
    if (level === 'hybrid') {
      hybrid++;
      reminders.push(`${head} 验证级别=hybrid（须写明手动/真机验证范围与最近实测日期）`);
    }
    if (level === 'manual-only' || level === 'device-only') {
      manual++;
      reminders.push(`${head} 验证级别=${level}（须写明无法自动化的具体原因与最近实测日期）`);
      const reason = (body.match(/^- 验证级别：`[^`]+`\s*\n?- ?理由：(.+)/m) || [])[1];
      if (!/理由：\S/.test(body) && !/无法自动化/.test(body)) {
        errors.push(`${head} ${level} 缺少非空理由`);
      }
      return;
    }
    const bindingSection = body.split('- 自动化验证：')[1];
    if (!bindingSection) {
      errors.push(`${head} active 缺少自动化验证`);
      return;
    }
    const rows = [...bindingSection.matchAll(/^\s*- `([^`]+)` :: `([^`]+)`/gm)];
    if (rows.length === 0) errors.push(`${head} 无有效绑定行`);
    for (const [, file, needle] of rows) {
      bindings++;
      const abs = resolve(pluginDir, file);
      const rel = relative(repoRoot, abs);
      if (isAbsolute(rel) || rel.startsWith('..')) {
        errors.push(`${head} 绑定越出仓库根: ${file}`);
        continue;
      }
      if (!existsSync(abs)) {
        errors.push(`${head} 测试文件不存在: ${file}`);
        continue;
      }
      const src = readFileSync(abs, 'utf8');
      if (!src.includes(needle)) {
        errors.push(`${head} 标题关键字未字面命中: ${file} :: ${needle}`);
        continue;
      }
      const lines = src.split('\n');
      // Dispatch 65-E R2-G1-09 (C6): iterate EVERY needle hit, anchor test-definition lines
      // (the hit line itself, or its previous/next line opening test(/it(/test.skip( …), and
      // widen the skip-marker window to anchor ±2 ([idx-2, idx+3)) so a multi-line { skip: true }
      // written AFTER the title line is caught. If no hit anchors a definition (needle only in
      // comments/strings), emit a REMINDER instead of silently passing.
      const defRe = /\b(?:test|it|xit|xtest)\s*(?:\.\s*\w+)?\s*\(/;
      const hitIdxs = lines.map((l, i) => (l.includes(needle) ? i : -1)).filter((i) => i >= 0);
      const anchors = hitIdxs.filter((idx) =>
        defRe.test(lines[idx]) ||
        (idx > 0 && defRe.test(lines[idx - 1])) ||
        (idx < lines.length - 1 && defRe.test(lines[idx + 1])));
      if (anchors.length === 0) {
        reminders.push(`${head} 绑定关键字仅命中注释/字符串，未锚定测试定义行: ${file} :: ${needle}`);
      } else {
        for (const idx of anchors) {
          const window = lines.slice(Math.max(0, idx - 2), idx + 3).join('\n');
          if (SKIP_PATTERNS.some((re) => re.test(window))) {
            errors.push(`${head} 绑定测试含跳过标记: ${file} :: ${needle}`);
            break;
          }
        }
      }
    }
  });
  if (active === 0) errors.push('无 active 条目');
  return { errors, reminders, id: manifest.id, active, retired, bindings, hybrid, manual };
}

const opts = parseArgs(process.argv.slice(2));
const r = validate(opts.pluginDir);
if (r.errors.length > 0) {
  if (opts.json) console.log(JSON.stringify({ status: 'FAIL', pluginDir: opts.pluginDir, errors: r.errors }, null, 2));
  else for (const e of r.errors) console.error(`[check-requirements] FAIL ${e}`);
  process.exit(1);
}
for (const rem of r.reminders) console.warn(`[check-requirements] REMINDER ${rem}`);
const summary = `[check-requirements] PASS ${r.id} (active=${r.active} retired=${r.retired} bindings=${r.bindings} hybrid=${r.hybrid} manual=${r.manual})`;
if (opts.json) console.log(JSON.stringify({ status: 'PASS', pluginDir: opts.pluginDir, ...r, summary }, null, 2));
else console.log(summary);
process.exit(0);
