import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createServerContribution } from "../index.server.ts";
import { RPC_BOUNDARY_MARKER } from "../server/rpc-boundary.ts";
import { StateStore } from "../server/state-store.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import * as contracts from "../shared/contracts.ts";
import { DEFAULT_SETTINGS, type OrchestratorSettingsValues } from "../shared/settings.ts";
import { compatForPreset, inferModelDefaults, type ManagedSupplierConfig } from "../shared/suppliers.ts";

type Handler = (...args: any[]) => any;

const noopAclCleanupScheduler = () => ({
  schedule: () => undefined,
  runNow: async () => ({ removed: 0, skipped: 0, probeOk: true }),
  dispose: () => undefined,
});

function fakeServer() {
  const settingsState: { status: "ready"; revision: string; values: OrchestratorSettingsValues } = {
    status: "ready",
    revision: "1",
    values: { ...DEFAULT_SETTINGS },
  };
  const rpcs = new Map<string, Handler>();
  const subscriptions = new Map<string, Handler>();
  const server = {
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: () => () => undefined,
    }),
    addHook: () => () => undefined,
    handle: (contract: { name: string; event?: unknown }, handler: Handler) => {
      if (contract.event) subscriptions.set(contract.name, handler);
      else rpcs.set(contract.name, handler);
    },
    registerProvider: () => undefined,
    registerUsageSource: () => undefined,
    notifications: { send: async () => ({ status: "sent", notificationId: "n-1" }) },
  } as unknown as PluginServerContext;
  return { server, rpcs, subscriptions };
}

test("R200 contracts: strict schemas for get-supplier-failure-facts boundaries and output shape", () => {
  const rpc = contracts.getSupplierFailureFacts;
  assert.equal(rpc.name, "dsh-orchestrator.get-supplier-failure-facts");
  assert.equal(rpc.input.safeParse({}).success, true);
  assert.equal(rpc.input.safeParse({ unexpected: true }).success, false);
  assert.equal(rpc.input.safeParse(null).success, false);

  const valid = {
    generatedAt: 1_700_000_000_000,
    suppliers: [
      { canonicalSupplierId: "alpha", supplierId: "Alpha", lastSuccessAt: null, activeFailure: null },
      {
        canonicalSupplierId: "beta",
        supplierId: "beta",
        lastSuccessAt: 100,
        activeFailure: {
          eventId: "evt-1",
          kind: "rate_limit_burst",
          occurredAt: 200,
          httpStatus: 429,
          code: "rate_limit_exceeded",
          sanitizedError: "Too many requests",
        },
      },
      {
        canonicalSupplierId: "gamma",
        supplierId: "gamma",
        lastSuccessAt: null,
        activeFailure: {
          eventId: "evt-2",
          kind: "supplier_unavailable",
          occurredAt: 300,
          httpStatus: null,
          code: "ECONNREFUSED",
          sanitizedError: "connect ECONNREFUSED [REDACTED]",
        },
      },
    ],
  };
  assert.equal(rpc.output.safeParse(valid).success, true);
  const tooLong = structuredClone(valid);
  tooLong.suppliers[1]!.activeFailure!.sanitizedError = "x".repeat(301);
  assert.equal(rpc.output.safeParse(tooLong).success, false, "sanitizedError must be capped at 300");
  const badKind = structuredClone(valid) as any;
  badKind.suppliers[1].activeFailure.kind = "none";
  assert.equal(rpc.output.safeParse(badKind).success, false);
  const extraKey = { ...valid, unexpected: true };
  assert.equal(rpc.output.safeParse(extraKey).success, false, "output schema must be strict");
  const badNested = structuredClone(valid) as any;
  badNested.suppliers[0].unexpected = true;
  assert.equal(rpc.output.safeParse(badNested).success, false);
  assert.equal(rpc.output.safeParse({ generatedAt: 1, suppliers: [{ canonicalSupplierId: "a", supplierId: "a", lastSuccessAt: "x", activeFailure: null }] }).success, false);
  assert.equal(rpc.output.safeParse({ generatedAt: 1, suppliers: [{ canonicalSupplierId: "a", supplierId: "a", lastSuccessAt: null, activeFailure: { eventId: "", kind: "quota_exhausted", occurredAt: 1, httpStatus: 402, code: null, sanitizedError: "quota" } }] }).success, false);
});

