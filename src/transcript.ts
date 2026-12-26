import { createHash } from "node:crypto";
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";

const REPLAY_RESULT_LIMIT = 20_000;

export type PromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export function contentText(content: string | readonly (TextContent | ImageContent)[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => (block.type === "text" ? block.text : "[image]"))
    .filter(Boolean)
    .join("\n");
}

function canonical(message: Message): unknown {
  switch (message.role) {
    case "user":
      return { r: "u", c: contentText(message.content) };
    case "assistant":
      return {
        r: "a",
        c: (message as AssistantMessage).content.flatMap((block): unknown[] => {
          if (block.type === "text") return block.text ? [{ t: block.text }] : [];
          if (block.type === "toolCall") return [{ id: block.id, n: block.name, a: block.arguments }];
          return [];
        }),
      };
    case "toolResult": {
      const result = message as ToolResultMessage;
      return { r: "t", id: result.toolCallId, c: contentText(result.content), e: result.isError };
    }
    default:
      return { r: "s" };
  }
}

/** Stable digest of a conversation prefix, ignoring timestamps, usage, and thinking. */
export function historyHash(messages: readonly Message[]): string {
  const hash = createHash("sha256");
  for (const message of messages) hash.update(`${JSON.stringify(canonical(message))}\n`);
  return hash.digest("hex");
}

/** The newest user message as ACP prompt blocks (text and images). */
export function userBlocks(message: Message): PromptBlock[] {
  if (message.role !== "user") return [];
  if (typeof message.content === "string") return [{ type: "text", text: message.content }];
  const blocks: PromptBlock[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
    if (block.type === "image") blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}

function clip(text: string): string {
  if (text.length <= REPLAY_RESULT_LIMIT) return text;
  return `${text.slice(0, REPLAY_RESULT_LIMIT)}\n[... ${text.length - REPLAY_RESULT_LIMIT} more characters omitted]`;
}

/**
 * Split non-system conversation messages into already-synced history and the current turn's
 * trailing user messages. When the session's synced prefix still matches Pi's conversation,
 * only messages appended after it are treated as the current turn (injected context messages
 * may precede the real user message). Otherwise scan backwards for the contiguous trailing
 * user messages.
 */
export function splitTurnMessages(
  messages: readonly Message[],
  synced?: { syncedLength: number; syncedHash: string },
): { history: Message[]; turnMessages: Message[] } {
  const nonSystem = messages.filter((message) => message.role !== "system");
  if (
    synced &&
    synced.syncedLength > 0 &&
    synced.syncedLength < nonSystem.length &&
    historyHash(nonSystem.slice(0, synced.syncedLength)) === synced.syncedHash &&
    nonSystem.slice(synced.syncedLength).every((message) => message.role === "user")
  ) {
    return {
      history: nonSystem.slice(0, synced.syncedLength),
      turnMessages: nonSystem.slice(synced.syncedLength),
    };
  }
  let start = nonSystem.length;
  while (start > 0 && nonSystem[start - 1].role === "user") start -= 1;
  return {
    history: nonSystem.slice(0, start),
    turnMessages: nonSystem.slice(start),
  };
}

/**
 * True when a user message is only an injected XML-like context block (Helios memory map,
 * Archon project anchor, system reminder, etc.), with no images and no text outside the tag.
 */
export function isInjectedContextMessage(message: Message): boolean {
  if (message.role !== "user") return false;
  let text: string;
  if (typeof message.content === "string") {
    text = message.content;
  } else {
    if (message.content.some((block) => block.type === "image")) return false;
    text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith("<") || !trimmed.endsWith(">")) return false;
  const open = /^<([a-z][a-z0-9_-]*)(?:\s[^>]*)?>/iu.exec(trimmed);
  if (!open) return false;
  const root = open[1].toLowerCase();
  const tagRe = /<(\/?)([a-z][a-z0-9_-]*)(?:\s[^>]*)?(\/?)>/giu;
  let depth = 0;
  let sawRootOpen = false;
  for (const match of trimmed.matchAll(tagRe)) {
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    const selfClosing = match[3] === "/";
    if (name !== root) continue;
    if (selfClosing) continue;
    if (!closing) {
      sawRootOpen = true;
      depth += 1;
      continue;
    }
    depth -= 1;
    if (depth < 0) return false;
    if (depth === 0) {
      const end = (match.index ?? 0) + match[0].length;
      return sawRootOpen && end === trimmed.length;
    }
  }
  return false;
}

/**
 * Prompt blocks for the current turn's user messages. Injected context blocks are emitted
 * first as text; real user messages come last with all text and image blocks preserved.
 */
export function turnUserBlocks(turnMessages: readonly Message[]): PromptBlock[] {
  if (!turnMessages.length) return [];
  if (turnMessages.length === 1) return userBlocks(turnMessages[0]);
  const injected = turnMessages.filter((message) => isInjectedContextMessage(message));
  const real = turnMessages.filter((message) => !isInjectedContextMessage(message));
  if (!real.length) {
    const blocks: PromptBlock[] = [];
    for (const message of injected) blocks.push(...userBlocks(message));
    return blocks;
  }
  const blocks: PromptBlock[] = [];
  if (injected.length) {
    const texts = injected
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
      )
      .map((value) => value.trim())
      .filter(Boolean);
    if (texts.length) blocks.push({ type: "text", text: texts.join("\n\n---\n\n") });
  }
  for (const message of real) blocks.push(...userBlocks(message));
  return blocks;
}

