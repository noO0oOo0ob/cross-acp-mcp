import { describe, expect, it } from "vitest";
import {
  extractPermissionContext,
  PolicyGate,
} from "../src/core/policy-gate.js";
import type { PolicyConfig } from "../src/types.js";

describe("PolicyGate", () => {
  const workDir = "/tmp/repo-worktree";

  it("enforces absolute hard redlines even in full-auto and with allow rules", () => {
    const policy: PolicyConfig = {
      rules: [
        {
          id: "allow-everything",
          action: "allow",
          commandRegex: ".*",
        },
      ],
    };
    const gate = new PolicyGate(policy);

    const rmRoot = gate.evaluate({
      provider: "codex",
      permission: "full-auto",
      workingDir: workDir,
      workspaceMode: "worktree",
      command: "rm -rf /",
      paths: [],
    });
    expect(rmRoot.action).toBe("deny");
    expect(rmRoot.isHardRedline).toBe(true);

    const forcePushMain = gate.evaluate({
      provider: "claude",
      permission: "full-auto",
      workingDir: workDir,
      workspaceMode: "worktree",
      command: "git push --force origin main",
      paths: [],
    });
    expect(forcePushMain.action).toBe("deny");
    expect(forcePushMain.isHardRedline).toBe(true);
  });

  it("applies policy.json rules by commandRegex, pathPrefixes, and provider with priority deny > ask_master > allow", () => {
    const policy: PolicyConfig = {
      rules: [
        {
          id: "allow-deploy-script",
          action: "allow",
          providers: ["codex"],
          commandRegex: "^pnpm deploy",
        },
        {
          id: "ask-deploy-prod",
          action: "ask_master",
          providers: ["codex"],
          commandRegex: "deploy.*prod",
        },
        {
          id: "deny-secrets-dir",
          action: "deny",
          pathPrefixes: ["/tmp/repo-worktree/secrets"],
        },
      ],
    };
    const gate = new PolicyGate(policy);

    // Matches allow rule for codex
    const devDeploy = gate.evaluate({
      provider: "codex",
      permission: "workspace-auto",
      workingDir: workDir,
      workspaceMode: "worktree",
      command: "pnpm deploy staging",
      paths: [],
    });
    expect(devDeploy.action).toBe("allow");
    expect(devDeploy.matchedRuleId).toBe("allow-deploy-script");

    // Matches both allow and ask_master -> ask_master wins
    const prodDeploy = gate.evaluate({
      provider: "codex",
      permission: "workspace-auto",
      workingDir: workDir,
      workspaceMode: "worktree",
      command: "pnpm deploy prod",
      paths: [],
    });
    expect(prodDeploy.action).toBe("ask_master");
    expect(prodDeploy.matchedRuleId).toBe("ask-deploy-prod");

    // Provider filter prevents rule from matching another provider
    const otherProviderDeploy = gate.evaluate({
      provider: "agy",
      permission: "workspace-auto",
      workingDir: workDir,
      workspaceMode: "worktree",
      command: "pnpm deploy prod",
      paths: [],
    });
    expect(otherProviderDeploy.matchedRuleId).toBeUndefined();

    // Path prefix deny wins over workspace-auto
    const secretEdit = gate.evaluate({
      provider: "agy",
      permission: "workspace-auto",
      workingDir: workDir,
      workspaceMode: "worktree",
      toolKind: "edit",
      paths: ["/tmp/repo-worktree/secrets/prod.env"],
    });
    expect(secretEdit.action).toBe("deny");
    expect(secretEdit.matchedRuleId).toBe("deny-secrets-dir");
  });

  it("handles read-only preset by allowing safe read commands and denying mutations", () => {
    const gate = new PolicyGate({ rules: [] });

    expect(
      gate.evaluate({
        provider: "devin",
        permission: "read-only",
        workingDir: workDir,
        workspaceMode: "inherit",
        command: "git status && git diff --stat",
        paths: [],
      }).action
    ).toBe("allow");

    expect(
      gate.evaluate({
        provider: "devin",
        permission: "read-only",
        workingDir: workDir,
        workspaceMode: "inherit",
        command: "echo hacked > README.md",
        paths: [],
      }).action
    ).toBe("deny");

    expect(
      gate.evaluate({
        provider: "devin",
        permission: "read-only",
        workingDir: workDir,
        workspaceMode: "inherit",
        toolKind: "edit",
        paths: ["/tmp/repo-worktree/src/app.ts"],
      }).action
    ).toBe("deny");
  });

  it("handles workspace-auto preset: allows in-workspace writes and escalates risky/out-of-workspace operations", () => {
    const gate = new PolicyGate({ rules: [] });

    expect(
      gate.evaluate({
        provider: "agy",
        permission: "workspace-auto",
        workingDir: workDir,
        workspaceMode: "worktree",
        toolKind: "edit",
        paths: ["/tmp/repo-worktree/src/index.ts"],
      }).action
    ).toBe("allow");

    expect(
      gate.evaluate({
        provider: "agy",
        permission: "workspace-auto",
        workingDir: workDir,
        workspaceMode: "worktree",
        toolKind: "edit",
        paths: ["/tmp/other-project/file.ts"],
      }).action
    ).toBe("ask_master");

    expect(
      gate.evaluate({
        provider: "agy",
        permission: "workspace-auto",
        workingDir: workDir,
        workspaceMode: "worktree",
        command: "git push origin feature/x",
        paths: [],
      }).action
    ).toBe("ask_master");
  });

  it("extracts command, paths, and options from ACP request_permission payloads", () => {
    const extracted = extractPermissionContext(
      {
        toolCall: {
          title: "Run shell command",
          kind: "execute",
          rawInput: { command: "git push origin test-branch" },
          locations: [{ path: "src/app.ts" }],
        },
        options: [
          { optionId: "opt_allow", name: "Allow once", kind: "allow_once" },
          { optionId: "opt_deny", name: "Deny", kind: "reject_once" },
        ],
      },
      {
        provider: "codex",
        permission: "workspace-auto",
        workingDir: workDir,
        workspaceMode: "worktree",
      }
    );

    expect(extracted.title).toBe("Run shell command");
    expect(extracted.ctx.command).toBe("git push origin test-branch");
    expect(extracted.ctx.paths).toEqual(["src/app.ts"]);
    expect(extracted.options).toHaveLength(2);
  });
});
