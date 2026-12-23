import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CliIo } from "../cli/utils.js";
import { deriveTreehouseLeaseHolder } from "../deploy/treehouse.js";
import { trackedWorktreeTicket, type TrackedWorktreeDependencies } from "../deploy/tracked-worktree.js";
import { operatorTerminal } from "../operator-terminal.js";
import { TicketStore } from "../tickets/store.js";
import { recordBinding } from "./binding.js";
import { authenticateLinkedCheckout, authenticatePrimaryRepository } from "./checkout.js";
import { renderBlocker } from "./diagnostics.js";
import { confirmOperatorAction } from "./operator.js";
import { displaySafe, inspectPool, type PreviewInput } from "./preview.js";
import { gitReader } from "./read-env.js";

function candidate(load: () => PreviewInput, ticket: string) {
  return inspectPool(load, (input, pool, preview) => {
    const { repoKey, repoRoot } = input;
    const leaseHolder = deriveTreehouseLeaseHolder(repoKey, ticket);
    const matches = pool.filter(row => row.leased && row.leaseHolder === leaseHolder);
    const slot = matches[0];
    if (matches.length !== 1 || !slot?.leaseId || slot.state !== "leased" ||
        slot.attention?.length || slot.processes !== 0 || preview.slots[pool.indexOf(slot)]?.verdict === "in-use")
      throw new Error();
    const { path, leaseId } = slot;
    const git = gitReader({ PATH: input.selection.gitDirectory });
    const checkout = authenticateLinkedCheckout(git, authenticatePrimaryRepository(git, repoRoot), path);
    const head = new TextDecoder("utf8", { fatal: true }).decode(git(["symbolic-ref", "HEAD"], path));
    if (!head.startsWith("refs/heads/") || !head.endsWith("\n")) throw new Error();
    const branch = head.slice("refs/heads/".length, -1);
    const subject = new TicketStore(undefined, {}, false).get(ticket);
    if (subject?.id !== ticket || subject.project !== repoKey) throw new Error();
    const links = subject.linkedBranches.filter(link => link.repo === repoKey);
    if (links.length > 1 || (links.length ? links[0]!.branch !== branch : !branch.startsWith(`feature/${ticket}-`)) ||
        branch === input.targetBranch || [path, branch, repoKey].some(value => displaySafe(value) !== value)) throw new Error();
    return { lease: { repoKey, ticket, path, leaseHolder, leaseId, branch }, fingerprint: checkout.fingerprint, links };
  });
}

// Only disposable unit tests supply terminal and Treehouse dependencies.
export async function runAdoptCommand(args: string[], io: Required<CliIo>, load: () => PreviewInput,
  terminal: NonNullable<Parameters<typeof confirmOperatorAction>[2]> = operatorTerminal(), deps?: TrackedWorktreeDependencies) {
  const usage = "worktree-return adopt --ticket T";
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    io.stdout(usage + " records the lease and links its branch after operator confirmation in the repository. The checkout stays leased.");
    return 0;
  }
  let writing = false;
  let reason = "Expected " + usage + " with one ticket ID.";
  try {
    const ticket = args[1];
    if (args.length !== 2 || args[0] !== "--ticket" || !ticket || ticket.length > 64 || !trackedWorktreeTicket.test(ticket)) throw new Error();
    reason = "An unmanaged operator terminal is required.";
    terminal.assertAvailable();
    reason = "PA could not verify a unique idle lease, its ticket and the checked-out branch.";
    const before = await candidate(load, ticket);
    const { path, repoKey, branch, leaseId } = before.lease;
    const digest = createHash("sha256").update(leaseId).digest("hex");
    reason = "The operator did not confirm the ticket in an interactive terminal.";
    if (!await confirmOperatorAction(`Operator, verify the original assignment of ${ticket} in ${repoKey}.\nCheckout: ${path}\nBranch: ${branch}\nLease SHA-256: ${digest}\nConfirmation records this lease and links the branch on the ticket. Nothing is returned.`, ticket, terminal)) throw new Error();
    reason = "The assignment changed or could not be verified again.";
    if (!isDeepStrictEqual(before, await candidate(load, ticket))) throw new Error();
    terminal.assertAvailable();
    writing = true;
    reason = "PA could not confirm both the ticket link and saved lease binding.";
    recordBinding(before.lease, "adopt", process.env, deps);
  } catch {
    for (const line of renderBlocker({
      headline: writing ? "Lease adoption could not be confirmed." : "Lease adoption did not start.",
      condition: writing ? "The ticket or binding may have changed. No return was requested." : "No binding or ticket update was requested.",
      source: "Operator and worktree assignment checks.", reason,
      correction: [{ action: "Check the ticket and lease against the original assignment.", actor: "repository operator",
        impact: "read-only", approval: "not required", prerequisite: "Access to the original assignment." }],
      resumeAction: "Resolve any discrepancies before requesting adoption from an operator terminal. PA checks admission and confirmation again.",
    })) io.stderr(line);
    return 1;
  }
  io.stdout("Lease binding and ticket branch confirmed. The checkout remains leased.");
  return 0;
}
