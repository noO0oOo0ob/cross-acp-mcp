import fs from "node:fs";
import path from "node:path";
import { formatWorkerNotifications } from "../core/notifications.js";
import {
  getAppPaths,
  loadDaemonConfig,
  type AppPaths,
} from "../daemon/config.js";
import type { WorkerNotificationRecord } from "../types.js";

export type HookHarness = "agy" | "codex" | "claude";
export type HookEvent = "pre-invocation" | "post-tool" | "stop" | "user-prompt";

export interface RunHookOptions {
  stdinText?: string;
  paths?: AppPaths;
  baseUrl?: string;
  authToken?: string;
  shortTimeoutMs?: number;
  waitTimeoutSec?: number;
}

export interface RunHookResult {
  stdout: string;
  exitCode: number;
}

const AGY_NON_CONTINUABLE_REASONS = new Set([
  "USER_CANCELED",
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "TERMINAL_CUSTOM_HOOK",
]);

function noopResult(harness: string): RunHookResult {
  // AGY requires a valid JSON object on stdout; Codex & Claude treat empty stdout + exit 0 as silent no-op.
  return {
    stdout: harness === "agy" ? "{}\n" : "",
    exitCode: 0,
  };
}

async function readStdinSafe(timeoutMs = 500): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onEnd);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onEnd);
    process.stdin.resume();
  });
}

