import fs from "node:fs";
import path from "node:path";
import { Orchestrator } from "../core/orchestrator.js";
import {
  getAppPaths,
  loadDaemonConfig,
  loadOrCreateAuthToken,
} from "../daemon/config.js";
import {
  installLaunchAgent,
  isLaunchAgentInstalled,
  isLaunchAgentLoaded,
  restartLaunchAgent,
  startLaunchAgent,
  stopLaunchAgent,
  uninstallLaunchAgent,
} from "../daemon/launchd.js";
import { DaemonServer } from "../daemon/server.js";
import { checkAllProviders } from "../drivers/index.js";
import type { NormalizedEvent } from "../types.js";
import { getPackageVersion } from "../version.js";
import {
  ensureDaemonRunning,
  isDaemonHealthy,
  runMcpStdioBridge,
} from "./mcp-stdio.js";

function printUsage(): void {
  const version = getPackageVersion();
  console.log(`cross-acp v${version} — Cross-host multi-CLI ACP swarm daemon & MCP server

Service Lifecycle:
  cross-acp start                       Start the background daemon
  cross-acp stop                        Stop the running daemon
  cross-acp restart                     Restart the daemon
  cross-acp status                      Show daemon status, version, PID, and MCP endpoint
  cross-acp install                     Install macOS launchd service (auto-start on login)
  cross-acp uninstall                   Uninstall macOS launchd service
  cross-acp logs [agent_id] [-f]        View daemon logs, or tail a specific worker's event log

Swarm Inspection & Control:
  cross-acp doctor                      Check local ACP providers (agy, devin, codex, claude)
  cross-acp ls [--all] [--repo <dir>] [--group <id>]
  cross-acp diff <agent_id> [--patch]
  cross-acp reply <agent_id> (--allow | --allow-always | --deny [--reason <r>] [--request <id>] | --message <msg>)
  cross-acp kill <agent_id...> [--cleanup] [--delete-branch]

MCP & Advanced:
  cross-acp mcp-stdio                   Run stdio-to-HTTP MCP bridge (auto-starts daemon)
  cross-acp daemon <run|start|stop|restart|status|install|uninstall|logs>
  cross-acp --version | -v              Print package version
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return flags.some((f) => args.includes(f));
}

async function apiFetch<T>(
  baseUrl: string,
  authToken: string,
  pathname: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${authToken}`,
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}

async function waitUntilHealthy(
  baseUrl: string,
  authToken: string,
  timeoutMs = 6000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isDaemonHealthy(baseUrl, authToken)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function waitUntilStopped(
  baseUrl: string,
  authToken: string,
  timeoutMs = 5000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isDaemonHealthy(baseUrl, authToken))) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function handleDaemonSubcommand(
  sub: string,
  cliEntryPath: string
): Promise<void> {
  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  if (sub === "run") {
    const orchestrator = new Orchestrator({ paths, config });
    const server = new DaemonServer({
      orchestrator,
      paths,
      authToken,
    });
    await server.start();
    console.log(
      `[cross-acp-daemon v${getPackageVersion()}] listening on ${server.baseUrl} (MCP: ${server.baseUrl}/mcp, home: ${paths.homeDir})`
    );

    const shutdown = async (signal: string) => {
      console.log(`[cross-acp-daemon] received ${signal}, shutting down...`);
      await server.stop();
      await orchestrator.shutdown();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    return;
  }

  if (sub === "start") {
    if (await isDaemonHealthy(baseUrl, authToken)) {
      const info = await apiFetch<{ pid: number; version?: string }>(
        baseUrl,
        authToken,
        "/api/health"
      );
      console.log(
        `cross-acp daemon is already running (v${info.version ?? getPackageVersion()}, PID ${info.pid}) at ${baseUrl}`
      );
      return;
    }

    if (isLaunchAgentInstalled()) {
      startLaunchAgent();
      const ok = await waitUntilHealthy(baseUrl, authToken);
      if (!ok) {
        throw new Error(
          `launchd service started but daemon did not become healthy at ${baseUrl}. Check ${paths.daemonLogFile}`
        );
      }
    } else {
      await ensureDaemonRunning(paths, cliEntryPath);
    }

    const info = await apiFetch<{ pid: number; version?: string }>(
      baseUrl,
      authToken,
      "/api/health"
    );
    console.log(
      `cross-acp daemon started (v${info.version ?? getPackageVersion()}, PID ${info.pid})`
    );
    console.log(`  MCP URL:    ${baseUrl}/mcp`);
    console.log(`  Auth Token: ${paths.tokenFile}`);
    return;
  }

  if (sub === "stop") {
    const launchdManaged = isLaunchAgentInstalled() && isLaunchAgentLoaded();
    const healthy = await isDaemonHealthy(baseUrl, authToken);

    if (!healthy && !launchdManaged) {
      console.log("cross-acp daemon is not running.");
      return;
    }

    if (launchdManaged) {
      stopLaunchAgent();
    }
    if (await isDaemonHealthy(baseUrl, authToken)) {
      await apiFetch(baseUrl, authToken, "/api/shutdown", {
        method: "POST",
      }).catch(() => undefined);
    }

    const stopped = await waitUntilStopped(baseUrl, authToken);
    if (!stopped) {
      throw new Error(`Timed out waiting for daemon at ${baseUrl} to stop.`);
    }
    console.log("cross-acp daemon stopped.");
    return;
  }

  if (sub === "restart") {
    if (isLaunchAgentInstalled()) {
      restartLaunchAgent();
      const ok = await waitUntilHealthy(baseUrl, authToken);
      if (!ok) {
        throw new Error(
          `Failed to restart launchd daemon at ${baseUrl}. Check ${paths.daemonLogFile}`
        );
      }
    } else {
      if (await isDaemonHealthy(baseUrl, authToken)) {
        await apiFetch(baseUrl, authToken, "/api/shutdown", {
          method: "POST",
        }).catch(() => undefined);
        await waitUntilStopped(baseUrl, authToken);
      }
      await ensureDaemonRunning(paths, cliEntryPath);
    }

    const info = await apiFetch<{ pid: number; version?: string }>(
      baseUrl,
      authToken,
      "/api/health"
    );
    console.log(
      `cross-acp daemon restarted (v${info.version ?? getPackageVersion()}, PID ${info.pid}) at ${baseUrl}`
    );
    return;
  }

  if (sub === "status") {
    const launchdInstalled = isLaunchAgentInstalled();
    const healthy = await isDaemonHealthy(baseUrl, authToken);
    if (!healthy) {
      console.log(`cross-acp v${getPackageVersion()}`);
      console.log(`  Status:     STOPPED`);
      console.log(`  Expected:   ${baseUrl}`);
      console.log(`  launchd:    ${launchdInstalled ? "installed (unloaded/stopped)" : "not installed"}`);
      process.exitCode = 1;
      return;
    }
    const info = await apiFetch<{
      status: string;
      version?: string;
      pid: number;
      port: number;
      uptime_sec: number;
    }>(baseUrl, authToken, "/api/health");
    console.log(`cross-acp v${info.version ?? getPackageVersion()}`);
    console.log(`  Status:     RUNNING`);
    console.log(`  PID:        ${info.pid}`);
    console.log(`  Uptime:     ${info.uptime_sec}s`);
    console.log(`  URL:        ${baseUrl}`);
    console.log(`  MCP:        ${baseUrl}/mcp`);
    console.log(`  launchd:    ${launchdInstalled ? "installed" : "not installed"}`);
    console.log(`  Home:       ${paths.homeDir}`);
    console.log(`  Token file: ${paths.tokenFile}`);
    return;
  }

  if (sub === "install") {
    const { plistPath } = installLaunchAgent({
      nodePath: process.execPath,
      cliEntryPath,
      paths,
    });
    const ok = await waitUntilHealthy(baseUrl, authToken);
    console.log(`Installed macOS LaunchAgent: ${plistPath}`);
    console.log(`  Status:     ${ok ? "RUNNING" : "STARTING"}`);
    console.log(`  MCP URL:    ${baseUrl}/mcp`);
    console.log(`  Token file: ${paths.tokenFile}`);
    return;
  }

  if (sub === "uninstall") {
    const { plistPath, removed } = uninstallLaunchAgent();
    console.log(
      removed
        ? `Uninstalled macOS LaunchAgent: ${plistPath}`
        : `LaunchAgent not found at ${plistPath}`
    );
    return;
  }

  if (sub === "logs") {
    await printDaemonLogs(paths.daemonLogFile, 100, false);
    return;
  }

  throw new Error(`Unknown daemon subcommand: ${sub}`);
}

async function printDaemonLogs(
  logFile: string,
  tail: number,
  follow: boolean
): Promise<void> {
  if (!fs.existsSync(logFile)) {
    console.log(`No daemon log yet at ${logFile}`);
    return;
  }
  const content = fs.readFileSync(logFile, "utf8");
  const lines = content.split("\n");
  console.log(lines.slice(-tail).join("\n"));

  if (!follow) return;

  let offset = fs.statSync(logFile).size;
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    if (!fs.existsSync(logFile)) continue;
    const size = fs.statSync(logFile).size;
    if (size > offset) {
      const fd = fs.openSync(logFile, "r");
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      process.stdout.write(buf.toString("utf8"));
      offset = size;
    } else if (size < offset) {
      offset = size;
    }
  }
}

async function handleDoctor(): Promise<void> {
  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;
  const healthy = await isDaemonHealthy(baseUrl, authToken);

  console.log(`cross-acp v${getPackageVersion()} doctor`);
  console.log(`  Home:    ${paths.homeDir}`);
  console.log(`  Daemon:  ${healthy ? `RUNNING (${baseUrl})` : "STOPPED"}`);
  console.log(`  Node.js: ${process.version}`);
  console.log("");
  console.log("ACP Providers (strict ACP mode, no native CLI fallback):");

  const checks = checkAllProviders(config);
  for (const c of checks) {
    const badge = c.available ? "[OK]     " : "[MISSING]";
    console.log(
      `  ${badge} ${c.provider.padEnd(8)} cmd=${c.command}${c.resolvedPath ? ` -> ${c.resolvedPath}` : ""}`
    );
    if (c.note) {
      console.log(`             note: ${c.note}`);
    }
    if (!c.available) {
      console.log(`             install: ${c.installHint}`);
    }
  }
}

async function handleLs(args: string[]): Promise<void> {
  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  const params = new URLSearchParams();
  if (hasFlag(args, "--all", "-a")) params.set("include_all", "true");
  const repo = getFlagValue(args, "--repo");
  if (repo) params.set("repo_path", path.resolve(repo));
  const group = getFlagValue(args, "--group");
  if (group) params.set("group_id", group);

  const data = await apiFetch<{
    workers: Array<{
      agent_id: string;
      provider: string;
      role: string;
      status: string;
      branch?: string;
      elapsed_sec: number;
      pending_requests_count: number;
    }>;
  }>(baseUrl, authToken, `/api/workers?${params.toString()}`);

  if (data.workers.length === 0) {
    console.log("No workers found.");
    return;
  }

  console.log(
    `${"AGENT_ID".padEnd(18)} ${"PROVIDER".padEnd(9)} ${"STATUS".padEnd(14)} ${"PENDING".padEnd(8)} ${"ELAPSED".padEnd(9)} ${"ROLE".padEnd(20)} BRANCH`
  );
  for (const w of data.workers) {
    console.log(
      `${w.agent_id.padEnd(18)} ${w.provider.padEnd(9)} ${w.status.padEnd(14)} ${String(w.pending_requests_count).padEnd(8)} ${(w.elapsed_sec + "s").padEnd(9)} ${w.role.slice(0, 19).padEnd(20)} ${w.branch ?? "-"}`
    );
  }
}

function formatEventLine(ev: NormalizedEvent): string {
  const ts = ev.ts.replace(/^.*T/, "").replace(/\.\d+Z$/, "");
  if (ev.type === "assistant_delta" || ev.type === "thought_delta") {
    return `[${ts}] ${ev.type}: ${String(ev.data.text ?? "")}`;
  }
  return `[${ts}] ${ev.type}: ${JSON.stringify(ev.data)}`;
}

async function handleLogs(args: string[]): Promise<void> {
  const agentId = args.find((a) => !a.startsWith("-"));
  const follow = hasFlag(args, "-f", "--follow");
  const tail = Number(getFlagValue(args, "--tail") ?? "50");

  const paths = getAppPaths();
  if (!agentId) {
    await printDaemonLogs(paths.daemonLogFile, tail, follow);
    return;
  }

  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  let res = await apiFetch<{
    events: NormalizedEvent[];
    next_cursor: number;
    status: string;
  }>(
    baseUrl,
    authToken,
    `/api/workers/${encodeURIComponent(agentId)}/inspect?view=logs&tail_lines=${tail}`
  );
  for (const ev of res.events) {
    console.log(formatEventLine(ev));
  }

  if (!follow) return;

  let cursor = res.next_cursor;
  for (;;) {
    await new Promise((r) => setTimeout(r, 800));
    res = await apiFetch<{
      events: NormalizedEvent[];
      next_cursor: number;
      status: string;
    }>(
      baseUrl,
      authToken,
      `/api/workers/${encodeURIComponent(agentId)}/inspect?view=logs&cursor=${cursor}`
    );
    for (const ev of res.events) {
      console.log(formatEventLine(ev));
    }
    cursor = res.next_cursor;
    if (["completed", "failed", "stopped"].includes(res.status)) {
      break;
    }
  }
}

async function handleDiff(args: string[]): Promise<void> {
  const agentId = args.find((a) => !a.startsWith("-"));
  if (!agentId) {
    throw new Error("Usage: cross-acp diff <agent_id> [--patch]");
  }
  const includePatch = hasFlag(args, "--patch", "-p");
  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  const data = await apiFetch<{
    branch?: string;
    workingDir: string;
    statusShort: string;
    stat: string;
    patch?: string;
  }>(
    baseUrl,
    authToken,
    `/api/workers/${encodeURIComponent(agentId)}/inspect?view=diff&include_patch=${includePatch}`
  );

  console.log(`Branch:  ${data.branch ?? "(inherit)"}`);
  console.log(`Workdir: ${data.workingDir}`);
  if (data.statusShort) {
    console.log("\n--- git status --short ---");
    console.log(data.statusShort);
  }
  if (data.stat) {
    console.log("\n--- git diff --stat ---");
    console.log(data.stat);
  }
  if (data.patch) {
    console.log("\n--- patch ---");
    console.log(data.patch);
  }
}

async function handleReply(args: string[]): Promise<void> {
  const agentId = args.find((a) => !a.startsWith("-"));
  if (!agentId) {
    throw new Error(
      "Usage: cross-acp reply <agent_id> (--allow | --allow-always | --deny [--reason <r>] | --message <msg>)"
    );
  }

  const body: Record<string, unknown> = {};
  if (hasFlag(args, "--allow")) body.decision = "allow_once";
  else if (hasFlag(args, "--allow-always")) body.decision = "allow_always";
  else if (hasFlag(args, "--deny")) body.decision = "deny";

  const reqId = getFlagValue(args, "--request");
  if (reqId) body.request_id = reqId;
  const reason = getFlagValue(args, "--reason");
  if (reason) body.reason = reason;
  const message = getFlagValue(args, "--message") ?? getFlagValue(args, "-m");
  if (message) body.message = message;

  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  const result = await apiFetch(
    baseUrl,
    authToken,
    `/api/workers/${encodeURIComponent(agentId)}/reply`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
  console.log(JSON.stringify(result, null, 2));
}

async function handleKillWorkers(args: string[]): Promise<void> {
  const cleanupWorktree = hasFlag(args, "--cleanup");
  const deleteBranch = hasFlag(args, "--delete-branch");
  const agentIds = args.filter((a) => !a.startsWith("-"));
  if (agentIds.length === 0) {
    throw new Error(
      "Usage: cross-acp kill <agent_id...> [--cleanup] [--delete-branch]"
    );
  }

  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  const result = await apiFetch(baseUrl, authToken, "/api/workers/stop", {
    method: "POST",
    body: JSON.stringify({
      agent_ids: agentIds,
      cleanup_worktree: cleanupWorktree,
      delete_branch: deleteBranch,
    }),
  });
  console.log(JSON.stringify(result, null, 2));
}

export async function runCli(cliEntryPath: string): Promise<void> {
  const [, , cmd, ...rest] = process.argv;

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printUsage();
    return;
  }

  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    console.log(getPackageVersion());
    return;
  }

  try {
    switch (cmd) {
      // Top-level service lifecycle commands (openclaw-style ergonomics)
      case "start":
        await handleDaemonSubcommand("start", cliEntryPath);
        return;
      case "stop":
        // If user passes worker IDs explicitly, stop those workers; otherwise stop the daemon
        if (rest.some((a) => !a.startsWith("-"))) {
          await handleKillWorkers(rest);
        } else {
          await handleDaemonSubcommand("stop", cliEntryPath);
        }
        return;
      case "restart":
        await handleDaemonSubcommand("restart", cliEntryPath);
        return;
      case "status":
        await handleDaemonSubcommand("status", cliEntryPath);
        return;
      case "install":
        await handleDaemonSubcommand("install", cliEntryPath);
        return;
      case "uninstall":
        await handleDaemonSubcommand("uninstall", cliEntryPath);
        return;

      // Full daemon namespace (backward-compatible)
      case "daemon":
        await handleDaemonSubcommand(rest[0] ?? "status", cliEntryPath);
        return;

      case "mcp-stdio":
        await runMcpStdioBridge(cliEntryPath);
        return;
      case "doctor":
        await handleDoctor();
        return;
      case "ls":
        await handleLs(rest);
        return;
      case "logs":
        await handleLogs(rest);
        return;
      case "diff":
        await handleDiff(rest);
        return;
      case "reply":
        await handleReply(rest);
        return;
      case "kill":
        await handleKillWorkers(rest);
        return;
      default:
        console.error(`Unknown command: ${cmd}`);
        printUsage();
        process.exitCode = 1;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
