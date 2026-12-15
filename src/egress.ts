/**
 * Managed egress: start an egress engine on demand for one account, stop it when the account
 * is no longer active, and never touch the machine's own proxy settings.
 *
 * Only the environment of the agy child process is modified (see `stream.ts`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { request as httpRequest } from "node:http";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stateDirPath } from "./accounts.ts";
import { describeHealthProbe, logEgress } from "./egress-log.ts";
import { loadAccounts, type AccountProfile } from "./accounts.ts";

interface Instance {
  accountId: string;
  port: number;
  child?: ChildProcess;
  /** true when the plugin started it (external ports are never stopped) */
  owned: boolean;
  lastUsed: number;
  /** when this instance was booked (spawn moment or adoption); used to tell "warming" from "broken" */
  startedAt: number;
}

const instances = new Map<string, Instance>();

/** Where the pid of the instance we started is kept, so a reload can still recognise it. */
function instanceFile(accountId: string): string {
  return join(stateDirPath(), "egress", accountId, "instance.json");
}

/** How long a just-spawned engine may take before another turn is allowed to call it dead. */
const WARMUP_GRACE_MS = 25_000;
/** How long a turn waits for somebody else's warming engine before giving up on it. */
const WARMUP_WAIT_MS = 10_000;

function rememberInstance(accountId: string, pid: number | undefined, port: number, ready = false): void {
  try {
    mkdirSync(join(stateDirPath(), "egress", accountId), { recursive: true });
    writeFileSync(
      instanceFile(accountId),
      `${JSON.stringify({ pid, port, at: Date.now(), ready })}\n`,
      "utf8",
    );
  } catch {
    // best effort
  }
}

/** The on-disk record of the instance for this port, if it points at a process that is still alive. */
function recordedInstance(
  accountId: string,
  port: number,
): { pid: number; at: number; ready: boolean } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(instanceFile(accountId), "utf8")) as {
      pid?: number;
      port?: number;
      at?: number;
      ready?: boolean;
    };
    if (parsed.port !== port || typeof parsed.pid !== "number") return undefined;
    if (!pidAlive(parsed.pid)) return undefined;
    return { pid: parsed.pid, at: typeof parsed.at === "number" ? parsed.at : 0, ready: parsed.ready === true };
  } catch {
    return undefined;
  }
}

/** Drop the on-disk record of the instance we started (used when it is stopped or gives up). */
function forgetInstance(accountId: string): void {
  try {
    writeFileSync(instanceFile(accountId), "{}\n", "utf8");
  } catch {
    // best effort
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function leasesDir(accountId: string): string {
  return join(stateDirPath(), "egress", accountId, "leases");
}

function leaseFile(accountId: string, pid = process.pid): string {
  return join(leasesDir(accountId), `${pid}.json`);
}

function acquireLease(accountId: string, port: number): void {
  try {
    mkdirSync(leasesDir(accountId), { recursive: true });
    writeFileSync(leaseFile(accountId), `${JSON.stringify({ pid: process.pid, port, at: Date.now() })}\n`, "utf8");
  } catch {
    // best effort
  }
}

function releaseLease(accountId: string, pid = process.pid): void {
  try {
    unlinkSync(leaseFile(accountId, pid));
  } catch {
    // already removed
  }
}

/** Other live Pi processes holding a lease on this account's egress; dead PIDs are pruned. */
function activeOtherLeases(accountId: string): number[] {
  const dir = leasesDir(accountId);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const active: number[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const pid = Number(name.slice(0, -5));
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (!pidAlive(pid)) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        // best effort
      }
      continue;
    }
    active.push(pid);
  }
  return active;
}

/** The record we wrote when we started an instance for this account (still alive, same port). */
function previousInstance(accountId: string, port: number): { pid: number; at: number; ready: boolean } | undefined {
  return recordedInstance(accountId, port);
}

export function proxyUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** A TCP listener is not proof of a working proxy: do a real CONNECT. */
const HEALTH_TARGET = "www.gstatic.com:443";

