import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@earendil-works/pi-ai") {
    return { shortCircuit: true, url: "mock:pi-ai" };
  }
  if (specifier === "node:child_process" && context.parentURL?.includes("/src/acp-client.ts")) {
    return { shortCircuit: true, url: "mock:child_process" };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === "mock:child_process") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`
        import { spawn as realSpawn } from "node:child_process";
        export function spawn(cmd, args, opts) {
          if (cmd && cmd.endsWith(".mjs")) return realSpawn(process.execPath, [cmd, ...(args ?? [])], opts);
          return realSpawn(cmd, args, opts);
        }
      \`,
    };
  }
  if (url === "mock:pi-ai") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`
        export function calculateCost() {}
        export function createAssistantMessageEventStream() {
          const events = [];
          const waiters = [];
          let ended = false;
          const notify = () => {
            while (waiters.length && (events.length || ended)) {
              const resolve = waiters.shift();
              resolve();
            }
          };
          return {
            push(event) {
              events.push(event);
              notify();
            },
            end() {
              ended = true;
              notify();
            },
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (!events.length && !ended) {
                    await new Promise((resolve) => waiters.push(resolve));
                  }
                  if (events.length) return { value: events.shift(), done: false };
                  return { value: undefined, done: true };
                },
              };
            },
          };
        }
      \`,
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

const {
  buildAutoContinueReplayBlocks,
  computeWatchdogDelayMs,
  describeTimeout,
  scheduleDurationMs,
  streamAgyAcp,
} = await import("../src/stream.ts");
const { forget, getSession, setPermissionUi } = await import("../src/session.ts");
const { spawnLedger } = await import("../src/catalogue.ts");

const TEST_MODEL = {
  id: "gemini-4-neon",
  api: "agy-acp",
  provider: "agy-acp",
  reasoning: true,
  thinkingLevelMap: { low: "gemini-4-neon-low", high: "gemini-4-neon-high" },
};

function makeFakeAgyScript(dir) {
  const scriptPath = join(dir, "fake-agy-stream.mjs");
  const counterFile = join(dir, "spawn-count.txt");
  const logFile = join(dir, "acp-events.jsonl");
  writeFileSync(counterFile, "0", "utf8");

  writeFileSync(
    scriptPath,
    `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const counterFile = ${JSON.stringify(counterFile)};
const logFile = ${JSON.stringify(logFile)};
const scenario = process.env.FAKE_SCENARIO || "normal";

