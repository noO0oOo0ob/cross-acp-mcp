export type BuiltInProviderName = "agy" | "devin" | "codex" | "claude" | "pi";

export type ProviderName = BuiltInProviderName | (string & {});

export type HarnessName = "agy" | "claude" | "codex" | "pi";

export type SessionSourceKind = "agy" | "claude" | "codex" | "pi" | "t3" | "cross-acp";

export type ForkStrategy = "native_fork" | "portable_context";

export type PermissionPreset = "read-only" | "workspace-auto" | "full-auto";

export type WorkspaceMode = "inherit" | "worktree";

export type WorkerStatus =
  | "starting"
  | "running"
  | "waiting_input"
  | "paused"
  | "idle"
  | "completed"
  | "failed"
  | "stopped";

export type NotificationEventKind =
  | "idle"
  | "completed"
  | "failed"
  | "waiting_input"
  | "paused";

export interface WorkerNotificationRecord {
  id: number;
  agentId: string;
  repoPath: string;
  groupId?: string;
  provider: ProviderName;
  role: string;
  eventKind: NotificationEventKind;
  status: WorkerStatus;
  branch?: string;
  summary?: string;
  error?: string;
  pendingRequests: PendingRequestRecord[];
  createdAt: string;
  ackedAt?: string;
}

export type WaitWorkersReason =
  | "waiting_input"
  | "completed"
  | "timeout"
  | "running";

export type PendingRequestKind = "permission" | "question";

export type PendingRequestStatus =
  | "pending"
  | "resolved"
  | "timed_out"
  | "cancelled";

export type PermissionDecision = "allow_once" | "allow_always" | "deny";

export type PolicyAction = "allow" | "ask_master" | "deny";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PendingRequestRecord {
  requestId: string;
  agentId: string;
  kind: PendingRequestKind;
  status: PendingRequestStatus;
  title: string;
  toolName?: string;
  command?: string;
  paths: string[];
  options: PermissionOption[];
  reason?: string;
  decision?: PermissionDecision;
  decisionReason?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface WorkerRecord {
  agentId: string;
  groupId?: string;
  repoPath: string;
  provider: ProviderName;
  model?: string;
  role: string;
  prompt: string;
  workspaceMode: WorkspaceMode;
  worktreePath?: string;
  workingDir: string;
  branch?: string;
  baseRef?: string;
  permission: PermissionPreset;
  status: WorkerStatus;
  providerSessionId?: string;
  forkedFrom?: string;
  forkStrategy?: ForkStrategy;
  lastMessage?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
}

export type NormalizedEventType =
  | "session_started"
  | "assistant_delta"
  | "assistant_message"
  | "thought_delta"
  | "tool_call_started"
  | "tool_call_finished"
  | "permission_requested"
  | "permission_resolved"
  | "turn_completed"
  | "status_changed"
  | "error"
  | "exited";

export interface NormalizedEvent {
  seq?: number;
  ts: string;
  agentId: string;
  type: NormalizedEventType;
  data: Record<string, unknown>;
}

export interface PolicyRule {
  id?: string;
  action: PolicyAction;
  providers?: ProviderName[];
  commandRegex?: string;
  pathPrefixes?: string[];
  reason?: string;
}

export interface PolicyConfig {
  rules: PolicyRule[];
}

export interface ProviderOverrideConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  description?: string;
  installHint?: string;
}

export interface DaemonConfig {
  host: string;
  port: number;
  permissionTimeoutSec: number;
  providers: Record<string, ProviderOverrideConfig | undefined>;
}

export interface ForkFromInput {
  conversation_id: string;
  source_harness?: "auto" | SessionSourceKind;
  query_index?: number;
  max_tokens?: number;
}

export interface SpawnTaskInput {
  provider: ProviderName;
  model?: string;
  role: string;
  prompt: string;
  workspace?: WorkspaceMode;
  base_ref?: string;
  permission?: PermissionPreset;
  fork_from?: ForkFromInput;
}

export interface SpawnBatchInput {
  repo_path: string;
  group_id?: string;
  tasks: SpawnTaskInput[];
}

export interface SpawnTaskResult {
  agent_id?: string;
  provider: ProviderName;
  role: string;
  status: WorkerStatus | "error";
  worktree_path?: string;
  branch?: string;
  forked_from?: string;
  fork_strategy?: ForkStrategy;
  error?: string;
  install_hint?: string;
}

export interface PolicyEvaluationContext {
  provider: ProviderName;
  permission: PermissionPreset;
  workingDir: string;
  workspaceMode: WorkspaceMode;
  toolName?: string;
  toolKind?: string;
  title?: string;
  command?: string;
  paths: string[];
}

export interface PolicyEvaluationResult {
  action: PolicyAction;
  reason: string;
  matchedRuleId?: string;
  isHardRedline?: boolean;
}

export interface ProviderCheckResult {
  provider: ProviderName;
  available: boolean;
  command: string;
  resolvedPath?: string;
  args: string[];
  installHint: string;
  note?: string;
}
