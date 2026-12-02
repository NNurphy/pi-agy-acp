# Changelog

All notable changes to this project. Format follows [Keep a Changelog](https://keepachangelog.com/),
versioning follows [SemVer](https://semver.org/).

## [0.2.0] - 2026-12-02

### Added

- **Bounded auto-continue.** A turn that ends without finishing (transient upstream failure,
  gate, empty reply) is re-sent automatically, up to `PI_AGY_AUTO_CONTINUE_MAX` times
  (default 2), with the reason and an instruction to resume instead of restating the plan.
  Disable with `PI_AGY_AUTO_CONTINUE=0`.
- **Verbatim-first errors.** Every failure message now starts with agy's own log line,
  unchanged, followed by one line of interpretation and advice. The interpretation never
  invents a cause that agy did not report.
- **Honest timeout message.** When a turn hits `PI_AGY_SAFETY_TIMEOUT` without any error line,
  the message says so explicitly and prints the last agy log lines verbatim.

### Fixed

- Classification only accepts **real error emitters** (`errorreport.go`, `run.go` attempt
  failures, `agent executor error`, `error_code=` / `status=4xx`, `finishReason`). Safety
  monitors, `llm_monitor`, `keyring`, `auth`, `boot` and summary-reconcile lines no longer
  abort healthy turns.
- Background metadata calls (`loadCodeAssist`, `fetchUserInfo`, `fetchAvailableModels`,
  `listExperiments`, `retrieveUserQuotaSummary`) never count as turn failures — only
  `streamGenerateContent` does.
- agy's own transient retries (`… retrying`) are no longer pre-empted unless the cause is
  persistent (capacity, quota, auth, permission, model-not-found).
- Noise matching is case-insensitive.
- Auto-continue reopens a dead agy session (resume + re-configure model/effort/mode) instead
  of failing with `agy ACP session is not running`.
- The safety-timer promise is recreated per attempt; the previous one could reject instantly
  on the second attempt.

### Notes

- `PI_AGY_SAFETY_TIMEOUT` remains a last-resort guard against a turn that never settles. It
  is not a failure detector and does not infer a cause.

## [0.1.0] - 2026-11-25

Initial public release: ACP bridge to the Antigravity CLI, model catalogue, per-directory
execution modes, permission routing, structured error reporting.
