import assert from "node:assert/strict";
import test from "node:test";
import { classifyAgyLog, describeAgyFailure } from "../src/upstream-errors.ts";

/** [log text, expected kind] — expected "none" means "must be ignored". */
const CASES = [
  // ---- real error emitters (must classify) ----
  ["E1123 22:45:19.320716  352 errorreport.go:282] agent executor error: generating and executing: transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server", "capacity"],
  ["I1123 22:42:21.917921  352 run.go:308] Run: attempt 1 failed (transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server", "capacity"],
  ["E errorreport.go:282] OAuth error: status=400 Bad Request, error_code=invalid_grant, error_description=Token has been expired or revoked.", "auth"],
  ["E errorreport.go:282] agent executor error: permission_denied: project denied", "permission"],
  ["E errorreport.go:282] agent executor error: RESOURCE_EXHAUSTED: rate limit", "rate_limit"],
  ["E errorreport.go:282] agent executor error: prompt is too long: input token count exceeds the maximum", "context"],
  ["E errorreport.go:282] agent executor error: finishReason: SAFETY", "blocked"],
  ["E errorreport.go:282] agent executor error: malformed_tool_call", "malformed_output"],
  ["E errorreport.go:282] agent executor error: model_not_found: unknown model gemini-9", "model_not_found"],

  // ---- agy retries transient failures itself: must NOT preempt ----
  ["I1201 16:14:57.163063  407 run.go:308] Run: attempt 1 failed (stream reading error: unexpected EOF), retrying", "none"],

  // ---- healthy runtime chatter: must never classify ----
  ["I1201 17:03:52.869314  160 keyring.go:64] keyringAuth: loaded token, expiry=2026-12-01 17:44:54", "none"],
  ["I1201 17:03:52.869314   48 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)", "none"],
  ["I1201 11:10:59.510230   53 boot.go:109] Failed to load CLI settings, using defaults", "none"],
  ["I1201 11:10:56.545098  199 reconcile_summaries.go:94] [Summaries] reconcile checked 113 conversations", "none"],
  ["I1201 11:26:23.619735  7102 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason=\"agent is writing a plan\"", "none"],
  ["I1201 11:11:12.691360  745 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason=\"unquoted_shell_operators\"", "none"],
  ["I1201 11:26:27.255822  7131 runner.go:507] Monitor sir_flash_lite SKIPPED", "none"],
  ["I1201 11:26:23.619735  7114 llm_monitor.go:349] LLM Monitor severe_internal_risks_agy: Starting evaluation", "none"],
  ['E1123 client.go:97] Post "https://play.googleapis.com/log": EOF', "none"],
  ["Post https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist: EOF", "none"],
  ["ordinary informational line", "none"],
];

test("classifies every documented failure kind", () => {
  for (const [text, expected] of CASES) {
    const actual = classifyAgyLog(text)?.kind ?? "none";
    assert.equal(actual, expected, `for input: ${text.slice(0, 80)}`);
  }
});

test("ignores a chunk made only of noise", () => {
  const noise = CASES.filter(([, kind]) => kind === "none")
    .map(([text]) => text)
    .join("\n");
  assert.equal(classifyAgyLog(noise), undefined);
});

test("extracts the model name when present", () => {
  const failure = classifyAgyLog(
    "I1123 22:42:29.494973  352 run.go:308] Run: attempt 3 failed (transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high on the server",
  );
  assert.equal(failure?.kind, "capacity");
  assert.equal(failure?.model, "gemini-4-neon-high");
  assert.equal(failure?.retryable, true);
});

test("marks non-retryable kinds", () => {
  assert.equal(
    classifyAgyLog("E errorreport.go:282] agent executor error: Authentication required")?.retryable,
    false,
  );
  assert.equal(
    classifyAgyLog("E errorreport.go:282] agent executor error: permission_denied: project denied")?.retryable,
    false,
  );
});

test("keeps agy's original line verbatim in the message", () => {
  const raw =
    "E1202 21:11:16.967946    1942 errorreport.go:282] agent executor error: transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high";
  const failure = classifyAgyLog(raw);
  assert.ok(failure);
  const message = describeAgyFailure(failure);
  assert.ok(message.includes(failure.raw), "message must quote agy's own line");
  assert.ok(message.startsWith("agy 原文："), "agy text comes first, interpretation second");
});

test("every kind produces a non-empty message that does not leak internals", () => {
  const kinds = [
    "capacity",
    "rate_limit",
    "quota",
    "payment",
    "auth",
    "permission",
    "model_not_found",
    "context",
    "deadline",
    "blocked",
    "malformed_output",
    "internal",
    "aborted",
    "invalid_request",
    "network",
    "local",
    "unknown",
  ];
  for (const kind of kinds) {
    const message = describeAgyFailure({ kind, retryable: true, raw: "raw line", model: "gemini-4-neon-high" });
    assert.ok(message.length > 10, `message for ${kind} is too short`);
    assert.ok(!message.includes("undefined"), `message for ${kind} leaks undefined`);
  }
});

test("agy's canned failure reply is recognised", async () => {
  const { isBailoutReply, couldBeBailoutStart } = await import("../src/upstream-errors.ts");
  const canned = "⚠ There was a network issue connecting to the server, please try again.";
  assert.equal(isBailoutReply(canned), true);
  assert.equal(isBailoutReply("\nThere was a network issue connecting to the server, please try again.\n"), true);
  assert.equal(isBailoutReply("There was a network issue connecting to the server"), false, "partial is not a reply");
  assert.equal(isBailoutReply("There are three cases to consider."), false);

  // The first chunk must be held back so a failure never reaches the transcript.
  assert.equal(couldBeBailoutStart("⚠ There was a net"), true);
  assert.equal(couldBeBailoutStart("There"), true);
  assert.equal(couldBeBailoutStart("Here is the plan"), false);
});

test("an account disabled for a ToS violation is not a network problem", async () => {
  const { classifyAgyLog, describeAgyFailure } = await import("../src/upstream-errors.ts");
  const line =
    "E1212 15:10:53 errorreport.go:282] agent executor error: generating and executing: transport error " +
    "(PermissionDenied, HTTP 403): This service has been disabled in this account for violation of " +
    "Terms of Service. Please submit an appeal to continue using this product.";
  const failure = classifyAgyLog(line);
  assert.equal(failure.kind, "permission");
  assert.equal(failure.retryable, false, "a suspension must never be retried automatically");
  const message = describeAgyFailure(failure);
  assert.match(message, /antigravity\.google\.com\/appeal/u);
  assert.ok(!/连接中断/u.test(message), "must not be reported as a connection problem");
});
