# cross-acp 设计方案：跨宿主多 CLI Swarm 编排 Daemon 与 MCP Server

> **文档状态**：方案已定稿（待开始 Phase 1 编码）  
> **目标定位**：参考 Paseo 与 T3 Code 的工程实践，构建一个常驻本机、开机自启的 Node.js（TypeScript）Daemon，对外提供标准 MCP Server 与 CLI 双入口，让任意 Master Agent（Antigravity IDE、Claude Code、Codex CLI 等）以**无反代、纯 ACP 协议、高自主性**的方式并发编排 `agy`、`devin`、`codex`、`claude` 等多个本地 AI Coding CLI。

---

## 1. 核心目标与硬性约束

1. **方案 B（常驻 Daemon + 开机自启）**：
   - 后台常驻进程统一托管所有子 Agent 生命周期、会话状态、事件日志与 Git Worktree，支持 macOS `launchd` 开机自启与崩溃自拉起。
   - 单个 Master 会话关闭或重启不会丢失历史状态与可恢复的会话 ID；支持多宿主（Antigravity IDE、Claude Code 等）同时接入。
2. **技术栈**：Node.js + TypeScript。
3. **多 CLI 覆盖 & 严禁反代**：
   - 首期目标支持的 Worker CLI：**Codex CLI（`codex`）**、**Claude Code（`claude`）**、**Antigravity CLI（`agy`）**、**Devin CLI（`devin`）**。
   - **红线约束**：严禁设计任何 API 反向代理、抓包或账号中转方案。所有调用必须**直接运行官方本地 CLI** 或通过标准 **ACP（Agent Client Protocol）** 协议通信，完全复用本机已登录的官方认证态与本地配置。
4. **高自主性 & Master-Agent-in-the-loop**：
   - 借鉴 Paseo 和 T3 Code 的权限体系，结合无头子代理场景进行演进。
   - 最大限度降低子 Agent 的审批打断与无效反问；即使出现极少数高危审批或阻塞问题，也由 **Master Agent 直接快速代答/决断**，避免频繁打扰人类用户。

---

## 2. 整体系统架构

```text
  [Antigravity IDE]     [Claude Code]     [Codex CLI]     [人类终端 CLI]
         │                    │                │                 │
         └─── Streamable HTTP (/mcp) 或 极薄 Stdio Bridge ───────┘
                                     │
                                     ▼  127.0.0.1:<port> (Local Bearer Token)
         ┌──────────────────────────────────────────────────────────┐
         │              cross-acp-daemon (Node.js / TS)             │ ← macOS launchd 开机自启
         │                                                          │
         │  ┌────────────────────────────────────────────────────┐  │
         │  │ 1. Entry Layer: MCP Server (/mcp) + Local RPC API  │  │
         │  ├────────────────────────────────────────────────────┤  │
         │  │ 2. Orchestrator: Registry / State Machine / Waiter │  │
         │  ├────────────────────────────────────────────────────┤  │
         │  │ 3. Policy Gate: 权限预设 + 自动审批 + 高危拦截转发  │  │
         │  ├────────────────────────────────────────────────────┤  │
         │  │ 4. Workspace Manager: inherit / git worktree 隔离  │  │
         │  ├────────────────────────────────────────────────────┤  │
         │  │ 5. Store: SQLite 元数据 + Per-Agent events.jsonl   │  │
         │  ├────────────────────────────────────────────────────┤  │
         │  │ 6. Provider Drivers: 统一 ACP Client + 4 大适配器   │  │
         │  └────────────────────────────────────────────────────┘  │
         └──────────┬──────────────┬──────────────┬─────────────┬───┘
                    ▼              ▼              ▼             ▼
                agy acp        devin acp     codex-acp   claude-agent-acp
```

### 核心模块职责

