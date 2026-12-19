import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";

const {
  MIHOMO_HEALTH_URL,
  checkMihomoNodeDelay,
  readMihomoGroup,
  switchMihomoGroupNode,
} = await import("../src/mihomo-controller.ts");

function startServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const entry = { method: req.method, url: req.url, headers: req.headers, body };
        requests.push(entry);
        handler(entry, res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        controller: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("reads a controller group directly while ignoring broken ambient proxies", async () => {
  const group = "🇯🇵 账号2-日本小号";
  const server = await startServer((entry, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: decodeURIComponent(entry.url.split("/").at(-1)), type: "Selector", now: "节点A", all: ["节点A", "节点B"] }));
  });
  const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  const prev = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = "http://127.0.0.1:1";
  try {
    const state = await readMihomoGroup(server.controller, group, { secret: "s3cr3t" });
    assert.equal(state.name, group);
    assert.equal(state.now, "节点A");
    assert.deepEqual(state.all, ["节点A", "节点B"]);
    assert.equal(server.requests[0].url, `/proxies/${encodeURIComponent(group)}`);
    assert.equal(server.requests[0].headers.authorization, "Bearer s3cr3t");
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await server.close();
  }
});

test("controller PUT switches the group node with the expected JSON body", async () => {
  const server = await startServer((_entry, res) => {
    res.statusCode = 204;
    res.end();
  });
  try {
    await switchMihomoGroupNode(server.controller, "🇯🇵 账号2-日本小号", "节点B");
    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req.method, "PUT");
    assert.equal(req.url, `/proxies/${encodeURIComponent("🇯🇵 账号2-日本小号")}`);
    assert.match(req.headers["content-type"], /application\/json/u);
    assert.deepEqual(JSON.parse(req.body), { name: "节点B" });
  } finally {
    await server.close();
  }
});

test("controller delay probe uses the mihomo endpoint and reports success or failure", async () => {
  const server = await startServer((entry, res) => {
    const name = decodeURIComponent(entry.url.split("/")[2]);
    res.setHeader("content-type", "application/json");
    if (name === "慢节点") {
      res.statusCode = 503;
      res.end(JSON.stringify({ message: "An error occurred in the delay test" }));
    } else {
      res.end(JSON.stringify({ delay: 123 }));
    }
  });
  try {
    const ok = await checkMihomoNodeDelay(server.controller, "节点A");
    assert.deepEqual(ok, { ok: true, delayMs: 123 });
    const delayUrl = server.requests[0].url;
    assert.ok(delayUrl.startsWith(`/proxies/${encodeURIComponent("节点A")}/delay?`));
    const params = new URL(delayUrl, "http://x").searchParams;
    assert.equal(params.get("timeout"), "5000");
    assert.equal(params.get("url"), MIHOMO_HEALTH_URL);

    const failed = await checkMihomoNodeDelay(server.controller, "慢节点");
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /503/u);
  } finally {
    await server.close();
  }
});
