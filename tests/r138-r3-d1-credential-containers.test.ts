// R138 r3 建议1（D1 回填边界补强）：括号/方括号/花括号包裹的凭据值、Cookie 续项、JSON 数组/嵌套
// 凭据值都仍属于凭据值上下文，绝不得经母版遮罩后回填公开白名单诊断常量；合法 JSON code 诊断仍保留。
import assert from "node:assert/strict";
import test from "node:test";
import { preserveDiagnosticCodes } from "../server/log-sanitize.ts";

const CREDENTIAL_CONTAINER_CASES: Array<{ name: string; raw: string; redacted: string; forbidden: string }> = [
  {
    name: "password parenthesized whitelist constant",
    raw: "login failed password=(ERR_INVALID_ARG_TYPE)",
    redacted: "login failed password=([REDACTED])",
    forbidden: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "token square-bracketed whitelist constant",
    raw: "request failed token=[ERR_INVALID_ARG_TYPE]",
    redacted: "request failed token=[REDACTED]",
    forbidden: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "secret braced whitelist constant",
    raw: "request failed secret={ERR_INVALID_URL}",
    redacted: "request failed secret={[REDACTED]}",
    forbidden: "ERR_INVALID_URL",
  },
  {
    name: "Cookie continuation second pair unquoted",
    raw: "request failed Cookie: a=1; session=ERR_INVALID_ARG_TYPE",
    redacted: "request failed Cookie: [REDACTED]",
    forbidden: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "Cookie continuation second pair parenthesized",
    raw: "request failed Cookie: a=1; session=(ERR_INVALID_ARG_TYPE)",
    redacted: "request failed Cookie: [REDACTED]",
    forbidden: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "Cookie continuation third pair bracketed",
    raw: "request failed Cookie: a=1; b=2; auth_token=[ERR_STREAM_DESTROYED]",
    redacted: "request failed Cookie: [REDACTED]",
    forbidden: "ERR_STREAM_DESTROYED",
  },
  {
    name: "JSON array single credential element",
    raw: '{"username":"alice","password":["ERR_INVALID_ARG_TYPE"]}',
    redacted: '{"username":"alice","password":["[REDACTED]"]}',
    forbidden: "ERR_INVALID_ARG_TYPE",
  },
  {
    name: "JSON array later credential element",
    raw: '{"token":["first-value","ERR_INVALID_URL"]}',
    redacted: '{"token":["first-value","[REDACTED]"]}',
    forbidden: "ERR_INVALID_URL",
  },
  {
    name: "JSON nested object array credential",
    raw: '{"auth":{"client_secret":["EACCES"]}}',
    redacted: '{"auth":{"client_secret":["[REDACTED]"]}}',
    forbidden: "EACCES",
  },
  {
    name: "JSON array with delimiter suffix secret prefix",
    raw: '{"api_key":["ERR_INVALID_ARG_TYPE:liveSecretPart"]}',
    redacted: '{"api_key":["[REDACTED]"]}',
    forbidden: "ERR_INVALID_ARG_TYPE",
  },
];

test("R138 r3 D1: parenthesized/bracketed credential values, Cookie continuation pairs and JSON array credentials never regain whitelisted constants", () => {
  for (const item of CREDENTIAL_CONTAINER_CASES) {
    const out = preserveDiagnosticCodes(item.raw, item.redacted);
    assert.equal(out.includes(item.forbidden), false, `${item.name}: credential container regained whitelisted constant ${item.forbidden}: ${out}`);
    assert.equal(out, item.redacted, `${item.name}: preserveDiagnosticCodes changed an otherwise fully redacted credential value`);
  }
  // Control: legitimate diagnostic contexts with the same delimiters/JSON containers still survive.
  const controls: Array<{ raw: string; expected: string }> = [
    { raw: "request failed (ECONNRESET)", expected: "ECONNRESET" },
    { raw: "request failed [ERR_HTTP_HEADERS_SENT]", expected: "ERR_HTTP_HEADERS_SENT" },
    { raw: '{"code":"ERR_INVALID_URL"}', expected: "ERR_INVALID_URL" },
    { raw: '{"error":{"code":["ENOENT"]}}', expected: "ENOENT" },
  ];
  for (const control of controls) {
    const out = preserveDiagnosticCodes(control.raw, "[REDACTED]");
    assert.ok(out.includes(control.expected), `legitimate diagnostic control lost ${control.expected}: ${out}`);
  }
});
