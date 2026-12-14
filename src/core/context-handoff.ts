import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionSourceKind } from "../types.js";
import {
  truncateOneLine,
  type ParsedSession,
  type ParsedTurn,
} from "./transcript-reader.js";

/**
 * Default full handoff cap: 11,000 tokens (~44 KB UTF-8), intentionally sized under
 * Antigravity's 46,080-byte per-call `read_file` limit while matching t3code's handoff budget philosophy.
 */
export const DEFAULT_HANDOFF_MAX_TOKENS = 11_000;
export const MAX_HANDOFF_TOKENS = 16_000;

/**
 * Antigravity caps inline MCP tool results around 10 KB (see t3code McpToolExposure.ts).
 * Staying under 7.5 KB guarantees zero inline MCP truncation across all harnesses.
 */
export const INLINE_MCP_BYTE_BUDGET = 7_500;

export interface QueryListItem {
  query_index: number;
  negative_index: number;
  created_at?: string;
  user_preview: string;
  assistant_preview: string;
  files_modified: string[];
  commands_count: number;
}

export interface ForkHandoffResult {
  conversation_id: string;
  source_harness: SessionSourceKind;
  title: string;
  cwd?: string;
  model?: string;
  total_queries: number;
  resolved_query_index: number;
  requested_query_index: number;
  selected_turn_indices: number[];
  omitted_turn_indices: number[];
  files_modified: string[];
  inline_complete: boolean;
  has_more_in_file: boolean;
  handoff_file: string;
  handoff_markdown: string;
  full_handoff_markdown: string;
}

export interface BuildForkHandoffOptions {
  queryIndex?: number;
  maxTokens?: number;
  handoffDir?: string;
}

/**
 * Resolve 1-based positive or negative query index:
 *  - undefined or -1 => totalTurns (after last query)
 *  - -2 => totalTurns - 1 (after second-to-last query)
 *  - +3 => 3 (after 3rd query; turns 4..totalTurns are excluded)
 */
export function resolveQueryIndex(
  totalTurns: number,
  queryIndex?: number
): number {
  if (totalTurns <= 0) {
    throw new Error("Source conversation contains no user queries to fork from.");
  }
  if (queryIndex === undefined) {
    return totalTurns;
  }
  if (!Number.isInteger(queryIndex) || queryIndex === 0) {
    throw new Error(
      `Invalid query_index "${String(queryIndex)}": must be a non-zero integer in 1..${totalTurns} or -${totalTurns}..-1.`
    );
  }
  const resolved = queryIndex > 0 ? queryIndex : totalTurns + queryIndex + 1;
  if (resolved < 1 || resolved > totalTurns) {
    throw new Error(
      `query_index ${queryIndex} is out of range for conversation with ${totalTurns} ${totalTurns === 1 ? "query" : "queries"} ` +
        `(valid positive: 1..${totalTurns}, valid negative: -${totalTurns}..-1).`
    );
  }
  return resolved;
}

export function listSessionQueries(session: ParsedSession): {
  conversation_id: string;
  source_harness: SessionSourceKind;
  title: string;
  cwd?: string;
  total_queries: number;
  queries: QueryListItem[];
} {
  const total = session.turns.length;
  return {
    conversation_id: session.conversationId,
    source_harness: session.source,
    title: session.title,
    cwd: session.cwd,
    total_queries: total,
    queries: session.turns.map((t) => ({
      query_index: t.index,
      negative_index: t.index - total - 1,
      created_at: t.createdAt,
      user_preview: truncateOneLine(t.userText, 140),
      assistant_preview: truncateOneLine(t.assistantText || "(no text reply)", 160),
      files_modified: t.filesModified,
      commands_count: t.commandsRun.length,
    })),
  };
}

export function readSessionTurn(
  session: ParsedSession,
  queryIndex: number
): {
  conversation_id: string;
  source_harness: SessionSourceKind;
  total_queries: number;
  resolved_query_index: number;
  turn: ParsedTurn;
} {
  const resolved = resolveQueryIndex(session.turns.length, queryIndex);
  const turn = session.turns[resolved - 1]!;
  return {
    conversation_id: session.conversationId,
    source_harness: session.source,
    total_queries: session.turns.length,
    resolved_query_index: resolved,
    turn,
  };
}

