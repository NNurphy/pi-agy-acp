import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createProvider, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { captureAgyModels, readModelsCache } from "./models.ts";
import { AGY_MODELS, API_ID, BASE_URL, buildModels, PROVIDER_ID } from "./model-catalog.ts";
import { forget, liveSessions, setPermissionUi } from "./session.ts";
import { describeTool, streamAgyAcp } from "./stream.ts";
import type { PermissionOutcome, PermissionRequest } from "./acp-client.ts";
import { skipPermissions } from "./config.ts";
import { getMode, MODES, setMode } from "./mode.ts";
import { accountsFile, currentAccountEmail, loadAccounts, resolveActiveAccount, saveAccounts, setManualAccount, validateProfile, type AccountProfile } from "./accounts.ts";
import { egressStatus, proxyForAccount, resolveEngineBinary, startIdleSweep, stopEgress, stopAllEgress } from "./egress.ts";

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
          async check({ signal }) {
            const rows = await captureAgyModels(modelEnv(), signal);
            return rows.length ? { type: "oauth", source: "Antigravity CLI sign-in" } : undefined;
          },
          async resolve() {
            return { auth: { apiKey: "external-process" }, source: "Antigravity CLI" };
          },
        },
      },
      // 空列表 = 只用 `agy models` 的实际结果，避免显示已下线的模型
      models: [],
      async fetchModels({ signal }) {
        const models = buildModels(await captureAgyModels(modelEnv(), signal));
        discovered = new Set(models.map((model) => model.id));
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

  let stopSweep: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    uiContext = ctx;
    setPermissionUi({ ask });
    stopSweep ??= startIdleSweep(10);
  });
  pi.on("agent_start", (_event, ctx) => {
    uiContext = ctx;
  });
  pi.on("session_shutdown", () => {
    forget();
    stopSweep?.();
    stopSweep = undefined;
    stopAllEgress();
    setPermissionUi(undefined);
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
        ctx.ui.notify(`已设为当前账号: ${id}（下一轮生效）`, "info");
        return;
      }

      if (sub === "stop") {
        const id = argv[1];
        if (!id) return ctx.ui.notify("用法: /agy-account stop <id>", "error");
        ctx.ui.notify(stopEgress(id) ? `已停止 ${id} 的出网实例` : `${id} 没有由插件启动的实例`, "info");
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
        const ask = async (title: string, fallback: string): Promise<string> => {
          const answer = await ctx.ui.input(fallback ? `${title}（回车使用 ${fallback}）` : title, fallback);
          const value = (answer ?? "").trim();
          return value || fallback;
        };

        const id = existing?.id ?? (await ask("账号 id", "work"));
        if (!id) return;
        const label = await ask("显示名称", existing?.label ?? id);

        const detected = currentAccountEmail();
        const emailFallback = existing?.match?.email ?? detected ?? "";
        let email = await ask("该账号的 Gmail（可只填 @ 前面的部分）", emailFallback);
        if (email && !email.includes("@")) email = `${email}@gmail.com`;
        if (!email.includes("@")) return ctx.ui.notify("还需要一个邮箱：auto 模式靠它认出当前是哪个号", "error");

        const { detectAmbientPort, findFreePort, portInUse } = await import("./ports.ts");
        const ambient = existing?.proxy?.mode === "external" ? existing.proxy.port : detectAmbientPort();
        const spare = findFreePort((ambient ?? 7890) + 1);
        const modes = [
          ambient
            ? `沿用现在这个出口（127.0.0.1:${ambient}${portInUse(ambient) ? "，已在跑" : "，本机常用的"}）`
            : "沿用现在这个出口（检测不到，请填端口）",
          `插件替我起一个（空闲端口 ${spare}）`,
          "换一个端口（自己填）",
        ];
        const modeChoice = (await ctx.ui.select("出口怎么来？", modes)) ?? modes[ambient ? 0 : 1];
        let managed = !modeChoice.startsWith("沿用现在这个出口");
        let port = Number(await ask("端口号", String(ambient ?? spare)));
        if (modeChoice.startsWith("插件替我")) port = Number(await ask("端口号", String(spare)));
        if (modeChoice.startsWith("换一个")) {
          port = Number(await ask("端口号", String(existing?.proxy?.port ?? spare)));
          managed = !portInUse(port);
        }
        if (managed && portInUse(port)) {
          const next = findFreePort(port + 1);
          ctx.ui.notify(`端口 ${port} 已被占用，改用 ${next}`, "warning");
          port = next;
        }

        const profile: AccountProfile = { ...existing, id, label, match: { email }, proxy: { mode: managed ? "managed" : "external", port } };

        if (managed) {
          const sources = ["订阅链接（推荐）", "本地配置文件"];
          const source = (await ctx.ui.select("节点从哪里来？", sources)) ?? sources[0];
          let nodes: string[] = [];
          if (source.startsWith("订阅")) {
            const url = await ask("订阅链接", existing?.proxy?.subscriptionUrl ?? "https://...");
            profile.proxy!.subscriptionUrl = url;
            delete profile.proxy!.configFile;
            const { listNodes } = await import("./egress-config.ts");
            nodes = listNodes(profile.proxy!, id);
            if (!nodes.length) {
              ctx.ui.notify("订阅没拉到节点（保存后首次启动会重试）；建议确认链接是否能用 clash UA 取到 YAML", "warning");
            }
          } else {
            const file = await ask("配置文件路径", existing?.proxy?.configFile ?? "C:/path/to/config.yaml");
            profile.proxy!.configFile = file;
            delete profile.proxy!.subscriptionUrl;
            const { listNodes } = await import("./egress-config.ts");
            nodes = listNodes(profile.proxy!, id);
          }

          const picks = ["代理自选：在这个范围里挑延迟最低的（推荐）", "固定：一直用我指定的那个节点"];
          const pick = (await ctx.ui.select("这个账号用哪些节点？", picks)) ?? picks[0];
          if (pick.startsWith("代理自选")) {
            const keyword = await ask("自动挑选的节点关键词", existing?.proxy?.selector?.filter ?? "新加坡");
            profile.proxy!.selector = { type: "url-test", filter: keyword };
          } else if (pick.startsWith("固定")) {
            if (!nodes.length) {
              return ctx.ui.notify("没读到节点列表，无法固定节点。请先改用自动或确认订阅/配置可用。", "error");
            }
            const shown = nodes.slice(0, 60);
            const chosen = await ctx.ui.select("选一个节点", shown);
            if (!chosen) return;
            profile.proxy!.selector = { type: "select", node: chosen };
          } else {
            delete profile.proxy!.selector;
          }
        }

        const problems = validateProfile(profile);
        if (problems.length) return ctx.ui.notify(`未保存，存在问题：\n- ${problems.join("\n- ")}`, "error");
        const { prepareManagedConfig } = await import("./egress-config.ts");
        const plan = managed && profile.proxy ? prepareManagedConfig(id, profile.proxy.port, profile.proxy) : undefined;
        if (plan?.errors.length) return ctx.ui.notify(`未保存：\n- ${plan.errors.join("\n- ")}`, "error");
        const savedTo = saveAccounts({ ...cfg, accounts: [...cfg.accounts.filter((a) => a.id !== id), profile] });
        const notes = [`已保存 ${id} → ${savedTo}`];
        if (plan?.warnings.length) notes.push(...plan.warnings.map((w) => `注意：${w}`));
        if (plan?.nodes.length) notes.push(`可用节点 ${plan.nodes.length} 个`);

        // A new user is usually still on the model they were using before. Tell them the exact
        // next step, and offer to switch the model right here.
        const activeNow = (currentAccountEmail() ?? "").toLowerCase();
        if (activeNow && activeNow !== email.toLowerCase()) {
          notes.push(
            "",
            `下一步：到 Cockpit 切到 ${email}，回到这里开一个新列，`,
            "在模型列表里选 agy-acp 那一组（Gemini / Claude 都在里面），再提问。",
          );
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
        ctx.ui.notify(`${id} → ${result.proxy ?? "ambient"} 可用${result.started ? "（实例已启动）" : ""}`, "info");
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
        const running = egressStatus().map((s) => `${s.accountId}:${s.port}${s.owned ? "" : "(外部)"}`).join(", ") || "无";
        ctx.ui.notify(
          [
            `配置文件: ${accountsFile()}`,
            `代理内核: ${engine ?? "未找到（/agy-account engine install 可下载，或自行安装）"}`,
            `运行中实例: ${running}`,
          ].join("\n"),
          engine ? "info" : "warning",
        );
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

  pi.registerCommand("agy-acp-status", {
    description: "Show agy ACP sessions",
    handler: async (_args, ctx) => {
      const rows = await captureAgyModels(process.env, ctx.signal);
      const sessions = liveSessions()
        .map((session) => `${session.agySessionId} model=${session.current.model} effort=${session.current.effort} mode=${session.current.mode}`)
        .join("\n");
      ctx.ui.notify(rows.length ? `agy ready, ${rows.length} models\n${sessions || "no live sessions"}` : "agy not ready (run `agy` to sign in)", rows.length ? "info" : "error");
    },
  });
}

export { API_ID, PROVIDER_ID };
