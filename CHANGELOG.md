# Changelog

All notable changes to this project.
Format follows [Keep a Changelog](https://keepachangelog.com/), versioning follows
[SemVer](https://semver.org/).

## [0.3.14] - 2026-12-26

### Fixed

- **Safe handling for all Pi internal summarization paths (compaction, `/compact`, branch summaries, and `/bug` reports).**
  Added `src/summarizer.ts` and `runOneShotNoToolPrompt` in `src/session.ts` to intercept Pi's internal summarization requests instead of sending them into a full-tool live `agy` session:
  - **Primary path**: delegates to an available configured direct text model via Pi's `modelRegistry` (zero `agy` spawns, live main session untouched, optional override via `PI_AGY_SUMMARY_MODEL`).
  - **Fallback path**: runs an isolated ephemeral `agy` one-shot process with `--dangerously-skip-permissions` stripped, every permission request unconditionally rejected, any `tool_call` update blocked and cancelled, system prompt + hard zero-tool framing prepended/appended, oversized `<conversation>` bodies middle-trimmed under 90 KB so trailing format instructions are never truncated, tight timeout (`PI_AGY_SUMMARY_TIMEOUT`, default 180s), and no `autoContinue`.
- **Single-step token usage normalization (`src/usage.ts`).**
  Tracks actual LLM rounds and ACP `usage_update` context occupancy so multi-step tool loops no longer report cumulative multi-million cached-read totals into Pi's context watermark (eliminating false silent-overflow auto-compactions), while preserving raw counters in `diagnostics`.
- **Multi-message turn delta & extension-injected context preservation (`src/transcript.ts`).**
  `splitTurnMessages` and `turnUserBlocks` recognize trailing extension-injected user context blocks (e.g., memory maps / project anchors) alongside the real user message, keeping the live `agy` session synced and reused across turns without per-turn respawns, preserving image blocks intact, and keeping the user's actual request at the end.
- **Bounded history replay budgets.**
  Enforced default 85 KB / 90–95 KB total replay budgets in `historyPreamble` and `buildAutoContinueReplayBlocks` (prioritizing recent turns plus an excerpt of the earliest user goal) so large replays never push the user's latest message past `agy`'s ~136 KB input cutoff.
- **Eliminated double retry amplification across plugin and Pi.**
  Added `preventOuterPiRetry` (`src/usage.ts`) so errors after `autoContinue` exhausts retries (or known non-retryable / timed-out errors) do not trigger Pi's outer `isRetryableAssistantError` loop on top of plugin retries.
- **Abort grace period with forced child cleanup.**
  `AgySession.prompt` now enforces a short grace period (`PI_AGY_ABORT_GRACE_MS`, default 4000ms) after sending `session/cancel`; if a hung `agy` process does not settle in time, its process tree is forcibly closed so Pi's abort never hangs indefinitely.
- **Session boundary hardening.**
  - Tracks per-session `cwd` from Pi lifecycle hooks (`session_start` / `agent_start` / `session_switch`) and `/agy-mode` instead of relying only on `process.cwd()`.
  - Remembers `agySessionId` on first live activity so a first-turn mid-work crash can attempt real `session/load` resume, while terminal failures clear remembered state cleanly.
  - Rejects Pi 1.9.1 `CacheWarmer` 1-token background probes immediately with zero `agy` spawns.
  - Maps `max_tokens` on normal agentic turns to `stopReason: "stop"` with a clear continuation note (retaining `rawStopReason: "max_tokens"`) so Pi does not enter a false `isRecoverableLength` overflow-compaction loop.
  - Records `session` and `summary` launches accurately in the spawn ledger (`recordSpawn`).

### Tests

- Added `test/transcript-and-summary.test.mjs`, `test/session-abort-and-oneshot.test.mjs`, and `test/pi-agy-alignment.test.mjs` (+42 tests; 136/136 passing).

## [0.3.13] - 2026-12-26

### Fixed

- **Full context replay on `autoContinue` session rebuild (prevents cross-project context leaks).**
  When `autoContinue` encounters a dead agy child (`!session.alive`) and `openSession(..., { tryResume: true, accountKey })` falls back to a fresh session (`resumed: false`) or an unsynced session, the plugin no longer sends a bare "继续" prompt. Instead, it replays the explicit working directory (`cwd`), an explicit directive forbidding scans of other `~/.gemini/antigravity-cli/brain` directories, earlier Pi transcript history (`historyPreamble`), the current turn's original user message (`userBlocks`, preserving image blocks), and a summary of partial text/tool progress produced before interruption. Reopened sessions also run the same `accountKey` / non-empty `availableModels` / target-model checks as initial startup, and `syncedLength`/`syncedHash` (plus `remembered` account tracking) are kept consistent so subsequent turns never misjudge sync state.
- **Inactivity watchdog replacing fixed turn-duration hard kill (`PI_AGY_SAFETY_TIMEOUT`).**
  Converted `safetyTimer` in `src/stream.ts` from a one-shot turn-start timeout into a resettable inactivity watchdog fed by every live update (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `_permission_request`, `_permission_answer`, `usage_update`). Long-running active tasks no longer get killed at the 60-minute mark.
- **Schedule-wait awareness & truthful timeout diagnostics.**
  When agy schedules a timer (`DurationSeconds`, `Timer:` output, or 5-field `CronExpression`, as well as active `scheduleCompleted` waits), the watchdog automatically extends its deadline to `max(idleTimeoutMs, remainingMs + graceMs)`. Added the missing `AgySession.cancel()` method so timeout cancellations actually send `session/cancel`, and updated timeout messages to distinguish continuous inactivity duration from total turn elapsed time.

### Tests

- Added `test/stream-resilience.test.mjs` covering `autoContinue` full replay on `resumed: false`, reopened `availableModels`/model validation, inactivity watchdog renewal across all live event types, real silence cancellation (`session/cancel`) and wording, `schedule` waits longer than the idle threshold, and pure helper edge cases.

## [0.3.12] - 2026-12-26

### Fixed

- **Immediate startup model availability & full convergence on account downgrade.** Provider
  registration now seeds `createProvider` with the synchronously loaded cache for the active
  account while wrapping `getModels()` / `getAllModels()` to filter by the active account's
  `discovered` set. Models are resolvable immediately before `models-store.json` restoration
  finishes, and switching to an account with fewer models no longer leaves higher-tier models
  stuck in memory (`getModel()` / `getModels()`). Initial `registeredSignature` remains empty
  so the first `session_start` still performs a zero-spawn `syncModelRegistry` pass.
- **Atomic writes for shared state JSON & corruption protection.** Added `src/atomic-json.ts`
  (sibling temp file + `renameSync` with short Windows retry on `EPERM` / `EBUSY` / `EACCES`).
  `catalogue.ts`, `accounts.ts` (`saveAccounts` / `setManualAccount`), and `mode.ts` now persist
  atomically. `catalogue.ts` logs a diagnostic summary when the catalogue file fails to parse or
  has an invalid top-level shape and skips write-backs while corrupted instead of overwriting the
  original file with empty state (`withRefreshLock` keeps its exclusive `wx` lock semantics).
- **Actionable masked warning when the active account lacks a session's model.** On
  `session_start` and after `syncModelRegistry`, the plugin resolves the session's target model
  from `sessionManager.getBranch()` (falling back to `ctx.model`) so it still detects the mismatch
  after Pi falls back to a default model. When the active account has a non-empty catalogue that
  omits the requested `agy-acp` model, it notifies with a masked account identifier (never a full
  email address) and a clear Chinese hint explaining that the active account does not include the
  model. Empty catalogues do not trigger a false warning.

### Tests

- Added `test/session-resilience.test.mjs` covering immediate startup catalogue resolution and
  downgrade convergence, atomic writes and corrupted-catalogue preservation, masked unavailable-model
  warnings (including empty-catalogue suppression and email-only masking), and rapid
  `resume`/shutdown + concurrent `syncModelRegistry` + file-watcher convergence with zero spawns.

## [0.3.11] - 2026-12-19

### Added

- **Mihomo Controller hot-switching for `external` proxy profiles.** External accounts can now set
  optional `controller`, `secret`, and `group` fields. When `controller` + `group` are present,
  `/agy-node` reads that select group's current node (`now`) and its own candidate list (`all`) via
  `GET /proxies/{group}`, optionally probes node latency via
  `GET /proxies/{node}/delay?timeout=5000&url=https://www.gstatic.com/generate_204`, switches with
  `PUT /proxies/{group}` (`{"name":"<node>"}`), and then probes the account's local port once
  with `generate_204`.
  - No engine is started, stopped, or restarted for external profiles; session routing still only
    points `HTTPS_PROXY` / `HTTP_PROXY` at the account port.
  - All controller requests go directly to the controller URL and ignore
    `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`, so a dead current node cannot block switching.
  - `/agy-node` never offers nodes outside the configured group's `all` list; accounts without
    `controller`/`group` keep the plain external behaviour ("no plugin-selectable nodes").
  - Managed profiles and their subscription-based `/agy-node` flow are unchanged.
- **Documentation for running a shared proxy core.** README / README.zh-CN / docs/ACCOUNTS now
  describe the required mihomo/Clash.Meta capabilities (per-account mixed ports, external-controller
  API, named `select` groups, REST endpoints) and how to configure and use the plugin when you
  already run a long-lived multi-port core.

## [0.3.10] - 2026-12-17

### Fixed

- **`/agy-node` still works when the current node is down.** It reads the local node list
  immediately instead of trying to refresh a stale subscription first, so switching away from a
  dead node never waits on the network.
- **Subscription downloads bypass proxies.** When no local node list exists yet, the subscription is
  fetched directly (`curl --noproxy '*'`, proxy environment variables cleared), so an unhealthy
  ambient proxy cannot block retrieving the node list.

## [0.3.9] - 2026-12-16

### Added

- **Per-account model catalogues and automatic Pi registry sync.** Model catalogues are now cached
  per account (`accounts.<key>.rows` in `pi-agy-acp-catalogue.json`). Switching accounts (via
  `/agy-account use` or an external account manager) automatically syncs Pi's own model store
  (`models-store.json`) and live runtime snapshot through `modelRegistry.refresh(...)`:
  - Switching back to a previously cached account starts **zero** `agy` processes.
  - Switching to an uncached account uses an exclusive per-account refresh lock (`withRefreshLock`)
    and routes through that account's own egress proxy so only one `agy models` lookup runs across
    concurrent columns.
  - Switching to an account with fewer models cleanly replaces the active provider models rather
    than leaving higher-tier models behind.
- **`/agy-node [account] [query]` command.** Pick and pin a proxy node for any managed account
  from its subscription list (grouped by region or filtered by query), rewrite its egress config,
  restart the exit, and probe `204` end-to-end.
- **`/agy-acp-sync` command.** Sync the active account's catalogue into Pi on demand (starts `agy`
  once only if that account has no cached catalogue yet).

### Fixed

- **Empty/failed model refreshes no longer wipe Pi's stored catalogue.** `fetchModels()` now throws
  on gate refusal, proxy failure, or empty `agy models` output instead of resolving `[]`, preventing
  Pi from overwriting `models-store.json` with an empty list.
- **`/agy-acp-refresh` now uses the active account's egress proxy** and refreshes Pi's live model
  registry rather than only writing the extension's cache file.
- **Per-account failure backoff and session tracking.** Refresh backoff is tracked per account,
  and active ACP sessions are re-opened when the active account key changes.

## [0.3.8] - 2026-12-16

### Added

- **Scheduled wait indicator (`agy-wait`).** When `agy` calls `schedule` and pauses to wait for a
  timer or cron trigger, the extension sets Pi's `agy-wait` status indicator (including the timer
  duration when reported) and clears it automatically when activity resumes or the turn ends.

