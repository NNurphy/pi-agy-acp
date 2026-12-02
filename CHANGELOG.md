# Changelog

All notable changes to this project.
Format follows [Keep a Changelog](https://keepachangelog.com/), versioning follows
[SemVer](https://semver.org/).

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
