import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { SessionSourceKind } from "../types.js";
import type { Store } from "./store.js";

export interface ParsedTurn {
  index: number; // 1-based turn / query index
  userText: string;
  assistantText: string;
  createdAt?: string;
  filesModified: string[];
  commandsRun: string[];
  stepRange?: [number, number];
}

export interface ParsedSession {
  conversationId: string;
  source: SessionSourceKind;
  title: string;
  cwd?: string;
  model?: string;
  transcriptPath: string;
  createdAt?: string;
  updatedAt: string;
  turns: ParsedTurn[];
  nativeSessionId?: string;
  provider?: string;
}

export interface SessionSummaryItem {
  conversationId: string;
  source: SessionSourceKind;
  title: string;
  cwd?: string;
  updatedAt: string;
  turnCount: number;
  lastQueryPreview?: string;
  transcriptPath: string;
}

export interface TranscriptReaderOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  store?: Store;
}

const MAX_COMMAND_SUMMARY_LEN = 180;
const MAX_STEP_FULL_LOOKUP_TEXT = 64_000;

export class TranscriptReader {
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly store?: Store;

  constructor(options: TranscriptReaderOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.env = options.env ?? process.env;
    this.store = options.store;
  }

  /**
   * Resolve and parse a session by conversation/session ID (exact ID, unambiguous prefix,
   * wkr_xxx worker ID, or direct .jsonl transcript path).
   */
  readSession(
    conversationId: string,
    sourceHint: "auto" | SessionSourceKind = "auto"
  ): ParsedSession {
    const id = conversationId.trim();
    if (!id) {
      throw new Error("conversation_id must not be empty.");
    }

    // Direct file path escape hatch
    if ((id.includes("/") || id.includes("\\")) && fs.existsSync(id)) {
      const resolved = path.resolve(id);
      const inferred = inferSourceFromPath(resolved, sourceHint);
      return this.parseBySource(inferred, id, resolved);
    }

    // 1. Explicit or wkr_ cross-acp worker check
    if (sourceHint === "cross-acp" || (sourceHint === "auto" && id.startsWith("wkr_"))) {
      const fromWorker = this.readCrossAcpWorker(id);
      if (fromWorker) return fromWorker;
      if (sourceHint === "cross-acp") {
        throw new Error(`cross-acp worker "${id}" was not found.`);
      }
    }

    const sourcesToSearch: Exclude<SessionSourceKind, "cross-acp">[] =
      sourceHint === "auto"
        ? ["agy", "claude", "codex", "pi", "t3"]
        : [sourceHint];

    const matches: Array<{
      source: Exclude<SessionSourceKind, "cross-acp">;
      id: string;
      filePath: string;
      mtimeMs: number;
      extra?: {
        agyRoot?: string;
        codexTitle?: string;
        codexCwd?: string;
        t3ThreadId?: string;
      };
    }> = [];

    for (const source of sourcesToSearch) {
      if (source === "agy") {
        matches.push(...this.findAgyMatches(id));
      } else if (source === "claude") {
        matches.push(...this.findClaudeMatches(id));
      } else if (source === "codex") {
        matches.push(...this.findCodexMatches(id));
      } else if (source === "pi") {
        matches.push(...this.findPiMatches(id));
      } else if (source === "t3") {
        matches.push(...this.findT3Matches(id));
      }
    }

    if (matches.length === 0) {
      // Fallback: if sourceHint === "auto" and store has matching worker
      const fallbackWorker = this.readCrossAcpWorker(id);
      if (fallbackWorker) return fallbackWorker;

      throw new Error(
        `Conversation "${id}" not found in ${sourceHint === "auto" ? "agy, claude, codex, pi, t3, or cross-acp" : sourceHint}. ` +
          `Tip: call session_fork with action="list_sessions" to browse available local conversations.`
      );
    }

    // Prefer exact ID match over prefix match; then newest mtime
    const exactMatches = matches.filter(
      (m) => m.id.toLowerCase() === id.toLowerCase()
    );
    const pool = exactMatches.length > 0 ? exactMatches : matches;
    const distinctIds = new Set(pool.map((m) => `${m.source}:${m.id}`));
    if (exactMatches.length === 0 && distinctIds.size > 1) {
      const sample = Array.from(distinctIds).slice(0, 5).join(", ");
      throw new Error(
        `Ambiguous conversation prefix "${id}" matched ${distinctIds.size} sessions (${sample}). Please provide a longer ID.`
      );
    }

    pool.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const chosen = pool[0]!;
    return this.parseBySource(chosen.source, chosen.id, chosen.filePath, chosen.extra);
  }

