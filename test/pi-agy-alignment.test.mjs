import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

const { forget, getSession, openSession, setPermissionUi, setSessionCwd } = await import("../src/session.ts");
const { streamAgyAcp } = await import("../src/stream.ts");
const { setDirectSummarizer } = await import("../src/summarizer.ts");
const { spawnLedger } = await import("../src/catalogue.ts");

const TEST_MODEL = {
  id: "gemini-4-neon",
  api: "agy-acp",
  provider: "agy-acp",
  reasoning: true,
  contextWindow: 200_000,
  thinkingLevelMap: { low: "gemini-4-neon-low", high: "gemini-4-neon-high" },
};

const COMPACTION_SYSTEM =
  "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

const FAKE_AGY_SOURCE = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.FAKE_ALIGN_LOG;
const counterFile = process.env.FAKE_ALIGN_COUNTER;
const scenario = process.env.FAKE_ALIGN_SCENARIO || "normal";

let spawnIndex = 1;
if (counterFile) {
  try {
    spawnIndex = Number(readFileSync(counterFile, "utf8").trim() || "0") + 1;
  } catch {
    spawnIndex = 1;
  }
  writeFileSync(counterFile, String(spawnIndex), "utf8");
}
const log = (entry) => appendFileSync(logFile, JSON.stringify({ spawnIndex, pid: process.pid, ...entry }) + "\n");
log({ event: "spawn", argv: process.argv.slice(2) });

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyErr = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32000, message } });

