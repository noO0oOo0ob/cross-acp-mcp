import type { DaemonConfig, ProviderCheckResult } from "../types.js";
import { AcpClientDriver } from "./acp-client.js";
import { resolveExecutable } from "./resolve-bin.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type DriverStartOptions,
} from "./types.js";

const INSTALL_HINT =
  "npm i -g @agentclientprotocol/codex-acp  (requires Codex CLI authenticated locally)";

export function checkCodexProvider(config: DaemonConfig): ProviderCheckResult {
  const override = config.providers.codex;
  const command = override?.command ?? "codex-acp";
  const args = override?.args ?? [];
  const resolvedPath = resolveExecutable(command);
  const codexBin = resolveExecutable("codex");
  return {
    provider: "codex",
    available: Boolean(resolvedPath),
    command,
    resolvedPath,
    args,
    installHint: INSTALL_HINT,
    note: codexBin ? `codex CLI found at ${codexBin}` : "codex CLI not found in PATH",
  };
}

export function createCodexDriver(): AgentDriver {
  return new AcpClientDriver("codex", (options: DriverStartOptions) => {
    const override = options.daemonConfig.providers.codex;
    const command = override?.command ?? "codex-acp";
    const resolved = resolveExecutable(command);
    if (!resolved) {
      throw new ProviderNotAvailableError("codex", command, INSTALL_HINT);
    }

    const args = override?.args ? [...override.args] : [];
    const env: Record<string, string> = { ...(override?.env ?? {}) };
    if (options.model && !env.CODEX_MODEL) {
      env.CODEX_MODEL = options.model;
    }

    return {
      command: resolved,
      args,
      env,
    };
  });
}
