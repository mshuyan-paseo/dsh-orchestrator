// Dispatch 51-B (G2-3 / G2-6): unified redact-then-cap + throttle helper unit tests.
import assert from "node:assert/strict";
import test from "node:test";
import { redactLogSecrets, sanitizeLogText, createFailureThrottle } from "../server/log-sanitize.ts";

test("redacts Bearer, URL userinfo, URL query, key=value and long secret runs", () => {
  const s = "Authorization: Bearer sk-live-ABC123xyz url=https://user:pass@host/v1?api_key=Q key api_key=K1 token=T2 password=P3 secret=S4 " + "Z".repeat(40);
  const out = redactLogSecrets(s);
  assert.ok(!out.includes("sk-live-ABC123xyz"), "Bearer secret removed");
  assert.ok(!out.includes("user:pass"), "URL userinfo removed");
  assert.ok(!out.includes("api_key=Q"), "URL query removed");
  assert.ok(!out.includes("api_key=K1"), "api_key pair removed");
  assert.ok(!out.includes("token=T2"), "token pair removed");
  assert.ok(!out.includes("password=P3"), "password pair removed");
  assert.ok(!out.includes("Z".repeat(40)), "long secret run removed");
  // 144-A：共享凭据规则对 Authorization 整值（含 Bearer 前缀）统一遮罩；不再保留本地占位句式。
  assert.ok(out.includes("Authorization: [REDACTED]"));
  assert.ok(out.includes("[REDACTED]"));
});

test("sanitizeLogText redacts BEFORE capping so a secret straddling 200 chars never leaks a partial", () => {
  const secret = "S".repeat(60);
  // place the secret so it straddles the 200-char boundary
  const msg = "x".repeat(180) + " token=" + secret;
  const out = sanitizeLogText(msg, 200);
  assert.ok(out.length <= 201, "capped to 200 + ellipsis");
  assert.ok(!out.includes("S".repeat(10)), "no partial secret survives the cap");
});

test("sanitizeLogText leaves short clean messages intact", () => {
  assert.equal(sanitizeLogText("plain failure"), "plain failure");
});

test("failure throttle logs 1st + every 10th and resets on success", () => {
  const t = createFailureThrottle();
  const logged: number[] = [];
  for (let i = 1; i <= 20; i += 1) if (t.next()) logged.push(i);
  assert.deepEqual(logged, [1, 10, 20]);
  assert.equal(t.count(), 20);
  t.reset();
  assert.equal(t.count(), 0);
  assert.equal(t.next(), true, "after reset the next failure logs as first");
});
