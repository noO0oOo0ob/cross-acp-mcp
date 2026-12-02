import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { agentLogPath, ensureAppDirs, type AppPaths } from "../daemon/config.js";
import type {
  NormalizedEvent,
  PendingRequestRecord,
  PendingRequestStatus,
  PermissionDecision,
  WorkerRecord,
  WorkerStatus,
} from "../types.js";

// Keep backwards compatibility if imported cleanly
type DecisionType = PermissionDecision;

interface WorkerRow {
  agent_id: string;
  group_id: string | null;
  repo_path: string;
  provider: string;
  model: string | null;
  role: string;
  prompt: string;
  workspace_mode: string;
  worktree_path: string | null;
  working_dir: string;
  branch: string | null;
  base_ref: string | null;
  permission: string;
  status: string;
  provider_session_id: string | null;
  forked_from: string | null;
  fork_strategy: string | null;
  last_message: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at: string;
}

interface PendingRequestRow {
  request_id: string;
  agent_id: string;
  kind: string;
  status: string;
  title: string;
  tool_name: string | null;
  command: string | null;
  paths_json: string;
  options_json: string;
  reason: string | null;
  decision: string | null;
  decision_reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface ListWorkersFilter {
  repoPath?: string;
  groupId?: string;
  includeAll?: boolean;
  statusFilter?: WorkerStatus[];
}

export interface ReadEventsResult {
  events: NormalizedEvent[];
  totalLines: number;
  nextCursor: number;
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly paths: AppPaths;
  private readonly eventCounters = new Map<string, number>();

