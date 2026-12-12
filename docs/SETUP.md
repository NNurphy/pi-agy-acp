# Setup

Step-by-step, cross-platform. Nothing here assumes a specific OS beyond the commands shown
per platform.

---

## 1. Install the Antigravity CLI

**macOS / Linux**

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
# default location: ~/.local/bin/agy
```

**Windows (PowerShell)**

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
# default location: %LOCALAPPDATA%\agy\bin\agy.exe
```

Verify:

```bash
agy --version
```

### If the installer cannot reach Google

The installer fetches a manifest from a Cloud Run host and the binary from Google Cloud
Storage. On networks where that fails, install manually:

```bash
# 1) fetch the manifest (may need your proxy)
curl -fsSL -x http://127.0.0.1:7890 \
  https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json

# 2) download the url from that manifest directly (Cloud Storage is usually reachable
#    without a proxy and much faster)
# 3) verify the sha512 from the manifest, then place the binary at the path above
```

---

## 2. Sign in

```bash
agy
```

Finish the browser flow, then `/exit`. Verify non-interactively:

```bash
agy models
```

You should see one `<slug>\t<label>` row per model. No rows means you are not signed in.

**Headless / SSH:** `agy` detects SSH and prints an authorization URL instead of opening a
browser. On Linux the token lives in `~/.gemini/antigravity-cli/antigravity-oauth-token`;
on macOS and Windows it is stored in the system keyring (Keychain / Credential Manager).

---

## 3. Install the extension

```bash
git clone https://github.com/NNurphy/pi-agy-acp.git ~/.pi/agent/extensions/pi-agy-acp
```

Or point Pi at a checkout anywhere:

```jsonc
// ~/.pi/agent/settings.json
{
  "extensions": ["/absolute/path/to/pi-agy-acp"]
}
```

---

## 4. Verify

```bash
pi --list-models | grep agy-acp
pi --model agy-acp/<id-from-that-list> -p "Reply with OK only"
```

Expected: the models your account can use (the set comes from `agy models`), then `OK`.

If the models are missing, run the extension directly to see its error:

```bash
pi -e /path/to/pi-agy-acp/src/index.ts --list-models
```

---

## 5. Optional: proxy

If `agy` needs a proxy and the host process does not export one:

```bash
export PI_AGY_PROXY=http://127.0.0.1:7890
```

`HTTPS_PROXY` / `HTTP_PROXY` already present in the environment take precedence — the plugin never
overrides them.

When several Antigravity accounts need different exits, bind the exit per account instead:

```bash
/agy-account add      # guided: egress, port, node source, node choice
/agy-account list     # which profile is active, which port it uses
/agy-account test work
```

A profile can reuse a port that is already running (`external`) or have the plugin start one only
while that account is active (`managed`). Details: [ACCOUNTS.md](ACCOUNTS.md).

---

## Choosing the agy binary

`PI_AGY_COMMAND` selects which `agy` to run. It is read in this order:

1. what Pi passes for this provider (a per-provider environment, if a front end sets one),
2. the process environment — an exported `PI_AGY_COMMAND` always holds,
3. the usual install location for the platform,
4. `agy` on `PATH`.

One resolver answers for every call, so a session and a catalogue refresh never disagree. An explicit
setting is used as given: if it points at something that is not there, the start fails with the
install hint rather than silently falling back — that is deliberate, so a typo cannot look like
"agy is fine".

## Working with it from Pi / pi-shell

**Normally** nothing to do. `/agy-acp-status` prints three things worth knowing:

```
agy binary: C:\Users\me\AppData\Local\agy\bin\agy.exe (found at the usual install location)
agy processes today: 3 (session=3)
models: 8 (from cache)
```

**When a turn fails**, read that line first:

| Line says | Meaning | What to do |
|---|---|---|
| `(PI_AGY_COMMAND from the environment)` and the path is wrong | an exported variable is overriding discovery | unset or correct `PI_AGY_COMMAND`, then `/agy-acp-status` again |
| `(falling back to `agy` on PATH)` | nothing was found at the usual location | install agy, or set `PI_AGY_COMMAND` to an absolute path |
| `agy processes today` is far above the session count | something is starting agy repeatedly | check the reason split; `bootstrap`/`manual` should be rare |
| `models: 0` | the catalogue was never learned | run one session, or `/agy-acp-refresh` once |

## What the extension refuses to do

Because Pi and pi-shell call agy through the extension, the extension is where a runaway has to be
stopped. It refuses to start agy — and says why, instead of retrying — when:

| Situation | Refusal |
|---|---|
| An account answered `403 Terms of Service` | a 30-minute pause; the message names the account restriction and the appeal page |
| More than 8 starts within 10 minutes (default) | refused, with the count and the wait |
| More than 200 starts in a day (default) | refused for the rest of the day |

`/agy-acp-status` shows the gate (`starts in the last 10 min`, `today`) and any pause. Limits are
configurable (`PI_AGY_SPAWN_MAX_WINDOW`, `PI_AGY_SPAWN_MAX_DAY`, `PI_AGY_SPAWN_WINDOW_SEC`).

A healthy account never reaches them: one turn with a reused session is one start, and a sign-in
check, a model list or a status query is none.

**When testing** — never point a test at the real account or the real state:

```bash
export PI_AGY_STATE_DIR=/tmp/agy-test-state        # isolated catalogue + ledger
export PI_AGY_COMMAND=/abs/path/to/test-binary     # a stand-in, not the real agy
```

Acceptance is the ledger, not a green test suite: after N sessions the ledger must read
`session=N`, and a model list or a status check must add nothing. If a check adds a start, the change
is wrong no matter how the tests look.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No `agy-acp` models | `agy models` fails (not installed / not signed in) | Run `agy models`; sign in |
| No `agy-acp` models in a web front end | The front end filters providers without a credential entry | See "Provider visibility" below |
| `agy was not found` when sending | Host launched without `agy` on `PATH` | Set `PI_AGY_COMMAND` to the absolute path |
| `agy acp exited with code …` | agy crashed or was killed | Re-run with `PI_AGY_WATCH_LOG=1`; check `~/.gemini/antigravity-cli/log/` |
| Native dialogs for every tool call | Expected default | Set `PI_AGY_SKIP_PERMISSIONS=1` in trusted folders, or use `/agy-mode auto` |
| `No capacity available … 503` | Model out of capacity upstream | Switch model; this is not your quota |
| The proxy client says its service is unavailable | An earlier build started the client's own core binary, so the client believed a core was running | Upgrade to 0.3.3 or later: the plugin runs its own copy and never uses the client's |

### Provider visibility

Some Pi front ends only list providers that have an entry in `auth.json` or
`credentials.env`. This extension authenticates through the `agy` process, so it has no
credential entry by default. If your front end hides it, add a placeholder:

```jsonc
// ~/.pi/agent/auth.json
{
  "agy-acp": { "type": "api_key", "key": "external-process" }
}
```

The key value is never used — the real credential stays with `agy`.

### Stale code after editing the extension

Extensions load per engine process. In a web front end, open a new column or restart the
app; the old process keeps running the previous code.