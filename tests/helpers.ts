import type { PaseoApi } from "../server/paseo-types.ts";
import type { PluginHookContext, PluginNotifications } from "@getpaseo/plugin/server";
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DshOrchestrator } from "../server/engine.ts";
import { resolveCommandOnWindowsPath } from "../server/dsh-launcher.ts";
import { ModelCatalogCache, type RawProviderModel } from "../server/models.ts";
import { StateStore, type ManagedJob } from "../server/state-store.ts";
import type { SupplierStore } from "../server/supplier-store.ts";
import type { TimelineLikeEntry } from "../server/timeline.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL, type OrchestratorSettingsValues } from "../shared/settings.ts";

// R224 D-A8: @getpaseo/plugin@0.23.0 PluginHookContext requires the calling account + origin.
// Shared fixtures keep all 49 hook callsites honest without weakening their assertions.
export const TEST_HOOK_ACCOUNT = {
  id: "test-account",
  service: false,
  label: "Test Account",
  permissions: ["daemon.manage"],
  metadata: {},
} as const satisfies PluginHookContext["account"];
export const TEST_HOOK_ORIGIN = {
  sessionId: "test-session",
  transport: "local_ipc",
} as const satisfies PluginHookContext["origin"];
export const TEST_HOOK_CALLER = { account: TEST_HOOK_ACCOUNT, origin: TEST_HOOK_ORIGIN } as const;

/**
 * Reads one route's profile from a dsh >= 0.3.0 per-session overlay: the plugin inserts one
 * `@deepseek-ai/dsh-llm-pi-ai/provider` row per route (`[{ insert: rows }, ...]`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function patchRouteProfile(patchDocs: unknown, routeKey: string): Record<string, any> | undefined {
  if (!Array.isArray(patchDocs)) return undefined;
  for (const doc of patchDocs) {
    const rows = (doc as { insert?: unknown } | null)?.insert;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const config = (row as { name?: unknown; config?: { provider?: unknown } } | null)?.config;
      if ((row as { name?: unknown }).name === "@deepseek-ai/dsh-llm-pi-ai/provider" && config?.provider === routeKey) {
        return config as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

/**
 * 真 dsh E2E 守卫（S4 返工 3）：PATH 上找不到 dsh CLI 时立即抛出明确原因，
 * 测试快速失败而非静默跳过或空等启动预算超时。Windows 复用 launcher 的
 * PATH/PATHEXT 解析（与真实 spawn 同一套规则）；POSIX 逐目录检查可执行位。
 */
export function requireRealDshCli(): string {
  if (process.platform === "win32") {
    const hit = resolveCommandOnWindowsPath("dsh", process.env.PATH ?? "", process.env.PATHEXT);
    if (hit) return hit;
  } else {
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (!dir) continue;
      const candidate = join(dir, "dsh");
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep scanning
      }
    }
  }
  throw new Error(
    "dsh CLI 未安装：PATH 上找不到 dsh（真 dsh E2E 需要全局安装 dsh CLI；本用例快速失败，不静默跳过）",
  );
}

export interface FakeAgentState {
  id: string;
  status: "idle" | "running" | "error" | "closed";
  activeTurn: { turnId: string } | null;
  archivedAt: string | null;
  lastError: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  timeline: TimelineLikeEntry[];
  /** Background agents are excluded from list unless includeBackground is set (real daemon contract). */
  background?: boolean;
}

export interface RecordedSend {
  agentId: string;
  text: string;
  options?: Record<string, unknown>;
}