### Changed

- **Shared egress now uses per-process leases.** A managed egress engine is spawned detached and
  tracks each active Pi process under `state/egress/<account>/leases/<pid>.json`. Closing one
  session or column releases only its own lease and prunes dead PIDs, leaving the shared exit
  running until the last live Pi process exits. `/agy-account stop <id>` still stops the exit
  immediately.

### Fixed

- **Reply tail is no longer held back across long mid-turn pauses.** The 160-character bailout
  window now flushes automatically after 1.5 s of silence (and before tool calls or thinking
  output) while still intercepting any standalone upstream failure sentence sent afterward.

## [0.3.7] - 2026-12-14

### Added

- **The egress path is logged, so a network failure can be explained afterwards.**
  `state/egress/<account>/pi-agy-egress.log` records every health probe, spawn, stop, exit and the
  proxy used for each turn; the engine's own log (`mihomo.log`) is kept next to its config. Every
  line carries the engine pid (`spawned pid=…`, `stop requested pid=…`, `engine exited pid=…`), so a
  process that disappears can always be traced instead of guessed at.
- **The health probe completes TLS and requires `204`.** A `CONNECT` that returns `200` proves nothing:
  with the link cut it still returns `200` while real requests fail, so a dead exit looked healthy and
  agy then failed its token refresh with `EOF` → `Authentication required`. Do not regress this back
  to a CONNECT-only check.
