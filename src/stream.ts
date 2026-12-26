import {
  calculateCost,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { AcpToolCall, SessionUpdate } from "./acp-client.ts";
import { type AgySession, forget, getSession, getSessionCwd, openSession, rememberSession, runOneShotNoToolPrompt } from "./session.ts";
import { contentText, historyHash, historyPreamble, splitTurnMessages, turnUserBlocks, userBlocks, type PromptBlock } from "./transcript.ts";
import { buildSafeSummaryPrompt, extractSystemPrompt, getDirectSummarizer, isCacheWarmingProbe, isSummarizationRequest } from "./summarizer.ts";
import { normalizeAgyUsage, preventOuterPiRetry } from "./usage.ts";
import { getMode } from "./mode.ts";
import { activeAccountKey, loadAccounts, resolveActiveAccount } from "./accounts.ts";
import { clearCooldown, startCooldown } from "./catalogue.ts";
import { logEgress } from "./egress-log.ts";
import { ensureEgress, stopInactiveEgress } from "./egress.ts";
import { BAILOUT_SENTENCE, classifyAgyLog, classifyBailoutText, describeAgyFailure, type AgyFailure } from "./upstream-errors.ts";
import { classifyReplyEnd } from "./bailout.ts";
import { createReplyStream } from "./reply-stream.ts";
import { catalogueFailureEvidence } from "./agy-log.ts";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { agyLogDir, autoContinueEnabled as autoContinueOn, autoContinueMax, safetyTimeoutMs as safetyTimeoutFromConfig, summaryTimeoutMs, watchAgyLog } from "./config.ts";

const MODE_ENV = "PI_AGY_MODE";

export interface StatusUi {
  setStatus(key: string, text: string | undefined): void;
}

let statusUi: StatusUi | undefined;
export function setStatusUi(ui: StatusUi | undefined): void {
  statusUi = ui;
}

function isScheduleTool(call: AcpToolCall): boolean {
  const name = (call.name ?? "").trim().toLowerCase();
  const title = (call.title ?? "").trim().toLowerCase();
  return name === "schedule" || title === "run schedule" || /\bschedule\b/u.test(name);
}

function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  return mins >= 60 ? `${(seconds / 3600).toFixed(1).replace(/\.0$/u, "")}h` : `${mins}m`;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_SCHEDULE_GRACE_MS = 5 * 60_000;
const PARTIAL_TEXT_CLIP = 12_000;

function parseDurationTextMs(raw: string): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)/giu;
  for (const m of text.matchAll(re)) {
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    const unit = m[2].toLowerCase();
    matched = true;
    if (unit.startsWith("ms") || unit.startsWith("millisecond")) totalMs += value;
    else if (unit.startsWith("s")) totalMs += value * 1000;
    else if (unit.startsWith("m")) totalMs += value * 60_000;
    else if (unit.startsWith("h")) totalMs += value * 3_600_000;
    else if (unit.startsWith("d")) totalMs += value * 86_400_000;
  }
  return matched && totalMs > 0 ? totalMs : undefined;
}

function parseCronField(field: string, min: number, max: number): Set<number> | undefined {
  const result = new Set<number>();
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return undefined;
    const [rangePart, stepPart] = trimmed.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) return undefined;
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) return undefined;
        start = a;
        end = b;
      } else {
        const n = Number(rangePart);
        if (!Number.isInteger(n) || n < min || n > max) return undefined;
        start = n;
        end = stepPart === undefined ? n : max;
      }
    }
    for (let v = start; v <= end; v += step) result.add(v);
  }
  return result.size ? result : undefined;
}

function nextCronDelayMs(expr: string, nowMs: number): number | undefined {
  const fields = expr.trim().split(/\s+/u);
  if (fields.length !== 5) return undefined;
  const mins = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const doms = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const rawDows = parseCronField(fields[4], 0, 7);
  if (!mins || !hours || !doms || !months || !rawDows) return undefined;
  const dows = new Set<number>();
  for (const d of rawDows) dows.add(d === 7 ? 0 : d);

  const probe = new Date(nowMs);
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);
  const maxSteps = 48 * 60; // scan up to 48 hours ahead
  for (let i = 0; i < maxSteps; i += 1) {
    if (
      months.has(probe.getMonth() + 1) &&
      doms.has(probe.getDate()) &&
      dows.has(probe.getDay()) &&
      hours.has(probe.getHours()) &&
      mins.has(probe.getMinutes())
    ) {
      return Math.max(0, probe.getTime() - nowMs);
    }
    probe.setMinutes(probe.getMinutes() + 1);
  }
  return undefined;
}

/** Extract the explicit wait duration (ms) requested by a `schedule` tool call, if any. */
export function scheduleDurationMs(call: AcpToolCall, nowMs = Date.now()): number | undefined {
  const args = (call.args ?? call.rawInput ?? {}) as Record<string, unknown>;
  const rawSeconds = args.DurationSeconds;
  if (typeof rawSeconds === "number" && Number.isFinite(rawSeconds) && rawSeconds > 0) {
    return rawSeconds * 1000;
  }
  if (typeof rawSeconds === "string" && rawSeconds.trim()) {
    const parsed = Number(rawSeconds);
    if (Number.isFinite(parsed) && parsed > 0) return parsed * 1000;
  }
  for (const item of call.content ?? []) {
    const text = item?.type === "content" ? item.content?.text : item?.text;
    if (typeof text === "string") {
      const m = /Timer:\s*([^,\n]+)/u.exec(text);
      if (m?.[1]) {
        const parsed = parseDurationTextMs(m[1]);
        if (parsed) return parsed;
      }
    }
  }
  if (typeof args.CronExpression === "string" && args.CronExpression.trim()) {
    return nextCronDelayMs(args.CronExpression, nowMs);
  }
  return undefined;
}

/**
 * Effective watchdog delay: at least `idleTimeoutMs`, extended to cover an active `schedule`
 * wait (`scheduledRemaining + grace`) so normal timer waits are never killed prematurely.
 */
