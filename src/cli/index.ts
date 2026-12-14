import fs from "node:fs";
import path from "node:path";
import { buildForkHandoff } from "../core/context-handoff.js";
import { Orchestrator } from "../core/orchestrator.js";
import { SessionQueryService } from "../core/session-query.js";
import { Store } from "../core/store.js";
import {
  parseHarnessPrefixedId,
  TranscriptReader,
} from "../core/transcript-reader.js";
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
import type { NormalizedEvent, SessionSourceKind } from "../types.js";
import { getPackageVersion } from "../version.js";
import {
  initHarnesses,
  parseInitTargets,
  uninitHarnesses,
  type InitTransportMode,
} from "./init.js";
import { runHookCommand } from "./hook.js";
import {
  ensureDaemonRunning,
  isDaemonHealthy,
  runMcpStdioBridge,
} from "./mcp-stdio.js";

function printUsage(): void {
  const version = getPackageVersion();
  console.log(`cross-acp v${version} — Cross-host multi-CLI ACP swarm daemon & MCP server

Environment Setup & Cross-Harness Sessions:
  cross-acp init [agy|claude|codex|pi|all] [--transport stdio|http] [--no-auto-approve] [--no-hooks]
                                        Install/update MCP + /xfork & swarm skills + Fail-Open hooks + allowlists
  cross-acp uninit [agy|claude|codex|pi|all] [--hooks-only]
                                        Cleanly remove cross-acp hooks (or full MCP/skills/hooks/allowlists)
  cross-acp session list [--harness <src>] [--repo <dir>] [--archived] [--limit <n>] [--cursor <c>] [--json]
                                        List recent local sessions across agy, claude, codex, pi, t3, cross-acp
  cross-acp session search <keyword> [--id <id>] [--harness <src>] [--repo <dir>] [--no-archived] [--limit <n>] [--cursor <c>] [--json]
                                        Search across all local sessions or occurrences within a single session
  cross-acp session inspect <id> [--harness <src>] [--start <n>] [--limit <n>] [--json]
                                        Inspect session metadata and numbered turns (#1..#N / -N..-1)
  cross-acp session read <id> [turn|start..end] [--harness <src>] [--max-bytes <n>] [--no-tools] [--json]
                                        Read full turn content within byte budget (spills to file if larger)
  cross-acp session handoff <id> [query_idx] [--harness <src>] [--max-tokens <n>] [--print]
                                        Build budgeted Context Handoff markdown (e.g. -1, -2, 3)

Service Lifecycle:
  cross-acp start                       Start the background daemon
  cross-acp stop                        Stop the running daemon
  cross-acp restart                     Restart the daemon
  cross-acp status                      Show daemon status, version, PID, and MCP endpoint
  cross-acp install                     Install macOS launchd service (auto-start on login)
  cross-acp uninstall                   Uninstall macOS launchd service
  cross-acp logs [agent_id] [-f]        View daemon logs, or tail a specific worker's event log

Swarm Inspection & Control:
  cross-acp doctor                      Check local ACP providers (agy, devin, codex, claude, pi)
  cross-acp ls [--all] [--repo <dir>] [--group <id>]
  cross-acp wait [agent_id...] [--group <id>] [--repo <dir>] [--mode any|all] [--timeout <sec>]
  cross-acp diff <agent_id> [--patch]
  cross-acp reply <agent_id> (--allow | --allow-always | --deny [--reason <r>] [--request <id>] | --message <msg>)
  cross-acp kill <agent_id...> [--cleanup] [--delete-branch]

MCP & Advanced:
  cross-acp mcp-stdio                   Run stdio-to-HTTP MCP bridge (auto-starts daemon, SSE notifications)
  cross-acp hook <agy|codex|claude> <pre-invocation|post-tool|stop|user-prompt>
                                        Fail-Open lifecycle hook runner (invoked by host harness configs)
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

async function handleInitCommand(
  args: string[],
  cliEntryPath: string
): Promise<void> {
  const transportFlag = getFlagValue(args, "--transport") ?? "stdio";
  if (transportFlag !== "stdio" && transportFlag !== "http") {
    throw new Error(`Invalid --transport "${transportFlag}". Expected "stdio" or "http".`);
  }
  const transport: InitTransportMode = transportFlag;
  const noStart = hasFlag(args, "--no-start");
  const autoApprove = !hasFlag(args, "--no-auto-approve");
  const hooks = !hasFlag(args, "--no-hooks");

  // Strip flag values before parsing positional targets
  const filteredArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === "--transport") {
      i += 1;
      continue;
    }
    filteredArgs.push(cur);
  }

  const targets = parseInitTargets(filteredArgs);
  const paths = getAppPaths();

  const results = initHarnesses({
    targets,
    transport,
    autoApprove,
    hooks,
    appPaths: paths,
    nodePath: process.execPath,
    cliEntryPath,
  });

  console.log(`cross-acp v${getPackageVersion()} — initialized ${results.length} harness(es):`);
  for (const r of results) {
    console.log(`\n  [${r.harness}] (transport: ${r.transport})`);
    for (const f of r.writtenFiles) {
      console.log(`    ✓ ${f}`);
    }
    for (const n of r.notes) {
      console.log(`    • ${n}`);
    }
  }

  if (!noStart) {
    try {
      const { baseUrl } = await ensureDaemonRunning(paths, cliEntryPath);
      console.log(`\nDaemon ready at ${baseUrl} — cross-acp MCP & skills are ready to use!`);
    } catch (err) {
      console.log(
        `\nNote: daemon was not started automatically (${err instanceof Error ? err.message : String(err)}). It will start on demand via mcp-stdio or \`cross-acp start\`.`
      );
    }
  }
}

