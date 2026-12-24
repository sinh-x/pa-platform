#!/usr/bin/env node
import { installedRelease, OpenTaskChildrenError, openChildrenDiagnostic, formatBoundedFiveFieldDiagnostic } from "@pa-platform/pa-core";
import { TaskRefusalError } from "@pa-platform/pa-core/task-client";
import { trackedTask, trackedReport, TaskLockConflict } from "./session-tools.js";
import { runTrackedCodex } from "./run.js";

if (process.argv[2] === "task" || process.argv[2] === "report") {
  const task = process.argv[2] === "task";
  const usage = task ? "cxpa task list | add <text> [--parent <id>] [--estimate-seconds <seconds>] | update <id> <text> | delete <id> | start <id> | complete <id> | cancel <id>" : "cxpa report list | resolve reports/<name>.html";
  if (process.argv[3] === "--help") console.log(usage);
  else try {
    const result = await (task ? trackedTask : trackedReport)(process.argv.slice(3));
    console.log(JSON.stringify(result));
  } catch (error) {
    if (error instanceof TaskRefusalError) console.error(error.message);
    else if (error instanceof OpenTaskChildrenError) console.error(openChildrenDiagnostic(error));
    else if (error instanceof TaskLockConflict) {
      console.error("Task update blocked.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "This update did not start", source: "Tracked task lock",
        reason: `Deployment ${error.deployment} has a task lock. Another update may still be running`,
        correction: `Inspect pa status ${error.deployment} and the task snapshot with the PA owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to this deployment`,
        resumeAction: "Retry only after the owner reconciles the lock and the original update. PA checks ownership again",
      }, 1900));
    } else console.error("Codex session operation could not be confirmed.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "PA could not verify the requested operation",
      source: task ? "Tracked deployment tasks" : "Ticket report lookup",
      reason: task ? "The session, arguments or task state could not be validated" : "The session, ticket or owned report could not be verified",
      correction: `Inspect ${task ? "cxpa task list" : "cxpa report list"} and pa status. Impact: read-only. Actor: operator. Approval: none. Prerequisite: a running tracked Codex session`,
      resumeAction: task ? "Confirm the original result before another change. Use cxpa task --help to check arguments" : `After checking the current state, use ${usage}`,
    }));
    process.exitCode = 1;
  }
} else if (process.argv[2] !== "run") {
  console.error("Use pa run codex --help for Codex options.");
  process.exitCode = 1;
} else {
  try { process.exitCode = await runTrackedCodex(process.argv.slice(3), { releaseOwner: installedRelease() }); }
  catch {
    console.error("Codex launch could not be confirmed.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "PA could not finish processing the launch",
      source: "Tracked session launcher",
      reason: "The launch state is uncertain",
      correction: "Check pa status for the original session. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access",
      resumeAction: "Reconcile the original outcome before retrying. PA will check admission again",
    }));
    process.exitCode = 1;
  }
}