test("R200 contracts: probe-supplier-health input bounds/defaults and strict output schema", () => {
  const rpc = contracts.probeSupplierHealth;
  assert.equal(rpc.name, "dsh-orchestrator.probe-supplier-health");
  const defaults = rpc.input.parse({ supplierId: "tp" });
  assert.equal(defaults.timeoutMs, 12000);
  assert.equal(defaults.force, false);
  assert.equal(defaults.modelName, undefined);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", timeoutMs: 1000 }).success, true);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", timeoutMs: 15000 }).success, true);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", timeoutMs: 999 }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", timeoutMs: 15001 }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", timeoutMs: 1000.5 }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", timeoutMs: "1000" }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "" }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "x".repeat(129) }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "x".repeat(128) }).success, true);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", modelName: "m".repeat(129) }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", modelName: "m".repeat(128) }).success, true);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", force: "yes" }).success, false);
  assert.equal(rpc.input.safeParse({ supplierId: "tp", unexpected: true }).success, false);
  assert.equal(rpc.input.safeParse({}).success, false);

  const valid = {
    ok: true,
    canonicalSupplierId: "tp",
    supplierId: "TP",
    testedModel: "deepseek-v4.1-flash-1214",
    classification: "available",
    httpStatus: 200,
    code: null,
    sanitizedReason: null,
    latencyMs: 12,
    probedAt: 1_700_000_000_000,
  };
  assert.equal(rpc.output.safeParse(valid).success, true);
  assert.equal(rpc.output.safeParse({ ...valid, ok: false, classification: "non_quota", httpStatus: null, code: "ECONNREFUSED", sanitizedReason: "connect ECONNREFUSED", throttled: true }).success, true);
  assert.equal(rpc.output.safeParse({ ...valid, classification: "invalid" }).success, false);
  assert.equal(rpc.output.safeParse({ ...valid, latencyMs: -1 }).success, false);
  assert.equal(rpc.output.safeParse({ ...valid, sanitizedReason: "x".repeat(301), ok: false, classification: "non_quota" }).success, false);
  assert.equal(rpc.output.safeParse({ ...valid, throttled: "yes" }).success, false);
  assert.equal(rpc.output.safeParse({ ...valid, unexpected: true }).success, false);
});