const DEFAULT_HISTORY_MAX_CHARS = 85_000;
const EARLIEST_EXCERPT_LIMIT = 1_500;

function renderHistoryEntry(message: Message): string {
  if (message.role === "user") return `## User\n${contentText(message.content)}`;
  if (message.role === "assistant") {
    const parts: string[] = [];
    for (const block of (message as AssistantMessage).content) {
      if (block.type === "text" && block.text.trim()) parts.push(`## Assistant\n${block.text}`);
      if (block.type === "toolCall") parts.push(`## Assistant called \`${block.name}\`\n${JSON.stringify(block.arguments)}`);
    }
    return parts.join("\n\n");
  }
  if (message.role === "toolResult") {
    const result = message as ToolResultMessage;
    return `## Tool ${result.isError ? "error" : "result"} for \`${result.toolName}\`\n${clip(contentText(result.content))}`;
  }
  return "";
}

function clipHistoryEntry(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const note = `\n[... ${text.length} characters clipped to stay within agy input budget ...]`;
  if (max <= note.length + 8) return text.slice(0, max);
  return text.slice(0, max - note.length) + note;
}

/**
 * Earlier Pi history as text, for a new agy session (first use in a session that already has
 * history, a branch, or an edit). agy cannot import structured history over ACP.
 */
