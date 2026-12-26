import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@earendil-works/pi-ai") return { shortCircuit: true, url: "mock:pi-ai" };
  if (specifier === "./session.ts" && context.parentURL?.includes("/src/index.ts")) return { shortCircuit: true, url: "mock:session" };
  if (specifier === "./stream.ts" && context.parentURL?.includes("/src/index.ts")) return { shortCircuit: true, url: "mock:stream" };
  if (specifier === "./acp-client.ts" && context.parentURL?.includes("/src/models.ts")) return { shortCircuit: true, url: "mock:acp-client" };
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === "mock:pi-ai") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`
        export function createProvider(input) {
          const models = input.models ?? [];
          return { ...input, getModels: () => models, getAllModels: () => models };
        }
        export function registerSessionResourceCleanup() {}
      \`,
    };
  }
  if (url === "mock:session") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`export function forget() {} export function liveSessions() { return []; } export function setPermissionUi() {} export function setSessionCwd() {}\`,
    };
  }
  if (url === "mock:stream") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`export function describeTool() { return ""; } export function setStatusUi() {} export function streamAgyAcp() { throw new Error("not used"); }\`,
    };
  }
  if (url === "mock:acp-client") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`export function agyEnvironment(env) { return { ...process.env, ...env }; } export function killProcessTree(child) { try { child.kill(); } catch {} }\`,
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

test("/agy-node hot-switches an external account's Mihomo group without touching any engine", async () => {
  const group = "🇯🇵 账号2-日本小号";
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      const decodePart = (value) => decodeURIComponent(value);
      if (req.method === "GET" && req.url.startsWith("/proxies/") && req.url.endsWith("/delay") === false && !req.url.includes("/delay?")) {
        res.end(JSON.stringify({ name: group, type: "Selector", now: "节点A", all: ["节点A", "节点B"] }));
        return;
      }
      if (req.method === "GET" && req.url.includes("/delay?")) {
        const node = decodePart(req.url.split("/")[2]);
        res.end(JSON.stringify({ delay: node === "节点A" ? 150 : 80 }));
        return;
      }
      if (req.method === "PUT") {
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "not found" }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;

  const stateDir = mkdtempSync(join(tmpdir(), "agy-node-controller-"));
  const accountsFile = join(stateDir, "pi-agy-acp-accounts.json");
  const cockpitFile = join(stateDir, "current_account.json");
  writeFileSync(
    accountsFile,
    JSON.stringify({
      version: 1,
      accountSource: "auto",
      accounts: [
        {
          id: "jp",
          label: "Japan",
          match: { email: "jp@example.com" },
          proxy: {
            mode: "external",
            port: 7929,
            controller: `http://127.0.0.1:${port}`,
            secret: "s3cr3t",
            group,
          },
        },
        { id: "plain", label: "Plain", match: { email: "plain@example.com" }, proxy: { mode: "external", port: 7930 } },
      ],
    }),
    "utf8",
  );
  writeFileSync(cockpitFile, JSON.stringify({ email: "jp@example.com" }), "utf8");

  const prev = {
    PI_AGY_STATE_DIR: process.env.PI_AGY_STATE_DIR,
    PI_AGY_ACCOUNTS_FILE: process.env.PI_AGY_ACCOUNTS_FILE,
    PI_AGY_ACCOUNT_SOURCE_FILE: process.env.PI_AGY_ACCOUNT_SOURCE_FILE,
    PI_AGY_COMMAND: process.env.PI_AGY_COMMAND,
  };
  process.env.PI_AGY_STATE_DIR = stateDir;
  process.env.PI_AGY_ACCOUNTS_FILE = accountsFile;
  process.env.PI_AGY_ACCOUNT_SOURCE_FILE = cockpitFile;

  try {
    const { default: agyAcpExtension } = await import(`../src/index.ts?node-controller=${Date.now()}`);
    const commands = new Map();
    const pi = {
      registerProvider: () => {},
      registerCommand: (name, definition) => commands.set(name, definition),
      on: () => {},
    };
    agyAcpExtension(pi);
    const handler = commands.get("agy-node").handler;
    const notifications = [];
    const ctx = {
      signal: new AbortController().signal,
      ui: {
        notify: (message, level) => notifications.push({ message, level }),
        select: async () => undefined,
      },
    };
    const accountsBefore = readFileSync(accountsFile, "utf8");

    // 1. Exact query switches via PUT and probes the account port; no process or profile mutation.
    await handler("jp 节点B", ctx);
    assert.ok(requests.some((r) => r.method === "GET" && r.url === `/proxies/${encodeURIComponent(group)}`));
    const put = requests.find((r) => r.method === "PUT");
    assert.ok(put);
    assert.equal(put.url, `/proxies/${encodeURIComponent(group)}`);
    assert.deepEqual(JSON.parse(put.body), { name: "节点B" });
    assert.equal(put.auth, "Bearer s3cr3t");
    assert.match(notifications.at(-1).message, /已把 jp.*热切到：节点B/u);
    assert.match(notifications.at(-1).message, /端口探测/u);
    assert.equal(readFileSync(accountsFile, "utf8"), accountsBefore);

    // 2. --delay probes the group's node through the controller before switching.
    requests.length = 0;
    notifications.length = 0;
    await handler("jp --delay 节点A", ctx);
    const delayReq = requests.find((r) => r.method === "GET" && r.url.includes("/delay?"));
    assert.ok(delayReq);
    const delayUrl = new URL(delayReq.url, "http://x");
    assert.equal(delayUrl.searchParams.get("timeout"), "5000");
    assert.equal(delayUrl.searchParams.get("url"), "https://www.gstatic.com/generate_204");
    assert.match(notifications.at(-1).message, /延迟：150ms/u);

    // 3. Nodes outside the group's `all` can never be selected.
    requests.length = 0;
    notifications.length = 0;
    await handler("jp 跨区节点", ctx);
    assert.match(notifications.at(-1).message, /没有匹配「跨区节点」的节点/u);
    assert.equal(requests.filter((r) => r.method === "PUT").length, 0);

    // 4. Plain external without controller/group keeps the old boundary message.
    requests.length = 0;
    notifications.length = 0;
    await handler("plain", ctx);
    assert.match(notifications.at(-1).message, /纯外部代理无插件可选节点/u);
    assert.equal(requests.length, 0);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((done) => server.close(done));
  }
});
