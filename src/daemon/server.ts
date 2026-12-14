import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Orchestrator } from "../core/orchestrator.js";
import { createCrossAcpMcpServer } from "../mcp/server.js";
import type { WorkerStatus } from "../types.js";
import { getPackageVersion } from "../version.js";
import type { AppPaths } from "./config.js";

interface McpSessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

export interface DaemonServerOptions {
  orchestrator: Orchestrator;
  paths: AppPaths;
  authToken: string;
  port?: number;
  writePidFile?: boolean;
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const hostOnly = hostHeader.split(":")[0]?.toLowerCase();
  return hostOnly === "127.0.0.1" || hostOnly === "localhost";
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const url = new URL(originHeader);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost";
  } catch {
    return false;
  }
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = 10 * 1024 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) {
      throw new Error("Request body exceeds 10MB limit");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return undefined;
  return JSON.parse(text);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export class DaemonServer {
  private readonly orchestrator: Orchestrator;
  private readonly paths: AppPaths;
  private readonly authToken: string;
  private readonly configuredPort: number;
  private readonly writePidFile: boolean;
  private readonly server: http.Server;
  private readonly mcpSessions = new Map<string, McpSessionEntry>();
  private actualPort = 0;

  constructor(options: DaemonServerOptions) {
    this.orchestrator = options.orchestrator;
    this.paths = options.paths;
    this.authToken = options.authToken;
    this.configuredPort = options.port ?? options.orchestrator.config.port;
    this.writePidFile = options.writePidFile ?? true;
    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
  }

  get port(): number {
    return this.actualPort;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.actualPort}`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.configuredPort, "127.0.0.1", () => {
        this.server.off("error", reject);
        const addr = this.server.address() as AddressInfo;
        this.actualPort = addr.port;
        resolve();
      });
    });

    if (this.writePidFile) {
      fs.writeFileSync(this.paths.pidFile, `${process.pid}\n`, { mode: 0o600 });
    }
  }

  async stop(): Promise<void> {
    for (const [id, session] of this.mcpSessions.entries()) {
      this.mcpSessions.delete(id);
      await session.transport.close().catch(() => undefined);
      await session.server.close().catch(() => undefined);
    }

    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });

    if (this.writePidFile && fs.existsSync(this.paths.pidFile)) {
      try {
        const pidText = fs.readFileSync(this.paths.pidFile, "utf8").trim();
        if (Number(pidText) === process.pid) {
          fs.unlinkSync(this.paths.pidFile);
        }
      } catch {
        // ignore
      }
    }
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    try {
      // Anti-DNS-rebinding & Origin check
      if (!isAllowedHost(req.headers.host)) {
        sendJson(res, 403, { error: "Forbidden host header" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden origin header" });
        return;
      }

      // Bearer token auth on every route
      const authHeader = req.headers.authorization ?? "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match?.[1] || !constantTimeTokenMatch(match[1], this.authToken)) {
        sendJson(res, 401, { error: "Unauthorized: invalid or missing Bearer token" });
        return;
      }

      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (url.pathname === "/mcp") {
        await this.handleMcpRequest(req, res);
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        await this.handleAdminApi(req, res, url);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId =
      typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;

    if (req.method === "POST") {
      const body = await readJsonBody(req);

      if (sessionId) {
        const existing = this.mcpSessions.get(sessionId);
        if (!existing) {
          sendJson(res, 404, { error: "Unknown MCP session ID" });
          return;
        }
        await existing.transport.handleRequest(req, res, body);
        return;
      }

      // New MCP session initialization
      const isInit =
        Boolean(body && typeof body === "object" && (body as Record<string, unknown>).method === "initialize") ||
        (Array.isArray(body) &&
          body.some(
            (m) =>
              m &&
              typeof m === "object" &&
              (m as Record<string, unknown>).method === "initialize"
          ));

      if (!isInit) {
        sendJson(res, 400, {
          error: "Missing mcp-session-id header for non-initialize request",
        });
        return;
      }

      const mcpServer = createCrossAcpMcpServer(this.orchestrator);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (sid) => {
          this.mcpSessions.set(sid, { server: mcpServer, transport });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          this.mcpSessions.delete(transport.sessionId);
        }
        void mcpServer.close().catch(() => undefined);
      };

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      if (!sessionId) {
        sendJson(res, 400, { error: "Missing mcp-session-id header" });
        return;
      }
      const existing = this.mcpSessions.get(sessionId);
      if (!existing) {
        sendJson(res, 404, { error: "Unknown MCP session ID" });
        return;
      }
      await existing.transport.handleRequest(req, res);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  }

  private async handleAdminApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        status: "ok",
        version: getPackageVersion(),
        pid: process.pid,
        port: this.actualPort,
        uptime_sec: Math.floor(process.uptime()),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/doctor") {
      sendJson(res, 200, {
        providers: this.orchestrator.doctor(),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/workers") {
      const repoPath = url.searchParams.get("repo_path") ?? undefined;
      const groupId = url.searchParams.get("group_id") ?? undefined;
      const includeAll = url.searchParams.get("include_all") === "true";
      const statusParam = url.searchParams.get("status");
      const statusFilter = statusParam
        ? (statusParam.split(",").filter(Boolean) as WorkerStatus[])
        : undefined;
      sendJson(res, 200, {
        workers: this.orchestrator.listWorkers({
          repoPath,
          groupId,
          includeAll,
          statusFilter,
        }),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/workers/spawn") {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const workers = await this.orchestrator.spawnBatch(
        body as unknown as Parameters<Orchestrator["spawnBatch"]>[0]
      );
      sendJson(res, 200, { workers });
      return;
    }

    if (method === "POST" && pathname === "/api/workers/wait") {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const result = await this.orchestrator.waitForWorkers({
        agentIds: Array.isArray(body.agent_ids)
          ? (body.agent_ids as string[])
          : undefined,
        groupId:
          typeof body.group_id === "string" ? body.group_id : undefined,
        repoPath:
          typeof body.repo_path === "string" ? body.repo_path : undefined,
        mode: (body.mode as "any" | "all" | undefined) ?? "any",
        timeoutSec:
          typeof body.timeout_sec === "number" ? body.timeout_sec : 120,
        ackNotifications:
          typeof body.ack_notifications === "boolean"
            ? body.ack_notifications
            : true,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/notifications/drain") {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const notifications = this.orchestrator.drainNotifications({
        sessionId:
          typeof body.session_id === "string" ? body.session_id : undefined,
        harness:
          typeof body.harness === "string" ? body.harness : undefined,
        agentIds: Array.isArray(body.agent_ids)
          ? (body.agent_ids as string[])
          : undefined,
        repoPath:
          typeof body.repo_path === "string" ? body.repo_path : undefined,
        groupId:
          typeof body.group_id === "string" ? body.group_id : undefined,
        ack: typeof body.ack === "boolean" ? body.ack : true,
        allowRepoFallback:
          typeof body.allow_repo_fallback === "boolean"
            ? body.allow_repo_fallback
            : true,
        limit: typeof body.limit === "number" ? body.limit : undefined,
      });
      sendJson(res, 200, { notifications });
      return;
    }

    if (method === "POST" && pathname === "/api/sessions/bind") {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const sessionId =
        typeof body.session_id === "string" ? body.session_id : "";
      const harness =
        typeof body.harness === "string" ? body.harness : "unknown";
      const agentIds = Array.isArray(body.agent_ids)
        ? (body.agent_ids as string[])
        : [];
      const repoPath =
        typeof body.repo_path === "string" ? body.repo_path : process.cwd();
      const result = this.orchestrator.bindSessionWorkers({
        sessionId,
        harness,
        agentIds,
        repoPath,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/workers/stop") {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const results = await this.orchestrator.stopWorkers({
        agentIds: (body.agent_ids as string[]) ?? [],
        cleanupWorktree: Boolean(body.cleanup_worktree),
        deleteBranch: Boolean(body.delete_branch),
      });
      sendJson(res, 200, { results });
      return;
    }

    const inspectMatch = /^\/api\/workers\/([^/]+)\/inspect$/.exec(pathname);
    if (method === "GET" && inspectMatch?.[1]) {
      const agentId = decodeURIComponent(inspectMatch[1]);
      const view =
        (url.searchParams.get("view") as "summary" | "logs" | "diff" | null) ??
        "summary";
      const tailParam = url.searchParams.get("tail_lines");
      const cursorParam = url.searchParams.get("cursor");
      const includePatch = url.searchParams.get("include_patch") === "true";

      const result = await this.orchestrator.inspectWorker({
        agentId,
        view,
        tailLines: tailParam ? Number(tailParam) : undefined,
        cursor: cursorParam ? Number(cursorParam) : undefined,
        includePatch,
      });
      sendJson(res, 200, result);
      return;
    }

    const replyMatch = /^\/api\/workers\/([^/]+)\/reply$/.exec(pathname);
    if (method === "POST" && replyMatch?.[1]) {
      const agentId = decodeURIComponent(replyMatch[1]);
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const result = await this.orchestrator.replyToWorker({
        agentId,
        requestId:
          typeof body.request_id === "string" ? body.request_id : undefined,
        decision: body.decision as
          | "allow_once"
          | "allow_always"
          | "deny"
          | undefined,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        message: typeof body.message === "string" ? body.message : undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions/query") {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const result = await this.orchestrator.handleSessionQuery({
        action: body.action as
          | "list"
          | "search"
          | "inspect"
          | "read_turns"
          | undefined,
        conversationId:
          typeof body.conversation_id === "string"
            ? body.conversation_id
            : undefined,
        sourceHarness: body.source_harness as
          | "auto"
          | "agy"
          | "claude"
          | "codex"
          | "pi"
          | "t3"
          | "cross-acp"
          | undefined,
        query: typeof body.query === "string" ? body.query : undefined,
        repoPath:
          typeof body.repo_path === "string" ? body.repo_path : undefined,
        includeArchived:
          typeof body.include_archived === "boolean"
            ? body.include_archived
            : undefined,
        queryIndex:
          typeof body.query_index === "number" ? body.query_index : undefined,
        startTurn:
          typeof body.start_turn === "number" ? body.start_turn : undefined,
        endTurn: typeof body.end_turn === "number" ? body.end_turn : undefined,
        includeTools:
          typeof body.include_tools === "boolean"
            ? body.include_tools
            : undefined,
        limit: typeof body.limit === "number" ? body.limit : undefined,
        cursor: typeof body.cursor === "string" ? body.cursor : undefined,
        maxBytes:
          typeof body.max_bytes === "number" ? body.max_bytes : undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions/fork") {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const result = this.orchestrator.handleSessionFork({
        conversationId:
          typeof body.conversation_id === "string" ? body.conversation_id : "",
        sourceHarness: body.source_harness as
          | "auto"
          | "agy"
          | "claude"
          | "codex"
          | "pi"
          | "t3"
          | "cross-acp"
          | undefined,
        queryIndex:
          typeof body.query_index === "number" ? body.query_index : undefined,
        maxTokens:
          typeof body.max_tokens === "number" ? body.max_tokens : undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/shutdown") {
      sendJson(res, 200, { status: "shutting_down" });
      setTimeout(() => {
        void this.stop()
          .then(() => this.orchestrator.shutdown())
          .finally(() => process.exit(0));
      }, 100);
      return;
    }

    sendJson(res, 404, { error: "Unknown API route" });
  }
}
