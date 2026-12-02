import type { DaemonConfig, ProviderCheckResult } from "../types.js";
import { AcpClientDriver } from "./acp-client.js";
import { resolveExecutable } from "./resolve-bin.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type DriverStartOptions,
} from "./types.js";

const INSTALL_HINT =
  "Install Devin CLI (`devin`) and sign in via `devin auth login` (or set providers.devin.command in ~/.cross-acp/config.json).";

export function checkDevinProvider(config: DaemonConfig): ProviderCheckResult {
  const override = config.providers.devin;
  const command = override?.command ?? "devin";
  const args = override?.args ?? ["acp"];
  const resolvedPath = resolveExecutable(command);
  return {
    provider: "devin",
    available: Boolean(resolvedPath),
    command,
    resolvedPath,
    args,
    installHint: INSTALL_HINT,
  };
}

export function createDevinDriver(): AgentDriver {
  return new AcpClientDriver("devin", (options: DriverStartOptions) => {
    const override = options.daemonConfig.providers.devin;
    const command = override?.command ?? "devin";
    const resolved = resolveExecutable(command);
    if (!resolved) {
      throw new ProviderNotAvailableError("devin", command, INSTALL_HINT);
    }

    const args = override?.args ? [...override.args] : ["acp"];
    if (!override?.args && options.model) {
      args.push("--model", options.model);
    }

    return {
      command: resolved,
      args,
      env: override?.env,
    };
  });
}
