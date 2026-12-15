/**
 * agy writes its own error sentences into the reply as if they were model output. Two shapes occur:
 *
 * - the whole reply is the sentence (and, for a suspension, an appeal URL after it)
 * - a long reply has the sentence appended at the end
 *
 * This filter holds back just enough text to catch both, so nothing reaches the transcript as
 * content and the caller learns which sentence it was. Everything else passes through unchanged.
 */
import {
  BAILOUT_SENTENCE,
  SUSPENDED_SENTENCE,
  couldBeBailoutStart,
  isBailoutReply,
  normalizeBailoutText,
} from "./upstream-errors.ts";

/** How much trailing text is held back — comfortably longer than the sentence itself. */
const WINDOW = 160;

export interface TailFilter {
  /** Text that is safe to show now (everything except the held-back tail). */
  push(chunk: string): string;
  /** Release any held-back non-bailout tail during a mid-turn pause. */
  flush(): { emit: string; sawBailout: boolean; sentence?: string };
  /** Release the tail with the sentence removed. */
  finish(): { emit: string; sawBailout: boolean; sentence?: string };
}

/** Remove a trailing occurrence of the network sentence, leaving the reply itself intact. */
function stripTrailingSentence(text: string): { text: string; found: boolean; sentence?: string } {
  const trimmed = text.replace(/\s+$/u, "");
  const needle = BAILOUT_SENTENCE;
  const index = trimmed.length - needle.length;
  if (index < 0) return { text, found: false };

  const candidate = normalizeBailoutText(trimmed.slice(Math.max(0, index - 2)));
  if (!candidate.endsWith(normalizeBailoutText(needle))) return { text, found: false };

  const cleaned = trimmed.slice(0, index).replace(/[\s\u26a0\ufe0f!]+$/u, "");
  return { text: cleaned ? cleaned + String.fromCharCode(10) : "", found: true, sentence: needle };
}

export function createTailFilter(window = WINDOW): TailFilter {
  let pending = "";
  let emitted = false;

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      pending += chunk;
      if (!emitted) {
        // Nothing has been shown yet: while the text could still turn out to be one of agy's
        // error sentences, hold it back instead of streaming it into the transcript.
        if (isBailoutReply(pending) || couldBeBailoutStart(pending)) return "";
        emitted = true;
      }
      if (pending.length <= window) return "";
      const out = pending.slice(0, pending.length - window);
      pending = pending.slice(pending.length - window);
      return out;
    },

    flush(): { emit: string; sawBailout: boolean; sentence?: string } {
      if (!pending) return { emit: "", sawBailout: false };
      if (!emitted && (isBailoutReply(pending) || couldBeBailoutStart(pending))) {
        return { emit: "", sawBailout: false };
      }
      const all = pending;
      pending = "";
      const stripped = stripTrailingSentence(all);
      // Reset so a standalone failure sentence sent after a pause is still withheld.
      emitted = false;
      if (stripped.found) return { emit: stripped.text, sawBailout: true, sentence: stripped.sentence };
      return { emit: all, sawBailout: false };
    },

    finish(): { emit: string; sawBailout: boolean; sentence?: string } {
      const all = pending;
      pending = "";
      if (!emitted && isBailoutReply(all)) {
        // The entire reply was agy's error sentence: show nothing, report which one it was.
        const sentence = /service has been disabled/iu.test(all) ? SUSPENDED_SENTENCE : BAILOUT_SENTENCE;
        return { emit: "", sawBailout: true, sentence };
      }
      const stripped = stripTrailingSentence(all);
      emitted = true;
      if (stripped.found) return { emit: stripped.text, sawBailout: true, sentence: stripped.sentence };
      return { emit: all, sawBailout: false };
    },
  };
}

/**
 * Where a reply stopped tells us whether the work was finished:
 * - `empty`: nothing but the failure sentence
 * - `unfinished`: the last line is agy's own tool activity (`> agy read_file …`), so it stopped
 *   mid-task — safe to continue automatically
 * - `finished`: the last line is ordinary prose (often a question back to the user)
 * - `unclear`: anything else
 */
export type ReplyEnd = "empty" | "unfinished" | "finished" | "unclear";

export function classifyReplyEnd(text: string): ReplyEnd {
  const lines = text
    .split(String.fromCharCode(10))
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "empty";
  const last = lines[lines.length - 1];
  if (last.startsWith(">")) return "unfinished";
  if (/[。！？.!?:：)\]】]$/u.test(last)) return "finished";
  return "unclear";
}