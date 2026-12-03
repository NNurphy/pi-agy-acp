/**
 * Port helpers.
 *
 * A profile should not hard-code a port that happens to be free on the author's machine, so the
 * wizard asks two questions instead: what does this machine use right now, and which port can we
 * actually take.
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const COMMON_PORTS = [7890, 7897, 1080, 10808, 2080, 8889];

function fromEnv(): number | undefined {
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY"]) {
    const value = process.env[key];
    const match = value && /:(\d{2,5})\/?$/u.exec(value);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/** Windows system proxy, e.g. `127.0.0.1:7897`. */
function fromSystemProxy(): number | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync(
      "reg",
      ["query", String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`, "/v", "ProxyServer"],
      { encoding: "utf8", timeout: 4000 },
    );
    const match = /:(\d{2,5})\s*$/mu.exec(out.trim());
    if (match) return Number(match[1]);
  } catch {
    // no system proxy configured
  }
  return undefined;
}

/** Clash-style configs often declare `mixed-port`. */
function fromClashConfig(): number | undefined {
  const candidates = [
    join(process.env.APPDATA ?? "", "io.github.clash-verge-rev.clash-verge-rev", "clash-verge-rev", "config.yaml"),
    join(process.env.LOCALAPPDATA ?? "", "io.github.clash-verge-rev.clash-verge-rev", "config.yaml"),
    join(process.env.USERPROFILE ?? "", ".config", "clash", "config.yaml"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const match = /^mixed-port:\s*(\d{2,5})/mu.exec(readFileSync(file, "utf8"));
      if (match) return Number(match[1]);
    } catch {
      // unreadable, try the next location
    }
  }
  return undefined;
}

function isListening(port: number): boolean {
  const server = createServer();
  try {
    // A port that can still be bound is free; anything else is likely in use.
    server.listen(port, "127.0.0.1");
    server.close();
    return false;
  } catch {
    return true;
  }
}

/**
 * The proxy port this machine is most likely using already: environment first, then the system
 * proxy setting, then a config file, then well-known ports that are listening.
 */
export function detectAmbientPort(): number | undefined {
  const direct = fromEnv() ?? fromSystemProxy() ?? fromClashConfig();
  if (direct && isListening(direct)) return direct;
  const listening = COMMON_PORTS.find((port) => isListening(port));
  return listening ?? direct;
}

/**
 * A port that is actually free right now, starting from `preferred` and walking upward. Returns
 * the preferred port when it is free.
 */
export function findFreePort(preferred: number): number {
  for (let port = preferred; port < preferred + 50 && port < 65_535; port += 1) {
    if (!isListening(port)) return port;
  }
  return preferred;
}

/** True when something already listens on the port (so an external profile may reuse it). */
export function portInUse(port: number): boolean {
  return isListening(port);
}