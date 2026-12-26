// Shared lightweight harness for the R138 (242-DO) regressions. No real dsh CLI is started:
// createManagedDshProvider is driven through its public connect/send/onEvent surface with the
// same faithful fake-inner shape used by the R96 prewarm tests, plus the real SupplierStore and
// real LocalUpstreamProxy so route registration/redaction wiring is exercised end to end.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { createManagedDshProvider, type ManagedDshProviderOptions } from "../server/managed-provider.ts";
import { SupplierStore } from "../server/supplier-store.ts";
import { LocalUpstreamProxy } from "../server/upstream-proxy.ts";
import { compatForPreset, inferModelDefaults } from "../shared/suppliers.ts";

export const R138_MODEL_ID = "deepseek-v4.1-flash-1017";
export const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const waitFor = async (predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: ${label} not met within ${timeoutMs}ms`);
    await sleep(5);
  }
};

export const waitForFileRemoved = async (filePath: string, timeoutMs = 3000): Promise<void> => {
  const start = Date.now();
  for (;;) {
    try {
      await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (Date.now() - start > timeoutMs) throw new Error(`file was not removed within ${timeoutMs}ms: ${filePath}`);
    await sleep(10);
  }
};

export interface R138StoreOptions {
  supplierId?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export const makeR138Store = async (dir: string, options: R138StoreOptions = {}): Promise<SupplierStore> => {
  const supplierId = options.supplierId ?? "tp-r138";
  const store = new SupplierStore({
    providersFilePath: join(dir, `${supplierId}-providers.json`),
    secretsFilePath: join(dir, `${supplierId}-secrets.json`),
  });
  await store.load();
  const model = inferModelDefaults(R138_MODEL_ID);
  await store.upsertSupplier({
    supplier: {
      id: supplierId,
      displayName: "Managed R138",
      enabled: true,
      api: "openai-completions",
      baseURL: "https://ff.invalid/v1",
      compatPreset: "deepseek_official",
      compat: compatForPreset("deepseek_official"),
      headers: { ...(options.headers ?? {}) },
      models: [
        {
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoningEfforts: model.reasoningEfforts,
        },
      ],
    },
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
  });
  return store;
};

export interface FakeInner {
  inner: ProviderConnection;
  sent: ProviderInput[];
  emit: (event: ProviderEvent) => void;
  closeCount: () => number;
}

export interface FakeInnerOptions {
  /** Optional hook invoked after the input was recorded in `sent` (may reject to simulate a send failure). */
  onSend?: (input: ProviderInput, fake: FakeInner) => void | Promise<void>;
}

export const makeFakeInner = (options: FakeInnerOptions = {}): FakeInner => {
  const sent: ProviderInput[] = [];
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closes = 0;
  let fake: FakeInner;
  const inner: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "session.configure", "permission"],
    send: async (input: ProviderInput) => {
      sent.push(input);
      if (options.onSend) await options.onSend(input, fake);
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      closes += 1;
    },
  };
  fake = {
    inner,
    sent,
    emit: (event) => {
      for (const listener of Array.from(listeners)) listener(event);
    },
    closeCount: () => closes,
  };
  return fake;
};

export const connectR138Managed = (provider: ProviderRegistration): Promise<ProviderConnection> =>
  provider.connect({
    launch: { command: "dsh", args: ["--profile", "acp"], env: {} },
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.command",
      "session.configure",
      "permission",
      "prompt.image",
      "session.list",
      "session.persistence",
      "session.launch_wrap",
      "request.cancel",
      "timeline.plugin",
    ],
  });

export const openInputR138 = (
  requestId: string,
  sessionId: string,
  cwd: string,
  supplierId = "tp-r138",
): ProviderInput => ({
  type: "session.open",
  requestId,
  sessionId,
  history: "skip",
  config: {
    cwd,
    env: {},
    mcpServers: {},
    model: JSON.stringify([supplierId, R138_MODEL_ID]),
    settings: {},
    persist: true,
  },
});

export interface R138ProviderOptions {
  dir: string;
  proxy: LocalUpstreamProxy;
  store: SupplierStore;
  fake: FakeInner;
  extra?: Partial<ManagedDshProviderOptions>;
}

export const makeR138Provider = (options: R138ProviderOptions): ProviderRegistration =>
  createManagedDshProvider({
    proxy: options.proxy,
    supplierStore: options.store,
    patchDir: join(options.dir, "patches"),
    launcherPath: join(options.dir, "unused-launcher.mjs"),
    activePatchFiles: new Set<string>(),
    startupSummaryThresholdMs: 20,
    createBaseProvider: () => ({
      id: "dsh-managed",
      label: "DSH",
      connect: async () => options.fake.inner,
    }),
    ...(options.extra ?? {}),
  });

export const openAndReadyR138 = async (
  conn: ProviderConnection,
  fake: FakeInner,
  requestId: string,
  sessionId: string,
  dir: string,
  received: ProviderEvent[],
): Promise<void> => {
  await conn.send(openInputR138(requestId, sessionId, dir));
  await waitFor(
    () => fake.sent.some((input) => input.type === "session.open" && input.requestId === requestId),
    4000,
    `inner session.open ${requestId}`,
  );
  fake.emit({
    type: "session.opened",
    requestId,
    sessionId,
    capabilities: ["prompt.message"],
    restoration: "core",
    cwd: dir,
  });
  await sleep(1);
  fake.emit({ type: "session.ready", requestId, sessionId });
  await waitFor(
    () => received.some((event) => event.type === "session.ready" && event.requestId === requestId),
    4000,
    `session.ready ${requestId}`,
  );
};
