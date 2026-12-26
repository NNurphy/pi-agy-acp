import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

const transcript = await import("../src/transcript.ts");
const summarizer = await import("../src/summarizer.ts");
const usage = await import("../src/usage.ts");

const {
  contentText,
  historyHash,
  userBlocks,
  splitTurnMessages,
  isInjectedContextMessage,
  turnUserBlocks,
  historyPreamble,
} = transcript;

const {
  extractSystemPrompt,
  isSummarizationRequest,
  isCacheWarmingProbe,
  buildSafeSummaryPrompt,
  pickDirectSummaryModels,
  setDirectSummarizer,
  getDirectSummarizer,
} = summarizer;

const { normalizeAgyUsage, preventOuterPiRetry } = usage;

const user = (content) => ({ role: "user", content, timestamp: 1 });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 2 });
const toolResult = (text, name = "bash") => ({
  role: "toolResult",
  toolCallId: "call-1",
  toolName: name,
  content: [{ type: "text", text }],
  isError: false,
  timestamp: 3,
});

// ---------------------------------------------------------------------------
// Backward compatibility
// ---------------------------------------------------------------------------

test("contentText, userBlocks, historyHash remain backward compatible", () => {
  assert.equal(contentText("hello"), "hello");
  assert.equal(contentText([{ type: "text", text: "a" }, { type: "image", data: "x", mimeType: "image/png" }]), "a\n[image]");
  assert.deepEqual(userBlocks(user("hi")), [{ type: "text", text: "hi" }]);
  assert.deepEqual(
    userBlocks(
      user([
        { type: "text", text: "look" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ]),
    ),
    [
      { type: "text", text: "look" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ],
  );
  const h1 = historyHash([user("a"), assistant("b")]);
  const h2 = historyHash([user("a"), assistant("b")]);
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------------------
// splitTurnMessages
// ---------------------------------------------------------------------------

test("splitTurnMessages uses a matching synced prefix and leaves trailing users as the turn", () => {
  const history = [user("u1"), assistant("a1")];
  const synced = { syncedLength: history.length, syncedHash: historyHash(history) };
  const injected = user("<helios_memory_map>ctx</helios_memory_map>");
  const real = user("real request");
  const split = splitTurnMessages([...history, injected, real], synced);
  assert.equal(split.history.length, 2);
  assert.deepEqual(split.turnMessages, [injected, real]);

  const sys = { role: "system", content: "sys" };
  const withSystem = splitTurnMessages([sys, ...history, injected, real], synced);
  assert.deepEqual(withSystem.history, history);
  assert.deepEqual(withSystem.turnMessages, [injected, real]);
});

test("splitTurnMessages falls back when hash mismatches or synced suffix has non-user", () => {
  const history = [user("u1"), assistant("a1")];
  const badHash = { syncedLength: 2, syncedHash: "deadbeef" };
  const splitBad = splitTurnMessages([...history, user("u2")], badHash);
  assert.deepEqual(splitBad.history, history);
  assert.deepEqual(splitBad.turnMessages, [user("u2")]);

  const synced = { syncedLength: 1, syncedHash: historyHash([history[0]]) };
  const splitNonUser = splitTurnMessages([...history, user("u2")], synced);
  // suffix after syncedLength is [a1, u2] -> not all user, so fallback collects just u2
  assert.deepEqual(splitNonUser.history, history);
  assert.deepEqual(splitNonUser.turnMessages, [user("u2")]);
});

test("splitTurnMessages scans backwards for contiguous trailing user messages without synced state", () => {
  const messages = [user("u1"), assistant("a1"), user("ctx"), user("real")];
  const split = splitTurnMessages(messages);
  assert.deepEqual(split.history, [user("u1"), assistant("a1")]);
  assert.deepEqual(split.turnMessages, [user("ctx"), user("real")]);

  const onlyUsers = [user("a"), user("b")];
  const allUsers = splitTurnMessages(onlyUsers);
  assert.deepEqual(allUsers.history, []);
  assert.deepEqual(allUsers.turnMessages, onlyUsers);

  const empty = splitTurnMessages([]);
  assert.deepEqual(empty, { history: [], turnMessages: [] });
});

// ---------------------------------------------------------------------------
// isInjectedContextMessage + turnUserBlocks
// ---------------------------------------------------------------------------

test("isInjectedContextMessage recognizes single XML-like context blocks only", () => {
  assert.equal(isInjectedContextMessage(user("<helios_memory_map>\n  <note>x</note>\n</helios_memory_map>")), true);
  assert.equal(
    isInjectedContextMessage(user('<archon_project_anchor project="pi-agy">rules</archon_project_anchor>')),
    true,
  );
  assert.equal(isInjectedContextMessage(user("  <system-reminder>be careful</system-reminder>  ")), true);
  assert.equal(isInjectedContextMessage(user("<custom_tag a='1'>hello</custom_tag>")), true);
  assert.equal(isInjectedContextMessage(user("")), false);
  assert.equal(isInjectedContextMessage(user("<a></a>")), true);

  assert.equal(isInjectedContextMessage(user("normal text")), false);
  assert.equal(isInjectedContextMessage(user("prefix <helios_memory_map>x</helios_memory_map>")), false);
  assert.equal(isInjectedContextMessage(user("<a>x</a><b>y</b>")), false);
  assert.equal(isInjectedContextMessage(user("<a>x</a> trailing")), false);
  assert.equal(isInjectedContextMessage(user("<a>unclosed")), false);
  assert.equal(isInjectedContextMessage(user("<a/>")), false);
  assert.equal(isInjectedContextMessage(assistant("<a>x</a>")), false);
  assert.equal(
    isInjectedContextMessage(
      user([
        { type: "text", text: "<helios_memory_map>x</helios_memory_map>" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ]),
    ),
    false,
  );
});

test("turnUserBlocks keeps injected context first and real user messages (with images) last", () => {
  assert.deepEqual(turnUserBlocks([]), []);
  assert.deepEqual(turnUserBlocks([user("solo")]), [{ type: "text", text: "solo" }]);

  const helios = user("<helios_memory_map>memory context</helios_memory_map>");
  const archon = user("<archon_project_anchor>anchor context</archon_project_anchor>");
  const realWithImage = user([
    { type: "text", text: "real request text" },
    { type: "image", data: "img-data", mimeType: "image/png" },
  ]);
  const blocks = turnUserBlocks([helios, realWithImage, archon]);
  assert.equal(blocks.length, 3, "injected context condensed into one text block + real blocks");
  assert.equal(blocks[0].type, "text");
  assert.ok(blocks[0].text.includes("memory context"));
  assert.ok(blocks[0].text.includes("anchor context"));
  assert.deepEqual(blocks[1], { type: "text", text: "real request text" });
  assert.deepEqual(blocks[2], { type: "image", data: "img-data", mimeType: "image/png" });

  const secondReal = user([
    { type: "text", text: "second real" },
    { type: "image", data: "img-2", mimeType: "image/jpeg" },
  ]);
  const multi = turnUserBlocks([helios, realWithImage, secondReal]);
  assert.equal(multi[0].type, "text");
  assert.ok(multi[0].text.includes("memory context"));
  assert.deepEqual(
    multi.slice(1),
    [
      { type: "text", text: "real request text" },
      { type: "image", data: "img-data", mimeType: "image/png" },
      { type: "text", text: "second real" },
      { type: "image", data: "img-2", mimeType: "image/jpeg" },
    ],
  );
});

// ---------------------------------------------------------------------------
// historyPreamble
// ---------------------------------------------------------------------------

test("historyPreamble produces the readable framed format when within budget", () => {
  assert.equal(historyPreamble([]), undefined);
  assert.equal(historyPreamble([{ role: "system", content: "sys" }]), undefined);

  const history = [
    { role: "system", content: "sys" },
    user("earlier ask"),
    {
      role: "assistant",
      content: [
        { type: "text", text: "thinking out loud" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
      ],
    },
    toolResult("file list"),
  ];
  const out = historyPreamble(history);
  assert.ok(out.includes("<transcript>"));
  assert.ok(out.includes("</transcript>"));
  assert.ok(out.includes("## User\nearlier ask"));
  assert.ok(out.includes("## Assistant\nthinking out loud"));
  assert.ok(out.includes("## Assistant called `bash`"));
  assert.ok(out.includes("## Tool result for `bash`\nfile list"));
  assert.ok(!out.includes("sys"));
});

test("historyPreamble enforces custom maxChars while keeping recent turns and earliest excerpt", () => {
  const messages = [];
  for (let i = 0; i < 40; i += 1) {
    messages.push(user(`EARLIEST-REQUEST-MARKER ${i} ` + "x".repeat(2000)));
    messages.push(assistant(`ASSISTANT-${i} ` + "y".repeat(2000)));
  }
  const maxChars = 12_000;
  const out = historyPreamble(messages, { maxChars });
  assert.ok(out.length <= maxChars, `expected <= ${maxChars}, got ${out.length}`);
  assert.ok(out.startsWith("Earlier conversation"));
  assert.ok(out.includes("<transcript>"));
  assert.ok(out.includes("</transcript>"));
  assert.ok(out.includes("Latest user message follows."));
  assert.ok(out.includes("ASSISTANT-39"), "must keep the most recent message");
  assert.ok(out.includes("ASSISTANT-38"), "must keep several recent messages");
  assert.ok(out.includes("omitted to stay within agy input budget"), "must carry an omission marker");
  assert.ok(out.includes("EARLIEST-REQUEST-MARKER 0"), "must keep a head excerpt of earliest user message");
  assert.ok(!out.includes("ASSISTANT-0 "), "old middle messages should be omitted");
});

test("historyPreamble clips one huge message instead of crowding out recent turns", () => {
  const huge = "H".repeat(50_000);
  const messages = [
    user("first user message"),
    assistant("old reply"),
    user(huge),
    assistant("MOST-RECENT-REPLY"),
  ];
  const out = historyPreamble(messages, { maxChars: 20_000 });
  assert.ok(out.length <= 20_000, `expected <= 20000, got ${out.length}`);
  assert.ok(out.includes("MOST-RECENT-REPLY"), "recent reply must survive");
  assert.ok(out.includes("characters clipped"), "huge entry must be clipped");
  assert.ok(out.includes("first user message"), "earliest user excerpt must survive");
});

test("historyPreamble default 85k budget is strictly enforced", () => {
  const messages = [user("start"), assistant("a".repeat(120_000))];
  const out = historyPreamble(messages);
  assert.ok(out.length <= 85_000, `expected <= 85000, got ${out.length}`);
  assert.ok(out.includes("<transcript>"));
});

// ---------------------------------------------------------------------------
// summarizer
// ---------------------------------------------------------------------------

const COMPACTION_SYSTEM =
  "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

const BUG_REPORT_SYSTEM =
  "You are helping a user file a bug report about pi, the coding agent they are talking to. You will be shown the conversation transcript. Write a report for the pi developers describing what the user was doing and what went wrong.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the report.";

test("extractSystemPrompt combines systemPrompt and system-role messages", () => {
  const combined = extractSystemPrompt({
    systemPrompt: "primary prompt",
    messages: [
      { role: "system", content: "extra system A" },
      user("hello"),
      { role: "system", content: "extra system B" },
    ],
  });
  assert.equal(combined, "primary prompt\n\nextra system A\n\nextra system B");
  assert.equal(extractSystemPrompt({ messages: [user("hi")] }), "");
});

test("isSummarizationRequest detects all three Pi internal summarization paths", () => {
  // (a) compaction / branch summary
  assert.equal(
    isSummarizationRequest({
      systemPrompt: COMPACTION_SYSTEM,
      messages: [user("<conversation>long history</conversation>\n\nCreate a structured context checkpoint summary")],
    }),
    true,
  );
  assert.equal(
    isSummarizationRequest({
      messages: [user("<conversation>....</conversation>\n\nThe messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use.")],
    }),
    true,
  );
  assert.equal(
    isSummarizationRequest({
      messages: [user("<conversation>....</conversation>\n\n<previous-summary>old</previous-summary>\n\nUpdate the existing structured summary with new information.")],
    }),
    true,
  );
  assert.equal(
    isSummarizationRequest({
      messages: [user("# Conversation\nUser: hi\n\n# Instructions\nTURN_PREFIX SUMMARIZATION")],
    }),
    true,
  );
  // (b) bug report summary
  assert.equal(
    isSummarizationRequest({ systemPrompt: BUG_REPORT_SYSTEM, messages: [user("write the report")] }),
    true,
  );
  assert.equal(
    isSummarizationRequest({ systemPrompt: "Something helpful. ONLY output the report.", messages: [user("x")] }),
    true,
  );
  // (c) generic non-continuation summary system prompt
  assert.equal(
    isSummarizationRequest({
      systemPrompt: "Do NOT continue the conversation. ONLY output a short summary.",
      messages: [user("summarize"), assistant("ok")],
    }),
    true,
  );
});

test("isSummarizationRequest does not false-positive on normal conversations", () => {
  assert.equal(
    isSummarizationRequest({
      systemPrompt: "You are a helpful coding assistant.",
      messages: [user("normal question"), assistant("normal answer"), user("follow-up")],
    }),
    false,
  );
  assert.equal(
    isSummarizationRequest({
      messages: [user("please summarize this into a paragraph")],
    }),
    false,
  );
  assert.equal(
    isSummarizationRequest({
      systemPrompt: "You are a helpful assistant. ONLY output valid JSON.",
      messages: [user("hi")],
    }),
    false,
  );
});

test("isCacheWarmingProbe is true only for maxTokens 1 non-summarization requests", () => {
  const normal = { systemPrompt: "helpful", messages: [user("hi")] };
  assert.equal(isCacheWarmingProbe(normal, { maxTokens: 1 }), true);
  assert.equal(isCacheWarmingProbe(normal, { maxTokens: 1, cacheRetention: "short" }), true);
  assert.equal(isCacheWarmingProbe(normal, { maxTokens: 2 }), false);
  assert.equal(isCacheWarmingProbe(normal, {}), false);
  const summary = { systemPrompt: COMPACTION_SYSTEM, messages: [user("summarize")] };
  assert.equal(isCacheWarmingProbe(summary, { maxTokens: 1 }), false);
});

test("buildSafeSummaryPrompt prepends/appends zero-tool instructions for normal size", () => {
  const prompt = buildSafeSummaryPrompt("Be accurate.", "<conversation>hello</conversation>\n\n# Summary Format\n- item");
  assert.ok(prompt.startsWith("CRITICAL SYSTEM INSTRUCTION: You are ONLY a text summarizer."));
  assert.ok(prompt.includes("Do NOT call ANY tools"));
  assert.ok(prompt.includes("Do NOT continue or execute any task in the transcript"));
  assert.ok(prompt.includes("Output ONLY the requested summary text"));
  assert.ok(prompt.includes("Be accurate."));
  assert.ok(prompt.includes("<conversation>hello</conversation>"));
  assert.ok(prompt.includes("# Summary Format\n- item"));
  assert.ok(prompt.includes("REMINDER: You are ONLY a text summarizer."));
  assert.ok(prompt.indexOf("REMINDER:") > prompt.indexOf("# Summary Format"));
});

test("buildSafeSummaryPrompt trims only the middle of <conversation> and preserves instructions under 90KB", () => {
  const systemPrompt = "SYSTEM-PROMPT-KEEP " + "S".repeat(2000);
  const head = "CONVERSATION-HEAD-MARKER " + "h".repeat(1000);
  const middle = "x".repeat(200_000) + "MIDDLE-ONLY-TOKEN" + "y".repeat(200_000);
  const tail = "t".repeat(1000) + " CONVERSATION-TAIL-MARKER";
  const previousSummary = "PREVIOUS-SUMMARY-KEEP " + "P".repeat(3000);
  const formatInstructions = "## Format Instructions\nSUMMARY-FORMAT-KEEP\n- preserve this trailing section";
  const userText = `<conversation>\n${head}\n${middle}\n${tail}\n</conversation>\n\n<previous-summary>\n${previousSummary}\n</previous-summary>\n\n${formatInstructions}`;

  const result = buildSafeSummaryPrompt(systemPrompt, userText);
  assert.ok(result.length <= 90_000, `expected <= 90000, got ${result.length}`);
  assert.ok(result.startsWith("CRITICAL SYSTEM INSTRUCTION:"));
  assert.ok(result.includes(systemPrompt), "leading system prompt must stay intact");
  assert.ok(result.includes("<previous-summary>\n" + previousSummary + "\n</previous-summary>"), "previous summary must stay intact");
  assert.ok(result.includes(formatInstructions), "trailing format instructions must stay intact");
  assert.ok(result.endsWith("Output ONLY the requested summary text."), "closing reminder must be at the very end");
  assert.ok(result.includes("CONVERSATION-HEAD-MARKER"), "head of conversation must stay");
  assert.ok(result.includes("CONVERSATION-TAIL-MARKER"), "tail of conversation must stay");
  assert.ok(!result.includes("MIDDLE-ONLY-TOKEN"), "middle must be trimmed");
  assert.match(result, /\[\.\.\. \d+ characters omitted from middle of conversation \.\.\.\]/u);

  // 30% head / 70% tail allocation inside the conversation body
  const headIndex = result.indexOf("CONVERSATION-HEAD-MARKER");
  const tailIndex = result.indexOf("CONVERSATION-TAIL-MARKER");
  const omittedMatch = /\[\.\.\. (\d+) characters omitted from middle of conversation \.\.\.\]/u.exec(result);
  assert.ok(headIndex >= 0 && tailIndex > headIndex && omittedMatch);
  const markerIndex = result.indexOf(omittedMatch[0]);
  const headSlice = result.slice(headIndex, markerIndex);
  const tailSlice = result.slice(markerIndex + omittedMatch[0].length, tailIndex + "CONVERSATION-TAIL-MARKER".length);
  assert.ok(tailSlice.length > headSlice.length * 1.5, "tail should receive ~70% of the body budget");
});

test("buildSafeSummaryPrompt handles # Conversation / # Instructions format and custom maxChars", () => {
  const body = "BODY-HEAD " + "b".repeat(20_000) + " BODY-TAIL";
  const userText = `# Conversation\n${body}\n\n# Instructions\nFORMAT-KEEP\n- trailing`;
  const result = buildSafeSummaryPrompt("SYS", userText, { maxChars: 8_000 });
  assert.ok(result.length <= 8_000, `expected <= 8000, got ${result.length}`);
  assert.ok(result.includes("# Instructions\nFORMAT-KEEP\n- trailing"), "instructions must stay intact");
  assert.ok(result.includes("BODY-HEAD"));
  assert.ok(result.includes("BODY-TAIL"));
  assert.ok(result.includes("characters omitted from middle of conversation"));
});

// ---------------------------------------------------------------------------
// pickDirectSummaryModels + DirectSummarizer registry
// ---------------------------------------------------------------------------

test("pickDirectSummaryModels filters agy routes, honors preference, and ranks deterministically", () => {
  const available = [
    { provider: "agy-acp", id: "gemini-4-neon", api: "agy-acp" },
    { provider: "custom", id: "virt", api: "pi-virtual" },
    { provider: "x", id: "via-agy", api: "agy-acp" },
    { provider: "", id: "missing-provider" },
    { provider: "p", id: "" },
    { provider: "deepseek", id: "deepseek-reasoner", api: "openai-completions", reasoning: true, contextWindow: 128_000 },
    { provider: "deepseek", id: "deepseek-chat", api: "openai-completions", reasoning: false, contextWindow: 64_000 },
    {
      provider: "google",
      id: "gemini-2.5-flash",
      api: "google-generative-ai",
      reasoning: false,
      contextWindow: 128_000,
      cost: { input: 0.1, output: 0.4 },
    },
    { provider: "z", id: "tiny-lite", api: "openai-completions", reasoning: false, contextWindow: 16_000 },
  ];

  const ranked = pickDirectSummaryModels(available, "deepseek/deepseek-chat");
  assert.equal(ranked[0].provider, "deepseek");
  assert.equal(ranked[0].id, "deepseek-chat");
  assert.ok(ranked.every((m) => m.provider !== "agy-acp" && m.api !== "agy-acp" && m.api !== "pi-virtual"));
  assert.ok(ranked.every((m) => m.provider && m.id));
  // Fast adequate-context model beats heavy reasoning model
  const flashIndex = ranked.findIndex((m) => m.id === "gemini-2.5-flash");
  const reasonerIndex = ranked.findIndex((m) => m.id === "deepseek-reasoner");
  const tinyIndex = ranked.findIndex((m) => m.id === "tiny-lite");
  assert.ok(flashIndex < reasonerIndex, "fast model should rank ahead of heavy reasoning");
  assert.ok(tinyIndex > flashIndex, "low-context model should rank lower");

  // Preferred by bare id
  const byId = pickDirectSummaryModels(available, "gemini-2.5-flash");
  assert.equal(byId[0].id, "gemini-2.5-flash");

  // Deterministic across shuffled input for the non-preferred remainder
  const shuffled = [...available].reverse();
  const rankedShuffled = pickDirectSummaryModels(shuffled, "deepseek/deepseek-chat");
  assert.deepEqual(
    rankedShuffled.map((m) => `${m.provider}/${m.id}`),
    ranked.map((m) => `${m.provider}/${m.id}`),
  );
  // Input array is not mutated
  assert.equal(available[0].provider, "agy-acp");
});

test("setDirectSummarizer/getDirectSummarizer registry", () => {
  assert.equal(getDirectSummarizer(), undefined);
  const fn = async () => "summary";
  setDirectSummarizer(fn);
  assert.equal(getDirectSummarizer(), fn);
  setDirectSummarizer(undefined);
  assert.equal(getDirectSummarizer(), undefined);
});

// ---------------------------------------------------------------------------
// normalizeAgyUsage
// ---------------------------------------------------------------------------

test("normalizeAgyUsage divides cumulative multi-step counters (2.34M case)", () => {
  const out = normalizeAgyUsage(
    { inputTokens: 2_340_000, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 500, thoughtTokens: 200 },
    { llmRounds: 20, contextWindow: 200_000, isError: false },
  );
  assert.equal(out.input, 117_000);
  assert.equal(out.cacheRead, 0);
  assert.equal(out.cacheWrite, 0);
  assert.equal(out.output, 500);
  assert.equal(out.reasoning, 200);
  assert.equal(out.totalTokens, 117_500);
  assert.ok(out.input + out.cacheRead <= 200_000, "must not look like an overflow");
});

test("normalizeAgyUsage caps multi-step prompt context at 92% of context window", () => {
  const out = normalizeAgyUsage(
    { inputTokens: 4_000_000, cachedReadTokens: 1_000_000, cachedWriteTokens: 400, outputTokens: 1000, thoughtTokens: 300 },
    { llmRounds: 2, contextWindow: 200_000, isError: false },
  );
  const cap = Math.floor(200_000 * 0.92);
  assert.ok(out.input + out.cacheRead <= cap, `expected <= ${cap}, got ${out.input + out.cacheRead}`);
  assert.equal(out.input + out.cacheRead, cap);
  // proportional 4:1 raw input:cacheRead
  assert.ok(Math.abs(out.input - cap * 0.8) <= 1);
  assert.ok(Math.abs(out.cacheRead - cap * 0.2) <= 1);
  assert.equal(out.output, 1000);
  assert.equal(out.reasoning, 300);
  assert.equal(out.totalTokens, out.input + out.output + out.cacheRead + out.cacheWrite);

  // Errors are not capped (so genuine errors can still surface context state).
  const errOut = normalizeAgyUsage(
    { inputTokens: 4_000_000, cachedReadTokens: 1_000_000, outputTokens: 0 },
    { llmRounds: 2, contextWindow: 200_000, isError: true },
  );
  assert.equal(errOut.input, 2_000_000);
  assert.equal(errOut.cacheRead, 500_000);
});

test("normalizeAgyUsage prefers latestStepContextTokens as authoritative prompt context", () => {
  const out = normalizeAgyUsage(
    { inputTokens: 100, cachedReadTokens: 900, cachedWriteTokens: 700, outputTokens: 123, thoughtTokens: 45 },
    { llmRounds: 5, latestStepContextTokens: 50_000, contextWindow: 200_000, isError: false },
  );
  assert.equal(out.input, 5_000);
  assert.equal(out.cacheRead, 45_000);
  assert.equal(out.input + out.cacheRead, 50_000);
  assert.equal(out.cacheWrite, 0);
  assert.equal(out.output, 123);
  assert.equal(out.reasoning, 45);
  assert.equal(out.totalTokens, 50_000 + 123);

  const noBreakdown = normalizeAgyUsage(
    { inputTokens: 0, cachedReadTokens: 0, outputTokens: 10 },
    { llmRounds: 3, latestStepContextTokens: 12_345 },
  );
  assert.equal(noBreakdown.input, 12_345);
  assert.equal(noBreakdown.cacheRead, 0);
  assert.equal(noBreakdown.totalTokens, 12_355);
});

test("normalizeAgyUsage passes through single-round usage and sanitizes junk values", () => {
  const single = normalizeAgyUsage(
    { inputTokens: 1000, cachedReadTokens: 200, cachedWriteTokens: 50, outputTokens: 30, thoughtTokens: 10 },
    { llmRounds: 1 },
  );
  assert.deepEqual(single, { input: 1000, output: 30, cacheRead: 200, cacheWrite: 50, reasoning: 10, totalTokens: 1280 });

  const multiNoCap = normalizeAgyUsage(
    { inputTokens: 1000, cachedReadTokens: 200, cachedWriteTokens: 50, outputTokens: 30, thoughtTokens: 10 },
    { llmRounds: 2 },
  );
  assert.equal(multiNoCap.input, 500);
  assert.equal(multiNoCap.cacheRead, 100);
  assert.equal(multiNoCap.cacheWrite, 25);
  assert.equal(multiNoCap.output, 30);
  assert.equal(multiNoCap.totalTokens, 655);

  const junk = normalizeAgyUsage(
    { inputTokens: NaN, cachedReadTokens: -5, cachedWriteTokens: undefined, outputTokens: Number.POSITIVE_INFINITY },
    { llmRounds: 0 },
  );
  assert.deepEqual(junk, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 });
});

// ---------------------------------------------------------------------------
// preventOuterPiRetry
// ---------------------------------------------------------------------------

async function loadRealRetryChecker() {
  if (process.env.PI_AI_RETRY_MODULE && existsSync(process.env.PI_AI_RETRY_MODULE)) {
    try {
      const mod = await import(pathToFileURL(process.env.PI_AI_RETRY_MODULE).href);
      if (typeof mod.isRetryableAssistantError === "function") return mod.isRetryableAssistantError;
    } catch {
      // fall through
    }
  }
  try {
    const mod = await import("@earendil-works/pi-ai/compat");
    if (typeof mod.isRetryableAssistantError === "function") return mod.isRetryableAssistantError;
  } catch {
    // fall through to the exact-pattern replica
  }
  return undefined;
}

// Exact copy of Pi's retryable patterns (and non-retryable limit pre-check) from
// @earendil-works/pi-ai dist/utils/retry.js, used when the real package is not resolvable.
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

function fallbackChecker(message) {
  if (!message || NON_RETRYABLE_LIMIT.test(message)) return false;
  return RETRYABLE_FALLBACK.test(message);
}

const realChecker = await loadRealRetryChecker();
const checker = realChecker ?? fallbackChecker;

function isRetryableText(text) {
  if (realChecker) {
    return realChecker({ role: "assistant", stopReason: "error", errorMessage: text });
  }
  return fallbackChecker(text);
}

const RETRYABLE_SAMPLES = [
  "HTTP 503 Service Unavailable",
  "HTTP 429 Too Many Requests: rate limit exceeded",
  "Upstream overloaded, server_busy",
  "Request timed out after 60s",
  "timeout while reading response",
  "The server returned 502",
  "service unavailable",
  "service temporarily unavailable",
  "provider temporarily unavailable",
  "internal server error",
  "internal error",
  "connection closed by peer",
  "connection reset by peer",
  "connection refused",
  "connection lost",
  "connection error",
  "read ECONNRESET",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "write EPIPE",
  "getaddrinfo ENOTFOUND api.example.com; EAI_AGAIN",
  "socket hang up",
  "fetch failed",
  "socket terminated",
  "ResourceExhausted: quota",
  "please retry your request",
  "try your request again",
  "you can retry your request",
  "retry delay exceeded",
  "stream was interrupted",
  "stream ended without message_stop",
  "Provider returned an error",
  "network error",
  "connection to the provider was reset",
  "ended the response before it was complete",
  "reported a failure while generating the response",
  "pending stream has been canceled",
  "upstream connect error",
  "reset before headers",
  "http2 request did not get a response",
  "provider finish_reason: error",
  "provider stopped with: error",
  "provider stopped with: malformed_response",
  "returned an empty response",
  "stopped before completing the response",
  "stream disconnected before completion",
  "cut short after the reply had begun",
  '{"type":"api_error","error":"boom"}',
  "exceeded request buffer limit while retrying upstream",
  "unable to forward upstream",
  "upstream_stream_read_error",
  "upstream SSE stream failed",
  "request to https://api.example.com failed, reason: socket hang up",
  "throttling error: slow",
  "rate increased too quickly",
  "model is at capacity",
  "admission ceiling",
  "currently experiencing high demand",
  "servers are currently busy",
  "websocket closed",
  "websocket_error",
  "websocket connection limit reached",
  "other side closed",
  "HTTP 520",
  "HTTP 524",
  "HTTP 525",
  "provider stopped with: malformed_response",
  "subscription_sharing_usage_unavailable",
  "subscription_sharing_user_unavailable",
  "repeat the request later",
];

test("retry checker is the real Pi classifier when available and flags all raw samples", () => {
  for (const sample of RETRYABLE_SAMPLES) {
    assert.equal(isRetryableText(sample), true, `raw sample should be retryable: ${sample}`);
  }
});

test("preventOuterPiRetry neutralizes every retryable sample and preserves diagnostics", () => {
  for (const sample of RETRYABLE_SAMPLES) {
    const safe = preventOuterPiRetry(sample);
    assert.equal(isRetryableText(safe), false, `sanitized text must not be retryable: ${sample} -> ${safe}`);
    assert.ok(safe.length > 0);
  }

  const http = preventOuterPiRetry("HTTP 503 Service Unavailable");
  assert.ok(http.includes("HTTP503"), http);
  assert.ok(http.includes("不可用"), http);

  const timeout = preventOuterPiRetry("Request timed out after 60s");
  assert.ok(timeout.includes("超时"), timeout);
  assert.ok(timeout.includes("60s"), timeout);

  const temp = preventOuterPiRetry("temporarily unavailable");
  assert.equal(isRetryableText(temp), false);
  assert.ok(temp.includes("不可用"), temp);

  const mixed = preventOuterPiRetry("429 Too Many Requests: rate limit exceeded (request id ABC123)");
  assert.ok(mixed.includes("HTTP429"), mixed);
  assert.ok(mixed.includes("请求过于频繁"), mixed);
  assert.ok(mixed.includes("限流"), mixed);
  assert.ok(mixed.includes("ABC123"), mixed);
});

test("preventOuterPiRetry appends the exhausted-retries notice only when applicable", () => {
  const base = preventOuterPiRetry("HTTP 503 timeout");
  assert.ok(!base.includes("插件已自动重试"));
  const withZero = preventOuterPiRetry("HTTP 503 timeout", 0);
  assert.equal(withZero, base);
  const exhausted = preventOuterPiRetry("HTTP 503 timeout", 3);
  assert.ok(exhausted.includes("（插件已自动重试 3 次仍失败，已停止自动重试，请稍后手动重试或切换模型）"));
  assert.equal(isRetryableText(exhausted), false, "exhausted notice must not re-trigger outer retry");
});
