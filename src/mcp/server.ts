import { InMemoryTaskStore } from "@modelcontextprotocol/sdk/experimental/tasks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatWorkerNotifications } from "../core/notifications.js";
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
  "session_query",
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

export interface CreateMcpServerOptions {
  enableClaudeChannel?: boolean;
  taskStore?: InMemoryTaskStore;
}

export function createCrossAcpMcpServer(
  orchestrator: Orchestrator,
  options: CreateMcpServerOptions = {}
): McpServer {
  const enableClaudeChannel =
    options.enableClaudeChannel ??
    process.env.CROSS_ACP_CLAUDE_CHANNEL === "1";
  const taskStore = options.taskStore ?? new InMemoryTaskStore();

  const server = new McpServer(
    {
      name: "cross-acp",
      version: getPackageVersion(),
    },
    {
      taskStore,
      capabilities: {
        tasks: {
          list: {},
          cancel: {},
          requests: {
            tools: {
              call: {},
            },
          },
        },
        ...(enableClaudeChannel
          ? {
              experimental: {
                "claude/channel": {},
              },
            }
          : {}),
      },
    }
  );

  // Optional Layer-3 real-time push for Claude Code Channels (strictly opt-in)
  let unsubscribeNotifications: (() => void) | undefined;
  if (enableClaudeChannel) {
    unsubscribeNotifications = orchestrator.onNotification((notification) => {
      if (!server.isConnected()) return;
      const content = formatWorkerNotifications([notification]);
      if (!content) return;
      void server.server
        .notification({
          method: "notifications/claude/channel",
          params: {
            content,
            meta: {
              source: "cross-acp",
              agent_id: notification.agentId,
              provider: notification.provider,
              role: notification.role,
              status: notification.status,
              event_kind: notification.eventKind,
              ...(notification.groupId ? { group_id: notification.groupId } : {}),
            },
          },
        })
        .catch(() => undefined);
    });
  }

  const origClose = server.close.bind(server);
  server.close = async () => {
    unsubscribeNotifications?.();
    unsubscribeNotifications = undefined;
    taskStore.cleanup();
    await origClose();
  };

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
                  .describe("Source harness ('auto' searches agy, claude, codex, pi, t3, cross-acp)."),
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

  // 2. swarm_wait (supports blocking wait, timeout_sec=0 instant non-blocking snapshot, and optional MCP Tasks SEP-1686)
  server.experimental.tasks.registerToolTask(
    "swarm_wait",
    {
      description:
        "Wait for target workers (by agent_ids, group_id, or repo_path) to enter waiting_input or settle according to mode ('any' | 'all'). Pass timeout_sec=0 for an instant non-blocking batch status check. Also supports MCP Tasks (SEP-1686) when invoked as an async task.",
      inputSchema: {
        agent_ids: z
          .array(z.string().min(1))
          .optional()
          .describe("Target worker IDs (optional if group_id or repo_path is provided)."),
        group_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional logical task group ID when agent_ids is omitted."),
        repo_path: z
          .string()
          .min(1)
          .optional()
          .describe("Optional repository root when agent_ids is omitted."),
        mode: z.enum(["any", "all"]).optional().default("any"),
        timeout_sec: z
          .number()
          .min(0)
          .max(300)
          .optional()
          .default(120)
          .describe("Max wait duration in seconds (0 = instant non-blocking batch status check, max 300)."),
      },
      annotations: { readOnlyHint: true },
      execution: { taskSupport: "optional" },
    },
    {
      createTask: async (args, extra) => {
        const hasScope =
          (args.agent_ids && args.agent_ids.length > 0) ||
          Boolean(args.group_id) ||
          Boolean(args.repo_path);
        const requestedTimeout = args.timeout_sec ?? 120;

        if (!hasScope) {
          const task = await extra.taskStore.createTask({
            ttl: 60_000,
            pollInterval: 100,
          });
          await extra.taskStore.storeTaskResult(
            task.taskId,
            "failed",
            jsonToolResult(
              {
                error:
                  "swarm_wait requires at least one of agent_ids, group_id, or repo_path.",
              },
              true
            )
          );
          const done = await extra.taskStore.getTask(task.taskId);
          return { task: done ?? task };
        }

        const waitInput = {
          agentIds: args.agent_ids,
          groupId: args.group_id,
          repoPath: args.repo_path,
          mode: args.mode ?? "any",
        };

        // Fast path: evaluate synchronously first so already-settled workers or timeout_sec=0 return in 0ms
        try {
          const instant = await orchestrator.waitForWorkers({
            ...waitInput,
            timeoutSec: 0,
          });
          if (requestedTimeout === 0 || instant.reason !== "running") {
            const task = await extra.taskStore.createTask({
              ttl: 60_000,
              pollInterval: 100,
            });
            await extra.taskStore.storeTaskResult(
              task.taskId,
              "completed",
              jsonToolResult(instant)
            );
            const done = await extra.taskStore.getTask(task.taskId);
            return { task: done ?? task };
          }
        } catch (err) {
          const task = await extra.taskStore.createTask({
            ttl: 60_000,
            pollInterval: 100,
          });
          await extra.taskStore.storeTaskResult(
            task.taskId,
            "failed",
            jsonToolResult(
              { error: err instanceof Error ? err.message : String(err) },
              true
            )
          );
          const done = await extra.taskStore.getTask(task.taskId);
          return { task: done ?? task };
        }

        // Background wait path (serves both MCP Tasks async callers and automatic polling fallback)
        const ttlMs = Math.max((requestedTimeout + 60) * 1000, 120_000);
        const task = await extra.taskStore.createTask({
          ttl: ttlMs,
          pollInterval: 200,
        });

        void orchestrator
          .waitForWorkers({
            ...waitInput,
            timeoutSec: requestedTimeout,
          })
          .then(async (result) => {
            await extra.taskStore
              .storeTaskResult(task.taskId, "completed", jsonToolResult(result))
              .catch(() => undefined);
          })
          .catch(async (err) => {
            await extra.taskStore
              .storeTaskResult(
                task.taskId,
                "failed",
                jsonToolResult(
                  { error: err instanceof Error ? err.message : String(err) },
                  true
                )
              )
              .catch(() => undefined);
          });

        return { task };
      },
      getTask: async (_args, extra) => {
        return await extra.taskStore.getTask(extra.taskId);
      },
      getTaskResult: async (_args, extra) => {
        const result = await extra.taskStore.getTaskResult(extra.taskId);
        return result as ReturnType<typeof jsonToolResult>;
      },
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

  // 7. session_query — Read-only cross-harness session discovery, full-text search, inspection, and budgeted turn reading
  server.tool(
    "session_query",
    "Read-only cross-harness session query tool across Antigravity (agy), Claude Code, Codex (active & archived), Pi, T3 Code (t3), and cross-acp workers. Supports progressive disclosure: `list` (recent metadata), `search` (cross-session full-text search OR intra-session occurrence search when conversation_id is provided), `inspect` (metadata + numbered turn index #1..#N / -N..-1), and `read_turns` (budgeted full turn text with overflow file fallback). Passing `repo_path` strictly filters to that workspace; omit `repo_path` to query across all workspaces.",
    {
      action: z
        .enum(["list", "search", "inspect", "read_turns"])
        .optional()
        .describe(
          "Query action (auto-inferred if omitted: list when no id/query, search when query given, inspect when only conversation_id given, read_turns when conversation_id + turn selector given)."
        ),
      conversation_id: z
        .string()
        .optional()
        .describe(
          "Target session/thread ID, unambiguous prefix, `<harness>:<id>`, T3 nativeId, or direct `.jsonl` transcript path."
        ),
      source_harness: SourceHarnessSchema.optional()
        .default("auto")
        .describe(
          "Source harness filter or hint ('auto', 'agy', 'claude', 'codex', 'pi', 't3', 'cross-acp')."
        ),
      query: z
        .string()
        .optional()
        .describe(
          "Case-insensitive literal search term for `search` (searches all sessions if conversation_id omitted, or occurrences inside that session if conversation_id given)."
        ),
      repo_path: z
        .string()
        .optional()
        .describe(
          "Strict workspace/repo path filter for `list` and `search`. Omit to query sessions across all workspaces."
        ),
      include_archived: z
        .boolean()
        .optional()
        .describe(
          "Include archived Codex/T3 sessions (defaults to false for `list`, true for `search`/`inspect`/`read_turns`)."
        ),
      query_index: z
        .number()
        .int()
        .optional()
        .describe(
          "Single-turn selector for `read_turns` (1-based positive 1..N or negative -N..-1, e.g. -1 = last turn)."
        ),
      start_turn: z
        .number()
        .int()
        .optional()
        .describe(
          "Start turn index for `read_turns` or `inspect` windowing (supports positive 1..N or negative -N..-1)."
        ),
      end_turn: z
        .number()
        .int()
        .optional()
        .describe(
          "Inclusive end turn index for `read_turns` (supports positive 1..N or negative -N..-1)."
        ),
      include_tools: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "Include `files_modified` and `commands_run` metadata in `read_turns` and intra-session `search` (default true)."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(
          "Max items per page (default 15 for list/search, 30 for inspect; max 50)."
        ),
      cursor: z
        .string()
        .optional()
        .describe("Opaque pagination cursor returned by a previous `list` or `search` call."),
      max_bytes: z
        .number()
        .int()
        .min(1500)
        .max(32000)
        .optional()
        .describe(
          "Inline byte budget for `read_turns` (default 7500; spills complete turns to `overflow_file` if larger)."
        ),
    },
    { readOnlyHint: true },
    async (args) => {
      try {
        const result = await orchestrator.handleSessionQuery({
          action: args.action,
          conversationId: args.conversation_id,
          sourceHarness: args.source_harness,
          query: args.query,
          repoPath: args.repo_path,
          includeArchived: args.include_archived,
          queryIndex: args.query_index,
          startTurn: args.start_turn,
          endTurn: args.end_turn,
          includeTools: args.include_tools,
          limit: args.limit,
          cursor: args.cursor,
          maxBytes: args.max_bytes,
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

  // 8. session_fork — Powers `/xfork` across Antigravity (agy), Claude Code, Codex, Pi, T3 Code, and cross-acp workers
  server.tool(
    "session_fork",
    "Build a budgeted cross-harness Context Handoff from any local session in Antigravity (agy), Claude Code, Codex (active & archived), Pi, T3 Code (t3), or cross-acp workers, optionally truncated at a positive or negative query_index (-1 = after last query, -2 = second-to-last, 3 = after 3rd query). Use `session_query` to list, search, inspect, or read turns.",
    {
      conversation_id: z
        .string()
        .min(1)
        .describe(
          "Source conversation/session ID, `<harness>:<id>`, T3 thread_id / nativeId, unambiguous prefix, or direct `.jsonl` transcript path."
        ),
      source_harness: SourceHarnessSchema.optional()
        .default("auto")
        .describe(
          "Source harness hint ('auto' searches agy, claude, codex, pi, t3, cross-acp)."
        ),
      query_index: z
        .number()
        .int()
        .optional()
        .describe(
          "1-based query boundary: -1 (default) = after last query, -2 = after second-to-last query, 3 = after 3rd query (later turns are excluded)."
        ),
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
          conversationId: args.conversation_id,
          sourceHarness: args.source_harness,
          queryIndex: args.query_index,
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

  // Register unified MCP Prompt `xfork` for cross-harness session forking (no conflict with built-in `/fork`)
  server.prompt(
    "xfork",
    "Cross-harness fork: continue any local Antigravity (agy), Claude Code, Codex, Pi, T3 Code, or cross-acp session inside the current harness, optionally truncated at a specific query index.",
    {
      args: z
        .string()
        .optional()
        .describe(
          "Optional `[<id|harness:id|path> [query_index|?] [follow-up instructions]]` or `search <keyword>`."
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
              text: buildXforkPromptInstruction(raw),
            },
          },
        ],
      };
    }
  );

  return server;
}

function buildXforkPromptInstruction(rawArgs: string): string {
  return [
    `Execute the /xfork cross-harness session fork workflow using the \`session_query\` and \`session_fork\` MCP tools from \`cross-acp\`.`,
    rawArgs
      ? `User arguments: \`${rawArgs}\``
      : `No session ID was provided — call \`session_query\` with \`action: "list"\` and the current workspace as \`repo_path\` (if that returns 0 sessions or the user wants sessions from another repo, retry \`action: "list"\` without \`repo_path\`), ask the user which session to fork, then call \`session_fork\`.`,
    `Argument rules:`,
    `1. If the arguments start with \`search <keyword>\` (or \`? <keyword>\`), call \`session_query(action="search", query=<keyword>)\` (omit \`repo_path\` so it searches across all workspaces unless the user explicitly scopes it), show matching sessions with snippets, let the user pick one, then call \`session_fork\`.`,
    `2. Otherwise parse \`<id_or_path> [query_index | ?] [follow-up instructions...]\`. \`<id_or_path>\` accepts any bare session/thread ID, unambiguous prefix, \`<harness>:<id>\` (\`agy:\`, \`claude:\`, \`codex:\`, \`pi:\`, \`t3:\`, \`cross-acp:\`), T3 \`nativeId\`, or direct \`.jsonl\` path — pass \`source_harness: "auto"\` unless an explicit harness prefix was given.`,
    `3. If the second token is \`?\`, call \`session_query(action="inspect", conversation_id=...)\`, show numbered turns (\`#1..#N\` / \`-N..-1\`) so the user can pick a fork boundary, then call \`session_fork\` at that \`query_index\`.`,
    `4. If the second token is a non-zero integer (e.g. \`3\`, \`-1\`, \`-2\`), pass it as \`query_index\` (\`-1\` = after last query, \`-2\` = after second-to-last, \`3\` = after 3rd query; later turns are excluded) and treat remaining text as follow-up instructions. Otherwise default \`query_index\` to \`-1\` and treat everything after the ID as follow-up instructions.`,
    `5. When \`session_fork\` returns \`has_more_in_file: true\`, immediately read \`handoff_file\` once to absorb the complete lossless context.`,
    `6. Treat the handoff strictly as prior conversation context (do not redo completed work). If follow-up instructions were given, proceed directly with that task; otherwise briefly confirm the forked session source/title, retained query boundary (\`#1..#<resolved_query_index>\`), and modified files in 3–5 concise lines and wait for the user's next message.`,
  ].join("\n");
}
