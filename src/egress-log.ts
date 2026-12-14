/**
 * A small, bounded log for the egress path.
 *
 * The problem this solves: when a turn fails because the network is down, there was no record of
 * whether the egress process was running, what the health check answered, or what the engine itself
 * complained about — so every diagnosis was guesswork. Everything here is append-only text, capped
 * at a few megabytes, and never throws into a turn.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "./config.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_LINES = 600;

/** `<state>/egress/<account>/pi-agy-egress.log`, or a shared file when there is no account. */
export function egressLogPath(accountId?: string): string {
  const base = join(stateDir(), "egress");
  return accountId ? join(base, accountId, "pi-agy-egress.log") : join(base, "pi-agy-egress.log");
}

function stamp(now: number): string {
  const d = new Date(now);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function rotateIfNeeded(file: string): void {
  try {
    if (!existsSync(file) || statSync(file).size <= MAX_BYTES) return;
    const lines = readFileSync(file, "utf8").split("\n");
    writeFileSync(file, `${lines.slice(-KEEP_LINES).join("\n")}\n`, "utf8");
  } catch {
    // keep going; a log must never break the caller
  }
}

/** Append one line. Never throws. */
export function logEgress(message: string, options: { accountId?: string; now?: number } = {}): void {
  const file = egressLogPath(options.accountId);
  const line = `${stamp(options.now ?? Date.now())} ${message}\n`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    rotateIfNeeded(file);
    appendFileSync(file, line, "utf8");
  } catch {
    // ignore
  }
}

/** Last `lines` lines, newest last — for status output and for a person reading the file. */
export function tailEgress(lines = 20, accountId?: string): string[] {
  try {
    const file = egressLogPath(accountId);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines);
  } catch {
    return [];
  }
}

/** A readable summary of one health probe, used by the egress code and by its tests. */
export function describeHealthProbe(input: {
  accountId?: string;
  port: number;
  ok: boolean;
  ms: number;
  target: string;
}): string {
  return `health ${input.ok ? "ok" : "FAIL"} port=${input.port} target=${input.target} took=${input.ms}ms`;
}