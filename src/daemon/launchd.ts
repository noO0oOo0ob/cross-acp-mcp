import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppPaths } from "./config.js";

export const LAUNCHD_LABEL = "com.local.cross-acp.daemon";

export function getLaunchAgentPlistPath(): string {
  return path.join(
    os.homedir(),
    "Library",
    "LaunchAgents",
    `${LAUNCHD_LABEL}.plist`
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderLaunchAgentPlist(options: {
  nodePath: string;
  cliEntryPath: string;
  paths: AppPaths;
}): string {
  const pathEnv = Array.from(
    new Set([
      path.dirname(options.nodePath),
      path.join(os.homedir(), ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      ...(process.env.PATH ? process.env.PATH.split(":") : []),
    ])
  )
    .filter(Boolean)
    .join(":");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(options.nodePath)}</string>
    <string>--no-warnings</string>
    <string>${escapeXml(options.cliEntryPath)}</string>
    <string>daemon</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(pathEnv)}</string>
    <key>CROSS_ACP_HOME</key>
    <string>${escapeXml(options.paths.homeDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(options.paths.daemonLogFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(options.paths.daemonLogFile)}</string>
</dict>
</plist>
`;
}

function guiDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return `gui/${uid}`;
}

export function isLaunchAgentInstalled(): boolean {
  return process.platform === "darwin" && fs.existsSync(getLaunchAgentPlistPath());
}

export function isLaunchAgentLoaded(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("launchctl", ["print", `${guiDomain()}/${LAUNCHD_LABEL}`], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function startLaunchAgent(): void {
  if (process.platform !== "darwin") return;
  const plistPath = getLaunchAgentPlistPath();
  if (!fs.existsSync(plistPath)) return;
  const domain = guiDomain();
  if (!isLaunchAgentLoaded()) {
    execFileSync("launchctl", ["bootstrap", domain, plistPath], {
      stdio: "ignore",
    });
  }
  execFileSync("launchctl", ["kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`], {
    stdio: "ignore",
  });
}

export function stopLaunchAgent(): void {
  if (process.platform !== "darwin") return;
  const domain = guiDomain();
  try {
    execFileSync("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`], {
      stdio: "ignore",
    });
  } catch {
    // Already unloaded
  }
}

export function restartLaunchAgent(): void {
  if (process.platform !== "darwin") return;
  const plistPath = getLaunchAgentPlistPath();
  if (!fs.existsSync(plistPath)) return;
  const domain = guiDomain();
  if (isLaunchAgentLoaded()) {
    execFileSync("launchctl", ["kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`], {
      stdio: "ignore",
    });
  } else {
    execFileSync("launchctl", ["bootstrap", domain, plistPath], {
      stdio: "ignore",
    });
  }
}

export function installLaunchAgent(options: {
  nodePath: string;
  cliEntryPath: string;
  paths: AppPaths;
}): { plistPath: string } {
  if (process.platform !== "darwin") {
    throw new Error("launchd installation is only supported on macOS");
  }
  const plistPath = getLaunchAgentPlistPath();
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  const xml = renderLaunchAgentPlist(options);
  fs.writeFileSync(plistPath, xml, "utf8");

  const domain = guiDomain();
  try {
    execFileSync("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`], {
      stdio: "ignore",
    });
  } catch {
    // Not previously loaded
  }
  execFileSync("launchctl", ["bootstrap", domain, plistPath], {
    stdio: "inherit",
  });
  execFileSync("launchctl", ["kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`], {
    stdio: "inherit",
  });
  return { plistPath };
}

export function uninstallLaunchAgent(): { plistPath: string; removed: boolean } {
  const plistPath = getLaunchAgentPlistPath();
  if (process.platform === "darwin") {
    const domain = guiDomain();
    try {
      execFileSync("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`], {
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
  }
  let removed = false;
  if (fs.existsSync(plistPath)) {
    fs.unlinkSync(plistPath);
    removed = true;
  }
  return { plistPath, removed };
}
