import { chmod, mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { JobSummary, SupplierStatus } from "../shared/contracts.ts";
import { atomicWriteFileWithRetry } from "./atomic-fs.ts";
import { redactAbsolutePaths, redactHomePath, sanitizeLogText } from "./log-sanitize.ts";
import { sanitizeDisplayText } from "./rpc-boundary.ts";
import {
  QUOTA_RESET_POLICY,
  QUOTA_RESET_POLICY_ID,
  computeNextMonthlyResetAt,
  type QuotaResetPolicy,
  type QuotaResetPolicyId,
} from "../shared/reset-policy.ts";
import type { FailureKind } from "./errors.ts";
import {
  emptyState,
  sanitizeBreakerEntry,
  sanitizeJob,
  type BreakerEntry,
  type JobPhase,
  type ManagedJob,
  type PersistedState,
} from "./state-codec.ts";

export * from "./state-codec.ts";
export {
  QUOTA_RESET_POLICY,
  QUOTA_RESET_POLICY_ID,
  computeNextMonthlyResetAt,
  type QuotaResetPolicy,
  type QuotaResetPolicyId,
};

export const DEFAULT_PROBE_LEASE_TTL_MS = 10 * 60_000;
export const ACTIVE_JOB_WATCHDOG_MS = 3 * 60_000;
export const MAX_RETAINED_TERMINAL_JOBS = 40;
export const RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;
export const RATE_LIMIT_BACKOFF_SCHEDULE_MS: readonly number[] = [
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
];
export const MIN_RETRY_AFTER_COOLDOWN_MS = 30_000;
export const MAX_RETRY_AFTER_COOLDOWN_MS = 30 * 60_000;

export function computeBurstCooldownMs(consecutiveBursts: number, retryAfterMs?: number | null): number {
  const index = Math.min(Math.max(1, Math.floor(consecutiveBursts)) - 1, RATE_LIMIT_BACKOFF_SCHEDULE_MS.length - 1);
  const scheduled = RATE_LIMIT_BACKOFF_SCHEDULE_MS[index] ?? RATE_LIMIT_COOLDOWN_MS;
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const clamped = Math.max(MIN_RETRY_AFTER_COOLDOWN_MS, Math.min(Math.round(retryAfterMs), MAX_RETRY_AFTER_COOLDOWN_MS));
    return consecutiveBursts <= 1 ? clamped : Math.max(clamped, scheduled);
  }
  return scheduled;
}

export function defaultStateFilePath(): string {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "dsh-orchestrator", "state.json");
}

/**
 * Bug fix: a historical null lease must not live forever. The fallback baseline is deterministic,
 * so a reload or a wall-clock change cannot silently extend a probe claim.
 */
export function isProbeLeaseActive(
  entry: (Pick<BreakerEntry, "probeInFlightJobId" | "probeLeaseExpiresAt"> & { trippedAt?: number | null; resetAt?: number | null }) | null | undefined,
  nowMs: number,
): boolean {
  if (!entry || entry.probeInFlightJobId === null) return false;
  if (typeof entry.probeLeaseExpiresAt === "number") return nowMs < entry.probeLeaseExpiresAt;
  const fallbackExpiry = Math.max(entry.trippedAt ?? 0, entry.resetAt ?? 0);
  return fallbackExpiry > 0 && nowMs < fallbackExpiry + DEFAULT_PROBE_LEASE_TTL_MS;
}

const activeAttemptOf = (job: ManagedJob) =>
  job.phase.kind === "spawning" ? job.phase.attempt : job.phase.kind === "running" ? job.phase.activeAttempt : null;
const runtimeOf = (job: ManagedJob) => (job.phase.kind === "spawning" ? null : job.phase.runtime);
const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/**
 * 240-DO-r116 F-02: single persisted/display error funnel. The shared private-text-redaction
 * mode=all (sk-/Bearer/URL userinfo/email/absolute paths) runs BEFORE the 500-char cap, so neither
 * breaker.lastError nor job.lastError/snapshot copy can retain credential fragments.
 */
