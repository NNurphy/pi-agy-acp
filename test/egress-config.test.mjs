import assert from "node:assert/strict";
import test from "node:test";

const { escapeRegex } = await import("../src/egress-config.ts");

test("pinning a node escapes regex metacharacters", () => {
  const node = "🇯🇵日本高速02|BGP|CUCM";
  const pattern = new RegExp(`^${escapeRegex(node)}$`);
  assert.equal(pattern.test(node), true);
  // Without escaping, `|` turns the pin into an alternation and matches everything with BGP.
  assert.equal(pattern.test("🇭🇰香港高速01|BGP|CMCU"), false);
});

test("names with other punctuation still pin exactly", () => {
  for (const node of ["US (Premium) 01", "专线+ 02", "a.b.c", "x[y]"]) {
    const pattern = new RegExp(`^${escapeRegex(node)}$`);
    assert.equal(pattern.test(node), true, node);
    assert.equal(pattern.test(`${node}2`), false, node);
  }
});
