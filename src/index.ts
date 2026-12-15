import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createProvider, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { lastModelsStderr, readModelsCache, refreshModels } from "./models.ts";
import { gateState, refreshAllowed, spawnLedger } from "./catalogue.ts";
import { egressLogPath, tailEgress } from "./egress-log.ts";
import { decideSignIn } from "./sign-in.ts";
import { AGY_MODELS, API_ID, BASE_URL, buildModels, PROVIDER_ID } from "./model-catalog.ts";
import { forget, liveSessions, setPermissionUi } from "./session.ts";
import { describeTool, setStatusUi, streamAgyAcp } from "./stream.ts";
import type { PermissionOutcome, PermissionRequest } from "./acp-client.ts";
import { describeAgyBinary, resolveAgyBinary } from "./agy-binary.ts";
import { skipPermissions } from "./config.ts";
import { getMode, MODES, setMode } from "./mode.ts";
import { accountsFile, currentAccountEmail, loadAccounts, normalizeEmail, resolveActiveAccount, saveAccounts, setManualAccount, validateProfile, type AccountProfile } from "./accounts.ts";
import { egressStatus, proxyForAccount, resolveEngineBinary, stopEgress, stopAllEgress } from "./egress.ts";

registerSessionResourceCleanup((sessionId) => forget(sessionId));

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

  /**
   * Listing models runs `agy models`, which needs a working proxy and reflects what the *current*
   * Antigravity account can actually see. Route it through that account's egress so switching
   * accounts also refreshes the visible catalog.
   */
  function modelEnv(): Record<string, string | undefined> {
    const proxy = proxyForAccount(resolveActiveAccount(loadAccounts()).account);
    if (!proxy) return process.env;
    return { ...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy };
  }

  pi.registerProvider(
    createProvider({
      id: PROVIDER_ID,
      name: "Antigravity agent (agy ACP, experimental)",
      baseUrl: BASE_URL,
      auth: {
        apiKey: {
          name: "agy sign-in",
          async check() {
            // 纯本地判断：有目录（来自真实会话或显式刷新）即视为已配置。
            // 这里绝不起 agy 进程——它会被 Pi 的状态查询按轮询节奏调用。
            const rows = readModelsCache();
            if (rows.length) return { type: "oauth", source: "Antigravity CLI sign-in" };
            const gate = refreshAllowed();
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
      // 用上次成功抓到的目录占位；`agy models` 拿到新结果后再替换。
      // 空列表会让「列目录失败」（超时/EOF）时整个 provider 一个模型都不显示。
      models: buildModels(readModelsCache()),
      async fetchModels({ signal }) {
        // 只用已知目录；绝不因为"列表刷新"而启动 agy。
        const known = buildModels(readModelsCache());
        if (known.length) {
          discovered = new Set(known.map((model) => model.id));
          return known;
        }
        // 首次运行（还没有目录）才允许一次 bootstrap，且受失败退避约束。
        const gate = refreshAllowed();
        if (!gate.allowed) return [];
        const rows = await refreshModels(modelEnv(), { reason: "bootstrap", signal });
        const models = buildModels(rows);
        if (models.length) discovered = new Set(models.map((model) => model.id));
        return models;
      },
      filterModels(models) {
        return discovered ? models.filter((model) => discovered!.has(model.id)) : models;
      },
      api: { stream: streamAgyAcp, streamSimple: streamAgyAcp },
    }),
  );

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

  pi.on("session_start", (_event, ctx) => {
    uiContext = ctx;
    setPermissionUi({ ask });
    setStatusUi({ setStatus: (key, text) => uiContext?.ui?.setStatus?.(key, text) });
  });
  pi.on("agent_start", (_event, ctx) => {
    uiContext = ctx;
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
    if (event?.reason === "quit") stopAllEgress();
  });

  // Tie the egress lifetime to the process, not to one session. Best effort only: a SIGKILL cannot
  // be handled, in which case the engine is adopted by the next start.
  const stopOnExit = () => {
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
        ctx.ui.notify(`已设为当前账号: ${id}（下一轮生效）`, "info");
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
      const cwd = process.cwd();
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

  pi.registerCommand("agy-acp-refresh", {
    description: "Re-read the model catalogue from agy (starts one agy process)",
    handler: async (_args, ctx) => {
      const gate = refreshAllowed();
      if (!gate.allowed) {
        ctx.ui.notify(
          `上次刷新失败，${Math.ceil((gate.waitMs - (Date.now() - 0)) / 1000) > 0 ? "稍后" : "现在"}再试（已连续失败 ${gate.attempts} 次，间隔 ${Math.round(gate.waitMs / 1000)}s）`,
          "warning",
        );
        return;
      }
      const rows = await refreshModels(process.env, { reason: "manual", signal: ctx.signal });
      ctx.ui.notify(
        rows.length ? `${rows.length} 个模型已刷新` : `刷新失败：${lastModelsStderr().slice(0, 200) || "agy models 没有返回内容"}`,
        rows.length ? "info" : "error",
      );
    },
  });

  pi.registerCommand("agy-acp-status", {
    description: "Show agy ACP sessions",
    handler: async (_args, ctx) => {
      const rows = readModelsCache();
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
        rows.length ? `agy ready, ${rows.length} models (from cache)` : "no catalogue yet (open a session, or /agy-acp-refresh)",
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
