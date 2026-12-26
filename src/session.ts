import {
  AcpConnection,
  type AcpHandlers,
  type PermissionOutcome,
  type PermissionRequest,
  type PromptResult,
  type SessionInfo,
  type SessionUpdate,
} from "./acp-client.ts";
import type { PromptBlock } from "./transcript.ts";
import { activeAccountKey } from "./accounts.ts";
import { allowSpawn, recordSpawn } from "./catalogue.ts";
import { abortGraceMs, summaryTimeoutMs } from "./config.ts";
import { rememberModelsFromSession } from "./models.ts";
import { createReplyStream } from "./reply-stream.ts";

/** UI hooks the Pi extension installs; the provider has no direct UI access. */
export interface PermissionUi {
  ask(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome>;
}

let permissionUi: PermissionUi | undefined;
export function setPermissionUi(ui: PermissionUi | undefined): void {
  permissionUi = ui;
}

/** Where updates of the turn currently streaming go. */
export interface UpdateSink {
  update(update: SessionUpdate): void;
}

const IDLE_MS = 10 * 60_000;

/**
 * One Pi session <-> one agy ACP session. agy keeps the conversation; Pi only sends the
 * newest user message each turn and renders what agy does.
 */
export class AgySession {
  private connection?: AcpConnection;
  private info?: SessionInfo;
  private sink?: UpdateSink;
  private idleTimer?: NodeJS.Timeout;
  private permissionAbort?: AbortController;
  /** Number of Pi conversation messages already reflected in the agy session. */
  syncedLength = 0;
  /** Digest of that prefix, to detect branches and edits. */
  syncedHash = "";
  agySessionId?: string;
  current = { model: "", effort: "", mode: "" };

  readonly key: string;
  private readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly accountKey: string;

  constructor(
    key: string,
    env: Record<string, string | undefined>,
    cwd: string,
    accountKey = activeAccountKey(),
  ) {
    this.key = key;
    this.env = env;
    this.cwd = cwd;
    this.accountKey = accountKey;
  }

  get alive(): boolean {
    return !!this.connection?.alive;
  }

  get agyPid(): number | undefined {
    return this.connection?.pid;
  }

  async open(resumeId?: string): Promise<{ resumed: boolean }> {
    // 门禁：启动 agy 前先确认不在冷却期、也没有超频。拒绝时直接失败并说明原因，不重试。
    const gate = allowSpawn();
    if (!gate.allowed) throw new Error(gate.why ?? "agy 启动被门禁拒绝");
    recordSpawn("session");

    this.connection = new AcpConnection(this.env, this.cwd, {
      onUpdate: (_sessionId, update) => this.sink?.update(update),
      onPermission: (request) => this.askPermission(request),
      onExit: () => {
        this.sink?.update({ sessionUpdate: "_exit" });
        sessions.delete(this.key);
      },
    });
    await this.connection.start();
    if (resumeId) {
      try {
        this.info = await this.connection.loadSession(resumeId, this.cwd);
        this.info.sessionId ??= resumeId;
        this.agySessionId = resumeId;
        this.readCurrent();
        rememberModelsFromSession(this.info.models?.availableModels, this.accountKey);
        return { resumed: true };
      } catch {
        // Fall back to a new session below.
      }
    }
    this.info = await this.connection.newSession(this.cwd);
    // agy answers with an empty catalogue until its OAuth token is ready
    // ("Auth mode is unspecified, skipping fetchAvailableModels"), and model ids are validated
    // against that catalogue — so naming a model too early fails with "Unknown model ID".
    for (let attempt = 0; attempt < 8 && this.availableModels.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      this.info = await this.connection.newSession(this.cwd);
    }
    this.agySessionId = this.info.sessionId;
    this.readCurrent();
    // 会话已经拿到了模型目录，顺手记下来：以后列模型/查登录态都不必再起 agy。
    rememberModelsFromSession(this.info.models?.availableModels, this.accountKey);
    return { resumed: false };
  }

