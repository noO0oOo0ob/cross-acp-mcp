import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../src/core/orchestrator.js";
import {
  getAppPaths,
  loadDaemonConfig,
  loadOrCreateAuthToken,
} from "../src/daemon/config.js";
import { DaemonServer } from "../src/daemon/server.js";

const FIXTURE_AGENT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/mock-acp-agent.mjs"
);

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], {
    cwd: dir,
    stdio: "ignore",
  });
  return dir;
}

async function mcpPost(
  url: string,
  token: string,
  body: unknown,
  sessionId?: string
): Promise<{ status: number; sessionId?: string; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  let parsed: Record<string, unknown> = {};
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data) parsed = JSON.parse(data) as Record<string, unknown>;
      }
    }
  } else if (text.trim()) {
    parsed = JSON.parse(text) as Record<string, unknown>;
  }
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? sessionId,
    json: parsed,
  };
}

function parseToolContent(rpcResp: Record<string, unknown>): Record<string, unknown> {
  const result = rpcResp.result as { content?: Array<{ text?: string }> };
  const text = result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("cross-acp End-to-End Daemon + MCP + ACP Swarm", () => {
  const cleanupDirs: string[] = [];
  let activeServer: DaemonServer | undefined;
  let activeOrchestrator: Orchestrator | undefined;

  afterEach(async () => {
    if (activeServer) {
      await activeServer.stop();
      activeServer = undefined;
    }
    if (activeOrchestrator) {
      await activeOrchestrator.shutdown();
      activeOrchestrator = undefined;
    }
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs full MCP lifecycle: auth, spawn in worktree, auto-allow vs Master approval, follow-up, diff, and cleanup", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-home-"));
    const repoDir = createTempGitRepo();
    cleanupDirs.push(homeDir, repoDir);

    const paths = getAppPaths(homeDir);
    const config = loadDaemonConfig(paths);
    config.providers.agy = {
      command: process.execPath,
      args: [FIXTURE_AGENT],
    };
    config.providers.claude = {
      command: "nonexistent-claude-acp-adapter-xyz",
      args: [],
    };
    const token = loadOrCreateAuthToken(paths);

    const orchestrator = new Orchestrator({ paths, config });
    const server = new DaemonServer({
      orchestrator,
      paths,
      authToken: token,
      port: 0,
      writePidFile: false,
    });
    activeOrchestrator = orchestrator;
    activeServer = server;
    await server.start();

    const mcpUrl = `${server.baseUrl}/mcp`;

    // 1. Security checks: missing Bearer token -> 401
    const unauth = await fetch(`${server.baseUrl}/api/health`);
    expect(unauth.status).toBe(401);

    const badOrigin = await fetch(`${server.baseUrl}/api/health`, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: "https://evil.example.com",
      },
    });
    expect(badOrigin.status).toBe(403);

    // 2. MCP initialize handshake
    const initRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-host", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.sessionId).toBeTruthy();
    const sid = initRes.sessionId!;

    // 3. List tools -> verify all 7 MCP tools exist (6 swarm tools + session_fork)
    const listToolsRes = await mcpPost(
      mcpUrl,
      token,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      sid
    );
    const tools = (
      listToolsRes.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(tools.sort()).toEqual([
      "session_fork",
      "session_query",
      "swarm_inspect",
      "swarm_list",
      "swarm_reply",
      "swarm_spawn",
      "swarm_stop",
      "swarm_wait",
    ]);

    // 4. Spawn missing ACP adapter -> fail-fast error with install_hint (no fallback)
    const missingSpawn = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "swarm_spawn",
          arguments: {
            repo_path: repoDir,
            tasks: [
              {
                provider: "claude",
                role: "missing-test",
                prompt: "Hello",
              },
            ],
          },
        },
      },
      sid
    );
    const missingData = parseToolContent(missingSpawn.json) as {
      workers: Array<{ status: string; install_hint?: string }>;
    };
    expect(missingData.workers[0]?.status).toBe("error");
    expect(missingData.workers[0]?.install_hint).toContain(
      "@agentclientprotocol/claude-agent-acp"
    );

    // 5. Spawn working ACP agent in isolated worktree
    const spawnRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "swarm_spawn",
          arguments: {
            repo_path: repoDir,
            group_id: "grp-1",
            tasks: [
              {
                provider: "agy",
                role: "feature-dev",
                prompt: "WRITE_AND_PUSH",
                workspace: "worktree",
                permission: "workspace-auto",
              },
            ],
          },
        },
      },
      sid
    );
    const spawnData = parseToolContent(spawnRes.json) as {
      workers: Array<{
        agent_id: string;
        status: string;
        worktree_path: string;
        branch: string;
      }>;
    };
    const worker = spawnData.workers[0]!;
    expect(worker.status).toBe("running");
    expect(worker.worktree_path).toContain(paths.worktreesDir);
    expect(worker.branch).toMatch(/^cross-acp\/feature-dev-/);

    // 6. swarm_wait wakes up IMMEDIATELY when git push escalates to Master
    const waitPermRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "swarm_wait",
          arguments: {
            agent_ids: [worker.agent_id],
            mode: "all",
            timeout_sec: 15,
          },
        },
      },
      sid
    );
    const waitPerm = parseToolContent(waitPermRes.json) as {
      reason: string;
      workers: Array<{
        status: string;
        pending_requests: Array<{ requestId: string; command?: string }>;
      }>;
    };
    expect(waitPerm.reason).toBe("waiting_input");
    expect(waitPerm.workers[0]?.status).toBe("waiting_input");
    const pendingReq = waitPerm.workers[0]?.pending_requests[0]!;
    expect(pendingReq.command).toBe("git push origin feature/test");

    // Verify in-worktree file write was ALREADY auto-approved by PolicyGate!
    expect(fs.existsSync(path.join(worker.worktree_path, "feature.txt"))).toBe(
      true
    );

    // 7. Master replies allow_once via swarm_reply
    const replyPermRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "swarm_reply",
          arguments: {
            agent_id: worker.agent_id,
            request_id: pendingReq.requestId,
            decision: "allow_once",
            reason: "Approved feature push",
          },
        },
      },
      sid
    );
    expect(parseToolContent(replyPermRes.json).action).toBe(
      "permission_allow_once"
    );

    // 8. Wait for turn completion -> worker becomes idle
    const waitDoneRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "swarm_wait",
          arguments: {
            agent_ids: [worker.agent_id],
            mode: "all",
            timeout_sec: 15,
          },
        },
      },
      sid
    );
    const waitDone = parseToolContent(waitDoneRes.json) as {
      reason: string;
      workers: Array<{ status: string; last_message?: string }>;
    };
    expect(waitDone.reason).toBe("completed");
    expect(waitDone.workers[0]?.status).toBe("idle");
    expect(waitDone.workers[0]?.last_message).toContain(
      "push_decision=allow_once"
    );

    // 9. Multi-turn follow-up on live ACP session
    const followUpRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "swarm_reply",
          arguments: {
            agent_id: worker.agent_id,
            message: "Please add unit tests too",
          },
        },
      },
      sid
    );
    expect(parseToolContent(followUpRes.json).action).toBe("message_sent");

    const waitFollowRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "swarm_wait",
          arguments: {
            agent_ids: [worker.agent_id],
            mode: "all",
            timeout_sec: 15,
          },
        },
      },
      sid
    );
    const waitFollow = parseToolContent(waitFollowRes.json) as {
      workers: Array<{ last_message?: string }>;
    };
    expect(waitFollow.workers[0]?.last_message).toContain(
      "Ack follow-up: Please add unit tests too"
    );

    // 10. Inspect diff & logs
    const diffRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "swarm_inspect",
          arguments: {
            agent_id: worker.agent_id,
            view: "diff",
            include_patch: true,
          },
        },
      },
      sid
    );
    const diffData = parseToolContent(diffRes.json) as {
      changedFiles: string[];
    };
    expect(diffData.changedFiles).toContain("feature.txt");

    const logsRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "swarm_inspect",
          arguments: {
            agent_id: worker.agent_id,
            view: "logs",
            tail_lines: 50,
          },
        },
      },
      sid
    );
    const logsData = parseToolContent(logsRes.json) as {
      events: Array<{ type: string }>;
    };
    const eventTypes = logsData.events.map((e) => e.type);
    expect(eventTypes).toContain("session_started");
    expect(eventTypes).toContain("permission_requested");
    expect(eventTypes).toContain("permission_resolved");
    expect(eventTypes).toContain("turn_completed");

    // 11. Stop & cleanup worktree + branch
    const stopRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "swarm_stop",
          arguments: {
            agent_ids: [worker.agent_id],
            cleanup_worktree: true,
            delete_branch: true,
          },
        },
      },
      sid
    );
    const stopData = parseToolContent(stopRes.json) as {
      results: Array<{
        status: string;
        removed_worktree: boolean;
        deleted_branch: boolean;
      }>;
    };
    expect(stopData.results[0]?.status).toBe("stopped");
    expect(stopData.results[0]?.removed_worktree).toBe(true);
    expect(stopData.results[0]?.deleted_branch).toBe(true);
    expect(fs.existsSync(worker.worktree_path)).toBe(false);
  });
});
