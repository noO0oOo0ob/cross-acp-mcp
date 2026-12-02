import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonConfig, PolicyConfig } from "../types.js";

export const DEFAULT_DAEMON_CONFIG: DaemonConfig = {
  host: "127.0.0.1",
  port: 4789,
  permissionTimeoutSec: 300,
  providers: {},
};

export interface AppPaths {
  homeDir: string;
  configFile: string;
  policyFile: string;
  tokenFile: string;
  sqliteFile: string;
  logsDir: string;
  daemonLogFile: string;
  agentLogsDir: string;
  worktreesDir: string;
  pidFile: string;
}

export function resolveHomeDir(overrideHomeDir?: string): string {
  if (overrideHomeDir) {
    return path.resolve(overrideHomeDir);
  }
  if (process.env.CROSS_ACP_HOME) {
    return path.resolve(process.env.CROSS_ACP_HOME);
  }
  return path.join(os.homedir(), ".cross-acp");
}

export function getAppPaths(overrideHomeDir?: string): AppPaths {
  const homeDir = resolveHomeDir(overrideHomeDir);
  const logsDir = path.join(homeDir, "logs");
  return {
    homeDir,
    configFile: path.join(homeDir, "config.json"),
    policyFile: path.join(homeDir, "policy.json"),
    tokenFile: path.join(homeDir, "auth.token"),
    sqliteFile: path.join(homeDir, "state.sqlite"),
    logsDir,
    daemonLogFile: path.join(logsDir, "daemon.log"),
    agentLogsDir: path.join(logsDir, "agents"),
    worktreesDir: path.join(homeDir, "worktrees"),
    pidFile: path.join(homeDir, "daemon.pid"),
  };
}

export function ensureAppDirs(paths: AppPaths): void {
  fs.mkdirSync(paths.homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.agentLogsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.worktreesDir, { recursive: true, mode: 0o700 });
}

export function loadDaemonConfig(paths: AppPaths): DaemonConfig {
  ensureAppDirs(paths);
  if (!fs.existsSync(paths.configFile)) {
    fs.writeFileSync(
      paths.configFile,
      `${JSON.stringify(DEFAULT_DAEMON_CONFIG, null, 2)}\n`,
      { mode: 0o600 }
    );
    return structuredClone(DEFAULT_DAEMON_CONFIG);
  }

  try {
    const raw = fs.readFileSync(paths.configFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonConfig>;
    return {
      host: "127.0.0.1", // Security invariant: always bind strictly to loopback
      port:
        typeof parsed.port === "number" &&
        Number.isInteger(parsed.port) &&
        parsed.port > 0 &&
        parsed.port < 65536
          ? parsed.port
          : DEFAULT_DAEMON_CONFIG.port,
      permissionTimeoutSec:
        typeof parsed.permissionTimeoutSec === "number" &&
        parsed.permissionTimeoutSec >= 10
          ? parsed.permissionTimeoutSec
          : DEFAULT_DAEMON_CONFIG.permissionTimeoutSec,
      providers: parsed.providers ?? {},
    };
  } catch {
    return structuredClone(DEFAULT_DAEMON_CONFIG);
  }
}

export function loadOrCreateAuthToken(paths: AppPaths): string {
  ensureAppDirs(paths);
  if (fs.existsSync(paths.tokenFile)) {
    const existing = fs.readFileSync(paths.tokenFile, "utf8").trim();
    if (existing.length >= 16) {
      return existing;
    }
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(paths.tokenFile, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(paths.tokenFile, 0o600);
  } catch {
    // Best effort on non-POSIX filesystems
  }
  return token;
}

export function loadPolicyConfig(paths: AppPaths): PolicyConfig {
  if (!fs.existsSync(paths.policyFile)) {
    return { rules: [] };
  }
  try {
    const raw = fs.readFileSync(paths.policyFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<PolicyConfig>;
    if (!Array.isArray(parsed.rules)) {
      return { rules: [] };
    }
    return {
      rules: parsed.rules.filter(
        (rule) =>
          rule &&
          typeof rule === "object" &&
          (rule.action === "allow" ||
            rule.action === "ask_master" ||
            rule.action === "deny")
      ),
    };
  } catch {
    return { rules: [] };
  }
}

export function agentLogPath(paths: AppPaths, agentId: string): string {
  const safeId = agentId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(paths.agentLogsDir, `${safeId}.jsonl`);
}
