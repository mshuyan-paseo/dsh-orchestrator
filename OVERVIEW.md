# dsh-orchestrator

Managed DeepSeek Harness (DSH) provider plugin for Paseo. It runs `dsh --profile acp` behind a
generated zero-dependency launcher, routes each managed session's HTTP traffic through a local
loopback upstream proxy with per-session patch overlays, translates the `auto_accept` option,
bridges the ACP `session/load` ↔ `session/resume` dialects, and acts as the authoritative error
boundary that turns upstream failures into deterministic provider errors.

## Ephemeral probe and session self-cleanup

DSH leaves a header-only transcript shell (`sessions/<project-slug>/<sessionId>/session.v4.jsonl.zstd`)
and projection cache entries (`storages/session_projcache/sessions/<sessionId>.json` and
`.<sessionId>.tmp`) behind for capability probes, catalog discovery, and throwaway sessions that
never receive a prompt. The plugin removes only this provably ephemeral residue, in two layers:

- Layer A (managed provider): a session opened with `persist: false` and no incoming persistence
  handle is marked ephemeral. Its native session ID is captured from the `session.opened`
  persistence handle, and cleanup runs only at terminal points after the DSH child process
  exited: confirmed close, runtime failure, open failure, or connection close. A canceled
  opening is never cleaned before its close is confirmed.
- Layer B (launcher): connection-level capability probes and catalog launches never emit
  `session.opened` to the host, so the launcher itself tracks `session/new` responses and cleans
  the captured native session artifacts on exit under a soft time budget. Probe mode never
  cleans when a real prompt was sent to the process. Ordinary persistent launches keep the
  zero-decode passthrough fast path with no extra parsing.

Environment flag contract (fail-safe): the SDK spawns session processes with
`env: { ...launch.env, ...config.env }`, an override-only merge — a deleted session-env key
cannot remove a connection-level value. `DSH_ORCH_EPHEMERAL_PROBE=1` is therefore a
connection-level default only; every session-level launch (persisted, resumed, or no-patch
direct fallback) explicitly writes `DSH_ORCH_EPHEMERAL_PROBE=0` and
`DSH_ORCH_EPHEMERAL_SESSION=0` (or `1` for a genuinely ephemeral open) at the single
`openSetup` entry, and `DSH_ORCH_ALLOW_PROBE_IMAGE=0` so session launches never claim the
probe-only image boost. The launcher enables cleanup only on a strict `"1"` value; missing,
empty, `"0"`, or any other value means off. Both flags are stripped before the real dsh
grandchild is spawned (it sees neither value).

Safety boundaries:

- Persisted and resumed sessions are never deleted. A resume carrying a persistence handle is
  never ephemeral even when the caller passes `persist: false`, and the absence of a patch file
  (the no-patch direct fallback) is deliberately not a deletion criterion. Launcher cleanup
  targets only native IDs returned by `session/new` responses inside that same launcher
  process; IDs surfacing via `session/load`/resume or any other method are never deleted, even
  under `PROBE=1`. This is covered by a real-SDK-merge regression suite
  (`tests/dsh-probe-leak-regression.test.ts`), because fake-inner tests cannot observe the
  SDK's session-spawn env merge.
- `~/.dsh/storages/workspace.json` is never read, written, or locked.
- The effective `DSH_HOME` is respected; cleanup only targets the transcript directory and
  projection cache files of the validated session ID, across every first-level project slug.
- Native session IDs must match a strict shape (UUID, lowercase-prefixed UUID, or
  `orchestrator-`/`worker-` plus 32 hex characters). Path traversal, separators, and unknown
  shapes are rejected; symlinks and junctions are never followed; every target path is verified
  to stay inside its root.
- Cleanup is best-effort and idempotent: transient Windows file locks get bounded short-backoff
  retries, failures log warnings, and the real process exit code is never changed or blocked.
  The launcher's 1500ms budget is a soft cap checked between operations and retries: a single
  in-flight `rm`/`unlink` syscall cannot be interrupted and retry sleeps may overshoot by up to
  300ms, so extreme filesystem latency can extend cleanup slightly beyond the budget.
- Known accepted trade-off: if the Layer A serial cleanup queue were blocked for seconds by
  transient-lock retries while the host immediately resumes the same native session ID, an
  in-flight cleanup job could theoretically race the resumed session's fresh artifacts. The
  window requires both an unusually slow queue and an immediate same-ID resume (resume itself
  takes hundreds of milliseconds of setup); it is accepted rather than guarded, and the
  periodic archived-session-cleanup health pass remains the backstop for any residue.

## Data access

The plugin reads the DSH ACP profile patch to build per-session overlays, writes its own patch
files under the patch directory, and cleans only the ephemeral session artifacts described
above. Supplier configuration and API keys live in the plugin's own stores; upstream traffic
flows through the local loopback proxy and credentials are never logged.
