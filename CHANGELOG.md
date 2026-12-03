# Changelog

All notable changes to this project.
Format follows [Keep a Changelog](https://keepachangelog.com/), versioning follows
[SemVer](https://semver.org/).

## [0.3.0] - 2026-12-03

### Added

- Account profiles: bind an account (matched by email) to a network egress port.
- `/agy-account` command: `list` · `add` · `edit` · `remove` · `use` · `test` · `stop` · `doctor` · `engine`.
- `external` egress: reuse a port that is already running (for example your proxy client).
- `managed` egress: start the engine only when the account is active, stop it when the account
  changes or after ten idle minutes, and stop it on shutdown.
- Egress engine discovery: `PI_AGY_EGRESS_BIN` → `mihomo` on `PATH` → common install paths,
  including the core shipped with desktop proxy clients. `/agy-account engine install`
  downloads a release as an opt-in.
- Profile validation before saving: port range, a node source, and that the chosen nodes exist.
- **Subscription URLs are first-class**: the plugin generates the engine config (proxy-provider
  + one group + catch-all rule), so a user never has to hand-write one.
- Node choice in the wizard: lowest-latency by keyword, one fixed node picked from the list, or
  leave it to the config.

### Fixed

- The provider-scoped environment Pi passes could override `HOME`/`USERPROFILE`, which made agy
  read another profile's keyring and fail every turn as "not signed in".
- A model list cached to disk seeds the provider at startup, so `--model provider/id` resolves
  before discovery finishes.

### Changed

- Only models reported by `agy models` are listed.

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
