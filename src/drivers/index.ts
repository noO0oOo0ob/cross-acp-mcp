import type {
  BuiltInProviderName,
  DaemonConfig,
  ProviderCheckResult,
  ProviderName,
} from "../types.js";
import { AcpClientDriver } from "./acp-client.js";
import { checkAgyProvider, createAgyDriver } from "./agy.js";
import { checkClaudeProvider, createClaudeDriver } from "./claude.js";
import { checkCodexProvider, createCodexDriver } from "./codex.js";
import { checkDevinProvider, createDevinDriver } from "./devin.js";
import { checkPiProvider, createPiDriver } from "./pi.js";
import { resolveExecutable } from "./resolve-bin.js";
import {
  ProviderNotAvailableError,
  type AgentDriver,
  type DriverStartOptions,
} from "./types.js";

export type DriverFactory = (provider: ProviderName) => AgentDriver;

export const BUILT_IN_PROVIDERS: readonly BuiltInProviderName[] = [
  "agy",
  "devin",
  "codex",
  "claude",
  "pi",
];

function isBuiltInProvider(name: string): name is BuiltInProviderName {
  return (BUILT_IN_PROVIDERS as readonly string[]).includes(name);
}

export function getCustomProviderNames(config: DaemonConfig): string[] {
  return Object.keys(config.providers ?? {})
    .filter((name) => !isBuiltInProvider(name) && Boolean(config.providers[name]))
    .sort();
}

export function createCustomDriver(provider: string): AgentDriver {
  return new AcpClientDriver(provider, (options: DriverStartOptions) => {
    const cfg = options.daemonConfig.providers[provider];
    if (!cfg?.command) {
      throw new ProviderNotAvailableError(
        provider,
        provider,
        `Configure providers.${provider}.command in ~/.cross-acp/config.json`
      );
    }
    const resolved = resolveExecutable(cfg.command);
    if (!resolved) {
      throw new ProviderNotAvailableError(
        provider,
        cfg.command,
        cfg.installHint ??
          `Ensure "${cfg.command}" exists and is executable (configured in ~/.cross-acp/config.json)`
      );
    }

    const env: Record<string, string> = { ...(cfg.env ?? {}) };
    if (options.model) {
      if (!env.CROSS_ACP_MODEL) env.CROSS_ACP_MODEL = options.model;
      if (
        cfg.command.includes("claude-agent-acp") &&
        !env.ANTHROPIC_MODEL
      ) {
        env.ANTHROPIC_MODEL = options.model;
      }
    }

    return {
      command: resolved,
      args: cfg.args ? [...cfg.args] : [],
      env,
    };
  });
}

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
    case "pi":
      return createPiDriver();
    default:
      return createCustomDriver(provider);
  }
}

export function checkCustomProvider(
  provider: string,
  config: DaemonConfig
): ProviderCheckResult {
  const cfg = config.providers[provider];
  if (!cfg?.command) {
    const known = [...BUILT_IN_PROVIDERS, ...getCustomProviderNames(config)].join(", ");
    return {
      provider,
      available: false,
      command: provider,
      args: [],
      installHint: `Unknown provider "${provider}". Available providers: ${known}. Or define providers.${provider} in ~/.cross-acp/config.json.`,
    };
  }
  const resolvedPath = resolveExecutable(cfg.command);
  return {
    provider,
    available: Boolean(resolvedPath),
    command: cfg.command,
    resolvedPath,
    args: cfg.args ?? [],
    installHint:
      cfg.installHint ??
      `Ensure "${cfg.command}" is installed and executable (providers.${provider} in ~/.cross-acp/config.json).`,
    note: cfg.description ?? "custom ACP provider",
  };
}

export function checkAllProviders(config: DaemonConfig): ProviderCheckResult[] {
  const builtIns = [
    checkAgyProvider(config),
    checkDevinProvider(config),
    checkCodexProvider(config),
    checkClaudeProvider(config),
    checkPiProvider(config),
  ];
  const customs = getCustomProviderNames(config).map((name) =>
    checkCustomProvider(name, config)
  );
  return [...builtIns, ...customs];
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
    case "pi":
      return checkPiProvider(config);
    default:
      return checkCustomProvider(provider, config);
  }
}
