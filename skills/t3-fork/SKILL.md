---
name: t3-fork
description: >-
  Fork an existing T3 Code thread (AGY ACP, Codex, Claude, Devin, etc.) into the current session via cross-acp `session_fork`, optionally truncated after a specific positive or negative query index. Triggered by `/t3-fork [thread_id|native_id|transcript_path] [query_index|?] [instructions]`.
---

# T3 Code Session Fork (`/t3-fork`)

Import clean, token-budgeted conversation history from an existing **T3 Code** thread (`~/.t3/userdata/statev2.sqlite` or a direct `antigravity-acp/.../transcript.jsonl` path) into this session using the `session_fork` MCP tool from `cross-acp` with `source_harness: "t3"`.

Supports:
- **T3 Code `thread_id`** (exact UUID or unambiguous prefix)
- **Underlying provider `nativeId`** (e.g. an Antigravity ACP session UUID — automatically resolved back to its full multi-turn T3 thread)
- **Direct file path** to a T3 `antigravity-acp/brain/<nativeId>/.system_generated/logs/transcript.jsonl` file

## Parsing `/t3-fork` Arguments

Parse the text following `/t3-fork` as:

```text
/t3-fork [thread_id | native_id | transcript_path] [query_index | ?] [follow_up_instructions...]
```

1. **No arguments (`/t3-fork`)**:
   - Call `session_fork` with `action: "list_sessions"` and `source_harness: "t3"` (pass the current workspace root as `repo_path` if available).
   - Present the returned T3 Code threads to the user (use `ask_question` / `AskUserQuestion` if available, otherwise show a numbered list with `[t3] title`, `turnCount`, `updatedAt`, and `conversationId`) so they can pick one.
   - Once chosen, proceed to fork that `conversation_id` with `source_harness: "t3"` and `query_index: -1`.

2. **Interactive query picker (`/t3-fork <id> ? [follow_up_instructions...]`)**:
   - Call `session_fork` with `action: "list_queries"`, `conversation_id`, and `source_harness: "t3"`.
   - Present the numbered queries (`#1` .. `#N`, showing `query_index`, `negative_index`, `user_preview`, and `assistant_preview`) using `ask_question` / `AskUserQuestion` (or a concise numbered list) and ask which query boundary to fork after.
   - Once chosen, call `session_fork` with `action: "fork"`, `conversation_id`, `source_harness: "t3"`, and the chosen `query_index`.

3. **Direct fork (`/t3-fork <id> [query_index] [follow_up_instructions...]`)**:
   - Strip an optional `t3:` prefix from `<id>` if present.
   - Inspect the token immediately after `<id>`:
     - If it is a non-zero integer matching `/^[+-]?[1-9]\d*$/` (e.g., `3`, `-1`, `-2`):
       - Pass it as `query_index` (`-1` = after last query, `-2` = after second-to-last query, `3` = after 3rd query; all queries after that boundary are excluded).
       - Everything after `query_index` is `follow_up_instructions`.
     - Otherwise:
       - Default `query_index` to `-1` (retain through the last query).
       - Everything after `<id>` is `follow_up_instructions`.
   - Call `session_fork` with `action: "fork"`, `conversation_id`, `source_harness: "t3"`, and `query_index`.

## Absorbing the Handoff Context

1. Read `handoff_markdown` from the `session_fork` tool output.
2. **Important lossless check**: If `has_more_in_file` is `true`, immediately read `handoff_file` once using your file-reading tool (`read_file` / `Read` / `read`) so you absorb the complete un-truncated context handoff.
3. Treat the handoff history strictly as **prior conversation context** — do NOT re-run already completed steps unless asked.
4. If an omitted middle turn is ever needed for a detail, call `session_fork` with `action: "read_turn"`, `conversation_id`, `source_harness: "t3"`, and `query_index: <turn_number>`.

## Responding After Fork

- **If `follow_up_instructions` is provided**: Do NOT stop for confirmation — immediately carry out `follow_up_instructions` grounded in the forked context.
- **If `follow_up_instructions` is empty**: Reply concisely (3–5 lines) confirming:
  1. Source T3 Code thread (`title`, `conversation_id`)
  2. Retained query boundary (`#1..#<resolved_query_index>` of `<total_queries>`)
  3. Key modified files (if any)
  4. Ask what direction to take next.
