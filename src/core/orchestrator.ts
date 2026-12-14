import crypto from "node:crypto";
import path from "node:path";
import type { AppPaths } from "../daemon/config.js";
import {
  checkAllProviders,
  checkProvider,
  createDefaultDriver,
  type DriverFactory,
} from "../drivers/index.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type PermissionRequestHandlerOutput,
} from "../drivers/types.js";
import type {
  DaemonConfig,
  ForkStrategy,
  NotificationEventKind,
  PendingRequestRecord,
  PermissionDecision,
  PermissionPreset,
  ProviderCheckResult,
  SessionSourceKind,
  SpawnBatchInput,
  SpawnTaskResult,
  WaitWorkersReason,
  WorkerNotificationRecord,
  WorkerRecord,
  WorkerStatus,
  WorkspaceMode,
} from "../types.js";
import { buildForkHandoff } from "./context-handoff.js";
import { extractPermissionContext, PolicyGate } from "./policy-gate.js";
import {
  SessionQueryService,
  type SessionQueryInput,
} from "./session-query.js";
import {
  Store,
  type DrainNotificationsFilter,
  type ListWorkersFilter,
} from "./store.js";
import { TranscriptReader } from "./transcript-reader.js";
import { WorktreeManager } from "./worktree.js";

const HEADLESS_WORKER_PREAMBLE = [
  "[cross-acp headless worker mode]",
  "You are an autonomous sub-agent orchestrated by a Master Agent (not directly by a human).",
  "- Do NOT pause to ask clarifying questions for minor style preferences or reversible implementation choices.",
  "- Follow existing codebase conventions and best practices directly, and list any key assumptions in your final summary.",
  "- Only stop and begin your response with `[BLOCKED]` if you hit a hard blocker you cannot infer (e.g., missing secret/credentials, irreconcilable architectural conflict, or destructive data risk).",
  "---",
  "",
].join("\n");

const SETTLED_STATUSES = new Set<WorkerStatus>([
  "idle",
  "completed",
  "failed",
  "stopped",
  "paused",
]);

interface PendingPermissionDeferred {
  requestId: string;
  agentId: string;
  resolve: (out: PermissionRequestHandlerOutput) => void;
  timer: NodeJS.Timeout;
}

interface WaiterEntry {
  agentIds: Set<string>;
  check: () => boolean;
  wake: () => void;
}

export interface WaitWorkersInput {
  agentIds?: string[];
  groupId?: string;
  repoPath?: string;
  mode?: "any" | "all";
  timeoutSec?: number;
  ackNotifications?: boolean;
}

export interface WaitWorkersResult {
  reason: WaitWorkersReason;
  workers: Array<{
    agent_id: string;
    provider: string;
    role: string;
    status: WorkerStatus;
    branch?: string;
    last_message?: string;
    last_error?: string;
    pending_requests: PendingRequestRecord[];
  }>;
}

export interface BindSessionWorkersInput {
  sessionId: string;
  harness: string;
  agentIds: string[];
  repoPath: string;
}

export interface ReplyWorkerInput {
  agentId: string;
  requestId?: string;
  decision?: PermissionDecision;
  reason?: string;
  message?: string;
}

export interface InspectWorkerInput {
  agentId: string;
  view: "summary" | "logs" | "diff";
  tailLines?: number;
  cursor?: number;
  includePatch?: boolean;
}

export interface StopWorkersInput {
  agentIds: string[];
  cleanupWorktree?: boolean;
  deleteBranch?: boolean;
}

export interface SessionForkToolInput {
  conversationId: string;
  sourceHarness?: "auto" | SessionSourceKind;
  queryIndex?: number;
  maxTokens?: number;
}

export interface OrchestratorOptions {
  paths: AppPaths;
  config: DaemonConfig;
  store?: Store;
  worktreeManager?: WorktreeManager;
  policyGate?: PolicyGate;
  driverFactory?: DriverFactory;
  skipBinaryPrecheck?: boolean;
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  handoffDir?: string;
}

export class Orchestrator {
  readonly paths: AppPaths;
  readonly config: DaemonConfig;
  readonly store: Store;
  readonly worktreeManager: WorktreeManager;
  readonly policyGate: PolicyGate;
  readonly transcriptReader: TranscriptReader;
  readonly sessionQueryService: SessionQueryService;

  private readonly driverFactory: DriverFactory;
  private readonly skipBinaryPrecheck: boolean;
  private readonly handoffDir?: string;
  private readonly drivers = new Map<string, AgentDriver>();
  private readonly pendingPermissions = new Map<string, PendingPermissionDeferred>();
  private readonly waiters = new Set<WaiterEntry>();
  private readonly activeTurns = new Set<string>();
  private readonly notificationListeners = new Set<
    (notification: WorkerNotificationRecord) => void
  >();

