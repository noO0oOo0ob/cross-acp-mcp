# cross-acp

[English](./README.md) | **简体中文**

**基于 Agent Client Protocol (ACP) 的跨宿主多 CLI 编排守护进程与 MCP Server。**

从任意支持 MCP 的主控 Agent（Antigravity IDE/App、Claude Code、Codex CLI、Pi 等）并发调度 `agy`、`devin`、`codex`、`claude`、`pi` 以及任意自定义 ACP CLI —— 支持**异步优先与 Fail-Open 生命周期 Hook 自动通知**、**跨工具 `session_query` 检索与 `/xfork` 会话分叉**、**零 API 反代**、**Git Worktree 隔离**以及 **Master-Agent-in-the-loop 权限审批闭环**。

> 想了解完整架构设计与技术细节？请查看 [DESIGN.md](./DESIGN.md)。

---

## 目录

- [1. 能做什么？](#1-能做什么)
  - [核心应用场景](#核心应用场景)
  - [为什么坚持纯 ACP 架构？](#为什么坚持纯-acp-架构)
- [2. 怎么用？](#2-怎么用)
  - [2.1 安装](#21-安装)
  - [2.2 支持的 Provider 与前置依赖](#22-支持的-provider-与前置依赖)
  - [2.3 快速配置（`cross-acp init` & `uninit`）](#23-快速配置cross-acp-init--uninit)
  - [2.4 跨工具会话检索与 `/xfork` 分叉](#24-跨工具会话检索与-xfork-分叉)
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
| **跨工具会话检索与 `/xfork` 分叉** | 通过只读 `session_query` 在本机 `agy`、`claude`、`codex`（含归档）、`pi`、`t3`（T3 Code）、`cross-acp` 会话中统一列表、全文搜索、轮次检查和按需读取；并通过 `/xfork` 按任意轮次边界（`-1`、`-2`、`3` 或交互式 `?`）无缝导入当前宿主或派生隔离 Worker（`fork_from`）。 | `/xfork <session_id> -2 走方案 B` 或 *“查一下我之前在 Codex 和 Claude 里关于鉴权缓存的结论”* |
| **接入自定义 ACP CLI** | 在 `~/.cross-acp/config.json` 中注册任意自定义或套壳 ACP CLI，自动暴露给 `cross-acp doctor` 和 `swarm_spawn`。 | *“通过 cross-acp 调用自定义 provider `my-agent` 帮我分析这个模块。”* |
| **高自主性安全执行** | 通过本机 **Policy Gate**（绝对红线 → `policy.json` → 权限预设）逐条拦截 Worker 权限请求；高危操作暂停 Worker 并通过 `swarm_wait` 唤醒主控 Agent 代审，无需轮询也无需人工死守。 | 自动触发 —— 主控 Agent 通过 `swarm_reply` 审批，也可随时在终端执行 `cross-acp reply` 人工介入。 |

### 为什么坚持纯 ACP 架构？

- **无 API 反代**：所有 Worker 直接复用你本机官方 CLI 可执行文件与现有登录态。
- **异步优先与零轮询通知**：`swarm_spawn` 立即返回让主控 Agent 并行推进其他任务；Fail-Open 生命周期 Hook 自动将完成与待审批通知以 `<cross_acp_notification>` 注入上下文，`swarm_wait(timeout_sec=0)` 支持 0ms 非阻塞批量检查，阻塞等待亦原生支持 MCP Tasks（SEP-1686）。
- **多宿主并发无冲突**：可同时在 Antigravity IDE、`agy` CLI、Claude Code、Codex、Pi 中使用，底层共享同一个本地 Daemon、独立 MCP Session 及按会话隔离的通知绑定。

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

### 2.3 快速配置（`cross-acp init` & `uninit`）

#### 方式 A：一键初始化（推荐）

幂等安装或更新各本机编程工具的 MCP 配置、统一 `/xfork` 与 Swarm 编排 Skill、自动审批白名单及**默认开启的 Fail-Open 异步通知 Hook**，同时自动清理此前由 `cross-acp` 写入的旧 `/fork` 与 `/t3-fork` 残留：

```bash
cross-acp init agy      # Antigravity App/IDE + agy CLI (~/.gemini/config/plugins/cross-acp/: MCP、hooks.json、/xfork、swarm)
cross-acp init claude   # Claude Code (~/.claude.json + ~/.claude/settings.json hooks/白名单 + skills/{xfork,cross-acp-swarm})
cross-acp init codex    # Codex (~/.codex/config.toml + ~/.codex/hooks.json + skills/{xfork,cross-acp-swarm})
cross-acp init pi       # Pi (~/.pi/agent/mcp.json + prompts/xfork.md + skills/{xfork,cross-acp-swarm})
cross-acp init all      # 一次性配置全部支持的工具（自动清理已下线的 /fork 与 /t3-fork 残留）
```

`init` 可选参数：
- `--transport stdio|http` — 指定 MCP 传输方式（默认 `stdio`，自动拉起 Daemon 并支持并发请求与 SSE 通知流；`http` 直连 `http://127.0.0.1:4789/mcp` 并携带 Bearer Token）。
- `--no-hooks` — 跳过安装宿主生命周期 Hook（或清理此前安装的 cross-acp Hook）。
- `--no-auto-approve` — 跳过写入 `cross-acp` MCP 工具自动审批白名单。
- `--no-start` — 仅写入配置文件，不自动启动 Daemon。

精确清理与卸载（`uninit` 仅摘除 `cross-acp` 托管条目，完整保留你自有的 Hook、MCP Server 与设置）：

```bash
cross-acp uninit all --hooks-only  # 仅卸载 cross-acp 生命周期 Hook，保留 MCP 与 Skills
cross-acp uninit all               # 全量清理本机各宿主中的 cross-acp Hook、MCP、Skills 与白名单
cross-acp uninit codex             # 仅清理单个宿主
```

> **三层 Fail-Open 安全兜底**：每条写入宿主的 Hook 命令均自带二进制存在性外壳、300ms 短超时（且绝不自动拉起 Daemon）及异常静默退出保护（AGY 返回 `{}`，Codex/Claude 输出空串并 `exit 0`）。即便直接卸载了 `cross-acp` CLI 而遗留 Hook 配置，也绝不会报错、卡顿或阻断任何宿主工具。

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

### 2.4 跨工具会话检索与 `/xfork` 分叉

由于 Antigravity、Claude Code、Codex 与 Pi 均已内置同端 `/fork`，`cross-acp` 提供统一无冲突的 **`/xfork`** 命令与只读 **`session_query`** MCP 工具，直接打通本机 **6 大数据源**：`agy`、`claude`、`codex`（含 `archived_sessions/`）、`pi`、`t3`（T3 Code `statev2.sqlite`）以及 `cross-acp` Worker。

#### 在任意宿主中使用 `/xfork`

无论你当前在 Antigravity、Claude Code、Codex 还是 Pi 中，都可以直接通过 `/xfork` 接续其他工具里的历史对话：

```text
/xfork                                              # 浏览并选择全部 6 大工具中的近期本地会话
/xfork search 鉴权缓存                               # 跨全部工具全文搜索关键词并返回可见文本片段
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b         # 在最后一轮之后分叉（默认 -1）
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2      # 在倒数第 2 轮之后分叉（丢弃最后一轮）
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b 3       # 在第 3 轮之后分叉（排除第 4..N 轮）
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b ?       # 查看轮次索引（#1..#N / -N..-1）后选择分叉点
/xfork codex:019dd6ba -2 改用内存缓存实现方案 B       # 显式指定来源前缀并直接执行后续指令
```

> **跨工具解析与使用提示**：
> - 支持裸 ID、无歧义前缀、T3 `nativeId`、直接 `.jsonl` 路径，以及显式 `<harness>:<id>` 前缀（`agy:`、`claude:`、`codex:`、`pi:`、`t3:`、`cross-acp:`）。
> - `session_query` 传入 `repo_path` 时为**严格仓库过滤**；省略 `repo_path` 即可跨所有工作区查询或搜索。
> - 当上下文超出 MCP 内联返回上限（`7.5 KB`）时，`session_fork` 会将完整无损内容写入 `handoff_file` 由 Agent 自动读取。
> - 如需自定义 T3 Code 数据库路径，可通过环境变量 `T3_STATE_DB` 或 `T3_DATA_DIR` 指定。

#### 只查不分叉（`session_query`）

可直接用自然语言让当前 Agent 查询任意历史会话（如 *“查一下我之前在 Codex 和 Claude 里关于限流器的讨论结论”* 或 *“看看会话 `222d152f` 的第 3 轮改了哪些文件”*）。`session_query` 借鉴 Codex 跨会话查询设计，提供 4 级渐进式漏斗：
1. `list` — 跨 6 大数据源列出轻量元数据并支持游标翻页
2. `search` — 两阶段全文检索（JSONL 走 `rg` 并自动降级流式扫描，T3 走 SQLite 原生检索），校验可见对话文本并返回紧凑片段；传入 `conversation_id` 时自动切换为**单会话内命中定位**
3. `inspect` — 查看会话元数据、汇总修改文件及编号轮次索引（`#1..#N` / `-N..-1`）
4. `read_turns` — 按需读取指定单轮或区间完整内容，带字节预算保护并在超限时溢写无损 `overflow_file`

#### 典型使用场景（跨工具会话）

- **Case 1：只查不分叉 —— 跨工具查历史结论（`session_query`）**
  - *适用*：正在 Codex 写代码，想确认之前在 Antigravity 或 Claude Code 里定好的设计方案或改过的文件，但不想把整个旧对话导入当前上下文。
  - *直接对当前 Agent 说*：
    ```text
    帮我搜一下我之前在 agy 和 claude 里关于「限流器」的会话，把最终确定的方案和改过的文件总结给我。
    ```
  - *实际流程*：Agent 自动调用 `session_query(action="search")` 跨源搜索并提取可见对话片段，按需用 `inspect` / `read_turns` 读取关键轮次，汇总结论同时保持当前上下文干净。

- **Case 2：跨工具接续对话 —— AGY / T3 / Claude 无缝切到 Codex（`/xfork`）**
  - *适用*：在 Antigravity 聊透了架构方案（或在 T3 Code / Claude Code 查完问题），想换 Codex 接着写代码。
  - *在 Codex 新会话中输入*：
    ```text
    /xfork                                                                # 浏览并选择全部 6 大工具中的近期会话
    /xfork search 鉴权缓存                                                 # 或先按关键词定位目标会话
    /xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b 按方案 B 实现核心代码并补单测
    ```
  - *实际流程*：自动识别源工具并生成带 Token 预算的 Context Handoff（超大时自动写入无损 `handoff_file` 由新宿主读取），Codex 不重做已完成步骤，直接承接后续任务。

- **Case 3：回滚到中间轮次并换模型走另一条路（`/xfork <id> <query_index>`）**
  - *适用*：会话做到最后 2 轮方向走偏，想回到更早的轮次并在 Claude Code 中尝试新方案。
  - *在 Claude Code 新会话中输入*：
    ```text
    /xfork 019dd6ba ?                                                     # 查看轮次编号（正序 #1..#N 与倒序 -N..-1）
    /xfork 019dd6ba -3 放弃最后 2 轮改动，改为基于事件队列的异步设计
    ```
  - *实际流程*：`-3` 之后的轮次被彻底排除；若需要回看被压缩的早期中间轮次细节，新模型可按需调用 `session_query(action="read_turns")` 精准补读。

#### 在终端中使用（`cross-acp session`）

```bash
cross-acp session list [--harness <src>] [--repo <dir>] [--archived]
cross-acp session search "<关键词>" [--id <session_id>] [--harness <src>] [--repo <dir>]
cross-acp session inspect <session_id> [--start <n>] [--limit <n>]
cross-acp session read <session_id> [turn|start..end] [--max-bytes <n>]
cross-acp session handoff <session_id> [-2] [--print]
```

---

### 2.5 多 CLI 并发编排（Swarm）

初始化完成后，直接用自然语言向主控 Agent 下达指令即可，内置的 `cross-acp-swarm` Skill 与 Fail-Open 生命周期 Hook 会自动协同完成异步优先闭环：

1. **异步派发（Spawn）**：调用 `swarm_spawn` 并发启动一个或多个 Worker（支持设置 `workspace: "worktree"`、`permission`、`model`、`fork_from`），派发后立即返回，Worker 在后台 Daemon 并行运行。
2. **并行干活 + 自动通知（Mailbox & Hooks）**：主控 Agent 可立即继续推进自己的独立工作。一旦 Worker 完成或触发 `waiting_input` 审批，Daemon 通知收件箱会自动通过宿主 Hook 注入精简的 `<cross_acp_notification>`：
   - **Antigravity（`agy`）**：`PreInvocation` 在每次模型推理前毫秒级注入未读通知；`Stop` 在回合收尾前防漏（仅对未读完成/审批事件续跑，不会因仍有运行中 Worker 而强行卡住）。
   - **Codex 与 Claude Code**：`PostToolUse`（`async: true`）绑定 `session_id -> agent_ids` 并在后台静默等待，完成后自动追加上下文（与手动 `swarm_wait` 原子去重），配合 `Stop` 与 `UserPromptSubmit` 收口。
3. **非阻塞快查或按需收口（Check / Wait）**：可随时调用 `swarm_wait(agent_ids=[...], timeout_sec=0)`（或 `swarm_list(group_id=...)`）0ms 非阻塞查看整批状态与摘要；当当前交付依赖剩余 Worker 时再调用阻塞 `swarm_wait(mode="any" | "all")` 收口。
4. **审批、验收与清理（Reply / Inspect / Stop）**：遇到 `waiting_input` 时调用 `swarm_reply` 审批/追问，通过 `swarm_inspect`（`summary` / `logs` / `diff`）渐进验收，最后用 `swarm_stop` 清理进程、Worktree 与分支。

> **协议级异步增强（第 3 层）**：`swarm_wait` 已原生支持 **MCP Tasks（SEP-1686）**（`taskSupport: "optional"`），`cross-acp mcp-stdio` 已支持并发请求调度与后台 `GET /mcp` SSE 通知流。如需配合 Claude Code Channels 实时推送，可在 Daemon 环境启用 `CROSS_ACP_CLAUDE_CHANNEL=1`（默认关闭）。

#### 典型使用场景（异步 Subagent 编排）

- **Case 4：后台异构代码审查 / 第二意见（Advisor 模式）**
  - *适用*：在 Antigravity 刚改完核心代码，想让 Codex 在后台只读帮审一遍，同时你继续在当前会话补文档或写测试。
  - *直接对主控 Agent 说*：
    ```text
    用 cross-acp 拉一个只读的 codex worker，基于当前仓库审查刚改的鉴权逻辑有没有并发或边界漏洞；先在后台跑着，我们现在顺便把 README 补一下。
    ```
  - *实际流程*：`swarm_spawn(permission="read-only", workspace="inherit")` 立即返回不阻塞；Codex 审完后，Fail-Open Hook 自动将 `<cross_acp_notification>` 注入上下文，主控 Agent 汇总问题并清理 Worker。

- **Case 5：多模块并发开发（Parallel Implementation + Git Worktree 隔离）**
  - *适用*：任务可拆为互不冲突的模块，让多个 CLI 在独立分支并行实现、互不污染工作区。
  - *直接对主控 Agent 说*：
    ```text
    把这次重构拆成两个互不冲突的模块：存储层派给 codex，交互层派给 claude，通过 cross-acp 分别在独立 git worktree 里并行实现并跑各自单测；常规读写权限你代审放行，高危操作再问我。全部完成后把两个分支的 diff 总结给我验收。
    ```
  - *实际流程*：Daemon 自动为每个 Worker 建独立 Worktree 与分支；工作区内常规操作由 Policy Gate 自动放行，高危操作暂停并上报主控 Agent 通过 `swarm_reply` 审批；验收后合并分支并通过 `swarm_stop(cleanup_worktree=true)` 清理。

- **Case 6：基于同一会话派生双模型对比实现（`fork_from`）**
  - *适用*：已在前 4 轮对齐了复杂方案背景，想让两个模型基于同一上下文各自实现并横向对比效果。
  - *直接对主控 Agent 说*：
    ```text
    把会话 222d152f 的第 4 轮上下文通过 cross-acp 的 fork_from 同时分叉给 codex 和 claude，各自在独立 worktree 里实现优化方案并跑 benchmark，完成后把两边的 diff 和结果对比给我看。
    ```
  - *实际流程*：两个异构 Worker 无需重新复述背景，直接继承截断到第 4 轮的干净上下文在独立分支并行交付，便于你对比 Diff 择优合并。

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
cross-acp wait [agent_id...] [--group <id>] [--repo <dir>] [--mode any|all] [--timeout <0..300>]
                                                   # 等待 Worker 跃迁，传 --timeout 0 可瞬间非阻塞查看 JSON 快照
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
| **`swarm_wait`** | 等待 Worker 进入 `waiting_input` 或终态（`any` \| `all`），传 `timeout_sec=0` 可 0ms 非阻塞批量检查；同时支持 MCP Tasks（SEP-1686）。 | `agent_ids[]?`, `group_id?`, `repo_path?`, `mode?`（`"any"` \| `"all"`）, `timeout_sec?`（`0–300`，默认 `120`） |
| **`swarm_reply`** | 批准/拒绝待处理权限请求，或向暂停/空闲的 Worker 发送补充指令。 | `agent_id`, `decision?`（`"allow_once"` \| `"allow_always"` \| `"deny"`）, `request_id?`, `reason?`, `message?` |
| **`swarm_list`** | 按仓库、任务组或状态列出活跃或历史 Worker（传入 `group_id` 时保留 `completed`/`failed` 状态）。 | `repo_path?`, `group_id?`, `include_all?`, `status_filter?` |
| **`swarm_inspect`** | 按需查看 Worker 的摘要、分页结构化事件日志或 Git Worktree Diff。 | `agent_id`, `view`（`"summary"` \| `"logs"` \| `"diff"`）, `tail_lines?`, `cursor?`, `include_patch?` |
| **`swarm_stop`** | 停止指定 Worker，并可选清理其隔离 Worktree 和 Git 分支。 | `agent_ids[]`, `cleanup_worktree?`, `delete_branch?` |
| **`session_query`** | 只读跨工具会话中枢（`list` / `search` / `inspect` / `read_turns`），统一打通 `agy`、`claude`、`codex`（含归档）、`pi`、`t3` 与 `cross-acp`。 | `action?`, `conversation_id?`, `source_harness?`, `query?`, `repo_path?`, `include_archived?`, `query_index?`, `start_turn?`, `end_turn?`, `limit?`, `cursor?`, `max_bytes?` |
| **`session_fork`** | 从任意本地会话按正/负 `query_index` 生成带 Token 预算的跨工具 Context Handoff。 | `conversation_id`, `source_harness?`, `query_index?`, `max_tokens?` |
| **`xfork` *(MCP Prompt)*** | 统一暴露 `/xfork`，用于在当前宿主中检索、查看并分叉任意本地工具的历史会话。 | `args?`（`"[<id\|harness:id\|path> [query_index\|?] [后续指令]] \| search <关键词>"`） |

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
| `state.sqlite` | Worker 元数据、会话与审批状态、通知收件箱及会话绑定持久化数据库 |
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