| 模块 | 职责说明 |
| :--- | :--- |
| **Entry Layer** | 暴露标准 MCP Streamable HTTP 端点（`/mcp`）供各 IDE/Agent 接入；提供极薄 `cross-acp mcp-stdio` 桥接器兼容仅支持 Stdio 的 MCP 客户端；同时提供本地 Admin RPC 供终端观测 CLI 调用。 |
| **Orchestrator** | 维护全局 Worker 注册表与状态机；按 `repo_path` 与 `group_id` 做多 Master 视图隔离；基于事件驱动实现 `swarm_wait` 零轮询即时唤醒。 |
| **Policy Gate** | 统一拦截 ACP `session/request_permission` 请求；结合内置 3 档规则与 `~/.cross-acp/policy.json`（命令正则 + 路径前缀 + Provider 维度）自动放行 95% 常规动作，仅将高危动作挂起并路由给 Master Agent。 |
| **Workspace Manager** | 管理只读共享模式（`inherit`）与并发修改隔离模式（`git worktree`），封装分支创建、diff 提取与 worktree 安全清理。 |
| **Store** | SQLite 持久化 Worker 元数据、provider session ID、挂起审批记录与分支映射；每个 Worker 的流式输出统一规范化为 JSONL 落盘到独立日志文件。 |
| **Provider Drivers** | 统一通过 ACP（JSON-RPC over stdio）驱动四大 CLI，封装各 Provider 的适配器探测、安装引导、启动参数、会话恢复与模式映射差异，向上输出标准事件流。 |

---

## 3. 目标 CLI 驱动矩阵（纯 ACP 协议，强依赖适配器）

四大 Provider 统一采用**纯 ACP（Agent Client Protocol）驱动**，**不降级至原生非交互 CLI 模式**。当目标 Provider 缺失对应 CLI 或官方 ACP 适配器时，`swarm_spawn` 与 `cross-acp doctor` 将直接返回明确错误并给出精确的安装引导命令：

| Provider | ACP 启动命令 | 缺失时引导安装方式 | 会话续聊机制 | 权限 / 沙盒映射能力 |
| :--- | :--- | :--- | :--- | :--- |
| **`agy`** | 原生 **`agy acp`**（stdio JSON-RPC） | 提示安装/配置 Antigravity CLI（`agy`） | ACP 常驻 session / 会话恢复 | ACP `request_permission` 逐条拦截 + `--mode` / `--sandbox` |
| **`devin`** | 原生 **`devin acp`**（支持本地及 `--cloud`） | 提示安装/登录 Devin CLI（`devin`） | ACP 常驻 session / 会话恢复 | ACP `request_permission` 逐条拦截 + `--permission-mode` / `--sandbox` |
| **`codex`** | 官方适配器 **`@agentclientprotocol/codex-acp`** | 提示执行 `npm i -g @agentclientprotocol/codex-acp`（或配置本地路径） | ACP 常驻 session / 会话恢复 | ACP `request_permission` 逐条拦截 + Codex 沙盒预设 |
| **`claude`** | 官方适配器 **`@agentclientprotocol/claude-agent-acp`** | 提示执行 `npm i -g @agentclientprotocol/claude-agent-acp`（或配置本地路径） | ACP 常驻 session / 会话恢复 | ACP `request_permission` 逐条拦截 + Claude 权限预设 |

### 为什么强制纯 ACP、不做 Native CLI 降级？

1. **100% 一致的细粒度权限拦截**：ACP 规范内置 `session/request_permission` 双向握手。所有 Provider 触发敏感工具调用时，均向 Daemon（ACP Client）发送结构化 JSON-RPC 请求，由 Policy Gate 按统一规则秒批或转交 Master，彻底消除原生非交互 CLI 无法中途逐条拦截的安全盲区。
2. **原生多轮会话与中途取消**：ACP 会话天然支持连续 `session/prompt` 与 `session/cancel`，无需每轮追问都冷启动子进程，响应更快且上下文连贯。
3. **架构极简与统一事件规范化**：所有驱动共享同一套 `AcpClient` 状态机，将 ACP 通知统一规范化为内部标准事件：
   - `session_started`（捕获 `provider_session_id`）
   - `assistant_delta` / `assistant_message`
   - `tool_call_started` / `tool_call_finished`
   - `permission_requested` / `permission_resolved`
   - `turn_completed` / `error` / `exited`

