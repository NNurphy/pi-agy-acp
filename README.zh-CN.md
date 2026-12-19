# pi-agy-acp

[![ci](https://github.com/NNurphy/pi-agy-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/NNurphy/pi-agy-acp/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-brightgreen.svg)](package.json)
[![status](https://img.shields.io/badge/status-experimental-orange.svg)](#限制)

把 **Google Antigravity CLI**（`agy acp`）接成 [Pi](https://pi.dev) 的模型供应商，于是你
Antigravity 账号可用的模型（Gemini、Claude 等）会像普通 provider 一样出现在 Pi 的模型列表里。

```
Pi  ──▶  pi-agy-acp  ──ACP（stdio 上的 JSON-RPC）──▶  agy acp  ──▶  Google
```

**这不是反代**：没有中间人，不拦截不重签，请求由官方 `agy` 二进制自己发出，Pi 只做前端。

English: [README.md](README.md)

## 用它可以得到什么

- **把 Antigravity 的模型搬进 Pi**：流式回复、工具调用内联渲染、思考档位、随时切换模型，
  与原生 provider 的体验一致。
- **一个账号一个出口**：每个 Antigravity 账号可以绑定自己的代理端口，账号活跃时插件自动拉起
  该出口，账号切走后自动停掉。
- **失败信息能读**：`agy` 报上游错误时，先原文、后解读，绝不倒过来；没跑完的一轮会自动续跑。
- **按目录记模式**：`plan` / `accept-edits` / `auto`，按工作目录记忆，重启不丢。
- **用它自己的内核，不碰你的客户端**：managed 出口运行的是插件状态目录里的一份内核副本，
  从不借用代理客户端的文件，所以客户端照常启动。
- **兼容常驻代理内核**：`external` 档案可以绑定 Mihomo `external-controller` 的策略组，
  `/agy-node` 通过 REST API 热切节点，不启动、不停止、不重启内核。

## 目录

- [前置条件](#前置条件) · [安装](#安装) · [第一次使用](#第一次使用)
- [账号与出网](#账号与出网) · [常驻代理内核](#使用常驻代理内核external-模式--mihomo-controller) · [配置](#配置) · [命令](#命令)
- [失败如何提示](#失败如何提示) · [限制](#限制)
- [开发](#开发) · [文档](#文档) · [许可](#许可)

---

## 前置条件

| 项 | 版本 |
|---|---|
| Pi | ≥ 1.5 |
| Node.js | ≥ 22.19 |
| Antigravity CLI（`agy`） | 已安装并已登录 |
| 本地代理内核（可选，多账号出网） | mihomo / Clash.Meta 兼容内核，每个账号一个 `mixed-port`；需要节点热切时提供 `external-controller`（见下文） |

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

重启 Pi（或 `/reload`），然后验证：

```bash
pi --list-models | grep agy-acp
```

> 代码变更需要新的引擎进程：在 [pi-shell](https://github.com/NNurphy/pi-shell) 这类网页壳里，
> 开一个新列或重启应用。

## 第一次使用

1. 先登录 `agy`（见上）——插件从不索取你的 Google 密码。
2. 启动 Pi，在模型列表里选一个 `agy-acp` 模型。
3. 直接提问。工具审批跟随 `/agy-mode` 的模式，不受你全局 agy 规则影响。

单账号、且本机代理已经能连 Google 时，不需要任何配置。

## 账号与出网

`agy` 每个操作系统用户只保留**一份** OAuth 凭据，所以同一时刻只有一个账号是活跃的。插件补的是
另一半：每个账号有自己的网络出口，出口跟着账号走。

| 你的情况 | 需要配置什么 |
|---|---|
| 单账号，本机代理已经能用 | 什么都不用配 |
| 多账号，各需要不同出口 | 每个账号一条档案 |
| 出口只在用某个账号时才需要存在 | `managed`：插件按需拉起、用完停掉 |

```bash
/agy-account                 # 列出档案、端口，以及当前生效的是哪个
/agy-account add             # 向导式配置，一个问题一个决定
/agy-account test <id>       # 拉起出口，并经该出口探测 Antigravity 接口
/agy-account remove <id>
```

向导接受**订阅链接**或**本地配置文件**，自己生成引擎配置（一个 proxy-provider、一个分组、
一条兜底规则）；节点可以「在某个地区里挑延迟最低」，也可以「固定某一个」——节点列表直接来自
你的订阅。端口和邮箱都从你这台机器的现状推出来。

关于这套模型的全部细节——配置文件格式、如何识别当前账号、为什么两个账号不能同时跑、出口
失败时怎么办——见 [docs/ACCOUNTS.md](docs/ACCOUNTS.md)。

### 使用常驻代理内核（external 模式 + Mihomo Controller）

如果你已经有一个常驻的 mihomo / Clash.Meta 内核给多账号和隔离浏览器共用，可以把每个账号以
`external` 模式绑定到它自己的本地 `mixed-port`。插件不会启动、停止或重启这个内核，只给 `agy`
子进程的 `HTTPS_PROXY` / `HTTP_PROXY` 指向该账号端口。

要让 `/agy-node` 也能在这个内核上热切节点，内核需要具备这些能力：

1. **每个账号一个独立的本地 `mixed-port`**（例如 `7912`、`7913`）。
2. **暴露 Mihomo external-controller HTTP API**（例如 `external-controller: 127.0.0.1:9091`，
   可设 `secret: <Bearer token>`）。插件只会直连 loopback 调用它，完全绕过
   `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`，所以当前代理节点挂了也能切。
3. **该账号端口背后是一个命名 `select` 策略组**，候选节点放在这个组的列表里。`/agy-node`
   只从该组的 `all` 列表选节点，天然不会跨区或跨账号误选。
4. 支持标准 Mihomo REST 接口：
   - `GET /proxies/{url-encoded-group}` → 返回含 `now`（当前节点）与 `all`（候选列表）的 JSON
   - `PUT /proxies/{url-encoded-group}`，请求体 `{"name":"<node>"}` → 热切该策略组节点
   - 可选测延迟：`GET /proxies/{url-encoded-node}/delay?timeout=5000&url=https://www.gstatic.com/generate_204`
     → 返回含 `delay`（毫秒）的 JSON

在账号档案的 `external` proxy 里填 `controller`、可选 `secret` 和 `group`。例如
`<state>/pi-agy-acp-accounts.json`：

```jsonc
{
  "id": "account-2",
  "label": "Second account",
  "match": { "email": "second@example.com" },
  "proxy": {
    "mode": "external",
    "port": 7912,
    "controller": "http://127.0.0.1:9091",
    "secret": "optional-bearer-token",
    "group": "🇯🇵 账号2-日本小号"
  }
}
```

之后运行 `/agy-node` 交互选节点，或用 `/agy-node account-2 日本02` 直接按关键词选，或用
`/agy-node account-2 --delay` 先测延迟排序再选。控制器热切后插件会用该账号端口做一次
`generate_204` 探测。未配置 `controller` / `group` 时就是纯 `external` 代理：`/agy-node`
会提示「纯外部代理无插件可选节点」，节点由代理软件自己控制。

`managed` 模式保持原样：插件按订阅或配置文件启动自己的 mihomo 副本，`/agy-node` 从订阅节点
列表里选并重启该账号自己的出口。

---

## 配置

全部可选，不设任何变量也能工作。

| 变量 | 默认 | 作用 |
|---|---|---|
| `PI_AGY_COMMAND` | 自动探测 | `agy` 可执行文件路径。取值顺序：Pi 传给 provider 的环境 → 进程环境 → 各平台常见安装位置 → `PATH` 里的 `agy`。显式指定即按此执行，路径不对会直接报错，不会静默回退。 |
| `PI_AGY_PROXY` | 未设 | 给 agy 子进程用的代理（`http://127.0.0.1:7890`）。仅在 `HTTPS_PROXY`/`HTTP_PROXY` 未设置时生效。 |
| `PI_AGY_SKIP_PERMISSIONS` | `0` | `1` = 自动批准所有工具调用（`--dangerously-skip-permissions`）。只在可信工作区使用。 |
| `PI_AGY_MODE` | agy 默认 | 执行模式：`default` / `accept-edits` / `auto` / `plan`。 |
| `PI_AGY_HOME` | 未设 | 给 agy 一个隔离的 home，使全局 agy 规则/技能不生效。 |
| `PI_AGY_AUTO_CONTINUE` | `1` | 一轮没跑完时自动续发，而不是直接停下。 |
| `PI_AGY_AUTO_CONTINUE_MAX` | `2` | 每轮最多自动续跑次数；只对可重试的原因重试。 |
| `PI_AGY_SAFETY_TIMEOUT` | `3600` | 一轮无结果多少秒后放弃。这是防挂死的兜底，**不是**故障检测器。 |
| `PI_AGY_WATCH_LOG` | `1` | 跟踪 agy 自己的日志以暴露上游错误。`0` 关闭。 |
| `PI_AGY_LOG_DIR` | `~/.gemini/antigravity-cli/log` | agy 写 `acp-server-*.log` 的位置。 |
| `PI_AGY_STATE_DIR` | `<pi agent 目录>/state` | 档案、模式选择、模型缓存所在目录。 |
| `PI_AGY_ACCOUNTS_FILE` | `<state>/pi-agy-acp-accounts.json` | 账号档案文件。 |
| `PI_AGY_ACCOUNT_SOURCE_FILE` | `~/.cockpit_tools/current_account.json` | `auto` 模式下用于识别当前账号的邮箱来源。 |
| `PI_AGY_SPAWN_MAX_WINDOW` | `8` | 一个窗口内允许启动 agy 的次数，超过即拒绝。 |
| `PI_AGY_SPAWN_WINDOW_SEC` | `600` | 上述窗口长度（秒）。 |
| `PI_AGY_SPAWN_MAX_DAY` | `200` | 每日启动上限，到顶当天停。 |
| `PI_AGY_EGRESS_BIN` | 未设 | 代理内核路径。否则用插件自己目录下的 `<state>/egress/bin/`，再退到 `PATH` 里的 `mihomo`；不会借用代理客户端自带的内核。 |

## 命令

| 命令 | 说明 |
|---|---|
| `/agy-acp-status` | agy 是否可达、报告了多少个模型、当前活跃会话 |
| `/agy-mode` | 当前目录的执行模式 |
| `/agy-mode plan` | 只读规划：出方案，不改文件、不执行命令 |
| `/agy-mode accept-edits` | 自动应用文件改动，命令仍需确认 |
| `/agy-mode auto` | 改动与沙箱内命令自动执行 |
| `/agy-mode reset` | 清除目录级覆盖 |
| `/agy-account` | 列出档案：出口方式、端口、实例状态 |
| `/agy-account add` · `edit` · `remove` | 配置"账号用哪个出口"（订阅链接或配置文件；保存前校验） |
| `/agy-account use <id>` | 没有账号管理器时，手动指定当前档案 |
| `/agy-account stop <id>` | 立即停掉 managed 实例（档案保留） |
| `/agy-account test <id>` · `doctor` · `engine install` | 检查出口、检查前置条件、下载代理内核 |
| `/agy-node [account] [--delay] [query]` | 选择节点：managed 账号更新订阅固定节点并重启自己的出口；配了 Mihomo `controller` + `group` 的 `external` 账号通过 REST API 热切策略组并用该账号端口探测 `204`；`--delay` 可选先测延迟 |
| `/agy-acp-sync` | 同步当前账号的模型目录到 Pi（仅从未缓存过时启动一次 `agy`） |
| `/agy-acp-refresh` | 主动重读模型列表（会启动一次 agy 进程） |

模式按工作目录记忆，重启后仍然有效。

### 进程门禁

Pi 与 pi-shell 都只能经本扩展启动 `agy`，所以“反复重试/反复重启”在这里被拦下：账号返回
`403 Terms of Service` 后暂停启动 30 分钟；10 分钟内超过 8 次、或一天超过 200 次，直接拒绝并说明原因，
不会静默重试。`/agy-acp-status` 会显示当前门禁状态与今日启动次数。正常使用碰不到：一轮对话复用会话
只算一次，登录检查、列模型、看状态都不启动进程。

---

## 失败如何提示

`agy` 把上游错误写进自己的日志，并且不回复这次 ACP 请求。本扩展跟踪**当前 agy 子进程自己的**
日志文件，只读本轮新增的字节，且只认一个信号：**真正的错误行**。

**每条消息都先原文、后解读：**

```
agy 原文：E1202 21:11:16 errorreport.go:282] agent executor error: transport error
          (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high
→ agy 上游容量不足 503（模型 gemini-4-neon-high）：该模型当下没容量，不是你的配额用完。
```

如果 agy 什么都没报、而这一轮撞到了安全超时，消息会如实说这件事，并原样贴出 agy 最后几行日志
——不会替你编一个原因。

| 认 | 不认 |
|---|---|
| `errorreport.go` 中 `streamGenerateContent` 的错误行 | 后台调用（`loadCodeAssist`、`fetchUserInfo`、`fetchAvailableModels` 等） |
| `run.go:…] Run: attempt N failed`（不带 `retrying`） | agy 自己的重试（`… retrying`） |
| `agent executor error` | `Monitor …`、`llm_monitor.go` |
| `error_code=` / `status=4xx` / `finishReason` | `keyring.go`、`auth.go`、`boot.go`、`reconcile_summaries.go` |

覆盖的解读包括容量、限流、订阅额度、支付、认证、权限、模型不存在、上下文超长、超时、策略拦截、
输出异常、服务端错误、取消、请求错误、网络与本地环境 —— 见
[docs/ERROR-CODES.md](docs/ERROR-CODES.md)。

一轮没跑完会自动重发（默认 2 次），附带原因和"继续，不要重述计划"。只有可重试的原因才重试；
agy 会话已死会先重开。用 `PI_AGY_AUTO_CONTINUE` / `PI_AGY_AUTO_CONTINUE_MAX` 调整。
有一种情况要单独说明：连 Google 的传输层失败时，`agy` 会把
`⚠ There was a network issue connecting to the server, please try again.` 写进回复——有时是整段，
更常见的是挂在长回复末尾。这句永远不会作为内容展示，接下来怎么处理取决于**这一轮停在哪里**：

| 停在哪 | 含义 | 插件怎么处理 |
|---|---|---|
| agy 自己的工具输出（`> agy read_file … ✓ done`） | 活儿没干完 | 自动续跑，不用你喊 |
| 正常的正文/问句 | 这一轮已经讲完 | 保留正文，丢弃那句，什么都不加 |
| 其它位置 | 说不准 | 保留正文，并加一行「本轮回复可能不完整」 |

## 限制

- Pi 自己的工具不参与 agy 的一轮：agy 跑它自己的 agent 循环和工具，Pi 只负责呈现结果。想在
  Gemini 上用 Pi 原生工具，请用 Gemini API。
- 历史靠文本交接：agy 无法通过 ACP 导入 Pi 的结构化历史。会话开始或分叉时，之前的轮次会作为
  一段文本重放。
- 同一时刻只能有一个 Antigravity 账号（系统级只有一份凭据）。档案切换的是*网络出口*，不是登录
  账号；换账号本身由写入凭据的那个工具完成。
- `agy acp` 有文档但很年轻；本扩展为实验性质，不锁定 agy 版本。
- 与 Google 无关联。你对 Antigravity 的使用受 Google 条款约束。

## 开发

```bash
npm test                                      # 单元测试（node:test，无依赖）
pi -e ./src/index.ts --list-models | grep agy-acp
```

```
src/config.ts          所有环境输入集中在这里
src/acp-client.ts      ACP 传输（spawn、JSON-RPC、环境变量纪律）
src/session.ts         Pi 会话 ↔ agy 会话
src/stream.ts          一轮对话 → Pi 流事件
src/upstream-errors.ts 错误表与解读
src/accounts.ts        档案、当前账号识别、校验
src/egress.ts          出口内核的按需生命周期与健康检查
src/egress-config.ts   从订阅或配置文件生成引擎配置
src/mihomo-controller.ts  external 热切用的 Mihomo external-controller 客户端
src/ports.ts           本机在用什么端口 / 哪个端口空闲
src/wizard-plan.ts     向导默认值与节点归组（纯函数，有测试）
```

设计说明：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ·
配置走查：[docs/SETUP.md](docs/SETUP.md)。

## 文档

| 文件 | 内容 |
|---|---|
| [docs/SETUP.md](docs/SETUP.md) | 安装、登录、验证第一次对话 |
| [docs/ACCOUNTS.md](docs/ACCOUNTS.md) | 账号 ↔ 出口绑定：模型、配置格式、决策 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 进程模型、数据流、模块地图 |
| [docs/ERROR-CODES.md](docs/ERROR-CODES.md) | 上游错误表与每条的含义 |
| [CHANGELOG.md](CHANGELOG.md) | 版本历史 |

## 许可

MIT —— 见 [LICENSE](LICENSE)。与 Google 无关联，也未获其背书。