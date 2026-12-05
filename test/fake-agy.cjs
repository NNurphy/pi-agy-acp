#!/usr/bin/env node
// Test double for the agy CLI: prints a model list for `models`, and speaks just enough ACP for one
// turn — which always comes back as agy's canned network-failure sentence, the way the real binary
// does when its upstream call fails.
const readline = require("node:readline");

// Called as `agy acp` (spawned) or `node acp` (used as a standalone script in tests).
const path = require("node:path");
const verb = process.argv[2] ?? path.basename(process.argv[1] ?? "");

if (verb === "models") {
  process.stdout.write("gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n");
} else if (verb === "acp") {
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const sessionId = "fake-session-1";
  const CANNED = "⚠ There was a network issue connecting to the server, please try again.";

  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === "initialize") return reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    if (msg.method === "session/new" || msg.method === "session/load") {
      return reply(msg.id, { sessionId, models: { availableModels: [] }, modes: { availableModes: [] } });
    }
    if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") return reply(msg.id, {});
    if (msg.method === "session/prompt") {
      const half = Math.floor(CANNED.length / 2);
      for (const part of [CANNED.slice(0, half), CANNED.slice(half)]) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } },
          },
        });
      }
      return reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 20 } });
    }
    if (msg.id !== undefined) reply(msg.id, {});
  });
}