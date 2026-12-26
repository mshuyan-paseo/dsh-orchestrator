// R138 D1（242-DO，必修安全）：脱敏后绝不再从未经脱敏的 raw 自由文本回捞任意 ERR_* token。
// 仅标准 Node/errno 诊断码白名单可被保留（或读取结构化 Error.code 且仍受同一白名单约束）。
import assert from "node:assert/strict";
import test from "node:test";
import { redactAndCapLog } from "../server/local-daemon-connection.ts";
import { preserveDiagnosticCodes, redactLogSecrets, sanitizeLogText } from "../server/log-sanitize.ts";
import { sanitizeDisplayText, sanitizeRpcError } from "../server/rpc-boundary.ts";

const ERR_SHAPED_KEY = "ERR_SK_SECRET_TOKEN_9F8E7D6C5B4A3210";
const ERR_API_KEY = "ERR_APIKEY_PROD_8E7D6C5B4A39281706";
const BEARER_ERR_TOKEN = "ERR_BEARER_LIVE_SECRET_7D6C5B4A3928170";
const SK_PREFIXED_ERR_KEY = "sk-ERR_PROD_SECRET_6C5B4A39281706";
const SK_PREFIXED_ERR_SUFFIX = "ERR_PROD_SECRET_6C5B4A39281706";
const OPAQUE_ERR_ENTROPY_KEY = "ERR_ENTROPY_A9F3KQ7MZ2XR8VT4WL6PN1CB5SD0GH";
const OPAQUE_ENTROPY_SUFFIX = "A9F3KQ7MZ2XR8VT4WL6PN1CB5SD0GH";
// A non-standard ERR_-prefixed high-entropy token that is NOT a Node diagnostic code: the shared
// redactor masks it like any long secret run, and preserveDiagnosticCodes must never re-add it.
const NON_STANDARD_ERR_TOKEN = "ERR_CUSTOM_VENDOR_FAILURE_A1B2C3D4E5F60718293A4B5C6D7E8F90";

const FORBIDDEN_FRAGMENTS = [
  ERR_SHAPED_KEY,
  ERR_API_KEY,
  BEARER_ERR_TOKEN,
  SK_PREFIXED_ERR_KEY,
  SK_PREFIXED_ERR_SUFFIX,
  OPAQUE_ERR_ENTROPY_KEY,
  OPAQUE_ENTROPY_SUFFIX,
  "9F8E7D6C5B4A3210",
  "8E7D6C5B4A39281706",
  "7D6C5B4A3928170",
  "6C5B4A39281706",
  NON_STANDARD_ERR_TOKEN,
];

const STANDARD_CODES = [
  "ERR_HTTP_HEADERS_SENT",
  "ERR_INVALID_URL",
  "ERR_INVALID_ARG_TYPE",
  "ERR_STREAM_DESTROYED",
  "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
  "ENOENT",
  "EACCES",
  "EPERM",
  "ECONNRESET",
];

const MIXED_SAMPLE =
  `request failed at C:\\Users\\Sentinel User\\Private Dir\\agent.log; ` +
  `Authorization: Bearer ${BEARER_ERR_TOKEN}; api_key=${ERR_API_KEY}; ` +
  `opaque provider key ${ERR_SHAPED_KEY}; prefixed key ${SK_PREFIXED_ERR_KEY}; ` +
  `high entropy ${OPAQUE_ERR_ENTROPY_KEY}; non-standard ${NON_STANDARD_ERR_TOKEN}; ` +
  `standard ${STANDARD_CODES.join(" ")}`;