  /** Model ids this agy session may be asked for. Empty means the token was not ready yet. */
  get availableModels(): string[] {
    return this.info?.models?.availableModels?.map((model) => model.modelId) ?? [];
  }

  /** Apply model / effort / mode through ACP config options (only when they changed). */
  async configure(target: { model: string; effort?: string; mode?: string }): Promise<void> {
    const connection = this.requireConnection();
    const id = this.agySessionId!;
    if (target.model && target.model !== this.current.model) {
      await connection.setConfigOption(id, "model", target.model);
      this.current.model = target.model;
    }
    if (target.effort && target.effort !== this.current.effort && this.hasOption("thought_level", target.effort)) {
      await connection.setConfigOption(id, "thought_level", target.effort);
      this.current.effort = target.effort;
    }
    if (target.mode && target.mode !== this.current.mode) {
      await connection.setConfigOption(id, "mode", target.mode);
      this.current.mode = target.mode;
    }
  }

  async prompt(blocks: PromptBlock[], sink: UpdateSink, signal?: AbortSignal): Promise<PromptResult> {
    if (signal?.aborted) return { stopReason: "cancelled" };
    const connection = this.requireConnection();
    clearTimeout(this.idleTimer);
    this.sink = sink;
    let graceTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      this.permissionAbort?.abort();
      connection.cancel(this.agySessionId!);
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          graceTimer = undefined;
          // agy is deadlocked and ignored session/cancel: forcibly stop its process tree
          // so the prompt settles instead of hanging forever.
          this.close();
        }, abortGraceMs());
        graceTimer.unref?.();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await connection.prompt(this.agySessionId!, blocks);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      this.sink = undefined;
      if (this.alive) this.scheduleIdle();
      else clearTimeout(this.idleTimer);
    }
  }

  cancel(): void {
    this.permissionAbort?.abort();
    if (this.connection?.alive && this.agySessionId) {
      this.connection.cancel(this.agySessionId);
    }
  }

  close(): void {
    clearTimeout(this.idleTimer);
    this.permissionAbort?.abort();
    this.connection?.close();
    sessions.delete(this.key);
  }

  modelOptions(): string[] {
    return this.info?.configOptions?.find((option) => option.id === "model")?.options.map((option) => option.value) ?? [];
  }

  private hasOption(id: string, value: string): boolean {
    return !!this.info?.configOptions?.find((option) => option.id === id)?.options.some((option) => option.value === value);
  }

  private readCurrent(): void {
    for (const option of this.info?.configOptions ?? []) {
      if (option.id === "model") this.current.model = option.currentValue;
      if (option.id === "thought_level") this.current.effort = option.currentValue;
      if (option.id === "mode") this.current.mode = option.currentValue;
    }
  }

  private requireConnection(): AcpConnection {
    if (!this.connection?.alive || !this.agySessionId) throw new Error("agy ACP session is not running");
    return this.connection;
  }

  private async askPermission(request: PermissionRequest): Promise<PermissionOutcome> {
    this.sink?.update({ sessionUpdate: "_permission_request", request });
    if (!permissionUi) {
      // No interactive UI (print/json mode): deny rather than auto-approve.
      const reject = request.options.find((option) => option.kind.startsWith("reject"));
      return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
    }
    this.permissionAbort = new AbortController();
    try {
      const outcome = await permissionUi.ask(request, this.permissionAbort.signal);
      this.sink?.update({ sessionUpdate: "_permission_answer", request, outcome });
      return outcome;
    } finally {
      this.permissionAbort = undefined;
    }
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_MS);
    this.idleTimer.unref();
  }
}

const sessionCwds = new Map<string, string>();

/** Remember the working directory associated with one Pi session key. */
export function setSessionCwd(key: string, cwd: string): void {
  const normalizedKey = key.trim();
  const normalizedCwd = cwd.trim();
  if (!normalizedKey || !normalizedCwd) return;
  sessionCwds.set(normalizedKey, normalizedCwd);
}

