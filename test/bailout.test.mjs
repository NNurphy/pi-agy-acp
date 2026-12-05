import assert from "node:assert/strict";
import test from "node:test";

const { createBailoutGuard } = await import("../src/bailout.ts");

const CANNED = "⚠ There was a network issue connecting to the server, please try again.";

test("a canned failure reply never reaches the transcript", () => {
  const guard = createBailoutGuard();
  const result = guard.push(CANNED);
  assert.equal(result.bailout, CANNED);
  assert.equal(result.emit, undefined);
  assert.equal(guard.flush(), "");
});

test("the same reply split across chunks is still recognised", () => {
  const guard = createBailoutGuard();
  const mid = Math.floor(CANNED.length / 2);
  assert.deepEqual(guard.push(CANNED.slice(0, mid)), {});
  assert.equal(guard.holding(), true);
  assert.equal(guard.push(CANNED.slice(mid)).bailout, CANNED);
});

test("a real reply is released unchanged", () => {
  const guard = createBailoutGuard();
  const first = guard.push("There are three steps: ");
  assert.equal(first.emit, "There are three steps: ");
  assert.equal(guard.push("first, second, third.").emit, "first, second, third.");
});

test("a reply that merely starts like the failure sentence is flushed once it diverges", () => {
  const guard = createBailoutGuard();
  assert.deepEqual(guard.push("There was a n"), {});
  const rest = guard.push("o such file in this folder.");
  assert.equal(rest.emit, "There was a no such file in this folder.");
});

test("held text is flushed if the turn ends without more chunks", () => {
  const guard = createBailoutGuard();
  assert.deepEqual(guard.push("There"), {});
  assert.equal(guard.flush(), "There");
});

test("later text is never held again", () => {
  const guard = createBailoutGuard();
  guard.push("Plan:\n");
  assert.equal(guard.holding(), false);
  assert.equal(guard.push("⚠ careful").emit, "⚠ careful");
});

test("the test double answers the two CLI verbs", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, ["test/fake-agy.cjs", "models"], { encoding: "utf8" });
  assert.match(out, /gemini-4-hydrogen-high/);
});