- `scripts/diagnose.mjs` — a one-shot, read-only look at profiles, start ledger, ports, processes and
  the tails of both logs (`node scripts/diagnose.mjs --tail 200`). It prints ids, never emails or
  tokens, so its output is safe to paste.

### Changed

- **The exit lives as long as the process, not as long as one session.** It is now started, reused or
  restarted when a turn begins, and stopped only when the session is really closed (`reason: quit`),
  when the engine process exits, or when the account changes. Switching, resuming or forking a
  session, and reloading extensions, leave it running — reading a long answer is not idling, and
  stopping the exit then cut it out from under a running task.
- **The exit is booked the moment it spawns**, not after it becomes healthy: `instance.json` gets
  `{pid, port, ready:false}` right away and is flipped to `ready:true` after the 204. An engine that
  never became healthy therefore still has a pid on disk — before this, such a process was owned by
  nobody and could not be traced afterwards.
- A `ready:false` record younger than 25 s is treated as *warming*: another column that wants the same
  account waits up to 10 s for it instead of killing it. Older than that, it is ours and broken and
  gets replaced.

### Fixed

- **Every cold start of the exit failed** on `undefined accountId`.
- **A stale exit we started ourselves is taken down and replaced** instead of reporting "port busy —
  not started by this plugin". A port held by someone else's process is still refused rather than
  killed.