/** Working directory for a Pi session key, falling back to the current process cwd. */
export function getSessionCwd(key?: string): string {
  if (key !== undefined) {
    const cwd = sessionCwds.get(key) ?? sessionCwds.get(key.trim());
    if (cwd) return cwd;
  }
  return process.cwd();
}

const sessions = new Map<string, AgySession>();
/** agy session ids by Pi session key, kept after a process closes so the conversation can be reloaded. */
const remembered = new Map<
  string,
  { agySessionId: string; syncedLength: number; syncedHash: string; cwd: string; accountKey?: string }
>();

export function getSession(key: string): AgySession | undefined {
  const session = sessions.get(key);
  return session?.alive ? session : undefined;
}

export async function openSession(
  key: string,
  env: Record<string, string | undefined>,
  cwd: string,
  options: { tryResume: boolean; accountKey?: string },
): Promise<{ session: AgySession; resumed: boolean }> {
  sessions.get(key)?.close();
  const targetAccountKey = options.accountKey ?? activeAccountKey();
  const session = new AgySession(key, env, cwd, targetAccountKey);
  const memory = remembered.get(key);
  const resumeId =
    options.tryResume && memory?.cwd === cwd && (!memory.accountKey || memory.accountKey === targetAccountKey)
      ? memory.agySessionId
      : undefined;
  const { resumed } = await session.open(resumeId);
  if (resumed && memory) {
    session.syncedLength = memory.syncedLength;
    session.syncedHash = memory.syncedHash;
  } else {
    session.syncedLength = 0;
    session.syncedHash = "";
    remembered.delete(key);
  }
  sessions.set(key, session);
  return { session, resumed };
}

export function rememberSession(session: AgySession): void {
  if (!session.agySessionId) return;
  remembered.set(session.key, {
    agySessionId: session.agySessionId,
    syncedLength: session.syncedLength,
    syncedHash: session.syncedHash,
    cwd: session.cwd,
    accountKey: session.accountKey,
  });
}

export function forget(key?: string): void {
  if (key === undefined) {
    for (const session of [...sessions.values()]) session.close();
    remembered.clear();
    sessionCwds.clear();
    return;
  }
  sessions.get(key)?.close();
  remembered.delete(key);
  sessionCwds.delete(key);
  sessionCwds.delete(key.trim());
}

export function liveSessions(): AgySession[] {
  return [...sessions.values()].filter((session) => session.alive);
}

const TOOL_BLOCKED_MESSAGE = "Summarization blocked: agy attempted to call a tool";

export interface OneShotPromptParams {
  env: Record<string, string | undefined>;
  cwd: string;
  model: string;
  effort?: string;
  blocks: PromptBlock[];
  signal?: AbortSignal;
  timeoutMs?: number;
  accountKey?: string;
}

/**
 * Run a single prompt in an isolated ephemeral agy process with no tool access and no
 * interaction with the live Pi session map. Used for background summaries.
 */