test("R138 D1: mixed credential + diagnostic-code sample never leaks ERR_-shaped secrets through log/RPC/redaction funnels", () => {
  const outputs: Record<string, string> = {
    redactLogSecrets: redactLogSecrets(MIXED_SAMPLE),
    sanitizeLogText: sanitizeLogText(MIXED_SAMPLE, 2000),
    sanitizeDisplayText: sanitizeDisplayText(MIXED_SAMPLE),
    sanitizeRpcError: (sanitizeRpcError(new Error(MIXED_SAMPLE)) as Error).message,
    redactAndCapLog: redactAndCapLog(MIXED_SAMPLE, 4000, "C:\\Users\\Sentinel User"),
  };
  for (const [name, output] of Object.entries(outputs)) {
    for (const forbidden of FORBIDDEN_FRAGMENTS) {
      assert.equal(output.includes(forbidden), false, `${name} leaked ERR_-shaped credential fragment ${forbidden}: ${output}`);
    }
    assert.equal(output.includes("Sentinel User"), false, `${name} leaked the home path: ${output}`);
    assert.match(output, /\[REDACTED\]|<REDACTED>/, `${name} must keep the redaction placeholder: ${output}`);
  }
  for (const name of ["redactLogSecrets", "sanitizeLogText", "sanitizeDisplayText", "sanitizeRpcError", "redactAndCapLog"]) {
    for (const code of STANDARD_CODES) {
      assert.ok(outputs[name]!.includes(code), `${name} must preserve standard diagnostic code ${code}: ${outputs[name]}`);
    }
  }
});

test("R138 D1: preserveDiagnosticCodes only restores whitelisted standard diagnostics, never arbitrary raw ERR_* tokens", () => {
  const redacted = "[REDACTED]";
  const output = preserveDiagnosticCodes(MIXED_SAMPLE, redacted);
  for (const forbidden of FORBIDDEN_FRAGMENTS) {
    assert.equal(output.includes(forbidden), false, `preserveDiagnosticCodes re-introduced raw token ${forbidden}: ${output}`);
  }
  for (const code of STANDARD_CODES) {
    assert.ok(output.includes(code), `whitelisted diagnostic ${code} must be preserved: ${output}`);
  }
  // Unknown ERR_-prefixed strings from free text are never echoed, even when they are harmless looking.
  assert.equal(preserveDiagnosticCodes("vendor exploded with ERR_SOMETHING_NEW_123", "vendor exploded").includes("ERR_SOMETHING_NEW_123"), false);
  // Already-present standard codes are not duplicated.
  const already = "ERR_INVALID_URL ENOENT";
  assert.equal(preserveDiagnosticCodes(already, already), already);
});

test("R138 D1: structured Error.code is honored only when it is a whitelisted standard diagnostic; non-whitelisted codes stay out", () => {
  const legit = Object.assign(new Error(`TLS dial failed via https://alice:superpass@example.invalid with Bearer ${BEARER_ERR_TOKEN}`), {
    code: "ERR_INVALID_URL",
  });
  const clean = sanitizeLogText(legit, 500);
  assert.ok(clean.includes("ERR_INVALID_URL"), `structured whitelisted Error.code must survive: ${clean}`);
  for (const forbidden of FORBIDDEN_FRAGMENTS) {
    assert.equal(clean.includes(forbidden), false, `structured Error funnel leaked ${forbidden}: ${clean}`);
  }
  const fakeCode = Object.assign(new Error(`dial failed with credential ${ERR_SHAPED_KEY}`), {
    code: "ERR_SK_STRUCTURED_CREDENTIAL_1234",
  });
  const cleanFake = sanitizeLogText(fakeCode, 500);
  assert.equal(cleanFake.includes("ERR_SK_STRUCTURED_CREDENTIAL_1234"), false, `non-whitelisted structured code leaked: ${cleanFake}`);
  assert.equal(cleanFake.includes(ERR_SHAPED_KEY), false, `structured error credential leaked: ${cleanFake}`);
  // sanitizeDisplayText / RPC boundary consume the same whitelist through preserveDiagnosticCodes.
  const display = sanitizeDisplayText(`failed ${ERR_SHAPED_KEY} ERR_HTTP_HEADERS_SENT ENOENT`);
  assert.equal(display.includes(ERR_SHAPED_KEY), false);
  assert.ok(display.includes("ERR_HTTP_HEADERS_SENT") && display.includes("ENOENT"));
});
