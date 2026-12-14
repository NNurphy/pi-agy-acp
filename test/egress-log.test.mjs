import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "agy-elog-"));
process.env.PI_AGY_STATE_DIR = dir;
const { egressLogPath, logEgress, tailEgress, describeHealthProbe } = await import("../src/egress-log.ts");

test("the egress log records what happened, with a timestamp", () => {
  logEgress("turn start account=jp proxy=http://127.0.0.1:7902 started=true", { accountId: "jp", now: Date.UTC(2026, 11, 14, 1, 2, 3) });
  logEgress("health FAIL port=7902 target=www.gstatic.com:443 took=4001ms", { accountId: "jp" });
  const lines = tailEgress(5, "jp");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} turn start/u);
  assert.match(lines[1], /health FAIL/u);
  assert.equal(tailEgress(5, "jp").length, 2, "reading does not consume");
});

test("each account keeps its own file", () => {
  logEgress("engine exited port=7898 code=0", { accountId: "other" });
  assert.match(egressLogPath("jp"), /egress[\\/]jp[\\/]/u);
  assert.match(egressLogPath("other"), /egress[\\/]other[\\/]/u);
  assert.equal(tailEgress(10, "jp").length, 2, "jp must not see other's lines");
});

test("a health probe is described in a form you can grep", () => {
  assert.equal(
    describeHealthProbe({ port: 7902, ok: false, ms: 4001, target: "www.gstatic.com:443" }),
    "health FAIL port=7902 target=www.gstatic.com:443 took=4001ms",
  );
});

test("logging never throws, even with a bad state dir", () => {
  const previous = process.env.PI_AGY_STATE_DIR;
  process.env.PI_AGY_STATE_DIR = "Z:/definitely/not/writable";
  assert.doesNotThrow(() => logEgress("should not throw"));
  process.env.PI_AGY_STATE_DIR = previous;
});

test("the file is capped so it cannot grow forever", async () => {
  const { statSync } = await import("node:fs");
  for (let i = 0; i < 400; i += 1) logEgress(`filler ${i} ${"x".repeat(200)}`, { accountId: "big" });
  const size = statSync(egressLogPath("big")).size;
  assert.ok(size < 2 * 1024 * 1024 + 5000, `log grew to ${size}`);
  assert.ok(readFileSync(egressLogPath("big"), "utf8").includes("filler"), "still readable");
});
