import type { DaemonConfig, ProviderCheckResult } from "../types.js";
import { AcpClientDriver } from "./acp-client.js";
import { resolveExecutable } from "./resolve-bin.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type DriverStartOptions,
} from "./types.js";

const INSTALL_HINT =
  "npm i -g pi-acp  (requires Pi coding agent CLI `pi` installed locally)";

export function checkPiProvider(config: DaemonConfig): ProviderCheckResult {
  const override = config.providers.pi;
  const command = override?.command ?? "pi-acp";
  const args = override?.args ?? [];
  const resolvedPath = resolveExecutable(command);
  const piBin = resolveExecutable("pi");
  return {
    provider: "pi",
    available: Boolean(resolvedPath),
    command,
    resolvedPath,
    args,
    installHint: INSTALL_HINT,
    note: piBin ? `pi CLI found at ${piBin}` : "pi CLI not found in PATH",
  };
}

export function createPiDriver(): AgentDriver {
  return new AcpClientDriver("pi", (options: DriverStartOptions) => {
    const override = options.daemonConfig.providers.pi;
    const command = override?.command ?? "pi-acp";
    const resolved = resolveExecutable(command);
    if (!resolved) {
      throw new ProviderNotAvailableError("pi", command, INSTALL_HINT);
    }

    const args = override?.args ? [...override.args] : [];
    const env: Record<string, string> = { ...(override?.env ?? {}) };

    return {
      command: resolved,
      args,
      env,
    };
  });
}
