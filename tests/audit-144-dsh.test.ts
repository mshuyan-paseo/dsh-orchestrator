// 派单 144-A（DSH01/04/05）：日志/错误/工具展示统一接入共享 private-text-redaction。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { redactAbsolutePaths, redactHomePath, redactLogSecrets, sanitizeLogText } from "../server/log-sanitize.ts";
import { redactSecretFromError } from "../server/model-fetcher.ts";

const SECRET = "PgpSecret144aValue9012345678901234567890";
const PLAIN_SECRET = "plainSupplierKey_144a_Z9";
const SAMPLES = [
  `failed opening C:\\Users\\Sentinel User\\Private Dir\\secret.txt`,
  "failed opening 'C:\\Users\\O'Brien\\My Documents now\\report.pdf'",
  `upstream failed PGPASSWORD=${SECRET} 用户token：${SECRET} for sentinel.person@example.invalid via //server/share/private/file.txt`,
];

test("DSH01/05: 日志与错误出口对空格路径、撇号路径、带前缀凭据变量与邮箱零残留且保留原因", () => {
  for (const sample of SAMPLES) {
    const outputs = [
      sanitizeLogText(`reason-before ${sample}`, 500),
      redactLogSecrets(sample),
      redactSecretFromError(`reason-before ${sample}`, PLAIN_SECRET, [PLAIN_SECRET]),
    ];
    for (const out of outputs) {
      assert.ok(!out.includes("Sentinel User") && !out.includes("Private Dir") && !out.includes("secret.txt"), `space path leaked: ${out}`);
      assert.ok(!out.includes("O'Brien") && !out.includes("My Documents") && !out.includes("report.pdf"), `apostrophe path leaked: ${out}`);
      assert.ok(!out.includes(SECRET) && !out.includes("sentinel.person@example.invalid"), `credential/email leaked: ${out}`);
    }
  }
  const plain = redactSecretFromError(`upstream rejected key ${PLAIN_SECRET} at C:\\Users\\Sentinel User\\secret.txt for sentinel.person@example.invalid`, PLAIN_SECRET);
  assert.ok(!plain.includes(PLAIN_SECRET) && !plain.includes("Sentinel User") && !plain.includes("sentinel.person@example.invalid"));
  assert.ok(plain.includes("upstream rejected key") && plain.includes("[REDACTED]"));
  const proxy = redactSecretFromError("connect failed via http://alice:superpass@proxy.local:8080/tunnel");
  assert.equal(proxy, "connect failed via http://[REDACTED]@proxy.local:8080/tunnel");
});

test("DSH05: 日志先脱敏后按 200/500 上限截断，跨帽无路径/凭据/邮箱残片且幂等", () => {
  for (const secret of [SAMPLES[0], SAMPLES[1], SAMPLES[2]]) {
    for (const cap of [200, 500]) {
      const prefix = "alpha bravo charlie delta echo ".repeat(30);
      const raw = `reason-before ${prefix}${secret} trailing diagnostic reason`;
      const out = sanitizeLogText(raw, cap);
      assert.ok(out.length <= cap + 1 && out.startsWith("reason-before "));
      for (const bad of ["Sentinel User", "Private Dir", "secret.txt", "O'Brien", "My Documents", "report.pdf", SECRET, "sentinel.person@example.invalid"]) {
        assert.ok(!out.includes(bad), `cap ${cap}: leaked ${bad} -> ${out}`);
      }
      if (cap === 500) assert.equal(sanitizeLogText(out, cap), out, "sanitized capped output idempotent");
    }
  }
});

test("DSH01/04 wiring: managed-provider 唯一 emit 出口净化 ProviderError，engine 拒绝结果脱敏功能判界不变", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const managed = readFileSync(join(here, "..", "server", "managed-provider.ts"), "utf8");
  assert.match(managed, /const emitToAll = \(event: ProviderEvent\) => \{\s*const safeEvent = sanitizeProviderEventForHost\(event\);/);
  for (const type of ["request.failed", "session.runtime_failed", "session.closed", "session.prompt_result", "session.turn"]) {
    assert.ok(managed.includes(`case "${type}"`), `sanitizer covers ${type}`);
  }
  assert.match(managed, /safe\.diagnostic = redactSessionErrorText\(error\.diagnostic\)/);
  assert.ok(!managed.includes("clean.replace(/sk-"), "local sk- credential regex removed");
  const engine = readFileSync(join(here, "..", "server", "engine.ts"), "utf8");
  assert.ok(engine.includes("if (!isWithin(root, target)) {"));
  assert.ok(engine.includes("message: `拒绝越界目录：${redactAbsolutePaths(target)} 不在工作区根目录 ${redactAbsolutePaths(root)} 之内。`"));
  assert.ok(engine.includes('if (target.kind === "rejected") return { status: "rejected", message: redactAbsolutePaths(target.message) };'));
  const verdict = redactAbsolutePaths(`拒绝越界目录：${redactAbsolutePaths("D:\\Private Reports\\O'Brien dir")} 不在工作区根目录 ${redactAbsolutePaths("C:\\Users\\Sentinel User\\workspace")} 之内。`);
  assert.ok(!verdict.includes("Private Reports") && !verdict.includes("O'Brien dir") && !verdict.includes("Sentinel User"));
  assert.ok(verdict.includes("拒绝越界目录") && verdict.includes("不在工作区根目录") && verdict.includes("[路径已隐藏]"));
});