export class FakePaseo {
  models: RawProviderModel[] = [];
  catalogError: string | null = null;
  readonly agents = new Map<string, FakeAgentState>();
  readonly created: Array<Record<string, unknown>> = [];
  readonly workspaceCreated: Array<Record<string, unknown>> = [];
  readonly sends: RecordedSend[] = [];
  readonly archives: string[] = [];
  readonly workspaceDirectories = new Map<string, string>();
  refreshCalls = 0;
  onRefresh?: () => void;
  spawnGate: Promise<void> | null = null;
  spawnError: Error | null = null;
  /** Every agentsApi.list call's options, in order (pagination contract assertions). */
  readonly listCalls: Array<Record<string, unknown>> = [];
  /**
   * Optional pathological-wire simulator applied AFTER the honest computation:
   * tests can force hasMore/nextCursor (repeated cursors, endless pages) without
   * weakening the default contract-faithful behavior.
   */
  listInterceptor?: (
    options: Record<string, unknown>,
    computed: { entries: Array<{ agent: Record<string, unknown> }>; pageInfo: { hasMore: boolean; nextCursor: string | null; prevCursor: string | null } },
  ) => { entries: Array<{ agent: Record<string, unknown> }>; pageInfo: { hasMore: boolean; nextCursor: string | null; prevCursor: string | null } };
  private sequence = 0;

  addAgent(partial: Partial<FakeAgentState> & { id: string }): FakeAgentState {
    const state: FakeAgentState = {
      status: "idle",
      activeTurn: null,
      archivedAt: null,
      lastError: "",
      updatedAt: new Date().toISOString(),
      metadata: {},
      labels: {},
      timeline: [],
      ...partial,
    };
    this.agents.set(state.id, state);
    return state;
  }

  ref(agentId: string) {
    const state = this.requireAgent(agentId);
    return {
      id: agentId,
      refresh: async () => ({ agent: state, project: null }),
      send: async (text: string, options?: Record<string, unknown>) => {
        this.sends.push({ agentId, text, ...(options ? { options } : {}) });
        state.updatedAt = new Date().toISOString();
      },
      archive: async () => {
        state.archivedAt = new Date().toISOString();
        state.status = "closed";
        this.archives.push(agentId);
        return { archivedAt: state.archivedAt };
      },
      timeline: {
        refetch: async () => ({ entries: [...state.timeline] }),
      },
    };
  }

  private requireAgent(agentId: string): FakeAgentState {
    const state = this.agents.get(agentId);
    if (!state) throw new Error(`unknown agent ${agentId}`);
    return state;
  }

  readonly agentsApi = {
    ref: (agentId: string) => this.ref(agentId),
    create: async (options: Record<string, unknown>) => {
      this.created.push(options);
      if (this.spawnError) throw this.spawnError;
      if (this.spawnGate) await this.spawnGate;
      const id = `agent-${++this.sequence}`;
      this.addAgent({ id, status: "running", metadata: (options.metadata as Record<string, unknown>) ?? {}, labels: (options.labels as Record<string, string>) ?? {} });
      return this.ref(id);
    },
    /**
     * Contract-faithful fake of PaseoApi.agents.list (0.20.3 wire schema
     * FetchAgentsRequestMessageSchema / AgentDirectoryFilterSchema / AgentDirectoryPageInfoSchema):
     * - filter.labels: exact match on every supplied label;
     * - filter.includeArchived (default false): archived agents are excluded unless true;
     * - includeBackground (top level or filter, default false): background agents excluded unless true;
     * - page: { limit (1..200), cursor? } opaque offset cursor over the stable insertion order.
     *   Omitting page returns the full matched set in one page (legacy single-page behavior).
     * The real daemon's default sort is status/attention based; this fake keeps insertion
     * order, which is sufficient (and deterministic) for pagination-mechanics assertions.
     */
    list: async (options?: {
      includeBackground?: boolean;
      filter?: { labels?: Record<string, string>; includeArchived?: boolean; includeBackground?: boolean };
      page?: { limit?: number; cursor?: string };
    }) => {
      this.listCalls.push((options ?? {}) as Record<string, unknown>);
      const labels = options?.filter?.labels ?? {};
      const includeArchived = options?.filter?.includeArchived === true;
      const includeBackground = options?.includeBackground === true || options?.filter?.includeBackground === true;
      const matched = [...this.agents.values()]
        .filter((agent) => Object.entries(labels).every(([key, value]) => agent.labels[key] === value))
        .filter((agent) => includeArchived || agent.archivedAt === null)
        .filter((agent) => includeBackground || agent.background !== true);
      const toEntry = (agent: FakeAgentState) => ({
        agent: {
          id: agent.id,
          updatedAt: agent.updatedAt,
          labels: agent.labels,
          metadata: agent.metadata,
        },
      });
      let entries: Array<{ agent: Record<string, unknown> }>;
      let pageInfo: { hasMore: boolean; nextCursor: string | null; prevCursor: string | null };
      if (!options?.page) {
        entries = matched.map(toEntry);
        pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
      } else {
        const limit = Math.max(1, Math.min(200, Math.trunc(options.page.limit ?? 100)));
        const rawCursor = options.page.cursor;
        let offset = 0;
        if (rawCursor !== undefined) {
          const match = /^fake-cursor:(\d+)$/.exec(rawCursor);
          if (!match) {
            // Unknown cursor: fail closed with an empty terminal page (documented fake behavior).
            entries = [];
            pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return this.listInterceptor ? this.listInterceptor((options ?? {}) as Record<string, unknown>, { entries, pageInfo }) : { entries, pageInfo };
          }
          offset = Number(match[1]);
        }
        const slice = matched.slice(offset, offset + limit);
        const hasMore = offset + slice.length < matched.length;
        entries = slice.map(toEntry);
        pageInfo = {
          hasMore,
          nextCursor: hasMore ? `fake-cursor:${offset + slice.length}` : null,
          prevCursor: offset > 0 ? `fake-cursor:${Math.max(0, offset - limit)}` : null,
        };
      }
      const computed = { entries, pageInfo };
      return this.listInterceptor ? this.listInterceptor((options ?? {}) as Record<string, unknown>, computed) : computed;
    },
  };

