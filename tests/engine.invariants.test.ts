import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DshOrchestrator } from "../server/engine.ts";
import { ModelCatalogCache } from "../server/models.ts";
import { StateStore } from "../server/state-store.ts";
import { DEFAULT_SETTINGS, DEFAULT_TARGET_MODEL } from "../shared/settings.ts";
import { FakeDaemon, FakePaseo, assistantTimeline, toolContext } from "./helpers.ts";
import { TEST_HOOK_CALLER } from "./helpers.ts";

const TARGET_MODEL = DEFAULT_TARGET_MODEL;
const MAX_INFLIGHT = 6;

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function modelEntry(supplier: string) {
  return {
    id: JSON.stringify([supplier, TARGET_MODEL]),
    label: TARGET_MODEL,
    metadata: { group: supplier },
  };
}

function hookAgent(id: string, jobId: string) {
  return {
    id,
    workspaceId: null,
    parentAgentId: "parent-1",
    provider: `dsh-managed/${TARGET_MODEL}`,
    cwd: process.cwd(),
    title: "worker",
    background: false,
    metadata: { "dsh-orchestrator.jobId": jobId } as never,
  };
}

interface GateHandle {
  promise: Promise<void>;
  resolve: () => void;
}

function createGate(): GateHandle {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

test("engine invariants across 240 seeded interleaved dispatch/followup/failover schedules: E3 MAX_INFLIGHT & E1 followup prompt preservation", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-engine-invariants-"));
  const SEEDS = 240;
  const STEPS_PER_SEED = 25;

  try {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const rng = createMulberry32(seed);
      const trace: string[] = [];
      let currentNow = 1_800_000_000_000 + seed * 10_000;
      let idSeq = 0;
      const store = new StateStore(join(root, `state-${seed}.json`), { retryDelaysMs: [] });
      await store.load();
      const paseo = new FakePaseo();
      paseo.addAgent({ id: "parent-1", status: "idle" });
      paseo.models = [modelEntry("tp1"), modelEntry("tp2"), modelEntry("tp3"), modelEntry("tp4")];
      const daemon = new FakeDaemon();
      const catalog = new ModelCatalogCache(60_000);
      const engine = new DshOrchestrator({
        store,
        catalog,
        daemon: daemon as never,
        now: () => currentNow,
        randomId: () => `seed-${seed}-job-${++idSeq}`,
        notifyRetryDelaysMs: [],
        rpcTimeoutMs: { create: 5_000, send: 5_000, timeline: 5_000, probe: 1_000 },
      });

      const pendingOps: Promise<unknown>[] = [];
      const dispatchedNotesByJob = new Map<string, string[]>();
      const basePromptForJob = new Map<string, string>();
      let turnSeq = 0;
      let spawnGateControl: GateHandle | null = null;
      let switchGateControl: GateHandle | null = null;

      // Capture prompt invariants at the exact moment a replacement child is spawned or resumed,
      // comparing against the job's follow-up history at that exact step.
      const origCreate = paseo.agentsApi.create.bind(paseo.agentsApi);
      paseo.agentsApi.create = async (opts: Record<string, unknown>) => {
        const meta = opts.metadata as Record<string, unknown> | undefined;
        const jid = typeof meta?.["dsh-orchestrator.jobId"] === "string" ? meta["dsh-orchestrator.jobId"] : "";
        const job = jid ? store.getJob(jid) : undefined;
        if (job && job.followupHistory.length > 0) {
          const promptText = String(opts.prompt ?? "");
          assert.ok(
            promptText.includes(job.originalPrompt),
            `[seed=${seed}] Invariant E1 violated on create for ${jid}: missing originalPrompt\n${trace.join("\n")}`,
          );
          for (const entry of job.followupHistory) {
            assert.ok(
              promptText.includes(entry.prompt),
              `[seed=${seed}] Invariant E1 violated on create for ${jid}: missing followup "${entry.prompt}"\n${trace.join("\n")}`,
            );
          }
        }
        return origCreate(opts);
      };

      const origRef = paseo.agentsApi.ref.bind(paseo.agentsApi);
      paseo.agentsApi.ref = (agentId: string) => {
        const handle = origRef(agentId);
        if (agentId === "parent-1") return handle;
        const origSend = handle.send.bind(handle);
        return {
          ...handle,
          send: async (text: string, options?: Record<string, unknown>) => {
            if (text.includes("上一供应商额度已耗尽")) {
              const job = store.listJobs().find((entry) => entry.phase.kind === "running" && entry.phase.runtime.childAgentId === agentId);
              if (job && job.followupHistory.length > 0) {
                assert.ok(
                  text.includes(job.originalPrompt),
                  `[seed=${seed}] Invariant E1 violated on resume for ${job.jobId}: missing originalPrompt\n${trace.join("\n")}`,
                );
                for (const entry of job.followupHistory) {
                  assert.ok(
                    text.includes(entry.prompt),
                    `[seed=${seed}] Invariant E1 violated on resume for ${job.jobId}: missing followup "${entry.prompt}"\n${trace.join("\n")}`,
                  );
                }
              }
            }
            return origSend(text, options);
          },
        };
      };

      const checkDurableInvariants = (stepLabel: string) => {
        const jobs = store.listJobs();
        const inflight = jobs.filter((job) => job.phase.kind === "running" || job.phase.kind === "spawning");
        assert.ok(
          inflight.length <= MAX_INFLIGHT,
          `[seed=${seed}] Invariant E3 violated (${stepLabel}): inflight=${inflight.length} > ${MAX_INFLIGHT}\n${trace.join("\n")}`,
        );
        for (const job of jobs) {
          if (job.followupCount > 0) {
            const base = basePromptForJob.get(job.jobId) ?? job.originalPrompt;
            assert.ok(
              job.prompt.includes(base),
              `[seed=${seed}] Job ${job.jobId} missing original task in job.prompt (${stepLabel})\n${trace.join("\n")}`,
            );
            for (const note of dispatchedNotesByJob.get(job.jobId) ?? []) {
              assert.ok(
                job.prompt.includes(note),
                `[seed=${seed}] Job ${job.jobId} missing followup "${note}" in job.prompt (${stepLabel})\n${trace.join("\n")}`,
              );
            }
          }
        }
      };

      try {
        for (let step = 1; step <= STEPS_PER_SEED; step += 1) {
          currentNow += 1_000;
          const jobs = store.listJobs();
          const runningJobs = jobs.filter((job) => job.phase.kind === "running");
          const followableJobs = jobs.filter((job) => job.phase.kind === "terminal" && job.followupCount < 3);

          if (spawnGateControl && rng() < 0.65) {
            trace.push(`step ${step}: releaseSpawnGate`);
            const rel = spawnGateControl.resolve;
            spawnGateControl = null;
            paseo.spawnGate = null;
            rel();
          }
          if (switchGateControl && rng() < 0.65) {
            trace.push(`step ${step}: releaseSwitchGate`);
            const rel = switchGateControl.resolve;
            switchGateControl = null;
            daemon.onSwitch = undefined;
            rel();
          }

          const roll = rng();
          if (roll < 0.35 || (runningJobs.length === 0 && followableJobs.length === 0)) {
            if (!paseo.spawnGate && rng() < 0.4) {
              const gate = createGate();
              spawnGateControl = gate;
              paseo.spawnGate = gate.promise;
            }
            const title = `task-${seed}-${step}`;
            const prompt = `BASE-${seed}-${step}`;
            trace.push(`step ${step}: dispatch(${title})`);
            const p = engine
              .dispatchJob({ title, prompt }, toolContext(paseo), DEFAULT_SETTINGS)
              .then((res) => {
                if (res.status === "dispatched") {
                  basePromptForJob.set(res.jobId, prompt);
                }
                return res;
              });
            pendingOps.push(p);
          } else if (roll < 0.65 && followableJobs.length > 0) {
            const targetJob = followableJobs[Math.floor(rng() * followableJobs.length)]!;
            const nextRound = targetJob.followupCount + 1;
            const note = `FIX-${seed}-${targetJob.jobId}-R${nextRound}-STEP${step}`;
            if (!daemon.onSwitch && rng() < 0.4) {
              const gate = createGate();
              switchGateControl = gate;
              daemon.onSwitch = () => gate.promise;
            }
            daemon.failSwitch = rng() < 0.35;
            trace.push(`step ${step}: followup(${targetJob.jobId}, round=${nextRound}, failSwitch=${daemon.failSwitch})`);
            const p = engine
              .followupJob({ jobId: targetJob.jobId, prompt: note }, toolContext(paseo), DEFAULT_SETTINGS)
              .then((res) => {
                if (res.status === "dispatched") {
                  const arr = dispatchedNotesByJob.get(res.jobId) ?? [];
                  arr.push(note);
                  dispatchedNotesByJob.set(res.jobId, arr);
                  assert.ok(
                    store.getJob(res.jobId)?.prompt.includes(note),
                    `[seed=${seed}] Invariant E1 violated: job.prompt missing "${note}" after followup dispatch`,
                  );
                }
                return res;
              });
            pendingOps.push(p);
          } else if (runningJobs.length > 0) {
            const targetJob = runningJobs[Math.floor(rng() * runningJobs.length)]!;
            if (targetJob.phase.kind !== "running") continue;
            const childId = targetJob.phase.runtime.childAgentId;
            const child = paseo.agents.get(childId);
            if (!child) continue;

            const shouldFailover = rng() < 0.55;
            const tid = `turn-${seed}-${++turnSeq}`;
            if (shouldFailover) {
              daemon.failSwitch = rng() < 0.6;
              for (const modelKey of Object.keys(store.current.breakers)) {
                if (store.current.breakers[modelKey]!.state === "open" && rng() < 0.4) {
                  delete store.current.breakers[modelKey];
                }
              }
              trace.push(`step ${step}: handleTurnAfter 429(${targetJob.jobId}, failSwitch=${daemon.failSwitch})`);
              const p = engine.handleTurnAfter(
                { agent: hookAgent(childId, targetJob.jobId), turnId: tid, outcome: { kind: "failed", error: { message: "429 rate limit exceeded" } } },
                { paseo: paseo.asApi(), signal: new AbortController().signal, ...TEST_HOOK_CALLER },
                DEFAULT_SETTINGS,
              );
              pendingOps.push(p);
            } else {
              child.timeline = assistantTimeline(targetJob.phase.activeAttempt.promptMessageId, `done-${tid}`);
              child.status = "idle";
              child.activeTurn = null;
              trace.push(`step ${step}: handleTurnAfter completed(${targetJob.jobId})`);
              const p = engine.handleTurnAfter(
                { agent: hookAgent(childId, targetJob.jobId), turnId: tid, outcome: { kind: "completed" } },
                { paseo: paseo.asApi(), signal: new AbortController().signal, ...TEST_HOOK_CALLER },
                DEFAULT_SETTINGS,
              );
              pendingOps.push(p);
            }
          }

          await flushMicrotasks(4);
          checkDurableInvariants(`step-${step}`);
        }

        if (spawnGateControl) {
          paseo.spawnGate = null;
          spawnGateControl.resolve();
          spawnGateControl = null;
        }
        if (switchGateControl) {
          daemon.onSwitch = undefined;
          switchGateControl.resolve();
          switchGateControl = null;
        }
        await Promise.allSettled(pendingOps);
        await flushMicrotasks(6);
        checkDurableInvariants("final");
      } finally {
        if (spawnGateControl) spawnGateControl.resolve();
        if (switchGateControl) switchGateControl.resolve();
        await engine.dispose();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
