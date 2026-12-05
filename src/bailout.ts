/**
 * agy's failure sentence arrives as ordinary reply text. This guard holds back the first chunk of a
 * turn just long enough to tell the two apart: a canned failure message can be dropped and retried,
 * anything else is released unchanged.
 */
import { couldBeBailoutStart, isBailoutReply } from "./upstream-errors.ts";

export interface GuardResult {
  /** Text that is definitely part of the reply. */
  emit?: string;
  /** The whole turn was agy's canned failure message; this is its text. */
  bailout?: string;
}

export interface BailoutGuard {
  /** Feed a text chunk; returns what may be shown now. */
  push(chunk: string): GuardResult;
  /** Release whatever is still held (turn ended, or the reply diverged). */
  flush(): string;
  /** True while text is being held back. */
  holding(): boolean;
}

export function createBailoutGuard(): BailoutGuard {
  let held = "";
  let active = true; // only the very first text of a turn is ambiguous

  return {
    holding: () => active,
    push(chunk: string): GuardResult {
      if (!chunk) return {};
      if (!active) return { emit: chunk };

      held += chunk;
      if (isBailoutReply(held)) {
        const text = held.trim();
        held = "";
        active = false;
        return { bailout: text };
      }
      if (couldBeBailoutStart(held)) return {};

      active = false;
      const text = held;
      held = "";
      return { emit: text };
    },
    flush(): string {
      if (!active) return "";
      active = false;
      const text = held;
      held = "";
      return text;
    },
  };
}