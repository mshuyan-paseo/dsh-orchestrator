import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sanitizeTruncatedErrorBody } from "../server/model-fetcher.ts";

/** 240-O-r2 可选-01：完整已知密钥（含分隔符）恰落在读取上限边界时先精确替换，不切割尾 token 残留前缀。 */

test("240-O-r2 可选-01: complete delimiter-bearing known secrets ending exactly at the read limit are replaced before trailing-token trimming", () => {
  const cases = [
    { secret: "part1:part2secret", residualMarkers: ["part1", "part2secret"] },
    { secret: "Basic dXNlcjpwYXNz", residualMarkers: ["Basic", "dXNlcjpwYXNz"] },
    { secret: "header: value with spaces", residualMarkers: ["header:", "value with spaces"] },
  ];
  for (const { secret, residualMarkers } of cases) {
    const prefix = "remote gateway said: ";
    // The bounded read is cut exactly after the complete known secret (at the cap boundary).
    const truncatedBody = `${prefix}${secret}`;
    const cleaned = sanitizeTruncatedErrorBody(truncatedBody, true, [secret]);
    assert.equal(cleaned.includes(secret), false, `complete secret leaked: ${JSON.stringify(cleaned)}`);
    for (const marker of residualMarkers) {
      assert.equal(cleaned.includes(marker), false, `secret fragment ${JSON.stringify(marker)} leaked: ${JSON.stringify(cleaned)}`);
    }
    assert.equal(cleaned.includes("[REDACTED]"), true, `complete known secret should be exactly replaced: ${JSON.stringify(cleaned)}`);
    assert.ok(cleaned.startsWith(prefix.trim()), `ordinary prefix is preserved: ${JSON.stringify(cleaned)}`);
  }
  // Proper partial prefixes at the boundary are still fully stripped.
  for (const { secret, residualMarkers } of cases) {
    const prefix = "remote gateway said: ";
    const partial = `${prefix}${secret.slice(0, Math.max(1, secret.length - 2))}`;
    const cleaned = sanitizeTruncatedErrorBody(partial, true, [secret]);
    for (const marker of residualMarkers) {
      assert.equal(cleaned.includes(marker), false, `partial secret fragment ${JSON.stringify(marker)} leaked: ${JSON.stringify(cleaned)}`);
    }
  }
  // Non-truncated bodies are untouched so the caller's normal redaction handles them.
  const complete = `remote gateway said: ${cases[0]!.secret} trailing`;
  assert.equal(sanitizeTruncatedErrorBody(complete, false, [cases[0]!.secret]), complete);
});

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_FETCHER_URL = pathToFileURL(join(REPO_ROOT, "server", "model-fetcher.ts")).href;

function runLimitedChild(script: string, timeoutMs: number) {
  return spawnSync(
    process.execPath,
    ["--no-warnings", "--experimental-strip-types", "--input-type=module", "--eval", script],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: timeoutMs, windowsHide: true },
  );
}

