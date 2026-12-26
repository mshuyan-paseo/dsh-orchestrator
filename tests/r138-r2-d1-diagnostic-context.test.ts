// R138 r2 返工（D1 建议｜白名单回填边界）：标准诊断码回填仅限明确诊断/错误码上下文，
// 绝不回填凭据赋值（api-key/password/token/secret/authorization/cookie/...）值段中的公开白名单常量，
// 防止带分隔符的凭据借白名单回填泄露前缀。
import assert from "node:assert/strict";
import test from "node:test";
import { preserveDiagnosticCodes, redactLogSecrets, sanitizeLogText } from "../server/log-sanitize.ts";

const CREDENTIAL_ASSIGNMENTS: Array<{ name: string; raw: string; redacted: string; forbiddenCode: string }> = [
  {
    name: "x-api-key header value",
    raw: "upstream rejected x-api-key: ERR_INVALID_ARG_TYPE for request",
    redacted: "upstream rejected x-api-key: [REDACTED] for request",
    forbiddenCode: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "password= code constant",
    raw: "login failed password=EACCES",
    redacted: "login failed password=[REDACTED]",
    forbiddenCode: "EACCES",
  },
  {
    name: "password= whitelist prefix followed by delimiter and secret suffix",
    raw: "login failed password=EACCES:ActualSuperSecretSuffix9",
    redacted: "login failed password=[REDACTED]",
    forbiddenCode: "EACCES",
  },
  {
    name: "quoted token assignment",
    raw: 'request failed token="ERR_INVALID_URL"',
    redacted: "request failed token=[REDACTED]",
    forbiddenCode: "ERR_INVALID_URL",
  },
  {
    name: "secret colon assignment",
    raw: "request failed secret: ERR_STREAM_DESTROYED",
    redacted: "request failed secret: [REDACTED]",
    forbiddenCode: "ERR_STREAM_DESTROYED",
  },
  {
    name: "Authorization Bearer value",
    raw: "request failed Authorization: Bearer ERR_INVALID_ARG_TYPE",
    redacted: "request failed Authorization: [REDACTED]",
    forbiddenCode: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "JSON quoted password key/value",
    raw: '{"username":"alice","password":"ERR_INVALID_ARG_TYPE"}',
    redacted: '{"username":"alice","password":"[REDACTED]"}',
    forbiddenCode: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "client_secret assignment",
    raw: "oauth failed client_secret=ERR_HTTP_HEADERS_SENT",
    redacted: "oauth failed client_secret=[REDACTED]",
    forbiddenCode: "ERR_HTTP_HEADERS_SENT",
  },
  {
    name: "Cookie header assignment",
    raw: "request failed Cookie: session=ERR_INVALID_ARG_TYPE",
    redacted: "request failed Cookie: [REDACTED]",
    forbiddenCode: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "api-key colon with delimiter suffix prefix leak",
    raw: "header x-api-key: ERR_INVALID_ARG_TYPE:live_secret_part",
    redacted: "header x-api-key: [REDACTED]",
    forbiddenCode: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "refresh_token assignment",
    raw: "oauth failed refresh_token=ENOENT",
    redacted: "oauth failed refresh_token=[REDACTED]",
    forbiddenCode: "ENOENT",
  },
];

const DIAGNOSTIC_CONTEXTS: Array<{ name: string; raw: string; expected: string }> = [
  { name: "bracketed Node error code", raw: "Error [ERR_HTTP_HEADERS_SENT]: Cannot set headers", expected: "ERR_HTTP_HEADERS_SENT" },
  { name: "code: diagnostic label", raw: "request failed code: ERR_INVALID_URL", expected: "ERR_INVALID_URL" },
  { name: "errno label no spaces", raw: "spawn failed errno=ENOENT", expected: "ENOENT" },
  { name: "error.code dotted diagnostic label", raw: "request failed error.code=ERR_STREAM_DESTROYED", expected: "ERR_STREAM_DESTROYED" },
  { name: "parenthesized errno", raw: "socket closed unexpectedly (ECONNRESET)", expected: "ECONNRESET" },
  { name: "plain prose diagnostic", raw: "request failed with ERR_INVALID_ARG_TYPE while parsing", expected: "ERR_INVALID_ARG_TYPE" },
  { name: "trailing sentence punctuation", raw: "request failed: ERR_INVALID_URL.", expected: "ERR_INVALID_URL" },
  { name: "errno after path removed by redactor", raw: "spawn C:\\Users\\Sentinel User\\private\\dsh.cmd ENOENT", expected: "ENOENT" },
];

test("R138 r2 D1: credential-assignment value segments never regain whitelisted diagnostic constants from raw text", () => {
  for (const item of CREDENTIAL_ASSIGNMENTS) {
    const out = preserveDiagnosticCodes(item.raw, item.redacted);
    assert.equal(out.includes(item.forbiddenCode), false, `${item.name}: credential value regained whitelisted code ${item.forbiddenCode}: ${out}`);
    assert.equal(out, item.redacted, `${item.name}: preserveDiagnosticCodes changed an otherwise fully redacted credential assignment`);
  }
  // Real sanitize funnel: credential assignments stay redacted; no whitelisted constant is echoed.
  const mixed =
    "upstream failed x-api-key: ERR_INVALID_ARG_TYPE password=EACCES token=\"ERR_INVALID_URL\" Authorization: Bearer ERR_STREAM_DESTROYED reason=timeout";
  const safeLog = sanitizeLogText(mixed, 1000);
  const safeDisplayFunnel = redactLogSecrets(mixed);
  for (const code of ["ERR_INVALID_ARG_TYPE", "EACCES", "ERR_INVALID_URL", "ERR_STREAM_DESTROYED"]) {
    assert.equal(safeLog.includes(code), false, `sanitizeLogText echoed credential-assignment whitelist constant ${code}: ${safeLog}`);
    assert.equal(safeDisplayFunnel.includes(code), false, `redactLogSecrets echoed credential-assignment whitelist constant ${code}: ${safeDisplayFunnel}`);
  }
  assert.ok(safeLog.includes("timeout"), `sanitizeLogText must keep ordinary non-credential prose: ${safeLog}`);
});

test("R138 r2 D1: explicit diagnostic/error-code contexts still survive redaction on the whitelist", () => {
  for (const item of DIAGNOSTIC_CONTEXTS) {
    const out = preserveDiagnosticCodes(item.raw, "[REDACTED]");
    assert.ok(out.includes(item.expected), `${item.name}: legitimate diagnostic ${item.expected} was not restored: ${out}`);
  }
  const mixed = "request failed code: ERR_INVALID_URL x-api-key: EACCES and errno=ENOENT plus [ERR_HTTP_HEADERS_SENT]";
  const clean = preserveDiagnosticCodes(mixed, "request failed code: ERR_INVALID_URL x-api-key: [REDACTED] and errno=ENOENT plus [ERR_HTTP_HEADERS_SENT]");
  assert.ok(clean.includes("ERR_INVALID_URL") && clean.includes("ENOENT") && clean.includes("ERR_HTTP_HEADERS_SENT"));
  assert.equal(clean.includes(" EACCES"), false, `credential assignment EACCES must not be restored: ${clean}`);
});
