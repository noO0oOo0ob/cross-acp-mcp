# cross-acp

**English** | [简体中文](./README.zh-CN.md)

**Cross-host multi-CLI swarm orchestration daemon and MCP server over the Agent Client Protocol (ACP).**

Orchestrate `agy`, `devin`, `codex`, `claude`, `pi`, and any custom ACP-compatible CLI concurrently from any MCP-capable Master Agent (Antigravity IDE/App, Claude Code, Codex CLI, Pi, etc.) — with **cross-harness `/fork` session branching**, **zero API reverse-proxy**, **Git worktree isolation**, and **Master-Agent-in-the-loop** permission approvals.

> Looking for architecture internals and design rationale? See [DESIGN.md](./DESIGN.md).

---

## Table of Contents

- [1. What Can It Do?](#1-what-can-it-do)
  - [Core Scenarios](#core-scenarios)
  - [Why Pure ACP?](#why-pure-acp)
- [2. How to Use](#2-how-to-use)
  - [2.1 Installation](#21-installation)
  - [2.2 Supported Providers & Prerequisites](#22-supported-providers--prerequisites)
  - [2.3 Quick Setup (`cross-acp init`)](#23-quick-setup-cross-acp-init)
  - [2.4 Using `/fork` (Cross-Harness Session Branching)](#24-using-fork-cross-harness-session-branching)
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
| **Cross-Harness `/fork` & `/t3-fork`** | Imports a clean, token-budgeted context handoff from any local `agy`, `claude`, `codex`, `pi`, `t3` (T3 Code), or `cross-acp` conversation — sliced at any query boundary (`-1`, `-2`, `3`, or interactive `?`) — into your current session or a newly spawned worker (`fork_from`). | `/fork <conversation_id> -2 Try approach B` or `/t3-fork <thread_id>` |
| **Bring Your Own ACP CLI** | Registers any custom or wrapper ACP CLI in `~/.cross-acp/config.json` and exposes it automatically to `cross-acp doctor` and `swarm_spawn`. | *"Use my custom provider `my-agent` via cross-acp to inspect this module."* |
| **Safe Autonomous Execution** | Intercepts every worker tool/command permission request through a local **Policy Gate** (Hard Redlines → `policy.json` → Permission Preset). High-risk actions pause the worker and wake the Master Agent via `swarm_wait` instead of blind execution or busy polling. | Automatic — Master Agent approves/denies via `swarm_reply`, or you intervene from the terminal via `cross-acp reply`. |

### Why Pure ACP?

- **No API reverse-proxy**: Every worker reuses your official local CLI binary and existing login session.
- **Zero-polling wakeups**: `swarm_wait` blocks until a worker needs approval (`waiting_input`) or finishes (`any` / `all`).
- **Multi-host safe**: Run Antigravity IDE, `agy` CLI, Claude Code, Codex, and Pi simultaneously — all connect to the same local daemon with isolated MCP sessions.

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

### 2.3 Quick Setup (`cross-acp init`)

#### Option A: One-Command Setup (Recommended)

Idempotently installs or updates MCP configuration, swarm orchestration skills, and harness-appropriate session fork commands (automatically skipping redundant `/fork` on harnesses that already provide `/fork` natively):

```bash
cross-acp init agy      # Antigravity App/IDE + agy CLI (~/.gemini/config/plugins/cross-acp/: /fork, /t3-fork, swarm)
cross-acp init claude   # Claude Code (~/.claude.json + ~/.claude/skills/{t3-fork,cross-acp-swarm})
cross-acp init codex    # Codex (~/.codex/config.toml + ~/.codex/skills/{t3-fork,cross-acp-swarm})
cross-acp init pi       # Pi (~/.pi/agent/mcp.json + prompts/t3-fork.md + skills/{t3-fork,cross-acp-swarm})
cross-acp init all      # Configure all supported harnesses at once (also cleans up stale redundant /fork files)
```

Optional flags:
- `--transport stdio|http` — choose MCP transport (`stdio` default, auto-starts daemon; `http` connects directly to `http://127.0.0.1:4789/mcp` with Bearer token).
- `--no-start` — write config files without auto-starting the daemon.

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

### 2.4 Using `/fork` (Cross-Harness Session Branching)

#### Inside Antigravity (`/fork`)

Because Claude Code, Codex, and Pi already ship built-in `/fork` commands, `cross-acp init` only installs `/fork` for **Antigravity (`agy`)** (while installing `/t3-fork` everywhere and keeping the `session_fork` MCP tool available to all harnesses for cross-harness handoffs).

Open a new Antigravity session and run:

```text
/fork                                              # Browse & pick from recent local sessions
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b         # Fork after last query (-1 default)
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2      # Fork after second-to-last query (drop last turn)
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b 3       # Fork after 3rd query (exclude queries #4..#N)
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b ?       # Interactive picker showing numbered queries #1..#N
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2 Try approach B using in-memory cache
```

> **Cross-harness tip**: Conversation IDs are auto-detected across `agy`, `claude`, `codex`, `pi`, `t3`, and `cross-acp`. You can also disambiguate explicitly with a prefix such as `claude:<id>`, `codex:<id>`, `pi:<id>`, `agy:<id>`, `t3:<id>`, or `cross-acp:<id>`. When a handoff exceeds the inline MCP size limit, `session_fork` writes the full lossless context to `handoff_file` for the agent to read automatically.

#### Forking T3 Code Threads (`/t3-fork`)

T3 Code stores its threads in `~/.t3/userdata/statev2.sqlite` (and isolates `agy acp` sessions under `~/.t3/userdata/providers/antigravity/.../antigravity-acp/`), so they do not appear in Antigravity IDE's sidebar. Use `/t3-fork` to browse and import any T3 Code thread (AGY ACP, Codex, Claude, Devin, etc.) — including multi-run threads stitched across ACP restarts:

```text
/t3-fork                                           # Browse & pick from recent T3 Code threads only
/t3-fork 930a9623-6169-4882-9660-29c62bbf2aca      # Fork by T3 thread_id (or unambiguous prefix)
/t3-fork 672723dd-02b2-487c-9737-badac6bbf083      # Fork by underlying AGY ACP nativeId (auto-resolves full T3 thread)
/t3-fork 930a9623 ?                                # Interactive query picker (#1..#N)
/t3-fork 930a9623 -2 Continue with approach B      # Fork after second-to-last query with follow-up instructions
```

> Override the T3 Code database location with `T3_STATE_DB` or `T3_DATA_DIR` if needed.

#### From the Terminal

```bash
cross-acp fork                                     # List recent local conversations
cross-acp fork --source t3 --list                  # List recent T3 Code threads
cross-acp fork <conversation_id> ?                 # List numbered queries (#1..#N / -N..-1)
cross-acp fork <conversation_id> -2 --print        # Export budgeted Context Handoff markdown
cross-acp fork <conversation_id> 3 \
  --provider codex \
  --prompt "Implement option B"                    # Spawn an isolated worker forked from query #3
```

---

### 2.5 Orchestrating Multi-CLI Swarms

Once initialized, simply instruct your Master Agent in natural language — the installed `cross-acp-swarm` skill teaches it to orchestrate workers automatically:

1. **Spawn**: Calls `swarm_spawn` with one or more tasks (optionally setting `workspace: "worktree"`, `permission`, `model`, and `fork_from`).
2. **Wait**: Calls `swarm_wait` (`mode: "any"` or `"all"`) to sleep with zero polling until a worker needs approval or finishes.
3. **Approve / Guide**: If a worker pauses at `waiting_input`, the Master Agent inspects the request and calls `swarm_reply` (`allow_once` / `allow_always` / `deny` / `message`).
4. **Inspect & Cleanup**: Calls `swarm_inspect` (`summary` / `logs` / `diff`) to review outputs and `swarm_stop` (with optional `cleanup_worktree` / `delete_branch`) when done.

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
| **`swarm_wait`** | Block until workers need Master approval (`waiting_input`) or finish — eliminates polling. | `agent_ids[]`, `mode?` (`"any"` \| `"all"`), `timeout_sec?` (`1–300`, default `120`) |
| **`swarm_reply`** | Approve/deny a pending permission request or send an answer/follow-up prompt to a worker. | `agent_id`, `decision?` (`"allow_once"` \| `"allow_always"` \| `"deny"`), `request_id?`, `reason?`, `message?` |
| **`swarm_list`** | List active or historical workers filtered by repository, group, or status. | `repo_path?`, `group_id?`, `include_all?`, `status_filter?` |
| **`swarm_inspect`** | Read a worker's summary, paginated structured event logs, or Git worktree diff on demand. | `agent_id`, `view` (`"summary"` \| `"logs"` \| `"diff"`), `tail_lines?`, `cursor?`, `include_patch?` |
| **`swarm_stop`** | Stop one or more workers and optionally clean up worktrees and branches. | `agent_ids[]`, `cleanup_worktree?`, `delete_branch?` |
| **`session_fork`** | Fork or inspect local sessions across `agy`, `claude`, `codex`, `pi`, `t3` (T3 Code), and `cross-acp`. | `action` (`"fork"` \| `"list_queries"` \| `"list_sessions"` \| `"read_turn"`), `conversation_id?`, `source_harness?`, `query_index?`, `max_tokens?` |
| **`t3-fork` *(MCP Prompt)*** | Exposes `/t3-fork` for browsing and forking T3 Code threads (`source_harness: "t3"`). | `args?` (`"<thread_id\|native_id\|path> [query_index\|?] [instructions]"`) |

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
| `state.sqlite` | Persistent worker metadata, session records, and approval state |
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

