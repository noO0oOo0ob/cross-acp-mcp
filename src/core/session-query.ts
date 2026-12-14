import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { SessionSourceKind } from "../types.js";
import { INLINE_MCP_BYTE_BUDGET, resolveQueryIndex } from "./context-handoff.js";
import {
  compareSessionSummaries,
  matchesRepoPath,
  normalizePathSafe,
  parseHarnessPrefixedId,
  summaryFromParsedSession,
  truncateOneLine,
  type ParsedSession,
  type ParsedTurn,
  type SearchableJsonlRoot,
  type SessionCandidate,
  type SessionSummaryItem,
  type TranscriptReader,
} from "./transcript-reader.js";

const execFileAsync = promisify(execFile);

const SNIPPET_CONTEXT_BEFORE_CHARS = 48;
const SNIPPET_CONTEXT_AFTER_CHARS = 96;
const MAX_SEARCH_CANDIDATES = 250;
const DEFAULT_LIST_LIMIT = 15;
const DEFAULT_INSPECT_LIMIT = 30;
const MAX_LIMIT = 50;
const MIN_READ_BYTES = 1_500;
const MAX_READ_BYTES = 32_000;
const RG_TIMEOUT_MS = 15_000;

export type SessionQueryAction = "list" | "search" | "inspect" | "read_turns";

export interface SessionQueryInput {
  action?: SessionQueryAction;
  conversationId?: string;
  sourceHarness?: "auto" | SessionSourceKind;
  query?: string;
  repoPath?: string;
  includeArchived?: boolean;
  queryIndex?: number;
  startTurn?: number;
  endTurn?: number;
  includeTools?: boolean;
  limit?: number;
  cursor?: string;
  maxBytes?: number;
}

export interface SessionQueryServiceOptions {
  reader: TranscriptReader;
  handoffDir?: string;
  rgBinary?: string;
  /** Disable ripgrep subprocess (useful for testing the streaming fallback). */
  disableRipgrep?: boolean;
}

export interface SessionListItemPayload {
  conversation_id: string;
  source_harness: SessionSourceKind;
  title: string;
  cwd?: string;
  model?: string;
  updated_at: string;
  turn_count: number;
  last_query_preview?: string;
  archived?: boolean;
}

export interface SessionSearchResultItemPayload extends SessionListItemPayload {
  snippet: string;
  matched_turn_index: number | null;
  matched_role: "user" | "assistant" | "title" | "file" | "command";
  match_count: number;
}

export interface SessionOccurrencePayload {
  query_index: number;
  negative_index: number;
  role: "user" | "assistant" | "file" | "command";
  snippet: string;
  match_range: { start: number; end: number };
  created_at?: string;
}

export interface SessionTurnPayload {
  query_index: number;
  negative_index: number;
  created_at?: string;
  user_text: string;
  assistant_text: string;
  files_modified?: string[];
  commands_run?: string[];
}

interface ListCursorPayload {
  v: 1;
  kind: "sessions";
  tsMs: number;
  source: SessionSourceKind;
  id: string;
}

interface OccurrenceCursorPayload {
  v: 1;
  kind: "occurrences";
  offset: number;
}

type SearchCandidateEntry =
  | {
      kind: "jsonl";
      source: Exclude<SessionSourceKind, "cross-acp" | "t3">;
      filePath: string;
      mtimeMs: number;
      archived?: boolean;
    }
  | {
      kind: "candidate";
      candidate: SessionCandidate;
      mtimeMs: number;
    }
  | {
      kind: "parsed";
      session: ParsedSession;
      mtimeMs: number;
    };

export class SessionQueryService {
  private readonly reader: TranscriptReader;
  private readonly handoffDir: string;
  private readonly rgBinary: string;
  private readonly disableRipgrep: boolean;

  constructor(options: SessionQueryServiceOptions) {
    this.reader = options.reader;
    this.handoffDir =
      options.handoffDir ?? path.join(os.tmpdir(), "cross-acp", "handoffs");
    this.rgBinary = options.rgBinary ?? "rg";
    this.disableRipgrep = options.disableRipgrep ?? false;
  }

  async execute(input: SessionQueryInput): Promise<Record<string, unknown>> {
    const action = inferAction(input);

    switch (action) {
      case "list":
        return this.listSessions(input);
      case "search":
        if (input.conversationId && input.conversationId.trim()) {
          return this.searchSessionOccurrences(input);
        }
        return this.searchAllSessions(input);
      case "inspect":
        return this.inspectSession(input);
      case "read_turns":
        return this.readTurns(input);
    }
  }

