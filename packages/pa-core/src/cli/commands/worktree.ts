import { randomBytes } from "node:crypto";
import { fstatSync, readFileSync } from "node:fs";
import { operatorTerminal } from "../../operator-terminal.js";
import { isCanonicalTicketId } from "../../tickets/validate.js";
import { renderBlocker } from "../../worktree-return/diagnostics.js";
import { InteractivePool, ManualBlock, OutsideDoneSelection } from "../../worktree-return/interactive.js";
import { isInstance } from "../../worktree-return/read-env.js";
import type { CliIo } from "../utils.js";

function foreground() {
  if (process.env.CODEX_THREAD_ID || process.env.CLAUDECODE || process.env.PA_TRACK_ONLY) throw new Error();
  const input = fstatSync(0), output = fstatSync(2);
  const stat = readFileSync("/proc/self/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!input.isCharacterDevice() || input.rdev !== output.rdev || !Number(fields[4])
    || fields[2] !== fields[5] || Number(fields[4]) !== input.rdev) throw new Error();
}

// Internal terminal seam for disposable tests. No CLI or environment override.
export const worktreePrompt = {
  async confirm(details: string) {
    const terminal = operatorTerminal();
    terminal.assertAvailable();
    foreground();
    const key = randomBytes(4).toString("hex");
    terminal.display("Return this checkout and move only the listed generated paths to recoverable Trash?\n" + details
      + "\nExternal process visibility may be incomplete. Confirm only after checking nobody else is using this checkout.\n");
    const answer = await terminal.secret("Type " + key + " to confirm (input hidden), or press Enter to keep it: ");
    terminal.assertAvailable();
    foreground();
    return answer.equals(Buffer.from(key));
  },
};

export async function runWorktreeCommand(args: string[], io: Required<CliIo>) {
  const [action, selector, number] = args;
  if (!args.length || args.length === 1 && ["-h", "--help", "help"].includes(action!)
    || args.length === 2 && ["list", "return"].includes(action!) && ["--help", "-h"].includes(selector!)) {
    io.stdout("Inspect this repository or return integrated worktrees from a standalone operator terminal.");
    io.stdout("  ppa worktree list                 Show free slots and preliminary checks");
    io.stdout("  ppa worktree return PAP-433       Select one ticket, even before Done");
    io.stdout("  ppa worktree return --slot 12     Select one physical slot");
    io.stdout("  ppa worktree return --all-done    Confirm each eligible Done ticket separately");
    return 0;
  }
  let submitted = false, released = 0;
  const fail = (reason: string, usage = false) => {
    const lines = renderBlocker({
      headline: submitted ? "Worktree return incomplete. Preserve the checkout and audit records." : "Worktree request blocked.",
      condition: (released ? "Already returned " + released + ". " : "") + (submitted ? "Files or lease state may have changed. Do not repeat the request." : "No return started for the blocked selection."),
      source: usage ? "Command arguments." : "Worktree selection, ownership and operator approval checks.",
      reason,
      correction: [{ action: usage ? "Check ppa worktree --help." : "Inspect the ticket audit, Trash records and pool status.",
        actor: "operator", impact: "read-only", approval: "none", prerequisite: usage ? "PPA installed" : "Access to the original repository" }],
      resumeAction: submitted ? "Have the operator reconcile the original operation before proceeding."
        : "After correcting the selection or resolving the blocker, inspect again. A return rechecks admission and requires fresh consent.",
    });
    lines.forEach(line => io.stderr(line));
    return 1;
  };
  const list = action === "list" && args.length === 1;
  const bulk = selector === "--all-done" && args.length === 2;
  const slot = selector === "--slot" && args.length === 3 && /^[1-9]\d{0,8}$/.test(number!);
  if (!list && !(action === "return" && (bulk || slot || args.length === 2 && isCanonicalTicketId(selector))))
    return fail("Choose list or return with exactly one ticket, --slot N or --all-done.", true);
  try {
    const pool = new InteractivePool();
    const all = pool.inventory();
    const selected = list || bulk ? all : all.filter(r => slot ? r.number === number : r.ticket === selector);
    if (!list && !bulk && selected.length !== 1) return fail("No unique matching lease was found.");
    let free = 0, skipped = 0, blocked = 0;
    for (const row of selected) {
      const label = "Slot " + row.number + " · " + (row.ticket ?? (row.leased ? "other lease" : "unleased"));
      if (!row.leased && (list || bulk)) {
        if (list) {
          const available = pool.free(row);
          if (available) free++;
          io.stdout(label + (available ? " · free" : " · availability unverified"));
        }
        continue;
      }
      let plan;
      try { plan = pool.plan(row, bulk); }
      catch (error) {
        const reason = isInstance(error, ManualBlock) ? error.message : "Repository, ticket or checkout evidence is incomplete.";
        if (!list && !bulk) return fail(label + " · " + reason);
        io.stdout(label + (list ? " · " : " · skipped · ") + reason);
        skipped++;
        if (bulk && !isInstance(error, OutsideDoneSelection)) blocked++;
        continue;
      }
      if (list) {
        io.stdout(label + " · ready for confirmation · " + plan.approval.status + " · Trash paths " + plan.approval.generated.length);
        continue;
      }
      let yes;
      try { yes = await worktreePrompt.confirm(plan.details); }
      catch { return fail("Fresh confirmation requires an unmanaged foreground terminal. Input was unavailable or interrupted."); }
      if (!yes) {
        io.stdout(label + " · kept by operator choice.");
        skipped++;
        continue;
      }
      submitted = true;
      const result = await pool.submit(plan);
      if (result.outcome !== "released") return fail(label + (result.outcome === "uncertain"
        ? " · Return outcome unknown. Operation " + result.operation
        : " · Return not verified. Check for changed evidence, reserved capacity or incomplete file recovery."));
      io.stdout(label + " · original lease returned. See the ticket for any Trash recovery IDs. Operation " + result.operation);
      released++;
      submitted = false;
    }
    if (list) io.stdout(pool.repo.repoKey + " · " + free + " free of " + all.length + " total. Final ownership checks run after confirmation.");
    if (bulk) io.stdout("Returned " + released + " · skipped " + skipped + " · blocked " + blocked);
    return blocked ? fail("Some leases could not be verified. See the skipped slots above.") : 0;
  } catch { return fail("The repository, Treehouse inventory or durable operation records could not be verified."); }
}