---

## 4. 权限与高自主性设计（借鉴 Paseo & T3 Code）

### 4.1 竞品设计借鉴对比

| 设计维度 | Paseo (`getpaseo/paseo`) | T3 Code (`pingdotgg/t3code`) | `cross-acp` 的演进方案 |
| :--- | :--- | :--- | :--- |
| **权限档位抽象** | 按工作区能力映射 Provider/ACP 预设（`read-only` / `workspace-write` / `full-access`） | 4 档抽象：`Supervised` / `Auto-accept edits` / `Auto`（模型自动审安全） / `Full access`（默认开启） | 精简为 **3 档**（`read-only` / `workspace-auto` / `full-auto`），**把「免审批」与「沙盒/worktree 隔离」强制解耦**，避免免审批导致系统裸奔。 |
| **高危护栏** | 依赖 Provider 自身沙盒 + 审批卡片 | 非 `Full access` 下对 `git push` 等可能触发本地 hook 的高危动作强制二次确认 | 将核心安全护栏统一上移到 Daemon 侧 **Policy Gate**，弥补各 CLI 权限实现不一致的短板。 |
| **审批路由对象** | **Human-in-the-loop**（人类在桌面/移动端审批） | **Human-in-the-loop**（人类在面板/手机 T3 Connect 审批） | 彻底改造为 **Master-Agent-in-the-loop**：95% 常规审批 Daemon 自动吸收，5% 高危或阻塞问题路由给 Master Agent 快速决断，尽量零打扰用户。 |

### 4.2 高自主性「三道防线」

#### 第一道防线：Headless Worker 前置约束（消灭 90% 无效反问）
在 `swarm_spawn` 派发初始任务时，Daemon 自动在 prompt 前注入一段精简的系统约定：
- 明确告知子 Agent 处于无头（headless）编排模式，上游是 Master Agent 而非人类用户；
- 禁止为非关键细节、风格偏好或可逆实现方案停下来反问；遇到常规歧义按代码库既有风格和最佳实践直接落地，并在最终汇报中列出关键假设；
- 仅在遇到**无法自行推断的硬阻塞**（如严重架构冲突、缺失密钥/外部凭据、不可逆数据销毁）时停止并给出明确的结构化阻塞描述。

#### 第二道防线：3 档统一权限预设 + Daemon Policy Gate（自动吃掉 95% 审批）

| 权限档位 | 默认适用场景 | 工作区与沙盒隔离 | Policy Gate 自动策略 |
| :--- | :--- | :--- | :--- |
| **`read-only`** | Advisor、Code Review、根因调研（默认配 `workspace: inherit`） | CLI 只读沙盒 | 自动放行所有文件读取、搜索与只读命令（`git status/diff/log` 等）；任何写文件或修改性命令由 Daemon **直接拒绝**并返回说明，不打扰 Master。 |
| **`workspace-auto`（推荐默认）** | 并发功能开发、Bug 修复、单测编写（**默认强制配 `workspace: worktree`**） | **独立 Git Worktree** + CLI 工作区沙盒 | **自动毫秒级放行**：worktree 路径内的所有读写、常规构建/lint/测试/本地 `git add & commit`；<br>**拦截并转交 Master**：① 写入 worktree 以外路径 ② `git push` / 删除分支 / 修改 remote ③ 高危或破坏性命令（如 `rm -rf`、修改 `~/.ssh` / 凭据文件、系统级提权等）。 |
| **`full-auto`** | 明确信任的隔离任务（如需要跨目录或装系统依赖） | 独立 Git Worktree | 仅保留硬编码的**绝对防误毁红线**（如破坏 `$HOME` / `/`、强推主分支），其余全部自动放行。 |