  /**
   * List recent sessions across one or all local harnesses, optionally prioritizing or filtering by repoPath.
   */
  listRecentSessions(options: {
    sourceHarness?: "auto" | SessionSourceKind;
    repoPath?: string;
    limit?: number;
  } = {}): SessionSummaryItem[] {
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
    const normalizedRepo = options.repoPath
      ? normalizePathSafe(options.repoPath)
      : undefined;
    const filterSource = options.sourceHarness ?? "auto";

    const candidates: Array<{
      source: Exclude<SessionSourceKind, "cross-acp">;
      id: string;
      filePath: string;
      mtimeMs: number;
      extra?: {
        agyRoot?: string;
        codexTitle?: string;
        codexCwd?: string;
        t3ThreadId?: string;
      };
    }> = [];

    if (filterSource === "auto" || filterSource === "agy") {
      candidates.push(...this.discoverRecentAgyCandidates(limit * 4));
    }
    if (filterSource === "auto" || filterSource === "claude") {
      candidates.push(...this.discoverRecentClaudeCandidates(limit * 4));
    }
    if (filterSource === "auto" || filterSource === "codex") {
      candidates.push(...this.discoverRecentCodexCandidates(limit * 4));
    }
    if (filterSource === "auto" || filterSource === "pi") {
      candidates.push(...this.discoverRecentPiCandidates(limit * 4));
    }
    if (filterSource === "t3") {
      candidates.push(...this.discoverRecentT3Candidates(limit * 4));
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const summaries: SessionSummaryItem[] = [];
    const seen = new Set<string>();

    // Include cross-acp workers if requested
    if (this.store && (filterSource === "auto" || filterSource === "cross-acp")) {
      const workers = this.store.listWorkers({
        includeAll: true,
        repoPath: options.repoPath,
      });
      for (const w of workers.slice(0, limit)) {
        const parsed = this.readCrossAcpWorker(w.agentId);
        if (!parsed || parsed.turns.length === 0) continue;
        summaries.push({
          conversationId: parsed.conversationId,
          source: "cross-acp",
          title: parsed.title,
          cwd: parsed.cwd,
          updatedAt: parsed.updatedAt,
          turnCount: parsed.turns.length,
          lastQueryPreview: truncateOneLine(parsed.turns.at(-1)?.userText ?? "", 100),
          transcriptPath: parsed.transcriptPath,
        });
      }
    }

    for (const c of candidates) {
      if (summaries.length >= limit * 3) break;
      const dedupeKey = `${c.source}:${c.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      try {
        const parsed = this.parseBySource(c.source, c.id, c.filePath, c.extra);
        if (parsed.turns.length === 0) continue;
        summaries.push({
          conversationId: parsed.conversationId,
          source: parsed.source,
          title: parsed.title,
          cwd: parsed.cwd,
          updatedAt: parsed.updatedAt,
          turnCount: parsed.turns.length,
          lastQueryPreview: truncateOneLine(parsed.turns.at(-1)?.userText ?? "", 100),
          transcriptPath: parsed.transcriptPath,
        });
      } catch {
        // Skip unreadable or empty transcripts
      }
    }

    // Sort: if repoPath provided, sessions matching repoPath come first, then by updatedAt DESC
    summaries.sort((a, b) => {
      if (normalizedRepo) {
        const aMatch = matchesRepo(a.cwd, normalizedRepo) ? 1 : 0;
        const bMatch = matchesRepo(b.cwd, normalizedRepo) ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    return summaries.slice(0, limit);
  }

  private parseBySource(
    source: Exclude<SessionSourceKind, "cross-acp">,
    id: string,
    filePath: string,
    extra?: {
      agyRoot?: string;
      codexTitle?: string;
      codexCwd?: string;
      t3ThreadId?: string;
    }
  ): ParsedSession {
    switch (source) {
      case "agy":
        return this.parseAgyTranscript(id, filePath, extra?.agyRoot);
      case "claude":
        return this.parseClaudeTranscript(id, filePath);
      case "codex":
        return this.parseCodexTranscript(id, filePath, extra);
      case "pi":
        return this.parsePiTranscript(id, filePath);
      case "t3":
        return this.parseT3Thread(extra?.t3ThreadId ?? id, filePath);
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Antigravity (agy / Antigravity Desktop / IDE / ACP)
  // ---------------------------------------------------------------------------

  private getAgyRoots(): string[] {
    const configured = this.env.ANTIGRAVITY_DATA_DIR?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const geminiHome = this.env.GEMINI_HOME?.trim()
      ? expandHome(this.env.GEMINI_HOME.trim(), this.homeDir)
      : path.join(this.homeDir, ".gemini");

    const defaults = [
      path.join(geminiHome, "antigravity"),
      path.join(geminiHome, "antigravity-cli"),
      path.join(geminiHome, "antigravity-acp"),
      path.join(geminiHome, "antigravity-ide"),
      path.join(this.homeDir, ".config", "antigravity"),
    ];

    const roots = configured && configured.length > 0 ? configured : defaults;
    const unique = new Set<string>();
    for (const r of roots) {
      const resolved = path.resolve(expandHome(r, this.homeDir));
      if (isDirSafe(resolved)) {
        unique.add(resolved);
      }
    }
    return [...unique];
  }

  private findAgyMatches(idOrPrefix: string) {
    const out: Array<{
      source: "agy";
      id: string;
      filePath: string;
      mtimeMs: number;
      extra: { agyRoot: string };
    }> = [];

    for (const root of this.getAgyRoots()) {
      const brainDir = path.join(root, "brain");
      if (!isDirSafe(brainDir)) continue;

      const exactFile = path.join(
        brainDir,
        idOrPrefix,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      const exactStat = statFileSafe(exactFile);
      if (exactStat) {
        out.push({
          source: "agy",
          id: idOrPrefix,
          filePath: exactFile,
          mtimeMs: exactStat.mtimeMs,
          extra: { agyRoot: root },
        });
        continue;
      }

      // Prefix scan
      for (const entry of readDirSafe(brainDir)) {
        if (!entry.toLowerCase().startsWith(idOrPrefix.toLowerCase())) continue;
        const candidate = path.join(
          brainDir,
          entry,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        const st = statFileSafe(candidate);
        if (st) {
          out.push({
            source: "agy",
            id: entry,
            filePath: candidate,
            mtimeMs: st.mtimeMs,
            extra: { agyRoot: root },
          });
        }
      }
    }
    return out;
  }

  private discoverRecentAgyCandidates(maxCount: number) {
    const items: Array<{
      source: "agy";
      id: string;
      filePath: string;
      mtimeMs: number;
      extra: { agyRoot: string };
    }> = [];
    for (const root of this.getAgyRoots()) {
      const brainDir = path.join(root, "brain");
      if (!isDirSafe(brainDir)) continue;
      for (const entry of readDirSafe(brainDir)) {
        const candidate = path.join(
          brainDir,
          entry,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        const st = statFileSafe(candidate);
        if (st) {
          items.push({
            source: "agy",
            id: entry,
            filePath: candidate,
            mtimeMs: st.mtimeMs,
            extra: { agyRoot: root },
          });
        }
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, maxCount);
  }

  private parseAgyTranscript(
    conversationId: string,
    transcriptPath: string,
    agyRoot?: string
  ): ParsedSession {
    const stat = fs.statSync(transcriptPath);
    const raw = fs.readFileSync(transcriptPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);

    // Lazy loader for transcript_full.jsonl when USER_INPUT or PLANNER_RESPONSE was truncated
    let fullByStepIndex: Map<number, Record<string, unknown>> | null = null;
    const getFullStep = (stepIndex: number): Record<string, unknown> | undefined => {
      if (fullByStepIndex === null) {
        fullByStepIndex = new Map();
        const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
        if (statFileSafe(fullPath)) {
          try {
            const fullRaw = fs.readFileSync(fullPath, "utf8");
            for (const fLine of fullRaw.split("\n")) {
              const trimmed = fLine.trim();
              if (!trimmed) continue;
              // Fast pre-filter: only parse USER_INPUT and PLANNER_RESPONSE lines from full transcript
              if (
                !trimmed.includes('"USER_INPUT"') &&
                !trimmed.includes('"PLANNER_RESPONSE"')
              ) {
                continue;
              }
              try {
                const obj = JSON.parse(trimmed) as Record<string, unknown>;
                if (typeof obj.step_index === "number") {
                  fullByStepIndex.set(obj.step_index, obj);
                }
              } catch {
                // ignore malformed line
              }
            }
          } catch {
            // fallback to compact transcript
          }
        }
      }
      return fullByStepIndex.get(stepIndex);
    };

    const turns: ParsedTurn[] = [];
    let currentTurn: {
      userText: string;
      assistantParts: string[];
      createdAt?: string;
      filesModified: Set<string>;
      commandsRun: string[];
      startStep: number;
      endStep: number;
    } | null = null;

    let sessionModel: string | undefined;
    let firstCreatedAt: string | undefined;
    let lastCreatedAt: string | undefined;
    const observedFilePaths: string[] = [];

    const flushTurn = () => {
      if (!currentTurn) return;
      if (currentTurn.userText.trim().length > 0) {
        turns.push({
          index: turns.length + 1,
          userText: currentTurn.userText.trim(),
          assistantText: currentTurn.assistantParts.join("\n\n").trim(),
          createdAt: currentTurn.createdAt,
          filesModified: [...currentTurn.filesModified],
          commandsRun: currentTurn.commandsRun.slice(0, 15),
          stepRange: [currentTurn.startStep, currentTurn.endStep],
        });
      }
      currentTurn = null;
    };

    for (const line of lines) {
      let step: Record<string, unknown>;
      try {
        step = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const stepIndex = typeof step.step_index === "number" ? step.step_index : 0;
      const type = typeof step.type === "string" ? step.type : "";
      const source = typeof step.source === "string" ? step.source : "";
      const createdAt = typeof step.created_at === "string" ? step.created_at : undefined;
      if (createdAt) {
        firstCreatedAt ??= createdAt;
        lastCreatedAt = createdAt;
      }

      const truncatedFields = Array.isArray(step.truncated_fields)
        ? step.truncated_fields
        : [];
      if (
        (type === "USER_INPUT" || type === "PLANNER_RESPONSE") &&
        truncatedFields.includes("content")
      ) {
        const fullStep = getFullStep(stepIndex);
        if (fullStep && typeof fullStep.content === "string") {
          step = {
            ...step,
            content: fullStep.content.slice(0, MAX_STEP_FULL_LOOKUP_TEXT),
          };
        }
      }

      if (source === "USER_EXPLICIT" && type === "USER_INPUT") {
        flushTurn();
        const rawContent = typeof step.content === "string" ? step.content : "";
        const cleaned = cleanAgyUserInput(rawContent);
        currentTurn = {
          userText: cleaned,
          assistantParts: [],
          createdAt,
          filesModified: new Set<string>(),
          commandsRun: [],
          startStep: stepIndex,
          endStep: stepIndex,
        };
        continue;
      }

      if (!currentTurn) continue;
      currentTurn.endStep = stepIndex;

      if (type === "PLANNER_RESPONSE") {
        if (typeof step.model === "string" && step.model.trim()) {
          sessionModel = step.model.trim();
        }
        if (typeof step.content === "string" && step.content.trim()) {
          currentTurn.assistantParts.push(step.content.trim());
        }
        if (Array.isArray(step.tool_calls)) {
          for (const tc of step.tool_calls) {
            if (!tc || typeof tc !== "object") continue;
            const call = tc as { name?: unknown; args?: unknown };
            const toolName = typeof call.name === "string" ? call.name : "";
            const args = decodeAgyToolArgs(call.args);

            if (toolName === "edit_file" || toolName === "write_file") {
              const p =
                typeof args.Path === "string"
                  ? args.Path
                  : typeof args.path === "string"
                    ? args.path
                    : "";
              if (p) {
                currentTurn.filesModified.add(p);
                observedFilePaths.push(p);
              }
            } else if (toolName === "read_file") {
              const p = typeof args.Path === "string" ? args.Path : "";
              if (p && !p.includes("/.gemini/")) {
                observedFilePaths.push(p);
              }
            } else if (toolName === "run_command") {
              const cmd =
                typeof args.CommandLine === "string"
                  ? args.CommandLine
                  : typeof args.command === "string"
                    ? args.command
                    : "";
              if (cmd.trim()) {
                currentTurn.commandsRun.push(
                  truncateOneLine(cmd.trim(), MAX_COMMAND_SUMMARY_LEN)
                );
              }
            }
          }
        }
      }
    }
    flushTurn();

    const inferredRoot =
      agyRoot ??
      path.resolve(path.dirname(transcriptPath), "..", "..", "..", "..");
    const cwdFromDb = readAgyWorkspaceFromDb(inferredRoot, conversationId);
    const cwd = cwdFromDb ?? inferCommonRepoRoot(observedFilePaths);
    const title = deriveSessionTitle(turns[0]?.userText) ?? `AGY ${conversationId.slice(0, 8)}`;

    return {
      conversationId,
      source: "agy",
      title,
      cwd,
      model: sessionModel,
      transcriptPath,
      createdAt: firstCreatedAt,
      updatedAt: lastCreatedAt ?? stat.mtime.toISOString(),
      turns,
      nativeSessionId: conversationId,
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Claude Code (~/.claude/projects/<slug>/<sessionId>.jsonl)
  // ---------------------------------------------------------------------------

  private getClaudeProjectsDir(): string {
    const claudeHome = this.env.CLAUDE_CONFIG_DIR?.trim()
      ? expandHome(this.env.CLAUDE_CONFIG_DIR.trim(), this.homeDir)
      : path.join(this.homeDir, ".claude");
    return path.join(path.resolve(claudeHome), "projects");
  }

  private findClaudeMatches(idOrPrefix: string) {
    const projectsDir = this.getClaudeProjectsDir();
    if (!isDirSafe(projectsDir)) return [];
    const out: Array<{
      source: "claude";
      id: string;
      filePath: string;
      mtimeMs: number;
    }> = [];

    for (const proj of readDirSafe(projectsDir)) {
      const projDir = path.join(projectsDir, proj);
      if (!isDirSafe(projDir)) continue;
      for (const entry of readDirSafe(projDir)) {
        if (!entry.endsWith(".jsonl")) continue;
        const baseId = entry.slice(0, -".jsonl".length);
        if (!baseId.toLowerCase().startsWith(idOrPrefix.toLowerCase())) continue;
        const fullPath = path.join(projDir, entry);
        const st = statFileSafe(fullPath);
        if (st) {
          out.push({ source: "claude", id: baseId, filePath: fullPath, mtimeMs: st.mtimeMs });
        }
      }
    }
    return out;
  }

  private discoverRecentClaudeCandidates(maxCount: number) {
    const projectsDir = this.getClaudeProjectsDir();
    if (!isDirSafe(projectsDir)) return [];
    const items: Array<{
      source: "claude";
      id: string;
      filePath: string;
      mtimeMs: number;
    }> = [];

    for (const proj of readDirSafe(projectsDir)) {
      const projDir = path.join(projectsDir, proj);
      if (!isDirSafe(projDir)) continue;
      for (const entry of readDirSafe(projDir)) {
        if (!entry.endsWith(".jsonl")) continue;
        const fullPath = path.join(projDir, entry);
        const st = statFileSafe(fullPath);
        if (st) {
          items.push({
            source: "claude",
            id: entry.slice(0, -".jsonl".length),
            filePath: fullPath,
            mtimeMs: st.mtimeMs,
          });
        }
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, maxCount);
  }

  private parseClaudeTranscript(sessionId: string, transcriptPath: string): ParsedSession {
    const stat = fs.statSync(transcriptPath);
    const lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    let customTitle: string | undefined;
    let aiTitle: string | undefined;
    let cwd: string | undefined;
    let model: string | undefined;
    let firstCreatedAt: string | undefined;
    let lastCreatedAt: string | undefined;

    const turns: ParsedTurn[] = [];
    let currentTurn: {
      userText: string;
      assistantParts: string[];
      createdAt?: string;
      filesModified: Set<string>;
      commandsRun: string[];
    } | null = null;

    const flushTurn = () => {
      if (!currentTurn) return;
      if (currentTurn.userText.trim().length > 0) {
        turns.push({
          index: turns.length + 1,
          userText: currentTurn.userText.trim(),
          assistantText: currentTurn.assistantParts.join("\n\n").trim(),
          createdAt: currentTurn.createdAt,
          filesModified: [...currentTurn.filesModified],
          commandsRun: currentTurn.commandsRun.slice(0, 15),
        });
      }
      currentTurn = null;
    };

    for (const line of lines) {
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (
        rec.isSidechain === true ||
        rec.isMeta === true ||
        rec.isCompactSummary === true
      ) {
        continue;
      }

      if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) {
        cwd = rec.cwd.trim();
      }
      if (typeof rec.customTitle === "string" && rec.customTitle.trim()) {
        customTitle = rec.customTitle.trim();
      }
      if (typeof rec.aiTitle === "string" && rec.aiTitle.trim()) {
        aiTitle = rec.aiTitle.trim();
      }
      const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
      if (ts) {
        firstCreatedAt ??= ts;
        lastCreatedAt = ts;
      }

      const msg =
        rec.message && typeof rec.message === "object"
          ? (rec.message as Record<string, unknown>)
          : undefined;
      const msgModel = typeof msg?.model === "string" ? msg.model.trim() : "";
      if (msgModel && msgModel !== "<synthetic>") {
        model = msgModel;
      }

      if (rec.type === "user") {
        const rawText = extractContentBlocksText(msg?.content);
        const cleaned = cleanClaudeUserText(rawText);
        if (!cleaned) continue; // e.g. tool_result-only user message or local UI output
        flushTurn();
        currentTurn = {
          userText: cleaned,
          assistantParts: [],
          createdAt: ts,
          filesModified: new Set<string>(),
          commandsRun: [],
        };
        continue;
      }

      if (rec.type === "assistant" && currentTurn) {
        const text = extractContentBlocksText(msg?.content);
        if (text) {
          currentTurn.assistantParts.push(text);
        }
        if (Array.isArray(msg?.content)) {
          for (const block of msg.content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type !== "tool_use") continue;
            const name = typeof b.name === "string" ? b.name : "";
            const input =
              b.input && typeof b.input === "object"
                ? (b.input as Record<string, unknown>)
                : {};
            if (name === "Edit" || name === "Write" || name === "MultiEdit") {
              const fp = typeof input.file_path === "string" ? input.file_path : "";
              if (fp) currentTurn.filesModified.add(fp);
            } else if (name === "Bash") {
              const cmd = typeof input.command === "string" ? input.command : "";
              if (cmd.trim()) {
                currentTurn.commandsRun.push(
                  truncateOneLine(cmd.trim(), MAX_COMMAND_SUMMARY_LEN)
                );
              }
            }
          }
        }
      }
    }
    flushTurn();

    const title =
      customTitle ??
      aiTitle ??
      deriveSessionTitle(turns[0]?.userText) ??
      `Claude ${sessionId.slice(0, 8)}`;

    return {
      conversationId: sessionId,
      source: "claude",
      title,
      cwd,
      model,
      transcriptPath,
      createdAt: firstCreatedAt,
      updatedAt: lastCreatedAt ?? stat.mtime.toISOString(),
      turns,
      nativeSessionId: sessionId,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Codex (~/.codex/sessions/YYYY/MM/DD/rollout-*-<uuid>.jsonl)
  // ---------------------------------------------------------------------------

  private getCodexHome(): string {
    const raw = this.env.CODEX_HOME?.trim();
    return path.resolve(raw ? expandHome(raw, this.homeDir) : path.join(this.homeDir, ".codex"));
  }

  private readCodexThreadTitles(codexHome: string): Map<string, string> {
    const names = new Map<string, string>();
    const indexPath = path.join(codexHome, "session_index.jsonl");
    if (!statFileSafe(indexPath)) return names;
    try {
      const content = fs.readFileSync(indexPath, "utf8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as { id?: unknown; thread_name?: unknown };
          if (
            typeof obj.id === "string" &&
            typeof obj.thread_name === "string" &&
            obj.thread_name.trim()
          ) {
            names.set(obj.id, obj.thread_name.trim());
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return names;
  }

  private discoverRecentCodexCandidates(maxCount: number) {
    const codexHome = this.getCodexHome();
    const sessionsDir = path.join(codexHome, "sessions");
    if (!isDirSafe(sessionsDir)) return [];

    const titles = this.readCodexThreadTitles(codexHome);
    const items: Array<{
      source: "codex";
      id: string;
      filePath: string;
      mtimeMs: number;
      extra: { codexTitle?: string };
    }> = [];

    const years = readDirSafe(sessionsDir).sort().reverse();
    for (const year of years) {
      const yDir = path.join(sessionsDir, year);
      if (!isDirSafe(yDir)) continue;
      for (const month of readDirSafe(yDir).sort().reverse()) {
        const mDir = path.join(yDir, month);
        if (!isDirSafe(mDir)) continue;
        for (const day of readDirSafe(mDir).sort().reverse()) {
          const dDir = path.join(mDir, day);
          if (!isDirSafe(dDir)) continue;
          for (const entry of readDirSafe(dDir).sort().reverse()) {
            if (!entry.endsWith(".jsonl")) continue;
            const fullPath = path.join(dDir, entry);
            const st = statFileSafe(fullPath);
            if (!st) continue;
            const uuidMatch =
              /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]+)?\.jsonl$/i.exec(
                entry
              );
            const id = uuidMatch?.[1] ?? entry.slice(0, -".jsonl".length);
            items.push({
              source: "codex",
              id,
              filePath: fullPath,
              mtimeMs: st.mtimeMs,
              extra: { codexTitle: titles.get(id) },
            });
            if (items.length >= maxCount) return items;
          }
        }
      }
    }
    return items;
  }

  private findCodexMatches(idOrPrefix: string) {
    const all = this.discoverRecentCodexCandidates(500);
    return all.filter(
      (item) =>
        item.id.toLowerCase().startsWith(idOrPrefix.toLowerCase()) ||
        path.basename(item.filePath).toLowerCase().includes(idOrPrefix.toLowerCase())
    );
  }

  private parseCodexTranscript(
    fallbackId: string,
    transcriptPath: string,
    extra?: { codexTitle?: string; codexCwd?: string }
  ): ParsedSession {
    const stat = fs.statSync(transcriptPath);
    const lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    let sessionId = fallbackId;
    let cwd = extra?.codexCwd;
    let model: string | undefined;
    let firstCreatedAt: string | undefined;
    let lastCreatedAt: string | undefined;

    const turns: ParsedTurn[] = [];
    let currentTurn: {
      rawUserText: string;
      userText: string;
      assistantParts: string[];
      createdAt?: string;
      filesModified: Set<string>;
      commandsRun: string[];
    } | null = null;

    const flushTurn = () => {
      if (!currentTurn) return;
      if (currentTurn.userText.trim().length > 0) {
        turns.push({
          index: turns.length + 1,
          userText: currentTurn.userText.trim(),
          assistantText: currentTurn.assistantParts.join("\n\n").trim(),
          createdAt: currentTurn.createdAt,
          filesModified: [...currentTurn.filesModified],
          commandsRun: currentTurn.commandsRun.slice(0, 15),
        });
      }
      currentTurn = null;
    };

    const startOrDedupeUserTurn = (rawText: string, ts?: string) => {
      const cleaned = cleanCodexUserText(rawText);
      if (!cleaned) return;
      // Codex often emits both response_item(role=user) and event_msg(user_message) for the same turn
      if (
        currentTurn &&
        currentTurn.assistantParts.length === 0 &&
        (currentTurn.userText === cleaned ||
          currentTurn.rawUserText.includes(rawText.trim()) ||
          rawText.trim().includes(currentTurn.userText))
      ) {
        // Keep the cleaner/shorter canonical user_message text
        if (cleaned.length < currentTurn.userText.length) {
          currentTurn.userText = cleaned;
        }
        return;
      }
      flushTurn();
      currentTurn = {
        rawUserText: rawText.trim(),
        userText: cleaned,
        assistantParts: [],
        createdAt: ts,
        filesModified: new Set<string>(),
        commandsRun: [],
      };
    };

    for (const line of lines) {
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
      if (ts) {
        firstCreatedAt ??= ts;
        lastCreatedAt = ts;
      }

      const payload =
        rec.payload && typeof rec.payload === "object"
          ? (rec.payload as Record<string, unknown>)
          : undefined;

      if (rec.type === "session_meta" && payload) {
        const sid =
          typeof payload.id === "string"
            ? payload.id.trim()
            : typeof payload.session_id === "string"
              ? payload.session_id.trim()
              : "";
        if (sid) sessionId = sid;
        if (!cwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        continue;
      }

      if (rec.type === "turn_context" && payload) {
        if (typeof payload.model === "string" && payload.model.trim()) {
          model = payload.model.trim();
        }
        if (!cwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        continue;
      }

      if (rec.type === "event_msg" && payload?.type === "user_message") {
        const msg = typeof payload.message === "string" ? payload.message : "";
        startOrDedupeUserTurn(msg, ts);
        continue;
      }

      if (rec.type === "response_item" && payload) {
        if (payload.type === "message") {
          const role = typeof payload.role === "string" ? payload.role : "";
          const text = extractContentBlocksText(payload.content);
          if (role === "user") {
            startOrDedupeUserTurn(text, ts);
          } else if (role === "assistant" && text) {
            const turn = currentTurn as { assistantParts: string[] } | null;
            if (turn) turn.assistantParts.push(text);
          }
          continue;
        }

        const activeTurn = currentTurn as {
          filesModified: Set<string>;
          commandsRun: string[];
        } | null;
        if (
          (payload.type === "function_call" || payload.type === "custom_tool_call") &&
          activeTurn
        ) {
          const name = typeof payload.name === "string" ? payload.name : "";
          const rawArgs =
            typeof payload.arguments === "string"
              ? payload.arguments
              : typeof payload.input === "string"
                ? payload.input
                : "";
          if (name === "apply_patch" && rawArgs) {
            for (const m of rawArgs.matchAll(
              /\*\*\* (?:Update|Add|Delete) File:\s*([^\r\n]+)/g
            )) {
              if (m[1]?.trim()) activeTurn.filesModified.add(m[1].trim());
            }
          } else if (
            name === "shell" ||
            name === "exec_command" ||
            name === "shell_command"
          ) {
            const cmd = extractCodexShellCommand(rawArgs);
            if (cmd) {
              activeTurn.commandsRun.push(
                truncateOneLine(cmd, MAX_COMMAND_SUMMARY_LEN)
              );
            }
          }
        }
      }
    }
    flushTurn();

    const title =
      extra?.codexTitle ??
      deriveSessionTitle(turns[0]?.userText) ??
      `Codex ${sessionId.slice(0, 8)}`;

    return {
      conversationId: sessionId,
      source: "codex",
      title,
      cwd,
      model,
      transcriptPath,
      createdAt: firstCreatedAt,
      updatedAt: lastCreatedAt ?? stat.mtime.toISOString(),
      turns,
      nativeSessionId: sessionId,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Pi Coding Agent (~/.pi/agent/sessions/**/*.jsonl)
  // ---------------------------------------------------------------------------

  private getPiSessionsDir(): string {
    const sessionDir = this.env.PI_CODING_AGENT_SESSION_DIR?.trim();
    if (sessionDir) {
      return path.resolve(expandHome(sessionDir, this.homeDir));
    }
    const agentDir = this.env.PI_CODING_AGENT_DIR?.trim();
    const base = agentDir
      ? expandHome(agentDir, this.homeDir)
      : path.join(this.homeDir, ".pi", "agent");
    return path.resolve(base, "sessions");
  }

  private discoverRecentPiCandidates(maxCount: number) {
    const sessionsDir = this.getPiSessionsDir();
    if (!isDirSafe(sessionsDir)) return [];

    const items: Array<{
      source: "pi";
      id: string;
      filePath: string;
      mtimeMs: number;
    }> = [];

    for (const entry of readDirSafe(sessionsDir)) {
      const entryPath = path.join(sessionsDir, entry);
      const files: string[] = [];
      if (entry.endsWith(".jsonl") && statFileSafe(entryPath)) {
        files.push(entryPath);
      } else if (isDirSafe(entryPath)) {
        for (const sub of readDirSafe(entryPath)) {
          if (sub.endsWith(".jsonl")) {
            files.push(path.join(entryPath, sub));
          }
        }
      }

      for (const fp of files) {
        const st = statFileSafe(fp);
        if (!st) continue;
        const id = extractPiIdFromFileOrHeader(fp);
        items.push({ source: "pi", id, filePath: fp, mtimeMs: st.mtimeMs });
      }
    }

    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, maxCount);
  }

  private findPiMatches(idOrPrefix: string) {
    const all = this.discoverRecentPiCandidates(500);
    return all.filter(
      (item) =>
        item.id.toLowerCase().startsWith(idOrPrefix.toLowerCase()) ||
        path.basename(item.filePath).toLowerCase().includes(idOrPrefix.toLowerCase())
    );
  }

  private parsePiTranscript(fallbackId: string, transcriptPath: string): ParsedSession {
    const stat = fs.statSync(transcriptPath);
    const lines = fs
      .readFileSync(transcriptPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    const parsedRecords: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        parsedRecords.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore malformed line
      }
    }

    const header = parsedRecords.find((r) => r.type === "session");
    const sessionId =
      typeof header?.id === "string" && header.id.trim()
        ? header.id.trim()
        : fallbackId;
    const cwd =
      typeof header?.cwd === "string" && header.cwd.trim()
        ? header.cwd.trim()
        : undefined;

    let sessionTitle: string | undefined;
    for (const r of parsedRecords) {
      if (r.type === "session_info" && typeof r.name === "string") {
        sessionTitle = r.name.trim() || undefined;
      }
    }

    // Reconstruct active Pi branch from leaf -> root via id / parentId
    const nonHeader = parsedRecords.filter((r) => r.type !== "session");
    const activeEntries = resolveActivePiBranch(nonHeader);

    let model: string | undefined;
    let firstCreatedAt: string | undefined;
    let lastCreatedAt: string | undefined;
    const turns: ParsedTurn[] = [];

    let currentTurn: {
      userText: string;
      assistantParts: string[];
      createdAt?: string;
      filesModified: Set<string>;
      commandsRun: string[];
    } | null = null;

    const flushTurn = () => {
      if (!currentTurn) return;
      if (currentTurn.userText.trim().length > 0) {
        turns.push({
          index: turns.length + 1,
          userText: currentTurn.userText.trim(),
          assistantText: currentTurn.assistantParts.join("\n\n").trim(),
          createdAt: currentTurn.createdAt,
          filesModified: [...currentTurn.filesModified],
          commandsRun: currentTurn.commandsRun.slice(0, 15),
        });
      }
      currentTurn = null;
    };

    for (const rec of activeEntries) {
      const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
      if (ts) {
        firstCreatedAt ??= ts;
        lastCreatedAt = ts;
      }
      if (rec.type !== "message") continue;
      const msg =
        rec.message && typeof rec.message === "object"
          ? (rec.message as Record<string, unknown>)
          : undefined;
      if (!msg) continue;

      const role = typeof msg.role === "string" ? msg.role : "";
      if (role === "user") {
        const text = extractContentBlocksText(msg.content);
        if (!text) continue;
        flushTurn();
        currentTurn = {
          userText: text,
          assistantParts: [],
          createdAt: ts,
          filesModified: new Set<string>(),
          commandsRun: [],
        };
      } else if (role === "assistant" && currentTurn) {
        if (typeof msg.model === "string" && msg.model.trim()) {
          const prov = typeof msg.provider === "string" ? `${msg.provider}/` : "";
          model = `${prov}${msg.model.trim()}`;
        }
        const text = extractContentBlocksText(msg.content);
        if (text) {
          currentTurn.assistantParts.push(text);
        }
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!part || typeof part !== "object") continue;
            const p = part as Record<string, unknown>;
            if (p.type !== "toolCall") continue;
            const toolName = typeof p.name === "string" ? p.name : "";
            const args =
              p.arguments && typeof p.arguments === "object"
                ? (p.arguments as Record<string, unknown>)
                : {};
            if (toolName === "edit" || toolName === "write") {
              const fp = typeof args.path === "string" ? args.path : "";
              if (fp) currentTurn.filesModified.add(fp);
            } else if (toolName === "bash" || toolName === "powershell") {
              const cmd = typeof args.command === "string" ? args.command : "";
              if (cmd.trim()) {
                currentTurn.commandsRun.push(
                  truncateOneLine(cmd.trim(), MAX_COMMAND_SUMMARY_LEN)
                );
              }
            }
          }
        }
      }
    }
    flushTurn();

    const title =
      sessionTitle ??
      deriveSessionTitle(turns[0]?.userText) ??
      `Pi ${sessionId.slice(0, 8)}`;

    return {
      conversationId: sessionId,
      source: "pi",
      title,
      cwd,
      model,
      transcriptPath,
      createdAt: firstCreatedAt,
      updatedAt: lastCreatedAt ?? stat.mtime.toISOString(),
      turns,
      nativeSessionId: transcriptPath,
    };
  }

  // ---------------------------------------------------------------------------
  // 5. T3 Code (~/.t3/userdata/statev2.sqlite)
  // ---------------------------------------------------------------------------

  private getT3StateDbPaths(): string[] {
    const candidates: string[] = [];

    const configuredDb = this.env.T3_STATE_DB?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (configuredDb && configuredDb.length > 0) {
      candidates.push(...configuredDb);
    }

    const configuredDirs = this.env.T3_DATA_DIR?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (configuredDirs && configuredDirs.length > 0) {
      for (const dir of configuredDirs) {
        const expanded = path.resolve(expandHome(dir, this.homeDir));
        candidates.push(path.join(expanded, "statev2.sqlite"));
        candidates.push(path.join(expanded, "userdata", "statev2.sqlite"));
      }
    }

    if (candidates.length === 0) {
      candidates.push(
        path.join(this.homeDir, ".t3", "userdata", "statev2.sqlite")
      );
    }

    const unique = new Set<string>();
    for (const c of candidates) {
      const resolved = path.resolve(expandHome(c, this.homeDir));
      if (statFileSafe(resolved)) {
        unique.add(resolved);
      }
    }
    return [...unique];
  }

  private findT3Matches(idOrPrefix: string) {
    const out: Array<{
      source: "t3";
      id: string;
      filePath: string;
      mtimeMs: number;
      extra: { t3ThreadId: string };
    }> = [];
    const queryLower = idOrPrefix.toLowerCase();
    const prefixPattern = `${queryLower}%`;

    for (const dbPath of this.getT3StateDbPaths()) {
      const st = statFileSafe(dbPath);
      if (!st) continue;

      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const seen = new Set<string>();

        // 1. Match by T3 thread_id (exact or prefix)
        const threadRows = db
          .prepare(
            `SELECT thread_id, updated_at
             FROM orchestration_v2_projection_threads
             WHERE lower(thread_id) = ? OR lower(thread_id) LIKE ?
             ORDER BY updated_at DESC
             LIMIT 25`
          )
          .all(queryLower, prefixPattern) as Array<{
          thread_id?: unknown;
          updated_at?: unknown;
        }>;

        for (const row of threadRows) {
          if (typeof row.thread_id !== "string" || !row.thread_id) continue;
          if (seen.has(row.thread_id)) continue;
          seen.add(row.thread_id);
          const parsedMtime =
            typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
          out.push({
            source: "t3",
            id: row.thread_id,
            filePath: dbPath,
            mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : st.mtimeMs,
            extra: { t3ThreadId: row.thread_id },
          });
        }

        // 2. Match by underlying provider native session ID (e.g. AGY ACP nativeId)
        try {
          const nativeRows = db
            .prepare(
              `SELECT pt.thread_id, COALESCE(t.updated_at, pt.updated_at) AS updated_at
               FROM orchestration_v2_projection_provider_threads pt
               LEFT JOIN orchestration_v2_projection_threads t
                 ON t.thread_id = pt.thread_id
               WHERE json_valid(pt.payload_json)
                 AND (
                   lower(COALESCE(json_extract(pt.payload_json, '$.nativeThreadRef.nativeId'), '')) = ?
                   OR lower(COALESCE(json_extract(pt.payload_json, '$.nativeThreadRef.nativeId'), '')) LIKE ?
                 )
               ORDER BY updated_at DESC
               LIMIT 25`
            )
            .all(queryLower, prefixPattern) as Array<{
            thread_id?: unknown;
            updated_at?: unknown;
          }>;

          for (const row of nativeRows) {
            if (typeof row.thread_id !== "string" || !row.thread_id) continue;
            if (seen.has(row.thread_id)) continue;
            seen.add(row.thread_id);
            const parsedMtime =
              typeof row.updated_at === "string"
                ? Date.parse(row.updated_at)
                : NaN;
            out.push({
              source: "t3",
              id: row.thread_id,
              filePath: dbPath,
              mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : st.mtimeMs,
              extra: { t3ThreadId: row.thread_id },
            });
          }
        } catch {
          // provider_threads table or json_extract may not exist in older schemas
        }
      } catch {
        // Skip unreadable or non-T3 SQLite database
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

  private discoverRecentT3Candidates(maxCount: number) {
    const items: Array<{
      source: "t3";
      id: string;
      filePath: string;
      mtimeMs: number;
      extra: { t3ThreadId: string };
    }> = [];

    for (const dbPath of this.getT3StateDbPaths()) {
      const st = statFileSafe(dbPath);
      if (!st) continue;

      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db
          .prepare(
            `SELECT t.thread_id, t.updated_at
             FROM orchestration_v2_projection_threads t
             WHERE t.deleted_at IS NULL
               AND (
                 NOT json_valid(t.payload_json)
                 OR COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
               )
               AND EXISTS (
                 SELECT 1
                 FROM orchestration_v2_projection_messages m
                 WHERE m.thread_id = t.thread_id
                   AND m.role = 'user'
               )
             ORDER BY t.updated_at DESC
             LIMIT ?`
          )
          .all(maxCount) as Array<{
          thread_id?: unknown;
          updated_at?: unknown;
        }>;

        for (const row of rows) {
          if (typeof row.thread_id !== "string" || !row.thread_id) continue;
          const parsedMtime =
            typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
          items.push({
            source: "t3",
            id: row.thread_id,
            filePath: dbPath,
            mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : st.mtimeMs,
            extra: { t3ThreadId: row.thread_id },
          });
        }
      } catch {
        // Skip unreadable or non-T3 SQLite database
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, maxCount);
  }

  private parseT3Thread(threadId: string, dbPath: string): ParsedSession {
    const st = fs.statSync(dbPath);
    const db = new DatabaseSync(dbPath, { readOnly: true });

    try {
      const threadRow = db
        .prepare(
          `SELECT t.thread_id, t.title, t.default_provider, t.created_at, t.updated_at,
                  t.payload_json, p.workspace_root
           FROM orchestration_v2_projection_threads t
           LEFT JOIN projection_projects p
             ON p.project_id = t.project_id
           WHERE t.thread_id = ?
           LIMIT 1`
        )
        .get(threadId) as
        | {
            thread_id?: unknown;
            title?: unknown;
            default_provider?: unknown;
            created_at?: unknown;
            updated_at?: unknown;
            payload_json?: unknown;
            workspace_root?: unknown;
          }
        | undefined;

      if (!threadRow) {
        throw new Error(`T3 Code thread "${threadId}" was not found in ${dbPath}.`);
      }

      let cwd: string | undefined;
      if (typeof threadRow.payload_json === "string") {
        const parsedThreadPayload = tryParseJsonObject(threadRow.payload_json);
        if (
          typeof parsedThreadPayload?.worktreePath === "string" &&
          parsedThreadPayload.worktreePath.trim()
        ) {
          cwd = parsedThreadPayload.worktreePath.trim();
        }
      }
      if (!cwd && typeof threadRow.workspace_root === "string" && threadRow.workspace_root.trim()) {
        cwd = threadRow.workspace_root.trim();
      }

      let provider =
        typeof threadRow.default_provider === "string" && threadRow.default_provider.trim()
          ? threadRow.default_provider.trim()
          : undefined;
      let model: string | undefined;

      try {
        const sessionRow = db
          .prepare(
            `SELECT provider, model, payload_json
             FROM orchestration_v2_projection_provider_sessions
             WHERE thread_id = ?
             ORDER BY updated_at DESC
             LIMIT 1`
          )
          .get(threadId) as
          | { provider?: unknown; model?: unknown; payload_json?: unknown }
          | undefined;
        if (sessionRow) {
          if (typeof sessionRow.provider === "string" && sessionRow.provider.trim()) {
            provider = sessionRow.provider.trim();
          }
          if (typeof sessionRow.model === "string" && sessionRow.model.trim()) {
            model = sessionRow.model.trim();
          }
          if (!cwd && typeof sessionRow.payload_json === "string") {
            const parsedSessionPayload = tryParseJsonObject(sessionRow.payload_json);
            if (
              typeof parsedSessionPayload?.cwd === "string" &&
              parsedSessionPayload.cwd.trim()
            ) {
              cwd = parsedSessionPayload.cwd.trim();
            }
          }
        }
      } catch {
        // Optional metadata table
      }

      let nativeSessionId: string | undefined;
      try {
        const ptRow = db
          .prepare(
            `SELECT payload_json
             FROM orchestration_v2_projection_provider_threads
             WHERE thread_id = ?
             ORDER BY updated_at DESC
             LIMIT 1`
          )
          .get(threadId) as { payload_json?: unknown } | undefined;
        if (typeof ptRow?.payload_json === "string") {
          const parsedPt = tryParseJsonObject(ptRow.payload_json);
          const nativeRef = parsedPt?.nativeThreadRef as
            | Record<string, unknown>
            | undefined;
          if (typeof nativeRef?.nativeId === "string" && nativeRef.nativeId.trim()) {
            nativeSessionId = nativeRef.nativeId.trim();
          }
        }
      } catch {
        // Optional metadata table
      }

      // Load turn items (file changes & commands) indexed by run_id
      const filesByRunId = new Map<string, Set<string>>();
      const commandsByRunId = new Map<string, string[]>();
      try {
        const itemRows = db
          .prepare(
            `SELECT turn_item_id, run_id, type, payload_json
             FROM orchestration_v2_projection_turn_items
             WHERE thread_id = ?
               AND type IN ('file_change', 'command_execution')
             ORDER BY ordinal ASC, rowid ASC`
          )
          .all(threadId) as Array<{
          turn_item_id?: unknown;
          run_id?: unknown;
          type?: unknown;
          payload_json?: unknown;
        }>;

        for (const item of itemRows) {
          const runId = typeof item.run_id === "string" ? item.run_id : "";
          const itemId =
            typeof item.turn_item_id === "string" ? item.turn_item_id : "";
          if (!runId || typeof item.payload_json !== "string") continue;
          const payload = tryParseJsonObject(item.payload_json);
          if (!payload) continue;

          if (item.type === "file_change") {
            const fileName =
              typeof payload.fileName === "string"
                ? payload.fileName.trim()
                : typeof payload.path === "string"
                  ? payload.path.trim()
                  : "";
            if (fileName) {
              let set = filesByRunId.get(runId);
              if (!set) {
                set = new Set<string>();
                filesByRunId.set(runId, set);
              }
              set.add(fileName);
            }
          } else if (item.type === "command_execution") {
            if (itemId.includes("workspace-preparation")) continue;
            const cmd =
              typeof payload.input === "string"
                ? payload.input.trim()
                : typeof payload.command === "string"
                  ? payload.command.trim()
                  : "";
            if (cmd) {
              let list = commandsByRunId.get(runId);
              if (!list) {
                list = [];
                commandsByRunId.set(runId, list);
              }
              list.push(truncateOneLine(cmd, MAX_COMMAND_SUMMARY_LEN));
            }
          }
        }
      } catch {
        // Optional turn items table
      }

      // Load messages ordered chronologically
      const msgRows = db
        .prepare(
          `SELECT role, run_id, created_at, payload_json, search_text
           FROM orchestration_v2_projection_messages
           WHERE thread_id = ?
             AND role IN ('user', 'assistant')
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(threadId) as Array<{
        role?: unknown;
        run_id?: unknown;
        created_at?: unknown;
        payload_json?: unknown;
        search_text?: unknown;
      }>;

      const turns: ParsedTurn[] = [];
      let currentTurn: {
        userParts: string[];
        assistantParts: string[];
        createdAt?: string;
        runIds: Set<string>;
        primaryRunId?: string;
      } | null = null;

      const flushTurn = () => {
        if (!currentTurn) return;
        const userText = currentTurn.userParts.join("\n\n").trim();
        if (userText.length > 0) {
          const filesModified = new Set<string>();
          const commandsRun: string[] = [];
          for (const rid of currentTurn.runIds) {
            const runFiles = filesByRunId.get(rid);
            if (runFiles) {
              for (const f of runFiles) filesModified.add(f);
            }
            const runCmds = commandsByRunId.get(rid);
            if (runCmds) {
              commandsRun.push(...runCmds);
            }
          }
          turns.push({
            index: turns.length + 1,
            userText,
            assistantText: currentTurn.assistantParts.join("\n\n").trim(),
            createdAt: currentTurn.createdAt,
            filesModified: [...filesModified],
            commandsRun: commandsRun.slice(0, 15),
          });
        }
        currentTurn = null;
      };

      for (const msg of msgRows) {
        const role = typeof msg.role === "string" ? msg.role : "";
        const runId = typeof msg.run_id === "string" ? msg.run_id : undefined;
        const createdAt =
          typeof msg.created_at === "string" ? msg.created_at : undefined;
        const payload =
          typeof msg.payload_json === "string"
            ? tryParseJsonObject(msg.payload_json)
            : undefined;
        const rawText =
          typeof payload?.text === "string"
            ? payload.text
            : typeof msg.search_text === "string"
              ? msg.search_text
              : "";
        const text = rawText.trim();
        if (!text) continue;

        if (role === "user") {
          // If a user queued/steered another message into the same active run before
          // any assistant output was emitted, merge it into the same turn.
          if (
            currentTurn &&
            currentTurn.assistantParts.length === 0 &&
            runId &&
            currentTurn.primaryRunId === runId
          ) {
            currentTurn.userParts.push(text);
          } else {
            flushTurn();
            currentTurn = {
              userParts: [text],
              assistantParts: [],
              createdAt,
              runIds: new Set(runId ? [runId] : []),
              primaryRunId: runId,
            };
          }
        } else if (role === "assistant") {
          if (!currentTurn) continue;
          currentTurn.assistantParts.push(text);
          if (runId) currentTurn.runIds.add(runId);
        }
      }
      flushTurn();

      const rawTitle =
        typeof threadRow.title === "string" && threadRow.title.trim()
          ? threadRow.title.trim()
          : undefined;
      const title =
        rawTitle ??
        deriveSessionTitle(turns[0]?.userText) ??
        `T3 Code thread ${threadId.slice(0, 8)}`;

      const createdAt =
        typeof threadRow.created_at === "string" ? threadRow.created_at : undefined;
      const updatedAt =
        typeof threadRow.updated_at === "string" && threadRow.updated_at.trim()
          ? threadRow.updated_at.trim()
          : st.mtime.toISOString();

      return {
        conversationId: threadId,
        source: "t3",
        title,
        cwd,
        model,
        transcriptPath: dbPath,
        createdAt,
        updatedAt,
        turns,
        nativeSessionId,
        provider,
      };
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 6. cross-acp internal worker (wkr_xxx)
  // ---------------------------------------------------------------------------

  private readCrossAcpWorker(agentId: string): ParsedSession | undefined {
    if (!this.store) return undefined;
    const worker = this.store.getWorker(agentId);
    if (!worker) return undefined;

    const { events } = this.store.readEvents(agentId);
    const turns: ParsedTurn[] = [];

    // Initial turn comes from worker.prompt; follow-up turns come from events or lastMessage
    const filesModified = new Set<string>();
    const commandsRun: string[] = [];
    const assistantMessages: string[] = [];

    for (const ev of events) {
      if (ev.type === "assistant_message" && typeof ev.data.text === "string") {
        assistantMessages.push(ev.data.text);
      } else if (ev.type === "tool_call_started") {
        const title = typeof ev.data.title === "string" ? ev.data.title : "";
        if (title) commandsRun.push(truncateOneLine(title, MAX_COMMAND_SUMMARY_LEN));
      } else if (ev.type === "permission_requested") {
        if (Array.isArray(ev.data.paths)) {
          for (const p of ev.data.paths) {
            if (typeof p === "string") filesModified.add(p);
          }
        }
        if (typeof ev.data.command === "string" && ev.data.command.trim()) {
          commandsRun.push(
            truncateOneLine(ev.data.command.trim(), MAX_COMMAND_SUMMARY_LEN)
          );
        }
      }
    }

    if (assistantMessages.length <= 1) {
      turns.push({
        index: 1,
        userText: worker.prompt,
        assistantText: assistantMessages[0] ?? worker.lastMessage ?? "",
        createdAt: worker.createdAt,
        filesModified: [...filesModified],
        commandsRun: commandsRun.slice(0, 15),
      });
    } else {
      turns.push({
        index: 1,
        userText: worker.prompt,
        assistantText: assistantMessages[0] ?? "",
        createdAt: worker.createdAt,
        filesModified: [...filesModified],
        commandsRun: commandsRun.slice(0, 15),
      });
      for (let i = 1; i < assistantMessages.length; i++) {
        turns.push({
          index: i + 1,
          userText: `(Follow-up turn #${i + 1})`,
          assistantText: assistantMessages[i] ?? "",
          filesModified: [],
          commandsRun: [],
        });
      }
    }

    return {
      conversationId: worker.agentId,
      source: "cross-acp",
      title: `[${worker.provider}] ${worker.role}`,
      cwd: worker.workingDir,
      model: worker.model,
      transcriptPath: `cross-acp://${worker.agentId}`,
      createdAt: worker.createdAt,
      updatedAt: worker.updatedAt,
      turns,
      nativeSessionId: worker.providerSessionId,
      provider: worker.provider,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function inferSourceFromPath(
  filePath: string,
  hint: "auto" | SessionSourceKind
): Exclude<SessionSourceKind, "cross-acp"> {
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.includes("/.system_generated/logs/transcript")) return "agy";
  if (hint !== "auto" && hint !== "cross-acp" && hint !== "t3") return hint;
  if (normalized.includes("/.claude/")) return "claude";
  if (normalized.includes("/.codex/") || path.basename(normalized).startsWith("rollout-")) {
    return "codex";
  }
  if (normalized.includes("/.pi/")) return "pi";
  return "agy";
}

function cleanAgyUserInput(raw: string): string {
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  const base = reqMatch?.[1] !== undefined ? reqMatch[1] : raw;
  return base
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .trim();
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return undefined;
}

function decodeAgyToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      try {
        out[k] = JSON.parse(v);
      } catch {
        out[k] = v;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

function cleanClaudeUserText(raw: string): string {
  let text = raw
    .replace(
      /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|task-notification)>[\s\S]*?<\/\1>/g,
      ""
    )
    .trim();
  if (!text || /^\[Request interrupted by user/i.test(text)) {
    return "";
  }
  const cmdName = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim();
  const cmdArgs = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  if (cmdName) {
    return cmdArgs ? `${cmdName} ${cmdArgs}` : cmdName;
  }
  text = text.replace(/<command-(?:name|message|args)>[\s\S]*?<\/command-(?:name|message|args)>/g, "").trim();
  return text;
}

function cleanCodexUserText(raw: string): string {
  let text = raw.trim();
  if (!text) return "";
  const requestMarker = "## My request for Codex:";
  const markerIdx = text.lastIndexOf(requestMarker);
  if (markerIdx >= 0) {
    return text.slice(markerIdx + requestMarker.length).trim();
  }
  text = text.replace(
    /^(?:\s*<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|permissions instructions|collaboration_mode|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*)+/gi,
    ""
  );
  text = text.replace(/^#\s*AGENTS\.md instructions[^\n]*\n(?:<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*)?/i, "");
  return text.trim();
}

function extractCodexShellCommand(rawArgs: string): string {
  if (!rawArgs) return "";
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    if (typeof parsed.cmd === "string") return parsed.cmd.trim();
    if (typeof parsed.command === "string") return parsed.command.trim();
    if (Array.isArray(parsed.command)) {
      return parsed.command.map((x) => String(x)).join(" ").trim();
    }
  } catch {
    // ignore
  }
  return "";
}

function extractContentBlocksText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    if (
      (b.type === "text" || b.type === "input_text" || b.type === "output_text") &&
      typeof b.text === "string" &&
      b.text.trim()
    ) {
      parts.push(b.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function resolveActivePiBranch(
  entries: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const leaf = entries.at(-1);
  if (!leaf || typeof leaf.id !== "string") return entries;
  const byId = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    if (typeof e.id === "string") byId.set(e.id, e);
  }
  const branch: Array<Record<string, unknown>> = [];
  let cur: Record<string, unknown> | undefined = leaf;
  while (cur && branch.length < entries.length) {
    branch.push(cur);
    cur = typeof cur.parentId === "string" ? byId.get(cur.parentId) : undefined;
  }
  return branch.reverse();
}

function extractPiIdFromFileOrHeader(filePath: string): string {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(1024);
      const bytes = fs.readSync(fd, buf, 0, 1024, 0);
      const firstLine = buf.toString("utf8", 0, bytes).split("\n")[0]?.trim();
      if (firstLine) {
        const obj = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
        if (obj.type === "session" && typeof obj.id === "string" && obj.id.trim()) {
          return obj.id.trim();
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // fallback to filename
  }
  const base = path.basename(filePath, ".jsonl");
  const idx = base.lastIndexOf("_");
  return idx >= 0 ? base.slice(idx + 1) : base;
}

/**
 * Read workspace URI from Antigravity's SQLite session store (`conversations/<id>.db`),
 * matching t3code's `AntigravitySessionFiles.ts` read-only protobuf decoding.
 */
function readAgyWorkspaceFromDb(agyRoot: string, sessionId: string): string | undefined {
  const dbPath = path.join(agyRoot, "conversations", `${sessionId}.db`);
  if (!statFileSafe(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    const row = db
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE length(data) <= 1048576 LIMIT 1")
      .get() as { data?: Uint8Array } | undefined;
    if (!row?.data || !(row.data instanceof Uint8Array)) return undefined;
    const uris = decodeProtoWorkspaceUris(row.data);
    for (const uri of uris) {
      if (uri.startsWith("file://")) {
        try {
          return fileURLToPath(uri);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
  return undefined;
}

function decodeProtoWorkspaceUris(bytes: Uint8Array): string[] {
  const uris: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (const [field, val] of iterLengthDelimitedProtoFields(bytes)) {
    if (field === 1) {
      for (const [subField, subVal] of iterLengthDelimitedProtoFields(val)) {
        if (subField === 1) {
          const text = decoder.decode(subVal).trim();
          if (text) uris.push(text);
        }
      }
    } else if (field === 7) {
      const text = decoder.decode(val).trim();
      if (text) uris.push(text);
    }
  }
  return uris;
}

function iterLengthDelimitedProtoFields(
  bytes: Uint8Array
): Array<[number, Uint8Array]> {
  const out: Array<[number, Uint8Array]> = [];
  let offset = 0;
  const readVarint = (): number => {
    let val = 0;
    let shift = 0;
    while (offset < bytes.length && shift < 53) {
      const b = bytes[offset++]!;
      val += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return val;
      shift += 7;
    }
    throw new Error("Truncated varint");
  };
  try {
    while (offset < bytes.length) {
      const key = readVarint();
      const wire = key & 0x07;
      const field = Math.floor(key / 8);
      if (wire === 0) {
        readVarint();
      } else if (wire === 1) {
        offset += 8;
      } else if (wire === 5) {
        offset += 4;
      } else if (wire === 2) {
        const len = readVarint();
        if (len < 0 || offset + len > bytes.length) break;
        out.push([field, bytes.subarray(offset, offset + len)]);
        offset += len;
      } else {
        break;
      }
    }
  } catch {
    // Return fields decoded so far
  }
  return out;
}

function inferCommonRepoRoot(filePaths: string[]): string | undefined {
  for (const fp of filePaths) {
    if (!path.isAbsolute(fp)) continue;
    let cur = path.dirname(fp);
    for (let depth = 0; depth < 8; depth++) {
      if (fs.existsSync(path.join(cur, ".git"))) {
        return cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return undefined;
}

function deriveSessionTitle(firstUserText: string | undefined): string | undefined {
  if (!firstUserText) return undefined;
  const firstLine = firstUserText
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return undefined;
  return truncateOneLine(firstLine, 80);
}

export function truncateOneLine(text: string, maxLen: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, Math.max(1, maxLen - 1))}…`;
}

function expandHome(p: string, homeDir: string): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function isDirSafe(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function statFileSafe(filePath: string): fs.Stats | undefined {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
}

function readDirSafe(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function normalizePathSafe(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

function matchesRepo(cwd: string | undefined, normalizedRepo: string): boolean {
  if (!cwd) return false;
  const normCwd = normalizePathSafe(cwd);
  return (
    normCwd === normalizedRepo ||
    normCwd.startsWith(`${normalizedRepo}${path.sep}`) ||
    normalizedRepo.startsWith(`${normCwd}${path.sep}`)
  );
}
