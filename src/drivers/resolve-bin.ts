import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveExecutable(command: string): string | undefined {
  if (!command) return undefined;

  // Explicit path
  if (command.includes("/") || command.includes("\\")) {
    const resolved = command.startsWith("~/")
      ? path.join(os.homedir(), command.slice(2))
      : path.resolve(command);
    if (isExecutableFile(resolved)) return resolved;
    return undefined;
  }

  const extraDirs = [
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const pathDirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const allDirs = Array.from(new Set([...pathDirs, ...extraDirs]));

  for (const dir of allDirs) {
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