  readonly workspacesApi = {
    ref: (workspaceId: string) => ({
      id: workspaceId,
      directory: this.workspaceDirectories.get(workspaceId) ?? null,
      refresh: async () => {
        const directory = this.workspaceDirectories.get(workspaceId);
        return directory ? { id: workspaceId, workspaceDirectory: directory } : null;
      },
      agents: {
        create: async (options: Record<string, unknown>) => {
          this.workspaceCreated.push(options);
          if (this.spawnError) throw this.spawnError;
          const id = `agent-${++this.sequence}`;
          this.addAgent({ id, status: "running", metadata: (options.metadata as Record<string, unknown>) ?? {}, labels: (options.labels as Record<string, string>) ?? {} });
          return this.ref(id);
        },
      },
    }),
  };

  readonly providersApi = {
    listModels: async () => ({ models: this.models, error: this.catalogError }),
    refresh: async () => {
      this.refreshCalls += 1;
      this.onRefresh?.();
    },
  };

  asApi(): PaseoApi {
    return {
      agents: this.agentsApi,
      workspaces: this.workspacesApi,
      providers: this.providersApi,
      dispose: async () => undefined,
    } as unknown as PaseoApi;
  }
}

export class FakeDaemon {
  readonly switched: Array<{ agentId: string; modelId: string; thinkingOptionId: string }> = [];
  failSwitch = false;
  onSwitch?: (modelId: string) => Promise<void> | void;
  disposed = false;