  async listSessions(input: SessionQueryInput): Promise<Record<string, unknown>> {
    const limit = clampInt(input.limit ?? DEFAULT_LIST_LIMIT, 1, MAX_LIMIT);
    const sourceHarness = input.sourceHarness ?? "auto";
    const includeArchived = input.includeArchived ?? false;
    const normalizedRepo = input.repoPath?.trim()
      ? normalizePathSafe(input.repoPath.trim())
      : undefined;
    const cursor = input.cursor ? decodeListCursor(input.cursor) : undefined;

    // Scan deeper when filtering strictly by repo_path or paging via cursor
    const maxPerSource =
      normalizedRepo || cursor ? Math.max(limit * 12, 200) : Math.max(limit * 4, 60);

    const candidates = this.reader.discoverSessionCandidates({
      sourceHarness,
      includeArchived,
      maxPerSource,
    });

    const summaries: SessionSummaryItem[] = [];
    const seen = new Set<string>();

    if (sourceHarness === "auto" || sourceHarness === "cross-acp") {
      for (const parsed of this.reader.listCrossAcpWorkerSessions(input.repoPath)) {
        const key = `cross-acp:${parsed.conversationId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        summaries.push(summaryFromParsedSession(parsed));
      }
    }

    const scanCap = Math.max(limit * 3, 45);
    let parsedCandidates = 0;

    for (const candidate of candidates) {
      if (!normalizedRepo && !cursor && parsedCandidates >= scanCap) break;
      const dedupeKey = `${candidate.source}:${candidate.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      try {
        const summary = this.reader.readCandidateSummary(candidate);
        if (!summary || summary.turnCount === 0) continue;
        parsedCandidates += 1;
        if (normalizedRepo && !matchesRepoPath(summary.cwd, normalizedRepo)) {
          continue;
        }
        summaries.push(summary);
      } catch {
        // Skip unreadable transcripts
      }
    }

    summaries.sort(compareSessionSummaries);

    const filtered = cursor
      ? summaries.filter((s) => isAfterListCursor(s, cursor))
      : summaries;

    const hasMore = filtered.length > limit;
    const pageItems = filtered.slice(0, limit);
    const last = pageItems.at(-1);
    const nextCursor =
      hasMore && last ? encodeListCursor(last) : undefined;

    return {
      action: "list",
      count: pageItems.length,
      sessions: pageItems.map(toListItemPayload),
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      filters: {
        source_harness: sourceHarness,
        ...(normalizedRepo ? { repo_path: normalizedRepo } : {}),
        include_archived: includeArchived,
      },
    };
  }

  async searchAllSessions(
    input: SessionQueryInput
  ): Promise<Record<string, unknown>> {
    const query = (input.query ?? "").trim();
    if (!query) {
      throw new Error(
        `query must not be empty for action="search". Provide a search keyword.`
      );
    }

    const limit = clampInt(input.limit ?? DEFAULT_LIST_LIMIT, 1, MAX_LIMIT);
    const sourceHarness = input.sourceHarness ?? "auto";
    const includeArchived = input.includeArchived ?? true;
    const normalizedRepo = input.repoPath?.trim()
      ? normalizePathSafe(input.repoPath.trim())
      : undefined;
    const cursor = input.cursor ? decodeListCursor(input.cursor) : undefined;
    const queryLower = query.toLowerCase();

    // Stage 1: Fast candidate prefilter across JSONL roots (rg / stream), T3 SQLite, Codex title index, and cross-acp workers
    const jsonlRoots = this.reader.getSearchableJsonlRoots(
      sourceHarness,
      includeArchived
    );
    const jsonEscapedQuery = jsonEscapeLiteral(query);

    let usedRipgrep = false;
    let usedStream = false;

    const jsonlRootResults = await Promise.all(
      jsonlRoots.map(async (root) => {
        const res = await this.findMatchingJsonlFiles(
          root,
          jsonEscapedQuery,
          query
        );
        if (res.engine === "ripgrep") usedRipgrep = true;
        if (res.engine === "stream") usedStream = true;
        return { root, files: res.files };
      })
    );

    const candidateEntries: SearchCandidateEntry[] = [];
    const seenJsonlPaths = new Set<string>();

    for (const { root, files } of jsonlRootResults) {
      for (const rawFile of files) {
        const normalizedFile = normalizeJsonlCandidatePath(root.source, rawFile);
        if (seenJsonlPaths.has(normalizedFile)) continue;
        seenJsonlPaths.add(normalizedFile);
        const st = statFileSafe(normalizedFile);
        if (!st) continue;
        candidateEntries.push({
          kind: "jsonl",
          source: root.source,
          filePath: normalizedFile,
          mtimeMs: st.mtimeMs,
          archived: root.archived,
        });
      }
    }

    // Also include Codex sessions whose renamed title in session_index.jsonl matches query
    if (sourceHarness === "auto" || sourceHarness === "codex") {
      const codexTitles = this.reader.getCodexTitleIndex();
      const matchingTitleIds: string[] = [];
      for (const [id, title] of codexTitles.entries()) {
        if (title.toLowerCase().includes(queryLower)) {
          matchingTitleIds.push(id);
        }
      }
      if (matchingTitleIds.length > 0) {
        const idSet = new Set(matchingTitleIds);
        const codexCandidates = this.reader.discoverSessionCandidates({
          sourceHarness: "codex",
          includeArchived,
          maxPerSource: 2000,
        });
        for (const c of codexCandidates) {
          if (!idSet.has(c.id)) continue;
          const resolved = path.resolve(c.filePath);
          if (seenJsonlPaths.has(resolved)) continue;
          seenJsonlPaths.add(resolved);
          candidateEntries.push({
            kind: "candidate",
            candidate: c,
            mtimeMs: c.mtimeMs,
          });
        }
      }
    }

    // T3 SQLite native prefilter
    let usedSqlite = false;
    if (sourceHarness === "auto" || sourceHarness === "t3") {
      const t3Candidates = this.searchT3SqliteCandidates(query, includeArchived);
      if (t3Candidates.length > 0) usedSqlite = true;
      for (const c of t3Candidates) {
        candidateEntries.push({
          kind: "candidate",
          candidate: c,
          mtimeMs: c.mtimeMs,
        });
      }
    }

    // cross-acp workers
    if (sourceHarness === "auto" || sourceHarness === "cross-acp") {
      for (const parsed of this.reader.listCrossAcpWorkerSessions(input.repoPath)) {
        candidateEntries.push({
          kind: "parsed",
          session: parsed,
          mtimeMs: parseIsoMs(parsed.updatedAt),
        });
      }
    }

    // Sort candidates newest-first before Stage 2 parsing
    candidateEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Stage 2: Parse candidates, verify visible-text match, and extract bounded snippets
    const verifiedMatches: Array<{
      summary: SessionSummaryItem;
      payload: SessionSearchResultItemPayload;
    }> = [];
    const seenSessions = new Set<string>();
    let scannedCount = 0;

    for (const entry of candidateEntries) {
      if (scannedCount >= MAX_SEARCH_CANDIDATES) break;

      let parsed: ParsedSession;
      try {
        if (entry.kind === "jsonl") {
          parsed = this.reader.readSessionFromJsonlPath(
            entry.filePath,
            entry.source,
            { archived: entry.archived }
          );
        } else if (entry.kind === "candidate") {
          parsed = this.reader.readCandidateSession(entry.candidate);
        } else {
          parsed = entry.session;
        }
      } catch {
        continue;
      }

      if (parsed.turns.length === 0) continue;
      const dedupeKey = `${parsed.source}:${parsed.conversationId}`;
      if (seenSessions.has(dedupeKey)) continue;
      seenSessions.add(dedupeKey);
      scannedCount += 1;

      if (normalizedRepo && !matchesRepoPath(parsed.cwd, normalizedRepo)) {
        continue;
      }

      const match = findBestVisibleMatchInSession(parsed, queryLower, query.length);
      if (!match) continue;

      const summary = summaryFromParsedSession(parsed);
      verifiedMatches.push({
        summary,
        payload: {
          ...toListItemPayload(summary),
          snippet: match.snippet,
          matched_turn_index: match.turnIndex,
          matched_role: match.role,
          match_count: match.matchCount,
        },
      });
    }

    verifiedMatches.sort((a, b) =>
      compareSessionSummaries(a.summary, b.summary)
    );

    const pagedPool = cursor
      ? verifiedMatches.filter((m) => isAfterListCursor(m.summary, cursor))
      : verifiedMatches;

    const hasMore = pagedPool.length > limit;
    const page = pagedPool.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = hasMore && last ? encodeListCursor(last.summary) : undefined;

    const searchEngine = usedRipgrep
      ? "ripgrep"
      : usedStream
        ? "stream"
        : usedSqlite
          ? "sqlite"
          : "memory";

    return {
      action: "search",
      scope: "all_sessions",
      query,
      count: page.length,
      results: page.map((p) => p.payload),
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      search_engine: searchEngine,
      filters: {
        source_harness: sourceHarness,
        ...(normalizedRepo ? { repo_path: normalizedRepo } : {}),
        include_archived: includeArchived,
      },
    };
  }

  async searchSessionOccurrences(
    input: SessionQueryInput
  ): Promise<Record<string, unknown>> {
    const rawId = (input.conversationId ?? "").trim();
    const query = (input.query ?? "").trim();
    if (!rawId) {
      throw new Error("conversation_id is required for single-session search.");
    }
    if (!query) {
      throw new Error("query must not be empty for single-session search.");
    }

    const parsedRef = parseHarnessPrefixedId(rawId, input.sourceHarness ?? "auto");
    const session = this.reader.readSession(parsedRef.id, parsedRef.source, {
      includeArchived: input.includeArchived ?? true,
    });

    const limit = clampInt(input.limit ?? DEFAULT_LIST_LIMIT, 1, MAX_LIMIT);
    const includeTools = input.includeTools ?? true;
    const offset = input.cursor ? decodeOccurrenceCursor(input.cursor).offset : 0;

    const queryLower = query.toLowerCase();
    const totalTurns = session.turns.length;
    const allOccurrences: SessionOccurrencePayload[] = [];

    for (const turn of session.turns) {
      const negativeIndex = turn.index - totalTurns - 1;

      for (const hit of findAllOccurrencesInText(turn.userText, queryLower, query.length)) {
        allOccurrences.push({
          query_index: turn.index,
          negative_index: negativeIndex,
          role: "user",
          snippet: hit.snippet,
          match_range: hit.matchRange,
          created_at: turn.createdAt,
        });
      }

      for (const hit of findAllOccurrencesInText(
        turn.assistantText,
        queryLower,
        query.length
      )) {
        allOccurrences.push({
          query_index: turn.index,
          negative_index: negativeIndex,
          role: "assistant",
          snippet: hit.snippet,
          match_range: hit.matchRange,
          created_at: turn.createdAt,
        });
      }

      if (includeTools) {
        for (const fp of turn.filesModified) {
          for (const hit of findAllOccurrencesInText(fp, queryLower, query.length)) {
            allOccurrences.push({
              query_index: turn.index,
              negative_index: negativeIndex,
              role: "file",
              snippet: hit.snippet,
              match_range: hit.matchRange,
              created_at: turn.createdAt,
            });
          }
        }
        for (const cmd of turn.commandsRun) {
          for (const hit of findAllOccurrencesInText(cmd, queryLower, query.length)) {
            allOccurrences.push({
              query_index: turn.index,
              negative_index: negativeIndex,
              role: "command",
              snippet: hit.snippet,
              match_range: hit.matchRange,
              created_at: turn.createdAt,
            });
          }
        }
      }
    }

    const page = allOccurrences.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const nextCursor =
      nextOffset < allOccurrences.length
        ? encodeOccurrenceCursor(nextOffset)
        : undefined;

    return {
      action: "search",
      scope: "single_session",
      conversation_id: session.conversationId,
      source_harness: session.source,
      title: session.title,
      cwd: session.cwd,
      query,
      total_matches: allOccurrences.length,
      count: page.length,
      occurrences: page,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    };
  }

  async inspectSession(input: SessionQueryInput): Promise<Record<string, unknown>> {
    const rawId = (input.conversationId ?? "").trim();
    if (!rawId) {
      throw new Error(
        `conversation_id is required for action="inspect". Call session_query with action="list" to browse sessions.`
      );
    }

    const parsedRef = parseHarnessPrefixedId(rawId, input.sourceHarness ?? "auto");
    const session = this.reader.readSession(parsedRef.id, parsedRef.source, {
      includeArchived: input.includeArchived ?? true,
    });

    const total = session.turns.length;
    const limit = clampInt(input.limit ?? DEFAULT_INSPECT_LIMIT, 1, MAX_LIMIT);
    const allFiles = Array.from(
      new Set(session.turns.flatMap((t) => t.filesModified))
    );

    let sliceStart = 1;
    let sliceEnd = total;
    if (total > 0) {
      if (input.startTurn !== undefined) {
        sliceStart = resolveQueryIndex(total, input.startTurn);
        sliceEnd = Math.min(total, sliceStart + limit - 1);
      } else if (total > limit) {
        // Default to the latest `limit` turns so long sessions stay safely within MCP inline caps
        sliceStart = total - limit + 1;
        sliceEnd = total;
      }
    }

    const selectedTurns =
      total > 0 ? session.turns.slice(sliceStart - 1, sliceEnd) : [];

    const turns = selectedTurns.map((t) => ({
      query_index: t.index,
      negative_index: t.index - total - 1,
      created_at: t.createdAt,
      user_preview: truncateOneLine(t.userText, 120),
      assistant_preview: truncateOneLine(
        t.assistantText || "(no text reply)",
        140
      ),
      files_modified: t.filesModified,
      commands_count: t.commandsRun.length,
    }));

    return {
      action: "inspect",
      conversation_id: session.conversationId,
      source_harness: session.source,
      title: session.title,
      cwd: session.cwd,
      model: session.model,
      provider: session.provider,
      native_session_id: session.nativeSessionId,
      ...(session.archived ? { archived: true } : {}),
      created_at: session.createdAt,
      updated_at: session.updatedAt,
      total_turns: total,
      shown_range: total > 0 ? [sliceStart, sliceEnd] : [0, 0],
      ...(sliceStart > 1 ? { has_earlier_turns: true } : {}),
      ...(sliceEnd < total
        ? { has_later_turns: true, next_start_turn: sliceEnd + 1 }
        : {}),
      files_modified: allFiles.slice(0, 40),
      ...(allFiles.length > 40 ? { files_modified_total: allFiles.length } : {}),
      turns,
    };
  }

  async readTurns(input: SessionQueryInput): Promise<Record<string, unknown>> {
    const rawId = (input.conversationId ?? "").trim();
    if (!rawId) {
      throw new Error(`conversation_id is required for action="read_turns".`);
    }

    const parsedRef = parseHarnessPrefixedId(rawId, input.sourceHarness ?? "auto");
    const session = this.reader.readSession(parsedRef.id, parsedRef.source, {
      includeArchived: input.includeArchived ?? true,
    });

    const total = session.turns.length;
    if (total === 0) {
      throw new Error(
        `Session "${session.conversationId}" contains no user turns.`
      );
    }

    let start: number;
    let end: number;
    if (input.queryIndex !== undefined) {
      start = resolveQueryIndex(total, input.queryIndex);
      end = start;
    } else if (input.startTurn !== undefined) {
      start = resolveQueryIndex(total, input.startTurn);
      end =
        input.endTurn !== undefined
          ? resolveQueryIndex(total, input.endTurn)
          : Math.min(total, start + 2);
    } else if (input.endTurn !== undefined) {
      end = resolveQueryIndex(total, input.endTurn);
      start = Math.max(1, end - 2);
    } else {
      start = total;
      end = total;
    }

    if (start > end) {
      throw new Error(
        `Invalid turn range: start_turn (#${start}) must be <= end_turn (#${end}).`
      );
    }

    const includeTools = input.includeTools ?? true;
    const maxBytes = clampInt(
      input.maxBytes ?? INLINE_MCP_BYTE_BUDGET,
      MIN_READ_BYTES,
      MAX_READ_BYTES
    );

    const requestedTurns = session.turns.slice(start - 1, end);
    const fullTurnPayloads: SessionTurnPayload[] = requestedTurns.map((t) => ({
      query_index: t.index,
      negative_index: t.index - total - 1,
      created_at: t.createdAt,
      user_text: t.userText,
      assistant_text: t.assistantText,
      ...(includeTools
        ? {
            files_modified: t.filesModified,
            commands_run: t.commandsRun,
          }
        : {}),
    }));

    const baseHeader = {
      action: "read_turns" as const,
      conversation_id: session.conversationId,
      source_harness: session.source,
      title: session.title,
      cwd: session.cwd,
      total_turns: total,
      requested_range: [start, end] as [number, number],
    };

    const fullPayload = {
      ...baseHeader,
      returned_range: [start, end] as [number, number],
      inline_complete: true,
      truncated: false,
      turns: fullTurnPayloads,
    };

    if (Buffer.byteLength(JSON.stringify(fullPayload), "utf8") <= maxBytes) {
      return fullPayload;
    }

    // Spill complete un-truncated turns to disk so the caller can read losslessly
    const overflowFile = this.writeOverflowMarkdown(
      session,
      requestedTurns,
      start,
      end,
      includeTools
    );

    const overheadBytes =
      Buffer.byteLength(
        JSON.stringify({
          ...baseHeader,
          returned_range: [start, end],
          inline_complete: false,
          truncated: true,
          overflow_file: overflowFile,
          next_start_turn: end,
          turns: [],
        }),
        "utf8"
      ) + 120;

    let remainingBytes = Math.max(600, maxBytes - overheadBytes);
    const inlineTurns: SessionTurnPayload[] = [];
    let lastIncludedIndex = start - 1;

    for (const payload of fullTurnPayloads) {
      const encodedBytes = Buffer.byteLength(JSON.stringify(payload), "utf8") + 4;
      if (encodedBytes <= remainingBytes) {
        inlineTurns.push(payload);
        remainingBytes -= encodedBytes;
        lastIncludedIndex = payload.query_index;
      } else if (inlineTurns.length === 0) {
        // Single turn alone exceeds budget: clamp user/assistant text in the middle to fit
        const clamped = clampTurnPayloadToBytes(payload, remainingBytes);
        inlineTurns.push(clamped);
        lastIncludedIndex = payload.query_index;
        break;
      } else {
        break;
      }
    }

    const nextStartTurn =
      lastIncludedIndex < end ? lastIncludedIndex + 1 : undefined;

    return {
      ...baseHeader,
      returned_range: [start, Math.max(start, lastIncludedIndex)],
      inline_complete: false,
      truncated: true,
      overflow_file: overflowFile,
      ...(nextStartTurn !== undefined ? { next_start_turn: nextStartTurn } : {}),
      turns: inlineTurns,
    };
  }

  // ---------------------------------------------------------------------------
  // Stage-1 Search Backends (ripgrep -> pure-Node stream fallback + T3 SQLite)
  // ---------------------------------------------------------------------------

  private async findMatchingJsonlFiles(
    root: SearchableJsonlRoot,
    jsonEscapedQuery: string,
    rawQuery: string
  ): Promise<{ files: string[]; engine: "ripgrep" | "stream" }> {
    if (!this.disableRipgrep) {
      const rgMatches = await this.runRipgrepForRoot(root, jsonEscapedQuery);
      if (rgMatches !== null) {
        return { files: rgMatches, engine: "ripgrep" };
      }
    }
    const streamMatches = await this.scanJsonlRootStreaming(
      root,
      jsonEscapedQuery,
      rawQuery
    );
    return { files: streamMatches, engine: "stream" };
  }

  private async runRipgrepForRoot(
    root: SearchableJsonlRoot,
    jsonEscapedQuery: string
  ): Promise<string[] | null> {
    const globs = getRipgrepGlobsForSource(root.source);
    const args = [
      "--count",
      "--max-count",
      "1",
      "--null",
      "--fixed-strings",
      "--ignore-case",
      "--no-ignore",
      "--hidden",
      ...globs,
      "--",
      jsonEscapedQuery,
      root.rootDir,
    ];

    try {
      const { stdout } = await execFileAsync(this.rgBinary, args, {
        encoding: "buffer",
        timeout: RG_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });
      return parseRipgrepNullCountOutput(stdout, root.rootDir);
    } catch (err) {
      const e = err as Omit<NodeJS.ErrnoException, "code"> & {
        code?: number | string;
        stdout?: Buffer;
        stderr?: Buffer;
      };
      // ripgrep exit code 1 with empty stderr means "zero matches"
      if (e.code === 1 && (!e.stderr || e.stderr.length === 0)) {
        return [];
      }
      // Missing rg binary or unexpected failure -> fall back to pure-Node streaming scan
      return null;
    }
  }

  private async scanJsonlRootStreaming(
    root: SearchableJsonlRoot,
    jsonEscapedQuery: string,
    rawQuery: string
  ): Promise<string[]> {
    const files = collectJsonlFilesForRoot(root);
    const needleEscaped = jsonEscapedQuery.toLowerCase();
    const needleRaw = rawQuery.toLowerCase();
    const matched: string[] = [];

    for (const fp of files) {
      if (await fileContainsLiteralInsensitive(fp, needleEscaped, needleRaw)) {
        matched.push(fp);
      }
    }
    return matched;
  }

  private searchT3SqliteCandidates(
    query: string,
    includeArchived: boolean
  ): SessionCandidate[] {
    const out: SessionCandidate[] = [];
    const likePattern = `%${escapeSqliteLike(query.toLowerCase())}%`;

    for (const dbPath of this.reader.getT3DbPaths()) {
      const st = statFileSafe(dbPath);
      if (!st) continue;

      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db
          .prepare(
            `SELECT DISTINCT t.thread_id, t.updated_at, t.archived_at
             FROM orchestration_v2_projection_threads t
             LEFT JOIN orchestration_v2_projection_messages m
               ON m.thread_id = t.thread_id
              AND m.role IN ('user', 'assistant')
             WHERE t.deleted_at IS NULL
               AND (? = 1 OR t.archived_at IS NULL)
               AND (
                 NOT json_valid(t.payload_json)
                 OR COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
               )
               AND (
                 lower(COALESCE(t.title, '')) LIKE ? ESCAPE '\\'
                 OR lower(COALESCE(m.search_text, '')) LIKE ? ESCAPE '\\'
                 OR lower(COALESCE(m.payload_json, '')) LIKE ? ESCAPE '\\'
                 OR EXISTS (
                   SELECT 1
                   FROM orchestration_v2_projection_turn_items ti
                   WHERE ti.thread_id = t.thread_id
                     AND ti.type IN ('file_change', 'command_execution')
                     AND lower(COALESCE(ti.payload_json, '')) LIKE ? ESCAPE '\\'
                 )
               )
             ORDER BY t.updated_at DESC
             LIMIT 200`
          )
          .all(
            includeArchived ? 1 : 0,
            likePattern,
            likePattern,
            likePattern,
            likePattern
          ) as Array<{
          thread_id?: unknown;
          updated_at?: unknown;
          archived_at?: unknown;
        }>;

        for (const row of rows) {
          if (typeof row.thread_id !== "string" || !row.thread_id) continue;
          const updatedStr =
            typeof row.updated_at === "string" ? row.updated_at : "";
          const parsedMtime = updatedStr ? Date.parse(updatedStr) : NaN;
          out.push({
            source: "t3",
            id: row.thread_id,
            filePath: dbPath,
            mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : st.mtimeMs,
            sizeBytes: st.size,
            archived: Boolean(row.archived_at),
            extra: {
              t3ThreadId: row.thread_id,
              t3UpdatedAt: updatedStr || undefined,
            },
          });
        }
      } catch {
        // Skip unreadable or incompatible T3 DB
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    return out;
  }

  private writeOverflowMarkdown(
    session: ParsedSession,
    turns: ParsedTurn[],
    start: number,
    end: number,
    includeTools: boolean
  ): string {
    fs.mkdirSync(this.handoffDir, { recursive: true, mode: 0o700 });
    const safeId = session.conversationId
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 64);
    const filePath = path.join(
      this.handoffDir,
      `query-${session.source}-${safeId}-t${start}-${end}.md`
    );

    const blocks: string[] = [
      `# Session Transcript Excerpt`,
      `- **Source**: \`${session.source}\` session \`${session.conversationId}\``,
      `- **Title**: ${session.title}`,
      ...(session.cwd ? [`- **Workspace**: \`${session.cwd}\``] : []),
      `- **Turns**: #${start}..#${end} of ${session.turns.length}`,
    ];

    for (const t of turns) {
      const lines: string[] = [
        `## Turn #${t.index}${t.createdAt ? ` (${t.createdAt})` : ""}`,
        `### User`,
        t.userText,
      ];
      if (includeTools && (t.filesModified.length > 0 || t.commandsRun.length > 0)) {
        lines.push("", "### Activity");
        if (t.filesModified.length > 0) {
          lines.push(`- Files modified: ${t.filesModified.join(", ")}`);
        }
        if (t.commandsRun.length > 0) {
          lines.push(
            `- Commands run: ${t.commandsRun.map((c) => `\`${c.replace(/`/g, "'")}\``).join("; ")}`
          );
        }
      }
      lines.push(
        "",
        "### Assistant",
        t.assistantText || "(No text response recorded in this turn)"
      );
      blocks.push(lines.join("\n"));
    }

    fs.writeFileSync(filePath, `${blocks.join("\n\n")}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return filePath;
  }
}

// ---------------------------------------------------------------------------
// Pure Helpers (Matching, Snippets, Cursors, Ripgrep Parsing, Streaming)
// ---------------------------------------------------------------------------

function inferAction(input: SessionQueryInput): SessionQueryAction {
  if (input.action) return input.action;
  const hasId = Boolean(input.conversationId && input.conversationId.trim());
  const hasQuery = Boolean(input.query && input.query.trim());
  const hasTurnSelector =
    input.queryIndex !== undefined ||
    input.startTurn !== undefined ||
    input.endTurn !== undefined;

  if (hasId && hasQuery) return "search";
  if (hasId && hasTurnSelector) return "read_turns";
  if (hasId) return "inspect";
  if (hasQuery) return "search";
  return "list";
}

function toListItemPayload(s: SessionSummaryItem): SessionListItemPayload {
  return {
    conversation_id: s.conversationId,
    source_harness: s.source,
    title: s.title,
    ...(s.cwd ? { cwd: s.cwd } : {}),
    ...(s.model ? { model: s.model } : {}),
    updated_at: s.updatedAt,
    turn_count: s.turnCount,
    ...(s.lastQueryPreview ? { last_query_preview: s.lastQueryPreview } : {}),
    ...(s.archived ? { archived: true } : {}),
  };
}

function getRipgrepGlobsForSource(
  source: SearchableJsonlRoot["source"]
): string[] {
  switch (source) {
    case "agy":
      return ["--glob", "**/transcript.jsonl", "--glob", "**/transcript_full.jsonl"];
    case "claude":
      return ["--glob", "*.jsonl", "--glob", "!**/subagents/**"];
    case "codex":
    case "pi":
      return ["--glob", "*.jsonl"];
  }
}

function parseRipgrepNullCountOutput(buf: Buffer, rootDir: string): string[] {
  const paths: string[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    if (nulIdx < 0) break;
    const rawPath = buf.subarray(offset, nulIdx).toString("utf8");
    const nlIdx = buf.indexOf(10, nulIdx + 1); // '\n'
    offset = nlIdx >= 0 ? nlIdx + 1 : buf.length;
    if (!rawPath) continue;
    paths.push(path.isAbsolute(rawPath) ? rawPath : path.join(rootDir, rawPath));
  }
  return paths;
}

function normalizeJsonlCandidatePath(
  source: SearchableJsonlRoot["source"],
  filePath: string
): string {
  const resolved = path.resolve(filePath);
  if (source === "agy" && path.basename(resolved) === "transcript_full.jsonl") {
    const sibling = path.join(path.dirname(resolved), "transcript.jsonl");
    if (statFileSafe(sibling)) {
      return sibling;
    }
  }
  return resolved;
}

function collectJsonlFilesForRoot(root: SearchableJsonlRoot): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (root.source === "claude" && ent.name === "subagents") continue;
        walk(fullPath, depth + 1);
      } else if (ent.isFile()) {
        if (root.source === "agy") {
          if (
            ent.name === "transcript.jsonl" ||
            ent.name === "transcript_full.jsonl"
          ) {
            out.push(fullPath);
          }
        } else if (ent.name.endsWith(".jsonl")) {
          out.push(fullPath);
        }
      }
    }
  };
  walk(root.rootDir, 0);
  return out;
}