export function computeWatchdogDelayMs(params: {
  idleTimeoutMs: number;
  scheduleCompleted: boolean;
  scheduleWakeupAtMs?: number;
  nowMs?: number;
}): number {
  const nowMs = params.nowMs ?? Date.now();
  const base = Math.max(1, params.idleTimeoutMs);
  const graceMs = Math.min(base, MAX_SCHEDULE_GRACE_MS);
  let target = base;
  if (params.scheduleWakeupAtMs !== undefined) {
    const remainingMs = Math.max(0, params.scheduleWakeupAtMs - nowMs);
    target = Math.max(target, remainingMs + graceMs);
  } else if (params.scheduleCompleted) {
    target = Math.max(target, base * 2);
  }
  return Math.min(Math.max(1, Math.round(target)), MAX_TIMEOUT_MS);
}

function scheduleWaitLabel(call: AcpToolCall): string {
  const args = (call.args ?? call.rawInput ?? {}) as Record<string, unknown>;
  if (typeof args.DurationSeconds === "number") {
    const d = formatDurationSeconds(args.DurationSeconds);
    if (d) return `⏰ 等定时唤醒 (${d})`;
  }
  if (typeof args.CronExpression === "string" && args.CronExpression.trim()) {
    return `⏰ 等定时唤醒 (${args.CronExpression.trim()})`;
  }
  for (const item of call.content ?? []) {
    const text = item?.type === "content" ? item.content?.text : item?.text;
    if (typeof text === "string") {
      const m = /Timer:\s*([^,\n]+)/u.exec(text);
      if (m?.[1]) return `⏰ 等定时唤醒 (${m[1].trim()})`;
    }
  }
  return "⏰ 等定时唤醒";
}

/**
 * agy swallows upstream failures: it writes them to its own log and never answers the
 * ACP prompt request. Tail *newly appended* log bytes for this child pid and classify
 * agy's own error text, so the turn fails with the real cause instead of a guess.
 * Disable with PI_AGY_WATCH_LOG=0.
 */
function watchAgyFailures(
  pid: number | undefined,
  onFailure: (failure: AgyFailure) => void,
  onDead?: () => void,
  tailSink?: string[],
): () => void {
  if (!pid || !watchAgyLog()) return () => {};
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let offset = -1; // -1 = not initialized yet; start from current EOF
  let misses = 0;
  const tick = () => {
    if (stopped) return;
    try {
      const logDir = agyLogDir();
      const file = readdirSync(logDir)
        .filter((name) => name.includes(`-${pid}.log`))
        .sort()
        .pop();
      if (!file) {
        if (++misses > 20) {
          stopped = true;
          onDead?.();
          return;
        }
      } else {
        misses = 0;
        const full = join(logDir, file);
        const size = statSync(full).size;
        if (offset < 0) {
          offset = size; // ignore everything logged before this turn
        } else if (size > offset) {
          const buf = Buffer.alloc(size - offset);
          const fd = openSync(full, "r");
          try {
            readSync(fd, buf, 0, buf.length, offset);
          } finally {
            closeSync(fd);
          }
          offset = size;
          const chunk = buf.toString("utf8");
          const failure = classifyAgyLog(chunk);
          if (failure) {
            stopped = true;
            onFailure(failure);
            return;
          }
        }
      }
    } catch {
      // log file unreadable this tick — keep polling
    }
    timer = setTimeout(tick, 1000);
    timer.unref?.();
  };
  timer = setTimeout(tick, 1000);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

function formatWaitZh(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 秒";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  return `${Math.round(ms / 60_000)} 分钟`;
}

/** 超时且没有拿到任何错误行时，原样展示 agy 最近几行日志，如实区分连续无活动时长与本轮总耗时。 */
export function describeTimeout(
  idleMs: number,
  tail: string[],
  options?: { totalMs?: number; hadActivity?: boolean; scheduledWaitMs?: number },
): string {
  const idleText = formatWaitZh(idleMs);
  const totalText =
    options?.totalMs !== undefined ? formatWaitZh(Math.max(options.totalMs, idleMs)) : undefined;
  const scheduleNote =
    options?.scheduledWaitMs && options.scheduledWaitMs > 0
      ? `（含定时等待 ${formatWaitZh(options.scheduledWaitMs)}）`
      : "";
  const head = options?.hadActivity
    ? `agy 已连续 ${idleText} 无任何输出/活动${totalText ? `（本轮总耗时 ${totalText}）` : ""}${scheduleNote}，已中止本轮（agy 未通过 ACP 返回错误，也未写出错误行）。`
    : `agy 已连续 ${idleText} 无任何输出/活动${totalText ? `（本轮总耗时 ${totalText}，尚未收到任何响应）` : ""}${scheduleNote}，已中止本轮（agy 未通过 ACP 返回错误，也未写出错误行）。`;
  const body = tail.length
    ? `\nagy 日志最近 ${tail.length} 行（原样）：\n${tail.join("\n")}`
    : "\n（agy 没有写出任何日志行）";
  return head + body;
}

function clipPartialText(text: string): string {
  if (text.length <= PARTIAL_TEXT_CLIP) return text;
  const headLen = Math.floor(PARTIAL_TEXT_CLIP * 0.35);
  const tailLen = PARTIAL_TEXT_CLIP - headLen;
  const omitted = text.length - headLen - tailLen;
  return `${text.slice(0, headLen)}\n[... ${omitted} more characters omitted ...]\n${text.slice(-tailLen)}`;
}

/** Summarize assistant prose and tool calls already produced in the interrupted turn. */
export function buildPartialProgressSummary(
  outputContent: AssistantMessage["content"],
  tools: ReadonlyMap<string, AcpToolCall>,
): string | undefined {
  const assistantLines: string[] = [];
  for (const block of outputContent) {
    if (block.type !== "text" || !block.text) continue;
    for (const line of block.text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("> ")) continue;
      assistantLines.push(line);
    }
  }
  const toolLines: string[] = [];
  for (const call of tools.values()) {
    const status =
      call.status === "completed"
        ? `completed (${toolOutcome(call)})`
        : call.status === "failed"
          ? "failed"
          : call.status ?? "in_progress";
    toolLines.push(`- ${describeTool(call)} [${status}]`);
  }
  const sections: string[] = [];
  if (assistantLines.length) {
    sections.push(`已产出文本：\n${clipPartialText(assistantLines.join("\n"))}`);
  }
  if (toolLines.length) {
    sections.push(`已执行/进行中的工具调用：\n${toolLines.join("\n")}`);
  }
  return sections.length ? sections.join("\n\n") : undefined;
}