/**
 * Build a t3code-inspired budgeted Context Handoff from `session` through `queryIndex`.
 * Prioritizes:
 *   1) Fork-point turn (#resolved)
 *   2) Initial goal turn (#1)
 *   3) Recent turns backwards (#resolved-1 .. #2) within budget
 *   4) One-line index + lazy recovery instructions for any omitted middle turns
 */
export function buildForkHandoff(
  session: ParsedSession,
  options: BuildForkHandoffOptions = {}
): ForkHandoffResult {
  const requestedIndex = options.queryIndex ?? -1;
  const resolvedIndex = resolveQueryIndex(session.turns.length, requestedIndex);
  const keptTurns = session.turns.slice(0, resolvedIndex);

  const clampedTokens = Math.min(
    Math.max(options.maxTokens ?? DEFAULT_HANDOFF_MAX_TOKENS, 1_500),
    MAX_HANDOFF_TOKENS
  );
  const fullByteBudget = clampedTokens * 4;

  const allModifiedFiles = Array.from(
    new Set(keptTurns.flatMap((t) => t.filesModified))
  );

  const fullSelection = renderBudgetedHandoff({
    session,
    keptTurns,
    resolvedIndex,
    allModifiedFiles,
    byteBudget: fullByteBudget,
  });

  const handoffDir =
    options.handoffDir ?? path.join(os.tmpdir(), "cross-acp", "handoffs");
  fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const safeId = session.conversationId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const handoffFile = path.join(
    handoffDir,
    `fork-${session.source}-${safeId}-q${resolvedIndex}.md`
  );
  fs.writeFileSync(handoffFile, fullSelection.markdown, {
    encoding: "utf8",
    mode: 0o600,
  });

  const fullBytes = Buffer.byteLength(fullSelection.markdown, "utf8");
  if (fullBytes <= INLINE_MCP_BYTE_BUDGET) {
    return {
      conversation_id: session.conversationId,
      source_harness: session.source,
      title: session.title,
      cwd: session.cwd,
      model: session.model,
      total_queries: session.turns.length,
      resolved_query_index: resolvedIndex,
      requested_query_index: requestedIndex,
      selected_turn_indices: fullSelection.selectedIndices,
      omitted_turn_indices: fullSelection.omittedIndices,
      files_modified: allModifiedFiles,
      inline_complete: true,
      has_more_in_file: false,
      handoff_file: handoffFile,
      handoff_markdown: fullSelection.markdown,
      full_handoff_markdown: fullSelection.markdown,
    };
  }

  // Build compact inline preview <= INLINE_MCP_BYTE_BUDGET and point to handoff_file for lossless read
  const inlineSelection = renderBudgetedHandoff({
    session,
    keptTurns,
    resolvedIndex,
    allModifiedFiles,
    byteBudget: INLINE_MCP_BYTE_BUDGET - 450,
    fullHandoffFileNotice: handoffFile,
  });

  return {
    conversation_id: session.conversationId,
    source_harness: session.source,
    title: session.title,
    cwd: session.cwd,
    model: session.model,
    total_queries: session.turns.length,
    resolved_query_index: resolvedIndex,
    requested_query_index: requestedIndex,
    selected_turn_indices: fullSelection.selectedIndices,
    omitted_turn_indices: fullSelection.omittedIndices,
    files_modified: allModifiedFiles,
    inline_complete: false,
    has_more_in_file: true,
    handoff_file: handoffFile,
    handoff_markdown: inlineSelection.markdown,
    full_handoff_markdown: fullSelection.markdown,
  };
}

