---
name: cross-acp-swarm
description: Orchestrate multiple local AI coding CLIs (agy, devin, codex, claude, pi) concurrently over ACP via the cross-acp MCP server (Advisor, Committee, Parallel Implementation, and Session Forking patterns).
---

# cross-acp Swarm Orchestration Guide

Use the `cross-acp` MCP tools (`swarm_spawn`, `swarm_wait`, `swarm_reply`, `swarm_list`, `swarm_inspect`, `swarm_stop`, `session_query`, and `session_fork`) to coordinate heterogeneous local coding agents and query/fork local sessions across harnesses without polluting your context or interrupting the user unnecessarily.

## Core Rules

1. **Always pass the target repository root** as `repo_path` and group related tasks under a shared `group_id`.
2. **Async-first workflow (do not block unnecessarily)**:
   - `swarm_spawn` returns immediately while workers run in the background daemon.
   - If you have independent local work to do, proceed right away instead of blocking immediately on `swarm_wait`.
   - When `cross-acp` lifecycle hooks are installed (default via `cross-acp init`), completed/failed/blocked workers are injected automatically as `<cross_acp_notification>` messages in your context.
   - To check progress without blocking, call `swarm_wait(agent_ids=[...], timeout_sec=0)` (instant batch status snapshot with summaries & pending requests) or `swarm_list(group_id=...)`.
   - Only call blocking `swarm_wait(agent_ids=[...], mode="any" | "all", timeout_sec=120)` when you have no other parallel work left and the current user deliverable depends on waiting for remaining workers.
   - **Never poll `swarm_list` or `swarm_wait(timeout_sec=0)` in a tight loop.**
3. **Master-Agent-in-the-loop**: When a `<cross_acp_notification>` or `swarm_wait` reports `waiting_input`, inspect `pending_requests` and decide yourself whenever it is safe and within scope:
   - Safe & in-scope -> `swarm_reply(agent_id, request_id, decision="allow_once")`
   - Out-of-scope or risky -> `swarm_reply(agent_id, request_id, decision="deny", reason="...")`
   - Only escalate to the human user if the decision genuinely requires human judgment (e.g., irreversible external actions or missing credentials).
4. **Keep your context clean**: Inspect worker results progressively (`swarm_inspect(view="summary")` -> `view="diff"` -> `view="logs"` only if debugging).
5. **Explicit merge & cleanup**: Review `swarm_inspect(view="diff", include_patch=true)` before merging a worker's branch, then call `swarm_stop(agent_ids, cleanup_worktree=true)` once merged.

## Collaboration Patterns

### 1. Advisor (Second Opinion)
- Spawn 1 heterogeneous provider with `permission: "read-only"` and `workspace: "inherit"`.
- Continue your own analysis while the advisor runs; handle its `<cross_acp_notification>` (or finish with `swarm_wait(mode="all")` if you need its answer before replying), synthesize its critique, then `swarm_stop`.

### 2. Committee (Multi-Model Root Cause / Design Review)
- Batch-spawn 2–3 distinct providers (e.g., `codex`, `claude`, `devin`, `pi`) in `permission: "read-only"`, `workspace: "inherit"` with the same investigation brief and a shared `group_id`.
- Do parallel investigation if helpful, then converge with `swarm_wait(group_id=..., mode="all")`, compare findings, resolve disagreements, and produce a unified conclusion.

### 3. Parallel Implementation
- Partition work into disjoint file/module boundaries so branches merge cleanly.
- Batch-spawn workers with `permission: "workspace-auto"` and `workspace: "worktree"`.
- Proceed with your own disjoint slice while workers run; react to `<cross_acp_notification>` updates (or check via `swarm_wait(timeout_sec=0)` between milestones) and handle any `waiting_input` immediately with `swarm_reply`.
- When you are ready to integrate, converge remaining workers with `swarm_wait(mode="all")`, inspect diffs (`swarm_inspect(view="diff")`), merge accepted branches, run integration checks, and clean up worktrees via `swarm_stop(..., cleanup_worktree=true)`.

### 4. Cross-Harness Session Query & Fork (`session_query` / `/xfork` / `fork_from`)
- Use `session_query` (`list`, `search`, `inspect`, `read_turns`) to look up past conclusions, modified files, or specific turns from any local `agy`, `claude`, `codex` (active & archived), `pi`, `t3`, or `cross-acp` session without forking. Note that `repo_path` is a strict filter; omit `repo_path` when searching across all workspaces.
- Use `/xfork` (powered by `session_fork`) to fork any local session from another harness into your current session.
- Pass `fork_from: { conversation_id, query_index }` on any task in `swarm_spawn` to branch an existing `agy`, `claude`, `codex`, `pi`, `t3`, or `cross-acp` conversation into isolated git worktrees (even across different CLI providers) to compare competing implementations in parallel.
