/**
 * agy's failure sentence arrives as ordinary reply text: sometimes as the whole reply, more often
 * appended to the end of a long one. This filter holds back the tail of the stream so the sentence
 * can be removed wherever it lands, and reports whether one was seen.
 *
 * Everything else passes through unchanged, in order.
 */
import { BAILOUT_SENTENCE, normalizeBailoutText } from "./upstream-errors.ts";

/** How much trailing text is held back — comfortably longer than the sentence itself. */
const WINDOW = 160;

export interface TailFilter {
  /** Text that is safe to show now (everything except the held-back tail). */
  push(chunk: string): string;
  /** Release the tail with the sentence removed. */
  finish(): { emit: string; sawBailout: boolean };
}

function stripSentence(text: string): { text: string; found: boolean } {
  // agy writes the sentence last, so only a trailing occurrence is ours to remove. A reply that
  // merely quotes it mid-text is left alone.
  const trimmedEnd = text.replace(/\s+$/u, "");
  const end = trimmedEnd.length;
  const needle = BAILOUT_SENTENCE;
  const index = end - needle.length;
  if (index < 0) return { text, found: false };

  const candidate = normalizeBailoutText(trimmedEnd.slice(Math.max(0, index - 2), end));
  if (!candidate.endsWith(normalizeBailoutText(needle))) return { text, found: false };

  const cleaned = trimmedEnd.slice(0, index).replace(/[\s⚠️!]+$/u, "");
  return { text: cleaned ? cleaned + String.fromCharCode(10) : "", found: true };
}


export function createTailFilter(window = WINDOW): TailFilter {
  let pending = "";
  let sawBailout = false;

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      pending += chunk;
      if (pending.length <= window) return "";
      const out = pending.slice(0, pending.length - window);
      pending = pending.slice(pending.length - window);
      return out;
    },
    finish(): { emit: string; sawBailout: boolean } {
      const { text, found } = stripSentence(pending);
      pending = "";
      if (found) sawBailout = true;
      return { emit: text, sawBailout };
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
