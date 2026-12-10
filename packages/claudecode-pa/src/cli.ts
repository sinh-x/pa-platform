#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_SESSION_PROFILES, runCoreCommand } from "@pa-platform/pa-core";
import { createDefaultClaudeHooks } from "./deploy.js";
import { runClaudeTrust } from "./trust.js";
import { CLAUDE_CODE_PROFILE_VERSION, claudeCodeBuilderCapabilities, claudeCodeProfile } from "./profile.js";

const argv = process.argv.slice(2);
if (argv[0] === "--version" || argv[0] === "-V") {
  // The release bump updates pa-core; CPA reports that platform version.
  const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../pa-core/package.json"), "utf8")) as { version: string };
  process.stdout.write(`cpa ${pkg.version}\n`);
} else if (argv[0] === "trust") {
  process.exitCode = await runClaudeTrust(argv.slice(1));
} else if (argv[0] === "profile") {
  // What this runtime provides natively, by workaround, or not at all.
  if (argv.includes("--json")) process.stdout.write(`${JSON.stringify({ version: CLAUDE_CODE_PROFILE_VERSION, capabilities: claudeCodeProfile, sessionCapabilities: RUNTIME_SESSION_PROFILES.claudecode.capabilities }, null, 2)}\n`);
  else {
    process.stdout.write(`Runtime profile ${CLAUDE_CODE_PROFILE_VERSION}\n`);
    for (const [id, entry] of Object.entries(claudeCodeProfile)) process.stdout.write(`  ${id.padEnd(21)} ${entry.tier.padEnd(12)} ${entry.via}${entry.note ? ` (${entry.note})` : ""}\n`);
    for (const [id, tier] of Object.entries(RUNTIME_SESSION_PROFILES.claudecode.capabilities)) process.stdout.write(`  ${id.padEnd(21)} ${tier}\n`);
  }
} else {
  process.exitCode = await runCoreCommand(argv, { hooks: createDefaultClaudeHooks(), binaryName: "cpa", builderCapabilities: claudeCodeBuilderCapabilities });
}
