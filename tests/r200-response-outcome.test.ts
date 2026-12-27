import assert from "node:assert/strict";
import test from "node:test";
import { classifyUpstreamResponseOutcome } from "../server/upstream-proxy.ts";

const base = {
  headers: { "content-type": "text/plain; charset=utf-8" },
  nowMs: 1_700_400_000_000,
};

test("R200 shared outcome: non-SSE positive completion requires a complete, bounded, valid JSON non-error body", () => {
  for (const bodyText of ['{"ok":true}', '{}', '{"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]}']) {
    const result = classifyUpstreamResponseOutcome({ ...base, statusCode: 200, bodyText, complete: true });
    assert.equal(result.outcome, "success", bodyText);
    assert.equal(result.failure, null);
  }
  for (const bodyText of ["", "   ", "OK", "<html>OK</html>", "{", "null", '"OK"', "42"]) {
    const result = classifyUpstreamResponseOutcome({ ...base, statusCode: 200, bodyText, complete: true });
    assert.equal(result.outcome, "ignored", `non-positive body must not be success: ${JSON.stringify(bodyText)}`);
    assert.equal(result.failure, null);
  }
  const truncated = classifyUpstreamResponseOutcome({
    ...base,
    headers: { "content-type": "application/json" },
    statusCode: 200,
    bodyText: '{"choices":[{"message":{"content":"OK"}}]}',
    complete: true,
    bodyTruncated: true,
  });
  assert.equal(truncated.outcome, "ignored", "truncated JSON cannot prove completion");
  const aborted = classifyUpstreamResponseOutcome({ ...base, statusCode: 200, bodyText: '{"ok":true}', complete: false });
  assert.equal(aborted.outcome, "ignored");
});

test("R200 shared outcome: non-SSE 2xx error envelopes are failures regardless of media type, with redacted structured fields", () => {
  const quota = classifyUpstreamResponseOutcome({
    ...base,
    headers: { "content-type": "text/plain" },
    statusCode: 200,
    bodyText: JSON.stringify({
      error: { code: "insufficient_quota", message: "quota exhausted for sk-test-secret Bearer sk-test-secret" },
    }),
    complete: true,
    apiKey: "sk-test-secret",
    nowMs: 123,
  });
  assert.equal(quota.outcome, "failure");
  assert.equal(quota.failure?.failureKind, "quota_exhausted");
  assert.equal(quota.failure?.httpStatus, 200);
  assert.equal(quota.failure?.rawCode, "insufficient_quota");
  assert.ok(!quota.failure?.rawMessage.includes("sk-test-secret"));
  assert.ok(!quota.failure?.rawMessage.includes("Bearer sk-test-secret"));
  assert.equal(quota.failure?.fromStream, false);

  const burst = classifyUpstreamResponseOutcome({
    ...base,
    headers: { "content-type": "text/html" },
    statusCode: 200,
    bodyText: '{"code":429,"message":"disguised rate limit"}',
    complete: true,
  });
  assert.equal(burst.outcome, "failure");
  assert.equal(burst.failure?.failureKind, "rate_limit_burst");
  assert.equal(burst.failure?.rawCode, "429");
  assert.equal(burst.failure?.httpStatus, 200);
});

test("R200 shared outcome: HTTP error statuses use the existing classifier; none is ignored and never a success", () => {
  const q402 = classifyUpstreamResponseOutcome({
    ...base,
    headers: { "content-type": "application/json" },
    statusCode: 402,
    bodyText: '{"error":{"code":"AllocationQuota","message":"quota"}}',
    complete: true,
  });
  assert.equal(q402.outcome, "failure");
  assert.equal(q402.failure?.failureKind, "quota_exhausted");
  assert.equal(q402.failure?.httpStatus, 402);
  assert.equal(q402.failure?.rawCode, "AllocationQuota");

  const bad400 = classifyUpstreamResponseOutcome({
    ...base,
    headers: { "content-type": "application/json" },
    statusCode: 400,
    bodyText: '{"error":{"code":"invalid_request_error","message":"bad parameter"}}',
    complete: true,
  });
  assert.equal(bad400.outcome, "ignored");
  assert.equal(bad400.failure?.failureKind, "none");
  assert.equal(bad400.failure?.httpStatus, 400);

  const reset = classifyUpstreamResponseOutcome({ ...base, statusCode: 302, bodyText: "", complete: true });
  assert.equal(reset.outcome, "ignored");
  assert.equal(reset.failure, null);
});

test("R200 shared outcome: SSE success requires clean completion plus a terminal marker, shared with non-SSE decision", () => {
  const cleanDone = classifyUpstreamResponseOutcome({
    ...base,
    headers: { "content-type": "text/event-stream" },
    statusCode: 200,
    bodyText: "",
    complete: true,
    sse: { sawError: false, sawTerminal: true },
  });
  assert.equal(cleanDone.outcome, "success");
  assert.equal(cleanDone.failure, null);
  for (const scenario of [
    { complete: true, sse: { sawError: false, sawTerminal: false } },
    { complete: true, sse: { sawError: true, sawTerminal: true } },
    { complete: false, sse: { sawError: false, sawTerminal: true } },
    { complete: true, sse: { sawError: true, sawTerminal: false } },
  ]) {
    const result = classifyUpstreamResponseOutcome({
      ...base,
      headers: { "content-type": "text/event-stream" },
      statusCode: 200,
      bodyText: "",
      ...scenario,
    });
    assert.equal(result.outcome, "ignored", JSON.stringify(scenario));
    assert.equal(result.failure, null);
  }
});