  constructor(options: OrchestratorOptions) {
    this.paths = options.paths;
    this.config = options.config;
    this.store = options.store ?? new Store(options.paths);
    this.worktreeManager =
      options.worktreeManager ?? new WorktreeManager(options.paths);
    this.policyGate = options.policyGate ?? new PolicyGate(options.paths);
    this.transcriptReader = new TranscriptReader({
      store: this.store,
      homeDir: options.userHomeDir,
      env: options.env,
    });
    this.sessionQueryService = new SessionQueryService({
      reader: this.transcriptReader,
      handoffDir: options.handoffDir,
    });
    this.driverFactory = options.driverFactory ?? createDefaultDriver;
    this.skipBinaryPrecheck = options.skipBinaryPrecheck ?? false;
    this.handoffDir = options.handoffDir;

    this.store.markOrphanedWorkersOnStartup();
  }

  async handleSessionQuery(
    input: SessionQueryInput
  ): Promise<Record<string, unknown>> {
    return this.sessionQueryService.execute(input);
  }

  handleSessionFork(input: SessionForkToolInput): Record<string, unknown> {
    if (!input.conversationId || !input.conversationId.trim()) {
      throw new Error(
        `conversation_id is required for session_fork. Call session_query with action="list" or action="search" to discover sessions first.`
      );
    }

    const session = this.transcriptReader.readSession(
      input.conversationId,
      input.sourceHarness ?? "auto"
    );

    const handoff = buildForkHandoff(session, {
      queryIndex: input.queryIndex,
      maxTokens: input.maxTokens,
      handoffDir: this.handoffDir,
    });

    // Exclude duplicate full_handoff_markdown from JSON payload so inline MCP stays <= 8 KB
    const { full_handoff_markdown: _full, ...publicPayload } = handoff;
    return {
      action: "fork",
      ...publicPayload,
    };
  }

  doctor(): ProviderCheckResult[] {
    return checkAllProviders(this.config);
  }

