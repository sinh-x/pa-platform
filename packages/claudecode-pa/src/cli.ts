#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { taskCall, TaskRefusalError } from "@pa-platform/pa-core/task-client";
import { OpenTaskChildrenError, openChildrenDiagnostic, formatBoundedFiveFieldDiagnostic, installedRelease, runCoreCommand } from "@pa-platform/pa-core";
import { createDefaultClaudeHooks } from "./deploy.js";
import { runClaudeTrust } from "./trust.js";
import { runTrackedClaude } from "./run.js";
import { CLAUDE_CODE_PROFILE_VERSION, claudeCodeBuilderCapabilities, claudeCodeProfile } from "./profile.js";

const argv = process.argv.slice(2);
if (argv[0] === "--version" || argv[0] === "-V") {
  // The release bump updates pa-core; CPA reports that platform version.
  const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../pa-core/package.json"), "utf8")) as { version: string };
  process.stdout.write(`cpa ${pkg.version}\n`);
} else if (argv[0] === "task" && process.env.PA_TRACK_ONLY === "1" && process.env.PA_TASK_SOCKET) {
  if (argv.length === 2 && argv[1] === "--help") console.log("cpa task cancel <id> cancels the PA record only. The native task remains unchanged.");
  else try {
    const id = Number(argv[2]);
    if (argv.length !== 3 || argv[1] !== "cancel" || !/^[1-9]\d*$/.test(argv[2]!) || !Number.isSafeInteger(id)) throw Error();
    const { view } = await taskCall(process.env, { action: "cancel", id });
    if (view.state !== "current" || !view.snapshot.tasks.some(t => t.id === id && t.status === "cancelled")) throw Error();
    console.log(`PA cancelled task #${id}. The native task remains unchanged. No further PA action is needed.`);
  } catch (error) {
    if (error instanceof TaskRefusalError) console.error(error.message);
    else if (error instanceof OpenTaskChildrenError) console.error(openChildrenDiagnostic(error));
    else console.error("PA could not confirm task cancellation.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "The PA task state is uncertain. Native tasks are unchanged", source: "Tracked Claude task owner",
      reason: "The arguments, launch or saved update could not be verified",
      correction: "Inspect the PA task record with the session owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the tracked session",
      resumeAction: "Use cpa task cancel <id> only after confirming that the task remains open and the original request did not commit",
    }, 1900));
    process.exitCode = 1;
  }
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
