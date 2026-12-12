# Error codes

**Design rule: verbatim first, interpretation second.** Every message the extension produces
starts with agy's own log line, unchanged. The Chinese hint after `→` is an interpretation of
*that line only*; nothing is inferred when agy reported nothing. If a turn ends without any
error line, the message states that and prints agy's last log lines verbatim.

`agy` reports upstream problems **only in its own log file**. It writes something like

```
E1123 22:45:19.320716  352 errorreport.go:282] agent executor error: generating and executing:
  transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high …
```

and never answers the ACP `session/prompt` request. A client that only speaks ACP therefore
waits forever. This extension tails the log file that belongs to the `agy` child process
(`~/.gemini/antigravity-cli/log/acp-server-*-<pid>.log`), reads **only the bytes appended
during the current turn**, and classifies the text.

The classification table is derived from

- [Gemini API error codes](https://ai.google.dev/gemini-api/docs/api-errors) — the authoritative list
  of `code` values and HTTP statuses.
- [Gemini API troubleshooting](https://ai.google.dev/gemini-api/docs/troubleshooting) — retry advice.
- [Antigravity CLI troubleshooting](https://antigravity.google/docs/cli/troubleshooting) — local
  environment failures (`keyring`, updater lock, PATH).
- The actual error lines found in `agy` logs, so the patterns match real output rather than
  documentation wording.

---

## When agy answers instead of erroring

One failure mode never reaches the log: when the call to Google fails at the transport layer, `agy`
writes a sentence into the reply instead of returning an error. The text is compiled into the `agy`
binary:

```
⚠ There was a network issue connecting to the server, please try again.
```

It is never shown as content. Where the reply *stopped* decides what happens next:

| Reply ended with | Interpretation | Action |
|---|---|---|
| nothing at all | the call failed before any output | re-send the turn (`PI_AGY_AUTO_CONTINUE_MAX`, default 2) |
| agy's own tool activity (`> agy read_file … ✓ done`) | it stopped mid-task | continue the turn automatically |
| ordinary prose or a question | it finished; the sentence came from a later call | keep the reply, drop the sentence, say nothing |
| anything else | cannot tell | keep the reply and add one line saying it may be incomplete |

A second sentence behaves the same way and must not be retried:

```
⚠ This service has been disabled in this account for violation of Terms of Service.
```

It is agy's way of reporting an account-level `403`, so the reply is not shown as content and the
message says the restriction is on the account, with the appeal address. Listing models can still
work while this is in place — the restriction applies to generation.

## Kinds

| Kind | Retryable | Matched text (abridged) | Meaning | Suggested action |
|---|---|---|---|---|
| `capacity` | yes | `No capacity available`, `UNAVAILABLE (code 503)`, `503` | Model is out of capacity | Switch model, retry later. Not a quota problem. |
| `rate_limit` | yes | `RESOURCE_EXHAUSTED`, `rate_limit_exceeded`, `too_many_requests`, `429` | Request rate too high | Wait 1–2 min, retry with backoff |
| `quota` | no | `quota_exceeded`, `reached the quota limit`, `resets at` | Subscription window exhausted | Wait for reset, switch model, or use another account |
| `payment` | no | `payment_required`, `prepay`, `credit balance` | Billing / credits | Add credits |
| `auth` | no | `Authentication required`, `invalid_grant`, `401` | Sign-in expired | Sign in again (`agy`) |
| `permission` | no | `permission_denied`, `project has been denied`, `403` | Account/project restriction | Check account eligibility and subscription tier |
| `model_not_found` | no | `model_not_found`, `unknown model`, `404` | Model not available | Choose another model |
| `context` | no | `prompt is too long`, `context length`, `too many tokens` | Context limit | Compact or start a new session |
| `deadline` | yes | `deadline_exceeded`, `504`, `408` | Upstream timeout | Retry |
| `blocked` | no | `safety`, `recitation`, `prohibited_content`, `spii`, `blocklist`, `unsupported language` | Policy block | Rephrase; do not resend unchanged |
| `malformed_output` | yes | `malformed_function_call`, `malformed_tool_call`, `unexpected_tool_call`, `missing_thought_signature` | Model emitted an unusable tool call | Retry once |
| `internal` | yes | `api_error`, `internal`, `500`, `501` | Server-side failure | Retry after a pause |
| `aborted` | no | `cancelled`, `499`, `aborted` | Request cancelled | Nothing to do |
| `invalid_request` | no | `invalid_request`, `failed_precondition`, `400` | Bad parameters | Simplify the request or switch model |
| `network` | yes | `transport error`, `connection reset`, `TLS handshake`, `EOF`, `proxyconnect` | Connectivity | Check network/proxy (`PI_AGY_PROXY`) |
| `local` | no | `keyring`, `advisory lock`, `update.lock`, `must be an absolute path` | Local environment | Re-authenticate; clear the updater lock |

Order matters: the list is evaluated top to bottom, so `transport error (Unavailable, HTTP 503):
No capacity available` classifies as `capacity` rather than `network`.

---

## Which lines count

Only lines emitted by agy's **real error paths** are considered:

| Accepted | Rejected (runtime chatter) |
|---|---|
| `errorreport.go:*` | `Monitor … FINISHED/SKIPPED` |
| `run.go:<line>] Run: attempt N failed` (without `retrying`) | `llm_monitor.go` |
| `agent executor error` | `keyring.go` / `auth.go` / `boot.go` |
| `error_code=` / `error_description=` / `status=4xx` | `reconcile_summaries.go` |
| `finishReason: SAFETY|RECITATION|…` | `cli_setting*` / telemetry |

Additional rules:

- A line containing `retrying` is ignored unless the cause is persistent (capacity, quota,
  auth, permission, model-not-found); agy retries transient failures itself.
- Monitoring output is not a turn failure, even with `triggered=true`.

## Noise filtering

`agy` also writes lines that look like errors but are normal runtime output:

| Pattern | Why it is noise |
|---|---|
| `play.googleapis.com … EOF` | Telemetry; fails whenever telemetry egress is blocked |
| `Singleflight refresh failed` | Background cache refresh |
| `Failed to poll ListExperiments` | Background experiment polling |
| `error getting token source` / `Not reloading plugin MCP servers` | Startup sequencing, resolves on its own |
| `loadCodeAssist` / `listExperiments` / `v2/userinfo` / `retrieveUserQuotaSummary` | Background metadata calls, unrelated to the current turn |
| `cli settings not available`, `Failed to read conversations directory`, `failed to get cs path` | Cosmetic warnings on first run |

Only lines outside that list are classified, and only bytes appended during the current turn
are read — an error from a previous turn cannot leak into this one.

---

## Partial results

When a turn fails after the model already produced text, the text is kept and the cause is
appended:

```
… produced so far …
---
⚠️ agy 上游容量不足 503（模型 gemini-4-neon-high）: …
以上为本轮已收到的内容；回复「继续」可从断点往下做。
```

The message is finalised as a normal reply (`stop`), not an error, so Pi does not retry the
whole turn.

---

## Auto-continue

A turn that ends without finishing is re-sent automatically:

| Setting | Default | Meaning |
|---|---|---|
| `PI_AGY_AUTO_CONTINUE` | on | Re-send after a retryable failure |
| `PI_AGY_AUTO_CONTINUE_MAX` | `2` | Maximum continuations per turn |

The continuation prompt carries the previous reason and asks the agent to resume from where it
stopped, without restating the plan. Non-retryable kinds (auth, permission, model-not-found,
quota, payment, context, blocked) are not retried. If the agy session died, it is reopened
(`session/load` + re-applying model/effort/mode) before the retry.

## Adding a kind

1. Add a rule to `RULES` in `src/upstream-errors.ts` (order = priority).
2. Add a message to `describeAgyFailure`.
3. Add a case to `test/upstream-errors.test.mjs`.

No other file needs to change.