> **首期即可扩展的策略文件（`~/.cross-acp/policy.json`）**：首期内置完整规则引擎，支持按 **命令正则（`commandRegex`）+ 路径前缀（`pathPrefixes`）+ Provider 维度（`providers`）** 配置自定义白名单（`allow`）、拦截转交 Master（`ask_master`）与强制拒绝（`deny`）规则；规则优先级遵循：**绝对红线（不可覆盖） > 用户 `deny` > 用户 `ask_master` > 用户 `allow` > 权限档位默认策略**。

#### 第三道防线：Master Agent 秒级代答闭环（`swarm_wait` 即时唤醒）

当极少数情况命中高危审批（ACP `session/request_permission` 被拦截）或子 Agent 产生阻塞提问时，触发以下闭环：

```text
Subagent (ACP) ── request_permission ──▶ Daemon Policy Gate
                                              │
                     ┌────────────────────────┴────────────────────────┐
                     ▼ (95% 命中自动规则)                                ▼ (5% 命中高危/未决规则)
              秒级返回 allow_once                             Worker 状态置为 waiting_input
              (Master 与用户零感知)                           生成 request_id + 结构化摘要
                                                                       │
                                                                       ▼
                                                            swarm_wait 立即提前返回
                                                                       │
                                                                       ▼
                                                            Master Agent 快速判断：
                                                            - 合理/可控 → swarm_reply(allow/回答)
                                                            - 越界/跑偏 → swarm_reply(deny + 纠偏)
                                                            - 仅无法代决 → 汇总一次后上报人类
```

**防死锁兜底（Timeout Safeguard）**：
- 若某个 `waiting_input`（权限挂起）超过阈值（默认 5 分钟）仍未收到 Master 回复（如 Master 会话异常退出），Daemon 自动向子 Agent 返回 `deny` 并将其状态转为 `paused`，避免子进程无限期僵死占用资源。

---

## 5. Worker 生命周期状态机

```text
  [starting] ──▶ [running] ◀───────────────────────┐
                    │  ▲                           │
                    │  │ swarm_reply(allow/answer) │ swarm_reply(follow-up)
                    ▼  │                           │
             [waiting_input]                       │
          (permission | question)                  │
                    │                              │
                    ├── (timeout / deny-pause) ─▶ [paused]
                    │
     [running] ──┬── (turn 完成，可续聊) ────────▶ [idle]
                 ├── (进程正常退出) ─────────────▶ [completed]
                 ├── (异常/崩溃) ────────────────▶ [failed]
                 └── (swarm_stop) ──────────────▶ [stopped]
```

---

## 6. MCP Tool 接口规范（6 个原子工具）

保持工具面极度克制，避免多工具注入膨胀 Master 上下文；高层协作套路（Advisor / Committee / Parallel Dev）下沉到配套 `SKILL.md`。

### 1. `swarm_spawn`
拉起一个或多个子 Agent（支持批量并发）。
- **核心入参**：
  - `repo_path`（string, required）：目标仓库根目录（用于工作区定位与多项目隔离）
  - `group_id`（string, optional）：逻辑任务组 ID（便于同一 Master 聚合管理一批 worker）
  - `tasks`（array, required）：任务列表，每项包含：
    - `provider`: `"agy" | "devin" | "codex" | "claude"`
    - `model`（optional）: 指定模型名称
    - `role`: 简短角色标识（如 `auth-refactor`、`security-reviewer`）
    - `prompt`: 任务说明与完成标准
    - `workspace`: `"inherit" | "worktree"`（默认：`read-only` 时为 `inherit`，写模式时强制默认 `worktree`）
    - `base_ref`（optional）: `worktree` 基准分支/commit（默认当前 `HEAD`）
    - `permission`: `"read-only" | "workspace-auto" | "full-auto"`（默认 `workspace-auto`）
