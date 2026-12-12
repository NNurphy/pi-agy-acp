/**
 * Model catalogue access.
 *
 * Starting `agy` is expensive: it boots a language server. So the catalogue is remembered from what
 * a real session already reports, and `agy models` is only run on an explicit refresh — never from a
 * sign-in check, never from a model-list request. `src/catalogue.ts` owns the state and the process
 * budget.
 */
import { spawn } from "node:child_process";
import { agyEnvironment, killProcessTree } from "./acp-client.ts";
import { agyCommand } from "./config.ts";
import { allowSpawn, readCatalogue, recordRefreshFailure, recordSpawn, rememberCatalogue } from "./catalogue.ts";
import { parseModelRows, type AgyModelRow } from "./model-catalog.ts";

let lastStderr = "";

/** stderr of the most recent `agy models` run — used to tell "signed out" from "network failed". */
export function lastModelsStderr(): string {
  return lastStderr;
}

/** The catalogue as last learned. Never starts agy. */
export function readModelsCache(): AgyModelRow[] {
  return readCatalogue().rows.map((row) => ({ id: row.id, label: row.label }));
}

/** Called by a session that already knows the models: costs no extra process. */
export function rememberModelsFromSession(models: Array<{ modelId?: string; name?: string }> | undefined): void {
  const rows = (models ?? [])
    .filter((model) => typeof model?.modelId === "string" && model.modelId)
    .map((model) => ({ id: model.modelId as string, label: model.name ?? (model.modelId as string) }));
  rememberCatalogue(rows, "session");
}

let inFlight: Promise<AgyModelRow[]> | undefined;

/**
 * Explicit refresh — the only place that starts `agy models`.
 *
 * `reason` is recorded in the daily ledger so the process count can be explained later.
 */
export function refreshModels(
  env: Record<string, string | undefined>,
  options: { reason: string; signal?: AbortSignal },
): Promise<AgyModelRow[]> {
  if (inFlight) return inFlight;

  const gate = allowSpawn();
  if (!gate.allowed) {
    // 门禁拒绝：不起进程，也不排队重试；由调用方把原因告诉人。
    throw new Error(gate.why ?? "agy 启动被门禁拒绝");
  }

  const value = new Promise<AgyModelRow[]>((resolve) => {
    let stdout = "";
    let stderr = "";
    recordSpawn(options.reason);
    let child;
    try {
      child = spawn(agyCommand(env), ["models"], {
        env: agyEnvironment(env),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      recordRefreshFailure();
      resolve([]);
      return;
    }

    const timer = setTimeout(() => killProcessTree(child), 60_000);
    const onAbort = () => killProcessTree(child);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk) => (stdout += chunk));
    child.stderr?.on("data", (chunk) => (stderr = `${stderr}${chunk}`.slice(-2000)));

    const done = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      lastStderr = stderr;
      const rows = parseModelRows(stdout);
      if (rows.length) rememberCatalogue(rows, "cli");
      else recordRefreshFailure();
      resolve(rows);
    };
    child.once("error", done);
    child.once("close", done);

    value.finally(() => {
      if (inFlight === value) inFlight = undefined;
    });
  });

  inFlight = value;
  return value;
}
