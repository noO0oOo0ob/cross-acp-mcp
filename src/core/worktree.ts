import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AppPaths } from "../daemon/config.js";

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
}

export interface WorktreeDiffResult {
  branch?: string;
  baseRef?: string;
  workingDir: string;
  statusShort: string;
  changedFiles: string[];
  stat: string;
  patch?: string;
}

async function runGit(
  cwd: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function slugifyRole(role: string): string {
  const cleaned = role
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "worker";
}

export class WorktreeManager {
  private readonly paths: AppPaths;

  constructor(paths: AppPaths) {
    this.paths = paths;
  }

  async resolveRepoRoot(repoPath: string): Promise<string> {
    const resolved = path.resolve(repoPath);
    const { stdout } = await runGit(resolved, [
      "rev-parse",
      "--show-toplevel",
    ]);
    return stdout.trim();
  }

  async createWorktree(
    repoPath: string,
    agentId: string,
    role: string,
    baseRef?: string
  ): Promise<WorktreeInfo> {
    const repoRoot = await this.resolveRepoRoot(repoPath);
    const resolvedBaseRef =
      baseRef ??
      (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();

    const repoHash = crypto
      .createHash("sha256")
      .update(repoRoot)
      .digest("hex")
      .slice(0, 12);

    const repoWorktreeRoot = path.join(this.paths.worktreesDir, repoHash);
    fs.mkdirSync(repoWorktreeRoot, { recursive: true });

    const shortId = agentId.replace(/^wkr_/, "").slice(0, 8);
    const branch = `cross-acp/${slugifyRole(role)}-${shortId}`;
    const worktreePath = path.join(repoWorktreeRoot, agentId);

    await runGit(repoRoot, [
      "worktree",
      "add",
      "-b",
      branch,
      worktreePath,
      resolvedBaseRef,
    ]);

    return {
      repoRoot,
      worktreePath,
      branch,
      baseRef: resolvedBaseRef,
    };
  }

  async inspectDiff(
    workingDir: string,
    options: {
      baseRef?: string;
      branch?: string;
      includePatch?: boolean;
    } = {}
  ): Promise<WorktreeDiffResult> {
    if (!fs.existsSync(workingDir)) {
      return {
        branch: options.branch,
        baseRef: options.baseRef,
        workingDir,
        statusShort: "",
        changedFiles: [],
        stat: "Working directory no longer exists.",
      };
    }

    const statusOut = (
      await runGit(workingDir, ["status", "--short"])
    ).stdout.trim();

    const diffTarget = options.baseRef ? [options.baseRef] : ["HEAD"];
    let stat = "";
    let patch: string | undefined;
    try {
      stat = (
        await runGit(workingDir, ["diff", "--stat", ...diffTarget])
      ).stdout.trim();
      if (options.includePatch) {
        patch = (
          await runGit(workingDir, ["diff", ...diffTarget])
        ).stdout.trim();
      }
    } catch {
      // Fallback when HEAD doesn't exist yet
      stat = (await runGit(workingDir, ["diff", "--stat"])).stdout.trim();
      if (options.includePatch) {
        patch = (await runGit(workingDir, ["diff"])).stdout.trim();
      }
    }

    const changedSet = new Set<string>();
    for (const line of statusOut.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const filePart = trimmed.slice(2).trim();
      if (filePart) changedSet.add(filePart);
    }
    try {
      const namesOut = (
        await runGit(workingDir, ["diff", "--name-only", ...diffTarget])
      ).stdout.trim();
      for (const name of namesOut.split("\n")) {
        if (name.trim()) changedSet.add(name.trim());
      }
    } catch {
      // ignore
    }

    return {
      branch: options.branch,
      baseRef: options.baseRef,
      workingDir,
      statusShort: statusOut,
      changedFiles: Array.from(changedSet).sort(),
      stat,
      ...(options.includePatch ? { patch: patch ?? "" } : {}),
    };
  }

  async cleanupWorktree(
    repoPath: string,
    worktreePath?: string,
    branch?: string,
    deleteBranch = false
  ): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
    let removedWorktree = false;
    let deletedBranch = false;

    const repoRoot = await this.resolveRepoRoot(repoPath).catch(() =>
      path.resolve(repoPath)
    );

    if (worktreePath && fs.existsSync(worktreePath)) {
      try {
        await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
        removedWorktree = true;
      } catch {
        fs.rmSync(worktreePath, { recursive: true, force: true });
        await runGit(repoRoot, ["worktree", "prune"]).catch(() => undefined);
        removedWorktree = true;
      }
    }

    if (deleteBranch && branch) {
      try {
        await runGit(repoRoot, ["branch", "-D", branch]);
        deletedBranch = true;
      } catch {
        deletedBranch = false;
      }
    }

    return { removedWorktree, deletedBranch };
  }
}
