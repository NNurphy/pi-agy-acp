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

test("managed profile needs an engine command", () => {
  const problems = validateProfile({ id: "x", label: "X", proxy: { mode: "managed", port: 7901 } });
  assert.ok(problems.some((p) => p.includes("engine.command")));
});

test("node filters are validated against the engine config", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-cfg-"));
  const cfg = join(dir, "egress.yaml");
  writeFileSync(cfg, "proxies:\n  - name: 新加坡01\n    type: ss\n  - name: 日本01\n    type: ss\n");
  assert.deepEqual(readNodeNames(cfg), ["新加坡01", "日本01"]);

  const ok = validateProfile({
    id: "x",
    label: "X",
    proxy: { mode: "managed", port: 7901, engine: { command: ["mihomo"], baseConfig: cfg }, selector: { type: "url-test", filter: "新加坡" } },
  });
  assert.deepEqual(ok, []);

  const bad = validateProfile({
    id: "x",
    label: "X",
    proxy: { mode: "managed", port: 7901, engine: { command: ["mihomo"], baseConfig: cfg }, selector: { type: "url-test", filter: "美国" } },
  });
  assert.ok(bad.some((p) => p.includes("没有匹配到任何节点")));
});

test("rejects an out-of-range port", () => {
  const problems = validateProfile({ id: "x", label: "X", proxy: { mode: "external", port: 99999 } });
  assert.ok(problems.some((p) => p.includes("端口")));
});
