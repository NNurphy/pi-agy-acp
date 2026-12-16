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
import { type AgySession, forget, getSession, openSession, rememberSession } from "./session.ts";
import { historyHash, historyPreamble, userBlocks } from "./transcript.ts";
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
import { agyLogDir, autoContinueEnabled as autoContinueOn, autoContinueMax, safetyTimeoutMs as safetyTimeoutFromConfig, watchAgyLog } from "./config.ts";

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

/** 超时且没有拿到任何错误行时，原样展示 agy 最近几行日志，不猜测原因。 */
function describeTimeout(limitMs: number, tail: string[]): string {
  const waited =
    limitMs < 60_000 ? `${Math.round(limitMs / 1000)} 秒` : `${Math.round(limitMs / 60000)} 分钟`;
  const head = `agy 已 ${waited} 没有返回结果，已中止本轮（agy 未通过 ACP 返回错误，也未写出错误行）。`;
  const body = tail.length
    ? `\nagy 日志最近 ${tail.length} 行（原样）：\n${tail.join("\n")}`
    : "\n（agy 没有写出任何日志行）";
  return head + body;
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

  let activeSession: AgySession | undefined;
  let timedOut = false;
  /** 最近几行 agy 日志（原样），超时或异常时一并展示，避免"无信息下结论"。 */
  const agyLogTail: string[] = [];
  let lastFailure: AgyFailure | undefined;

  void (async () => {
    try {
      const env = { ...(options?.env ?? {}) } as Record<string, string | undefined>;
      const messages: Message[] = context.messages.filter((message) => message.role !== "system");
      const last = messages[messages.length - 1];
      if (last?.role !== "user") throw new Error("agy ACP turns must end with a user message");
      const history = messages.slice(0, -1);
      const key = options?.sessionId ?? `ephemeral-${Date.now()}-${Math.random()}`;
      const cwd = process.cwd();
      const historyKey = historyHash(history);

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

      let session = getSession(key);
      let replay = false;
      if (!session || session.syncedLength !== history.length || session.syncedHash !== historyKey || session.cwd !== cwd) {
        const opened = await openSession(key, env, cwd, { tryResume: true, accountKey });
        session = opened.session;
        const resumedInSync =
          opened.resumed && session.syncedLength === history.length && session.syncedHash === historyKey;
        replay = !resumedInSync && history.length > 0;
      }

      activeSession = session;
      const mode = getMode(cwd, env);
      if (session.availableModels.length === 0) {
        // agy 的模型目录为空 = 登录态尚未就绪，此时任何 model 都会被当成未知。
        const evidence = catalogueFailureEvidence(session.agyPid);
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
      const known = session.availableModels.some(
        (available) => available === model.id || available.startsWith(`${model.id}-`),
      );
      if (!known) {
        throw new Error(
          `当前账号没有模型 ${model.id}（agy 目录：${session.availableModels.slice(0, 6).join(", ")}…）。` +
            "换一个模型，或确认 Cockpit 当前账号与你选的模型匹配。",
        );
      }
      await session.configure({ model: model.id, effort: effortFor(model, options?.reasoning), mode });

      const blocks = userBlocks(last);
      if (replay) {
        const preamble = historyPreamble(history);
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
      let waitStatusActive = false;
      let scheduleWaitTimer: NodeJS.Timeout | undefined;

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
          scheduleCompleted = false;
          scheduleLabelText = "";
          scheduleCallId = undefined;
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

      /** agy 把上游失败当成回复文本交回来（整段，或挂在长回复末尾）；扣住尾部一段再输出。 */
      const replyStream = createReplyStream({
        beforeText: () => {
          if (text && text.text.endsWith(String.fromCharCode(10)) && text.text.trimEnd().split(String.fromCharCode(10)).pop()?.startsWith("> ")) appendText(String.fromCharCode(10));
        },
        // Forward lazily: appendText is declared below this point.
        appendText: (delta: string) => appendText(delta),
        onIdleFlush: () => {
          if (scheduleCompleted && scheduleLabelText) setWaitStatus(scheduleLabelText);
        },
      });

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

      // Failures are detected from agy's own error text (watchAgyFailures). The timer
      // below is only a last-resort guard so a turn can never hang forever.
      let safetyTimer: NodeJS.Timeout | undefined;
      timedOut = false;

      const sink = {
        update(update: SessionUpdate) {
          switch (update.sessionUpdate) {
            case "agent_message_chunk": {
              if (update.content?.type !== "text") break;
              onAgyActivity();
              // agy 会把错误文案当回复写回来；过滤在 replyStream 内完成。
              replyStream.agentText(update.content.text ?? "");
              break;
            }
            case "agent_thought_chunk":
              if (update.content?.type === "text") {
                onAgyActivity();
                replyStream.flush();
                appendThinking(update.content.text ?? "");
              }
              break;
            case "tool_call": {
              onAgyActivity();
              replyStream.flush();
              const call = update as unknown as AcpToolCall;
              tools.set(call.toolCallId, call);
              if (isScheduleTool(call)) {
                scheduleCallId = call.toolCallId;
                scheduleCompleted = false;
                scheduleLabelText = scheduleWaitLabel(call);
              }
              logLine(`agy ${describeTool(call)}`);
              break;
            }
            case "tool_call_update": {
              const call = { ...tools.get(update.toolCallId), ...(update as unknown as AcpToolCall) };
              tools.set(call.toolCallId, call);
              if (call.toolCallId === scheduleCallId || isScheduleTool(call)) {
                scheduleLabelText = scheduleWaitLabel(call);
                if (call.status === "completed") {
                  scheduleCompleted = true;
                  armScheduleWaitTimer();
                } else if (call.status === "failed") {
                  scheduleCompleted = false;
                  scheduleLabelText = "";
                }
              }
              if (call.status === "completed") logLine(`  ✓ ${toolOutcome(call)}`);
              if (call.status === "failed") logLine(`  ✗ failed`);
              break;
            }
            case "_permission_answer": {
              const allowed = update.outcome?.outcome === "selected" && /^allow/u.test(
                update.request.options.find((option: any) => option.optionId === update.outcome.optionId)?.kind ?? "",
              );
              logLine(`  ${allowed ? "approved" : "denied"} in Pi`);
              break;
            }
            case "usage_update":
              break;
          }
        },
      };

      // One attempt = one ACP prompt guarded by the log watcher and the safety timer.
      // Auto-continue re-sends the turn when it ends without finishing (upstream hiccup,
      // a gate, an empty reply), so an unattended agent never waits forever.
      const autoContinueEnabled = autoContinueOn();
      const maxAttempts = autoContinueMax();

      const runAttempt = async (promptBlocks: typeof blocks) => {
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
        const limitMs = safetyTimeoutMs();
        safetyTimer = setTimeout(() => {
          timedOut = true;
          try {
            session.cancel();
          } catch {
            // best effort
          }
          rejectSafety?.(
            new Error(describeTimeout(limitMs, agyLogTail)),
          );
        }, limitMs);
        safetyTimer.unref?.();
        try {
          return await Promise.race([safety, session.prompt(promptBlocks, sink, options?.signal), failure]);
        } finally {
          if (safetyTimer) clearTimeout(safetyTimer);
          stopWatch();
          clearScheduleWaitTimer();
          setWaitStatus(undefined);
          scheduleCompleted = false;
          scheduleLabelText = "";
          scheduleCallId = undefined;
          replyStream.dispose();
        }
      };

      let result!: Awaited<ReturnType<typeof session.prompt>>;
      let nextBlocks: typeof blocks = blocks;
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
          const reason = lastFailure ? describeAgyFailure(lastFailure) : normalizeError(error);
          const retryable = !lastFailure || lastFailure.retryable || timedOut;
          if (!autoContinueEnabled || attempt >= maxAttempts || !retryable || options?.signal?.aborted) throw error;
          const waitMs = 1200 * (attempt + 1);
          logLine(`⚠️ ${reason}｜自动继续（第 ${attempt + 1}/${maxAttempts} 次，${Math.round(waitMs / 1000)}s 后）`);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          lastFailure = undefined;
          timedOut = false;
          if (!session.alive) {
            const reopened = await openSession(key, env, cwd, { tryResume: true });
            session = reopened.session;
            activeSession = session;
            await session.configure({
              model: model.id,
              effort: effortFor(model, options?.reasoning),
              mode: getMode(cwd, env),
            });
          }
          nextBlocks = [
            {
              type: "text",
              text: `继续。上次中断原因：${reason}。从断点往下做，不要重复已完成的步骤，也不要重述计划。`,
            },
          ];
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
      closeText();

      clearCooldown(); // 这一轮正常结束，说明账号可用
      logEgress(`turn ok account=${active.account?.id ?? "none"} model=${model.id}`, { accountId: active.account?.id });
      const usage = result.usage ?? {};
      output.usage.input = usage.inputTokens ?? 0;
      output.usage.output = usage.outputTokens ?? 0;
      output.usage.cacheRead = usage.cachedReadTokens ?? 0;
      output.usage.cacheWrite = usage.cachedWriteTokens ?? 0;
      output.usage.reasoning = usage.thoughtTokens ?? 0;
      output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
      calculateCost(model, output.usage);
      output.responseId = session.agySessionId;
      output.rawStopReason = result.stopReason;
      output.diagnostics = [
        { type: "agy-acp.turn", timestamp: Date.now(), details: { agySession: session.agySessionId, replay, tools: tools.size } as never },
      ];

      if (result.stopReason === "cancelled") {
        output.stopReason = "aborted";
        output.errorMessage = "Cancelled";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end();
        session.close();
        return;
      }
      output.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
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
        if (activeSession) {
          activeSession.syncedLength = synced.length;
          activeSession.syncedHash = historyHash(synced);
          rememberSession(activeSession);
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
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = reason;
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}