  onNotification(
    listener: (notification: WorkerNotificationRecord) => void
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  bindSessionWorkers(input: BindSessionWorkersInput): { bound: number } {
    const bound = this.store.bindSessionWorkers(
      input.sessionId,
      input.harness,
      input.agentIds,
      input.repoPath
    );
    return { bound };
  }

  drainNotifications(
    filter: DrainNotificationsFilter = {}
  ): WorkerNotificationRecord[] {
    return this.store.drainNotifications(filter);
  }

  private emitNotification(
    worker: WorkerRecord,
    eventKind: NotificationEventKind,
    extra: {
      summary?: string;
      error?: string;
      pendingRequests?: PendingRequestRecord[];
    } = {}
  ): WorkerNotificationRecord {
    const rawSummary = extra.summary?.trim();
    const summary =
      rawSummary && rawSummary.length > 1200
        ? `${rawSummary.slice(0, 1197)}...`
        : rawSummary;
    const notification = this.store.createNotification({
      agentId: worker.agentId,
      repoPath: worker.repoPath,
      groupId: worker.groupId,
      provider: worker.provider,
      role: worker.role,
      eventKind,
      status: worker.status,
      branch: worker.branch,
      summary,
      error: extra.error,
      pendingRequests: extra.pendingRequests,
    });
    for (const listener of Array.from(this.notificationListeners)) {
      try {
        listener(notification);
      } catch {
        // Never allow a notification subscriber to disrupt worker orchestration
      }
    }
    return notification;
  }

  async spawnBatch(input: SpawnBatchInput): Promise<SpawnTaskResult[]> {
    const repoPath = path.resolve(input.repo_path);
    const results = await Promise.all(
      input.tasks.map((task) =>
        this.spawnSingle(repoPath, input.group_id, task)
      )
    );
    return results;
  }

  private async spawnSingle(
    repoPath: string,
    groupId: string | undefined,
    task: SpawnBatchInput["tasks"][number]
  ): Promise<SpawnTaskResult> {
    const permission: PermissionPreset = task.permission ?? "workspace-auto";
    const workspaceMode: WorkspaceMode =
      task.workspace ?? (permission === "read-only" ? "inherit" : "worktree");

    // Fail-fast check: strictly require ACP adapter/CLI, never fallback to native CLI
    if (!this.skipBinaryPrecheck) {
      const check = checkProvider(task.provider, this.config);
      if (!check.available) {
        return {
          provider: task.provider,
          role: task.role,
          status: "error",
          error: `Provider "${task.provider}" ACP executable ("${check.command}") is not installed or not in PATH.`,
          install_hint: check.installHint,
        };
      }
    }

    // Pre-validate and prepare fork context (fail-fast before creating git worktree)
    let preparedFork:
      | {
          forkedFromLabel: string;
          nativeForkSessionId?: string;
          fullHandoffMarkdown: string;
        }
      | undefined;
    if (task.fork_from) {
      try {
        const sourceSession = this.transcriptReader.readSession(
          task.fork_from.conversation_id,
          task.fork_from.source_harness ?? "auto"
        );
        const handoff = buildForkHandoff(sourceSession, {
          queryIndex: task.fork_from.query_index,
          maxTokens: task.fork_from.max_tokens,
          handoffDir: this.handoffDir,
        });
        const isHeadFork =
          handoff.resolved_query_index === sourceSession.turns.length;
        const canTryNativeFork =
          sourceSession.source === "cross-acp" &&
          sourceSession.provider === task.provider &&
          Boolean(sourceSession.nativeSessionId) &&
          isHeadFork;

        preparedFork = {
          forkedFromLabel: `${sourceSession.source}:${sourceSession.conversationId}#q${handoff.resolved_query_index}`,
          nativeForkSessionId: canTryNativeFork
            ? sourceSession.nativeSessionId
            : undefined,
          fullHandoffMarkdown: handoff.full_handoff_markdown,
        };
      } catch (err) {
        return {
          provider: task.provider,
          role: task.role,
          status: "error",
          error: `Failed to prepare fork context: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const agentId = `wkr_${crypto.randomBytes(6).toString("hex")}`;
    let workingDir = repoPath;
    let worktreePath: string | undefined;
    let branch: string | undefined;
    let baseRef = task.base_ref;

    try {
      if (workspaceMode === "worktree") {
        const wt = await this.worktreeManager.createWorktree(
          repoPath,
          agentId,
          task.role,
          task.base_ref
        );
        workingDir = wt.worktreePath;
        worktreePath = wt.worktreePath;
        branch = wt.branch;
        baseRef = wt.baseRef;
      }
    } catch (err) {
      return {
        provider: task.provider,
        role: task.role,
        status: "error",
        error: `Failed to prepare workspace: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const now = new Date().toISOString();
    const record: WorkerRecord = {
      agentId,
      groupId,
      repoPath,
      provider: task.provider,
      model: task.model,
      role: task.role,
      prompt: task.prompt,
      workspaceMode,
      worktreePath,
      workingDir,
      branch,
      baseRef,
      permission,
      status: "starting",
      forkedFrom: preparedFork?.forkedFromLabel,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };
    this.store.createWorker(record);

    const driver = this.driverFactory(task.provider);
    this.drivers.set(agentId, driver);

    try {
      const { sessionId, forkedNatively } = await this.startDriver(
        driver,
        record,
        undefined,
        preparedFork?.nativeForkSessionId
      );
      const forkStrategy: ForkStrategy | undefined = preparedFork
        ? forkedNatively
          ? "native_fork"
          : "portable_context"
        : undefined;

      this.store.updateWorker(agentId, {
        status: "running",
        providerSessionId: sessionId,
        forkStrategy,
      });
      this.notifyWaiters(agentId);

      // Run initial turn asynchronously so swarm_spawn returns immediately
      const fullPrompt =
        preparedFork && !forkedNatively
          ? `${HEADLESS_WORKER_PREAMBLE}${preparedFork.fullHandoffMarkdown}\n\n---\n## Branch Task Instructions\n${task.prompt}`
          : `${HEADLESS_WORKER_PREAMBLE}${task.prompt}`;
      this.runTurnAsync(agentId, driver, fullPrompt);

      return {
        agent_id: agentId,
        provider: task.provider,
        role: task.role,
        status: "running",
        worktree_path: worktreePath,
        branch,
        ...(preparedFork
          ? {
              forked_from: preparedFork.forkedFromLabel,
              fork_strategy: forkStrategy,
            }
          : {}),
      };
    } catch (err) {
      this.drivers.delete(agentId);
      const errMsg = err instanceof Error ? err.message : String(err);
      this.store.updateWorker(agentId, {
        status: "failed",
        lastError: errMsg,
      });
      this.store.appendEvent({
        ts: new Date().toISOString(),
        agentId,
        type: "error",
        data: { message: errMsg },
      });
      this.notifyWaiters(agentId);

      return {
        agent_id: agentId,
        provider: task.provider,
        role: task.role,
        status: "error",
        worktree_path: worktreePath,
        branch,
        error: errMsg,
        ...(err instanceof ProviderNotAvailableError
          ? { install_hint: err.installHint }
          : {}),
      };
    }
  }

  private async startDriver(
    driver: AgentDriver,
    worker: WorkerRecord,
    resumeSessionId?: string,
    forkSessionId?: string
  ): Promise<{ sessionId: string; forkedNatively?: boolean }> {
    return driver.start(
      {
        agentId: worker.agentId,
        provider: worker.provider,
        workingDir: worker.workingDir,
        workspaceMode: worker.workspaceMode,
        permission: worker.permission,
        model: worker.model,
        resumeSessionId,
        forkSessionId,
        daemonConfig: this.config,
      },
      {
        onEvent: (event) => {
          this.store.appendEvent(event);
          this.store.updateWorker(worker.agentId, {
            lastActivityAt: event.ts,
          });
        },
        onPermissionRequest: (input) =>
          this.handlePermissionRequest(worker.agentId, input.rawParams),
        onExit: (code, signal, stderrTail) => {
          this.handleDriverExit(worker.agentId, code, signal, stderrTail);
        },
      }
    );
  }

  private runTurnAsync(
    agentId: string,
    driver: AgentDriver,
    promptText: string
  ): void {
    this.activeTurns.add(agentId);
    void driver
      .prompt(promptText)
      .then(({ assistantText }) => {
        this.activeTurns.delete(agentId);
        const current = this.store.getWorker(agentId);
        if (!current || current.status === "stopped") return;

        // Check if headless worker explicitly signaled a hard blocker
        if (/^\s*\[BLOCKED\]/i.test(assistantText)) {
          const requestId = `req_${crypto.randomBytes(5).toString("hex")}`;
          const req: PendingRequestRecord = {
            requestId,
            agentId,
            kind: "question",
            status: "pending",
            title: "Worker reported a hard blocker",
            paths: [],
            options: [],
            reason: assistantText.slice(0, 2000),
            createdAt: new Date().toISOString(),
          };
          this.store.createPendingRequest(req);
          const updated =
            this.store.updateWorker(agentId, {
              status: "waiting_input",
              lastMessage: assistantText,
            }) ?? { ...current, status: "waiting_input" as const, lastMessage: assistantText };
          this.store.appendEvent({
            ts: new Date().toISOString(),
            agentId,
            type: "status_changed",
            data: { status: "waiting_input", reason: "worker_blocked", requestId },
          });
          this.emitNotification(updated, "waiting_input", {
            summary: assistantText,
            pendingRequests: [req],
          });
        } else {
          const finalMessage = assistantText || current.lastMessage;
          const updated =
            this.store.updateWorker(agentId, {
              status: "idle",
              lastMessage: finalMessage,
            }) ?? { ...current, status: "idle" as const, lastMessage: finalMessage };
          this.store.appendEvent({
            ts: new Date().toISOString(),
            agentId,
            type: "status_changed",
            data: { status: "idle" },
          });
          this.emitNotification(updated, "idle", {
            summary: finalMessage,
          });
        }
        this.notifyWaiters(agentId);
      })
      .catch((err) => {
        this.activeTurns.delete(agentId);
        const current = this.store.getWorker(agentId);
        if (!current || current.status === "stopped" || current.status === "paused") {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const updated =
          this.store.updateWorker(agentId, {
            status: "failed",
            lastError: msg,
          }) ?? { ...current, status: "failed" as const, lastError: msg };
        this.store.appendEvent({
          ts: new Date().toISOString(),
          agentId,
          type: "error",
          data: { message: msg },
        });
        this.emitNotification(updated, "failed", { error: msg });
        this.notifyWaiters(agentId);
      });
  }

  private async handlePermissionRequest(
    agentId: string,
    rawParams: Record<string, unknown>
  ): Promise<PermissionRequestHandlerOutput> {
    const worker = this.store.getWorker(agentId);
    if (!worker) {
      return { decision: "deny", reason: "Worker not found" };
    }

    const { ctx, title, options } = extractPermissionContext(rawParams, {
      provider: worker.provider,
      permission: worker.permission,
      workingDir: worker.workingDir,
      workspaceMode: worker.workspaceMode,
    });

    const evalResult = this.policyGate.evaluate(ctx);

    this.store.appendEvent({
      ts: new Date().toISOString(),
      agentId,
      type: "permission_requested",
      data: {
        title,
        toolName: ctx.toolName,
        command: ctx.command,
        paths: ctx.paths,
        policyAction: evalResult.action,
        policyReason: evalResult.reason,
        matchedRuleId: evalResult.matchedRuleId,
      },
    });

    // Fast path 1: Auto-allowed by Policy Gate
    if (evalResult.action === "allow") {
      this.store.appendEvent({
        ts: new Date().toISOString(),
        agentId,
        type: "permission_resolved",
        data: {
          decision: "allow_once",
          resolvedBy: "policy_gate",
          reason: evalResult.reason,
        },
      });
      return { decision: "allow_once", reason: evalResult.reason };
    }

    // Fast path 2: Auto-denied by Policy Gate (hard redline, read-only, or policy deny)
    if (evalResult.action === "deny") {
      this.store.appendEvent({
        ts: new Date().toISOString(),
        agentId,
        type: "permission_resolved",
        data: {
          decision: "deny",
          resolvedBy: "policy_gate",
          reason: evalResult.reason,
        },
      });
      return { decision: "deny", reason: evalResult.reason };
    }

    // Slow path: Escalate to Master Agent (Master-Agent-in-the-loop)
    const requestId = `req_${crypto.randomBytes(5).toString("hex")}`;
    const record: PendingRequestRecord = {
      requestId,
      agentId,
      kind: "permission",
      status: "pending",
      title,
      toolName: ctx.toolName,
      command: ctx.command,
      paths: ctx.paths,
      options,
      reason: evalResult.reason,
      createdAt: new Date().toISOString(),
    };
    this.store.createPendingRequest(record);
    const updatedWaiting =
      this.store.updateWorker(agentId, { status: "waiting_input" }) ?? {
        ...worker,
        status: "waiting_input" as const,
      };
    this.store.appendEvent({
      ts: new Date().toISOString(),
      agentId,
      type: "status_changed",
      data: { status: "waiting_input", requestId, reason: evalResult.reason },
    });
    this.emitNotification(updatedWaiting, "waiting_input", {
      summary: `${title}${ctx.command ? `: ${ctx.command}` : ""}`,
      pendingRequests: [record],
    });
    this.notifyWaiters(agentId);

    const timeoutMs = this.config.permissionTimeoutSec * 1000;

    return new Promise<PermissionRequestHandlerOutput>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId);
        this.store.resolvePendingRequest(
          requestId,
          "timed_out",
          "deny",
          `Timed out after ${this.config.permissionTimeoutSec}s waiting for Master Agent`
        );
        const timeoutErr = `Permission request ${requestId} timed out after ${this.config.permissionTimeoutSec}s`;
        const updatedPaused = this.store.updateWorker(agentId, {
          status: "paused",
          lastError: timeoutErr,
        });
        this.store.appendEvent({
          ts: new Date().toISOString(),
          agentId,
          type: "permission_resolved",
          data: {
            requestId,
            decision: "deny",
            resolvedBy: "timeout_safeguard",
          },
        });
        if (updatedPaused) {
          this.emitNotification(updatedPaused, "paused", { error: timeoutErr });
        }
        this.notifyWaiters(agentId);
        resolve({ decision: "deny", reason: "Master approval timed out" });
      }, timeoutMs);

      this.pendingPermissions.set(requestId, {
        requestId,
        agentId,
        resolve,
        timer,
      });
    });
  }

