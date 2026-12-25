import assert from "node:assert/strict";
import test from "node:test";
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
