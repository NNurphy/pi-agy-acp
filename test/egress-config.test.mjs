import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { escapeRegex, fetchSubscription, listNodes } = await import("../src/egress-config.ts");

test("the picker uses the local node list immediately, without a network refresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-nodes-"));
  const file = join(dir, "egress", "jp", "subscription.yaml");
  mkdirSync(join(dir, "egress", "jp"), { recursive: true });
  writeFileSync(
    file,
    [
      "proxies:",
      "  - { name: 🇯🇵日本高速02|BGP|CUCM, type: vless }",
      "  - { name: 🇸🇬新加坡高速01|BGP|CTCUCM, type: vless }",
      "",
    ].join("\n"),
  );
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(file, old, old);

  const prev = {};
  for (const key of ["PI_AGY_STATE_DIR", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    prev[key] = process.env[key];
  }
  process.env.PI_AGY_STATE_DIR = dir;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) delete process.env[key];
  try {
    const started = Date.now();
    const nodes = listNodes({ mode: "managed", port: 7929, subscriptionUrl: "http://127.0.0.1:1/sub" }, "jp");
    assert.deepEqual(nodes, ["🇯🇵日本高速02|BGP|CUCM", "🇸🇬新加坡高速01|BGP|CTCUCM"]);
    // A stale cache with a dead subscription URL must not spend time in curl.
    assert.ok(Date.now() - started < 1000, "picker waited on the network");
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("fetching a subscription ignores system proxies", async () => {
  const yaml = "proxies:\n  - { name: 🇯🇵日本高速02|BGP|CUCM, type: vless }\n";
  const server = spawn(
    process.execPath,
    [
      "-e",
      `const http = require("http"); const s = http.createServer((req, res) => { res.setHeader("content-type", "text/yaml"); res.end(${JSON.stringify(yaml)}); }); s.listen(0, "127.0.0.1", () => console.log(s.address().port));`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const port = await new Promise((resolve, reject) => {
      let out = "";
      server.stdout.on("data", (chunk) => {
        out += chunk;
        const match = /\d+/u.exec(out);
        if (match) resolve(Number(match[0]));
      });
      server.once("error", reject);
      server.once("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
    const dir = mkdtempSync(join(tmpdir(), "agy-sub-"));
    const file = join(dir, "subscription.yaml");
    const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];
    const prev = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    // An unreachable ambient proxy must not be used for the download.
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    process.env.HTTPS_PROXY = "http://127.0.0.1:1";
    try {
      fetchSubscription(`http://127.0.0.1:${port}/sub`, file);
      assert.match(readFileSync(file, "utf8"), /日本高速02/u);
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    server.kill();
  }
});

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
