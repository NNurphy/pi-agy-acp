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