### How to use

Nothing to configure. The new logs appear under `~/.pi/agent/state/egress/<account>/`, and
`/agy-acp-status` shows the same picture live. When agy stops responding, run
`node scripts/diagnose.mjs` first: `token refresh failed … EOF` means the network, `Please sign in`
means the account.

## [0.3.6] - 2026-12-12

### Changed

- **agy is only started for real work.** The model catalogue used to be re-read by a sign-in check, a
  model-list request and the status command — each of those started a full agy process, and a failed
  read invalidated the cache so the next request started another one. On a measured day this produced
  687 agy starts against 20 actual sessions.
- The catalogue is now remembered from what an agy session already reports (no extra process) and
  read from disk everywhere else:
  | Path | Before | Now |
  |---|---|---|
  | sign-in check | 1 process | 0 |
  | model list | 1 process | 0 |
  | `/agy-acp-status` | 1 process | 0 |
  | opening or resuming a session | 1 + 1 | 1 |
- `/agy-acp-refresh` re-reads the catalogue on demand; it is the only command that starts agy for
  this purpose.
- A failed refresh no longer retries on every request: backoff grows 30 s → 2 min → 10 min → 30 min.
- Every agy start is counted per day by reason, shown by `/agy-acp-status`, so the process count can
  be compared with actual usage.
