import assert from "node:assert/strict";
import test from "node:test";

const { resolveAgyBinary, describeAgyBinary, knownAgyPaths } = await import("../src/agy-binary.ts");

const never = () => false;

test("what Pi passes for the provider wins", () => {
  const binary = resolveAgyBinary({ PI_AGY_COMMAND: "C:/from/provider/agy.exe" }, { PI_AGY_COMMAND: "C:/from/shell/agy.exe" }, { exists: never, known: [] });
  assert.equal(binary.path, "C:/from/provider/agy.exe");
  assert.equal(binary.source, "provider-env");
});

test("an exported PI_AGY_COMMAND is honoured when Pi forwards nothing", () => {
  // This is the case that used to be ignored on the session path.
  const binary = resolveAgyBinary({}, { PI_AGY_COMMAND: "C:/from/shell/agy.exe" }, { exists: never, known: [] });
  assert.equal(binary.path, "C:/from/shell/agy.exe");
  assert.equal(binary.source, "process-env");
});

test("with no setting, the usual install location is used", () => {
  const known = ["C:/Program/agy.exe"];
  const binary = resolveAgyBinary({}, {}, { exists: (p) => p === "C:/Program/agy.exe", known });
  assert.equal(binary.path, "C:/Program/agy.exe");
  assert.equal(binary.source, "known-path");
  assert.equal(binary.explicit, false);
});

test("with nothing at all it falls back to PATH and says so", () => {
  const binary = resolveAgyBinary({}, {}, { exists: never, known: [] });
  assert.equal(binary.path, "agy");
  assert.equal(binary.source, "path");
  assert.match(describeAgyBinary(binary), /PATH/u);
});

test("explicit settings are described as such, so a failure can be explained", () => {
  assert.match(describeAgyBinary({ path: "C:/x/agy.exe", source: "process-env", explicit: true }), /PI_AGY_COMMAND/u);
});

test("known install paths are platform specific", () => {
  assert.ok(knownAgyPaths("win32", "C:/Users/me").every((p) => p.includes("agy")));
  assert.ok(knownAgyPaths("linux", "/home/me").includes("/usr/local/bin/agy"));
});
