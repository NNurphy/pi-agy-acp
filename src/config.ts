/**
 * Central configuration. Everything environment-dependent lives here so the rest of the
 * plugin carries no machine-specific paths, ports, or personal defaults.
 *
 * All settings are optional environment variables; the plugin works with none of them.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveAgyBinary, type AgyBinary } from "./agy-binary.ts";

/** Windows environment keys are case-insensitive; compare that way. */
export function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (process.platform !== "win32") return undefined;
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function truthy(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "no" || value === "off");
}

/**
 * Path to the Antigravity CLI executable.
 *
 * Order: `PI_AGY_COMMAND` → common install locations per platform → `agy` on PATH.
 * On Windows an absolute `.exe` path matters: `CreateProcess` cannot run `.cmd` shims,
 * and applications launched from a desktop shortcut inherit a stale PATH.
 */
/**
 * Resolve the agy binary for one call. `env` is what Pi passed for this provider (may be empty);
 * the process environment is consulted next, so an exported `PI_AGY_COMMAND` always holds.
 */
let remembered: AgyBinary | undefined;

function rememberAgyBinary(binary: AgyBinary): AgyBinary {
  remembered = binary;
  return binary;
}

export function resolveAgy(env: Record<string, string | undefined>): AgyBinary {
  return rememberAgyBinary(resolveAgyBinary(env, process.env));
}

/** Shorthand kept for the spawn sites. */
export function agyCommand(env: Record<string, string | undefined>): string {
  return resolveAgy(env).path;
}

/** The most recent resolution, so diagnostics can explain what actually ran. */
export function lastAgyBinary(): AgyBinary | undefined {
  return remembered;
}


/**
 * Optional isolated HOME for agy (`PI_AGY_HOME`). Unset means agy uses the real home, so
 * the user's own agy rules, skills and settings apply exactly as in the agy CLI.
 */
export function agyHome(env: Record<string, string | undefined>): string | undefined {
  return envValue(env, "PI_AGY_HOME") || undefined;
}

/**
 * Proxy for the agy child process (`PI_AGY_PROXY`, e.g. `http://127.0.0.1:7890`).
 *
 * Unset by default. When set, it is only injected if the environment has no
 * `HTTPS_PROXY`/`HTTP_PROXY` already, so existing system settings always win.
 */
export function agyProxy(env: Record<string, string | undefined>): string | undefined {
  return envValue(env, "PI_AGY_PROXY") || undefined;
}

/**
 * Auto-approve agy's tool permission requests (`PI_AGY_SKIP_PERMISSIONS`).
 *
 * Default **false**: the plugin asks through Pi's UI, exactly like the agy CLI would.
 * Set to `1` only in trusted workspaces — it lets agy run commands and write files
 * without asking.
 */
export function skipPermissions(env: Record<string, string | undefined>): boolean {
  return truthy(envValue(env, "PI_AGY_SKIP_PERMISSIONS"), false);
}

/**
 * Inactivity watchdog timeout so a truly stalled turn never hangs forever
 * (`PI_AGY_SAFETY_TIMEOUT`, seconds; default 3600s). Reset on every live update
 * and extended automatically while waiting on an explicit `schedule` timer.
 */
export function safetyTimeoutMs(): number {
  const raw = process.env.PI_AGY_SAFETY_TIMEOUT;
  const seconds = raw === undefined ? 3600 : Number(raw);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000;
}

/** Re-send a turn that ended without finishing (`PI_AGY_AUTO_CONTINUE`, default on). */
export function autoContinueEnabled(): boolean {
  return truthy(process.env.PI_AGY_AUTO_CONTINUE, true);
}

/** How many automatic continuations are allowed per turn (`PI_AGY_AUTO_CONTINUE_MAX`, default 2). */
export function autoContinueMax(): number {
  const raw = Number(process.env.PI_AGY_AUTO_CONTINUE_MAX ?? 2);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 2;
}

/**
 * Grace period for an aborted prompt before forcibly killing a hung agy child
 * (`PI_AGY_ABORT_GRACE_MS`, milliseconds; default 4000, minimum 50).
 */
export function abortGraceMs(): number {
  const raw = process.env.PI_AGY_ABORT_GRACE_MS;
  if (raw === undefined || !raw.trim()) return 4000;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) return 4000;
  return Math.max(50, ms);
}

/**
 * Timeout for one-shot summaries (`PI_AGY_SUMMARY_TIMEOUT`, seconds; default 180).
 * Returns milliseconds.
 */
export function summaryTimeoutMs(): number {
  const raw = process.env.PI_AGY_SUMMARY_TIMEOUT;
  const seconds = raw === undefined || !raw.trim() ? 180 : Number(raw);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 180) * 1000;
}

/** Optional model id for one-shot summaries (`PI_AGY_SUMMARY_MODEL`). */
export function summaryModelSpec(): string | undefined {
  const value = process.env.PI_AGY_SUMMARY_MODEL?.trim();
  return value ? value : undefined;
}

/** Tail agy's own log for upstream errors (`PI_AGY_WATCH_LOG`, default on). */
export function watchAgyLog(): boolean {
  return truthy(process.env.PI_AGY_WATCH_LOG, true);
}

/** Directory holding agy's own `acp-server-*.log` files (`PI_AGY_LOG_DIR`). */
export function agyLogDir(): string {
  return process.env.PI_AGY_LOG_DIR || join(homedir(), ".gemini", "antigravity-cli", "log");
}

/**
 * Where the plugin stores its per-directory state (`PI_AGY_STATE_DIR`).
 * Defaults to `<pi agent dir>/state`, using the same resolution Pi uses.
 */
export function stateDir(): string {
  const explicit = process.env.PI_AGY_STATE_DIR;
  if (explicit) return explicit;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "state");
}