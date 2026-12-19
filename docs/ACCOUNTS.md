# Account ↔ proxy binding

Scope: how one Pi model provider (`agy-acp`) serves several Antigravity accounts, each with its
own network egress, without touching anything else on the machine.

---

## 1. The constraint that shapes the design

`agy` keeps **one** OAuth credential per OS user (Windows Credential Manager entry
`gemini:antigravity`; Keychain on macOS; Secret Service on Linux). Switching accounts is
therefore an **external** action, done by whatever tool wrote that credential (for example an
account manager). The plugin cannot switch accounts by itself, and it must not try.

Two consequences:

1. Pi sees **one** model catalogue at a time — whichever account is currently in the keyring.
2. "Account A uses egress X" is decided **at process start**, because `agy` reads the
   credential when it starts.

Everything below follows from these two facts.

---

## 2. Goals

| Goal | Requirement |
|---|---|
| G1 | A user can bind an account to a network egress (local proxy port). |
| G2 | The binding is **exclusive**: that port is used by that account only; the plugin never rewrites system proxy settings. |
| G3 | The egress process is **started on demand** and **stopped** when the account is no longer active. |
| G4 | Node selection (pinned / lowest latency / filtered) is part of the configuration, not hard-coded. |
| G5 | Everything is configurable by a normal user of the public plugin, with no dependency on one vendor's account manager. |

Non-goals: switching accounts from inside Pi; changing the user's browser/system proxy;
running two accounts at the same time (see §9).

---

## 3. Configuration model

File: `<pi agent dir>/state/pi-agy-acp-accounts.json` (state, never committed), overridable
with `PI_AGY_ACCOUNTS_FILE`.

```jsonc
{
  "version": 1,
  // How the plugin learns which account is active:
  //   "auto"    – read the account manager's state file, else fall back to "manual"
  //   "manual"  – the user selects with /agy-account use <id>
  //   "none"    – never resolve (single-account behaviour, the default when no file exists)
  "accountSource": "auto",

  "accounts": [
    {
      "id": "main",
      "label": "Personal",
      "match": { "email": "me@example.com" },
      "proxy": {
        "mode": "external",   // reuse a port that is already running
        "port": 7890,
        // optional Mihomo controller for /agy-node hot switching (no engine restart)
        "controller": "http://127.0.0.1:9091",
        "secret": "optional-bearer-token",
        "group": "🇯🇵 账号2-日本小号"
      }
    },
    {
      "id": "work",
      "label": "Work account",
      "match": { "email": "work@example.com" },
      "proxy": {
        "mode": "managed",              // the plugin starts and stops this instance
        "port": 7901,

        // Node source: a subscription URL (the config is generated from it), or a config
        // file that is used as-is. Either way the engine runs with
        //   -d <state>/egress/<id> -f <config>
        "subscriptionUrl": "https://example.com/subscribe?token=...",
        // "configFile": "C:/Users/me/egress.yaml",

        "selector": {
          "type": "url-test",           // url-test | select | fallback
          "filter": "Singapore",        // node names to consider (substring or regex:)
          "excludeFilter": "expire|traffic",
          "tolerance": 50
        },

        "idleStopMinutes": 10,          // stop after this long without sessions
        "onFailure": "fail"             // "fail" (default) or "ambient" to fall back
      }
    }
  ]
}
```

An explicit `engine.command` can replace the generated command line; `engine.baseConfig` is the
config file to validate a pinned node against when no `configFile` is given.


Resolution order per session start:

1. Determine the active account id (see §4).
2. Look up its `proxy`. None configured → use the ambient proxy of the host process.
3. `external` → only inject `HTTPS_PROXY`/`HTTP_PROXY` pointing at that port. If `controller` + `group` are set, `/agy-node` reads that select group through the Mihomo REST API and hot-switches its node with `PUT /proxies/{group}`; otherwise it reports that a plain external proxy has no plugin-selectable nodes.
4. `managed` → ensure the instance on that port is running, then inject it.
5. The child `agy acp` process gets that value; nothing else on the machine changes.

Unknown account (not in the list) → no binding: the turn uses the ambient proxy of the host process.

---

## 4. How the active account is determined

