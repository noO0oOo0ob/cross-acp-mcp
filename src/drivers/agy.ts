import type { DaemonConfig, ProviderCheckResult } from "../types.js";
import { AcpClientDriver } from "./acp-client.js";
import { resolveExecutable } from "./resolve-bin.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type DriverStartOptions,
} from "./types.js";

const INSTALL_HINT =
  "Install Antigravity CLI (`agy`) and ensure it is in your PATH (or set providers.agy.command in ~/.cross-acp/config.json).";

export function checkAgyProvider(config: DaemonConfig): ProviderCheckResult {
  const override = config.providers.agy;
  const command = override?.command ?? "agy";
  const args = override?.args ?? ["acp", "--stdio"];
  const resolvedPath = resolveExecutable(command);
  return {
    provider: "agy",
    available: Boolean(resolvedPath),
    command,
    resolvedPath,
    args,
    installHint: INSTALL_HINT,
  };
}

export function createAgyDriver(): AgentDriver {
  return new AcpClientDriver("agy", (options: DriverStartOptions) => {
    const override = options.daemonConfig.providers.agy;
    const command = override?.command ?? "agy";
    const resolved = resolveExecutable(command);
    if (!resolved) {
      throw new ProviderNotAvailableError("agy", command, INSTALL_HINT);
    }

    const args = override?.args ? [...override.args] : ["acp", "--stdio"];
    if (!override?.args) {
      if (options.permission === "read-only" || options.permission === "workspace-auto") {
        args.push("--sandbox");
      }
      // Note: `agy acp` does not accept a `--model` CLI flag; model selection is negotiated over ACP `session/set_model`.
    }

    return {
      command: resolved,
      args,
      env: override?.env,
    };
  });
}
