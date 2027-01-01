# dsh-orchestrator

Managed DeepSeek Harness (DSH) provider plugin for Paseo. It runs `dsh --profile acp` behind a
generated zero-dependency launcher, routes each managed session's HTTP traffic through a local
loopback upstream proxy with per-session patch overlays, translates the `auto_accept` option,
bridges the ACP `session/load` ↔ `session/resume` dialects, and acts as the authoritative error
boundary that turns upstream failures into deterministic provider errors. Every error-bearing
stderr diagnostic inside the generated launcher passes a self-contained zero-dependency
`sanitizeLogText` funnel (email/Bearer/credential params/long secrets redacted before a 200-char
cap; dispatch 100-C DSH-2), so launcher diagnostics never leak credential material.

## Provider contract (Paseo >=0.23.0; SDK pins 0.23.1)

The plugin requires Paseo `>=0.23.0` (the development/release host runs `0.23.1`;
`@getpaseo/plugin` is pinned at `0.23.1`, with its peer `@getpaseo/client`, `@getpaseo/protocol`
and `@getpaseo/relay` aligned at `0.23.1` in the lockfile as dev/peer-only packages — they are
not declared runtime dependencies; runtime dependencies are just `yaml`. The manifest floor was
raised to `>=0.23.0` by R224 Wave 2B after the real 0.23.0 host source was verified) and registers `dsh-managed`
against the official `ProviderRegistration` contract:

- `launchWrap: true`: `agent.open.before` hooks may wrap this provider's sessions. The SDK's
  command-based ACP runtime offers `session.launch_wrap` and spawns each session as
  `[...wrap, command, ...args]` around the launcher-wrapped launch, so a host wrap composes with
  the plugin's own generated launcher. Both the deferred capability set and the immediate inner
  negotiation carry the capability whenever the host offers it.
- `catalogRefresh: "on_demand"` (official field): model discovery runs once when uncached or when
  the launch changes, instead of a background poll fanning out across every workspace.
- Options use the official `controls` + `providerOptions` config fields. `auto_accept` is a
  composer toggle translated by the wrapper (dsh-acp has no native modes or auto-accept option);
  the deprecated `settings` field is still read and forwarded for older hosts.
- Structured MCP tool identity: the SDK ACP runtime parses `mcp__server__tool` names against the
  session's configured MCP servers and fills `mcp: { server, tool }` on tool-call timeline items
  and permission requests. The wrapper forwards both unchanged; it does not re-parse names itself.
- The managed catalog declares no modes (`modes: []`), so `permissionTier` has no mode to annotate.
  Unattended behavior is carried by the `auto_accept` option, not by a mode.
