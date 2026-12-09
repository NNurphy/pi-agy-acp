import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { agyLogDir } from "./config.ts";

/**
 * agy answers `session/new` with an empty model catalogue when its `loadCodeAssist` call to Google
 * fails, and then rejects every model id as unknown. This reads the child's own log so the real
 * cause (a dropped connection) is reported instead of "Unknown model ID".
 */
export function catalogueFailureEvidence(pid: number | undefined, logDir = agyLogDir()): string | undefined {
  if (!pid) return undefined;
  try {
    const files = readdirSync(logDir)
      .filter((name) => name.includes(`-${pid}`) && name.endsWith(".log"))
      .map((name) => join(logDir, name));
    if (!files.length) return undefined;
    const file = files.sort().pop()!;
    const size = statSync(file).size;
    const start = Math.max(0, size - 65_536);
    const buffer = Buffer.alloc(size - start);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      closeSync(fd);
    }
    const line = buffer
      .toString("utf8")
      .split(String.fromCharCode(10))
      .reverse()
      .find((entry) => /loadCodeAssist|availableModels/.test(entry) && /EOF|timeout|reset by peer|connection refused/iu.test(entry));
    return line?.trim();
  } catch {
    return undefined;
  }
}
