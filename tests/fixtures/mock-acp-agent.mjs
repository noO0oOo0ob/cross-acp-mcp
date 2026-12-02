#!/usr/bin/env node
/**
 * Minimal spec-compliant mock ACP stdio server for end-to-end integration tests.
 * Supports: initialize, session/new, session/prompt, session/cancel,
 * emits session/update notifications, and sends session/request_permission RPCs.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

let sessionCounter = 0;
let rpcId = 100;
let sessionCwd = process.cwd();
const pendingClientRequests = new Map();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendClientRequest(method, params) {
  const id = rpcId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function emitUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to our server->client request (e.g. session/request_permission)
  if (msg.id !== undefined && !msg.method) {
    const entry = pendingClientRequests.get(msg.id);
    if (entry) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    const supportFork = process.env.MOCK_SUPPORT_FORK === "1";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          ...(supportFork ? { sessionCapabilities: { fork: {} } } : {}),
        },
        agentInfo: { name: "mock-acp-agent", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/fork") {
    sessionCwd = msg.params?.cwd || process.cwd();
    const sid = `mock_forked_sess_${++sessionCounter}_from_${msg.params?.sessionId || "unknown"}`;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/new") {
    sessionCwd = msg.params?.cwd || process.cwd();
    const sid = `mock_sess_${++sessionCounter}`;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId || "mock_sess_1";
    const promptItems = msg.params?.prompt || [];
    const text = promptItems.map((p) => p.text || "").join("\n");

    if (text.includes("WRITE_AND_PUSH")) {
      // 1. Request permission to edit a file inside the worktree (should be auto-allowed by PolicyGate)
      const editFile = path.join(sessionCwd, "feature.txt");
      const editResp = await sendClientRequest("session/request_permission", {
        sessionId: sid,
        toolCall: {
          title: "Write feature.txt",
          kind: "edit",
          locations: [{ path: editFile }],
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });

      if (editResp?.outcome?.optionId === "allow_once") {
        fs.writeFileSync(editFile, "hello from isolated worktree\n", "utf8");
      }

      // 2. Request permission to run git push (should escalate to Master Agent -> waiting_input!)
      const pushResp = await sendClientRequest("session/request_permission", {
        sessionId: sid,
        toolCall: {
          title: "Push branch to origin",
          kind: "execute",
          rawInput: { command: "git push origin feature/test" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });

      const decision = pushResp?.outcome?.optionId || "cancelled";
      emitUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Done! edit=ok push_decision=${decision}` },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("TRIGGER_BLOCKED")) {
      emitUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "[BLOCKED] Missing staging API key." },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    // Standard / follow-up reply
    emitUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Ack follow-up: ${text.trim()}` },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }
});