function renderTurnBlock(turn: ParsedTurn, maxTurnChars: number): string {
  const header = `### Turn #${turn.index}${turn.createdAt ? ` (${turn.createdAt})` : ""}`;
  const activityLines: string[] = [];
  if (turn.filesModified.length > 0) {
    activityLines.push(`- Files touched: ${turn.filesModified.slice(0, 12).join(", ")}`);
  }
  if (turn.commandsRun.length > 0) {
    activityLines.push(
      `- Commands run: ${turn.commandsRun
        .slice(0, 5)
        .map((c) => `\`${c.replace(/`/g, "'")}\``)
        .join("; ")}`
    );
  }

  const userBudget = Math.max(400, Math.floor(maxTurnChars * 0.35));
  const assistantBudget = Math.max(600, maxTurnChars - userBudget - 250);

  const userBody = clampTextMiddle(turn.userText, userBudget);
  const assistantBody = turn.assistantText
    ? clampTextMiddle(turn.assistantText, assistantBudget)
    : "(No text response recorded in this turn)";

  return [
    header,
    "**User:**",
    userBody,
    ...(activityLines.length > 0 ? ["", "**Activity:**", ...activityLines] : []),
    "",
    "**Assistant:**",
    assistantBody,
  ].join("\n");
}

function renderOmittedTurnDigest(turn: ParsedTurn): string {
  const filesNote =
    turn.filesModified.length > 0
      ? ` [files: ${turn.filesModified.slice(0, 3).map((p) => path.basename(p)).join(", ")}]`
      : "";
  return `- **Turn #${turn.index}**: User: "${truncateOneLine(turn.userText, 90)}" → Assistant: "${truncateOneLine(turn.assistantText || "(tool work only)", 110)}"${filesNote}`;
}

