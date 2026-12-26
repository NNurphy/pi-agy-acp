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
          let models = input.models ?? [];
          return {
            ...input,
            getModels: () => models,
            setModels: (next) => { models = next; },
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

function makeMockRegistryHost(modelsStorePath) {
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
          provider.setModels(next);
          let store = {};
          try {
            store = JSON.parse(readFileSync(modelsStorePath, "utf8"));
          } catch {}
          store[provider.id] = { models: next, checkedAt: Date.now() };
          writeFileSync(modelsStorePath, JSON.stringify(store, null, 2), "utf8");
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

test("switching accounts updates Pi models-store.json cleanly, shrinks models on downgrade, and watches Cockpit switches", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agy-acct-models-"));
  const cockpitFile = join(stateDir, "current_account.json");
  const accountsFile = join(stateDir, "pi-agy-acp-accounts.json");
  const modelsStorePath = join(stateDir, "models-store.json");
  const spawnLog = join(stateDir, "spawns.jsonl");

  writeFileSync(
    accountsFile,
    JSON.stringify({
      version: 1,
      accountSource: "auto",
      accounts: [
        { id: "hy", label: "HyOnly", match: { email: "hyonly@example.com" } },
        {
          id: "jp",
          label: "Japan",
          match: { email: "jpuser@example.com" },
          proxy: { mode: "external", port: 7929, onFailure: "ambient" },
        },
        { id: "fresh", label: "Fresh", match: { email: "fresh@example.com" } },
      ],
    }),
    "utf8",
  );
  writeFileSync(cockpitFile, JSON.stringify({ email: "hyonly@example.com" }), "utf8");

  const fakeJs = join(stateDir, "fake-agy.mjs");
  writeFileSync(
    fakeJs,
    `import { appendFileSync, readFileSync } from "node:fs";
const email = JSON.parse(readFileSync(${JSON.stringify(cockpitFile)}, "utf8")).email;
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({
  argv: process.argv.slice(2),
  email,
  httpsProxy: process.env.HTTPS_PROXY ?? null,
}) + "\\n");
if (process.argv[2] === "models") {
  if (email === "jpuser@example.com") {
    process.stdout.write("gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\n");
  } else if (email === "fresh@example.com") {
    process.stdout.write("gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\n");
  } else {
    process.stdout.write("gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n");
  }
}
`,
    "utf8",
  );

  const prev = {
    PI_AGY_STATE_DIR: process.env.PI_AGY_STATE_DIR,
    PI_AGY_ACCOUNTS_FILE: process.env.PI_AGY_ACCOUNTS_FILE,
    PI_AGY_ACCOUNT_SOURCE_FILE: process.env.PI_AGY_ACCOUNT_SOURCE_FILE,
    PI_AGY_COMMAND: process.env.PI_AGY_COMMAND,
  };
  process.env.PI_AGY_STATE_DIR = stateDir;
  process.env.PI_AGY_ACCOUNTS_FILE = accountsFile;
  process.env.PI_AGY_ACCOUNT_SOURCE_FILE = cockpitFile;
  process.env.PI_AGY_COMMAND = fakeJs;

  try {
    const catalogue = await import(`../src/catalogue.ts?acct=${Date.now()}`);
    const { default: agyAcpExtension } = await import(`../src/index.ts?acct=${Date.now()}`);

    const host = makeMockRegistryHost(modelsStorePath);
    agyAcpExtension(host.pi);
    assert.equal(host.providers.length, 1);

    // 1. Startup bootstrap for hyonly (uncached): spawns agy once, persists Hydrogen to models-store.json.
    await host.modelRegistry.refresh({ providers: ["agy-acp"], allowNetwork: true });
    assert.deepEqual(
      host.providers[0].getModels().map((m) => m.id),
      ["gemini-4-hydrogen"],
    );
    assert.deepEqual(
      JSON.parse(readFileSync(modelsStorePath, "utf8"))["agy-acp"].models.map((m) => m.id),
      ["gemini-4-hydrogen"],
    );
    assert.equal(catalogue.spawnLedger().spawned, 1);

    // Activate session_start (starts Cockpit file watcher).
    host.handlers.get("session_start")({ type: "session_start", reason: "startup" }, host.ctx);

    // 2. Switch Cockpit account to jpuser (uncached yet) and run /agy-acp-sync -> spawns once, updates models-store.json!
    writeFileSync(cockpitFile, JSON.stringify({ email: "jpuser@example.com" }), "utf8");
    await host.commands.get("agy-acp-sync").handler("", host.ctx);
    assert.equal(catalogue.spawnLedger().spawned, 2);
    assert.deepEqual(
      host.providers[0].getModels().map((m) => m.id),
      ["gemini-4-hydrogen", "gemini-4-neon"],
    );
    assert.deepEqual(
      JSON.parse(readFileSync(modelsStorePath, "utf8"))["agy-acp"].models.map((m) => m.id),
      ["gemini-4-hydrogen", "gemini-4-neon"],
    );

    // Repeating /agy-acp-sync 5 times on jpuser costs 0 extra spawns.
    for (let i = 0; i < 5; i += 1) {
      await host.commands.get("agy-acp-sync").handler("", host.ctx);
    }
    assert.equal(catalogue.spawnLedger().spawned, 2);

    // 3. Switch back to hyonly via Cockpit file write -> watcher syncs models-store.json & shrinks to [hydrogen] with 0 spawns!
    writeFileSync(cockpitFile, JSON.stringify({ email: "hyonly@example.com" }), "utf8");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const ids = JSON.parse(readFileSync(modelsStorePath, "utf8"))["agy-acp"].models.map((m) => m.id);
      if (ids.length === 1 && ids[0] === "gemini-4-hydrogen") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(
      host.providers[0].getModels().map((m) => m.id),
      ["gemini-4-hydrogen"],
    );
    assert.deepEqual(
      JSON.parse(readFileSync(modelsStorePath, "utf8"))["agy-acp"].models.map((m) => m.id),
      ["gemini-4-hydrogen"],
    );
    assert.equal(catalogue.spawnLedger().spawned, 2);

    // 4. Switch to cached jpuser via /agy-acp-sync -> restores Neon from disk cache with 0 extra spawns!
    writeFileSync(cockpitFile, JSON.stringify({ email: "jpuser@example.com" }), "utf8");
    await host.commands.get("agy-acp-sync").handler("", host.ctx);
    assert.equal(catalogue.spawnLedger().spawned, 2);
    assert.deepEqual(
      host.providers[0].getModels().map((m) => m.id),
      ["gemini-4-hydrogen", "gemini-4-neon"],
    );

    // 5. Explicit /agy-acp-refresh runs once and remembers jpuser's catalogue.
    await host.commands.get("agy-acp-refresh").handler("", host.ctx);
    assert.equal(catalogue.spawnLedger().spawned, 3);
    const spawns = readFileSync(spawnLog, "utf8")
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    assert.equal(spawns.length, 3);
    assert.equal(spawns[2].email, "jpuser@example.com");

    // 6. Cross-process lock deduplicates concurrent refreshes for the same account.
    let lockRuns = 0;
    await Promise.all([
      catalogue.withRefreshLock("account:fresh", async () => {
        lockRuns += 1;
        await new Promise((r) => setTimeout(r, 40));
      }),
      catalogue.withRefreshLock("account:fresh", async () => {
        lockRuns += 1;
      }),
    ]);
    assert.equal(lockRuns, 2);

    host.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, host.ctx);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a failed model-list fetch rejects instead of returning an empty list", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agy-empty-models-"));
  const cockpitFile = join(stateDir, "current_account.json");
  const accountsFile = join(stateDir, "pi-agy-acp-accounts.json");
  writeFileSync(
    accountsFile,
    JSON.stringify({
      version: 1,
      accountSource: "auto",
      accounts: [{ id: "jp", label: "Japan", match: { email: "jp@example.com" }, proxy: { mode: "external", port: 7928, onFailure: "ambient" } }],
    }),
    "utf8",
  );
  writeFileSync(cockpitFile, JSON.stringify({ email: "jp@example.com" }), "utf8");

  const fakeJs = join(stateDir, "empty-agy.mjs");
  writeFileSync(fakeJs, `if (process.argv[2] === "models") process.stdout.write("");\n`, "utf8");

  const prev = {
    PI_AGY_STATE_DIR: process.env.PI_AGY_STATE_DIR,
    PI_AGY_ACCOUNTS_FILE: process.env.PI_AGY_ACCOUNTS_FILE,
    PI_AGY_ACCOUNT_SOURCE_FILE: process.env.PI_AGY_ACCOUNT_SOURCE_FILE,
    PI_AGY_COMMAND: process.env.PI_AGY_COMMAND,
  };
  process.env.PI_AGY_STATE_DIR = stateDir;
  process.env.PI_AGY_ACCOUNTS_FILE = accountsFile;
  process.env.PI_AGY_ACCOUNT_SOURCE_FILE = cockpitFile;
  process.env.PI_AGY_COMMAND = fakeJs;

  try {
    const { default: agyAcpExtension } = await import(`../src/index.ts?empty=${Date.now()}`);
    const providers = [];
    const pi = {
      registerProvider: (provider) => providers.push(provider),
      registerCommand: () => {},
      on: () => {},
    };
    agyAcpExtension(pi);
    // Pi persists whatever fetchModels resolves to. An empty failure must reject, so the previous
    // non-empty models-store entry survives instead of being overwritten by [].
    await assert.rejects(
      () => providers[0].fetchModels({ signal: new AbortController().signal }),
      /agy models 没有返回内容/u,
    );
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
