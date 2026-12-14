import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { initHarnesses, parseInitTargets } from "../src/cli/init.js";
import { CROSS_ACP_MCP_TOOLS } from "../src/mcp/server.js";
import {
  buildForkHandoff,
  INLINE_MCP_BYTE_BUDGET,
  listSessionQueries,
  resolveQueryIndex,
} from "../src/core/context-handoff.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { TranscriptReader } from "../src/core/transcript-reader.js";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-fork-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "README.md"), "# Fork Repo\n", "utf8");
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

describe("Multi-harness Session Fork, Query Slicing, & cross-acp init", () => {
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

  it("parses agy, claude, codex, and branched pi transcripts cleanly", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-fakehome-"));
    const handoffDir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-handoffs-"));
    cleanupDirs.push(fakeHome, handoffDir);

    // 1. AGY fixture (with <USER_REQUEST>, double-encoded tool args, and transcript_full.jsonl upgrade)
    const agyId = "222d152f-5e32-4938-9443-5eb6b5d74b7b";
    const agyLogsDir = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      agyId,
      ".system_generated",
      "logs"
    );
    fs.mkdirSync(agyLogsDir, { recursive: true });
    const agyCompact = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-02T07:00:00Z",
        content:
          "<USER_REQUEST>\nDesign cache layer for auth tokens\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time...\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-02T07:00:05Z",
        model: "gemini-4-carbon-medium",
        thinking: "Secret internal thinking should never leak",
        tool_calls: [
          {
            name: "edit_file",
            args: { Path: JSON.stringify("/repo/src/auth-cache.ts") },
          },
          {
            name: "run_command",
            args: { CommandLine: JSON.stringify("pnpm test auth") },
          },
        ],
        content: "Truncated preview...",
        truncated_fields: ["content"],
      }),
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-02T07:05:00Z",
        content: "<USER_REQUEST>\nAdd TTL eviction\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-02T07:05:10Z",
        content: "Added 5-minute TTL eviction to AuthCache.",
      }),
      JSON.stringify({
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-02T07:10:00Z",
        content: "<USER_REQUEST>\nWait, rewrite everything in Rust (bad turn)\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-02T07:10:10Z",
        content: "Started Rust rewrite...",
      }),
    ].join("\n");
    const agyFull = [
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Full un-truncated architecture plan for AuthCache!",
      }),
    ].join("\n");
    fs.writeFileSync(path.join(agyLogsDir, "transcript.jsonl"), `${agyCompact}\n`);
    fs.writeFileSync(path.join(agyLogsDir, "transcript_full.jsonl"), `${agyFull}\n`);

    // 2. Claude Code fixture
    const claudeId = "88888888-1111-4222-8333-444444444444";
    const claudeProjDir = path.join(fakeHome, ".claude", "projects", "-Users-demo-repo");
    fs.mkdirSync(claudeProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProjDir, `${claudeId}.jsonl`),
      [
        JSON.stringify({
          type: "user",
          cwd: "/Users/demo/repo",
          timestamp: "2026-12-02T08:00:00Z",
          message: { role: "user", content: [{ type: "text", text: "Fix login race condition" }] },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          message: { role: "user", content: "Sidechain noise" },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", content: "raw tool output" }] },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-02T08:00:10Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "text", text: "Fixed mutex lock in login.ts." },
              { type: "tool_use", name: "Edit", input: { file_path: "/Users/demo/repo/login.ts" } },
            ],
          },
        }),
      ].join("\n") + "\n"
    );

    // 3. Codex fixture
    const codexId = "019dd6ba-2681-7bf0-b051-141b0cbcbb27";
    const codexDayDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "02");
    fs.mkdirSync(codexDayDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "session_index.jsonl"),
      JSON.stringify({ id: codexId, thread_name: "Codex Rate Limiter" }) + "\n"
    );
    fs.writeFileSync(
      path.join(codexDayDir, `rollout-2026-12-02T09-00-00-${codexId}.jsonl`),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: codexId, cwd: "/Users/demo/repo" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<environment_context>\ncwd\n</environment_context>\n## My request for Codex:\nImplement token bucket rate limiter",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Implement token bucket rate limiter" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "apply_patch",
            arguments: "*** Begin Patch\n*** Update File: src/limiter.ts\n*** End Patch",
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Implemented token bucket in src/limiter.ts." }],
          },
        }),
      ].join("\n") + "\n"
    );

    // 4. Pi fixture with abandoned branch in tree
    const piId = "pi-sess-9999";
    const piDir = path.join(fakeHome, ".pi", "agent", "sessions", "--Users-demo-repo--");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, `2026-12-02_${piId}.jsonl`),
      [
        JSON.stringify({ type: "session", id: piId, cwd: "/Users/demo/repo" }),
        JSON.stringify({ type: "session_info", id: "info1", parentId: null, name: "Pi Parser Refactor" }),
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: "info1",
          timestamp: "2026-12-02T10:00:00Z",
          message: { role: "user", content: "Refactor parser" },
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: "2026-12-02T10:00:05Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4",
            content: [{ type: "text", text: "Refactored base parser." }],
          },
        }),
        // Abandoned branch off m2:
        JSON.stringify({
          type: "message",
          id: "abandoned_u",
          parentId: "m2",
          message: { role: "user", content: "ABANDONED_BRANCH_QUERY" },
        }),
        JSON.stringify({
          type: "message",
          id: "abandoned_a",
          parentId: "abandoned_u",
          message: { role: "assistant", content: "ABANDONED_BRANCH_REPLY" },
        }),
        // Active branch off m2:
        JSON.stringify({
          type: "message",
          id: "m3",
          parentId: "m2",
          timestamp: "2026-12-02T10:02:00Z",
          message: { role: "user", content: "Add streaming support" },
        }),
        JSON.stringify({
          type: "message",
          id: "m4",
          parentId: "m3",
          timestamp: "2026-12-02T10:02:10Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Streaming support added cleanly." }],
          },
        }),
      ].join("\n") + "\n"
    );

    const reader = new TranscriptReader({ homeDir: fakeHome, env: {} });

    // Verify AGY parsing + prefix match + full transcript upgrade + negative/positive slicing
    const agySession = reader.readSession("222d152f");
    expect(agySession.source).toBe("agy");
    expect(agySession.turns).toHaveLength(3);
    expect(agySession.turns[0]!.userText).toBe("Design cache layer for auth tokens");
    expect(agySession.turns[0]!.assistantText).toBe(
      "Full un-truncated architecture plan for AuthCache!"
    );
    expect(agySession.turns[0]!.assistantText).not.toContain("Secret internal thinking");
    expect(agySession.turns[0]!.filesModified).toEqual(["/repo/src/auth-cache.ts"]);
    expect(agySession.turns[0]!.commandsRun).toEqual(["pnpm test auth"]);

    // Verify query_index resolution math (-1, -2, +2, out-of-range)
    expect(resolveQueryIndex(3, undefined)).toBe(3);
    expect(resolveQueryIndex(3, -1)).toBe(3);
    expect(resolveQueryIndex(3, -2)).toBe(2);
    expect(resolveQueryIndex(3, -3)).toBe(1);
    expect(resolveQueryIndex(3, 2)).toBe(2);
    expect(() => resolveQueryIndex(3, 0)).toThrow(/non-zero integer/);
    expect(() => resolveQueryIndex(3, 4)).toThrow(/out of range/);
    expect(() => resolveQueryIndex(3, -4)).toThrow(/out of range/);

    // Fork AGY at -2 (drops turn #3 "rewrite in Rust")
    const forkMinus2 = buildForkHandoff(agySession, {
      queryIndex: -2,
      handoffDir,
    });
    expect(forkMinus2.resolved_query_index).toBe(2);
    expect(forkMinus2.handoff_markdown).toContain("Add TTL eviction");
    expect(forkMinus2.handoff_markdown).not.toContain("Rust");

    // Verify query list (#1..#3 with negative_index -3..-1)
    const qList = listSessionQueries(agySession);
    expect(qList.queries.map((q) => [q.query_index, q.negative_index])).toEqual([
      [1, -3],
      [2, -2],
      [3, -1],
    ]);

    // Verify Claude parsing
    const claudeSession = reader.readSession(claudeId);
    expect(claudeSession.source).toBe("claude");
    expect(claudeSession.turns).toHaveLength(1);
    expect(claudeSession.turns[0]!.userText).toBe("Fix login race condition");
    expect(claudeSession.turns[0]!.filesModified).toEqual(["/Users/demo/repo/login.ts"]);

    // Verify Codex parsing (deduped user message + custom title + apply_patch file)
    const codexSession = reader.readSession(codexId);
    expect(codexSession.source).toBe("codex");
    expect(codexSession.title).toBe("Codex Rate Limiter");
    expect(codexSession.turns).toHaveLength(1);
    expect(codexSession.turns[0]!.userText).toBe("Implement token bucket rate limiter");
    expect(codexSession.turns[0]!.filesModified).toEqual(["src/limiter.ts"]);

    // Verify Pi active branch walking (abandoned branch excluded!)
    const piSession = reader.readSession(piId);
    expect(piSession.source).toBe("pi");
    expect(piSession.title).toBe("Pi Parser Refactor");
    expect(piSession.turns).toHaveLength(2);
    expect(piSession.turns.map((t) => t.userText)).toEqual([
      "Refactor parser",
      "Add streaming support",
    ]);
    expect(JSON.stringify(piSession.turns)).not.toContain("ABANDONED_BRANCH");

    // Verify listRecentSessions discovers all 4 harnesses
    const recent = reader.listRecentSessions({ limit: 10 });
    expect(new Set(recent.map((r) => r.source))).toEqual(
      new Set(["agy", "claude", "codex", "pi"])
    );
  });

  it("enforces <= 7.5KB inline MCP budget on large sessions while writing full lossless handoff file", () => {
    const handoffDir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-large-handoff-"));
    cleanupDirs.push(handoffDir);

    const turns = Array.from({ length: 18 }, (_, i) => ({
      index: i + 1,
      userText: `Query #${i + 1}: ${i === 0 ? "ANCHOR_INITIAL_GOAL" : `Step detail ${i + 1}`} ${"x".repeat(400)}`,
      assistantText: `Reply #${i + 1}: ${i === 17 ? "LATEST_BOUNDARY_CONCLUSION" : `Analysis ${i + 1}`} ${"y".repeat(1200)}`,
      filesModified: [`/repo/src/mod_${i + 1}.ts`],
      commandsRun: [`pnpm test mod_${i + 1}`],
    }));

    const res = buildForkHandoff(
      {
        conversationId: "large-conv-001",
        source: "agy",
        title: "Large Architecture Session",
        cwd: "/repo",
        transcriptPath: "/tmp/fake.jsonl",
        updatedAt: new Date().toISOString(),
        turns,
      },
      { queryIndex: -1, handoffDir }
    );

    expect(res.inline_complete).toBe(false);
    expect(res.has_more_in_file).toBe(true);
    expect(Buffer.byteLength(res.handoff_markdown, "utf8")).toBeLessThanOrEqual(
      INLINE_MCP_BYTE_BUDGET
    );
    // Both #1 anchor and #18 latest boundary must survive in both inline and full handoff
    expect(res.handoff_markdown).toContain("ANCHOR_INITIAL_GOAL");
    expect(res.handoff_markdown).toContain("LATEST_BOUNDARY_CONCLUSION");

    const diskContent = fs.readFileSync(res.handoff_file, "utf8");
    expect(diskContent).toBe(res.full_handoff_markdown);
    expect(diskContent.length).toBeGreaterThan(res.handoff_markdown.length);
  });

  it("idempotently initializes and updates agy, claude, codex, and pi without clobbering user configs", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-init-home-"));
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-init-app-"));
    cleanupDirs.push(fakeHome, appHome);

    // Seed pre-existing user configurations to verify non-destructive merge & dedupe
    const agyTopMcp = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(agyTopMcp), { recursive: true });
    fs.writeFileSync(
      agyTopMcp,
      JSON.stringify(
        {
          mcpServers: {
            "keep-me": { url: "http://127.0.0.1:9999/mcp" },
            "cross-acp": { url: "http://127.0.0.1:4789/old-duplicate" },
          },
        },
        null,
        2
      )
    );

    const agyGlobalConfig = path.join(fakeHome, ".gemini", "config", "config.json");
    fs.writeFileSync(
      agyGlobalConfig,
      JSON.stringify(
        {
          userSettings: {
            theme: "dark",
            globalPermissionGrants: {
              allow: ["command(git status)"],
              deny: ["command(rm -rf)"],
            },
          },
        },
        null,
        2
      )
    );

    const agyCliSettings = path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json");
    fs.mkdirSync(path.dirname(agyCliSettings), { recursive: true });
    fs.writeFileSync(
      agyCliSettings,
      JSON.stringify(
        {
          permissions: {
            allow: ["command(ls)"],
          },
        },
        null,
        2
      )
    );

    const claudeJson = path.join(fakeHome, ".claude.json");
    fs.writeFileSync(
      claudeJson,
      JSON.stringify(
        {
          oauthAccount: "user@example.com",
          mcpServers: { github: { command: "gh-mcp" } },
        },
        null,
        2
      )
    );

    const claudeSettings = path.join(fakeHome, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(
      claudeSettings,
      JSON.stringify(
        {
          model: "claude-sonnet-4-6",
          permissions: {
            allow: ["Bash(git status)"],
          },
        },
        null,
        2
      )
    );

    const codexToml = path.join(fakeHome, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(codexToml), { recursive: true });
    fs.writeFileSync(
      codexToml,
      [
        `model = "gpt-5-codex"`,
        ``,
        `[mcp_servers.other]`,
        `command = "other-mcp"`,
        ``,
        `[mcp_servers.cross-acp]`,
        `command = "stale-command"`,
        ``,
        `[mcp_servers.cross-acp.env]`,
        `OLD = "1"`,
        ``,
      ].join("\n")
    );

    const piMcp = path.join(fakeHome, ".pi", "agent", "mcp.json");
    fs.mkdirSync(path.dirname(piMcp), { recursive: true });
    fs.writeFileSync(
      piMcp,
      JSON.stringify({ mcpServers: { existing: { url: "https://example.com/mcp" } } }, null, 2)
    );

    // Seed stale cross-acp managed /fork & /t3-fork artifacts across all 4 harnesses to verify cleanup
    const staleCrossAcpFiles = [
      path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp", "skills", "fork", "SKILL.md"),
      path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp", "skills", "t3-fork", "SKILL.md"),
      path.join(fakeHome, ".claude", "commands", "fork.md"),
      path.join(fakeHome, ".claude", "commands", "t3-fork.md"),
      path.join(fakeHome, ".claude", "skills", "fork", "SKILL.md"),
      path.join(fakeHome, ".claude", "skills", "t3-fork", "SKILL.md"),
      path.join(fakeHome, ".codex", "prompts", "fork.md"),
      path.join(fakeHome, ".codex", "prompts", "t3-fork.md"),
      path.join(fakeHome, ".codex", "skills", "fork", "SKILL.md"),
      path.join(fakeHome, ".codex", "skills", "t3-fork", "SKILL.md"),
      path.join(fakeHome, ".pi", "agent", "prompts", "fork.md"),
      path.join(fakeHome, ".pi", "agent", "prompts", "t3-fork.md"),
      path.join(fakeHome, ".pi", "agent", "skills", "fork", "SKILL.md"),
      path.join(fakeHome, ".pi", "agent", "skills", "t3-fork", "SKILL.md"),
    ];
    for (const stalePath of staleCrossAcpFiles) {
      fs.mkdirSync(path.dirname(stalePath), { recursive: true });
      fs.writeFileSync(
        stalePath,
        "Use the `session_fork` MCP tool from `cross-acp` to fork.\n",
        "utf8"
      );
    }

    const appPaths = getAppPaths(appHome);
    const targets = parseInitTargets(["all"]);
    expect(targets).toEqual(["agy", "claude", "codex", "pi"]);

    // Run 1
    initHarnesses({
      targets,
      userHomeDir: fakeHome,
      env: {},
      appPaths,
      nodePath: "/usr/local/bin/node",
      cliEntryPath: "/opt/cross-acp/dist/cli/bin.js",
    });

    // Run 2 (idempotent update check)
    const snapshotCodexAfterRun1 = fs.readFileSync(codexToml, "utf8");
    initHarnesses({
      targets,
      userHomeDir: fakeHome,
      env: {},
      appPaths,
      nodePath: "/usr/local/bin/node",
      cliEntryPath: "/opt/cross-acp/dist/cli/bin.js",
    });
    const snapshotCodexAfterRun2 = fs.readFileSync(codexToml, "utf8");
    expect(snapshotCodexAfterRun2).toBe(snapshotCodexAfterRun1);

    // Verify AGY plugin bundle installs /xfork + cross-acp-swarm, removes retired /fork & /t3-fork, and cleans top-level duplicate
    expect(
      fs.existsSync(
        path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp", "plugin.json")
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          fakeHome,
          ".gemini",
          "config",
          "plugins",
          "cross-acp",
          "skills",
          "xfork",
          "SKILL.md"
        )
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp", "skills", "fork")
      )
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(fakeHome, ".gemini", "config", "plugins", "cross-acp", "skills", "t3-fork")
      )
    ).toBe(false);
    const updatedAgyTop = JSON.parse(fs.readFileSync(agyTopMcp, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(updatedAgyTop.mcpServers["keep-me"]).toBeTruthy();
    expect(updatedAgyTop.mcpServers["cross-acp"]).toBeUndefined();

    // Verify AGY auto-approve allowlists (global config + agy CLI settings), preserving user entries and deduplicating
    const updatedAgyGlobal = JSON.parse(fs.readFileSync(agyGlobalConfig, "utf8")) as {
      userSettings: {
        theme: string;
        globalPermissionGrants: { allow: string[]; deny: string[] };
      };
    };
    expect(updatedAgyGlobal.userSettings.theme).toBe("dark");
    expect(updatedAgyGlobal.userSettings.globalPermissionGrants.deny).toEqual([
      "command(rm -rf)",
    ]);
    expect(updatedAgyGlobal.userSettings.globalPermissionGrants.allow).toContain(
      "command(git status)"
    );
    for (const tool of CROSS_ACP_MCP_TOOLS) {
      expect(updatedAgyGlobal.userSettings.globalPermissionGrants.allow).toContain(
        `mcp(cross-acp_cross-acp/${tool})`
      );
    }
    expect(updatedAgyGlobal.userSettings.globalPermissionGrants.allow).toHaveLength(
      1 + CROSS_ACP_MCP_TOOLS.length
    );

    const updatedAgyCli = JSON.parse(fs.readFileSync(agyCliSettings, "utf8")) as {
      permissions: { allow: string[] };
    };
    expect(updatedAgyCli.permissions.allow).toContain("command(ls)");
    for (const tool of CROSS_ACP_MCP_TOOLS) {
      expect(updatedAgyCli.permissions.allow).toContain(
        `mcp(cross-acp_cross-acp/${tool})`
      );
    }
    expect(updatedAgyCli.permissions.allow).toHaveLength(
      1 + CROSS_ACP_MCP_TOOLS.length
    );

    // Verify Claude Code config preserved user fields + installed skills/xfork + auto-approve allowlist (removed retired /fork, /t3-fork & commands/*)
    const updatedClaude = JSON.parse(fs.readFileSync(claudeJson, "utf8")) as {
      oauthAccount: string;
      mcpServers: Record<string, unknown>;
    };
    expect(updatedClaude.oauthAccount).toBe("user@example.com");
    expect(updatedClaude.mcpServers.github).toBeTruthy();
    expect(updatedClaude.mcpServers["cross-acp"]).toBeTruthy();
    expect(fs.existsSync(path.join(fakeHome, ".claude", "commands", "fork.md"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".claude", "commands", "t3-fork.md"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".claude", "skills", "fork"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".claude", "skills", "t3-fork"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".claude", "skills", "xfork", "SKILL.md"))).toBe(
      true
    );
    expect(
      fs.existsSync(path.join(fakeHome, ".claude", "skills", "cross-acp-swarm", "SKILL.md"))
    ).toBe(true);

    const updatedClaudeSettings = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as {
      model: string;
      permissions: { allow: string[] };
    };
    expect(updatedClaudeSettings.model).toBe("claude-sonnet-4-6");
    expect(updatedClaudeSettings.permissions.allow).toContain("Bash(git status)");
    for (const tool of CROSS_ACP_MCP_TOOLS) {
      expect(updatedClaudeSettings.permissions.allow).toContain(
        `mcp__cross-acp__${tool}`
      );
    }
    expect(updatedClaudeSettings.permissions.allow).toHaveLength(
      1 + CROSS_ACP_MCP_TOOLS.length
    );

    // Verify Codex config preserved model & other MCP server, replaced stale cross-acp, set auto approval,
    // installed skills/xfork & cross-acp-swarm, and removed retired /fork, /t3-fork & deprecated prompts/*
    expect(snapshotCodexAfterRun2).toContain(`model = "gpt-5-codex"`);
    expect(snapshotCodexAfterRun2).toContain(`[mcp_servers.other]`);
    expect(snapshotCodexAfterRun2).not.toContain(`stale-command`);
    expect(snapshotCodexAfterRun2).toContain(`[mcp_servers.cross-acp]`);
    expect(snapshotCodexAfterRun2).toContain(`default_tools_approval_mode = "auto"`);
    expect(fs.existsSync(path.join(fakeHome, ".codex", "prompts", "fork.md"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".codex", "prompts", "t3-fork.md"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".codex", "skills", "fork"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".codex", "skills", "t3-fork"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".codex", "skills", "xfork", "SKILL.md"))).toBe(
      true
    );
    expect(
      fs.existsSync(path.join(fakeHome, ".codex", "skills", "cross-acp-swarm", "SKILL.md"))
    ).toBe(true);

    // Verify Pi mcp.json + prompts/xfork.md + skills/xfork (removed retired /fork & /t3-fork)
    const updatedPi = JSON.parse(fs.readFileSync(piMcp, "utf8")) as {
      mcpServers: Record<string, { exposure?: string }>;
    };
    expect(updatedPi.mcpServers.existing).toBeTruthy();
    expect(updatedPi.mcpServers["cross-acp"]?.exposure).toBe("direct");
    expect(fs.existsSync(path.join(fakeHome, ".pi", "agent", "prompts", "fork.md"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".pi", "agent", "prompts", "t3-fork.md"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".pi", "agent", "skills", "fork"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".pi", "agent", "skills", "t3-fork"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".pi", "agent", "prompts", "xfork.md"))).toBe(
      true
    );
    expect(
      fs.existsSync(path.join(fakeHome, ".pi", "agent", "skills", "xfork", "SKILL.md"))
    ).toBe(true);

    // Verify user-authored custom fork.md without cross-acp markers is NOT deleted during cleanup
    const customUserFork = path.join(fakeHome, ".codex", "prompts", "fork.md");
    fs.mkdirSync(path.dirname(customUserFork), { recursive: true });
    fs.writeFileSync(customUserFork, "# My personal custom fork note\n", "utf8");
    initHarnesses({
      targets: ["codex"],
      userHomeDir: fakeHome,
      env: {},
      appPaths,
      nodePath: "/usr/local/bin/node",
      cliEntryPath: "/opt/cross-acp/dist/cli/bin.js",
    });
    expect(fs.existsSync(customUserFork)).toBe(true);

    // Verify autoApprove: false + hooks: false opt-out skips writing permission allowlists, hooks & Codex approval mode
    const optOutHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-init-optout-"));
    cleanupDirs.push(optOutHome);
    initHarnesses({
      targets,
      autoApprove: false,
      hooks: false,
      userHomeDir: optOutHome,
      env: {},
      appPaths,
      nodePath: "/usr/local/bin/node",
      cliEntryPath: "/opt/cross-acp/dist/cli/bin.js",
    });
    expect(
      fs.existsSync(path.join(optOutHome, ".gemini", "config", "config.json"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(optOutHome, ".gemini", "antigravity-cli", "settings.json"))
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(optOutHome, ".gemini", "config", "plugins", "cross-acp", "hooks.json")
      )
    ).toBe(false);
    expect(
      fs.existsSync(path.join(optOutHome, ".claude", "settings.json"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(optOutHome, ".codex", "hooks.json"))
    ).toBe(false);
    const optOutCodex = fs.readFileSync(
      path.join(optOutHome, ".codex", "config.toml"),
      "utf8"
    );
    expect(optOutCodex).not.toContain("default_tools_approval_mode");
  });

  it("serves session_query + session_fork MCP tools, /xfork MCP prompt, portable_context spawn fork, and native_fork spawn", async () => {
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-e2e-fork-app-"));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-e2e-fork-home-"));
    const handoffDir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-e2e-handoffs-"));
    const repoDir = createTempGitRepo();
    cleanupDirs.push(appHome, fakeHome, handoffDir, repoDir);

    // Seed an AGY conversation with 3 turns
    const agyConvId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const agyLogsDir = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      agyConvId,
      ".system_generated",
      "logs"
    );
    fs.mkdirSync(agyLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>Turn 1: Seed marker ALPHA_1</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Ack ALPHA_1",
        }),
        JSON.stringify({
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>Turn 2: Seed marker BETA_2</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Ack BETA_2",
        }),
        JSON.stringify({
          step_index: 4,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>Turn 3: Discarded GAMMA_3</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Ack GAMMA_3",
        }),
      ].join("\n") + "\n"
    );

    const paths = getAppPaths(appHome);
    const config = loadDaemonConfig(paths);
    config.providers.agy = {
      command: process.execPath,
      args: [FIXTURE_AGENT],
    };
    config.providers.codex = {
      command: process.execPath,
      args: [FIXTURE_AGENT],
      env: { MOCK_SUPPORT_FORK: "1" },
    };
    const token = loadOrCreateAuthToken(paths);

    const orchestrator = new Orchestrator({
      paths,
      config,
      userHomeDir: fakeHome,
      env: {},
      handoffDir,
    });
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
    const initRes = await mcpPost(mcpUrl, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    const sid = initRes.sessionId!;

    // 1. Call MCP session_fork(action="fork", query_index=-2)
    const forkToolRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "session_fork",
          arguments: {
            conversation_id: agyConvId,
            query_index: -2,
          },
        },
      },
      sid
    );
    const forkData = parseToolContent(forkToolRes.json);
    expect(forkData.resolved_query_index).toBe(2);
    expect(String(forkData.handoff_markdown)).toContain("ALPHA_1");
    expect(String(forkData.handoff_markdown)).toContain("BETA_2");
    expect(String(forkData.handoff_markdown)).not.toContain("GAMMA_3");

    // 2. Verify MCP prompts/list exposes unified `xfork`, and prompts/get works for `xfork`
    const promptsListRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 30,
        method: "prompts/list",
        params: {},
      },
      sid
    );
    const promptNames = (
      (promptsListRes.json.result as { prompts?: Array<{ name: string }> })?.prompts ?? []
    ).map((p) => p.name);
    expect(promptNames).toEqual(["xfork"]);

    const promptRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "prompts/get",
        params: {
          name: "xfork",
          arguments: { args: `${agyConvId} -2 continue with approach B` },
        },
      },
      sid
    );
    expect(JSON.stringify(promptRes.json)).toContain("session_fork");
    expect(JSON.stringify(promptRes.json)).toContain("session_query");

    // 3. Spawn an `agy` worker forked from AGY conversation at query_index=2 (portable_context)
    const spawnPortable = await mcpPost(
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
            tasks: [
              {
                provider: "agy",
                role: "branch-b",
                permission: "read-only",
                prompt: "Continue from Turn 2",
                fork_from: {
                  conversation_id: agyConvId,
                  query_index: 2,
                },
              },
            ],
          },
        },
      },
      sid
    );
    const portableWorker = (
      parseToolContent(spawnPortable.json).workers as Array<Record<string, unknown>>
    )[0]!;
    expect(portableWorker.fork_strategy).toBe("portable_context");
    expect(portableWorker.forked_from).toBe(`agy:${agyConvId}#q2`);

    const waitPortable = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "swarm_wait",
          arguments: { agent_ids: [portableWorker.agent_id], mode: "all" },
        },
      },
      sid
    );
    const settledPortable = (
      parseToolContent(waitPortable.json).workers as Array<Record<string, unknown>>
    )[0]!;
    expect(String(settledPortable.last_message)).toContain("BETA_2");
    expect(String(settledPortable.last_message)).not.toContain("GAMMA_3");

    // 4. Spawn a `codex` worker (MOCK_SUPPORT_FORK=1), then fork another `codex` worker from it -> native_fork!
    const spawnSeedCodex = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "swarm_spawn",
          arguments: {
            repo_path: repoDir,
            tasks: [
              {
                provider: "codex",
                role: "seed-codex",
                permission: "read-only",
                prompt: "Initial codex seed",
              },
            ],
          },
        },
      },
      sid
    );
    const seedCodexId = String(
      (parseToolContent(spawnSeedCodex.json).workers as Array<Record<string, unknown>>)[0]!
        .agent_id
    );
    await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "swarm_wait",
          arguments: { agent_ids: [seedCodexId], mode: "all" },
        },
      },
      sid
    );

    const spawnNativeFork = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "swarm_spawn",
          arguments: {
            repo_path: repoDir,
            tasks: [
              {
                provider: "codex",
                role: "forked-codex",
                permission: "read-only",
                prompt: "Branch natively",
                fork_from: {
                  conversation_id: seedCodexId,
                },
              },
            ],
          },
        },
      },
      sid
    );
    const nativeWorker = (
      parseToolContent(spawnNativeFork.json).workers as Array<Record<string, unknown>>
    )[0]!;
    expect(nativeWorker.fork_strategy).toBe("native_fork");
    expect(nativeWorker.forked_from).toBe(`cross-acp:${seedCodexId}#q1`);
  });

  it("reads T3 Code threads from statev2.sqlite by thread_id and nativeId, includes T3 in auto discovery, and installs /xfork", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-t3-"));
    const initHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-init-t3-"));
    try {
    const t3UserData = path.join(fakeHome, ".t3", "userdata");
    fs.mkdirSync(t3UserData, { recursive: true });
    const dbPath = path.join(t3UserData, "statev2.sqlite");

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        default_provider TEXT NOT NULL,
        runtime_mode TEXT NOT NULL,
        interaction_mode TEXT NOT NULL,
        active_provider_thread_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_sessions (
        provider_session_id TEXT PRIMARY KEY,
        thread_id TEXT,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        model TEXT,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT,
        role TEXT NOT NULL,
        streaming INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        search_text TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);

    const threadId = "930a9623-6169-4882-9660-29c62bbf2aca";
    const nativeId = "672723dd-02b2-487c-9737-badac6bbf083";

    db.prepare(
      `INSERT INTO projection_projects VALUES (?, ?, ?, '{}', ?, ?, NULL)`
    ).run(
      "proj-1",
      "cross-acp",
      "/Users/test/repo",
      "2026-12-01T00:00:00.000Z",
      "2026-12-02T08:00:00.000Z"
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, 'full-access', 'default', NULL, ?, ?, NULL, NULL, ?)`
    ).run(
      threadId,
      "proj-1",
      "Configure T3 ACP Thread",
      "antigravity",
      "2026-12-02T07:25:14.000Z",
      "2026-12-02T08:43:22.000Z",
      JSON.stringify({ worktreePath: "/Users/test/repo-wt" })
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_provider_sessions VALUES (?, ?, ?, 'stopped', ?, ?, ?)`
    ).run(
      "ps-1",
      threadId,
      "antigravity",
      "gemini-4-neon",
      "2026-12-02T08:43:22.000Z",
      JSON.stringify({ cwd: "/Users/test/repo-wt" })
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, 'idle', ?, ?)`
    ).run(
      "pt-1",
      threadId,
      "antigravity",
      "2026-12-02T08:13:21.000Z",
      JSON.stringify({
        nativeThreadRef: { driver: "antigravity", nativeId, strength: "strong" },
      })
    );

    // 2 turns across 2 runs (with queued user message merged in turn 2)
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, NULL)`
    ).run(
      "m1",
      threadId,
      "run:1",
      "user",
      "2026-12-02T07:25:14.000Z",
      "2026-12-02T07:25:14.000Z",
      JSON.stringify({ text: "Turn 1: investigate config" })
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, NULL)`
    ).run(
      "m2",
      threadId,
      "run:1",
      "assistant",
      "2026-12-02T07:33:06.000Z",
      "2026-12-02T07:33:06.000Z",
      JSON.stringify({ text: "Found the root cause." })
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, NULL)`
    ).run(
      "m3",
      threadId,
      "run:2",
      "user",
      "2026-12-02T07:41:08.000Z",
      "2026-12-02T07:41:08.000Z",
      JSON.stringify({ text: "Turn 2: apply the fix" })
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, NULL)`
    ).run(
      "m4",
      threadId,
      "run:2",
      "assistant",
      "2026-12-02T07:44:32.000Z",
      "2026-12-02T07:44:32.000Z",
      JSON.stringify({ text: "Updated settings.json." })
    );

    db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 1, 'command_execution', 'completed', ?, ?)`
    ).run(
      "turn-item:workspace-preparation:1",
      threadId,
      "run:1",
      "2026-12-02T07:25:20.000Z",
      JSON.stringify({ input: "workspace-preparation" })
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 2, 'command_execution', 'completed', ?, ?)`
    ).run(
      "ti-cmd",
      threadId,
      "run:1",
      "2026-12-02T07:25:30.000Z",
      JSON.stringify({ input: "which mc" })
    );
    db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 3, 'file_change', 'completed', ?, ?)`
    ).run(
      "ti-fc",
      threadId,
      "run:2",
      "2026-12-02T07:42:00.000Z",
      JSON.stringify({ fileName: "/Users/test/.t3/userdata/settings.json" })
    );
    db.close();

    const reader = new TranscriptReader({ homeDir: fakeHome, env: {} });

    // 1. Unified discovery: listRecentSessions(auto) AND listRecentSessions(t3) BOTH include T3 threads
    const autoList = reader.listRecentSessions({ sourceHarness: "auto" });
    expect(autoList).toHaveLength(1);
    expect(autoList[0]!.source).toBe("t3");
    const t3List = reader.listRecentSessions({ sourceHarness: "t3" });
    expect(t3List).toHaveLength(1);
    expect(t3List[0]!.source).toBe("t3");
    expect(t3List[0]!.conversationId).toBe(threadId);
    expect(t3List[0]!.title).toBe("Configure T3 ACP Thread");
    expect(t3List[0]!.turnCount).toBe(2);

    // 2. readSession works by T3 thread_id, by AGY nativeId, and with auto hint
    const byThreadId = reader.readSession(threadId, "t3");
    expect(byThreadId.turns).toHaveLength(2);
    expect(byThreadId.cwd).toBe("/Users/test/repo-wt");
    expect(byThreadId.model).toBe("gemini-4-neon");
    expect(byThreadId.nativeSessionId).toBe(nativeId);
    expect(byThreadId.turns[0]!.commandsRun).toEqual(["which mc"]);
    expect(byThreadId.turns[1]!.filesModified).toEqual([
      "/Users/test/.t3/userdata/settings.json",
    ]);

    const byNativeId = reader.readSession(nativeId, "t3");
    expect(byNativeId.conversationId).toBe(threadId);
    expect(byNativeId.turns).toHaveLength(2);

    const byAuto = reader.readSession(threadId, "auto");
    expect(byAuto.source).toBe("t3");

    // 3. Direct AGY transcript.jsonl with <t3_code_instructions> strips wrapper
    const directPath = path.join(
      fakeHome,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "hash1",
      "antigravity-acp",
      "brain",
      nativeId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    fs.mkdirSync(path.dirname(directPath), { recursive: true });
    fs.writeFileSync(
      directPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content:
            "<USER_REQUEST><t3_code_instructions>system preamble</t3_code_instructions>\nReal user question</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Real answer",
        }),
      ].join("\n") + "\n"
    );
    const directParsed = reader.readSession(directPath, "t3");
    expect(directParsed.source).toBe("agy");
    expect(directParsed.turns[0]!.userText).toBe("Real user question");

    // 4. initHarnesses installs unified /xfork skill across all harnesses (and omits retired /fork & /t3-fork)
    const appPaths = getAppPaths(path.join(initHome, ".cross-acp"));
    initHarnesses({
      targets: ["agy", "claude", "codex", "pi"],
      userHomeDir: initHome,
      appPaths,
      env: {},
    });
    expect(
      fs.existsSync(
        path.join(initHome, ".gemini", "config", "plugins", "cross-acp", "skills", "xfork", "SKILL.md")
      )
    ).toBe(true);
    expect(
      fs.existsSync(path.join(initHome, ".claude", "skills", "xfork", "SKILL.md"))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(initHome, ".claude", "skills", "t3-fork", "SKILL.md"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(initHome, ".codex", "skills", "xfork", "SKILL.md"))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(initHome, ".codex", "skills", "t3-fork", "SKILL.md"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(initHome, ".pi", "agent", "prompts", "xfork.md"))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(initHome, ".pi", "agent", "skills", "xfork", "SKILL.md"))
    ).toBe(true);
    expect(
      fs.existsSync(path.join(initHome, ".pi", "agent", "prompts", "t3-fork.md"))
    ).toBe(false);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(initHome, { recursive: true, force: true });
    }
  });
});
