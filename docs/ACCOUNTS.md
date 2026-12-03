# Account ↔ proxy binding

Status: **implemented**. Scope: how one Pi model provider (`agy-acp`) serves several
Antigravity accounts, each with its own network egress, without touching anything else on the
machine.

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
  //   "auto"    – detect a known account manager, else fall back to "manual"
  //   "manual"  – the user selects with /agy-account use <id>
  "accountSource": "auto",

  "accounts": [
    {
      "id": "main",
      "label": "Personal",
      "match": { "email": "me@example.com" },
      "proxy": {
        "mode": "external",          // reuse a port that is already running
        "port": 7890
      }
    },
    {
      "id": "work",
      "label": "Work account",
      "match": { "email": "work@example.com" },
      "proxy": {
        "mode": "managed",           // plugin starts and stops this instance
        "port": 7901,
        "engine": {
          "binary": "mihomo",        // or an absolute path
          "baseConfig": "~/.config/agy-egress/base.yaml",
          "healthCheck": { "url": "https://www.gstatic.com/generate_204", "interval": 300 }
        },
        "selector": {
          "type": "url-test",        // url-test | select | fallback
          "filter": "Singapore|SG",  // node name filter (substring or regex)
          "excludeFilter": "expire|traffic",
          "tolerance": 50
        }
      }
    }
  ]
}
```

Resolution order per session start:

1. Determine the active account id (see §4).
2. Look up its `proxy`. None configured → use the ambient proxy of the host process.
3. `external` → only inject `HTTPS_PROXY`/`HTTP_PROXY` pointing at that port.
4. `managed` → ensure the instance on that port is running, then inject it.
5. The child `agy acp` process gets that value; nothing else on the machine changes.

Unknown account (not in the list) → no binding; use ambient proxy and log one line.

---

## 4. How the active account is determined

`accountSource` is pluggable so the plugin is not tied to one account manager:

| Source | Mechanism | Notes |
|---|---|---|
| `auto` (default) | If `~/.cockpit_tools/current_account.json` exists, read its `email`; otherwise use `manual` | That file only contains `email` and `updated_at` |
| `manual` | `/agy-account use <id>` sets an override stored in the plugin's state | Works for any setup |
| `none` | Never resolve; single-account behaviour (backward compatible) | Default when no config file exists |

Resolution is cached for a few seconds (file mtime) so it costs nothing per turn.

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
   │  wait for the port + health check (timeout)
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

- **Refcount by live sessions.** Two Pi sessions on the same account share one instance.
- **Account change detection.** While an instance is running, poll the account source every
  30 s (cheap file read). When the active account no longer maps to that instance → stop it.
- **Idle stop.** No sessions and no activity for `idleStopMinutes` (default 10) → stop.
- **Crash handling.** Instance exits unexpectedly → next session start respawns it; the
  failure is reported once, not silently retried in a loop.
- **Port conflicts.** If the port is occupied by a foreign process, fail with a message that
  names the port; never kill an unknown process.

Generated config is written to a temp file under the plugin's state dir and deleted on stop.
The plugin never edits the user's own Clash/proxy configuration.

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
| Account resolves to an unknown id | Use ambient proxy, log once | `"onUnknown": "fail"` |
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
| `/agy-account use <id>` | Manual source: make this the active account |
| `/agy-account test <id>` | Start the egress, fetch the health URL through it, print latency + exit IP |
| `/agy-account doctor` | Check prerequisites: egress binary present, ports free, config parses |

The wizard validates as it goes (port free, binary found, base config parses, node filter
matches at least one node) and refuses to save an unusable profile.

---

## 11. Implementation status

| Phase | Content | Status |
|---|---|---|
| 1 | Config schema, resolution (`auto` / `manual` / `none`), per-account env injection | ✅ `src/accounts.ts`, `src/stream.ts` |
| 2 | `/agy-account` list / use / add / edit / remove / stop + validation on save | ✅ `src/index.ts` |
| 3 | Managed egress: start, health check, stop on account change, idle sweep, shutdown | ✅ `src/egress.ts` |
| 4 | `test` / `doctor` / `engine install`, unit tests | ✅ `test/accounts.test.mjs` |

---

## 12. Decisions

1. **The egress engine is not bundled.** Resolution order: `PI_AGY_EGRESS_BIN` → `mihomo` on
   `PATH` → common install paths, including the core shipped with desktop proxy clients.
   `/agy-account doctor` reports what was found; `/agy-account engine install` downloads a
   release into `<state>/egress/bin/` after an explicit confirmation.
2. **Node filters are validated when the profile is saved**, against the node names in the
   referenced engine config. A filter that matches nothing is rejected.
3. **Idle stop is 10 minutes**, configurable per profile via `idleStopMinutes`.

## 13. Adding an account (step by step)

You can run this while you are still using some other model — nothing here changes your current
model until you say so.

1. `/agy-account add`
2. Answer the questions. Defaults are computed from your machine, not baked in:

| Prompt | What happens |
|---|---|
| account id · display name | free text |
| Gmail | press Enter to use the account that is logged in now; `name` alone is expanded to `name@gmail.com` |
| how to reach the network | "reuse the exit that is already running (`127.0.0.1:<detected>`)" · "let the plugin start one on a free port" · "use another port I type" |
| port | pre-filled with the detected port or the first free one; a port that is taken is never accepted for a plugin-started exit |
| node source | **subscription URL** (recommended) or a local config file |
| which nodes | **proxy picks the lowest-latency one in range** (default; asks for a keyword such as `新加坡`) or **pin one node** chosen from the list read out of the subscription |

3. The wizard then checks port range, that a source is present, that the config file exists, and
   that the chosen node really exists — and it generates the engine config, so no YAML by hand.
4. If the account you just added is the active one, the wizard offers to switch this session to an
   `agy-acp` model right away. If it is not, it tells you to switch the account first.
5. Asking a question needs no extra step after that. `/agy-account test <id>` re-checks the exit and
   probes the Antigravity endpoint through it.

The model list is captured through the **active account's** exit, so switching accounts also
changes which models are listed — no restart needed to see that.

`/agy-account remove <id>` deletes a profile; `/agy-account list` shows which one is in use.
