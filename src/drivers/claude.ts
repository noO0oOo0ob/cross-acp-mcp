import type { DaemonConfig, ProviderCheckResult } from "../types.js";
import { AcpClientDriver } from "./acp-client.js";
import { resolveExecutable } from "./resolve-bin.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type DriverStartOptions,
} from "./types.js";

const INSTALL_HINT =
  "npm i -g @agentclientprotocol/claude-agent-acp  (requires Claude Code CLI authenticated locally)";

export function checkClaudeProvider(config: DaemonConfig): ProviderCheckResult {
  const override = config.providers.claude;
  const command = override?.command ?? "claude-agent-acp";
  const args = override?.args ?? [];
  const resolvedPath = resolveExecutable(command);
  const claudeBin = resolveExecutable("claude");
  return {
    provider: "claude",
    available: Boolean(resolvedPath),
    command,
    resolvedPath,
    args,
    installHint: INSTALL_HINT,
    note: claudeBin ? `claude CLI found at ${claudeBin}` : "claude CLI not found in PATH",
  };
}

export function createClaudeDriver(): AgentDriver {
  return new AcpClientDriver("claude", (options: DriverStartOptions) => {
    const override = options.daemonConfig.providers.claude;
    const command = override?.command ?? "claude-agent-acp";
    const resolved = resolveExecutable(command);
    if (!resolved) {
      throw new ProviderNotAvailableError("claude", command, INSTALL_HINT);
    }

    const args = override?.args ? [...override.args] : [];
    const env: Record<string, string> = { ...(override?.env ?? {}) };
    if (options.model && !env.ANTHROPIC_MODEL) {
      env.ANTHROPIC_MODEL = options.model;
    }

    return {
      command: resolved,
      args,
      env,
    };
  });
}
