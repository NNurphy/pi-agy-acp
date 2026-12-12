/**
 * The model catalogue and the process budget.
 *
 * agy is a heavy process (it boots a language server), so how often we start it must be bounded by
 * what the user actually does, not by how often some UI asks a question. Two rules:
 *
 * 1. The catalogue is read from disk. It is written after a real agy session reports its models —
 *    which costs nothing extra — or after an explicit refresh.
 * 2. Every actual agy start is counted. Nothing in a code path that can run on a timer may start one.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "./config.ts";

export interface CatalogueRow {
  id: string;
  label: string;
}

export type CatalogueSource = "session" | "cli";

interface State {
  rows: CatalogueRow[];
  updatedAt: number;
  source?: CatalogueSource;
  failures: { attempts: number; lastAt: number };
  ledger: { day: string; spawned: number; byReason: Record<string, number> };
  /** Process gate: recent start times and a cooldown set by an account-level refusal. */
  gate: { starts: number[]; cooldownUntil: number; cooldownWhy?: string };
}

const EMPTY: State = {
  rows: [],
  updatedAt: 0,
  failures: { attempts: 0, lastAt: 0 },
  ledger: { day: "", spawned: 0, byReason: {} },
  gate: { starts: [], cooldownUntil: 0 },
};

function statePath(): string {
  return join(stateDir(), "pi-agy-acp-catalogue.json");
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Where older builds kept the same list. Read once so an upgrade costs no extra agy start. */
function legacyPath(): string {
  return join(stateDir(), "pi-agy-acp-models.json");
}

function readLegacyRows(): CatalogueRow[] {
  try {
    const file = legacyPath();
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CatalogueRow[];
    return Array.isArray(parsed) ? parsed.filter((row) => row && typeof row.id === "string" && row.id) : [];
  } catch {
    return [];
  }
}

function load(): State {
  try {
    const file = statePath();
    if (!existsSync(file)) {
      const legacy = readLegacyRows();
      if (legacy.length) return { ...EMPTY, rows: legacy, updatedAt: 0, failures: { ...EMPTY.failures }, ledger: { ...EMPTY.ledger }, gate: { ...EMPTY.gate } };
      return { ...EMPTY, failures: { ...EMPTY.failures }, ledger: { ...EMPTY.ledger }, gate: { ...EMPTY.gate } };
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<State> | CatalogueRow[];
    // Older builds wrote a bare array of rows; keep it so upgrading costs no extra agy start.
    if (Array.isArray(parsed)) {
      const rows = parsed.filter((row) => row && typeof row.id === "string" && row.id);
      return { ...EMPTY, rows, updatedAt: 0, failures: { ...EMPTY.failures }, ledger: { ...EMPTY.ledger }, gate: { ...EMPTY.gate } };
    }
    return {
      rows: Array.isArray(parsed.rows) ? parsed.rows.filter((row) => row && typeof row.id === "string" && row.id) : [],
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      source: parsed.source,
      failures: {
        attempts: parsed.failures?.attempts ?? 0,
        lastAt: parsed.failures?.lastAt ?? 0,
      },
      ledger: {
        day: parsed.ledger?.day ?? "",
        spawned: parsed.ledger?.spawned ?? 0,
        byReason: parsed.ledger?.byReason ?? {},
      },
      gate: {
        starts: Array.isArray(parsed.gate?.starts) ? parsed.gate.starts.filter((t) => typeof t === "number") : [],
        cooldownUntil: typeof parsed.gate?.cooldownUntil === "number" ? parsed.gate.cooldownUntil : 0,
        cooldownWhy: parsed.gate?.cooldownWhy,
      },
    };
  } catch {
    return { ...EMPTY, failures: { ...EMPTY.failures }, ledger: { ...EMPTY.ledger } };
  }
}

function save(state: State): void {
  try {
    const file = statePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch {
    // State is an optimisation; a failure here must never break a turn.
  }
}

/** The known catalogue. Never starts agy. */
export function readCatalogue(): { rows: CatalogueRow[]; updatedAt: number; source?: CatalogueSource } {
  const state = load();
  if (state.rows.length) return { rows: state.rows, updatedAt: state.updatedAt, source: state.source };
  const legacy = readLegacyRows();
  return { rows: legacy, updatedAt: 0, source: legacy.length ? "cli" : undefined };
}

/**
 * Record a catalogue that came from somewhere real (a session's own model list, or an explicit
 * refresh). No process is started here.
 */
export function rememberCatalogue(rows: CatalogueRow[], source: CatalogueSource): void {
  if (!rows.length) return;
  const state = load();
  if (state.rows.length && state.updatedAt && Date.now() - state.updatedAt < 60_000) {
    // Recently learned; keep it stable instead of rewriting on every session open.
    return;
  }
  save({ ...state, rows, updatedAt: Date.now(), source, failures: { attempts: 0, lastAt: 0 } });
}

/** How many agy processes were started today, and why. */
export function spawnLedger(): { day: string; spawned: number; byReason: Record<string, number> } {
  const state = load();
  if (state.ledger.day !== today()) return { day: today(), spawned: 0, byReason: {} };
  return state.ledger;
}

/** Called immediately before every agy start. Keeps the day's count honest. */
export function recordSpawn(reason: string): void {
  const state = load();
  const day = today();
  const ledger = state.ledger.day === day ? state.ledger : { day, spawned: 0, byReason: {} };
  ledger.spawned += 1;
  ledger.byReason[reason] = (ledger.byReason[reason] ?? 0) + 1;
  const now = Date.now();
  const starts = [...state.gate.starts.filter((t) => now - t < 24 * 3600_000), now];
  save({ ...state, ledger, gate: { ...state.gate, starts } });
}

/** Record that a refresh attempt failed, so the next one waits. */
export function recordRefreshFailure(): void {
  const state = load();
  const attempts = Date.now() - state.failures.lastAt > 30 * 60_000 ? 1 : state.failures.attempts + 1;
  save({ ...state, failures: { attempts, lastAt: Date.now() } });
}

/**
 * Whether a refresh may run now. Backoff grows 30s → 2m → 10m → 30m so a flaky network cannot turn
 * a refresh into a poll loop.
 */
export function refreshAllowed(now = Date.now()): { allowed: boolean; waitMs: number; attempts: number } {
  const state = load();
  const { attempts, lastAt } = state.failures;
  const waits = [30_000, 120_000, 600_000, 1_800_000];
  const waitMs = attempts > 0 ? waits[Math.min(attempts - 1, waits.length - 1)] : 0;
  return { allowed: now - lastAt >= waitMs, waitMs, attempts };
}

export interface SpawnDecision {
  allowed: boolean;
  /** Why a start was refused, in words a person can act on. */
  why?: string;
  waitMs?: number;
}

export interface SpawnLimits {
  windowMs: number;
  maxPerWindow: number;
  maxPerDay: number;
}

const DEFAULT_LIMITS: SpawnLimits = { windowMs: 10 * 60_000, maxPerWindow: 8, maxPerDay: 200 };

function limitsFromEnv(): SpawnLimits {
  const read = (key: string, fallback: number) => {
    const raw = Number(process.env[key]);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
  };
  return {
    windowMs: read("PI_AGY_SPAWN_WINDOW_SEC", DEFAULT_LIMITS.windowMs / 1000) * 1000,
    maxPerWindow: read("PI_AGY_SPAWN_MAX_WINDOW", DEFAULT_LIMITS.maxPerWindow),
    maxPerDay: read("PI_AGY_SPAWN_MAX_DAY", DEFAULT_LIMITS.maxPerDay),
  };
}

/**
 * The process gate.
 *
 * agy is a heavy process and starting it in a loop is exactly the behaviour that looks like a bot
 * farm. So a start is refused — never silently retried — when:
 *   - the account recently refused service for a terms violation (cooldown), or
 *   - too many starts happened in the recent window, or
 *   - the day's budget is used up.
 *
 * A refusal is a message, not a failure to swallow: the caller reports it and the turn stops.
 */
export function allowSpawn(now = Date.now(), limits = limitsFromEnv()): SpawnDecision {
  const state = load();
  if (state.gate.cooldownUntil > now) {
    return {
      allowed: false,
      why: `agy 被暂停启动：${state.gate.cooldownWhy ?? "账号侧拒绝服务"}（剩余 ${Math.ceil((state.gate.cooldownUntil - now) / 60000)} 分钟）`,
      waitMs: state.gate.cooldownUntil - now,
    };
  }

  const starts = state.gate.starts.filter((t) => now - t < limits.windowMs);
  if (starts.length >= limits.maxPerWindow) {
    const oldest = Math.min(...starts);
    const waitMs = Math.max(0, limits.windowMs - (now - oldest));
    return {
      allowed: false,
      why: `agy 启动过于频繁（${limits.windowMs / 60000} 分钟内 ${starts.length} 次，上限 ${limits.maxPerWindow}）。请先确认是否在反复重试或反复重启。`,
      waitMs,
    };
  }

  const day = state.ledger.day === today() ? state.ledger.spawned : 0;
  if (day >= limits.maxPerDay) {
    return { allowed: false, why: `agy 今日启动已达上限 ${limits.maxPerDay} 次，明天再试或调整 PI_AGY_SPAWN_MAX_DAY。` };
  }
  return { allowed: true };
}

/** After an account-level refusal, stop starting agy for a while instead of hammering it. */
export function startCooldown(ms: number, why: string): void {
  const state = load();
  save({ ...state, gate: { ...state.gate, cooldownUntil: Date.now() + ms, cooldownWhy: why } });
}

/** A turn that produced a real answer means the account is healthy again. */
export function clearCooldown(): void {
  const state = load();
  if (!state.gate.cooldownUntil) return;
  save({ ...state, gate: { ...state.gate, cooldownUntil: 0, cooldownWhy: undefined } });
}

/** Gate state for status output. */
export function gateState(now = Date.now()): { cooldownMs: number; startsInWindow: number; limits: SpawnLimits } {
  const state = load();
  const limits = limitsFromEnv();
  return {
    cooldownMs: Math.max(0, state.gate.cooldownUntil - now),
    startsInWindow: state.gate.starts.filter((t) => now - t < limits.windowMs).length,
    limits,
  };
}
