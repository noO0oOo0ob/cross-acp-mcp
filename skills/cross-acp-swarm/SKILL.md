---
name: cross-acp-swarm
description: Orchestrate multiple local AI coding CLIs (agy, devin, codex, claude, pi) concurrently over ACP via the cross-acp MCP server (Advisor, Committee, Parallel Implementation, and Session Forking patterns).
---

# cross-acp Swarm Orchestration Guide

Use the `cross-acp` MCP tools (`swarm_spawn`, `swarm_wait`, `swarm_reply`, `swarm_list`, `swarm_inspect`, `swarm_stop`, and `session_fork`) to coordinate heterogeneous local coding agents cleanly without polluting your context or interrupting the user unnecessarily.

## Core Rules

1. **Always pass the target repository root** as `repo_path` and group related tasks under a shared `group_id`.
2. **Never poll `swarm_list` in a loop.** Use `swarm_wait(agent_ids, mode="any" | "all")` — it wakes up immediately when any worker needs approval/input or finishes.
3. **Master-Agent-in-the-loop**: When `swarm_wait` returns `reason: "waiting_input"`, inspect `pending_requests` and decide yourself whenever it is safe and within scope:
   - Safe & in-scope -> `swarm_reply(agent_id, request_id, decision="allow_once")`
   - Out-of-scope or risky -> `swarm_reply(agent_id, request_id, decision="deny", reason="...")`
   - Only escalate to the human user if the decision genuinely requires human judgment (e.g., irreversible external actions or missing credentials).
4. **Keep your context clean**: Inspect worker results progressively (`swarm_inspect(view="summary")` -> `view="diff"` -> `view="logs"` only if debugging).
5. **Explicit merge & cleanup**: Review `swarm_inspect(view="diff", include_patch=true)` before merging a worker's branch, then call `swarm_stop(agent_ids, cleanup_worktree=true)` once merged.

## Collaboration Patterns

### 1. Advisor (Second Opinion)
- Spawn 1 heterogeneous provider with `permission: "read-only"` and `workspace: "inherit"`.
- Wait with `swarm_wait(mode="all")`, synthesize its critique, then `swarm_stop`.

### 2. Committee (Multi-Model Root Cause / Design Review)
- Batch-spawn 2–3 distinct providers (e.g., `codex`, `claude`, `devin`, `pi`) in `permission: "read-only"`, `workspace: "inherit"` with the same investigation brief.
- Call `swarm_wait(mode="all")`, compare findings, resolve disagreements, and produce a unified conclusion.

### 3. Parallel Implementation
- Partition work into disjoint file/module boundaries so branches merge cleanly.
- Batch-spawn workers with `permission: "workspace-auto"` and `workspace: "worktree"`.
- Loop on `swarm_wait(mode="any")`:
  - Handle any `waiting_input` immediately with `swarm_reply`.
  - Follow up on `idle` workers with `swarm_reply(message=...)` if tests/fixes are needed.
- Once all workers finish, inspect diffs (`swarm_inspect(view="diff")`), merge accepted branches, run integration checks, and clean up worktrees via `swarm_stop(..., cleanup_worktree=true)`.

### 4. Branching / Multi-Provider Fork (`fork_from`)
- Pass `fork_from: { conversation_id, query_index }` on any task in `swarm_spawn` to branch an existing `agy`, `claude`, `codex`, `pi`, or `cross-acp` conversation into isolated git worktrees (even across different CLI providers) to compare competing implementations in parallel.
