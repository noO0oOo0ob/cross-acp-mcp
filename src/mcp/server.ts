import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Orchestrator } from "../core/orchestrator.js";
import { getPackageVersion } from "../version.js";

const ProviderSchema = z.enum(["agy", "devin", "codex", "claude"]);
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

  // 1. swarm_spawn
  server.tool(
    "swarm_spawn",
    "Spawn one or more ACP worker agents in parallel (supports agy, devin, codex, claude) with git worktree isolation and policy presets.",
    {
      repo_path: z
        .string()
        .min(1)
        .describe("Target repository root directory for workspace resolution and project isolation."),
      group_id: z
        .string()
        .optional()
        .describe("Optional logical task group ID to group related workers."),
      tasks: z
        .array(
          z.object({
            provider: ProviderSchema.describe(
              "Worker CLI provider (strictly ACP; errors with install guidance if adapter is missing)."
            ),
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
          })
        )
        .min(1),
    },
    async (args) => {
      try {
        const workers = await orchestrator.spawnBatch(args);
        const anyError = workers.some((w) => w.status === "error");
        return jsonToolResult({ workers }, anyError && workers.every((w) => w.status === "error"));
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
        .describe("Specific pending request_id (optional; defaults to oldest pending permission request)."),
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
        .describe("Answer to a blocked worker or follow-up prompt for an idle/completed worker."),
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

  return server;
}
