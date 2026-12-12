import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "agy-cat-"));
process.env.PI_AGY_STATE_DIR = dir;

const catalogue = await import("../src/catalogue.ts");

test("an unknown catalogue is empty and costs no process", () => {
  const { rows } = catalogue.readCatalogue();
  assert.deepEqual(rows, []);
  assert.equal(catalogue.spawnLedger().spawned, 0);
});

test("a catalogue learned from a session is remembered without spawning", () => {
  catalogue.rememberCatalogue(
    [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
    ],
    "session",
  );
  const { rows, source } = catalogue.readCatalogue();
  assert.equal(rows.length, 2);
  assert.equal(source, "session");
  assert.equal(catalogue.spawnLedger().spawned, 0, "remembering must not count as a spawn");
});

test("every real start is counted, by reason", () => {
  catalogue.recordSpawn("bootstrap");
  catalogue.recordSpawn("manual");
  catalogue.recordSpawn("manual");
  const ledger = catalogue.spawnLedger();
  assert.equal(ledger.spawned, 3);
  assert.deepEqual(ledger.byReason, { bootstrap: 1, manual: 2 });
});

test("a failed refresh backs off instead of retrying on every request", () => {
  const first = catalogue.refreshAllowed();
  assert.equal(first.allowed, true, "no failure yet");
  catalogue.recordRefreshFailure();
  const afterOne = catalogue.refreshAllowed();
  assert.equal(afterOne.allowed, false, "must wait after a failure");
  assert.equal(afterOne.waitMs, 30_000);
  catalogue.recordRefreshFailure();
  assert.equal(catalogue.refreshAllowed().waitMs, 120_000, "backoff grows");
  catalogue.recordRefreshFailure();
  assert.equal(catalogue.refreshAllowed().waitMs, 600_000);
});

test("the window reopens once the wait has passed", () => {
  const later = Date.now() + 1_800_000;
  assert.equal(catalogue.refreshAllowed(later).allowed, true);
});

test("a catalogue written by an older build is still usable (no extra start on upgrade)", async () => {
  const legacyDir = mkdtempSync(join(tmpdir(), "agy-legacy-"));
  process.env.PI_AGY_STATE_DIR = legacyDir;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    join(legacyDir, "pi-agy-acp-catalogue.json"),
    JSON.stringify([{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }]),
    "utf8",
  );
  const fresh = await import(`../src/catalogue.ts?legacy=${Date.now()}`);
  const { rows } = fresh.readCatalogue();
  assert.equal(rows.length, 1);
  assert.equal(fresh.spawnLedger().spawned, 0);
});

test("the previous build's model file is read once, so upgrading starts nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-legacy2-"));
  process.env.PI_AGY_STATE_DIR = dir;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    join(dir, "pi-agy-acp-models.json"),
    JSON.stringify([{ id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" }]),
    "utf8",
  );
  const fresh = await import(`../src/catalogue.ts?legacy2=${Date.now()}`);
  assert.equal(fresh.readCatalogue().rows.length, 1);
  assert.equal(fresh.spawnLedger().spawned, 0);
});
