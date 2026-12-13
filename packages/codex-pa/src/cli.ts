#!/usr/bin/env node
import { formatBoundedFiveFieldDiagnostic } from "@pa-platform/pa-core";
import { runTrackedCodex } from "./run.js";

if (process.argv[2] !== "run") {
  console.error("Use pa run codex --help for interactive Codex options.");
  process.exitCode = 1;
} else {
  try { process.exitCode = await runTrackedCodex(process.argv.slice(3)); }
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
