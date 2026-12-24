// 派单 207-C DSH-07：lean SDK logger 注入 + withPaseoApi API 生命周期。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalDaemonClient } from "../server/local-daemon.ts";

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-sdk-logger-"));
  await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767" } }), "utf8");
  return dir;
}

test("DSH-07: LocalDaemonClient injects the shared sanitized/throttled SDK logger into the real lean client and resets it on successful reconnect", async () => {
  const dir = await makeHome();
  const captured: Array<Record<string, unknown>> = [];
  let closeCalls = 0;
  const client = new LocalDaemonClient({
    home: dir,
    createClient: ((endpoint: string, options: Record<string, unknown>) => {
      assert.ok(endpoint.length > 0);
      captured.push(options);
      return {
        getConnectionState: () => ({ status: "connected" }),
        connect: async () => undefined,
        close: async () => {
          closeCalls += 1;
        },
      };
    }) as never,
    createApi: (() => ({ dispose: async () => undefined })) as never,
  });
  const originalError = console.error;
  const originalWarn = console.warn;
  const errorLines: string[] = [];
  const warnLines: string[] = [];
  console.error = (...args: unknown[]) => { errorLines.push(args.map(String).join(" ")); };
  console.warn = (...args: unknown[]) => { warnLines.push(args.map(String).join(" ")); };
  try {
    await client.connect();
    assert.equal(captured.length, 1);
    const logger = captured[0]!.logger as {
      debug?: unknown; info?: unknown; warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void;
      reset?: unknown; stats?: unknown;
    } | undefined;
    assert.ok(logger, "createLeanHostClient options must carry a logger (default SDK consoleLogger is raw/unsanitized)");
    assert.equal(typeof logger!.debug, "function");
    assert.equal(typeof logger!.info, "function");
    assert.equal(typeof logger!.warn, "function");
    assert.equal(typeof logger!.error, "function");
    assert.equal(typeof logger!.reset, "function", "shared sanitized logger exposes reset() recovery hook");
    assert.equal(typeof logger!.stats, "function");

    const homePath = join(homedir(), ".paseo", "daemon.sock");
    const rawError = new Error(`connect failed for sentinel.person@example.invalid token=secretValue123 at ${homePath}`);
    rawError.name = "DaemonConnectError";
    rawError.stack = `DaemonConnectError: top\n    at secretFrameFunction (${homePath}:42:7)`;
    logger!.error!({ err: rawError, apiKey: "sk-sentinel0123456789abcdef", email: "sentinel.person@example.invalid" }, `SDK cleanup failed for sentinel.person@example.invalid at ${homePath}; token=inlineSecret456`);
    assert.equal(errorLines.length, 1, "one sanitized line reaches the error sink");
    const line = errorLines[0]!;
    assert.match(line, /^\[sdk:error\] /);
    assert.ok(line.includes("SDK cleanup failed"));
    for (const marker of [
      "sentinel.person@example.invalid",
      "secretValue123",
      "inlineSecret456",
      "sk-sentinel0123456789abcdef",
      "secretFrameFunction",
      "    at ",
      homePath,
      "daemon.sock",
    ]) {
      assert.equal(line.includes(marker), false, `raw marker leaked through injected SDK logger: ${marker} :: ${line}`);
    }

    // Real shared logger throttles per stable key: first + every Nth (default 10), suppressing the middle.
    const beforeRepeated = warnLines.length;
    for (let i = 0; i < 10; i += 1) logger!.warn!({ attempt: i }, "repeated SDK warning");
    const repeated = warnLines.slice(beforeRepeated).filter((entry) => entry.includes("repeated SDK warning"));
    assert.equal(repeated.length, 2, `expected first + 10th only, got ${repeated.length}`);
    assert.match(repeated[1]!, /\[throttled: 8 suppressed, total 10\]/);

    // A successful new connection is a recovery point: reset() clears the per-key throttle table,
    // so the very next identical failure logs immediately again as a first line.
    const beforeReconnect = warnLines.length;
    await client.withPaseoApi(async (_api, signal) => {
      assert.equal(signal.aborted, false);
      return "ok";
    }, { timeoutMs: 2_000 });
    assert.ok(captured.length >= 2, "withPaseoApi opened a fresh connection through #openClient");
    logger!.warn!({ attempt: 11 }, "repeated SDK warning");
    const afterReset = warnLines.slice(beforeReconnect).filter((entry) => entry.includes("repeated SDK warning"));
    assert.equal(afterReset.length, 1, "successful reconnect must reset the SDK logger throttle");
    assert.equal(afterReset[0]!.includes("[throttled"), false, "post-reset failure is logged as a first occurrence");
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
    await client.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
  assert.ok(closeCalls >= 1);
});

test("DSH-07: shared createSanitizedSdkLogger from the synced master sanitizes raw Error/object payloads, throttles and resets", async () => {
  const mod = await import("../server/local-daemon-connection.ts") as unknown as {
    createSanitizedSdkLogger?: (options: Record<string, unknown>) => {
      error(obj: object, msg?: string): void;
      reset(): void;
      stats(): { emitted: number; suppressed: number; trackedKeys: number };
    };
  };
  assert.equal(typeof mod.createSanitizedSdkLogger, "function", "synced shared module must export createSanitizedSdkLogger");
  const lines: Array<{ line: string; level: string }> = [];
  let now = 1_000_000;
  const logger = mod.createSanitizedSdkLogger!({
    sink: (line: string, level: string) => lines.push({ line, level }),
    now: () => now,
    homeDir: "C:\\Users\\SentinelUser",
    everyN: 10,
    heartbeatMs: 0,
  });
  const raw = new Error("connect ECONNREFUSED C:\\Users\\SentinelUser\\.paseo\\daemon.sock token=errorSecretValue123 for sentinel.person@example.invalid");
  raw.name = "DaemonConnectError";
  raw.stack = "DaemonConnectError: top\n    at secretFrameFunction (C:\\Users\\SentinelUser\\plugin\\server\\local-daemon.ts:42:7)";
  const payload = {
    err: raw,
    token: "sentinelTokenValue123",
    apiKey: "sk-sentinel0123456789abcdef",
    nested: { authorization: "Bearer sentinelBearerToken0123456789", email: "sentinel.person@example.invalid" },
  };
  logger.error(payload, "Subscription failed sentinel.person@example.invalid");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.level, "error");
  assert.match(lines[0]!.line, /^\[sdk:error\] /);
  for (const marker of [
    "sentinelTokenValue123",
    "sk-sentinel0123456789abcdef",
    "sentinelBearerToken0123456789",
    "sentinel.person@example.invalid",
    "errorSecretValue123",
    "secretFrameFunction",
    "local-daemon.ts:42",
    "SentinelUser",
    "daemon.sock",
    "    at ",
  ]) {
    assert.equal(lines[0]!.line.includes(marker), false, `sensitive marker leaked: ${marker} :: ${lines[0]!.line}`);
  }
  for (let i = 1; i < 10; i += 1) logger.error(payload, "Subscription failed sentinel.person@example.invalid");
  assert.equal(lines.length, 2, "first + 10th emitted, middle suppressed");
  assert.match(lines[1]!.line, /\[throttled: 8 suppressed, total 10\]/);
  assert.deepEqual(logger.stats(), { emitted: 2, suppressed: 8, trackedKeys: 1 });
  logger.reset();
  logger.error(payload, "Subscription failed sentinel.person@example.invalid");
  assert.equal(lines.length, 3, "reset makes the next identical failure a first line again");
  assert.equal(lines[2]!.line.includes("[throttled"), false);
});

