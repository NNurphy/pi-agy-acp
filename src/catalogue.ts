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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./atomic-json.ts";
import { stateDir } from "./config.ts";

export interface CatalogueRow {
  id: string;
  label: string;
}

export type CatalogueSource = "session" | "cli";

export const DEFAULT_ACCOUNT_KEY = "default";

interface AccountCatalogue {
  rows: CatalogueRow[];
  updatedAt: number;
  source?: CatalogueSource;
  failures: { attempts: number; lastAt: number };
}

interface State {
  /** Legacy flat catalogue kept only for backward compatibility with `"default"`. */
  rows?: CatalogueRow[];
  updatedAt?: number;
  source?: CatalogueSource;
  failures?: { attempts: number; lastAt: number };
  accounts: Record<string, AccountCatalogue>;
  ledger: { day: string; spawned: number; byReason: Record<string, number> };
  /** Process gate: recent start times and a cooldown set by an account-level refusal. */
  gate: { starts: number[]; cooldownUntil: number; cooldownWhy?: string };
}

const EMPTY_ACCOUNT: AccountCatalogue = {
  rows: [],
  updatedAt: 0,
  failures: { attempts: 0, lastAt: 0 },
};

function sanitizeRows(rows: unknown): CatalogueRow[] {
  return Array.isArray(rows) ? rows.filter((row): row is CatalogueRow => Boolean(row && typeof row.id === "string" && row.id)) : [];
}

function emptyAccount(): AccountCatalogue {
  return { rows: [], updatedAt: 0, failures: { attempts: 0, lastAt: 0 } };
}

function normalizeAccountEntry(raw: Partial<AccountCatalogue> | undefined): AccountCatalogue {
  return {
    rows: sanitizeRows(raw?.rows),
    updatedAt: typeof raw?.updatedAt === "number" ? raw.updatedAt : 0,
    source: raw?.source === "session" || raw?.source === "cli" ? raw.source : undefined,
    failures: {
      attempts: raw?.failures?.attempts ?? 0,
      lastAt: raw?.failures?.lastAt ?? 0,
    },
  };
}

export function cataloguePath(): string {
  return join(stateDir(), "pi-agy-acp-catalogue.json");
}

function statePath(): string {
  return cataloguePath();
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
    return sanitizeRows(parsed);
  } catch {
    return [];
  }
}

function emptyState(): State {
  return {
    accounts: {},
    ledger: { day: "", spawned: 0, byReason: {} },
    gate: { starts: [], cooldownUntil: 0 },
  };
}