async function fileContainsLiteralInsensitive(
  filePath: string,
  needleEscapedLower: string,
  needleRawLower: string
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let found = false;

    const finish = (result: boolean) => {
      if (found && !result) return;
      found = result;
      rl.close();
      stream.destroy();
      resolve(result);
    };

    rl.on("line", (line) => {
      const lower = line.toLowerCase();
      if (
        lower.includes(needleEscapedLower) ||
        (needleRawLower !== needleEscapedLower && lower.includes(needleRawLower))
      ) {
        finish(true);
      }
    });
    rl.on("close", () => {
      if (!found) resolve(false);
    });
    stream.on("error", () => {
      if (!found) resolve(false);
    });
  });
}

function findBestVisibleMatchInSession(
  session: ParsedSession,
  queryLower: string,
  queryLen: number
):
  | {
      snippet: string;
      turnIndex: number | null;
      role: "user" | "assistant" | "title" | "file" | "command";
      matchCount: number;
    }
  | undefined {
  let best:
    | {
        snippet: string;
        turnIndex: number | null;
        role: "user" | "assistant" | "title" | "file" | "command";
        priority: number;
      }
    | undefined;
  let totalMatches = 0;

  // Higher priority = preferred representative snippet (conversation messages > title > file/command)
  const consider = (
    text: string,
    turnIndex: number | null,
    role: "user" | "assistant" | "title" | "file" | "command",
    priority: number
  ) => {
    if (!text) return;
    const count = countCaseInsensitiveMatches(text, queryLower);
    if (count === 0) return;
    totalMatches += count;
    if (!best || priority > best.priority) {
      const hit = extractFirstSnippet(text, queryLower, queryLen);
      if (hit) {
        best = { snippet: hit.snippet, turnIndex, role, priority };
      }
    }
  };

  for (const turn of session.turns) {
    consider(turn.userText, turn.index, "user", 4);
    consider(turn.assistantText, turn.index, "assistant", 3);
    for (const fp of turn.filesModified) {
      consider(fp, turn.index, "file", 1);
    }
    for (const cmd of turn.commandsRun) {
      consider(cmd, turn.index, "command", 1);
    }
  }

  consider(session.title, null, "title", 2);

  if (!best || totalMatches === 0) return undefined;
  return {
    snippet: best.snippet,
    turnIndex: best.turnIndex,
    role: best.role,
    matchCount: totalMatches,
  };
}