// 240-O-r3 修复引入-01：这些用例在 4393551 上会同步死循环；红基线在独立子进程限时运行，
// 由父进程超时终止并判红，避免卡死测试进程。修复后应在毫秒级正常返回。
test("240-O-r3 修复引入-01: direct sanitizeTruncatedErrorBody terminates for REDACTED/[REDACTED]/DACT/[RED and delimiter-bearing secrets", () => {
  const script = [
    `import { sanitizeTruncatedErrorBody } from ${JSON.stringify(MODEL_FETCHER_URL)};`,
    "const cases = [",
    '  { secrets: ["REDACTED"], body: "remote said: REDACTED", expected: "remote said: [REDACTED]" },',
    '  { secrets: ["[REDACTED]"], body: "remote said: [REDACTED]", expected: "remote said: [REDACTED]" },',
    '  { secrets: ["DACT"], body: "remote said: DACT", expected: "remote said: [REDACTED]" },',
    '  { secrets: ["[RED"], body: "remote said: [RED", expected: "remote said: [REDACTED]" },',
    '  { secrets: ["part1:part2secret"], body: "remote said: part1:part2secret", expected: "remote said: [REDACTED]" },',
    '  { secrets: ["REDACTED", "[REDACTED]", "DACT"], body: "remote said: DACT and REDACTED and [REDACTED]", expected: "remote said: [REDACTED] and [REDACTED] and [REDACTED]" },',
    "];",
    "const results = cases.map((item) => {",
    "  const startedAt = Date.now();",
    "  const cleaned = sanitizeTruncatedErrorBody(item.body, true, item.secrets);",
    "  return { cleaned, expected: item.expected, elapsedMs: Date.now() - startedAt };",
    "});",
    "console.log(JSON.stringify({ ok: true, results }));",
  ].join("\n");
  const result = runLimitedChild(script, 3_000);
  assert.equal(result.error, undefined, `sanitizeTruncatedErrorBody hung or failed to terminate within 3s: ${String(result.error)} stderr=${result.stderr}`);
  assert.equal(result.status, 0, `child failed: status=${String(result.status)} stderr=${result.stderr}`);
  const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!) as { ok: boolean; results: Array<{ cleaned: string; expected: string; elapsedMs: number }> };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.results.length, 6);
  for (const [index, item] of parsed.results.entries()) {
    assert.equal(item.cleaned, item.expected, `case ${index} cleaned output mismatch`);
    assert.ok(item.elapsedMs < 500, `case ${index} should finish in milliseconds, took ${item.elapsedMs}ms`);
  }
});

test("240-O-r3 修复引入-01: real fetchUpstreamModels against a >16KB HTTP 413 terminates quickly with apiKey REDACTED and [REDACTED]", () => {
  const script = [
    'import { createServer } from "node:http";',
    `import { fetchUpstreamModels } from ${JSON.stringify(MODEL_FETCHER_URL)};`,
    'const bigBody = "upstream 413 detail: " + "Z".repeat(20 * 1024);',
    'const keys = ["REDACTED", "[REDACTED]"];',
    "const results = [];",
    "const startedAt = Date.now();",
    "for (const key of keys) {",
    "  const server = createServer((req, res) => {",
    "    req.resume();",
    '    res.writeHead(413, { "content-type": "text/plain; charset=utf-8" });',
    "    res.end(bigBody);",
    "  });",
    '  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));',
    "  const port = server.address().port;",
    "  let outcome;",
    "  try {",
    '    await fetchUpstreamModels({ baseURL: "http://127.0.0.1:" + port + "/v1", apiKey: key, env: {}, timeoutMs: 800, retryDelayMs: 0 });',
    "    outcome = { key, rejected: false };",
    "  } catch (error) {",
    "    outcome = { key, rejected: true, message: error instanceof Error ? error.message : String(error) };",
    "  }",
    "  results.push(outcome);",
    "  server.closeAllConnections?.();",
    "  await new Promise((resolve) => server.close(() => resolve()));",
    "}",
    "console.log(JSON.stringify({ ok: true, elapsedMs: Date.now() - startedAt, results }));",
  ].join("\n");
  const result = runLimitedChild(script, 5_000);
  assert.equal(result.error, undefined, `fetchUpstreamModels hung or failed to terminate within 5s: ${String(result.error)} stderr=${result.stderr}`);
  assert.equal(result.status, 0, `child failed: status=${String(result.status)} stderr=${result.stderr}`);
  const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!) as {
    ok: boolean;
    elapsedMs: number;
    results: Array<{ key: string; rejected: boolean; message?: string }>;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.results.length, 2);
  for (const item of parsed.results) {
    assert.equal(item.rejected, true, `apiKey ${item.key} must reject normally`);
    assert.match(item.message ?? "", /HTTP 413/);
  }
  assert.ok(parsed.elapsedMs < 4_000, `both >16KB error calls should finish quickly, took ${parsed.elapsedMs}ms`);
});