const spawnIndex = Number(readFileSync(counterFile, "utf8").trim() || "0") + 1;
writeFileSync(counterFile, String(spawnIndex), "utf8");
const sessionId = \`fake-session-\${spawnIndex}\`;

const log = (entry) => appendFileSync(logFile, JSON.stringify({ spawnIndex, sessionId, ...entry }) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyErr = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
const emitUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const availableModels =
  scenario === "reopen-empty-models" && spawnIndex >= 2
    ? []
    : scenario === "reopen-wrong-model" && spawnIndex >= 2
      ? [{ modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" }]
      : [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }];

let reqId = 1000;
let pendingPermissionResolve;

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to our permission request
  if (msg.id !== undefined && msg.method === undefined && pendingPermissionResolve) {
    const fn = pendingPermissionResolve;
    pendingPermissionResolve = undefined;
    fn(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (msg.method === "session/load") {
    log({ event: "session/load", params: msg.params });
    return replyErr(msg.id, "session not found");
  }
  if (msg.method === "session/new") {
    log({ event: "session/new", params: msg.params });
    return reply(msg.id, {
      sessionId,
      models: { availableModels },
      configOptions: [
        { id: "model", name: "Model", type: "select", currentValue: "", options: [{ value: "gemini-4-neon", name: "Neon" }] },
        { id: "thought_level", name: "Effort", type: "select", currentValue: "", options: [{ value: "high", name: "High" }] },
        { id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
      ],
    });
  }
  if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
    return reply(msg.id, {});
  }
  if (msg.method === "session/cancel") {
    log({ event: "session/cancel", params: msg.params });
    return;
  }
  if (msg.method === "session/prompt") {
    log({ event: "session/prompt", prompt: msg.params?.prompt });

    if (scenario === "autocontinue-reopen" || scenario === "reopen-empty-models" || scenario === "reopen-wrong-model") {
      if (spawnIndex === 1) {
        emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "已加载 stock-quant 数据集，准备执行回测。" },
        });
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "run_command",
          args: { CommandLine: "python backtest.py --year 2025" },
        });
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "text", text: "Command exited with code 0" }],
        });
        setTimeout(() => process.exit(1), 30);
        return;
      }
      emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "回测完成：年化收益 18.2%。" },
      });
      return reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 40 } });
    }

    if (scenario === "active-stream-exceeds-timeout") {
      const steps = [
        () => emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking step 1" } }),
        () => emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一段输出。" } }),
        () => emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-a", name: "read_file", args: { Path: "a.ts" } }),
        () => emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-a", status: "completed" }),
        () => emitUpdate({ sessionUpdate: "usage_update", usage: { inputTokens: 10 } }),
        () => {
          const permId = ++reqId;
          pendingPermissionResolve = () => {};
          send({
            jsonrpc: "2.0",
            id: permId,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: { toolCallId: "tc-p", name: "run_command", args: { CommandLine: "echo ok" } },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            },
          });
        },
        () => emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "全部完成。" } }),
      ];
      let idx = 0;
      const tick = () => {
        if (idx < steps.length) {
          steps[idx++]();
          setTimeout(tick, 95);
        } else {
          reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 30 } });
        }
      };
      setTimeout(tick, 95);
      return;
    }

    if (scenario === "stall-after-activity") {
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "先输出一点内容" } });
      setTimeout(() => {
        emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "，继续输出" } });
      }, 100);
      setTimeout(() => {
        emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "，然后静默卡住。" } });
      }, 200);
      // Intentionally never reply to session/prompt.
      return;
    }

    if (scenario === "schedule-wait") {
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "sched-1",
        name: "schedule",
        args: { DurationSeconds: 0.6 },
      });
      setTimeout(() => {
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-1",
          status: "completed",
          content: [{ type: "text", text: "Timer: 0.6s" }],
        });
        emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "已设好定时唤醒，等待触发。" },
        });
        // Stay completely silent for 460ms (> 220ms PI_AGY_SAFETY_TIMEOUT), then wake up.
        setTimeout(() => {
          emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "闹钟触发，任务继续完成。" },
          });
          reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 25 } });
        }, 460);
      }, 40);
      return;
    }

    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    return reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } });
  }
  if (msg.id !== undefined) reply(msg.id, {});
});
`,
    "utf8",
  );
  return { scriptPath, logFile };
}

