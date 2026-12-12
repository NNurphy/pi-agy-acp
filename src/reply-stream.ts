/**
 * Turns agy's `agent_message_chunk` text into what the user should see.
 *
 * This exists because agy writes its own error sentences into the reply. The filtering used to live
 * inline in the stream switch, where nothing exercised it end to end — the filter was created but
 * never fed, so the guarantee was silently dead. Keeping the wiring here makes it testable without
 * running agy.
 */
import { createTailFilter } from "./bailout.ts";

export interface ReplyStreamDeps {
  /** Called before any text is appended (stream uses it to separate from a tool line). */
  beforeText?: () => void;
  appendText(delta: string): void;
}

export interface ReplyStream {
  /** Feed one streamed chunk from agy; anything not safe to show yet is held back. */
  agentText(chunk: string): void;
  /** End of the turn: release the tail and report whether a failure sentence was found. */
  finish(): { emitted: string; sawBailout: boolean; sentence?: string };
}

export function createReplyStream(deps: ReplyStreamDeps): ReplyStream {
  const filter = createTailFilter();

  return {
    agentText(chunk: string): void {
      const ready = filter.push(chunk);
      if (!ready) return;
      deps.beforeText?.();
      deps.appendText(ready);
    },
    finish() {
      const tail = filter.finish();
      if (tail.emit) {
        deps.beforeText?.();
        deps.appendText(tail.emit);
      }
      return { emitted: tail.emit, sawBailout: tail.sawBailout, sentence: tail.sentence };
    },
  };
}