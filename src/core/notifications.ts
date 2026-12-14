import type { WorkerNotificationRecord } from "../types.js";

/**
 * Format one or more worker state-transition notifications into a compact,
 * structured XML-delimited block suitable for host Hook / Channel context injection.
 */
export function formatWorkerNotifications(
  notifications: WorkerNotificationRecord[]
): string {
  if (notifications.length === 0) return "";

  const lines: string[] = ["<cross_acp_notification>"];
  for (const n of notifications) {
    const header = [
      `agent_id=${n.agentId}`,
      `provider=${n.provider}`,
      `role=${n.role}`,
      `status=${n.status}`,
      ...(n.groupId ? [`group_id=${n.groupId}`] : []),
      ...(n.branch ? [`branch=${n.branch}`] : []),
    ].join(" ");
    lines.push(`- ${header}`);

    if (n.pendingRequests.length > 0) {
      for (const req of n.pendingRequests) {
        const detail = req.command
          ? `${req.title} (cmd: ${req.command})`
          : req.reason
            ? `${req.title}: ${truncateText(req.reason, 400)}`
            : req.title;
        lines.push(
          `  pending_request[${req.requestId}] (${req.kind}): ${detail}`
        );
      }
      lines.push(
        `  action: review and call swarm_reply(agent_id="${n.agentId}", ...)`
      );
    } else if (n.error) {
      lines.push(`  error: ${truncateText(n.error, 500)}`);
      lines.push(
        `  action: inspect with swarm_inspect(agent_id="${n.agentId}", view="logs")`
      );
    } else if (n.summary) {
      lines.push(`  summary: ${truncateText(n.summary, 600)}`);
      lines.push(
        `  action: inspect full output/diff via swarm_inspect(agent_id="${n.agentId}", view="summary"|"diff")`
      );
    } else {
      lines.push(
        `  action: inspect via swarm_inspect(agent_id="${n.agentId}", view="summary")`
      );
    }
  }
  lines.push("</cross_acp_notification>");
  return lines.join("\n");
}

function truncateText(text: string, maxLen: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}