function proxyHealthy(port: number, timeoutMs = 4000, accountId?: string): Promise<boolean> {
  const started = Date.now();
  return new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "CONNECT",
      path: HEALTH_TARGET,
      timeout: timeoutMs,
    });
    const done = (ok: boolean) => {
      logEgress(describeHealthProbe({ accountId, port, ok, ms: Date.now() - started, target: HEALTH_TARGET }), { accountId });
      resolve(ok);
    };
    req.on("connect", (res) => {
      res.socket?.destroy();
      done(res.statusCode === 200);
    });
    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.on("error", () => done(false));
    req.end();
  });
}

/**
 * A real end-to-end probe through the proxy.
 *
 * CONNECT returning 200 only means the proxy accepted the request; a proxy whose upstream is gone
 * still answers 200 and then fails every byte. Measured: with the link cut, CONNECT was 200 while a
 * real request got 000/502 — so the health check must make an actual request.
 */
export function probeThroughProxy(port: number, timeoutMs = 6000, accountId?: string): Promise<{ ok: boolean; detail: string }> {
  const started = Date.now();
  const target = "www.gstatic.com";
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      const line = `probe ${ok ? "ok" : "FAIL"} port=${port} ${detail} took=${Date.now() - started}ms`;
      logEgress(line, { accountId });
      resolve({ ok, detail });
    };

    const connectReq = httpRequest({ host: "127.0.0.1", port, method: "CONNECT", path: `${target}:443`, timeout: timeoutMs });
    connectReq.on("connect", (res) => {
      if (res.statusCode !== 200) {
        res.socket?.destroy();
        return finish(false, `connect=${res.statusCode}`);
      }
      const socket = res.socket!;
      const tlsSocket = tlsConnect({ socket, servername: target }, () => {
        tlsSocket.write(`GET /generate_204 HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
      });
      let head = "";
      tlsSocket.on("data", (chunk) => {
        head += chunk.toString("latin1").slice(0, 200);
        const status = /^HTTP\/1\.[01] (\d{3})/u.exec(head)?.[1];
        if (status) {
          tlsSocket.destroy();
          finish(status === "204", `connect=200 tls=ok http=${status}`);
        }
      });
      tlsSocket.on("error", (error) => finish(false, `connect=200 tls=error ${(error as Error).message}`));
      tlsSocket.on("timeout", () => finish(false, "connect=200 tls=timeout"));
      tlsSocket.setTimeout(timeoutMs);
    });
    connectReq.on("timeout", () => {
      connectReq.destroy();
      finish(false, "connect=timeout");
    });
    connectReq.on("error", (error) => finish(false, `connect=error ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`));
    connectReq.end();
  });
}

function portOpen(port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Known engine locations, including the core bundled with common desktop clients. */
/**
 * Candidate engine binaries, best first.
 *
 * The plugin never borrows a binary that belongs to a desktop proxy client: launching
 * `verge-mihomo.exe` out of the client's own directory makes that client believe a core is already
 * running, and its background service then refuses to start. A client's private core is not ours to
 * use — the plugin runs its own copy under the state directory, or one the user points at.
 */
function engineCandidates(): string[] {
  const list = [process.env.PI_AGY_EGRESS_BIN, join(stateDirPath(), "egress", "bin", process.platform === "win32" ? "mihomo.exe" : "mihomo")];
  if (process.platform === "win32") {
    list.push("mihomo.exe", "mihomo");
  } else if (process.platform === "darwin") {
    list.push("mihomo", "/opt/homebrew/bin/mihomo", "/usr/local/bin/mihomo");
  } else {
    list.push("mihomo", "/usr/local/bin/mihomo", "/usr/bin/mihomo");
  }
  return list.filter(Boolean) as string[];
}

/** True when a path lives inside a desktop proxy client's installation. */
export function isClientBundledBinary(path: string): boolean {
  return /clash[- ]?verge|clash-verge-rev|verge-mihomo/iu.test(path);
}


/**
 * Resolve an egress binary. A profile may name one explicitly; otherwise the plugin reuses
 * whatever is already installed on the machine (documented in docs/ACCOUNTS.md §13).
 */
function findOnPath(bin: string): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, bin + (bin.toLowerCase().endsWith(ext.toLowerCase()) ? "" : ext));
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

export function resolveEngineBinary(command: string[] = []): string | null {
  const preferred = command[0];
  if (preferred) {
    if (preferred.includes("/") || preferred.includes("\\")) {
      if (existsSync(preferred)) return preferred;
    } else {
      const onPath = findOnPath(preferred);
      if (onPath) return onPath;
    }
  }
  for (const candidate of engineCandidates()) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate;
    } else {
      const onPath = findOnPath(candidate);
      if (onPath) return onPath;
    }
  }
  return null;
}

/** Download a mihomo release into the plugin's state dir (opt-in from `/agy-account doctor`). */
export async function installEngine(): Promise<{ path?: string; error?: string }> {
  const platformMap: Record<string, string> = {
    win32: process.arch === "arm64" ? "windows-arm64" : "windows-amd64",
    darwin: process.arch === "arm64" ? "darwin-arm64" : "darwin-amd64",
    linux: process.arch === "arm64" ? "linux-arm64" : "linux-amd64",
  };
  const key = platformMap[process.platform];
  if (!key) return { error: `不支持的平台：${process.platform}` };
  try {
    const rel = await fetch("https://api.github.com/repos/MetaCubeX/mihomo/releases/latest", {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!rel.ok) return { error: `获取内核版本失败：HTTP ${rel.status}` };
    const data = (await rel.json()) as { assets?: Array<{ name: string; browser_download_url: string }> };
    const assets = data.assets ?? [];
    // Prefer the stable build ("-compatible" or plain "-v<ver>"), avoid per-Go-version variants.
    const candidates = assets.filter((a) => a.name.includes(key));
    const asset =
      candidates.find((a) => a.name.includes("-compatible-")) ??
      candidates.find((a) => /-v\d/.test(a.name) && a.name.endsWith(".gz")) ??
      candidates.find((a) => /-v\d/.test(a.name) && a.name.endsWith(".zip"));
    if (!asset) return { error: `该版本没有匹配 ${key} 的内核文件` };

    // Node's fetch ignores HTTPS_PROXY; curl does, and every supported OS ships it.
    const { execFileSync } = await import("node:child_process");
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY;
    const tmpFile = join(homedir(), ".pi", "agent", "state", "egress", "download.tmp");
    mkdirSync(join(homedir(), ".pi", "agent", "state", "egress"), { recursive: true });
    const curlArgs = ["-fsSL", "--max-time", "300", "-o", tmpFile, asset.browser_download_url];
    if (proxy) curlArgs.unshift("-x", proxy);
    try {
      execFileSync("curl", curlArgs, { stdio: "ignore" });
    } catch (curlError) {
      try {
        const res = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(180_000) });
        if (!res.ok) return { error: `下载失败：HTTP ${res.status}` };
        writeFileSync(tmpFile, Buffer.from(await res.arrayBuffer()));
      } catch (fetchError) {
        return {
          error: `下载失败（${asset.name}）：curl=${(curlError as Error).message.slice(0, 120)}；fetch=${(fetchError as Error).message.slice(0, 120)}`,
        };
      }
    }
    const raw = readFileSync(tmpFile);
    const dir = join(homedir(), ".pi", "agent", "state", "egress", "bin");
    mkdirSync(dir, { recursive: true });

    let binary: Buffer;
    if (asset.name.endsWith(".gz")) {
      const { gunzipSync } = await import("node:zlib");
      binary = gunzipSync(raw);
    } else if (asset.name.endsWith(".zip")) {
      const zipPath = join(dir, "download.zip");
      writeFileSync(zipPath, raw);
      const outDir = join(dir, "unzip");
      mkdirSync(outDir, { recursive: true });
      const { execFileSync } = await import("node:child_process");
      if (process.platform === "win32") {
        execFileSync("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${outDir}' -Force`], { stdio: "ignore" });
      } else {
        execFileSync("unzip", ["-o", zipPath, "-d", outDir], { stdio: "ignore" });
      }
      const extracted = readdirSync(outDir).find((f) => f.toLowerCase().startsWith("mihomo"));
      if (!extracted) return { error: "压缩包中没有找到 mihomo 可执行文件" };
      binary = readFileSync(join(outDir, extracted));
    } else {
      return { error: `不支持的内核包格式：${asset.name}` };
    }

    const name = process.platform === "win32" ? "mihomo.exe" : "mihomo";
    const target = join(dir, name);
    writeFileSync(target, binary);
    if (process.platform !== "win32") chmodSync(target, 0o755);
    // Sanity check: the downloaded binary must run.
    const version = execFileSync(target, ["-v"], { encoding: "utf8", timeout: 10_000 }).trim();
    return { path: target, version } as { path?: string; error?: string };
  } catch (error) {
    return { error: `下载内核失败：${(error as Error).message}` };
  }
}

