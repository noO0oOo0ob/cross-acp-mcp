import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPolicyConfig, type AppPaths } from "../daemon/config.js";
import type {
  PolicyConfig,
  PolicyEvaluationContext,
  PolicyEvaluationResult,
  PolicyRule,
} from "../types.js";

interface RedlineRule {
  id: string;
  pattern: RegExp;
  reason: string;
}

const HARD_COMMAND_REDLINES: RedlineRule[] = [
  {
    id: "redline:rm-root",
    pattern:
      /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+|--recursive\s+|--force\s+)+(?:"?\/"?(?:\s|$|\*)|"?~(?:\/|\s|$|\*)"?|"?\$HOME(?:\/|\s|$|\*)"?)/,
    reason: "Hard redline: destructive rm targeting root or $HOME",
  },
  {
    id: "redline:mkfs-dd",
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+[^|;&]*\bof=\/dev\/)/i,
    reason: "Hard redline: raw disk formatting or block device overwrite",
  },
  {
    id: "redline:force-push-main",
    pattern:
      /\bgit\s+push\b(?=.*(?:\s--force\b|\s--force-with-lease\b|\s-f\b))(?=.*\b(?:main|master)\b)/i,
    reason: "Hard redline: force pushing to main/master branch",
  },
  {
    id: "redline:fork-bomb",
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "Hard redline: shell fork bomb detected",
  },
];

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /(?:^|\/)\.ssh(?:\/|$)/,
  /(?:^|\/)\.aws(?:\/|$)/,
  /(?:^|\/)\.gnupg(?:\/|$)/,
  /(?:^|\/)\.kube(?:\/|$)/,
  /(?:^|\/)\.cross-acp\/auth\.token$/,
  /(?:^|\/)\.netrc$/,
  /^\/etc(?:\/|$)/,
  /^\/System(?:\/|$)/,
];

const HIGH_RISK_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\bgit\s+push\b/i,
    reason: "git push requires Master Agent approval",
  },
  {
    pattern: /\bgit\s+remote\s+(?:add|set-url|remove|rm|rename)\b/i,
    reason: "Modifying git remotes requires Master Agent approval",
  },
  {
    pattern: /\bgit\s+branch\s+-[dD]\b/,
    reason: "Deleting a git branch requires Master Agent approval",
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: "git reset --hard requires Master Agent approval",
  },
  {
    pattern: /\bsudo\b/i,
    reason: "Privilege escalation (sudo) requires Master Agent approval",
  },
  {
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/,
    reason: "Recursive forced deletion (rm -rf) requires Master Agent approval",
  },
  {
    pattern: /\b(?:chmod|chown)\s+-R\b/,
    reason: "Recursive permission/ownership change requires Master Agent approval",
  },
  {
    pattern: /\b(?:curl|wget)\b[^|;&]*\|\s*(?:sh|bash|zsh)\b/i,
    reason: "Piping remote script to shell requires Master Agent approval",
  },
];

const READ_ONLY_SAFE_COMMANDS: RegExp[] = [
  /^\s*(?:ls|ll|pwd|cat|head|tail|wc|stat|file|which|echo|printf|find|rg|grep|egrep|fgrep|awk|sed\s+-n|tree|diff|sort|uniq|cut|tr)\b/,
  /^\s*git\s+(?:status|diff|log|show|rev-parse|branch(?:\s+(?:--list|-a|-r|-v|--show-current))?|ls-files|blame|grep|describe)\b/,
];

const READ_ONLY_TOOL_KINDS = new Set([
  "read",
  "search",
  "think",
  "fetch",
  "list",
]);

const WRITE_TOOL_KINDS = new Set([
  "edit",
  "write",
  "delete",
  "move",
  "patch",
  "create",
]);

function normalizePath(p: string, workingDir: string): string {
  if (p.startsWith("~/")) {
    return path.resolve(os.homedir(), p.slice(2));
  }
  if (path.isAbsolute(p)) {
    return path.resolve(p);
  }
  return path.resolve(workingDir, p);
}

function isPathWithin(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedBase) return true;
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSensitivePath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized));
}

function matchesRule(
  rule: PolicyRule,
  ctx: PolicyEvaluationContext,
  resolvedPaths: string[]
): boolean {
  if (rule.providers && rule.providers.length > 0) {
    if (!rule.providers.includes(ctx.provider)) {
      return false;
    }
  }

  let hasCondition = false;

  if (rule.commandRegex) {
    hasCondition = true;
    if (!ctx.command) return false;
    try {
      const re = new RegExp(rule.commandRegex);
      if (!re.test(ctx.command)) return false;
    } catch {
      return false;
    }
  }

  if (rule.pathPrefixes && rule.pathPrefixes.length > 0) {
    hasCondition = true;
    if (resolvedPaths.length === 0) return false;
    const expandedPrefixes = rule.pathPrefixes.map((prefix) =>
      normalizePath(prefix, ctx.workingDir)
    );
    const anyMatched = resolvedPaths.some((target) =>
      expandedPrefixes.some((prefix) => isPathWithin(target, prefix))
    );
    if (!anyMatched) return false;
  }

  // A rule with only `providers` (and no command/path) applies broadly to that provider.
  return hasCondition || Boolean(rule.providers && rule.providers.length > 0);
}

