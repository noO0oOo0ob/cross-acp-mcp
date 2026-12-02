import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Orchestrator } from "../core/orchestrator.js";
import {
  BUILT_IN_PROVIDERS,
  getCustomProviderNames,
} from "../drivers/index.js";
import { getPackageVersion } from "../version.js";

export const CROSS_ACP_MCP_TOOLS = [
  "swarm_spawn",
  "swarm_wait",
  "swarm_reply",
  "swarm_list",
  "swarm_inspect",
  "swarm_stop",
  "session_fork",
] as const;

const ProviderSchema = z.string().min(1);
const SourceHarnessSchema = z.enum([
  "auto",
  "agy",
  "claude",
  "codex",
  "pi",
  "t3",
  "cross-acp",
]);
const PermissionSchema = z.enum(["read-only", "workspace-auto", "full-auto"]);
const WorkspaceSchema = z.enum(["inherit", "worktree"]);
const StatusSchema = z.enum([
  "starting",
  "running",
  "waiting_input",
  "paused",
  "idle",
  "completed",
  "failed",
  "stopped",
]);

function jsonToolResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

export function createCrossAcpMcpServer(orchestrator: Orchestrator): McpServer {
  const server = new McpServer({
    name: "cross-acp",
    version: getPackageVersion(),
  });

  const customProviders = getCustomProviderNames(orchestrator.config);
  const allProviderList = [...BUILT_IN_PROVIDERS, ...customProviders].join(", ");
  const providerDesc =
    customProviders.length > 0
      ? `Worker CLI provider (built-in: ${BUILT_IN_PROVIDERS.join(", ")}; custom configured: ${customProviders.join(", ")}). Strictly ACP; errors with install guidance if adapter is missing.`
      : `Worker CLI provider (${BUILT_IN_PROVIDERS.join(", ")}, or any custom provider configured in ~/.cross-acp/config.json). Strictly ACP; errors with install guidance if adapter is missing.`;

  // 1. swarm_spawn
  server.tool(
    "swarm_spawn",
    `Spawn one or more ACP worker agents in parallel (available providers: ${allProviderList}) with git worktree isolation, policy presets, and optional session forking (\`fork_from\`).`,
    {
      repo_path: z
        .string()
        .min(1)
        .describe(
          "Target repository root directory for workspace resolution and project isolation."
        ),
      group_id: z
        .string()
        .optional()
        .describe("Optional logical task group ID to group related workers."),
      tasks: z
        .array(
          z.object({
            provider: ProviderSchema.describe(providerDesc),
            model: z.string().optional().describe("Optional model name/alias."),
            role: z
              .string()
              .min(1)
              .describe("Short role label (e.g., auth-refactor, security-reviewer)."),
            prompt: z
              .string()
              .min(1)
              .describe("Clear task brief and completion criteria."),
            workspace: WorkspaceSchema.optional().describe(
              "Workspace mode: 'inherit' (default for read-only) or 'worktree' (default for write modes)."
            ),
            base_ref: z
              .string()
              .optional()
              .describe("Optional git ref/commit for worktree creation (defaults to HEAD)."),
            permission: PermissionSchema.optional().describe(
              "Permission preset: 'read-only', 'workspace-auto' (default), or 'full-auto'."
            ),
            fork_from: z
              .object({
                conversation_id: z
                  .string()
                  .min(1)
                  .describe(
                    "Source conversation/session ID (AGY Conversation UUID, Claude/Codex/Pi session ID, or cross-acp wkr_xxx)."
                  ),
                source_harness: SourceHarnessSchema.optional()
                  .default("auto")
                  .describe("Source harness ('auto' searches agy, claude, codex, pi, cross-acp)."),
                query_index: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    "1-based query boundary: -1 (default) = after last query, -2 = after second-to-last query, 3 = after 3rd query."
                  ),
                max_tokens: z
                  .number()
                  .int()
                  .min(1500)
                  .max(16000)
                  .optional()
                  .describe("Context handoff token budget (default 11000)."),
              })
              .optional()
              .describe(
                "Optional source conversation to fork context from (uses native ACP session/fork when supported, otherwise portable budgeted Context Handoff)."
              ),
          })
        )
        .min(1),
    },
    async (args) => {
      try {
        const workers = await orchestrator.spawnBatch(args);
        const anyError = workers.some((w) => w.status === "error");
        return jsonToolResult(
          { workers },
          anyError && workers.every((w) => w.status === "error")
        );
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // 2. swarm_wait
  server.tool(
    "swarm_wait",
    "Block until target workers transition to waiting_input (immediate wakeup for Master approval/answer) or finish according to mode ('any' | 'all'). Eliminates polling.",
    {
      agent_ids: z.array(z.string().min(1)).min(1),
      mode: z.enum(["any", "all"]).optional().default("any"),
      timeout_sec: z.number().min(1).max(300).optional().default(120),
    },
    { readOnlyHint: true },
    async (args) => {
      try {
        const result = await orchestrator.waitForWorkers({
          agentIds: args.agent_ids,
          mode: args.mode,
          timeoutSec: args.timeout_sec,
        });
        return jsonToolResult(result);
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // 3. swarm_reply
  server.tool(
    "swarm_reply",
    "Approve/deny a worker's pending permission request OR send an answer / follow-up instruction to resume an idle or blocked worker.",
    {
      agent_id: z.string().min(1),
      request_id: z
        .string()
        .optional()
        .describe(
          "Specific pending request_id (optional; defaults to oldest pending permission request)."
        ),
      decision: z
        .enum(["allow_once", "allow_always", "deny"])
        .optional()
        .describe("Decision for a pending permission request."),
      reason: z
        .string()
        .optional()
        .describe("Optional explanation for the approval/denial decision."),
      message: z
        .string()
        .optional()
        .describe(
          "Answer to a blocked worker or follow-up prompt for an idle/completed worker."
        ),
    },
    async (args) => {
      try {
        const result = await orchestrator.replyToWorker({
          agentId: args.agent_id,
          requestId: args.request_id,
          decision: args.decision,
          reason: args.reason,
          message: args.message,
        });
        return jsonToolResult(result);
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // 4. swarm_list
  server.tool(
    "swarm_list",
    "List active (or all historical) swarm workers scoped by repo_path and/or group_id.",
    {
      repo_path: z.string().optional(),
      group_id: z.string().optional(),
      include_all: z.boolean().optional().default(false),
      status_filter: z.array(StatusSchema).optional(),
    },
    { readOnlyHint: true },
    async (args) => {
      try {
        const workers = orchestrator.listWorkers({
          repoPath: args.repo_path,
          groupId: args.group_id,
          includeAll: args.include_all,
          statusFilter: args.status_filter,
        });
        return jsonToolResult({ workers });
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // 5. swarm_inspect
  server.tool(
    "swarm_inspect",
    "Inspect a worker's summary, paginated structured event logs, or git worktree diff on demand.",
    {
      agent_id: z.string().min(1),
      view: z.enum(["summary", "logs", "diff"]),
      tail_lines: z.number().int().min(1).max(500).optional(),
      cursor: z.number().int().min(0).optional(),
      include_patch: z.boolean().optional().default(false),
    },
    { readOnlyHint: true },
    async (args) => {
      try {
        const result = await orchestrator.inspectWorker({
          agentId: args.agent_id,
          view: args.view,
          tailLines: args.tail_lines,
          cursor: args.cursor,
          includePatch: args.include_patch,
        });
        return jsonToolResult(result);
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // 6. swarm_stop
  server.tool(
    "swarm_stop",
    "Stop one or more workers and optionally clean up their isolated git worktrees and branches.",
    {
      agent_ids: z.array(z.string().min(1)).min(1),
      cleanup_worktree: z.boolean().optional().default(false),
      delete_branch: z.boolean().optional().default(false),
    },
    async (args) => {
      try {
        const results = await orchestrator.stopWorkers({
          agentIds: args.agent_ids,
          cleanupWorktree: args.cleanup_worktree,
          deleteBranch: args.delete_branch,
        });
        return jsonToolResult({ results });
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // 7. session_fork — Powers `/fork` and `/t3-fork` across Antigravity (agy), Claude Code, Codex, Pi, and T3 Code
  server.tool(
    "session_fork",
    "Fork or inspect local conversations across Antigravity (agy), Claude Code, Codex, Pi, T3 Code (t3), and cross-acp workers. Supports positive/negative query_index slicing (-1 = after last query, -2 = second-to-last, 3 = after 3rd query), interactive query listing (`list_queries`), and recent session discovery (`list_sessions`).",
    {
      action: z
        .enum(["fork", "list_queries", "list_sessions", "read_turn"])
        .optional()
        .describe(
          "Action: 'fork' (default if conversation_id given), 'list_queries' (list numbered turns #1..#N for picker), 'list_sessions' (browse recent sessions), or 'read_turn' (read full omitted turn)."
        ),
      conversation_id: z
        .string()
        .optional()
        .describe(
          "Source conversation/session ID, T3 thread_id / nativeId, unambiguous prefix, or direct transcript path (required for fork, list_queries, read_turn)."
        ),
      source_harness: SourceHarnessSchema.optional()
        .default("auto")
        .describe("Filter or hint source harness ('auto', 'agy', 'claude', 'codex', 'pi', 't3', 'cross-acp')."),
      query_index: z
        .number()
        .int()
        .optional()
        .describe(
          "1-based query boundary: -1 (default) = after last query, -2 = after second-to-last query, 3 = after 3rd query (later queries are excluded)."
        ),
      repo_path: z
        .string()
        .optional()
        .describe("Optional workspace/repo path to prioritize matching sessions in `list_sessions`."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max sessions to return for `list_sessions` (default 10)."),
      max_tokens: z
        .number()
        .int()
        .min(1500)
        .max(16000)
        .optional()
        .describe("Full context handoff budget in tokens (default 11000)."),
    },
    { readOnlyHint: true },
    async (args) => {
      try {
        const result = orchestrator.handleSessionFork({
          action: args.action,
          conversationId: args.conversation_id,
          sourceHarness: args.source_harness,
          queryIndex: args.query_index,
          repoPath: args.repo_path,
          limit: args.limit,
          maxTokens: args.max_tokens,
        });
        return jsonToolResult(result);
      } catch (err) {
        return jsonToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  // Register MCP Prompt `fork` for hosts that expose MCP prompts directly as slash commands
  server.prompt(
    "fork",
    "Fork context from an existing Antigravity (agy), Claude Code, Codex, or Pi conversation into the current session, optionally truncated at a specific query index.",
    {
      args: z
        .string()
        .optional()
        .describe(
          "Optional `<conversation_id> [query_index|?] [follow-up instructions]`. Example: `222d152f-... -2 switch to approach B`"
        ),
    },
    async ({ args }) => {
      const raw = (args ?? "").trim();
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: buildForkPromptInstruction(raw),
            },
          },
        ],
      };
    }
  );

  // Register MCP Prompt `t3-fork` for T3 Code session forking
  server.prompt(
    "t3-fork",
    "Fork context from an existing T3 Code thread (AGY ACP, Codex, Claude, Devin, etc.) into the current session, optionally truncated at a specific query index.",
    {
      args: z
        .string()
        .optional()
        .describe(
          "Optional `<t3_thread_id|native_id|transcript_path> [query_index|?] [follow-up instructions]`."
        ),
    },
    async ({ args }) => {
      const raw = (args ?? "").trim();
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: buildT3ForkPromptInstruction(raw),
            },
          },
        ],
      };
    }
  );

  return server;
}

function buildT3ForkPromptInstruction(rawArgs: string): string {
  return [
    `Execute the /t3-fork workflow using the \`session_fork\` MCP tool from \`cross-acp\` with \`source_harness: "t3"\`.`,
    rawArgs
      ? `User arguments: \`${rawArgs}\``
      : `No thread_id was provided — call \`session_fork\` with \`action: "list_sessions"\` and \`source_harness: "t3"\` (passing current workspace \`repo_path\`), ask the user which T3 Code thread to fork, then call \`session_fork\` with \`action: "fork"\` and \`source_harness: "t3"\`.`,
    `Argument rules:`,
    `1. Parse \`[thread_id_or_native_id_or_path] [query_index | ?] [follow-up instructions...]\`.`,
    `2. Always pass \`source_harness: "t3"\` (unless a direct \`.jsonl\` file path is given, in which case \`source_harness: "t3"\` or \`"auto"\` both work).`,
    `3. If the second token is \`?\`, call \`session_fork(action="list_queries", conversation_id=..., source_harness="t3")\`, let the user choose a query number, then fork at that \`query_index\`.`,
    `4. If the second token is a non-zero integer (e.g. \`3\`, \`-1\`, \`-2\`), pass it as \`query_index\` (\`-1\` = last query, \`-2\` = second-to-last, \`3\` = 3rd query); treat remaining text as follow-up instructions. Otherwise default \`query_index\` to \`-1\` and treat everything after the ID as follow-up instructions.`,
    `5. When \`session_fork(action="fork")\` returns \`has_more_in_file: true\`, immediately read \`handoff_file\` once to absorb the complete lossless context.`,
    `6. If follow-up instructions were given, proceed directly with that task using the forked context. Otherwise briefly confirm the forked T3 thread title, retained query boundary, and modified files in 3-5 lines and wait for the user's next prompt.`,
  ].join("\n");
}

function buildForkPromptInstruction(rawArgs: string): string {
  return [
    `Execute the /fork workflow using the \`session_fork\` MCP tool from \`cross-acp\`.`,
    rawArgs
      ? `User arguments: \`${rawArgs}\``
      : `No conversation_id was provided — call \`session_fork\` with \`action: "list_sessions"\` (passing current workspace \`repo_path\`), ask the user which session to fork, then call \`session_fork\` with \`action: "fork"\`.`,
    `Argument rules:`,
    `1. Parse \`[conversation_id] [query_index | ?] [follow-up instructions...]\`.`,
    `2. If the second token is \`?\`, call \`session_fork(action="list_queries", conversation_id=...)\`, let the user choose a query number, then fork at that \`query_index\`.`,
    `3. If the second token is a non-zero integer (e.g. \`3\`, \`-1\`, \`-2\`), pass it as \`query_index\` (\`-1\` = last query, \`-2\` = second-to-last, \`3\` = 3rd query); treat remaining text as follow-up instructions. Otherwise default \`query_index\` to \`-1\` and treat everything after \`conversation_id\` as follow-up instructions.`,
    `4. When \`session_fork(action="fork")\` returns \`has_more_in_file: true\`, immediately read \`handoff_file\` once to absorb the complete lossless context.`,
    `5. If follow-up instructions were given, proceed directly with that task using the forked context. Otherwise briefly confirm the forked session title, retained query boundary, and modified files in 3-5 lines and wait for the user's next prompt.`,
  ].join("\n");
}
