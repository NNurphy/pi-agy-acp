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
import { egressStatus, resolveEngineBinary, startIdleSweep, stopEgress, stopAllEgress } from "./egress.ts";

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

  pi.registerProvider(
    createProvider({
      id: PROVIDER_ID,
      name: "Antigravity agent (agy ACP, experimental)",
      baseUrl: BASE_URL,
      auth: {
        apiKey: {
          name: "agy sign-in",
          async check({ signal }) {
            const rows = await captureAgyModels(process.env, signal);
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
        const models = buildModels(await captureAgyModels(process.env, signal));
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

      if (sub === "add") {
        const id = await ctx.ui.input("账号 id", "例如 work");
        if (!id) return;
        const label = (await ctx.ui.input("显示名称", "例如 工作号")) || id;
        const detected = currentAccountEmail();
        const email = await ctx.ui.input(
          detected ? "当前账号邮箱（已自动识别，直接回车用这个）" : "该账号的 Google 邮箱",
          detected ?? "name@gmail.com",
        );
        const mode = await ctx.ui.select("出网方式", ["external（复用已有端口）", "managed（插件按需拉起）"]);
        const port = Number(await ctx.ui.input("端口号", mode?.startsWith("managed") ? "7901" : "7890"));
        const profile: AccountProfile = {
          id: id.trim(),
          label: label.trim(),
          match: { email: email.trim() },
          proxy: { mode: mode?.startsWith("managed") ? "managed" : "external", port },
        };
        if (profile.proxy?.mode === "managed") {
          const command = await ctx.ui.input("启动命令（空格分隔）", "mihomo -d <dir> -f <config.yaml>");
          const cfgPath = await ctx.ui.input("该引擎的配置文件（用于校验节点）", "C:/path/to/egress.yaml");
          const filter = await ctx.ui.input("节点过滤（url-test，可留空）", "Singapore");
          profile.proxy.engine = { command: command.trim().split(/\s+/u), baseConfig: cfgPath.trim() };
          if (filter.trim()) profile.proxy.selector = { type: "url-test", filter: filter.trim() };
        }
        const problems = validateProfile(profile);
        if (problems.length) {
          ctx.ui.notify(`未保存，存在问题：\n- ${problems.join("\n- ")}`, "error");
          return;
        }
        const file = saveAccounts({ ...cfg, accounts: [...cfg.accounts.filter((a) => a.id !== profile.id), profile] });
        ctx.ui.notify(`已保存 ${profile.id} → ${file}`, "info");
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

      if (sub === "edit") {
        const id = argv[1];
        if (!id) return ctx.ui.notify("用法: /agy-account edit <id>", "error");
        const current = cfg.accounts.find((a) => a.id === id);
        if (!current) return ctx.ui.notify(`未知账号: ${id}`, "error");
        const label = (await ctx.ui.input("显示名称", current.label)) || current.label;
        const email = (await ctx.ui.input("匹配邮箱", current.match?.email ?? "")) ?? current.match?.email ?? "";
        const modes = ["external（复用已有端口）", "managed（插件按需拉起）"];
        const modeChoice =
          (await ctx.ui.select("出网方式", modes)) ?? (current.proxy?.mode === "managed" ? modes[1] : modes[0]);
        const port = Number(
          (await ctx.ui.input("端口号", String(current.proxy?.port ?? 7890))) ?? current.proxy?.port ?? 7890,
        );
        const updated: AccountProfile = {
          ...current,
          label: label.trim(),
          match: { email: email.trim() },
          proxy: { ...(current.proxy ?? { mode: "external", port }), mode: modeChoice.startsWith("managed") ? "managed" : "external", port },
        };
        if (updated.proxy?.mode === "managed" && !updated.proxy.engine?.command?.length) {
          const command = (await ctx.ui.input("启动命令（空格分隔）", "mihomo -d <dir> -f <config.yaml>")) ?? "";
          updated.proxy.engine = { command: command.trim().split(/\s+/u) };
        }
        const problems = validateProfile(updated);
        if (problems.length) return ctx.ui.notify(`未保存，存在问题：\n- ${problems.join("\n- ")}`, "error");
        const file = saveAccounts({ ...cfg, accounts: cfg.accounts.map((a) => (a.id === id ? updated : a)) });
        ctx.ui.notify(`已更新 ${id} → ${file}（下一轮生效）`, "info");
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
