import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createProvider, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { lastModelsStderr, readModelsCache, refreshModels, setModelsRememberedListener } from "./models.ts";
import { cataloguePath, gateState, recordRefreshFailure, refreshAllowed, spawnLedger, withRefreshLock } from "./catalogue.ts";
import { egressLogPath, tailEgress } from "./egress-log.ts";
import { decideSignIn } from "./sign-in.ts";
import { AGY_MODELS, API_ID, BASE_URL, buildModels, type AgyModelRow, PROVIDER_ID } from "./model-catalog.ts";
import { forget, liveSessions, setPermissionUi, setSessionCwd } from "./session.ts";
import { describeTool, setStatusUi, streamAgyAcp } from "./stream.ts";
import { pickDirectSummaryModels, setDirectSummarizer } from "./summarizer.ts";
import { contentText } from "./transcript.ts";
import type { PermissionOutcome, PermissionRequest } from "./acp-client.ts";
import { describeAgyBinary, resolveAgyBinary } from "./agy-binary.ts";
import { skipPermissions, summaryModelSpec } from "./config.ts";
import { getMode, MODES, setMode } from "./mode.ts";
import { accountsFile, activeAccountKey, cockpitAccountFile, currentAccountEmail, loadAccounts, normalizeEmail, resolveActiveAccount, saveAccounts, setManualAccount, validateProfile, type AccountProfile } from "./accounts.ts";
import { egressStatus, ensureEgress, probeThroughProxy, proxyForAccount, resolveEngineBinary, stopEgress, stopAllEgress, stopInactiveEgress } from "./egress.ts";
import { listNodes } from "./egress-config.ts";
import { matchNodeQuery, switchNode } from "./node-pin.ts";
import { checkMihomoNodeDelay, readMihomoGroup, switchMihomoGroupNode, type MihomoDelayResult, type MihomoGroupState } from "./mihomo-controller.ts";
import { groupNodeKeywords, nodesMatching, shortlist } from "./wizard-plan.ts";

registerSessionResourceCleanup((sessionId) => forget(sessionId));

interface SessionTargetModel {
  provider: string;
  modelId: string;
}

interface SessionBranchEntryLike {
  type?: string;
  provider?: string;
  modelId?: string;
  message?: { role?: string; api?: string; provider?: string; model?: string };
}

/** Mask an account identifier for user-facing notices; never exposes a full email address. */
export function maskAccountIdentifier(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) return "(未知账号)";
  if (value.toLowerCase().startsWith("email:")) return maskAccountIdentifier(value.slice(6));
  if (value.includes("@")) {
    const at = value.indexOf("@");
    const local = value.slice(0, at);
    const domain = value.slice(at + 1);
    return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
  }
  return value;
}

function targetFromBranch(branch: unknown): SessionTargetModel | undefined {
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i] as SessionBranchEntryLike | undefined;
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
    const message = entry.message;
    if (
      entry.type === "message" &&
      message &&
      message.role === "assistant" &&
      message.api !== "pi-virtual" &&
      typeof message.provider === "string" &&
      typeof message.model === "string"
    ) {
      return { provider: message.provider, modelId: message.model };
    }
  }
  return undefined;
}

/** Which model the session actually targets, even after Pi falls back to its default model. */
export function resolveSessionTargetModel(ctx: ExtensionContext | undefined): SessionTargetModel | undefined {
  const branch = ctx?.sessionManager?.getBranch?.();
  const fromBranch = targetFromBranch(branch);
  if (fromBranch) return fromBranch;
  const model = ctx?.model as { provider?: unknown; id?: unknown } | undefined;
  if (model && typeof model.provider === "string" && typeof model.id === "string") {
    return { provider: model.provider, modelId: model.id };
  }
  return undefined;
}

function permissionPrompt(request: PermissionRequest): string {
  const call = request.toolCall;
  const lines = [`agy wants to run: ${describeTool(call)}`];
  const args = (call.args ?? call.rawInput ?? {}) as Record<string, unknown>;
  if (typeof args.Content === "string") lines.push("", args.Content.slice(0, 600) + (args.Content.length > 600 ? "\n…" : ""));
  if (typeof args.CommandLine === "string") lines.push("", `$ ${args.CommandLine}`);
  for (const item of call.content ?? []) {
    if (item.type === "diff" && typeof item.newText === "string") {
      lines.push("", `--- ${String(item.oldText ?? "").slice(0, 300)}`, `+++ ${item.newText.slice(0, 300)}`);
    }
  }
  return lines.join("\n");
}