function parseJsonSafe(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function resolveDaemonConnection(options: RunHookOptions): {
  baseUrl: string;
  authToken: string;
} | undefined {
  if (options.baseUrl && options.authToken) {
    return { baseUrl: options.baseUrl, authToken: options.authToken };
  }
  const paths = options.paths ?? getAppPaths();
  // Never auto-create auth token or auto-start daemon from a lifecycle hook
  if (!fs.existsSync(paths.tokenFile)) {
    return undefined;
  }
  try {
    const authToken = fs.readFileSync(paths.tokenFile, "utf8").trim();
    if (!authToken) return undefined;
    const config = loadDaemonConfig(paths);
    return {
      baseUrl: options.baseUrl ?? `http://${config.host}:${config.port}`,
      authToken,
    };
  } catch {
    return undefined;
  }
}

async function daemonPostSafe<T>(
  conn: { baseUrl: string; authToken: string },
  pathname: string,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<T | undefined> {
  try {
    const res = await fetch(`${conn.baseUrl}${pathname}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${conn.authToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as T;
  } catch {
    return undefined;
  }
}

function extractRepoPath(
  harness: HookHarness,
  payload: Record<string, unknown>
): string | undefined {
  if (harness === "agy") {
    const ws = payload.workspacePaths;
    if (Array.isArray(ws) && typeof ws[0] === "string" && ws[0].trim()) {
      return path.resolve(ws[0]);
    }
    if (typeof payload.cwd === "string" && payload.cwd.trim()) {
      return path.resolve(payload.cwd);
    }
    return undefined;
  }

  const toolInput = payload.tool_input;
  if (
    toolInput &&
    typeof toolInput === "object" &&
    !Array.isArray(toolInput) &&
    typeof (toolInput as Record<string, unknown>).repo_path === "string"
  ) {
    const rp = String((toolInput as Record<string, unknown>).repo_path).trim();
    if (rp) return path.resolve(rp);
  }
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    return path.resolve(payload.cwd);
  }
  return undefined;
}

function parseToolResponseJson(rawResponse: unknown): Record<string, unknown> | undefined {
  if (!rawResponse) return undefined;

  if (typeof rawResponse === "string") {
    const parsed = parseJsonSafe(rawResponse);
    return Object.keys(parsed).length > 0 ? parsed : undefined;
  }

  if (typeof rawResponse === "object" && !Array.isArray(rawResponse)) {
    const obj = rawResponse as Record<string, unknown>;
    if (obj.isError === true) return undefined;

    // Standard MCP CallToolResult shape: { content: [{ type: "text", text: "{...}" }] }
    if (Array.isArray(obj.content)) {
      for (const item of obj.content) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).text === "string"
        ) {
          const inner = parseJsonSafe(String((item as Record<string, unknown>).text));
          if (Object.keys(inner).length > 0) return inner;
        }
      }
    }

    // Already unwrapped JSON payload
    return obj;
  }

  return undefined;
}

export function extractSpawnedOrResumedAgentIds(
  payload: Record<string, unknown>
): string[] {
  const toolName =
    typeof payload.tool_name === "string" ? payload.tool_name : "";
  const isSpawn = /(?:^|__)swarm_spawn$/.test(toolName);
  const isReply = /(?:^|__)swarm_reply$/.test(toolName);
  if (!isSpawn && !isReply) return [];

  const parsedResponse = parseToolResponseJson(payload.tool_response);

  if (isSpawn) {
    const workers = parsedResponse?.workers;
    if (!Array.isArray(workers)) return [];
    const ids: string[] = [];
    for (const w of workers) {
      if (!w || typeof w !== "object") continue;
      const rec = w as Record<string, unknown>;
      if (
        typeof rec.agent_id === "string" &&
        rec.agent_id.trim() &&
        rec.status !== "error"
      ) {
        ids.push(rec.agent_id.trim());
      }
    }
    return Array.from(new Set(ids));
  }

  // swarm_reply: only watch when worker resumed running
  if (parsedResponse) {
    if (
      typeof parsedResponse.agent_id === "string" &&
      parsedResponse.agent_id.trim() &&
      parsedResponse.status === "running"
    ) {
      return [parsedResponse.agent_id.trim()];
    }
    if (parsedResponse.error) return [];
  }

  const toolInput = payload.tool_input;
  if (
    toolInput &&
    typeof toolInput === "object" &&
    !Array.isArray(toolInput) &&
    typeof (toolInput as Record<string, unknown>).agent_id === "string"
  ) {
    const id = String((toolInput as Record<string, unknown>).agent_id).trim();
    if (id) return [id];
  }

  return [];
}

function parseFlagNumber(args: string[], flag: string): number | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    const n = Number(args[idx + 1]);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Strictly Fail-Open lifecycle hook runner for AGY, Codex, and Claude Code.
 * - Never auto-starts the daemon
 * - Uses short HTTP timeouts (default 300ms) for sync hooks
 * - Always exits 0 with a valid no-op payload on missing daemon / timeout / error
 */
export async function runHookCommand(
  args: string[],
  options: RunHookOptions = {}
): Promise<RunHookResult> {
  const harness = (args[0] ?? "").toLowerCase();
  const event = (args[1] ?? "").toLowerCase();

  if (harness !== "agy" && harness !== "codex" && harness !== "claude") {
    return noopResult(harness);
  }

  const shortTimeoutMs = options.shortTimeoutMs ?? 300;
  const waitTimeoutSec =
    options.waitTimeoutSec ?? parseFlagNumber(args, "--timeout") ?? 290;

  try {
    const stdinRaw =
      options.stdinText !== undefined
        ? options.stdinText
        : await readStdinSafe(500);
    const payload = parseJsonSafe(stdinRaw);
    const conn = resolveDaemonConnection(options);
    if (!conn) {
      return noopResult(harness);
    }

    const repoPath = extractRepoPath(harness, payload);

    // -----------------------------------------------------------------------
    // 1. Antigravity (AGY): PreInvocation & Stop (Strategy A)
    // -----------------------------------------------------------------------
    if (harness === "agy") {
      if (event === "pre-invocation") {
        const res = await daemonPostSafe<{
          notifications: WorkerNotificationRecord[];
        }>(
          conn,
          "/api/notifications/drain",
          {
            harness: "agy",
            repo_path: repoPath,
            ack: true,
          },
          shortTimeoutMs
        );
        const notifications = res?.notifications ?? [];
        if (notifications.length === 0) return noopResult("agy");
        return {
          stdout: `${JSON.stringify({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: formatWorkerNotifications(notifications),
                },
              },
            ],
          })}\n`,
          exitCode: 0,
        };
      }

      if (event === "stop") {
        const terminationReason =
          typeof payload.terminationReason === "string"
            ? payload.terminationReason
            : "";
        if (AGY_NON_CONTINUABLE_REASONS.has(terminationReason)) {
          return noopResult("agy");
        }
        // Strategy A: only continue when there are unread completed/failed/waiting_input notifications.
        // Never block merely because workers are still running.
        const res = await daemonPostSafe<{
          notifications: WorkerNotificationRecord[];
        }>(
          conn,
          "/api/notifications/drain",
          {
            harness: "agy",
            repo_path: repoPath,
            ack: true,
          },
          shortTimeoutMs
        );
        const notifications = res?.notifications ?? [];
        if (notifications.length === 0) return noopResult("agy");
        const text = `${formatWorkerNotifications(notifications)}\n\nPlease review and handle the cross-acp worker update(s) above.`;
        return {
          stdout: `${JSON.stringify({
            decision: "continue",
            reason: text,
          })}\n`,
          exitCode: 0,
        };
      }

      return noopResult("agy");
    }

    // -----------------------------------------------------------------------
    // 2. Codex & Claude Code: PostToolUse (async), Stop (Strategy A), UserPromptSubmit
    // -----------------------------------------------------------------------
    const sessionId =
      typeof payload.session_id === "string" && payload.session_id.trim()
        ? payload.session_id.trim()
        : undefined;

    if (event === "post-tool") {
      const agentIds = extractSpawnedOrResumedAgentIds(payload);
      if (agentIds.length === 0) return noopResult(harness);

      // Step 1: bind session_id -> agent_ids immediately for multi-window isolation
      if (sessionId) {
        await daemonPostSafe(
          conn,
          "/api/sessions/bind",
          {
            session_id: sessionId,
            harness,
            agent_ids: agentIds,
            repo_path: repoPath ?? process.cwd(),
          },
          Math.max(shortTimeoutMs, 500)
        );
      }

      // Step 2: wait in background (async hook) WITHOUT acking notifications yet
      const clampedWaitSec = Math.min(Math.max(waitTimeoutSec, 1), 300);
      const waitRes = await daemonPostSafe<{ reason?: string }>(
        conn,
        "/api/workers/wait",
        {
          agent_ids: agentIds,
          mode: "any",
          timeout_sec: clampedWaitSec,
          ack_notifications: false,
        },
        (clampedWaitSec + 5) * 1000
      );
      if (
        !waitRes ||
        waitRes.reason === "timeout" ||
        waitRes.reason === "running"
      ) {
        return noopResult(harness);
      }

      // Step 3: atomically drain unread notifications for these agents.
      // If Master already observed them via swarm_wait / swarm_inspect / swarm_reply, drain returns [] -> zero duplicate!
      const drained = await daemonPostSafe<{
        notifications: WorkerNotificationRecord[];
      }>(
        conn,
        "/api/notifications/drain",
        {
          agent_ids: agentIds,
          ack: true,
        },
        Math.max(shortTimeoutMs, 500)
      );
      const notifications = drained?.notifications ?? [];
      if (notifications.length === 0) return noopResult(harness);

      return {
        stdout: `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: formatWorkerNotifications(notifications),
          },
        })}\n`,
        exitCode: 0,
      };
    }

    if (event === "stop") {
      // Strict loop guard: never block more than once in a stop cycle
      if (payload.stop_hook_active === true) {
        return noopResult(harness);
      }

      // Strategy A: block once ONLY if there are unread finished/waiting_input notifications
      const drained = await daemonPostSafe<{
        notifications: WorkerNotificationRecord[];
      }>(
        conn,
        "/api/notifications/drain",
        {
          session_id: sessionId,
          harness,
          repo_path: repoPath,
          ack: true,
          allow_repo_fallback: true,
        },
        shortTimeoutMs
      );
      const notifications = drained?.notifications ?? [];
      if (notifications.length === 0) return noopResult(harness);

      const reason = `${formatWorkerNotifications(notifications)}\n\nPlease review and handle the cross-acp worker update(s) above before finishing.`;
      return {
        stdout: `${JSON.stringify({
          decision: "block",
          reason,
        })}\n`,
        exitCode: 0,
      };
    }

    if (event === "user-prompt") {
      const drained = await daemonPostSafe<{
        notifications: WorkerNotificationRecord[];
      }>(
        conn,
        "/api/notifications/drain",
        {
          session_id: sessionId,
          harness,
          repo_path: repoPath,
          ack: true,
          allow_repo_fallback: true,
        },
        shortTimeoutMs
      );
      const notifications = drained?.notifications ?? [];
      if (notifications.length === 0) return noopResult(harness);

      return {
        stdout: `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: formatWorkerNotifications(notifications),
          },
        })}\n`,
        exitCode: 0,
      };
    }

    return noopResult(harness);
  } catch {
    return noopResult(harness);
  }
}