const sanitizeStoredError = (text: unknown): string => sanitizeLogText(text, 499);
const isRetryableFsError = (error: unknown): boolean => ["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");
const sameEntry = (a: BreakerEntry | undefined, b: BreakerEntry | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function jobProbeModelIds(job: ManagedJob): string[] {
  const ids = new Set<string>();
  const attempt = activeAttemptOf(job);
  const runtime = runtimeOf(job);
  if (attempt?.modelId) ids.add(attempt.modelId);
  if (runtime?.modelId) ids.add(runtime.modelId);
  return [...ids];
}

export function isJobProtectedFromPrune(job: ManagedJob): boolean {
  return job.phase.kind !== "terminal" || (job.phase.notification !== null && job.phase.notificationFailedAt === null);
}

/** Protects non-terminal jobs and pending notifications; keeps at most 40 unpinned terminal jobs. */
export function pruneStateJobs(state: PersistedState): void {
  const entries = Object.values(state.jobs);
  if (entries.length <= MAX_RETAINED_TERMINAL_JOBS) return;
  const keep = new Set<string>();
  let retained = 0;
  for (const job of entries.sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (isJobProtectedFromPrune(job) || retained < MAX_RETAINED_TERMINAL_JOBS) {
      keep.add(job.jobId);
      if (!isJobProtectedFromPrune(job)) retained += 1;
    }
  }
  for (const jobId of Object.keys(state.jobs)) if (!keep.has(jobId)) delete state.jobs[jobId];
}

function resetEntry(entry: BreakerEntry): void {
  Object.assign(entry, {
    state: "closed", tripKind: null, trippedAt: null, resetAt: null, lastError: null,
    consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null,
  });
}

export interface StateStoreOptions {
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
  /** Test seam: lets a test hold the atomic write open and interleave concurrent mutations. */
  writeFile?: (path: string, data: string, encoding: "utf8") => Promise<void>;
  retryDelaysMs?: readonly number[];
}

const DEFAULT_FS_RETRY_DELAYS_MS: readonly number[] = [40, 100, 200];

/**
 * Single owner of the persisted snapshot. Writes are serialized and cloned inside the queue, so
 * concurrent mutations are never lost. `saveBreakerMutation` CAS-syncs only keys not re-tripped
 * while the file write was in flight.
 */
export class StateStore {
  readonly filePath: string;
  readonly #readFile: (path: string, encoding: "utf8") => Promise<string>;
  readonly #writeFile: (path: string, data: string, encoding: "utf8") => Promise<void>;
  /** Only a caller-supplied test double is forwarded as the atomic write's writeFileImpl. */
  readonly #writeFileImpl?: (path: string, data: string, encoding: BufferEncoding) => Promise<void>;
  readonly #retryDelaysMs: readonly number[];
  #state: PersistedState = emptyState();
  #writeQueue: Promise<void> = Promise.resolve();
  #tmpSeq = 0;
  #generation = 0;
  #disposed = false;
  #loadBlockedError: string | null = null;
  #runtimeWriteDegradedError: string | null = null;
  #consecutiveWriteFailures = 0;

  constructor(filePath = defaultStateFilePath(), options?: StateStoreOptions) {
    this.filePath = filePath;
    this.#readFile = options?.readFile ?? ((path, encoding) => readFile(path, encoding));
    const customWrite = options?.writeFile;
    this.#writeFile = customWrite ?? ((path, data, encoding) => writeFile(path, data, encoding));
    // atomic-fs always writes utf8; adapt the narrower test-double signature to its BufferEncoding seam.
    this.#writeFileImpl = customWrite ? (path, data, encoding) => customWrite(path, data, encoding as "utf8") : undefined;
    this.#retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_FS_RETRY_DELAYS_MS;
  }

  get current(): PersistedState { return this.#state; }
  get loadBlockedError(): string | null { return this.#loadBlockedError; }
  get runtimeWriteDegradedError(): string | null { return this.#runtimeWriteDegradedError; }
  get persistenceError(): string | null { return this.#loadBlockedError ?? this.#runtimeWriteDegradedError; }
  get isDegraded(): boolean { return this.#loadBlockedError !== null || this.#runtimeWriteDegradedError !== null; }

  async #quarantine(raw: string, error: unknown): Promise<void> {
    const backup = `${this.filePath}.corrupt-${Date.now()}-${++this.#tmpSeq}.bak`;
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await this.#writeFile(backup, raw, "utf8");
      // Default writer only: restrict the quarantined copy (it may contain sensitive state).
      // Caller-supplied test doubles keep their own semantics untouched.
      if (!this.#writeFileImpl) {
        await chmod(backup, 0o600).catch(() => undefined);
      }
      // M1（派单 137-A）：#loadBlockedError/#runtimeWriteDegradedError → persistenceError → 设置屏
      // hint 原样渲染（client/settings-screen.tsx），backup/fs 错误内 home 路径必须在源头归一 ~。
      // Path-level masking stays as the inner 140-A layer; the outer sanitizeDisplayText adds the
      // shared credential/email funnel over the finished diagnostic text (R116 F-02).
      this.#loadBlockedError = sanitizeDisplayText(`Refusing to overwrite corrupted state file: invalid state was quarantined to ${redactAbsolutePaths(backup)}; running in write-protected degraded mode`);
    } catch (backupError) {
      this.#loadBlockedError = sanitizeDisplayText(`Refusing to overwrite corrupted state file after backup failure: ${redactAbsolutePaths(describeError(backupError))}`);
    }
    console.warn(`[dsh-orchestrator] Failed to load state file, enabling write protection: ${sanitizeLogText(redactHomePath(error instanceof Error ? error.message : String(error)))}`);
  }

  /** Fail-closed load: root corruption is quarantined and blocks writes until an explicit reload. */
  async load(): Promise<PersistedState> {
    this.#generation += 1;
    let raw: string;
    for (let attempt = 0; ; attempt += 1) {
      try {
        raw = await this.#readFile(this.filePath, "utf8");
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") {
          this.#state = emptyState();
          this.#loadBlockedError = null;
          this.#runtimeWriteDegradedError = null;
          this.#consecutiveWriteFailures = 0;
          void this.#cleanupOrphanArtifacts().catch(() => undefined);
          return this.#state;
        }
        if (isRetryableFsError(error) && attempt < this.#retryDelaysMs.length) {
          await new Promise((resolve) => setTimeout(resolve, this.#retryDelaysMs[attempt]));
          continue;
        }
        this.#loadBlockedError = sanitizeDisplayText(`Refusing to overwrite state file after read failure: ${redactAbsolutePaths(describeError(error))}`);
        this.#state = emptyState();
        console.warn(`[dsh-orchestrator] Failed to read state file, enabling write protection: ${sanitizeLogText(redactHomePath(error instanceof Error ? error.message : String(error)))}`);
        void this.#cleanupOrphanArtifacts().catch(() => undefined);
        return this.#state;
      }
    }

    try {
      if (!raw.trim()) throw new Error("State file is empty");
      const root = raw.replace(/^\uFEFF/, "");
      const parsed: unknown = JSON.parse(root);
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      if (!record || record.version !== 1) throw new Error("State file root must be a version 1 JSON object");
      const breakerRaw = record.breakers && typeof record.breakers === "object" && !Array.isArray(record.breakers) ? (record.breakers as Record<string, unknown>) : null;
      const jobsRaw = record.jobs && typeof record.jobs === "object" && !Array.isArray(record.jobs) ? (record.jobs as Record<string, unknown>) : null;
      if (!breakerRaw || !jobsRaw) throw new Error("State file breakers/jobs must be JSON objects");

      const next = emptyState();
      // 派单 166（R65）：未知/未来版本的顶层字段原样保留，加载→保存不得丢失。
      for (const [key, value] of Object.entries(record)) {
        if (key === "version" || key === "quotaResetPolicy" || key === "breakers" || key === "jobs") continue;
        next[key] = structuredClone(value);
      }
      // A structurally valid root with a few bad entries is recoverable: drop only the bad entries
      // and keep the rest instead of quarantining the whole file into write-protected degradation.
      const droppedBreakers: string[] = [];
      const droppedJobs: string[] = [];
      // 240-DO-r116 F-02: legacy state files may already contain plaintext credentials in error /
      // notification fields. Sanitize them on load (and persist the cleaned copy below) so a
      // restart can never re-emit historical plaintext through snapshot or pending notifications.
      let sanitizedPersistedErrors = 0;
      const cleanNullableError = (value: string | null): string | null => {
        if (value === null) return null;
        const clean = sanitizeStoredError(value);
        if (clean !== value) sanitizedPersistedErrors += 1;
        return clean;
      };
      for (const [key, value] of Object.entries(breakerRaw)) {
        const entry = sanitizeBreakerEntry(value);
        if (entry) {
          entry.lastError = cleanNullableError(entry.lastError);
          next.breakers[key] = entry;
        } else droppedBreakers.push(key);
      }
      for (const [key, value] of Object.entries(jobsRaw)) {
        const job = sanitizeJob(value);
        if (job) {
          job.lastError = cleanNullableError(job.lastError);
          if (job.escalation) {
            const cleanReason = sanitizeStoredError(job.escalation.reason);
            if (cleanReason !== job.escalation.reason) {
              job.escalation.reason = cleanReason;
              sanitizedPersistedErrors += 1;
            }
          }
          if (job.phase.kind === "terminal") {
            if (job.phase.notification) {
              // 240-DO-r116-r2 R2-REG-01: a completed job's pending notification is the successful
              // business delivery summary (agent final output). Never rewrite it on load; only
              // failed/exhausted/abnormal notifications are error text and get sanitized below.
              if (job.phase.status !== "completed") {
                const cleanText = sanitizeDisplayText(job.phase.notification.text);
                if (cleanText !== job.phase.notification.text) {
                  job.phase.notification.text = cleanText;
                  sanitizedPersistedErrors += 1;
                }
              }
              job.phase.notification.lastError = cleanNullableError(job.phase.notification.lastError);
            }
            job.phase.notificationError = cleanNullableError(job.phase.notificationError);
          }
          next.jobs[key] = job;
        } else droppedJobs.push(key);
      }
      if (droppedBreakers.length > 0 || droppedJobs.length > 0) {
        console.warn(
          `[dsh-orchestrator] State file contained invalid entries; dropped ${droppedBreakers.length} breaker(s) [${droppedBreakers.join(", ")}] and ${droppedJobs.length} job(s) [${droppedJobs.join(", ")}], keeping the remaining valid data.`,
        );
      }

      const loadedPolicy = typeof record.quotaResetPolicy === "string" ? record.quotaResetPolicy : null;
      let migratedQuotaBreakers = 0;
      if (loadedPolicy !== QUOTA_RESET_POLICY.id) {
        for (const entry of Object.values(next.breakers)) {
          if (entry.state !== "open" || entry.tripKind !== "quota" || entry.trippedAt === null) continue;
          const nextResetAt = QUOTA_RESET_POLICY.nextResetAt(entry.trippedAt);
          if (entry.resetAt !== nextResetAt) {
            entry.resetAt = nextResetAt;
            migratedQuotaBreakers += 1;
          }
        }
      }
      next.quotaResetPolicy = QUOTA_RESET_POLICY.id;

      // Historical null leases normalize from a deterministic baseline, never `Date.now()`.
      let normalizedProbeLeases = 0;
      for (const entry of Object.values(next.breakers)) {
        const probeJob = entry.probeInFlightJobId ? next.jobs[entry.probeInFlightJobId] : undefined;
        if (!probeJob || probeJob.phase.kind === "terminal" || !jobProbeModelIds(probeJob).includes(entry.modelId)) {
          if (entry.probeInFlightJobId !== null || entry.probeLeaseExpiresAt !== null) normalizedProbeLeases += 1;
          entry.probeInFlightJobId = null;
          entry.probeLeaseExpiresAt = null;
        } else if (entry.probeLeaseExpiresAt === null) {
          entry.probeLeaseExpiresAt = Math.max(probeJob.updatedAt, entry.trippedAt ?? 0, entry.resetAt ?? 0) + DEFAULT_PROBE_LEASE_TTL_MS;
          normalizedProbeLeases += 1;
        }
      }
      this.#state = next;
      this.#loadBlockedError = null;
      this.#runtimeWriteDegradedError = null;
      this.#consecutiveWriteFailures = 0;
      // Persist every load-time sanitization (dropped entries, normalized leases, quota migration)
      // exactly once, so later restarts neither re-warn nor keep re-normalizing the same file.
      if (droppedBreakers.length > 0 || droppedJobs.length > 0 || normalizedProbeLeases > 0 || migratedQuotaBreakers > 0 || sanitizedPersistedErrors > 0) {
        await this.save().catch((saveError) => {
          console.warn(`[dsh-orchestrator] Failed to persist sanitized state after load: ${sanitizeLogText(redactHomePath(saveError instanceof Error ? saveError.message : String(saveError)))}`);
        });
      }
    } catch (error) {
      await this.#quarantine(raw, error);
      this.#state = emptyState();
    }
    void this.#cleanupOrphanArtifacts().catch(() => undefined);
    return this.#state;
  }

  /**
   * Explicit recovery reset (the `resetState` RPC path): archive the current on-disk file, if any,
   * to a `.corrupt-reset-*.bak` backup, clear every degradation flag, and write back a clean empty
   * state. Unlike `load()`, this never leaves the store write-protected — it is the way out of it.
   *
   * The generation bump happens FIRST so any in-flight old-generation write aborts at its rename
   * gate; read → backup → clear → atomic write then run as ONE serialized queue task, so concurrent
   * resets/saves can never interleave and lose a backup or resurrect stale state.
   */
  async resetAfterCorruption(): Promise<PersistedState> {
    if (this.#disposed) throw new Error("StateStore has been disposed.");
    this.#generation += 1;
    return this.#enqueue(async () => {
      if (this.#disposed) throw new Error("StateStore has been disposed.");
      let raw: string | null = null;
      try {
        raw = await this.#readFile(this.filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
      }
      if (raw !== null) {
        const backup = `${this.filePath}.corrupt-reset-${Date.now()}-${++this.#tmpSeq}.bak`;
        await mkdir(dirname(this.filePath), { recursive: true });
        await this.#writeFile(backup, raw, "utf8");
        if (!this.#writeFileImpl) {
          await chmod(backup, 0o600).catch(() => undefined);
        }
      }
      this.#loadBlockedError = null;
      this.#runtimeWriteDegradedError = null;
      this.#consecutiveWriteFailures = 0;
      this.#state = emptyState();
      // Capture the generation HERE, inside the serialized task: a concurrent reset may have
      // bumped it again while this task waited in the queue, and that newer generation is the
      // authoritative one for this write.
      const generation = this.#generation;
      try {
        // Direct snapshot write: calling save() here would deadlock on the queue we already hold.
        await this.#writeSnapshot(structuredClone(this.#state), generation);
        this.#consecutiveWriteFailures = 0;
        this.#runtimeWriteDegradedError = null;
      } catch (error) {
        this.#noteWriteFailure(error);
        throw error;
      }
      // Rotate immediately after a successful reset snapshot: repeated resets (7x24h recovery
      // loops) must not accumulate unbounded .corrupt-*.bak archives between load() calls. The
      // cleanup keeps the 10 newest backups (including the one just written) and never throws.
      await this.#cleanupOrphanArtifacts().catch(() => undefined);
      return this.#state;
    });
  }

  /**
   * Best-effort load-time hygiene (never blocks or fails the load): remove orphaned `state.json.*.tmp`
   * files whose mtime is older than 24 hours, and keep only the 10 newest `.corrupt-*.bak` /
   * `.corrupt-reset-*.bak` backups by mtime. Fresh tmp files belonging to in-flight writes survive.
   */
  async #cleanupOrphanArtifacts(): Promise<void> {
    const dir = dirname(this.filePath);
    const base = basename(this.filePath);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    const now = Date.now();
    const backups: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of names) {
      const full = join(dir, name);
      if (name.startsWith(`${base}.`) && name.endsWith(".tmp")) {
        try {
          const info = await stat(full);
          if (now - info.mtimeMs > 24 * 60 * 60_000) await unlink(full).catch(() => undefined);
        } catch {
          // Vanished or unreadable entries are nothing to clean.
        }
        continue;
      }
      if (name.startsWith(`${base}.corrupt-`) && name.endsWith(".bak")) {
        try {
          const info = await stat(full);
          backups.push({ name, mtimeMs: info.mtimeMs });
        } catch {
          // Ignore unreadable backups.
        }
      }
    }
    backups.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const stale of backups.slice(10)) {
      await unlink(join(dir, stale.name)).catch(() => undefined);
    }
  }

  #assertWritable(generation: number, allowRetry = false): void {
    if (this.#disposed) throw new Error("StateStore write aborted: store has been disposed.");
    if (this.#generation !== generation) throw new Error("StateStore write aborted: state generation changed.");
    if (this.#loadBlockedError) throw new Error(this.#loadBlockedError);
    if (this.#runtimeWriteDegradedError && !allowRetry) throw new Error(this.#runtimeWriteDegradedError);
  }

  #noteWriteFailure(error: unknown): void {
    const message = describeError(error);
    if (/write aborted:/.test(message)) return;
    this.#consecutiveWriteFailures += 1;
    if (this.#consecutiveWriteFailures >= 3) {
    this.#runtimeWriteDegradedError = sanitizeDisplayText(`State persistence degraded after ${this.#consecutiveWriteFailures} consecutive write failures: ${redactAbsolutePaths(message)}`);
    }
  }

  async #writeSnapshot(snapshot: PersistedState, generation: number, allowRetry = false): Promise<void> {
    pruneStateJobs(snapshot);
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${++this.#tmpSeq}.tmp`;
    await atomicWriteFileWithRetry(this.filePath, JSON.stringify(snapshot, null, 2), {
      fsync: true,
      retryDelaysMs: this.#retryDelaysMs,
      tmpPath: tmp,
      beforeRename: () => this.#assertWritable(generation, allowRetry),
      // A custom test double writes the tmp path itself; the atomic helper still owns the rename.
      ...(this.#writeFileImpl ? { writeFileImpl: this.#writeFileImpl } : {}),
    });
    this.#assertWritable(generation, allowRetry);
  }

  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(run, run);
    this.#writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  #preflight(allowRetry?: boolean): void {
    if (this.#loadBlockedError) throw new Error(this.#loadBlockedError);
    if (this.#disposed) throw new Error("StateStore has been disposed.");
    if (this.#runtimeWriteDegradedError && !allowRetry) throw new Error(this.#runtimeWriteDegradedError);
  }

  async save(_nowMs = Date.now(), opts?: { allowRuntimeDegradedRetry?: boolean }): Promise<void> {
    this.#preflight(opts?.allowRuntimeDegradedRetry);
    const generation = this.#generation;
    return this.#enqueue(async () => {
      this.#assertWritable(generation, opts?.allowRuntimeDegradedRetry);
      try {
        await this.#writeSnapshot(structuredClone(this.#state), generation, opts?.allowRuntimeDegradedRetry);
        pruneStateJobs(this.#state);
        this.#consecutiveWriteFailures = 0;
        this.#runtimeWriteDegradedError = null;
      } catch (error) {
        this.#noteWriteFailure(error);
        throw error;
      }
    });
  }

  /** Persists a breaker-only draft, then CAS-syncs keys not mutated during the write. */
  async saveBreakerMutation(mutator: (draft: Record<string, BreakerEntry>) => void, opts?: { allowRuntimeDegradedRetry?: boolean }): Promise<void> {
    this.#preflight(opts?.allowRuntimeDegradedRetry);
    const generation = this.#generation;
    return this.#enqueue(async () => {
      this.#assertWritable(generation, opts?.allowRuntimeDegradedRetry);
      try {
        const original = structuredClone(this.#state);
        const draft = structuredClone(original.breakers);
        mutator(draft);
        await this.#writeSnapshot({ ...original, version: 1, quotaResetPolicy: QUOTA_RESET_POLICY.id, breakers: draft, jobs: original.jobs }, generation, opts?.allowRuntimeDegradedRetry);
        for (const key of new Set([...Object.keys(original.breakers), ...Object.keys(draft)])) {
          if (!sameEntry(this.#state.breakers[key], original.breakers[key])) continue;
          if (draft[key]) this.#state.breakers[key] = draft[key]!;
          else delete this.#state.breakers[key];
        }
        pruneStateJobs(this.#state);
        this.#consecutiveWriteFailures = 0;
        this.#runtimeWriteDegradedError = null;
      } catch (error) {
        this.#noteWriteFailure(error);
        throw error;
      }
    });
  }

  async flush(): Promise<void> { await this.#writeQueue; }
  dispose(): void { this.#disposed = true; this.#generation += 1; }

  effectiveState(modelId: string, nowMs = Date.now()): "closed" | "open" | "half-open" {
    const entry = this.#state.breakers[modelId];
    if (!entry || entry.state === "closed") return "closed";
    return entry.resetAt === null || nowMs >= entry.resetAt ? "half-open" : "open";
  }

  #ensureEntry(candidate: Pick<BreakerEntry, "modelId" | "supplier" | "modelName">): BreakerEntry {
    const existing = this.#state.breakers[candidate.modelId];
    if (existing) {
      existing.supplier = candidate.supplier;
      existing.modelName = candidate.modelName;
      return existing;
    }
    const created: BreakerEntry = {
      ...candidate, state: "closed", tripKind: null, trippedAt: null, resetAt: null, lastError: null,
      tripCount: 0, consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null, lastSuccessAt: null,
    };
    this.#state.breakers[candidate.modelId] = created;
    return created;
  }

  /**
   * Live candidates that `selectCandidate` could currently pick: closed first, then half-open
   * entries whose probe lease is absent or expired. Ordering mirrors the selection priority.
   */
  listAvailableCandidates<T extends { modelId: string }>(candidates: readonly T[], nowMs = Date.now()): T[] {
    const available: T[] = [];
    for (const candidate of candidates) {
      if (this.effectiveState(candidate.modelId, nowMs) === "closed") available.push(candidate);
    }
    for (const candidate of candidates) {
      if (this.effectiveState(candidate.modelId, nowMs) !== "half-open") continue;
      if (!isProbeLeaseActive(this.#state.breakers[candidate.modelId], nowMs)) available.push(candidate);
    }
    return available;
  }

  selectCandidate<T extends { modelId: string }>(
    candidates: readonly T[],
    excluded: ReadonlySet<string>,
    nowMs = Date.now(),
    options?: { allowHalfOpen?: boolean },
  ): { candidate: T; isProbe: boolean } | null {
    for (const candidate of candidates) {
      if (!excluded.has(candidate.modelId) && this.effectiveState(candidate.modelId, nowMs) === "closed") return { candidate, isProbe: false };
    }
    if (options?.allowHalfOpen === false) return null;
    for (const candidate of candidates) {
      if (excluded.has(candidate.modelId) || this.effectiveState(candidate.modelId, nowMs) !== "half-open") continue;
      if (!isProbeLeaseActive(this.#state.breakers[candidate.modelId], nowMs)) return { candidate, isProbe: true };
    }
    return null;
  }

  claimProbe(candidate: Pick<BreakerEntry, "modelId" | "supplier" | "modelName">, jobId: string, nowMs = Date.now(), ttlMs = DEFAULT_PROBE_LEASE_TTL_MS): boolean {
    if (this.effectiveState(candidate.modelId, nowMs) !== "half-open") return false;
    const entry = this.#ensureEntry(candidate);
    if (isProbeLeaseActive(entry, nowMs) && entry.probeInFlightJobId !== jobId) return false;
    entry.probeInFlightJobId = jobId;
    entry.probeLeaseExpiresAt = nowMs + (Number.isFinite(ttlMs) ? Math.max(0, Math.floor(ttlMs)) : DEFAULT_PROBE_LEASE_TTL_MS);
    return true;
  }

  releaseProbe(modelId: string, jobId: string): boolean {
    const entry = this.#state.breakers[modelId];
    if (!entry || entry.probeInFlightJobId !== jobId) return false;
    entry.probeInFlightJobId = null;
    entry.probeLeaseExpiresAt = null;
    return true;
  }

  /** Extends a live probe lease only while it still belongs to the same job. */
  renewProbe(modelId: string, jobId: string, nowMs = Date.now(), ttlMs = DEFAULT_PROBE_LEASE_TTL_MS): boolean {
    const entry = this.#state.breakers[modelId];
    if (!entry || entry.probeInFlightJobId !== jobId) return false;
    entry.probeLeaseExpiresAt = nowMs + (Number.isFinite(ttlMs) ? Math.max(0, Math.floor(ttlMs)) : DEFAULT_PROBE_LEASE_TTL_MS);
    return true;
  }

  reclaimExpiredProbes(nowMs = Date.now()): number {
    let reclaimed = 0;
    for (const entry of Object.values(this.#state.breakers)) {
      if (isProbeLeaseActive(entry, nowMs)) continue;
      // Nothing active: also clears a historical null lease whose deterministic baseline expired.
      if (entry.probeInFlightJobId !== null) {
        entry.probeInFlightJobId = null;
        entry.probeLeaseExpiresAt = null;
        reclaimed += 1;
      }
    }
    return reclaimed;
  }

  /**
   * Releases every probe claimed by `job.jobId`, not just the models named by the current phase.
   * A canceling job has no runtime/attempt, so an id-scoped sweep is the only complete fallback.
   */
  releaseAllProbesForJob(job: ManagedJob): boolean {
    let released = false;
    for (const entry of Object.values(this.#state.breakers)) {
      if (entry.probeInFlightJobId !== job.jobId) continue;
      entry.probeInFlightJobId = null;
      entry.probeLeaseExpiresAt = null;
      released = true;
    }
    return released;
  }

  probeModelIdsForJob(jobId: string): string[] {
    const ids = new Set<string>();
    for (const entry of Object.values(this.#state.breakers)) {
      if (entry.probeInFlightJobId === jobId) ids.add(entry.modelId);
    }
    return [...ids];
  }

  recordSuccess(candidate: Pick<BreakerEntry, "modelId" | "supplier" | "modelName">, nowMs = Date.now(), ctx?: { jobId?: string; expectedTripCount?: number }): void {
    const entry = this.#ensureEntry(candidate);
    if (entry.state === "open" && ctx) {
      const activeProbe = Boolean(ctx.jobId && entry.probeInFlightJobId === ctx.jobId);
      const advanced = ctx.expectedTripCount !== undefined && entry.tripCount > ctx.expectedTripCount;
      // A stale success must not close a newer trip that nobody probed.
      if (!activeProbe && advanced) {
        entry.lastSuccessAt = nowMs;
        return;
      }
    }
    resetEntry(entry);
    entry.lastSuccessAt = nowMs;
  }

  recordFailure(
    candidate: Pick<BreakerEntry, "modelId" | "supplier" | "modelName">,
    kind: Exclude<FailureKind, "none">,
    errorMessage: string,
    nowMs = Date.now(),
    opts?: { retryAfterMs?: number | null },
  ): number {
    const entry = this.#ensureEntry(candidate);
    // 240-DO-r116 F-02: breaker.lastError 落盘与设置屏 hint 共用同一展示副本——先经共享
    // 凭据脱敏漏斗（sk-/Bearer/URL userinfo/邮箱/全路径）再限长 500；绝不裸截断或只遮路径。
    // 分类用的是调用方局部原始文本，账本只保存净化后的展示副本。
    const lastError = sanitizeStoredError(errorMessage);

    if (kind === "quota_exhausted") {
      const monthly = QUOTA_RESET_POLICY.nextResetAt(nowMs);
      const resetAt = entry.state === "open" && entry.tripKind === "quota" && entry.resetAt !== null ? Math.max(entry.resetAt, monthly) : monthly;
      Object.assign(entry, {
        state: "open", tripKind: "quota", trippedAt: nowMs, resetAt, lastError,
        tripCount: entry.tripCount + 1, consecutiveBurstTrips: 0, probeInFlightJobId: null, probeLeaseExpiresAt: null,
      });
      return resetAt;
    }

    if (kind === "rate_limit_burst") {
      // A hard quota lock always dominates a short burst while it is still active.
      if (entry.state === "open" && entry.tripKind === "quota" && entry.resetAt !== null && entry.resetAt > nowMs) {
        entry.probeInFlightJobId = null;
        entry.probeLeaseExpiresAt = null;
        return entry.resetAt;
      }
      const bursts = entry.consecutiveBurstTrips + 1;
      const cooldown = computeBurstCooldownMs(bursts, opts?.retryAfterMs);
      const resetAt = entry.state === "open" && entry.resetAt !== null ? Math.max(entry.resetAt, nowMs + cooldown) : nowMs + cooldown;
      Object.assign(entry, {
        state: "open", tripKind: "rate_limit", trippedAt: nowMs, resetAt, lastError,
        tripCount: entry.tripCount + 1, consecutiveBurstTrips: bursts, probeInFlightJobId: null, probeLeaseExpiresAt: null,
      });
      return resetAt;
    }

    // supplier_unavailable: short cooldown only; clears probe lease, no monthly quota escalation.
    if (entry.state === "open" && entry.tripKind === "quota" && entry.resetAt !== null && entry.resetAt > nowMs) return entry.resetAt;
    const resetAt = Math.max(entry.state === "open" && entry.resetAt !== null ? entry.resetAt : 0, nowMs + RATE_LIMIT_COOLDOWN_MS);
    Object.assign(entry, {
      state: "open",
      tripKind: "supplier_unavailable",
      trippedAt: nowMs,
      resetAt,
      lastError,
      tripCount: entry.tripCount + 1,
      probeInFlightJobId: null,
      probeLeaseExpiresAt: null,
    });
    return resetAt;
  }

  snapshotBreakersForModels(modelIds: readonly string[]): Record<string, BreakerEntry> {
    const snapshot: Record<string, BreakerEntry> = {};
    for (const modelId of modelIds) {
      const entry = this.#state.breakers[modelId];
      if (entry) snapshot[modelId] = { ...entry };
    }
    return snapshot;
  }

  /** Single-model scoped CAS rollback for post-rename failures. */
  restoreBreakersCas(modelId: string, expected: BreakerEntry | undefined, replacement: BreakerEntry | null): boolean {
    if (!sameEntry(this.#state.breakers[modelId], expected)) return false;
    if (replacement) this.#state.breakers[modelId] = { ...replacement };
    else delete this.#state.breakers[modelId];
    return true;
  }

  /** Removes breaker entries whose `modelId` is no longer present in active managed suppliers. */
  async pruneStaleBreakers(validModelIds: ReadonlySet<string>): Promise<number> {
    const staleKeys = Object.keys(this.#state.breakers).filter((modelId) => !validModelIds.has(modelId));
    if (staleKeys.length === 0) return 0;
    let removed = 0;
    await this.saveBreakerMutation((draft) => {
      for (const modelId of Object.keys(draft)) {
        if (!validModelIds.has(modelId)) {
          delete draft[modelId];
          removed += 1;
        }
      }
    });
    return removed;
  }

  buildSupplierStatuses(candidates: readonly { modelId: string; supplier: string; modelName: string }[], nowMs = Date.now(), targetModel?: string): SupplierStatus[] {
    const statuses: SupplierStatus[] = [];
    const seen = new Set<string>();
    const push = (entry: BreakerEntry | undefined, candidate: { modelId: string; supplier: string; modelName: string }): void => {
      const probeActive = isProbeLeaseActive(entry, nowMs);
      statuses.push({
        modelId: candidate.modelId, supplier: candidate.supplier, modelName: candidate.modelName,
        state: this.effectiveState(candidate.modelId, nowMs), tripKind: entry?.state === "open" ? entry.tripKind : null,
        trippedAt: entry?.trippedAt ?? null, resetAt: entry?.resetAt ?? null,
        // 240-DO-r116 F-02: display/snapshot funnel — redact credentials + full paths again
        // (idempotent defense in depth for legacy or externally injected values).
        lastError: entry?.lastError ? sanitizeStoredError(entry.lastError) : null,
        tripCount: entry?.tripCount ?? 0, probeInFlightJobId: probeActive ? entry!.probeInFlightJobId : null,
        probeLeaseExpiresAt: probeActive ? entry!.probeLeaseExpiresAt : null, lastSuccessAt: entry?.lastSuccessAt ?? null,
      });
    };
    for (const candidate of candidates) {
      seen.add(candidate.modelId);
      push(this.#state.breakers[candidate.modelId], candidate);
    }
    const target = targetModel?.trim() ?? "";
    for (const entry of Object.values(this.#state.breakers)) {
      if (seen.has(entry.modelId) || entry.state !== "open") continue;
      if (target && entry.modelName !== target) continue;
      push(entry, entry);
    }
    return statuses;
  }

  /** Earliest future recheck/watchdog/probe-expiry; null while degraded so the scheduler idles. */
  nextWakeAt(nowMs = Date.now()): number | null {
    if (this.isDegraded) return null;
    let earliest: number | null = null;
    const consider = (value: number | null | undefined): void => {
      if (typeof value === "number" && Number.isFinite(value) && value > nowMs && (earliest === null || value < earliest)) earliest = value;
    };
    for (const job of Object.values(this.#state.jobs)) {
      if (job.phase.kind === "spawning") {
        consider(job.phase.recheckAt ?? job.updatedAt + 60_000);
      } else if (job.phase.kind === "canceling") {
        consider(job.phase.recheckAt);
      } else if (job.phase.kind === "running") {
        consider(typeof job.phase.recheckAt === "number" ? job.phase.recheckAt : job.updatedAt + ACTIVE_JOB_WATCHDOG_MS);
      }
    }
    for (const entry of Object.values(this.#state.breakers)) if (entry.probeInFlightJobId !== null) consider(entry.probeLeaseExpiresAt);
    return earliest;
  }

  upsertJob(job: ManagedJob): void { this.#state.jobs[job.jobId] = job; }
  getJob(jobId: string): ManagedJob | undefined { return this.#state.jobs[jobId]; }
  removeJob(jobId: string): boolean {
    if (!Object.hasOwn(this.#state.jobs, jobId)) return false;
    delete this.#state.jobs[jobId];
    return true;
  }
  listJobs(): ManagedJob[] { return Object.values(this.#state.jobs); }

  listRecentJobs(limit = 10): JobSummary[] {
    return Object.values(this.#state.jobs)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((job) => {
        const runtime = runtimeOf(job);
        const attempt = activeAttemptOf(job);
        const phase: JobPhase = job.phase;
        return {
          jobId: job.jobId, title: job.title, parentAgentId: job.parentAgentId,
          childAgentId: runtime?.childAgentId ?? (phase.kind === "canceling" ? phase.childAgentId ?? "" : ""),
          supplier: runtime?.supplier ?? attempt?.supplier ?? "", modelId: runtime?.modelId ?? attempt?.modelId ?? "",
          status: phase.kind === "terminal" ? phase.status : "running", attempts: job.attempts,
          ...(job.followupCount > 0 ? { followupCount: job.followupCount } : {}),
          ...(job.targetModel ? { targetModel: job.targetModel } : {}),
          ...(job.escalation ? {
            escalation: {
              fromJobId: job.escalation.fromJobId,
              fromModel: job.escalation.fromModel,
              // 原因文本走共享显示级凭据脱敏与 500 字上限（创建时已做一次，展示出口再做幂等防线）。
              reason: sanitizeStoredError(job.escalation.reason),
              at: job.escalation.at,
            },
          } : {}),
          ...(job.replacedBy ? { replacedBy: job.replacedBy } : {}),
          ...(job.rounds ? {
            rounds: job.rounds.map((round) => ({
              round: round.round,
              thinkingOptionId: round.thinkingOptionId,
              outcome: round.outcome,
              ...(round.thinkingUnknown === true ? { thinkingUnknown: true } : {}),
            })),
          } : {}),
          ...(job.requestedThinkingOptionId ? { requestedThinkingOptionId: job.requestedThinkingOptionId } : {}),
          triedSuppliers: [...job.triedSuppliers],
          createdAt: job.createdAt, updatedAt: job.updatedAt,
          lastError: job.lastError ? sanitizeStoredError(job.lastError) : null,
          ...(phase.kind === "terminal" && phase.notificationFailedAt !== null ? { notificationFailedAt: phase.notificationFailedAt } : {}),
          ...(phase.kind === "terminal" && phase.notificationError !== null ? { notificationError: sanitizeStoredError(phase.notificationError) } : {}),
        };
      });
  }
}
