import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import {
  getAppPaths,
  loadDaemonConfig,
  loadOrCreateAuthToken,
  type AppPaths,
} from "../daemon/config.js";

export async function isDaemonHealthy(
  baseUrl: string,
  authToken: string
): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureDaemonRunning(
  paths: AppPaths,
  cliEntryPath: string
): Promise<{ baseUrl: string; authToken: string }> {
  const config = loadDaemonConfig(paths);
  const authToken = loadOrCreateAuthToken(paths);
  const baseUrl = `http://${config.host}:${config.port}`;

  if (await isDaemonHealthy(baseUrl, authToken)) {
    return { baseUrl, authToken };
  }

  // Auto-start detached daemon in background
  const outFd = fs.openSync(paths.daemonLogFile, "a");
  const child = spawn(
    process.execPath,
    ["--no-warnings", cliEntryPath, "daemon", "run"],
    {
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: {
        ...process.env,
        CROSS_ACP_HOME: paths.homeDir,
      },
    }
  );
  child.unref();
  fs.closeSync(outFd);

  // Wait up to 6s for daemon health check
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await isDaemonHealthy(baseUrl, authToken)) {
      return { baseUrl, authToken };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  throw new Error(
    `Failed to reach cross-acp daemon at ${baseUrl} after auto-start. Check ${paths.daemonLogFile}`
  );
}

/**
 * Thin Stdio-to-Streamable-HTTP bridge so stdio-only MCP hosts can connect
 * transparently to the persistent cross-acp daemon.
 *
 * - Serializes initial handshake (`initialize`) until `mcp-session-id` is assigned,
 *   then dispatches subsequent JSON-RPC requests concurrently (so long `swarm_wait`
 *   calls never head-of-line block `swarm_list` or `tasks/get`).
 * - Opens a background `GET /mcp` SSE stream once the session is active so
 *   server-initiated notifications (e.g., MCP Tasks status or Claude Code Channels)
 *   stream straight back to `stdout`.
 */
export async function runMcpStdioBridge(cliEntryPath: string): Promise<void> {
  const paths = getAppPaths();
  const { baseUrl, authToken } = await ensureDaemonRunning(paths, cliEntryPath);
  const mcpUrl = `${baseUrl}/mcp`;

  let sessionId: string | undefined;
  let sseStarted = false;
  const sseAbort = new AbortController();

  const writeStdoutLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    process.stdout.write(`${trimmed}\n`);
  };

  const startStandaloneSse = (sid: string): void => {
    if (sseStarted) return;
    sseStarted = true;

    void (async () => {
      try {
        const res = await fetch(mcpUrl, {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            authorization: `Bearer ${authToken}`,
            "mcp-session-id": sid,
          },
          signal: sseAbort.signal,
        });
        if (!res.ok || !res.body) return;
        const contentType = res.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream")) return;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const rawLine of lines) {
            const cleanLine = rawLine.replace(/\r$/, "");
            if (cleanLine.startsWith("data:")) {
              const data = cleanLine.slice(5).trim();
              if (data) writeStdoutLine(data);
            }
          }
        }
      } catch {
        // Ignore abort / disconnect errors on shutdown
      }
    })();
  };

  const forwardLine = async (trimmed: string): Promise<void> => {
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${authToken}`,
      };
      if (sessionId) {
        headers["mcp-session-id"] = sessionId;
      }

      const res = await fetch(mcpUrl, {
        method: "POST",
        headers,
        body: trimmed,
      });

      const returnedSession = res.headers.get("mcp-session-id");
      if (returnedSession) {
        sessionId = returnedSession;
        startStandaloneSse(returnedSession);
      }

      if (res.status === 202 || res.status === 204) {
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";
      const text = await res.text();

      if (!res.ok) {
        try {
          const parsed = JSON.parse(trimmed) as { id?: unknown };
          if (parsed.id !== undefined) {
            writeStdoutLine(
              JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                error: {
                  code: -32000,
                  message: `Daemon HTTP ${res.status}: ${text}`,
                },
              })
            );
          }
        } catch {
          // ignore
        }
        return;
      }

      if (contentType.includes("text/event-stream")) {
        for (const sseLine of text.split("\n")) {
          if (sseLine.startsWith("data:")) {
            const data = sseLine.slice(5).trim();
            if (data) writeStdoutLine(data);
          }
        }
      } else if (text.trim()) {
        writeStdoutLine(text);
      }
    } catch (err) {
      process.stderr.write(
        `[cross-acp mcp-stdio] bridge error: ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Serialize until sessionId is initialized; afterwards dispatch concurrently
  let initChain: Promise<void> = Promise.resolve();
  const inFlight = new Set<Promise<void>>();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (!sessionId) {
      initChain = initChain.then(() => forwardLine(trimmed));
      inFlight.add(initChain);
      void initChain.finally(() => inFlight.delete(initChain));
    } else {
      const task = initChain.then(() => forwardLine(trimmed));
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    }
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => {
      sseAbort.abort();
      void Promise.allSettled(Array.from(inFlight)).finally(async () => {
        if (sessionId) {
          await fetch(mcpUrl, {
            method: "DELETE",
            headers: {
              authorization: `Bearer ${authToken}`,
              "mcp-session-id": sessionId,
            },
          }).catch(() => undefined);
        }
        resolve();
      });
    });
  });
}
