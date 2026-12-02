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
 */
export async function runMcpStdioBridge(cliEntryPath: string): Promise<void> {
  const paths = getAppPaths();
  const { baseUrl, authToken } = await ensureDaemonRunning(paths, cliEntryPath);
  const mcpUrl = `${baseUrl}/mcp`;

  let sessionId: string | undefined;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Serialize inbound JSON-RPC messages in order
  let queue = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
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
        }

        if (res.status === 202 || res.status === 204) {
          return;
        }

        const contentType = res.headers.get("content-type") ?? "";
        const text = await res.text();

        if (!res.ok) {
          // Emit JSON-RPC error if request had an id
          try {
            const parsed = JSON.parse(trimmed) as { id?: unknown };
            if (parsed.id !== undefined) {
              process.stdout.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: parsed.id,
                  error: { code: -32000, message: `Daemon HTTP ${res.status}: ${text}` },
                })}\n`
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
              if (data) {
                process.stdout.write(`${data}\n`);
              }
            }
          }
        } else if (text.trim()) {
          process.stdout.write(`${text.trim()}\n`);
        }
      } catch (err) {
        process.stderr.write(
          `[cross-acp mcp-stdio] bridge error: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => {
      void queue.finally(async () => {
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