async function handleUninitCommand(args: string[]): Promise<void> {
  const hooksOnly = hasFlag(args, "--hooks-only");
  const targets = parseInitTargets(args);
  const results = uninitHarnesses({
    targets,
    hooksOnly,
  });

  console.log(
    `cross-acp v${getPackageVersion()} — cleaned ${results.length} harness(es)${hooksOnly ? " (hooks only)" : ""}:`
  );
  for (const r of results) {
    console.log(`\n  [${r.harness}]`);
    for (const f of r.removedPaths) {
      console.log(`    ✕ removed ${f}`);
    }
    for (const f of r.modifiedFiles) {
      console.log(`    ✓ updated ${f}`);
    }
    for (const n of r.notes) {
      console.log(`    • ${n}`);
    }
  }
}

async function handleWaitWorkers(args: string[]): Promise<void> {
  const flagsWithValues = new Set(["--mode", "--timeout", "--group", "--repo"]);
  const agentIds: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (flagsWithValues.has(cur)) {
      i += 1;
      continue;
    }
    if (!cur.startsWith("-")) {
      agentIds.push(cur);
    }
  }

  const modeRaw = getFlagValue(args, "--mode") ?? "any";
  if (modeRaw !== "any" && modeRaw !== "all") {
    throw new Error(`Invalid --mode "${modeRaw}". Expected "any" or "all".`);
  }
  const timeoutRaw = getFlagValue(args, "--timeout");
  const timeoutSec = timeoutRaw !== undefined ? Number(timeoutRaw) : 120;
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0 || timeoutSec > 300) {
    throw new Error(`Invalid --timeout "${timeoutRaw}". Expected 0..300 seconds.`);
  }
  const groupId = getFlagValue(args, "--group");
  const repoRaw = getFlagValue(args, "--repo");
  const repoPath = repoRaw ? path.resolve(repoRaw) : undefined;

  if (agentIds.length === 0 && !groupId && !repoPath) {
    throw new Error(
      "Usage: cross-acp wait [agent_id...] [--group <id>] [--repo <dir>] [--mode any|all] [--timeout <0..300>]"
    );
  }

  const paths = getAppPaths();
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  const result = await apiFetch(baseUrl, authToken, "/api/workers/wait", {
    method: "POST",
    body: JSON.stringify({
      ...(agentIds.length > 0 ? { agent_ids: agentIds } : {}),
      ...(groupId ? { group_id: groupId } : {}),
      ...(repoPath ? { repo_path: repoPath } : {}),
      mode: modeRaw,
      timeout_sec: timeoutSec,
    }),
  });
  console.log(JSON.stringify(result, null, 2));
}

