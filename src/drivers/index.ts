import type {
  DaemonConfig,
  ProviderCheckResult,
  ProviderName,
} from "../types.js";
import { checkAgyProvider, createAgyDriver } from "./agy.js";
import { checkClaudeProvider, createClaudeDriver } from "./claude.js";
import { checkCodexProvider, createCodexDriver } from "./codex.js";
import { checkDevinProvider, createDevinDriver } from "./devin.js";
import type { AgentDriver } from "./types.js";

export type DriverFactory = (provider: ProviderName) => AgentDriver;

export function createDefaultDriver(provider: ProviderName): AgentDriver {
  switch (provider) {
    case "agy":
      return createAgyDriver();
    case "devin":
      return createDevinDriver();
    case "codex":
      return createCodexDriver();
    case "claude":
      return createClaudeDriver();
  }
}

export function checkAllProviders(config: DaemonConfig): ProviderCheckResult[] {
  return [
    checkAgyProvider(config),
    checkDevinProvider(config),
    checkCodexProvider(config),
    checkClaudeProvider(config),
  ];
}

export function checkProvider(
  provider: ProviderName,
  config: DaemonConfig
): ProviderCheckResult {
  switch (provider) {
    case "agy":
      return checkAgyProvider(config);
    case "devin":
      return checkDevinProvider(config);
    case "codex":
      return checkCodexProvider(config);
    case "claude":
      return checkClaudeProvider(config);
  }
}