- **核心返回**：每个创建的 worker 的 `agent_id`、`provider`、`status`、`worktree_path`、`branch`（若目标 Provider 的 CLI 或 ACP 适配器未安装，立即返回结构化错误与安装指引）。

### 2. `swarm_wait`
阻塞等待一个或多个 worker 的状态跃迁，**消除 MCP 轮询开销**。
- **核心入参**：
  - `agent_ids`（string[], required）
  - `mode`: `"any" | "all"`（默认 `"any"`）
  - `timeout_sec`（number, default `120`, max `300`）
- **核心行为与返回**：
  - 只要目标 worker 中出现 **`waiting_input`（权限请求或阻塞提问）**，无论 `mode` 是 `any` 还是 `all`，**立即提前返回**，携带结构化 `pending_request`（`request_id`、`reason`、`tool/command`、`options` 或 `question`）供 Master 秒级处理；
  - 否则按 `mode` 在完成/失败/超时时返回各 worker 的最新状态与精简结果摘要。

### 3. `swarm_reply`
统一的 Master 响应入口，覆盖「审批决断」和「多轮追问/纠偏」两类场景。
- **核心入参**：
  - `agent_id`（string, required）
  - 审批场景：`request_id` + `decision`（`"allow_once" | "allow_always" | "deny"`）+ `reason`（optional）
  - 续聊/回答场景：`message`（string）— 回答阻塞提问或对 `idle` / `completed` 状态的 worker 追加新指令（复用既有 ACP 会话，或在进程重启后通过 ACP 会话恢复续聊）。
- **核心返回**：更新后的 worker 状态。

### 4. `swarm_list`
查看当前工作区或任务组的全局状态视图。
- **核心入参**：`repo_path`（optional）、`group_id`（optional）、`include_all`（boolean, default `false`）、`status_filter`（optional）。
- **核心返回**：worker 概要列表（`agent_id`、`provider`、`role`、`status`、`branch`、`elapsed_sec`、`pending_requests_count`、`last_activity`）。

### 5. `swarm_inspect`
按需拉取详情，严格避免把数万行原始终端输出塞爆 Master 上下文。
- **核心入参**：
  - `agent_id`（string, required）
  - `view`: `"summary" | "logs" | "diff"`
  - `tail_lines`（optional, 用于 `logs` 增量/尾部读取，或配合 `cursor` 翻页）
  - `include_patch`（boolean, optional, 用于 `diff` 时选择仅看 `--stat` 还是包含具体 patch）
- **核心返回**：对应视图的精简结构化数据。

### 6. `swarm_stop`
终止子进程并按需回收资源。
- **核心入参**：
  - `agent_ids`（string[], required）
  - `cleanup_worktree`（boolean, default `false` — 防止误删尚未合并的代码改动）
  - `delete_branch`（boolean, default `false`）
- **说明**：最终代码合入（`git merge` / `cherry-pick`）默认交由 Master Agent 在 `swarm_inspect(view="diff")` 验收通过后显式执行，确保可控与安全。

---

## 7. 配套 Skill 层（协作范式）

参考 Paseo 的工作流沉淀思路，提供一份轻量 `SKILL.md`（可同时安装到 Antigravity、Claude Code 等宿主），约定 Master Agent 使用这 6 个 Tool 的最佳实践：

1. **Advisor 模式**：遇到复杂架构决策或卡点时，用 `workspace: inherit` + `permission: read-only` 拉起 1 个异构模型 CLI 获取第二意见。
2. **Committee 模式**：并发拉起 2~3 个不同 Provider（如 `codex` + `claude` + `devin`）做只读根因分析或方案评审，用 `swarm_wait(mode="all")` 收敛共识。
3. **Parallel Implementation 模式**：将任务拆分为互不重叠的文件/模块边界，批量 `swarm_spawn(..., workspace="worktree", permission="workspace-auto")` 并发实现；期间若 `swarm_wait` 返回 `waiting_input`，由 Master 第一时间通过 `swarm_reply` 裁决；全部完成后逐个 `swarm_inspect(view="diff")` 审核并合并分支，最后 `swarm_stop(cleanup_worktree=true)` 清理现场。

