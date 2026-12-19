# pi-agy-acp

[![ci](https://github.com/NNurphy/pi-agy-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/NNurphy/pi-agy-acp/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-brightgreen.svg)](package.json)
[![status](https://img.shields.io/badge/status-experimental-orange.svg)](#limitations)

A [Pi](https://pi.dev) extension that uses the **Google Antigravity CLI** (`agy acp`) as a model
provider, so the models your Antigravity account can use — Gemini, Claude — appear in Pi's model
list like any other provider.

```
Pi  ──▶  pi-agy-acp  ──ACP (JSON-RPC over stdio)──▶  agy acp  ──▶  Google
```

**This is not a proxy.** Nothing is intercepted or re-signed: the official `agy` binary talks to
Google, Pi is only the front end.

中文文档：[README.zh-CN.md](README.zh-CN.md)

## What you get

- **Antigravity models inside Pi.** Streaming replies, tool calls rendered inline, thinking levels,
  model switching — the same experience as a native provider.
- **One account, one network exit.** Each Antigravity account can be bound to its own egress port;
  the plugin starts that egress when the account becomes active and stops it when it is not.
- **Failures you can read.** When `agy` reports an upstream error, the raw line is shown first and
  the interpretation second — never the other way round. Turns that end without finishing are
  re-sent automatically.
- **Modes per folder.** `plan` / `accept-edits` / `auto`, remembered per working directory.
- **Its own engine, never your client's.** A managed egress runs a copy of the engine that lives
  under the plugin's state directory. Your proxy client's own files are never used, so the client
  keeps starting normally.
- **Works with a long-running proxy core.** An `external` profile can attach to a Mihomo
  `external-controller` select group; `/agy-node` hot-switches that group over REST without
  starting, stopping or restarting the core.

## Contents

- [Requirements](#requirements) · [Install](#install) · [First run](#first-run)
- [Accounts and egress](#accounts-and-egress) · [Long-running proxy core](#using-a-long-running-proxy-core-external-mode--mihomo-controller) · [Configuration](#configuration) · [Commands](#commands)
- [How failures are reported](#how-failures-are-reported) · [Limitations](#limitations)
- [Development](#development) · [Documentation](#documentation) · [License](#license)

---

## Requirements

| Item | Version |
|---|---|
| Pi | ≥ 1.5 |
| Node.js | ≥ 22.19 |
| Antigravity CLI (`agy`) | installed and signed in |
| Local proxy core (optional, account egress) | mihomo / Clash.Meta-compatible, with one `mixed-port` per account and `external-controller` for node hot-switching (see below) |

```bash
# macOS / Linux
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Windows (PowerShell)
irm https://antigravity.google/cli/install.ps1 | iex

agy --version     # verify
agy models        # verify sign-in: prints the models your account can use
```

`agy models` must print rows. If it asks you to sign in, run `agy` once and finish the browser flow.

---

## Install

**Option A — inside Pi's extension directory**

```bash
git clone https://github.com/NNurphy/pi-agy-acp.git ~/.pi/agent/extensions/pi-agy-acp
```

**Option B — anywhere, referenced from settings**

```jsonc
// ~/.pi/agent/settings.json
{
  "extensions": ["/absolute/path/to/pi-agy-acp"]
}
```

Restart Pi (or `/reload`), then check the catalogue:

```bash
pi --list-models | grep agy-acp
```

> Code changes need a new engine process: in a web front end such as
> [pi-shell](https://github.com/NNurphy/pi-shell), open a new column or restart the app.

## First run

1. Sign in to `agy` once (see above) — the plugin never asks for your Google password.
2. Start Pi, pick an `agy-acp` model from the model list.
3. Ask something. Tool approvals follow the mode (`/agy-mode`), not your global agy rules.

No configuration is required for a single account on a machine whose proxy already reaches Google.

## Accounts and egress

`agy` holds **one** OAuth credential per operating-system user, so one account is active at a time.
What the plugin adds is the other half: each account gets its own network exit, and the exit follows
the account.

| Situation | What to configure |
|---|---|
| One account, machine-wide proxy already works | nothing |
| Several accounts, each needing a different exit | one profile per account |
| The exit should only exist while the account is in use | `managed` mode: the plugin starts and stops it |

```bash
/agy-account                 # list profiles, their ports, and which one is active
/agy-account add             # guided setup, one question per decision
/agy-account test <id>       # start the exit, then probe the Antigravity endpoint through it
/agy-account remove <id>
```

The wizard takes either a **subscription URL** or a **local config file**, generates the engine
config itself (a proxy-provider, one group, one catch-all rule), and lets you either let the proxy
pick the lowest-latency node in a region or pin one node out of the subscription's own list. Ports
and mailboxes are derived from your machine's current state.

Everything about the model — configuration file format, how the active account is detected, why two
accounts cannot run at the same time, what happens when the exit fails — is in
[docs/ACCOUNTS.md](docs/ACCOUNTS.md).

### Using a long-running proxy core (external mode + Mihomo controller)

If you already run one long-lived mihomo/Clash.Meta core for several accounts and isolated browsers,
bind each account to its own local mixed-port in `external` mode. The plugin never starts, stops or
restarts that core; it only injects `HTTPS_PROXY` / `HTTP_PROXY` pointing at the account port for
the `agy` child process.

To make `/agy-node` work against that running core, the core must provide:

1. **A separate local `mixed-port` for each account** you bind (for example `7912` and `7913`).
2. **A Mihomo external-controller HTTP API** (for example `external-controller: 127.0.0.1:9091`,
   optionally with `secret: <bearer-token>`). It must be reachable directly on loopback; the plugin
   always calls it directly and ignores `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`.
3. **A named `select` strategy group on each account's port**, with the nodes you want selectable
   in that group's candidate list. `/agy-node` only chooses from the group's own `all` list, so it
   cannot pick a node from another region or account.
4. The standard Mihomo REST endpoints used by `/agy-node`:
   - `GET /proxies/{url-encoded-group}` → JSON with `now` (current node) and `all` (candidates)
   - `PUT /proxies/{url-encoded-group}` with body `{"name":"<node>"}` → switch that group
   - optional latency test: `GET /proxies/{url-encoded-node}/delay?timeout=5000&url=https://www.gstatic.com/generate_204`
     → JSON with `delay` in milliseconds

Add `controller`, optional `secret`, and `group` to the account profile's `external` proxy. Example
in `<state>/pi-agy-acp-accounts.json`:

```jsonc
{
  "id": "account-2",
  "label": "Second account",
  "match": { "email": "second@example.com" },
  "proxy": {
    "mode": "external",
    "port": 7912,
    "controller": "http://127.0.0.1:9091",
    "secret": "optional-bearer-token",
    "group": "🇯🇵 账号2-日本小号"
  }
}
```

Then `/agy-node` picks the node interactively, or use `/agy-node account-2 日本02` for a direct
query, or `/agy-node account-2 --delay` to run the optional latency test and choose the fastest.
After the controller switch the plugin probes that account's port once with `generate_204`. If
`controller` and `group` are omitted, the account is a plain external proxy: `/agy-node` reports
that there are no plugin-selectable nodes, and the proxy software alone controls its node.

Managed accounts still work as before: the plugin downloads/starts its own mihomo copy and
`/agy-node` selects from the subscription node list.

---

## Configuration

Every setting is optional.

| Variable | Default | Purpose |
|---|---|---|
| `PI_AGY_COMMAND` | auto-detected | Path to the `agy` executable. Read from the provider environment first, then the process environment; otherwise the platform's usual install location, then `agy` on `PATH`. An explicit value is used as given — a wrong path fails loudly. |
| `PI_AGY_PROXY` | unset | Proxy for the agy child process (`http://127.0.0.1:7890`). Only applied when `HTTPS_PROXY`/`HTTP_PROXY` are not already set. |
| `PI_AGY_SKIP_PERMISSIONS` | `0` | `1` = auto-approve every tool call (`--dangerously-skip-permissions`). Only in trusted workspaces. |
| `PI_AGY_MODE` | agy default | Execution mode: `default` / `accept-edits` / `auto` / `plan`. |
| `PI_AGY_HOME` | unset | Isolated home for agy, so your global agy rules/skills do not apply. |
| `PI_AGY_AUTO_CONTINUE` | `1` | Re-send a turn that ended without finishing instead of stopping. |
| `PI_AGY_AUTO_CONTINUE_MAX` | `2` | Maximum automatic continuations per turn; only retryable causes are retried. |
| `PI_AGY_SAFETY_TIMEOUT` | `3600` | Seconds before a turn with no result is abandoned. A guard against hanging, **not** a failure detector. |
| `PI_AGY_WATCH_LOG` | `1` | Tail agy's own log to surface upstream errors. `0` disables. |
| `PI_AGY_LOG_DIR` | `~/.gemini/antigravity-cli/log` | Where agy writes `acp-server-*.log`. |
| `PI_AGY_STATE_DIR` | `<pi agent dir>/state` | Where profiles, mode choices and the model cache live. |
| `PI_AGY_ACCOUNTS_FILE` | `<state>/pi-agy-acp-accounts.json` | Account profile file. |
| `PI_AGY_ACCOUNT_SOURCE_FILE` | `~/.cockpit_tools/current_account.json` | Active account email used by the `auto` source. |
| `PI_AGY_SPAWN_MAX_WINDOW` | `8` | Starts allowed inside one window before the extension refuses more. |
| `PI_AGY_SPAWN_WINDOW_SEC` | `600` | Length of that window. |
| `PI_AGY_SPAWN_MAX_DAY` | `200` | Starts allowed per day; a hard stop. |
| `PI_AGY_EGRESS_BIN` | unset | Egress engine binary. Otherwise the plugin uses its own copy under `<state>/egress/bin/`, then `mihomo` on `PATH`. It never borrows a proxy client's bundled core. |

## Commands

| Command | Description |
|---|---|
| `/agy-acp-status` | Whether agy is reachable, how many models it reports, live sessions |
| `/agy-mode` | Current execution mode for this folder |
| `/agy-mode plan` | Read-only planning: produce a plan, change no files, run no commands |
| `/agy-mode accept-edits` | Apply file edits automatically, still ask for commands |
| `/agy-mode auto` | Edits and sandboxed commands run automatically |
| `/agy-mode reset` | Clear the folder override |
| `/agy-account` | List profiles: egress mode, port, instance status |
| `/agy-account add` · `edit` · `remove` | Configure which egress an account uses (subscription URL or config file; validated before saving) |
| `/agy-account use <id>` | Select the active account when no account manager is present |
| `/agy-account stop <id>` | Stop a managed egress instance now (profiles are kept) |
| `/agy-account test <id>` · `doctor` · `engine install` | Check the exit, check prerequisites, fetch an engine |
| `/agy-node [account] [--delay] [query]` | Pick a node: managed accounts update their subscription pin and restart their own exit; `external` accounts with a Mihomo `controller` + `group` hot-switch that group over REST and probe the account port with `204`. `--delay` optionally measures node latency first. |
| `/agy-acp-sync` | Sync the active account's catalogue into Pi (starts `agy` once only if uncached) |
| `/agy-acp-refresh` | Re-read the model catalogue from agy (starts one agy process) |

Modes are remembered per working directory and survive restarts.

---

## How failures are reported

`agy` writes upstream failures to its own log and does not answer the ACP request. This extension
tails the log file **belonging to the current agy child process**, reads only the bytes appended
during the current turn, and reacts to one signal only: an **actual error line**.

**Every message is verbatim first, interpretation second:**

```
agy 原文：E1202 21:11:16 errorreport.go:282] agent executor error: transport error
          (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high
→ agy 上游容量不足 503（模型 gemini-4-neon-high）：该模型当下没容量，不是你的配额用完。
```

If agy reports nothing and the turn hits the safety timeout, the message says exactly that and
prints agy's last log lines unchanged — it never invents a cause.

| Accepted | Ignored |
|---|---|
| `errorreport.go` lines for `streamGenerateContent` | background calls (`loadCodeAssist`, `fetchUserInfo`, `fetchAvailableModels`, …) |
| `run.go:…] Run: attempt N failed` (without `retrying`) | agy's own retries (`… retrying`) |
| `agent executor error` | `Monitor …`, `llm_monitor.go` |
| `error_code=` / `status=4xx` / `finishReason` | `keyring.go`, `auth.go`, `boot.go`, `reconcile_summaries.go` |

Interpretations cover capacity, rate limit, subscription quota, payment, auth, permission,
model-not-found, context length, deadline, policy block, malformed output, server errors,
cancellation, bad requests, network and local environment — see
[docs/ERROR-CODES.md](docs/ERROR-CODES.md).

A turn that ends without finishing is re-sent automatically (default 2 times), with the reason and
"resume, do not restate the plan". Only retryable causes are retried; a dead agy session is reopened
first. Configure with `PI_AGY_AUTO_CONTINUE` / `PI_AGY_AUTO_CONTINUE_MAX`.
One case needs naming: when the call to Google fails at the transport layer, `agy` writes
`⚠ There was a network issue connecting to the server, please try again.` into the reply — sometimes
as the whole reply, more often appended to the end of a long one. That sentence is never shown as
content. What happens next depends on where the reply stopped:

| The reply stopped… | Meaning | What the extension does |
|---|---|---|
| after agy's own tool activity (`> agy read_file … ✓ done`) | the work was not finished | continues the turn automatically |
| on ordinary prose (usually a question to you) | the reply was finished | keeps it, drops the sentence, says nothing |
| anywhere else | unclear | keeps it and adds one line: the reply may be incomplete |

## Limitations

- Pi's own tools do not participate in an agy turn: agy runs its own agent loop with its own tools,
  Pi only renders the result. To run Gemini with Pi's native tooling, use the Gemini API.
- History hand-off is textual: agy cannot import structured Pi history over ACP. When a session
  starts or branches, earlier turns are replayed as a transcript block.
- One Antigravity account at a time (a single OS credential). Profiles switch *network exits*, not
  signed-in accounts; swapping the account itself is done by whatever wrote the credential.
- `agy acp` is documented but young; this extension is experimental and pins no agy version.
- Not affiliated with Google. Your use of Antigravity is governed by Google's terms.

## Development

```bash
npm test                                      # unit tests (node:test, no dependencies)
pi -e ./src/index.ts --list-models | grep agy-acp
```

```
src/config.ts          every environment input in one place
src/acp-client.ts      ACP transport (spawn, JSON-RPC, env discipline)
src/session.ts         Pi session ↔ agy session
src/stream.ts          one turn → Pi stream events
src/upstream-errors.ts error table and interpretation
src/accounts.ts        profiles, active-account detection, validation
src/egress.ts          on-demand engine lifecycle, health checks
src/egress-config.ts   engine config generation from a subscription or a file
src/mihomo-controller.ts  Mihomo external-controller client for external hot-switching
src/ports.ts           what this machine uses / what is free
src/wizard-plan.ts     setup defaults, node grouping (pure, tested)
```

Design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ·
Setup walkthrough: [docs/SETUP.md](docs/SETUP.md).

## Documentation

| File | Contents |
|---|---|
| [docs/SETUP.md](docs/SETUP.md) | Install, sign-in, a first verified turn |
| [docs/ACCOUNTS.md](docs/ACCOUNTS.md) | Account ↔ egress binding: model, config format, decisions |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Process model, data flow, module map |
| [docs/ERROR-CODES.md](docs/ERROR-CODES.md) | Upstream error table and what each one means |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

## License

MIT — see [LICENSE](LICENSE). Not affiliated with or endorsed by Google.