function withIsolatedEnv(extra, fn) {
  const dir = mkdtempSync(join(tmpdir(), "agy-stream-test-"));
  const { scriptPath, logFile } = makeFakeAgyScript(dir);
  const accountsFile = join(dir, "pi-agy-acp-accounts.json");
  const cockpitFile = join(dir, "current_account.json");
  writeFileSync(accountsFile, JSON.stringify({ version: 1, accountSource: "auto", accounts: [] }) + "\n", "utf8");
  writeFileSync(cockpitFile, JSON.stringify({ email: "test@example.com" }) + "\n", "utf8");

  const overrides = {
    PI_AGY_STATE_DIR: dir,
    PI_AGY_ACCOUNTS_FILE: accountsFile,
    PI_AGY_ACCOUNT_SOURCE_FILE: cockpitFile,
    PI_AGY_COMMAND: scriptPath,
    PI_AGY_WATCH_LOG: "0",
    PI_AGY_AUTO_CONTINUE: "1",
    PI_AGY_AUTO_CONTINUE_MAX: "2",
    PI_AGY_SAFETY_TIMEOUT: "30",
    ...extra,
  };
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const cleanup = () => {
    forget();
    setPermissionUi(undefined);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return Promise.resolve()
    .then(() => fn({ dir, logFile }))
    .finally(cleanup);
}

async function drainStream(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function readAcpLog(logFile) {
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("BUG 1: autoContinue replays full history, user message, partial progress, and cwd when reopened session is not resumed", async () => {
  await withIsolatedEnv({ FAKE_SCENARIO: "autocontinue-reopen" }, async ({ logFile }) => {
    const sessionId = `pi-bug1-${Date.now()}`;
    const history = [
      { role: "user", content: "在 stock-quant 项目里准备 2025 回测配置" },
      { role: "assistant", content: [{ type: "text", text: "已准备好 stock-quant 回测配置。" }] },
    ];
    const currentUser = { role: "user", content: "运行 2025 回测并输出年化收益指标" };

    const events = await drainStream(
      streamAgyAcp(TEST_MODEL, { messages: [...history, currentUser] }, { sessionId, reasoning: "high" }),
    );
    const done = events.find((e) => e.type === "done");
    assert.ok(done, `expected done event, got: ${JSON.stringify(events.map((e) => e.type))}`);
    assert.equal(done.reason, "stop");

    const entries = readAcpLog(logFile);
    const prompts = entries.filter((e) => e.event === "session/prompt");
    assert.equal(prompts.length, 2, "should have initial prompt + autoContinue prompt");
    const replayPromptText = prompts[1].prompt
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");

    // Must never send a bare "继续" to a brand-new session.
    assert.ok(replayPromptText.includes("<transcript>"), "must replay earlier Pi history");
    assert.ok(replayPromptText.includes("在 stock-quant 项目里准备 2025 回测配置"), "must include earlier user turn");
    assert.ok(replayPromptText.includes("已准备好 stock-quant 回测配置"), "must include earlier assistant turn");
    assert.ok(replayPromptText.includes("运行 2025 回测并输出年化收益指标"), "must include current turn user message");
    assert.ok(replayPromptText.includes("已加载 stock-quant 数据集"), "must include interrupted partial text");
    assert.ok(replayPromptText.includes("python backtest.py --year 2025"), "must include interrupted tool call summary");
    assert.ok(replayPromptText.includes(process.cwd()), "must explicitly declare current cwd");
    assert.ok(
      replayPromptText.includes(".gemini/antigravity-cli/brain"),
      "must forbid scanning other brain directories",
    );

    // Synced state after recovery: Turn 2 reuses the recovered session without spawning again or replaying history.
    const liveSession = getSession(sessionId);
    assert.ok(liveSession?.alive, "recovered session should remain alive and tracked");
    const spawnsBeforeTurn2 = spawnLedger().spawned;
    const turn2Events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [...history, currentUser, done.message, { role: "user", content: "把夏普比率也算一下" }] },
        { sessionId, reasoning: "high" },
      ),
    );
    assert.ok(turn2Events.some((e) => e.type === "done"));
    assert.equal(spawnLedger().spawned, spawnsBeforeTurn2, "synced next turn must not respawn agy");
    const promptsAfterTurn2 = readAcpLog(logFile).filter((e) => e.event === "session/prompt");
    assert.equal(promptsAfterTurn2.length, 3);
    assert.equal(promptsAfterTurn2[2].spawnIndex, 2, "turn 2 must reuse recovered session");
    const turn2Text = promptsAfterTurn2[2].prompt.map((b) => b.text).join("\n");
    assert.ok(!turn2Text.includes("<transcript>"), "synced turn 2 should not replay history");
    assert.ok(turn2Text.includes("把夏普比率也算一下"));
  });
});

test("BUG 1: autoContinue validates availableModels on reopened session and never marks an unready session synced", async () => {
  await withIsolatedEnv({ FAKE_SCENARIO: "reopen-empty-models" }, async ({ logFile }) => {
    const sessionId = `pi-bug1-empty-${Date.now()}`;
    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [{ role: "user", content: "执行回测" }] },
        { sessionId, reasoning: "high" },
      ),
    );
    // Partial output from attempt 0 is preserved with a warning note, not discarded.
    const done = events.find((e) => e.type === "done");
    assert.ok(done, "partial output should still resolve cleanly with warning");
    const combined = done.message.content.map((b) => b.text ?? "").join("\n");
    assert.ok(combined.includes("已加载 stock-quant 数据集"));
    assert.ok(combined.includes("模型目录为空") || combined.includes("availableModels"), combined);

    // No prompt may be sent to the empty-catalogue reopened session, and it must be forgotten.
    const prompts = readAcpLog(logFile).filter((e) => e.event === "session/prompt");
    assert.equal(prompts.length, 1, "must not send prompt to reopened session with empty availableModels");
    assert.equal(getSession(sessionId), undefined, "broken reopened session must not stay cached as synced");
  });
});