function isSignedNonZeroInt(token: string): boolean {
  return /^[+-]?[1-9]\d*$/.test(token);
}

async function handleSessionCommand(args: string[]): Promise<void> {
  const knownSubs = new Set(["list", "search", "inspect", "read", "handoff"]);
  const first = args[0];
  const sub = first && knownSubs.has(first) ? first : "list";
  const subArgs = first && knownSubs.has(first) ? args.slice(1) : args;

  const flagsWithValues = new Set([
    "--harness",
    "--source",
    "--repo",
    "--id",
    "--limit",
    "--cursor",
    "--start",
    "--end",
    "--max-bytes",
    "--max-tokens",
  ]);
  const positionals: string[] = [];
  for (let i = 0; i < subArgs.length; i++) {
    const token = subArgs[i]!;
    if (flagsWithValues.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-") && !isSignedNonZeroInt(token)) {
      continue;
    }
    positionals.push(token);
  }

  const sourceHarness = (getFlagValue(subArgs, "--harness") ??
    getFlagValue(subArgs, "--source") ??
    "auto") as "auto" | SessionSourceKind;
  const repoRaw = getFlagValue(subArgs, "--repo");
  const repoPath = repoRaw ? path.resolve(repoRaw) : undefined;
  const limitRaw = getFlagValue(subArgs, "--limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const cursor = getFlagValue(subArgs, "--cursor");
  const jsonOutput = hasFlag(subArgs, "--json");

  const paths = getAppPaths();
  const store = new Store(paths);
  try {
    const reader = new TranscriptReader({ store });
    const queryService = new SessionQueryService({ reader });

    if (sub === "list") {
      const includeArchived = hasFlag(subArgs, "--archived", "--include-archived");
      const res = await queryService.listSessions({
        sourceHarness,
        repoPath,
        includeArchived,
        limit: limit ?? 15,
        cursor,
      });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const sessions = res.sessions as Array<{
        source_harness: string;
        turn_count: number;
        updated_at: string;
        conversation_id: string;
        title: string;
        archived?: boolean;
      }>;
      if (sessions.length === 0) {
        console.log(
          repoPath
            ? `No local sessions found for ${repoPath}. Tip: omit --repo to list sessions across all workspaces.`
            : "No local sessions found."
        );
        return;
      }
      console.log(
        `${"SOURCE".padEnd(10)} ${"TURNS".padEnd(7)} ${"UPDATED".padEnd(20)} ${"SESSION_ID".padEnd(38)} TITLE`
      );
      for (const s of sessions) {
        const updatedShort = s.updated_at.slice(0, 19).replace("T", " ");
        const suffix = s.archived ? " [archived]" : "";
        console.log(
          `${s.source_harness.padEnd(10)} ${String(s.turn_count).padEnd(7)} ${updatedShort.padEnd(20)} ${s.conversation_id.padEnd(38)} ${s.title}${suffix}`
        );
      }
      if (typeof res.next_cursor === "string") {
        console.log(`\nNext page: --cursor ${res.next_cursor}`);
      }
      return;
    }

    if (sub === "search") {
      const keyword = positionals.join(" ").trim();
      if (!keyword) {
        throw new Error(
          "Usage: cross-acp session search <keyword> [--id <session_id>] [--harness <src>] [--repo <dir>] [--no-archived] [--limit <n>] [--cursor <c>] [--json]"
        );
      }
      const convId = getFlagValue(subArgs, "--id");
      const includeArchived = !hasFlag(subArgs, "--no-archived");
      const res = await queryService.execute({
        action: "search",
        query: keyword,
        conversationId: convId,
        sourceHarness,
        repoPath,
        includeArchived,
        includeTools: !hasFlag(subArgs, "--no-tools"),
        limit: limit ?? 15,
        cursor,
      });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      if (res.scope === "single_session") {
        const occs = res.occurrences as Array<{
          query_index: number;
          negative_index: number;
          role: string;
          snippet: string;
        }>;
        console.log(
          `[${String(res.source_harness)}] ${String(res.conversation_id)} — "${String(res.title)}" (${String(res.total_matches)} matches)`
        );
        for (const o of occs) {
          console.log(
            `  #${String(o.query_index).padEnd(3)} (${String(o.negative_index).padStart(3)}) [${o.role}] ${o.snippet}`
          );
        }
        if (typeof res.next_cursor === "string") {
          console.log(`\nNext page: --cursor ${res.next_cursor}`);
        }
        return;
      }

      const results = res.results as Array<{
        source_harness: string;
        conversation_id: string;
        updated_at: string;
        title: string;
        matched_turn_index: number | null;
        matched_role: string;
        match_count: number;
        snippet: string;
        archived?: boolean;
      }>;
      if (results.length === 0) {
        console.log(`No sessions matched "${keyword}".`);
        return;
      }
      for (const r of results) {
        const updatedShort = r.updated_at.slice(0, 19).replace("T", " ");
        const turnTag =
          r.matched_turn_index !== null ? `#${r.matched_turn_index}` : "title";
        const archTag = r.archived ? " [archived]" : "";
        console.log(
          `[${r.source_harness}] ${r.conversation_id}  (${updatedShort}, ${r.match_count} hits, ${turnTag}/${r.matched_role})${archTag}`
        );
        console.log(`  Title:   ${r.title}`);
        console.log(`  Snippet: ${r.snippet}`);
      }
      if (typeof res.next_cursor === "string") {
        console.log(`\nNext page: --cursor ${res.next_cursor}`);
      }
      return;
    }

    if (sub === "inspect") {
      const rawId = positionals[0];
      if (!rawId) {
        throw new Error(
          "Usage: cross-acp session inspect <id> [--harness <src>] [--start <n>] [--limit <n>] [--json]"
        );
      }
      const startRaw = getFlagValue(subArgs, "--start");
      const res = await queryService.inspectSession({
        conversationId: rawId,
        sourceHarness,
        startTurn: startRaw ? Number(startRaw) : undefined,
        limit: limit ?? 30,
      });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(
        `Session [${String(res.source_harness)}] ${String(res.conversation_id)} — "${String(res.title)}" (${String(res.total_turns)} turns)`
      );
      if (res.cwd) console.log(`  Workspace: ${String(res.cwd)}`);
      if (res.model) console.log(`  Model:     ${String(res.model)}`);
      const turns = res.turns as Array<{
        query_index: number;
        negative_index: number;
        user_preview: string;
        assistant_preview: string;
        files_modified: string[];
      }>;
      for (const t of turns) {
        console.log(
          `  #${String(t.query_index).padEnd(3)} (${String(t.negative_index).padStart(3)})  User: ${t.user_preview}`
        );
        console.log(
          `               Reply: ${t.assistant_preview}${t.files_modified.length > 0 ? `  [files: ${t.files_modified.length}]` : ""}`
        );
      }
      if (res.has_earlier_turns) {
        console.log(`\nEarlier turns omitted. Pass --start 1 to view from Turn #1.`);
      }
      return;
    }

    if (sub === "read") {
      const rawId = positionals[0];
      if (!rawId) {
        throw new Error(
          "Usage: cross-acp session read <id> [turn|start..end] [--harness <src>] [--max-bytes <n>] [--no-tools] [--json]"
        );
      }
      let queryIndex: number | undefined;
      let startTurn = getFlagValue(subArgs, "--start")
        ? Number(getFlagValue(subArgs, "--start"))
        : undefined;
      let endTurn = getFlagValue(subArgs, "--end")
        ? Number(getFlagValue(subArgs, "--end"))
        : undefined;

      const selector = positionals[1];
      if (selector && startTurn === undefined && endTurn === undefined) {
        const rangeMatch = /^([+-]?[1-9]\d*)(?:\.\.|-)([+-]?[1-9]\d*)$/.exec(selector);
        if (rangeMatch?.[1] && rangeMatch[2]) {
          startTurn = Number(rangeMatch[1]);
          endTurn = Number(rangeMatch[2]);
        } else if (isSignedNonZeroInt(selector)) {
          queryIndex = Number(selector);
        }
      }

      const maxBytesRaw = getFlagValue(subArgs, "--max-bytes");
      const res = await queryService.readTurns({
        conversationId: rawId,
        sourceHarness,
        queryIndex,
        startTurn,
        endTurn,
        includeTools: !hasFlag(subArgs, "--no-tools"),
        maxBytes: maxBytesRaw ? Number(maxBytesRaw) : undefined,
      });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const turns = res.turns as Array<{
        query_index: number;
        created_at?: string;
        user_text: string;
        assistant_text: string;
        files_modified?: string[];
        commands_run?: string[];
      }>;
      console.log(
        `Session [${String(res.source_harness)}] ${String(res.conversation_id)} — "${String(res.title)}"`
      );
      for (const t of turns) {
        console.log(`\n=== Turn #${t.query_index}${t.created_at ? ` (${t.created_at})` : ""} ===`);
        console.log(`[User]\n${t.user_text}`);
        if (t.files_modified && t.files_modified.length > 0) {
          console.log(`[Files] ${t.files_modified.join(", ")}`);
        }
        if (t.commands_run && t.commands_run.length > 0) {
          console.log(`[Commands] ${t.commands_run.join("; ")}`);
        }
        console.log(`[Assistant]\n${t.assistant_text || "(no text reply)"}`);
      }
      if (res.truncated && typeof res.overflow_file === "string") {
        console.log(
          `\nOutput truncated to inline byte budget. Complete excerpt saved to: ${res.overflow_file}`
        );
      }
      return;
    }

    // sub === "handoff"
    const rawId = positionals[0];
    if (!rawId) {
      throw new Error(
        "Usage: cross-acp session handoff <id> [query_idx] [--harness <src>] [--max-tokens <n>] [--print]"
      );
    }
    const parsedRef = parseHarnessPrefixedId(rawId, sourceHarness);
    const secondToken = positionals[1];
    const queryIndex =
      secondToken !== undefined && isSignedNonZeroInt(secondToken)
        ? Number(secondToken)
        : -1;
    const maxTokensRaw = getFlagValue(subArgs, "--max-tokens");
    const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : undefined;

    const session = reader.readSession(parsedRef.id, parsedRef.source);
    const handoff = buildForkHandoff(session, {
      queryIndex,
      maxTokens,
    });
    if (hasFlag(subArgs, "--print")) {
      console.log(handoff.full_handoff_markdown);
      return;
    }

    console.log(`Context handoff prepared:`);
    console.log(`  Source:         [${handoff.source_harness}] ${handoff.conversation_id}`);
    console.log(`  Title:          ${handoff.title}`);
    console.log(
      `  Query boundary: #${handoff.resolved_query_index} of ${handoff.total_queries} (requested: ${handoff.requested_query_index})`
    );
    console.log(
      `  Selected turns: ${handoff.selected_turn_indices.map((n) => `#${n}`).join(", ")}${handoff.omitted_turn_indices.length > 0 ? ` (condensed: ${handoff.omitted_turn_indices.length})` : ""}`
    );
    console.log(`  Handoff file:   ${handoff.handoff_file}`);
    console.log(
      `\nTip: run \`/xfork ${handoff.conversation_id}${queryIndex !== -1 ? ` ${queryIndex}` : ""}\` inside any harness, or add \`--print\` to output markdown.`
    );
  } finally {
    store.close();
  }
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
      case "hook": {
        const res = await runHookCommand(rest);
        if (res.stdout) process.stdout.write(res.stdout);
        process.exitCode = res.exitCode;
        return;
      }
      case "init":
        await handleInitCommand(rest, cliEntryPath);
        return;
      case "uninit":
        await handleUninitCommand(rest);
        return;
      case "session":
        await handleSessionCommand(rest);
        return;
      case "doctor":
        await handleDoctor();
        return;
      case "ls":
        await handleLs(rest);
        return;
      case "wait":
        await handleWaitWorkers(rest);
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
