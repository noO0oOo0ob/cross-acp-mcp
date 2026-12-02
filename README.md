# cross-acp

Cross-host multi-CLI swarm orchestration daemon and MCP server over the **Agent Client Protocol (ACP)**.

Orchestrate `agy`, `devin`, `codex`, `claude`, and `pi` concurrently from any MCP-capable Master Agent (Antigravity IDE/App, Claude Code, Codex CLI, Pi, etc.) with **cross-harness `/fork` session branching**, **no API reverse-proxy**, **strict ACP permission interception**, **Git Worktree isolation**, and **Master-Agent-in-the-loop** approvals.

See [DESIGN.md](./DESIGN.md) for the full architecture and design rationale.

## Install as a Versioned CLI Package

### Option 1: Install Directly from GitHub

```bash
npm install -g git+https://github.com/noO0oOo0ob/cross-acp-mcp.git
```

### Option 2: Build & Pack Locally

```bash
git clone https://github.com/noO0oOo0ob/cross-acp-mcp.git
cd cross-acp-mcp
pnpm install
pnpm run pack:pkg
npm install -g ./cross-acp-0.1.0.tgz
```

Verify installation:

```bash
cross-acp --version
cross-acp doctor
```

## One-Command Environment Init & `/fork` Setup

Install or update MCP configuration, `/fork` slash command, and swarm skills idempotently across your local coding harnesses:

```bash
cross-acp init agy      # Antigravity App/IDE + agy CLI (~/.gemini/config/plugins/cross-acp/)
cross-acp init claude   # Claude Code (~/.claude.json + ~/.claude/commands/fork.md + skills)
cross-acp init codex    # Codex (~/.codex/config.toml + ~/.codex/prompts/fork.md + skills)
cross-acp init pi       # Pi (~/.pi/agent/mcp.json + ~/.pi/agent/prompts/fork.md + skills)
cross-acp init all      # Configure all supported harnesses at once (safe to re-run on updates)
```

### Using `/fork` Inside Any Session (`agy`, `claude`, `codex`, `pi`)

Open a new session in Antigravity, Claude Code, Codex, or Pi and run:

```text
/fork                                              # Browse & pick from recent local sessions
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b         # Fork after last query (-1 default)
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2      # Fork after second-to-last query (drop last turn)
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b 3       # Fork after 3rd query (exclude queries #4..#N)
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b ?       # Interactive picker showing numbered queries #1..#N
/fork 222d152f-5e32-4938-9443-5eb6b5d74b7b -2 Try approach B using in-memory cache
```

You can also inspect or fork conversations from the terminal:

```bash
cross-acp fork                                     # List recent local conversations
cross-acp fork <conversation_id> ?                 # List numbered queries (#1..#N / -N..-1)
cross-acp fork <conversation_id> -2 --print        # Export budgeted Context Handoff markdown
cross-acp fork <conversation_id> 3 --provider codex --prompt "Implement option B"
```

## Service Lifecycle Commands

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

## Connecting an MCP Host

### Option A: Streamable HTTP (Recommended)

Read your local Bearer token from `~/.cross-acp/auth.token` and configure your MCP host (`mcp_config.json`):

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

### Option B: Stdio Bridge (Auto-starts Daemon)

For MCP hosts that only support stdio transports:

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

## Swarm Inspection & Control

```bash
cross-acp ls [--all]
cross-acp logs <agent_id> [-f] [--tail 50]
cross-acp diff <agent_id> [--patch]
cross-acp reply <agent_id> --allow | --allow-always | --deny [--reason "..."] | --message "..."
cross-acp kill <agent_id...> [--cleanup] [--delete-branch]
```

## Custom Policy Rules (`~/.cross-acp/policy.json`)

Rules support `commandRegex`, `pathPrefixes`, and `providers` dimensions. Priority is always:
`Absolute Hard Redlines > policy deny > policy ask_master > policy allow > Permission Preset`.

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
