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
  /** Flush held-back text automatically after this many idle ms (0 disables; default 1500). */
  flushAfterMs?: number;
  /** Called after an idle flush finishes (e.g. to update status while agy waits on a timer). */
  onIdleFlush?: () => void;
}

export interface ReplyStream {
  /** Feed one streamed chunk from agy; anything not safe to show yet is held back. */
  agentText(chunk: string): void;
  /** Release any safe held-back tail immediately (e.g. before a tool call or mid-turn pause). */
  flush(): { emitted: string; sawBailout: boolean; sentence?: string };
  /** End of the turn: release the tail and report whether a failure sentence was found. */
  finish(): { emitted: string; sawBailout: boolean; sentence?: string };
  /** Cancel any pending idle flush timer without emitting. */
  dispose(): void;
}

const DEFAULT_FLUSH_AFTER_MS = 1500;

export function createReplyStream(deps: ReplyStreamDeps): ReplyStream {
  const filter = createTailFilter();
  const flushAfterMs = deps.flushAfterMs ?? DEFAULT_FLUSH_AFTER_MS;
  let idleTimer: NodeJS.Timeout | undefined;
  let flushedBailout: { sentence?: string } | undefined;

  const clearTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const emitChunk = (chunk: string) => {
    if (!chunk) return;
    deps.beforeText?.();
    deps.appendText(chunk);
  };

  const flushNow = () => {
    clearTimer();
    const tail = filter.flush();
    emitChunk(tail.emit);
    if (tail.sawBailout) flushedBailout = { sentence: tail.sentence };
    return { emitted: tail.emit, sawBailout: tail.sawBailout, sentence: tail.sentence };
  };

  const armTimer = () => {
    clearTimer();
    if (flushAfterMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      flushNow();
      deps.onIdleFlush?.();
    }, flushAfterMs);
    idleTimer.unref?.();
  };

  return {
    agentText(chunk: string): void {
      if (!chunk) return;
      emitChunk(filter.push(chunk));
      armTimer();
    },
    flush(): { emitted: string; sawBailout: boolean; sentence?: string } {
      return flushNow();
    },
    finish() {
      clearTimer();
      const tail = filter.finish();
      emitChunk(tail.emit);
      if (tail.sawBailout) return { emitted: tail.emit, sawBailout: true, sentence: tail.sentence };
      if (flushedBailout) {
        const sentence = flushedBailout.sentence;
        flushedBailout = undefined;
        return { emitted: tail.emit, sawBailout: true, sentence };
      }
      return { emitted: tail.emit, sawBailout: false };
    },
    dispose(): void {
      clearTimer();
    },
  };
}