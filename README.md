# pi-agy-acp

An experimental [Pi](https://pi.dev) extension that uses the **Google Antigravity CLI** (`agy acp`) as a model provider.

Antigravity is Google's agent-first development platform; its CLI exposes an
[Agent Client Protocol](https://antigravity.google/docs/cli/acp) (`ACP`) server.
This extension registers that server as a Pi provider, so the models your Antigravity
account can use (Gemini, Claude, …) show up in Pi's model list like any other provider.

```
Pi  ──▶  pi-agy-acp  ──ACP (JSON-RPC over stdio)──▶  agy acp  ──▶  Google
```

**This is not a proxy.** No traffic is intercepted or re-signed: the official `agy`
binary talks to Google, Pi only acts as the front end.

---

## Requirements

| Item | Version |
|---|---|
| Pi | ≥ 1.5 |
| Node.js | ≥ 22.19 |
| Antigravity CLI (`agy`) | installed and signed in |

Install and sign in to the CLI first:

```bash
# macOS / Linux
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Windows (PowerShell)
irm https://antigravity.google/cli/install.ps1 | iex

agy --version     # verify
agy models        # verify sign-in; prints the models your account can use
```

`agy models` must print rows. If it asks you to sign in, run `agy` once and finish the
browser flow.

---

## Install

**Option A — drop it into Pi's extension directory**

```bash
git clone https://github.com/NNurphy/pi-agy-acp.git ~/.pi/agent/extensions/pi-agy-acp
```

**Option B — keep it anywhere and reference it from settings**

```jsonc
// ~/.pi/agent/settings.json
{
  "extensions": ["/absolute/path/to/pi-agy-acp"]
}
```

Restart Pi (or `/reload`), then `pi --list-models | grep agy-acp`.

> A new engine process is required for code changes: in web front ends such as
> [pi-shell](https://github.com/NNurphy/pi-shell), open a new column or restart the app.

---

## Configuration

Every setting is optional; the plugin works with none of them.

| Variable | Default | Purpose |
|---|---|---|
| `PI_AGY_COMMAND` | auto-detected | Path to the `agy` executable. Auto-detection checks the platform's usual install location, then `agy` on `PATH`. |
| `PI_AGY_PROXY` | unset | Proxy for the agy child process (`http://127.0.0.1:7890`). Only applied when `HTTPS_PROXY`/`HTTP_PROXY` are not already set. |
| `PI_AGY_SKIP_PERMISSIONS` | `0` | `1` = auto-approve every tool call (`--dangerously-skip-permissions`). Only use in trusted workspaces. |
| `PI_AGY_MODE` | agy default | Execution mode: `default` / `accept-edits` / `auto` / `plan`. |
| `PI_AGY_HOME` | unset | Isolated home for agy, so your global agy rules/skills do not apply. |
| `PI_AGY_AUTO_CONTINUE` | `1` | Re-send a turn that ended without finishing (upstream hiccup, gate, empty reply) instead of stopping. |
| `PI_AGY_AUTO_CONTINUE_MAX` | `2` | Maximum automatic continuations per turn; only retryable causes are retried. |
| `PI_AGY_SAFETY_TIMEOUT` | `3600` | Seconds before a turn with no result is abandoned. A guard against hanging, **not** a failure detector. |
| `PI_AGY_WATCH_LOG` | `1` | Tail agy's own log to surface upstream errors. `0` disables. |
| `PI_AGY_LOG_DIR` | `~/.gemini/antigravity-cli/log` | Where agy writes `acp-server-*.log`. |
| `PI_AGY_STATE_DIR` | `<pi agent dir>/state` | Where profiles, mode choices and the model cache live. |
| `PI_AGY_ACCOUNTS_FILE` | `<state>/pi-agy-acp-accounts.json` | Account profile file. |
| `PI_AGY_ACCOUNT_SOURCE_FILE` | `~/.cockpit_tools/current_account.json` | Active account email used by the `auto` source. |
| `PI_AGY_EGRESS_BIN` | unset | Egress engine binary; otherwise `mihomo` on `PATH` or a known install location. |

### Commands

| Command | Description |
|---|---|
| `/agy-acp-status` | Show whether agy is reachable, how many models it reports, and live sessions |
| `/agy-mode` | Show the current execution mode for this folder |
| `/agy-mode plan` | Read-only planning: produce a plan, change no files, run no commands |
| `/agy-mode accept-edits` | Apply file edits automatically, still ask for commands |
| `/agy-mode auto` | Edits and sandboxed commands run automatically |
| `/agy-mode reset` | Clear the folder override |
| `/agy-account` | List account profiles: egress mode, port, instance status |
| `/agy-account add` · `edit` · `remove` | Configure which egress an account uses (subscription URL or config file; validated before saving) |
| `/agy-account use <id>` | Select the active account when no account manager is present |
| `/agy-account test <id>` · `doctor` · `engine install` | Check egress, check prerequisites, fetch an engine |

Modes are remembered per working directory and survive restarts.

---

## How failures are reported

`agy` writes upstream failures to its own log and does not answer the ACP request. This
extension tails the log file **belonging to the current agy child process**, reads only the
bytes appended during the current turn, and reacts to one signal only: an **actual error
line**.

**Every message is verbatim first, interpretation second:**

```
agy 原文：E1202 21:11:16 errorreport.go:282] agent executor error: transport error
          (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high
→ agy 上游容量不足 503（模型 gemini-4-neon-high）：该模型当下没容量，不是你的配额用完。
```

If agy reports nothing and the turn hits the safety timeout, the message says exactly that
and prints agy's last log lines unchanged — it never invents a cause.

### What counts as an error

| Accepted | Ignored |
|---|---|
| `errorreport.go` lines for `streamGenerateContent` | background calls (`loadCodeAssist`, `fetchUserInfo`, `fetchAvailableModels`, …) |
| `run.go:…] Run: attempt N failed` (without `retrying`) | agy's own retries (`… retrying`) |
| `agent executor error` | `Monitor …`, `llm_monitor.go` |
| `error_code=` / `status=4xx` / `finishReason` | `keyring.go`, `auth.go`, `boot.go`, `reconcile_summaries.go` |

Interpretations cover capacity, rate limit, subscription quota, payment, auth, permission,
model-not-found, context length, deadline, policy block, malformed output, server errors,
cancellation, bad requests, network and local environment. See
[`docs/ERROR-CODES.md`](docs/ERROR-CODES.md).

### Auto-continue

A turn that ends without finishing is re-sent automatically (default 2 times), with the
reason and "resume, do not restate the plan". Only retryable causes are retried; a dead agy
session is reopened first. Configure with `PI_AGY_AUTO_CONTINUE` / `PI_AGY_AUTO_CONTINUE_MAX`.

## Accounts and network egress

One account is active at a time (agy keeps a single OS credential). Binding an account to its
own egress port — and having the plugin start/stop that egress on demand — is specified in
[`docs/ACCOUNTS.md`](docs/ACCOUNTS.md).

## Limitations

- Pi's own tools do not participate in an agy turn: agy runs its own agent loop with its own
  tools, Pi only renders the result. To run Gemini with Pi's native tooling, use the Gemini API.
- History hand-off is textual: agy cannot import structured Pi history over ACP. When a
  session starts or branches, earlier turns are replayed as a transcript block.
- `agy acp` is documented but young; this extension is experimental and pins no agy version.
- Not affiliated with Google. Your use of Antigravity is governed by Google's terms.

## Development

```bash
npm test          # classifier unit tests (node:test, no dependencies)
pi -e ./src/index.ts --list-models | grep agy-acp
```

Layout: `src/config.ts` (all environment inputs), `src/acp-client.ts` (ACP transport),
`src/session.ts` (Pi session ↔ agy session), `src/stream.ts` (turn → Pi stream events),
`src/upstream-errors.ts` (error table). See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## License

MIT — see [LICENSE](LICENSE). Not affiliated with or endorsed by Google.