`accountSource` is pluggable so the plugin is not tied to one account manager:

| Source | Mechanism | Notes |
|---|---|---|
| `auto` (default) | If a known account-manager state file exists, read its `email`; otherwise use `manual` | Any tool that writes the same two fields (`email`, `updated_at`) works; the path is `PI_AGY_ACCOUNT_SOURCE_FILE` |
| `manual` | `/agy-account use <id>` sets an override stored in the plugin's state | Works for any setup |
| `none` | Never resolve; single-account behaviour (backward compatible) | Default when no config file exists |

Resolution is cached for a few seconds (file mtime) so it costs nothing per turn.

Because `agy` validates model ids against the catalogue of the account it signed in with, two things
happen here:

- **Start-up race.** Until the OAuth token is ready, `agy` returns an empty catalogue, so naming a
  model fails with `Unknown model ID`. The plugin waits for the catalogue, and a still-empty
  catalogue is treated as a retryable start-up race.
- **Switching accounts.** The agy child binds its credential when it starts, so a session left open
  across an account change would validate against the previous account's catalogue. The plugin closes
  the child on an account change; the next turn starts a new one and replays Pi history as text (see
  §9).

---

## 5. Managed egress lifecycle

```
session start
   │  resolve account → proxy.mode == managed
   ▼
is instance on :7901 healthy? ──yes──▶ inject env, done
   │no
   ▼
spawn mihomo with a generated config (baseConfig + selector rules)
   │  wait for the port, then a CONNECT health check (timeout)
   ▼
inject env for this agy child
   │
   ▼
monitor: account changed? no sessions left? plugin shutting down?
   │
   ▼
stop the instance (grace period), remove temp config
```

Details:

- **One instance per account.** Two Pi sessions on the same account share it; `lastUsed` is
  refreshed whenever the instance is used.
- **Account change.** Every turn re-resolves the active account; an instance whose account is no
  longer the active one is stopped before the new turn starts.
- **Idle stop.** No sessions and no activity for `idleStopMinutes` (default 10) → stop.
- **Crash handling.** Instance exits unexpectedly → next session start respawns it; the
  failure is reported once, not silently retried in a loop.
- **Port conflicts.** If the port is occupied by a foreign process, fail with a message that
  names the port; never kill an unknown process.

The generated config lives under `<state>/egress/<account-id>/` and is regenerated when the
profile changes. The plugin never edits the user's own Clash/proxy configuration.

---

## 6. Node selection

`selector` is passed through to the egress engine:

| `type` | Behaviour |
|---|---|
| `url-test` | Pick the lowest-latency node among those matching `filter`, re-tested every `interval` |
| `select` | Pin one node by name (`select.name`) |
| `fallback` | Use the first healthy node in order (`fallback.order`) |

`filter` / `excludeFilter` are matched against node names from `baseConfig`; both substring
and `regex:` forms are accepted, mirroring how the common proxy engines already express this.

### External mode with a Mihomo controller

An `external` profile may also carry `controller`, optional `secret`, and `group`. The plugin still
only points `agy` at the profile `port` and never starts or stops the external core. For `/agy-node`
the core is expected to be a mihomo / Clash.Meta-compatible core that:

- exposes one local `mixed-port` per bound account;
- exposes its `external-controller` REST API (directly reachable on loopback; the plugin ignores
  `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` when calling it);
- routes that port through a named `select` group whose candidate list is the group's `all`;
- implements `GET /proxies/{group}` (returning `now` and `all`), `PUT /proxies/{group}` with
  `{"name":"<node>"}`, and optionally
  `GET /proxies/{node}/delay?timeout=5000&url=https://www.gstatic.com/generate_204`.

`/agy-node` switches the group with `PUT`, then probes the account's `port` once with
`probeThroughProxy` (direct `generate_204`, no system proxy). Without both `controller` and `group`
the account stays a plain external proxy and the command reports that there are no
plugin-selectable nodes.

---

## 7. Isolation guarantees

1. The plugin only writes `HTTPS_PROXY` / `HTTP_PROXY` **into the agy child process
   environment**. It does not write operating-system proxy settings.
