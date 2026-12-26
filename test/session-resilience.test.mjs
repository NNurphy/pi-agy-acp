import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@earendil-works/pi-ai") {
    return { shortCircuit: true, url: "mock:pi-ai" };
  }
  if (specifier === "./session.ts" && context.parentURL?.includes("/src/index.ts")) {
    return { shortCircuit: true, url: "mock:session" };
  }
  if (specifier === "./stream.ts" && context.parentURL?.includes("/src/index.ts")) {
    return { shortCircuit: true, url: "mock:stream" };
  }
  if (specifier === "./acp-client.ts" && context.parentURL?.includes("/src/models.ts")) {
    return { shortCircuit: true, url: "mock:acp-client" };
  }
  if (specifier === "node:child_process" && context.parentURL?.includes("/src/models.ts")) {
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
        export function createProvider(input) {
          const baseline = input.models ?? [];
          let all = baseline;
          const setModels = (next) => {
            const merged = [...baseline];
            const indexByKey = new Map();
            merged.forEach((model, index) => indexByKey.set(model.id, index));
            for (const model of next) {
              const index = indexByKey.get(model.id);
              if (index !== undefined) merged[index] = model;
              else {
                indexByKey.set(model.id, merged.length);
                merged.push(model);
              }
            }
            all = merged;
          };
          return {
            ...input,
            getModels: () => all,
            getAllModels: () => all,
            setModels,
          };
        }
        export function registerSessionResourceCleanup() {}
      \`,
    };
  }
  if (url === "mock:session") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`
        export function forget() {}
        export function liveSessions() { return []; }
        export function setPermissionUi() {}
        export function setSessionCwd() {}
      \`,
    };
  }
  if (url === "mock:stream") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`
        export function describeTool() { return ""; }
        export function setStatusUi() {}
        export function streamAgyAcp() { throw new Error("not used"); }
      \`,
    };
  }
  if (url === "mock:acp-client") {
    return {
      shortCircuit: true,
      format: "module",
      source: \`
        export function agyEnvironment(env) { return { ...process.env, ...env }; }
        export function killProcessTree(child) { try { child.kill(); } catch {} }
      \`,
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);

const { writeJsonAtomic } = await import("../src/atomic-json.ts");

function tempEnv(prefix, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cockpitFile = join(dir, "current_account.json");
  const accountsFile = join(dir, "pi-agy-acp-accounts.json");
  const modelsStorePath = join(dir, "models-store.json");
  const spawnLog = join(dir, "spawns.jsonl");
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
if (process.argv[2] === "models") process.stdout.write("gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n");
`,
    "utf8",
  );
  const prev = {};
  const env = {
    PI_AGY_STATE_DIR: dir,
    PI_AGY_ACCOUNTS_FILE: accountsFile,
    PI_AGY_ACCOUNT_SOURCE_FILE: cockpitFile,
    PI_AGY_COMMAND: fakeAgy,
    ...extra,
  };
  for (const [key, value] of Object.entries(env)) {
    prev[key] = process.env[key];
    process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  return { dir, cockpitFile, accountsFile, modelsStorePath, spawnLog, fakeAgy, restore };
}

function writeAccounts(file, accounts, accountSource = "auto") {
  writeFileSync(file, JSON.stringify({ version: 1, accountSource, accounts }, null, 2) + "\n", "utf8");
}

function writeCockpit(file, email) {
  writeFileSync(file, JSON.stringify({ email }, null, 2) + "\n", "utf8");
}

function catalogueDoc(accounts) {
  const entries = {};
  for (const [key, rows] of Object.entries(accounts)) {
    entries[key] = { rows, updatedAt: Date.now(), source: "cli", failures: { attempts: 0, lastAt: 0 } };
  }
  return {
    accounts: entries,
    ledger: { day: "", spawned: 0, byReason: {} },
    gate: { starts: [], cooldownUntil: 0 },
  };
}

function writeCatalogue(dir, doc) {
  writeFileSync(join(dir, "pi-agy-acp-catalogue.json"), JSON.stringify(doc, null, 2) + "\n", "utf8");
}