export default function agyAcpExtension(pi: ExtensionAPI): void {
  let discovered: Set<string> | undefined;
  let uiContext: ExtensionContext | undefined;
  let registeredSignature = "";
  let forceFetchAccount: string | undefined;
  let syncChain: Promise<void> = Promise.resolve();
  let watchers: FSWatcher[] = [];
  let accountDebounce: NodeJS.Timeout | undefined;
  let catalogueDebounce: NodeJS.Timeout | undefined;
  let watchersStarted = false;
  let lastUnavailableModelWarning = "";

  const signatureFor = (accountKey: string, rows: AgyModelRow[]): string =>
    `${accountKey}::${rows.map((row) => row.id).join(",")}`;

  const recordContextCwd = (ctx: ExtensionContext | undefined): void => {
    const cwd = (ctx as { cwd?: unknown } | undefined)?.cwd;
    const sessionId = (
      ctx as { sessionManager?: { getSessionId?: () => unknown } } | undefined
    )?.sessionManager?.getSessionId?.();
    if (typeof cwd === "string" && cwd.trim() && typeof sessionId === "string" && sessionId.trim()) {
      setSessionCwd(sessionId, cwd);
    }
  };

  function buildDirectSummarizer() {
    return async (request: {
      systemPrompt: string;
      userText: string;
      signal?: AbortSignal;
    }): Promise<string> => {
      const registry = uiContext?.modelRegistry as
        | {
            getAvailable?: () => unknown[];
            streamSimple?: (model: unknown, input: unknown, options: unknown) => any;
            complete?: (model: unknown, input: unknown, options: unknown) => Promise<any>;
          }
        | undefined;
      const available = (registry?.getAvailable?.() ?? []) as Parameters<typeof pickDirectSummaryModels>[0];
      const candidates = pickDirectSummaryModels(available, summaryModelSpec());
      if (!candidates.length) throw new Error("no direct text model available");
      const messages = [
        {
          role: "user",
          content: [{ type: "text", text: request.userText }],
          timestamp: Date.now(),
        },
      ];
      let lastError: unknown;
      for (const candidate of candidates.slice(0, 2)) {
        try {
          if (request.signal?.aborted) throw new Error("direct summary aborted");
          let result: any;
          if (typeof registry?.streamSimple === "function") {
            const stream = registry.streamSimple(
              candidate,
              { systemPrompt: request.systemPrompt, messages },
              { signal: request.signal, cacheRetention: "none" },
            );
            result = typeof stream?.result === "function" ? await stream.result() : await stream;
          } else if (typeof registry?.complete === "function") {
            result = await registry.complete(
              candidate,
              { systemPrompt: request.systemPrompt, messages },
              { signal: request.signal, cacheRetention: "none" },
            );
          } else {
            throw new Error("no direct text model available");
          }
          if (request.signal?.aborted) throw new Error("direct summary aborted");
          if (!result) throw new Error("direct summary returned no result");
          if (
            result.stopReason === "error" ||
            result.stopReason === "aborted" ||
            result.stopReason === "length"
          ) {
            throw new Error(`direct summary failed: ${String(result.stopReason)}`);
          }
          const blocks: any[] = Array.isArray(result.content) ? result.content : [];
          if (blocks.some((block) => block?.type === "toolCall")) {
            throw new Error("direct summary attempted a tool call");
          }
          const textBlocks = blocks.filter((block) => block?.type === "text");
          const text = contentText(textBlocks as Parameters<typeof contentText>[0]).trim();
          if (!text) throw new Error("direct summary returned empty text");
          return text;
        } catch (error) {
          if (request.signal?.aborted) throw error;
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("direct summary failed");
    };
  }

  const markDiscovered = (accountKey: string, rows: AgyModelRow[]) => {
    const models = buildModels(rows);
    discovered = new Set(models.map((model) => model.id));
    registeredSignature = signatureFor(accountKey, rows);
    return models;
  };

  /**
   * Listing models runs `agy models`, which needs a working proxy and reflects what the *current*
   * Antigravity account can actually see. Ensure the active account's egress is up before
   * spawning `agy models` so switching accounts does not hit the wrong exit.
   */
  async function ensureModelEnv(): Promise<Record<string, string | undefined>> {
    const active = resolveActiveAccount(loadAccounts());
    stopInactiveEgress(active.account?.id);
    if (!active.account?.proxy) return process.env;
    const egress = await ensureEgress(active.account);
    if (egress.error && active.account.proxy.onFailure !== "ambient") {
      throw new Error(egress.error);
    }
    const proxy = egress.proxy ?? proxyForAccount(active.account);
    if (!proxy) return process.env;
    return { ...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy };
  }

  function buildProviderConfig(models: ReturnType<typeof buildModels>) {
    const provider = createProvider({
      id: PROVIDER_ID,
      name: "Antigravity agent (agy ACP, experimental)",
      baseUrl: BASE_URL,
      auth: {
        apiKey: {
          name: "agy sign-in",
          async check() {
            // 纯本地判断：有目录（来自真实会话或显式刷新）即视为已配置。
            // 这里绝不起 agy 进程——它会被 Pi 的状态查询按轮询节奏调用。
            const accountKey = activeAccountKey();
            const rows = readModelsCache(accountKey);
            if (rows.length) return { type: "oauth", source: "Antigravity CLI sign-in" };
            const gate = refreshAllowed(accountKey);
            return {
              type: "oauth",
              source: gate.allowed
                ? "Antigravity CLI (no catalogue yet — run /agy-acp-refresh)"
                : "Antigravity CLI (catalogue unavailable, retry later)",
            };
          },
          async resolve() {
            return { auth: { apiKey: "external-process" }, source: "Antigravity CLI" };
          },
        },
      },
      // 启动时填入同步读出的已知目录；真实可用列表由 Pi 的 models-store.json 与 fetchModels() 共同维护。
      models,
      async fetchModels({ signal }) {
        // 只用当前账号已知目录；绝不因为"列表刷新"而反复启动 agy。
        const accountKey = activeAccountKey();
        const force = forceFetchAccount === accountKey;
        if (!force) {
          const cachedRows = readModelsCache(accountKey);
          if (cachedRows.length) return markDiscovered(accountKey, cachedRows);
        }
        return withRefreshLock(
          accountKey,
          async () => {
            if (!force) {
              const racedRows = readModelsCache(accountKey);
              if (racedRows.length) return markDiscovered(accountKey, racedRows);
            }
            // 该账号还没有任何缓存目录（或用户显式 /agy-acp-refresh）时才允许查一次，且受退避与门禁约束。
            const gate = refreshAllowed(accountKey);
            if (!gate.allowed) {
              throw new Error(`模型目录暂不可刷新（退避中，还需 ${Math.ceil(gate.waitMs / 1000)}s）`);
            }
            let env: Record<string, string | undefined>;
            try {
              env = await ensureModelEnv();
            } catch (error) {
              recordRefreshFailure(accountKey);
              throw error;
            }
            const rows = await refreshModels(env, {
              reason: force ? "manual" : "bootstrap",
              accountKey,
              signal,
            });
            const next = buildModels(rows);
            if (!next.length) {
              // refreshModels 已记下这次失败；这里必须抛出而不是返回空表：
              // 返回空表会让 Pi 把空模型列表写进 models-store.json，覆盖上次成功的目录。
              throw new Error(lastModelsStderr().slice(0, 200) || "agy models 没有返回内容");
            }
            return markDiscovered(accountKey, rows);
          },
          signal,
        );
      },
      filterModels(candidateModels) {
        return discovered ? candidateModels.filter((model) => discovered!.has(model.id)) : candidateModels;
      },
      api: { stream: streamAgyAcp, streamSimple: streamAgyAcp },
    });
    const filterByDiscovered = <T extends { id: string }>(list: readonly T[]): readonly T[] =>
      discovered ? list.filter((model) => discovered!.has(model.id)) : list;
    // createProvider 会把 input.models 固化为 baselineModels，且 setDynamicModels 是合并而非替换。
    // 在返回对象上非原地包装读取方法，才能让切到模型更少的账号后旧模型从内存中彻底消失。
    return {
      ...provider,
      getModels: () => filterByDiscovered(provider.getModels()),
      getAllModels: () => filterByDiscovered(provider.getAllModels?.() ?? provider.getModels()),
    };
  }

  function maskedAccountForNotice(accountKey: string): string {
    const active = resolveActiveAccount(loadAccounts());
    const raw =
      active.account?.label?.trim() ||
      active.account?.id?.trim() ||
      active.identity?.trim() ||
      (accountKey.startsWith("email:") ? accountKey.slice(6) : "") ||
      accountKey;
    return maskAccountIdentifier(raw);
  }

  function checkSessionTargetModel(ctx: ExtensionContext | undefined, rows: AgyModelRow[]): void {
    if (!ctx) return;
    try {
      const target = resolveSessionTargetModel(ctx);
      if (!target || target.provider !== PROVIDER_ID || !rows.length) {
        lastUnavailableModelWarning = "";
        return;
      }
      const known = new Set(buildModels(rows).map((model) => model.id));
      if (known.has(target.modelId)) {
        lastUnavailableModelWarning = "";
        return;
      }
      const accountKey = activeAccountKey();
      const noticeKey = `${accountKey}::${target.modelId}`;
      if (noticeKey === lastUnavailableModelWarning) return;
      const notify = ctx.ui?.notify;
      if (typeof notify !== "function") return;
      lastUnavailableModelWarning = noticeKey;
      const masked = maskedAccountForNotice(accountKey);
      notify.call(
        ctx.ui,
        `会话使用的模型 agy-acp/${target.modelId} 当前不可用：账号 ${masked} 当前账号目录不包含该模型，请切换账号或重选模型。`,
        "warning",
      );
    } catch {
      // A notice must never break session startup.
    }
  }

  /**
   * 走 Pi 官方的 `modelRegistry.refresh({ providers: ["agy-acp"], allowNetwork: true })`：
   * 由 Pi 自己把新账号目录写进 `~/.pi/agent/models-store.json` 并刷新运行中快照。
   * 这样任何只读 Pi 官方文件与 RPC 的壳（如 pi-shell）无需任何定制就能直接同步。
   */
  function syncModelRegistry(
    ctx: ExtensionContext | undefined,
    options: { force?: boolean; allowSpawn?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ synced: boolean; rows: AgyModelRow[] }> {
    const run = async (): Promise<{ synced: boolean; rows: AgyModelRow[] }> => {
      const accountKey = activeAccountKey();
      const cached = readModelsCache(accountKey);
      if (!options.force) {
        if (cached.length && signatureFor(accountKey, cached) === registeredSignature) {
          return { synced: true, rows: cached };
        }
        if (!cached.length && !options.allowSpawn) {
          return { synced: false, rows: [] };
        }
      }
      const refresher = (ctx?.modelRegistry as { refresh?: (opts: Record<string, unknown>) => Promise<{ errors?: Map<string, Error> }> } | undefined)?.refresh;
      if (typeof refresher === "function") {
        if (options.force) forceFetchAccount = accountKey;
        try {
          const result = await refresher.call(ctx!.modelRegistry, {
            providers: [PROVIDER_ID],
            allowNetwork: true,
            signal: options.signal,
          });
          const err = result?.errors?.get?.(PROVIDER_ID);
          if (err) throw err;
          const updated = readModelsCache(accountKey);
          return { synced: updated.length > 0, rows: updated };
        } finally {
          if (options.force && forceFetchAccount === accountKey) forceFetchAccount = undefined;
        }
      }
      // 测试/最小宿主没有 modelRegistry.refresh 时退回本地刷新。
      if (cached.length && !options.force) {
        markDiscovered(accountKey, cached);
        return { synced: true, rows: cached };
      }
      return { synced: false, rows: [] };
    };
    const next = syncChain.then(run).then((result) => {
      checkSessionTargetModel(ctx, result.rows);
      return result;
    });
    syncChain = next.then(() => undefined, () => undefined);
    return next;
  }

  function stopWatchers(): void {
    clearTimeout(accountDebounce);
    clearTimeout(catalogueDebounce);
    accountDebounce = undefined;
    catalogueDebounce = undefined;
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    watchers = [];
    watchersStarted = false;
  }

  function startWatchers(): void {
    if (watchersStarted) return;
    watchersStarted = true;

    const scheduleSync = (delayMs: number, allowSpawn: boolean, expectedKey?: string) => {
      const targetTimer = allowSpawn || expectedKey ? "account" : "catalogue";
      if (targetTimer === "account") clearTimeout(accountDebounce);
      else clearTimeout(catalogueDebounce);

      const handle = setTimeout(() => {
        if (!uiContext) return;
        if (expectedKey && activeAccountKey() !== expectedKey) return;
        void syncModelRegistry(uiContext, { allowSpawn }).catch((error) => {
          if (allowSpawn && uiContext?.hasUI) {
            const msg = error instanceof Error ? error.message : String(error);
            uiContext.ui.notify(`切账号后同步模型失败：${msg}`, "warning");
          }
        });
      }, delayMs);
      handle.unref?.();

      if (targetTimer === "account") accountDebounce = handle;
      else catalogueDebounce = handle;
    };

    const cockpitFile = cockpitAccountFile();
    const cockpitDir = dirname(cockpitFile);
    const cockpitName = basename(cockpitFile).toLowerCase();
    if (existsSync(cockpitDir)) {
      try {
        const w = watch(cockpitDir, (_event, filename) => {
          if (filename && String(filename).toLowerCase() !== cockpitName) return;
          if (loadAccounts().accountSource === "manual") return;
          const key = activeAccountKey();
          const cached = readModelsCache(key);
          if (cached.length && signatureFor(key, cached) === registeredSignature) return;
          // 已缓存账号 250ms 零唤起切换；从未缓存过的新账号防抖 1.5s，且全进程加锁最多查一次。
          scheduleSync(cached.length ? 250 : 1500, cached.length === 0, key);
        });
        w.unref?.();
        watchers.push(w);
      } catch {
        // ignore watcher failure on unsupported fs
      }
    }

    const catFile = cataloguePath();
    const catDir = dirname(catFile);
    const catName = basename(catFile).toLowerCase();
    if (existsSync(catDir)) {
      try {
        const w = watch(catDir, (_event, filename) => {
          if (filename && String(filename).toLowerCase() !== catName) return;
          const key = activeAccountKey();
          const cached = readModelsCache(key);
          if (!cached.length || signatureFor(key, cached) === registeredSignature) return;
          scheduleSync(200, false);
        });
        w.unref?.();
        watchers.push(w);
      } catch {
        // ignore watcher failure on unsupported fs
      }
    }
  }

  const initialAccountKey = activeAccountKey();
  const initialRows = readModelsCache(initialAccountKey);
  const initialModels = initialRows.length ? buildModels(initialRows) : [];
  if (initialModels.length) discovered = new Set(initialModels.map((model) => model.id));
  // registeredSignature 保持空串：首次 session_start 仍执行一次零唤起的 syncModelRegistry，
  // 以收敛可能已经过期的 models-store.json。
  pi.registerProvider(buildProviderConfig(initialModels));
  setModelsRememberedListener((_rows, accountKey) => {
    if (accountKey === activeAccountKey() && uiContext) {
      void syncModelRegistry(uiContext, { allowSpawn: false }).catch(() => {});
    }
  });

  // Route agy's permission requests to Pi's UI.
  const ask = async (request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> => {
    const ctx = uiContext;
    // Opt-in auto-approve (PI_AGY_SKIP_PERMISSIONS=1): pick allow_always so agy stops asking.
    if (skipPermissions(process.env)) {
      const allow =
        request.options.find((o) => o.kind === "allow_always") ??
        request.options.find((o) => o.kind.startsWith("allow"));
      if (allow) return { outcome: "selected", optionId: allow.optionId };
    }
    const reject = request.options.find((option) => option.kind.startsWith("reject"));
    if (!ctx?.hasUI) return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
    const labels = request.options.map((option) => option.name);
    const choice = await ctx.ui.select(permissionPrompt(request), labels, { signal });
    const picked = request.options.find((option) => option.name === choice);
    if (picked) return { outcome: "selected", optionId: picked.optionId };
    return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
  };

  pi.on("session_start", (event, ctx) => {
    uiContext = ctx;
    recordContextCwd(ctx);
    setDirectSummarizer(buildDirectSummarizer());
    setPermissionUi({ ask });
    setStatusUi({ setStatus: (key, text) => uiContext?.ui?.setStatus?.(key, text) });
    startWatchers();
    // startup 阶段 Pi 自己紧接着会跑 modelRuntime.refresh()，这里只做零唤起的缓存同步，避免打断首轮引导。
    const reason = (event as { reason?: string } | undefined)?.reason;
    const allowSpawn = Boolean(reason && reason !== "startup");
    const cachedRows = readModelsCache(activeAccountKey());
    if (cachedRows.length) checkSessionTargetModel(ctx, cachedRows);
    void syncModelRegistry(ctx, { allowSpawn }).catch(() => {});
  });
  pi.on("agent_start", (_event, ctx) => {
    uiContext = ctx;
    recordContextCwd(ctx);
    setDirectSummarizer(buildDirectSummarizer());
    void syncModelRegistry(ctx, { allowSpawn: false }).catch(() => {});
  });
  pi.on("session_switch", (_event, ctx) => {
    uiContext = ctx;
    recordContextCwd(ctx);
    setDirectSummarizer(buildDirectSummarizer());
  });
  // A session ending is NOT this plugin ending. The engine process may still be alive and another
  // session may start in the same column; stopping the egress here used to cut the exit out from
  // under a running task (measured 10:52: a new session killed the exit mid-work).
  // Only a session that is really closed may stop the exit. Switching to another session ("new",
  // "resume", "fork") or reloading extensions is not closing: the process stays, the user may come
  // straight back. Guessing from "is anything streaming right now" was wrong — reading a long answer
  // looks exactly like being idle.
  pi.on("session_shutdown", (event) => {
    forget();
    setPermissionUi(undefined);
    setStatusUi(undefined);
    if (event?.reason === "quit") {
      uiContext = undefined;
      setDirectSummarizer(undefined);
      stopWatchers();
      setModelsRememberedListener(undefined);
      stopAllEgress();
    }
  });

  // Tie the egress lifetime to the process, not to one session. Best effort only: a SIGKILL cannot
  // be handled, in which case the engine is adopted by the next start.
  const stopOnExit = () => {
    stopWatchers();
    try {
      stopAllEgress();
    } catch {
      // nothing useful to do while exiting
    }
  };
  process.once("exit", stopOnExit);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      stopOnExit();
      process.exit(0);
    });
  }


  /**
   * /agy-node —— 选代理节点：managed 账号走订阅+自带内核；external 账号配置了
   * controller+group 时走 Mihomo REST API 热切；纯 external 则没有可选节点。
   */
  pi.registerCommand("agy-node", {
    description: "选择代理节点（/agy-node [账号] [--delay] [节点关键词]）",
    handler: async (args, ctx) => {
      let testDelay = false;
      const argv = (args ?? "")
        .trim()
        .split(/\s+/u)
        .filter((token) => {
          if (!token) return false;
          if (token === "--delay" || token === "--test") {
            testDelay = true;
            return false;
          }
          return true;
        });
      const cfg = loadAccounts();
      const active = resolveActiveAccount(cfg);
      const supportsPicker = (account: AccountProfile): boolean => {
        const proxy = account.proxy;
        if (!proxy) return false;
        if (proxy.mode === "managed") return true;
        return proxy.mode === "external" && Boolean(proxy.controller && proxy.group);
      };
      const currentLabel = (account: AccountProfile): string => {
        const proxy = account.proxy;
        const selector = proxy?.selector;
        if (selector?.type === "select" && selector.node) return selector.node;
        if (selector?.type === "url-test") return `自动挑选（${selector.filter ?? "全部"}）`;
        if (selector?.type === "fallback") return `自动故障转移（${(selector.order ?? []).join(" > ")}）`;
        if (proxy?.mode === "external") {
          return proxy.controller && proxy.group ? `策略组：${proxy.group}` : `外部代理:${proxy.port}`;
        }
        return "自动挑选";
      };

      let target: AccountProfile | undefined;
      let query = "";
      const first = argv[0];
      const named = first ? cfg.accounts.find((account) => account.id === first) : undefined;
      if (named) {
        target = named;
        query = argv.slice(1).join(" ");
      } else if (active.account && supportsPicker(active.account)) {
        target = active.account;
        query = argv.join(" ");
      }
      if (!target) {
        const candidates = cfg.accounts.filter(supportsPicker);
        if (!candidates.length) {
          ctx.ui.notify("没有可配置节点的账号（纯外部代理无插件可选节点；用 /agy-account list 查看档案）", "error");
          return;
        }
        if (candidates.length === 1) {
          target = candidates[0];
          query = argv.join(" ");
        } else {
          const labels = candidates.map((account) => `${account.id} · ${account.label}（当前：${currentLabel(account)}）`);
          const picked = await ctx.ui.select("给哪个账号选节点？", labels);
          const index = labels.indexOf(picked ?? "");
          if (index < 0) return;
          target = candidates[index];
        }
      }
      if (!target?.proxy) {
        ctx.ui.notify(`${target?.id ?? "当前账号"} 没有出网配置`, "error");
        return;
      }

      if (target.proxy.mode === "external") {
        const { controller, group, secret } = target.proxy;
        if (!controller || !group) {
          ctx.ui.notify(`${target.id} 是纯外部代理（未配置 controller/group），纯外部代理无插件可选节点`, "error");
          return;
        }
        let state: MihomoGroupState;
        try {
          state = await readMihomoGroup(controller, group, { secret });
        } catch (error) {
          ctx.ui.notify(`读取策略组「${group}」失败：${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
        const nodes = state.all;
        const current = state.now;
        const delays = new Map<string, MihomoDelayResult>();
        const sortByDelay = async (list: string[]): Promise<string[]> => {
          await Promise.all(
            list.map(async (node) => {
              delays.set(node, await checkMihomoNodeDelay(controller, node, { secret }));
            }),
          );
          return [...list].sort((a, b) => {
            const da = delays.get(a);
            const db = delays.get(b);
            const va = da?.ok && da.delayMs !== undefined ? da.delayMs : Number.POSITIVE_INFINITY;
            const vb = db?.ok && db.delayMs !== undefined ? db.delayMs : Number.POSITIVE_INFINITY;
            return va - vb || a.localeCompare(b);
          });
        };
        const delayLabels = (list: string[]): string[] =>
          list.map((node) => {
            const result = delays.get(node);
            const suffix = result?.ok ? `${result.delayMs}ms` : "测速失败";
            return `${node}${node === current ? "（当前）" : ""} · ${suffix}`;
          });
        const pickWithDelay = async (list: string[], title: string): Promise<string | undefined> => {
          const sorted = await sortByDelay(list);
          const labels = delayLabels(sorted);
          if (labels.length === 1) return sorted[0];
          const picked = await ctx.ui.select(`${title}（延迟）`, labels);
          const index = labels.indexOf(picked ?? "");
          return index >= 0 ? sorted[index] : undefined;
        };
        const pickFrom = async (list: string[], title: string): Promise<string | undefined> => {
          if (!list.length) return undefined;
          if (testDelay) return pickWithDelay(list, title);
          if (list.length === 1) return list[0];
          const labels = list.map((node) => (node === current ? `${node}（当前）` : node));
          const withTest = ["⏱ 测延迟并排序（可选）", ...labels];
          const picked = await ctx.ui.select(title, withTest);
          if (!picked) return undefined;
          if (picked === withTest[0]) return pickWithDelay(list, title);
          const index = labels.indexOf(picked);
          return index >= 0 ? list[index] : undefined;
        };

        let chosen: string | undefined;
        if (query) {
          const match = matchNodeQuery(nodes, query);
          if (match.exact && !testDelay) chosen = match.exact;
          else if (!match.matches.length) {
            ctx.ui.notify(`策略组「${group}」没有匹配「${query}」的节点。可选：${nodes.join("、")}`, "error");
            return;
          } else if (match.matches.length === 1 && !testDelay) chosen = match.matches[0];
          else chosen = await pickFrom(match.matches, "选一个节点");
        } else {
          chosen = await pickFrom(nodes, `给 ${target.id} 选节点（当前：${current ?? "未知"}）`);
        }
        if (!chosen) return;
        try {
          await switchMihomoGroupNode(controller, group, chosen, { secret });
        } catch (error) {
          ctx.ui.notify(`切换失败：${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
        let probeOk = false;
        let detail = "";
        try {
          const probe = await probeThroughProxy(target.proxy.port, 8000, target.id);
          probeOk = probe.ok;
          detail = probe.ok ? "端口探测通过（HTTP 204）" : `端口探测失败：${probe.detail}`;
        } catch (error) {
          detail = `端口探测失败：${error instanceof Error ? error.message : String(error)}`;
        }
        const delay = delays.get(chosen);
        const delayNote = testDelay && delay
          ? `\n延迟：${delay.ok ? `${delay.delayMs}ms` : `测速失败（${delay.error ?? "未知"}）`}`
          : "";
        ctx.ui.notify(
          `已把 ${target.id}（策略组「${group}」）热切到：${chosen}${delayNote}\n${detail}`,
          probeOk ? "info" : "warning",
        );
        return;
      }

      if (target.proxy.mode !== "managed") {
        ctx.ui.notify(`${target.id} 没有可用的节点来源`, "error");
        return;
      }

      const nodes = listNodes(target.proxy, target.id);
      if (!nodes.length) {
        ctx.ui.notify(`拿不到 ${target.id} 的节点列表（订阅下载失败？稍后再试）`, "error");
        return;
      }

      let chosen: string | undefined;
      if (query) {
        const match = matchNodeQuery(nodes, query);
        if (match.exact) chosen = match.exact;
        else if (!match.matches.length) {
          ctx.ui.notify(`没有匹配「${query}」的节点（可用地区：${groupNodeKeywords(nodes).map((k) => k.value).join("、")}）`, "error");
          return;
        } else if (match.matches.length === 1) chosen = match.matches[0];
        else chosen = await ctx.ui.select(`匹配「${query}」的节点`, shortlist(match.matches));
      } else {
        let pool = nodes;
        const keywords = groupNodeKeywords(nodes);
        if (keywords.length > 1) {
          const options = [...keywords.map((keyword) => keyword.label), `全部节点 (${nodes.length})`];
          const picked = await ctx.ui.select(`给 ${target.id} 选节点（当前：${currentLabel(target)}）`, options);
          if (!picked) return;
          const keyword = keywords.find((item) => item.label === picked)?.value;
          if (keyword) pool = nodesMatching(nodes, keyword);
        }
        const candidates = shortlist(pool);
        if (!candidates.length) {
          ctx.ui.notify("这个范围里没有节点", "error");
          return;
        }
        const labels = candidates.map((node) => (node === currentLabel(target) ? `${node}（当前）` : node));
        const picked = candidates.length === 1 ? labels[0] : await ctx.ui.select("选一个节点", labels);
        const index = labels.indexOf(picked ?? "");
        if (index < 0) return;
        chosen = candidates[index];
      }
      if (!chosen) return;

      const saved = switchNode(target.id, chosen);
      if (saved.errors.length) {
        ctx.ui.notify(`未切换：\n- ${saved.errors.join("\n- ")}`, "error");
        return;
      }
      stopEgress(target.id, { force: true });
      let probeOk = false;
      let detail = "";
      try {
        const started = await ensureEgress(saved.account);
        if (started.error) detail = started.error;
        else {
          const probe = await probeThroughProxy(saved.account!.proxy!.port, 8000, saved.account!.id);
          probeOk = probe.ok;
          detail = probe.ok ? "探测通过（HTTP 204）" : `探测失败：${probe.detail}`;
        }
      } catch (error) {
        detail = error instanceof Error ? error.message : String(error);
      }
      const notes = [
        `已把 ${target.id} 切到：${chosen}`,
        detail || "出网已重启",
        ...saved.warnings.map((warning) => `注意：${warning}`),
      ];
      ctx.ui.notify(notes.join("\n"), probeOk ? "info" : "warning");
    },
  });

  /**
   * /agy-account —— 账号 ↔ 出网绑定（设计见 docs/ACCOUNTS.md）
   */
  pi.registerCommand("agy-account", {
    description: "账号与出网绑定：list / use / add / remove / test / stop / doctor",
    handler: async (args, ctx) => {
      const argv = (args ?? "").trim().split(/\s+/u).filter(Boolean);
      const sub = (argv[0] ?? "list").toLowerCase();
      const cfg = loadAccounts();
      const active = resolveActiveAccount(cfg);

      if (sub === "list") {
        const rows = cfg.accounts.map((a) => {
          const p = a.proxy;
          const st = p ? egressStatus().find((s) => s.accountId === a.id) : undefined;
          const mine = a.id === active.account?.id ? ">" : " ";
          const where = p ? `${p.mode}:${p.port}` : "ambient";
          return `${mine} ${a.id} (${a.label}) ${a.match?.email ?? "-"} ${where}${st ? ` [running${st.owned ? "" : ", external"}]` : ""}`;
        });
        const body = rows.length ? rows.join("\n") : "（未配置，使用环境默认代理）";
        ctx.ui.notify(`账号来源: ${cfg.accountSource} | 当前: ${active.account?.id ?? "(未匹配)"}\n${body}\n配置: ${accountsFile()}`, "info");
        return;
      }

      if (sub === "use") {
        const id = argv[1];
        if (!id) return ctx.ui.notify("用法: /agy-account use <id>", "error");
        if (!cfg.accounts.some((a) => a.id === id)) return ctx.ui.notify(`未知账号: ${id}`, "error");
        setManualAccount(id);
        try {
          const synced = await syncModelRegistry(ctx, { allowSpawn: true, signal: ctx.signal });
          ctx.ui.notify(
            synced.synced
              ? `已设为当前账号: ${id}，并已同步 ${synced.rows.length} 个模型目录`
              : `已设为当前账号: ${id}（下一轮生效）`,
            "info",
          );
        } catch (error) {
          ctx.ui.notify(
            `已设为当前账号: ${id}，但同步模型目录失败：${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
        }
        return;
      }

      if (sub === "stop") {
        const id = argv[1];
        if (!id) return ctx.ui.notify("用法: /agy-account stop <id>", "error");
        ctx.ui.notify(stopEgress(id, { force: true }) ? `已停止 ${id} 的出网实例` : `${id} 没有由插件启动的实例`, "info");
        return;
      }

      if (sub === "remove") {
        const id = argv[1];
        if (!id) return ctx.ui.notify("用法: /agy-account remove <id>", "error");
        stopEgress(id);
        const file = saveAccounts({ ...cfg, accounts: cfg.accounts.filter((a) => a.id !== id) });
        ctx.ui.notify(`已删除 ${id}，配置写入 ${file}`, "info");
        return;
      }

      if (sub === "add" || sub === "edit") {
        const existing = sub === "edit" && argv[1] ? cfg.accounts.find((a) => a.id === argv[1]) : undefined;
        if (sub === "edit" && !existing) return ctx.ui.notify(`未找到账号：${argv[1] ?? "(未指定)"}`, "error");

        const plan = await import("./wizard-plan.ts");
        const { detectAmbientPort, findFreePort, portInUse } = await import("./ports.ts");
        const { listNodes, prepareManagedConfig } = await import("./egress-config.ts");

        const ask = async (title: string, fallback: string): Promise<string> => {
          const answer = await ctx.ui.input(fallback ? `${title}（回车用 ${fallback}）` : title, fallback);
          return (answer ?? "").trim() || fallback;
        };

        const id = existing?.id ?? (await ask("账号 id（短名，用来在命令里指代它）", "work"));
        if (!id) return;
        const label = existing?.label ?? (await ask("显示名称", id));

        // The mailbox defaults to the id the user just typed — never to whoever happens to be
        // signed in on this machine.
        const emailDefault = existing?.match?.email ?? plan.defaultEmail(id);
        const email = normalizeEmail(await ask("该账号的 Gmail", emailDefault));
        if (!email.includes("@")) return ctx.ui.notify("邮箱不能为空：auto 模式靠它认出当前是哪个号", "error");

        const ambient = existing?.proxy?.mode === "external" ? existing.proxy.port : detectAmbientPort();
        const free = findFreePort((ambient ?? 7890) + 1);
        const choices: Array<{ label: string; value: plan.PortChoice }> = [];
        if (ambient) choices.push({ label: `沿用现在的出口 127.0.0.1:${ambient}（已在跑）`, value: "reuse" });
        choices.push({ label: `插件起一个，用空闲端口 ${free}`, value: "managed" });
        choices.push({ label: "我自己定端口", value: "custom" });
        const picked = (await ctx.ui.select("出口怎么来？", choices.map((c) => c.label))) ?? choices[0]!.label;
        const choice = choices.find((c) => c.label === picked)?.value ?? "reuse";

        let typed: number | undefined;
        if (choice === "custom") {
          typed = Number(await ask("端口号", String(existing?.proxy?.port ?? free)));
        }
        const portPlan = plan.planPorts(choice, ambient, free, typed);
        let port = portPlan.port;
        if (port === undefined) port = Number(await ask("端口号", String(free)));
        let managed = choice !== "reuse" && (choice === "managed" || !portInUse(port));
        if (managed && portInUse(port)) {
          const next = findFreePort(port + 1);
          ctx.ui.notify(`端口 ${port} 已被占用，改用 ${next}`, "warning");
          port = next;
          managed = true;
        }

        const profile: AccountProfile = {
          ...existing,
          id,
          label,
          match: { email },
          proxy: { mode: managed ? "managed" : "external", port },
        };

        if (managed) {
          const sources = ["订阅链接（推荐）", "本地配置文件"];
          const source = (await ctx.ui.select("节点从哪里来？", sources)) ?? sources[0]!;
          let nodes: string[] = [];
          if (source.startsWith("订阅")) {
            const url = await ask("订阅链接", existing?.proxy?.subscriptionUrl ?? "");
            if (!url) return ctx.ui.notify("没有订阅链接就没法自动取节点", "error");
            profile.proxy!.subscriptionUrl = url;
            delete profile.proxy!.configFile;
            nodes = listNodes(profile.proxy!, id);
            if (!nodes.length) ctx.ui.notify("这次没取到节点（保存后首次启动会重试）", "warning");
          } else {
            const file = await ask("配置文件路径", existing?.proxy?.configFile ?? "");
            if (!file) return ctx.ui.notify("需要配置文件路径", "error");
            profile.proxy!.configFile = file;
            delete profile.proxy!.subscriptionUrl;
            nodes = listNodes(profile.proxy!, id);
          }

          const modes = ["代理自选：在我选的范围里挑延迟最低的（推荐）", "固定：一直用我指定的那个节点"];
          const mode = (await ctx.ui.select("这个账号用哪些节点？", modes)) ?? modes[0]!;
          const pinning = mode.startsWith("固定");

          const keywords = plan.groupNodeKeywords(nodes);
          let keyword: string | undefined;
          if (keywords.length > 1) {
            const options = [...keywords.map((k) => k.label), "不限，全部节点"];
            const answer = await ctx.ui.select(pinning ? "先按地区缩小范围" : "在哪个范围里挑？", options);
            if (answer && !answer.startsWith("不限")) keyword = keywords.find((k) => k.label === answer)?.value;
          } else if (keywords.length === 1) {
            keyword = keywords[0]!.value;
          }

          if (pinning) {
            const candidates = plan.shortlist(plan.nodesMatching(nodes, keyword));
            if (!candidates.length) return ctx.ui.notify("这个范围里没有节点，换一个范围或改用代理自选。", "error");
            const chosen = candidates.length === 1 ? candidates[0]! : await ctx.ui.select("选一个节点", candidates);
            if (!chosen) return;
            profile.proxy!.selector = { type: "select", node: chosen };
          } else if (keyword) {
            profile.proxy!.selector = { type: "url-test", filter: keyword };
          } else {
            delete profile.proxy!.selector;
          }
        }

        const problems = validateProfile(profile);
        if (problems.length) return ctx.ui.notify(`未保存，存在问题：\n- ${problems.join("\n- ")}`, "error");
        const managedPlan = managed && profile.proxy ? prepareManagedConfig(id, profile.proxy.port, profile.proxy) : undefined;
        if (managedPlan?.errors.length) return ctx.ui.notify(`未保存：\n- ${managedPlan.errors.join("\n- ")}`, "error");
        const savedTo = saveAccounts({ ...cfg, accounts: [...cfg.accounts.filter((a) => a.id !== id), profile] });
        const notes = [`已保存 ${id} → ${savedTo}`];
        if (managedPlan?.warnings.length) notes.push(...managedPlan.warnings.map((w) => `注意：${w}`));
        if (managedPlan?.nodes.length) notes.push(`可用节点 ${managedPlan.nodes.length} 个`);

        const activeNow = (currentAccountEmail() ?? "").toLowerCase();
        if (activeNow && activeNow !== email.toLowerCase()) {
          notes.push("", `下一步：到 Cockpit 切到 ${email}，回到这里开一个新列，`, "选 agy-acp 那一组模型，再提问。");
          ctx.ui.notify(notes.join("\n"), "info");
          return;
        }
        const modelNames = AGY_MODELS.map((m) => `${m.name ?? m.id}`);
        const wanted = await ctx.ui.select("现在就把这一列的模型切过去？（取消即保持你现在的模型）", [
          ...modelNames,
          "先不切，我自己在模型列表里选",
        ]);
        if (!wanted || wanted.startsWith("先不切")) {
          notes.push("", "随时可以在模型列表里切到 agy-acp 的模型；/agy-account list 可查看档案。");
          ctx.ui.notify(notes.join("\n"), "info");
          return;
        }
        const target = AGY_MODELS.find((m) => (m.name ?? m.id) === wanted);
        const model = target ? ctx.modelRegistry.find(PROVIDER_ID, target.id) : undefined;
        const switched = model ? await pi.setModel(model) : false;
        notes.push("", switched ? `已切到 ${wanted}，直接提问即可。` : "自动切换没成功，请在模型列表里手动选 agy-acp 的模型。");
        ctx.ui.notify(notes.join("\n"), switched ? "info" : "warning");
        return;
      }


      if (sub === "test") {
        const id = argv[1];
        if (!id) return ctx.ui.notify("用法: /agy-account test <id>", "error");
        const account = cfg.accounts.find((a) => a.id === id);
        if (!account?.proxy) return ctx.ui.notify(`${id} 没有出网配置`, "error");
        const { ensureEgress } = await import("./egress.ts");
        const result = await ensureEgress(account);
        if (result.error) return ctx.ui.notify(`失败: ${result.error}`, "error");
        const proxy = result.proxy ?? `http://127.0.0.1:${account.proxy.port}`;
        let probe = "未检测";
        try {
          const { execFileSync } = await import("node:child_process");
          const out = execFileSync(
            "curl",
            ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-x", proxy, "--max-time", "15", "https://daily-cloudcode-pa.googleapis.com/"],
            { encoding: "utf8", timeout: 20_000 },
          ).trim();
          probe = out === "000" ? "不通（连不上 Google 接口）" : `通（HTTP ${out}）`;
        } catch {
          probe = "探测失败";
        }
        ctx.ui.notify(
          `${id} → ${proxy}
实例: ${result.started ? "已启动" : "未新建（复用已有）"}
agy 接口: ${probe}`,
          probe.startsWith("通") ? "info" : "warning",
        );
        return;
      }

      if (sub === "engine") {
        const action = (argv[1] ?? "status").toLowerCase();
        const found = resolveEngineBinary();
        if (action === "status") {
          ctx.ui.notify(found ? `已找到代理内核：${found}` : "未找到代理内核（可用 /agy-account engine install 下载）", found ? "info" : "warning");
          return;
        }
        if (action === "install") {
          const ok = await ctx.ui.confirm("下载代理内核？", "将从 GitHub 下载 mihomo 到 <state>/egress/bin/（约 15MB）。继续？");
          if (!ok) return;
          const { installEngine } = await import("./egress.ts");
          const result = await installEngine();
          ctx.ui.notify(result.path ? `已安装：${result.path}` : `安装失败：${result.error}`, result.path ? "info" : "error");
          return;
        }
        ctx.ui.notify("用法: /agy-account engine [status|install]", "error");
        return;
      }

      if (sub === "doctor") {
        const engine = resolveEngineBinary();
        const { isClientBundledBinary } = await import("./egress.ts");
        const borrowed = engine ? isClientBundledBinary(engine) : false;
        const running = egressStatus().map((s) => `${s.accountId}:${s.port}${s.owned ? "" : "(外部)"}`).join(", ") || "无";
        const lines = [
          `配置文件: ${accountsFile()}`,
          `代理内核: ${engine ?? "未找到（/agy-account engine install 可下载，或设 PI_AGY_EGRESS_BIN）"}`,
          `运行中实例: ${running}`,
        ];
        if (borrowed) {
          lines.push(
            "",
            "⚠ 这个内核属于某个代理客户端：借用它会让该客户端以为已有内核在跑、后台服务起不来。",
            "  请改用插件自带的内核（/agy-account engine install），或把 PI_AGY_EGRESS_BIN 指向独立副本。",
          );
        }
        ctx.ui.notify(lines.join("\n"), borrowed ? "warning" : engine ? "info" : "warning");
        return;
      }

      ctx.ui.notify("用法: /agy-account [list|use <id>|add|remove <id>|test <id>|stop <id>|doctor]", "error");
    },
  });

  pi.registerCommand("agy-mode", {
    description: "Show/set agy execution mode for this folder (default|accept-edits|auto|plan)",
    handler: async (args, ctx) => {
      const cwd = (ctx as { cwd?: string })?.cwd || process.cwd();
      const arg = (args ?? "").trim().toLowerCase();
      const current = getMode(cwd, process.env) ?? "(agy default)";
      if (!arg) {
        ctx.ui.notify(
          `agy mode @ ${cwd}
当前: ${current}
可设: ${MODES.join(" / ")}
用法: /agy-mode plan   清除: /agy-mode reset`,
          "info",
        );
        return;
      }
      if (arg === "reset" || arg === "clear") {
        const r = setMode(cwd, null);
        ctx.ui.notify(`已清除该目录的模式覆盖，回到 env/默认值${r.persisted ? "" : "（写入失败，仅本进程生效）"}`, "info");
        return;
      }
      if (!(MODES as readonly string[]).includes(arg)) {
        ctx.ui.notify(`未知模式: ${arg}。可选: ${MODES.join(" / ")}`, "error");
        return;
      }
      const r = setMode(cwd, arg);
      ctx.ui.notify(
        `agy mode 设为 ${arg}（目录 ${cwd}）${r.persisted ? "，已持久化，下次会话仍生效" : "（写入失败，仅本进程生效）"}
下一轮对话生效。`,
        "info",
      );
    },
  });

  pi.registerCommand("agy-acp-sync", {
    description: "Sync active account model catalogue into Pi (starts agy once only if uncached)",
    handler: async (_args, ctx) => {
      try {
        const result = await syncModelRegistry(ctx, { allowSpawn: true, signal: ctx.signal });
        if (result.synced) {
          ctx.ui.notify(`已同步 ${result.rows.length} 个模型到 Pi 列表`, "info");
        }
      } catch (error) {
        ctx.ui.notify(`同步失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("agy-acp-refresh", {
    description: "Re-read the model catalogue from agy (starts one agy process)",
    handler: async (_args, ctx) => {
      const accountKey = activeAccountKey();
      const gate = refreshAllowed(accountKey);
      if (!gate.allowed) {
        ctx.ui.notify(
          `上次刷新失败，稍后再试（已连续失败 ${gate.attempts} 次，间隔 ${Math.round(gate.waitMs / 1000)}s）`,
          "warning",
        );
        return;
      }
      try {
        const result = await syncModelRegistry(ctx, { force: true, allowSpawn: true, signal: ctx.signal });
        ctx.ui.notify(
          result.rows.length ? `${result.rows.length} 个模型已刷新` : `刷新失败：${lastModelsStderr().slice(0, 200) || "agy models 没有返回内容"}`,
          result.rows.length ? "info" : "error",
        );
      } catch (error) {
        ctx.ui.notify(`刷新失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("agy-acp-status", {
    description: "Show agy ACP sessions",
    handler: async (_args, ctx) => {
      const accountKey = activeAccountKey();
      const rows = readModelsCache(accountKey);
      const ledger = spawnLedger();
      const activeId = resolveActiveAccount().account?.id;
      const gate = gateState();
      const gateNote =
        gate.cooldownMs > 0
          ? `gate: paused for ${Math.ceil(gate.cooldownMs / 60000)} min (account refused service)`
          : `gate: ${gate.startsInWindow}/${gate.limits.maxPerWindow} starts in the last ${gate.limits.windowMs / 60000} min, ${ledger.spawned}/${gate.limits.maxPerDay} today`;
      const reasons = Object.entries(ledger.byReason).map(([reason, count]) => `${reason}=${count}`).join(", ") || "none";
      const sessions = liveSessions()
        .map((session) => `${session.agySessionId} model=${session.current.model} effort=${session.current.effort} mode=${session.current.mode}`)
        .join("\n");
      const lines = [
        rows.length
          ? `agy ready (${accountKey}), ${rows.length} models (from cache)`
          : `no catalogue yet for ${accountKey} (open a session, or /agy-acp-refresh)`,
        `agy binary: ${describeAgyBinary(resolveAgyBinary(process.env, process.env))}`,
        `agy processes today: ${ledger.spawned} (${reasons})`,
        gateNote,
        `egress log: ${egressLogPath(activeId)}`,
        ...tailEgress(3, activeId).map((line) => `  ${line}`),
        sessions || "no live sessions",
      ];
      ctx.ui.notify(lines.join("\n"), rows.length ? "info" : "warning");
    },
  });
}

export { API_ID, PROVIDER_ID };
