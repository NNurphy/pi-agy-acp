import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchNodeQuery, switchNode } from "../src/node-pin.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agy-node-"));
  const configFile = join(dir, "base.yaml");
  writeFileSync(
    configFile,
    [
      "mixed-port: 7929",
      "proxies:",
      "  - name: 🇯🇵日本高速03|BGP|CUCM",
      "    type: vless",
      "  - name: 🇯🇵日本高速02|BGP|CUCM",
      "    type: vless",
      "",
    ].join("\n"),
  );
  process.env.PI_AGY_STATE_DIR = dir;
  process.env.PI_AGY_ACCOUNTS_FILE = join(dir, "accounts.json");
  process.env.PI_AGY_ACCOUNT_SOURCE_FILE = join(dir, "current_account.json");
  writeFileSync(
    join(dir, "accounts.json"),
    JSON.stringify({
      version: 1,
      accountSource: "auto",
      accounts: [
        {
          id: "jp",
          label: "Japan",
          match: { email: "jp@example.com" },
          proxy: {
            mode: "managed",
            port: 7929,
            configFile,
            selector: { type: "select", node: "🇯🇵日本高速03|BGP|CUCM" },
          },
        },
        {
          id: "ext",
          label: "External",
          proxy: { mode: "external", port: 7930 },
        },
      ],
    }),
  );
  return { dir, configFile };
}

test("node query: exact name wins over substring, substring is case-insensitive", () => {
  const nodes = ["🇯🇵日本高速01|BGP|CUCM", "🇯🇵日本高速02|BGP|CUCM", "🇸🇬新加坡高速01|BGP|CTCUCM"];
  assert.equal(matchNodeQuery(nodes, "🇯🇵日本高速02|BGP|CUCM").exact, "🇯🇵日本高速02|BGP|CUCM");
  assert.deepEqual(matchNodeQuery(nodes, "日本高速").matches, ["🇯🇵日本高速01|BGP|CUCM", "🇯🇵日本高速02|BGP|CUCM"]);
  assert.deepEqual(matchNodeQuery(nodes, "ctcucm").matches, ["🇸🇬新加坡高速01|BGP|CTCUCM"]);
  assert.deepEqual(matchNodeQuery(nodes, "不存在").matches, []);
});

test("switching pins the node in the profile file", () => {
  const { dir } = fixture();
  const result = switchNode("jp", "🇯🇵日本高速02|BGP|CUCM");
  assert.deepEqual(result.errors, []);
  assert.equal(result.account?.proxy?.selector?.node, "🇯🇵日本高速02|BGP|CUCM");
  const saved = JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8"));
  assert.equal(saved.accounts[0].proxy.selector.node, "🇯🇵日本高速02|BGP|CUCM");
  assert.equal(saved.accounts[1].proxy.mode, "external");
});

test("unknown node or external account is refused without saving", () => {
  const { dir } = fixture();
  const before = readFileSync(join(dir, "accounts.json"), "utf8");
  assert.ok(switchNode("jp", "不存在的节点").errors.length > 0);
  assert.ok(switchNode("ext", "🇯🇵日本高速02|BGP|CUCM").errors.some((e) => e.includes("外部代理")));
  assert.equal(readFileSync(join(dir, "accounts.json"), "utf8"), before);
});
