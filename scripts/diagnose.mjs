#!/usr/bin/env node
/**
 * One-shot diagnostics for "agy stopped responding".
 *
 * Prints only facts that are on disk or in the process table — no probing of agy, no network calls
 * beyond what the egress log already recorded. Run it before changing anything:
 *
 *   node scripts/diagnose.mjs            # current state
 *   node scripts/diagnose.mjs --tail 200 # more log lines
 *
 * Everything it prints is safe to paste: no tokens, no account emails (ids only).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const tailCount = Number(argv[argv.indexOf("--tail") + 1]) || 40;
const stateDir = process.env.PI_AGY_STATE_DIR || join(homedir(), ".pi", "agent", "state");

const line = (title) => console.log(`\n=== ${title} ===`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function tail(file, count) {
  try {
    if (!existsSync(file)) return [`(missing: ${file})`];
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-count);
  } catch (error) {
    return [`(unreadable: ${error.message})`];
  }
}

line("time");
console.log(`  local ${new Date().toString()}`);
console.log(`  state ${stateDir}`);

line("account profiles");
const accounts = readJson(join(stateDir, "pi-agy-acp-accounts.json"));
if (!accounts) console.log("  (no profiles file)");
else {
  const cockpit = readJson(join(homedir(), ".cockpit_tools", "current_account.json"));
  console.log(`  source=${accounts.accountSource} cockpit=${cockpit?.email ?? "(none)"}`);
  for (const a of accounts.accounts ?? []) {
    const p = a.proxy ?? {};
    const sel = p.selector?.node ?? p.selector?.filter ?? "-";
    console.log(`  ${a.id.padEnd(16)} port=${String(p.port ?? "-").padEnd(6)} ${p.mode ?? "-"}  node=${sel}`);
  }
}

line("agy process budget (today)");
const catalogue = readJson(join(stateDir, "pi-agy-acp-catalogue.json"));
if (!catalogue) console.log("  (no catalogue file)");
else {
  console.log(`  ledger day=${catalogue.ledger?.day} spawned=${catalogue.ledger?.spawned} by=${JSON.stringify(catalogue.ledger?.byReason ?? {})}`);
  console.log(`  gate cooldownUntil=${catalogue.gate?.cooldownUntil ?? 0} starts=${(catalogue.gate?.starts ?? []).length}`);
  console.log(`  catalogue rows=${(catalogue.rows ?? []).length} updatedAt=${catalogue.updatedAt || 0} source=${catalogue.source ?? "-"}`);
}

line("listening ports (7890-7999)");
try {
  const out = execFileSync("netstat", ["-ano"], { encoding: "utf8", timeout: 8000 });
  const rows = out
    .split("\n")
    .filter((l) => /LISTENING/u.test(l) && /127\.0\.0\.1:(78|79)\d\d/u.test(l));
  console.log(rows.length ? rows.map((r) => `  ${r.trim()}`).join("\n") : "  (none)");
} catch {
  console.log("  (netstat unavailable)");
}

line("engine + egress processes");
try {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('mihomo.exe','agy.exe','node.exe') } | Select-Object ProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress`;
  const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 20000 });
  const list = JSON.parse(out || "[]");
  const rows = (Array.isArray(list) ? list : [list]).filter((p) => {
    const cmd = String(p.CommandLine ?? "");
    return /mihomo|agy\.exe|pi-coding-agent/u.test(cmd + p.Name);
  });
  if (!rows.length) console.log("  (none)");
  for (const p of rows) {
    const cmd = String(p.CommandLine ?? "").replace(/\s+/gu, " ");
    let started = "?";
    try {
      const parsed = new Date(p.CreationDate);
      if (!Number.isNaN(parsed.valueOf())) started = parsed.toISOString();
    } catch {
      started = String(p.CreationDate ?? "?");
    }
    console.log(`  pid=${p.ProcessId} ${p.Name} started=${started} ${cmd.slice(0, 150)}`);
  }
} catch (error) {
  console.log(`  (process list unavailable: ${error.message})`);
}

line("egress log (newest account)");
const egressRoot = join(stateDir, "egress");
if (existsSync(egressRoot)) {
  for (const id of readdirSync(egressRoot)) {
    const file = join(egressRoot, id, "pi-agy-egress.log");
    if (!existsSync(file)) continue;
    console.log(`  --- ${id} (${statSync(file).size} bytes)`);
    for (const l of tail(file, tailCount)) console.log(`    ${l}`);
    const engineLog = join(egressRoot, id, "mihomo.log");
    if (existsSync(engineLog)) {
      console.log(`  --- ${id}/mihomo.log (${statSync(engineLog).size} bytes, last ${Math.min(tailCount, 15)} lines)`);
      for (const l of tail(engineLog, Math.min(tailCount, 15))) console.log(`    ${l}`);
    }
  }
} else console.log("  (no egress directory)");

line("recent agy logs");
const agyLogDir = process.env.PI_AGY_LOG_DIR || join(homedir(), ".gemini", "antigravity-cli", "log");
if (existsSync(agyLogDir)) {
  const files = readdirSync(agyLogDir)
    .filter((f) => f.endsWith(".log"))
    .map((f) => ({ f, m: statSync(join(agyLogDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .slice(0, 3);
  for (const { f, m } of files) {
    console.log(`  ${f}  (${new Date(m).toISOString()})`);
    const interesting = tail(join(agyLogDir, f), 400).filter((l) =>
      /token refresh|expired=|auth_required|errorreport|Terms of Service|EOF/u.test(l),
    );
    for (const l of interesting.slice(-6)) console.log(`    ${l.slice(0, 190)}`);
  }
} else console.log("  (no agy log dir)");

line("how to read this");
console.log("  - health FAIL then spawn  → the exit was restarted, look at mihomo.log for the dial error");
console.log("  - probe FAIL while port listens → the proxy is up but cannot carry traffic (the case that used to be missed)");
console.log("  - token refresh ... EOF   → the account token expired and the refresh could not reach Google");
console.log("  - no lines at all for an account → its egress never started; check /agy-account list");
