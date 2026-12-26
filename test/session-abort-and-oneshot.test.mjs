import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run the temporary .mjs fake agy through node on every platform (Windows cannot execute .mjs
// directly through CreateProcess) without touching any real proxy or agy installation.
const loaderSource = `
export async function resolve(specifier, context, nextResolve) {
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
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

const { forget, getSession, getSessionCwd, openSession, runOneShotNoToolPrompt, setPermissionUi, setSessionCwd } =
  await import("../src/session.ts");
const { abortGraceMs, summaryModelSpec, summaryTimeoutMs } = await import("../src/config.ts");

const FAKE_AGY_SOURCE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.FAKE_AGY_LOG;
const scenario = process.env.FAKE_AGY_SCENARIO || "summary-ok";
const counterFile = process.env.FAKE_AGY_COUNTER;

let spawnIndex = 1;
if (counterFile) {
  spawnIndex = Number(readFileSync(counterFile, "utf8").trim() || "0") + 1;
  writeFileSync(counterFile, String(spawnIndex), "utf8");
}

const log = (entry) => appendFileSync(logFile, JSON.stringify({ spawnIndex, pid: process.pid, ...entry }) + "\\n");
log({ event: "spawn", argv: process.argv.slice(2) });

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyErr = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
const emitUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const sessionId = \`fake-session-\${spawnIndex}\`;
const availableModels =
  scenario === "empty-models" ? [] : [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }];
const configOptions = [
  { id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
  { id: "thought_level", name: "Effort", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  { id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
];

let pendingPromptId = null;
let pendingPermissionId = null;
let nextFakeId = 9000;
const permissionOptions =
  scenario === "permission-no-reject"
    ? [{ optionId: "allow-1", name: "Allow once", kind: "allow_once" }]
    : [
        { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-1", name: "Reject", kind: "reject_once" },
      ];

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response from the client to a permission request we sent.
  if (msg.id !== undefined && msg.method === undefined) {
    if (pendingPermissionId !== null && msg.id === pendingPermissionId) {
      const promptId = pendingPromptId;
      pendingPermissionId = null;
      pendingPromptId = null;
      log({ event: "permission_response", result: msg.result });
      if (promptId !== null) {
        emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Permission denied handled." } });
        reply(promptId, { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 4 } });
      }
    }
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
    return replyErr(msg.id, "session not found");
  }
  if (msg.method === "session/set_config_option") {
    log({ event: "set_config_option", configId: msg.params?.configId, value: msg.params?.value });
    return reply(msg.id, {});
  }
  if (msg.method === "session/set_mode") {
    log({ event: "set_mode", modeId: msg.params?.modeId });
    return reply(msg.id, {});
  }
  if (msg.method === "session/cancel") {
    log({ event: "session/cancel", params: msg.params });
    if (scenario === "cooperative-cancel" && pendingPromptId !== null) {
      const id = pendingPromptId;
      pendingPromptId = null;
      reply(id, { stopReason: "cancelled", usage: { inputTokens: 1, outputTokens: 1 } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    log({ event: "session/prompt", prompt: msg.params?.prompt });
    pendingPromptId = msg.id;

    if (scenario === "hung") {
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } });
      return; // Intentionally ignore session/cancel and never reply.
    }
    if (scenario === "cooperative-cancel") {
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before cancel" } });
      return; // Wait for session/cancel.
    }
    if (scenario === "permission" || scenario === "permission-no-reject") {
      const id = ++nextFakeId;
      pendingPermissionId = id;
      send({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-perm", name: "run_command", args: { CommandLine: "echo hi" } },
          options: permissionOptions,
        },
      });
      return;
    }
    if (scenario === "tool-call") {
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        name: "read_file",
        title: "Read a file",
        args: { Path: "a.txt" },
      });
      return; // Wait for cancel; never reply.
    }

    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Summary " } });
    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "text." } });
    pendingPromptId = null;
    return reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 11 } });
  }
  if (msg.id !== undefined) reply(msg.id, {});
});
`;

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

function withIsolatedEnv(extra, fn) {
  const dir = mkdtempSync(join(tmpdir(), "agy-session-oneshot-"));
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
    PI_AGY_SUMMARY_TIMEOUT: "30",
    PI_AGY_SKIP_PERMISSIONS: undefined,
    PI_AGY_AUTO_CONTINUE: "0",
    PI_AGY_WATCH_LOG: "0",
    FAKE_AGY_LOG: logFile,
    FAKE_AGY_COUNTER: counterFile,
    ...extra,
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const env = {
    PI_AGY_COMMAND: scriptPath,
    PI_AGY_STATE_DIR: dir,
    FAKE_AGY_LOG: logFile,
    FAKE_AGY_SCENARIO: process.env.FAKE_AGY_SCENARIO,
  };

  return Promise.resolve()
    .then(() => fn({ dir, logFile, scriptPath, env }))
    .finally(() => {
      forget();
      setPermissionUi(undefined);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

test("aborting a hung prompt sends session/cancel and forcibly closes within the abort grace period", async () => {
  await withIsolatedEnv({ FAKE_AGY_SCENARIO: "hung" }, async ({ dir, logFile, env }) => {
    const key = `hung-${Date.now()}`;
    const { session } = await openSession(key, env, dir, { tryResume: false, accountKey: "default" });
    const controller = new AbortController();
    const promptPromise = session.prompt([{ type: "text", text: "hang forever" }], { update() {} }, controller.signal);

    await waitFor(() => readEvents(logFile).some((event) => event.event === "session/prompt"));
    const abortedAt = Date.now();
    controller.abort();

    await assert.rejects(promptPromise, /closed|cancel|abort/iu);
    const elapsed = Date.now() - abortedAt;
    assert.ok(elapsed < 500, `hung prompt should settle within ~500ms after abort, took ${elapsed}ms`);
    assert.equal(session.alive, false, "hung agy process should be forcibly closed");
    assert.equal(getSession(key), undefined);
    const cancels = readEvents(logFile).filter((event) => event.event === "session/cancel");
    assert.ok(cancels.length >= 1, "abort must send session/cancel before forced close");
  });
});

test("aborting a cooperative prompt returns cancelled without killing the session", async () => {
  await withIsolatedEnv({ FAKE_AGY_SCENARIO: "cooperative-cancel" }, async ({ dir, logFile, env }) => {
    const key = `cooperative-${Date.now()}`;
    const { session } = await openSession(key, env, dir, { tryResume: false, accountKey: "default" });
    const controller = new AbortController();
    const promptPromise = session.prompt([{ type: "text", text: "cancel me" }], { update() {} }, controller.signal);

    await waitFor(() => readEvents(logFile).some((event) => event.event === "session/prompt"));
    controller.abort();

    const result = await promptPromise;
    assert.equal(result.stopReason, "cancelled");
    assert.equal(session.alive, true, "cooperative cancel should leave the live session running");
    const cancels = readEvents(logFile).filter((event) => event.event === "session/cancel");
    assert.ok(cancels.length >= 1);
  });
});

test("runOneShotNoToolPrompt omits skip-permissions argv, configures model/effort/mode, returns text and closes its process", async () => {
  await withIsolatedEnv(
    { FAKE_AGY_SCENARIO: "summary-ok", PI_AGY_SKIP_PERMISSIONS: "1" },
    async ({ dir, logFile, env }) => {
      const result = await runOneShotNoToolPrompt({
        env: { ...env, PI_AGY_SKIP_PERMISSIONS: "1" },
        cwd: dir,
        model: "gemini-4-neon",
        effort: "high",
        blocks: [{ type: "text", text: "summarize this" }],
        timeoutMs: 5000,
        accountKey: "default",
      });

      assert.equal(result.text, "Summary text.");
      assert.equal(result.stopReason, "end_turn");
      assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 11 });

      const events = readEvents(logFile);
      const spawns = events.filter((event) => event.event === "spawn");
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].argv[0], "acp");
      assert.equal(spawns[0].argv.includes("--dangerously-skip-permissions"), false);
      const configs = events.filter((event) => event.event === "set_config_option");
      assert.ok(configs.some((event) => event.configId === "model" && event.value === "gemini-4-neon"));
      assert.ok(configs.some((event) => event.configId === "thought_level" && event.value === "high"));
      assert.ok(configs.some((event) => event.configId === "mode" && event.value === "plan"));

      const pid = spawns[0].pid;
      await waitFor(() => !isProcessAlive(pid), 3000);
      assert.equal(isProcessAlive(pid), false, "ephemeral agy process must exit cleanly");
    },
  );
});

