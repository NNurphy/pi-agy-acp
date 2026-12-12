import { spawn } from "node:child_process";
import { agyEnvironment, killProcessTree } from "./acp-client.ts";
import { agyCommand } from "./config.ts";
import { parseModelRows, type AgyModelRow } from "./model-catalog.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "./config.ts";

/** Last successful catalogue; seeds the provider at startup so `--model` resolves immediately. */
function cacheFile(): string {
  return join(stateDir(), "pi-agy-acp-models.json");
}

export function readModelsCache(): AgyModelRow[] {
  try {
    const file = cacheFile();
    if (!existsSync(file)) return [];
    const rows = JSON.parse(readFileSync(file, "utf8")) as AgyModelRow[];
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r.id === "string") : [];
  } catch {
    return [];
  }
}

function writeModelsCache(rows: AgyModelRow[]): void {
  try {
    const file = cacheFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(rows, null, 2)}
`, "utf8");
  } catch {
    /* cache is best-effort */
  }
}

let cache: { expires: number; value: Promise<AgyModelRow[]> } | undefined;

/** stderr of the most recent `agy models` run — used to tell "signed out" from "network failed". */
let lastStderr = "";

export function lastModelsStderr(): string {
  return lastStderr;
}

/** `agy models`: proves agy is installed and signed in, and lists the catalog. */
export function captureAgyModels(env: Record<string, string | undefined>, signal?: AbortSignal): Promise<AgyModelRow[]> {
  if (cache && cache.expires > Date.now()) return cache.value;
  const value = new Promise<AgyModelRow[]>((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(agyCommand(env), ["models"], { env: agyEnvironment(env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve([]);
      return;
    }
    const timer = setTimeout(() => killProcessTree(child), 60_000);
    const onAbort = () => killProcessTree(child);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk) => (stdout += chunk));
    child.stderr?.on("data", (chunk) => (stderr = `${stderr}${chunk}`.slice(-2000)));
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      lastStderr = stderr;
      resolve(parseModelRows(stdout));
    };
    child.once("error", done);
    child.once("close", done);
  });
  cache = { expires: Date.now() + 60_000, value };
  value.then((rows) => {
    if (rows.length) writeModelsCache(rows);
    else if (cache?.value === value) cache = undefined;
  });
  return value;
}