- `timeline.plugin` (B-DSH-1, #13453): the deferred capability set and the wrapper's session
  reporting carry `timeline.plugin` whenever the host offers it, so the wrapper can emit its own
  structured plugin timeline items mid-stream without cutting a streaming reply.
- `installation` (0.22.0, dispatch 44-Y / B1-2): `inspect` runs `--version` on the SAME
  daemon-resolved launch a session would use (`context.launch`, covering per-host custom
  binaries / provider overrides / runtime layouts) and reports `installed` with the parsed
  version, or `not_installed` when the executable is unresolved or ENOENT. `checkForUpdates`
  reads the npm dist-tags document for `@deepseek-ai/dsh` through the shared proxy-aware HTTP
  helper (10s timeout, caller-abort honored): a prerelease install compares against the newer
  of `next` and `latest`, a stable install against `latest`; network failures or uncomparable
  versions return `unknown`, never a throw. `installUrl` / `updateUrl` point at the public npm
  package page. **`update` is deliberately NOT implemented**: hosts have different install
  layouts, and an upgrade would interrupt running DSH sessions (including the orchestrator's
own). The manifest floor (`>=0.23.0`, raised by R224 Wave 2B; previously `>=0.22.4` by dispatch 207-C; originally dispatch 137-A C1) guarantees the host supports this field.

## Mid-stream switch / resume notices (B-DSH-1, #13453)

When a managed session's supplier changes on a confirmed in-place configure, or the orchestrator
automatically resumes a failed task in place (authoritative `dsh-orch:resume:` prompt anchor), the
wrapper emits one structured `plugin` timeline item (`kind: "notice"`, version 1)
into that session. Paseo 0.21.5 merges assistant chunks across plugin items (#13453), so the notice
never interrupts a streaming reply. The item data carries only a sanitized single-line Chinese
summary, supplier aliases, a reason category (`failover` after a failed turn, `config` otherwise)
and an ISO timestamp — never API keys, tokens, full URLs or prompt text. The client registers a
compact single-line renderer through the official `client.addTimelineRenderer` using theme
semantic tokens; it matches only this plugin's kind/version and leaves built-in messages untouched.
Notices are emitted only when the connection negotiated `timeline.plugin`.

## Forwarded system prompt (R266)

Paseo's ACP runtime passes `input.config.systemPrompt` only to `transformer.sessionOpen`, while
`@deepseek-ai/dsh-acp` reads only `cwd` and `mcpServers` from `session/new` and ignores ACP `_meta`.
`dsh-managed` therefore forwards every non-blank per-session prompt into the real DSH runtime without
touching the user's `~/.dsh` configuration:

- `server/dsh-system-prompt-plugin.ts` generates a zero-dependency ESM Cordis plugin
  whose default filename is content-addressed: `PASEO_SYSTEM_PROMPT_PLUGIN_FILENAME` is
  `paseo-system-prompt-plugin-<sha256(source)[:12]>.mjs` (currently
  `paseo-system-prompt-plugin-445bba7a6dfa.mjs`), written atomically with `0o600`/`0o700` via
  `atomic-fs.ts` and reused unchanged like `dsh-launcher.mjs`. Because upgrading the plugin source
  changes the hash, a new version writes a brand-new immutable `.mjs` and never renames over a file
  that older sessions or live scanners may still be reading. Both this generated plugin file and the
  launcher materialize through `ensureStaticFileAtomically` (R266 F1/R2): per-process single-flight
  on the canonical path for identical content, a serialized queue for differing content on the same
  path, and already-exact files returned without disk writes. After every failed atomic attempt that
  throws transient `EPERM`/`EBUSY`/`EACCES`, the target is re-read immediately and identical landed
  bytes converge as success; otherwise a bounded jittered outer loop runs at most 5 rounds (initial
  + 4 retries with base `[15, 35, 65, 110]ms × [0.6, 1.4)`), each round carrying the unchanged
  atomic write's 4 rename attempts (max 20, ~1.9s worst case). Non-retryable failures such as
  parent-is-file `EEXIST`/`ENOTDIR` throw immediately with zero outer retries; exhausted retryable
  rounds rethrow the original error fail-closed and the failed promise is never cached. R266 R3
  adds an immutable sibling fallback in `ensureSystemPromptPluginFile`: process-local
  `inFlightEnsure` coalesces all concurrent callers for one canonical target onto the same Promise
  (exact-reference cleanup in `finally`, failures never cached) and `fallbackPathByTarget` remembers
  the chosen sibling. Normal cold start, already-identical content, released transient locks and
  content-addressed upgrades keep returning the canonical `filePath`. Only when the in-place attempt
  still fails with retryable `EPERM`/`EBUSY`/`EACCES` AND the canonical path is proven to be
  existing readable content that differs from the expected source (Windows NTFS cannot rename over
  an inode held by continuous readers), it writes ONE shared same-directory immutable sibling
  `<name>-fallback-<pid>-<uuid8>.mjs` and returns that path; true missing/unreadable targets and
  parent/directory errors such as `EEXIST`/`ENOTDIR` rethrow the original error with zero fallback
  files. While the canonical file is still damaged and the cached sibling matches the source, later
  calls reuse it immediately; once the canonical is healthy again the cache clears and `filePath`
  is returned. Its
  `apply(ctx, config)` trims `config.text`,
  ignores blank text, and registers `ctx.systemPrompt.section({ name: "paseo:append-system-prompt",
  order: getSectionOrder("DEPLOYMENT_PERSONA_SUFFIX") + 1 (fallback 10201), text, interpolate:
  false })`. `interpolate: false` keeps `{{model}}`, `{{broken` and any other template-like text
  literal; no `system-prompt` config row is patched, so `personaPrefix`, `personaSuffix`, `AGENTS.md`
  and `CLAUDE.md` are untouched.
- `server/dsh-patch.ts` appends the plugin row `{ id: "paseo-system-prompt", name: <absolute .mjs
  path>, config: { text } }` after managed provider rows (the `{ id: "acp", ... }` row stays intact),
  or as an extra `{ insert: [...] }` entry after proxied user-provider rows. When no proxy routes are
  rewritable, a prompt-only overlay is still written; `buildSystemPromptOnlyPatchOverlay` covers the
  non-managed direct fallback when the local proxy is unavailable. Blank prompts, missing plugin
  paths and probe/catalog launches add no row. Overlay files stay `0o600`; only `.yml` overlays are
  swept or deleted on close/cancel/open failure/abort, while generated `.mjs` helpers persist. Prompt
  bodies are never logged.
- `server/managed-provider.ts` normalizes `input.config.systemPrompt` during real `session.open`,
  materializes the shared plugin only for non-blank prompts, captures the actual usable path returned
  by `ensureSystemPromptPluginFile` as `activeSystemPromptPluginPath`, and passes it as
  `systemPromptPluginPath` to the managed overlay, non-managed overlay and direct prompt-only overlay
  so every `paseo-system-prompt` row points at the usable canonical or immutable fallback `.mjs`.
  It also decouples non-managed patch handoff from proxy-route registration and keeps a pre-reserved
  patch key alive for direct prompt-only overlays until generation cleanup.

## Native usage panel pool source (B-DSH-2, default OFF)

The plugin registers an official `UsageSourceRegistration` (`id: "dsh-orchestrator-pool"`,
`provider: "dsh-managed"`, `refresh: "automatic"`, `cacheTtlMs: 60_000`) gated by the
`usagePanelEnabled` setting, which defaults to `false`. While off, `discover()` returns `[]` —
the native usage panel shows zero entries and performs zero fetches; toggling the setting takes
effect dynamically through the settings subscription without a plugin restart. When enabled,
discovery returns one stable pool entry (`key: "dsh-pool"`, never a credential or email) and
`fetch()` reads only the in-memory supplier registry and breaker state (zero vendor requests),
reporting `status: "available"` with `windows: []` and honest details: available/total suppliers,
available/total model channels, tripped channel count, the active default-route overview, and the
explicit note that the current supplier APIs expose no numeric remaining quota. No percentage or
progress bar is ever fabricated.

## Host-provided server.paseo adapter (R224 S-A5; replaces retired LocalDaemonClient)

Wave 2B retires the self-managed dial/connection layer (`server/local-daemon.ts`,
`server/local-daemon-connection.ts`, `server/ws.d.ts`) and removes the runtime `ws` and
`@getpaseo/client` dependencies. Background work (in-place model thinking switching, recovery
reconcile, notification redelivery, close reconciliation) now runs through
`server/service-paseo-adapter.ts` over the plugin host's shared `server.paseo` (Paseo
`>=0.23.0`). The contribution entry fails closed if `server.paseo` is absent or unusable.

- The adapter never disposes or closes the host-owned shared `server.paseo`.
- `withPaseoApi(fn, { timeoutMs })` creates a per-call AbortController and hard timer
  (default/recovery 90s; notification-retry and close-reconcile callers still pass their explicit
  30s budget), passes the signal to `fn(server.paseo, signal)`, rejects with
  `withPaseoApi timed out after <ms>ms` on expiry, and swallows late settlements of abandoned
  callbacks.
- `switchAgentModelInPlace` calls `server.paseo.agents.ref(agentId).applyConfig({ model, ... })`
  with one atomic config patch and the 8s default guard. DSH06 is preserved: a null/blank
  thinking option is omitted from the patch entirely. Timeout rejects with
  `switchAgentModelInPlace timed out after <ms>ms`; neither timeout nor `dispose()` ever disposes
  the shared API.
- `dispose()` only aborts plugin-owned active calls; the host owns the shared API lifecycle.
  The retired shared `redactAndCapLog` sanitizer now lives in `server/log-sanitize.ts` with
  unchanged behavior.
- `engine.reconcile` and its failover/spawn/notification/persistence paths check
  `signal?.aborted` after await boundaries before mutating state or delivering notifications;
  a background recovery abort leaves write-ahead state for the next pass instead of committing
  stale post-timeout state.
- R224 S4: when `maxBytes` trims the anchor of an extreme-row page (`truncated && scoped.length === 0`),
  `hasRunningToolCall` conservatively inspects the retained raw tail; truncated+running pending
  rechecks are bounded (`TRUNCATED_RUNNING_PENDING_MAX_MS = 5 min`, at most 5 observations) and end
  with an audited completion notice instead of polling every 60s forever.
- All 19 management RPC/subscription contracts explicitly declare
  `permissions: ["daemon.manage"]`. The only `scripts/**` change is
  `scripts/ui-structure/sdk-mock.ts`, which now matches the 10/10 root exports of the installed
  plugin SDK by adding `DirectoryFieldValueSchema`.

## User-facing notifications

Dead-letter and all-suppliers-exhausted events are pushed through the official
`server.notifications.send` channel so the user learns about them even when no agent turn is
watching:

- a terminal job notification that exhausted its parent-agent delivery retries (dead letter);
- a running job whose failover found every supplier of its target model breaker-open
  (`all_exhausted`).

Each push uses a stable per-job-generation key (Paseo dedups identical keys within 60 seconds) and
`open` targets the parent agent that owns the task. The parent-agent outbox remains the
orchestration wake-up path; pushes are additive and fire-and-forget, and a notification failure
never blocks or rolls back the durable job transition. Ordinary completed or canceled jobs do not
push.

## In-session provider and model switching

- Switching a session INTO `dsh-managed` opens a fresh managed session: the per-session patch
  overlay is rebuilt from the current supplier store. The orchestrator prompt is not injected into
  DSH sessions themselves; they are workers or manual chats, not orchestration roots.
- Switching OUT: Paseo waits for idle or cuts the running turn before the provider change, so the
  engine settles the job from the canceled turn event while the provider is still DSH. A later
  reconcile uses the prompt anchor and the next user message as fences, so the new provider's
  output is never attributed to the DSH attempt. User switches do not trip supplier breakers —
  only classified upstream failures do.
- In-place model switches to a supplier that was not registered when the session opened are
  rejected with a "new session required" message. The session's tracked supplier/model update on
  confirmed configure completion, so later failures attribute to the right breaker.
- Malformed model tuples fail fast with an actionable Chinese hint (dispatch 100-C DSH-1): a
  bracket-wrapped, comma-bearing selection that is not a well-formed two-non-empty-string JSON
  tuple (e.g. the unquoted `[tokenplan,qwen4-max]`) is rejected deterministically in `openSetup`
  BEFORE any inner connect (zero process overhead) and in `session.configure` before forwarding;
  the error names the received string and the correct `["供应商","模型"]` format. Plain model ids
  and well-formed tuples behave exactly as before.

## Fixed DeepSeek scheduling model and thinking-only decisions (dispatch 141 / R51)

- **Program lock, not prompt-only**: every `dsh_dispatch` / `dsh_followup` model decision goes
  through the single `resolveSchedulingModel` resolver in `server/models.ts`. It reads the live
  catalog, keeps only the DeepSeek family (token-boundary match, no hardcoded dated version), uses
  the user's `routingRoles.schedulingModel` when it is an available DeepSeek model, and otherwise
  picks the newest DeepSeek by a deterministic natural version comparison (numeric runs compare
  numerically, e.g. `v4.1-flash-1214` > `v4.1-flash-1017`, independent of catalog order). No
  qwen/glm/other vendor is ever chosen as a fallback: a catalog without DeepSeek returns the
  existing `no_models`, and when every supplier of the resolved DeepSeek model is open/exhausted
  the result remains `all_exhausted`; both hand the task back to the main session with the reason.
- **Public tools and legacy callers**: `dsh_dispatch` and `dsh_followup` no longer expose a `model`
  input. Old callers that still send `model` (for example qwen/glm) are stripped by the schema and
  ignored by the engine without error; the actual model never changes. Successful dispatch and
  follow-up results keep the composite `modelId` and now also state the real DeepSeek name via
  `model` / `modelName` / `targetModel`. Returned `thinkingOptionId` is the concrete level actually
  passed to the child, plus `thinkingEnabled: true`. Dispatch 143-A (audit-142-z1 DSH06): when the
  selected model explicitly declares no selectable reasoning (`reasoningEfforts: false` in the real
  supplier store), the result is `thinkingOptionId: null` + `thinkingEnabled: false`; the job never
  records a nominal `high` (neither as requested nor runtime level), the runtime stores only
  `thinkingEnabled: false`, the child config omits `thinkingOptionId`, an in-place switch sends no
  thinking option, and the snapshot reports `effectiveThinkingOptionId: null` +
  `thinkingEnabled: false`. Reasoning models keep the R51 mapping; unknown external catalog
  candidates with no capability marker also keep the old pass-through semantics.
- **One path for dispatch, rework, recovery and failover**: dispatch and follow-up resolve from the
  live catalog; follow-up ignores any legacy `model` input and only adjusts reasoning level. A
  persisted job whose `targetModel` is qwen/glm stays untouched while its old turn is healthy or
  running (the running turn is never interrupted); on its next follow-up the engine resolves
  DeepSeek, reuses the original child and switches it in place, writing the new target back to the
  job. Dispatch 143-A (audit-142-z1 DSH02): an existing DeepSeek job pins `job.targetModel` on both
  rework and failover. Rework reuses the child and only changes the reasoning level even if a newer
  DeepSeek version appears or the scheduling preference changes. Failover (including after plugin
  restart) only moves among suppliers of that same pinned model using the existing priority,
  breaker, half-open probe and exclusion rules. If the pinned model is no longer in the live
  catalog, rework returns the explicit `pinned_model_unavailable` failure (job untouched, original
  model named, no follow-up history written) and failover settles the job as `failed` with a reason
  that names the unavailable model; neither ever silently switches to a newer DeepSeek or back to
  qwen/glm. Legacy qwen/glm/empty/other-vendor targets are not pinned and keep the migration rules;
  new dispatches still pick the preferred available DeepSeek or the newest.
- **Scheduling reasoning policy**: `resolveSchedulingThinkingOption` is separate from the manual
  open path. For scheduling calls, omitted/empty/`auto` defaults to `high`; if the selected model
  does not declare `high`, the nearest declared level is used, with ties resolved toward the higher
  level. Explicit declared low/high/max values pass through; on a DeepSeek model declaring only
  `low/high/max`, `medium→high`, `xhigh→max`, `minimal/off→low` (the job keeps the requested value,
  only the concrete delivery/child config uses the mapped declared level). A model explicitly
  marked as non-reasoning by the store returns `null` instead of any nominal level (dispatch
  143-A DSH06), while unknown candidates without declared levels keep the pass-through behavior.
  The canonical reasoning-tier wording shared verbatim with cross-host-orchestrator is
  `SCHEDULING_THINKING_TIERS`: bounded read-only search / mechanical edits use low or high;
  implementation with an agreed plan, writing tests and routine troubleshooting use high;
  unclear root causes, concurrency/state machines, architecture decisions and high-risk reviews
  use max; when unsure use high; when the model does not declare the desired level, use the
  nearest declared level (ties toward the higher level); a model explicitly marked as
  non-reasoning returns null instead of any nominal level. Both repos' tests hash the actual
  exported/rendered text and compare it with the same fixed SHA-256
  (`ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e`). The dispatch-entry
  omission default is the separate `SCHEDULING_DISPATCH_DEFAULT_SEMANTICS` (omitting
  `thinkingOptionId` on a `dsh_dispatch` call defaults to `high`); it appears only in the
  dispatch prompt and dispatch tool description. Follow-up tool descriptions carry only the
  shared tiers plus “omitted keeps the original task's level” and never the dispatch-only
  default. Cross-host `create_agent` calls are manual sessions and must pass `thinkingOptionId`
  explicitly (omission selects the highest level). Items 6 and 7 scope these local-only
  constraints to tasks dispatched on this host through `dsh_dispatch`; when cross-host controller
  rules are also present, `create_agent` dispatches to other hosts and post-exhaustion fallback
  follow those cross-host rules.
  Prompt, dispatch/follow-up tool descriptions and pool-status description only carry this
  DeepSeek + reasoning-level guidance; they no longer list other models' specialties, never
  suggest switching to other models and never hardcode a dated model name. Dynamic prompt
  context shows only the resolved DeepSeek model and its declared levels. Manual DSH sessions keep their existing behavior: free model choice,
  omitted/`auto` → model's highest level, explicit level validation, and the old managed default
  resolution (`resolveManualDefaultModel`: legacy `defaultModel` → `qwen4-max` → `isDefault` →
  first enabled model).
- **Settings and persisted compatibility**: the three old role selectors (default/fast/complex)
  are merged into one “调度模型（DeepSeek）” select in the supplier manager. It lists “自动
  （DeepSeek 最新版本）” plus only the enabled suppliers' DeepSeek models; when none exists the
  row remains visible with a clear “未发现可用的 DeepSeek 模型…不会改用其他模型” hint and only the
  auto option. Real-browser checks cover 1280 desktop and 390×844 mobile selection, save, reload
  retention, no clipping and zero horizontal overflow. All three legacy routing fields remain in
  the persisted schema, export bundle and round-trips unchanged (`defaultModel` still drives the
  manual new-session default); the new `routingRoles.schedulingModel` defaults to empty (auto),
  accepts only a DeepSeek name at RPC/schema level and is ignored if its model is unavailable.
  Update RPC fields are optional so an old three-field client cannot clear the new choice, and a
  legacy export bundle without `schedulingModel` merged into an existing store preserves it.
- **Evidence**: `tests/deepseek-only.test.ts` was red 11/11 on the old code and green 11/11 after
  implementation; real-browser `verify:ui` passes 18/18 including three new desktop/mobile cases;
  logs and the dispatch report are under `artifacts/r51-dsh-deepseek/` (not committed).

## Default DeepSeek with program-verified model escalation (dispatch 166 / R65)

- **Default unchanged, exception is program-gated**: routine `dsh_dispatch` / `dsh_followup` work
  still resolves only the live catalog's newest (or preferred available) DeepSeek and the caller
  only chooses `thinkingOptionId`; `model` is still not exposed and legacy `model` input is ignored.
  The single new model-change path is an opt-in escalation request on `dsh_dispatch`:
  `escalateFromJobId` plus `escalationReason` (required together, 1–500 characters). The engine
  verifies all of: a. the source job exists and belongs to the same parent session; b. it is in a
  terminal phase (finished, not running/canceling); c. its target model is DeepSeek; d. it has at
  least two rounds that normally ended (`completed`) at the model's actually declared highest
  reasoning level in the live catalog (initial or rework rounds both count; rate-limited,
  network-failed, canceled, errored, lower-tier and non-reasoning rounds do not); e. it has never
  been escalated before, including under concurrent requests. Any missing condition returns
  `status: "escalation_rejected"` with the missing codes/details, creates nothing and never falls
  back to DeepSeek. A catalog without a qwen max model returns `status: "escalation_unavailable"`
  and hands off to the main session.
- **Qwen max target and pinned follow-up**: `shared/suppliers.ts` adds `isQwenMaxModelName`
  (token-boundary `qwen<version>-max`, case-insensitive, optional supplier/path prefix and date
  suffix; rejects `qwen-plus`, `notqwen4-max`, `qwen4-maxi`, `qwen4-max-preview` and other
  non-date suffixes). `resolveEscalationModel` in `server/models.ts` reuses the exact same natural
  version comparator as DeepSeek and never hardcodes a dated model name. Escalation jobs record
  `escalation: { fromJobId, fromModel, reason, at }`; `reason` passes through display-level
  redaction before the 500-char cap. Follow-up and supplier failover of an escalation job pin the
  same qwen max model and switch only among its suppliers; if that pinned model leaves the live
  catalog, rework returns `pinned_model_unavailable` and failover settles `failed`, never silently
  moving to another qwen version or DeepSeek. Legacy qwen/glm jobs without the `escalation` marker
  keep the old migration-to-DeepSeek rules. The escalation chain never contains GLM and never
  escalates a qwen job to a third DSH model: exhaustion or two unsuccessful qwen rework rounds
  hand back to the main session (or the cross-host rule's standard `antigravity/gemini-4-neon`).
- **Durable per-round evidence and forward-compatible codec**: each terminal settlement appends
  `rounds: [{ round, thinkingOptionId, outcome }]` using the actually applied runtime level, so
  the escalation gate counts only provable completed rounds at the declared highest tier. Old job
  records without `rounds` stay field-less and fail condition d as “cannot prove” rather than
  guessing. `server/state-codec.ts` / `state-store.ts` keep unknown top-level, job-level, breaker
  and nested escalation/round fields across load/save. `snapshot.recentJobs` exposes optional
  `escalation`, `rounds`, existing `status` and `followupCount` so `dsh_pool_status` shows the
  escalation source, reason and outcome; the prompt/tool descriptions and the settings-page hint
  were updated together (still no new setting). `SCHEDULING_THINKING_TIERS` and its fixed
  SHA-256 are unchanged.
- **Escalation-attempt occupancy evidence (v0.9.12 pre-release patch)**: an uncertain transport
  error while creating the qwen child keeps a `canceling` job with its `escalation` marker and is
  later reconciled to `terminal/canceled`. The terminator still writes an audit round
  `{ round: 1, thinkingOptionId: null, outcome: "canceled" }` for such a never-run job, so
  `rounds.length` is never used as proof of execution. A new optional durable
  `firstPromptDelivered: true` is set only when the create handle was actually returned, when
  `#applyRunning` binds a real child, or when reconciliation binds/finds the child of a
  spawning/canceling job. `#hasEscalationFrom` now counts an escalation attempt as occupying the
  slot when it is non-terminal (`spawning`/`running`/`canceling`, which keeps concurrent creation
  single), or when its terminal record has `firstPromptDelivered === true`, a non-null terminal
  `runtime`, or (for old records without the flag) a real `completed`/`all_exhausted` or
  non-null-tier round. A terminal attempt that never bound a child, has no runtime, no delivery
  evidence and only the synthetic audit round does not occupy the slot, so the original task can
  be escalated again and only one live qwen task is created. Once qwen really ran, completion,
  failure or cancellation all keep the slot occupied, before and after restart.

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

## dsh 0.3.0 composition (v0.8.1)

The plugin requires the dsh CLI `>= 0.3.0-rc.2` (upgrade:
`npm i -g @deepseek-ai/dsh@latest --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs`
— npm 11 skips dependency install scripts by default and dsh's native modules need them; dsh 0.3.0
itself requires Node.js `^24.22.3 || >=26.13.1`) and composes every managed session with dsh
0.3.0's native provider rows (`@deepseek-ai/dsh-llm-pi-ai/provider`) instead of replacing the
`llm-pi-ai` adapter dictionary:

- Why rows: in dsh 0.3.0 the last declaration of a route in the composed entry list wins, and the
  adapter dictionary sits at the adapter row's position in `dsh-base`. A dictionary entry written
  by a `--patch` overlay therefore loses to ANY user provider row of the same route key in the
  profile or home patch — measured on 0.3.0-rc.2, such a row sent managed traffic straight to its
  own endpoint, bypassing the proxy, breakers and secret injection. The per-session overlay is now
  `[{ insert: [dsh-orch-provider-<supplier> rows] }, { id: acp, config }]`; inserted rows are last
  and authoritative, and the user's adapter config (retry policy, image budgets) stays untouched.
- Non-managed sessions resolve the user's effective routes the dsh 0.3.0 way (last dictionary,
  then provider rows on top, across the acp profile patch and the home patch) and insert one
  proxied copy (`dsh-orch-proxy-<route>`) per rewritable route.
- Session picker: because rows coexist with the user's own routes, a managed session's model list
  is restricted to enabled managed suppliers (the set the overlay registers); the current
  selection is always kept.
- Thinking default: dsh 0.3.0 exposes no `thought_level` for non-thinking models
  (`reasoningEfforts: false`), so the managed catalog advertises no thinking tier for them and the
  open/reset boundary never forwards or applies a thinking option (not even a legacy `off`). A
  thinking managed model opened without a level, and a "default" reset, apply the catalog's
  advertised default (highest declared level). For always-on thinking models that do not declare
  `"off"` (dispatch 122 / R41: `glm-5.4` now declares only `["low", "high", "max"]`), `"off"` in
  `session.open` / `configure` maps to the lowest declared active level (e.g. `"low"`) and any
  other undeclared level (e.g. `"medium"`) falls back to the highest declared level; the overlay
  builder emits a provider-level `reasoning` default only when every model on the supplier is a
  thinking model, at least one model omits `"off"`, and all models share a common active level
  (`high`/`low` preferred so `qwen4-max` without `max` and non-thinking models are never broken).
  Dispatch 131-C / R44: `qwen4-max` does not support `minimal` (the vendor answers HTTP 400
  `level "minimal" not supported, valid levels: low, medium, high`), so its official profile
  declares only `["off", "low", "medium", "high", "xhigh", "max"]` with a "不支持 minimal" note;
  an explicit `"minimal"` request maps to the highest declared level (`"max"`) through the same
  undeclared-level rule, and the settings UI renders no minimal chip until "显示全部 7 档" is
  clicked. The global level lists and the generic `^qwen` / `o*` / `gpt-*` profiles keep `minimal`.
  This highest-default rule applies to manual/new managed sessions only; dispatched DSH
  subagents follow the fixed-DeepSeek scheduling policy in the dispatch 141 section above, plus
  the program-verified qwen max escalation exception of dispatch 166 / R65.
- Version gate: `status()` parses `dsh --version` and reports a CLI older than `0.3.0-rc.2` as
  unavailable with the upgrade command; an open that still reaches an old CLI (`no adapter
  registered for provider`) gets the same hint appended. 0.3.0-rc.4 is a drop-in (package-level
  code unchanged from rc.2); the gate and the real-dsh E2E suite are re-verified on rc.4.
- Manual export to `~/.dsh` writes one plugin-owned `insert` of provider rows into the home patch
  `~/.dsh/cordis.patch.yml` (shared by every profile), repairs a stale `acp` default and merges
  `DSH_ORCH_*` credential refs; profile dictionaries written by the Web Models page are no longer
  rewritten. Re-export replaces only the plugin-owned slice; import reads dictionaries and rows.
- Unchanged and re-verified on 0.3.0-rc.2: dsh ACP still advertises only
  `sessionCapabilities.resume` (no `session/load`), so the launcher bridge stays; `session/new`
  still materializes a header-only transcript, so Layer A/B ephemeral cleanup stays; the ACP wire
  surface (`dsh-acp`) is unchanged apart from recording the canonical workspace path.

## Data access

The plugin reads the DSH ACP profile patch and the home patch to build per-session overlays, writes its own patch
files under the patch directory, and cleans only the ephemeral session artifacts described
above. Supplier configuration and API keys live in the plugin's own stores; upstream traffic
flows through the local loopback proxy and credentials are never logged.

The managed provider emits one structured single-line log per session lifecycle terminal
(`[dsh-orchestrator] session open started / open ready / open failed / closed`) carrying only
`sessionId`, `supplier`, `model`, `generation`, `elapsedMs` and, for failures, a redacted short
reason. Success and normal close use `console.info`; failures use `console.warn`. API keys,
tokens, prompt text and full message bodies are never logged. Each `session.open` is bounded by
an end-to-end setup budget (default aligned with the ACP initialize budget) and a same-id reopen
waits for the previous generation's close confirmation only up to a bounded timeout, so an
unresponsive child fails honestly instead of hanging the open.

## v0.7.5 — local private IPC (#13415) and release-gate hygiene

Background daemon connections (in-place model switching, recovery, notification redelivery,
close reconciliation) now resolve the local endpoint through the unified dual-track contract:

- `<PASEO_HOME>/paseo.pid` `ownerEndpoint` is preferred when it is a valid local IPC endpoint
  (Windows `\\.\pipe\<name>` named pipe or an absolute POSIX Unix socket path). Owner sockets are
  pre-admitted by the daemon.
- Without a valid `ownerEndpoint`, resolution falls back through `paseo.pid.listen` →
  `config.json daemon.listen` → `127.0.0.1:6767`, each validated as loopback TCP (wildcard
  `0.0.0.0`/`[::]` mapping kept). Remote IPs, remote UNC hosts and traversal injections are
  rejected exactly as before.
- On Paseo `>=0.22.0`, daemons no longer write `local-credential`; neither the owner IPC track nor
  the loopback fallback reads or sends any local credential file (the old `readLocalCredentialText`
  / `pid.sockPath` compat path was retired with `G1-MASTER-04`).
- When `paseo.pid` carries both `ownerEndpoint` and a loopback `listen`, an owner connection
  that fails with `ENOENT`/`ECONNREFUSED` downgrades to the loopback fallback exactly once
  inside the same open. Every open re-reads `paseo.pid`, so a daemon restart that publishes a
  new random Windows pipe name is picked up on the next connection instead of looping on the
  dead endpoint.
- IPC dialing uses the upstream 21b2705 shape through the SDK's public `transportFactory`:
  `new WebSocket("ws://localhost/ws", protocols, { headers, createConnection: () =>
  net.connect(socketPath), maxPayload: 100 MiB })`. Real named-pipe probing on this host showed
  the ws `socketPath` option alone is unstable on Windows pipes, while `createConnection`
  handshakes reliably; loopback TCP keeps the SDK default transport. Transport failures are
  unwrapped from the WHATWG `ErrorEvent` so the errno survives for the fallback decision.
- New real OS-level IPC integration tests (`tests/local-daemon-ipc.test.ts`, serial group)
  listen on real named pipes / Unix sockets with `http` + `ws` and cover: credential-less
  owner handshake, credential-less loopback without `ENOENT`, stale-endpoint fallback with
  file-token auth, restart-with-new-pipe re-resolution, and the non-local rejection boundary.
  A forward-contract test locks the single guarded credential read and the owner-skip rule.

Release-gate hygiene: `scripts/release.mjs --skip-checks` remains an emergency bypass only.
Using it prints a loud red uppercase warning and forces the `[skip-checks]` audit marker into
both the release commit message and the annotated tag message; `scripts/release-selftest.mjs`
asserts the warning, the markers, and that normal releases carry neither.

`#10868` `loadReplayEndsAtResponse` evaluation (measured, not blind): a real-chain probe
(managed provider → SDK → launcher → NDJSON recorder → real dsh 0.2.2-rc.5 → loopback proxy →
mock upstream, isolated `DSH_HOME`, one-turn and two-turn histories) observed that
`session/resume` emits **zero** `session/update` history-replay notifications — none before
the response (71–77 ms after the request) and none after it anywhere in the captured stream —
while the resumed session's next upstream request carries the full prior transcript. Because
no pre-response replay was observed, the dispatch precondition for enabling
`loadReplayEndsAtResponse: () => true` is not met; `acpOptions` stays unchanged
(`perModelThinkingOptions` + `startupTimeoutMs` only). Re-evaluate only if a future dsh
version starts emitting replay notifications, and re-measure the ordering first.

## SDK 0.23.1 pin (dev-only SDK alignment; previously R224 Wave 2B aligned 0.23.0, dispatch 207-C pinned 0.22.4)

The repo pins `@getpaseo/plugin` (dev) at `0.23.1`, aligned with the installed host
`@getpaseo/server` 0.23.1 (previously aligned with 0.23.0 in R224 Wave 2B). Its peer packages
`@getpaseo/client`, `@getpaseo/protocol` and `@getpaseo/relay` are lockfile-resolved at `0.23.1`
as dev/peer-only transitive packages; the repository declares only `yaml` as a runtime dependency
and production source no longer imports `@getpaseo/client` or `ws`. The r1 contract regression
test imports the real installed `DaemonConnectionError` class from the SDK dev peer to verify
the 0.23.0 error shapes. `paseo-plugin.json`
`requirements.paseo` is `">=0.23.0"`. The package version stays `0.9.21` on this feature branch
(next release is expected to be `v0.10.0`; no version bump, tag or release is performed here).
The former self-managed local-dialer/IPC paths (`readLocalCredentialText` /
`legacyLocalCredential` / `pid.sockPath`) are removed with `local-daemon-connection.ts`; only the
host-provided `server.paseo` service API is used. The temporary type-only `zod-aot` dependency
remains removed.

## Version notes

### v0.10.1（2027-01-01）

- **R266（目标 v0.10.1）— `dsh-managed` 透传 Paseo `input.config.systemPrompt` 至 DSH 运行态**（2027-01-01，公司-笔记本隔离克隆 `D:\ai-workspace\杂项\artifacts\work-dsh-0101\dsh-orchestrator`，分支 `feat/r266-system-prompt-forwarding` 最终基于派单声明基线 `035b137`（`origin/dev`，即 `chore(deps): align dev @getpaseo/plugin SDK to 0.23.1`；初次克隆实测 `origin/main`/`v0.10.0` 为 `362cbbd`，按字面基于 main 验证时原始 `npm run build:check` 因本机 Paseo 0.23.1 与 main 的 `@getpaseo/plugin=0.23.0` 不匹配而失败，故按声明基线哈希校正到 `origin/dev` `035b137`，不改受保护文件、不绕过门禁）；版本保持 `0.10.0`，不发版、不打 tag、不推 `main`/`dev`、不安装或重载本机插件、不读取 `secrets/`、不派生子会话）：① 根因与方案：Paseo ACP 运行时仅将 `input.config.systemPrompt` 交给 `transformer.sessionOpen`，`@deepseek-ai/dsh-acp` 的 `newSession` 不读 ACP `_meta`，`dsh-managed` 上报 `supportsAppendSystemPrompt: true` 却静默丢弃 Paseo 需求/问答/确认卡/目标等规则；`dsh-app-boot` 对同 `id` 补丁采用整字段替换 `target[key] = value`，故不改 `system-prompt` 配置行，改用可被 `cordis-plugin-loader` 按绝对路径加载的独立零依赖 ESM 插件。新增 `server/dsh-system-prompt-plugin.ts`（常量 `PASEO_SYSTEM_PROMPT_PLUGIN_ID/SECTION_NAME/FILENAME`、`DSH_SYSTEM_PROMPT_PLUGIN_SOURCE`、`ensureSystemPromptPluginFile` 原子落盘+内容未变不重写+`0o600`/`0o700`、`normalizeForwardedSystemPrompt`、`buildSystemPromptPatchRow`）；生成插件在 `DEPLOYMENT_PERSONA_SUFFIX` 后 `order+1`（回退 `10201`）注册 `paseo:append-system-prompt`，`interpolate:false` 逐字保留 `{{model}}`/`{{broken` 等模板字面量，空/空白不注册。② `server/dsh-patch.ts`：`buildManagedSessionPatchOverlay` 在托管 provider 行之后追加系统提示词行且保持 `{id:"acp",...}` 原样、无提示词时与旧输出逐字节一致；`buildSessionPatchOverlay` 有代理路由时追加 `{insert:[promptRow]}`，无路由（含无用户 provider/全部为回环地址跳过）时仍写仅含该行的 `0o600` 补丁并返回路径，空提示词维持 `null`；新增 `buildSystemPromptOnlyPatchOverlay` 为代理不可用的非托管直连降级写单条目 `0o600` 补丁、空值返回 `null` 且不建目录；`cleanupStalePatchFiles` 仅清 `.yml` 不误删 `.mjs`；系统提示词正文不写日志。③ `server/managed-provider.ts`：真实 `session.open` 提取 `normalizeForwardedSystemPrompt(input.config.systemPrompt)`，非空时才 `ensureSystemPromptPluginFile`，并将两字段传入托管/非托管补丁构建；非托管分支将 `routes.size>0` 的代理注册与 `patchFilePath` 的 `record.patchFilePath`/`DSH_ORCH_PATCH_FILE` 交接解耦；`proxyBaseUrl===null` 的非托管直连降级调用 `buildSystemPromptOnlyPatchOverlay`，保留 `reservedPatchKey` 直至关闭/取消/open 失败/abort 清理；探针/目录会话与空/空白提示词不写 `paseo-system-prompt` 行或 `.mjs`。④ 先红后绿：未改生产码时 `tests/dsh-system-prompt-plugin.test.ts` 因新模块缺失红 0 pass/1 fail，`tests/r266-system-prompt-forwarding.test.ts` 8 tests / 2 pass / 6 fail（2 条旧行为回归锁在基线即绿）；实现后新增 15/15 全绿，既有 `tests/dsh-patch.test.ts` 6/6、`tests/managed-provider.test.ts` 52/52 保持全绿。⑤ 真实 DSH 实测：`dsh 0.3.0-rc.4` 经真实 `dsh --profile acp --patch <per-session .yml>` 启动并加载生成的 `paseo-system-prompt-plugin-445bba7a6dfa.mjs`（本地假上游捕获唯一 `/chat/completions` 请求，`session.ready` 6.7s、回合 completed）；实际 system-role 消息逐字包含中文提示词及 `{{model}}`、`{{broken`、`{{broken}}`、`{{unknown_var}}`，无模块解析或插值报错，临时 DSH_HOME/补丁目录已删除。⑥ 文档：本仓无根 `CHANGELOG.md`，`scripts/check-docs.mjs` 明确禁止创建（唯一版本历史源为 `OVERVIEW.md` `## Version notes`），故未新建 `CHANGELOG.md`，在 `OVERVIEW.md` 新增本 `### Unreleased` 与 `Forwarded system prompt (R266)` 现时态说明并登记 `REQUIREMENTS.md` REQ-28。
- **R266 F1 并发 single-flight 收口（2027-01-01，跨机独立只读终审 R1 必修，普通追加提交）**：多个并发 `session.open` 在共享 `paseo-system-prompt-plugin-445bba7a6dfa.mjs` 首次落盘或漂移重写时各自 `atomicWriteFileWithRetry` 并同时 `rename` 到同一目标；Windows 固定退避同步碰撞叠加并发读句柄触发 `EPERM rename`。在 `server/atomic-fs.ts` 新增导出 `ensureStaticFileAtomically(filePath, content, options?)`（既有 `atomicWriteFileWithRetry` 签名/行为不变）：进程内按规范路径（Windows `resolve().toLowerCase()`、POSIX `resolve()`）single-flight，同内容直接复用同一 `entry.promise`，不同内容排在前一个 promise settle 后串行执行；`finally` 仅当 `inFlight.get(key) === entry` 时删除且绝不缓存失败 Promise；执行体先 `readFile` 严格相等即返回（不触盘保 mtime），否则原子写；遇 `EPERM`/`EBUSY`/`EACCES` 抛出前再读复核，内容已严格等于 `content` 才收敛成功，否则原样重抛原始错误（父目录为文件 `EEXIST` 等真实失败不吞、下次调用正常重试、临时文件清理）。`ensureSystemPromptPluginFile` 与 `dsh-launcher.ts` 的 `ensureLauncherFile` 统一委托该 helper。旧码 `7427aad` 红基线实测：插件 F1 4 例 0 pass/4 fail（冷启动首轮 18/24 writer `EPERM`、漂移首轮 10/16 writer `EPERM`、helper 尚不存在 2 例红）；真实 `createManagedDshProvider` 入口 F1 压测首轮 1/24 会话 `request.failed`（`EPERM rename`）。修复后 F1 5/5 全绿（冷启动 24 并发×20 轮含 4 并发读者、漂移重写 16 并发×15 轮含 4 并发读者、冲突收敛与 fail-closed 重试、同路径不同内容串行与 canonical key 等价、真实 provider 入口 24 会话×10 冷轮=240 会话 0 `request.failed`、各有独立含对应提示词的 `.yml`、关闭后无 `.yml`/`.tmp-*` 残留且共享 `.mjs` 完整）；两 R266 测试文件合计 20/20 全绿，漂移压测复跑 5/5 稳定，全套门禁随后重跑通过。

- **R266 F1 R2 残留闭合（2027-01-01，跨机 R2 复审唯一必修，普通追加提交）**：R1 后冷启动全规格与真实 provider 24×20=480 并发 `session.open` 已全部 0 失败，残留仅“漂移覆写 + 并发读句柄撞锁”（单写者 4 次固定 `[40,100,200]ms` rename 全撞读句柄概率约 2%，600 轮中 13 轮失败）。架构层将 `server/dsh-system-prompt-plugin.ts` 默认文件名升级为确定性内容寻址不可变文件名 `paseo-system-prompt-plugin-${sha256(DSH_SYSTEM_PROMPT_PLUGIN_SOURCE).slice(0,12)}.mjs`（当前 `paseo-system-prompt-plugin-445bba7a6dfa.mjs`），源码升级天然换新文件名，与旧会话/实时扫描读取的旧 `.mjs` 零冲突，`managed-provider.ts` 继续通过导出常量零侵入使用，原有导出与语义保留。底层在 `ensureStaticFileAtomically` 的写执行体内增加有界抖动退避外层循环（不改 `atomicWriteFileWithRetry` 签名/默认常量/行为）：仅对 `EPERM`/`EBUSY`/`EACCES` 最多 5 轮（首轮+4 次外层重试，基准 `[15,35,65,110]ms × (0.6 + Math.random()*0.8)` 抖动，每轮 4 次 rename 共最多 20 次、约 ~1.9s 有界），每轮开头及每次失败后立即 `readFile` 严格匹配即早退，非可重试 `EEXIST`/`ENOTDIR` 等零额外重试立即抛出，耗尽仍不等则原样重抛原始错误且不缓存失败 Promise。测试同步更新文件名 regex/哈希断言与冲突用例（前两轮瞬态重试第三轮成功；恒失败精确 5 轮后原样重抛同错、解除故障下次成功；父目录为文件零钩子调用），其余 19+ 断言保留不削弱，`r266-system-prompt-forwarding` 改用导出常量；当前机器 drift 压测连续 12/12 全绿，仓外 `drift 16 writers + 4 读循环 × 200 轮` 实测 0/3200 拒绝、200/200 内容正确、无 `.tmp-*` 残留、最慢轮次 202ms，临时脚本已删除。详见 `REQUIREMENTS.md` REQ-28 第 6 条与变更记录。

- **R266 R3 F1 不可变旁路文件回退（2027-01-01，普通追加提交）**：R3 复审确认有限紧贴读循环 1000 轮/16000 次 0 拒绝、真实 provider 240/240 派发 0 失败、内容寻址与保护面通过，但暴露 Windows NTFS 物理限制——持续到 writer settle 的并发读句柄占用旧 inode 时 `MoveFileExW` 无法覆盖，拉长外层重试不能对抗无限读者。`server/dsh-system-prompt-plugin.ts` 在 `ensureSystemPromptPluginFile` 中加入进程内 `inFlightEnsure`（同规范路径共享同一 Promise，`finally` 按引用清理、不缓存失败）与 `fallbackPathByTarget`：先尝试原位 `ensureStaticFileAtomically`，成功则清缓存返回 `filePath`；仅当原位失败且错误为 `EPERM`/`EBUSY`/`EACCES` 且 `readFile` 证实原位存在、可读、内容严格不等于期望源码时，才在同一父目录写入一个全新不可变旁路 `<name>-fallback-<pid>-<uuid8>.mjs` 并缓存返回；原位有效缓存存在时先快速只读检查，原位健康则清缓存回原位，原位仍损坏且旁路匹配则直接快速复用，避免每次再等一轮原位重试；原位不存在/不可读或 `EEXIST`/`ENOTDIR` 等真故障原样重抛且零旁路。`server/managed-provider.ts` 接收返回的 `activeSystemPromptPluginPath` 并传给 `buildManagedSessionPatchOverlay`/`buildSessionPatchOverlay`/`buildSystemPromptOnlyPatchOverlay`，使每会话 `.yml` 的 `paseo-system-prompt` 行指向真实可用旁路。仅改这 2 个生产文件；`atomic-fs.ts`、`dsh-launcher.ts`、`dsh-patch.ts`（`cleanupStalePatchFiles` 仅清 `.yml`）及受保护文件零改动。测试：drift 更新为断言 16 并发返回同一有效路径（原位或同目录 `-fallback-*.mjs`）、内容精确、真实 `import()`/`apply()` 可执行、无临时残留且至多一个旁路；新增 0ms 紧贴持续读者（win32 另持只读句柄确定性钉住旧 inode）测试 16 并发 0 拒绝、共享恰好一个旁路、二次调用 <1s 快速复用不泛滥、原位恢复健康后回规范路径，以及目标为目录 `EPERM`、父目录为文件 `EEXIST` 等真故障原样 reject 且零旁路；新增真实 `createManagedDshProvider` 入口测试：损坏原位被紧贴读者钉住时并发 16 带非空提示词 `session.open` 全 0 `request.failed`、每个 `.yml` 的提示词行 `name` 均指向同一有效旁路且内容精确、关闭后 `.yml` 全清。R266 两文件 23/23 全绿，`tests/dsh-system-prompt-plugin.test.ts` 完整文件连续 10/10 全绿（13/13 每次）。详见 `REQUIREMENTS.md` REQ-28 第 7 条与变更记录。

### v0.10.0（2026-12-30）

（R224 Wave 2B，目标 v0.10.0；版本保持 0.9.21、不发版，仅推送特性分支 `feat/r224-0230-simplify`）

- **R224 r1 跨机终审返工（必修 2 / 建议 3，普通追加提交）**：
  - **必修-1（防超时后陈旧提交）**：`#resumeInPlace` 在 `await switchAgentModelInPlace` 返回后、任何 `appliedRuntime` 赋值/状态写盘/发送前再次检查 `epochStale()` 与 `params.signal?.aborted`；迟到的切换成功只返回 `fallback`，绝不把旧 `429` 误归到 `tp2`、不写 `running/resumeMessageId`。同步补齐 `#failover`、`#spawnReplacement`、`#resumeInPlace` 在 `withEscalationChainLock` / `store.save` / `#fetchCatalog` / `#pickCandidate` / `#resolveDirectory` / `#spawnChild` / `#findChildAgentByJobId` / `send` 等全部 await 之后的 abort/epoch/disposed 守卫；`#failover` 仅在真正提交时保留预增的 `attempts`，中止未提交时回滚计数；任何 signal abort 后零陈旧 job 落盘、零错归供应商、零外部发送。
  - **必修-2（0.23.0 真实断线重连错误分类）**：`isUncertainTransportError` 优先识别真实 0.23.0 `DaemonConnectionError` 的结构化 `code` 与 `name === "DaemonConnectionError"`。真实 `@getpaseo/client@0.23.0` 的 `DaemonConnectionError.code` 联合为 `DAEMON_CONNECTION_LOST | DAEMON_REQUEST_TIMEOUT | DAEMON_IDENTITY_MISMATCH`；代码额外匹配 `DAEMON_NOT_CONNECTED` 属前向兼容兜底，并非 0.23.0 现行联合码。另补充准确文案 `Transport not connected` / `Daemon client is disposed|closed` / `Daemon connection closed` / `Connection changed during file upload` 等；`DAEMON_IDENTITY_MISMATCH` 与 400/401/403/429/模型业务错保持确定性失败。真实 0.23.0 瞬时传输错在 `#resumeInPlace`/`#spawnReplacement`/dispatch 中保留 `spawning/running` 待恢复，不再误判终端失败。
  - **建议-1**：`handleAgentCloseAfter` 延迟对账把 `withPaseoApi` 的 per-call `signal` 透传进 `reconcile`，超时/abort 及时中止且不提交陈旧完成/通知。
  - **建议-2**：`handleTurnAfter` 的 R219 S4 `truncatedRunningSince`/`truncatedRunningRechecks`/`withTruncatedRunningTimeoutNotice` 严格收窄在 `inspection.truncated === true` 分支；非截断普通空 defer 仅走原有 pending-timeline 重检，不写 S4 字段、不触发 S4 告警。
  - **建议-3**：为迁入 `server/log-sanitize.ts` 的 `redactAndCapLog` 新增直接行为回归（路径归一 `~`、邮箱隐藏、凭据 `<REDACTED>`、先脱敏后截断、显式/默认 800 上限、Error 堆栈换行折叠）。新增 `tests/r224-r1-rework.test.ts` 7 用例；先红基线 `logs/r1-rework-red-baseline.log` 5 fail/2 pass（2 项必修 + 建议-1/2 实红，业务错正例与建议-3 基线绿），修复后全绿。
- **R224 r2 复审状态机重设计（三条统一不变量，普通追加 1 笔提交；取代 r1「任何 abort 后一律守卫返回」对前景取消失效的部分）**：
  - **不变量 1 — half-open probe 租约生命周期绑定单次候选尝试作用域**：`#failover` 从 `#pickCandidate` 领取候选租约起以 `leaseHeld / leaseCommitted` + `try/finally` 管理：仅当候选真正提交成功（`#resumeInPlace` 返回 `resumed`，或 `#spawnReplacement` 已持久化 `spawning`/绑定 running、uncertain 保留 spawning）才置 `leaseCommitted = true`；任何异常、`fallback`、前台取消、后台预算中止未提交、epoch 过期、replaced、definite failure 退出均在 `finally` 确定性 `releaseProbe`；`followupJob` 每个候选 hop 同构 finally。修复后台预算中止导致 `#resumeInPlace` 返回 `fallback` 后残留 tp2 租约、下一轮被自己挡住并 `terminal/failed` 误发「正处于半开恢复探测中」的问题。
  - **不变量 2 — commit 临界区原子化（唯一不可逆提交点 = 锁内 `store.save()` 成功）**：`#resumeInPlace` 在 `withEscalationChainLock` 回调内先检查 `epochStale() || signal?.aborted`（中止零内存修改）再保存 `snapshotJob` 深拷贝、mutate `#applyRunning`/follow-up、`await store.save()`。save 失败立刻 `restoreJob` 内存回滚且不提交租约；save 成功后内存与磁盘原子一致。发前/发中遇 abort 的最终语义由 r3 两阶段闭环修订（见下条）：后台发前 abort 回滚 tp1 快照并释放租约，发中 abort 保留 `resumeSendUnconfirmed:true` 交下轮核对/幂等补发，前景 abort 转 `canceling`，仅明确送达才清标志返回 `resumed`。`#spawnReplacement` 的 `spawning` 写前提交同样锁内 save + 失败快照回滚；`#failover` 去掉提交前 `job.attempts` 预增，杜绝「未落盘 tp2 + 旧 attempts」幽灵态。
  - **不变量 3 — 前景 `userAborted` 与后台 `recoveryBudgetAborted` 语义彻底解耦**：前景 `cancelOnAbort !== false && signal.aborted` 在 `#spawnReplacement` 全部 abort/await 边界（入口、锁内、save 后、目录解析后、`#spawnChild` 返回后、不确定错误查找子代理后、catch）走唯一原子 `#commitUserAbortedCancel`：恢复 follow-up 计数/历史/prompt/targetModel/requestedThinking 与 attempts，释放该 job 全部 probe 租约（含 breaker CAS 回滚）并落盘 `canceling`（晚到已创建子代理记 `childAgentId` 供对账归档），后续对账确定为 `terminal/canceled`、`notification:null`，零「子代理创建失败或中断」通知；`#failover` 前景中止同样落 `canceling`；后台预算中止（`cancelOnAbort === false`）只中止本轮、保留既有活跃/`spawning`/写前 running 状态供下轮恢复，零陈旧失败/切源落盘。`#resumeInPlace` 提交前中止零变更返回 `fallback`；提交后发前/发中窗口的最终取消/确认语义由 r3 收口（见下条）。
  - **建议-1**：`server/errors.ts` 注释、`REQUIREMENTS.md` 与本节明确真实 `@getpaseo/client@0.23.0` `DaemonConnectionError.code` 联合为 `DAEMON_CONNECTION_LOST | DAEMON_REQUEST_TIMEOUT | DAEMON_IDENTITY_MISMATCH`；代码额外匹配 `DAEMON_NOT_CONNECTED` 仅为前向兼容兜底而非 0.23.0 现行联合码。
  - **建议-2 / 先红后绿**：移除 `tests/r224-r1-rework.test.ts` 磁盘断言外层 `if (savedJob?.phase?.kind === "running")`，改为保存记录存在且 `phase.kind === "running"` 的无条件断言；新增 3 个回归（half-open 租约在 `#resumeInPlace` abort 后释放且下轮成功切 tp2；`chainLockObserver` 锁 exit 同步 abort 下内存/磁盘逐字段一致零幽灵态；前景 `userAborted` 取消 `#spawnReplacement` 持久化 canceling、对账 canceled、零失败通知）。未改生产码 `d95fdd7b` 红基线 `logs/r2-red-rework.log` **10 tests / 7 pass / 3 fail**（3 条新增均实测红、原 7 条绿）；修复后定向 `logs/r2-green-targeted.log` **10 tests / 10 pass / 0 fail**；全套门禁 `logs/r2-green-*` 见最终回报。其中锁 exit 用例已按 r3 修订为真实发前 abort 回滚 tp1 + 下轮真实切 tp2 发送（不再零发送后注入伪造 `resumeMessageId` assistant 答案）。
- **R224 r3 复审收口（`#resumeInPlace` 两阶段发送确认 + 前景取消 + 取消落盘诚实化，普通追加 1 笔提交）**：
  - **必修-1 — 两阶段提交闭环（发前窗口零发送回滚）**：`store.save()` 完成后、`send` 尚未发起前 `signal?.aborted`（含 `chainLockObserver` 锁 `exit` 边界同步 abort）明确零发送；若为后台预算中止（`cancelOnAbort === false`），不再保留未发送的 `tp2 running/resumeMessageId` 返回 `resumed`，而是回滚内存为 `prevJobSnapshot`（写前 `tp1` 快照）并 `await store.save()` 持久化恢复，同时释放并 CAS 回滚本次 half-open probe 租约（内存与 state.json 均不再保留），返回 `fallback` 让下一轮恢复干净重试；旧 `1b821055` 实测停留在未发送 tp2 状态（红）。
  - **必修-1 — 两阶段发送确认（发中窗口不确定送达）**：`running` phase 新增持久可选字段 `resumeSendUnconfirmed?: boolean`（`server/state-codec.ts` 兼容编解码，旧快照缺失默认 `false`）；`#resumeInPlace` 锁内落盘 `running` + `resumeMessageId` 时同步置 `true`；`send(resumeMessageId)` 明确成功且未 abort 后清 `false` 并 `store.save()`；若 send 在途遇后台 `signal?.aborted`，保持 `resumeSendUnconfirmed:true` 与 `resumeMessageId` 落盘、停止本轮。下一轮 `reconcile` 遇 `resumeSendUnconfirmed === true && resumeMessageId` 先查子会话时间线：已存在 `messageId === resumeMessageId` 用户消息 → 立即清 `false` 落盘并按正常对账继续；不存在且子会话 `idle` → 判定上次续跑从未送达，绝不把时间线旧 429 错误归因当前 `tp2` 或判 `all_exhausted`，用同一幂等 `resumeMessageId` 重新执行一次 `send`（成功后清 `false` 落盘），后续真实新回合输出出现后正常收敛 completed；时间线不可读或子代理仍运行中则暂缓，不误归因。测试不再注入伪造 M assistant：真实未送达时间线（仍带旧 429、无 M 用户消息）下验证下轮补发恰好一次、tp2 breaker 保持 closed、零 `all_exhausted`/父代理失败通知。
  - **必修-2 — 前景用户取消在 `#resumeInPlace` 提交后（发前/锁 exit/发中）必须转 `canceling`**：`followupJob`/前景操作的 `cancelOnAbort !== false && signal?.aborted` 命中时不再返回 `{status:"dispatched"}` 或停留 `running`；统一调用 `#commitUserAbortedCancel` 恢复 `followupCount`/`prompt`/`followupHistory`/`attempts`、释放 probe 租约、持久化 `canceling` 并记录 `childAgentId` 供对账归档/停机，`#resumeInPlace` 返回 `canceled`、`followupJob` 向上返回 `{status:"canceled"}`；下轮对账归档子代理并确定转 `terminal/canceled`、`notification:null`、父代理零失败通知（旧 `1b821055` 实测返回 `dispatched`，红）。
  - **建议-1 — 取消落盘失败绝不谎报 `canceled: true`**：`#commitUserAbortedCancel` 的 `store.save()` 抛错并回滚旧态后返回 `canceled:false`（带真实保存错误）；`#resumeInPlace`/`#failover`/`followupJob` 对 `canceled:false` 抛出明确 `failed to persist user cancellation: ...` 错误，绝不再返回成功取消；故障注入下内存/磁盘保持先前 `spawning` 快照、不出现未持久化的 canceled 假象。
  - **先红后绿**：未改生产码 `1b821055` 运行 `tests/r224-r1-rework.test.ts`，`logs/r3-red-rework.log` 实测 **13 tests / 9 pass / 4 fail**（修改后的 r2 mandatory-2/r3 pre-send 仍停留 tp2 未回滚 tp1；r3 in-flight `resumeSendUnconfirmed` 为 undefined；r3 foreground in-place send 返回 `dispatched`；r3 suggestion cancel save 失败未 reject 仍报成功取消；原 9 条绿）。修复后定向 `logs/r3-green-targeted.log` **13 tests / 13 pass / 0 fail**；全套门禁 `logs/r3-green-*` 见最终回报。
- **R224 r4 最终收口（真实 0.23.0 旧失败态同号补发 + 首回合入时间线前旧 `lastError` 守卫，普通追加 1 笔提交）**：
  - **必修-1（允许 `status:"error"` 无 `activeTurn` 立即同号补发）**：针对真实 `@getpaseo/client@0.23.0` 宿主旧 429 失败后保留 `status:"error"` + `lastError`、`applyConfig` 不清除直到新回合开始才清除的行为，`#reconcileOne` 的 `resumeSendUnconfirmed === true && resumeMessageId` 补发条件由 `status==="idle" && !activeTurn` 扩展为 `!activeTurn && (status==="idle" || status==="error")`。旧 `status:"error"` 子会话在时间线未见 `resumeMessageId` 时立即用同一幂等 `resumeMessageId` 补发一次并清 `resumeSendUnconfirmed:false` 落盘，不再每 5s 空转 defer。
  - **必修-1（补发/首次发送成功后、新回合尚未写入时间线前绝不消费旧 `lastError`）**：新增 `RESUME_FIRST_TURN_GRACE_MS = 60_000` 与 `#deferResumeAnchorPending`（不改 `job.updatedAt`，沿用 `pendingTimelineCheck:true` + `recheckAt=now+5s` + `#commitJob` 持久化）。`reconcile` 在 `error`/`closed` 与 `idle` 分支消费 `agent.lastError` 归因当前供应商前，若 `running` 态带 `resumeMessageId` 且时间线 `inspection.foundAnchor !== true` 且仍有错误文本，则在 60s 有界宽限内暂缓；超时仍无 `resumeMessageId` 则按“切源续跑后未产生新时间线条目”既有 `failed` 兜底且**绝不调用 `recordFailure` 归因 `tp2`**；时间线一旦出现 `resumeMessageId`，后续真实错误仍按既有 `error`/`idle` 逻辑照常归因当前 `tp2`。
  - **建议-1（5 类直接回归）**：`tests/r224-r1-rework.test.ts` 补齐 6 条测试锁定：① 真实 `status:"error"` + 旧 `lastError:"429..."` 立即同号补发（`recordedChildSends===1`，不永久 defer）；② 补发/首次发送成功后新回合尚未入时间线的一拍 `reconcile` 只暂缓，不误归 `tp2`/不判 `all_exhausted`/不发父代理失败通知，随后真实 assistant 输出正常 `completed`；③ 时间线预存 `resumeMessageId` 直接清 `false` 且 `recordedChildSends===0`；④ 时间线不可读 30s 暂缓与 `running`/`activeTurn` 5s 暂缓均保持 `resumeSendUnconfirmed:true`、不重发、不误归；⑤ 旧快照缺 `resumeSendUnconfirmed` 经 `state-codec.sanitizeJob` 解码默认 `false`、显式 `true` 可往返。
  - **先红后绿**：未改生产码 `30ec637e` 运行 `tests/r224-r1-rework.test.ts`，`logs/r4-red-rework.log` 实测 **19 tests / 17 pass / 2 fail**（status=error 补发旧代码走 defer changed=0 未重发；stale-error guard 旧代码误归 `tp2` changed=1；其余 4 条新增回归锁在基线即绿、原 13 条保持绿）。修复后定向 `logs/r4-green-targeted.log` **19 tests / 19 pass / 0 fail**；全套门禁 `logs/r4-green-*` 见最终回报。
- **R224 r5 状态全集穷举收口（`resumeSendUnconfirmed` 三分支完备 + 非归档 `closed` 确定性终结，普通追加 1 笔提交）**：
  - **必修-1（消灭非归档 `closed` 无出口死循环）**：`#reconcileOne` 的 `resumeSendUnconfirmed === true && resumeMessageId`（时间线无 M）分支删除无出口通用 `else`，按状态全集穷举 3 路全覆盖：① **明确活跃态**（`Boolean(agent.activeTurn) || agent.status === "running" || agent.status === "initializing"`）保持 5s 暂缓（`recheckAt = now + 5_000`），不重发、不误归；② **明确可补发静止态**（`!activeTurn && (status === "idle" || status === "error")`）立即以同一幂等 `resumeMessageId` 补发并清 `resumeSendUnconfirmed:false` 落盘；③ **其余全部非活跃停止态**（如非归档 `status === "closed"` 及任何其他非活跃停止状态，穷举兜底）确定性 `terminal/failed` 收口：先清 `resumeSendUnconfirmed:false`，`#terminateJob(status:"failed")` 持久化终态并正常通知父代理（说明续跑消息尚未送达前子会话已关闭/停止），绝不调用 `recordFailure` 把未送达/已关闭错记成 `tp2` 熔断。已归档 `archivedAt` 仍由更早的已归档 `canceled` 路径优先处理，保持不变。
  - **建议-1（3 条仓内回归）**：`tests/r224-r1-rework.test.ts` 新增：① 非归档 `status:"closed"`、`activeTurn:null`、`resumeSendUnconfirmed:true`（时间线无 M）首轮 `changed===1` 确定性 `terminal/failed`、state.json 一致、`recordedChildSends===0`、`tp2` breaker 保持 closed 且无 probe 占用、父代理收到含“续跑消息尚未送达前子会话已关闭”的通知；② 60s 首回合宽限边界：`delta=0` 与 `59_999ms` 保持 running 暂缓（`lastError:null`、`pendingTimelineCheck:true`、`recheckAt > now`、零父代理通知、`tp2` breaker closed），`delta=60_000ms` 仍无 M 时确定性 `terminal/failed`、`lastError` 含“未产生任何新时间线条目”、`tp2` breaker 仍 closed（零 `recordFailure`）、无 `all_exhausted`/“均已熔断”/“全源耗尽”误通知、磁盘 breaker 非 open；③ 时间线出现 M 锚点后的真实 429：`foundAnchor === true` 后新回合错误正常触发 `tp2` breaker `state:"open"`（`tripCount>=1`）、任务 `terminal/all_exhausted`、父代理收到含“均已熔断/限流冷却”的耗尽通知。
  - **先红后绿**：未改生产码 `bd182d42` 运行 `tests/r224-r1-rework.test.ts`，`logs/r5-red-rework.log` 实测 **22 tests / 21 pass / 1 fail**（非归档 closed 用例旧代码落入通用 else 每 5s defer、`changed=0` 未终结通知，实测红；60s 宽限边界与锚点真实 429 归因两条回归锁旧基线即绿，原 19 条保持绿）。修复后定向 `logs/r5-green-targeted.log` **22 tests / 22 pass / 0 fail**；全套门禁 `logs/r5-green-*` 见最终回报。
- **S-A5（退役 LocalDaemonClient）**：删除 `server/local-daemon.ts`、`server/local-daemon-connection.ts`、`server/ws.d.ts`；新增 `server/paseo-types.ts`（`PaseoApi` 类型取自 `@getpaseo/plugin/server`，零 `@getpaseo/client` 源码依赖）与 `server/service-paseo-adapter.ts`（薄适配宿主 `server.paseo`）。入口 `index.server.ts` 强制 `requireServicePaseo(server)` fail-closed；超时/`dispose()` 仅 abort 本轮专属 `AbortSignal` 并 reject 本次调用，绝不 dispose/close 共享 `server.paseo`；`withPaseoApi` 默认/恢复 90s 硬上限，`switchAgentModelInPlace` 默认 8s 守卫并保留 DSH06（null/空不发送 `thinkingOptionId`），统一走 0.23.0 `agents.ref(id).applyConfig({model,...})`；`reconcile` 全链路 await 边界/写状态/通知前检查 `signal?.aborted`，修复恢复超时后陈旧提交。`redactAndCapLog` 迁入 `server/log-sanitize.ts` 行为不变；`package.json` 移除 `ws`/`@getpaseo/client` 运行时依赖，`@getpaseo/plugin` 精确升至 `0.23.0`，`paseo-plugin.json` `requirements.paseo` 升至 `>=0.23.0`，锁文件同步（`@getpaseo/{client,protocol,relay}` 仅为 SDK 的 dev/peer 传递依赖）。`scripts/**` 仅更新 `scripts/ui-structure/sdk-mock.ts` 补齐 `DirectoryFieldValueSchema`（10/10 根导出，逐字对齐 `@getpaseo/protocol/provider-config` 的 discriminated union 定义）。
- **D-A8（0.23.0 `PluginHookContext` 夹具）**：13 个测试文件共 49 处 hook 调用统一补齐 `account`/`origin`（`tests/helpers.ts` 导出 `TEST_HOOK_CALLER`，`TEST_HOOK_ACCOUNT`/`TEST_HOOK_ORIGIN` 满足 0.23.0 类型）；`npm run typecheck` 由基线 49 error 降至 0 error，未删弱任何断言，未用 `as any`。
- **R224 权限与测试**：`shared/contracts.ts` 全部 18 个管理 RPC + 1 个订阅显式声明 `permissions: ["daemon.manage"]`（对齐 0.23.0 契约，不放宽权限边界）。新增/重写测试：`tests/local-daemon.test.ts`（适配层 `withPaseoApi` 超时/销毁绝不 dispose 共享 API、`switchAgentModelInPlace` 8s/DSH06）、`tests/local-daemon-ipc.test.ts`（入口缺失 `server.paseo` fail-closed、19 契约显式权限、`withPaseoApi` 超时后 reconcile 不提交陈旧完成/通知）、`tests/r224-s4-truncated-running.test.ts`（极大行 `maxBytes` 裁掉锚点但 raw 尾部 running 不误判 completed + 有界重检终态告警）。退役过时的 `local-daemon-connection.test.ts`、`fix-207c-sdk-logger.test.ts`、`fix-215b-sdk-logger-email.test.ts`（SDK logger 注入已随连接层退役；共享脱敏仍由 1,892 条向量与 `r138-d1` 覆盖），并清理 REQUIREMENTS 断链、新增 REQ-22。R219 S4 先红后绿：仓外 `logs/red-s4.log` 2 tests / 0 pass / 2 fail（旧 `timeline.ts`），修复后 `logs/green-s4.log` 2 tests / 2 pass / 0 fail。

### v0.9.21（2026-12-29）

- **R219 Wave 2A — Windows zh-CN `taskkill` 良性退出根治与 0.23.0 有界时间线翻页（目标下一版 v0.9.21；本轮仅开发测试推送分支 `feat/r219-0230-taskkill-and-pages`，不发版，版本保持 `0.9.20`、`@getpaseo/*` 0.22.4 与 `requirements.paseo >=0.22.4` 不动，49 处 0.23.0 `PluginHookContext` 夹具与 `LocalDaemonClient` 退役留待 Wave 2B）**：① **D-A7（保护类必修）**：新增 `server/taskkill.ts`。`decodeTaskkillOutput` 优先严格 UTF-8 解码原始字节，失败回退 GBK/CP936（`gbk`/`gb18030`）；`defaultIsProcessGone(pid)` 仅当零依赖 `process.kill(pid, 0)` 返回 `ESRCH` 才判定目标 PID 客观不存在（存活/`EPERM`/`EACCES`/未知错误一律 false）；`isBenignTaskkillAlreadyExitedError` 保留多语言拒绝访问/超时/非法参数/仍存活/矛盾结构化退出码 fail-closed，并对 U+FFFD 乱码、原始 `stderr` Buffer 或结构化退出码等编码受损证据，只有目标 PID 经客观 `ESRCH` 证明已退出才判良性；纯可读英文裸 `exited with code 255` 仍不被单独当作已退出证据。`managed-provider` 三处 `session.close` 失败判定（内部退役重试、宿主 close 事件、直接 send 拒绝）统一接入 liveness 并继续驱动真实 SDK 内部 `session.close` 重试退役注册表；`readableTaskkillErrorSummary` 用解码后的真实输出或显式“非 UTF-8 控制台编码无法逐字解码”标记替代 U+FFFD 并保留结构退出码，经既有脱敏链后用于日志与宿主错误，真实失败仍显式 `request.failed`。`dsh-launcher` 生成体内的自有 `taskkill.exe` 调用改用 `encoding:"buffer"`，内嵌零依赖 GBK 解码与 `ESRCH` 判定，仅允许码且目标 PID 已消失才抑制良性失败，真实失败输出可读脱敏摘要。② **D-A9 / S-A6（0.23.0 有界时间线翻页）**：`server/timeline.ts` 以窄结构化类型零 `any` 适配 0.22.4 TypeScript 编译并探测运行时 `handle.timeline.pages`；存在时使用 `pages({direction:"tail",limit:200,wholeTurns:true,signal,timeoutMs})` 从尾页向前累积整页，直到覆盖提示锚点与目标回合起点、`hasOlder===false` 或命中显式保护上限（`maxEntries` 默认 2000、`maxBytes` 默认 8 MiB、`timeoutMs`、`maxPages` 默认 64），仅保留最新后缀并在超限时返回 `truncated:true` 与 `truncationReason`；截断不完整切片判 `defer` 且 `isPureToolTurn=false`，绝不静默伪装“无文本摘要”的完成或误判正常完成为失败，`AbortSignal` 取消抛 `AbortError` 并停止后续请求。无 `pages()` 的 0.22.4 旧宿主平滑回退单次 `refetch({direction:"tail",limit:200,wholeTurns:true})`，删除无效 `limit:20 -> 80` 魔法分支；`#timelineTail` 改用 `readLatestTimelineTailPage` 仅取最新首页与最新行不盲翻旧历史；`engine` 对正常完成但受上限截断且尾部无未恢复错误的回合以显式截断备注完成。③ **先红后绿**：`tests/r219-d-a7-taskkill-encoding.test.ts`（6 例）与 `tests/r219-d-a9-timeline-pages.test.ts`（7 例）在未改生产码的 `71f5d235` 基线实测 **13 tests / 0 pass / 13 fail**（仓外 `logs/red-unit.log`），修复后 **13 tests / 13 pass / 0 fail**（仓外 `logs/green-unit.log`）。详见 `REQUIREMENTS.md` REQ-21。

- **R219 R1 跨机终审退回快修（M1 必修 + S1/O1 加固；基于 `1745f4fe` 普通追加，不发版、版本保持 `0.9.20`、不打 tag、不推 main，`scripts/**`/`package-lock.json` 零改动）**：① **M1**：公司-笔记本 `246553b8` 检出 3 个既有 R138 测试文件硬编码假 PID `4321` 未注入探针，审查主机该 PID 恰为存活 `msedgewebview2` 致默认真实探针 fail-closed 5 条失败；仅在 `tests/r138-d2-taskkill-close.test.ts`、`tests/r138-r2-d2-predicate-log.test.ts`、`tests/r138-r3-f1-out-of-band-close.test.ts` 的 `makeR138Provider` 夹具注入 `extra: { taskkillProcessGoneProbe: () => true }`，既有断言零删改，生产默认仍真实 `process.kill(pid,0)`；`tests/r219-d-a7-taskkill-encoding.test.ts` 新增 `process.pid` 存活对抗守卫（默认探针 fail-closed，注入 gone 探针正常通过，含 provider 集成）。② **S1**：`server/taskkill.ts` 在 liveness 模式解析不到合法正整数 PID（缺失/0/负数/非数字/超上限）时移除 `pid===null && known128` 宽放逃生分支，结构化 `128`/`ESRCH` 不再无 ESRCH 证明误吞；仅保留显式可读中/英文良性原文匹配。③ **O1**：`server/timeline.ts` 新增 `mergeTimelineTailEntries` 跨页按 `seqStart/seqEnd`（无序号用 `turnId+JSON` 稳定键）显式去重、较新页覆盖重叠旧页值，并按 seq 单调升序排序，不再依赖上游页零重叠/有序。④ **红绿证据**：未改生产码 `1745f4fe` 上先补 S1/`process.pid`/O1 回归，`logs/r1-red.log` **16 tests / 14 pass / 2 fail**；修复后 `logs/r1-green.log` **16 tests / 16 pass / 0 fail**，3 个既有 R138 文件定向 **7/7 pass**；其余门禁与推送回读见最终回报。

- **R219 R2 集中快修（M2 必修 + S2 建议收口；基于 `02a76f90` 普通追加，不发版、版本保持 `0.9.20`、不打 tag、不推 main，`package.json`/`package-lock.json`/`paseo-plugin.json`/`scripts/**`/`shared/**` 相对 `71f5d235` 零改动，不动无关 R96H 计时测试）**：① **M2**：`tests/r138-harness.ts::waitForFileRemoved` 对 Windows 删除挂起/文件锁瞬态 `EPERM`（errno `-4048`）/`EACCES`/`EBUSY` 在既定 `timeoutMs` 窗口内继续轮询重试，仅观察到 `ENOENT` 才成功；整窗持续锁定或文件仍在则抛出明确含 `timed out`、最后 errno 码与目标路径的超时失败，其他错误立即重抛；新增可选 `readProbe` 仅用于确定性测试注入（默认真实 `readFile`，既有调用不变）。新增 `tests/r219-r2-regressions.test.ts` 两条 M2 单测：正例连续 2 次 `EPERM(-4048)` 后 `ENOENT` 通过；负例持续 `EPERM` 整窗 reject 且消息含 `EPERM` 与路径。② **S2**：核查既有 reconcile/truncated 测试无相反契约（既有 `running tool call` 本就保守 `defer`）；`AttemptTimelineInspection` 新增 `hasRunningToolCall`，`engine` 的 `handleTurnAfter` 仅在 `truncated && !hasRunningToolCall` 时以截断说明完成，`reconcile` idle 对 `truncated && hasRunningToolCall` 不标 completed/failed，改 `#deferJob(now+60_000)` 保持 `running` 待核实并保留未来 recheck，不提前发完成通知；新增 2000 行截断尾部 running tool 的引擎对账回归。③ **红绿证据**：未改生产码 `02a76f90` 上 `logs/r2-red.log` **3 tests / 0 pass / 3 fail**（M2 正/负例与 S2 全红），修复后 `logs/r2-green.log` **3 tests / 3 pass / 0 fail**；R138 D2 定向连续 10 次见 `logs/r2-r138-10x.log`，完整 `npm test` 连续 2 轮与全套门禁结果见最终回报。

### v0.9.20（2026-12-29）

- **R132 共享脱敏母版 a9fc4d76 与发布门禁模板同步（个人隔离空间，仓外独立 worktree `artifacts/work-r132-master-sync/dsh-orchestrator`，分支 `chore/r132-master-sync-a9fc4d76` 基于 `origin/main` `a84bafc3dac0f26c0610e9b139edfa3a5f371cdc`，版本保持 `0.9.19`，不升版本号、不发版，仅推功能分支）**：经母仓 `node scripts/sync-gates.mjs --apply --repos dsh-orchestrator` 精准同步本仓对应 10 个模板副本（哈希口径统一为 LF 规范 Git blob SHA-256，旧侧按基线 `HEAD` tracked blob 复算）：`shared/private-text-redaction.ts` 287,019 B / `b3781963ebe1a7f1499e0ac3f20822ee302c7f64422faff2eb8635321c5b7646` → 300,767 B / `a9fc4d76ec8c6a8d0a1c81df5b0ec013699f26c8ef592fbf18f6aaaddda42379`（R142 v11 跨行裸 authority/@ 结构化脱敏；导出名集合仍 19 个）；`scripts/release.mjs` 22,541 B / `e9030585addf208c9697b5cc21351a64438b8be6285352a2e2c8894af4ad9ccb` → 23,292 B / `039d998e3918301e395c1660776ef9efe9f75b5648df0f81342764173b38c87e`，`scripts/release-selftest.mjs` 35,833 B / `23353302b15008be1c13ee1ec34a5a3ebb95c3febaa7385b337a4be484e162d6` → 43,247 B / `7fa0a3807f2b742416d2c3de4bfd6e40562471b4d1487506922593d42dd309f6`（旧副本经核实为上一代已批准模板的旧版本，非本地定制）。`tests/fixtures/path-redaction-vectors.json` 保持 619,511 B / `32d41b4f0b0aaafaa7ffbdff4da8b608f526ac70a7a36cb358a4187ab6884264`（1,892 条），`server/local-daemon-connection.ts` 与五个门禁脚本原已与现行模板一致，Git canonical 无 diff（apply 仅统一工作树 LF）。新母版导出名/签名对 `server/log-sanitize.ts`、`server/engine.ts`、`server/model-fetcher.ts`、`server/state-store.ts` 等全部调用点成立，生产业务源码零适配，零既有测试改动（既有向量/脱敏回归断言全部原样通过）。脱敏运行时行为随母版收紧，`release.mjs`/`release-selftest.mjs` 仅发布工具链升级，需随下一次正式发版生效；`sync-gates --check` PASS，官方门禁与 release 目标树模拟结果见仓外报告 `artifacts/work-r132-master-sync/REPORT.md`。

### v0.9.19（2026-12-28）

- **R200 返工 #1 A3 — `clear-breaker` 按供应商精确清理与能力声明（分支 `feat/r200-clear-by-supplier`，从 v0.9.18 `b4158350` 拉出，目标版本 v0.9.19，不发布 tag）**：`shared/contracts.ts` 为 `clear-breaker` 增加可选 `supplierId`（去首尾空白、非空），`server/engine.ts` 在持久化熔断键清理时按规范化供应商名（`entry.supplier.trim().toLowerCase()`）过滤，只清 `candidate.modelId` 属于该供应商的条目；同时传 `modelId` 与 `supplierId` 时取交集，两者都不传保持原全量兼容，其他供应商的熔断条目保持不变。新增只读能力 RPC `dsh-orchestrator.get-capabilities`（strict `{}` → `{ clearBreakerBySupplier: true }`），供控制面在发定向 `{ supplierId }` 前确认；不修改既有 facts/snapshot 输出形状。新增先红后绿引擎用例覆盖定向清理、交集与跨供应商隔离，并同步 package/lock/version/plugin 描述至 0.9.19；全量门禁（typecheck、build:check、managed-install、真实 Edge、check-requirements、check-docs、check-log-sanitize）在本分支复跑通过。未调用真实 clear-breaker，真实多机滚动升级留待复审。

### v0.9.18（2026-12-28）

- **R200 最后必修 — 非 OpenAI 本地真实路由不得被代理注入 Bearer（2026-12-28，追加于 `ae7fa3f` 后，仅推 `feat/r200-dsh-health-probe`，不改版本、不发版）**：复审发现共享 `resolveLocalSessionRoutes` 对所有本地 profile 解析 `apiKeyEnv`/字面 `apiKey` 并写入 rich `UpstreamRouteConfig.apiKey`，真实 overlay 将其交给 `LocalUpstreamProxy` 后，代理对 `api: anthropic-messages` 等非 OpenAI 路由额外强制 `Authorization: Bearer`，改变基线 `b56f65ae` 的下游请求（旧行为只把 baseUrl 交给代理，DSH 子进程自带的 `x-api-key` 原样透传、无 Authorization）。根因修复在共享解释器：只有 `api` 为空/默认或 `openai-completions` 才解析凭据、头并允许无自定义 Authorization 时由代理注入 Bearer；其他协议路由仅保留 `{baseUrl}`，不解析、不 pin、不注入 Bearer，也不在代理注入处按协议打特判；受管供应商行为不变。新增两条差分回归：非 OpenAI 本地 env/literal 真实路由上游 `authorization` 仍为 `undefined`、native `x-api-key`/`anthropic-version` 原样保留且 route 仅 baseUrl（修复前红：实际收到 `Bearer <合成 env key>`）；openai-completions 本地与受管路由仍强制注入对应存储/env Bearer（不回退）。修复后 7/7 差分绿，R200 39 例与全量门禁见最终报告。

- **R200 阶段 1 返工（数据面健康探针与供应商故障事实，2026-12-28，基线 `b56f65ae` / v0.9.17，仅推 `feat/r200-dsh-health-probe`，不改版本号、不发版、不调用真实供应商推理）**：按主控 `DESIGN-r200-s1-amend.md` 与跨机审查 `REVIEW-r200-stage1.md` 修正 v9 设计层缺陷。① **探针改为本机 `LocalUpstreamProxy` 的普通客户端**：不再自建上游请求/凭据/头/分类；经 `resolveManagedSessionRoutes`/`resolveLocalSessionRoutes`（真实 overlay 与探针共用的唯一路由解释器）仅为目标供应商构造路由，以临时 routeToken + 合成 sessionId 注册并在 `finally` 注销；发送与真实 dsh 0.3.0-rc.4 捕获一致的流式 `POST /chat/completions`（捕获固定客户端头、`stream:true`、`stream_options.include_usage`、`store:false`、`max_completion_tokens:16`、最小 user 文本块），完整消费响应，15s 总超时，遵守取消/dispose。结果只读取代理在本次探针开始后新增的事实（`getSupplierObservation` 的 revision/lastOutcome）：成功且之后无失败→`available`；失败按代理记录映射 `quota_exhausted`/`non_quota`；HTTP 400 none/无法证明的 2xx→`probe_protocol_error`；本地超时/本地取消不伪造事实。保留 canonical 单飞、10s force 缓存节流、结果脱敏≤300、调度模型选择（显式 `modelName` 优先）。单飞 AbortSignal 改为按等待者引用计数：单个等待者取消只拒绝自身，最后等待者取消或 dispose 才中止共享上游请求。② **代理自身成功/失败判定修复**：`upstream-proxy.ts` 导出唯一 `classifyUpstreamResponseOutcome`，流式与非流式共用：SSE 必须正常结束且收到 `[DONE]` 或正常 `finish_reason`，全程无错误/畸形帧；`event:error` 非 JSON/JSON 原始值数据、SSE 流内错误负载、非 JSON 文本/HTML/空/截断的 2xx 均不更新 `lastSuccessAt`；非 JSON 媒体类型 2xx 仍按统一包络判定（`text/plain`/HTML 中的 JSON quota/rate 错误包络按结构化分类记故障）；非 SSE 2xx 只有完整有界且合法 JSON 对象/数组非错误包络才算成功。传输失败仍强制 `supplier_unavailable`、`httpStatus:null`，`none` 不记事实；`getActivePinnedSecrets` 继续钉住秘密头及裸 Bearer 令牌。③ **路由/凭据唯一权威**：`resolveManagedSessionRoutes` 供 `buildManagedSessionPatchOverlay` 与探针共用（存储 Key > 自定义 Authorization > `apiKeyEnv`；apiKeyEnv/apiKey 无自定义认证时由代理注入 Bearer；env 读取 `.credentials.yaml` refs 优先于调用环境并加入 pinned secrets）；`resolveLocalSessionRoutes` 供 `buildSessionPatchOverlay` 与探针共用（本地 profile 自定义头/凭据、仅支持 `openai-completions` 探针，其余协议 `config_error`；受管模式启用时不回退同名本地路由，无激活受管时按真实本地回退）；两真实 overlay 调用传入有效 dshHome 与合并 launch env。④ **文档/测试同步**：删除不合仓库约定的根 `CHANGELOG.md`，变更记入本处 `### Unreleased`；`REQUIREMENTS.md` REQ-20 与变更记录同步修正；`tests/review-106-d7.test.ts` 顶栏日期改为合法日历格式断言（不再硬编码可变日期）。新增差分契约测试（真实 overlay 路由 vs 探针上游客户端逐字段相等，覆盖 stored key、`apiKeyEnv`+自定义 Authorization 优先级、env-only、非托管本地路由、HOP 剥离、非 OpenAI 拒绝）、代理流式/非 JSON 假 200/SSE 错误帧回归、探针旧 12 例映射与新行为（不可证明 2xx、按等待者取消、流式失败不再被非流式探针清故障、本地受管禁用回退）；红基线 43 tests / 16 pass / 27 fail，修复后全绿，全量门禁见交付报告与仓库外 `logs/green-verify-rework.log`。

### v0.9.17（2026-12-27）

- **R141 r15 共享脱敏母版与发布门禁同步（派单 242-R141，独立分支 `chore/r141-sync-gates` 基于 `main` `5ebbe965`，2026-12-27，不升版本号、不发版；现行口径取代此前 R98）**：经母仓 `node scripts/sync-gates.mjs --apply --repos dsh-orchestrator` 精准同步，`shared/private-text-redaction.ts` 对齐 R141 r15 晋升母版（`8f8986c1`，LF 287,019 B，SHA-256 `b3781963ebe1a7f1499e0ac3f20822ee302c7f64422faff2eb8635321c5b7646`），修复 URL 密码脱敏泄漏等；`tests/fixtures/path-redaction-vectors.json` 对齐统一向量 1,892 条（LF 619,511 B，SHA-256 `32d41b4f0b0aaafaa7ffbdff4da8b608f526ac70a7a36cb358a4187ab6884264`）；`scripts/release.mjs`（22,541 B，SHA-256 `e9030585addf208c9697b5cc21351a64438b8be6285352a2e2c8894af4ad9ccb`）与 `scripts/release-selftest.mjs`（35,833 B，SHA-256 `23353302b15008be1c13ee1ec34a5a3ebb95c3febaa7385b337a4be484e162d6`）同步到 `8f8986c1` 模板（发布脚本补齐目标版本树检查等发布前校验）。`server/engine.ts`、`server/log-sanitize.ts`、`server/model-fetcher.ts`、`server/state-store.ts`、`server/local-daemon-connection.ts` 等运行时出口继续委托共享母版，行为随母版收紧，需随下一次正式发版生效；业务源码零改动。

### v0.9.16（2026-12-26）

- **242-DO / R138 r3 最终 0/0/0 收口（2026-12-26，家-pc，父提交 `9c51d935`，严格追加单笔提交不 amend/rebase；分支 `feat/r138-242-audit-fixes`，版本保持 `0.9.15`，受保护文件/共享母版/560 向量零 diff，仅推功能分支，不发版/不重载线上插件/不重启 Paseo，报告日志不入 Git）**：按公司-笔记本跨机复审 `242-DO-r138-rev` 对 r2 的结论（必修 0、5/5 变异全杀、2554+21+33+20 全绿；修复引入 1 项 F1 + 建议 2 项）先红后绿清零 3 项。① **F1（修复引入）out-of-band 0ms 退休窗口挂起原宿主 close**：`server/managed-provider.ts` `CloseRetireState` 新增 `hostCompleted` 单次闩锁与 `completeRetireHostCloseOnce`；`confirmGenerationClosed` 在转发本次终态/释放 pins 后若存在待退役状态则单次补齐原宿主 `requestId` 的 `request.completed`（不重复/不合成 `session.closed`），`retryRequestId===null` 时立即清 timer/移除状态；重试已发出时亦立即完成并保留内部 owner 吞掉迟到内部 completed/failed（`onCloseRetireFailure`/`failSdkCloseRetire` 对 `hostCompleted` 静默清理）。测试 fake 新增 `afterCloseFailure` 同步钩子，`tests/r138-r3-f1-out-of-band-close.test.ts` 两例分别在首次失败 emit 后、0ms timer 前注入 out-of-band `session.runtime_failed`/`session.closed`：r2 两例均等待原 close completed 超时红；r3 两例 `closeAttempts()===1`、零内部 retry 发送、原 completed 恰一次、无 failed、closed 不重复、pins/proxy 释放绿。② **建议1 D1 容器凭据值**：`server/log-sanitize.ts` `CREDENTIAL_VALUE_SKIP_RE` 增 `()[]{}<>`，新增 `COOKIE_HEADER_CONTINUATION_RE`（Cookie/Set-Cookie 同行 `;` 续项）与 `CREDENTIAL_JSON_ARRAY_PREFIX_RE`（凭据键 JSON 数组任意元素）；`password=(ERR_INVALID_ARG_TYPE)`、`token=[ERR_INVALID_ARG_TYPE]`、`secret={ERR_INVALID_URL}`、`Cookie: a=1; session=ERR_INVALID_ARG_TYPE`、`{"password":["ERR_INVALID_ARG_TYPE"]}`、`{"token":["first-value","ERR_INVALID_URL"]}` 等零回填；合法诊断/JSON code 对照保留。`tests/r138-r3-d1-credential-containers.test.ts` r2 红 → r3 绿。③ **建议2 auto-close 通用失败告警 `[object Object]`**：`managed-provider.ts` `errorMessage` 统一改经 `providerErrorReasonText` + `redactSessionErrorText`，`attemptAutoClose` 重试耗尽告警改用结构化脱敏 `msg` 再 `oneLine(sanitizeLogText(...))`；所有既有日志/错误出口不再 object 字符串化。`tests/r138-r3-auto-close-log.test.ts` 以普通结构化 ProviderError 持续拒绝耗尽既有退避：r2 捕获 `...: [object Object]` 红 → r3 含真实 message 与 code 绿。④ **验证**：洁净 `9c51d935` 红基线 4 tests / 0 pass / 4 fail（`logs/red-baseline-r3.log`）；r1+r2+r3+R96 定向 29/29 pass（`logs/green-after-r3.log`）；`REQUIREMENTS.md` 新增 REQ-19 与 4 条新绑定（保留 REQ-17/18 历史）；全套 `typecheck`/`build:check`/`npm test`/5 个 check 脚本最终全绿，详见 `report-242-DO-r138-r3.md`。

- **242-DO / R138 r2 集中返工（2026-12-26，家-pc，父提交 `f16e1e4b`，严格追加提交不 amend/rebase；分支 `feat/r138-242-audit-fixes`，版本保持 `0.9.15`，受保护文件零 diff，不安装/重载线上插件不重启 Paseo，报告日志不入 Git）**：按公司-笔记本 `242-DO-r138-rev` 打回裁决先红后绿收口 5 项。① **D4 提前释放旧密钥（必修安全）**：`server/managed-provider.ts` `cleanupOpenFailure` 仅 `!deferEphemeralCleanup` 且失败日志后释放 pinned secrets；已 dispatch 的开预算超时保留旧 key/旧秘密头直到 `startAutoClose` 经真实 `session.closed`/迟到 `session.runtime_failed` 确认终止并转发事件后释放；`abortClosedOpen`/`retireUnconfirmedAutoClose` 未确认路径转 `pendingSecretReleaseRecords` 由迟到 `session.closed` 或 `close()` 释放，迟到 runtime_failed 全程 `[REDACTED]` 零旧值且最终无残留。② **D2 内层 SDK 会话退役（修复引入高功能）**：`managed-provider.ts` 良性 `owner.kind === "close"` 不再只清 wrapper 合成成功，而是保留原 host close pending，向同一 inner 发起有界内部 `session.close` 重试（`dsh-orch-retire-close-*`，退避 `[0,15,30,60,120,250]`ms），仅当真实 `@getpaseo/plugin@0.22.4` `state.retireSession` 删除 `state.sessions` 并依次发 `session.closed`/内部 `request.completed` 后才正规确认并向宿主转发一次 `session.closed` 与原 requestId `request.completed`；内部事件全吞、非良性/耗尽显式失败、`close()` 清理定时器状态；测试改用忠实 `makeFaithfulSdkInner`（真实注册表、`Session already exists`/`Unknown session`、失败保留注册），正例断言同 inner 同 id 立即重开成功。③ **D2 判定 fail-closed（修复引入中安全）**：`isBenignTaskkillAlreadyExitedError` 强制 `taskkill(.exe)` 上下文 + 精确英文/中文 PID 不存在或 no-running-instance 语义（或已知退出码128且无其他错误体），结构 code 仅 {128,255,"ESRCH"}，裸/结构化255不单独接受，多语言拒绝访问/Invalid argument/option/超时/仍存活/脱离 taskkill 的 not-found/`Session process not found` code1/矛盾 code 一律 false。④ **D2 日志 reason（修复引入低）**：导出 `providerErrorReasonText` 提取普通 `ProviderError` message/code/diagnostic/stderr，经 `sanitizedErrorReason` 脱敏单行，收敛 info 与失败 warn 不再 `[object Object]`。⑤ **D1 回填边界（建议）**：`preserveDiagnosticCodes` 仅回填独立诊断 token 且排除凭据键（api-key/password/token/secret/authorization/cookie 等）`=`/`:` 值段、Bearer/Basic scheme 与嵌套 Cookie/JSON 凭据容器；`x-api-key: ERR_INVALID_ARG_TYPE`、`password=EACCES` 等凭据值段零回填，`[ERR_HTTP_HEADERS_SENT]`/`code: ERR_INVALID_URL`/`errno=ENOENT` 等合法诊断上下文保留。⑥ **验证**：新增 `tests/r138-r2-d1-diagnostic-context.test.ts`（2 例）、`tests/r138-r2-d2-predicate-log.test.ts`（2 例）、`tests/r138-r2-d4-pinned-release.test.ts`（1 例），强化 `tests/r138-harness.ts` 与 `tests/r138-d2-taskkill-close.test.ts`（3 例忠实 fake/退役/重开/负例）；洁净 `f16e1e4b` 红基线 8 tests / 1 pass / 7 fail，修复后 r1+r2 定向 25/25 pass；`REQUIREMENTS.md` 新增 REQ-18 与 5 条新绑定并保留 REQ-17/r1 历史；全套门禁结果见报告 `report-242-DO-r138-r2.md`。

- **242-DO / R138 全量深审 5 项根治（2026-12-26，家-pc，基线 `cd756156` / v0.9.15，仅推 `feat/r138-242-audit-fixes`，版本保持 `0.9.15`，不安装/重载线上插件、不重启 Paseo，报告日志不入 Git）**：① **D1 必修安全凭据回捞**：`server/log-sanitize.ts` `preserveDiagnosticCodes` 不再从 raw 自由文本回捞任意 `ERR_*`，改为静态标准诊断码白名单（Node 24 内置 `ERR_*` 302 个 + errno 闭集）；结构化 `Error.code` 仅精确白名单值可补回；日志/RPC/显示/托管错误统一漏斗全绿，`ERR_SK_...` 形态密钥、Bearer 内嵌 `ERR_...`、高熵 `ERR_...`、`sk-ERR_...` 凭据零回捞，`ERR_HTTP_HEADERS_SENT`/`ERR_INVALID_URL`/`ENOENT` 等标准码保留。② **D2 taskkill exit 255**：`server/managed-provider.ts` 导出 `isBenignTaskkillAlreadyExitedError`，仅在 `owner.kind === "close"` 且明确 taskkill 退出码 255/目标进程不存在/无运行实例、同时排除权限拒绝（Access is denied/ERROR_ACCESS_DENIED/EPERM/EACCES）、超时/被杀、仍存活及其他退出码时归一为已关闭：合成 `session.closed`、完成宿主关闭请求、注销代理路由、删除补丁、调度临时清理并释放钉住密钥；所有负例保留 `request.failed`、脱敏单行告警与重试资源。③ **D3 短前缀/重叠密钥脱敏**：`server/model-fetcher.ts` 新增 `replaceKnownSecrets` 区间并集确定性替换并被 `redactSecretFromError`、`sanitizeTruncatedErrorBody` 共用，短密钥 `sk-1234` 不再先吃掉长密钥前缀留下 `567890abcdef`，部分重叠密钥整段覆盖，顺序/重复项无关且占位符不重扫。④ **D4 轮换/清除后活动路由钉住旧密钥**：`server/supplier-store.ts` 新增引用计数 `retainPinnedSecrets`/`getPinnedSecretsSnapshot`/`getRedactionSecretsSnapshot`；`server/dsh-patch.ts` 托管 overlay 返回 `pinnedSecrets`（API Key 与秘密头值仅内存）；`server/upstream-proxy.ts` 新增 `getActivePinnedSecrets` 按活动路由表聚合并在默认服务器错误告警中使用；`server/managed-provider.ts` 脱敏集 = 当前 store ∪ store 钉住旧密钥 ∪ proxy 活动路由密钥，路由注册后 retain、在 confirmGenerationClosed/cleanupOpenFailure/abortClosedOpen/retireUnconfirmedAutoClose/close 的最终错误或日志出口之后幂等 release：活动路由存续期间旧密钥/旧秘密头全程脱敏，全部路由关闭后不累积。⑤ **D5 对齐真实 SDK `warmProbe`**：`tests/r96-prewarm.test.ts` R96-B7/B8 以 `makeFaithfulWarmProbeInner` 建模已安装 `@getpaseo/plugin@0.22.4` 的独立 probe runtime、5000ms 空闲仅回收 probe、probe emit noop 不外抛、`session.open` 先 discard 再起新 runtime、外层逻辑连接保持可用，既有断言不削弱并补齐 probe 精确一次回收/丢弃。⑥ **验证**：D1–D4 新增 `tests/r138-d1-diagnostic-codes.test.ts`、`tests/r138-d2-taskkill-close.test.ts`、`tests/r138-d3-known-secret-overlap.test.ts`、`tests/r138-d4-pinned-secrets.test.ts`（共享 `tests/r138-harness.ts`）在未修改生产代码基线 `cd75615` 先红 **12 tests / 0 pass / 12 fail**，修复后定向 **12/12 pass**；D5 仅测试替身对齐，旧/新替身在基线生产代码均 8/8 pass；`REQUIREMENTS.md` 新增 REQ-17 与 14 条专项绑定并记录变更，`npm run typecheck`、`npm run build:check`、`npm test`、全部 `scripts/check-*.mjs` 门禁实测结果见家-pc 报告 `report-242-DO-r138.md`；未改版本号/锁文件/`paseo-plugin.json`/共享母版/脱敏向量，未动 main/dev/tag。

### v0.9.15（2026-12-25）

- **R98 终审共享私有文本脱敏母版同步（派单 240-H-r4 / R116，2026-12-25，随 v0.9.15 发布）**：R116 获家-pc 240-F3 r5 终核正式放行并以 ff-only 合入 `dev` 后，经母仓 `node scripts/sync-gates.mjs --apply --repos dsh-orchestrator` 仅同步本仓，`shared/private-text-redaction.ts` 对齐经 240-H2 独立终审与 R90 原子晋升的 R98 终审权威母版 **`28e5cc78f501d966bc3b5d29b51a0e6f54c498c1de214569d187a5075fa91c0f`**（`28e5cc78…`，190,312 B）；`tests/fixtures/path-redaction-vectors.json` 保持 560 条向量（SHA-256 `dcb110af…`）。`sync-gates --check --repos dsh-orchestrator` PASS：1 repo aligned。当前现时态共享母版即上述 R98 字节版（取代历史 R76 `8d87cd82…` / 140,098 B）；本仓实际仅共享运行时模块变更（+1140/-127），业务生产代码与既有测试零改动，隐私默认零放宽。R116 的 F-01/F-02 修复、r2/r3/r4 补修、23 例专项回归与成功交付摘要原样语义全部保持。同步适配一条旧SDK logger字面期望：`tests/fix-215b-sdk-logger-email.test.ts:421` 纯消息模式尾部 `{}` 按 R98 新契约并入合法路径占位符，期望由 `[sdk:error] diagnostic probe ${expected} {}` 更新为 `[sdk:error] diagnostic probe ${expected}`；对象参数模式断言、全部隐私零泄露断言与 R116 成功交付摘要原样语义均未改动。

- **240-DO-r116（v0.9.14 终审 F-01/F-02 必修 + 历史标注 + r2 复审补修；版本号保持 `0.9.14`，不推 dev/main、不打 tag、不重载插件）**：
  - **F-01 并发升级单飞与 `replacedBy` 复合原子性**：`server/engine.ts` 新增按升级链根任务（`job.escalation?.fromJobId ?? job.jobId`）串行化的链互斥 `#withEscalationChainLock`。升级重试在源任务 `#withJobLock`、链互斥与 `#admit` selection lock 下重新核验并标记旧从未运行尝试 `replacedBy`；旧尝试 `followupJob` 在每个关键 `await`（模型目录、强制刷新、子代理 refresh、时间线尾、每次准入）之后从实时 `StateStore` 重读复验 `replacedBy` 与终态，并在 `#admit` 的 selection lock 内增加 `preGuard` 原子复验后再允许预留名额/探针；真正置 `spawning`/`running` 的复活提交（`#spawnReplacement` / `#resumeInPlace`）在链互斥内同步复验当前记录后才落状态。重试失败时移除新任务与回滚标记在同一链临界区完成并带 CAS 防误删他人标记。确定性交错回归：并发触发失败旧尝试 followup × 升级重试时只有一方成功、`runningEscalations <= 1`、不存在 `running/spawning + replacedBy` 撕裂态；先提交的 followup 保持旧任务运行且无标记，后到重试被条件 e 拒绝。
  - **F-02 错误出口统一共享凭据脱敏**：`server/engine.ts`、`server/state-store.ts` 及相邻错误汇总出口（`server/models.ts` 的 `catalog.error`/`discoveryError` 链、`server/managed-provider.ts` 的时间线错误项 `message`/失败工具错误字段、`server/settings-gate.ts`）统一经既有共享漏斗（`sanitizeDisplayText` / `sanitizeLogText` → `redactPrivateText` mode `all`，覆盖 `sk-` 形状密钥、Bearer 令牌、URL userinfo、邮箱、绝对路径），先脱敏后按既有 500 字帽截断；分类用的原始错误只保留局部临时变量（`rawErrorMessage`/`classifyErrorMessage`），不再作为持久化/通知/展示输入。`job.lastError`、失败/耗尽/取消/异常终态通知的 `notification.text` 与其 `lastError`/`notificationError` 错误字段、用户通知正文、`buildSnapshot` 的 `recentJobs`/`suppliers`、熔断账本 `breaker.lastError`、`StateStore.load` 读取历史明文错误字段（并在加载时净化回写）均以 `[REDACTED]`/`[邮箱已隐藏]`/`[路径已隐藏]` 等占位符呈现，真实凭据零明文泄露；**正常 `completed` 成功交付摘要（`notification.text` / 子代理输出摘要）不是错误文本，保持业务路径、邮箱与正文原样，不在脱敏范围**；未改动 `shared/private-text-redaction.ts` 与共享向量。
  - **S-01 历史口径与验收同步**：本文件 v0.9.13 的 DSH-03 历史「零空闲/不后台预热」条目补注已被 R96-B / 方案 B 取代；`REQUIREMENTS.md` 顶部与 `## 需求变更记录` 记录 R116，并新增 REQ-16 验收条目与 6 条专项测试绑定。新增 `tests/review-116-f01.test.ts`（2 例）与 `tests/review-116-f02.test.ts`（4 例）：基线 `02fe78c` 上 F-01 1 pass / 1 fail（`runningEscalations=2 oldPhase=running oldReplacedBy=<newJobId> torn=1 created=4`），F-02 0 pass / 4 fail（`job.lastError`/`breaker.lastError`/加载结果/账本明文泄露）；修复后 6/6 全绿。
  - **R2 复审补修（基于 `644d9b2` 追加提交，版本号保持 `0.9.14`）**：① **R2-F01**：`server/managed-provider.ts` 的 `sanitizeProviderEventForHost` 新增 `session.notice` 分支，对 `notice` 的 `title`/`description`/`message` 及任意嵌套附属文本字段做有界递归净化（`redactSessionErrorText` 动态供应商密钥 + 共享 mode=all），保留 `id`/`severity`/`dismissed` 等结构字段与非字符串元数据，返回新对象不修改内层 notice；警告与错误告警同样受护，干净 info 通知原样透传。② **R2-F02**：失败 `tool_call.error` 任意 `JsonValue` 递归净化所有字符串叶子（`content[]`、`stderr`、`stdout`、`stack`、`details`、嵌套数组等），深度上限 32、节点预算 4096、字符串预算 256KiB，循环引用→`[Circular]`、超限→`[REDACTED]` 失败关闭，数字/布尔/null 等非字符串原样保留；同步净化 failed `tool_call.detail` 的原始输出字段（`shell.output`、`worktree_setup`/`sub_agent` 的 `log` 及命令日志、`plain_text.text`、`fetch.result`、`unknown.output`），正常 user/assistant/reasoning 内容不动。③ **R2-REG-01**：`engine.ts` `#terminateJob` 仅对非 `completed` 错误/失败/耗尽/取消通知脱敏，`completed` 成功交付摘要（子代理最终输出）逐字保留；`state-store.ts` `load()` 不再净化/回写 `completed` 待发成功通知 `notification.text`，仅净化错误字段（其 `lastError`/`notificationError`/`lastError` 与失败类通知照旧）。④ **S-01/O-01/M3/M6**：`engine.ts` 抽出导出 `KeyedSerialLock`（严格 FIFO 同键异步互斥、异常释放、`drain()`）并保留 `#withEscalationChainLock`；新增可选 `chainLockObserver` 诊断观察点，测试确认升级重试准入与 followup 复活提交都经过链锁（旁路变异 M3 会失败）且锁本身同键串行；`managed-provider.ts` `status()` catch 诊断与 `settings-gate.ts` `#applyInvalid`（refresh 与 subscribe）纳入 `sanitizeDisplayText` 显示漏斗。新增 `tests/review-116-r2.test.ts`（6 例）与 `tests/review-116-r2-lock.test.ts`（2 例）：基线 `644d9b2` 实测 8 tests / 1 pass / 7 fail（`session.notice` 与嵌套工具错误明文、循环/深嵌套/巨型错误负载失败、成功交付被改写为 `~`/`[路径已隐藏]`/`[邮箱已隐藏]`、`status` 诊断明文、链锁观察点无事件且无 `KeyedSerialLock` 导出）；修复后 8/8 全绿，另行变异验证旁路 `#withEscalationChainLock`（M3）与 `timeline.item` 整段旁路（M6）均被测试击杀。
  - **R3 复审补修（基于 `ddaa066` 追加提交，版本号保持 `0.9.14`；明确递归净化器支持域与失败关闭类型表）**：`server/managed-provider.ts` 的 `sanitizeErrorPayloadValue` 改为严格描述符驱动白名单：
    - **支持域**：`null`、boolean、有限 number、string、bigint（转字符串并脱敏）、plain object / 自定义类实例（仅自有可枚举 **data** 属性，结果为全新 plain object，丢弃原型方法与不可枚举成员）、Array（仅自有可枚举索引）、Map、Set、Error、Date、RegExp；其余原生/未知对象（Promise、WeakMap、TypedArray、URL 等）一律 fail-closed 为 `"[REDACTED]"`。
    - **R3-01 访问器/可调用成员**：所有 own key 经 `Object.getOwnPropertyDescriptors`/`Object.getOwnPropertyDescriptor` 读取，getter/setter 一律不调用并替换为 `"[REDACTED]"`；代理陷阱（ownKeys/getOwnPropertyDescriptor/getPrototypeOf 等）抛错由 try/catch 收口为占位符，绝不冲出事件边界；`function`（含自有/原型 `toJSON()`）、`symbol`、`undefined` 全部替换为固定占位符，非枚举自身成员与数组非索引成员不复制到新对象/新数组，宿主 `JSON.stringify` 不再可能调用残留 `toJSON()` 或抛错。
    - **R3-02 严格类型鉴别**：先用 `node:util` `types.isMap/isSet/isNativeError/isDate/isRegExp` 做不可被 `Symbol.toStringTag` 伪造的原生 brand 检查，再按安全 tag 分派；`Map` → 递归净化后的 `[key, value]` 纯数组、`Set` → 元素纯数组、`Error` → 含脱敏 `name`/`message`/`stack` 与全部安全 own 字段（含 `cause`/自定义字段，accessor/函数同样占位）的 plain object、`Date` → ISO 字符串（无效日期 `null`）、`RegExp` → 脱敏后的 `"/source/flags"` 字符串、`BigInt` → 脱敏字符串、NaN/Infinity → `null`；绝不透传原生实例或可调用成员。
    - **R3-03 原型与预算**：所有输出对象属性一律 `Object.defineProperty(out,key,{value,writable:true,enumerable:true,configurable:true})` 写入，JSON 自有 `"__proto__"` 键保留为 own data property 且克隆原型恒为 `Object.prototype`；数组先校验 `length` 计入 `maxNodes` 槽位预算（`new Array(1_000_000)`/`new Array(2^32-1)` 等超预算立即整体 `"[REDACTED]"`，不扫描/不分配百万槽），只遍历实际自有可枚举索引描述符，小稀疏数组保持空洞且不变成 own `undefined`，对象键数量同样计入预算；环引用 `"[Circular]"`、深度 32/节点 4096/字符串 256KiB 超限 `"[REDACTED]"`。failed `tool_call.detail` 同样走该净化器。
    - **测试与变异**：新增 `tests/review-116-r3.test.ts`（5 例，经公开 `connect()/onEvent()`）：抛错/带凭据 getter、抛错代理、数组访问器、`session.notice` getter；自有/非枚举/原型/数组 `toJSON()` 与函数/符号/undefined；Map/Set/Error/BigInt/Date/RegExp/自定义类/未知对象全矩阵及伪造 `Symbol.toStringTag`；`__proto__` own 键；稀疏数组空洞与百万槽/纯原始值大数组预算。基线 `ddaa066` 实测 **5 tests / 0 pass / 5 fail**，修复后 **5/5 pass**；临时变异树实测：`walk` 旁路递归直接返回原对象 → 5/5 失败，移除数组 length/槽位预算检查 → 稀疏数组预算用例失败，均被击杀。R116 官方专项累计 19 例（F-01 2 + F-02 4 + R2 8 + R3 5）全绿；未改共享母版/向量与版本元数据。
  - **R4 复审补修（基于 `6398b9a` 追加提交，版本号保持 `0.9.14`；全局架构根治“返回原引用”类回归）**：
    - **入口 Proxy fail-closed**：`walk` 第一行改为 `if (utilTypes.isProxy(value)) return overflowResult()`（`"[REDACTED]"`），先于 `Array.isArray`/任何 brand 检查/属性读取；所有 Proxy（普通对象 Proxy、数组 Proxy、嵌套在任意 error/detail/notice 内的 Proxy）全量拒绝，零陷阱调用（get/ownKeys/getOwnPropertyDescriptor/getPrototypeOf/has 等计数 0），绝不返回原 Proxy，也不让宿主 `JSON.stringify` 触碰其动态 `[[Get]]`。
    - **彻底删除“未变更返回原引用”优化**：`walkArrayValue` 与 `walkRecordValue` **始终构造并返回全新的 plain array / plain object**（`changed:true`）；数组仅复制经 `Object.getOwnPropertyDescriptors` 检验的自有可枚举 data 索引（可枚举 accessor 索引仍安全占位），隐藏的非枚举数值索引（data 或 getter）一律不复制、不调用 getter，并在新数组保持为 hole；对象仅复制自有可枚举 data 键（accessor 占位），非枚举 own 属性、symbol 键与原型方法绝不透传。敌意原对象/原数组引用永不越过事件边界。
    - **O-01 完全消除 tag 读取**：删除 `Object.prototype.toString.call(value)` 及全部 tag 字符串回退分派；对象鉴别只使用 `Array.isArray` + `node:util` `utilTypes.isMap/isSet/isNativeError/isDate/isRegExp` 原生 brand + `Object.getPrototypeOf` 原型白名单；plain 对象要求原型为 `Object.prototype` 或 `null`，自定义类实例仅通过原型自身 data `constructor` 函数的原生代码标记判定（不读取 `Symbol.toStringTag`、不调用任何用户 getter）；其余原生/未知对象一律 `"[REDACTED]"`。普通对象与自定义类上的 `Symbol.toStringTag` getter（含可枚举/原型 getter）在净化与宿主序列化全程调用次数恒为 **0**。
    - **测试**：新增 `tests/review-116-r4.test.ts`（4 例，经公开 `connect()/onEvent()`，对宿主实际 `JSON.stringify(sentEvent)` 零明文扫描）：隐藏非枚举数组 data 索引、隐藏非枚举数组 getter 索引（0 次调用）、描述符安全但 `get` 陷阱返回 Bearer 的非抛错普通对象 Proxy 与数组 Proxy（所有陷阱 0 次）、plain 与 custom class 的 `Symbol.toStringTag` getter 计数 0 且返回全新 plain clone。精确基线 `6398b9a` 实测 **4 tests / 0 pass / 4 fail**（隐藏 data/getter 经宿主序列化明文泄露 Bearer/`sk-`、Proxy 被当原对象返回且陷阱被调用、tag getter 被调用 1 次），修复后 **4/4 pass**；R116 官方专项累计 **23 例**（F-01 2 + F-02 4 + R2 8 + R3 5 + R4 4）全绿，既有 R3 特殊对象矩阵继续全绿；未改共享母版/向量与版本元数据。

### v0.9.14（2026-12-25）

- **派单 240-O / R106（v0.9.14 终审 7 项修复；仅推 `fix/r106-review`，不推 dev/main、不打 tag、不发版、不装载线上插件）**：
  - **D1 密钥/环境变量绑定跨源保护**：`sameUrlOrigin` 为唯一判断；跨源改地址且原存密钥、本次未填新密钥也未清除时保存被拒（提示「修改服务器地址后请重新填写 API Key，或选择清除后再保存」）且 providers/secrets 零落盘；同源改路径仍沿用；同时改 ID 与地址、导入（本机与 JSON）、测试连通性、获取模型各入口均不得把旧密钥/旧 `apiKeyEnv` 带到新 origin；`apiKeyEnv` 作为表单明示填写的环境变量名在跨源时需重新填写确认或清空；编辑器跨源后不再显示「留空则沿用」。
  - **D2 错误正文先脱敏后截断**：`summarizeHttpErrorBody` 对完整正文提取后统一脱敏再由共享母版截到 240 字；HTTP 错误正文显式有界读取（`MAX_ERROR_BODY_BYTES=16KB`，超限提前结束响应），读取上限处剥离已知密钥残段与被截断的尾 token 后再脱敏，成功响应继续保留 8MB 限制。
  - **D3 请求头按 Node 规则校验与配置错误隔离**：共享层按 `validateHeaderName`/`validateHeaderValue` 实际规则校验；保存与本机/JSON 导入、编辑器实时反馈拒绝并指名具体请求头且零落盘；旧数据非法头仍可加载，但代理与模型目录/测试入口发请求前返回 `invalid_upstream_config` 配置错误（`failureKind:"none"`），不计熔断、不误报上游 502；`openProxiedHttpRequest` 与 `executeSingleModelsFetch` 同步异常路径清理所有连接/总体定时器与监听。
  - **D4 YAML 解析静默**：`server/safe-yaml.ts` 统一以 `logLevel:"silent"` 解析，dsh-patch 与 dsh-sync 全部解析入口关闭 yaml 默认 stderr 输出；错误与警告只输出脱敏后的错误码及行列，不输出含源码行的原文或指令内容。
  - **D5 推理等级随尝试持久化**：`AttemptSpec` 持久化每次尝试的实际解析档位（明确不支持推理为 `null`）；重启后对账或早到回合把 spawning 绑定为 running 时还原实际等级，轮次记录真实档位，最高档两轮后的合法难题升级不再误拒；旧数据缺字段的运行时与已完成轮次如实标为未知（`thinkingUnknown:true`）且不计入最高档证明，后续未重新应用配置时不猜测覆盖。
  - **D6 被替换升级旧尝试持久拒绝 followup**：升级重试准入时把同一原任务下从未运行的旧尝试持久标记 `replacedBy=<新任务ID>`；`dsh_followup` 返回 `job_replaced` 并指明应改用新任务，重启后同样拒绝；新任务确定性失败被移除时回滚标记，避免留下悬空替换指针。
  - **D7 文案与版本口径**：设置屏顶部及策略行改为程序固定 DeepSeek、主会话只选推理等级、高难题经程序核验升级千问 max；`REQUIREMENTS.md` 的 `UsageReport.windows` 说明澄清为所有平台恒 `[]`（并非 Windows 平台限制），头部与本节更新为当前 v0.9.14；package/package-lock/version.ts/paseo-plugin.json 对齐 0.9.14，历史版本条目原样保留。

- **240-M-r2 / R96 加固（集中根治 240-M2 审查 R1–R4/S1；版本保持 `0.9.13`，待与 R106 合并发 `v0.9.14`）**：① R1/R2 trace 生命周期统一：`server/managed-provider.ts` 新增幂等 `finalizeGenerationStartup(record, outcome, finishedPerf?)`，每条 generation 仅记录一次终态，只有 `ready`/`failed` 且总耗时超过阈值时才输出一次脱敏单行慢启动汇总，并幂等 unlink session trace；`logSessionReady`/`logSessionOpenFailed`/`confirmGenerationClosed`（含打开中 `session.runtime_failed`/`session.closed`）/`retireUnconfirmedAutoClose`/`abortClosedOpen`/`close()` 全部走该原语。打开中因 runtime_failed、session.closed 或连接 close 终止的慢启动输出 `outcome=failed`，aborted 不输出汇总但仍清理。session trace 路径不再在首次 unlink 时清空：record 保留路径且加入连接级 `startupTracePaths`；预算超时结算时尚未出现的 trace，在之后 `confirmGenerationClosed`/`retireUnconfirmedAutoClose`/`close()` 再次幂等删除；`server/dsh-launcher.ts` 的 launcher 进程在 `exit` 事件主动删除自己的 trace，晚到首包不会留下永久孤儿。probe trace 路径纳入连接级集合：`close()` 立即删除（预热 pending 仍按既有 2s 上限返回），晚到 settle 时再幂等删除一次，`finishCleanup` 再次兜底。② R3 非永久阻塞：移除一次性全局首个尝试豁免 `hasManagedSessionOpen`；每条 record 建立 `openSendGate`，在 `settleOpen`、`startAutoClose`、abort、confirm、retire、close 等结算/取消点立即释放；`send(session.open)` 在 deferred 首个真实 dispatch 之前保持 pre-B 非阻塞，其余路径 `await Promise.race([slot, record.openSendGate])`，因此无论第几次 open、前一次是否模型校验失败，预算超时或结算都能解除对挂起 `ensureLoaded()/ensureStarted()` 的等待，`send()` 绝不永久挂起。③ R4：single-flight base connect attempt 记录 `hasInteractiveWaiter`；交互式 open 加入 pending 预热即置位，共享失败时若有交互式 waiter 保证输出一次既有脱敏限长 warn，不再被纯后台节流吞掉；纯后台预热仍按 provider 实例首次+每第 10 次连续失败节流、计入连续失败次数，任一成功 `reset()`。④ 测试：新增 `tests/r96-r2-hardening.test.ts` 12 例覆盖 R1a/b/c/d/e、R2a/c、R3a/b、R4 及 S1 M5 reset/M6 同步 throw 转受控 rejection；旧实现 `ee9ad3f` 红基线 12 tests / 2 pass / 10 fail（R1–R4 全红；M5/M6 守卫在基线已绿，用于杀对应变异体），修复后 12/12 绿；未发版、未重载线上、未改 Defender、未改 R106 文件。

- **240-M / R96 与 R96-B（慢启动分段观测与方案 B 后台预热探测；版本保持 `0.9.13`，待与 R106 合并发 `v0.9.14`）**：① R96 观测（`f56a2b5`）在 `server/managed-provider.ts` 为每次 `session.open` 记录单调阶段时间戳，仅当整次 open 超过 5000ms 时输出一条经共享脱敏漏斗的单行 `dsh-managed slow startup summary`：`totalMs/queueMs/prevCloseMs/loadMs/probeMs/probeConnectMs/probeWarmMs/proxyMs/configMs/dispatchMs/openedMs/readyMs` 及 probe/真实会话的 launcher/DSH 子 PID、`bootMs/spawnMs/firstResponseMs`。`probeMs` 为 openSetup 等待 `ensureInner()` 的阶段耗时；`probeConnectMs` 为本次 open 实际同步等待探测连接的耗时（命中已预热连接 ≈0，预热途中到达/冷启动 >0）；`probeWarmMs` 保留最近一次 `baseProvider.connect()` 的真实后台/冷启动探测时长。现有 `session open started/ready/failed/closed` 与 `base connect completed/failed` 日志保留原格式，快开不输出汇总且只异步清理内部 trace side-channel 文件。`server/dsh-launcher.ts` 仅在首个 DSH 协议输出到达时、转发前同步写一份仅含 `version/launcherPid/childPid/bootMs/spawnMs/firstResponseMs` 的 JSON，写失败不影响协议，`DSH_ORCH_STARTUP_TRACE_FILE` 从 DSH 孙进程 env 剥离；未加超时或重试。② R96-B 采纳方案 B：托管 deferred `connect()` 返回静态能力前非阻塞调用既有 single-flight `ensureInner("prewarm")` 在后台完成真实 DSH 能力探测，绝不 await 阻塞 connect/catalog；宿主 0.22.4 的插件 provider 注册变更 catalog `warmUp` 会调用 `register.connect`，因此 probe 可在插件就绪后空闲期跑完，而 SDK `warmProbe` 底层 runtime 仍按约 5 秒空闲回收。首开在预热进行中到达时复用同一 `innerPromise`，绝不并行第二 probe；预热失败沿用既有脱敏/限长 warn + `innerPromise=null` 重置，按 provider 实例 `createFailureThrottle()` 节流（首次+每第 10 次连续失败，成功 reset）且后台拒绝被捕获不成为 `unhandledRejection`；预热途中 `close()` 有界返回，晚到成功由既有 `attachInner`/`closeInnerOnce` 立即关闭底层 runtime；预热成功且超过 5 秒空闲窗口或探针异常事件后首开仍按既有 `ensureInner()` 契约使用该逻辑连接。为保留 pre-B managed deferred 首开 `send(session.open)` 不等待 setup slot 的契约，r2 初版曾用一次性 `hasManagedSessionOpen` 豁免 first deferred open；该实现已在 240-M-r2 加固中按根因替换为 `openSendGate` + 首个真实 dispatch 前非阻塞语义（见上条），不再存在一次性豁免或失败即消耗。③ R96 独立复现（本机 DSH 0.3.0-rc.4，仅 `initialize`+`session/new`，无 prompt，证据不入 Git）：10 次启动 initialize 1.731–17.706s、session/new 91–632ms；最慢一次 MsMpEng 约 0.95 核而 DSH 仅 0.17 核，最快一次 MsMpEng 仅 1.1 倍空闲、其余 9 次 4.3–6.8 倍空闲；MCP 重活位于 ready 后，供应商目录/磁盘吞吐/整机内存非主因，强相关但不能替代受控因果，且未复现生产 33–44s 幅度。④ 测试：新增 `tests/r96-prewarm.test.ts` 8 例先红后绿；`tests/r96-startup-timing.test.ts` 与 `tests/managed-provider*.test.ts` 适配新架构后全绿；未安装/重载线上插件、未改 Defender 设置、未推 dev/main、未打 tag、未发版。

### v0.9.13（2026-12-25）

- **派单 258-B（R76 终审共享脱敏母版同步；历史记录：该批仅推 `origin/dev`，当时版本仍为 `0.9.12`，随后随 v0.9.13 发布；当前版本见上方 v0.9.14）**：仅对 `dsh-orchestrator` 执行 `node scripts/sync-gates.mjs --apply --repos` 同步终审母版 `shared/private-text-redaction.ts`（SHA-256 `8d87cd8229261e8ac6f418ca1302c677956d0cc1e108b0af4896ad2806face6a`，140098 字节），向量夹具 `tests/fixtures/path-redaction-vectors.json` 保持 560 条、SHA-256 `dcb110af…` 不变；终审母版修复 PIR JSON 转义 Windows 路径与 CCE `PGPASSWORD=` 截断两处回归。本仓仅共享模块变更（`+1429/-138`），生产代码与测试零改动，定向 1833/1833 通过，`typecheck`、`build:check` 与三项静态门禁均通过。

- **派单 228-C（228-M 母版精准同步、PEM 私钥整块脱敏与 SDK logger 默认全路径隐藏回归；版本保持 `0.9.12`，仅推 `origin dev`）**：经 `node scripts/sync-gates.mjs --apply --repos remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator` 仅同步三仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`）、`tests/fixtures/path-redaction-vectors.json`（487 条，SHA-256 `a494b1f3…`）与共享 `server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`）逐字节对齐 228-M 母版；**当前状态向量计数 487 条**（原 475 条及更早历史条目数字保持原样）；本仓生产代码除母版同步外零改动，无业务文本误伤。228-M：标准 PEM 私钥闭合块（含 <32 字短末行、CRLF/JSON 转义与 armor）线性整体替换为单个凭据占位符，未闭合截断态 fail-closed，证书/公钥不误伤；`createSanitizedSdkLogger` 默认 `pathMode:"all"`（仅显式 `"home"` 保留旧诊断可读 opt-in），对象值预脱敏、键与整行终脱敏统一隐藏非主目录 POSIX/Windows/自定义盘符/UNC 绝对路径，主目录 `~`、普通诊断可读、凭据（含 PEM 整块）/邮箱/截断/节流与导出 `redactAndCapLog` 默认 `mode:"home"` 均保留，默认共享 SDK logger 仍为真实默认 800 字上限。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 228-M 强回归（合成假 PEM 闭合短末行/未闭合截断经 `redactLogSecrets`/`sanitizeLogText` 默认与 cap=2000/`redactAndCapLog` 与真实默认共享 SDK logger 默认 console sink 精确断言并幂等；共享 SDK logger 默认隐藏 home、/etc、/opt、/var、`C:\ProgramData`、`D:\CorpSecrets`、UNC 合成路径并保留普通诊断），旧副本红基线 8/10（新增 2 条全红）→ 同步后定向 10/10 绿。`tests/path-redaction-vectors.test.ts` 为新增 390 字 `d228m-pem-public-keys-preserved` 超过日志出口默认 cap=200 适配：先以大 cap 核验完整脱敏日志保留全部 mustContain，再锁定默认输出严格等于其 200 字截断视图，短向量与之既有断言强度不变；既有测试期望零变更（仅测试适配）。REQ-11 新增验收项 15 与两条绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；证据与门禁日志见 `artifacts/self-check-204/fix-228c/`（不入 Git）。
- **派单 224-C（224-M 正式母版续同步与默认遮蔽收紧回归；版本保持 `0.9.12`，仅推 `origin dev`）**：经 `node scripts/sync-gates.mjs --apply --repos session-workbench,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator,paseo-island-reporter` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 `tests/fixtures/path-redaction-vectors.json`（475 条，SHA-256 `728c3557…`）逐字节对齐 224-M 正式母版；**当前状态向量计数 475 条**（原 444 条及更早历史条目数字保持原样）；共享 `server/local-daemon-connection.ts` 本次母版输出与仓内既有文件逐字节一致，默认共享 SDK logger 仍为真实默认 800 字上限，运行时代码除母版同步外零改动。224-M 将邮箱脱敏改为默认遮蔽、仅保留三类整域名例外（80 项未委派资源扩展名；数字密度资源名；预发布标识均为纯数字/字母数字混合/14 个未委派预发布词的完整版本号），并新增 `emailPlaceholder` 回调能力；本仓各日志出口仍使用默认字符串占位符 `[邮箱已隐藏]`，无调用方改动。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 224-M 强回归，经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=200）/`redactAndCapLog` 与真实默认共享 SDK logger（默认 console sink）精确断言并幂等：混写变音符 IDN `alice@example.vermögensberater`、版本前缀真实 TLD `alice@v1.2.3-rc.example.com`、预发布词表外真实 TLD `pkg@1.2.3-rc.dev`/`pkg@1.2.3-rc.next`、`alice@v1.2.3-rc.example.zip` 与数字尾标签 `alice@example.com1`/`co1m`/`com2024年` 整封遮蔽并保留外部标点、词缀与正文「年」；完整版本 `pkg@2.0.0-beta.1`/`pkg@1.3.0-rc`、资源扩展名 `report@example.docx`/`icon@example.woff2`、数字密度资源名 `clip@2x.mov`/`data@2x.map`、非地址令牌 `pkg@1.2.3`/`actions/checkout@v4.1.1`/`left-pad@1.3.0-rc` 及非邮箱形态 `alice@example.c`/`alice@example.com1.2` 原样保留。既有测试期望零变更；REQ-11 新增验收项 14 与两条测试绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；先例收紧均为 224-M 契约明示，无业务日志误伤；证据与门禁日志见 `artifacts/self-check-204/fix-224c/`（不入 Git）。
- **派单 220-B 阶段二（220-M 定稿母版同步与五类边界回归；版本保持 `0.9.12`，仅推 `origin dev`）**：经 `node scripts/sync-gates.mjs --apply --repos session-workbench,paseo-island-reporter,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）、`tests/fixtures/path-redaction-vectors.json`（444 条，SHA-256 `a711ddcb…`）与共享模板 `server/local-daemon-connection.ts` 对齐定稿 220-M 母版；**当前状态向量计数 444 条**（215/217/218 历史条目数字保持原样）；默认 SDK logger 仍为真实默认值 800，运行时代码除母版同步外零改动。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 220-M 强回归，经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=200）/`redactAndCapLog` 与真实默认共享 SDK logger（默认 console sink）精确断言并幂等：引号内含 @ 的 `"alice@example.com"@example.org` 整封遮为 `[邮箱已隐藏]`（不再泄露 `@example.org`）；RFC 域字面量 `user@[192.168.1.1]` 整封遮蔽；新增已委派中文 TLD `alice@example.网站优化` → `[邮箱已隐藏]优化` 保留尾词「优化」；真实 `.mov` 后缀 `alice@example.mov` 必须遮蔽；资源名 `clip@2x.mov` 原样保留不误遮。旧副本红基线 4/6（新增两条全红）→ 同步后定向 6/6 绿。REQ-11 新增验收项 13 与两条测试绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；先红后绿证据与门禁日志见 `artifacts/self-check-204/fix-220b/stage2/`（不入 Git）。
- **派单 220-B（阶段一：219-Z1-03/05/06 同类清理与口径更正；版本保持 `0.9.12`，仅推 `origin dev` 前阶段一本地改动，不提交、不推送、不跑全套门禁）**：①**219-Z1-06**：REQ-11 第 11 条把默认共享 `createSanitizedSdkLogger()` 的行上限口径由误写「≤200 字」更正为真实默认「≤800 字」（共享母版 `SDK_LOG_DEFAULT_MAX_LENGTH = 800`，`LocalDaemonClient` 默认注入不传 `maxLength`；200 字是 reporter 等显式注入配置，不是默认值）。`tests/fix-215b-sdk-logger-email.test.ts` 的默认 logger 断言消息由 200-char cap 更正为默认真实 800，并新增超长输入用例 `220-B DSH: default shared SDK logger enforces the real default 800-char cap on overlong input with redaction before truncation`：无邮箱超长正文默认 logger 恰输出一条 `[sdk:error] notify …`、整行长度恰为 800 并以 `…[truncated]` 结尾；补充修订为让 `alice@example.com` 横跨 800 字截断边界，扫描前缀长度 keep=2..15（截断点依次落在本地部内部、@、域名标签/点/TLD 首字母之间），逐个断言整行恰 800、以截断标记收尾、对应原始邮箱前缀片段绝不残留、keep≥6 不残留 @、keep≥7 含完整 `[邮箱已隐藏]` 占位。负向验证仅在日志目录副本把默认 logger 改为先按 `bodyBudget - 标记长度` 截断原始正文再脱敏，结果 exit 1、仅 220-B 用例红（3 pass/1 fail，首处 keep=2 本地部残留 `al`），独立负向探针确认 keep=2..15 共 14/14 残留；仓库运行时零改动。只读探针实测默认输出长度 800、尾部 `rd word word…[truncated]`；**运行时代码、默认值 800 与显式配置均未改**。②**219-Z1-05**：按 `HEAD^` 原文把 `OVERVIEW.md` 派单 215-B 条与 `REQUIREMENTS.md` REQ-11 第 10 条、需求变更记录派单 215-B 条目的向量数由 353 恢复为当时真实的 292；218-B/217-M 历史条目保持 353（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）。③**219-Z1-03 同类横扫**：`tests/dsh-probe-leak-regression.test.ts` 的 `rmWithRetry` 重试耗尽或非瞬态错误不再吞掉而是抛出令用例失败；`tests/managed-provider.invariants.test.ts` 的 `runScenario` 根夹具 `rm` 去掉吞错 `.catch`；`tests/ui-e2e/verify-ui.mjs` 的 `dsh-ui-e2e-*` 根目录清理失败时置非零退出码（保留其余有界收尾的故障隔离）；两者的根目录 `rm` 均设 `maxRetries:5,retryDelay:200` 吸收 Windows 瞬时占用，重试耗尽仍失败。④**需求档案结构**：REQ-11 第 11、12 条编号验收项移回验收场景列表末尾（`- 验证级别` 之前），218-B 变更记录移回 `## 需求变更记录` 标题之后；只移动整行、不改写内容，移动前后排序行多重集相等。其余含 `mkdtemp`/`tmpdir()` 的测试与脚本均等待自清理；本仓测试无有意保留的 `%TEMP%` 证据目录。定向验证：`tests/fix-215b-sdk-logger-email.test.ts` 4/4 绿、`tests/managed-provider.invariants.test.ts`（`INV_SEED=1` 冒烟）2/2 绿、`tests/dsh-probe-leak-regression.test.ts` 10/10 绿、`tests/ui-e2e/verify-ui.mjs` 18/18 PASS；四次运行前后 `%TEMP%` 仓库夹具新增均为 0（Playwright 自身运行期目录另行清理）。开局前已存在的历史残留（7 个 `dsh-j2-regress-*`、1 个 `dsh-launcher-flood-*`、1 个 `dsh-resume-e2e-img-*`，非本次创建）未删除。证据见 `artifacts/self-check-204/fix-220b/`（不入 Git）。
- **派单 218-B（阶段二终轮收敛 B 批，续同步 217-M 共享脱敏母版；版本保持 `0.9.12`，仅推 `origin dev`）**：经 `node scripts/sync-gates.mjs --apply --repos dsh-orchestrator` 将 `shared/private-text-redaction.ts`（SHA-256 `dbf9a776…`）、`tests/fixtures/path-redaction-vectors.json`（353 条向量）与共享模板 `server/local-daemon-connection.ts` 同步为 217-M 根治版。默认共享 SDK logger（默认 console sink）与 `redactLogSecrets`/`sanitizeLogText`/`redactAndCapLog` 对 `SMTP rejected alice@example.com-please` → `SMTP rejected [邮箱已隐藏]-please`、`alice@example.中国`/`alice&bob@example.com`/`"alice ops"@example.com` → `[邮箱已隐藏]`、`联系 alice@例子.公司失败` → `联系 [邮箱已隐藏]失败`（尾词「失败」绝不被吞）精确遮蔽；`icon@2x.webp`、`left-pad@1.3.0-rc` 仍可读不误伤。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 218-B 强回归锁定。先红后绿证据与全套门禁日志见 `artifacts/self-check-204/fix-218b/`（不入 Git）。
- **派单 215-B（EMAIL-01 / Z2-211-01/02/06，同步 213-M 共享脱敏母版；版本保持 `0.9.12`，仅推 `origin dev`）**：经 `sync-gates --apply --repos dsh-orchestrator` 将 `shared/private-text-redaction.ts`、`tests/fixtures/path-redaction-vectors.json`（292 条向量）以及共享模板 `server/local-daemon-connection.ts` 同步为 213-M 根治版。`LocalDaemonClient` 默认注入的共享 `createSanitizedSdkLogger()`（默认 console sink、800 字上限）在序列化预截断和最终行限长前均调用修正后的共享 `redactAndCapLog`，`SMTP rejected alice@example.com.` 的句末句点不再使 TLD 判定失败，也不需要本仓另写正则。新增 `tests/fix-215b-sdk-logger-email.test.ts`：经真实 `LocalDaemonClient.connect()` 注入的默认 logger 走真实默认 console sink，扫描 0–220 字前缀共 221 例，断言每例恰输出一条 `[sdk:error] notify …`、含 `SMTP rejected [邮箱已隐藏].` 且零 `alice`/`example`/`@example`/`alice@` 明文或片段。先红后绿证据与全套门禁日志见 `artifacts/self-check-204/fix-215b/`（不入 Git）。
- **DSH-01 / X-01（SDK 0.22.4 对齐与底线）**：`package.json` 的 `@getpaseo/client`（runtime）与
  `@getpaseo/plugin`（dev）精确升到 `0.22.4`；`npm install` 后 `package-lock.json` 仅
  `@getpaseo/{client,plugin,protocol,relay}` 四包版本/解析地址/完整性变化，根 `dependencies` 仍只有
  `@getpaseo/client`、`ws`、`yaml`，无测试/废弃依赖混入；`node_modules` 已安装对齐 0.22.4。
  `paseo-plugin.json.requirements.paseo` 抬到 `>=0.22.4`；`sync-gates --apply` 同步共享门禁与
  `local-daemon-connection.ts`（含 `createSanitizedSdkLogger`）。版本号保持 `0.9.12`，不改 tag/main、不装机。
- **DSH-02（预发布更新命令与候选同源）**：`server/dsh-version.ts` 新增
  `buildDshUpgradeCommand(target)` 并拆出 `DSH_NPM_PACKAGE`/`DSH_ALLOW_SCRIPTS`，`checkDshUpdates`
  用本次 `resolveDshUpdateCandidate` 命中的精确 `decision.candidate` 生成
  `npm i -g @deepseek-ai/dsh@<candidate> --allow-scripts=...`，不再在 `latest=rc.4/next=rc.5` 时写死
  `@latest` 把用户装回 rc.4；保留 `--allow-scripts` 与「会打断会话、插件不代为执行」约束。稳定
  `latest` 通知仍指向可安装的稳定候选，不误带 `next`。旧版本兼容的最低版本提示仍走
  `DSH_UPGRADE_COMMAND`（`@latest`），`dsh-030-contract` 旧断言保持。
- **DSH-03（上游 SDK 架构边界，未绕过）**：`runAcpProvider` 在 base connect 做一次能力探针
  initialize，首个真实 `session.open` 又 `discardWarmProbe()` 后重新 `AcpRuntime.start`，是
  `@getpaseo/plugin` 0.22.4 上游 SDK 的既有成本（冷首开实测 30.4–40.5s 的时间形状与之吻合）；
  本仓坚持用户明确的「零空闲子进程、不后台预热」，不绕过 SDK 私有内部、不保留探针进程。（该历史取舍已被 R96-B / 方案 B 取代：2026-12-25 起托管 deferred 后台预热真实探测，当前契约见 v0.9.14 与 REQUIREMENTS「非目标与显式取舍」。）消除
  重复启动需上游提供跳过连接探针/复用探针的公开路径，届时再重新校准预算。
- **DSH-04（单次 open 端到端预算对齐两阶段串行 initialize）**：新增导出
  `MANAGED_DSH_INITIALIZE_PHASE_COUNT = 2`、`MANAGED_DSH_OPEN_SETUP_ALLOWANCE_MS = 45_000`、
  `MANAGED_DSH_OPEN_SETUP_TIMEOUT_MS = 2 × 60_000 + 45_000 = 165_000ms`；未显式注入
  `openSetupTimeoutMs` 时按 `2 × resolved startupTimeoutMs + 45_000` 计算（测试注入小
  `startupTimeoutMs` 时同步缩放两阶段）。预算覆盖 base connect 探针 initialize（≤60s）+ 真实
  session.open initialize/open（≤60s）+ 有界 setup（上一代 close 等待 ≤30s 与 proxy/patch 激活）。
  仅约束本次 open 的等待，超时仍只结算一次 `failed` 并走既有有界 auto-close/清理；共享
  base connect 始终使用自身完整 SDK 超时，不缩成发起者剩余预算（C2 回归保持）。
- **DSH-05（升级千问任务返工硬止损 2 轮）**：`server/engine.ts` 新增同源
  `maxFollowups(job) = job.escalation ? 2 : 3`；`followupJob` 入口、返回的 `limit` 与
  `followup_limit_reached` 文案共用同一上限，升级任务第 3 次返工被拒（`limit:2`，提示主会话接手/
  带跨主机规则按规则转标准 Gemini Neon），不修改计数/历史、不切模型、不新建子代理；旧 DeepSeek
  任务仍允许并保留 3 次上限。升级标记持久化，重启后仍按 2 轮止损。
- **DSH-06（half-open 探针租约与升级准入并发根治）**：`#admit` 在 `onAdmitted` 抛错的 catch 中
  若 `picked.isProbe` 立即 `releaseProbe(modelId, params.jobId)` 并释放 admission；
  `dispatchJob` 的升级准入以原任务 `escalation.fromJobId` 的 `#withJobLock` 包围「拿到锁后全量
  重校验 + `#admit`」，锁顺序为 jobLock → selectionLock（与 `followupJob` 一致），消除预校验到
  `onAdmitted` 之间被并发返工改回运行态的 TOCTOU；正常路径仍由 `onAdmitted` 在 selection lock
  内二次核验 e/a/b/c。横扫同文件 `#withSelectionLock` 内核：只有 `#admit` 在 claim 探针后调用可抛
  `onAdmitted`，另一处 `#pickCandidate` 仅同步返回候选，调用方既有各分支释放保持。补 half-open +
  并发 followup 最坏时序对抗测试（旧代码租约泄漏 10 分钟、下一次合法升级误报 `probe_in_flight`）
  与 onAdmitted 抛错释放探针回归。
- **DSH-07（lean 连接注入共享脱敏限流 SDK logger + 安全停机）**：`LocalDaemonClient` 在构造时
  取得同步母版的 `createSanitizedSdkLogger`（可注入测试替身），`#openClient` 传入
  `logger: this.#sdkLogger`；正常连接/恢复（含已有 connected 快路径）调用 `reset()`。真实 SDK
  logger 回归覆盖原始 Error/敏感对象/主目录/邮箱/Bearer/密钥脱敏、首条+每第 10 条节流与 recovery
  重置。`withPaseoApi` 不再把可提前中止的 signal 传给 `createPaseoApi`（回调仍收到 signal 用于
  协作取消），由显式 `api.dispose()`→`client.close()` 收尾，避免 SDK abort listener 裸
  `console.error`；SDK 自身对订阅清理失败的 console.error 仍属上游残余边界。
- **验证说明**：先红后绿证据、全量门禁日志与提交记录见
  `artifacts/self-check-204/fix-207c/`（不入 Git）；本运行说明不宣称已发版、已装机或已完成线上实测。

### v0.9.12（2026-12-23）

- 派单 166 / R65（默认 DeepSeek 与程序核验的难题升级链，v0.9.12）：默认调度仍锁定最新 DeepSeek 且 `dsh_followup` 只调推理档；`dsh_dispatch` 新增可选 `escalateFromJobId` + `escalationReason`（传前者必填 1～500 字），程序逐条核验 a 同父会话原任务存在、b 已终结不在运行、c 原目标 DeepSeek、d 在该模型实时声明最高档正常结束至少两轮、e 未曾升级（含并发互斥）后才新建会话升级到实时目录最新 `qwen<版本>-max`；任一缺失返回 `escalation_rejected` 并列出缺项，目录无千问 max 返回 `escalation_unavailable` 交回主会话，均不建任务、不回落 DeepSeek。升级任务持久记录 `escalation:{fromJobId,fromModel,reason脱敏≤500,at}` 与逐轮 `rounds:{round,thinkingOptionId,outcome}`；返工与切源钉定同一千问型号，旧的无标记 qwen/glm 任务仍迁移最新 DeepSeek，钉定千问下架时返工/切源明确失败不回落；全部供应商耗尽或返工两轮仍不达标交回主会话（带跨主机规则时提示按规则转标准 Gemini Neon），不再换第三个 DSH 模型，GLM 不进升级链。`dsh_pool_status`/`recentJobs` 可见来源、原因与结局；工具说明、系统提示、设置页说明同步且不新增设置项；共用 `SCHEDULING_THINKING_TIERS` 原文与 SHA-256 未变。**发版前补丁**：新增持久交付证据 `firstPromptDelivered`，区分“不确定传输错误→对账取消但从未绑定/从未运行”的审计记录与真正运行过的千问任务，前者不永久占用升级名额（可重试且只建一个，对账期间仍拒并发），千问完成/失败/取消均仍算已升级，重启后结论一致；`#terminateJob` 对从未运行任务的合成 `canceled/null` rounds 保留作审计、不作运行依据。详见上文 dispatch 166 / R65 节与 REQUIREMENTS.md REQ-14。

### v0.9.11（2026-12-23）

- 派单 154-A 门禁失败续修（旧断言同步 + legacy prune 根因修复，仅推 dev 后重走正式门禁）：① `tests/server-entry.test.ts:766` 同步主控批准的完整本机作用域标题，同时断言「仅适用于本机」与「调度模型固定为 DeepSeek」；复核 `git grep -- tests` 确认无其他旧正向文案（旧「省略时默认 high」仅余负向禁止断言）。② legacy prune 偶发超时：假设（a）加载前清理未复现——注入 500ms 读取延迟后 `getSnapshot` 仍等 `readyPromise`，prune 写盘在加载完成后才开始，stale 正常移除；假设（b）证实并暴露产品缺口——自控压测每 10ms `readFile(state.json)` 与真实 StateStore 原子替换并发，100 次写盘 8 次 `EPERM rename` 耗尽重试（约 353–397ms），无轮询纯写 5 次仅 6–23ms 全成功；向真实入口注入一次瞬态写盘失败，旧代码 `.catch(() => undefined)` 静默吞掉（warnings=[]），内存/磁盘 stale 保留，恢复后下一次目录刷新可重试。纯负载（c）非根因。③ 产品修复 `index.server.ts`：四处 best-effort prune 统一经 `pruneStaleBreakersBestEffort`；`createFailureThrottle` 首条+每第 10 条 `console.warn`（xN、`sanitizeLogText(redactHomePath(message))`、总长≤320），成功重置；`StateStore` 未改，既有有界瞬态重试与连续 3 次降级保持不变，下一次目录刷新再次 prune 即自动重试。④ 测试：`getSnapshot in legacy mode prunes stale breakers after a successful catalog refresh` 改为显式注入 StateStore 并 `await stateStore.flush()` 等写队列明确完成，不再每 10ms 轮询读文件，原断言保持；新增延迟加载不变量与注入瞬态写盘失败（节流脱敏日志/状态不丢/次轮重试/成功重置）回归，先红 1 失败后绿。定向 140/140 通过；4 CPU+2 I/O 自控负载下完整 `tests/server-entry.test.ts` 串行重复 10 次均 28/28 通过、0 告警。
- 派单 154-A 发版前提（依赖对齐单独提交）：本机开发/发版宿主已是 Paseo 0.22.3，`check-host-compile` 要求依赖与宿主一致；`package.json` 已有的 `@getpaseo/plugin`（dev）与 `@getpaseo/client`（runtime）精确由 `0.22.2` 升至 `0.22.3`，`npm install --no-audit --no-fund` 更新 `package-lock.json`（仅 `@getpaseo/{client,protocol,relay,plugin}` 四包版本/解析地址/完整性变化）。两版接口逐字节相同；`requirements.paseo` 保持 `>=0.22.2`；不改 `scripts/` 母版、不改版本号、不在此提交发版。同步本文件当前 SDK 版本说明（历史实测/发布记录中的 0.22.2 保留）与 `REQUIREMENTS.md` 记录。
- 派单 154-A（F-154A-01/F-154A-02：拆分两仓唯一共用分级文字与入口专属语义，仅推 dev 不发版）：`shared/settings.ts` 拆为共用 `SCHEDULING_THINKING_TIERS` 与仅派发入口使用的 `SCHEDULING_DISPATCH_DEFAULT_SEMANTICS`；`server/prompt.ts` 仅 `dsh_dispatch` 提示/工具描述带「通过 dsh_dispatch 派发时省略则默认 high。」，`dsh_followup` 只拼分级文字并保留「省略则沿用原任务等级」，不再出现「省略时默认 high」；`index.server.ts` 的 `dsh_dispatch` 入参 describe 改用实际常量。提示词第 6、7 条与 `dsh_dispatch` 描述把本机约束限定为经 `dsh_dispatch` 派发的本机任务，同机带跨主机主控规则时 `create_agent` 跨主机派单及全部耗尽后的降级按跨主机主控规则执行。两仓测试均对实际导出/实际渲染出的分级文字计算固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e` 并比对；只改提示词、常量、注释、文档与测试，未改运行时。
- 派单 149（共享脱敏母版定稿同步，仅推 dev 不发版）：经 `sync-gates --apply --repos dsh-orchestrator` 同步 `shared/private-text-redaction.ts`，定稿母版 SHA-256 `58e29410020bb707c3520ad3de4133b705f53e6b9eb8b01a5d458bf0d485d653`；新增导出 `isSensitiveKeyName`、中文凭据标签（密码/口令/密钥/令牌）与 `credential`/`credentials` 敏感词尾规则；只同步共享产物，无本仓业务代码改动。 DSH `server/log-sanitize.ts`/`redactSecretFromError`/`managed-provider` 等出口继续委托该模块；全量门禁通过（typecheck/build:check/npm test 并行+真实 dsh 串行+UI/check-requirements/check-docs/check-log-sanitize/sync-gates --check）。
- 派单 143-A（audit-142-z1 §3.3 DSH02/03/06/07/08，基线 dev `bdba71d`，仅推 dev 不发版）：① DSH02 既有 DeepSeek 任务钉定——`#resolveSchedulingTarget(models,{pinModel})` 在返工与切源都钉定 `job.targetModel`；目录出现更新 DeepSeek 版本时返工仍只改推理等级；原型号下架时返工返回 `pinned_model_unavailable` 并说明（不改任务/不写返工历史/不换型号），额度失败切源终态 `failed` 并说明且保留原型号运行时；旧 qwen/glm 迁移与新任务规则不变。② DSH03 用量面板——`SupplierStore.resolveSchedulingModelName()` 复用唯一 `resolveSchedulingModel`+`routingRoles.schedulingModel`，`index.server.ts` 用量源 `readPool` 弃用旧手动默认 `resolveEffectiveDefaultModelName()`，“当前活跃路由”报告实际调度 DeepSeek；有启用供应商但无 DeepSeek 时如实显示“无可用 DeepSeek 调度模型”。③ DSH06 非推理模型——真实 SupplierStore `reasoningEfforts:false` 经 `thinkingSupported:false` 显式能力声明传到调度解析，结果 `thinkingOptionId:null`/`thinkingEnabled:false`，任务记录清除名义 high 且运行时只落 `thinkingEnabled:false`（落盘/重载保持），子代理 config 与原地切换不发送 thinkingOption；快照 `effectiveThinkingOptionId` 可空并带 `thinkingEnabled`；推理模型与能力未知的外部目录保持旧语义。④ DSH07 `tests/path-redaction-vectors.test.ts` 显式把 cap 传给 `sanitizeLogText(redactHomePath(...),cap)`，200/500 字截断用例真实触达边界并断言长度 cap+1、省略号、幂等与无残片；旧实现本身正确，此组 60/60 绿。⑤ DSH08 REQ-01 active 验收底线同步 `>=0.22.2`。证据 `artifacts/self-check-133/fix-143a/`（不入 Git）。
- 派单 140-A 补充（139 只读横扫出口并入 DSH-F1 + 统一验收样例，仅推 dev 不发版）：路径脱敏升级双层——`server/log-sanitize.ts` 统一扫描器（与 MFO/RWS/SW 139 横扫同语义）：引号内整段遮罩、UNC/`\\?\`/file:///盘符正反斜杠/POSIX 绝对路径、无引号跨空格延伸（后续段含分隔符/扩展名/中文才继续，遇普通词/分隔符/URL 协议头/行尾停止）、全角标点硬边界、宁多遮不漏、幂等、先脱敏后截断。`redactHomePath`（日志级）主目录类整段归一 `~`，非主目录绝对路径保留用于排障；新增 `redactAbsolutePaths`（显示级）全部绝对路径遮罩（主目录类 `~`、其余 `[路径已隐藏]`）。显示级接线：RPC 边界/工具返回、discoveryError 两路、state-store 展示摘要（persistenceError/buildSupplierStatuses/listRecentJobs）、settings-gate、failRequest/failPrompt、engine 用户通知正文；持久化账本与直接 fs 错误日志保持日志级。launcher 内嵌 redactHomePath 同构升级。功能数据显式保留：exportToLocalDsh.backupDir（用户导出目标）、导出 bundle/baseURL/sourceProfile、正常 URL/MIME/命令/纯中文。统一验收：`tests/fixtures/path-redaction-vectors.json` 20 条合成样例仓内副本 + `tests/path-redaction-vectors.test.ts` 逐条 mustNotContain/mustContain/幂等 + 长前缀跨 200/500 截断边界（显示级全样例、日志级主目录类）。先红后绿证据 `artifacts/self-check-133/fix-140a/red-vectors-dsh.log`（38/60 红）→ 60/60 绿（不入 Git）。
- 派单 141 / R51（仅本地提交，不推送不合并不发版，不动版本号/tag/生产）：DSH 调度统一固定 DeepSeek，AI 只按任务选推理等级。详见上文“Fixed DeepSeek scheduling model and thinking-only decisions (dispatch 141 / R51)”与 REQUIREMENTS.md REQ-13。要点：`shared/settings.ts` 增加 `SCHEDULING_MODEL_FAMILY`/`LEGACY_MANUAL_DEFAULT_MODEL`/`DEFAULT_MANUAL_THINKING_OPTION` 与统一 `SCHEDULING_THINKING_POLICY`，调度默认档改 `high`；`server/models.ts` 新增唯一 `resolveSchedulingModel`（实时目录 DeepSeek-only、用户指定可用 DeepSeek 优先、否则自然版本取最新）与 `resolveSchedulingThinkingOption`（未声明档最近映射、等距取更高档），保留手动 `resolveThinkingOptionForCandidate` 并拆出 `resolveManualDefaultModel`；`server/engine.ts` 派发/返工/重启恢复/切源全走 `#resolveSchedulingTarget`，忽略旧 `model` 入参且不报错，成功返回 `model/modelName/targetModel` 实际模型，旧 qwen/glm 任务返工或失败切源迁到 DeepSeek，运行中旧回合不打断，DeepSeek 切源只在同模型供应商间，无模型/全耗尽返回 `no_models`/`all_exhausted` 绝不回落其他模型；`server/prompt.ts` 与 `index.server.ts` 移除工具 `model` 入参并重写提示词/工具/状态说明；`shared/suppliers.ts`、`shared/contracts.ts`、`server/supplier-store.ts`、`client/supplier-manager.tsx` 保留旧三路由字段并新增只允许 DeepSeek 的 `routingRoles.schedulingModel`（旧客户端/旧导出包不覆盖），设置页三角色合并为单一“调度模型（DeepSeek）”并含无 DeepSeek 提示。先红后绿证据：旧代码新增 11 条行为测试全红（`artifacts/r51-dsh-deepseek/red-dsh.txt`），实现后新增 11/11 绿；真实浏览器 18/18（含桌面/390 宽选择保存重开与几何断言）；详细红绿、全量门禁结果见 `artifacts/r51-dsh-deepseek/report-141.md`（不入 Git）。
- 派单 140-A（R46 终审 audit-138-z1 立项 DSH-F1 必修/DSH-F2/DSH-F3，仅推 dev 不发版）：① DSH-F1 RPC→toast 主目录泄漏按注册边界统一收口——新增 `server/rpc-boundary.ts`（`wrapPluginHandler`/`sanitizeRpcError`/`sanitizeDisplayText`/`RPC_BOUNDARY_MARKER`），`index.server.ts` 全部 15 个 RPC 与 `statusUpdates` 订阅注册经统一包装：抛错先脱敏（`redactHomePath`+`redactLogSecrets`）再离开插件进程，保留错误 name/code 与固定文案，取消类错误（AbortError/CanceledError/ABORT_ERR）原样透传不得变成普通失败，store 内部原始错误对象不改写（供程序判断）；宿主透传契约经 0.22.2 app.asar `plugin-process.js:19-21/:850` 第一手实证（describeError 仅取 message）。成功返回展示文本出口构造点收口：`testSupplierConnection.error`、`upsertSupplier.warning`、`state-store.recordFailure` 的 breaker.lastError 与 engine `errorMessage` 的 job.lastError（先脱敏后截断）、`settings-gate` read_error、工具 gate invalid_settings 提示；功能数据（导出 bundle/baseURL/sourceProfile）不脱敏。契约测试 `tests/rpc-boundary-leak-140a.test.ts` 逐 RPC/工具注入私有路径标记并断言零泄漏，结构性断言枚举全部契约的边界标记——新增 RPC 未走包装自动变红。② DSH-F2 `managed-provider.ts` 新增 `redactSessionErrorText` 统一漏斗（供应商密钥+sk-+主目录），`shortFailureReason` 补主目录脱敏覆盖日志/lastError/设置页 hint 三去向，`failRequest`/`failPrompt`/`failManagedOpen` 直接交给宿主的 session 错误文本一并收口；engine `errorMessage` 仅主目录脱敏（不并入凭据漏斗，保持 `classifySupplierFailure` 分类输入稳定）。③ DSH-F3 本文与 REQUIREMENTS.md 两处 `tests/ui-e2e/teardown.mjs` 笔误改真实文件名 `teardown.ts`，两份文档仓库文件引用程序化核对全部存在。④ `verify:ui` 桥接 reset-state/clear-breaker 改经真实 `createServerContribution` 注册边界 handler（注入同一对临时 store），新增 fs 故障注入真实浏览器点击流用例：运行时写降级 + 内存熔断 → 真实点击「隔离并重建」「全部清除」→ 两条失败 toast 零主目录/OS 用户名且 EACCES 错误码可读 → 故障清除后重建恢复闭环；测试夹具默认临时 store 隔离，绝不读写真实 `~/.paseo`。先红后绿证据见 `artifacts/self-check-133/fix-140a/`（不入 Git）：契约层旧代码 18/19 红、UI 层旧桥新用例红（toast 逐字渲染主目录），修复后契约 23/23 + verify:ui 15/15 + 全套门禁绿。
- 派单 137-A（R46 集中根治，audit-136-z1 立项，仅推 dev 不发版）：① M1 必修——主目录路径脱敏全仓横扫根治：`dsh-ephemeral-cleanup`/`dsh-patch`/`state-store`/`dsh-sync`/`engine`/`managed-provider`/`models`/`index.server` 共 8 文件的路径诊断出口逐点包 `redactHomePath`（134-C 点名外的同类漏网一次统一修复），锁死 `#loadBlockedError`/`#runtimeWriteDegradedError` → `persistenceError` → 设置屏 hint 与 `discoveryError` → 设置屏 hint 两条 UI 展示链零 OS 用户名/主目录泄漏；维持不并入全局脱敏漏斗边界（Windows tmpdir⊂homedir）。② S1 `verify:ui` 移植 session-workbench SW-01 有界收尾（每步 5s 超时帽 + SIGKILL 兜底 + `server.closeAllConnections()` + try/catch 故障隔离，顶层 setup 抛错同样清理 server 句柄，不吞主失败、不翻退出码），新增 `tests/ui-e2e/teardown.ts` 与 `tests/teardown-bounded.test.ts`。③ O8 `verify:ui` 增补 390×844 供应商编辑器展开态真实点击与无裁切/零横向溢出几何断言；DOM 替身 VIEW_BASE 对齐真实宿主 react-native-web `view$raw` 的 `minWidth:0/minHeight:0`（0.22.2 web bundle 只读实证），消除窄屏假溢出。④ C1 `requirements.paseo` `>=0.22.0` → `>=0.22.2`（母版 137-M REQUIRED_PASEO 对齐，`sync-gates --apply` 同步门禁与共享连接模块）。先红后绿证据见 `artifacts/self-check-133/fix-137a/`（不入 Git）。验收返工：M1 全部 16 处包裹出口统一翻转为先脱敏后截断 `sanitizeLogText(redactHomePath(...))`——自定义/长主目录路径跨 200 字截断边界时先截断会截断 home 前缀致匹配失败、漏出用户名残片（对照 dsh-launcher 既有正确顺序，M1-U10 跨边界回归锁定，全仓零倒序残留）。
- 派单 134-C（DSH-01/02/03，audit-133-g1 立项，仅推 dev 不发版）：① DSH-01 维持「零空闲子进程」deferred connect 架构（不加后台预热），REQUIREMENTS.md 非目标与显式取舍补充显式取舍说明（重载后首开 ~25s 中 base connect 占 78%/19.65s、热开 ~5s，为避免空跑常驻闭源 dsh 子进程有意保留按需启动）。② DSH-02 `server/log-sanitize.ts` 新增 `redactHomePath`（OS 主目录前缀按平台大小写规则归一为 `~`，兼容 `\`/`/` 分隔符，其他用户 `X:\Users\<name>`、`/home/<name>`、`/Users/<name>` 段安全脱敏），base connect 完成/宽限降级两条 `cmd=` 诊断与生成启动器 spawn/transcript/projcache 路径诊断整段（含 err.message 内路径）经其脱敏，OS 用户名不再进入 daemon 日志；绝不并入全局 `redactLogSecrets`/`sanitizeLogText`（Windows tmpdir 位于 homedir 内部，防误伤既有临时目录断言）。③ DSH-03 `index.server.ts` 直调 `registerProvider`/`registerUsageSource`/`notifications`（底线 >=0.22.0 内必然在位），移除过时旧宿主降级注释，测试替身横扫补齐。④ 修正陈旧「cage runs 0.22.1」事实描述为四机均 0.22.2（`requirements.paseo` 暂维持 >=0.22.0，由 134-D 统一抬升）。先红后绿证据见 `artifacts/self-check-133/fix-134c-ag-dsh-sw/`（不入 Git）。

### v0.9.10（2026-12-21）

- 派单 131-C（R44）：`qwen4-max` 官方思考档位移除供应商不支持的 `minimal`（实测 HTTP 400：level "minimal" not supported, valid levels: low, medium, high），`supportedLevels` 收敛为 `["off", "low", "medium", "high", "xhigh", "max"]` 并新增「不支持 minimal」note；`defaultSelectedLevels` 保持 `["off", "low", "high", "xhigh"]`。显式 `"minimal"` 经 R41 `resolveThinkingOptionFor` 未声明档位映射安全落到最高已声明档 `"max"`，设置界面未展开时不渲染 minimal 芯片。全局 `ALL_THINKING_LEVELS` / `MODEL_THINKING_ORDER` / `THINKING_LEVELS`、`o*` / `gpt-*` 与通用 `^qwen` 的 `minimal` 全部保留不变。先红后绿证据见 `artifacts/self-check-0222/fix-131c-qwen-minimal/`（不入 Git）。

### v0.9.9（2026-12-21）

- 派单 125-Fix-Z101：同步共享母版脱敏门禁 `check-log-sanitize.mjs` 的 `console.*` 全覆盖（consoleRe 扩展至 log/warn/error/info/debug/dir/trace/table，并覆盖 `process.stdout/stderr.write` 全部生产日志出口）；本仓仅同步该门禁脚本，运行时代码零改动。
- 派单 122（R41）：① `inferOfficialThinkingProfile("glm-5.4")` 收敛为仅 `["low", "high", "max"]`（不支持关闭思考或 `medium`）；② 新增 `SupplierStore.resolveThinkingOptionFor`，在 `session.open` 与 `configure`（`target === "thinking"`）将未声明 `"off"` 托管思考模型的 `"off"` 映射为最低已声明开启档位（如 `"low"`），其他未声明档位（如 `"medium"`）映射为最高档；③ `buildManagedProvidersPatchObject` 按最小安全原则写入 provider 级 `reasoning` 默认值（仅当全部模型均为思考模型、存在未声明 `"off"` 模型且有公共非 `"off"` 交集时写入，避免误伤非思考模型及不含 `max` 的 `qwen4-max`）。先红后绿证据见 `artifacts/dsh-provider-cleanup/red-baseline-dsh-r41.log`（不入 Git）。
- 派单 120-C（DSH-01..06）：网络断连/网关失败统一分类为 502 `supplier_unavailable` 短冷却并支持故障转移（任务级错误与网络/网关错误分离，设置页展示短冷却倒计时与 `lastError`）；上游代理两阶段超时（建连/CONNECT/TLS 默认 15s `connectTimeoutMs`，连接完成后切换请求超时）；`model-fetcher` 错误脱敏补齐 Bearer/URL userinfo/敏感 query/键值赋值/密钥前缀；SDK（plugin/client）精确 pin `0.22.2`（`requirements.paseo` 保持 `>=0.22.0`）；`verify:ui` 接入真实 StateStore 状态机（短冷却/quota/half-open/点击清除熔断）与 390×844 窄屏无水平溢出回归；G1-MASTER-04 同步清理旧凭据 `readLocalCredentialText`/`legacyLocalCredential`/`sockPath` 引用。

### v0.9.8（2026-12-20）

- 派单 100-C（R31，audit-98-g2 高价值优化 + 新门禁 G1-12 真实漏脱敏根治 + L-5 底线抬升，仅推 dev 不发版）：① DSH-1 畸形模型元组确定性快速失败——`checkManagedModelSelection` 新增 malformed 判定（`[` 开头 `]` 结尾 + 含逗号 + JSON 非法或非二元非空字符串数组），`openSetup` 早于 `ensureInner()` 零进程开销拒绝、`session.configure` 统一拦截，报错列出收到串并指引正确格式 `["供应商","模型"]`；普通模型 ID 与合法元组行为 100% 不变（真实线上案例 `[tokenplan,qwen4-max]` 回归锁定 0 次内层连接）。② DSH-2 生成启动器内 6 处错误回调 `process.stderr.write`（taskkill/spawn/transcript/projcache/会话清理/总清理）整段接入自包含零依赖 `sanitizeLogText`（邮箱/Bearer/URL 凭据/密钥键值/≥32 位长秘密串先脱敏再限长 200），全文件横扫无遗漏，真实进程级注入回归先红后绿。③ L-5 `requirements.paseo` `>=0.21.5` → `>=0.22.0`（四机统一 0.22.1；本仓生产代码无 <0.22.0 降级分支，横扫确认），现时态契约叙述同步；G1-14 共享 `local-daemon-connection.ts` `redactAndCapLog` 严格限长经 sync-gates 母版同步。先红后绿与全门禁、verify:ui 5 连跑证据见 `artifacts/optimize-check-97/fix-100c-sw-ag-dsh/`（不入 Git）。
- 派单 82-B2（R26 G6）：新增真实浏览器 UI 交互 E2E 门禁 `verify:ui` 并串入 `npm test`（`tests/ui-e2e/`）。仅 devDependencies 添加 `playwright-core` + `react-dom`（安装跳过浏览器下载，回退系统 Microsoft Edge 无头，`CA_BROWSER_CHANNEL` 可覆盖），运行时零依赖污染。真实 react + react-dom 在忠实 Paseo 0.22.1 PageLayout 滚动壳体中渲染生产设置屏与供应商管理节；供应商 CRUD RPC 经 HTTP 桥接真实服务端 SupplierStore（临时目录），覆盖添加/保存/重开编辑器密钥零明文与 `[REDACTED]` 占位、跨 origin 保存拒绝文案像素可见、同 origin 占位回填、测试连通性/获取可用模型 loading 与结果态、模型勾选/推理档展开/手动添加模型 ID/供应商上下移排序，10 项真实点击与像素断言检查。REQUIREMENTS.md REQ-04 同步补齐真实浏览器绑定。

### v0.9.7（2026-12-20）

- Aligned the Paseo SDK pins to `0.22.1` (`@getpaseo/plugin` dev, `@getpaseo/client` runtime) and removed the temporary `0.22.0`-era compatibility dependency `zod-aot`: upstream `0.22.1` (#14061) inlines the `CompiledSchema` local interface in `ws-outbound.aot.d.ts`, so the host compiler's type scan no longer needs it (dispatch 76-B).

### v0.9.6（2026-12-20）

- Dispatch 65-B (R2-G2, C3): `fetchUpstreamModels` now wires `signal`/`isDisposed` into BOTH retry
  paths (transient-network and 502/503/504 gateway), not just the first request, so an abort/dispose
  during an in-flight retry cancels the outbound socket promptly instead of running to the full
  timeout (R2-G2-01). Regression: `tests/fix65b-c3.test.ts` (real hung HTTP server, retry in flight).
- Dispatch 65-B (R2-G2, C3): `execVersionWithTreeKill` enforces `maxBuffer` on stderr exactly like
  stdout (Node execFile semantics); an abnormal probe flooding stderr is tree-killed and rejects with
  `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` instead of growing unbounded within the timeout window
  (R2-G2-05). Regression: `tests/fix65b-c3.test.ts` (real .cmd + node grandchild stderr flood).
- Dispatch 65-B (R2-G2, C2): every raw error-object log exit across `server/` and `index.server.ts`
  (~27 sites: dsh-sync, dsh-ephemeral-cleanup, dsh-patch, engine, managed-provider, state-store,
  upstream-proxy, entry) is converged to `sanitizeLogText` (redact + 200-char cap); continuous-failure
  paths keep their existing throttle. New static invariant test `tests/fix65b-c2.test.ts` asserts zero
  raw error-object dumps (R2-G2-02), mirroring the shared C2 gate planned in dispatch 65-E.
- R2-G2-06 reclassified (audit premise corrected): the host dispatches ordinary plugin RPCs with
  `{ paseo }` only — no abort signal (`plugin-process.js` `invoke`; SDK `PluginHandlerContext` matches).
  The audited "forward context.signal" wiring is therefore not a real contract and was reverted;
  ordinary-RPC cancellation is an upstream SDK capability boundary, and `isDisposed` already covers
  plugin teardown. Subscription/hook contexts (which do carry `signal`) are unaffected.

### v0.9.5 (2026-12-20) — version-probe tree-kill, unified log hygiene, in-flight cancellation (R20, dispatch 51-B/53)

- G2-1: `inspect`/`status` version probes use the SDK's public `spawnProcess` + a private deadline +
  `terminateProcess` (Windows `taskkill /T /F` whole-tree kill), so a hung `dsh --version` behind a
  `.cmd` no longer orphans the node grandchild on timeout/abort/overflow (`server/dsh-installation.ts`,
  `server/managed-provider.ts`). ENOENT still maps to `not_installed`.
- G2-3/G2-6: new zero-dependency `server/log-sanitize.ts` (`redactLogSecrets` Bearer/URL userinfo/query/
  key=value/≥32-char runs, `sanitizeLogText` redact-before-cap, `createFailureThrottle` first+every-10th);
  persist/recovery/auto-close/catalog-callback logs converged to it.
- G2-4: `fetchDshDistTags` whole-request timeout detaches its abort listener (no accumulation on a
  long-lived signal). G2-5: `fetchUpstreamModels` first request honors `signal`/`isDisposed` for
  in-flight cancellation (retry paths completed in Unreleased above).
- Dispatch 53: synced `check-requirements.mjs` gate, exact ASAR Pickle reader in `check-host-compile`,
  and `redactAndCapLog` in the shared `local-daemon-connection.ts`. REQUIREMENTS.md archive added (12 REQ).
- Patch bump: observability/resource-safety fixes, no user-facing contract change; `requirements.paseo`
  stays `>=0.21.5`, SDK pins unchanged.

### v0.9.4 (2026-12-19) — installation surface + audit fixes (R16, dispatch 44-Y)

- B1-2: dsh-managed declares the 0.22.0 `installation` contract — `inspect` (resolved-launch
  `--version` probe, honest `not_installed`), `checkForUpdates` (npm dist-tags with the
  prerelease/stable comparison rule, bounded timeout, `unknown` on any failure) and public
  `installUrl` / `updateUrl` (npm package page). `update` is intentionally absent: per-host
  install layouts differ and upgrading would cut running DSH sessions, including the
  orchestrator's own. New module `server/dsh-installation.ts`; pure SemVer decision
  (`isPrereleaseDshVersion`, `resolveDshUpdateCandidate`) lives in `server/dsh-version.ts`.
- B1-3: the model-catalog refresh callback no longer silently swallows a synchronous throw
  (`server/models.ts`). Failures log a redacted, 200-char-capped message throttled by failure
  count (first, then every 10th); a successful callback resets the streak. Catalog results and
  best-effort breaker pruning are unchanged.
- B1-5: the `dsh_dispatch` `model` parameter description no longer hardcodes example model
  names (they went stale as the catalog changed); it points at the authoritative live list
  (`dsh_pool_status` `availableModels` when the session can call it, otherwise "当前可用模型")
  and warns against guessing names from memory. The dynamic tier selection logic is unchanged.
- New tests (corrected counts, R17 R2-6): as released in v0.9.4,
  `tests/dsh-installation.test.ts` had **19** cases (inspect paths, pure update decision,
  checkForUpdates degradation, real-HTTP dist-tags fetch incl. abort, registration shape without
  `update`), `tests/model-catalog-callback.test.ts` had 3 (log once / throttle / reset), and one
  `tests/server-entry.test.ts` case asserts the description carries no hardcoded model names in
  both tool-availability variants — 23 dsh cases; together with paseo-island-reporter's 1 case,
  dispatch 44-Y added **24** new tests across both repos (the earlier "22 / 26" wording was a
  miscount). Unreleased dev follow-up (dispatch 47-Y) adds 2 dsh cases: 1 whole-request timeout
  case in `dsh-installation.test.ts` (now 20) and 1 Bearer-redaction case in
  `model-catalog-callback.test.ts` (now 4); the B1-3 log now redacts via `redactSecretFromError`
  before the 200-char cap, matching the "redacted" claim above.
- Patch bump per dispatch 44: the installation surface is additive and optional (inert on
  pre-0.22.0 hosts); `requirements.paseo` stays `>=0.21.5`, SDK pins and the shared
  local-daemon connection module are unchanged.

### v0.9.3 (2026-12-19) — Paseo 0.22.0 adaptation (R13, dispatch 34/36)

- SDK pins raised to 0.22.0 (`@getpaseo/plugin` dev, `@getpaseo/client` runtime).
  `requirements.paseo` stays `>=0.21.5`: the bundled client speaks the unchanged hello wire
  format and no 0.22.0-only host API is used, so this is a compatibility release (patch).
- The single local-daemon dial boundary now passes the safely-read `local-credential` token
  once per open as the static `DaemonClientConfig.legacyLocalCredential` string (0.22.0
  removed the per-attempt `localCredential` function). Owner IPC still never reads or sends
  a credential; the hello wire format (`auth.kind = "localCredential"`) is unchanged.
- Shared connection module synced (dispatch 34-S5): 0.22.0 contract notes plus the
  old-supervisor `worker-owner-endpoint.json` compatibility fallback (fail-closed adoption).
- DSH upgrade hint fixed: `DSH_UPGRADE_COMMAND` now carries
  `--allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs` — npm 11
  skips dependency install scripts by default, so the old hint installed dsh without its
  native modules. Version gate and real-dsh E2E re-verified on 0.3.0-rc.4 (drop-in;
  `MIN_DSH_VERSION` stays `0.3.0-rc.2`).
- New type-only runtime dependency `zod-aot` (public npm, exact pin `0.21.9`): protocol
  0.22.0's published AOT declaration file imports `CompiledSchema` from it while upstream
  ships it only as a devDependency, which made the host compiler reject any plugin bundling
  client 0.22.0. Declared in `dependencies` so the manifest build (`npm ci --omit=dev`)
  installs it; it never enters the plugin bundle (verified on the managed-install
  simulation's compiled output).
- Gate sync (dispatch 36): `scripts/check-host-compile.mjs` gains `--managed-install`
  (temp copy + `npm ci --omit=dev` + real host compiler), now a mandatory pre-release check.

### v0.9.2 (2026-12-19) — shared local-daemon connection module (R10, dispatch 27A/29A)

- Local daemon address resolution, multi-listen comma-split, wildcard mapping, local-only filtering, readiness/no-address error classification and the credential read are delegated to the fleet-shared `server/local-daemon-connection.ts` module (synced byte-identical from `scripts/templates/local-daemon-connection.ts` across the five connector plugins; `node:` builtins only). `server/local-daemon.ts` keeps the `LocalDaemonClient` dialer, the guarded `readLocalCredentialSafe` boundary and all source-text forward-contract patterns (`#openClient` re-resolves `paseo.pid`, owner IPC skips the credential, `createConnection: () => netConnect(socketPath)`, ErrorEvent unwrap). Behavior is unchanged; multi-listen `daemon.listen` values are now split correctly and the supervisor restart window (`paseo.pid.listen` null) is classified `not-ready` (wait) versus a genuine `no-address` config error.
- New regression tests in `tests/local-daemon-connection.test.ts` (multi-listen, null-listen readiness, non-loopback rejection, owner IPC priority, default loopback). All existing tests and gates retained. Patch bump: internal refactor, no user-facing behavior change; `requirements.paseo` stays `>=0.21.5`, SDK pins unchanged.
