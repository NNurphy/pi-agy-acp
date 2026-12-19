# Architecture

```
┌────────────┐   prompt/stream   ┌───────────────┐   JSON-RPC over stdio   ┌──────────┐
│  Pi engine │ ────────────────▶ │  pi-agy-acp   │ ──────────────────────▶ │ agy acp  │
│            │ ◀──────────────── │  (extension)  │ ◀────────────────────── │ (child)  │
└────────────┘   assistant msg   └───────────────┘  session/update, perm.  └────┬─────┘
                                        │                                      │ HTTPS
                                        │ tail ~/.gemini/…/acp-server-*.log    ▼
                                        │                                 Google
```

`agy` is the agent: it owns the conversation, the tools, and the model calls. Pi owns the UI,
the session, and the model picker. The extension translates between the two.

---

## Files

| File | Responsibility |
|---|---|
| `src/config.ts` | Every environment input: executable path, proxy, timeouts, state dir. No machine-specific constant anywhere else — a port is either configured or detected at runtime (`src/ports.ts`). |
| `src/index.ts` | Registers the provider, routes agy's permission requests to Pi's UI, defines `/agy-acp-status`, `/agy-mode` and `/agy-account`. |
| `src/acp-client.ts` | ACP transport: spawn `agy acp`, JSON-RPC framing, permission round-trips, child-process cleanup. |
| `src/session.ts` | One `AgySession` per Pi session: open/resume, model/effort/mode configuration, idle close, resume memory. |
| `src/stream.ts` | One Pi turn = one ACP prompt. Converts `session/update` events into Pi stream events; classifies failures; decides whether a partial reply is kept. |
| `src/upstream-errors.ts` | Ordered pattern table mapping agy log text → failure kind + message. |
| `src/transcript.ts` | History digest (for resume detection) and the textual transcript used when replaying history into a new agy session. |
| `src/model-catalog.ts` | `agy models` parsing, effort-variant grouping, Pi model metadata. |
| `src/models.ts` | Runs `agy models` (with cache) — also the sign-in probe. |
| `src/mode.ts` | Per-directory execution-mode overrides for `/agy-mode`. |
| `src/accounts.ts` | Account profiles, active-account detection (`auto`/`manual`/`none`), profile validation, e-mail normalisation. |
| `src/egress.ts` | On-demand egress lifecycle: binary discovery, spawn, CONNECT health check, idle sweep, shutdown, `proxyForAccount()`. |
| `src/egress-config.ts` | Generates an engine config from a subscription URL (proxy-provider + group + catch-all), or validates a user's own file. |
| `src/mihomo-controller.ts` | Direct-connection Mihomo external-controller client: read a select group's `now`/`all`, optional node delay, `PUT` group switch (used by `/agy-node` for external profiles). |
| `src/ports.ts` | Which port this machine uses now (env → system proxy → Clash config → listening) and which one is free. |
| `src/wizard-plan.ts` | Pure setup defaults: mailbox from the id, port decisions, node names grouped into regions. Unit-tested. |

---

## Turn lifecycle

1. Pi selects a model whose provider is `agy-acp`; the extension has already registered one
   Pi model per agy model slug (`gemini-3.8-flash`, `claude-sonnet-5-5`, …) with the effort
   variants collapsed into Pi thinking levels.
2. On the first turn of a Pi session, `session.ts` spawns `agy acp`, performs `initialize`
   and `session/new` (or `session/load` to resume a remembered agy conversation), then sends
   `session/set_config_option` for model, effort and mode.
3. `stream.ts` sends the newest user message via `session/prompt` and translates
   `session/update` frames: text chunks, thinking chunks, tool calls, usage.
4. agy runs its own tools; permission requests come back as `session/request_permission`
   and are answered by Pi's UI (or auto-approved when `PI_AGY_SKIP_PERMISSIONS=1`).
5. When `session/prompt` returns, Pi gets a final assistant message with usage and stop reason.

### Resume and replay

`agy` keeps conversations on disk and exposes `session/load`. The extension remembers the agy
session id together with a digest of the Pi transcript prefix. If the digest still matches on
the next turn, the conversation simply continues.

If it does not match — a branch, an edit, a different working directory, or a lost agy
session — earlier Pi history is replayed as one text block (`transcript.ts`). This is a
deliberate limitation: ACP has no way to import structured history.

---

## Failure detection

`agy` does not surface upstream errors over ACP. The extension therefore:

1. Locates the log file belonging to the agy child process (`…-<pid>.log`).
2. Records the file size at the start of the turn, so earlier turns cannot bleed in.
3. Polls once per second, reads only appended bytes, and runs `classifyAgyLog`.
4. On a match: cancel the agy turn, then either keep the partial reply (with the cause
   appended) or fail the turn with a specific message.

**Only real error emitters count.** A line must come from `errorreport.go` (for
`streamGenerateContent`), `run.go` attempt failures (without `retrying`), `agent executor
error`, `error_code=`/`status=4xx`, or a `finishReason`. Background metadata calls, safety
monitors (`Monitor …`), `llm_monitor`, `keyring`, `auth`, `boot` and summary-reconcile output
are ignored — they occur on healthy turns.

`PI_AGY_SAFETY_TIMEOUT` (default one hour, per attempt) exists solely so a turn can never hang
forever. It never infers *why* something failed: when it fires without any error line, the
message says so and prints agy's last log lines verbatim.

### Auto-continue

A turn that ends without finishing is retried up to `PI_AGY_AUTO_CONTINUE_MAX` times (default
2) when the cause is retryable. Before each retry the extension checks the agy session: if the
child exited, it reopens the session (`session/load`) and re-applies model, effort and mode.

---

## Process and state

| Thing | Lifetime |
|---|---|
| `agy acp` child | One per Pi session; closed after ten minutes idle, on shutdown, or on failure |
| Permission requests | Forwarded to Pi's UI while a turn streams |
| `/agy-mode` overrides | Persisted per directory in `<pi agent dir>/state/pi-agy-acp-modes.json` |
| Model list | Cached for 60 s; `agy models` also serves as the sign-in probe. Captured through the active account's egress, so the catalogue matches the account |
| Managed egress instance | One per account, shared by all Pi sessions; stopped on account change, after `idleStopMinutes` (default 10) without use, or on shutdown |

---

## Where the proxy fits in

An `agy` child process inherits `HTTPS_PROXY`/`HTTP_PROXY` from its environment. With several
accounts, that value is per-profile: `external` points at a port that is already running,
`managed` points at an instance the plugin starts for that account. Nothing outside the child
process is touched — see [ACCOUNTS.md](ACCOUNTS.md).

The engine binary itself is the plugin's own: `PI_AGY_EGRESS_BIN`, then a copy under
`<state>/egress/bin/`, then `mihomo` on `PATH`. A desktop proxy client's bundled core is never used —
starting one out of the client's directory makes that client believe a core is already running, and
its background service then refuses to start.

---

## Why an extension rather than a proxy

`agy` already speaks a documented protocol and already talks to Google with the official
client identity. Wrapping that process adds a front end without intercepting credentials or
re-signing traffic. Writing a proxy that impersonates the client would add surface area,
drift with every agy release, and — depending on the provider's terms — carry account risk.
The extension only translates; it never authenticates on your behalf.