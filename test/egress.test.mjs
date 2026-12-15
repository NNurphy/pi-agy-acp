import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { resolveEngineBinary, isClientBundledBinary } = await import("../src/egress.ts");
const { selfSigned } = await import("./helpers/selfsigned.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

test("stopping one Pi column leaves shared egress alive until the last live column exits", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agy-egress-lease-"));
  const port = await freePort();
  const pair = selfSigned();
  const proxyScript = join(stateDir, "stub-proxy.mjs");
  const workerScript = join(stateDir, "worker.mjs");
  const egressModuleUrl = new URL("../src/egress.ts", import.meta.url).href;

  writeFileSync(
    proxyScript,
    `
import { createServer } from "node:http";
import { createServer as createTls } from "node:https";
import net from "node:net";
const port = Number(process.argv[2]);
const tls = createTls({ key: ${JSON.stringify(pair.key.toString("utf8"))}, cert: ${JSON.stringify(pair.cert.toString("utf8"))} }, (_req, res) => {
  res.writeHead(204);
  res.end();
});
await new Promise((r) => tls.listen(0, "127.0.0.1", r));
const tlsPort = tls.address().port;
const proxy = createServer((_req, res) => { res.writeHead(405); res.end(); });
proxy.on("connect", (_req, sock) => {
  sock.write("HTTP/1.1 200 Connection established\\r\\n\\r\\n");
  const up = net.connect(tlsPort, "127.0.0.1");
  sock.pipe(up).pipe(sock);
  sock.on("error", () => up.destroy());
  up.on("error", () => sock.destroy());
});
proxy.listen(port, "127.0.0.1");
`,
  );

  writeFileSync(
    workerScript,
    `
import readline from "node:readline";
const { ensureEgress, stopAllEgress } = await import(${JSON.stringify(egressModuleUrl)});
const account = {
  id: "shared",
  label: "Shared",
  proxy: { mode: "managed", port: ${port}, engine: { command: [process.execPath, ${JSON.stringify(proxyScript)}, String(${port})] } },
};
const res = await ensureEgress(account);
console.log(JSON.stringify({ event: "ready", res }));
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === "quit") {
    const stopped = stopAllEgress();
    console.log(JSON.stringify({ event: "stopped", stopped }));
    process.exit(0);
  }
}
`,
  );

  const env = { ...process.env, PI_AGY_STATE_DIR: stateDir, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  const spawnWorker = () =>
    spawn(process.execPath, [workerScript], { env, stdio: ["pipe", "pipe", "pipe"] });
  const waitReady = (proc) =>
    new Promise((resolve, reject) => {
      let buf = "";
      proc.stdout.on("data", (d) => {
        buf += d.toString();
        const line = buf.split("\n").find((l) => l.includes('"ready"'));
        if (line) resolve(JSON.parse(line));
      });
      proc.stderr.on("data", (d) => (buf += d.toString()));
      proc.once("exit", (code) => reject(new Error(`worker exited early (${code}): ${buf}`)));
    });
  const quitWorker = (proc) =>
    new Promise((resolve) => {
      let out = "";
      proc.stdout.on("data", (d) => (out += d.toString()));
      proc.once("exit", () => resolve(out));
      proc.stdin.write("quit\n");
    });

  let w1;
  let w2;
  let proxyPid;
  try {
    w1 = spawnWorker();
    const r1 = await waitReady(w1);
    assert.equal(r1.res.started, true);
    proxyPid = JSON.parse(readFileSync(join(stateDir, "egress", "shared", "instance.json"), "utf8")).pid;
    assert.ok(pidAlive(proxyPid), "proxy must be alive after worker 1 starts");

    w2 = spawnWorker();
    const r2 = await waitReady(w2);
    assert.equal(r2.res.started, false, "worker 2 must reuse worker 1's proxy");

    // Plant a dead-PID stale lease to verify dead leases never pin the proxy forever.
    mkdirSync(join(stateDir, "egress", "shared", "leases"), { recursive: true });
    writeFileSync(join(stateDir, "egress", "shared", "leases", "99999999.json"), '{"pid":99999999}\n');

    // Closing worker 1 (the original spawner!) must NOT kill the proxy while worker 2 is alive.
    await quitWorker(w1);
    w1 = undefined;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(pidAlive(proxyPid), true, "proxy must stay alive while worker 2 is still running");

    // Closing worker 2 (the last live column) must prune the stale lease and stop the proxy.
    await quitWorker(w2);
    w2 = undefined;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(pidAlive(proxyPid), false, "proxy must stop once the last live column exits");
  } finally {
    try { w1?.kill("SIGKILL"); } catch {}
    try { w2?.kill("SIGKILL"); } catch {}
    if (proxyPid && pidAlive(proxyPid)) {
      try { process.kill(proxyPid, "SIGKILL"); } catch {}
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
});
