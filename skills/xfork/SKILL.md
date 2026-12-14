---
name: xfork
description: Cross-harness session fork & lookup across Antigravity (agy), Claude Code, Codex (active & archived), Pi, T3 Code (t3), and cross-acp workers. Triggered by `/xfork [id|harness:id|path] [query_index|?] [instructions]` or `/xfork search <keyword>`.
---

# Cross-Harness Session Fork (`/xfork`)

Use the `cross-acp` MCP tools (`session_query` and `session_fork`) to search, inspect, and fork any local conversation from **Antigravity (`agy`), Claude Code (`claude`), Codex (`codex`, including archived sessions), Pi (`pi`), T3 Code (`t3`), or `cross-acp` workers** directly into your current session.

## Supported Invocation Forms

1. **`/xfork`** *(no arguments — interactive cross-harness picker)*
   - Call `session_query` with `action: "list"` and `repo_path` set to the current workspace directory.
   - **Important (`repo_path` is a strict filter)**: if that call returns 0 sessions—or the user wants sessions from another workspace—immediately retry `session_query(action="list")` **without** `repo_path` so sessions across all workspaces are listed.
   - Display a concise numbered table (`#`, `source_harness`, `conversation_id`, `turn_count`, `updated_at`, `title`) and ask the user which session to fork (and optional `query_index`).
   - Once chosen, run Step 4 (`session_fork`).

2. **`/xfork search <keyword>`** or **`/xfork ? <keyword>`** *(find by keyword across all harnesses)*
   - Call `session_query` with `action: "search"` and `query: "<keyword>"`.
   - **Omit `repo_path` by default** so keyword search covers all workspaces unless the user explicitly asks to restrict to the current repo (remember: passing `repo_path` applies strict workspace filtering).
   - Show the matching sessions with their `source_harness`, `conversation_id`, `matched_turn_index`, and `snippet`, let the user choose one, and then run Step 4 (`session_fork`).

3. **`/xfork <id_or_path> ?`** *(inspect turns before choosing a fork boundary)*
   - Call `session_query` with `action: "inspect"` and `conversation_id: "<id_or_path>"` (pass `source_harness: "auto"` unless an explicit `<harness>:<id>` prefix was provided).
   - Present the numbered turns (`#1..#N` alongside `-N..-1`, user preview, assistant preview, modified files count) and ask which `query_index` to fork after.
   - If the session is long (`has_earlier_turns: true`) and the user wants earlier turns, call `session_query(action="inspect", conversation_id=..., start_turn=1)`.
   - Once chosen, run Step 4 (`session_fork`).

4. **`/xfork <id_or_path> [query_index] [follow-up instructions...]`** *(direct cross-harness fork)*
   - Parse arguments carefully:
     - Token 1 (`<id_or_path>`): accepts a full session/thread ID, unambiguous prefix, `<harness>:<id>` (`agy:`, `claude:`, `codex:`, `pi:`, `t3:`, `cross-acp:`), T3 `nativeId`, or a direct `.jsonl` file path.
       - If an explicit `<harness>:` prefix is present, pass that harness as `source_harness` and strip the prefix from `conversation_id` (or pass it verbatim; both are supported). Otherwise keep `source_harness: "auto"`.
     - Token 2:
       - If it is a **non-zero integer** (`3`, `-1`, `-2`, etc.), pass it as `query_index` (`-1` = after last query, `-2` = after second-to-last query, `3` = after 3rd query; later turns are excluded) and treat all remaining tokens as `follow_up_instructions`.
       - Otherwise default `query_index` to `-1` and treat everything after Token 1 as `follow_up_instructions`.
   - Call `session_fork` with `conversation_id`, `source_harness`, and `query_index`.

## Handling the Context Handoff

1. **Lossless file fallback**: If `session_fork` returns `has_more_in_file: true`, **immediately read `handoff_file` once** with your file-reading tool before proceeding so you absorb the complete un-truncated context.
2. **On-demand turn recovery**: If middle turns were condensed into the Omitted Middle Turns Summary and you need exact details from a specific turn `#k`, call `session_query` with `action: "read_turns"`, `conversation_id`, and `query_index: k` (or `action: "search"` with `conversation_id` + `query` to pinpoint exact occurrences inside that session).
3. **Treat handoff as inherited context, NOT work to redo**:
   - Do **not** re-execute steps already completed in the parent session.
   - Completely ignore any turns after `resolved_query_index` (the user intentionally branched before them).
   - If `follow_up_instructions` is non-empty, execute that task immediately using the forked context.
   - If `follow_up_instructions` is empty, briefly confirm in 3–5 concise lines:
     - Source harness & session title
     - Retained query boundary (`#1..#<resolved_query_index>` of `<total_queries>`)
     - Key modified files / current state
     Then ask how the user would like to proceed.
