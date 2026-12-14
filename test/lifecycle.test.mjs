import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// Static guard: this file is loaded by Pi, so it cannot be imported here. What must hold is a rule
// about its shape — the egress may not be stopped because one session ended.
const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

function block(marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing: ${marker}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unterminated block: ${marker}`);
}

test("only a closed session may stop the exit", () => {
  const handler = block('pi.on("session_shutdown"');
  if (/stopAllEgress|stopEgress/u.test(handler)) {
    assert.match(handler, /reason === "quit"/u, `stops the exit without checking that the session closed:\n${handler}`);
  }
});

test("no timer or busy heuristic decides to kill the exit", () => {
  assert.ok(!/isBusy\(/u.test(source), "a busy heuristic is back");
});

test("the egress is stopped when the process exits instead", () => {
  assert.match(source, /process\.once\("exit",\s*stopOnExit\)/u);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    assert.ok(source.includes(`"${signal}"`), `missing handler for ${signal}`);
  }
});

test("no idle timer decides to kill the exit behind the user's back", () => {
  assert.ok(!/startIdleSweep\(/u.test(source), "an idle sweep is still started");
});