/**
 * Full context replay for `autoContinue` when the agy session had to be rebuilt as a new
 * (or unsynced) session. Never sends a bare "继续" to a blank agy session.
 */
export function buildAutoContinueReplayBlocks(params: {
  cwd: string;
  history: readonly Message[];
  last?: Message;
  turnMessages?: readonly Message[];
  outputContent: AssistantMessage["content"];
  tools: ReadonlyMap<string, AcpToolCall>;
  reason: string;
}): PromptBlock[] {
  const { cwd, history, outputContent, tools, reason } = params;
  const effectiveTurn = params.turnMessages?.length ? params.turnMessages : params.last ? [params.last] : [];
  const turnBlocks = turnUserBlocks(effectiveTurn);
  const blocks: PromptBlock[] = [];
  const header = [
    `当前工作目录（cwd）：${cwd}`,
    "这是中断后重建的新 agy 会话，完整历史与本轮上下文已由 Pi 在下方重放。",
    "严禁扫描或读取其他 ~/.gemini/antigravity-cli/brain 目录来猜测上下文。",
  ].join("\n");
  const fallbackHeader = `${header}\n\n以下是本轮用户的原始消息：`;

  const partialSummary = buildPartialProgressSummary(outputContent, tools);
  const tailParts: string[] = [];
  if (partialSummary) {
    tailParts.push(`本轮中断前已产出的文本与工具摘要：\n<partial_progress>\n${partialSummary}\n</partial_progress>`);
  }
  tailParts.push(
    `继续。上次中断原因：${reason}。请严格在当前工作目录（${cwd}）下，基于上述重放的历史、本轮用户原始消息与中断前已产出进度从断点往下做；不要重复已完成的步骤，不要重述计划，也不要读取其他 ~/.gemini/antigravity-cli/brain 目录。`,
  );
  const tailText = tailParts.join("\n\n");
  const turnChars = turnBlocks.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
  const fixedChars = fallbackHeader.length + turnChars + tailText.length + 16;
  const preambleBudget = Math.max(6_000, 95_000 - fixedChars);
  const preamble = historyPreamble(history, { maxChars: preambleBudget });
  if (preamble) {
    blocks.push({ type: "text", text: `${header}\n\n${preamble}` });
  } else {
    blocks.push({ type: "text", text: fallbackHeader });
  }
  blocks.push(...turnBlocks);
  blocks.push({ type: "text", text: tailText });
  return blocks;
}

/** Last-resort guard against a turn that never settles. Not a failure detector. */
function safetyTimeoutMs(): number {
  return safetyTimeoutFromConfig();
}

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** agy ACP model ids are effort-free (e.g. `gemini-3.8-flash`); effort is a separate option. */
function effortFor(model: Model<any>, reasoning: SimpleStreamOptions["reasoning"]): string | undefined {
  if (!model.reasoning) return undefined;
  const map = model.thinkingLevelMap as Record<string, string | null | undefined> | undefined;
  const slug = map?.[reasoning ?? "off"] ?? map?.low;
  const match = typeof slug === "string" ? /-(low|medium|high|xhigh)$/u.exec(slug) : null;
  return match?.[1];
}

function shortPath(path: string): string {
  return path.replace(/^\/(?=[A-Za-z]:)/u, "").replace(/\\/gu, "/");
}

/** One readable line for a tool call agy ran. */
export function describeTool(call: AcpToolCall): string {
  const args = (call.args ?? call.rawInput ?? {}) as Record<string, unknown>;
  const name = call.name ?? call.kind ?? "tool";
  if (typeof args.CommandLine === "string") return `${name}: \`${args.CommandLine}\``;
  const path = (args.Path ?? args.TargetFile ?? args.AbsolutePath ?? call.locations?.[0]?.path) as string | undefined;
  if (path) return `${name}: ${shortPath(path)}`;
  if (typeof args.Query === "string") return `${name}: ${args.Query}`;
  if (typeof args.Url === "string") return `${name}: ${args.Url}`;
  return call.title ? `${name}: ${call.title}` : name;
}

function toolOutcome(call: AcpToolCall): string {
  const content = call.content ?? [];
  for (const item of content) {
    if (item.type === "diff") {
      const before = String(item.oldText ?? "").split("\n").length;
      const after = String(item.newText ?? "").split("\n").length;
      return item.oldText ? `edited (${before} -> ${after} lines)` : `created (${after} lines)`;
    }
  }
  for (const item of content) {
    const text = item.type === "content" ? item.content?.text : item.text;
    if (typeof text === "string") {
      const match = /Command exited with code (\d+)/u.exec(text);
      if (match) return `exit ${match[1]}`;
    }
  }
  return "done";
}

export function normalizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Upstream capacity: agy retries this forever and the turn looks frozen.
  if (/No capacity available|code 503|\(Unavailable, HTTP 503\)|UNAVAILABLE \(code 503\)/iu.test(message)) {
    const model = /for model ([\w.-]+)/u.exec(message)?.[1];
    return (
      `agy 上游容量不足（503）${model ? `：模型 ${model} 暂无可用容量` : ""}。` +
      `这不是你的配额用完。建议：顶栏换 gemini-3.8-flash 或 claude-sonnet-5-5 后重试；` +
      `高峰时段 gemini-4 系列（Neon/Argon/Hydrogen）更容易撞满。`
    );
  }
  if (/context(?:_| )length|context window|too many (input )?tokens|prompt is too long/iu.test(message)) {
    return `context_length_exceeded: ${message}`;
  }
  return message;
}