---

## 8. Daemon 持久化、多宿主接入与开机自启

### 8.1 本地数据目录布局（`~/.cross-acp/`）

```text
~/.cross-acp/
├── config.json              # 端口、默认超时、Provider 路径与偏好配置
├── policy.json              # 自定义权限白名单/黑名单规则
├── auth.token               # 随机生成的本地 Bearer Token（权限 0600）
├── state.sqlite             # Worker 元数据、Session ID、审批记录、Worktree 映射
├── logs/
│   ├── daemon.log           # Daemon 自身运行日志
│   └── agents/
│       └── <agent_id>.jsonl # 每个 Worker 标准化事件流日志
└── worktrees/               # 托管的临时 Git Worktree 根目录（按 repo hash 分组）
```

### 8.2 安全与多宿主接入

- **本地绑定与鉴权**：Daemon HTTP 服务严格仅绑定 `127.0.0.1`（默认如 `127.0.0.1:4789`），所有 `/mcp` 与 `/api/*` 请求校验 `Authorization: Bearer <token>`（并校验 `Host` / `Origin` 防浏览器 DNS Rebinding）。
- **Streamable HTTP 接入**（Antigravity IDE、支持 HTTP MCP 的 Claude Code 等）：
  在 `mcp_config.json` 中直接配置 `url: "http://127.0.0.1:4789/mcp"` 与认证头。
- **Stdio Bridge 兜底**（任意仅支持 Stdio 的 MCP 客户端）：
  配置 `command: "cross-acp", args: ["mcp-stdio"]`，自动读取 `~/.cross-acp/auth.token` 并将 Stdio JSON-RPC 透明转发至常驻 Daemon（若 Daemon 未启动还可自动拉起）。

### 8.3 macOS 开机自启（`launchd`）与人类观测 CLI

提供统一 CLI `cross-acp` 管理常驻服务与人工观测：

- **Daemon 生命周期**：
  - `cross-acp daemon install`：生成 `~/Library/LaunchAgents/com.local.cross-acp.daemon.plist`（配置 `RunAtLoad: true`、`KeepAlive: true`）并执行 `launchctl bootstrap`。
  - `cross-acp daemon status | start | stop | restart | logs | uninstall`
- **人工观测与应急接管**：
  - `cross-acp ls [--all]`：全局查看所有活跃/历史 worker 及挂起审批数
  - `cross-acp logs <agent_id> [-f]`：实时追踪指定 worker 的结构化事件流
  - `cross-acp diff <agent_id>`：直接查看某个 worker 的 worktree 改动
  - `cross-acp reply <agent_id> ...`：必要时由人类在终端直接审批或发消息
  - `cross-acp stop <agent_id> [--cleanup]`：强制停止并清理 worktree
  - `cross-acp doctor`：一键检测本机 `agy`、`devin`、`codex`、`claude` 及 ACP 适配器的可用性与版本

---

## 9. 推荐的代码目录结构（TypeScript）

