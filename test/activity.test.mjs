import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const { beginTurn, endTurn, isBusy, resetActivity } = await import("../src/activity.ts");

test("busy is true only while a turn is streaming", () => {
  resetActivity();
  assert.equal(isBusy(), false);
  beginTurn();
  assert.equal(isBusy(), true);
  endTurn();
  assert.equal(isBusy(), false);
});

test("nested turns keep it busy until the last one ends", () => {
  resetActivity();
  beginTurn();
  beginTurn();
  endTurn();
  assert.equal(isBusy(), true, "one turn still running");
  endTurn();
  assert.equal(isBusy(), false);
});

test("a stray endTurn cannot make the counter negative", () => {
  resetActivity();
  endTurn();
  assert.equal(isBusy(), false);
});

test("leaving a session stops the exit only when nothing is streaming", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const start = source.indexOf('pi.on("session_shutdown"');
  const open = source.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  const handler = source.slice(open, end + 1);
  assert.match(handler, /if \(!isBusy\(\)\) stopAllEgress\(\)/u, handler);
});
