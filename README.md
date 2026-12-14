# cross-acp

**English** | [简体中文](./README.zh-CN.md)

**Cross-host multi-CLI swarm orchestration daemon and MCP server over the Agent Client Protocol (ACP).**

Orchestrate `agy`, `devin`, `codex`, `claude`, `pi`, and any custom ACP-compatible CLI concurrently from any MCP-capable Master Agent (Antigravity IDE/App, Claude Code, Codex CLI, Pi, etc.) — with **async-first Fail-Open hook notifications**, **cross-harness `session_query` & `/xfork` session hub**, **zero API reverse-proxy**, **Git worktree isolation**, and **Master-Agent-in-the-loop** permission approvals.

> Looking for architecture internals and design rationale? See [DESIGN.md](./DESIGN.md).

---

## Table of Contents

- [1. What Can It Do?](#1-what-can-it-do)
  - [Core Scenarios](#core-scenarios)
  - [Why Pure ACP?](#why-pure-acp)
- [2. How to Use](#2-how-to-use)
  - [2.1 Installation](#21-installation)
  - [2.2 Supported Providers & Prerequisites](#22-supported-providers--prerequisites)
  - [2.3 Quick Setup (`cross-acp init` & `uninit`)](#23-quick-setup-cross-acp-init--uninit)
  - [2.4 Cross-Harness Session Query & `/xfork`](#24-cross-harness-session-query--xfork)
  - [2.5 Orchestrating Multi-CLI Swarms](#25-orchestrating-multi-cli-swarms)
  - [2.6 Daemon & Swarm CLI Commands](#26-daemon--swarm-cli-commands)
  - [2.7 Complete Feature Reference](#27-complete-feature-reference)
- [Acknowledgments](#acknowledgments)

---

## 1. What Can It Do?

`cross-acp` runs as a lightweight local daemon (`127.0.0.1:4789`) exposing a standard **MCP Server** and a **CLI**. It lets one Master Agent coordinate multiple independent coding CLIs in parallel while keeping your repository, credentials, and conversation context cleanly isolated.

### Core Scenarios

| Scenario | What happens | Example prompt to your Master Agent |
| :--- | :--- | :--- |
| **Parallel Implementation** | Spawns multiple workers (`codex`, `claude`, `agy`, `devin`, `pi`) in isolated Git worktrees (`worktree` mode) to implement independent modules concurrently without file conflicts. | *"Split modules A and B, spawn `codex` and `claude` in separate worktrees via cross-acp, handle routine approvals, and summarize their diffs."* |
| **Multi-Model Committee / Advisor** | Runs multiple CLIs in `read-only` mode on the same workspace to perform security audits, architecture reviews, or second-opinion debugging, then synthesizes consensus. | *"Run `codex` and `devin` in read-only mode via cross-acp to audit auth security and report consensus findings."* |
| **Cross-Harness Session Query & `/xfork`** | Search, inspect, and read turns across any local `agy`, `claude`, `codex` (active & archived), `pi`, `t3` (T3 Code), or `cross-acp` session via `session_query`, or fork any session into your current harness via `/xfork` — sliced at any query boundary (`-1`, `-2`, `3`, or interactive `?`) — or spawn a branched worker (`fork_from`). | `/xfork <session_id> -2 Try approach B` or *"Search my past codex and claude sessions for auth cache"* |
| **Bring Your Own ACP CLI** | Registers any custom or wrapper ACP CLI in `~/.cross-acp/config.json` and exposes it automatically to `cross-acp doctor` and `swarm_spawn`. | *"Use my custom provider `my-agent` via cross-acp to inspect this module."* |
| **Safe Autonomous Execution** | Intercepts every worker tool/command permission request through a local **Policy Gate** (Hard Redlines → `policy.json` → Permission Preset). High-risk actions pause the worker and wake the Master Agent via `swarm_wait` instead of blind execution or busy polling. | Automatic — Master Agent approves/denies via `swarm_reply`, or you intervene from the terminal via `cross-acp reply`. |

### Why Pure ACP?

- **No API reverse-proxy**: Every worker reuses your official local CLI binary and existing login session.
- **Async-first with zero busy polling**: `swarm_spawn` returns immediately so the Master Agent can continue independent work; Fail-Open lifecycle hooks automatically inject `<cross_acp_notification>` updates as workers finish or pause for approval, `swarm_wait(timeout_sec=0)` gives instant non-blocking batch snapshots, and blocking `swarm_wait` supports MCP Tasks (SEP-1686).
- **Multi-host safe**: Run Antigravity IDE, `agy` CLI, Claude Code, Codex, and Pi simultaneously — all connect to the same local daemon with isolated MCP sessions and per-session notification bindings.

---

## 2. How to Use

### 2.1 Installation

#### Option 1: Install Directly from GitHub (Recommended)

```bash
npm install -g git+https://github.com/noO0oOo0ob/cross-acp-mcp.git
```

#### Option 2: Build & Pack Locally

```bash
git clone https://github.com/noO0oOo0ob/cross-acp-mcp.git
cd cross-acp-mcp
pnpm install
pnpm run pack:pkg
npm install -g ./cross-acp-0.1.0.tgz
```

Verify installation and check which local ACP providers are ready:

```bash
cross-acp --version
cross-acp doctor
```

---

### 2.2 Supported Providers & Prerequisites

`cross-acp` operates in **strict ACP mode** (no fragile native CLI stdout scraping). Each provider requires its CLI authenticated locally plus its ACP adapter (if not built in):

| Provider | ACP Command | Prerequisites / Adapter Install |
| :--- | :--- | :--- |
| **`agy`** | `agy acp --stdio` | Built-in ACP support in Antigravity CLI (`agy`) |
| **`devin`** | `devin acp` | Built-in ACP support in Devin CLI (`devin`) |
| **`codex`** | `codex-acp` | Codex CLI authenticated + `npm i -g @agentclientprotocol/codex-acp` |
| **`claude`** | `claude-agent-acp` | Claude Code authenticated + `npm i -g @agentclientprotocol/claude-agent-acp` |
| **`pi`** | `pi-acp` | Pi CLI installed + `npm i -g pi-acp` |
| **Custom** | Configured in `config.json` | Any ACP-compatible binary or adapter (see [Custom Providers](#daemon--custom-provider-configuration-cross-acpconfigjson)) |

---

### 2.3 Quick Setup (`cross-acp init` & `uninit`)

#### Option A: One-Command Setup (Recommended)

Idempotently installs or updates MCP configuration, unified `/xfork` + swarm orchestration skills, auto-approve rules, and **Fail-Open async notification hooks** (enabled by default) across all harnesses, while automatically cleaning up any retired legacy `/fork` or `/t3-fork` artifacts previously written by `cross-acp`:

```bash
cross-acp init agy      # Antigravity App/IDE + agy CLI (~/.gemini/config/plugins/cross-acp/: MCP, hooks.json, /xfork, swarm)
cross-acp init claude   # Claude Code (~/.claude.json + ~/.claude/settings.json hooks/allow + skills/{xfork,cross-acp-swarm})
cross-acp init codex    # Codex (~/.codex/config.toml + ~/.codex/hooks.json + skills/{xfork,cross-acp-swarm})
cross-acp init pi       # Pi (~/.pi/agent/mcp.json + prompts/xfork.md + skills/{xfork,cross-acp-swarm})
cross-acp init all      # Configure all supported harnesses at once (also cleans retired /fork & /t3-fork files)
```

Optional flags for `init`:
- `--transport stdio|http` — choose MCP transport (`stdio` default, auto-starts daemon with concurrent requests + SSE stream; `http` connects directly to `http://127.0.0.1:4789/mcp` with Bearer token).
- `--no-hooks` — skip installing host lifecycle hooks (or remove previously installed cross-acp hooks).
- `--no-auto-approve` — skip adding `cross-acp` MCP tools to host auto-approve allowlists.
- `--no-start` — write config files without auto-starting the daemon.

Clean surgical removal (`uninit` preserves all your own hooks, MCP servers, and settings):

```bash
cross-acp uninit all --hooks-only  # Remove only cross-acp lifecycle hooks; keep MCP & skills
cross-acp uninit all               # Remove all cross-acp hooks, MCP configs, skills, and allowlists
cross-acp uninit codex             # Clean a single harness
```

> **Fail-Open safety guarantee**: Every installed hook command checks that the `cross-acp` binary exists before running, uses a 300ms timeout without auto-starting the daemon, and always exits `0` with a silent no-op payload (`{}` for AGY, empty stdout for Codex/Claude) if `cross-acp` is stopped or uninstalled. Leftover hook entries will never block or break any host CLI.

#### Option B: Manual MCP Host Configuration

<details>
<summary><strong>Streamable HTTP (Zero Bridge Process — Recommended with <code>cross-acp install</code>)</strong></summary>

Read your local token from `~/.cross-acp/auth.token` and add to your host's `mcp_config.json`:

```json
{
  "mcpServers": {
    "cross-acp": {
      "url": "http://127.0.0.1:4789/mcp",
      "headers": {
        "Authorization": "Bearer <paste-token-from-~/.cross-acp/auth.token>"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Stdio Bridge (No Token Needed, Auto-Starts Daemon)</strong></summary>

For MCP hosts that only support stdio transports (multiple hosts still share the same single daemon without port conflicts):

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

### 2.4 Cross-Harness Session Query & `/xfork`

Because Antigravity, Claude Code, Codex, and Pi all ship their own built-in same-harness `/fork`, `cross-acp` provides a single conflict-free **`/xfork`** command plus the read-only **`session_query`** MCP tool to unify local sessions across **all 6 sources**: `agy`, `claude`, `codex` (including `archived_sessions/`), `pi`, `t3` (T3 Code `statev2.sqlite`), and `cross-acp` workers.

#### Inside Any Harness (`/xfork`)

Run `/xfork` inside Antigravity, Claude Code, Codex, or Pi to continue a session started in any other harness:

```text
/xfork                                              # Browse & pick from recent sessions across all 6 harnesses
/xfork search auth cache                            # Full-text search across all harnesses with visible-text snippets
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b         # Fork after last query (-1 default)
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2      # Fork after second-to-last query (drop last turn)
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b 3       # Fork after 3rd query (exclude queries #4..#N)
/xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b ?       # Inspect numbered turns (#1..#N / -N..-1) before forking
/xfork codex:019dd6ba -2 Try approach B with cache  # Explicit source prefix + follow-up instructions
```

> **Cross-harness resolution & tips**:
> - Bare IDs, unambiguous prefixes, T3 `nativeId`, direct `.jsonl` paths, and explicit `<harness>:<id>` prefixes (`agy:`, `claude:`, `codex:`, `pi:`, `t3:`, `cross-acp:`) are all supported.
> - When `session_query` receives `repo_path`, it applies a **strict workspace filter**; omit `repo_path` to list or search across all workspaces.
> - When a handoff exceeds the inline MCP size limit (`7.5 KB`), `session_fork` writes the full lossless context to `handoff_file` for the agent to read automatically.
> - Override the T3 Code database location with `T3_STATE_DB` or `T3_DATA_DIR` if needed.

#### Querying Without Forking (`session_query`)

Ask your agent directly in natural language (e.g., *"Search my previous Codex and Claude sessions for the rate-limiter decision"* or *"Read turn #3 of session `222d152f`"*). `session_query` uses a Codex-inspired 4-level progressive funnel:
1. `list` — lightweight metadata + cursor pagination across all 6 harnesses
2. `search` — fast two-stage full-text search (`rg` + streaming fallback for JSONL, native SQLite for T3) returning verified visible-text snippets, or intra-session occurrence search when `conversation_id` is passed
3. `inspect` — session metadata, modified files, and numbered turn index (`#1..#N` / `-N..-1`)
4. `read_turns` — budgeted full turn content with lossless `overflow_file` spill when large

#### Practical Scenarios (Cross-Harness Sessions)

- **Case 1 — Look up past conclusions without forking (`session_query`)**
  - *When*: You are coding in Codex and want to recall a design decision or modified file from a previous Antigravity or Claude Code session without importing the whole history.
  - *Prompt*:
    ```text
    Search my past agy and claude sessions for "rate limiter", and summarize the final design and files modified.
    ```
  - *What happens*: The agent runs `session_query(action="search")` across all local sources, inspects the matching session, reads only the relevant turns via `read_turns`, and reports the conclusions while keeping your current context clean.

- **Case 2 — Hand off a conversation from one harness to another (`/xfork`)**
  - *When*: You finished architecture planning in Antigravity (or debugging in T3 Code / Claude Code) and want to continue implementation in Codex.
  - *Run in the new Codex session*:
    ```text
    /xfork                                                                # Pick from recent sessions across all 6 harnesses
    /xfork search auth cache                                              # Or locate the session by keyword first
    /xfork 222d152f-5e32-4938-9443-5eb6b5d74b7b Implement option B and add unit tests
    ```
  - *What happens*: `cross-acp` auto-detects the source harness, builds a token-budgeted Context Handoff (writing a lossless `handoff_file` if it exceeds inline MCP limits), and Codex immediately picks up the follow-up task without redoing completed work.

- **Case 3 — Rewind to an earlier turn and try another model (`/xfork <id> <query_index>`)**
  - *When*: A session went off track in the last 2 turns and you want to branch from an earlier turn in Claude Code.
  - *Run in a new Claude Code session*:
    ```text
    /xfork 019dd6ba ?                                                     # View numbered turns (#1..#N and -N..-1)
    /xfork 019dd6ba -3 Discard the last 2 turns and switch to an event-queue design
    ```
  - *What happens*: Turns after `-3` are completely excluded. If the new agent needs details from a condensed earlier turn, it fetches that turn on demand via `session_query(action="read_turns")`.

#### From the Terminal (`cross-acp session`)

```bash
cross-acp session list [--harness <src>] [--repo <dir>] [--archived]
cross-acp session search "<keyword>" [--id <session_id>] [--harness <src>] [--repo <dir>]
cross-acp session inspect <session_id> [--start <n>] [--limit <n>]
cross-acp session read <session_id> [turn|start..end] [--max-bytes <n>]
cross-acp session handoff <session_id> [-2] [--print]
```

---

### 2.5 Orchestrating Multi-CLI Swarms

Once initialized, simply instruct your Master Agent in natural language — the installed `cross-acp-swarm` skill and Fail-Open lifecycle hooks coordinate an async-first workflow automatically:

1. **Async Spawn**: Calls `swarm_spawn` with one or more tasks (optionally setting `workspace: "worktree"`, `permission`, `model`, and `fork_from`) and returns immediately while workers run in the background daemon.
2. **Work in Parallel + Auto Notifications**: The Master Agent can immediately continue independent work. When a worker finishes or enters `waiting_input`, the daemon's **Notification Mailbox** delivers a concise `<cross_acp_notification>` block automatically via host hooks:
   - **Antigravity (`agy`)**: `PreInvocation` injects unread updates before the next model step; `Stop` catches unread completions before turn end (never blocking on still-running workers).
   - **Codex & Claude Code**: `PostToolUse` (`async: true`) binds `session_id -> agent_ids` and waits in the background without blocking, injecting unread completions automatically (deduplicated against manual `swarm_wait`), backed by `Stop` and `UserPromptSubmit`.
3. **Instant Check or Converge**: Call `swarm_wait(agent_ids=[...], timeout_sec=0)` (or `swarm_list(group_id=...)`) for an instant non-blocking batch snapshot, or call blocking `swarm_wait(mode="any" | "all")` when the current deliverable requires waiting for remaining workers.
4. **Approve / Inspect / Cleanup**: Reply to `waiting_input` via `swarm_reply`, inspect results progressively with `swarm_inspect` (`summary` / `logs` / `diff`), and clean up with `swarm_stop` (`cleanup_worktree` / `delete_branch`).

> **Protocol-level async (Layer 3)**: `swarm_wait` also supports **MCP Tasks (SEP-1686)** (`taskSupport: "optional"`) for compatible clients, and `cross-acp mcp-stdio` maintains a concurrent request pipeline + background `GET /mcp` SSE stream. Set `CROSS_ACP_CLAUDE_CHANNEL=1` on the daemon if you want opt-in `notifications/claude/channel` push events for Claude Code Channels.

#### Practical Scenarios (Async Subagents)

- **Case 4 — Background code review / second opinion (Advisor pattern)**
  - *When*: You just finished an implementation in Antigravity and want Codex to audit it in the background while you keep working on docs or tests.
  - *Prompt*:
    ```text
    Spawn a read-only codex worker via cross-acp to review my auth changes for concurrency bugs and edge cases. Let it run in the background while we update the README.
    ```
  - *What happens*: `swarm_spawn(permission="read-only", workspace="inherit")` returns immediately; you keep working; once Codex finishes, the Fail-Open hook injects `<cross_acp_notification>` so your Master Agent synthesizes the review and stops the worker.

- **Case 5 — Parallel module implementation in isolated Git worktrees**
  - *When*: A feature splits cleanly into independent modules and you want multiple CLIs coding concurrently without file conflicts.
  - *Prompt*:
    ```text
    Split this refactor into two disjoint modules: assign the storage layer to codex and the UI layer to claude via cross-acp in separate git worktrees, run their unit tests, handle routine workspace approvals automatically, and summarize both diffs for review.
    ```
  - *What happens*: Each worker runs in its own Git worktree and branch; routine workspace commands pass the Policy Gate automatically while high-risk requests escalate to the Master Agent via `swarm_reply`; after review, accepted branches are merged and cleaned up via `swarm_stop(cleanup_worktree=true)`.

- **Case 6 — Fork one conversation into competing implementations (`fork_from`)**
  - *When*: You have already aligned on requirements by Turn #4 and want two models to implement competing designs in parallel from that exact point.
  - *Prompt*:
    ```text
    Using cross-acp fork_from on session 222d152f at query_index 4, spawn codex and claude in separate worktrees to implement their own optimization approaches, run benchmarks, and compare their diffs and results.
    ```
  - *What happens*: Both workers inherit the exact budgeted context through Turn #4 without re-explaining background, execute independently in isolated branches, and report back for side-by-side comparison.

---

### 2.6 Daemon & Swarm CLI Commands

#### Service Lifecycle

```bash
cross-acp start       # Start the background daemon
cross-acp status      # Check version, PID, uptime, MCP URL, launchd status
cross-acp restart     # Restart the daemon cleanly
cross-acp stop        # Stop the running daemon
cross-acp logs [-f]   # View or tail daemon logs

# macOS launchd auto-start on login + crash auto-restart
cross-acp install
cross-acp uninstall
```

#### Swarm Inspection & Manual Intervention

```bash
cross-acp doctor                                   # Verify daemon and all built-in/custom ACP providers
cross-acp ls [--all] [--repo <dir>] [--group <id>] # List active or historical workers
cross-acp wait [agent_id...] [--group <id>] [--repo <dir>] [--mode any|all] [--timeout <0..300>]
                                                   # Wait for workers or pass --timeout 0 for instant JSON check
cross-acp logs <agent_id> [-f] [--tail 50]         # Stream structured ACP event logs for a worker
cross-acp diff <agent_id> [--patch]                # Inspect git status, diff stat, and optional patch
cross-acp reply <agent_id> --allow | --allow-always | --deny [--reason "..."] [--request <id>] | --message "..."
cross-acp kill <agent_id...> [--cleanup] [--delete-branch]
```

---

### 2.7 Complete Feature Reference

#### MCP Tools & Prompts

| Tool / Prompt | Purpose | Key Parameters |
| :--- | :--- | :--- |
| **`swarm_spawn`** | Spawn 1+ ACP workers concurrently with worktree isolation, permission presets, and optional session forking. | `repo_path`, `group_id?`, `tasks[]` (`provider`, `role`, `prompt`, `model?`, `workspace?`, `base_ref?`, `permission?`, `fork_from?`) |
| **`swarm_wait`** | Wait for workers to enter `waiting_input` or settle (`any` \| `all`), pass `timeout_sec=0` for an instant non-blocking batch snapshot, or invoke as an MCP Task (SEP-1686). | `agent_ids[]?`, `group_id?`, `repo_path?`, `mode?` (`"any"` \| `"all"`), `timeout_sec?` (`0–300`, default `120`) |
| **`swarm_reply`** | Approve/deny a pending permission request or send an answer/follow-up prompt to a worker. | `agent_id`, `decision?` (`"allow_once"` \| `"allow_always"` \| `"deny"`), `request_id?`, `reason?`, `message?` |
| **`swarm_list`** | List active or historical workers filtered by repository, group, or status (passing `group_id` preserves `completed`/`failed` workers). | `repo_path?`, `group_id?`, `include_all?`, `status_filter?` |
| **`swarm_inspect`** | Read a worker's summary, paginated structured event logs, or Git worktree diff on demand. | `agent_id`, `view` (`"summary"` \| `"logs"` \| `"diff"`), `tail_lines?`, `cursor?`, `include_patch?` |
| **`swarm_stop`** | Stop one or more workers and optionally clean up worktrees and branches. | `agent_ids[]`, `cleanup_worktree?`, `delete_branch?` |
| **`session_query`** | Read-only cross-harness session hub (`list`, `search`, `inspect`, `read_turns`) across `agy`, `claude`, `codex` (active & archived), `pi`, `t3`, and `cross-acp`. | `action?`, `conversation_id?`, `source_harness?`, `query?`, `repo_path?`, `include_archived?`, `query_index?`, `start_turn?`, `end_turn?`, `limit?`, `cursor?`, `max_bytes?` |
| **`session_fork`** | Build a budgeted cross-harness Context Handoff from any local session sliced at positive or negative `query_index`. | `conversation_id`, `source_harness?`, `query_index?`, `max_tokens?` |
| **`xfork` *(MCP Prompt)*** | Exposes unified `/xfork` for searching, inspecting, and forking sessions from any local harness into the current session. | `args?` (`"[<id\|harness:id\|path> [query_index\|?] [instructions]] \| search <keyword>"`) |

---

#### Security Model & Permission Presets

Every ACP permission request is evaluated by the daemon's **Policy Gate** in strict priority order:

```text
Absolute Hard Redlines  >  policy.json deny  >  policy.json ask_master  >  policy.json allow  >  Permission Preset
```

- **Absolute Hard Redlines** *(never overridable, even in `full-auto`)*: blocks destructive `rm -rf /` / `$HOME`, raw disk formatting (`mkfs`, `dd of=/dev/...`), `git push --force` to `main`/`master`, fork bombs, and direct writes to `/` or `$HOME`.
- **Three Permission Presets**:
  - `read-only` — Allows read/search tools and strictly read-only shell commands (`ls`, `rg`, `git status/diff/log`, etc.); denies all mutating actions. Defaults to `workspace: "inherit"`.
  - `workspace-auto` *(default)* — Auto-allows edits and commands inside the worker's isolated workspace; escalates high-risk commands (`git push`, `git reset --hard`, `rm -rf`, `sudo`, `curl | sh`, etc.), sensitive paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `/etc`, `auth.token`), and writes outside the workspace to the Master Agent (`ask_master`). Defaults to `workspace: "worktree"`.
  - `full-auto` — Auto-allows all actions that pass Absolute Hard Redlines and `policy.json`.

##### Custom Policy Rules (`~/.cross-acp/policy.json`, Hot-Reloaded)

Supports `providers`, `commandRegex`, and `pathPrefixes` dimensions without restarting the daemon:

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

#### Daemon & Custom Provider Configuration (`~/.cross-acp/config.json`)

Configure daemon port, approval timeout, built-in provider overrides, or **arbitrary custom ACP providers** (restart with `cross-acp restart` after editing):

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
      "description": "Custom Claude-compatible ACP wrapper"
    }
  }
}
```

> **Note**: The daemon always binds strictly to loopback (`127.0.0.1`). You can relocate all runtime state by setting `CROSS_ACP_HOME=/custom/dir`.

---

#### Local Data Directory (`~/.cross-acp/`)

| Path | Description |
| :--- | :--- |
| `config.json` | Daemon settings and built-in/custom ACP provider definitions |
| `policy.json` | Optional hot-reloaded custom permission rules |
| `auth.token` | Auto-generated Bearer token (`0600`) for HTTP MCP & REST API auth |
| `state.sqlite` | Persistent worker metadata, session records, approval state, notification mailbox, and session bindings |
| `logs/daemon.log` | Daemon stdout/stderr log |
| `logs/agents/<id>.jsonl` | Per-worker normalized ACP event stream |
| `worktrees/` | Managed isolated Git worktrees for parallel workers |

---

## Acknowledgments

Many core ideas and implementation details in `cross-acp` were directly inspired by and reference [**T3 Code**](https://github.com/pingdotgg/t3code) (`pingdotgg/t3code`), including:

- **Cross-harness session transcript reading** (such as read-only decoding of local Antigravity / Claude / Codex / Pi session files);
- **Token-budgeted Context Handoff & history selection** (prioritizing recent turns, condensing omitted middle turns, and handling inline MCP payload limits with lossless handoff files);
- **Local daemon orchestration & permission interception architecture**.

Special thanks to the T3 Code authors and contributors, as well as the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) and [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) communities.

