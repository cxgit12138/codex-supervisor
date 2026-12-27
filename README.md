# Codex Supervisor for Antigravity

[![Release](https://img.shields.io/github/v/release/cxgit12138/codex-supervisor?color=blue)](https://github.com/cxgit12138/codex-supervisor/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-green.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](#)

[中文文档](#中文文档) | [English](#english) | [更新日志 / Changelog](CHANGELOG.md)

让 **Google Antigravity** 把你本机的 **OpenAI Codex** 当作原生子代理来派活、监工、实时插队纠偏与验收——基于官方 `codex app-server` JSON-RPC 协议构建，**零外部依赖、零轮询低 Token 消耗**，并自带 Antigravity 原生右侧**实时双边聊天气泡面板**。

![Codex Supervisor 实时监工与双边对话演示](assets/demo.gif)

---

## 中文文档

### 核心特性

- **原生本地 Sidecar 侧栏实时对话面板（`127.0.0.1` 秒开，零外网沙箱白屏）**
  - 左 Codex / 右 Antigravity 双边气泡流，实时同步派单、插队、主动汇报、审批问答、执行出错与最终回复，支持 Markdown / Diff / JSON 富文本渲染、点击本地文件路径直达编辑器 `fileView`、长气泡折叠与丝滑增量更新；
  - Sidecar 在本机 `127.0.0.1` 渲染。Bridge 离线时，面板用本地只读快照展示未归档和已归档会话、最新可读名称及绑定状态。年度用量仍按持久谱系核实。打开面板或查看模型目录不会启动 Bridge。通过宿主 `X-Sidecar-Token` 验证后，执行会话管理操作可按需启动本地 Bridge 并同步 Codex。
  - 内置**右侧滑出三级会话树抽屉（`项目 → 主会话 → 子代理`）**：按项目分组管理所有监管会话，实时挂载并展示 Codex 派生的只读/执行子代理（支持点击直接查看子代理完整对话与工具轨迹，且严格隔离子代理事件，绝不污染监工 `wait` / `Hook` / `inbox` 通知）；支持关键字筛选、手动折叠记忆与完整键盘导航；
  - 支持 **三档详略切换**（`简洁` 仅核心对话 / `默认` 含过程说明、计划与系统状态 / `详细` 展开全部读取文件、搜索代码、列出目录、执行命令、修改文件、查看图片、网页搜索、MCP 工具、协作子代理等工具调用与可折叠输出）；
  - 顶部显示工作区目录、模型名与沙箱标签，每条 Codex 气泡自动标注当前回合的模型名与思考深度（`model · effort`）；
  - 自动跟随 Antigravity 宿主亮/暗色主题，采用 ETag 增量轮询与磁盘缓存，查看面板 **零 LLM Token 消耗**。
  - 用量页显示近一年热力图和按输入 Token 加权的缓存命中率。当前 Store 首次完成健康谱系回填后，归档、取消归档和重命名均保留已记录的根会话和子代理用量。
  - **会话管理**支持在树中切换「未归档」和「已归档」，聚焦主会话后按 `F2` 重命名，或按 `Tab` 进入操作栏。主页提供「查看会话历史」，并可在已授权的当前对话中「解除绑定」。共享面板可管理已核实且空闲的主会话，包括已绑定的会话。有效宿主租约或未完成的会话操作会阻止共享管理。归档会同步失效对应绑定，取消归档后可执行 `resume <threadId>` 重新绑定。固定实例的会话管理按所属对话授权，预览与只读面板票据只可浏览。
  - 升级后首次连接，已核实的旧会话按 Codex Store 中的当前归档状态和名称显示。指向已归档会话的旧绑定会失效。Bridge 重启后会同步停机期间在 Codex 中做的修改。
- **零轮询事件唤醒（Reactive Wait）+ 工具轮次间隙自动通知（Lifecycle Hooks）**
  - 常驻本地桥接守护进程 `bridge-daemon.mjs` 维持 `codex app-server --stdio` 长连接；
  - Antigravity 挂起后台 `wait` 后仅在关键节点（主动汇报/请示、审批请求、回合完成、出错或**智能静默卡死检测**：连续 10 分钟无桥接层活动才触发 `stall`，单次等待硬上限 30 分钟防活锁，健康长任务零多余唤醒）唤醒，大幅节省 Token；
  - 即使 Antigravity **未挂 `wait`、正在忙其他任务**，插件自带的 `hooks.json`（`PreInvocation` 与条件启用的 `Stop`）也会在下一轮工具间隙注入精简固定模板系统提醒（防 Prompt Injection 提权），引导通过 `codex-ctl.mjs inbox` 按普通工具权限分页读取正文（含后台卡死/超限去重告警 `turn_watchdog`，单页 ≤16 KiB，存在 `hasMore` 时继续拉取；内存保留随当前 daemon 实例最长 60 分钟，确认边界为 CLI 完整写出 stdout）；在支持 `Stop` 停机原因与 `continuationActive: false` 字段的客户端上，准备彻底停机而 Codex 仍在跑且未挂 `wait` 时会自动兜底提醒一次（完全空闲的会话无法由外部主动推醒）。
- **原生双向通信工具 `message_supervisor`**
  - 新建会话时自动向 Codex 注入动态工具 `message_supervisor(message, wait_for_reply)`：
    - `wait_for_reply: false`：Codex 边干活边向 Antigravity 发送阶段汇报或风险提示；
    - `wait_for_reply: true`：遇到方案分歧或关键决策时暂停等待 Antigravity 拍板回复。
- **中途插队纠偏（`turn/steer`）与审批接管**
  - 不用等当前回合结束，随时给运行中的 Codex 注入纠偏指令（`steer`）或立即喊停（`interrupt`）；
  - 完整接管 Codex 的命令执行审批、文件补丁审批、额外权限审批与用户提问（`requestApproval` / `requestUserInput`）。
- **接管与分叉现有会话（`resume` / `fork`）**
  - 自动复用本机 `~/.codex` 登录态、配置与历史记录，**无需打开 Codex Desktop App 即可工作**；
  - 若 Codex Desktop App 正占用某会话写锁，可使用 `fork` 无冲突分叉续聊。
- **开箱即用 & 安全隔离**
  - **0 外部 npm 依赖**，仅依赖 Node.js 内置模块与随包打包的 `markdown-it`；
  - 桥接服务与 Sidecar 面板均仅监听 `127.0.0.1`（随机 Token 鉴权），运行态与日志统一落在 `~/.gemini/cache/codex-supervisor/`（Windows 自动收紧 NTFS DACL，macOS/Linux 为 `0o700` / `0o600`），不污染任何项目仓库；
  - 面板严格按当前对话隔离写操作、当前对话绑定与通知路由，同时支持跨对话只读浏览本机全部已记录的监管会话、子代理与年度用量。

---

### 环境要求

- **Antigravity**（支持插件与本地 Sidecar 侧栏）
- **Node.js >= 22.13**
- 本机已安装并登录 **OpenAI Codex**（以下任一即可）：
  - **Codex Desktop App**（Windows 自动发现 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`，macOS 自动发现 `/Applications/Codex.app/Contents/Resources/codex`）
  - **Codex CLI**（`codex` 已加入系统 `PATH`，或通过环境变量 `CODEX_BIN` 手动指定可执行文件路径）

---

### 安装与升级

#### 方式一：使用 Antigravity CLI 一键安装（推荐）

```bash
agy plugin install https://github.com/cxgit12138/codex-supervisor
```

#### 方式二：手动克隆到全局插件目录（支持锁定 Release 版本）

**Windows（PowerShell）：**

```powershell
# 安装最新主分支（如需锁定稳定 Release 版本，追加 --branch v1.5.1）
git clone https://github.com/cxgit12138/codex-supervisor.git "$env:USERPROFILE\.gemini\config\plugins\codex-supervisor"
```

**macOS / Linux：**

```bash
# 安装最新主分支（如需锁定稳定 Release 版本，追加 --branch v1.5.1）
git clone https://github.com/cxgit12138/codex-supervisor.git "$HOME/.gemini/config/plugins/codex-supervisor"
```

也可以直接从 [GitHub Releases](https://github.com/cxgit12138/codex-supervisor/releases) 下载正式标签的 `codex-supervisor.zip` 和 `codex-supervisor.zip.sha256`，核对散列后解压到上述 `codex-supervisor` 插件目录中。

#### 升级插件

- 面板的更新提示提供发布说明、下载与升级指引，也可忽略该版本。
- **通过 `git clone` 安装**：可在插件目录直接原地执行 `git pull`（或 `git fetch --tags && git checkout v1.5.1`）；
- **通过 CLI 或 ZIP 升级**：重新运行 `agy plugin install https://github.com/cxgit12138/codex-supervisor` 或解压最新 Release ZIP。**Windows 用户请先退出 Antigravity（或在 Plugins 页面先禁用本插件）再执行**，避免常驻 Sidecar 进程占用插件目录句柄导致 `Access is denied`；
- 升级完成后，若已有旧版桥接进程在运行，待当前任务结束执行一次 `codex-ctl.mjs stop`，然后**重启一次 Antigravity 客户端**（使新版 Sidecar 面板与 `hooks.json` 生效）。

安装完成后：
1. 在 Antigravity 的 **Plugins / Customizations** 页面确认 **Codex Supervisor** 已启用（首次安装或升级后建议重启一次客户端）；
2. 在对话右侧点击 **`+` → Codex Supervisor**。侧栏会连接当前对话，当前 Bridge 已绑定线程时直接显示该会话。

---

### 快速上手

草稿侧栏会在对话建立后自动连接。即使 `bridge-daemon` 尚未启动，侧栏也能直接从本地秒开主页、最近会话、三级会话树与年度用量，并自动恢复当前对话已保存归属的绑定；守护进程启动后自动无缝切入实时流。如需在当前对话接管旧版会话的控制权与自动通知路由，运行一次 `node $CTL resume <threadId> --claim` 确认归属即可。主页可为当前对话选择下一轮的模型、思考强度和速度档位，设置页可指定新会话的全局默认值。速度列表取自当前模型目录。选择「标准」可覆盖全局 Fast，选择「跟随当前」沿用已绑定线程的确认值。顶部标签与回合气泡仅展示服务端已确认的加速档位。

`start`、`resume`、`fork` 和 `send` 支持 `--service-tier <default|fast|...>`，`default` 表示标准速度。显式选择对新启动的本轮及该线程后续轮次持续生效。若指令追加到已经运行的回合，该轮保留原档位，新设置用于后续轮次。普通 `steer` 保持活动轮配置，只有搭配 `--fallback-send` 并实际转为新轮时才应用速度参数。

启用插件后，直接在 Antigravity 对话中用自然语言指挥即可：

- **派活并全程监工**：
  > 派 Codex 在当前仓库里实现 XXX 功能，你来全程监工验收
- **指定模型 / 思考深度 / 权限模式**：
  > 用 Codex 的最高思考深度帮我只读审查这个 PR 的边界问题
- **中途插队纠偏**：
  > 给正在干活的 Codex 发一条插队指令：不要改公共接口签名，先补单测
- **查看本地模型与会话 / 接管或分叉历史会话**：
  > 列出我本地 Codex 可用的模型和最近 10 个会话，分叉最近的那个继续改

---

### 工作原理与目录结构

```text
codex-supervisor/
├── plugin.json                         # Antigravity 插件清单
├── hooks.json                          # 插件级生命周期钩子（PreInvocation + Stop）
├── CHANGELOG.md                        # 版本更新日志
├── hooks/
│   └── codex-hook.mjs                  # 零依赖快路径 Hook（独立 hook-daemon.json 鉴权 + 固定模板提醒）
├── assets/
│   ├── logo.png                        # 插件图标
│   ├── mascot.png                      # Sidecar 面板透明 Q 版监工贴纸
│   └── demo.gif                        # 实时监工与双边对话演示动图
├── sidecars/codex_panel/               # 原生本地 127.0.0.1 Sidecar 面板（三级会话树、聊天流、设置、用量热力图、markdown-it）
├── skills/codex-supervisor/            # 渐进式披露 Skill（低上下文开销）
│   ├── SKILL.md                        # Antigravity 监工操作协议
│   └── scripts/
│       ├── bridge-daemon.mjs           # 本地 127.0.0.1 桥接守护进程 + codex app-server 客户端 + 子代理准入隔离
│       ├── session-source.mjs          # 会话/子代理来源解析器（app-server + SQLite 共用）
│       ├── watchdog-core.mjs           # 纯函数单调时钟卡死看门狗与有界变更摘要模块
│       └── codex-ctl.mjs               # 精简 CLI 控制端
└── tests/                              # 可移植 E2E 回归测试（仅开发验证，不被宿主加载）
    ├── verify-hooks-e2e.mjs            # `node tests/verify-hooks-e2e.mjs` 一键跑 26 组 Hook/Inbox 测试
    ├── verify-watchdog.mjs             # `node tests/verify-watchdog.mjs` 一键跑 11 组卡死看门狗测试
    ├── verify-session-tree.mjs         # `node tests/verify-session-tree.mjs` 一键跑 12 组会话树与子代理隔离测试
    └── fixtures/app-server             # 模拟 codex app-server --stdio 测试桩
```

核心 CLI 子命令（由 Antigravity 按需调用 `skills/codex-supervisor/scripts/codex-ctl.mjs`）：

| 命令 | 说明 |
| :--- | :--- |
| `panel [threadId]` | 为所属对话申请面板授权 |
| `models` / `threads` | 列出本地 Codex 可用模型、历史会话与默认配置 |
| `start` / `send` | 新建会话并派发任务，或在原线程继续追问/返工（支持 `--model` / `--effort` / `--mode plan\|default` / `--sandbox` / `--approval`） |
| `resume` / `fork` | 接管或无冲突分叉本地已有 Codex 会话（支持 `resume --claim` 对干净线程显式转移自动通知路由） |
| `steer` / `interrupt` | 向运行中的回合中途插队纠偏，或请求立即中断 |
| `wait` / `respond` | 零轮询阻塞等待关键事件；显式回复审批、提问或 `message_supervisor` 请示 |
| `inbox` / `inbox ack` | 非阻塞读取本会话未确认关键通知与存活阻塞请求（默认完整写出 stdout 后自动 ACK，可选 `--no-ack`） |
| `status` / `history` / `stop` | 查看实时状态快照、拉取分页历史、清理停止常驻桥接进程 |

---

### 注意事项与常见问题（避坑指南）

1. **Codex Desktop App 的会话写锁（`already has an active writer`）**
   - 在 Windows 上，Codex Desktop App 只要在**本次启动后打开或切到过某个会话**，即便后来切去了其他会话，底层文件写锁（`~/.codex/thread-writer-locks/*.lock`）也会一直保持到 **Codex Desktop App 完全退出**。
   - **解决方式**：
     - **推荐**：直接让 Antigravity 用 `fork` 从该会话分叉续聊（保留完整历史且与桌面端互不冲突，无需关闭桌面端）；
     - 或者完全退出 Codex Desktop App 后再使用 `resume` 续聊原会话。
   - 另外，日常派发新任务**不需要打开 Codex Desktop App**——关闭桌面端也能正常复用 `~/.codex` 登录态与历史记录。

2. **为什么右侧会话抽屉里看不到我在 Codex Desktop App 里聊过的旧会话？**
   - 侧边栏会话树**仅展示通过 Codex Supervisor 派发、接管（`resume`）或分叉（`fork`）过的监管主会话，以及这些主会话派生的子代理**（日志存放在 `~/.gemini/cache/codex-supervisor/logs/`），不会把你桌面端所有的私人历史会话混进来。
   - 如果想在右侧面板跟进某个桌面端旧会话，先让 Antigravity 列出本地会话并对它执行一次 `resume` 或 `fork` 即可出现在会话树中。

3. **旧会话与新会话的功能差异（`message_supervisor`）**
   - `codex app-server` 协议仅支持在新建线程（`start`）时注册动态工具，因此只有通过本插件**新建的会话**才会自动拥有原生 `message_supervisor`（主动阶段汇报 / 阻塞请示）工具；
   - 通过 `resume` / `fork` 接管的桌面端旧会话仍完整支持派单追问、中途 `steer` 插队、`interrupt` 喊停、审批与提问接管以及侧边栏实时展示。

4. **安装或更新插件后侧边栏空白 / 入口未出现 / Hook 未生效**
   - Sidecar 面板、前端缓存与根目录 `hooks.json` 均在客户端启动时初始化（部分 Antigravity 版本热重载插件时不会重新注册 Hook 或重启 Sidecar 进程）；首次安装或升级后，请**重启一次 Antigravity 客户端**。
   - 若升级前已有旧版 `bridge-daemon.mjs` 在运行，旧实例仍兼容现有 `wait` 流程；待当前任务结束后执行 `codex-ctl.mjs stop` 即可平滑切换到支持 Hook 与 `inbox` 的新版守护进程。

5. **常驻桥接进程与写锁释放**
   - 桥接进程 `bridge-daemon.mjs` 会在空闲 **60 分钟后自动退出**；如果结束后想立刻切回 Codex Desktop App 编辑同一会话，可让 Antigravity 执行 `stop`（或运行 `codex-ctl.mjs stop`）立即释放线程写锁。

6. **权限与模型默认行为**
   - 新线程依次使用显式参数、主页选型、插件默认值和 Codex 本机配置。续聊无显式参数且无主页选型时，沿用线程设置。
   - 全局默认值保存在 `~/.gemini/config/codex-supervisor/settings.json`。桌面唤起默认关闭。
   - 权限模式由 Antigravity 根据任务风险自动选择（可信仓库开发 / 需审批 / 只读审查），你也可以在对话中随时明确指定（例如「只读模式审查」「改文件前先让我审批」）。

7. **如何自定义 `codex` 可执行文件路径？**
   - 如果你的 `codex` 不在系统 `PATH` 或默认安装路径下，设置环境变量 `CODEX_BIN` 指向 `codex` / `codex.exe` 即可覆盖自动发现逻辑。

---

## English

**Codex Supervisor** is a zero-dependency **Antigravity** plugin that lets Antigravity dispatch, supervise, mid-turn steer, approve, and review local **OpenAI Codex** sessions over the official `codex app-server` JSON-RPC protocol — paired with a native live side-pane chat viewer.

### Highlights

- **Native Local Sidecar Chat Viewer and Session Tree (`sidecars/codex_panel`)** renders on `127.0.0.1` and groups history by project, main session, and subagent. It offers paged search, clickable editor links, model and speed settings, and an annual token heatmap. While Bridge is offline, the catalog shows a read-only snapshot with archived history and the latest locally readable titles. Annual usage still relies on verified lineage. Authenticated management actions can start Bridge on demand and sync with Codex.
- **Session management** adds Active and Archived views, a keyboard-accessible action bar, `F2` to rename a focused main session, and Home controls to browse history or detach the current binding. An authenticated fixed panel can manage owned sessions. An authenticated shared panel can manage verified idle sessions with or without a binding, subject to active host leases and unsettled operations. Archive invalidates the matching binding. Restore a session in Archived and use `resume <threadId>` to bind it again.
- **Zero-Polling Reactive Supervision + Activity-Aware Stall Watchdog + Hook Notifications**: A local `127.0.0.1` bridge daemon (`bridge-daemon.mjs`) holds the `codex app-server --stdio` session (verified against `codex-cli 0.169.1`) and wakes background `wait` calls only on milestones, requests, completion, errors, or genuine turn silence (default 10 min stall watchdog + 30 min per-request hard ceiling, eliminating spurious wakeups on healthy long runs; graceful fallback to 600s fixed wait on older daemons). Even when Antigravity is busy without an active `wait`, bundled `hooks.json` (`PreInvocation` and conditional `Stop` on clients emitting `NO_TOOL_CALL` + `continuationActive: false`) injects fixed-template reminders between tool turns — including deduplicated `turn_watchdog` inbox alerts when an owned running turn stalls or hits the 30 min no-contact ceiling — so Antigravity can safely inspect paginated untrusted Codex payloads (≤16 KiB/page, auto-ACK on complete CLI stdout) via `codex-ctl.mjs inbox` and arm `wait` before going idle.
- **Native Bidirectional `message_supervisor` Tool**: Codex can proactively push non-blocking progress updates (`wait_for_reply: false`) or pause to ask the supervisor for decisions (`wait_for_reply: true`).
- **Mid-Turn Steering (`turn/steer`), Approvals & Thread Forking**: Inject corrections while Codex is still working, handle command/patch/permission approvals explicitly, and `fork` Codex Desktop threads cleanly without writer-lock conflicts.
- **Secure & Self-Contained**: Zero npm dependencies, a loopback-only Bridge with a random Bearer token, owner-only state and logs, and separate read and management tickets. Preview mode is read-only. Each Sidecar write requires the host's `X-Sidecar-Token` header.

From the repository root, use `node skills/codex-supervisor/scripts/codex-ctl.mjs` with `archive <threadId>`, `unarchive <threadId>`, or `rename <threadId> --name "New name"`. The JSON result reports the observed state. If a request returns `unknown`, keep its `opId` and use `reconcile <opId>` to check it before sending a conflicting command. `partial` can report that Codex unloaded the runtime while the session is still unarchived.

### Requirements

- **Antigravity** with plugin and local Sidecar side-pane support
- **Node.js >= 22.13**
- Local **OpenAI Codex** installed and authenticated (Codex Desktop App or `codex` CLI on `PATH`, or `CODEX_BIN` env var)

### Install & Upgrade

```bash
agy plugin install https://github.com/cxgit12138/codex-supervisor
```

Or clone manually into Antigravity's global plugins directory (append `--branch v1.5.1` to pin a stable release, or download the plugin ZIP and checksum from [GitHub Releases](https://github.com/cxgit12138/codex-supervisor/releases)):

```powershell
# Windows (PowerShell)
git clone https://github.com/cxgit12138/codex-supervisor.git "$env:USERPROFILE\.gemini\config\plugins\codex-supervisor"
```

```bash
# macOS / Linux
git clone https://github.com/cxgit12138/codex-supervisor.git "$HOME/.gemini/config/plugins/codex-supervisor"
```

To upgrade, either run `git pull` (or check out the latest release tag) in-place for `git clone` installs, or re-run `agy plugin install https://github.com/cxgit12138/codex-supervisor` / extract the latest Release ZIP (**on Windows, exit Antigravity or disable the plugin first** so the running Sidecar process releases its directory handle and avoids `Access is denied`). Stop any older running bridge daemon via `codex-ctl.mjs stop` after active tasks finish, and restart **Antigravity** once so `hooks.json` and the Sidecar panel reload cleanly.

Open **`+` → Codex Supervisor** in the conversation's side pane to view its supervised thread or configure its first dispatch. See [CHANGELOG.md](CHANGELOG.md) for release history, and run `node tests/verify-hooks-e2e.mjs` / `node tests/verify-watchdog.mjs` / `node tests/verify-session-tree.mjs` to execute all portable E2E suites.

### Notes & Troubleshooting

- **Codex Desktop writer locks (`already has an active writer`)**: On Windows, once Codex Desktop App opens a thread during a run, it holds the file writer lock until the Desktop App exits. Use **`fork`** to branch the thread cleanly without closing Desktop App, or exit Desktop App before calling `resume`. New sessions do not require Codex Desktop App to be running.
- **Why older Desktop threads aren't in the side-pane session tree**: The panel only lists sessions supervised via this plugin and subagents spawned by them (`~/.gemini/cache/codex-supervisor/logs/`). `resume` or `fork` any Desktop thread once to bring it into the panel.
- **`message_supervisor` availability**: Dynamic tools are registered on `thread/start`, so native `message_supervisor` pings/questions apply to newly started threads (resumed/forked threads still support full `send`, `steer`, `interrupt`, approvals, and live side-pane viewing).
- **Panel missing or Hooks didn't activate after install/update**: Restart **Antigravity** so the hooks and Sidecar panel reload. If an older daemon was running, run `codex-ctl.mjs stop` after current tasks finish.
- **Releasing locks after supervision**: The bridge daemon auto-exits after 60 minutes of idle time, or run `codex-ctl.mjs stop` to release thread locks immediately.

---

## License

[MIT](LICENSE) © 2026 cxgit12138