test("runOneShotNoToolPrompt rejects every permission request even when global skip-permissions is enabled", async () => {
  await withIsolatedEnv(
    { FAKE_AGY_SCENARIO: "permission", PI_AGY_SKIP_PERMISSIONS: "1" },
    async ({ dir, logFile, env }) => {
      let uiCalls = 0;
      setPermissionUi({
        ask: async () => {
          uiCalls += 1;
          return { outcome: "selected", optionId: "allow-1" };
        },
      });

      const result = await runOneShotNoToolPrompt({
        env: { ...env, PI_AGY_SKIP_PERMISSIONS: "1" },
        cwd: dir,
        model: "gemini-4-neon",
        blocks: [{ type: "text", text: "try a tool" }],
        timeoutMs: 5000,
        accountKey: "default",
      });

      assert.equal(result.text, "Permission denied handled.");
      assert.equal(uiCalls, 0, "one-shot summary must never invoke permissionUi");
      const answer = readEvents(logFile).find((event) => event.event === "permission_response");
      assert.ok(answer, "fake agy should have received a permission response");
      assert.deepEqual(answer.result, { outcome: { outcome: "selected", optionId: "reject-1" } });
    },
  );
});

test("runOneShotNoToolPrompt cancels without a reject option and rejects tool_call updates immediately", async () => {
  await withIsolatedEnv({ FAKE_AGY_SCENARIO: "permission-no-reject" }, async ({ dir, logFile, env }) => {
    const result = await runOneShotNoToolPrompt({
      env,
      cwd: dir,
      model: "gemini-4-neon",
      blocks: [{ type: "text", text: "try a tool" }],
      timeoutMs: 5000,
      accountKey: "default",
    });
    assert.equal(result.text, "Permission denied handled.");
    const answer = readEvents(logFile).find((event) => event.event === "permission_response");
    assert.deepEqual(answer.result, { outcome: { outcome: "cancelled" } });
  });

  await withIsolatedEnv({ FAKE_AGY_SCENARIO: "tool-call" }, async ({ dir, logFile, env }) => {
    await assert.rejects(
      runOneShotNoToolPrompt({
        env,
        cwd: dir,
        model: "gemini-4-neon",
        blocks: [{ type: "text", text: "use a tool" }],
        timeoutMs: 5000,
        accountKey: "default",
      }),
      (error) => error instanceof Error && error.message === "Summarization blocked: agy attempted to call a tool",
    );
    const events = readEvents(logFile);
    assert.ok(events.some((event) => event.event === "session/cancel"), "tool_call must trigger session/cancel");
    const spawn = events.find((event) => event.event === "spawn");
    assert.ok(spawn);
    await waitFor(() => !isProcessAlive(spawn.pid), 3000);
  });
});