test("DSH-07: withPaseoApi never gives its abortable callback signal to createPaseoApi; explicit dispose/close owns API teardown", async () => {
  const dir = await makeHome();
  const apiCalls: Array<{ argCount: number; scopeSignal: boolean }> = [];
  let apiDisposed = 0;
  let clientClosed = 0;
  const client = new LocalDaemonClient({
    home: dir,
    createClient: (() => ({
      getConnectionState: () => ({ status: "connected" }),
      connect: async () => undefined,
      close: async () => {
        clientClosed += 1;
      },
    })) as never,
    createApi: ((...args: unknown[]) => {
      const scope = args[1] as { signal?: AbortSignal } | undefined;
      apiCalls.push({ argCount: args.length, scopeSignal: Boolean(scope?.signal) });
      return {
        dispose: async () => {
          apiDisposed += 1;
        },
        agents: { list: async () => ({ entries: [] }) },
      };
    }) as never,
  });
  try {
    let callbackSignal: AbortSignal | undefined;
    const value = await client.withPaseoApi(async (_api, signal) => {
      callbackSignal = signal;
      assert.equal(signal.aborted, false);
      return 7;
    }, { timeoutMs: 2_000 });
    assert.equal(value, 7);
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0]!.scopeSignal, false, "createPaseoApi must not receive the abortable per-call signal (SDK abort listener console.error bypass)");
    assert.equal(callbackSignal?.aborted, false);
    assert.equal(apiDisposed, 1, "cleanup explicitly disposes the API");
    assert.equal(clientClosed, 1);

    // Early timeout: the callback-facing signal is aborted, yet the API was created without the
    // SDK abort listener and is disposed explicitly exactly once.
    let timedOutSignal: AbortSignal | undefined;
    await assert.rejects(
      () => client.withPaseoApi(async (_api, signal) => {
        timedOutSignal = signal;
        await new Promise<void>(() => undefined);
      }, { timeoutMs: 30 }),
      /timed out/,
    );
    assert.equal(timedOutSignal?.aborted, true, "callback-facing signal still cancels early");
    assert.equal(apiCalls.length, 2);
    assert.equal(apiCalls[1]!.scopeSignal, false);
    assert.equal(apiDisposed, 2);
    assert.equal(clientClosed, 2);
  } finally {
    await client.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
