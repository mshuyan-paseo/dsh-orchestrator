import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fetchUpstreamModels, summarizeHttpErrorBody } from "../server/model-fetcher.ts";

/** 240-O R106 D2：错误正文先对完整（有界）正文脱敏再截断，读取上限边界不得残留密钥片段。 */
const FAKE_KEY = "Qz7fake-boundary-secret-0123456789";
const FAKE_HEADER_SECRET = "Hx4fake-header-secret-9876543210";

test("240-O R106 D2: summarizeHttpErrorBody redacts the complete body before the 240-char cap (plain and extra-secret boundaries)", () => {
  // Secret begins before the 240-char cut; only its first characters would fall inside a pre-truncated slice.
  for (const gap of [1, 2, 5, 9]) {
    const body = `${"X".repeat(239 - gap)}${" ".repeat(gap)}${FAKE_KEY} trailing text`;
    const summary = summarizeHttpErrorBody(500, body, FAKE_KEY);
    assert.equal(summary.includes(FAKE_KEY.slice(0, 2)), false, `gap=${gap}: partial API key leaked: ${summary}`);
    assert.equal(summary.includes(FAKE_KEY.slice(0, 1) + FAKE_KEY.slice(1, 2)), false);
  }
  const atEnd = `${"X".repeat(230)} ${FAKE_KEY}`;
  const endSummary = summarizeHttpErrorBody(500, atEnd, FAKE_KEY);
  assert.equal(endSummary.includes(FAKE_KEY.slice(0, 8)), false, `secret at the cut boundary leaked: ${endSummary}`);
  assert.match(endSummary, /\[REDACTED\]/, "full secret is replaced before truncation");

  for (const gap of [1, 4, 8]) {
    const body = `${"Y".repeat(239 - gap)}${" ".repeat(gap)}${FAKE_HEADER_SECRET} trailing`;
    const summary = summarizeHttpErrorBody(401, body, undefined, [FAKE_HEADER_SECRET]);
    assert.equal(summary.includes(FAKE_HEADER_SECRET.slice(0, 2)), false, `gap=${gap}: partial header secret leaked: ${summary}`);
  }
  // Existing plain/HTML/JSON cleaning still works.
  assert.match(summarizeHttpErrorBody(401, `bad key ${FAKE_KEY} echoed`, FAKE_KEY), /bad key \[REDACTED\] echoed/);
  assert.match(summarizeHttpErrorBody(500, "<html><title>500 Boom</title></html>").toString(), /500 Boom/);
});

test("240-O R106 D2: oversized HTTP error bodies are read only up to the explicit error cap and still summarized", async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(413, { "content-type": "text/plain; charset=utf-8" });
    // 9MB error body: far beyond both the old 8MB success cap and the explicit error-body cap.
    res.end(`payload too large ${"Z".repeat(9 * 1024 * 1024)}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        fetchUpstreamModels({
          baseURL: `http://127.0.0.1:${port}/v1`,
          env: {},
          timeoutMs: 8_000,
          retryDelayMs: 0,
        }),
      (err: Error) => {
        assert.match(err.message, /HTTP 413/, `oversized error body must still produce an HTTP error summary: ${err.message}`);
        assert.match(err.message, /payload too large/);
        assert.equal(err.message.includes("超过 8MB"), false, "error bodies must not be treated as oversized success payloads");
        assert.equal(err.message.includes("ZZZZZZZZZZZZZZZZ"), false, "summary stays capped");
        return true;
      },
    );
    const mod = (await import("../server/model-fetcher.ts")) as Record<string, unknown>;
    const cap = mod.MAX_ERROR_BODY_BYTES;
    assert.equal(typeof cap, "number", "the error-body read limit must be an explicit exported constant");
    assert.ok((cap as number) > 0 && (cap as number) < 1024 * 1024, `error-body cap should be small and explicit, got ${String(cap)}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("240-O R106 D2: truncated error-body boundary never keeps a partial known secret or cut token fragment", async () => {
  const mod = (await import("../server/model-fetcher.ts")) as Record<string, unknown>;
  const sanitize = mod.sanitizeTruncatedErrorBody as
    | ((bodyText: string, truncated: boolean, knownSecrets?: readonly string[]) => string)
    | undefined;
  assert.equal(typeof sanitize, "function", "the read-limit boundary sanitizer must be exported for direct regression");
  const prefix = "remote said: ";
  for (const keep of [1, 2, 5, FAKE_KEY.length - 1]) {
    const cut = `${prefix}${FAKE_KEY}`.slice(0, prefix.length + keep);
    const cleaned = sanitize!(cut, true, [FAKE_KEY]);
    assert.equal(cleaned.includes(FAKE_KEY.slice(0, keep)), false, `keep=${keep}: partial secret survived: ${JSON.stringify(cleaned)}`);
    assert.ok(cleaned.startsWith(prefix.trim()) || cleaned === "", `ordinary prefix before the cut is kept: ${JSON.stringify(cleaned)}`);
  }
  // Unknown trailing token cut mid-way is dropped too (not only exact known secrets).
  const unknownCut = `${prefix}${"k".repeat(12)}`;
  assert.equal(sanitize!(unknownCut, true, []).includes("kkkk"), false, `unknown trailing token fragment survived: ${JSON.stringify(sanitize!(unknownCut, true, []))}`);
  // Untruncated bodies are returned verbatim so normal parsing/redaction runs on the complete text.
  const complete = `${prefix}${FAKE_KEY} done`;
  assert.equal(sanitize!(complete, false, [FAKE_KEY]), complete);
});