function isReadOnlyCommand(command: string): boolean {
  // Reject shell redirections, command chaining with writes, or subshells in read-only mode
  if (/[><`]|\$\(/.test(command)) {
    return false;
  }
  const segments = command
    .split(/\s*(?:\|\||&&|\||;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) =>
    READ_ONLY_SAFE_COMMANDS.some((re) => re.test(seg))
  );
}

export class PolicyGate {
  private readonly paths?: AppPaths;
  private cachedConfig: PolicyConfig;
  private cachedMtimeMs = -1;

  constructor(pathsOrConfig?: AppPaths | PolicyConfig) {
    if (pathsOrConfig && "rules" in pathsOrConfig) {
      this.cachedConfig = pathsOrConfig;
    } else {
      this.paths = pathsOrConfig;
      this.cachedConfig = pathsOrConfig
        ? loadPolicyConfig(pathsOrConfig)
        : { rules: [] };
    }
  }

  getPolicyConfig(): PolicyConfig {
    if (!this.paths) return this.cachedConfig;
    try {
      if (!fs.existsSync(this.paths.policyFile)) {
        this.cachedConfig = { rules: [] };
        this.cachedMtimeMs = -1;
        return this.cachedConfig;
      }
      const stat = fs.statSync(this.paths.policyFile);
      if (stat.mtimeMs !== this.cachedMtimeMs) {
        this.cachedConfig = loadPolicyConfig(this.paths);
        this.cachedMtimeMs = stat.mtimeMs;
      }
    } catch {
      // Keep last valid config
    }
    return this.cachedConfig;
  }

  evaluate(ctx: PolicyEvaluationContext): PolicyEvaluationResult {
    const resolvedPaths = ctx.paths.map((p) =>
      normalizePath(p, ctx.workingDir)
    );
    const homeDir = path.resolve(os.homedir());

    // 1. Absolute hardcoded redlines (cannot be overridden by policy.json or full-auto)
    if (ctx.command) {
      for (const redline of HARD_COMMAND_REDLINES) {
        if (redline.pattern.test(ctx.command)) {
          return {
            action: "deny",
            reason: redline.reason,
            matchedRuleId: redline.id,
            isHardRedline: true,
          };
        }
      }
    }
    for (const p of resolvedPaths) {
      if (p === "/" || p === homeDir) {
        return {
          action: "deny",
          reason: `Hard redline: operation targets protected root path ${p}`,
          matchedRuleId: "redline:protected-root",
          isHardRedline: true,
        };
      }
    }

    // 2. User policy.json rules: priority = deny > ask_master > allow
    const policy = this.getPolicyConfig();
    const matchedRules = policy.rules.filter((rule) =>
      matchesRule(rule, ctx, resolvedPaths)
    );

    for (const priorityAction of ["deny", "ask_master", "allow"] as const) {
      const hit = matchedRules.find((r) => r.action === priorityAction);
      if (hit) {
        return {
          action: hit.action,
          reason:
            hit.reason ??
            `Matched policy.json ${hit.action} rule${hit.id ? ` (${hit.id})` : ""}`,
          matchedRuleId: hit.id ?? `policy:${hit.action}`,
        };
      }
    }

    // 3. Permission preset defaults
    const toolKind = (ctx.toolKind ?? "").toLowerCase();
    const toolName = (ctx.toolName ?? "").toLowerCase();
    const isExplicitReadTool =
      READ_ONLY_TOOL_KINDS.has(toolKind) ||
      /^(?:read|view|list|find|grep|search|glob|ls|cat)_?/.test(toolName);
    const isExplicitWriteTool =
      WRITE_TOOL_KINDS.has(toolKind) ||
      /(?:write|edit|patch|replace|delete|remove|create|mkdir|rename|move)/.test(
        toolName
      );

    if (ctx.permission === "read-only") {
      if (ctx.command) {
        if (isReadOnlyCommand(ctx.command)) {
          return {
            action: "allow",
            reason: "Read-only preset: allowed safe read-only command",
          };
        }
        return {
          action: "deny",
          reason:
            "Read-only preset: command is not recognized as strictly read-only",
        };
      }
      if (isExplicitReadTool && !isExplicitWriteTool) {
        return {
          action: "allow",
          reason: "Read-only preset: allowed read/search tool",
        };
      }
      return {
        action: "deny",
        reason: "Read-only preset: mutating or unknown tool call denied",
      };
    }

    if (ctx.permission === "full-auto") {
      return {
        action: "allow",
        reason: "Full-auto preset: allowed (passed absolute redlines)",
      };
    }

    // Default: workspace-auto
    if (ctx.command) {
      for (const risky of HIGH_RISK_COMMAND_PATTERNS) {
        if (risky.pattern.test(ctx.command)) {
          return {
            action: "ask_master",
            reason: risky.reason,
          };
        }
      }
      if (
        /(?:~\/\.ssh|~\/\.aws|\/etc\/|auth\.token|\.gnupg)/.test(ctx.command)
      ) {
        return {
          action: "ask_master",
          reason: "Command references sensitive credential/system path",
        };
      }
    }

    for (const p of resolvedPaths) {
      if (isSensitivePath(p)) {
        return {
          action: "ask_master",
          reason: `Access to sensitive path requires Master Agent approval: ${p}`,
        };
      }
      if (!isPathWithin(p, ctx.workingDir)) {
        // Reading outside workspace may be okay for node_modules/system headers,
        // but writing or executing against paths outside workspace must escalate.
        if (isExplicitWriteTool || !isExplicitReadTool) {
          return {
            action: "ask_master",
            reason: `Operation targets path outside workspace (${ctx.workingDir}): ${p}`,
          };
        }
      }
    }

    return {
      action: "allow",
      reason: "Workspace-auto preset: allowed within isolated workspace",
    };
  }
}

export function extractPermissionContext(
  rawParams: Record<string, unknown>,
  base: Pick<
    PolicyEvaluationContext,
    "provider" | "permission" | "workingDir" | "workspaceMode"
  >
): {
  ctx: PolicyEvaluationContext;
  title: string;
  options: Array<{ optionId: string; name: string; kind?: string }>;
} {
  const toolCall =
    (rawParams.toolCall as Record<string, unknown> | undefined) ?? {};
  const rawInput =
    (toolCall.rawInput as Record<string, unknown> | undefined) ??
    (rawParams.rawInput as Record<string, unknown> | undefined) ??
    {};

  const title =
    typeof toolCall.title === "string"
      ? toolCall.title
      : typeof rawParams.title === "string"
        ? rawParams.title
        : typeof toolCall.name === "string"
          ? toolCall.name
          : "Permission Request";

  const toolName =
    typeof toolCall.name === "string"
      ? toolCall.name
      : typeof toolCall.toolName === "string"
        ? toolCall.toolName
        : typeof toolCall.title === "string"
          ? toolCall.title
          : undefined;

  const toolKind =
    typeof toolCall.kind === "string" ? toolCall.kind : undefined;

  const commandCandidates = [
    rawInput.command,
    rawInput.cmd,
    rawInput.CommandLine,
    rawInput.script,
    toolCall.command,
  ];
  let command: string | undefined;
  for (const c of commandCandidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      command = c.trim();
      break;
    }
    if (Array.isArray(c) && c.every((x) => typeof x === "string")) {
      command = c.join(" ");
      break;
    }
  }

  const pathsSet = new Set<string>();
  const addPath = (val: unknown): void => {
    if (typeof val === "string" && val.trim().length > 0) {
      pathsSet.add(val.trim());
    }
  };

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === "object") {
        addPath((loc as Record<string, unknown>).path);
      } else {
        addPath(loc);
      }
    }
  }
  for (const key of [
    "path",
    "filePath",
    "file_path",
    "targetPath",
    "TargetFile",
    "AbsolutePath",
    "destination",
    "source",
  ]) {
    addPath(rawInput[key]);
  }
  if (Array.isArray(rawInput.paths)) {
    for (const p of rawInput.paths) addPath(p);
  }

  const rawOptions = Array.isArray(rawParams.options) ? rawParams.options : [];
  const options: Array<{ optionId: string; name: string; kind?: string }> = [];
  for (const opt of rawOptions) {
    if (opt && typeof opt === "object") {
      const o = opt as Record<string, unknown>;
      const optionId =
        typeof o.optionId === "string"
          ? o.optionId
          : typeof o.id === "string"
            ? o.id
            : undefined;
      if (optionId) {
        options.push({
          optionId,
          name: typeof o.name === "string" ? o.name : optionId,
          kind: typeof o.kind === "string" ? o.kind : undefined,
        });
      }
    }
  }

  return {
    title,
    options,
    ctx: {
      ...base,
      toolName,
      toolKind,
      title,
      command,
      paths: Array.from(pathsSet),
    },
  };
}