  constructor(paths: AppPaths) {
    this.paths = paths;
    ensureAppDirs(paths);
    this.db = new DatabaseSync(paths.sqliteFile);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS workers (
        agent_id TEXT PRIMARY KEY,
        group_id TEXT,
        repo_path TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        role TEXT NOT NULL,
        prompt TEXT NOT NULL,
        workspace_mode TEXT NOT NULL,
        worktree_path TEXT,
        working_dir TEXT NOT NULL,
        branch TEXT,
        base_ref TEXT,
        permission TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_session_id TEXT,
        forked_from TEXT,
        fork_strategy TEXT,
        last_message TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workers_repo_group
        ON workers (repo_path, group_id);
      CREATE INDEX IF NOT EXISTS idx_workers_status
        ON workers (status);

      CREATE TABLE IF NOT EXISTS pending_requests (
        request_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        tool_name TEXT,
        command TEXT,
        paths_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        reason TEXT,
        decision TEXT,
        decision_reason TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        FOREIGN KEY (agent_id) REFERENCES workers(agent_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_pending_agent_status
        ON pending_requests (agent_id, status);
    `);

    // Seamless schema migration for existing state.sqlite files
    const cols = this.db
      .prepare("PRAGMA table_info(workers)")
      .all() as Array<{ name?: string }>;
    const existingColNames = new Set(cols.map((c) => c.name ?? ""));
    if (!existingColNames.has("forked_from")) {
      this.db.exec("ALTER TABLE workers ADD COLUMN forked_from TEXT;");
    }
    if (!existingColNames.has("fork_strategy")) {
      this.db.exec("ALTER TABLE workers ADD COLUMN fork_strategy TEXT;");
    }
  }

  close(): void {
    this.db.close();
  }

  createWorker(worker: WorkerRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO workers (
        agent_id, group_id, repo_path, provider, model, role, prompt,
        workspace_mode, worktree_path, working_dir, branch, base_ref,
        permission, status, provider_session_id, forked_from, fork_strategy,
        last_message, last_error, created_at, updated_at, last_activity_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);
    stmt.run(
      worker.agentId,
      worker.groupId ?? null,
      worker.repoPath,
      worker.provider,
      worker.model ?? null,
      worker.role,
      worker.prompt,
      worker.workspaceMode,
      worker.worktreePath ?? null,
      worker.workingDir,
      worker.branch ?? null,
      worker.baseRef ?? null,
      worker.permission,
      worker.status,
      worker.providerSessionId ?? null,
      worker.forkedFrom ?? null,
      worker.forkStrategy ?? null,
      worker.lastMessage ?? null,
      worker.lastError ?? null,
      worker.createdAt,
      worker.updatedAt,
      worker.lastActivityAt
    );
  }

  updateWorker(
    agentId: string,
    patch: Partial<
      Pick<
        WorkerRecord,
        | "status"
        | "providerSessionId"
        | "forkedFrom"
        | "forkStrategy"
        | "lastMessage"
        | "lastError"
        | "worktreePath"
        | "branch"
        | "baseRef"
        | "lastActivityAt"
      >
    >
  ): WorkerRecord | undefined {
    const existing = this.getWorker(agentId);
    if (!existing) return undefined;

    const now = new Date().toISOString();
    const updated: WorkerRecord = {
      ...existing,
      ...patch,
      updatedAt: now,
      lastActivityAt: patch.lastActivityAt ?? now,
    };

    const stmt = this.db.prepare(`
      UPDATE workers SET
        status = ?,
        provider_session_id = ?,
        forked_from = ?,
        fork_strategy = ?,
        last_message = ?,
        last_error = ?,
        worktree_path = ?,
        branch = ?,
        base_ref = ?,
        updated_at = ?,
        last_activity_at = ?
      WHERE agent_id = ?
    `);
    stmt.run(
      updated.status,
      updated.providerSessionId ?? null,
      updated.forkedFrom ?? null,
      updated.forkStrategy ?? null,
      updated.lastMessage ?? null,
      updated.lastError ?? null,
      updated.worktreePath ?? null,
      updated.branch ?? null,
      updated.baseRef ?? null,
      updated.updatedAt,
      updated.lastActivityAt,
      agentId
    );
    return updated;
  }

  getWorker(agentId: string): WorkerRecord | undefined {
    const stmt = this.db.prepare("SELECT * FROM workers WHERE agent_id = ?");
    const row = stmt.get(agentId) as WorkerRow | undefined;
    return row ? this.mapWorkerRow(row) : undefined;
  }

  listWorkers(filter: ListWorkersFilter = {}): WorkerRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.repoPath) {
      clauses.push("repo_path = ?");
      params.push(filter.repoPath);
    }
    if (filter.groupId) {
      clauses.push("group_id = ?");
      params.push(filter.groupId);
    }
    if (filter.statusFilter && filter.statusFilter.length > 0) {
      const placeholders = filter.statusFilter.map(() => "?").join(", ");
      clauses.push(`status IN (${placeholders})`);
      params.push(...filter.statusFilter);
    } else if (!filter.includeAll) {
      clauses.push("status NOT IN ('stopped', 'completed', 'failed')");
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const stmt = this.db.prepare(
      `SELECT * FROM workers ${whereSql} ORDER BY created_at DESC`
    );
    const rows = stmt.all(...params) as unknown as WorkerRow[];
    return rows.map((row) => this.mapWorkerRow(row));
  }

  markOrphanedWorkersOnStartup(): number {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE workers
      SET status = 'paused',
          last_error = COALESCE(last_error, 'Daemon restarted while worker was active'),
          updated_at = ?
      WHERE status IN ('starting', 'running', 'waiting_input')
    `);
    const res = stmt.run(now);
    const pendingStmt = this.db.prepare(`
      UPDATE pending_requests
      SET status = 'cancelled',
          resolved_at = ?
      WHERE status = 'pending'
    `);
    pendingStmt.run(now);
    return Number(res.changes ?? 0);
  }

  createPendingRequest(req: PendingRequestRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO pending_requests (
        request_id, agent_id, kind, status, title, tool_name, command,
        paths_json, options_json, reason, decision, decision_reason,
        created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      req.requestId,
      req.agentId,
      req.kind,
      req.status,
      req.title,
      req.toolName ?? null,
      req.command ?? null,
      JSON.stringify(req.paths),
      JSON.stringify(req.options),
      req.reason ?? null,
      req.decision ?? null,
      req.decisionReason ?? null,
      req.createdAt,
      req.resolvedAt ?? null
    );
  }

  resolvePendingRequest(
    requestId: string,
    status: PendingRequestStatus,
    decision?: DecisionType,
    decisionReason?: string
  ): PendingRequestRecord | undefined {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE pending_requests
      SET status = ?, decision = ?, decision_reason = ?, resolved_at = ?
      WHERE request_id = ?
    `);
    stmt.run(
      status,
      decision ?? null,
      decisionReason ?? null,
      now,
      requestId
    );
    return this.getPendingRequest(requestId);
  }

  getPendingRequest(requestId: string): PendingRequestRecord | undefined {
    const stmt = this.db.prepare(
      "SELECT * FROM pending_requests WHERE request_id = ?"
    );
    const row = stmt.get(requestId) as PendingRequestRow | undefined;
    return row ? this.mapPendingRow(row) : undefined;
  }

  listPendingRequests(
    agentId: string,
    onlyPending = true
  ): PendingRequestRecord[] {
    const sql = onlyPending
      ? "SELECT * FROM pending_requests WHERE agent_id = ? AND status = 'pending' ORDER BY created_at ASC"
      : "SELECT * FROM pending_requests WHERE agent_id = ? ORDER BY created_at ASC";
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(agentId) as unknown as PendingRequestRow[];
    return rows.map((row) => this.mapPendingRow(row));
  }

  countPendingRequests(agentId: string): number {
    const stmt = this.db.prepare(
      "SELECT COUNT(*) as cnt FROM pending_requests WHERE agent_id = ? AND status = 'pending'"
    );
    const row = stmt.get(agentId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  appendEvent(event: NormalizedEvent): NormalizedEvent {
    const file = agentLogPath(this.paths, event.agentId);
    const currentSeq = (this.eventCounters.get(event.agentId) ?? 0) + 1;
    this.eventCounters.set(event.agentId, currentSeq);
    const record: NormalizedEvent = {
      ...event,
      seq: event.seq ?? currentSeq,
    };
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  readEvents(
    agentId: string,
    options: { tailLines?: number; cursor?: number } = {}
  ): ReadEventsResult {
    const file = agentLogPath(this.paths, agentId);
    if (!fs.existsSync(file)) {
      return { events: [], totalLines: 0, nextCursor: 0 };
    }
    const content = fs.readFileSync(file, "utf8");
    const rawLines = content.split("\n").filter((l) => l.trim().length > 0);
    const totalLines = rawLines.length;

    let sliceStart = 0;
    if (typeof options.cursor === "number" && options.cursor >= 0) {
      sliceStart = Math.min(options.cursor, totalLines);
    } else if (typeof options.tailLines === "number" && options.tailLines > 0) {
      sliceStart = Math.max(0, totalLines - options.tailLines);
    }

    const slice = rawLines.slice(sliceStart);
    const events: NormalizedEvent[] = [];
    for (const line of slice) {
      try {
        events.push(JSON.parse(line) as NormalizedEvent);
      } catch {
        // Ignore malformed lines
      }
    }
    return {
      events,
      totalLines,
      nextCursor: sliceStart + slice.length,
    };
  }

  private mapWorkerRow(row: WorkerRow): WorkerRecord {
    return {
      agentId: row.agent_id,
      groupId: row.group_id ?? undefined,
      repoPath: row.repo_path,
      provider: row.provider as WorkerRecord["provider"],
      model: row.model ?? undefined,
      role: row.role,
      prompt: row.prompt,
      workspaceMode: row.workspace_mode as WorkerRecord["workspaceMode"],
      worktreePath: row.worktree_path ?? undefined,
      workingDir: row.working_dir,
      branch: row.branch ?? undefined,
      baseRef: row.base_ref ?? undefined,
      permission: row.permission as WorkerRecord["permission"],
      status: row.status as WorkerStatus,
      providerSessionId: row.provider_session_id ?? undefined,
      forkedFrom: row.forked_from ?? undefined,
      forkStrategy: (row.fork_strategy ?? undefined) as WorkerRecord["forkStrategy"],
      lastMessage: row.last_message ?? undefined,
      lastError: row.last_error ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastActivityAt: row.last_activity_at,
    };
  }

  private mapPendingRow(row: PendingRequestRow): PendingRequestRecord {
    return {
      requestId: row.request_id,
      agentId: row.agent_id,
      kind: row.kind as PendingRequestRecord["kind"],
      status: row.status as PendingRequestStatus,
      title: row.title,
      toolName: row.tool_name ?? undefined,
      command: row.command ?? undefined,
      paths: JSON.parse(row.paths_json) as string[],
      options: JSON.parse(row.options_json) as PendingRequestRecord["options"],
      reason: row.reason ?? undefined,
      decision: (row.decision ?? undefined) as PermissionDecision | undefined,
      decisionReason: row.decision_reason ?? undefined,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? undefined,
    };
  }
}