  private handleDriverExit(
    agentId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string
  ): void {
    this.drivers.delete(agentId);

    // Cancel any open pending permissions for this agent
    for (const [reqId, deferred] of this.pendingPermissions.entries()) {
      if (deferred.agentId === agentId) {
        clearTimeout(deferred.timer);
        this.pendingPermissions.delete(reqId);
        this.store.resolvePendingRequest(reqId, "cancelled", "deny", "Worker exited");
        deferred.resolve({ decision: "deny", reason: "Worker exited" });
      }
    }

    const current = this.store.getWorker(agentId);
    if (!current || current.status === "stopped") {
      this.notifyWaiters(agentId);
      return;
    }

    if (code === 0) {
      const wasAlreadyIdle =
        current.status === "idle" || current.status === "completed";
      const updated =
        this.store.updateWorker(agentId, { status: "completed" }) ?? {
          ...current,
          status: "completed" as const,
        };
      if (!wasAlreadyIdle) {
        this.emitNotification(updated, "completed", {
          summary: updated.lastMessage,
        });
      }
    } else if (current.status !== "failed") {
      const errMsg =
        stderrTail ||
        `ACP process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
      const updated =
        this.store.updateWorker(agentId, {
          status: "failed",
          lastError: errMsg,
        }) ?? { ...current, status: "failed" as const, lastError: errMsg };
      this.emitNotification(updated, "failed", { error: errMsg });
    }
    this.notifyWaiters(agentId);
  }

  async waitForWorkers(input: WaitWorkersInput): Promise<WaitWorkersResult> {
    const mode = input.mode ?? "any";
    const timeoutSec = Math.min(Math.max(input.timeoutSec ?? 120, 0), 300);
    const shouldAck = input.ackNotifications ?? true;

    let agentIds = Array.from(new Set(input.agentIds ?? [])).filter(Boolean);
    if (agentIds.length === 0 && (input.groupId || input.repoPath)) {
      const scoped = this.store.listWorkers({
        groupId: input.groupId,
        repoPath: input.repoPath ? path.resolve(input.repoPath) : undefined,
      });
      agentIds = scoped.map((w) => w.agentId);
    }

    if (agentIds.length === 0) {
      return { reason: "completed", workers: [] };
    }

    const evaluate = (): "waiting_input" | "completed" | null => {
      const records = agentIds
        .map((id) => this.store.getWorker(id))
        .filter((w): w is WorkerRecord => Boolean(w));

      if (records.length === 0) {
        return "completed";
      }

      // Highest priority: immediately wake on ANY worker entering waiting_input
      if (records.some((w) => w.status === "waiting_input")) {
        return "waiting_input";
      }

      if (mode === "any") {
        if (records.some((w) => SETTLED_STATUSES.has(w.status))) {
          return "completed";
        }
      } else {
        if (records.every((w) => SETTLED_STATUSES.has(w.status))) {
          return "completed";
        }
      }
      return null;
    };

    const finalize = (reason: WaitWorkersReason): WaitWorkersResult => {
      const result = this.buildWaitResult(reason, agentIds);
      if (shouldAck && (reason === "waiting_input" || reason === "completed")) {
        const observedIds = result.workers
          .filter(
            (w) =>
              w.status === "waiting_input" || SETTLED_STATUSES.has(w.status)
          )
          .map((w) => w.agent_id);
        this.store.ackNotificationsForAgents(observedIds);
      }
      return result;
    };

    const immediate = evaluate();
    if (immediate) {
      return finalize(immediate);
    }

    // timeout_sec === 0 acts as a non-blocking instant batch status check
    if (timeoutSec === 0) {
      return finalize("running");
    }

    return new Promise<WaitWorkersResult>((resolve) => {
      let settled = false;
      const entry: WaiterEntry = {
        agentIds: new Set(agentIds),
        check: () => evaluate() !== null,
        wake: () => {
          if (settled) return;
          const reason = evaluate();
          if (!reason) return;
          settled = true;
          clearTimeout(timer);
          this.waiters.delete(entry);
          resolve(finalize(reason));
        },
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters.delete(entry);
        resolve(finalize("timeout"));
      }, timeoutSec * 1000);

      this.waiters.add(entry);
    });
  }

  private buildWaitResult(
    reason: WaitWorkersReason,
    agentIds: string[]
  ): WaitWorkersResult {
    const workers = agentIds.map((id) => {
      const w = this.store.getWorker(id);
      if (!w) {
        return {
          agent_id: id,
          provider: "unknown",
          role: "unknown",
          status: "failed" as WorkerStatus,
          last_error: "Worker not found",
          pending_requests: [],
        };
      }
      return {
        agent_id: w.agentId,
        provider: w.provider,
        role: w.role,
        status: w.status,
        branch: w.branch,
        last_message: w.lastMessage,
        last_error: w.lastError,
        pending_requests: this.store.listPendingRequests(w.agentId, true),
      };
    });

    return { reason, workers };
  }

  async replyToWorker(input: ReplyWorkerInput): Promise<{
    agent_id: string;
    status: WorkerStatus;
    action: string;
    resolved_request_id?: string;
  }> {
    const worker = this.store.getWorker(input.agentId);
    if (!worker) {
      throw new Error(`Worker "${input.agentId}" not found`);
    }

    // 1. Permission approval/denial path
    if (input.decision) {
      const targetReqId =
        input.requestId ??
        this.store
          .listPendingRequests(worker.agentId, true)
          .find((r) => r.kind === "permission")?.requestId;

      if (!targetReqId) {
        throw new Error(
          `No pending permission request found for worker "${worker.agentId}"`
        );
      }

      const deferred = this.pendingPermissions.get(targetReqId);
      if (!deferred) {
        throw new Error(
          `Pending permission request "${targetReqId}" is no longer active`
        );
      }

      clearTimeout(deferred.timer);
      this.pendingPermissions.delete(targetReqId);
      this.store.resolvePendingRequest(
        targetReqId,
        "resolved",
        input.decision,
        input.reason
      );

      const remainingPending = this.store.countPendingRequests(worker.agentId);
      const nextStatus: WorkerStatus =
        remainingPending > 0 ? "waiting_input" : "running";
      this.store.updateWorker(worker.agentId, { status: nextStatus });

      this.store.appendEvent({
        ts: new Date().toISOString(),
        agentId: worker.agentId,
        type: "permission_resolved",
        data: {
          requestId: targetReqId,
          decision: input.decision,
          reason: input.reason,
          resolvedBy: "master_agent",
        },
      });

      deferred.resolve({
        decision: input.decision,
        reason: input.reason,
      });

      // If Master also provided a follow-up correction message along with deny, wait or queue?
      // For now, keep approval atomic; Master can send follow-up once turn settles.
      this.store.ackNotificationsForAgents([worker.agentId], ["waiting_input"]);
      this.notifyWaiters(worker.agentId);
      return {
        agent_id: worker.agentId,
        status: nextStatus,
        action: `permission_${input.decision}`,
        resolved_request_id: targetReqId,
      };
    }

    // 2. Follow-up / answer question path
    if (input.message && input.message.trim().length > 0) {
      if (this.activeTurns.has(worker.agentId)) {
        throw new Error(
          `Worker "${worker.agentId}" is currently executing a turn. Wait for it to become idle or waiting_input first.`
        );
      }

      // Resolve any open question requests
      const openQuestions = this.store
        .listPendingRequests(worker.agentId, true)
        .filter((r) => r.kind === "question");
      for (const q of openQuestions) {
        this.store.resolvePendingRequest(
          q.requestId,
          "resolved",
          undefined,
          input.message
        );
      }

      let driver = this.drivers.get(worker.agentId);
      if (!driver || !driver.isAlive()) {
        driver = this.driverFactory(worker.provider);
        this.drivers.set(worker.agentId, driver);
        const { sessionId } = await this.startDriver(
          driver,
          worker,
          worker.providerSessionId
        );
        this.store.updateWorker(worker.agentId, {
          providerSessionId: sessionId,
        });
      }

      this.store.updateWorker(worker.agentId, {
        status: "running",
        lastError: undefined,
      });
      this.store.ackNotificationsForAgents([worker.agentId]);
      this.notifyWaiters(worker.agentId);
      this.runTurnAsync(worker.agentId, driver, input.message);

      return {
        agent_id: worker.agentId,
        status: "running",
        action: "message_sent",
        resolved_request_id: openQuestions[0]?.requestId,
      };
    }

    throw new Error(
      "swarm_reply requires either `decision` (for permission approval) or `message` (for answering/follow-up)"
    );
  }

  listWorkers(filter: ListWorkersFilter = {}): Array<{
    agent_id: string;
    group_id?: string;
    repo_path: string;
    provider: string;
    role: string;
    status: WorkerStatus;
    permission: PermissionPreset;
    workspace_mode: WorkspaceMode;
    branch?: string;
    forked_from?: string;
    fork_strategy?: ForkStrategy;
    elapsed_sec: number;
    pending_requests_count: number;
    last_activity: string;
  }> {
    const normalizedFilter: ListWorkersFilter = {
      ...filter,
      repoPath: filter.repoPath ? path.resolve(filter.repoPath) : undefined,
    };
    const nowMs = Date.now();
    return this.store.listWorkers(normalizedFilter).map((w) => ({
      agent_id: w.agentId,
      group_id: w.groupId,
      repo_path: w.repoPath,
      provider: w.provider,
      role: w.role,
      status: w.status,
      permission: w.permission,
      workspace_mode: w.workspaceMode,
      branch: w.branch,
      forked_from: w.forkedFrom,
      fork_strategy: w.forkStrategy,
      elapsed_sec: Math.max(
        0,
        Math.floor((nowMs - Date.parse(w.createdAt)) / 1000)
      ),
      pending_requests_count: this.store.countPendingRequests(w.agentId),
      last_activity: w.lastActivityAt,
    }));
  }

  async inspectWorker(input: InspectWorkerInput): Promise<Record<string, unknown>> {
    const worker = this.store.getWorker(input.agentId);
    if (!worker) {
      throw new Error(`Worker "${input.agentId}" not found`);
    }

    if (input.view === "summary") {
      if (SETTLED_STATUSES.has(worker.status)) {
        this.store.ackNotificationsForAgents([worker.agentId], [
          "idle",
          "completed",
          "failed",
          "paused",
        ]);
      }
      return {
        agent_id: worker.agentId,
        group_id: worker.groupId,
        repo_path: worker.repoPath,
        provider: worker.provider,
        model: worker.model,
        role: worker.role,
        status: worker.status,
        permission: worker.permission,
        workspace_mode: worker.workspaceMode,
        working_dir: worker.workingDir,
        worktree_path: worker.worktreePath,
        branch: worker.branch,
        base_ref: worker.baseRef,
        provider_session_id: worker.providerSessionId,
        forked_from: worker.forkedFrom,
        fork_strategy: worker.forkStrategy,
        last_message: worker.lastMessage,
        last_error: worker.lastError,
        pending_requests: this.store.listPendingRequests(worker.agentId, true),
        created_at: worker.createdAt,
        updated_at: worker.updatedAt,
        last_activity_at: worker.lastActivityAt,
      };
    }

    if (input.view === "logs") {
      const res = this.store.readEvents(worker.agentId, {
        tailLines: input.tailLines ?? 50,
        cursor: input.cursor,
      });
      return {
        agent_id: worker.agentId,
        status: worker.status,
        total_lines: res.totalLines,
        next_cursor: res.nextCursor,
        events: res.events,
      };
    }

    // diff view
    const diff = await this.worktreeManager.inspectDiff(worker.workingDir, {
      baseRef: worker.baseRef,
      branch: worker.branch,
      includePatch: input.includePatch ?? false,
    });
    return {
      agent_id: worker.agentId,
      status: worker.status,
      ...diff,
    };
  }

  async stopWorkers(input: StopWorkersInput): Promise<
    Array<{
      agent_id: string;
      status: string;
      removed_worktree: boolean;
      deleted_branch: boolean;
    }>
  > {
    const results: Array<{
      agent_id: string;
      status: string;
      removed_worktree: boolean;
      deleted_branch: boolean;
    }> = [];

    for (const agentId of input.agentIds) {
      const worker = this.store.getWorker(agentId);
      if (!worker) {
        results.push({
          agent_id: agentId,
          status: "not_found",
          removed_worktree: false,
          deleted_branch: false,
        });
        continue;
      }

      // Cancel pending permission requests
      for (const [reqId, deferred] of this.pendingPermissions.entries()) {
        if (deferred.agentId === agentId) {
          clearTimeout(deferred.timer);
          this.pendingPermissions.delete(reqId);
          this.store.resolvePendingRequest(reqId, "cancelled", "deny", "Worker stopped");
          deferred.resolve({ decision: "deny", reason: "Worker stopped" });
        }
      }

      this.store.updateWorker(agentId, { status: "stopped" });
      const driver = this.drivers.get(agentId);
      if (driver) {
        this.drivers.delete(agentId);
        await driver.stop().catch(() => undefined);
      }

      let removedWorktree = false;
      let deletedBranch = false;
      if (
        (input.cleanupWorktree || input.deleteBranch) &&
        worker.workspaceMode === "worktree"
      ) {
        const cleaned = await this.worktreeManager.cleanupWorktree(
          worker.repoPath,
          input.cleanupWorktree ? worker.worktreePath : undefined,
          worker.branch,
          Boolean(input.deleteBranch)
        );
        removedWorktree = cleaned.removedWorktree;
        deletedBranch = cleaned.deletedBranch;
      }

      this.store.appendEvent({
        ts: new Date().toISOString(),
        agentId,
        type: "status_changed",
        data: { status: "stopped", removedWorktree, deletedBranch },
      });
      this.store.ackNotificationsForAgents([agentId]);
      this.notifyWaiters(agentId);

      results.push({
        agent_id: agentId,
        status: "stopped",
        removed_worktree: removedWorktree,
        deleted_branch: deletedBranch,
      });
    }

    return results;
  }

  async shutdown(): Promise<void> {
    for (const [reqId, deferred] of this.pendingPermissions.entries()) {
      clearTimeout(deferred.timer);
      this.pendingPermissions.delete(reqId);
      deferred.resolve({ decision: "deny", reason: "Daemon shutting down" });
    }
    const stopPromises: Promise<void>[] = [];
    for (const [agentId, driver] of this.drivers.entries()) {
      this.store.updateWorker(agentId, { status: "paused" });
      stopPromises.push(driver.stop().catch(() => undefined));
    }
    this.drivers.clear();
    await Promise.all(stopPromises);
    this.store.close();
  }

  private notifyWaiters(agentId: string): void {
    for (const waiter of Array.from(this.waiters)) {
      if (waiter.agentIds.has(agentId) && waiter.check()) {
        waiter.wake();
      }
    }
  }
}
