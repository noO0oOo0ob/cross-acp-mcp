import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { PermissionOption, ProviderName } from "../types.js";
import { getPackageVersion } from "../version.js";
import {
  pickPermissionOptionId,
  type AcpLaunchSpec,
  type AgentDriver,
  type DriverCallbacks,
  type DriverStartOptions,
} from "./types.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export class AcpClientDriver implements AgentDriver {
  readonly provider: ProviderName;
  private readonly buildLaunchSpec: (options: DriverStartOptions) => AcpLaunchSpec;

  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private callbacks: DriverCallbacks | null = null;
  private agentId = "";
  private sessionId = "";
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRpc>();
  private stderrChunks: string[] = [];
  private currentTurnText = "";
  private alive = false;
  private stopping = false;

  constructor(
    provider: ProviderName,
    buildLaunchSpec: (options: DriverStartOptions) => AcpLaunchSpec
  ) {
    this.provider = provider;
    this.buildLaunchSpec = buildLaunchSpec;
  }

  isAlive(): boolean {
    return this.alive && this.child !== null && !this.child.killed;
  }

  async start(
    options: DriverStartOptions,
    callbacks: DriverCallbacks
  ): Promise<{ sessionId: string; forkedNatively?: boolean }> {
    this.agentId = options.agentId;
    this.callbacks = callbacks;
    this.stopping = false;
    this.stderrChunks = [];

    const spec = this.buildLaunchSpec(options);
    const child = spawn(spec.command, spec.args, {
      cwd: options.workingDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(spec.env ?? {}),
      },
    });
    this.child = child;
    this.alive = true;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
      if (this.stderrChunks.length > 50) {
        this.stderrChunks.shift();
      }
    });

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleIncomingLine(trimmed);
    });

    child.on("error", (err) => {
      this.alive = false;
      this.rejectAllPending(err);
      this.emitEvent("error", { message: err.message });
    });

    child.on("exit", (code, signal) => {
      this.alive = false;
      const tail = this.stderrChunks.join("").slice(-2000).trim();
      this.rejectAllPending(
        new Error(
          `ACP process exited (code=${String(code)}, signal=${String(signal)})${tail ? `: ${tail}` : ""}`
        )
      );
      this.emitEvent("exited", { code, signal, stderrTail: tail });
      this.callbacks?.onExit(code, signal, tail);
    });

    // 1. ACP initialize handshake
    const initResult = (await this.sendRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "cross-acp",
          version: getPackageVersion(),
        },
      },
      30_000
    )) as Record<string, unknown> | undefined;

    const agentCaps = (initResult?.agentCapabilities ?? {}) as Record<
      string,
      unknown
    >;
    const sessionCaps = (agentCaps.sessionCapabilities ??
      agentCaps.session_capabilities ??
      {}) as Record<string, unknown>;
    const supportsNativeFork = Boolean(
      sessionCaps.fork !== undefined && sessionCaps.fork !== false
    );

    // 2. Native fork, resume existing session, or create new session
    let sessionId = "";
    let forkedNatively = false;

    if (options.forkSessionId && supportsNativeFork) {
      try {
        const forkRes = (await this.sendRequest(
          "session/fork",
          {
            sessionId: options.forkSessionId,
            cwd: options.workingDir,
            mcpServers: [],
          },
          30_000
        )) as Record<string, unknown> | undefined;
        if (typeof forkRes?.sessionId === "string" && forkRes.sessionId.trim()) {
          sessionId = forkRes.sessionId.trim();
          forkedNatively = true;
        }
      } catch {
        // Fallback to new session + portable context handoff if native session/fork fails
      }
    }

    if (!sessionId && options.resumeSessionId && agentCaps.loadSession) {
      try {
        const loadRes = (await this.sendRequest(
          "session/load",
          {
            sessionId: options.resumeSessionId,
            cwd: options.workingDir,
            mcpServers: [],
          },
          30_000
        )) as Record<string, unknown> | undefined;
        sessionId =
          typeof loadRes?.sessionId === "string"
            ? loadRes.sessionId
            : options.resumeSessionId;
      } catch {
        // Fallback to new session if loadSession fails
      }
    }

    if (!sessionId) {
      const newRes = (await this.sendRequest(
        "session/new",
        {
          cwd: options.workingDir,
          mcpServers: [],
        },
        30_000
      )) as Record<string, unknown> | undefined;

      sessionId =
        typeof newRes?.sessionId === "string"
          ? newRes.sessionId
          : `acp_${Date.now()}`;
    }

    // Best-effort ACP model selection for providers (such as `agy acp` / `pi-acp`) that select models over RPC
    if (options.model && (this.provider === "agy" || this.provider === "pi")) {
      await this.sendRequest(
        "session/set_model",
        {
          sessionId,
          modelId: options.model,
        },
        10_000
      ).catch(() => undefined);
    }

    this.sessionId = sessionId;
    this.emitEvent("session_started", {
      provider: this.provider,
      providerSessionId: sessionId,
      forkedNatively,
      command: spec.command,
      args: spec.args,
    });

    return { sessionId, forkedNatively };
  }

  async prompt(
    text: string
  ): Promise<{ stopReason: string; assistantText: string }> {
    if (!this.isAlive()) {
      throw new Error("ACP worker process is not running");
    }
    this.currentTurnText = "";
    const result = (await this.sendRequest(
      "session/prompt",
      {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      },
      // Prompts can legitimately run for a long time; no short timeout here.
      0
    )) as Record<string, unknown> | undefined;

    const stopReason =
      typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
    const assistantText = this.currentTurnText.trim();

    if (assistantText) {
      this.emitEvent("assistant_message", { text: assistantText });
    }
    this.emitEvent("turn_completed", { stopReason });

    return { stopReason, assistantText };
  }

  async cancel(): Promise<void> {
    if (!this.isAlive() || !this.sessionId) return;
    this.sendNotification("session/cancel", { sessionId: this.sessionId });
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    await this.cancel().catch(() => undefined);

    const child = this.child;
    if (!child) return;

    this.rl?.close();
    this.rl = null;

    if (!child.killed && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.child = null;
    this.alive = false;
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new Error(`Cannot send ${method}: stdin closed`));
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const entry: PendingRpc = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.writeMessage(payload);
    });
  }

  private sendNotification(
    method: string,
    params: Record<string, unknown>
  ): void {
    if (!this.child || !this.child.stdin.writable) return;
    const payload: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params,
    };
    this.writeMessage(payload);
  }

  private sendResponse(
    id: number | string,
    result?: unknown,
    error?: { code: number; message: string }
  ): void {
    if (!this.child || !this.child.stdin.writable) return;
    const payload: JsonRpcResponse = error
      ? { jsonrpc: "2.0", id, error }
      : { jsonrpc: "2.0", id, result };
    this.writeMessage(payload);
  }

  private writeMessage(msg: object): void {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private handleIncomingLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Some CLIs print non-JSON banner lines to stdout; ignore safely
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Response to our outgoing request
    if (hasId && !hasMethod) {
      const id = msg.id as number | string;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(
          new Error(
            `ACP error (${errObj.code ?? -32000}): ${errObj.message ?? "Unknown error"}`
          )
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from ACP agent
    if (!hasId && hasMethod) {
      this.handleNotification(
        msg.method as string,
        (msg.params as Record<string, unknown> | undefined) ?? {}
      );
      return;
    }

    // Incoming server-to-client RPC request
    if (hasId && hasMethod) {
      void this.handleServerRequest(
        msg.id as number | string,
        msg.method as string,
        (msg.params as Record<string, unknown> | undefined) ?? {}
      );
    }
  }

  private handleNotification(
    method: string,
    params: Record<string, unknown>
  ): void {
    if (method !== "session/update") {
      return;
    }
    const update = (params.update as Record<string, unknown> | undefined) ?? params;
    const kind =
      typeof update.sessionUpdate === "string"
        ? update.sessionUpdate
        : typeof update.type === "string"
          ? update.type
          : "";

    if (kind === "agent_message_chunk") {
      const text = extractContentText(update.content);
      if (text) {
        this.currentTurnText += text;
        this.emitEvent("assistant_delta", { text });
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractContentText(update.content);
      if (text) {
        this.emitEvent("thought_delta", { text });
      }
      return;
    }

    if (kind === "tool_call") {
      this.emitEvent("tool_call_started", {
        toolCallId: update.toolCallId,
        title: update.title,
        kind: update.kind,
        status: update.status,
      });
      return;
    }

    if (kind === "tool_call_update") {
      const status = typeof update.status === "string" ? update.status : "";
      if (status === "completed" || status === "failed" || status === "cancelled") {
        this.emitEvent("tool_call_finished", {
          toolCallId: update.toolCallId,
          title: update.title,
          status,
        });
      }
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    if (method === "session/request_permission") {
      if (!this.callbacks) {
        this.sendResponse(id, { outcome: { outcome: "cancelled" } });
        return;
      }
      try {
        const res = await this.callbacks.onPermissionRequest({
          rawParams: params,
        });
        const rawOptions = Array.isArray(params.options) ? params.options : [];
        const options: PermissionOption[] = rawOptions
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o) => ({
            optionId: String(o.optionId ?? o.id ?? ""),
            name: String(o.name ?? o.optionId ?? ""),
            kind: typeof o.kind === "string" ? o.kind : undefined,
          }))
          .filter((o) => o.optionId.length > 0);

        const chosenOptionId =
          res.optionId ?? pickPermissionOptionId(options, res.decision);

        if (res.decision === "deny" && !chosenOptionId) {
          this.sendResponse(id, { outcome: { outcome: "cancelled" } });
          return;
        }
        if (chosenOptionId) {
          this.sendResponse(id, {
            outcome: {
              outcome: "selected",
              optionId: chosenOptionId,
            },
          });
        } else {
          this.sendResponse(id, { outcome: { outcome: "cancelled" } });
        }
      } catch (err) {
        this.sendResponse(id, { outcome: { outcome: "cancelled" } });
        this.emitEvent("error", {
          message: `Permission handler failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }

    // Unsupported client method
    this.sendResponse(id, undefined, {
      code: -32601,
      message: `Client method "${method}" is not supported by cross-acp`,
    });
  }

  private emitEvent(
    type:
      | "session_started"
      | "assistant_delta"
      | "assistant_message"
      | "thought_delta"
      | "tool_call_started"
      | "tool_call_finished"
      | "turn_completed"
      | "error"
      | "exited",
    data: Record<string, unknown>
  ): void {
    this.callbacks?.onEvent({
      ts: new Date().toISOString(),
      agentId: this.agentId,
      type,
      data,
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}

function extractContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => extractContentText(item)).join("");
  }
  if (typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return extractContentText(obj.content);
  }
  return "";
}