test("runOneShotNoToolPrompt leaves an existing live AgySession untouched", async () => {
  await withIsolatedEnv({ FAKE_AGY_SCENARIO: "summary-ok" }, async ({ dir, logFile, env }) => {
    const key = `live-${Date.now()}`;
    const { session: live } = await openSession(key, env, dir, { tryResume: false, accountKey: "default" });
    const livePid = live.agyPid;
    const liveAgySessionId = live.agySessionId;
    assert.equal(getSession(key), live);
    assert.equal(live.alive, true);

    const result = await runOneShotNoToolPrompt({
      env,
      cwd: dir,
      model: "gemini-4-neon",
      blocks: [{ type: "text", text: "background summary" }],
      timeoutMs: 5000,
      accountKey: "default",
    });
    assert.equal(result.text, "Summary text.");

    assert.equal(getSession(key), live, "live session map entry must be untouched");
    assert.equal(live.alive, true, "live session process must stay alive");
    assert.equal(live.agyPid, livePid);
    assert.equal(live.agySessionId, liveAgySessionId);
    assert.equal(isProcessAlive(livePid), true);
    const spawns = readEvents(logFile).filter((event) => event.event === "spawn");
    assert.equal(spawns.length, 2, "live session + one ephemeral summary process");
  });
});

test("setSessionCwd/getSessionCwd track trimmed per-session cwd and forget cleans it up", () => {
  forget();
  const keyA = `cwd-a-${Date.now()}`;
  const keyB = `cwd-b-${Date.now()}`;
  assert.equal(getSessionCwd(keyA), process.cwd());
  assert.equal(getSessionCwd(), process.cwd());

  setSessionCwd(keyA, "  /tmp/project-a  ");
  setSessionCwd(keyB, "/tmp/project-b");
  setSessionCwd(`empty-${Date.now()}`, "   ");
  assert.equal(getSessionCwd(keyA), "/tmp/project-a");
  assert.equal(getSessionCwd(keyB), "/tmp/project-b");

  forget(keyA);
  assert.equal(getSessionCwd(keyA), process.cwd());
  assert.equal(getSessionCwd(keyB), "/tmp/project-b");
  forget();
  assert.equal(getSessionCwd(keyB), process.cwd());
});

test("config helpers parse abort grace, summary timeout and summary model with safe defaults", () => {
  const keys = ["PI_AGY_ABORT_GRACE_MS", "PI_AGY_SUMMARY_TIMEOUT", "PI_AGY_SUMMARY_MODEL"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    delete process.env.PI_AGY_ABORT_GRACE_MS;
    assert.equal(abortGraceMs(), 4000);
    process.env.PI_AGY_ABORT_GRACE_MS = "10";
    assert.equal(abortGraceMs(), 50);
    process.env.PI_AGY_ABORT_GRACE_MS = "150";
    assert.equal(abortGraceMs(), 150);
    process.env.PI_AGY_ABORT_GRACE_MS = "not-a-number";
    assert.equal(abortGraceMs(), 4000);

    delete process.env.PI_AGY_SUMMARY_TIMEOUT;
    assert.equal(summaryTimeoutMs(), 180000);
    process.env.PI_AGY_SUMMARY_TIMEOUT = "2.5";
    assert.equal(summaryTimeoutMs(), 2500);
    process.env.PI_AGY_SUMMARY_TIMEOUT = "0";
    assert.equal(summaryTimeoutMs(), 180000);
    process.env.PI_AGY_SUMMARY_TIMEOUT = "nope";
    assert.equal(summaryTimeoutMs(), 180000);

    process.env.PI_AGY_SUMMARY_MODEL = "  gemini-4-neon-high  ";
    assert.equal(summaryModelSpec(), "gemini-4-neon-high");
    process.env.PI_AGY_SUMMARY_MODEL = "   ";
    assert.equal(summaryModelSpec(), undefined);
    delete process.env.PI_AGY_SUMMARY_MODEL;
    assert.equal(summaryModelSpec(), undefined);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