function renderBudgetedHandoff(input: {
  session: ParsedSession;
  keptTurns: ParsedTurn[];
  resolvedIndex: number;
  allModifiedFiles: string[];
  byteBudget: number;
  fullHandoffFileNotice?: string;
}): {
  markdown: string;
  selectedIndices: number[];
  omittedIndices: number[];
} {
  const { session, keptTurns, resolvedIndex, allModifiedFiles, byteBudget } = input;
  const totalInSource = session.turns.length;
  const discardedAfter = totalInSource - resolvedIndex;

  const preambleLines = [
    `# Context Handoff (Forked Conversation)`,
    `- **Source**: \`${session.source}\` session \`${session.conversationId}\``,
    `- **Title**: ${session.title}`,
    ...(session.cwd ? [`- **Workspace**: \`${session.cwd}\``] : []),
    `- **Fork Boundary**: After Query **#${resolvedIndex}** of ${totalInSource}${
      discardedAfter > 0
        ? ` *(later queries #${resolvedIndex + 1}..#${totalInSource} were intentionally excluded — ignore them)*`
        : ""
    }`,
    ...(allModifiedFiles.length > 0
      ? [`- **Files Modified Across Retained Turns**: ${allModifiedFiles.slice(0, 20).join(", ")}`]
      : []),
    ...(input.fullHandoffFileNotice
      ? [
          `- **Full Lossless Handoff File**: \`${input.fullHandoffFileNotice}\` *(inline preview trimmed to fit MCP limit; read this file now for the complete context)*`,
        ]
      : []),
    `> Historical material below is inherited context from the parent session, NOT a new instruction to re-execute already completed steps.`,
  ];
  const preamble = preambleLines.join("\n");
  const preambleBytes = Buffer.byteLength(preamble, "utf8");

  // Reserve room for Omitted Middle Turns Summary upfront (matching t3code's selectHistory budget reservation)
  const maxDigestItems = byteBudget <= INLINE_MCP_BYTE_BUDGET ? 6 : 15;
  const maxOmittedSectionBytes =
    keptTurns.length > 2
      ? Math.min(Math.floor(byteBudget * 0.25), maxDigestItems * 250 + 260)
      : 0;

  const fixedFramingBytes = 160; // "## Retained Conversation History\n\n" + gap markers
  const availableForTurns = Math.max(
    900,
    byteBudget - preambleBytes - maxOmittedSectionBytes - fixedFramingBytes
  );

  // Per-turn cap ensures both #1 (goal anchor) and #resolved (fork boundary) fit comfortably
  const maxSingleTurnChars =
    keptTurns.length === 1
      ? Math.max(600, availableForTurns - 140)
      : Math.max(500, Math.floor(availableForTurns * 0.44));

  const renderedBlocks = keptTurns.map((t) => renderTurnBlock(t, maxSingleTurnChars));
  const blockBytes = renderedBlocks.map((b) => Buffer.byteLength(b, "utf8") + 4);

  const selectedSet = new Set<number>(); // 0-based index into keptTurns
  let remaining = availableForTurns;

  const trySelect = (idx: number) => {
    if (idx < 0 || idx >= keptTurns.length || selectedSet.has(idx)) return;
    const cost = blockBytes[idx]!;
    if (cost <= remaining || selectedSet.size === 0) {
      selectedSet.add(idx);
      remaining -= cost;
    }
  };

  // t3code selectHistory priority:
  // 1) Fork boundary turn (last kept turn)
  // 2) Initial user goal turn (#1)
  // 3) Backwards from (#resolved - 1) down to #2
  trySelect(keptTurns.length - 1);
  trySelect(0);
  for (let i = keptTurns.length - 2; i >= 1; i--) {
    trySelect(i);
  }

  const selectedIndices: number[] = [];
  const omittedTurns: ParsedTurn[] = [];
  for (let i = 0; i < keptTurns.length; i++) {
    if (selectedSet.has(i)) {
      selectedIndices.push(keptTurns[i]!.index);
    } else {
      omittedTurns.push(keptTurns[i]!);
    }
  }

  // Render retained turns body first so we know exact remaining byte budget for omitted digests
  const bodyBlocks: string[] = ["## Retained Conversation History"];
  let emittedOmittedGap = false;
  for (let i = 0; i < keptTurns.length; i++) {
    if (selectedSet.has(i)) {
      emittedOmittedGap = false;
      bodyBlocks.push(renderedBlocks[i]!);
    } else if (!emittedOmittedGap) {
      emittedOmittedGap = true;
      bodyBlocks.push(
        `*(… middle turns condensed above; see Omitted Middle Turns Summary …)*`
      );
    }
  }
  const retainedSection = bodyBlocks.join("\n\n");

  const sections: string[] = [preamble];

  if (omittedTurns.length > 0) {
    const digestHeader = `## Omitted Middle Turns Summary (${omittedTurns.length} ${omittedTurns.length === 1 ? "turn" : "turns"} condensed)`;
    const digestFooter = `> Need full text of an omitted turn? Call \`session_query\` with \`action: "read_turns"\`, \`conversation_id: "${session.conversationId}"\`, and \`query_index: <turn_number>\`.`;
    let digestBudget =
      byteBudget -
      preambleBytes -
      Buffer.byteLength(retainedSection, "utf8") -
      Buffer.byteLength(digestHeader, "utf8") -
      Buffer.byteLength(digestFooter, "utf8") -
      80;

    const chosenDigests: string[] = [];
    for (
      let i = omittedTurns.length - 1;
      i >= 0 && chosenDigests.length < maxDigestItems;
      i--
    ) {
      const line = renderOmittedTurnDigest(omittedTurns[i]!);
      const cost = Buffer.byteLength(line, "utf8") + 1;
      if (cost > digestBudget) break;
      chosenDigests.unshift(line);
      digestBudget -= cost;
    }

    const unshownCount = omittedTurns.length - chosenDigests.length;
    sections.push(
      [
        digestHeader,
        ...(unshownCount > 0 ? [`- *(${unshownCount} older turns omitted)*`] : []),
        ...chosenDigests,
        digestFooter,
      ].join("\n")
    );
  }

  sections.push(retainedSection);

  return {
    markdown: sections.join("\n\n"),
    selectedIndices,
    omittedIndices: omittedTurns.map((t) => t.index),
  };
}

function clampTextMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.max(200, Math.floor(maxChars * 0.45));
  const tailChars = Math.max(200, maxChars - headChars - 80);
  const omitted = text.length - headChars - tailChars;
  if (omitted <= 0) return text.slice(0, maxChars);
  return `${text.slice(0, headChars).trimEnd()}\n\n...[${omitted} chars condensed]...\n\n${text.slice(text.length - tailChars).trimStart()}`;
}
