import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import net from "node:net";
import { createServer as createTlsServer } from "node:https";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_AGY_STATE_DIR = mkdtempSync(join(tmpdir(), "agy-probe-"));
const { probeThroughProxy } = await import("../src/egress.ts");

/** A proxy that answers CONNECT with a fixed status and then does nothing. */
function stubProxy(status) {
  const sockets = new Set();
  const server = createServer((_req, res) => { res.writeHead(405); res.end(); });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("connect", (_req, socket) => {
    sockets.add(socket);
    socket.write(`HTTP/1.1 ${status} ${status === 200 ? "Connection established" : "Bad Gateway"}\r\n\r\n`);
    if (status !== 200) socket.destroy();
  });
  server.closeAll = () => { for (const socket of sockets) socket.destroy(); server.close(); };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

test("a proxy that refuses the tunnel is unhealthy", async () => {
  const { server, port } = await stubProxy(502);
  try {
    const result = await probeThroughProxy(port, 2000);
    assert.equal(result.ok, false);
    assert.match(result.detail, /connect=502/u);
  } finally {
    server.closeAll();
  }
});

test("CONNECT 200 without a working tunnel is still unhealthy", async () => {
  // This is the exact failure a CONNECT-only check misses: 200, then no traffic.
  const { server, port } = await stubProxy(200);
  try {
    const result = await probeThroughProxy(port, 2500);
    assert.equal(result.ok, false, "a 200 CONNECT must not be enough");
    assert.match(result.detail, /tls=(error|timeout)/u);
  } finally {
    server.closeAll();
  }
});

test("an unreachable port is unhealthy, and says so", async () => {
  const result = await probeThroughProxy(1, 1500);
  assert.equal(result.ok, false);
  assert.match(result.detail, /connect=(error|timeout)/u);
});

test("a real tunnel that answers 204 is healthy", async () => {
  // End to end through a CONNECT proxy to a local TLS server that returns 204.
  const { selfSigned } = await import("./helpers/selfsigned.mjs");
  const pair = selfSigned();
  const tlsServer = createTlsServer({ key: pair.key, cert: pair.cert }, (req, res) => {
    if (req.url === "/generate_204") { res.writeHead(204); res.end(); } else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
  const tlsPort = tlsServer.address().port;

  const proxySockets = new Set();
  const proxy = createServer((_q, r) => { r.writeHead(405); r.end(); });
  proxy.on("connection", (socket) => { proxySockets.add(socket); socket.on("close", () => proxySockets.delete(socket)); });
  proxy.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    const upstream = net.connect(tlsPort, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));

  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // self-signed test cert
  try {
    const result = await probeThroughProxy(proxy.address().port, 4000);
    assert.equal(result.ok, true, result.detail);
    assert.match(result.detail, /http=204/u);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
    for (const socket of proxySockets) socket.destroy();
    proxy.close();
    tlsServer.closeAllConnections?.();
    tlsServer.close();
  }
});
