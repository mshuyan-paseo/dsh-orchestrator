// R138 D3（242-DO，建议安全）：所有基于已知密钥列表的替换必须对前缀/重叠密钥确定性全覆盖，
// 不允许先替换短密钥后把长密钥后缀留在输出中。
import assert from "node:assert/strict";
import test from "node:test";
import { redactSecretFromError, sanitizeTruncatedErrorBody, summarizeHttpErrorBody } from "../server/model-fetcher.ts";

const SHORT_PREFIX_KEY = "sk-1234";
const LONG_KEY = "sk-1234567890abcdef";
const LONG_KEY_SUFFIX = "567890abcdef";
const OVERLAP_SHORT = "abc123";
const OVERLAP_LONG = "123456789";

test("R138 D3: shorter prefix key never pre-empts a longer key configured in apiKey/extraSecrets (both orders)", () => {
  for (const [apiKey, extras] of [
    [SHORT_PREFIX_KEY, [LONG_KEY]],
    [LONG_KEY, [SHORT_PREFIX_KEY]],
    [undefined, [SHORT_PREFIX_KEY, LONG_KEY]],
    [undefined, [LONG_KEY, SHORT_PREFIX_KEY]],
  ] as Array<[string | undefined, string[]]>) {
    const out = redactSecretFromError(`upstream rejected key ${LONG_KEY} mid-call`, apiKey, extras);
    assert.equal(out.includes(LONG_KEY), false, `full long key leaked: ${out}`);
    assert.equal(out.includes(LONG_KEY_SUFFIX), false, `long-key suffix leaked after short prefix replacement: ${out}`);
    assert.equal(out, "upstream rejected key [REDACTED] mid-call");
  }

  // Duplicate entries and mixed orders are deterministic.
  const forward = redactSecretFromError(`a ${SHORT_PREFIX_KEY} b ${LONG_KEY} c`, undefined, [SHORT_PREFIX_KEY, LONG_KEY, SHORT_PREFIX_KEY]);
  const reversed = redactSecretFromError(`a ${SHORT_PREFIX_KEY} b ${LONG_KEY} c`, undefined, [LONG_KEY, SHORT_PREFIX_KEY, LONG_KEY]);
  assert.equal(forward, "a [REDACTED] b [REDACTED] c");
  assert.equal(reversed, forward);
});

test("R138 D3: partially overlapping keys (neither is a prefix of the other) are redacted as their full covered span", () => {
  const text = `token ${OVERLAP_SHORT}${OVERLAP_LONG.slice(3)} end`;
  for (const secrets of [
    [OVERLAP_SHORT, OVERLAP_LONG],
    [OVERLAP_LONG, OVERLAP_SHORT],
  ]) {
    const out = redactSecretFromError(text, undefined, secrets);
    assert.equal(out, "token [REDACTED] end", `overlapping known secrets leaked a fragment: ${out}`);
    assert.equal(out.includes("456789"), false);
    assert.equal(out.includes("abc"), false);
  }
  // Adjacent, non-overlapping occurrences still produce two placeholders.
  assert.equal(
    redactSecretFromError(`${SHORT_PREFIX_KEY}${SHORT_PREFIX_KEY}`, SHORT_PREFIX_KEY),
    "[REDACTED][REDACTED]",
  );
});

test("R138 D3: sanitizeTruncatedErrorBody and summarizeHttpErrorBody share the longest/overlap-safe replacement", () => {
  const prefixCase = sanitizeTruncatedErrorBody(`remote said: ${LONG_KEY}`, true, [SHORT_PREFIX_KEY, LONG_KEY]);
  assert.equal(prefixCase, "remote said: [REDACTED]");
  assert.equal(prefixCase.includes(LONG_KEY_SUFFIX), false);

  const overlapCase = sanitizeTruncatedErrorBody(`remote said: ${OVERLAP_SHORT}${OVERLAP_LONG.slice(3)}`, true, [OVERLAP_SHORT, OVERLAP_LONG]);
  assert.equal(overlapCase, "remote said: [REDACTED]");

  const summary = summarizeHttpErrorBody(401, `bad key ${LONG_KEY} echoed`, SHORT_PREFIX_KEY, [LONG_KEY]);
  assert.equal(summary.includes(LONG_KEY), false);
  assert.equal(summary.includes(LONG_KEY_SUFFIX), false);
  assert.match(summary, /\[REDACTED\]/);
});