function countCaseInsensitiveMatches(text: string, queryLower: string): number {
  const lower = text.toLowerCase();
  const step = Math.max(1, queryLower.length);
  let count = 0;
  let pos = 0;
  while ((pos = lower.indexOf(queryLower, pos)) !== -1) {
    count += 1;
    pos += step;
  }
  return count;
}

function extractFirstSnippet(
  text: string,
  queryLower: string,
  queryLen: number
): { snippet: string; matchRange: { start: number; end: number } } | undefined {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(queryLower);
  if (idx < 0) return undefined;
  return buildExcerptAt(text, idx, queryLen);
}

function findAllOccurrencesInText(
  text: string,
  queryLower: string,
  queryLen: number
): Array<{ snippet: string; matchRange: { start: number; end: number } }> {
  if (!text) return [];
  const lower = text.toLowerCase();
  const step = Math.max(1, queryLen);
  const out: Array<{ snippet: string; matchRange: { start: number; end: number } }> = [];
  let pos = 0;
  while ((pos = lower.indexOf(queryLower, pos)) !== -1) {
    out.push(buildExcerptAt(text, pos, queryLen));
    pos += step;
  }
  return out;
}

function buildExcerptAt(
  text: string,
  matchStart: number,
  matchLen: number
): { snippet: string; matchRange: { start: number; end: number } } {
  const matchEnd = Math.min(text.length, matchStart + matchLen);
  const start = Math.max(0, matchStart - SNIPPET_CONTEXT_BEFORE_CHARS);
  const end = Math.min(text.length, matchEnd + SNIPPET_CONTEXT_AFTER_CHARS);

  const prefixRaw = text.slice(start, matchStart).replace(/\s+/g, " ");
  const matchedRaw = text.slice(matchStart, matchEnd).replace(/\s+/g, " ");
  const suffixRaw = text.slice(matchEnd, end).replace(/\s+/g, " ");

  const leadingEllipsis = start > 0 ? "... " : "";
  const trailingEllipsis = end < text.length ? " ..." : "";

  const left = `${leadingEllipsis}${prefixRaw.trimStart()}`;
  const rangeStart = left.length;
  const rangeEnd = rangeStart + matchedRaw.length;
  const snippet = `${left}${matchedRaw}${suffixRaw.trimEnd()}${trailingEllipsis}`;

  return {
    snippet,
    matchRange: { start: rangeStart, end: rangeEnd },
  };
}

