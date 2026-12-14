import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { initHarnesses, uninitHarnesses } from "../src/cli/init.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { SessionQueryService } from "../src/core/session-query.js";
import { Store } from "../src/core/store.js";
import { TranscriptReader } from "../src/core/transcript-reader.js";
import {
  getAppPaths,
  loadDaemonConfig,
  loadOrCreateAuthToken,
} from "../src/daemon/config.js";
import { DaemonServer } from "../src/daemon/server.js";

function createT3Schema(db: DatabaseSync): void {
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

function seedCrossHarnessFixture(fakeHome: string, appHome: string) {
  const repoA = "/Users/demo/repo-alpha";
  const repoB = "/Users/demo/repo-beta";

  // 1. AGY session (repoA) with transcript_full.jsonl carrying hidden full-text keyword & thinking noise
  const agyId = "11111111-aaaa-4bbb-8ccc-000000000001";
  const agyLogs = path.join(
    fakeHome,
    ".gemini",
    "antigravity",
    "brain",
    agyId,
    ".system_generated",
    "logs"
  );
  fs.mkdirSync(agyLogs, { recursive: true });
  fs.writeFileSync(
    path.join(agyLogs, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-10T10:00:00Z",
        content: "<USER_REQUEST>Design sliding-window circuit breaker</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T10:00:05Z",
        thinking: "INTERNAL_THINKING_ONLY_SECRET_TOKEN",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(`${repoA}/src/breaker.ts`) } },
        ],
        content: "Short truncated summary...",
        truncated_fields: ["content"],
      }),
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-10T10:05:00Z",
        content: "<USER_REQUEST>Add metrics export for circuit breaker</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T10:05:10Z",
        content: "Exported Prometheus counter breaker_open_total in breaker.ts.",
      }),
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(agyLogs, "transcript_full.jsonl"),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: "Full architecture with QUANTUM_BREAKER_POLICY and half-open probe window.",
    }) + "\n"
  );
  // Seed repoA/.git so inferCommonRepoRoot resolves repoA cleanly without real disk path?
  // Instead, create real temp dirs for repoA/repoB? Wait: AGY reads cwd from .git or conversations DB.
  // Let's keep real dirs for repoA/repoB in the caller!

  // 2. Claude Code session (repoB)
  const claudeId = "22222222-bbbb-4ccc-8ddd-000000000002";
  const claudeDir = path.join(fakeHome, ".claude", "projects", "-Users-demo-repo-beta");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, `${claudeId}.jsonl`),
    [
      JSON.stringify({
        type: "user",
        cwd: repoB,
        timestamp: "2026-12-11T10:00:00Z",
        message: { role: "user", content: "Audit OAuth refresh flow and QUANTUM_BREAKER_POLICY" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-11T10:00:10Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Verified token rotation and singleflight mutex." }],
        },
      }),
    ].join("\n") + "\n"
  );

  // 3. Codex active session (repoA, using newer item_completed format) + Codex archived session (repoB)
  const codexActiveId = "33333333-cccc-4ddd-8eee-000000000003";
  const codexArchivedId = "44444444-dddd-4eee-8fff-000000000004";
  const codexDayDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "12");
  const codexArchivedDir = path.join(fakeHome, ".codex", "archived_sessions");
  fs.mkdirSync(codexDayDir, { recursive: true });
  fs.mkdirSync(codexArchivedDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".codex", "session_index.jsonl"),
    [
      JSON.stringify({ id: codexActiveId, thread_name: "Codex Active Paginated Thread" }),
      JSON.stringify({ id: codexArchivedId, thread_name: "Archived Legacy Migration Plan" }),
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(codexDayDir, `rollout-2026-12-12T08-00-00-${codexActiveId}.jsonl`),
    [
      JSON.stringify({
        timestamp: "2026-12-12T08:00:00Z",
        type: "session_meta",
        payload: { id: codexActiveId, cwd: repoA },
      }),
      JSON.stringify({
        timestamp: "2026-12-12T08:00:01Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "UserMessage", text: "Build Redis cache invalidation queue" },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-12T08:00:08Z",
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: "Implemented pub/sub cache invalidation with idempotency keys.",
        },
      }),
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(codexArchivedDir, `rollout-2026-12-01T08-00-00-${codexArchivedId}.jsonl`),
    [
      JSON.stringify({
        timestamp: "2026-12-01T08:00:00Z",
        type: "session_meta",
        payload: { id: codexArchivedId, cwd: repoB },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T08:00:02Z",
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Plan PostgreSQL zero-downtime migration for ARCHIVED_MARKER_99",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T08:00:12Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Dual-write expand/contract checklist ready." }],
        },
      }),
    ].join("\n") + "\n"
  );

  // 4. Pi session (repoA)
  const piId = "pi-session-5555";
  const piDir = path.join(fakeHome, ".pi", "agent", "sessions", "--repo-alpha--");
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, `2026-12-13_${piId}.jsonl`),
    [
      JSON.stringify({ type: "session", id: piId, cwd: repoA }),
      JSON.stringify({ type: "session_info", id: "s1", parentId: null, name: "Pi Telemetry Cleanup" }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: "s1",
        timestamp: "2026-12-13T09:00:00Z",
        message: { role: "user", content: "Strip noisy span tags and keep QUANTUM_BREAKER_POLICY" },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-12-13T09:00:09Z",
        message: { role: "assistant", content: [{ type: "text", text: "Cleaned OpenTelemetry attributes." }] },
      }),
    ].join("\n") + "\n"
  );

  // 5. T3 Code thread (repoA) whose nativeId ALSO matches agyId to test disambiguation!
  const t3ThreadId = "66666666-ffff-4aaa-8bbb-000000000006";
  const t3Dir = path.join(fakeHome, ".t3", "userdata");
  fs.mkdirSync(t3Dir, { recursive: true });
  const t3Db = new DatabaseSync(path.join(t3Dir, "statev2.sqlite"));
  createT3Schema(t3Db);
  t3Db
    .prepare(`INSERT INTO projection_projects VALUES (?, ?, ?, '{}', ?, ?, NULL)`)
    .run("p1", "alpha", repoA, "2026-12-01T00:00:00Z", "2026-12-14T01:00:00Z");
  t3Db
    .prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, 'full-access', 'default', NULL, ?, ?, NULL, NULL, ?)`
    )
    .run(
      t3ThreadId,
      "p1",
      "T3 Unified Search Thread",
      "antigravity",
      "2026-12-14T00:30:00Z",
      "2026-12-14T01:00:00Z",
      JSON.stringify({ worktreePath: repoA })
    );
  t3Db
    .prepare(
      `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, 'idle', ?, ?)`
    )
    .run(
      "pt-t3",
      t3ThreadId,
      "antigravity",
      "2026-12-14T01:00:00Z",
      JSON.stringify({
        nativeThreadRef: { driver: "antigravity", nativeId: agyId, strength: "strong" },
      })
    );
  t3Db
    .prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?)`
    )
    .run(
      "tm1",
      t3ThreadId,
      "run:1",
      "user",
      "2026-12-14T00:30:00Z",
      "2026-12-14T00:30:00Z",
      JSON.stringify({ text: "Investigate QUANTUM_BREAKER_POLICY in T3 workspace" }),
      "Investigate QUANTUM_BREAKER_POLICY in T3 workspace"
    );
  t3Db
    .prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?)`
    )
    .run(
      "tm2",
      t3ThreadId,
      "run:1",
      "assistant",
      "2026-12-14T00:31:00Z",
      "2026-12-14T00:31:00Z",
      JSON.stringify({ text: "Confirmed T3 circuit breaker retry loop fix." }),
      "Confirmed T3 circuit breaker retry loop fix."
    );
  t3Db.close();

  // 6. cross-acp worker (repoA)
  const paths = getAppPaths(appHome);
  const store = new Store(paths);
  const workerId = "wkr_deadbeef1234";
  store.createWorker({
    agentId: workerId,
    repoPath: repoA,
    provider: "codex",
    role: "breaker-reviewer",
    prompt: "Review QUANTUM_BREAKER_POLICY edge cases",
    workspaceMode: "inherit",
    workingDir: repoA,
    permission: "read-only",
    status: "idle",
    lastMessage: "No deadlock found in QUANTUM_BREAKER_POLICY.",
    createdAt: "2026-12-14T02:00:00Z",
    updatedAt: "2026-12-14T02:05:00Z",
    lastActivityAt: "2026-12-14T02:05:00Z",
  });
  store.close();

  return {
    repoA,
    repoB,
    agyId,
    claudeId,
    codexActiveId,
    codexArchivedId,
    piId,
    t3ThreadId,
    workerId,
  };
}

describe("Cross-Harness Session Query Hub & /xfork", () => {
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

  it("lists all 6 harnesses, enforces strict repo_path filtering, handles Codex archived_sessions, and paginates via cursor", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-sq-home-"));
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-sq-app-"));
    cleanupDirs.push(fakeHome, appHome);

    const fx = seedCrossHarnessFixture(fakeHome, appHome);
    const paths = getAppPaths(appHome);
    const store = new Store(paths);
    try {
      const reader = new TranscriptReader({ homeDir: fakeHome, env: {}, store });
      const svc = new SessionQueryService({ reader });

      // 1. Default list excludes Codex archived session, includes all 6 active sources
      const allActive = await svc.listSessions({ limit: 20 });
      const activeSessions = allActive.sessions as Array<{
        source_harness: string;
        conversation_id: string;
        archived?: boolean;
      }>;
      expect(new Set(activeSessions.map((s) => s.source_harness))).toEqual(
        new Set(["agy", "claude", "codex", "pi", "t3", "cross-acp"])
      );
      expect(
        activeSessions.some((s) => s.conversation_id === fx.codexArchivedId)
      ).toBe(false);

      // 2. include_archived: true brings in Codex archived_sessions
      const withArchived = await svc.listSessions({
        includeArchived: true,
        limit: 20,
      });
      const archivedSessions = withArchived.sessions as Array<{
        conversation_id: string;
        archived?: boolean;
      }>;
      const archivedHit = archivedSessions.find(
        (s) => s.conversation_id === fx.codexArchivedId
      );
      expect(archivedHit).toBeTruthy();
      expect(archivedHit?.archived).toBe(true);

      // 3. Strict repo_path filtering (Option B): repoB only returns Claude & archived Codex (if included)
      const repoBOnly = await svc.listSessions({
        repoPath: fx.repoB,
        includeArchived: true,
        limit: 20,
      });
      const repoBIds = (
        repoBOnly.sessions as Array<{ conversation_id: string }>
      ).map((s) => s.conversation_id);
      expect(new Set(repoBIds)).toEqual(
        new Set([fx.claudeId, fx.codexArchivedId])
      );

      // 4. Cursor pagination walks deterministically with zero duplicates
      const page1 = await svc.listSessions({ includeArchived: true, limit: 3 });
      expect(page1.count).toBe(3);
      expect(typeof page1.next_cursor).toBe("string");
      const page2 = await svc.listSessions({
        includeArchived: true,
        limit: 3,
        cursor: String(page1.next_cursor),
      });
      expect(page2.count).toBe(3);
      const page3 = await svc.listSessions({
        includeArchived: true,
        limit: 3,
        cursor: String(page2.next_cursor),
      });
      expect(page3.count).toBe(1);
      expect(page3.next_cursor).toBeUndefined();

      const combinedIds = [
        ...(page1.sessions as Array<{ conversation_id: string }>),
        ...(page2.sessions as Array<{ conversation_id: string }>),
        ...(page3.sessions as Array<{ conversation_id: string }>),
      ].map((s) => s.conversation_id);
      expect(new Set(combinedIds).size).toBe(7);

      // 5. Disambiguation: agyId exists both as primary AGY ID and as T3 nativeId
      const resolvedAuto = reader.readSession(fx.agyId, "auto");
      expect(resolvedAuto.source).toBe("agy");
      expect(resolvedAuto.conversationId).toBe(fx.agyId);

      const resolvedExplicitT3 = reader.readSession(`t3:${fx.agyId}`, "auto");
      expect(resolvedExplicitT3.source).toBe("t3");
      expect(resolvedExplicitT3.conversationId).toBe(fx.t3ThreadId);

      // 6. Newer Codex item_completed format parsed cleanly + archived Codex resolves by ID
      const codexActive = reader.readSession(fx.codexActiveId);
      expect(codexActive.title).toBe("Codex Active Paginated Thread");
      expect(codexActive.turns[0]?.userText).toContain("Redis cache invalidation");
      expect(codexActive.turns[0]?.assistantText).toContain("idempotency keys");

      const codexArchived = reader.readSession(fx.codexArchivedId);
      expect(codexArchived.archived).toBe(true);
      expect(codexArchived.turns[0]?.userText).toContain("ARCHIVED_MARKER_99");
    } finally {
      store.close();
    }
  });

  it("performs two-stage cross-session search (ripgrep AND stream fallback), skips invisible thinking text, and searches single-session occurrences", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-search-home-"));
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-search-app-"));
    cleanupDirs.push(fakeHome, appHome);

    const fx = seedCrossHarnessFixture(fakeHome, appHome);
    const paths = getAppPaths(appHome);
    const store = new Store(paths);
    try {
      const reader = new TranscriptReader({ homeDir: fakeHome, env: {}, store });
      const rgSvc = new SessionQueryService({ reader });
      const streamSvc = new SessionQueryService({ reader, disableRipgrep: true });

      // 1. Cross-session search across AGY (transcript_full.jsonl!), Claude, Pi, T3, cross-acp
      for (const svc of [rgSvc, streamSvc]) {
        const res = await svc.searchAllSessions({
          query: "QUANTUM_BREAKER_POLICY",
          limit: 20,
        });
        const hits = res.results as Array<{
          source_harness: string;
          conversation_id: string;
          snippet: string;
        }>;
        expect(new Set(hits.map((h) => h.source_harness))).toEqual(
          new Set(["agy", "claude", "pi", "t3", "cross-acp"])
        );
        for (const h of hits) {
          expect(h.snippet.toUpperCase()).toContain("QUANTUM_BREAKER_POLICY");
        }
      }

      // 2. Invisible AGY thinking token must NOT produce false-positive visible hits
      const thinkingRes = await streamSvc.searchAllSessions({
        query: "INTERNAL_THINKING_ONLY_SECRET_TOKEN",
      });
      expect(thinkingRes.count).toBe(0);

      // 3. Codex archived session & Codex renamed title search both work
      const archivedSearch = await rgSvc.searchAllSessions({
        query: "ARCHIVED_MARKER_99",
      });
      expect(archivedSearch.count).toBe(1);
      expect(
        (archivedSearch.results as Array<{ conversation_id: string }>)[0]?.conversation_id
      ).toBe(fx.codexArchivedId);

      const titleSearch = await rgSvc.searchAllSessions({
        query: "Legacy Migration Plan",
      });
      expect(titleSearch.count).toBe(1);
      expect(
        (titleSearch.results as Array<{ matched_role: string }>)[0]?.matched_role
      ).toBe("title");

      // 4. Single-session occurrence search (Codex thread/searchOccurrences pattern)
      const occPage1 = await rgSvc.searchSessionOccurrences({
        conversationId: fx.agyId,
        query: "breaker",
        limit: 2,
      });
      expect(occPage1.scope).toBe("single_session");
      expect(Number(occPage1.total_matches)).toBeGreaterThanOrEqual(3);
      expect(occPage1.count).toBe(2);
      expect(typeof occPage1.next_cursor).toBe("string");

      const occPage2 = await rgSvc.searchSessionOccurrences({
        conversationId: fx.agyId,
        query: "breaker",
        limit: 10,
        cursor: String(occPage1.next_cursor),
      });
      expect(Number(occPage2.count)).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
    }
  });

  it("supports inspect windowing, budgeted read_turns with overflow spill, MCP session_query/session_fork split, and uninit cleanup", async () => {
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-mcp-sq-app-"));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-mcp-sq-home-"));
    const handoffDir = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-mcp-sq-ho-"));
    cleanupDirs.push(appHome, fakeHome, handoffDir);

    // Seed an AGY session with 8 turns where turns 1..3 are very large to trigger overflow_file
    const bigAgyId = "99999999-aaaa-4bbb-8ccc-000000000009";
    const agyLogs = path.join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      bigAgyId,
      ".system_generated",
      "logs"
    );
    fs.mkdirSync(agyLogs, { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 8; i++) {
      lines.push(
        JSON.stringify({
          step_index: i * 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: `2026-12-14T0${i}:00:00Z`,
          content: `<USER_REQUEST>Turn ${i + 1} question ${"q".repeat(700)}</USER_REQUEST>`,
        }),
        JSON.stringify({
          step_index: i * 2 + 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: `2026-12-14T0${i}:01:00Z`,
          content: `Turn ${i + 1} detailed answer ${"a".repeat(1600)}`,
        })
      );
    }
    fs.writeFileSync(path.join(agyLogs, "transcript.jsonl"), `${lines.join("\n")}\n`);

    const paths = getAppPaths(appHome);
    const config = loadDaemonConfig(paths);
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

    // 1. Inspect with window limit=4 -> returns latest 4 turns (#5..#8) with has_earlier_turns: true
    const inspectRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "session_query",
          arguments: {
            conversation_id: bigAgyId,
            limit: 4,
          },
        },
      },
      sid
    );
    const inspectData = parseToolContent(inspectRes.json);
    expect(inspectData.action).toBe("inspect");
    expect(inspectData.total_turns).toBe(8);
    expect(inspectData.shown_range).toEqual([5, 8]);
    expect(inspectData.has_earlier_turns).toBe(true);

    // 2. read_turns over #1..#4 with tight max_bytes=3000 -> truncates inline and spills lossless overflow_file
    const readRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "session_query",
          arguments: {
            conversation_id: bigAgyId,
            start_turn: 1,
            end_turn: 4,
            max_bytes: 3000,
          },
        },
      },
      sid
    );
    const readData = parseToolContent(readRes.json);
    expect(readData.action).toBe("read_turns");
    expect(readData.truncated).toBe(true);
    expect(readData.inline_complete).toBe(false);
    expect(typeof readData.overflow_file).toBe("string");
    const overflowContent = fs.readFileSync(String(readData.overflow_file), "utf8");
    expect(overflowContent).toContain("## Turn #1");
    expect(overflowContent).toContain("## Turn #4");
    expect(typeof readData.next_start_turn).toBe("number");

    // 3. session_fork omits middle turns and points lazy recovery at session_query(action="read_turns")
    const forkRes = await mcpPost(
      mcpUrl,
      token,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "session_fork",
          arguments: {
            conversation_id: bigAgyId,
            query_index: -1,
            max_tokens: 2000,
          },
        },
      },
      sid
    );
    const forkData = parseToolContent(forkRes.json);
    const handoffFileContent = fs.readFileSync(String(forkData.handoff_file), "utf8");
    expect(handoffFileContent).toContain('Call `session_query` with `action: "read_turns"`');

    // 4. uninit cleanly removes installed /xfork skill & prompt across all harnesses
    const uninitHome = fs.mkdtempSync(path.join(os.tmpdir(), "cross-acp-uninit-xfork-"));
    cleanupDirs.push(uninitHome);
    initHarnesses({
      targets: ["agy", "claude", "codex", "pi"],
      userHomeDir: uninitHome,
      appPaths: paths,
      env: {},
    });
    uninitHarnesses({
      targets: ["agy", "claude", "codex", "pi"],
      userHomeDir: uninitHome,
      env: {},
    });
    expect(
      fs.existsSync(path.join(uninitHome, ".gemini", "config", "plugins", "cross-acp"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(uninitHome, ".claude", "skills", "xfork"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(uninitHome, ".codex", "skills", "xfork"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(uninitHome, ".pi", "agent", "skills", "xfork"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(uninitHome, ".pi", "agent", "prompts", "xfork.md"))
    ).toBe(false);
  });
});
