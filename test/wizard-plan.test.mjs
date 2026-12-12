import assert from "node:assert/strict";
import test from "node:test";
const { defaultEmail, planPorts, groupNodeKeywords, nodesMatching, shortlist } = await import(
  "../src/wizard-plan.ts"
);

test("email defaults to the id the user typed", () => {
  assert.equal(defaultEmail("work"), "work@gmail.com");
  assert.equal(defaultEmail(" SG-Account "), "sg-account@gmail.com");
});

test("port is decided once, never asked twice", () => {
  // reuse an existing exit: nothing to type
  assert.deepEqual(planPorts("reuse", 7890, 7900), { ambient: 7890, free: 7900, port: 7890, needsInput: false });
  // reuse when nothing was detected: one input
  assert.equal(planPorts("reuse", undefined, 7900).needsInput, true);
  // plugin-started exit: free port, nothing to type
  assert.equal(planPorts("managed", 7890, 7901).port, 7901);
  // custom: the typed number is used as-is
  assert.equal(planPorts("custom", 7890, 7901, 9001).port, 9001);
  assert.equal(planPorts("custom", 7890, 7901).needsInput, true);
});

test("node names collapse into a short地区 list", () => {
  const nodes = [
    "🇸🇬新加坡高速01|BGP|CTCUCM",
    "🇸🇬新加坡高速02|BGP|CTCUCM",
    "🇸🇬新加坡高速03|BGP|CTCUCM",
    "🇭🇰香港高速01|BGP|CMCU",
    "🇭🇰香港高速02|BGP|CMCU",
    "🇯🇵日本 01",
    "US-Premium-01",
  ];
  const keywords = groupNodeKeywords(nodes);
  assert.equal(keywords[0].value, "新加坡");
  assert.equal(keywords[0].count, 3);
  const map = Object.fromEntries(keywords.map((k) => [k.value, k.count]));
  assert.equal(map["香港"], 2);
  assert.equal(map["日本"], 1);
  assert.equal(map["美国"], 1); // US 缩写也能认
  assert.ok(keywords.length <= 12);
});

test("keyword narrowing then shortlist keeps the picker small", () => {
  const nodes = Array.from({ length: 40 }, (_, i) => `🇸🇬新加坡高速${String(i).padStart(2, "0")}`);
  const sg = nodesMatching(nodes, "新加坡");
  assert.equal(sg.length, 40);
  assert.equal(shortlist(sg).length, 24);
  assert.equal(shortlist(sg, 60).length, 40);
});
