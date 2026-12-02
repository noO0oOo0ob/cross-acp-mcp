import type {
  DaemonConfig,
  NormalizedEvent,
  PermissionDecision,
  PermissionOption,
  PermissionPreset,
  ProviderName,
  WorkspaceMode,
} from "../types.js";

export class ProviderNotAvailableError extends Error {
  readonly provider: ProviderName;
  readonly command: string;
  readonly installHint: string;

  constructor(provider: ProviderName, command: string, installHint: string) {
    super(
      `Provider "${provider}" ACP adapter/CLI ("${command}") is not installed or not in PATH. Install it via: ${installHint}`
    );
    this.name = "ProviderNotAvailableError";
    this.provider = provider;
    this.command = command;
    this.installHint = installHint;
  }
}

export interface AcpLaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface DriverStartOptions {
  agentId: string;
  provider: ProviderName;
  workingDir: string;
  workspaceMode: WorkspaceMode;
  permission: PermissionPreset;
  model?: string;
  resumeSessionId?: string;
  forkSessionId?: string;
  daemonConfig: DaemonConfig;
}

export interface PermissionRequestHandlerInput {
  rawParams: Record<string, unknown>;
}

export interface PermissionRequestHandlerOutput {
  decision: PermissionDecision;
  optionId?: string;
  reason?: string;
}

export interface DriverCallbacks {
  onEvent: (event: Omit<NormalizedEvent, "seq">) => void;
  onPermissionRequest: (
    input: PermissionRequestHandlerInput
  ) => Promise<PermissionRequestHandlerOutput>;
  onExit: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void;
}

export interface AgentDriver {
  readonly provider: ProviderName;
  start(
    options: DriverStartOptions,
    callbacks: DriverCallbacks
  ): Promise<{ sessionId: string; forkedNatively?: boolean }>;
  prompt(text: string): Promise<{ stopReason: string; assistantText: string }>;
  cancel(): Promise<void>;
  stop(): Promise<void>;
  isAlive(): boolean;
}

export function pickPermissionOptionId(
  options: PermissionOption[],
  decision: PermissionDecision
): string | undefined {
  if (options.length === 0) return undefined;

  const findByKind = (kinds: string[]): PermissionOption | undefined =>
    options.find((o) => o.kind && kinds.includes(o.kind.toLowerCase()));

  const findByName = (re: RegExp): PermissionOption | undefined =>
    options.find((o) => re.test(o.name) || re.test(o.optionId));

  if (decision === "allow_always") {
    return (
      findByKind(["allow_always"])?.optionId ??
      findByName(/always/i)?.optionId ??
      findByKind(["allow_once"])?.optionId ??
      findByName(/allow|approve|yes/i)?.optionId ??
      options[0]?.optionId
    );
  }

  if (decision === "allow_once") {
    return (
      findByKind(["allow_once"])?.optionId ??
      findByName(/once|allow|approve|yes/i)?.optionId ??
      findByKind(["allow_always"])?.optionId ??
      options[0]?.optionId
    );
  }

  // deny
  return (
    findByKind(["reject_once", "reject_always"])?.optionId ??
    findByName(/reject|deny|cancel|no/i)?.optionId
  );
}