test("R200 RPC wiring: both new handlers are registered through handleSanitized and work end-to-end against a mock upstream", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-r200-rpc-"));
  const requests: Array<{ path: string; authorization: string | undefined; body: unknown }> = [];
  const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let body: unknown = null;
      try {
        body = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        body = null;
      }
      requests.push({ path: req.url ?? "", authorization: req.headers.authorization, body });
      if ((body as { stream?: unknown } | null)?.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        res.write('data: {"id":"rpc-ok","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n');
        res.write('data: {"id":"rpc-ok","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":2}}\n\n');
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_request_error", message: "stream must be true" } }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const supplier: ManagedSupplierConfig = {
    id: "rpc-sup",
    displayName: "RPC Supplier Alias",
    enabled: true,
    api: "openai-completions",
    baseURL: `http://127.0.0.1:${upstreamPort}/v1/`,
    compatPreset: "qwen_compat",
    compat: compatForPreset("qwen_compat"),
    headers: { "X-RPC-Test": "yes" },
    models: (() => {
      const d = inferModelDefaults("deepseek-v4.1-flash-1214");
      return [{ id: d.id, name: d.name, contextWindow: d.contextWindow, maxTokens: d.maxTokens, input: d.input, reasoningEfforts: d.reasoningEfforts }];
    })(),
  };
  const store = new SupplierStore({
    providersFilePath: join(dir, "providers.json"),
    secretsFilePath: join(dir, "secrets.json"),
  });
  await store.load();
  await store.upsertSupplier({ supplier, apiKey: "sk-rpc-secret-999" });
  const fake = fakeServer();
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      upstream.closeAllConnections?.();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      if (dispose) await dispose();
      await rm(dir, { recursive: true, force: true });
    })();
    return cleanupPromise;
  };
  let dispose: (() => Promise<void>) | null = createServerContribution({
    createDaemonClient: (() => ({
      switchAgentModelInPlace: async () => undefined,
      withPaseoApi: async () => undefined,
      dispose: async () => undefined,
    })) as never,
    supplierStore: store,
    stateStore: new StateStore(join(dir, "state.json")),
    dshHome: join(dir, "dsh-home"),
    recoveryDelaysMs: [60_000],
    closeDelayMs: 10,
    createAclCleanupScheduler: noopAclCleanupScheduler,
  })(fake.server);
  t.after(cleanup);
  const context = { paseo: {} as never, signal: new AbortController().signal };

  const factsHandler = fake.rpcs.get("dsh-orchestrator.get-supplier-failure-facts");
  const probeHandler = fake.rpcs.get("dsh-orchestrator.probe-supplier-health");
  assert.ok(factsHandler, "get-supplier-failure-facts must be registered");
  assert.ok(probeHandler, "probe-supplier-health must be registered");
  assert.equal((factsHandler as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER], true, "get-supplier-failure-facts must go through handleSanitized/wrapPluginHandler");
  assert.equal((probeHandler as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER], true, "probe-supplier-health must go through handleSanitized/wrapPluginHandler");
  assert.equal(factsHandler, fake.rpcs.get(contracts.getSupplierFailureFacts.name));
  assert.equal(probeHandler, fake.rpcs.get(contracts.probeSupplierHealth.name));

  const before = await factsHandler({}, context);
  assert.equal(typeof before.generatedAt, "number");
  const listed = before.suppliers.find((entry: { canonicalSupplierId: string }) => entry.canonicalSupplierId === "rpc-sup");
  assert.ok(listed, "configured managed suppliers are listed even before any traffic");
  assert.equal(listed.supplierId, "rpc-sup");
  assert.equal(listed.lastSuccessAt, null);
  assert.equal(listed.activeFailure, null);

  const probe = await probeHandler({ supplierId: "RPC-SUP" }, context);
  assert.equal(probe.ok, true);
  assert.equal(probe.classification, "available");
  assert.equal(probe.canonicalSupplierId, "rpc-sup");
  assert.equal(probe.supplierId, "rpc-sup");
  assert.equal(probe.testedModel, "deepseek-v4.1-flash-1214");
  assert.equal(probe.httpStatus, 200);
  assert.equal(probe.sanitizedReason, null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.path, "/v1/chat/completions");
  assert.equal(requests[0]!.authorization, "Bearer sk-rpc-secret-999");
  assert.equal((requests[0]!.body as { model: string }).model, "deepseek-v4.1-flash-1214");
  assert.equal((requests[0]!.body as { stream: boolean }).stream, true);
  assert.ok(!JSON.stringify(probe).includes("sk-rpc-secret-999"));

  const after = await factsHandler({}, context);
  const updated = after.suppliers.find((entry: { canonicalSupplierId: string }) => entry.canonicalSupplierId === "rpc-sup");
  assert.ok(updated.lastSuccessAt !== null);
  assert.equal(updated.activeFailure, null);

  const byAlias = await probeHandler({ supplierId: "RPC Supplier Alias" }, context);
  assert.equal(byAlias.classification, "config_error");
  assert.equal(requests.length, 1, "displayName alias must never reach upstream");
  await cleanup();
});
