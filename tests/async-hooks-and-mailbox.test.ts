import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractSpawnedOrResumedAgentIds,
  runHookCommand,
} from "../src/cli/hook.js";
import {
  buildFailOpenHookCommand,
  CROSS_ACP_HOOK_MARKER,
  initHarnesses,
  uninitHarnesses,
} from "../src/cli/init.js";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-async-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "README.md"), "# Async Demo\n", "utf8");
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
): Promise<{
  status: number;
  sessionId?: string;
  json: Record<string, unknown>;
}> {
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

describe("Async 3-Layer Architecture: Mailbox, Hooks (Fail-Open), Init/Uninit, MCP Tasks & Channel", () => {
  const cleanupDirs: string[] = [];
  let activeServer: DaemonServer | undefined;
  let activeOrchestrator: Orchestrator | undefined;
  const origChannelEnv = process.env.CROSS_ACP_CLAUDE_CHANNEL;

  afterEach(async () => {
    if (origChannelEnv === undefined) {
      delete process.env.CROSS_ACP_CLAUDE_CHANNEL;
    } else {
      process.env.CROSS_ACP_CLAUDE_CHANNEL = origChannelEnv;
    }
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

  async function startTestDaemon() {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-async-home-"));
    const repoDir = createTempGitRepo();
    cleanupDirs.push(homeDir, repoDir);

    const paths = getAppPaths(homeDir);
    const config = loadDaemonConfig(paths);
    config.providers.agy = {
      command: process.execPath,
      args: [FIXTURE_AGENT],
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

    return { homeDir, repoDir, paths, token, orchestrator, server };
  }

  it("Layer 1: supports timeout_sec=0 instant batch check, group_id visibility for failed/completed, and atomic mailbox deduplication", async () => {
    const { repoDir, orchestrator } = await startTestDaemon();

    // 1. Spawn a worker that blocks on permission (stays running -> waiting_input)
    const [w1] = await orchestrator.spawnBatch({
      repo_path: repoDir,
      group_id: "grp-async-1",
      tasks: [
        {
          provider: "agy",
          role: "quick-check",
          prompt: "SIMPLE_OK",
          workspace: "inherit",
          permission: "read-only",
        },
      ],
    });
    expect(w1?.agent_id).toBeTruthy();
    const agentId = w1!.agent_id!;

    // Immediate non-blocking check via timeoutSec: 0 returns in < 100ms
    const t0 = Date.now();
    const snap = await orchestrator.waitForWorkers({
      agentIds: [agentId],
      mode: "all",
      timeoutSec: 0,
      ackNotifications: false,
    });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(["running", "completed"]).toContain(snap.reason);

    // Wait for completion WITHOUT acking so we can verify unread mailbox
    const done = await orchestrator.waitForWorkers({
      groupId: "grp-async-1",
      mode: "all",
      timeoutSec: 15,
      ackNotifications: false,
    });
    expect(done.reason).toBe("completed");
    expect(done.workers[0]?.status).toBe("idle");

    // Drain unread notifications once -> gets 1 notification; second drain -> empty
    const firstDrain = orchestrator.drainNotifications({
      repoPath: repoDir,
      ack: true,
    });
    expect(firstDrain).toHaveLength(1);
    expect(firstDrain[0]?.agentId).toBe(agentId);
    expect(firstDrain[0]?.eventKind).toBe("idle");

    const secondDrain = orchestrator.drainNotifications({
      repoPath: repoDir,
      ack: true,
    });
    expect(secondDrain).toHaveLength(0);

    // Verify group_id filter keeps failed/completed workers visible while excluding stopped
    orchestrator.store.updateWorker(agentId, { status: "completed" });
    const groupList = orchestrator.listWorkers({
      repoPath: repoDir,
      groupId: "grp-async-1",
    });
    expect(groupList.map((w) => w.agent_id)).toContain(agentId);

    const globalList = orchestrator.listWorkers({ repoPath: repoDir });
    expect(globalList.map((w) => w.agent_id)).not.toContain(agentId);

    await orchestrator.stopWorkers({ agentIds: [agentId] });
    const afterStopGroup = orchestrator.listWorkers({
      repoPath: repoDir,
      groupId: "grp-async-1",
    });
    expect(afterStopGroup.map((w) => w.agent_id)).not.toContain(agentId);
  });

  it("Layer 1 & 2: isolates multi-window sessions via session_bindings and deduplicates with swarm_wait", async () => {
    const { repoDir, orchestrator, server, token } = await startTestDaemon();

    // Spawn worker A and bind it to Codex session A
    const [wA] = await orchestrator.spawnBatch({
      repo_path: repoDir,
      tasks: [
        {
          provider: "agy",
          role: "worker-a",
          prompt: "SIMPLE_OK",
          workspace: "inherit",
          permission: "read-only",
        },
      ],
    });
    const agentA = wA!.agent_id!;

    // Run codex post-tool async hook directly against test daemon
    const postToolStdin = JSON.stringify({
      session_id: "codex-session-A",
      cwd: repoDir,
      tool_name: "mcp__cross-acp__swarm_spawn",
      tool_input: { repo_path: repoDir },
      tool_response: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              workers: [{ agent_id: agentA, status: "running", role: "worker-a" }],
            }),
          },
        ],
      },
    });

    const postToolRes = await runHookCommand(["codex", "post-tool"], {
      stdinText: postToolStdin,
      baseUrl: server.baseUrl,
      authToken: token,
      waitTimeoutSec: 15,
    });
    expect(postToolRes.exitCode).toBe(0);
    const parsedHook = JSON.parse(postToolRes.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(parsedHook.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
    expect(parsedHook.hookSpecificOutput?.additionalContext).toContain(
      "<cross_acp_notification>"
    );
    expect(parsedHook.hookSpecificOutput?.additionalContext).toContain(agentA);

    // Codex stop hook afterwards should see ZERO unread notifications (already drained atomically)
    const stopAfterDrain = await runHookCommand(["codex", "stop"], {
      stdinText: JSON.stringify({
        session_id: "codex-session-A",
        cwd: repoDir,
        stop_hook_active: false,
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    expect(stopAfterDrain.exitCode).toBe(0);
    expect(stopAfterDrain.stdout).toBe("");

    // Spawn worker B, bind to session A, and have Master call swarm_wait directly -> hook must NOT duplicate!
    const [wB] = await orchestrator.spawnBatch({
      repo_path: repoDir,
      tasks: [
        {
          provider: "agy",
          role: "worker-b",
          prompt: "SIMPLE_OK",
          workspace: "inherit",
          permission: "read-only",
        },
      ],
    });
    const agentB = wB!.agent_id!;
    orchestrator.bindSessionWorkers({
      sessionId: "codex-session-A",
      harness: "codex",
      agentIds: [agentB],
      repoPath: repoDir,
    });

    // Wait via Master (acks notification)
    const masterWait = await orchestrator.waitForWorkers({
      agentIds: [agentB],
      mode: "all",
      timeoutSec: 15,
    });
    expect(masterWait.reason).toBe("completed");

    // Now post-tool async hook finishes -> sees 0 unread -> outputs empty stdout!
    const dedupedHook = await runHookCommand(["codex", "post-tool"], {
      stdinText: JSON.stringify({
        session_id: "codex-session-A",
        cwd: repoDir,
        tool_name: "mcp__cross-acp__swarm_spawn",
        tool_response: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                workers: [{ agent_id: agentB, status: "running" }],
              }),
            },
          ],
        },
      }),
      baseUrl: server.baseUrl,
      authToken: token,
      waitTimeoutSec: 5,
    });
    expect(dedupedHook.exitCode).toBe(0);
    expect(dedupedHook.stdout).toBe("");

    // Multi-window isolation: worker C bound to session A must NOT leak to AGY or session B on same repo
    const [wC] = await orchestrator.spawnBatch({
      repo_path: repoDir,
      tasks: [
        {
          provider: "agy",
          role: "worker-c",
          prompt: "SIMPLE_OK",
          workspace: "inherit",
          permission: "read-only",
        },
      ],
    });
    const agentC = wC!.agent_id!;
    orchestrator.bindSessionWorkers({
      sessionId: "codex-session-A",
      harness: "codex",
      agentIds: [agentC],
      repoPath: repoDir,
    });
    await orchestrator.waitForWorkers({
      agentIds: [agentC],
      mode: "all",
      timeoutSec: 15,
      ackNotifications: false,
    });

    // AGY pre-invocation on the SAME repo does not steal Codex session A's worker
    const agyRes = await runHookCommand(["agy", "pre-invocation"], {
      stdinText: JSON.stringify({
        conversationId: "agy-conv-1",
        workspacePaths: [repoDir],
        cwd: repoDir,
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    expect(agyRes.exitCode).toBe(0);
    expect(JSON.parse(agyRes.stdout)).toEqual({});

    // Codex session B on the SAME repo also does not steal session A's worker
    const codexBRes = await runHookCommand(["codex", "user-prompt"], {
      stdinText: JSON.stringify({
        session_id: "codex-session-B",
        cwd: repoDir,
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    expect(codexBRes.exitCode).toBe(0);
    expect(codexBRes.stdout).toBe("");

    // Codex session A stop hook DOES receive worker C (and respects stop_hook_active guard)
    const codexAStopGuarded = await runHookCommand(["codex", "stop"], {
      stdinText: JSON.stringify({
        session_id: "codex-session-A",
        cwd: repoDir,
        stop_hook_active: true,
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    expect(codexAStopGuarded.stdout).toBe("");

    const codexAStop = await runHookCommand(["codex", "stop"], {
      stdinText: JSON.stringify({
        session_id: "codex-session-A",
        cwd: repoDir,
        stop_hook_active: false,
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    const stopJson = JSON.parse(codexAStop.stdout) as {
      decision?: string;
      reason?: string;
    };
    expect(stopJson.decision).toBe("block");
    expect(stopJson.reason).toContain(agentC);
  });

  it("Layer 2: AGY PreInvocation & Stop hooks follow Strategy A and Fail-Open when daemon or CLI binary is missing", async () => {
    const { repoDir, orchestrator, server, token } = await startTestDaemon();

    // Unbound worker (e.g. spawned from AGY) completes -> AGY pre-invocation injects systemMessage
    const [w1] = await orchestrator.spawnBatch({
      repo_path: repoDir,
      tasks: [
        {
          provider: "agy",
          role: "agy-advisor",
          prompt: "SIMPLE_OK",
          workspace: "inherit",
          permission: "read-only",
        },
      ],
    });
    await orchestrator.waitForWorkers({
      agentIds: [w1!.agent_id!],
      mode: "all",
      timeoutSec: 15,
      ackNotifications: false,
    });

    const preInv = await runHookCommand(["agy", "pre-invocation"], {
      stdinText: JSON.stringify({
        conversationId: "agy-conv-2",
        workspacePaths: [repoDir],
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    expect(preInv.exitCode).toBe(0);
    const preInvJson = JSON.parse(preInv.stdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    expect(preInvJson.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
      w1!.agent_id!
    );

    // AGY Stop hook respects USER_CANCELED without blocking
    const [w2] = await orchestrator.spawnBatch({
      repo_path: repoDir,
      tasks: [
        {
          provider: "agy",
          role: "agy-reviewer",
          prompt: "SIMPLE_OK",
          workspace: "inherit",
          permission: "read-only",
        },
      ],
    });
    await orchestrator.waitForWorkers({
      agentIds: [w2!.agent_id!],
      mode: "all",
      timeoutSec: 15,
      ackNotifications: false,
    });

    const canceledStop = await runHookCommand(["agy", "stop"], {
      stdinText: JSON.stringify({
        workspacePaths: [repoDir],
        terminationReason: "USER_CANCELED",
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    expect(JSON.parse(canceledStop.stdout)).toEqual({});

    // Normal NO_TOOL_CALL stop DOES receive unread notification
    const normalStop = await runHookCommand(["agy", "stop"], {
      stdinText: JSON.stringify({
        workspacePaths: [repoDir],
        terminationReason: "NO_TOOL_CALL",
      }),
      baseUrl: server.baseUrl,
      authToken: token,
    });
    const normalStopJson = JSON.parse(normalStop.stdout) as {
      decision?: string;
      reason?: string;
    };
    expect(normalStopJson.decision).toBe("continue");
    expect(normalStopJson.reason).toContain(w2!.agent_id!);

    // Fail-Open when daemon is unreachable (bad port)
    const offlineAgy = await runHookCommand(["agy", "pre-invocation"], {
      stdinText: JSON.stringify({ workspacePaths: [repoDir] }),
      baseUrl: "http://127.0.0.1:1",
      authToken: "dummy",
      shortTimeoutMs: 150,
    });
    expect(offlineAgy.exitCode).toBe(0);
    expect(JSON.parse(offlineAgy.stdout)).toEqual({});

    const offlineCodex = await runHookCommand(["codex", "stop"], {
      stdinText: JSON.stringify({ session_id: "s1", cwd: repoDir }),
      baseUrl: "http://127.0.0.1:1",
      authToken: "dummy",
      shortTimeoutMs: 150,
    });
    expect(offlineCodex.exitCode).toBe(0);
    expect(offlineCodex.stdout).toBe("");

    // Fail-Open shell wrapper when cross-acp CLI binary has been uninstalled!
    const missingCliPath = "/tmp/nonexistent-cross-acp-deleted-bin-xyz.js";
    const agyCmd = buildFailOpenHookCommand({
      nodePath: process.execPath,
      cliEntryPath: missingCliPath,
      harness: "agy",
      event: "pre-invocation",
    });
    const agyShellOut = execFileSync("sh", ["-c", agyCmd], {
      encoding: "utf8",
    });
    expect(JSON.parse(agyShellOut)).toEqual({});

    const codexCmd = buildFailOpenHookCommand({
      nodePath: process.execPath,
      cliEntryPath: missingCliPath,
      harness: "codex",
      event: "stop",
    });
    const codexShellOut = execFileSync("sh", ["-c", codexCmd], {
      encoding: "utf8",
    });
    expect(codexShellOut).toBe("");
  });

  it("Layer 2: init installs Fail-Open hooks by default, preserves user hooks, and uninit cleanly removes (--hooks-only & full)", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-hooks-home-"));
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-hooks-app-"));
    cleanupDirs.push(fakeHome, appHome);
    const appPaths = getAppPaths(appHome);

    // Seed pre-existing user hooks in Codex & Claude settings to verify surgical preservation
    const codexHooksPath = path.join(fakeHome, ".codex", "hooks.json");
    fs.mkdirSync(path.dirname(codexHooksPath), { recursive: true });
    fs.writeFileSync(
      codexHooksPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [{ type: "command", command: "echo user-codex-stop" }],
              },
            ],
          },
        },
        null,
        2
      )
    );

    const claudeSettingsPath = path.join(fakeHome, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify(
        {
          model: "claude-sonnet-4-6",
          hooks: {
            PostToolUse: [
              {
                matcher: "Edit",
                hooks: [{ type: "command", command: "echo user-prettier" }],
              },
            ],
          },
        },
        null,
        2
      )
    );

    // Run init twice (idempotent check) with default hooks: true
    for (let i = 0; i < 2; i++) {
      initHarnesses({
        targets: ["agy", "claude", "codex", "pi"],
        userHomeDir: fakeHome,
        env: {},
        appPaths,
        nodePath: "/usr/local/bin/node",
        cliEntryPath: "/opt/cross-acp/dist/cli/bin.js",
      });
    }

    // Verify AGY plugin hooks.json
    const agyHooksPath = path.join(
      fakeHome,
      ".gemini",
      "config",
      "plugins",
      "cross-acp",
      "hooks.json"
    );
    expect(fs.existsSync(agyHooksPath)).toBe(true);
    const agyHooks = JSON.parse(fs.readFileSync(agyHooksPath, "utf8")) as Record<
      string,
      { PreInvocation: Array<{ command: string }>; Stop: Array<{ command: string }> }
    >;
    expect(
      agyHooks["cross-acp-notifications"]?.PreInvocation[0]?.command
    ).toContain(CROSS_ACP_HOOK_MARKER);
    expect(agyHooks["cross-acp-notifications"]?.Stop[0]?.command).toContain(
      "printf '{}'"
    );

    // Verify Codex hooks.json preserved user Stop hook and added cross-acp hooks without duplicating
    const codexHooks = JSON.parse(fs.readFileSync(codexHooksPath, "utf8")) as {
      hooks: {
        PostToolUse: Array<{ matcher?: string; hooks: Array<{ async?: boolean; command: string }> }>;
        Stop: Array<{ hooks: Array<{ command: string }> }>;
        UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    expect(codexHooks.hooks.PostToolUse).toHaveLength(1);
    expect(codexHooks.hooks.PostToolUse[0]?.hooks[0]?.async).toBe(true);
    expect(codexHooks.hooks.Stop).toHaveLength(2);
    expect(codexHooks.hooks.Stop[0]?.hooks[0]?.command).toBe(
      "echo user-codex-stop"
    );
    expect(codexHooks.hooks.UserPromptSubmit).toHaveLength(1);

    // Verify Claude settings.json preserved user Edit hook & model
    const claudeSettings = JSON.parse(
      fs.readFileSync(claudeSettingsPath, "utf8")
    ) as {
      model: string;
      hooks: {
        PostToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
        Stop: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    expect(claudeSettings.model).toBe("claude-sonnet-4-6");
    expect(claudeSettings.hooks.PostToolUse).toHaveLength(2);
    expect(claudeSettings.hooks.PostToolUse[0]?.matcher).toBe("Edit");

    // Step A: uninit --hooks-only removes ONLY cross-acp hooks, keeps MCP & user hooks
    uninitHarnesses({
      targets: ["agy", "claude", "codex", "pi"],
      hooksOnly: true,
      userHomeDir: fakeHome,
      env: {},
    });
    expect(fs.existsSync(agyHooksPath)).toBe(false);
    expect(
      fs.existsSync(
        path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp", "plugin.json")
      )
    ).toBe(true);

    const codexAfterHooksUninit = JSON.parse(
      fs.readFileSync(codexHooksPath, "utf8")
    ) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    expect(codexAfterHooksUninit.hooks.PostToolUse).toBeUndefined();
    expect(codexAfterHooksUninit.hooks.Stop).toHaveLength(1);
    expect(codexAfterHooksUninit.hooks.Stop[0]?.hooks[0]?.command).toBe(
      "echo user-codex-stop"
    );

    const claudeAfterHooksUninit = JSON.parse(
      fs.readFileSync(claudeSettingsPath, "utf8")
    ) as {
      hooks: Record<string, Array<{ matcher?: string }>>;
      permissions?: { allow?: string[] };
    };
    expect(claudeAfterHooksUninit.hooks.PostToolUse).toHaveLength(1);
    expect(claudeAfterHooksUninit.hooks.PostToolUse[0]?.matcher).toBe("Edit");
    expect(claudeAfterHooksUninit.hooks.Stop).toBeUndefined();
    expect(claudeAfterHooksUninit.permissions?.allow?.length).toBeGreaterThan(0);

    // Step B: full uninit removes MCP, skills, plugin bundle, and allowlists while keeping user configs
    uninitHarnesses({
      targets: ["agy", "claude", "codex", "pi"],
      hooksOnly: false,
      userHomeDir: fakeHome,
      env: {},
    });
    expect(
      fs.existsSync(
        path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp")
      )
    ).toBe(false);
    const codexTomlAfter = fs.readFileSync(
      path.join(fakeHome, ".codex", "config.toml"),
      "utf8"
    );
    expect(codexTomlAfter).not.toContain("[mcp_servers.cross-acp]");
    const claudeJsonAfter = JSON.parse(
      fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8")
    ) as { mcpServers?: Record<string, unknown> };
    expect(claudeJsonAfter.mcpServers?.["cross-acp"]).toBeUndefined();
    const claudeSettingsAfter = JSON.parse(
      fs.readFileSync(claudeSettingsPath, "utf8")
    ) as { model: string; permissions?: { allow?: string[] } };
    expect(claudeSettingsAfter.model).toBe("claude-sonnet-4-6");
    expect(claudeSettingsAfter.permissions?.allow).toEqual([]);
  });

  it("Layer 3: supports MCP Tasks (SEP-1686) on swarm_wait and opt-in Claude Code Channel SSE push", async () => {
    process.env.CROSS_ACP_CLAUDE_CHANNEL = "1";
    const { repoDir, token, server } = await startTestDaemon();
    const mcpUrl = `${server.baseUrl}/mcp`;

    // 1. Initialize MCP session -> advertises both tasks and experimental claude/channel
    const initRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "claude-code-test", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.sessionId!;
    const caps = (
      initRes.json.result as {
        capabilities?: {
          tasks?: unknown;
          experimental?: Record<string, unknown>;
        };
      }
    ).capabilities;
    expect(caps?.tasks).toBeTruthy();
    expect(caps?.experimental?.["claude/channel"]).toEqual({});

    // 2. Open standalone GET /mcp SSE stream to receive real-time channel push
    const sseAbort = new AbortController();
    const receivedNotifications: Array<Record<string, unknown>> = [];
    const ssePromise = (async () => {
      const res = await fetch(mcpUrl, {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${token}`,
          "mcp-session-id": sid,
        },
        signal: sseAbort.signal,
      });
      if (!res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("data:")) {
            const data = line.slice(5).trim();
            if (data) {
              receivedNotifications.push(
                JSON.parse(data) as Record<string, unknown>
              );
            }
          }
        }
      }
    })().catch(() => undefined);

    // Give GET /mcp SSE a moment to attach before spawning
    await new Promise((r) => setTimeout(r, 80));

    // 3. Spawn worker
    const spawnRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "swarm_spawn",
          arguments: {
            repo_path: repoDir,
            tasks: [
              {
                provider: "agy",
                role: "task-worker",
                prompt: "SIMPLE_OK",
                workspace: "inherit",
                permission: "read-only",
              },
            ],
          },
        },
      },
      sid
    );
    const spawned = parseToolContent(spawnRes.json) as {
      workers: Array<{ agent_id: string }>;
    };
    const agentId = spawned.workers[0]!.agent_id;

    // 4. Call swarm_wait WITH MCP Tasks augmentation (`task: { ttl: 60000 }`)
    const taskCallRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "swarm_wait",
          arguments: {
            agent_ids: [agentId],
            mode: "all",
            timeout_sec: 15,
          },
          task: { ttl: 60000 },
        },
      },
      sid
    );
    const createdTask = (
      taskCallRes.json.result as { task?: { taskId: string; status: string } }
    ).task;
    expect(createdTask?.taskId).toBeTruthy();

    // 5. Poll tasks/get until completed, then fetch tasks/result
    let taskStatus = createdTask!.status;
    for (let attempt = 0; attempt < 40 && taskStatus === "working"; attempt++) {
      await new Promise((r) => setTimeout(r, 100));
      const getRes = await mcpPost(
        mcpUrl,
        token,
        {
          jsonrpc: "2.0",
          id: 100 + attempt,
          method: "tasks/get",
          params: { taskId: createdTask!.taskId },
        },
        sid
      );
      taskStatus = (getRes.json.result as { status: string }).status;
    }
    expect(taskStatus).toBe("completed");

    const resultRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 200,
        method: "tasks/result",
        params: { taskId: createdTask!.taskId },
      },
      sid
    );
    const waitPayload = parseToolContent(resultRes.json) as {
      reason: string;
      workers: Array<{ agent_id: string; status: string }>;
    };
    expect(waitPayload.reason).toBe("completed");
    expect(waitPayload.workers[0]?.agent_id).toBe(agentId);
    expect(waitPayload.workers[0]?.status).toBe("idle");

    // 6. Verify real-time notifications/claude/channel arrived over SSE!
    await new Promise((r) => setTimeout(r, 100));
    sseAbort.abort();
    await ssePromise;

    const channelMsg = receivedNotifications.find(
      (n) => n.method === "notifications/claude/channel"
    ) as { params?: { content?: string; meta?: { agent_id?: string } } } | undefined;
    expect(channelMsg).toBeTruthy();
    expect(channelMsg?.params?.meta?.agent_id).toBe(agentId);
    expect(channelMsg?.params?.content).toContain("<cross_acp_notification>");
  });

  it("extracts agent IDs from both swarm_spawn and swarm_reply PostToolUse payloads", () => {
    expect(
      extractSpawnedOrResumedAgentIds({
        tool_name: "mcp__cross-acp__swarm_spawn",
        tool_response: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                workers: [
                  { agent_id: "wkr_1", status: "running" },
                  { agent_id: "wkr_err", status: "error" },
                ],
              }),
            },
          ],
        },
      })
    ).toEqual(["wkr_1"]);

    expect(
      extractSpawnedOrResumedAgentIds({
        tool_name: "mcp__cross-acp__swarm_reply",
        tool_input: { agent_id: "wkr_2", message: "continue" },
        tool_response: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                agent_id: "wkr_2",
                status: "running",
                action: "message_sent",
              }),
            },
          ],
        },
      })
    ).toEqual(["wkr_2"]);
  });
});
