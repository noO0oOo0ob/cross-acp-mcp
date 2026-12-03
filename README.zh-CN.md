# cross-acp

[English](./README.md) | **简体中文**

**基于 Agent Client Protocol (ACP) 的跨宿主多 CLI 编排守护进程与 MCP Server。**

从任意支持 MCP 的主控 Agent（Antigravity IDE/App、Claude Code、Codex CLI、Pi 等）并发调度 `agy`、`devin`、`codex`、`claude`、`pi` 以及任意自定义 ACP CLI —— 支持**跨工具 `/fork` 会话分叉**、**零 API 反代**、**Git Worktree 隔离**以及 **Master-Agent-in-the-loop 权限审批闭环**。

> 想了解完整架构设计与技术细节？请查看 [DESIGN.md](./DESIGN.md)。

---

## 目录

- [1. 能做什么？](#1-能做什么)
  - [核心应用场景](#核心应用场景)
  - [为什么坚持纯 ACP 架构？](#为什么坚持纯-acp-架构)
- [2. 怎么用？](#2-怎么用)
  - [2.1 安装](#21-安装)
  - [2.2 支持的 Provider 与前置依赖](#22-支持的-provider-与前置依赖)
  - [2.3 快速配置（`cross-acp init`）](#23-快速配置cross-acp-init)
  - [2.4 使用 `/fork`（跨工具会话分叉）](#24-使用-fork跨工具会话分叉)
  - [2.5 多 CLI 并发编排（Swarm）](#25-多-cli-并发编排swarm)
  - [2.6 Daemon 服务与终端观测命令](#26-daemon-服务与终端观测命令)
  - [2.7 完整功能与配置参考](#27-完整功能与配置参考)
- [致谢与声明](#致谢与声明)

---

## 1. 能做什么？

`cross-acp` 作为一个轻量的本机常驻守护进程（`127.0.0.1:4789`）运行，同时提供标准 **MCP Server** 与终端 **CLI** 双入口，让一个主控 Agent 可以安全、并发地协调多个独立的编程 CLI，同时保持代码工作区、账号凭据和上下文完全隔离。

### 核心应用场景

| 场景 | 工作方式 | 直接对主控 Agent 说的话示例 |
| :--- | :--- | :--- |
| **多 CLI 并行开发** | 在各自独立的 Git Worktree（`worktree` 模式）中并发拉起多个 Worker（`codex`、`claude`、`agy`、`devin`、`pi`），同时开发不同模块，互不冲突。 | *“把 A 和 B 两个模块拆开，用 cross-acp 分别在独立 worktree 里派给 `codex` 和 `claude` 并发实现，高危审批由你把关，做完汇总 diff 给我。”* |
| **多模型会诊 / 顾问（Committee / Advisor）** | 以 `read-only` 只读权限并发拉起多个 CLI 审查同一份代码，做安全审计、架构评审或疑难排障，再由主控 Agent 汇总共识。 | *“用 cross-acp 以只读模式并发拉起 `codex` 和 `devin` 审查鉴权模块的安全风险，汇总一致结论给我。”* |
| **跨工具会话分叉（`/fork` & `/t3-fork`）** | 从本机任意 `agy`、`claude`、`codex`、`pi`、`t3`（T3 Code）或 `cross-acp` 历史会话中提取干净、带 Token 预算的上下文，支持按任意轮次截断（`-1`、`-2`、`3` 或交互式 `?`），导入当前会话或直接派生隔离 Worker（`fork_from`）。 | `/fork <conversation_id> -2 走方案 B` 或 `/t3-fork <thread_id>` |
| **接入自定义 ACP CLI** | 在 `~/.cross-acp/config.json` 中注册任意自定义或套壳 ACP CLI，自动暴露给 `cross-acp doctor` 和 `swarm_spawn`。 | *“通过 cross-acp 调用自定义 provider `my-agent` 帮我分析这个模块。”* |
| **高自主性安全执行** | 通过本机 **Policy Gate**（绝对红线 → `policy.json` → 权限预设）逐条拦截 Worker 权限请求；高危操作暂停 Worker 并通过 `swarm_wait` 唤醒主控 Agent 代审，无需轮询也无需人工死守。 | 自动触发 —— 主控 Agent 通过 `swarm_reply` 审批，也可随时在终端执行 `cross-acp reply` 人工介入。 |

### 为什么坚持纯 ACP 架构？

- **无 API 反代**：所有 Worker 直接复用你本机官方 CLI 可执行文件与现有登录态。
- **零轮询事件唤醒**：`swarm_wait` 阻塞等待直到有 Worker 需要审批（`waiting_input`）或完成（`any` / `all`）。
- **多宿主并发无冲突**：可同时在 Antigravity IDE、`agy` CLI、Claude Code、Codex、Pi 中使用，底层共享同一个本地 Daemon 与独立 MCP Session。

---

## 2. 怎么用？

### 2.1 安装

#### 方式一：直接从 GitHub 全局安装（推荐）

```bash
npm install -g git+https://github.com/noO0oOo0ob/cross-acp-mcp.git
```

#### 方式二：本地构建并安装版本包

```bash
git clone https://github.com/noO0oOo0ob/cross-acp-mcp.git
cd cross-acp-mcp
pnpm install
pnpm run pack:pkg
npm install -g ./cross-acp-0.1.0.tgz
```

验证安装并检查本机各 ACP Provider 就绪状态：

```bash
cross-acp --version
cross-acp doctor
```

---

### 2.2 支持的 Provider 与前置依赖

`cross-acp` 采用**纯 ACP 模式**（不做脆弱的原生 CLI 输出抓取）。每个 Provider 只需完成官方 CLI 登录并安装对应 ACP 适配器（如未内置）：

| Provider 标识 | 底层 ACP 命令 | 前置依赖 / 适配器安装 |
| :--- | :--- | :--- |
| **`agy`** | `agy acp --stdio` | Antigravity CLI (`agy`) 原生内置 ACP |
| **`devin`** | `devin acp` | Devin CLI (`devin`) 原生内置 ACP |
| **`codex`** | `codex-acp` | Codex CLI 已登录 + `npm i -g @agentclientprotocol/codex-acp` |
| **`claude`** | `claude-agent-acp` | Claude Code 已登录 + `npm i -g @agentclientprotocol/claude-agent-acp` |
| **`pi`** | `pi-acp` | Pi CLI 已安装 + `npm i -g pi-acp` |
| **自定义** | 在 `config.json` 中配置 | 任意兼容 ACP 的二进制或适配器（见 [自定义 Provider 配置](#daemon-与自定义-provider-配置cross-acpconfigjson)） |

---

### 2.3 快速配置（`cross-acp init`）

#### 方式 A：一键初始化（推荐）

幂等安装或更新各本机编程工具的 MCP 配置、Swarm 编排 Skill 以及按宿主能力裁剪的会话分叉命令（对已原生内置 `/fork` 的宿主自动跳过多余的 `/fork`，仅保留 `/t3-fork`）：

```bash
cross-acp init agy      # Antigravity App/IDE + agy CLI (~/.gemini/config/plugins/cross-acp/: /fork, /t3-fork, swarm)
cross-acp init claude   # Claude Code (~/.claude.json + ~/.claude/skills/{t3-fork,cross-acp-swarm})
cross-acp init codex    # Codex (~/.codex/config.toml + ~/.codex/skills/{t3-fork,cross-acp-swarm})
cross-acp init pi       # Pi (~/.pi/agent/mcp.json + prompts/t3-fork.md + skills/{t3-fork,cross-acp-swarm})
cross-acp init all      # 一次性配置全部支持的工具（升级重跑会自动清理此前写入的多余 /fork 残留）
```

可选参数：
- `--transport stdio|http` — 指定 MCP 传输方式（默认 `stdio`，会自动拉起 Daemon；`http` 直连 `http://127.0.0.1:4789/mcp` 并携带 Bearer Token）。
- `--no-start` — 仅写入配置文件，不自动启动 Daemon。

#### 方式 B：手动配置 MCP Host

<details>
<summary><strong>Streamable HTTP 直连（零桥接进程，推荐搭配 <code>cross-acp install</code> 使用）</strong></summary>

从 `~/.cross-acp/auth.token` 读取本地 Token，并添加到宿主的 `mcp_config.json`：

```json
{
  "mcpServers": {
    "cross-acp": {
      "url": "http://127.0.0.1:4789/mcp",
      "headers": {
        "Authorization": "Bearer <替换为 ~/.cross-acp/auth.token 中的内容>"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Stdio 桥接模式（免填 Token，自动拉起 Daemon）</strong></summary>

适用于仅支持 stdio 的 MCP 宿主（多个宿主同时使用时依然共用同一个 Daemon，不会端口冲突）：

```json
{
  "mcpServers": {
    "cross-acp": {
      "command": "cross-acp",
      "args": ["mcp-stdio"]
    }
  }
}
```

</details>

---

### 2.4 使用 `/fork`（跨工具会话分叉）

#### 在 Antigravity 中使用 `/fork`

由于 Claude Code、Codex 与 Pi 均已原生内置 `/fork`，`cross-acp init` 仅在 **Antigravity（`agy`）** 中安装 `/fork`（全部宿主均安装 `/t3-fork`，且 `session_fork` MCP 工具在所有宿主中保持可用以支持跨工具分叉）。

在 Antigravity 中新开一个会话并输入：

```text
/fork                                              # 浏览并选择最近的本地会话
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b         # 在最后一轮之后分叉（默认 -1）
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2      # 在倒数第 2 轮之后分叉（丢弃最后一轮）
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b 3       # 在第 3 轮之后分叉（排除第 4..N 轮）
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b ?       # 交互式列出 #1..#N 轮次供选择
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2 改用内存缓存实现方案 B
```

> **跨工具提示**：会话 ID 会自动在 `agy`、`claude`、`codex`、`pi`、`t3` 和 `cross-acp` 中检索；也支持用前缀显式指定来源，例如 `claude:<id>`、`codex:<id>`、`pi:<id>`、`agy:<id>`、`t3:<id>` 或 `cross-acp:<id>`。当上下文超出 MCP 内联返回大小时，`session_fork` 会写入完整无损的 `handoff_file` 由 Agent 自动读取。

#### 同步 T3 Code 会话（`/t3-fork`）

T3 Code 将完整线程存在 `~/.t3/userdata/statev2.sqlite` 中（且会把 `agy acp` 隔离在 `~/.t3/userdata/providers/antigravity/.../antigravity-acp/` 下），因此在 Antigravity IDE 侧边栏中看不到。使用 `/t3-fork` 可单独浏览并导入任意 T3 Code 会话（兼容 AGY ACP、Codex、Claude、Devin 等，且自动拼接跨 ACP 重启的完整多轮对话）：

```text
/t3-fork                                           # 仅浏览并选择最近的 T3 Code 会话
/t3-fork 930a9623-6169-4882-9660-29c62bbf2aca      # 按 T3 thread_id（或唯一前缀）分叉
/t3-fork 672723dd-02b2-487c-9737-badac6bbf083      # 按底层 AGY ACP nativeId 自动反查完整 T3 会话
/t3-fork 930a9623 ?                                # 交互式列出 #1..#N 轮次供选择
/t3-fork 930a9623 -2 继续按方案 B 实现              # 在倒数第 2 轮后分叉并直接执行后续指令
```

> 如需自定义 T3 Code 数据目录，可通过环境变量 `T3_STATE_DB` 或 `T3_DATA_DIR` 指定。

#### 在终端中使用

```bash
cross-acp fork                                     # 列出最近的本地会话
cross-acp fork --source t3 --list                  # 仅列出最近的 T3 Code 会话
cross-acp fork <conversation_id> ?                 # 查看会话中的轮次编号（#1..#N / -N..-1）
cross-acp fork <conversation_id> -2 --print        # 导出带预算的 Context Handoff Markdown
cross-acp fork <conversation_id> 3 \
  --provider codex \
  --prompt "实现方案 B"                             # 从第 3 轮分叉并直接拉起隔离 Worker
```

---

### 2.5 多 CLI 并发编排（Swarm）

初始化完成后，直接用自然语言向主控 Agent 下达指令即可，内置的 `cross-acp-swarm` Skill 会自动引导它完成完整闭环：

1. **派发（Spawn）**：调用 `swarm_spawn` 并发启动一个或多个 Worker（支持设置 `workspace: "worktree"`、`permission`、`model`、`fork_from`）。
2. **等待（Wait）**：调用 `swarm_wait`（`mode: "any"` 或 `"all"`）零轮询挂起，直到有 Worker 触发权限审批或执行完成。
3. **审批与续聊（Reply）**：当 Worker 进入 `waiting_input` 时，主控 Agent 审核上下文并调用 `swarm_reply`（`allow_once` / `allow_always` / `deny` / `message`）。
4. **验收与清理（Inspect & Stop）**：调用 `swarm_inspect`（`summary` / `logs` / `diff`）验收结果，并在完成后通过 `swarm_stop` 清理进程、Worktree 和分支。

---

### 2.6 Daemon 服务与终端观测命令

#### 服务生命周期管理

```bash
cross-acp start       # 后台启动常驻 Daemon
cross-acp status      # 查看版本、PID、运行时长、MCP 地址与 launchd 状态
cross-acp restart     # 平滑重启 Daemon
cross-acp stop        # 停止运行中的 Daemon
cross-acp logs [-f]   # 查看或实时跟踪 Daemon 日志

# macOS launchd 开机自启 + 崩溃自动拉起
cross-acp install
cross-acp uninstall
```

#### Swarm 实时观测与人工介入

```bash
cross-acp doctor                                   # 检查 Daemon 及所有内置/自定义 ACP Provider
cross-acp ls [--all] [--repo <dir>] [--group <id>] # 查看活跃或历史 Worker 列表
cross-acp logs <agent_id> [-f] [--tail 50]         # 查看或实时跟踪指定 Worker 的结构化事件流
cross-acp diff <agent_id> [--patch]                # 查看 Worker 的 git status、diff stat 与补丁
cross-acp reply <agent_id> --allow | --allow-always | --deny [--reason "..."] [--request <id>] | --message "..."
cross-acp kill <agent_id...> [--cleanup] [--delete-branch]
```

---

### 2.7 完整功能与配置参考

#### MCP 工具与 Prompt 列表

| 工具 / Prompt | 用途 | 核心参数 |
| :--- | :--- | :--- |
| **`swarm_spawn`** | 并发启动 1 个或多个 ACP Worker，支持 Worktree 隔离、权限预设及会话分叉。 | `repo_path`, `group_id?`, `tasks[]`（`provider`, `role`, `prompt`, `model?`, `workspace?`, `base_ref?`, `permission?`, `fork_from?`） |
| **`swarm_wait`** | 阻塞等待 Worker 触发审批（`waiting_input`）或完成，彻底消除轮询。 | `agent_ids[]`, `mode?`（`"any"` \| `"all"`）, `timeout_sec?`（`1–300`，默认 `120`） |
| **`swarm_reply`** | 批准/拒绝待处理权限请求，或向暂停/空闲的 Worker 发送补充指令。 | `agent_id`, `decision?`（`"allow_once"` \| `"allow_always"` \| `"deny"`）, `request_id?`, `reason?`, `message?` |
| **`swarm_list`** | 按仓库、任务组或状态列出活跃或历史 Worker。 | `repo_path?`, `group_id?`, `include_all?`, `status_filter?` |
| **`swarm_inspect`** | 按需查看 Worker 的摘要、分页结构化事件日志或 Git Worktree Diff。 | `agent_id`, `view`（`"summary"` \| `"logs"` \| `"diff"`）, `tail_lines?`, `cursor?`, `include_patch?` |
| **`swarm_stop`** | 停止指定 Worker，并可选清理其隔离 Worktree 和 Git 分支。 | `agent_ids[]`, `cleanup_worktree?`, `delete_branch?` |
| **`session_fork`** | 在 `agy`、`claude`、`codex`、`pi`、`t3`（T3 Code）、`cross-acp` 之间检索、查看轮次并分叉会话。 | `action`（`"fork"` \| `"list_queries"` \| `"list_sessions"` \| `"read_turn"`）, `conversation_id?`, `source_harness?`, `query_index?`, `max_tokens?` |
| **`t3-fork` *(MCP Prompt)*** | 在支持 MCP Prompt 的宿主中直接作为 `/t3-fork` 暴露，专门浏览并分叉 T3 Code 会话（`source_harness: "t3"`）。 | `args?`（`"<thread_id\|native_id\|path> [query_index\|?] [后续指令]"`） |

---

#### 安全模型与权限预设

每条 ACP 权限请求都会经过 Daemon 内置的 **Policy Gate** 按严格优先级裁决：

```text
绝对红线 (Hard Redlines)  >  policy.json deny  >  policy.json ask_master  >  policy.json allow  >  权限预设 (Permission Preset)
```

- **绝对红线** *（不可被任何配置或 `full-auto` 覆盖）*：拦截针对 `/` 或 `$HOME` 的破坏性 `rm -rf`、磁盘格式化（`mkfs` / `dd of=/dev/...`）、向 `main`/`master` 的 `git push --force`、Fork 炸弹以及对根目录或用户主目录的直接写操作。
- **三档权限预设**：
  - `read-only` — 仅放行只读工具与严格只读命令（`ls`、`rg`、`git status/diff/log` 等），拒绝所有写操作。默认 `workspace: "inherit"`。
  - `workspace-auto` *（默认）* — 自动放行隔离工作区内的常规读写和构建命令；遇到高危命令（`git push`、`git reset --hard`、`rm -rf`、`sudo`、`curl | sh` 等）、敏感路径（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`/etc`、`auth.token`）或越界写操作时上报主控 Agent 审批（`ask_master`）。默认 `workspace: "worktree"`。
  - `full-auto` — 放行所有通过绝对红线与 `policy.json` 校验的操作。

##### 自定义权限规则（`~/.cross-acp/policy.json`，热加载免重启）

支持按 `providers`、`commandRegex`、`pathPrefixes` 三个维度精细配置：

```json
{
  "rules": [
    {
      "id": "allow-project-build",
      "action": "allow",
      "providers": ["agy", "codex"],
      "commandRegex": "^pnpm\\s+(build|test|lint)\\b"
    },
    {
      "id": "ask-prod-deploy",
      "action": "ask_master",
      "commandRegex": "\\bdeploy\\b.*prod"
    },
    {
      "id": "deny-secrets",
      "action": "deny",
      "pathPrefixes": ["./secrets"]
    }
  ]
}
```

---

#### Daemon 与自定义 Provider 配置（`~/.cross-acp/config.json`）

可配置监听端口、审批超时时间、内置 Provider 参数覆盖，或注册**任意自定义 ACP Provider**（修改后执行 `cross-acp restart` 生效）：

```json
{
  "host": "127.0.0.1",
  "port": 4789,
  "permissionTimeoutSec": 300,
  "providers": {
    "devin": {
      "args": ["acp", "--cloud"]
    },
    "my-custom-acp": {
      "command": "claude-agent-acp",
      "args": [],
      "env": {
        "CLAUDE_CODE_EXECUTABLE": "/path/to/my-wrapper-cli"
      },
      "description": "自定义 Claude 兼容 ACP 封装 CLI"
    }
  }
}
```

> **说明**：出于安全考虑，Daemon 强制仅绑定本机回环地址 `127.0.0.1`。如需自定义数据目录，可设置环境变量 `CROSS_ACP_HOME=/custom/dir`。

---

#### 本地数据目录结构（`~/.cross-acp/`）

| 路径 | 说明 |
| :--- | :--- |
| `config.json` | Daemon 配置以及内置/自定义 ACP Provider 定义 |
| `policy.json` | 可选的热加载自定义权限规则 |
| `auth.token` | 自动生成的本地 Bearer 鉴权 Token（权限 `0600`） |
| `state.sqlite` | Worker 元数据、会话与审批状态持久化数据库 |
| `logs/daemon.log` | Daemon 运行日志 |
| `logs/agents/<id>.jsonl` | 单个 Worker 的结构化 ACP 事件流日志 |
| `worktrees/` | 由 Daemon 托管的隔离 Git Worktree 目录 |

---

## 致谢与声明

`cross-acp` 中的诸多核心设计与实现逻辑参考并借鉴了开源项目 [**T3 Code**](https://github.com/pingdotgg/t3code)（`pingdotgg/t3code`），特此明确声明并致谢，主要包括：

- **跨工具本地会话记录读取**（例如 Antigravity / Claude / Codex / Pi 本地会话文件的只读解析）；
- **带 Token 预算的上下文交接（Context Handoff）与历史轮次筛选策略**（优先保留首尾关键轮次、压缩中间省略轮次摘要，以及适配 MCP 内联返回大小限制的无损 Handoff 文件机制）；
- **本地常驻 Daemon 编排与权限拦截体系设计**。

诚挚感谢 T3 Code 的作者与贡献者，以及 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 与 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) 开源社区。