/** Which account each Pi session's agy child was started under. */
const accountByKey = new Map<string, string>();

/**
 * A Pi turn is one agy ACP prompt. agy runs its own loop and tools; Pi receives the
 * streamed reply, thinking, and a log of agy's tool calls as text. Pi never runs a tool.
 */
export function streamAgyAcp(
  model: Model<any>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };

  if (isCacheWarmingProbe(context, options)) {
    const errorOutput: AssistantMessage = {
      ...output,
      stopReason: "error",
      errorMessage: "agy-acp does not support 1-token cache warming probes",
    };
    stream.push({ type: "error", reason: "error", error: errorOutput });
    stream.end();
    return stream;
  }

  let activeSession: AgySession | undefined;
  let syncedActiveSession: AgySession | undefined;
  let activeKey: string | undefined;
  let timedOut = false;
  let attemptsUsed = 0;
  /** 最近几行 agy 日志（原样），超时或异常时一并展示，避免"无信息下结论"。 */
  const agyLogTail: string[] = [];
  let lastFailure: AgyFailure | undefined;

  void (async () => {
    try {
      const turnStartedAt = Date.now();
      const env = { ...(options?.env ?? {}) } as Record<string, string | undefined>;
      const key = options?.sessionId ?? `ephemeral-${Date.now()}-${Math.random()}`;

      if (isSummarizationRequest(context, options)) {
        const systemPrompt = extractSystemPrompt(context);
        const userText = context.messages
          .filter((message) => message.role !== "system")
          .map((message) => contentText(message.content as any))
          .filter(Boolean)
          .join("\n\n");
        const emitAborted = () => {
          output.stopReason = "aborted";
          output.errorMessage = "Cancelled";
          stream.push({ type: "error", reason: "aborted", error: output });
          stream.end();
        };
        try {
          const direct = getDirectSummarizer();
          if (direct) {
            let summaryText: string | undefined;
            try {
              summaryText = await direct({ systemPrompt, userText, signal: options?.signal });
            } catch {
              if (options?.signal?.aborted) {
                emitAborted();
                return;
              }
              summaryText = undefined;
            }
            if (options?.signal?.aborted) {
              emitAborted();
              return;
            }
            if (summaryText && summaryText.trim()) {
              stream.push({ type: "start", partial: output });
              output.content.push({ type: "text", text: summaryText });
              stream.push({ type: "text_start", contentIndex: 0, partial: output });
              stream.push({ type: "text_delta", contentIndex: 0, delta: summaryText, partial: output });
              stream.push({ type: "text_end", contentIndex: 0, content: summaryText, partial: output });
              output.stopReason = "stop";
              output.diagnostics = [
                { type: "agy-acp.summary", timestamp: Date.now(), details: { via: "direct-model" } as never },
              ];
              stream.push({ type: "done", reason: "stop", message: output });
              stream.end();
              return;
            }
          }

          const accountsCfg = loadAccounts();
          const active = resolveActiveAccount(accountsCfg);
          const accountKey = activeAccountKey(accountsCfg);
          stopInactiveEgress(active.account?.id);
          const egress = await ensureEgress(active.account);
          if (egress.error && active.account?.proxy?.onFailure !== "ambient") throw new Error(egress.error);
          if (egress.proxy) {
            env.HTTPS_PROXY = egress.proxy;
            env.HTTP_PROXY = egress.proxy;
          }
          const safePrompt = buildSafeSummaryPrompt(systemPrompt, userText);
          const res = await runOneShotNoToolPrompt({
            env,
            cwd: getSessionCwd(key),
            model: model.id,
            effort: effortFor(model, options?.reasoning),
            blocks: [{ type: "text", text: safePrompt }],
            signal: options?.signal,
            timeoutMs: summaryTimeoutMs(),
            accountKey,
          });
          if (options?.signal?.aborted || res.stopReason === "cancelled") {
            emitAborted();
            return;
          }
          if (!res.text.trim() && res.stopReason !== "max_tokens") {
            throw new Error("agy 摘要返回空内容");
          }
          const normalized = normalizeAgyUsage(res.usage ?? {}, {
            llmRounds: 1,
            contextWindow: model.contextWindow,
          });
          output.usage.input = normalized.input;
          output.usage.output = normalized.output;
          output.usage.cacheRead = normalized.cacheRead;
          output.usage.cacheWrite = normalized.cacheWrite;
          output.usage.reasoning = normalized.reasoning;
          output.usage.totalTokens = normalized.totalTokens;
          calculateCost(model, output.usage);
          stream.push({ type: "start", partial: output });
          output.content.push({ type: "text", text: res.text });
          stream.push({ type: "text_start", contentIndex: 0, partial: output });
          stream.push({ type: "text_delta", contentIndex: 0, delta: res.text, partial: output });
          stream.push({ type: "text_end", contentIndex: 0, content: res.text, partial: output });
          output.stopReason = res.stopReason === "max_tokens" ? "length" : "stop";
          output.diagnostics = [
            { type: "agy-acp.summary", timestamp: Date.now(), details: { via: "agy-oneshot-notool" } as never },
          ];
          stream.push({ type: "done", reason: output.stopReason, message: output });
          stream.end();
          return;
        } catch (error) {
          if (options?.signal?.aborted) {
            emitAborted();
            return;
          }
          const reason = preventOuterPiRetry(normalizeError(error));
          output.stopReason = "error";
          output.errorMessage = reason;
          stream.push({ type: "error", reason: "error", error: output });
          stream.end();
          return;
        }
      }

      const messages: Message[] = context.messages.filter((message) => message.role !== "system");
      activeKey = key;
      const cwd = getSessionCwd(key);
      let session = getSession(key);
      const { history, turnMessages } = splitTurnMessages(
        messages,
        session ? { syncedLength: session.syncedLength, syncedHash: session.syncedHash } : undefined,
      );
      if (!turnMessages.length) throw new Error("agy ACP turns must end with a user message");
      const historyKey = historyHash(history);
      const blocks = turnUserBlocks(turnMessages);

      // Continue the agy session only if Pi's history is exactly what agy already has.
      // Account → egress: only this agy child's environment changes.
      const accountsCfg = loadAccounts();
      const active = resolveActiveAccount(accountsCfg);
      const accountKey = activeAccountKey(accountsCfg);
      // agy reads the credential when it starts, and validates model ids against that account's
      // catalogue. Reusing a child across an account switch makes every turn fail with
      // "Unknown model ID", so rebuild the session when the account changes.
      const previousAccount = accountByKey.get(key);
      const accountSwitched = previousAccount !== undefined && previousAccount !== accountKey;
      if (accountSwitched) forget(key);
      accountByKey.set(key, accountKey);
      stopInactiveEgress(active.account?.id);
      const egress = await ensureEgress(active.account);
      if (egress.error && active.account?.proxy?.onFailure !== "ambient") throw new Error(egress.error);
      if (egress.proxy) {
        env.HTTPS_PROXY = egress.proxy;
        env.HTTP_PROXY = egress.proxy;
      }
      logEgress(
        `turn start account=${active.account?.id ?? "none"} proxy=${egress.proxy ?? "ambient"} started=${egress.started}`,
        { accountId: active.account?.id },
      );

      const validateAndConfigureSession = async (targetSession: AgySession): Promise<void> => {
        if (targetSession.accountKey !== accountKey) {
          lastFailure = {
            kind: "auth",
            retryable: false,
            raw: `agy 会话账号不一致（期望 ${accountKey}，实际 ${targetSession.accountKey}）`,
          };
          forget(key);
          throw new Error(describeAgyFailure(lastFailure));
        }
        if (targetSession.availableModels.length === 0) {
          // agy 的模型目录为空 = 登录态尚未就绪，此时任何 model 都会被当成未知。
          const evidence = catalogueFailureEvidence(targetSession.agyPid);
          lastFailure = {
            kind: "network",
            retryable: true,
            raw:
              evidence ??
              "agy 模型目录为空：session/new 返回的 availableModels 是空的（拿不到模型列表）",
          };
          forget(key); // 下次重试要重新起一个 agy 子进程，等它把登录态准备好
          throw new Error(describeAgyFailure(lastFailure));
        }
        // The catalogue lists effort variants (`gemini-4-neon-high`); the config option takes the
        // base id (`gemini-4-neon`), so accept either form.
        const known = targetSession.availableModels.some(
          (available) => available === model.id || available.startsWith(`${model.id}-`),
        );
        if (!known) {
          throw new Error(
            `当前账号没有模型 ${model.id}（agy 目录：${targetSession.availableModels.slice(0, 6).join(", ")}…）。` +
              "换一个模型，或确认 Cockpit 当前账号与你选的模型匹配。",
          );
        }
        await targetSession.configure({
          model: model.id,
          effort: effortFor(model, options?.reasoning),
          mode: getMode(cwd, env),
        });
      };

      session = getSession(key);
      let replay = false;
      if (
        !session ||
        session.syncedLength !== history.length ||
        session.syncedHash !== historyKey ||
        session.cwd !== cwd ||
        session.accountKey !== accountKey
      ) {
        const opened = await openSession(key, env, cwd, { tryResume: true, accountKey });
        session = opened.session;
        const resumedInSync =
          opened.resumed &&
          session.syncedLength === history.length &&
          session.syncedHash === historyKey &&
          session.cwd === cwd &&
          session.accountKey === accountKey;
        if (!resumedInSync) {
          session.syncedLength = 0;
          session.syncedHash = "";
        }
        replay = !resumedInSync && history.length > 0;
      }

      activeSession = session;
      await validateAndConfigureSession(session);

      if (replay) {
        const turnBlocksChars = blocks.reduce(
          (sum, block) => sum + (block.type === "text" ? block.text.length : 0),
          0,
        );
        const preambleBudget = Math.max(8_000, 90_000 - turnBlocksChars);
        const preamble = historyPreamble(history, { maxChars: preambleBudget });
        if (preamble) blocks.unshift({ type: "text", text: preamble });
      }

      options?.signal?.throwIfAborted();
      stream.push({ type: "start", partial: output });

      let text: TextContent | undefined;
      let thinking: ThinkingContent | undefined;
      const tools = new Map<string, AcpToolCall>();
      let scheduleCallId: string | undefined;
      let scheduleCompleted = false;
      let scheduleLabelText = "";
      let scheduleDurationValueMs: number | undefined;
      let scheduleWakeupAtMs: number | undefined;
      let waitStatusActive = false;
      let scheduleWaitTimer: NodeJS.Timeout | undefined;

      const clearScheduleState = () => {
        scheduleCompleted = false;
        scheduleLabelText = "";
        scheduleCallId = undefined;
        scheduleDurationValueMs = undefined;
        scheduleWakeupAtMs = undefined;
      };

      const clearScheduleWaitTimer = () => {
        if (scheduleWaitTimer) {
          clearTimeout(scheduleWaitTimer);
          scheduleWaitTimer = undefined;
        }
      };

      const setWaitStatus = (next: string | undefined) => {
        if (next === undefined && !waitStatusActive) return;
        waitStatusActive = next !== undefined;
        statusUi?.setStatus("agy-wait", next);
      };

      const onAgyActivity = () => {
        clearScheduleWaitTimer();
        if (waitStatusActive) {
          setWaitStatus(undefined);
          clearScheduleState();
        }
      };

      const armScheduleWaitTimer = () => {
        clearScheduleWaitTimer();
        scheduleWaitTimer = setTimeout(() => {
          scheduleWaitTimer = undefined;
          if (scheduleCompleted && scheduleLabelText) setWaitStatus(scheduleLabelText);
        }, 2000);
        scheduleWaitTimer.unref?.();
      };

      const makeReplyStream = () =>
        createReplyStream({
          beforeText: () => {
            if (text && text.text.endsWith(String.fromCharCode(10)) && text.text.trimEnd().split(String.fromCharCode(10)).pop()?.startsWith("> ")) appendText(String.fromCharCode(10));
          },
          // Forward lazily: appendText is declared below this point.
          appendText: (delta: string) => appendText(delta),
          onIdleFlush: () => {
            if (scheduleCompleted && scheduleLabelText) setWaitStatus(scheduleLabelText);
          },
        });

      /** agy 把上游失败当成回复文本交回来（整段，或挂在长回复末尾）；扣住尾部一段再输出。 */
      let replyStream = makeReplyStream();

      const closeText = () => {
        if (!text) return;
        stream.push({ type: "text_end", contentIndex: output.content.indexOf(text), content: text.text, partial: output });
        text = undefined;
      };
      const closeThinking = () => {
        if (!thinking) return;
        stream.push({ type: "thinking_end", contentIndex: output.content.indexOf(thinking), content: thinking.thinking, partial: output });
        thinking = undefined;
      };
      const appendText = (delta: string) => {
        if (!delta) return;
        closeThinking();
        if (!text) {
          text = { type: "text", text: "" };
          output.content.push(text);
          stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
        }
        text.text += delta;
        stream.push({ type: "text_delta", contentIndex: output.content.indexOf(text), delta, partial: output });
      };
      const appendThinking = (delta: string) => {
        if (!delta) return;
        closeText();
        if (!thinking) {
          thinking = { type: "thinking", thinking: "" };
          output.content.push(thinking);
          stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
        }
        thinking.thinking += delta;
        stream.push({ type: "thinking_delta", contentIndex: output.content.indexOf(thinking), delta, partial: output });
      };
      /** agy's tool activity is shown as its own text line so it stays in Pi's transcript. */
      const logLine = (line: string) => {
        const needsBreak = text && !text.text.endsWith("\n") && text.text.length > 0;
        appendText(`${needsBreak ? "\n" : ""}> ${line}\n`);
      };

      // Failures are detected from agy's own error text (watchAgyFailures). The watchdog
      // below is a resettable inactivity guard so active long-running tasks and schedule waits
      // are never killed prematurely while truly stalled turns still abort cleanly.
      let safetyTimer: NodeJS.Timeout | undefined;
      let touchWatchdog: (() => void) | undefined;
      timedOut = false;

      let llmRounds = 1;
      let sawCompletedToolSinceLastStep = false;
      let latestStepContextTokens: number | undefined;
      const noteLlmStep = () => {
        if (sawCompletedToolSinceLastStep) {
          llmRounds += 1;
          sawCompletedToolSinceLastStep = false;
        }
      };

      const recordLiveActivity = () => {
        syncedActiveSession = session;
        if (session.syncedLength === 0 && session.syncedHash === "") {
          session.syncedLength = history.length;
          session.syncedHash = historyKey;
          rememberSession(session);
        }
        touchWatchdog?.();
      };

      const sink = {
        update(update: SessionUpdate) {
          switch (update.sessionUpdate) {
            case "agent_message_chunk": {
              noteLlmStep();
              onAgyActivity();
              recordLiveActivity();
              if (update.content?.type !== "text") break;
              // agy 会把错误文案当回复写回来；过滤在 replyStream 内完成。
              replyStream.agentText(update.content.text ?? "");
              break;
            }
            case "agent_thought_chunk":
              noteLlmStep();
              onAgyActivity();
              recordLiveActivity();
              if (update.content?.type === "text") {
                replyStream.flush();
                appendThinking(update.content.text ?? "");
              }
              break;
            case "tool_call": {
              noteLlmStep();
              onAgyActivity();
              replyStream.flush();
              const call = update as unknown as AcpToolCall;
              tools.set(call.toolCallId, call);
              if (isScheduleTool(call)) {
                scheduleCallId = call.toolCallId;
                scheduleCompleted = false;
                scheduleLabelText = scheduleWaitLabel(call);
                const durationMs = scheduleDurationMs(call);
                scheduleDurationValueMs = durationMs;
                scheduleWakeupAtMs = durationMs ? Date.now() + durationMs : undefined;
              }
              recordLiveActivity();
              logLine(`agy ${describeTool(call)}`);
              break;
            }
            case "tool_call_update": {
              const prev = tools.get(update.toolCallId);
              const incoming = update as unknown as AcpToolCall;
              const call: AcpToolCall = {
                ...prev,
                ...incoming,
                name: incoming.name ?? prev?.name,
                title: incoming.title ?? prev?.title,
                args: incoming.args ?? prev?.args,
                rawInput: incoming.rawInput ?? prev?.rawInput,
              };
              tools.set(call.toolCallId, call);
              if (call.status === "completed" || call.status === "failed") sawCompletedToolSinceLastStep = true;
              if (call.toolCallId === scheduleCallId || isScheduleTool(call)) {
                scheduleCallId = call.toolCallId;
                scheduleLabelText = scheduleWaitLabel(call);
                const durationMs = scheduleDurationMs(call);
                if (durationMs && durationMs > 0) {
                  scheduleDurationValueMs = durationMs;
                  scheduleWakeupAtMs = Date.now() + durationMs;
                }
                if (call.status === "completed") {
                  scheduleCompleted = true;
                  if (scheduleDurationValueMs && scheduleDurationValueMs > 0) {
                    scheduleWakeupAtMs = Date.now() + scheduleDurationValueMs;
                  }
                  armScheduleWaitTimer();
                } else if (call.status === "failed") {
                  clearScheduleState();
                }
              }
              recordLiveActivity();
              if (call.status === "completed") logLine(`  ✓ ${toolOutcome(call)}`);
              if (call.status === "failed") logLine(`  ✗ failed`);
              break;
            }
            case "_permission_request":
              recordLiveActivity();
              break;
            case "_permission_answer": {
              recordLiveActivity();
              const allowed = update.outcome?.outcome === "selected" && /^allow/u.test(
                update.request.options.find((option: any) => option.optionId === update.outcome.optionId)?.kind ?? "",
              );
              logLine(`  ${allowed ? "approved" : "denied"} in Pi`);
              break;
            }
            case "usage_update": {
              if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
                latestStepContextTokens = update.used;
              } else if (
                typeof update.contextTokens === "number" &&
                Number.isFinite(update.contextTokens) &&
                update.contextTokens > 0
              ) {
                latestStepContextTokens = update.contextTokens;
              }
              recordLiveActivity();
              break;
            }
          }
        },
      };

      // One attempt = one ACP prompt guarded by the log watcher and the inactivity watchdog.
      // Auto-continue re-sends the turn when it ends without finishing (upstream hiccup,
      // a gate, an empty reply), so an unattended agent never waits forever.
      const autoContinueEnabled = autoContinueOn();
      const maxAttempts = autoContinueMax();

      const runAttempt = async (promptBlocks: PromptBlock[]) => {
        let rejectFailure: ((error: Error) => void) | undefined;
        const failure = new Promise<never>((_, reject) => {
          rejectFailure = reject;
        });
        const stopWatch = watchAgyFailures(
          session.agyPid,
          (f) => {
            lastFailure = f;
            rejectFailure?.(new Error(describeAgyFailure(f)));
          },
          undefined,
          agyLogTail,
        );
        let rejectSafety: ((error: Error) => void) | undefined;
        const safety = new Promise<never>((_, reject) => {
          rejectSafety = reject;
        });
        const idleTimeoutMs = safetyTimeoutMs();
        let lastActivityAt = Date.now();
        let hadActivity = false;
        let attemptDone = false;
        const armWatchdog = (markActivity: boolean) => {
          if (safetyTimer) {
            clearTimeout(safetyTimer);
            safetyTimer = undefined;
          }
          if (attemptDone) return;
          const now = Date.now();
          if (markActivity) {
            hadActivity = true;
            lastActivityAt = now;
          }
          const delayMs = computeWatchdogDelayMs({
            idleTimeoutMs,
            scheduleCompleted,
            scheduleWakeupAtMs,
            nowMs: now,
          });
          safetyTimer = setTimeout(() => {
            if (attemptDone) return;
            timedOut = true;
            try {
              session.cancel();
            } catch {
              // best effort
            }
            const firedAt = Date.now();
            const idleMs = Math.max(delayMs, firedAt - lastActivityAt);
            const totalMs = firedAt - turnStartedAt;
            rejectSafety?.(
              new Error(
                describeTimeout(idleMs, agyLogTail, {
                  totalMs,
                  hadActivity,
                  scheduledWaitMs:
                    scheduleCompleted || scheduleWakeupAtMs !== undefined ? scheduleDurationValueMs : undefined,
                }),
              ),
            );
          }, delayMs);
          safetyTimer.unref?.();
        };
        touchWatchdog = () => armWatchdog(true);
        armWatchdog(false);
        try {
          return await Promise.race([safety, session.prompt(promptBlocks, sink, options?.signal), failure]);
        } finally {
          attemptDone = true;
          touchWatchdog = undefined;
          if (safetyTimer) {
            clearTimeout(safetyTimer);
            safetyTimer = undefined;
          }
          stopWatch();
          clearScheduleWaitTimer();
          setWaitStatus(undefined);
          clearScheduleState();
          replyStream.dispose();
        }
      };

      let result!: Awaited<ReturnType<typeof session.prompt>>;
      let nextBlocks: PromptBlock[] = blocks;
      for (let attempt = 0; ; attempt++) {
        try {
          result = await runAttempt(nextBlocks);
          const tail = replyStream.finish();
          if (tail.sawBailout) {
            // agy 的兜底文案本身就是一条错误：先按原文判类型（账号停用是不可重试的，重试无用）。
            const classified = tail.sentence ? classifyBailoutText(tail.sentence) : undefined;
            const failure: AgyFailure =
              classified ?? { kind: "network", retryable: true, raw: tail.sentence ?? BAILOUT_SENTENCE };
            if (!failure.retryable) {
              if (failure.kind === "permission") {
                // 账号级拒绝：继续拉起只会加重问题，冷却一段时间再试。
                startCooldown(30 * 60_000, "账号被拒（403 Terms of Service）");
              }
              lastFailure = failure;
              throw new Error(describeAgyFailure(failure));
            }
            const replyText = output.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join(String.fromCharCode(10));
            const end = classifyReplyEnd(replyText);
            if (end === "empty" || end === "unfinished") {
              // 没写出任何结论，或停在 agy 自己的工具输出上：这一轮显然没做完，直接续。
              lastFailure = failure;
              throw new Error(describeAgyFailure(failure));
            }
            if (end === "unclear") {
              // 说不准是否写完：保留正文，如实提示一句。
              logLine("⚠ agy 上游连接中断（它自己的失败提示），本轮回复可能不完整");
            }
            // finished：正文已经讲完，那句只是收尾时多余的一次调用失败，静默丢弃。
          }
          break;
        } catch (error) {
          // Release any safe held-back text before logging or building partial progress summary.
          replyStream.flush();
          const reason = lastFailure ? describeAgyFailure(lastFailure) : normalizeError(error);
          const retryable = !lastFailure || lastFailure.retryable || timedOut;
          if (!autoContinueEnabled || attempt >= maxAttempts || !retryable || options?.signal?.aborted) {
            attemptsUsed = attempt;
            throw error;
          }
          const waitMs = 1200 * (attempt + 1);
          logLine(`⚠️ ${reason}｜自动继续（第 ${attempt + 1}/${maxAttempts} 次，${Math.round(waitMs / 1000)}s 后）`);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          options?.signal?.throwIfAborted();
          lastFailure = undefined;
          timedOut = false;
          replyStream.dispose();
          replyStream = makeReplyStream();
          if (!session.alive) {
            const previousSessionId = session.agySessionId;
            const reopened = await openSession(key, env, cwd, { tryResume: true, accountKey });
            session = reopened.session;
            activeSession = session;
            await validateAndConfigureSession(session);
            const resumedInSync =
              reopened.resumed &&
              session.syncedLength === history.length &&
              session.syncedHash === historyKey &&
              session.cwd === cwd &&
              session.accountKey === accountKey &&
              session.agySessionId === previousSessionId;
            if (!resumedInSync) {
              session.syncedLength = 0;
              session.syncedHash = "";
              replay = true;
              nextBlocks = buildAutoContinueReplayBlocks({
                cwd,
                history,
                turnMessages,
                outputContent: output.content,
                tools,
                reason,
              });
            } else {
              nextBlocks = [
                {
                  type: "text",
                  text: `继续。上次中断原因：${reason}。从断点往下做，不要重复已完成的步骤，也不要重述计划。`,
                },
              ];
            }
          } else {
            nextBlocks = [
              {
                type: "text",
                text: `继续。上次中断原因：${reason}。从断点往下做，不要重复已完成的步骤，也不要重述计划。`,
              },
            ];
          }
        }
      }
      closeThinking();
      // agy sometimes ends a turn after a denied tool without any reply text.
      const replied = output.content.some(
        (block) => block.type === "text" && block.text.split("\n").some((line) => line.trim() && !line.startsWith("> ")),
      );
      if (!replied && result.stopReason === "end_turn") {
        appendText("\n(agy ended the turn without a reply.)");
      }
      if (result.stopReason === "max_tokens") {
        appendText("\n\n---\n⚠️ agy 本轮输出达到单轮长度上限（max_tokens），已保留以上内容；回复「继续」可接着往下做。");
      }
      closeText();

      clearCooldown(); // 这一轮正常结束，说明账号可用
      logEgress(`turn ok account=${active.account?.id ?? "none"} model=${model.id}`, { accountId: active.account?.id });
      const usage = result.usage ?? {};
      const normalizedUsage = normalizeAgyUsage(usage, {
        llmRounds,
        latestStepContextTokens,
        contextWindow: model.contextWindow,
        isError: false,
      });
      output.usage.input = normalizedUsage.input;
      output.usage.output = normalizedUsage.output;
      output.usage.cacheRead = normalizedUsage.cacheRead;
      output.usage.cacheWrite = normalizedUsage.cacheWrite;
      output.usage.reasoning = normalizedUsage.reasoning;
      output.usage.totalTokens = normalizedUsage.totalTokens;
      calculateCost(model, output.usage);
      output.responseId = session.agySessionId;
      output.rawStopReason = result.stopReason;
      output.diagnostics = [
        {
          type: "agy-acp.turn",
          timestamp: Date.now(),
          details: {
            agySession: session.agySessionId,
            replay,
            tools: tools.size,
            rawUsage: result.usage,
            llmRounds,
            latestStepContextTokens,
          } as never,
        },
      ];

      if (result.stopReason === "cancelled") {
        output.stopReason = "aborted";
        output.errorMessage = "Cancelled";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end();
        session.close();
        return;
      }
      output.stopReason = "stop";
      if (result.stopReason === "refusal") {
        output.stopReason = "error";
        output.errorMessage = "The model refused to complete the request";
        throw new Error(output.errorMessage);
      }

      // agy now holds history + this reply; remember where Pi's transcript stands.
      const synced = [...messages, output];
      session.syncedLength = synced.length;
      session.syncedHash = historyHash(synced);
      rememberSession(session);
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      const partial = output.content.some((block) =>
        block.type === "text" ? block.text.trim() !== "" : block.type === "thinking" ? block.thinking.trim() !== "" : false,
      );

      // Cause comes from agy's own error text when available; otherwise the exception.
      const reason = lastFailure ? describeAgyFailure(lastFailure) : normalizeError(error);

      // The turn failed, but agy already produced text: keep it and say why, instead of
      // discarding the work and letting Pi re-run the whole turn.
      if (partial && (lastFailure || timedOut)) {
        try {
          activeSession?.cancel();
        } catch {
          // best effort
        }
        // closeText/appendText live inside the try scope; append the note to the payload instead.
        const note = `\n\n---\n⚠️ ${reason}\n以上为本轮已收到的内容；回复「继续」可从断点往下做。`;
        const tailBlock = [...output.content].reverse().find((block) => block.type === "text");
        if (tailBlock && tailBlock.type === "text") tailBlock.text += note;
        else output.content.push({ type: "text", text: note });
        output.stopReason = "stop";
        output.errorMessage = undefined;
        const synced = [...context.messages.filter((m) => m.role !== "system"), output];
        if (activeSession && activeSession.alive && activeSession === syncedActiveSession) {
          activeSession.syncedLength = synced.length;
          activeSession.syncedHash = historyHash(synced);
          rememberSession(activeSession);
        } else {
          if (activeSession) {
            activeSession.syncedLength = 0;
            activeSession.syncedHash = "";
          }
          if (activeKey) forget(activeKey);
        }
        stream.push({ type: "done", reason: "stop", message: output });
        stream.end();
        return;
      }

      // Never leave the agy child running: it keeps the event loop alive and Pi never exits.
      try {
        activeSession?.cancel();
        activeSession?.close();
      } catch {
        // best effort
      }
      if (activeKey) forget(activeKey);
      const aborted = options?.signal?.aborted === true;
      output.stopReason = aborted ? "aborted" : "error";
      let finalReason = reason;
      if (!aborted && (attemptsUsed > 0 || lastFailure?.retryable === false || timedOut)) {
        finalReason = preventOuterPiRetry(reason, attemptsUsed > 0 ? attemptsUsed : undefined);
      }
      output.errorMessage = finalReason;
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}
