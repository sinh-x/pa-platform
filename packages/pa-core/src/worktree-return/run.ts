import type { CliIo } from "../cli/utils.js";
import { renderBlocker, safeBinary } from "./diagnostics.js";
import { type PreviewInput } from "./preview.js";
import { isInstance } from "./read-env.js";
import { reconcile } from "./reconcile.js";
import { ProcessorBusy } from "./storage.js";

export async function runReconciliation(args: string[], io: Required<CliIo>, load: (repo?: string) => PreviewInput, binaryName: string) {
  const binary = safeBinary(binaryName);
  const fail = (reason: string, usage = false, unchanged?: string) => {
    const lines = renderBlocker({
      headline: "Worktree return reconciliation did not complete.",
      condition: unchanged ?? (usage ? "No change was requested." : "No verified result is available. Preserve the queue."),
      source: usage ? "Command arguments." : "Worktree inspection and processor state.",
      reason,
      correction: [{action: usage ? "Check " + binary + " worktree-return --help." : "Inspect " + binary + " worktree-return preview and any pending operation before proceeding.",
        actor: "operator", impact: "read-only", approval: "not required", prerequisite: "registered repository"}],
      resumeAction: usage ? "Use the documented arguments." : unchanged ? "Review the current state before making a new request." : "Resolve the reported issue first. Never repeat an uncertain return.",
    });
    lines.forEach(line => io.stderr(line));
    return 1;
  };
  const invalid = () => fail("Unsupported, missing or repeated argument.", true);
  try {
    if (args.length !== 2 || args[0] !== "--lease" || !/^[a-f0-9]{64}$/.test(args[1]!)) return invalid();
    const result = await reconcile(args[1]!, () => load());
    if (result !== "released") return fail(result === "missing" ? "No matching pending operation." : "The operator declined reconciliation.", false, "No reconciliation was recorded.");
    io.stdout("Recorded the original lease as released after readback. No return was requested.");
    return 0;
  } catch (error) {
    if (isInstance(error, ProcessorBusy))
      return fail("The processor is already running.", false, "This request made no queue changes or return attempts.");
    return fail("Operator approval or absence of the original lease could not be verified.");
  }
}
