#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundedFiveFieldDiagnostic, installedRelease, runCoreCommand } from "@pa-platform/pa-core";
import { createDefaultClaudeHooks } from "./deploy.js";
import { runClaudeTrust } from "./trust.js";
import { runTrackedClaude } from "./run.js";
import { CLAUDE_CODE_PROFILE_VERSION, claudeCodeBuilderCapabilities, claudeCodeProfile } from "./profile.js";

const argv = process.argv.slice(2);
if (argv[0] === "--version" || argv[0] === "-V") {
  // The release bump updates pa-core; CPA reports that platform version.
  const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../pa-core/package.json"), "utf8")) as { version: string };
  process.stdout.write(`cpa ${pkg.version}\n`);
} else if (argv[0] === "task") {
  // Claude Code owns the tasks. PA only reads them (PAP-470).
  console.error("PA changed no task. Close or delete the task in Claude Code.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "cpa task did not start. It can no longer change a task", source: "PA command line for Claude Code",
    reason: "Claude Code keeps the task list and PA only shows it",
    correction: "Ask the session to complete or delete the task with TaskUpdate. Impact: state-changing. Actor: agent. Approval: none. Prerequisite: the Claude Code session that has the task",
    resumeAction: "Do not retry this command. Check the result with cpa status and the deployment ID",
  }, 1900));
  process.exitCode = 1;
} else if (argv[0] === "run") {
  // Thin tracked launch: records the session and shares skills; no admission or tool gates.
  process.exitCode = await runTrackedClaude(argv.slice(1), { releaseOwner: installedRelease() });
} else if (argv[0] === "trust") {
  process.exitCode = await runClaudeTrust(argv.slice(1));
} else if (argv[0] === "profile") {
  // What this runtime provides natively, by workaround, or not at all.
  if (argv.includes("--json")) process.stdout.write(`${JSON.stringify({ version: CLAUDE_CODE_PROFILE_VERSION, capabilities: claudeCodeProfile }, null, 2)}\n`);
  else {
    process.stdout.write(`Runtime profile ${CLAUDE_CODE_PROFILE_VERSION}\n`);
    for (const [id, entry] of Object.entries(claudeCodeProfile)) process.stdout.write(`  ${id.padEnd(21)} ${entry.tier.padEnd(12)} ${entry.via}${entry.note ? ` (${entry.note})` : ""}\n`);
  }
} else {
  process.exitCode = await runCoreCommand(argv, { hooks: createDefaultClaudeHooks(), binaryName: "cpa", builderCapabilities: claudeCodeBuilderCapabilities });
}
