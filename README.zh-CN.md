# pi-agy-acp（中文）

把 **Google Antigravity CLI**（`agy acp`）接成 [Pi](https://pi.dev) 的模型供应商。

Antigravity 是 Google 的 agent 开发平台，它的 CLI 提供
[ACP（Agent Client Protocol）](https://antigravity.google/docs/cli/acp) 服务。
本扩展把该服务注册为 Pi 的 provider，于是你 Antigravity 账号可用的模型
（Gemini、Claude 等）会像普通 provider 一样出现在 Pi 的模型列表里。

```
Pi  ──▶  pi-agy-acp  ──ACP（stdio 上的 JSON-RPC）──▶  agy acp  ──▶  Google
```

**这不是反代**：没有中间人、不拦截不重签，请求由官方 `agy` 二进制自己发出，
Pi 只做前端。

---

## 前置条件

| 项 | 版本 |
|---|---|
| Pi | ≥ 1.5 |
| Node.js | ≥ 22.19 |
| Antigravity CLI（`agy`） | 已安装并已登录 |

先装好 CLI 并登录：

```bash
# macOS / Linux
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Windows（PowerShell）
irm https://antigravity.google/cli/install.ps1 | iex

agy --version     # 确认安装
agy models        # 确认登录；会列出该账号可用模型
```

`agy models` 必须能列出模型。若提示登录，先运行一次 `agy` 完成浏览器授权。

---

## 安装

**方式 A —— 放进 Pi 的扩展目录**

```bash
git clone https://github.com/NNurphy/pi-agy-acp.git ~/.pi/agent/extensions/pi-agy-acp
```

**方式 B —— 放在任意位置，从设置里引用**

```jsonc
// ~/.pi/agent/settings.json
{
  "extensions": ["/绝对路径/pi-agy-acp"]
}
```

重启 Pi（或 `/reload`），然后 `pi --list-models | grep agy-acp` 验证。

> 代码变更需要新的引擎进程：在 [pi-shell](https://github.com/NNurphy/pi-shell) 这类网页壳里，
> 开一个新列或重启应用。

---

## 配置

全部可选，不设任何变量也能工作。

| 变量 | 默认 | 作用 |
|---|---|---|
| `PI_AGY_COMMAND` | 自动探测 | `agy` 可执行文件路径。自动探测顺序：平台常规安装位置 → `PATH` 上的 `agy`。 |
| `PI_AGY_PROXY` | 未设 | 给 agy 子进程用的代理（如 `http://127.0.0.1:7890`）。仅在未设置 `HTTPS_PROXY`/`HTTP_PROXY` 时生效。 |
| `PI_AGY_SKIP_PERMISSIONS` | `0` | `1` = 自动批准所有工具调用（`--dangerously-skip-permissions`）。只在受信目录使用。 |
| `PI_AGY_MODE` | agy 默认 | 执行模式：`default` / `accept-edits` / `auto` / `plan`。 |
| `PI_AGY_HOME` | 未设 | agy 的独立 HOME，使全局 agy 规则/技能不生效。 |
| `PI_AGY_AUTO_CONTINUE` | `1` | 回合异常结束时自动续跑（上游抖动/拦截/空回复），最多 N 次 |
| `PI_AGY_AUTO_CONTINUE_MAX` | `2` | 每轮最多自动续跑次数（只对可重试原因） |
| `PI_AGY_SAFETY_TIMEOUT` | `3600` | 一轮超过这么多秒没有任何结果就放弃。这是防挂起的保险，**不是**故障判定。 |
| `PI_AGY_WATCH_LOG` | `1` | 尾随 agy 日志以识别上游错误。`0` 关闭。 |
| `PI_AGY_LOG_DIR` | `~/.gemini/antigravity-cli/log` | agy 写 `acp-server-*.log` 的目录。 |
| `PI_AGY_STATE_DIR` | `<pi agent dir>/state` | 账号档案、模式选择、模型缓存的存放位置。 |
| `PI_AGY_ACCOUNTS_FILE` | `<state>/pi-agy-acp-accounts.json` | 账号档案文件。 |
| `PI_AGY_ACCOUNT_SOURCE_FILE` | `~/.cockpit_tools/current_account.json` | `auto` 模式下读取当前账号邮箱的位置。 |
| `PI_AGY_EGRESS_BIN` | 未设 | 出网内核路径；未设时按 `PATH` 与常见位置探测。 |

### 命令

| 命令 | 说明 |
|---|---|
| `/agy-acp-status` | 查看 agy 是否可用、模型数量、活跃会话 |
| `/agy-mode` | 查看当前目录的执行模式 |
| `/agy-mode plan` | 只读规划：只出计划，不改文件、不执行命令 |
| `/agy-mode accept-edits` | 自动改文件，命令仍询问 |
| `/agy-mode auto` | 编辑与沙箱内命令自动执行 |
| `/agy-mode reset` | 清除该目录的设置 |
| `/agy-account` | 列出账号档案：出网方式、端口、实例状态 |
| `/agy-account add` · `edit` · `remove` | 配置"账号用哪个出口"（支持订阅链接或配置文件；保存前校验） |
| `/agy-account use <id>` | 没有账号管理器时手动指定当前账号 |
| `/agy-account test <id>` · `doctor` · `engine install` | 验证出口、检查前提、下载内核 |

模式按**工作目录**记忆，重启后仍然有效。

---

## 故障提示

`agy` 只把上游错误写进自己的日志、**不回 ACP 响应**。
本扩展尾随**当前 agy 子进程**的日志，只读本轮新增字节，并且**只对真实的错误行**反应。

**所有提示都是"原文在前、解读在后"：**

```
agy 原文：E1202 21:11:16 errorreport.go:282] agent executor error: transport error
          (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high
→ agy 上游容量不足 503（模型 gemini-4-neon-high）：该模型当下没容量，不是你的配额用完。
```

如果 agy 什么都没报、只撞上安全超时，消息会**明说"agy 没有返回错误"**，并原样附上最近几行
日志——绝不凭空给出原因。

### 什么才算错误

| 认 | 不认 |
|---|---|
| `streamGenerateContent` 的 `errorreport.go` 行 | 后台调用（`loadCodeAssist` / `fetchUserInfo` / `fetchAvailableModels` …） |
| `run.go:…] Run: attempt N failed`（不含 `retrying`） | agy 自己的重试（`… retrying`） |
| `agent executor error` | `Monitor …`、`llm_monitor.go` |
| `error_code=` / `status=4xx` / `finishReason` | `keyring.go`、`auth.go`、`boot.go`、`reconcile_summaries.go` |

解读覆盖：容量 503、限流 429、订阅额度、余额、登录态、权限、模型不存在、上下文超限、超时、
内容策略、生成结构错误、服务端错误、取消、参数错误、网络、本机环境。详见
[`docs/ERROR-CODES.md`](docs/ERROR-CODES.md)。

### 自动续跑

回合异常结束时自动重发（默认 2 次），带"上次中断原因 + 从断点继续、不要重述计划"。只对可重试
原因重试；agy 会话已退出会先重开。用 `PI_AGY_AUTO_CONTINUE` / `PI_AGY_AUTO_CONTINUE_MAX` 控制。

## 限制

- Pi 的工具**不参与** agy 的回合：agy 用自己的 agent loop 和自己的工具，Pi 只渲染结果。
  想用 Pi 原生工具跑 Gemini，请使用 Gemini API。
- 历史是**文本交接**：agy 无法通过 ACP 导入 Pi 的结构化历史；新会话或分支时，早期对话
  会以 transcript 文本重放一次。
- `agy acp` 虽有官方文档但仍年轻，本扩展为实验性质，不绑定具体 agy 版本。
- 与 Google 无关联。你对 Antigravity 的使用受 Google 条款约束。

## 开发

```bash
npm test          # 错误分类器单测（node:test，无需依赖）
pi -e ./src/index.ts --list-models | grep agy-acp
```

结构：`src/config.ts`（所有环境输入）、`src/acp-client.ts`（ACP 传输）、
`src/session.ts`（Pi 会话 ↔ agy 会话）、`src/stream.ts`（回合 → Pi 流事件）、
`src/upstream-errors.ts`（错误表）。见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。与 Google 无关联、未获其背书。