2. A managed instance listens on `127.0.0.1:<port>` only.
3. If the user's own proxy client also uses that port or has "system proxy" enabled, the two
   are unrelated: one is the system setting for other apps, the other is an environment
   variable for this one child process.
4. Switching nodes for agy never alters the user's normal browsing egress, because the
   managed instance has its own configuration.

---

## 8. Failure policy

| Situation | Default | Alternative |
|---|---|---|
| Managed instance fails to start | **Fail closed**: refuse the turn with the reason (no silent egress change) | `"onFailure": "ambient"` to fall back to the host proxy |
| Account resolves to an unknown id | Use the ambient proxy | — |
| Port busy | Fail with the port number | — |

Fail-closed is the default because routing a work account through the wrong egress is worse
than not starting a turn.

---

## 9. Why two accounts cannot run at the same time

`agy` reads the single OS credential. A second instance pointed at a different token file
falls back to the keyring when that token fails, which would silently use the wrong account.
The plugin therefore never claims parallel accounts; it only binds **the active one**.
Running two accounts concurrently requires separate OS users or separate machines.

---

## 10. User-facing commands

| Command | Purpose |
|---|---|
| `/agy-account` | List accounts: id, matched email, proxy mode/port, instance status |
| `/agy-account add` | Guided setup: id → email → mode (external/managed) → port → node rule |
| `/agy-account edit <id>` | Change any field; validates before writing |
| `/agy-account remove <id>` | Delete; stops a managed instance first |
| `/agy-account stop <id>` | Stop a managed instance now (profiles are kept) |
| `/agy-account use <id>` | Manual source: make this the active account |
| `/agy-account test <id>` | Start the egress, then probe the Antigravity endpoint through it and report the HTTP status |
| `/agy-account doctor` | Report the profile file, whether an engine binary was found, and which instances are running |
| `/agy-node [account] [--delay] [query]` | Pick a node: managed accounts update their subscription pin and restart their own exit; external controller profiles hot-switch their `select` group through the Mihomo REST API and probe the account port. `--delay` optionally probes node latency first |

The wizard validates as it goes (port free, binary found, base config parses, node filter
matches at least one node) and refuses to save an unusable profile.

---

## 11. Decisions

1. **The egress engine is not bundled**, and a desktop proxy client's own core is never used.
   Resolution order: `PI_AGY_EGRESS_BIN` → the plugin's copy in `<state>/egress/bin/` → `mihomo`
   on `PATH`. Borrowing a client's bundled core makes that client believe a core is already running,
   so its background service refuses to start — the plugin keeps its own copy instead.
   `/agy-account doctor` reports what was found (and warns if a client's core is configured);
   `/agy-account engine install` downloads a release into `<state>/egress/bin/` after confirmation.
2. **Node filters are validated when the profile is saved**, against the node names in the
   referenced engine config. A filter that matches nothing is rejected.
3. **Idle stop is 10 minutes**, configurable per profile via `idleStopMinutes`.

## 12. Adding an account (step by step)

Setup does not change your current model until you confirm it at the end.

1. `/agy-account add`
2. Each question is asked once, and every default comes from this machine:

| Question | Default / options |
|---|---|
| account id · display name | free text |
| Gmail | `<account-id>@gmail.com` (a typed value is kept as-is) |
| how to reach the network | reuse the exit already running (`127.0.0.1:<detected>`), let the plugin start one on a free port, or type a port |
| port | only asked when nothing was detected or you chose "type a port"; a taken port is never used for a plugin-started exit |
| node source | subscription URL (recommended) or a config file |
| which nodes | **proxy picks the lowest-latency node in range** (default), or **pin one node** |

3. When the node list comes from a subscription it is grouped into regions (`新加坡 (6)`,
   `香港 (2)`, …). Pick a region to narrow the list, then a node — the wizard never shows the whole
   catalog at once.
4. Before saving it checks the port range, that a source exists, that the config file is readable,
   and that the pinned node really exists; it also generates the engine config.
5. If the added account is the active one, the wizard offers to switch this session to an
   `agy-acp` model. If it is not, it tells you which account to switch to first.

The catalog is captured through the **active account's** exit, so switching accounts can also
change which models appear. `/agy-account remove <id>` deletes a profile.