function makeHost(modelsStorePath) {
  const providers = [];
  const commands = new Map();
  const handlers = new Map();
  const notifications = [];

  const modelRegistry = {
    async refresh({ providers: ids, allowNetwork, signal } = {}) {
      const errors = new Map();
      for (const provider of providers) {
        if (ids && !ids.includes(provider.id)) continue;
        if (!allowNetwork) continue;
        try {
          const next = await provider.fetchModels({ signal: signal ?? new AbortController().signal });
          provider.setModels?.(next);
          let store = {};
          try {
            store = JSON.parse(readFileSync(modelsStorePath, "utf8"));
          } catch {}
          store[provider.id] = { models: next, checkedAt: Date.now() };
          writeFileSync(modelsStorePath, JSON.stringify(store, null, 2) + "\n", "utf8");
        } catch (error) {
          errors.set(provider.id, error instanceof Error ? error : new Error(String(error)));
        }
      }
      return { aborted: false, errors };
    },
  };

  const ctx = {
    hasUI: true,
    signal: new AbortController().signal,
    modelRegistry,
    sessionManager: { getBranch: () => [] },
    model: { provider: "deepseek", id: "deepseek-flash" },
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      setStatus: () => {},
    },
  };

  const pi = {
    registerProvider: (provider) => providers.push(provider),
    registerCommand: (name, def) => commands.set(name, def),
    on: (event, fn) => handlers.set(event, fn),
  };

  return { providers, commands, handlers, notifications, ctx, pi, modelRegistry };
}

function shutdownQuit(host) {
  host.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, host.ctx);
}

function ids(models) {
  return models.map((model) => model.id);
}

