import assert from "node:assert/strict";
import test from "node:test";

const { resolveEngineBinary, isClientBundledBinary } = await import("../src/egress.ts");

test("a desktop client's own core is recognised", () => {
  assert.equal(isClientBundledBinary("C:/Users/x/AppData/Local/Programs/Clash Verge/verge-mihomo.exe"), true);
  assert.equal(isClientBundledBinary("/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo"), true);
  assert.equal(isClientBundledBinary("C:/Users/x/.pi/agent/state/egress/bin/mihomo.exe"), false);
});

test("the resolved engine is never a client's bundled core", () => {
  const previous = process.env.PI_AGY_EGRESS_BIN;
  delete process.env.PI_AGY_EGRESS_BIN;
  try {
    const resolved = resolveEngineBinary();
    if (resolved) assert.equal(isClientBundledBinary(resolved), false, `resolved to ${resolved}`);
  } finally {
    if (previous !== undefined) process.env.PI_AGY_EGRESS_BIN = previous;
  }
});
