// R138 r3 建议2：既有 auto-close 通用失败（重试耗尽）告警也必须结构化提取并脱敏 reason，
// 普通 ProviderError 对象绝不能再被 String() 成 [object Object]。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import {
  connectR138Managed,
  makeFakeInner,
  makeR138Provider,
  makeR138Store,
  openInputR138,
  waitFor,
} from "./r138-harness.ts";

test("R138 r3 auto-close log: exhausted generic auto-close failure formats structured ProviderError reason without [object Object]", async (t) => {
  const warnLines: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  });
  t.mock.method(console, "info", () => undefined);
  const dir = await mkdtemp(join(tmpdir(), "dsh-r138-r3-autoclose-"));
  const proxy = new LocalUpstreamProxy();
  let conn: Awaited<ReturnType<typeof connectR138Managed>> | null = null;
  try {
    const store = await makeR138Store(dir, { supplierId: "tp-r138" });
    const fake = makeFakeInner({
      onSend: async (input) => {
        if (input.type === "session.close") {
          // Plain structured ProviderError (not an Error instance): the legacy errorMessage path
          // stringified it to "[object Object]" in the exhausted auto-close warning.
          throw { message: "auto-close backend exploded with structured ProviderError", code: "ERR_AUTO_CLOSE_TRANSPORT" };
        }
      },
    });
    const provider = makeR138Provider({ dir, proxy, store, fake, extra: { openSetupTimeoutMs: 250 } });
    conn = await connectR138Managed(provider);
    const received: ProviderEvent[] = [];
    conn.onEvent((event) => received.push(event));
    const sessionId = "sess-r138-r3-autoclose";
    await conn.send(openInputR138("open-r3-autoclose", sessionId, dir));
    await waitFor(() => fake.sent.some((input) => input.type === "session.open" && input.requestId === "open-r3-autoclose"), 2000, "open dispatched");
    await waitFor(
      () => warnLines.some((line) => line.includes("Failed to auto-close canceled opening session") && line.includes(sessionId)),
      4000,
      "generic auto-close warning after retry exhaustion",
    );
    const warning = warnLines.find((line) => line.includes("Failed to auto-close canceled opening session") && line.includes(sessionId))!;
    assert.equal(warning.includes("[object Object]"), false, `auto-close warning still stringified the structured error: ${warning}`);
    assert.ok(warning.includes("auto-close backend exploded with structured ProviderError"), `auto-close warning lost structured message: ${warning}`);
    assert.ok(warning.includes("ERR_AUTO_CLOSE_TRANSPORT"), `auto-close warning lost structured code: ${warning}`);
  } finally {
    if (conn) await conn.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