- **A process gate refuses runaway starts.** Since Pi and pi-shell call agy through this extension, the
  extension is where a loop has to stop: a `403 Terms of Service` pauses starts for 30 minutes, more
  than 8 starts in 10 minutes or 200 in a day is refused, and every refusal is reported instead of
  retried. Limits are configurable; `/agy-acp-status` shows the current gate.
- **`PI_AGY_COMMAND` now holds on every path.** It was read from the provider environment only, so a
  session could run a different agy than `agy models` did — the variable silently did nothing for the
  session path. One resolver now answers for both: provider environment → process environment → usual
  install location → `agy` on `PATH`. An explicit value is used as given (a wrong path fails loudly
  rather than falling back), and `/agy-acp-status` prints which binary is in use and why.

### Fixed

- The reply filter crashed when a turn streamed (`Cannot access 'appendText' before initialization`).

## [0.3.5] - 2026-12-12

### Fixed

- **The failure-sentence filter was never fed.** It was created and finished, but streamed text never
  went through it, so the guarantee added in 0.3.4 was silently dead and the sentence still appeared
  in replies. Filtering now lives in `reply-stream.ts` with an end-to-end test that feeds chunks in
  and checks what comes out.
- **An account restriction was reported as a network problem.** `HTTP 403` /
  `PermissionDenied` / `Terms of Service` lines were classified as a retryable connection failure, so
  the extension retried and advised checking the proxy. They are now a non-retryable permission
  failure, and the account notice `This service has been disabled …` is recognised as agy's own
  error sentence: it is never shown as the reply, and the message points at the appeal page.
- **A network hiccup could empty the model list.** `fetchModels` recorded an empty catalogue as "this
  account has no models" and filtered everything out; the provider was also registered with an empty
  list. Both now fall back to the last catalogue read successfully.
- **The sign-in check treated an empty catalogue as signed out**, which surfaced as
  `No API key found`. Only an explicit sign-out now refuses the credential; a failed catalogue read
  falls back to the stored copy.
- The local build's `config.ts` was missing `stateDir`, so the cached catalogue was always read from
  the wrong path.

## [0.3.4] - 2026-12-09

### Fixed

- **The failure sentence is removed wherever agy puts it.** It usually arrives appended to the end of
  a long reply, not as the whole reply, so the earlier whole-turn check never saw it and the sentence
  reached the transcript — a run then looked finished and needed a manual "continue". The tail of the
  stream is now held back and any trailing occurrence is dropped.
- **Whether the turn continues depends on where the reply stopped.** Nothing produced, or stopped on
  agy's own tool activity → the turn continues automatically. Stopped on ordinary prose (often a
  question to the user) → the reply is finished, so it is kept and nothing is added. Anything else →
  the reply is kept with one line noting it may be incomplete.

## [0.3.3] - 2026-12-05

### Fixed

- **The plugin no longer borrows a proxy client's bundled core.** Starting `verge-mihomo.exe` out of
  the client's own installation made the client believe a core was already running, and its
  background service then refused to start. The engine is now resolved from `PI_AGY_EGRESS_BIN`, the
  plugin's own copy in `<state>/egress/bin/`, or `mihomo` on `PATH` — never from a client's directory.
  `/agy-account doctor` warns if a client-bundled core is configured.

## [0.3.2] - 2026-12-05

### Fixed

- **Pinning a node with metacharacters now pins exactly.** Node names commonly contain `|`
  (`🇯🇵日本高速02|BGP|CUCM`); used unescaped inside the group filter, the `|` became regex
  alternation and the group matched unrelated nodes — for example a pinned Japan node egressed via
  Hong Kong. Names are escaped before being used as a filter.

## [0.3.1] - 2026-12-05

