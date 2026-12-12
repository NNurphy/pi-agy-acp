/**
 * Which `agy` binary to run, and why.
 *
 * Two kinds of caller ask this: the provider path (an env object Pi hands us) and internal paths
 * (`agy models`, diagnostics) that only have the process environment. They used to resolve
 * differently, so `PI_AGY_COMMAND` could apply to one and be ignored by the other. One function now
 * answers for both, and it reports where the answer came from so a failure can be explained instead
 * of guessed at.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AgyBinarySource = "provider-env" | "process-env" | "known-path" | "path";

export interface AgyBinary {
  path: string;
  source: AgyBinarySource;
  /** True when an explicit setting was used, so later messages can say "you set this". */
  explicit: boolean;
}

function read(env: Record<string, string | undefined> | undefined, key: string): string | undefined {
  const value = env?.[key];
  return value && value.trim() ? value.trim() : undefined;
}

/** Where agy usually lands on this platform, most specific first. */
export function knownAgyPaths(platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  if (platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return [join(local, "agy", "bin", "agy.exe"), join(home, "AppData", "Local", "agy", "bin", "agy.exe")];
  }
  return [join(home, ".local", "bin", "agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy"];
}

/**
 * Precedence: what Pi passed for this provider → the process environment → a known install path →
 * plain `agy` on PATH.
 *
 * The process environment matters because Pi does not always forward its parent's variables to a
 * provider, and a user who exports `PI_AGY_COMMAND` expects it to hold.
 */
export function resolveAgyBinary(
  providerEnv?: Record<string, string | undefined>,
  processEnv: Record<string, string | undefined> = process.env,
  options: { exists?: (path: string) => boolean; known?: string[] } = {},
): AgyBinary {
  const exists = options.exists ?? existsSync;
  const known = options.known ?? knownAgyPaths();

  const fromProvider = read(providerEnv, "PI_AGY_COMMAND");
  if (fromProvider) return { path: fromProvider, source: "provider-env", explicit: true };

  const fromProcess = read(processEnv, "PI_AGY_COMMAND");
  if (fromProcess) return { path: fromProcess, source: "process-env", explicit: true };

  for (const candidate of known) {
    try {
      if (exists(candidate)) return { path: candidate, source: "known-path", explicit: false };
    } catch {
      // try the next candidate
    }
  }
  return { path: "agy", source: "path", explicit: false };
}

/** Human-readable line for status output. */
export function describeAgyBinary(binary: AgyBinary): string {
  const why =
    binary.source === "provider-env"
      ? "PI_AGY_COMMAND from Pi"
      : binary.source === "process-env"
        ? "PI_AGY_COMMAND from the environment"
        : binary.source === "known-path"
          ? "found at the usual install location"
          : "falling back to `agy` on PATH";
  return `${binary.path} (${why})`;
}