```text
cross-acp/
├── package.json
├── tsconfig.json
├── DESIGN.md
├── src/
│   ├── cli/                     # 人类 CLI 入口 (daemon, ls, logs, reply, stop, doctor, mcp-stdio)
│   ├── daemon/
│   │   ├── server.ts            # HTTP Server (Streamable HTTP /mcp + Admin RPC)
│   │   ├── launchd.ts           # macOS LaunchAgent 生成与管理
│   │   └── config.ts            # ~/.cross-acp/ 配置与 token 加载
│   ├── mcp/
│   │   ├── server.ts            # MCP Server 注册与上下文映射
│   │   └── tools/               # 6 个原子 Tool 实现 (spawn/wait/reply/list/inspect/stop)
│   ├── core/
│   │   ├── orchestrator.ts      # Worker 状态机、生命周期与 Waiter 唤醒队列
│   │   ├── policy-gate.ts       # 3 档权限 + 内置安全规则 + policy.json 引擎
│   │   ├── worktree.ts          # Git Worktree 创建、状态检查、diff、安全清理
│   │   └── store.ts             # SQLite 持久化 + JSONL 事件写入/读取
│   └── drivers/
│       ├── types.ts             # 统一 AgentDriver 接口与标准事件定义
│       ├── acp-client.ts        # 通用 ACP (JSON-RPC over stdio) 客户端实现
│       ├── agy.ts               # agy acp 驱动
│       ├── devin.ts             # devin acp 驱动
│       ├── codex.ts             # @agentclientprotocol/codex-acp 驱动（缺失报错引导安装）
│       └── claude.ts            # @agentclientprotocol/claude-agent-acp 驱动（缺失报错引导安装）
└── skills/
    └── cross-acp-swarm/
        └── SKILL.md             # 供 Master Agent 使用的编排指南（Advisor / Committee / Parallel Dev）
```

---

## 10. 分阶段实施路线（Milestones）

- **Phase 1 — 核心骨架、Policy 引擎与原生 ACP 闭环（MVP）**
  - 搭好 Node.js + TypeScript 工程、SQLite Store、JSONL 日志、Git Worktree Manager。
  - 实现通用 `AcpClient` 并率先打通本机原生支持 ACP 的 **`agy acp`** 与 **`devin acp`**。
  - 实现 **Policy Gate**（3 档预设 + 首期完整 `~/.cross-acp/policy.json`，支持命令正则 + 路径前缀 + Provider 维度自定义白名单/黑名单）与 **Master-Agent-in-the-loop**（6 个原子 MCP Tool）。
  - 跑通 Daemon Streamable HTTP `/mcp` + `mcp-stdio` 桥接，并在 Antigravity IDE 中完成端到端并发调度验证。
- **Phase 2 — 补齐 Codex / Claude ACP 驱动、轻量终端 CLI 与开机自启**
  - 接入 **`codex`**（`@agentclientprotocol/codex-acp`）与 **`claude`**（`@agentclientprotocol/claude-agent-acp`），缺失适配器时明确报错并输出安装命令，不做 Native CLI 降级。
  - 完成 `cross-acp doctor` 适配器体检、macOS `launchd` 开机自启安装命令，以及轻量人工终端 CLI（`ls / logs -f / diff / reply / stop / daemon`）。
  - 完成跨宿主（Antigravity + Claude Code）多 Master 并发隔离联调。
- **Phase 3 — 协作 Skill 与观测体验扩展**
  - 沉淀 `skills/cross-acp-swarm/SKILL.md`（Advisor / Committee / Parallel Dev 模板）。
  - 基于实际使用反馈，按需评估是否增加实时 TUI 或只读轻量 Web 观测面板。

---

## 11. 已拍板的关键决策

1. **Codex / Claude 强依赖 ACP 适配器**：统一走纯 ACP 协议（`@agentclientprotocol/codex-acp` / `@agentclientprotocol/claude-agent-acp`），不实现原生非交互 CLI 降级；适配器缺失时在 `swarm_spawn` 与 `cross-acp doctor` 中直接报错并给出安装指引，确保所有 Provider 均具备完整的逐条权限拦截能力。
2. **`policy.json` 首期完整粒度**：Phase 1 即支持按「命令正则 + 路径前缀 + Provider 维度」配置自定义白名单/黑名单规则。
3. **人工观测体验节奏**：Phase 1~2 聚焦轻量终端 CLI（`ls / logs -f / diff / reply / stop / daemon`），Phase 3 再根据实际需要评估 TUI 或轻量 Web 观测面板。
