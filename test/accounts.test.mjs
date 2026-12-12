import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNodeNames, resolveActiveAccount, validateProfile } from "../src/accounts.ts";

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "agy-acct-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  process.env.PI_AGY_STATE_DIR = dir;
  process.env.PI_AGY_ACCOUNTS_FILE = join(dir, "accounts.json");
  process.env.PI_AGY_ACCOUNT_SOURCE_FILE = join(dir, "current_account.json");
  return dir;
}

test("auto source resolves the account by the manager's current email", () => {
  fixture({
    "accounts.json": {
      version: 1,
      accountSource: "auto",
      accounts: [
        { id: "a", label: "A", match: { email: "a@example.com" }, proxy: { mode: "external", port: 7890 } },
        { id: "b", label: "B", match: { email: "b@example.com" }, proxy: { mode: "managed", port: 7901 } },
      ],
    },
    "current_account.json": { email: "B@Example.com" },
  });
  const active = resolveActiveAccount();
  assert.equal(active.account?.id, "b");
  assert.equal(active.source, "cockpit");
});

test("unknown email resolves to no account", () => {
  fixture({
    "accounts.json": { version: 1, accountSource: "auto", accounts: [{ id: "a", label: "A", match: { email: "a@example.com" } }] },
    "current_account.json": { email: "zzz@example.com" },
  });
  assert.equal(resolveActiveAccount().account, undefined);
});

test("manual source uses the stored override", () => {
  fixture({
    "accounts.json": { version: 1, accountSource: "manual", accounts: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
    "current_account.json": { email: "a@example.com" },
    "pi-agy-acp-active-account.json": { id: "b" },
  });
  assert.equal(resolveActiveAccount().account?.id, "b");
  assert.equal(resolveActiveAccount().source, "manual");
});

test("managed profile needs a subscription URL or a config file", () => {
  const problems = validateProfile({ id: "x", label: "X", proxy: { mode: "managed", port: 7901 } });
  assert.ok(problems.some((p) => p.includes("订阅链接或配置文件")));
});

test("a missing config file is rejected", () => {
  const problems = validateProfile({
    id: "x",
    label: "X",
    proxy: { mode: "managed", port: 7901, configFile: "C:/nope/does-not-exist.yaml" },
  });
  assert.ok(problems.some((p) => p.includes("配置文件不存在")));
});

test("rejects an out-of-range port", () => {
  const problems = validateProfile({ id: "x", label: "X", proxy: { mode: "external", port: 99999 } });
  assert.ok(problems.some((p) => p.includes("端口")));
});

test("port helpers return usable numbers", async () => {
  const { detectAmbientPort, findFreePort, portInUse } = await import("../src/ports.ts");
  const free = findFreePort(49_500);
  assert.ok(Number.isInteger(free) && free >= 49_500);
  assert.equal(typeof portInUse(free), "boolean");
  const ambient = detectAmbientPort();
  assert.ok(ambient === undefined || (Number.isInteger(ambient) && ambient > 0 && ambient < 65_536));
});

test("a bare account name is completed to a Gmail address", async () => {
  const { normalizeEmail } = await import("../src/accounts.ts");
  assert.equal(normalizeEmail("someone"), "someone@gmail.com");
  assert.equal(normalizeEmail(" someone "), "someone@gmail.com");
  assert.equal(normalizeEmail("someone@other.com"), "someone@other.com");
  assert.equal(normalizeEmail(""), "");
});

test("an empty catalogue from a network failure is not 'not signed in'", async () => {
  const { decideSignIn } = await import("../src/sign-in.ts");
  assert.equal(decideSignIn({ models: 12, stderr: "", cached: 0 }), "signed-in");
  assert.equal(decideSignIn({ models: 0, stderr: "Post ...: EOF", cached: 20 }), "signed-in");
  assert.equal(decideSignIn({ models: 0, stderr: "You are not logged into Antigravity.", cached: 20 }), "signed-out");
  assert.equal(decideSignIn({ models: 0, stderr: "", cached: 0 }), "unknown");
});