/**
 * The egress a profile would use right now, without starting anything. Used when the plugin only
 * needs a working proxy for a quick command (listing models, probing), not a full session.
 */
export function proxyForAccount(account: AccountProfile | undefined): string | undefined {
  if (!account?.proxy) return undefined;
  const { mode, port } = account.proxy;
  if (mode === "external") return proxyUrl(port);
  const owned = instances.get(account.id);
  return owned && owned.port === port && owned.child.exitCode === null ? proxyUrl(port) : undefined;
}

export interface EgressResult {
  proxy?: string;
  started: boolean;
  error?: string;
}

/**
 * Make sure the egress for this account is usable.
 * - no proxy configured → ambient (no env change)
 * - external → never starts anything, only checks reachability
 * - managed → reuse a running instance, otherwise spawn the engine and wait for the port
 */
export async function ensureEgress(account: AccountProfile | undefined): Promise<EgressResult> {
  const proxy = account?.proxy;
  if (!proxy) return { started: false };
  const port = proxy.port;

  if (proxy.mode === "external") {
    const healthy = await proxyHealthy(port, 4000, account?.id);
    if (!healthy && proxy.onFailure !== "ambient") {
      return { started: false, error: `代理端口 ${port} 不可用（未监听或 CONNECT 失败；external 模式不会启动进程）` };
    }
    return { proxy: healthy ? proxyUrl(port) : undefined, started: false };
  }

  // managed
  const existing = instances.get(account!.id);
  if (existing) {
    if ((await probeThroughProxy(port, 6000, account!.id)).ok) {
      existing.lastUsed = Date.now();
      acquireLease(account!.id, port);
      return { proxy: proxyUrl(port), started: false };
    }
    if (existing.owned && Date.now() - existing.startedAt >= WARMUP_GRACE_MS) {
      // Ours and broken for longer than a warm-up takes (e.g. started with a stale config): restart.
      logEgress(`health FAIL port=${port} → restarting owned instance pid=${existing.child?.pid ?? "?"}`, {
        accountId: account!.id,
      });
      stopEgress(account!.id, { force: true });
    } else if (existing.owned) {
      // Ours and still warming (another turn may be right behind this one): wait, never kill it.
      logEgress(`health FAIL port=${port} → own instance pid=${existing.child?.pid ?? "?"} still warming`, {
        accountId: account!.id,
      });
    }
  }
  if ((await probeThroughProxy(port, 6000, account!.id)).ok) {
    // Healthy and running: reuse it. If we started it before a reload, it is ours to stop later.
    const previous = previousInstance(account!.id, port);
    instances.set(account!.id, {
      accountId: account!.id,
      port,
      owned: Boolean(previous),
      lastUsed: Date.now(),
      startedAt: Date.now(),
    });
    if (previous) acquireLease(account!.id, port);
    logEgress(`reusing running instance pid=${previous?.pid ?? "?"} port=${port} owned=${Boolean(previous)}`, {
      accountId: account!.id,
    });
    return { proxy: proxyUrl(port), started: false };
  }
  if (await portOpen(port)) {
    // Occupied but not usable. Two very different cases look identical from the outside:
    //   - an engine still warming up (ours, or another column's): wait for it, never kill it;
    //   - an engine we started that is genuinely broken (e.g. stale config): take it down and retry.
    const record = previousInstance(account!.id, port);
    if (record && !record.ready && Date.now() - record.at < WARMUP_GRACE_MS) {
      logEgress(`port=${port} is warming up (pid=${record.pid}, ${Date.now() - record.at}ms) → waiting`, {
        accountId: account!.id,
      });
      const warmDeadline = Date.now() + WARMUP_WAIT_MS;
      while (Date.now() < warmDeadline) {
        if ((await probeThroughProxy(port, 4000, account!.id)).ok) {
          instances.set(account!.id, {
            accountId: account!.id,
            port,
            owned: true,
            lastUsed: Date.now(),
            startedAt: record.at,
          });
          acquireLease(account!.id, port);
          logEgress(`warming instance pid=${record.pid} port=${port} is healthy → adopting`, { accountId: account!.id });
          return { proxy: proxyUrl(port), started: false };
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    if (record) {
      logEgress(`unhealthy instance is ours (pid=${record.pid}) → killing and restarting`, { accountId: account!.id });
      try {
        process.kill(record.pid, "SIGKILL");
      } catch {
        // already gone
      }
      forgetInstance(account!.id);
      for (let i = 0; i < 20 && (await portOpen(port)); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (await portOpen(port)) {
      return { started: false, error: `端口 ${port} 被另一个进程占用且不可用（不是本插件启动的），请先释放该端口` };
    }
  }

  // Build the command: an explicit one wins, otherwise engine binary + generated config.
  let command = proxy.engine?.command ?? [];
  if (!command.length) {
    const { prepareManagedConfig } = await import("./egress-config.ts");
    const plan = prepareManagedConfig(account!.id, port, proxy);
    if (plan.errors.length) return { started: false, error: plan.errors.join("；") };
    const binary = resolveEngineBinary();
    if (!binary) {
      return { started: false, error: "找不到代理内核。运行 /agy-account doctor 查看，或用 /agy-account engine install 下载。" };
    }
    command = [binary, "-d", join(stateDirPath(), "egress", account!.id), "-f", plan.configPath];
  }
  const resolved = resolveEngineBinary(command);
  if (!command.length || !resolved) {
    const msg = `找不到代理内核（命令：${command.join(" ") || "未配置"}）。请自行安装，或运行 /agy-account doctor 查看如何让插件下载。`;
    if (proxy.onFailure === "ambient") return { started: false, error: msg };
    return { started: false, error: msg };
  }

  const [bin, ...args] = command;
  let spawnError: Error | undefined;
  // The engine's own output goes to a file next to its config: without it, "why did every request
  // fail" has no answer afterwards.
  const engineLog = join(stateDirPath(), "egress", account!.id, "mihomo.log");
  let engineFd: number | undefined;
  try {
    mkdirSync(join(stateDirPath(), "egress", account!.id), { recursive: true });
    // Keep the previous run for comparison, and stop the file growing without bound.
    try {
      if (existsSync(engineLog) && statSync(engineLog).size > 2 * 1024 * 1024) {
        writeFileSync(`${engineLog}.1`, readFileSync(engineLog).subarray(-256 * 1024));
        writeFileSync(engineLog, "");
      }
    } catch {
      // rotation is best effort
    }
    engineFd = openSync(engineLog, "a");
  } catch {
    engineFd = undefined;
  }
  logEgress(`spawn ${resolved || bin} ${args.join(" ")} port=${port}`, { accountId: account!.id });
  const child = spawn(resolved || bin, args, {
    stdio: ["ignore", engineFd ?? "ignore", engineFd ?? "ignore"],
    windowsHide: true,
    detached: true,
  });
  child.unref();
  if (engineFd !== undefined) {
    try {
      closeSync(engineFd);
    } catch {
      // the child owns the handle now
    }
  }
  // Book it the moment the process exists — not after the health check. Between spawn and
  // "healthy" the engine is real but unowned: if the host goes away inside that window nothing can
  // stop it and nothing knows its pid (measured 2026-12-14 13:52: `spawn` logged, never `health ok`,
  // never `engine exited`, so nobody could say afterwards what happened to that process).
  instances.set(account!.id, {
    accountId: account!.id,
    port,
    child,
    owned: true,
    lastUsed: Date.now(),
    startedAt: Date.now(),
  });
  rememberInstance(account!.id, child.pid, port);
  acquireLease(account!.id, port);
  logEgress(`spawned pid=${child.pid ?? "?"} port=${port}`, { accountId: account!.id });
  child.on("error", (error) => {
    spawnError = error as Error;
    logEgress(`spawn error pid=${child.pid ?? "?"} port=${port}: ${(error as Error).message}`, { accountId: account!.id });
  });
  child.on("exit", (code) => {
    logEgress(`engine exited pid=${child.pid ?? "?"} port=${port} code=${code ?? "signal"}`, { accountId: account!.id });
    const inst = instances.get(account!.id);
    if (inst?.child === child) {
      instances.delete(account!.id);
      forgetInstance(account!.id);
      releaseLease(account!.id);
    }
  });

  // Wait until the port is not only open but actually able to proxy: agy must not start
  // before the egress can reach its endpoints, or it fails with an empty model catalogue.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (spawnError) break;
    if ((await portOpen(port)) && (await proxyHealthy(port, 4000, account!.id))) {
      // Give the engine a moment to finish warming rule-sets/DNS before agy starts using it.
      await new Promise((r) => setTimeout(r, 3000));
      instances.set(account!.id, { accountId: account!.id, port, child, owned: true, lastUsed: Date.now(), startedAt: Date.now() });
      rememberInstance(account!.id, child.pid, port, true);
      acquireLease(account!.id, port);
      return { proxy: proxyUrl(port), started: true };
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  const reason = spawnError ? `启动失败：${spawnError.message}` : `端口 ${port} 在 10 秒内没有就绪`;
  // The engine never became usable: un-book it, otherwise a later stop would chase a dead pid and a
  // later start would read a stale instance file.
  if (instances.get(account!.id)?.child === child) {
    instances.delete(account!.id);
    forgetInstance(account!.id);
    releaseLease(account!.id);
  }
  logEgress(`spawn gave up pid=${child.pid ?? "?"} port=${port}: ${reason}`, { accountId: account!.id });
  return { started: false, error: `代理内核${reason}（命令：${command.join(" ")}）` };
}

/**
 * Stop the managed instance belonging to an account (no-op for external ports).
 * When other live Pi processes still hold a lease on the same account, only this process's
 * lease is released and the shared egress stays running unless `force` is true.
 */
export function stopEgress(accountId: string, options: { force?: boolean } = {}): boolean {
  const force = options.force === true;
  const inst = instances.get(accountId);
  releaseLease(accountId);
  const others = force ? [] : activeOtherLeases(accountId);
  if (others.length > 0) {
    instances.delete(accountId);
    logEgress(
      `stop skipped pid=${inst?.child?.pid ?? "?"} port=${inst?.port ?? "?"} activeLeases=${others.join(",")}`,
      { accountId },
    );
    return false;
  }
  const port = inst?.port ?? loadAccounts().accounts.find((a) => a.id === accountId)?.proxy?.port;
  const recorded = port !== undefined ? previousInstance(accountId, port) : undefined;
  const targetPid = inst?.child?.pid ?? recorded?.pid;
  const owned = inst ? inst.owned : Boolean(force && recorded);
  logEgress(`stop requested pid=${targetPid ?? "?"} port=${port ?? "?"} owned=${owned}`, {
    accountId,
  });
  instances.delete(accountId);
  if (!owned) return false;
  forgetInstance(accountId);
  if (inst?.child && inst.child.exitCode === null) {
    try {
      inst.child.kill();
      return true;
    } catch {
      return false;
    }
  }
  if (targetPid && pidAlive(targetPid)) {
    try {
      process.kill(targetPid);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function stopAllEgress(): string[] {
  const stopped = [...instances.keys()].filter((id) => stopEgress(id));
  return stopped;
}

/** Stop instances whose account is no longer active (called after resolving the account). */
export function stopInactiveEgress(activeAccountId: string | undefined): string[] {
  return [...instances.keys()].filter((id) => id !== activeAccountId && stopEgress(id));
}

export function egressStatus(): Array<{ accountId: string; port: number; owned: boolean; idleMs: number }> {
  return [...instances.values()].map((i) => ({
    accountId: i.accountId,
    port: i.port,
    owned: i.owned,
    idleMs: Date.now() - i.lastUsed,
  }));
}

/** Periodic idle sweep; call once per session start. */
export function startIdleSweep(idleMinutes = 10): () => void {
  const timer = setInterval(() => {
    const profiles = loadAccounts().accounts;
    for (const inst of [...instances.values()]) {
      const minutes = profiles.find((a) => a.id === inst.accountId)?.proxy?.idleStopMinutes ?? idleMinutes;
      if (inst.owned && Date.now() - inst.lastUsed > minutes * 60_000) stopEgress(inst.accountId);
    }
  }, 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}