test("P1: startup provider exposes cached models immediately and converges when switching to a smaller account", async () => {
  const env = tempEnv("agy-p1-");
  try {
    writeAccounts(env.accountsFile, [
      { id: "big", label: "Big", match: { email: "big@example.com" } },
      { id: "small", label: "Small", match: { email: "small@example.com" } },
    ]);
    writeCockpit(env.cockpitFile, "big@example.com");
    writeCatalogue(
      env.dir,
      catalogueDoc({
        "account:big": [
          { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
          { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
        ],
        "account:small": [{ id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" }],
      }),
    );

    const catalogue = await import("../src/catalogue.ts");
    const { default: agyAcpExtension } = await import(`../src/index.ts?p1=${Date.now()}`);
    const host = makeHost(env.modelsStorePath);
    agyAcpExtension(host.pi);
    const provider = host.providers[0];

    // Nothing called fetchModels/refresh yet: cached models must already resolve synchronously.
    assert.deepEqual(ids(provider.getModels()).sort(), ["claude-opus-5-5", "gemini-4-neon"]);
    assert.deepEqual(ids(provider.getAllModels()).sort(), ["claude-opus-5-5", "gemini-4-neon"]);

    writeCockpit(env.cockpitFile, "small@example.com");
    await host.modelRegistry.refresh({ providers: ["agy-acp"], allowNetwork: true });

    assert.deepEqual(ids(provider.getModels()), ["gemini-4-hydrogen"]);
    assert.deepEqual(ids(provider.getAllModels()), ["gemini-4-hydrogen"]);
    const filtered = provider.filterModels(provider.getAllModels()).map((model) => model.id);
    assert.deepEqual(filtered, ["gemini-4-hydrogen"]);
    assert.equal(catalogue.spawnLedger().spawned, 0, "cached catalogues must not spawn agy");
    assert.equal(existsSync(env.spawnLog), false, "no agy process should have been started");
    shutdownQuit(host);
  } finally {
    env.restore();
  }
});

test("P2: atomic writes leave no temp files and corrupted catalogues are never overwritten", async () => {
  const env = tempEnv("agy-p2-");
  try {
    const atomicPath = join(env.dir, "atomic-sample.json");
    writeJsonAtomic(atomicPath, { hello: "world" });
    assert.deepEqual(JSON.parse(readFileSync(atomicPath, "utf8")), { hello: "world" });
    assert.deepEqual(readdirSync(env.dir).filter((name) => name.endsWith(".tmp")), []);

    const catalogueFile = join(env.dir, "pi-agy-acp-catalogue.json");
    const corrupted = '{"accounts":{"account:x":{"rows":[{"id":"gemini-4-neon-high","label":"half';
    writeFileSync(catalogueFile, corrupted, "utf8");

    const catalogue = await import(`../src/catalogue.ts?p2=${Date.now()}`);
    const originalError = console.error;
    const logs = [];
    console.error = (...args) => logs.push(args.map(String).join(" "));
    try {
      assert.deepEqual(catalogue.readCatalogue().rows, []);
      assert.ok(logs.length >= 1, "corrupted catalogue must log a diagnostic line");
      assert.ok(logs.some((line) => line.includes("模型目录")), `diagnostic log was: ${logs.join(" | ")}`);
      assert.ok(logs.every((line) => !line.includes("gemini-4-neon-high")), "diagnostic must not cite file contents");

      catalogue.rememberCatalogue([{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }], "cli");
      catalogue.recordSpawn("manual");
      catalogue.recordRefreshFailure();
      catalogue.startCooldown(60_000, "test");
      catalogue.clearCooldown();
    } finally {
      console.error = originalError;
    }
    assert.equal(readFileSync(catalogueFile, "utf8"), corrupted, "corrupted catalogue file must stay untouched");
    assert.ok(logs.length >= 3, "each skipped write should emit a short warning");

    // Top-level JSON that is neither an object nor an array is also treated as corrupted.
    const subEnv = tempEnv("agy-p2-top-");
    try {
      writeFileSync(join(subEnv.dir, "pi-agy-acp-catalogue.json"), "null", "utf8");
      const topCatalogue = await import(`../src/catalogue.ts?p2top=${Date.now()}`);
      const savedError = console.error;
      console.error = () => {};
      try {
        assert.deepEqual(topCatalogue.readCatalogue().rows, []);
      } finally {
        console.error = savedError;
      }
      assert.equal(
        readFileSync(join(subEnv.dir, "pi-agy-acp-catalogue.json"), "utf8"),
        "null",
      );
    } finally {
      subEnv.restore();
    }

    // accounts and mode persistence are atomic and leave no temporary files behind.
    const { saveAccounts, setManualAccount } = await import("../src/accounts.ts");
    saveAccounts({ version: 1, accountSource: "auto", accounts: [{ id: "a", label: "A" }] });
    setManualAccount("a");
    assert.equal(JSON.parse(readFileSync(env.accountsFile, "utf8")).accounts[0].id, "a");
    assert.equal(JSON.parse(readFileSync(join(env.dir, "pi-agy-acp-active-account.json"), "utf8")).id, "a");

    const modeEnv = tempEnv("agy-p2-mode-");
    try {
      const mode = await import(`../src/mode.ts?p2mode=${Date.now()}`);
      const result = mode.setMode("/tmp/p2-cwd", "plan");
      assert.equal(result.persisted, true);
      assert.equal(JSON.parse(readFileSync(join(modeEnv.dir, "pi-agy-acp-modes.json"), "utf8"))["/tmp/p2-cwd"], "plan");
      assert.deepEqual(readdirSync(modeEnv.dir).filter((name) => name.endsWith(".tmp")), []);
    } finally {
      modeEnv.restore();
    }
    assert.deepEqual(readdirSync(env.dir).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    env.restore();
  }
});

test("P3: unavailable session model warns with a masked account even after Pi falls back to another model", async () => {
  const env = tempEnv("agy-p3-");
  try {
    writeAccounts(env.accountsFile, [
      { id: "hy", label: "HyOnly", match: { email: "hyonly@example.com" } },
    ]);
    writeCockpit(env.cockpitFile, "hyonly@example.com");
    writeCatalogue(
      env.dir,
      catalogueDoc({
        "account:hy": [{ id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" }],
      }),
    );

    const { default: agyAcpExtension } = await import(`../src/index.ts?p3=${Date.now()}`);
    const host = makeHost(env.modelsStorePath);
    agyAcpExtension(host.pi);
    const setBranchTarget = (provider, modelId) => {
      host.ctx.sessionManager = {
        getBranch: () => [{ type: "model_change", provider, modelId }],
      };
    };
    host.ctx.model = { provider: "deepseek", id: "deepseek-flash" };

    setBranchTarget("agy-acp", "gemini-4-neon");
    const start = () => host.handlers.get("session_start")({ type: "session_start", reason: "startup" }, host.ctx);

    start();
    const warningsAfterFirst = host.notifications.filter((item) => item.level === "warning");
    assert.equal(warningsAfterFirst.length, 1);
    assert.ok(warningsAfterFirst[0].msg.includes("agy-acp/gemini-4-neon"));
    assert.ok(warningsAfterFirst[0].msg.includes("HyOnly"));
    assert.ok(warningsAfterFirst[0].msg.includes("当前账号目录不包含该模型，请切换账号或重选模型"));
    assert.ok(!warningsAfterFirst[0].msg.includes("hyonly@example.com"));

    // Repeating the same condition within one instance is deduplicated.
    start();
    assert.equal(host.notifications.filter((item) => item.level === "warning").length, 1);

    // Switching to an available model clears the dedupe key, so switching back warns again.
    setBranchTarget("agy-acp", "gemini-4-hydrogen");
    start();
    setBranchTarget("agy-acp", "gemini-4-neon");
    start();
    assert.equal(host.notifications.filter((item) => item.level === "warning").length, 2);

    await new Promise((resolve) => setTimeout(resolve, 50));
    shutdownQuit(host);
  } finally {
    env.restore();
  }
});

test("P3: an empty catalogue does not emit a false not-included warning", async () => {
  const env = tempEnv("agy-p3-empty-");
  try {
    writeAccounts(env.accountsFile, [
      { id: "fresh", label: "Fresh", match: { email: "fresh@example.com" } },
    ]);
    writeCockpit(env.cockpitFile, "fresh@example.com");
    const { default: agyAcpExtension } = await import(`../src/index.ts?p3empty=${Date.now()}`);
    const host = makeHost(env.modelsStorePath);
    agyAcpExtension(host.pi);
    host.ctx.sessionManager = {
      getBranch: () => [{ type: "model_change", provider: "agy-acp", modelId: "gemini-4-neon" }],
    };
    host.handlers.get("session_start")({ type: "session_start", reason: "startup" }, host.ctx);
    assert.equal(
      host.notifications.some((item) => item.msg.includes("当前账号目录不包含该模型")),
      false,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    shutdownQuit(host);
  } finally {
    env.restore();
  }
});

test("P3: an unmatched account identified only by email is masked in the warning", async () => {
  const env = tempEnv("agy-p3-email-");
  try {
    writeAccounts(env.accountsFile, [
      { id: "other", label: "Other", match: { email: "other@example.com" } },
    ]);
    writeCockpit(env.cockpitFile, "abcdef@example.com");
    writeCatalogue(
      env.dir,
      catalogueDoc({
        "email:abcdef@example.com": [{ id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" }],
      }),
    );
    const { default: agyAcpExtension } = await import(`../src/index.ts?p3email=${Date.now()}`);
    const host = makeHost(env.modelsStorePath);
    agyAcpExtension(host.pi);
    host.ctx.sessionManager = {
      getBranch: () => [{ type: "model_change", provider: "agy-acp", modelId: "gemini-4-neon" }],
    };
    host.handlers.get("session_start")({ type: "session_start", reason: "startup" }, host.ctx);
    const warning = host.notifications.find((item) => item.level === "warning");
    assert.ok(warning);
    assert.ok(warning.msg.includes("ab***@example.com"), warning.msg);
    assert.ok(warning.msg.includes("agy-acp/gemini-4-neon"));
    assert.ok(warning.msg.includes("当前账号目录不包含该模型，请切换账号或重选模型"));
    assert.ok(!warning.msg.includes("abcdef@example.com"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    shutdownQuit(host);
  } finally {
    env.restore();
  }
});

test("P4: resume/shutdown, new instance, concurrent syncs and file watchers keep cached state valid with zero spawns", async () => {
  const env = tempEnv("agy-p4-");
  try {
    writeAccounts(env.accountsFile, [
      { id: "a", label: "Account A", match: { email: "a@example.com" } },
      { id: "b", label: "Account B", match: { email: "b@example.com" } },
    ]);
    writeCockpit(env.cockpitFile, "a@example.com");
    writeCatalogue(
      env.dir,
      catalogueDoc({
        "account:a": [
          { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
          { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
        ],
        "account:b": [{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }],
      }),
    );

    const catalogueFile = join(env.dir, "pi-agy-acp-catalogue.json");
    const assertCatalogueValid = () => {
      const parsed = JSON.parse(readFileSync(catalogueFile, "utf8"));
      assert.ok(parsed && typeof parsed === "object");
      assert.ok(Object.keys(parsed.accounts ?? {}).length > 0, "catalogue must stay non-empty");
    };

    const catalogue = await import("../src/catalogue.ts");
    const spawnsBefore = catalogue.spawnLedger().spawned;

    // First plugin instance starts, then the session shuts down for "resume" (not "quit").
    const { default: ext1 } = await import(`../src/index.ts?p4a=${Date.now()}`);
    const host1 = makeHost(env.modelsStorePath);
    ext1(host1.pi);
    assert.deepEqual(ids(host1.providers[0].getModels()).sort(), ["gemini-4-hydrogen", "gemini-4-neon"]);
    host1.handlers.get("session_start")({ type: "session_start", reason: "resume" }, host1.ctx);
    await host1.commands.get("agy-acp-sync").handler("", host1.ctx);
    host1.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "resume" }, host1.ctx);

    // New instance starts, concurrent session_start / /agy-acp-sync all hit cache.
    const { default: ext2 } = await import(`../src/index.ts?p4b=${Date.now()}`);
    const host2 = makeHost(env.modelsStorePath);
    ext2(host2.pi);
    assert.deepEqual(ids(host2.providers[0].getModels()).sort(), ["gemini-4-hydrogen", "gemini-4-neon"]);

    const pending = [];
    for (let i = 0; i < 4; i += 1) {
      host2.handlers.get("session_start")({ type: "session_start", reason: "resume" }, host2.ctx);
      pending.push(host2.commands.get("agy-acp-sync").handler("", host2.ctx));
    }
    await Promise.all(pending);
    await host2.commands.get("agy-acp-sync").handler("", host2.ctx);
    assertCatalogueValid();
    assert.ok(ids(host2.providers[0].getModels()).includes("gemini-4-hydrogen"));

    // Catalogue file watcher: mutate the active account's cache, expect convergence without spawning.
    const mutated = catalogueDoc({
      "account:a": [
        { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
        { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
        { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
      ],
      "account:b": [{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }],
    });
    writeFileSync(catalogueFile, JSON.stringify(mutated, null, 2) + "\n", "utf8");
    let deadline = Date.now() + 4000;
    while (Date.now() < deadline && !ids(host2.providers[0].getModels()).includes("gemini-4-carbon")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(ids(host2.providers[0].getModels()).includes("gemini-4-carbon"), "catalogue watcher should sync mutated cache");
    assertCatalogueValid();

    // Cockpit watcher: switch to cached account b, expect convergence without spawning.
    writeCockpit(env.cockpitFile, "b@example.com");
    deadline = Date.now() + 4000;
    while (Date.now() < deadline && !(ids(host2.providers[0].getModels()).length === 1 && ids(host2.providers[0].getModels())[0] === "claude-opus-5-5")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(ids(host2.providers[0].getModels()), ["claude-opus-5-5"]);
    assertCatalogueValid();

    assert.equal(catalogue.spawnLedger().spawned - spawnsBefore, 0, "cached syncs must add zero spawns");
    assert.equal(existsSync(env.spawnLog), false, "no agy process should have been started");

    host1.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, host1.ctx);
    shutdownQuit(host2);
  } finally {
    env.restore();
  }
});
