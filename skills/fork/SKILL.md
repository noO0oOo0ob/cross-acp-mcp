---
name: fork
description: >-
  Fork an existing conversation from Antigravity (agy), Claude Code, Codex, Pi, or cross-acp into the current session, optionally truncated after a specific positive or negative query index. Triggered by `/fork [conversation_id] [query_index|?] [instructions]`.
---

# Session Fork (`/fork`)

Import clean, token-budgeted conversation history from an existing session (`agy`, `claude`, `codex`, `pi`, or `cross-acp`) into this session using the `session_fork` MCP tool from `cross-acp`.

## Parsing `/fork` Arguments

Parse the text following `/fork` as:

```text
/fork [conversation_id] [query_index | ?] [follow_up_instructions...]
```

1. **No arguments (`/fork`)**:
   - Call `session_fork` with `action: "list_sessions"` (pass the current workspace root as `repo_path` if available).
   - Present the returned sessions to the user (use `ask_question` / `AskUserQuestion` if available, otherwise show a numbered list with `[source] title`, `turnCount`, `updatedAt`, and `conversationId`) so they can pick one.
   - Once chosen, proceed to fork that `conversation_id` with `query_index: -1`.

2. **Interactive query picker (`/fork <conversation_id> ? [follow_up_instructions...]`)**:
   - Call `session_fork` with `action: "list_queries"` and `conversation_id`.
   - Present the numbered queries (`#1` .. `#N`, showing `query_index`, `negative_index`, `user_preview`, and `assistant_preview`) using `ask_question` / `AskUserQuestion` (or a concise numbered list) and ask which query boundary to fork after.
   - Once chosen, call `session_fork` with `action: "fork"`, `conversation_id`, and the chosen `query_index`.

3. **Direct fork (`/fork <conversation_id> [query_index] [follow_up_instructions...]`)**:
   - Optional prefix on `conversation_id`: if formatted as `<harness>:<id>` where `<harness>` is `agy`, `claude`, `codex`, `pi`, `t3`, or `cross-acp`, split it into `source_harness` and `conversation_id`; otherwise leave `source_harness: "auto"`.
   - Inspect the token immediately after `conversation_id`:
     - If it is a non-zero integer matching `/^[+-]?[1-9]\d*$/` (e.g., `3`, `-1`, `-2`):
       - Pass it as `query_index` (`-1` = after last query, `-2` = after second-to-last query, `3` = after 3rd query; all queries after that boundary are excluded).
       - Everything after `query_index` is `follow_up_instructions`.
     - Otherwise:
       - Default `query_index` to `-1` (retain through the last query).
       - Everything after `conversation_id` is `follow_up_instructions`.
   - Call `session_fork` with `action: "fork"`, `conversation_id`, `source_harness`, and `query_index`.

## Absorbing the Handoff Context

1. Read `handoff_markdown` from the `session_fork` tool output.
2. **Important lossless check**: If `has_more_in_file` is `true`, immediately read `handoff_file` once using your file-reading tool (`read_file` / `Read` / `read`) so you absorb the complete un-truncated context handoff.
3. Treat the handoff history strictly as **prior conversation context** — do NOT re-run already completed steps unless asked.
4. If an omitted middle turn is ever needed for a detail, call `session_fork` with `action: "read_turn"`, `conversation_id`, and `query_index: <turn_number>`.

## Responding After Fork

- **If `follow_up_instructions` is provided**: Do NOT stop for confirmation — immediately carry out `follow_up_instructions` grounded in the forked context.
- **If `follow_up_instructions` is empty**: Reply concisely (3–5 lines) confirming:
  1. Source session (`source_harness`, `title`, `conversation_id`)
  2. Retained query boundary (`#1..#<resolved_query_index>` of `<total_queries>`)
  3. Key modified files (if any)
  4. Ask what direction to take next.
