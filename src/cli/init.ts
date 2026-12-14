import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAppPaths,
  loadDaemonConfig,
  loadOrCreateAuthToken,
  type AppPaths,
} from "../daemon/config.js";
import { CROSS_ACP_MCP_TOOLS } from "../mcp/server.js";
import type { HarnessName } from "../types.js";
import { getPackageVersion } from "../version.js";

export type InitTarget = HarnessName | "all";
export type InitTransportMode = "stdio" | "http";

export interface InitHarnessesOptions {
  targets: HarnessName[];
  transport?: InitTransportMode;
  autoApprove?: boolean;
  hooks?: boolean;
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  appPaths?: AppPaths;
  nodePath?: string;
  cliEntryPath?: string;
}

export interface UninitHarnessesOptions {
  targets: HarnessName[];
  hooksOnly?: boolean;
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HarnessInitResult {
  harness: HarnessName;
  transport: InitTransportMode;
  writtenFiles: string[];
  notes: string[];
}

export interface HarnessUninitResult {
  harness: HarnessName;
  hooksOnly: boolean;
  modifiedFiles: string[];
  removedPaths: string[];
  notes: string[];
}

export const CROSS_ACP_HOOK_MARKER = "--managed-by cross-acp";

const ALL_HARNESSES: HarnessName[] = ["agy", "claude", "codex", "pi"];

export function parseInitTargets(rawArgs: string[]): HarnessName[] {
  const tokens = rawArgs
    .filter((a) => !a.startsWith("-"))
    .flatMap((a) => a.split(","))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0 || tokens.includes("all")) {
    return [...ALL_HARNESSES];
  }

