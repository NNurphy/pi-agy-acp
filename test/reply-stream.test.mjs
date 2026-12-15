import assert from "node:assert/strict";
import test from "node:test";

const { createReplyStream } = await import("../src/reply-stream.ts");

const NETWORK = "⚠ There was a network issue connecting to the server, please try again.";
const SUSPENDED =
  "⚠ This service has been disabled in this account for violation of Terms of Service. " +
  "Please submit an appeal to continue using this product.\n\nSubmit Appeal: https://antigravity.google.com/appeal";

function collect(chunks) {
  const shown = [];
  const stream = createReplyStream({ appendText: (delta) => shown.push(delta) });
  for (const chunk of chunks) stream.agentText(chunk);
  const tail = stream.finish();
  return { text: shown.join(""), ...tail };
}

test("normal streaming text reaches the caller unchanged", () => {
  const { text, sawBailout } = collect(["Hello", " world", "\nDone."]);
  assert.equal(text, "Hello world\nDone.");
  assert.equal(sawBailout, false);
});

test("a failure sentence appended to a long reply never reaches the caller", () => {
  const body = "答案：跑基准，再看消融。\n" + "细节行\n".repeat(60);
  const { text, sawBailout } = collect([body, `\n${NETWORK}`]);
  assert.equal(sawBailout, true);
  assert.ok(!text.includes("network issue"), "the sentence must not be shown");
  assert.equal(text.trim(), body.trim(), "the reply itself must survive");
});

test("a suspension notice is withheld entirely and reported by name", () => {
  const { text, sawBailout, sentence } = collect([SUSPENDED]);
  assert.equal(text.trim(), "", "the notice must not be shown as content");
  assert.equal(sawBailout, true);
  assert.match(sentence ?? "", /service has been disabled/u);
});

test("beforeText runs once per emitted delta so a tool line stays separated", () => {
  let breaks = 0;
  const stream = createReplyStream({
    beforeText: () => {
      breaks += 1;
    },
    appendText: () => {},
  });
  stream.agentText("first chunk that is definitely long enough to be flushed on its own");
  stream.agentText(" more text that is also long enough to push the earlier text out");
  stream.finish();
  assert.ok(breaks >= 1, "text must be preceded by the separator hook");
});

test("idle flush emits held-back tail after pause and preserves bailout status for finish", async () => {
  const shown = [];
  let idleFlushes = 0;
  const stream = createReplyStream({
    appendText: (delta) => shown.push(delta),
    flushAfterMs: 30,
    onIdleFlush: () => {
      idleFlushes += 1;
    },
  });
  const body = "正文第一段\n" + "细节行\n".repeat(45) + "最后一句应该完整吐出。";
  stream.agentText(body);
  assert.ok(shown.join("").length < body.length, "tail is buffered during active streaming");
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(shown.join(""), body, "idle flush must release the trailing 160 chars");
  assert.equal(idleFlushes, 1);

  stream.agentText(`\n${NETWORK}`);
  const tail = stream.finish();
  assert.equal(tail.sawBailout, true);
  assert.equal(shown.join(""), body, "late bailout sentence must not leak after flush");
});