  async switchAgentModelInPlace(agentId: string, modelId: string, thinkingOptionId: string): Promise<void> {
    if (this.failSwitch) throw new Error("switch failed");
    this.switched.push({ agentId, modelId, thinkingOptionId });
    await this.onSwitch?.(modelId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

export interface EngineHarness {
  engine: DshOrchestrator;
  store: StateStore;
  catalog: ModelCatalogCache;
  paseo: FakePaseo;
  daemon: FakeDaemon;
  dir: string;
  settings: OrchestratorSettingsValues;
  api: PaseoApi;
  cleanup: () => Promise<void>;
}

export type WithPaseoApi = <T>(
  run: (api: PaseoApi, signal: AbortSignal) => Promise<T>,
  options?: { timeoutMs?: number },
) => Promise<T>;

export interface FakeDaemon {
  /** Optional so the default harness keeps exercising the pure fallback-handle path. */
  withPaseoApi?: WithPaseoApi;
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function waitForJob(
  store: StateStore,
  predicate: (job: ManagedJob) => boolean,
  timeoutMs = 2_000,
): Promise<ManagedJob> {
  let found: ManagedJob | undefined;
  await waitFor(() => {
    found = store.listJobs().find(predicate);
    return found !== undefined;
  }, timeoutMs);
  return found!;
}

export async function createEngineHarness(
  options: {
    models?: RawProviderModel[];
    settings?: Partial<OrchestratorSettingsValues>;
    now?: () => number;
    onChanged?: () => void;
    spawnGate?: Promise<void>;
    notifyRetryDelaysMs?: readonly number[];
    userNotifications?: PluginNotifications;
    withPaseoApi?: WithPaseoApi;
    catalogTtlMs?: number;
    corruptState?: boolean;
    supplierStore?: SupplierStore;
    chainLockObserver?: (event: { rootJobId: string; phase: "enter" | "exit" }) => void;
  } = {},
): Promise<EngineHarness> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-engine-test-"));
  const store = new StateStore(join(dir, "state.json"));
  if (options.corruptState) {
    await writeFile(store.filePath, "{ not json", "utf8");
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      await store.load();
    } finally {
      console.warn = originalWarn;
    }
  } else {
    await store.load();
  }
  const paseo = new FakePaseo();
  paseo.addAgent({ id: "parent-1", status: "idle" });
  // The default catalog must advertise the default target model; qwen4-max's official levels are off/low/high/xhigh.
  const defaultModel = DEFAULT_TARGET_MODEL;
  const defaultThinkingOptions = [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }];
  paseo.models =
    options.models ??
    [
      { id: JSON.stringify(["tp1", defaultModel]), label: defaultModel, metadata: { group: "tp1" }, thinkingOptions: defaultThinkingOptions },
      { id: JSON.stringify(["tp2", defaultModel]), label: defaultModel, metadata: { group: "tp2" }, thinkingOptions: defaultThinkingOptions },
    ];
  paseo.spawnGate = options.spawnGate ?? null;
  const daemon = new FakeDaemon();
  if (options.withPaseoApi) daemon.withPaseoApi = options.withPaseoApi;
  const catalog = new ModelCatalogCache(options.catalogTtlMs ?? 0);
  const settings: OrchestratorSettingsValues = { ...DEFAULT_SETTINGS, ...options.settings };
  const engine = new DshOrchestrator({
    store,
    catalog,
    daemon: daemon as never,
    now: options.now ?? (() => Date.now()),
    randomId: (() => `job-${Math.random().toString(36).slice(2, 10)}`),
    ...(options.onChanged ? { onChanged: options.onChanged } : {}),
    notifyRetryDelaysMs: options.notifyRetryDelaysMs ?? [5, 5],
    ...(options.userNotifications ? { userNotifications: options.userNotifications } : {}),
    ...(options.supplierStore ? { supplierStore: options.supplierStore } : {}),
    ...(options.chainLockObserver ? { chainLockObserver: options.chainLockObserver } : {}),
    rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
  });

  return {
    engine,
    store,
    catalog,
    paseo,
    daemon,
    dir,
    settings,
    api: paseo.asApi(),
    cleanup: async () => {
      await engine.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function toolContext(paseo: FakePaseo, overrides: Record<string, unknown> = {}, signal?: AbortSignal) {
  return {
    agent: {
      id: "parent-1",
      workspaceId: null,
      parentAgentId: null,
      provider: "claude",
      cwd: process.cwd(),
      title: "Parent",
      background: false,
      metadata: {},
      ...overrides,
    },
    paseo: paseo.asApi(),
    signal: signal ?? new AbortController().signal,
  } as never;
}

export function assistantTimeline(promptMessageId: string, text = "done"): TimelineLikeEntry[] {
  return [
    { turnId: "turn-1", seqEnd: 1, item: { type: "user_message", messageId: promptMessageId } },
    { turnId: "turn-1", seqEnd: 2, item: { type: "assistant_message", text } },
  ];
}