function loadWithStatus(): { state: State; corrupted: boolean } {
  try {
    const file = statePath();
    if (!existsSync(file)) {
      const legacy = readLegacyRows();
      if (legacy.length) {
        return {
          state: {
            accounts: { [DEFAULT_ACCOUNT_KEY]: { ...emptyAccount(), rows: legacy, source: "cli" } },
            ledger: { day: "", spawned: 0, byReason: {} },
            gate: { starts: [], cooldownUntil: 0 },
          },
          corrupted: false,
        };
      }
      return { state: emptyState(), corrupted: false };
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<State> | CatalogueRow[] | null;
    // Older builds wrote a bare array of rows; keep it under default so upgrading costs no extra agy start.
    if (Array.isArray(parsed)) {
      const rows = sanitizeRows(parsed);
      return {
        state: {
          accounts: rows.length ? { [DEFAULT_ACCOUNT_KEY]: { ...emptyAccount(), rows } } : {},
          ledger: { day: "", spawned: 0, byReason: {} },
          gate: { starts: [], cooldownUntil: 0 },
        },
        corrupted: false,
      };
    }
    if (!parsed || typeof parsed !== "object") {
      console.error(`[agy-acp] 模型目录文件结构非法（顶层不是对象或数组），已保留原文件：${file}`);
      return { state: emptyState(), corrupted: true };
    }
    const accounts: Record<string, AccountCatalogue> = {};
    if (parsed.accounts && typeof parsed.accounts === "object") {
      for (const [key, entry] of Object.entries(parsed.accounts)) {
        if (key && entry && typeof entry === "object") accounts[key] = normalizeAccountEntry(entry);
      }
    }
    // Preserve untagged legacy top-level rows strictly under DEFAULT_ACCOUNT_KEY so named accounts
    // never inherit another account's stale model list.
    const legacyRows = sanitizeRows(parsed.rows);
    if (!accounts[DEFAULT_ACCOUNT_KEY] && (legacyRows.length || parsed.failures?.attempts)) {
      accounts[DEFAULT_ACCOUNT_KEY] = normalizeAccountEntry({
        rows: legacyRows,
        updatedAt: parsed.updatedAt,
        source: parsed.source,
        failures: parsed.failures,
      });
    }
    return {
      state: {
        accounts,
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
      },
      corrupted: false,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const reason = code ?? (error instanceof Error ? error.name : "read-error");
    console.error(`[agy-acp] 模型目录文件读取/解析失败（${reason}），已保留原文件：${statePath()}`);
    return { state: emptyState(), corrupted: true };
  }
}

function load(): State {
  return loadWithStatus().state;
}

function warnCorruptedWrite(): void {
  console.error("[agy-acp] 模型目录文件此前读取失败，已跳过本次写回以免覆盖原文件");
}

function save(state: State): void {
  try {
    writeJsonAtomic(statePath(), state);
  } catch {
    // State is an optimisation; a failure here must never break a turn.
  }
}

function entryFor(state: State, accountKey = DEFAULT_ACCOUNT_KEY): AccountCatalogue {
  return state.accounts[accountKey] ?? emptyAccount();
}

/** The known catalogue for an account. Never starts agy. */
export function readCatalogue(accountKey = DEFAULT_ACCOUNT_KEY): { rows: CatalogueRow[]; updatedAt: number; source?: CatalogueSource } {
  const state = load();
  const entry = entryFor(state, accountKey);
  if (entry.rows.length) return { rows: entry.rows, updatedAt: entry.updatedAt, source: entry.source };
  if (accountKey === DEFAULT_ACCOUNT_KEY) {
    const legacy = readLegacyRows();
    return { rows: legacy, updatedAt: 0, source: legacy.length ? "cli" : undefined };
  }
  return { rows: [], updatedAt: 0, source: undefined };
}

/**
 * Record a catalogue that came from somewhere real (a session's own model list, or an explicit
 * refresh) for a specific account. No process is started here.
 */
export function rememberCatalogue(
  rows: CatalogueRow[],
  source: CatalogueSource,
  accountKey = DEFAULT_ACCOUNT_KEY,
): boolean {
  if (!rows.length) return false;
  const loaded = loadWithStatus();
  if (loaded.corrupted) {
    warnCorruptedWrite();
    return false;
  }
  const state = loaded.state;
  const current = entryFor(state, accountKey);
  if (source === "session" && current.rows.length && current.updatedAt && Date.now() - current.updatedAt < 60_000) {
    // Recently learned for this account; keep it stable instead of rewriting on every session open.
    return false;
  }
  const accounts = {
    ...state.accounts,
    [accountKey]: { rows, updatedAt: Date.now(), source, failures: { attempts: 0, lastAt: 0 } },
  };
  save({ ...state, accounts });
  return true;
}

/** How many agy processes were started today, and why. */
export function spawnLedger(): { day: string; spawned: number; byReason: Record<string, number> } {
  const state = load();
  if (state.ledger.day !== today()) return { day: today(), spawned: 0, byReason: {} };
  return state.ledger;
}

/** Called immediately before every agy start. Keeps the day's count honest. */
export function recordSpawn(reason: string): void {
  const loaded = loadWithStatus();
  if (loaded.corrupted) {
    warnCorruptedWrite();
    return;
  }
  const state = loaded.state;
  const day = today();
  const ledger = state.ledger.day === day ? state.ledger : { day, spawned: 0, byReason: {} };
  ledger.spawned += 1;
  ledger.byReason[reason] = (ledger.byReason[reason] ?? 0) + 1;
  const now = Date.now();
  const starts = [...state.gate.starts.filter((t) => now - t < 24 * 3600_000), now];
  save({ ...state, ledger, gate: { ...state.gate, starts } });
}

/** Record that a refresh attempt failed for this account, so the next one waits. */
export function recordRefreshFailure(accountKey = DEFAULT_ACCOUNT_KEY): void {
  const loaded = loadWithStatus();
  if (loaded.corrupted) {
    warnCorruptedWrite();
    return;
  }
  const state = loaded.state;
  const current = entryFor(state, accountKey);
  const attempts = Date.now() - current.failures.lastAt > 30 * 60_000 ? 1 : current.failures.attempts + 1;
  const accounts = {
    ...state.accounts,
    [accountKey]: { ...current, failures: { attempts, lastAt: Date.now() } },
  };
  save({ ...state, accounts });
}

/**
 * Whether a refresh may run now for this account. Backoff grows 30s → 2m → 10m → 30m so a
 * flaky network cannot turn a refresh into a poll loop.
 */
export function refreshAllowed(nowOrAccount?: number | string, maybeNow?: number): { allowed: boolean; waitMs: number; attempts: number } {
  const accountKey = typeof nowOrAccount === "string" ? nowOrAccount : DEFAULT_ACCOUNT_KEY;
  const now = typeof nowOrAccount === "number" ? nowOrAccount : (maybeNow ?? Date.now());
  const state = load();
  const { attempts, lastAt } = entryFor(state, accountKey).failures;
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
  const loaded = loadWithStatus();
  if (loaded.corrupted) {
    warnCorruptedWrite();
    return;
  }
  const state = loaded.state;
  save({ ...state, gate: { ...state.gate, cooldownUntil: Date.now() + ms, cooldownWhy: why } });
}

/** A turn that produced a real answer means the account is healthy again. */
export function clearCooldown(): void {
  const loaded = loadWithStatus();
  if (loaded.corrupted) {
    warnCorruptedWrite();
    return;
  }
  const state = loaded.state;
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

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Cross-process lock around refreshing a single account's catalogue so N open Pi columns
 * never spawn N parallel `agy models` processes when an uncached account becomes active.
 */
export async function withRefreshLock<T>(
  accountKey: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
  timeoutMs = 65_000,
): Promise<T> {
  const safe = accountKey.replace(/[^A-Za-z0-9._-]/gu, "_");
  const lockFile = join(stateDir(), "locks", `${safe || "default"}.lock`);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (signal?.aborted) throw new Error("刷新已取消");
    mkdirSync(dirname(lockFile), { recursive: true });
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        const raw = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number; at?: number };
        const age = typeof raw.at === "number" ? Date.now() - raw.at : Number.POSITIVE_INFINITY;
        const alive = typeof raw.pid === "number" ? (raw.pid === process.pid || isProcessAlive(raw.pid)) : false;
        if (age > 90_000 || !alive) {
          rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("等待其他会话完成模型目录刷新超时");
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  try {
    return await fn();
  } finally {
    rmSync(lockFile, { force: true });
  }
}