function clampTurnPayloadToBytes(
  payload: SessionTurnPayload,
  maxBytes: number
): SessionTurnPayload {
  const charBudget = Math.max(300, Math.floor(maxBytes * 0.72));
  const userBudget = Math.max(120, Math.floor(charBudget * 0.35));
  const assistantBudget = Math.max(180, charBudget - userBudget);

  return {
    ...payload,
    user_text: clampMiddle(payload.user_text, userBudget),
    assistant_text: clampMiddle(payload.assistant_text, assistantBudget),
  };
}

function clampMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.max(60, Math.floor(maxChars * 0.45));
  const tail = Math.max(60, maxChars - head - 40);
  const omitted = text.length - head - tail;
  if (omitted <= 0) return text.slice(0, maxChars);
  return `${text.slice(0, head).trimEnd()}\n...[truncated ${omitted} chars — read overflow_file for full text]...\n${text.slice(text.length - tail).trimStart()}`;
}

function encodeListCursor(summary: SessionSummaryItem): string {
  const payload: ListCursorPayload = {
    v: 1,
    kind: "sessions",
    tsMs: parseIsoMs(summary.updatedAt),
    source: summary.source,
    id: summary.conversationId,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeListCursor(raw: string): ListCursorPayload {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8")
    ) as Partial<ListCursorPayload>;
    if (
      parsed.v === 1 &&
      parsed.kind === "sessions" &&
      typeof parsed.tsMs === "number" &&
      typeof parsed.source === "string" &&
      typeof parsed.id === "string"
    ) {
      return parsed as ListCursorPayload;
    }
  } catch {
    // fall through
  }
  throw new Error(`Invalid pagination cursor "${raw}".`);
}

