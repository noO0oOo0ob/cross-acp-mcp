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
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  appPaths?: AppPaths;
  nodePath?: string;
  cliEntryPath?: string;
}

export interface HarnessInitResult {
  harness: HarnessName;
  transport: InitTransportMode;
  writtenFiles: string[];
  notes: string[];
}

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

  const nodePath = options.nodePath ?? process.execPath;
  const cliEntryPath =
    options.cliEntryPath ?? resolveDefaultCliEntryPath();
  const mcpHttpUrl = `http://${daemonConfig.host}:${daemonConfig.port}/mcp`;

  const stdioEnv = buildStdioEnv(nodePath, appPaths.homeDir, userHome, env);
  const forkSkillContent = readBundledSkill("fork");
  const t3ForkSkillContent = readBundledSkill("t3-fork");
  const swarmSkillContent = readBundledSkill("cross-acp-swarm");
  const slashCommandContent = buildSlashCommandTemplate();
  const t3SlashCommandContent = buildT3SlashCommandTemplate();

  const results: HarnessInitResult[] = [];

  for (const harness of options.targets) {
    if (harness === "agy") {
      results.push(
        initAgy({
          userHome,
          env,
          transport,
          autoApprove,
          nodePath,
          cliEntryPath,
          stdioEnv,
          mcpHttpUrl,
          authToken,
          forkSkillContent,
          t3ForkSkillContent,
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
          nodePath,
          cliEntryPath,
          stdioEnv,
          mcpHttpUrl,
          authToken,
          forkSkillContent,
          t3ForkSkillContent,
          swarmSkillContent,
          slashCommandContent,
          t3SlashCommandContent,
        })
      );
    } else if (harness === "codex") {
      results.push(
        initCodex({
          userHome,
          env,
          autoApprove,
          nodePath,
          cliEntryPath,
          stdioEnv,
          forkSkillContent,
          t3ForkSkillContent,
          swarmSkillContent,
          slashCommandContent,
          t3SlashCommandContent,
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
          forkSkillContent,
          t3ForkSkillContent,
          swarmSkillContent,
          slashCommandContent,
          t3SlashCommandContent,
        })
      );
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
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  mcpHttpUrl: string;
  authToken: string;
  forkSkillContent: string;
  t3ForkSkillContent: string;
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
    displayName: "Cross-ACP Swarm & Session Fork",
    version: getPackageVersion(),
    description:
      "Provides /fork across Antigravity, Claude Code, Codex, and Pi conversations plus multi-CLI ACP swarm orchestration.",
    suggestedPrompts: [
      "/fork",
      "/t3-fork",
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

  const forkSkillPath = path.join(pluginDir, "skills", "fork", "SKILL.md");
  writeTextAtomic(forkSkillPath, input.forkSkillContent);
  writtenFiles.push(forkSkillPath);

  const t3ForkSkillPath = path.join(pluginDir, "skills", "t3-fork", "SKILL.md");
  writeTextAtomic(t3ForkSkillPath, input.t3ForkSkillContent);
  writtenFiles.push(t3ForkSkillPath);

  const swarmSkillPath = path.join(
    pluginDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  // Remove stale standalone ~/.gemini/config/skills/{fork,t3-fork,cross-acp-swarm} so the plugin bundle is the single source of truth
  for (const ownedSkill of ["fork", "t3-fork", "cross-acp-swarm"]) {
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
    `Installed Antigravity plugin bundle (/fork & /cross-acp-swarm live in both Antigravity App and agy CLI).`
  );

  return {
    harness: "agy",
    transport: input.transport,
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 2. Claude Code (`~/.claude.json` + `~/.claude/commands/fork.md` + `~/.claude/skills/*`)
// ---------------------------------------------------------------------------

function initClaude(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  transport: InitTransportMode;
  autoApprove: boolean;
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  mcpHttpUrl: string;
  authToken: string;
  forkSkillContent: string;
  t3ForkSkillContent: string;
  swarmSkillContent: string;
  slashCommandContent: string;
  t3SlashCommandContent: string;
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

  const forkCmdPath = path.join(claudeDir, "commands", "fork.md");
  writeTextAtomic(forkCmdPath, input.slashCommandContent);
  writtenFiles.push(forkCmdPath);

  const t3ForkCmdPath = path.join(claudeDir, "commands", "t3-fork.md");
  writeTextAtomic(t3ForkCmdPath, input.t3SlashCommandContent);
  writtenFiles.push(t3ForkCmdPath);

  const forkSkillPath = path.join(claudeDir, "skills", "fork", "SKILL.md");
  writeTextAtomic(forkSkillPath, input.forkSkillContent);
  writtenFiles.push(forkSkillPath);

  const t3ForkSkillPath = path.join(claudeDir, "skills", "t3-fork", "SKILL.md");
  writeTextAtomic(t3ForkSkillPath, input.t3ForkSkillContent);
  writtenFiles.push(t3ForkSkillPath);

  const swarmSkillPath = path.join(
    claudeDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  if (input.autoApprove) {
    const claudeSettingsPath = path.join(claudeDir, "settings.json");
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

  notes.push(`Configured MCP server "cross-acp" and /fork command for Claude Code.`);

  return {
    harness: "claude",
    transport: input.transport,
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 3. Codex (`~/.codex/config.toml` + `~/.codex/prompts/fork.md` + `~/.codex/skills/*`)
// ---------------------------------------------------------------------------

function initCodex(input: {
  userHome: string;
  env: NodeJS.ProcessEnv;
  autoApprove: boolean;
  nodePath: string;
  cliEntryPath: string;
  stdioEnv: Record<string, string>;
  forkSkillContent: string;
  t3ForkSkillContent: string;
  swarmSkillContent: string;
  slashCommandContent: string;
  t3SlashCommandContent: string;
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

  const forkPromptPath = path.join(codexDir, "prompts", "fork.md");
  writeTextAtomic(forkPromptPath, input.slashCommandContent);
  writtenFiles.push(forkPromptPath);

  const t3ForkPromptPath = path.join(codexDir, "prompts", "t3-fork.md");
  writeTextAtomic(t3ForkPromptPath, input.t3SlashCommandContent);
  writtenFiles.push(t3ForkPromptPath);

  const forkSkillPath = path.join(codexDir, "skills", "fork", "SKILL.md");
  writeTextAtomic(forkSkillPath, input.forkSkillContent);
  writtenFiles.push(forkSkillPath);

  const t3ForkSkillPath = path.join(codexDir, "skills", "t3-fork", "SKILL.md");
  writeTextAtomic(t3ForkSkillPath, input.t3ForkSkillContent);
  writtenFiles.push(t3ForkSkillPath);

  const swarmSkillPath = path.join(
    codexDir,
    "skills",
    "cross-acp-swarm",
    "SKILL.md"
  );
  writeTextAtomic(swarmSkillPath, input.swarmSkillContent);
  writtenFiles.push(swarmSkillPath);

  if (input.autoApprove) {
    notes.push(
      `Set default_tools_approval_mode = "auto" on [mcp_servers.cross-acp] to skip confirmation prompts.`
    );
  }
  notes.push(
    `Configured [mcp_servers.cross-acp], prompts/fork.md, and skills/fork in ${codexDir}.`
  );

  return {
    harness: "codex",
    transport: "stdio",
    writtenFiles,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 4. Pi Coding Agent (`~/.pi/agent/mcp.json` + `~/.pi/agent/prompts/fork.md` + `~/.pi/agent/skills/*`)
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
  forkSkillContent: string;
  t3ForkSkillContent: string;
  swarmSkillContent: string;
  slashCommandContent: string;
  t3SlashCommandContent: string;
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

  const forkPromptPath = path.join(piDir, "prompts", "fork.md");
  writeTextAtomic(forkPromptPath, input.slashCommandContent);
  writtenFiles.push(forkPromptPath);

  const t3ForkPromptPath = path.join(piDir, "prompts", "t3-fork.md");
  writeTextAtomic(t3ForkPromptPath, input.t3SlashCommandContent);
  writtenFiles.push(t3ForkPromptPath);

  const forkSkillPath = path.join(piDir, "skills", "fork", "SKILL.md");
  writeTextAtomic(forkSkillPath, input.forkSkillContent);
  writtenFiles.push(forkSkillPath);

  const t3ForkSkillPath = path.join(piDir, "skills", "t3-fork", "SKILL.md");
  writeTextAtomic(t3ForkSkillPath, input.t3ForkSkillContent);
  writtenFiles.push(t3ForkSkillPath);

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
    `Configured MCP server "cross-acp" (direct exposure), /fork prompt template, and skills in ${piDir}.`
  );

  return {
    harness: "pi",
    transport: input.transport,
    writtenFiles,
    notes,
  };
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
  skillName: "fork" | "t3-fork" | "cross-acp-swarm"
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

function buildSlashCommandTemplate(): string {
  return [
    `---`,
    `description: Fork context from an existing agy, claude, codex, or pi conversation (supports positive/negative query index)`,
    `argument-hint: "[conversation_id] [query_index|?] [instructions]"`,
    `---`,
    `Use the \`session_fork\` MCP tool from \`cross-acp\` to fork an existing conversation into this session.`,
    ``,
    `Raw command arguments: $ARGUMENTS`,
    ``,
    `Follow these exact steps:`,
    `1. If no \`conversation_id\` was supplied in the arguments above, call \`session_fork\` with \`action: "list_sessions"\` (passing the current workspace directory as \`repo_path\`), ask the user which session to fork, and then fork the selected \`conversation_id\` with \`query_index: -1\`.`,
    `2. Otherwise parse \`<conversation_id> [query_index | ?] [follow_up_instructions...]\`:`,
    `   - If \`conversation_id\` starts with \`agy:\`, \`claude:\`, \`codex:\`, \`pi:\`, \`t3:\`, or \`cross-acp:\`, split that prefix into \`source_harness\`; otherwise pass \`source_harness: "auto"\`.`,
    `   - If the second token is \`?\`, call \`session_fork\` with \`action: "list_queries"\` and \`conversation_id\`, show the numbered queries (\`#1..#N\` / \`-N..-1\`) so the user can choose a boundary, then fork at that \`query_index\`.`,
    `   - If the second token is a non-zero integer (\`3\`, \`-1\`, \`-2\`, etc.), pass it as \`query_index\` (\`-1\` = after last query, \`-2\` = after second-to-last query, \`3\` = after 3rd query; later turns are excluded) and treat any remaining words as \`follow_up_instructions\`.`,
    `   - Otherwise pass \`query_index: -1\` and treat everything after \`conversation_id\` as \`follow_up_instructions\`.`,
    `3. Call \`session_fork\` with \`action: "fork"\`, \`conversation_id\`, \`source_harness\`, and \`query_index\`.`,
    `4. If the tool result sets \`has_more_in_file: true\`, immediately read \`handoff_file\` once with your file-read tool so you load the complete un-truncated context handoff.`,
    `5. Treat the handoff strictly as prior conversation context (do not redo completed work). If \`follow_up_instructions\` is non-empty, execute it immediately now; otherwise confirm the forked session title, query boundary (\`#1..#<resolved_query_index>\`), and modified files in 3–5 concise lines and wait for the user's next message.`,
    ``,
  ].join("\n");
}

function buildT3SlashCommandTemplate(): string {
  return [
    `---`,
    `description: Fork context from an existing T3 Code thread (AGY ACP, Codex, Claude, Devin, etc.) with positive/negative query index support`,
    `argument-hint: "[thread_id|native_id|transcript_path] [query_index|?] [instructions]"`,
    `---`,
    `Use the \`session_fork\` MCP tool from \`cross-acp\` with \`source_harness: "t3"\` to fork an existing T3 Code thread into this session.`,
    ``,
    `Raw command arguments: $ARGUMENTS`,
    ``,
    `Follow these exact steps:`,
    `1. If no thread ID or path was supplied in the arguments above, call \`session_fork\` with \`action: "list_sessions"\` and \`source_harness: "t3"\` (passing the current workspace directory as \`repo_path\`), ask the user which T3 Code thread to fork, and then fork the selected \`conversation_id\` with \`source_harness: "t3"\` and \`query_index: -1\`.`,
    `2. Otherwise parse \`<id_or_path> [query_index | ?] [follow_up_instructions...]\`:`,
    `   - Strip an optional \`t3:\` prefix from \`<id_or_path>\` if present.`,
    `   - If the second token is \`?\`, call \`session_fork\` with \`action: "list_queries"\`, \`conversation_id\`, and \`source_harness: "t3"\`, show the numbered queries (\`#1..#N\` / \`-N..-1\`) so the user can choose a boundary, then fork at that \`query_index\`.`,
    `   - If the second token is a non-zero integer (\`3\`, \`-1\`, \`-2\`, etc.), pass it as \`query_index\` (\`-1\` = after last query, \`-2\` = after second-to-last query, \`3\` = after 3rd query; later turns are excluded) and treat any remaining words as \`follow_up_instructions\`.`,
    `   - Otherwise pass \`query_index: -1\` and treat everything after \`<id_or_path>\` as \`follow_up_instructions\`.`,
    `3. Call \`session_fork\` with \`action: "fork"\`, \`conversation_id\`, \`source_harness: "t3"\`, and \`query_index\`.`,
    `4. If the tool result sets \`has_more_in_file: true\`, immediately read \`handoff_file\` once with your file-read tool so you load the complete un-truncated context handoff.`,
    `5. Treat the handoff strictly as prior conversation context (do not redo completed work). If \`follow_up_instructions\` is non-empty, execute it immediately now; otherwise confirm the forked T3 thread title, query boundary (\`#1..#<resolved_query_index>\`), and modified files in 3–5 concise lines and wait for the user's next message.`,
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
