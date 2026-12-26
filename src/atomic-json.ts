/**
 * Atomic JSON persistence for shared state files.
 *
 * A partial write must never replace a readable state file: write to a sibling temp file first,
 * then rename it into place. On Windows a rename can briefly fail while another process has the
 * target open, so retry a few times with a tiny synchronous backoff.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function waitSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (error) {
        if (!retryableRenameError(error) || attempt >= 5) throw error;
        waitSync(15 + attempt * 2);
      }
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best effort cleanup; the original error is what the caller needs.
    }
    throw error;
  }
}