function isAfterListCursor(
  summary: SessionSummaryItem,
  cursor: ListCursorPayload
): boolean {
  const tsMs = parseIsoMs(summary.updatedAt);
  if (tsMs !== cursor.tsMs) return tsMs < cursor.tsMs;
  const srcCmp = summary.source.localeCompare(cursor.source);
  if (srcCmp !== 0) return srcCmp > 0;
  return summary.conversationId.localeCompare(cursor.id) > 0;
}

function encodeOccurrenceCursor(offset: number): string {
  const payload: OccurrenceCursorPayload = {
    v: 1,
    kind: "occurrences",
    offset,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeOccurrenceCursor(raw: string): OccurrenceCursorPayload {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8")
    ) as Partial<OccurrenceCursorPayload>;
    if (
      parsed.v === 1 &&
      parsed.kind === "occurrences" &&
      typeof parsed.offset === "number" &&
      parsed.offset >= 0
    ) {
      return parsed as OccurrenceCursorPayload;
    }
  } catch {
    // fall through
  }
  throw new Error(`Invalid occurrence cursor "${raw}".`);
}

function jsonEscapeLiteral(raw: string): string {
  const serialized = JSON.stringify(raw);
  return serialized.slice(1, -1);
}

function escapeSqliteLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseIsoMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function statFileSafe(filePath: string): fs.Stats | undefined {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
}