export async function runOneShotNoToolPrompt(
  params: OneShotPromptParams,
): Promise<{ text: string; stopReason: string; usage?: PromptResult["usage"] }> {
  const gate = allowSpawn();
  if (!gate.allowed) throw new Error(gate.why ?? "agy 启动被门禁拒绝");
  if (params.signal?.aborted) return { text: "", stopReason: "cancelled" };

  const targetAccountKey = params.accountKey ?? activeAccountKey();
  const timeoutMs = params.timeoutMs ?? summaryTimeoutMs();

  let connection: AcpConnection | undefined;
  let sessionId: string | undefined;
  let toolBlocked = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  let rejectFatal!: (error: Error) => void;
  const fatal = new Promise<never>((_, reject) => {
    rejectFatal = reject;
  });
  // Mark as handled even if a fatal condition fires before/after a race consumes it.
  fatal.catch(() => undefined);

  let replyText = "";
  const replyStream = createReplyStream({
    appendText: (delta) => {
      replyText += delta;
    },
    flushAfterMs: 0,
  });

  const handlers: AcpHandlers = {
    onUpdate: (_sessionId, update) => {
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (!toolBlocked) {
          toolBlocked = true;
          rejectFatal(new Error(TOOL_BLOCKED_MESSAGE));
          if (connection?.alive && sessionId) connection.cancel(sessionId);
        }
        return;
      }
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        replyStream.agentText(update.content.text ?? "");
      }
    },
    onPermission: async (request) => {
      const reject = request.options.find((option) => option.kind.startsWith("reject"));
      return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
    },
    onExit: () => undefined,
  };

  try {
    connection = new AcpConnection(params.env, params.cwd, handlers, { skipPermissions: false });
    recordSpawn("summary");

    timeoutTimer = setTimeout(() => {
      rejectFatal(new Error(`agy 摘要超时（${timeoutMs}ms）`));
      if (connection?.alive) connection.close();
    }, timeoutMs);
    timeoutTimer.unref?.();

    onAbort = () => {
      if (!connection?.alive) {
        rejectFatal(new Error("agy 摘要已取消"));
        return;
      }
      if (sessionId) {
        connection.cancel(sessionId);
        if (!graceTimer) {
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            rejectFatal(new Error("agy 摘要取消超时，已强制终止进程"));
            connection?.close();
          }, abortGraceMs());
          graceTimer.unref?.();
        }
        return;
      }
      // Still starting up: no session exists to cancel yet, so stop directly.
      rejectFatal(new Error("agy 摘要已取消"));
      connection.close();
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    await Promise.race([connection.start(), fatal]);

    const openSessionInfo = async (): Promise<SessionInfo> => {
      let info = await connection!.newSession(params.cwd);
      for (let attempt = 0; attempt < 8 && (info.models?.availableModels?.length ?? 0) === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        info = await connection!.newSession(params.cwd);
      }
      return info;
    };
    const info = await Promise.race([openSessionInfo(), fatal]);
    sessionId = info.sessionId;
    if (!sessionId) throw new Error("agy 未返回会话 ID");

    rememberModelsFromSession(info.models?.availableModels, targetAccountKey);

    const availableModels = (info.models?.availableModels ?? [])
      .map((model) => model.modelId)
      .filter((modelId): modelId is string => typeof modelId === "string" && modelId.length > 0);
    if (!availableModels.length) throw new Error("agy 未返回可用模型列表");
    const modelAvailable = availableModels.some(
      (candidate) => candidate === params.model || candidate.startsWith(`${params.model}-`),
    );
    if (!modelAvailable) {
      throw new Error(`模型 ${params.model} 不在 agy 可用模型列表中`);
    }

    const hasOption = (id: string, value: string): boolean =>
      !!info.configOptions?.find((option) => option.id === id)?.options.some((option) => option.value === value);

    await Promise.race([connection.setConfigOption(sessionId, "model", params.model), fatal]);
    if (params.effort && hasOption("thought_level", params.effort)) {
      await Promise.race([connection.setConfigOption(sessionId, "thought_level", params.effort), fatal]);
    }
    if (hasOption("mode", "plan")) {
      await Promise.race([connection.setConfigOption(sessionId, "mode", "plan"), fatal]);
    }

    const result = (await Promise.race([connection.prompt(sessionId, params.blocks), fatal])) as PromptResult;
    if (toolBlocked) throw new Error(TOOL_BLOCKED_MESSAGE);
    const tail = replyStream.finish();
    if (tail.sawBailout && !replyText.trim()) {
      throw new Error(tail.sentence ?? "agy 摘要上游失败（返回兜底错误文案）");
    }
    return { text: replyText, stopReason: result.stopReason, usage: result.usage };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (graceTimer) clearTimeout(graceTimer);
    if (onAbort) params.signal?.removeEventListener("abort", onAbort);
    replyStream.dispose();
    connection?.close();
  }
}