let sessionId = "fake-session-" + spawnIndex;
const emitUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const availableModels = [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }];
const configOptions = [
  { id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
  { id: "thought_level", name: "Effort", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  { id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
];

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (msg.method === "session/new") {
    log({ event: "session/new", params: msg.params });
    return reply(msg.id, { sessionId, models: { availableModels }, configOptions });
  }
  if (msg.method === "session/load") {
    log({ event: "session/load", params: msg.params });
    if (msg.params && msg.params.sessionId) sessionId = msg.params.sessionId;
    return reply(msg.id, { sessionId, models: { availableModels }, configOptions });
  }
  if (msg.method === "session/set_config_option") {
    log({ event: "set_config_option", configId: msg.params?.configId, value: msg.params?.value });
    return reply(msg.id, {});
  }
  if (msg.method === "session/set_mode") {
    return reply(msg.id, {});
  }
  if (msg.method === "session/cancel") {
    log({ event: "session/cancel", params: msg.params });
    return;
  }
  if (msg.method === "session/prompt") {
    log({ event: "session/prompt", prompt: msg.params?.prompt, params: msg.params });

    if (scenario === "prompt-error-503") {
      return replyErr(msg.id, "No capacity available for model gemini-4-neon (code 503)");
    }
    if (scenario === "tool-call") {
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        name: "read_file",
        title: "Read a file",
        args: { Path: "a.txt" },
      });
      return;
    }
    if (scenario === "max-tokens") {
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "部分内容" } });
      return reply(msg.id, { stopReason: "max_tokens", usage: { inputTokens: 10, outputTokens: 5 } });
    }
    if (scenario === "multi-step") {
      for (let i = 0; i < 15; i += 1) {
        emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-" + i, name: "read_file", args: { Path: "f" + i + ".txt" } });
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-" + i,
          status: "completed",
          content: [{ type: "text", text: "Command exited with code 0" }],
        });
      }
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "multi-step done" } });
      return reply(msg.id, {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1_200_000,
          cachedReadTokens: 2_340_000,
          cachedWriteTokens: 1000,
          outputTokens: 500,
          thoughtTokens: 200,
        },
      });
    }
    if (scenario === "crash-after-activity") {
      if (spawnIndex === 1) {
        emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn1 partial work" } });
        emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-crash", name: "read_file", args: { Path: "x.txt" } });
        emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-crash", status: "completed" });
        setTimeout(() => process.exit(1), 40);
        return;
      }
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "resumed turn2 finished" } });
      return reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 10 } });
    }

    const promptBlocks = msg.params?.prompt ?? [];
    const isSummaryPrompt = promptBlocks.some(
      (block) => block.type === "text" && typeof block.text === "string" && block.text.includes("You are ONLY a text summarizer"),
    );
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: isSummaryPrompt ? "Summary text." : "Turn reply." },
    });
    return reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 11 } });
  }
  if (msg.id !== undefined) reply(msg.id, {});
});
`;

function withIsolatedEnv(extra, fn) {
  const dir = mkdtempSync(join(tmpdir(), "agy-alignment-"));
  const logFile = join(dir, "acp-events.jsonl");
  const counterFile = join(dir, "spawn-count.txt");
  const scriptPath = join(dir, "fake-agy.mjs");
  const accountsFile = join(dir, "pi-agy-acp-accounts.json");
  const cockpitFile = join(dir, "current_account.json");
  writeFileSync(counterFile, "0", "utf8");
  writeFileSync(scriptPath, FAKE_AGY_SOURCE, "utf8");
  writeFileSync(accountsFile, JSON.stringify({ version: 1, accountSource: "auto", accounts: [] }) + "\n", "utf8");
  writeFileSync(cockpitFile, JSON.stringify({ email: "test@example.com" }) + "\n", "utf8");

  const overrides = {
    PI_AGY_STATE_DIR: dir,
    PI_AGY_ACCOUNTS_FILE: accountsFile,
    PI_AGY_ACCOUNT_SOURCE_FILE: cockpitFile,
    PI_AGY_COMMAND: scriptPath,
    PI_AGY_ABORT_GRACE_MS: "150",
    PI_AGY_SUMMARY_TIMEOUT: "10",
    PI_AGY_AUTO_CONTINUE: "0",
    PI_AGY_AUTO_CONTINUE_MAX: "2",
    PI_AGY_WATCH_LOG: "0",
    PI_AGY_SKIP_PERMISSIONS: undefined,
    FAKE_ALIGN_LOG: logFile,
    FAKE_ALIGN_COUNTER: counterFile,
    FAKE_ALIGN_SCENARIO: "normal",
    ...extra,
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  return Promise.resolve()
    .then(() => fn({ dir, logFile, counterFile, scriptPath }))
    .finally(() => {
      forget();
      setDirectSummarizer(undefined);
      setPermissionUi(undefined);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function readEvents(logFile) {
  try {
    return readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function waitFor(predicate, timeoutMs = 3000, intervalMs = 20) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        if (predicate()) return resolve();
      } catch (error) {
        return reject(error);
      }
      if (Date.now() - started >= timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function drainStream(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function promptText(event) {
  return (event.prompt ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n\n");
}

const NON_RETRYABLE_LIMIT =
  /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached|is not available on the Google AI Ultra plan/i;

const RETRYABLE_FALLBACK = new RegExp(
  [
    "overloaded",
    "server_busy",
    "servers are currently busy",
    "currently experiencing high demand",
    "model is at capacity",
    "admission ceiling",
    "rate.?limit",
    "too many requests",
    "^throttling error:",
    "rate increased too quickly",
    "(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
    "service.?(?:is.?)?(?:temporarily.?)?unavailable",
    "provider.?(?:is.?)?temporarily.?unavailable",
    "server.?error",
    "internal.?error",
    "provider.?returned.?(?:an.?)?error",
    '"type"\\s*:\\s*"api_error"',
    "exceeded request buffer limit while retrying upstream",
    "unable to forward upstream",
    "upstream.?request.?failed",
    "upstream_stream_read_error",
    "stream was interrupted",
    "http/?2 stream failed",
    "upstream.?sse.?stream.?failed",
    "network.?error",
    "connection.?error",
    "connection.?refused",
    "connection.?lost",
    "connection.?closed",
    "other side closed",
    "fetch failed",
    "request to \\S+ failed, reason:",
    "getaddrinfo",
    "(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])",
    "connection reset by peer",
    "ENOTFOUND",
    "EAI_AGAIN",
    "upstream.?connect",
    "reset before headers",
    "socket hang up",
    "socket connection was closed",
    "timed? out",
    "timeout",
    "terminated",
    "websocket.?closed",
    "websocket.?error",
    "websocket.?connection.?limit.?reached",
    "ended without",
    "stream ended before message_stop",
    "stream ended before a terminal response event",
    "http2 request did not get a response",
    "provider finish_reason: error",
    "provider stopped with: error",
    "provider stopped with: malformed_response",
    "returned an empty response",
    "stopped before completing the response",
    "stream disconnected before completion",
    "cut short after the reply had begun",
    "ended the response before it was complete",
    "connection to the provider was reset",
    "reported a failure while generating the response",
    "pending stream has been canceled",
    "retry delay",
    "you can retry your request",
    "try your request again",
    "please retry your request",
    "repeat the request later",
    "ResourceExhausted",
    "subscription_sharing_usage_unavailable",
    "subscription_sharing_user_unavailable",
  ].join("|"),
  "i",
);

function isRetryableText(text) {
  if (NON_RETRYABLE_LIMIT.test(text)) return false;
  return RETRYABLE_FALLBACK.test(text);
}

test("Test 1 (Item 1): multi-user turn with trailing Archon/Helios context reuses live session and preserves images", async () => {
  await withIsolatedEnv({ PI_AGY_AUTO_CONTINUE: "0" }, async ({ logFile, counterFile }) => {
    const key = `align-t1-${Date.now()}`;
    const system = { role: "system", content: "you are helpful" };
    const real1 = {
      role: "user",
      content: [
        { type: "text", text: "TURN1-REAL-REQUEST" },
        { type: "image", data: "aW1nMQ==", mimeType: "image/png" },
      ],
      timestamp: 1,
    };
    const anchor1 = {
      role: "user",
      content: '<archon_project_anchor project="pi-agy">ANCHOR-CTX-T1</archon_project_anchor>',
      timestamp: 2,
    };
    const helios1 = {
      role: "user",
      content: "<helios_memory_map>HELIOS-CTX-T1</helios_memory_map>",
      timestamp: 3,
    };

    const events1 = await drainStream(
      streamAgyAcp(TEST_MODEL, { messages: [system, real1, anchor1, helios1] }, { sessionId: key, reasoning: "high" }),
    );
    const done1 = events1.find((event) => event.type === "done");
    assert.ok(done1, `expected done event, got ${JSON.stringify(events1.map((e) => e.type))}`);
    assert.equal(done1.reason, "stop");

    let prompts = readEvents(logFile).filter((event) => event.event === "session/prompt");
    assert.equal(prompts.length, 1);
    const blocks1 = prompts[0].prompt;
    assert.equal(blocks1[0].type, "text");
    assert.ok(blocks1[0].text.includes("ANCHOR-CTX-T1"), blocks1[0].text);
    assert.ok(blocks1[0].text.includes("HELIOS-CTX-T1"), blocks1[0].text);
    assert.equal(blocks1[blocks1.length - 1].type, "image");
    assert.equal(blocks1[blocks1.length - 1].data, "aW1nMQ==");
    assert.equal(blocks1[blocks1.length - 1].mimeType, "image/png");
    assert.ok(
      blocks1.some((block) => block.type === "text" && block.text === "TURN1-REAL-REQUEST"),
      "real user text must be after injected context and before image",
    );
    assert.equal(readFileSync(counterFile, "utf8").trim(), "1");
    assert.equal(spawnLedger().spawned, 1);
    assert.equal(spawnLedger().byReason.session, 1);

    const real2 = {
      role: "user",
      content: [
        { type: "text", text: "TURN2-REAL-REQUEST" },
        { type: "image", data: "aW1nMg==", mimeType: "image/jpeg" },
      ],
      timestamp: 4,
    };
    const helios2 = {
      role: "user",
      content: "<helios_memory_map>HELIOS-CTX-T2</helios_memory_map>",
      timestamp: 5,
    };
    const events2 = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [system, real1, anchor1, helios1, done1.message, real2, helios2] },
        { sessionId: key, reasoning: "high" },
      ),
    );
    const done2 = events2.find((event) => event.type === "done");
    assert.ok(done2, `expected done event on turn 2, got ${JSON.stringify(events2.map((e) => e.type))}`);
    assert.equal(done2.reason, "stop");

    prompts = readEvents(logFile).filter((event) => event.event === "session/prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].spawnIndex, 1, "turn 2 must reuse the live agy process (no respawn)");
    assert.equal(prompts[1].sessionId, prompts[0].sessionId);
    const blocks2 = prompts[1].prompt;
    const text2 = promptText(prompts[1]);
    assert.ok(!text2.includes("<transcript>"), "synced turn 2 must not replay history");
    assert.ok(blocks2[0].text.includes("HELIOS-CTX-T2"), blocks2[0].text);
    assert.equal(blocks2[blocks2.length - 1].type, "image");
    assert.equal(blocks2[blocks2.length - 1].data, "aW1nMg==");
    assert.equal(blocks2[blocks2.length - 1].mimeType, "image/jpeg");
    assert.ok(blocks2.some((block) => block.type === "text" && block.text === "TURN2-REAL-REQUEST"));
    assert.equal(readFileSync(counterFile, "utf8").trim(), "1");
    assert.equal(spawnLedger().spawned, 1);
    assert.equal(spawnLedger().byReason.session, 1, "ledger session count must stay at 1");
  });
});

test("Test 2 (Item 2 primary): summarization delegates to direct summarizer with zero agy spawns and untouched live session", async () => {
  await withIsolatedEnv({ PI_AGY_AUTO_CONTINUE: "0" }, async ({ logFile }) => {
    const key = `align-t2-${Date.now()}`;
    const first = await drainStream(
      streamAgyAcp(TEST_MODEL, { messages: [{ role: "user", content: "main session hello" }] }, { sessionId: key }),
    );
    assert.ok(first.some((event) => event.type === "done"));
    const live = getSession(key);
    assert.ok(live?.alive);
    const livePid = live.agyPid;
    const liveSessionId = live.agySessionId;
    const syncedBefore = { length: live.syncedLength, hash: live.syncedHash };
    const spawnsBefore = spawnLedger().spawned;
    const sessionSpawnsBefore = spawnLedger().byReason.session ?? 0;

    let captured;
    setDirectSummarizer(async (request) => {
      captured = request;
      return "DIRECT SUMMARY TEXT";
    });

    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        {
          systemPrompt: COMPACTION_SYSTEM,
          messages: [
            {
              role: "user",
              content:
                "<conversation>long history</conversation>\n\nThe messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use.",
            },
          ],
        },
        { sessionId: key },
      ),
    );
    const done = events.find((event) => event.type === "done");
    assert.ok(done, `expected done event, got ${JSON.stringify(events.map((e) => e.type))}`);
    assert.equal(done.reason, "stop");
    assert.equal(done.message.stopReason, "stop");
    assert.equal(done.message.content[0].text, "DIRECT SUMMARY TEXT");
    assert.equal(done.message.diagnostics[0].details.via, "direct-model");
    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "text_start", "text_delta", "text_end", "done"],
    );
    assert.ok(captured.systemPrompt.includes("context summarization assistant"));
    assert.ok(captured.userText.includes("long history"));

    assert.equal(spawnLedger().spawned, spawnsBefore, "direct summary must not spawn agy");
    assert.equal(spawnLedger().byReason.session ?? 0, sessionSpawnsBefore);
    assert.equal(getSession(key), live, "live main session object must be untouched");
    assert.equal(live.alive, true);
    assert.equal(isProcessAlive(livePid), true);
    assert.equal(live.agySessionId, liveSessionId);
    assert.deepEqual({ length: live.syncedLength, hash: live.syncedHash }, syncedBefore);
    assert.equal(readEvents(logFile).filter((e) => e.event === "session/prompt").length, 1);
  });
});

test("Test 3 (Item 2 fallback): summarization uses isolated zero-tool one-shot, trims prompts, and blocks tool calls", async () => {
  const hugeMiddle = `${'h'.repeat(75_000)}MIDDLE-ONLY-MARKER${'y'.repeat(75_000)}`;
  const longSummaryUserText =
    `<conversation>\nHEAD-MARKER\n${hugeMiddle}\nTAIL-MARKER\n</conversation>\n\n` +
    "<previous-summary>\nPREV-SUMMARY-KEEP\n</previous-summary>\n\n## Format Instructions\nFORMAT-INSTRUCTIONS-KEEP\n- trailing";

  await withIsolatedEnv({ PI_AGY_SKIP_PERMISSIONS: "1" }, async ({ dir, logFile }) => {
    setDirectSummarizer(undefined);
    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        {
          systemPrompt: COMPACTION_SYSTEM + "\nSYSTEM-PROMPT-KEEP",
          messages: [{ role: "user", content: longSummaryUserText }],
        },
        { sessionId: `align-t3-a-${Date.now()}` },
      ),
    );
    const done = events.find((event) => event.type === "done");
    assert.ok(done, `expected fallback summary done, got ${JSON.stringify(events.map((e) => e.type))}`);
    assert.equal(done.message.stopReason, "stop");
    assert.equal(done.message.content[0].text, "Summary text.");
    assert.equal(done.message.diagnostics[0].details.via, "agy-oneshot-notool");
    assert.equal(done.message.usage.input, 7);
    assert.equal(done.message.usage.output, 11);

    let log = readEvents(logFile);
    const spawns = log.filter((event) => event.event === "spawn");
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].argv, ["acp"], "--dangerously-skip-permissions must be omitted for one-shot");
    const summaryPrompt = log.filter((event) => event.event === "session/prompt")[0];
    const summaryText = promptText(summaryPrompt);
    assert.ok(summaryText.length <= 90_000, `summary prompt must stay <= 90KB, got ${summaryText.length}`);
    assert.ok(summaryText.startsWith("CRITICAL SYSTEM INSTRUCTION:"));
    assert.ok(summaryText.includes("SYSTEM-PROMPT-KEEP"));
    assert.ok(summaryText.includes("HEAD-MARKER"));
    assert.ok(summaryText.includes("TAIL-MARKER"));
    assert.ok(summaryText.includes("PREV-SUMMARY-KEEP"));
    assert.ok(summaryText.includes("FORMAT-INSTRUCTIONS-KEEP"));
    assert.ok(summaryText.endsWith("Output ONLY the requested summary text."));
    assert.ok(!summaryText.includes("MIDDLE-ONLY-MARKER"));
    assert.equal(spawnLedger().byReason.summary, 1);

    // Direct summarizer failure falls through to the same isolated one-shot fallback.
    setDirectSummarizer(async () => {
      throw new Error("direct model unavailable");
    });
    const fallbackEvents = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        {
          systemPrompt: COMPACTION_SYSTEM,
          messages: [{ role: "user", content: longSummaryUserText }],
        },
        { sessionId: `align-t3-b-${Date.now()}` },
      ),
    );
    const fallbackDone = fallbackEvents.find((event) => event.type === "done");
    assert.ok(fallbackDone, `direct failure must fall back, got ${JSON.stringify(fallbackEvents.map((e) => e.type))}`);
    assert.equal(fallbackDone.message.content[0].text, "Summary text.");
    assert.ok(!fallbackEvents.some((event) => event.type === "error"));
    assert.equal(readEvents(logFile).filter((event) => event.event === "spawn").length, 2);
    assert.equal(spawnLedger().byReason.summary, 2);

    // Tool-call emission from agy during one-shot is blocked and never touches a live main session.
    forget();
    const mainKey = `align-t3-main-${Date.now()}`;
    const { session: live } = await openSession(mainKey, {}, dir, { tryResume: false });
    const livePid = live.agyPid;
    const liveAgySessionId = live.agySessionId;
    process.env.FAKE_ALIGN_SCENARIO = "tool-call";
    setDirectSummarizer(undefined);
    const blockedEvents = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        {
          systemPrompt: COMPACTION_SYSTEM,
          messages: [{ role: "user", content: "<conversation>x</conversation>\n\nCreate a structured context checkpoint summary" }],
        },
        { sessionId: mainKey },
      ),
    );
    const err = blockedEvents.find((event) => event.type === "error");
    assert.ok(err, `expected error for blocked tool call, got ${JSON.stringify(blockedEvents.map((e) => e.type))}`);
    assert.match(err.error.errorMessage, /Summarization blocked|attempted to call a tool/u);
    assert.equal(getSession(mainKey), live, "live main session must remain tracked");
    assert.equal(live.alive, true);
    assert.equal(live.agyPid, livePid);
    assert.equal(live.agySessionId, liveAgySessionId);
    assert.equal(isProcessAlive(livePid), true);
    log = readEvents(logFile);
    assert.equal(
      log.filter((event) => event.event === "session/prompt" && event.sessionId === liveAgySessionId).length,
      0,
      "live main session must never receive the summary prompt",
    );
  });
});

test("Test 4 (Item 2A): multi-step turn normalizes cumulative cached tokens while keeping raw usage diagnostics", async () => {
  await withIsolatedEnv({ FAKE_ALIGN_SCENARIO: "multi-step" }, async () => {
    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [{ role: "user", content: "run 15 tools" }] },
        { sessionId: `align-t4-${Date.now()}` },
      ),
    );
    const done = events.find((event) => event.type === "done");
    assert.ok(done, `expected done, got ${JSON.stringify(events.map((e) => e.type))}`);
    const usage = done.message.usage;
    assert.ok(
      usage.input + usage.cacheRead < TEST_MODEL.contextWindow,
      `normalized prompt tokens ${usage.input + usage.cacheRead} must not overflow contextWindow ${TEST_MODEL.contextWindow}`,
    );
    assert.ok(usage.input + usage.cacheRead <= Math.floor(TEST_MODEL.contextWindow * 0.92));
    assert.ok(usage.input + usage.cacheRead > 0);
    assert.equal(usage.output, 500);
    assert.equal(usage.reasoning, 200);
    const details = done.message.diagnostics[0].details;
    assert.equal(details.rawUsage.cachedReadTokens, 2_340_000);
    assert.equal(details.rawUsage.inputTokens, 1_200_000);
    assert.ok(details.llmRounds >= 15, `expected many llm rounds, got ${details.llmRounds}`);
  });
});

test("Test 5 (Item 3): exhausted autoContinue failures are sanitized to disable Pi outer retry amplification", async () => {
  await withIsolatedEnv(
    {
      FAKE_ALIGN_SCENARIO: "prompt-error-503",
      PI_AGY_AUTO_CONTINUE: "1",
      PI_AGY_AUTO_CONTINUE_MAX: "1",
    },
    async () => {
      const events = await drainStream(
        streamAgyAcp(
          TEST_MODEL,
          { messages: [{ role: "user", content: "hit a 503" }] },
          { sessionId: `align-t5-${Date.now()}` },
        ),
      );
      const err = events.find((event) => event.type === "error");
      assert.ok(err, `expected error event, got ${JSON.stringify(events.map((e) => e.type))}`);
      assert.equal(err.reason, "error");
      const message = err.error.errorMessage;
      assert.ok(message.includes("插件已自动重试 1 次仍失败"), message);
      assert.ok(message.includes("已停止自动重试"), message);
      assert.equal(isRetryableText(message), false, `message must not trigger Pi outer retry: ${message}`);
    },
  );
});

test("Test 6 (Item 4): replaying >120KB history keeps prompt bounded and preserves latest user message intact", async () => {
  await withIsolatedEnv({}, async ({ logFile }) => {
    const history = [];
    for (let i = 0; i < 32; i += 1) {
      history.push({ role: "user", content: `USER-HIST-${i} ` + "u".repeat(2000) });
      history.push({ role: "assistant", content: [{ type: "text", text: `ASSISTANT-HIST-${i} ` + "a".repeat(2000) }] });
    }
    const latest = "LATEST-USER-MESSAGE-INTACT " + "L".repeat(1200);
    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [...history, { role: "user", content: latest }] },
        { sessionId: `align-t6-${Date.now()}` },
      ),
    );
    assert.ok(events.some((event) => event.type === "done"));
    const promptEvent = readEvents(logFile).filter((event) => event.event === "session/prompt")[0];
    assert.ok(promptEvent);
    const blocks = promptEvent.prompt;
    const lastBlock = blocks[blocks.length - 1];
    assert.equal(lastBlock.type, "text");
    assert.equal(lastBlock.text, latest, "latest user message must survive intact at the tail");
    const totalChars = blocks.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
    assert.ok(totalChars <= 90_000, `combined replay prompt must stay bounded, got ${totalChars}`);
    const preamble = promptText(promptEvent);
    assert.ok(preamble.includes("<transcript>"));
    assert.ok(preamble.includes("Latest user message follows."));
  });
});

test("Test 7 (Item 6c & 6d): rejects cache-warming probe with zero spawns and treats max_tokens as stop with note", async () => {
  await withIsolatedEnv({ FAKE_ALIGN_SCENARIO: "max-tokens" }, async ({ logFile }) => {
    const warmEvents = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { systemPrompt: "helpful", messages: [{ role: "user", content: "warm the cache" }] },
        { sessionId: `align-t7-warm-${Date.now()}`, maxTokens: 1 },
      ),
    );
    assert.equal(warmEvents.length, 1);
    assert.equal(warmEvents[0].type, "error");
    assert.equal(warmEvents[0].reason, "error");
    assert.match(warmEvents[0].error.errorMessage, /1-token cache warming probes/u);
    assert.equal(spawnLedger().spawned, 0, "cache warming probe must not spawn agy");
    assert.equal(existsSync(logFile), false, "no fake agy process should have started");

    const events = await drainStream(
      streamAgyAcp(
        TEST_MODEL,
        { messages: [{ role: "user", content: "produce a long answer" }] },
        { sessionId: `align-t7-max-${Date.now()}` },
      ),
    );
    const done = events.find((event) => event.type === "done");
    assert.ok(done, `expected done, got ${JSON.stringify(events.map((e) => e.type))}`);
    assert.equal(done.reason, "stop");
    assert.equal(done.message.stopReason, "stop");
    assert.equal(done.message.rawStopReason, "max_tokens");
    assert.notEqual(done.message.stopReason, "length");
    const text = done.message.content.map((block) => block.text ?? "").join("\n");
    assert.ok(text.includes("部分内容"));
    assert.ok(text.includes("单轮长度上限（max_tokens）"));
    assert.ok(text.includes("回复「继续」"));
  });
});

test("Test 8 (Item 6a & 6b): custom cwd reaches session/new and early remember enables session/load resume after crash", async () => {
  await withIsolatedEnv(
    {
      FAKE_ALIGN_SCENARIO: "crash-after-activity",
      PI_AGY_AUTO_CONTINUE: "1",
      PI_AGY_AUTO_CONTINUE_MAX: "1",
    },
    async ({ dir, logFile }) => {
      const customCwd = join(dir, "custom-project");
      mkdirSync(customCwd, { recursive: true });
      const key = `align-t8-${Date.now()}`;
      setSessionCwd(key, customCwd);

      const events = await drainStream(
        streamAgyAcp(
          TEST_MODEL,
          { messages: [{ role: "user", content: "do work then crash" }] },
          { sessionId: key, reasoning: "high" },
        ),
      );
      const done = events.find((event) => event.type === "done");
      assert.ok(done, `expected done after autoContinue resume, got ${JSON.stringify(events.map((e) => e.type))}`);
      assert.equal(done.reason, "stop");
      const text = done.message.content.map((block) => block.text ?? "").join("\n");
      assert.ok(text.includes("turn1 partial work"));
      assert.ok(text.includes("resumed turn2 finished"));

      const log = readEvents(logFile);
      const newSession = log.find((event) => event.event === "session/new");
      assert.ok(newSession, "first turn must open session/new");
      assert.equal(newSession.params.cwd, customCwd, "session/new must receive setSessionCwd custom cwd");

      const loadSession = log.find((event) => event.event === "session/load");
      assert.ok(loadSession, "autoContinue after crash must try session/load using early remembered agySessionId");
      assert.equal(loadSession.params.sessionId, "fake-session-1");
      assert.equal(loadSession.params.cwd, customCwd);
      assert.equal(loadSession.spawnIndex, 2);
      const prompts = log.filter((event) => event.event === "session/prompt");
      assert.equal(prompts.length, 2);
      assert.equal(prompts[1].spawnIndex, 2);
      assert.ok(promptText(prompts[1]).includes("继续"));
      await waitFor(() => !isProcessAlive(newSession.pid), 3000);
    },
  );
});
