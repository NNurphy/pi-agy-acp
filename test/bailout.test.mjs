import assert from "node:assert/strict";
import test from "node:test";

const { createTailFilter } = await import("../src/bailout.ts");

const CANNED = "⚠ There was a network issue connecting to the server, please try again.";

function run(chunks, window) {
  const filter = createTailFilter(window);
  const shown = chunks.map((chunk) => filter.push(chunk)).join("");
  const tail = filter.finish();
  return { shown: shown + tail.emit, sawBailout: tail.sawBailout };
}

test("a reply that is only the failure sentence is dropped entirely", () => {
  const { shown, sawBailout } = run([CANNED]);
  assert.equal(shown, "");
  assert.equal(sawBailout, true);
});

test("the sentence is removed when agy appends it to a long reply", () => {
  const body = "Here is the plan.\n" + "detail line\n".repeat(200);
  const { shown, sawBailout } = run([body, `\n${CANNED}`]);
  assert.equal(sawBailout, true);
  assert.equal(shown.trim(), body.trim(), "the reply itself must survive intact");
  assert.ok(!shown.includes("network issue"));
});

test("streaming the same reply in small chunks gives the same result", () => {
  const body = "Result: done.\n";
  const text = `${body}\n${CANNED}\n`;
  const chunks = [];
  for (let i = 0; i < text.length; i += 7) chunks.push(text.slice(i, i + 7));
  const { shown, sawBailout } = run(chunks);
  assert.equal(sawBailout, true);
  assert.equal(shown.trim(), body.trim());
});

test("a normal reply passes through unchanged and in order", () => {
  const text = "Line one.\nLine two.\n" + "x".repeat(400) + "\nend.";
  const { shown, sawBailout } = run([text]);
  assert.equal(sawBailout, false);
  assert.equal(shown, text);
});

test("a reply that mentions the sentence mid-text is left alone", () => {
  const text = `Quoting agy: ${CANNED}\nThen more analysis follows.`;
  const { shown, sawBailout } = run([text]);
  assert.equal(sawBailout, false);
  assert.equal(shown, text);
});
test("where a reply stopped decides what happens next", async () => {
  const { classifyReplyEnd } = await import("../src/bailout.ts");
  assert.equal(classifyReplyEnd(""), "empty");
  // stopped right after its own tool activity → the work was not finished
  assert.equal(classifyReplyEnd("step one\n> agy read_file: x\n>   ✓ done"), "unfinished");
  // finished with prose, often a question back to the user
  assert.equal(classifyReplyEnd("你想先跑基准还是双轨并行？"), "finished");
  assert.equal(classifyReplyEnd("Done. Next step is the backfill."), "finished");
  // neither: keep the content and say so
  assert.equal(classifyReplyEnd("## 下一步"), "unclear");
});

test("a suspension notice is not shown as an answer and is not retried", async () => {
  const { createTailFilter } = await import("../src/bailout.ts");
  const { classifyBailoutText, SUSPENDED_SENTENCE } = await import("../src/upstream-errors.ts");
  const text =
    "⚠ This service has been disabled in this account for violation of Terms of Service. " +
    "Please submit an appeal to continue using this product.\n\nSubmit Appeal: https://antigravity.google.com/appeal";

  const filter = createTailFilter();
  let shown = "";
  for (let i = 0; i < text.length; i += 30) shown += filter.push(text.slice(i, i + 30));
  const tail = filter.finish();
  shown += tail.emit;

  assert.equal(shown.trim(), "", "the notice must not reach the transcript as content");
  assert.equal(tail.sawBailout, true);
  assert.equal(tail.sentence, SUSPENDED_SENTENCE);
  const failure = classifyBailoutText(tail.sentence);
  assert.equal(failure.kind, "permission");
  assert.equal(failure.retryable, false);
});

test("flush releases held-back non-bailout tail mid-turn while still catching a later bailout", () => {
  const filter = createTailFilter();
  const body = "第一段分析已完成，等待 14:15 快照。\n" + "细节行\n".repeat(40);
  const first = filter.push(body);
  assert.ok(first.length > 0);
  const flushed = filter.flush();
  assert.equal(flushed.sawBailout, false);
  assert.equal(first + flushed.emit, body);

  // A standalone failure sentence arriving after the pause must still be withheld.
  const later = filter.push(`\n${CANNED}`);
  assert.equal(later, "");
  const end = filter.finish();
  assert.equal(end.sawBailout, true);
  assert.equal(end.emit, "");
});

test("flush holds back a partial bailout prefix when nothing has been emitted yet", () => {
  const filter = createTailFilter();
  assert.equal(filter.push("There was a network"), "");
  const mid = filter.flush();
  assert.equal(mid.emit, "");
  assert.equal(mid.sawBailout, false);
  assert.equal(filter.push(" issue connecting to the server, please try again."), "");
  const end = filter.finish();
  assert.equal(end.emit, "");
  assert.equal(end.sawBailout, true);
});