test("BUG 1: autoContinue rejects reopened session whose availableModels does not include requested model", async () => {
  await withIsolatedEnv({ FAKE_SCENARIO: "reopen-wrong-model" }, async ({ logFile }) => {
    const sessionId = `pi-bug1-wrong-model-${Date.now()}`;
    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [{ role: "user", content: "执行回测" }] },
        { sessionId, reasoning: "high" },
      ),
    );
    const err = events.find((e) => e.type === "error");
    assert.ok(err, `expected error when reopened account lacks requested model, got: ${JSON.stringify(events.map((e) => e.type))}`);
    assert.ok(err.error.errorMessage.includes("当前账号没有模型 gemini-4-neon"), err.error.errorMessage);
    const prompts = readAcpLog(logFile).filter((e) => e.event === "session/prompt");
    assert.equal(prompts.length, 1, "must not prompt reopened session missing the model");
  });
});

test("BUG 2: inactivity watchdog resets on chunks, thoughts, tool calls, updates, permission answers, and usage_update", async () => {
  await withIsolatedEnv(
    {
      FAKE_SCENARIO: "active-stream-exceeds-timeout",
      PI_AGY_SAFETY_TIMEOUT: "0.28",
      PI_AGY_AUTO_CONTINUE: "0",
    },
    async () => {
      setPermissionUi({
        async ask(request) {
          return { outcome: "selected", optionId: request.options[0].optionId };
        },
      });
      const started = Date.now();
      const events = await drainStream(
        streamAgyAcp(
          TEST_MODEL,
          { messages: [{ role: "user", content: "执行长任务" }] },
          { sessionId: `pi-bug2-active-${Date.now()}` },
        ),
      );
      const elapsed = Date.now() - started;
      const done = events.find((e) => e.type === "done");
      assert.ok(done, `active long task should not be killed; events=${JSON.stringify(events.map((e) => e.type))}`);
      assert.equal(done.reason, "stop");
      assert.ok(elapsed > 550, `expected total elapsed (${elapsed}ms) to exceed 280ms timeout`);
      const text = done.message.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      assert.ok(text.includes("第一段输出。") && text.includes("全部完成。"), text);
      assert.ok(text.includes("approved in Pi"), "permission answer should be recorded");
    },
  );
});

test("BUG 2: inactivity watchdog cancels only after continuous silence and distinguishes idle time from total duration", async () => {
  await withIsolatedEnv(
    {
      FAKE_SCENARIO: "stall-after-activity",
      PI_AGY_SAFETY_TIMEOUT: "0.28",
      PI_AGY_AUTO_CONTINUE: "0",
    },
    async ({ logFile }) => {
      const started = Date.now();
      const events = await drainStream(
        streamAgyAcp(
          TEST_MODEL,
          { messages: [{ role: "user", content: "运行然后静默" }] },
          { sessionId: `pi-bug2-stall-${Date.now()}` },
        ),
      );
      const elapsed = Date.now() - started;
      // Activity happens up to ~200ms, then 280ms silence => fires around ~480ms, not 280ms.
      assert.ok(elapsed >= 420, `should wait for inactivity after last chunk (~480ms), got ${elapsed}ms`);

      const done = events.find((e) => e.type === "done");
      assert.ok(done, "partial output before silence should be returned with timeout warning");
      const text = done.message.content.map((b) => b.text ?? "").join("\n");
      assert.ok(text.includes("连续"), `warning must mention continuous inactivity: ${text}`);
      assert.ok(text.includes("无任何输出/活动"), `warning must clarify inactivity: ${text}`);
      assert.ok(text.includes("本轮总耗时"), `warning must report total elapsed duration: ${text}`);
      assert.ok(!text.includes("没有返回结果"), `must not emit misleading old wording: ${text}`);

      // Confirm session/cancel was actually sent to agy.
      await new Promise((resolve) => setTimeout(resolve, 40));
      const cancels = readAcpLog(logFile).filter((e) => e.event === "session/cancel");
      assert.ok(cancels.length >= 1, "watchdog timeout must send session/cancel to agy");
    },
  );
});