### Fixed

- **agy's failure sentence is retried instead of shown as an answer.** When the upstream call fails,
  `agy` sometimes returns `There was a network issue connecting to the server, please try again.`
  as if it were the reply — the turn then looked complete and nothing continued it. That reply is now
  recognised, held back from the transcript, and retried through the existing auto-continue path
  (`PI_AGY_AUTO_CONTINUE`, default 2). If every attempt fails, the turn ends with the upstream cause
  instead of a dangling sentence.

## [0.3.0] - 2026-12-03

### Added

- **Account profiles**: bind an Antigravity account (matched by email) to its own network egress.
- `/agy-account` command: `list` · `add` · `edit` · `remove` · `use` · `test` · `stop` · `doctor` · `engine`.
- `external` egress: reuse a port that is already running (for example your proxy client).
- `managed` egress: start the engine only while the account is active, stop it when the account
  changes, after ten idle minutes, or on shutdown.
- Engine discovery: `PI_AGY_EGRESS_BIN` → `mihomo` on `PATH` → common install paths, including the
  core shipped with desktop proxy clients; `/agy-account engine install` downloads one on request.
- **Subscription URLs are first-class**: the engine config (proxy-provider, one group, one
  catch-all rule) is generated, so no YAML has to be written by hand. A local config file is also
  accepted and used as-is.
- Node choice: lowest-latency inside a region (default), or one pinned node. Node names from a
  subscription are grouped into regions (`新加坡 (6)`, `香港 (2)`, …) so every picker stays short.
- Guided setup where each question is asked once and defaults come from the machine: the mailbox
  defaults to `<account-id>@gmail.com`, the exit port is the one in use or the first free one.
- `/agy-account test <id>` starts the egress and probes the Antigravity endpoint through it.
- After saving a profile, the wizard offers to switch the current session to an `agy-acp` model.
- Profiles are validated before saving: port range, node source, config file readability, and that a
  pinned node exists.

### Changed

- The model catalogue is captured through the **active account's** egress, so a different account can
  also mean a different model list, and a stale catalogue no longer survives an account switch.

### Fixed

- The provider-scoped environment Pi passes could override `HOME`/`USERPROFILE`, which made agy read
  another profile's keyring and fail every turn as "not signed in".
- A port that was listening was treated as usable; the plugin now performs a CONNECT health check
  before handing the proxy to agy.
- A managed engine bound a DNS port that could collide with the host proxy; generated configs leave it
  unset.
- A model list cached to disk seeds the provider at startup, so `--model provider/id` resolves before
  discovery finishes.

## [0.2.0] - 2026-12-02

### Added

- Auto-continue: a turn that ends without a result is re-sent up to
  `PI_AGY_AUTO_CONTINUE_MAX` times (default 2), with the reason and an instruction to resume
  from the breakpoint. Toggle with `PI_AGY_AUTO_CONTINUE`.
- Failure messages quote agy's original log line first, followed by one line of
  interpretation and a suggested next step.
- Timeout messages state that agy returned no error, and include agy's most recent log lines.

### Changed

- Errors are detected only from agy's own error output: `errorreport.go` lines for
  `streamGenerateContent`, `run.go` attempt failures without `retrying`, `agent executor
  error`, `error_code=` / `status=4xx`, `finishReason`.
- Background metadata calls (`loadCodeAssist`, `fetchUserInfo`, `fetchAvailableModels`,
  `listExperiments`, `retrieveUserQuotaSummary`) do not affect a turn.
- Monitoring, keyring, auth, boot and summary-reconcile output is ignored.
- Noise matching is case-insensitive.

### Fixed

- Retries and continuations target a live agy session: if the child exited, the session is
  reopened and model/effort/mode are re-applied.
- The safety timer is created per attempt.

## [0.1.0] - 2026-11-25

Initial release: ACP bridge to the Antigravity CLI, model catalogue, per-directory execution
modes, permission routing, structured error reporting.