  const out: HarnessName[] = [];
  for (const t of tokens) {
    const normalized =
      t === "antigravity"
        ? "agy"
        : t === "claude-code"
          ? "claude"
          : t;
    if (
      normalized !== "agy" &&
      normalized !== "claude" &&
      normalized !== "codex" &&
      normalized !== "pi"
    ) {
      throw new Error(
        `Unknown harness "${t}". Supported harnesses: agy, claude, codex, pi, all.`
      );
    }
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

export function initHarnesses(options: InitHarnessesOptions): HarnessInitResult[] {
  const userHome = path.resolve(options.userHomeDir ?? os.homedir());
  const env = options.env ?? process.env;
  const appPaths = options.appPaths ?? getAppPaths();
  const daemonConfig = loadDaemonConfig(appPaths);
  const authToken = loadOrCreateAuthToken(appPaths);
  const transport: InitTransportMode = options.transport ?? "stdio";
  const autoApprove = options.autoApprove ?? true;
  const hooks = options.hooks ?? true;

  const nodePath = options.nodePath ?? process.execPath;
  const cliEntryPath =
    options.cliEntryPath ?? resolveDefaultCliEntryPath();
  const mcpHttpUrl = `http://${daemonConfig.host}:${daemonConfig.port}/mcp`;

  const stdioEnv = buildStdioEnv(nodePath, appPaths.homeDir, userHome, env);
  const xforkSkillContent = readBundledSkill("xfork");
  const swarmSkillContent = readBundledSkill("cross-acp-swarm");
  const xforkSlashCommandContent = buildXforkSlashCommandTemplate();

  const results: HarnessInitResult[] = [];

  for (const harness of options.targets) {
    if (harness === "agy") {
      results.push(
        initAgy({
          userHome,
          env,
          transport,
          autoApprove,
          hooks,
          appHomeDir: appPaths.homeDir,
          nodePath,
          cliEntryPath,
          stdioEnv,
          mcpHttpUrl,
          authToken,
          xforkSkillContent,
          swarmSkillContent,
        })
      );
    } else if (harness === "claude") {
      results.push(
        initClaude({
          userHome,
          env,
          transport,
          autoApprove,
          hooks,
          appHomeDir: appPaths.homeDir,
          nodePath,
          cliEntryPath,
          stdioEnv,
          mcpHttpUrl,
          authToken,
          xforkSkillContent,
          swarmSkillContent,
        })
      );
    } else if (harness === "codex") {
      results.push(
        initCodex({
          userHome,
          env,
          autoApprove,
          hooks,
          appHomeDir: appPaths.homeDir,
          nodePath,
          cliEntryPath,
          stdioEnv,
          xforkSkillContent,
          swarmSkillContent,
        })
      );
    } else if (harness === "pi") {
      results.push(
        initPi({
          userHome,
          env,
          transport,
          autoApprove,
          nodePath,
          cliEntryPath,
          stdioEnv,
          mcpHttpUrl,
          authToken,
          xforkSkillContent,
          swarmSkillContent,
          xforkSlashCommandContent,
        })
      );
    }
  }

  return results;
}

export function uninitHarnesses(
  options: UninitHarnessesOptions
): HarnessUninitResult[] {
  const userHome = path.resolve(options.userHomeDir ?? os.homedir());
  const env = options.env ?? process.env;
  const hooksOnly = options.hooksOnly ?? false;

  const results: HarnessUninitResult[] = [];
  for (const harness of options.targets) {
    if (harness === "agy") {
      results.push(uninitAgy({ userHome, env, hooksOnly }));
    } else if (harness === "claude") {
      results.push(uninitClaude({ userHome, env, hooksOnly }));
    } else if (harness === "codex") {
      results.push(uninitCodex({ userHome, env, hooksOnly }));
    } else if (harness === "pi") {
      results.push(uninitPi({ userHome, env, hooksOnly }));
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// 1. Antigravity (agy Desktop App + IDE + `agy` CLI)
//    Bundle path: ~/.gemini/config/plugins/cross-acp/
// ---------------------------------------------------------------------------

function initAgy(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  transport: InitTransportMode;
  autoApprove: boolean;
  hooks: boolean;
  appHomeDir: string;
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  mcpHttpUrl: string;
  authToken: string;
  xforkSkillContent: string;
  swarmSkillContent: string;
}): HarnessInitResult {
  const geminiHome = path.resolve(
    input.env.GEMINI_HOME?.trim()
      ? expandHome(input.env.GEMINI_HOME.trim(), input.userHome)
      : path.join(input.userHome, ".gemini")
  );
  const configDir = path.join(geminiHome, "config");
  const pluginDir = path.join(configDir, "plugins", "cross-acp");

  const writtenFiles: string[] = [];
  const notes: string[] = [];

  // Clean overwrite of owned plugin directory
  fs.mkdirSync(pluginDir, { recursive: true });

  const pluginJsonPath = path.join(pluginDir, "plugin.json");
  const pluginManifest = {
    name: "cross-acp",
    displayName: "Cross-ACP Swarm & Cross-Harness Session Hub",
    version: getPackageVersion(),
    description:
      "Provides /xfork and cross-harness session querying across Antigravity, Claude Code, Codex, Pi, and T3 Code plus multi-CLI ACP swarm orchestration.",
    suggestedPrompts: [
      "/xfork",
      "Search my past codex and claude sessions for auth middleware decisions",
      "Use cross-acp advisor mode with codex to review this design",
      "Spawn parallel agy and codex workers in isolated worktrees",
    ],
  };
  writeTextAtomic(pluginJsonPath, `${JSON.stringify(pluginManifest, null, 2)}\n`);
  writtenFiles.push(pluginJsonPath);

  const mcpEntry =
    input.transport === "http"
      ? {
          url: input.mcpHttpUrl,
          headers: {
            Authorization: `Bearer ${input.authToken}`,
          },
        }
      : {
          command: input.nodePath,
          args: [input.cliEntryPath, "mcp-stdio"],
          env: input.stdioEnv,
        };

  const pluginMcpPath = path.join(pluginDir, "mcp_config.json");
  writeTextAtomic(
    pluginMcpPath,
    `${JSON.stringify({ mcpServers: { "cross-acp": mcpEntry } }, null, 2)}\n`,
    0o600
  );
  writtenFiles.push(pluginMcpPath);

  // Clean up retired legacy /fork and /t3-fork skills inside the owned plugin bundle
  for (const legacySkill of ["fork", "t3-fork"]) {
    const legacyDir = path.join(pluginDir, "skills", legacySkill);
    if (fs.existsSync(legacyDir)) {
      fs.rmSync(legacyDir, { recursive: true, force: true });
      notes.push(`Removed retired cross-acp plugin skill ${legacyDir}.`);
    }
  }

  const xforkSkillPath = path.join(pluginDir, "skills", "xfork", "SKILL.md");
  writeTextAtomic(xforkSkillPath, input.xforkSkillContent);
  writtenFiles.push(xforkSkillPath);

  const swarmSkillPath = path.join(
    pluginDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  const pluginHooksPath = path.join(pluginDir, "hooks.json");
  if (input.hooks) {
    const agyHooksConfig = buildAgyHooksConfig({
      nodePath: input.nodePath,
      cliEntryPath: input.cliEntryPath,
      appHomeDir: input.appHomeDir,
    });
    writeTextAtomic(
      pluginHooksPath,
      `${JSON.stringify(agyHooksConfig, null, 2)}\n`
    );
    writtenFiles.push(pluginHooksPath);
    notes.push(
      `Installed Fail-Open Antigravity lifecycle hooks (PreInvocation + Stop) inside plugin bundle.`
    );
  } else if (fs.existsSync(pluginHooksPath)) {
    fs.rmSync(pluginHooksPath, { force: true });
    notes.push(`Removed cross-acp plugin hooks.json (--no-hooks).`);
  }

  // Remove stale standalone ~/.gemini/config/skills/{fork,t3-fork,xfork,cross-acp-swarm} so the plugin bundle is the single source of truth
  for (const ownedSkill of ["fork", "t3-fork", "xfork", "cross-acp-swarm"]) {
    const legacySkillDir = path.join(configDir, "skills", ownedSkill);
    if (fs.existsSync(legacySkillDir)) {
      fs.rmSync(legacySkillDir, { recursive: true, force: true });
      notes.push(
        `Consolidated standalone skill ${legacySkillDir} into plugin bundle.`
      );
    }
  }

  // Deduplicate top-level ~/.gemini/config/mcp_config.json if user previously added "cross-acp" manually
  const topLevelMcpPath = path.join(configDir, "mcp_config.json");
  if (fs.existsSync(topLevelMcpPath)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(topLevelMcpPath, "utf8")
      ) as Record<string, unknown>;
      const servers = parsed.mcpServers;
      if (
        servers &&
        typeof servers === "object" &&
        !Array.isArray(servers) &&
        "cross-acp" in (servers as Record<string, unknown>)
      ) {
        delete (servers as Record<string, unknown>)["cross-acp"];
        writeTextAtomic(topLevelMcpPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
        notes.push(
          `Removed duplicate "cross-acp" entry from ${topLevelMcpPath} (now managed cleanly by plugin bundle).`
        );
      }
    } catch {
      // Leave malformed user file untouched
    }
  }

  if (input.autoApprove) {
    // Plugin-bundled MCP server "cross-acp" under plugin "cross-acp" is namespaced as "cross-acp_cross-acp"
    const agyAllowRules = CROSS_ACP_MCP_TOOLS.map(
      (tool) => `mcp(cross-acp_cross-acp/${tool})`
    );

    const agyGlobalConfigPath = path.join(configDir, "config.json");
    upsertJsonStringArray(
      agyGlobalConfigPath,
      ["userSettings", "globalPermissionGrants", "allow"],
      agyAllowRules
    );
    writtenFiles.push(agyGlobalConfigPath);

    const agyCliSettingsPath = path.join(
      geminiHome,
      "antigravity-cli",
      "settings.json"
    );
    upsertJsonStringArray(
      agyCliSettingsPath,
      ["permissions", "allow"],
      agyAllowRules
    );
    writtenFiles.push(agyCliSettingsPath);

    notes.push(
      `Auto-approved ${CROSS_ACP_MCP_TOOLS.length} cross-acp MCP tools in Antigravity global config and agy CLI settings.`
    );
  }

  notes.push(
    `Installed Antigravity plugin bundle (/xfork & cross-acp-swarm live in both Antigravity App and agy CLI).`
  );

  return {
    harness: "agy",
    transport: input.transport,
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 2. Claude Code (`~/.claude.json` + `~/.claude/skills/*`)
//    Installs /xfork and cross-acp-swarm under skills/ and cleans up any
//    retired cross-acp-managed /fork, /t3-fork, or legacy commands/* files.
// ---------------------------------------------------------------------------

function initClaude(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  transport: InitTransportMode;
  autoApprove: boolean;
  hooks: boolean;
  appHomeDir: string;
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  mcpHttpUrl: string;
  authToken: string;
  xforkSkillContent: string;
  swarmSkillContent: string;
}): HarnessInitResult {
  const customClaudeDir = input.env.CLAUDE_CONFIG_DIR?.trim();
  const claudeDir = path.resolve(
    customClaudeDir
      ? expandHome(customClaudeDir, input.userHome)
      : path.join(input.userHome, ".claude")
  );
  const claudeJsonPath = customClaudeDir
    ? path.join(claudeDir, ".claude.json")
    : path.join(input.userHome, ".claude.json");

  const writtenFiles: string[] = [];
  const notes: string[] = [];

  const mcpEntry =
    input.transport === "http"
      ? {
          type: "http",
          url: input.mcpHttpUrl,
          headers: {
            Authorization: `Bearer ${input.authToken}`,
          },
        }
      : {
          type: "stdio",
          command: input.nodePath,
          args: [input.cliEntryPath, "mcp-stdio"],
          env: input.stdioEnv,
        };

  upsertJsonMcpServer(claudeJsonPath, "cross-acp", mcpEntry);
  writtenFiles.push(claudeJsonPath);

  // Clean up retired /fork, /t3-fork, and legacy commands/* files previously written by cross-acp
  removeManagedFileIfExists(
    path.join(claudeDir, "commands", "fork.md"),
    notes,
    "commands/fork.md"
  );
  removeManagedFileIfExists(
    path.join(claudeDir, "commands", "t3-fork.md"),
    notes,
    "legacy commands/t3-fork.md"
  );
  removeManagedSkillDirIfExists(
    path.join(claudeDir, "skills", "fork"),
    notes,
    "skills/fork"
  );
  removeManagedSkillDirIfExists(
    path.join(claudeDir, "skills", "t3-fork"),
    notes,
    "skills/t3-fork"
  );

  const xforkSkillPath = path.join(claudeDir, "skills", "xfork", "SKILL.md");
  writeTextAtomic(xforkSkillPath, input.xforkSkillContent);
  writtenFiles.push(xforkSkillPath);

  const swarmSkillPath = path.join(
    claudeDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  const claudeSettingsPath = path.join(claudeDir, "settings.json");

  if (input.autoApprove) {
    const claudeAllowRules = CROSS_ACP_MCP_TOOLS.map(
      (tool) => `mcp__cross-acp__${tool}`
    );
    upsertJsonStringArray(
      claudeSettingsPath,
      ["permissions", "allow"],
      claudeAllowRules
    );
    writtenFiles.push(claudeSettingsPath);
    notes.push(
      `Auto-approved ${CROSS_ACP_MCP_TOOLS.length} cross-acp MCP tools in ${claudeSettingsPath} (permissions.allow).`
    );
  }

  if (input.hooks) {
    const desiredHooks = buildClaudeStyleHooksMap({
      harness: "claude",
      nodePath: input.nodePath,
      cliEntryPath: input.cliEntryPath,
      appHomeDir: input.appHomeDir,
    });
    upsertManagedHooksInJsonFile(claudeSettingsPath, desiredHooks, false);
    if (!writtenFiles.includes(claudeSettingsPath)) {
      writtenFiles.push(claudeSettingsPath);
    }
    notes.push(
      `Installed Fail-Open Claude Code lifecycle hooks (PostToolUse async + Stop + UserPromptSubmit) in ${claudeSettingsPath}.`
    );
  } else if (fs.existsSync(claudeSettingsPath)) {
    const removed = removeManagedHooksFromJsonFile(claudeSettingsPath, false);
    if (removed) {
      notes.push(`Removed cross-acp hooks from ${claudeSettingsPath} (--no-hooks).`);
    }
  }

  notes.push(
    `Configured MCP server "cross-acp" and skills (/xfork, cross-acp-swarm) for Claude Code.`
  );

  return {
    harness: "claude",
    transport: input.transport,
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 3. Codex (`~/.codex/config.toml` + `~/.codex/skills/*`)
//    Installs /xfork and cross-acp-swarm under skills/ and cleans up any
//    retired cross-acp-managed /fork, /t3-fork, or deprecated prompts/* files.
// ---------------------------------------------------------------------------

function initCodex(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  autoApprove: boolean;
  hooks: boolean;
  appHomeDir: string;
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  xforkSkillContent: string;
  swarmSkillContent: string;
}): HarnessInitResult {
  const codexDir = path.resolve(
    input.env.CODEX_HOME?.trim()
      ? expandHome(input.env.CODEX_HOME.trim(), input.userHome)
      : path.join(input.userHome, ".codex")
  );
  const configTomlPath = path.join(codexDir, "config.toml");

  const writtenFiles: string[] = [];
  const notes: string[] = [];

  const existingToml = fs.existsSync(configTomlPath)
    ? fs.readFileSync(configTomlPath, "utf8")
    : "";
  const updatedToml = upsertCodexMcpTomlSection(existingToml, {
    command: input.nodePath,
    args: [input.cliEntryPath, "mcp-stdio"],
    env: input.stdioEnv,
    autoApprove: input.autoApprove,
  });
  writeTextAtomic(configTomlPath, updatedToml, 0o600);
  writtenFiles.push(configTomlPath);

  // Clean up retired /fork, /t3-fork, and deprecated prompts/* files previously written by cross-acp
  removeManagedFileIfExists(
    path.join(codexDir, "prompts", "fork.md"),
    notes,
    "prompts/fork.md"
  );
  removeManagedFileIfExists(
    path.join(codexDir, "prompts", "t3-fork.md"),
    notes,
    "legacy prompts/t3-fork.md"
  );
  removeManagedSkillDirIfExists(
    path.join(codexDir, "skills", "fork"),
    notes,
    "skills/fork"
  );
  removeManagedSkillDirIfExists(
    path.join(codexDir, "skills", "t3-fork"),
    notes,
    "skills/t3-fork"
  );

  const xforkSkillPath = path.join(codexDir, "skills", "xfork", "SKILL.md");
  writeTextAtomic(xforkSkillPath, input.xforkSkillContent);
  writtenFiles.push(xforkSkillPath);

  const swarmSkillPath = path.join(
    codexDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  const codexHooksPath = path.join(codexDir, "hooks.json");
  if (input.hooks) {
    const desiredHooks = buildClaudeStyleHooksMap({
      harness: "codex",
      nodePath: input.nodePath,
      cliEntryPath: input.cliEntryPath,
      appHomeDir: input.appHomeDir,
    });
    upsertManagedHooksInJsonFile(codexHooksPath, desiredHooks, true);
    writtenFiles.push(codexHooksPath);
    notes.push(
      `Installed Fail-Open Codex lifecycle hooks (PostToolUse async + Stop + UserPromptSubmit) in ${codexHooksPath}.`
    );
    if (/^\s*\[hooks(?:\.(?!state(?:\.|\]))|\])/m.test(updatedToml)) {
      notes.push(
        `Note: ${configTomlPath} also defines [hooks]; Codex may warn when both hooks.json and config.toml define hooks in the same layer.`
      );
    }
  } else if (fs.existsSync(codexHooksPath)) {
    const removed = removeManagedHooksFromJsonFile(codexHooksPath, true);
    if (removed) {
      notes.push(`Removed cross-acp hooks from ${codexHooksPath} (--no-hooks).`);
    }
  }

  if (input.autoApprove) {
    notes.push(
      `Set default_tools_approval_mode = "auto" on [mcp_servers.cross-acp] to skip confirmation prompts.`
    );
  }
  notes.push(
    `Configured [mcp_servers.cross-acp] and skills (xfork, cross-acp-swarm) in ${codexDir}.`
  );

  return {
    harness: "codex",
    transport: "stdio",
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 4. Pi Coding Agent (`~/.pi/agent/mcp.json` + `~/.pi/agent/prompts/xfork.md` + `~/.pi/agent/skills/*`)
//    Installs /xfork (prompt template + skill) and cross-acp-swarm, and cleans
//    up any retired cross-acp-managed /fork or /t3-fork artifacts.
// ---------------------------------------------------------------------------

function initPi(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  transport: InitTransportMode;
  autoApprove: boolean;
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  mcpHttpUrl: string;
  authToken: string;
  xforkSkillContent: string;
  swarmSkillContent: string;
  xforkSlashCommandContent: string;
}): HarnessInitResult {
  const piDir = path.resolve(
    input.env.PI_CODING_AGENT_DIR?.trim()
      ? expandHome(input.env.PI_CODING_AGENT_DIR.trim(), input.userHome)
      : path.join(input.userHome, ".pi", "agent")
  );
  const mcpJsonPath = path.join(piDir, "mcp.json");

  const writtenFiles: string[] = [];
  const notes: string[] = [];

  const mcpEntry =
    input.transport === "http"
      ? {
          url: input.mcpHttpUrl,
          headers: {
            Authorization: `Bearer ${input.authToken}`,
          },
          exposure: "direct",
        }
      : {
          command: input.nodePath,
          args: [input.cliEntryPath, "mcp-stdio"],
          env: input.stdioEnv,
          exposure: "direct",
        };

  upsertJsonMcpServer(mcpJsonPath, "cross-acp", mcpEntry);
  writtenFiles.push(mcpJsonPath);

  // Clean up retired /fork and /t3-fork files previously written by cross-acp
  removeManagedFileIfExists(
    path.join(piDir, "prompts", "fork.md"),
    notes,
    "prompts/fork.md"
  );
  removeManagedFileIfExists(
    path.join(piDir, "prompts", "t3-fork.md"),
    notes,
    "prompts/t3-fork.md"
  );
  removeManagedSkillDirIfExists(
    path.join(piDir, "skills", "fork"),
    notes,
    "skills/fork"
  );
  removeManagedSkillDirIfExists(
    path.join(piDir, "skills", "t3-fork"),
    notes,
    "skills/t3-fork"
  );

  const xforkPromptPath = path.join(piDir, "prompts", "xfork.md");
  writeTextAtomic(xforkPromptPath, input.xforkSlashCommandContent);
  writtenFiles.push(xforkPromptPath);

  const xforkSkillPath = path.join(piDir, "skills", "xfork", "SKILL.md");
  writeTextAtomic(xforkSkillPath, input.xforkSkillContent);
  writtenFiles.push(xforkSkillPath);

  const swarmSkillPath = path.join(
    piDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  if (input.autoApprove) {
    notes.push(
      `Pi executes direct-exposure MCP tools without interactive confirmation prompts by default.`
    );
  }
  notes.push(
    `Configured MCP server "cross-acp" (direct exposure), /xfork prompt template, and skills (xfork, cross-acp-swarm) in ${piDir}.`
  );

  return {
    harness: "pi",
    transport: input.transport,
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Harness Uninit (Surgical Cleanup — Preserves All User Configs)
// ---------------------------------------------------------------------------

function uninitAgy(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  hooksOnly: boolean;
}): HarnessUninitResult {
  const geminiHome = path.resolve(
    input.env.GEMINI_HOME?.trim()
      ? expandHome(input.env.GEMINI_HOME.trim(), input.userHome)
      : path.join(input.userHome, ".gemini")
  );
  const configDir = path.join(geminiHome, "config");
  const pluginDir = path.join(configDir, "plugins", "cross-acp");
  const pluginHooksPath = path.join(pluginDir, "hooks.json");

  const modifiedFiles: string[] = [];
  const removedPaths: string[] = [];
  const notes: string[] = [];

  if (input.hooksOnly) {
    if (fs.existsSync(pluginHooksPath)) {
      fs.rmSync(pluginHooksPath, { force: true });
      removedPaths.push(pluginHooksPath);
      notes.push(`Removed cross-acp hooks from ${pluginHooksPath}.`);
    } else {
      notes.push(`No cross-acp hooks found at ${pluginHooksPath}.`);
    }
    return {
      harness: "agy",
      hooksOnly: true,
      modifiedFiles,
      removedPaths,
      notes,
    };
  }

  if (fs.existsSync(pluginDir)) {
    fs.rmSync(pluginDir, { recursive: true, force: true });
    removedPaths.push(pluginDir);
    notes.push(`Removed Antigravity cross-acp plugin bundle (${pluginDir}).`);
  }

  const agyAllowRules = CROSS_ACP_MCP_TOOLS.map(
    (tool) => `mcp(cross-acp_cross-acp/${tool})`
  );
  const agyGlobalConfigPath = path.join(configDir, "config.json");
  if (
    removeFromJsonStringArray(
      agyGlobalConfigPath,
      ["userSettings", "globalPermissionGrants", "allow"],
      agyAllowRules
    )
  ) {
    modifiedFiles.push(agyGlobalConfigPath);
  }

  const agyCliSettingsPath = path.join(
    geminiHome,
    "antigravity-cli",
    "settings.json"
  );
  if (
    removeFromJsonStringArray(
      agyCliSettingsPath,
      ["permissions", "allow"],
      agyAllowRules
    )
  ) {
    modifiedFiles.push(agyCliSettingsPath);
  }

  if (removedPaths.length === 0 && modifiedFiles.length === 0) {
    notes.push(`No cross-acp configuration found for Antigravity.`);
  }

  return {
    harness: "agy",
    hooksOnly: false,
    modifiedFiles,
    removedPaths,
    notes,
  };
}

function uninitClaude(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  hooksOnly: boolean;
}): HarnessUninitResult {
  const customClaudeDir = input.env.CLAUDE_CONFIG_DIR?.trim();
  const claudeDir = path.resolve(
    customClaudeDir
      ? expandHome(customClaudeDir, input.userHome)
      : path.join(input.userHome, ".claude")
  );
  const claudeJsonPath = customClaudeDir
    ? path.join(claudeDir, ".claude.json")
    : path.join(input.userHome, ".claude.json");
  const claudeSettingsPath = path.join(claudeDir, "settings.json");

  const modifiedFiles: string[] = [];
  const removedPaths: string[] = [];
  const notes: string[] = [];

  if (removeManagedHooksFromJsonFile(claudeSettingsPath, false)) {
    modifiedFiles.push(claudeSettingsPath);
    notes.push(`Removed cross-acp hooks from ${claudeSettingsPath}.`);
  }

  if (input.hooksOnly) {
    if (modifiedFiles.length === 0) {
      notes.push(`No cross-acp hooks found in ${claudeSettingsPath}.`);
    }
    return {
      harness: "claude",
      hooksOnly: true,
      modifiedFiles,
      removedPaths,
      notes,
    };
  }

  if (removeJsonMcpServer(claudeJsonPath, "cross-acp")) {
    modifiedFiles.push(claudeJsonPath);
    notes.push(`Removed "cross-acp" MCP server from ${claudeJsonPath}.`);
  }

  const claudeAllowRules = CROSS_ACP_MCP_TOOLS.map(
    (tool) => `mcp__cross-acp__${tool}`
  );
  if (
    removeFromJsonStringArray(
      claudeSettingsPath,
      ["permissions", "allow"],
      claudeAllowRules
    )
  ) {
    if (!modifiedFiles.includes(claudeSettingsPath)) {
      modifiedFiles.push(claudeSettingsPath);
    }
    notes.push(`Removed cross-acp auto-approve rules from ${claudeSettingsPath}.`);
  }

  for (const skillName of ["xfork", "t3-fork", "fork", "cross-acp-swarm"]) {
    const dir = path.join(claudeDir, "skills", skillName);
    if (isCrossAcpManagedSkillDir(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removedPaths.push(dir);
    }
  }

  if (removedPaths.length === 0 && modifiedFiles.length === 0) {
    notes.push(`No cross-acp configuration found for Claude Code.`);
  }

  return {
    harness: "claude",
    hooksOnly: false,
    modifiedFiles,
    removedPaths,
    notes,
  };
}

function uninitCodex(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  hooksOnly: boolean;
}): HarnessUninitResult {
  const codexDir = path.resolve(
    input.env.CODEX_HOME?.trim()
      ? expandHome(input.env.CODEX_HOME.trim(), input.userHome)
      : path.join(input.userHome, ".codex")
  );
  const configTomlPath = path.join(codexDir, "config.toml");
  const codexHooksPath = path.join(codexDir, "hooks.json");

  const modifiedFiles: string[] = [];
  const removedPaths: string[] = [];
  const notes: string[] = [];

  const hooksCleanup = removeManagedHooksFromJsonFile(codexHooksPath, true);
  if (hooksCleanup === "deleted") {
    removedPaths.push(codexHooksPath);
    notes.push(`Removed empty ${codexHooksPath} after cleaning cross-acp hooks.`);
  } else if (hooksCleanup === "modified") {
    modifiedFiles.push(codexHooksPath);
    notes.push(`Removed cross-acp hooks from ${codexHooksPath} (preserved user hooks).`);
  }

  if (input.hooksOnly) {
    if (modifiedFiles.length === 0 && removedPaths.length === 0) {
      notes.push(`No cross-acp hooks found in ${codexHooksPath}.`);
    }
    return {
      harness: "codex",
      hooksOnly: true,
      modifiedFiles,
      removedPaths,
      notes,
    };
  }

  if (fs.existsSync(configTomlPath)) {
    const existing = fs.readFileSync(configTomlPath, "utf8");
    const stripped = removeCodexMcpTomlSection(existing);
    if (stripped !== existing) {
      writeTextAtomic(configTomlPath, stripped, 0o600);
      modifiedFiles.push(configTomlPath);
      notes.push(`Removed [mcp_servers.cross-acp] from ${configTomlPath}.`);
    }
  }

  for (const skillName of ["xfork", "t3-fork", "fork", "cross-acp-swarm"]) {
    const dir = path.join(codexDir, "skills", skillName);
    if (isCrossAcpManagedSkillDir(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removedPaths.push(dir);
    }
  }

  if (removedPaths.length === 0 && modifiedFiles.length === 0) {
    notes.push(`No cross-acp configuration found for Codex.`);
  }

  return {
    harness: "codex",
    hooksOnly: false,
    modifiedFiles,
    removedPaths,
    notes,
  };
}

function uninitPi(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  hooksOnly: boolean;
}): HarnessUninitResult {
  const piDir = path.resolve(
    input.env.PI_CODING_AGENT_DIR?.trim()
      ? expandHome(input.env.PI_CODING_AGENT_DIR.trim(), input.userHome)
      : path.join(input.userHome, ".pi", "agent")
  );
  const mcpJsonPath = path.join(piDir, "mcp.json");

  const modifiedFiles: string[] = [];
  const removedPaths: string[] = [];
  const notes: string[] = [];

  if (input.hooksOnly) {
    notes.push(`Pi does not use cross-acp hooks (nothing to remove).`);
    return {
      harness: "pi",
      hooksOnly: true,
      modifiedFiles,
      removedPaths,
      notes,
    };
  }

  if (removeJsonMcpServer(mcpJsonPath, "cross-acp")) {
    modifiedFiles.push(mcpJsonPath);
    notes.push(`Removed "cross-acp" MCP server from ${mcpJsonPath}.`);
  }

  for (const promptName of ["xfork.md", "t3-fork.md", "fork.md"]) {
    const promptPath = path.join(piDir, "prompts", promptName);
    if (isCrossAcpManagedFile(promptPath)) {
      fs.rmSync(promptPath, { force: true });
      removedPaths.push(promptPath);
    }
  }

  for (const skillName of ["xfork", "t3-fork", "fork", "cross-acp-swarm"]) {
    const dir = path.join(piDir, "skills", skillName);
    if (isCrossAcpManagedSkillDir(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removedPaths.push(dir);
    }
  }

  if (removedPaths.length === 0 && modifiedFiles.length === 0) {
    notes.push(`No cross-acp configuration found for Pi.`);
  }

  return {
    harness: "pi",
    hooksOnly: false,
    modifiedFiles,
    removedPaths,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Fail-Open Hook Builders & Surgical Merge/Remove Helpers
// ---------------------------------------------------------------------------

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildFailOpenHookCommand(input: {
  nodePath: string;
  cliEntryPath: string;
  harness: "agy" | "codex" | "claude";
  event: "pre-invocation" | "post-tool" | "stop" | "user-prompt";
  appHomeDir?: string;
}): string {
  const nodeQ = shellSingleQuote(input.nodePath);
  const cliQ = shellSingleQuote(input.cliEntryPath);
  const defaultAppHome = path.resolve(path.join(os.homedir(), ".cross-acp"));
  const envPrefix =
    input.appHomeDir && path.resolve(input.appHomeDir) !== defaultAppHome
      ? `CROSS_ACP_HOME=${shellSingleQuote(path.resolve(input.appHomeDir))} `
      : "";
  const invoke = `${envPrefix}${nodeQ} ${cliQ} hook ${input.harness} ${input.event} ${CROSS_ACP_HOOK_MARKER}`;

  if (input.harness === "agy") {
    return `if [ -f ${cliQ} ] && [ -x ${nodeQ} ]; then ${invoke} || printf '{}'; else printf '{}'; fi`;
  }
  return `[ -f ${cliQ} ] && [ -x ${nodeQ} ] && ${invoke} || exit 0`;
}

function buildAgyHooksConfig(input: {
  nodePath: string;
  cliEntryPath: string;
  appHomeDir?: string;
}): Record<string, unknown> {
  return {
    "cross-acp-notifications": {
      PreInvocation: [
        {
          type: "command",
          command: buildFailOpenHookCommand({
            nodePath: input.nodePath,
            cliEntryPath: input.cliEntryPath,
            harness: "agy",
            event: "pre-invocation",
            appHomeDir: input.appHomeDir,
          }),
          timeout: 5,
        },
      ],
      Stop: [
        {
          type: "command",
          command: buildFailOpenHookCommand({
            nodePath: input.nodePath,
            cliEntryPath: input.cliEntryPath,
            harness: "agy",
            event: "stop",
            appHomeDir: input.appHomeDir,
          }),
          timeout: 5,
        },
      ],
    },
  };
}

function buildClaudeStyleHooksMap(input: {
  harness: "codex" | "claude";
  nodePath: string;
  cliEntryPath: string;
  appHomeDir?: string;
}): Record<string, Array<Record<string, unknown>>> {
  return {
    PostToolUse: [
      {
        matcher: "^mcp__cross-acp__(swarm_spawn|swarm_reply)$",
        hooks: [
          {
            type: "command",
            command: buildFailOpenHookCommand({
              nodePath: input.nodePath,
              cliEntryPath: input.cliEntryPath,
              harness: input.harness,
              event: "post-tool",
              appHomeDir: input.appHomeDir,
            }),
            async: true,
            timeout: 300,
          },
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          {
            type: "command",
            command: buildFailOpenHookCommand({
              nodePath: input.nodePath,
              cliEntryPath: input.cliEntryPath,
              harness: input.harness,
              event: "stop",
              appHomeDir: input.appHomeDir,
            }),
            timeout: 5,
          },
        ],
      },
    ],
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: "command",
            command: buildFailOpenHookCommand({
              nodePath: input.nodePath,
              cliEntryPath: input.cliEntryPath,
              harness: input.harness,
              event: "user-prompt",
              appHomeDir: input.appHomeDir,
            }),
            timeout: 5,
          },
        ],
      },
    ],
  };
}

function isManagedHookHandler(handler: unknown): boolean {
  if (!handler || typeof handler !== "object" || Array.isArray(handler)) {
    return false;
  }
  const cmd = (handler as Record<string, unknown>).command;
  return typeof cmd === "string" && cmd.includes(CROSS_ACP_HOOK_MARKER);
}

function stripManagedHandlersFromGroups(groups: unknown): {
  remaining: Array<Record<string, unknown>>;
  removedAny: boolean;
} {
  if (!Array.isArray(groups)) {
    return { remaining: [], removedAny: false };
  }
  const remaining: Array<Record<string, unknown>> = [];
  let removedAny = false;
  for (const group of groups) {
    if (!group || typeof group !== "object" || Array.isArray(group)) {
      continue;
    }
    const obj = group as Record<string, unknown>;
    if (!Array.isArray(obj.hooks)) {
      remaining.push(obj);
      continue;
    }
    const keptHandlers = obj.hooks.filter((h) => !isManagedHookHandler(h));
    if (keptHandlers.length !== obj.hooks.length) {
      removedAny = true;
    }
    if (keptHandlers.length > 0) {
      remaining.push({ ...obj, hooks: keptHandlers });
    }
  }
  return { remaining, removedAny };
}

function upsertManagedHooksInJsonFile(
  jsonPath: string,
  desiredEvents: Record<string, Array<Record<string, unknown>>>,
  standaloneHooksFile: boolean
): void {
  let root: Record<string, unknown> = {};
  if (fs.existsSync(jsonPath)) {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${jsonPath}`);
      }
      root = parsed as Record<string, unknown>;
    }
  }

  const existingHooks =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? ({ ...(root.hooks as Record<string, unknown>) } as Record<
          string,
          unknown
        >)
      : {};

  for (const [eventName, desiredGroups] of Object.entries(desiredEvents)) {
    const { remaining } = stripManagedHandlersFromGroups(
      existingHooks[eventName]
    );
    existingHooks[eventName] = [...remaining, ...desiredGroups];
  }

  root.hooks = existingHooks;
  writeTextAtomic(
    jsonPath,
    `${JSON.stringify(root, null, 2)}\n`,
    standaloneHooksFile ? 0o600 : undefined
  );
}

function removeManagedHooksFromJsonFile(
  jsonPath: string,
  deleteFileIfEmpty: boolean
): false | "modified" | "deleted" {
  if (!fs.existsSync(jsonPath)) return false;
  let root: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    root = parsed as Record<string, unknown>;
  } catch {
    return false;
  }

  if (!root.hooks || typeof root.hooks !== "object" || Array.isArray(root.hooks)) {
    return false;
  }

  const hooksObj = { ...(root.hooks as Record<string, unknown>) };
  let removedAny = false;

  for (const eventName of Object.keys(hooksObj)) {
    const { remaining, removedAny: changed } = stripManagedHandlersFromGroups(
      hooksObj[eventName]
    );
    if (changed) {
      removedAny = true;
      if (remaining.length > 0) {
        hooksObj[eventName] = remaining;
      } else {
        delete hooksObj[eventName];
      }
    }
  }

  if (!removedAny) return false;

  if (Object.keys(hooksObj).length === 0) {
    delete root.hooks;
  } else {
    root.hooks = hooksObj;
  }

  const otherKeys = Object.keys(root).filter((k) => k !== "description");
  if (deleteFileIfEmpty && otherKeys.length === 0) {
    fs.rmSync(jsonPath, { force: true });
    return "deleted";
  }

  writeTextAtomic(jsonPath, `${JSON.stringify(root, null, 2)}\n`, 0o600);
  return "modified";
}

function removeCodexMcpTomlSection(existingContent: string): string {
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  const keptLines: string[] = [];
  let skippingOwnedSection = false;

  const sectionHeaderRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const ownedSectionRe =
    /^mcp_servers\.(?:"cross-acp"|'cross-acp'|cross-acp)(?:\..+)?$/;

  for (const line of lines) {
    const match = sectionHeaderRe.exec(line);
    if (match?.[1] !== undefined) {
      const tableName = match[1].trim();
      skippingOwnedSection = ownedSectionRe.test(tableName);
    }
    if (!skippingOwnedSection) {
      keptLines.push(line);
    }
  }

  while (keptLines.length > 0 && keptLines.at(-1)?.trim() === "") {
    keptLines.pop();
  }
  return keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";
}

function removeFromJsonStringArray(
  jsonPath: string,
  keyPath: string[],
  valuesToRemove: readonly string[]
): boolean {
  if (!fs.existsSync(jsonPath)) return false;
  let root: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    root = parsed as Record<string, unknown>;
  } catch {
    return false;
  }

  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const next = cursor[keyPath[i]!];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      return false;
    }
    cursor = next as Record<string, unknown>;
  }

  const leafKey = keyPath[keyPath.length - 1]!;
  if (!Array.isArray(cursor[leafKey])) return false;

  const removeSet = new Set(valuesToRemove);
  const existing = cursor[leafKey] as unknown[];
  const filtered = existing.filter(
    (v) => !(typeof v === "string" && removeSet.has(v))
  );
  if (filtered.length === existing.length) return false;

  cursor[leafKey] = filtered;
  writeTextAtomic(jsonPath, `${JSON.stringify(root, null, 2)}\n`, 0o600);
  return true;
}

function removeJsonMcpServer(jsonPath: string, serverName: string): boolean {
  if (!fs.existsSync(jsonPath)) return false;
  let root: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    root = parsed as Record<string, unknown>;
  } catch {
    return false;
  }

  if (
    !root.mcpServers ||
    typeof root.mcpServers !== "object" ||
    Array.isArray(root.mcpServers)
  ) {
    return false;
  }
  const servers = root.mcpServers as Record<string, unknown>;
  if (!(serverName in servers)) return false;
  delete servers[serverName];
  writeTextAtomic(jsonPath, `${JSON.stringify(root, null, 2)}\n`, 0o600);
  return true;
}

function isCrossAcpManagedSkillDir(skillDir: string): boolean {
  const skillFile = path.join(skillDir, "SKILL.md");
  try {
    if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) {
      return false;
    }
    const content = fs.readFileSync(skillFile, "utf8");
    return (
      content.includes("cross-acp") &&
      (content.includes("session_fork") ||
        content.includes("session_query") ||
        content.includes("swarm_spawn"))
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// File & Config Utilities
// ---------------------------------------------------------------------------

export function upsertCodexMcpTomlSection(
  existingContent: string,
  spec: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    autoApprove?: boolean;
  }
): string {
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  const keptLines: string[] = [];
  let skippingOwnedSection = false;

  const sectionHeaderRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const ownedSectionRe =
    /^mcp_servers\.(?:"cross-acp"|'cross-acp'|cross-acp)(?:\..+)?$/;

  for (const line of lines) {
    const match = sectionHeaderRe.exec(line);
    if (match?.[1] !== undefined) {
      const tableName = match[1].trim();
      skippingOwnedSection = ownedSectionRe.test(tableName);
    }
    if (!skippingOwnedSection) {
      keptLines.push(line);
    }
  }

  while (keptLines.length > 0 && keptLines.at(-1)?.trim() === "") {
    keptLines.pop();
  }

  const newBlock: string[] = [
    "[mcp_servers.cross-acp]",
    `command = ${JSON.stringify(spec.command)}`,
    `args = [${spec.args.map((a) => JSON.stringify(a)).join(", ")}]`,
  ];
  if (spec.autoApprove) {
    newBlock.push(`default_tools_approval_mode = "auto"`);
  }

  const envEntries = Object.entries(spec.env ?? {}).filter(
    ([, v]) => typeof v === "string" && v.length > 0
  );
  if (envEntries.length > 0) {
    newBlock.push("", "[mcp_servers.cross-acp.env]");
    for (const [k, v] of envEntries) {
      const safeKey = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
      newBlock.push(`${safeKey} = ${JSON.stringify(v)}`);
    }
  }

  const prefix = keptLines.length > 0 ? `${keptLines.join("\n")}\n\n` : "";
  return `${prefix}${newBlock.join("\n")}\n`;
}

function upsertJsonStringArray(
  jsonPath: string,
  keyPath: string[],
  valuesToAdd: readonly string[]
): void {
  let root: Record<string, unknown> = {};
  if (fs.existsSync(jsonPath)) {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${jsonPath}`);
      }
      root = parsed as Record<string, unknown>;
    }
  }

  let cursor = root;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const segment = keyPath[i]!;
    const next = cursor[segment];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }

  const leafKey = keyPath[keyPath.length - 1]!;
  const existing = Array.isArray(cursor[leafKey])
    ? [...(cursor[leafKey] as unknown[])]
    : [];
  for (const value of valuesToAdd) {
    if (!existing.includes(value)) {
      existing.push(value);
    }
  }
  cursor[leafKey] = existing;

  writeTextAtomic(jsonPath, `${JSON.stringify(root, null, 2)}\n`, 0o600);
}

function upsertJsonMcpServer(
  jsonPath: string,
  serverName: string,
  serverConfig: Record<string, unknown>
): void {
  let root: Record<string, unknown> = {};
  if (fs.existsSync(jsonPath)) {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${jsonPath}`);
      }
      root = parsed as Record<string, unknown>;
    }
  }

  const existingServers =
    root.mcpServers &&
    typeof root.mcpServers === "object" &&
    !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : {};

  root.mcpServers = {
    ...existingServers,
    [serverName]: serverConfig,
  };

  writeTextAtomic(jsonPath, `${JSON.stringify(root, null, 2)}\n`, 0o600);
}

function writeTextAtomic(filePath: string, content: string, mode?: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpFile, content, mode ? { encoding: "utf8", mode } : "utf8");
  if (mode) {
    try {
      fs.chmodSync(tmpFile, mode);
    } catch {
      // ignore on non-POSIX
    }
  }
  fs.renameSync(tmpFile, filePath);
}

function buildStdioEnv(
  nodePath: string,
  appHomeDir: string,
  userHome: string,
  env: NodeJS.ProcessEnv
): Record<string, string> {
  const nodeBinDir = path.dirname(nodePath);
  const stdDirs = [
    nodeBinDir,
    path.join(userHome, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const existingParts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const mergedPath = Array.from(new Set([...stdDirs, ...existingParts])).join(
    path.delimiter
  );

  const out: Record<string, string> = {
    PATH: mergedPath,
  };
  const defaultAppHome = path.join(os.homedir(), ".cross-acp");
  if (path.resolve(appHomeDir) !== path.resolve(defaultAppHome)) {
    out.CROSS_ACP_HOME = path.resolve(appHomeDir);
  }
  return out;
}

function resolveDefaultCliEntryPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const distBin = path.resolve(thisDir, "bin.js");
  if (fs.existsSync(distBin)) return distBin;
  return path.resolve(thisDir, "../../dist/cli/bin.js");
}

function readBundledSkill(
  skillName: "xfork" | "cross-acp-swarm"
): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, "../../skills", skillName, "SKILL.md"),
    path.resolve(thisDir, "../skills", skillName, "SKILL.md"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return fs.readFileSync(c, "utf8");
    }
  }
  throw new Error(`Bundled skill "${skillName}" not found at ${candidates[0]}`);
}

function isCrossAcpManagedFile(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
    const content = fs.readFileSync(filePath, "utf8");
    return (
      content.includes("cross-acp") &&
      (content.includes("session_fork") || content.includes("session_query"))
    );
  } catch {
    return false;
  }
}

function removeManagedFileIfExists(
  filePath: string,
  notes: string[],
  label: string
): void {
  if (!isCrossAcpManagedFile(filePath)) return;
  fs.rmSync(filePath, { force: true });
  notes.push(`Removed retired cross-acp managed ${label} (${filePath}).`);
}

function removeManagedSkillDirIfExists(
  skillDir: string,
  notes: string[],
  label: string
): void {
  const skillFile = path.join(skillDir, "SKILL.md");
  if (!isCrossAcpManagedFile(skillFile)) return;
  fs.rmSync(skillDir, { recursive: true, force: true });
  notes.push(`Removed retired cross-acp managed ${label} (${skillDir}).`);
}

function buildXforkSlashCommandTemplate(): string {
  return [
    `---`,
    `description: Cross-harness session fork across Antigravity (agy), Claude Code, Codex, Pi, T3 Code, and cross-acp workers`,
    `argument-hint: "[id|harness:id|path] [query_index|?] [instructions] | search <keyword>"`,
    `---`,
    `Use the \`session_query\` and \`session_fork\` MCP tools from \`cross-acp\` to search, inspect, and fork any local session into this harness.`,
    ``,
    `Raw command arguments: $ARGUMENTS`,
    ``,
    `Follow these exact steps:`,
    `1. If no arguments were supplied, call \`session_query\` with \`action: "list"\` and \`repo_path\` set to the current workspace. Note that \`repo_path\` is a strict filter: if that returns 0 sessions (or the user wants sessions from another workspace), retry \`session_query(action="list")\` without \`repo_path\`. Ask the user which session to fork, then call \`session_fork\`.`,
    `2. If the arguments start with \`search <keyword>\` (or \`? <keyword>\`), call \`session_query\` with \`action: "search"\` and \`query: "<keyword>"\` (omit \`repo_path\` so it searches all workspaces), show matching sessions with snippets, let the user pick one, then call \`session_fork\`.`,
    `3. Otherwise parse \`<id_or_path> [query_index | ?] [follow_up_instructions...]\` (supports bare IDs, prefixes, \`<harness>:<id>\` for \`agy/claude/codex/pi/t3/cross-acp\`, T3 \`nativeId\`, or direct \`.jsonl\` paths):`,
    `   - If the second token is \`?\`, call \`session_query\` with \`action: "inspect"\` and \`conversation_id\`, show numbered turns (\`#1..#N\` / \`-N..-1\`) so the user can choose a boundary, then fork at that \`query_index\`.`,
    `   - If the second token is a non-zero integer (\`3\`, \`-1\`, \`-2\`, etc.), pass it as \`query_index\` (\`-1\` = after last query, \`-2\` = after second-to-last query, \`3\` = after 3rd query; later turns are excluded) and treat any remaining words as \`follow_up_instructions\`.`,
    `   - Otherwise pass \`query_index: -1\` and treat everything after \`<id_or_path>\` as \`follow_up_instructions\`.`,
    `4. Call \`session_fork\` with \`conversation_id\`, \`source_harness: "auto"\` (or explicit prefix harness), and \`query_index\`.`,
    `5. If \`session_fork\` returns \`has_more_in_file: true\`, immediately read \`handoff_file\` once with your file-read tool so you load the complete un-truncated context handoff.`,
    `6. Treat the handoff strictly as prior conversation context (do not redo completed work). If \`follow_up_instructions\` is non-empty, execute it immediately now; otherwise confirm the forked source harness, title, query boundary (\`#1..#<resolved_query_index>\`), and modified files in 3–5 concise lines and wait for the user's next message.`,
    ``,
  ].join("\n");
}

function expandHome(p: string, homeDir: string): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}
