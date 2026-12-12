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
}

const EMPTY: State = {
  rows: [],
  updatedAt: 0,
  failures: { attempts: 0, lastAt: 0 },
  ledger: { day: "", spawned: 0, byReason: {} },
};

function statePath(): string {
  return join(stateDir(), "pi-agy-acp-catalogue.json");
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function load(): State {
  try {
    const file = statePath();
    if (!existsSync(file)) return { ...EMPTY, failures: { ...EMPTY.failures }, ledger: { ...EMPTY.ledger } };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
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
  return { rows: state.rows, updatedAt: state.updatedAt, source: state.source };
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
  save({ ...state, ledger });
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