export function historyPreamble(history: readonly Message[], options?: { maxChars?: number }): string | undefined {
  const maxChars =
    options?.maxChars !== undefined && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : DEFAULT_HISTORY_MAX_CHARS;
  const conversation = history.filter((message) => message.role !== "system");
  if (!conversation.length) return undefined;
  const intro = [
    "Earlier conversation, replayed by Pi because this is a new agy session. Treat it as real history;",
    "tool calls in it already ran and their results are shown.",
    "<transcript>",
  ].join("\n\n");
  const outro = "</transcript>\n\nLatest user message follows.";
  const entries: string[] = [];
  let earliestUserText: string | undefined;
  for (const message of conversation) {
    if (earliestUserText === undefined && message.role === "user") {
      earliestUserText = contentText(message.content);
    }
    const rendered = renderHistoryEntry(message);
    if (rendered) entries.push(rendered);
  }
  const full = entries.length ? `${intro}\n\n${entries.join("\n\n")}\n\n${outro}` : `${intro}\n\n${outro}`;
  if (full.length <= maxChars) return full;

  const markerFor = (count: number) => `[... ${count} earlier messages omitted to stay within agy input budget ...]`;
  const maxMarkerLen = markerFor(entries.length).length;
  const wrapperLen = intro.length + outro.length + 4;
  const bodyBudget = maxChars - wrapperLen;
  if (bodyBudget <= 0 || !entries.length) {
    const framed = `${intro}\n\n${outro}`;
    return framed.length <= maxChars ? framed : framed.slice(0, maxChars);
  }
  const minKeep = Math.min(200, Math.max(20, Math.floor(bodyBudget / 4)));
  const perEntryCap = Math.max(2_000, Math.floor(bodyBudget * 0.5));
  const excerptHeader = "## Earliest user message (excerpt)\n";
  const excerptReserve = Math.min(
    excerptHeader.length + EARLIEST_EXCERPT_LIMIT,
    Math.max(0, Math.floor(bodyBudget * 0.35)),
  );
  let remaining = bodyBudget - maxMarkerLen - excerptReserve - 4;
  if (remaining < 0) remaining = Math.max(0, bodyBudget - maxMarkerLen - 4);
  if (remaining < 0) remaining = bodyBudget;
  const keptReverse: { raw: string; text: string }[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const sep = keptReverse.length ? 2 : 0;
    const avail = remaining - sep;
    if (avail <= 0) break;
    if (avail < minKeep && keptReverse.length > 0) break;
    const raw = entries[i];
    const cap = i > 0 ? Math.min(avail, perEntryCap) : avail;
    const piece = clipHistoryEntry(raw, Math.max(0, cap));
    if (!piece) break;
    keptReverse.push({ raw, text: piece });
    remaining -= sep + piece.length;
  }
  if (!keptReverse.length) {
    const raw = entries[entries.length - 1];
    const piece = clipHistoryEntry(raw, Math.max(0, bodyBudget - maxMarkerLen - 4));
    if (piece) keptReverse.push({ raw, text: piece });
  }
  const kept = keptReverse.reverse();
  let omittedCount = entries.length - kept.length;
  const assemble = (withExcerpt: string | undefined): string => {
    const bodyParts: string[] = [];
    if (withExcerpt) bodyParts.push(`## Earliest user message (excerpt)\n${withExcerpt}`);
    if (omittedCount > 0) bodyParts.push(markerFor(omittedCount));
    for (const item of kept) bodyParts.push(item.text);
    return `${intro}\n\n${bodyParts.join("\n\n")}\n\n${outro}`;
  };
  let out = assemble(undefined);
  let excerpt: string | undefined;
  if (omittedCount > 0 && earliestUserText) {
    const availForExcerpt = maxChars - out.length - 2 - excerptHeader.length;
    if (availForExcerpt > 0) {
      const limit = Math.min(EARLIEST_EXCERPT_LIMIT, availForExcerpt);
      if (limit > 0) {
        excerpt =
          earliestUserText.length <= limit
            ? earliestUserText
            : `${earliestUserText.slice(0, Math.max(0, limit - 1))}…`;
        if (excerpt.length > limit) excerpt = excerpt.slice(0, limit);
        out = assemble(excerpt);
      }
    }
  }
  if (out.length < maxChars) {
    for (const item of keptReverse) {
      if (out.length >= maxChars) break;
      if (item.text.length >= item.raw.length) continue;
      const desiredMax = item.text.length + (maxChars - out.length);
      const grown = clipHistoryEntry(item.raw, desiredMax);
      if (grown.length > item.text.length) {
        item.text = grown;
        out = assemble(excerpt);
      }
    }
  }
  if (out.length > maxChars) {
    while (out.length > maxChars && kept.length > 0) {
      const oldest = kept[0];
      const over = out.length - maxChars;
      if (oldest.text.length > over + 20) {
        oldest.text = clipHistoryEntry(oldest.raw, oldest.text.length - over);
      } else {
        kept.shift();
        omittedCount += 1;
      }
      out = assemble(excerpt);
    }
    if (out.length > maxChars && excerpt) {
      excerpt = undefined;
      out = assemble(undefined);
    }
    if (out.length > maxChars) {
      const framed = `${intro}\n\n${outro}`;
      out = framed.length <= maxChars ? framed : framed.slice(0, maxChars);
    }
  }
  return out;
}