test("BUG 2: schedule wait longer than inactivity threshold is not killed prematurely", async () => {
  await withIsolatedEnv(
    {
      FAKE_SCENARIO: "schedule-wait",
      PI_AGY_SAFETY_TIMEOUT: "0.22",
      PI_AGY_AUTO_CONTINUE: "0",
    },
    async () => {
      const started = Date.now();
      const events = await drainStream(
        streamAgyAcp(
          TEST_MODEL,
          { messages: [{ role: "user", content: "设闹钟等待回测完成" }] },
          { sessionId: `pi-bug2-schedule-${Date.now()}` },
        ),
      );
      const elapsed = Date.now() - started;
      const done = events.find((e) => e.type === "done");
      assert.ok(done, `schedule wait must not be killed prematurely; events=${JSON.stringify(events.map((e) => e.type))}`);
      assert.equal(done.reason, "stop");
      assert.ok(elapsed >= 450, `expected schedule wait >= 450ms (> 220ms threshold), got ${elapsed}ms`);
      const text = done.message.content.map((b) => b.text ?? "").join("\n");
      assert.ok(text.includes("闹钟触发，任务继续完成。"), text);
    },
  );
});

test("helpers: scheduleDurationMs, computeWatchdogDelayMs, describeTimeout, and buildAutoContinueReplayBlocks", () => {
  assert.equal(scheduleDurationMs({ toolCallId: "1", name: "schedule", args: { DurationSeconds: 5400 } }), 5_400_000);
  assert.equal(scheduleDurationMs({ toolCallId: "2", name: "schedule", args: { DurationSeconds: "120" } }), 120_000);
  assert.equal(
    scheduleDurationMs({ toolCallId: "3", name: "schedule", content: [{ type: "text", text: "Timer: 90m" }] }),
    5_400_000,
  );
  const cronDelay = scheduleDurationMs(
    { toolCallId: "4", name: "schedule", args: { CronExpression: "*/15 * * * *" } },
    Date.UTC(2026, 0, 1, 10, 5, 0),
  );
  assert.equal(cronDelay, 10 * 60_000);

  // Schedule longer than idleTimeoutMs extends to remaining + grace (5m max grace).
  const now = 1_000_000;
  assert.equal(
    computeWatchdogDelayMs({
      idleTimeoutMs: 3_600_000,
      scheduleCompleted: true,
      scheduleWakeupAtMs: now + 5_400_000,
      nowMs: now,
    }),
    5_400_000 + 300_000,
  );
  // Short schedule never shrinks below idleTimeoutMs.
  assert.equal(
    computeWatchdogDelayMs({
      idleTimeoutMs: 3_600_000,
      scheduleCompleted: true,
      scheduleWakeupAtMs: now + 60_000,
      nowMs: now,
    }),
    3_600_000,
  );
  // scheduleCompleted without explicit duration still extends threshold.
  assert.equal(
    computeWatchdogDelayMs({
      idleTimeoutMs: 3_600_000,
      scheduleCompleted: true,
      nowMs: now,
    }),
    7_200_000,
  );

  const msgActive = describeTimeout(3_600_000, [], { totalMs: 7_200_000, hadActivity: true });
  assert.ok(msgActive.includes("连续 60 分钟 无任何输出/活动"));
  assert.ok(msgActive.includes("本轮总耗时 120 分钟"));
  assert.ok(!msgActive.includes("尚未收到任何响应"));

  const msgNever = describeTimeout(3_600_000, [], { totalMs: 3_600_000, hadActivity: false });
  assert.ok(msgNever.includes("连续 60 分钟 无任何输出/活动"));
  assert.ok(msgNever.includes("尚未收到任何响应"));

  // Image blocks in current turn user message are preserved during autoContinue replay.
  const blocks = buildAutoContinueReplayBlocks({
    cwd: "C:\\work\\stock-quant",
    history: [{ role: "user", content: "先看图" }],
    last: {
      role: "user",
      content: [
        { type: "text", text: "分析这张收益曲线" },
        { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
      ],
    },
    outputContent: [{ type: "text", text: "已读取图表。" }],
    tools: new Map([["t1", { toolCallId: "t1", name: "read_file", args: { Path: "metrics.json" }, status: "completed" }]]),
    reason: "连接断开",
  });
  assert.ok(blocks.some((b) => b.type === "image" && b.data === "ZmFrZQ=="), "must preserve user image blocks");
  const allText = blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  assert.ok(allText.includes("C:\\work\\stock-quant"));
  assert.ok(allText.includes("分析这张收益曲线"));
  assert.ok(allText.includes("已读取图表。"));
  assert.ok(allText.includes("read_file: metrics.json"));
});
