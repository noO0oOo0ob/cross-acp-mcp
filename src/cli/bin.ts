#!/usr/bin/env node
import { fileURLToPath } from "node:url";

// Suppress Node 22 built-in node:sqlite ExperimentalWarning before loading any modules
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const msg = typeof warning === "string" ? warning : warning?.message ?? "";
  if (msg.includes("SQLite is an experimental feature")) {
    return;
  }
  return (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

const cliEntryPath = fileURLToPath(import.meta.url);
const { runCli } = await import("./index.js");
await runCli(cliEntryPath);
