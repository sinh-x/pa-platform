import { isCanonicalTicketId } from "../tickets/validate.js";
import type { CliIo } from "../cli/utils.js";
import { renderBlocker } from "./diagnostics.js";
import { validRepoKey } from "./policy.js";
import { displaySafe, formatInspectionRows, formatReturnTotals, type PreviewInput } from "./preview.js";
import { processReturns } from "./processor.js";
import { isInstance } from "./read-env.js";
import { reconcile } from "./reconcile.js";
import { ProcessorBusy } from "./storage.js";
import { changeTimer } from "./timer.js";

export async function runInspection(command: string, args: string[], io: Required<CliIo>, load: (repo?: string) => PreviewInput) {
  const fail = (reason: string, usage = false) => {
    const timer = command === "timer";
    const lines = renderBlocker({
      headline: "Worktree return " + command + " did not complete.",
      condition: usage ? "No change was requested." : timer ? "Timer changes may be incomplete." : "No verified result is available. Preserve the queue.",
      source: usage ? "Command arguments." : timer ? "Operator confirmation and systemd user units." : "Worktree inspection and processor state.",
      reason,
      correction: [{action: usage ? "Check pa worktree-return --help." : timer ? "Inspect the pa-worktree-return user units and timer status."
        : "Inspect pa worktree-return preview and any pending operation before proceeding.",
        actor: "operator", impact: "read-only", approval: "none", prerequisite: timer ? "user service access" : "registered repository"}],
      resumeAction: usage ? "Use the documented arguments." : "Resolve the reported issue first. Never repeat an uncertain return.",
    });
    lines.forEach(line => io.stderr(line));
    return 1;
  };
  const invalid = () => fail("Unsupported, missing or repeated argument.", true);
  try {
    if (command === "timer") {
      const [action, flag, every] = args;
      if (action !== "install" && action !== "remove") return invalid();
      if (args.length !== 1 && !(action === "install" && args.length === 3 && flag === "--every" && /^[1-9]\d{0,3}m$/.test(every!))) return invalid();
      if (!await changeTimer(action, every ?? "15m")) return fail("The operator declined the timer change.");
      io.stdout(action === "install" ? "Inspection timer enabled. Automatic returns remain disabled." : "Inspection timer removed. Active inspections may finish.");
      return 0;
    }
    if (command === "reconcile") {
      if (args.length !== 2 || args[0] !== "--lease" || !/^[a-f0-9]{64}$/.test(args[1]!)) return invalid();
      const result = await reconcile(args[1]!, () => load());
      if (result !== "released") return fail(result === "missing" ? "No matching pending operation." : "The operator declined reconciliation.");
      io.stdout("Recorded the original lease as released after readback. No return was requested.");
      return 0;
    }
    let repo: string | undefined, ticket: string | undefined;
    for (let i = 0; i < args.length; i += 2) {
      const value = args[i + 1];
      if (args[i] === "--repo" && !repo && validRepoKey(value)) repo = value;
      else if (args[i] === "--ticket" && !ticket && isCanonicalTicketId(value)) ticket = value;
      else return invalid();
    }
    const result = await processReturns(() => load(repo), ticket);
    io.stdout("Inspection recorded for " + displaySafe(result.preview.repoKey) + " in " + result.mode + " mode.");
    for (const line of formatInspectionRows(result.preview)) io.stdout(line);
    for (const row of result.entries) {
      const reason = row.reason === "ownership unproven"
        ? "Automatic returns remain disabled. The host operator must verify process visibility and PA ownership before retrying."
        : row.reason;
      io.stdout("Queue · " + row.ticket + " · " + displaySafe(row.path) + " · " + row.state + " · " + displaySafe(reason));
    }
    io.stdout(formatReturnTotals(result));
    for (const row of result.unresolved) io.stdout(row.operation + " · " + row.action);
    return 0;
  } catch (error) {
    return fail(isInstance(error, ProcessorBusy) ? "The processor is already running."
      : command === "timer" ? "Operator access, installed command or user service configuration could not be verified."
      : command === "reconcile" ? "Operator approval or absence of the original lease could not be verified."
      : "Repository, pool observation or durable queue state could not be verified.");
  }
}
