import type { PluginSettings } from "@getpaseo/plugin/server";
import { sanitizeDisplayText } from "./rpc-boundary.ts";
import {
  DEFAULT_SETTINGS,
  orchestratorSettingsSchema,
  type OrchestratorSettingsValues,
} from "../shared/settings.ts";

export type SettingsStatus = "uninitialized" | "ready" | "invalid" | "read_error";

export interface SettingsGateState {
  status: SettingsStatus;
  values: OrchestratorSettingsValues;
  error: string | null;
}

type SettingsHandle = PluginSettings<typeof orchestratorSettingsSchema>;

/**
 * Single authoritative configuration gate: fail-closed until validated settings arrive, and a read
 * failure becomes `read_error` instead of silently preserving an outdated `ready` snapshot.
 * `#seq` discards async reads that raced with a newer subscription update.
 */
export class SettingsGate {
  readonly #handle: SettingsHandle;
  readonly #isDisposed: () => boolean;

  #status: SettingsStatus = "uninitialized";
  #error: string | null = null;
  #values: OrchestratorSettingsValues = DEFAULT_SETTINGS;
  #seq = 0;
  /** Monotonic refresh request id: a stale concurrent read resolving late must not overwrite a newer one. */
  #refreshSeq = 0;

  constructor(params: {
    handle: SettingsHandle;
    isDisposed: () => boolean;
  }) {
    this.#handle = params.handle;
    this.#isDisposed = params.isDisposed;
  }

  get status(): SettingsStatus {
    return this.#status;
  }

  get values(): OrchestratorSettingsValues {
    return this.#values;
  }

  get error(): string | null {
    return this.#error;
  }

  isReady(): boolean {
    return this.#status === "ready";
  }

  #applyReady(next: OrchestratorSettingsValues): void {
    this.#status = "ready";
    this.#error = null;
    this.#values = next;
  }

  #applyInvalid(error: string | null): void {
    this.#status = "invalid";
    // 240-DO-r116-r2 O-01: host invalid-state errors and subscription updates are display text too.
    this.#error = sanitizeDisplayText(error ?? "settings validation failed");
  }

  /**
   * Reads the latest host configuration. A disposed gate, a superseded subscription update, or a
   * newer concurrent refresh returns the current state without applying stale values; a thrown
   * read is an explicit `read_error`.
   */
  async refresh(): Promise<SettingsGateState> {
    const seqBefore = this.#seq;
    const refreshId = ++this.#refreshSeq;
    const superseded = (): boolean => this.#isDisposed() || this.#seq !== seqBefore || this.#refreshSeq !== refreshId;
    try {
      const state = await this.#handle.read();
      if (superseded()) return this.#state();

      if (state.status === "ready") this.#applyReady(state.values);
      else if (state.status === "invalid") this.#applyInvalid(state.error);
    } catch (error) {
      if (superseded()) return this.#state();
      this.#status = "read_error";
      // 140-A（DSH-F1）：read_error 文本经工具 gate 提示与设置面展示，主目录先归一。
      this.#error = `读取设置失败：${sanitizeDisplayText(error instanceof Error ? error.message : String(error))}`;
    }
    return this.#state();
  }

  subscribe(
    onUpdate: (info: { becameReady: boolean; status: SettingsStatus }) => void,
  ): () => void {
    return this.#handle.subscribe((state) => {
      if (this.#isDisposed()) return;

      const wasReady = this.#status === "ready";
      this.#seq += 1;

      if (state.status === "ready") {
        this.#applyReady(state.values);
        onUpdate({ becameReady: !wasReady, status: "ready" });
      } else if (state.status === "invalid") {
        this.#applyInvalid(state.error);
        onUpdate({ becameReady: false, status: "invalid" });
      }
    });
  }

  #state(): SettingsGateState {
    return { status: this.#status, values: this.#values, error: this.#error };
  }
}
