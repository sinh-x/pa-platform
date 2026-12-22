import { isDeepStrictEqual } from "node:util";
import { resolveTrackedWorktree, type TrackedWorktreeDependencies } from "../deploy/tracked-worktree.js";
import { deriveTreehouseLeaseHolder } from "../deploy/treehouse.js";
import { getDataDir } from "../paths.js";
import { resolveRepoExecutionPath } from "../repos.js";
import { resolveTrustedTicketMutationContext, TicketStore } from "../tickets/store.js";
import { parseWorktreeBindings, WORKTREE_BINDING_SCHEMA, type WorktreeBinding } from "./state.js";
import { updateBindingLog } from "./storage.js";

type Phase = "reuse" | "start" | "exit" | "adopt";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unverified worktree binding");
}

/** Never infer a lease from the path on exit. Re-observe without allocating or switching. */
export function recordBinding(lease: WorktreeBinding, phase: Phase, env: NodeJS.ProcessEnv,
  deps?: TrackedWorktreeDependencies): void {
  const { repoKey, ticket, path, leaseId, leaseHolder } = lease;
  check(leaseHolder === deriveTreehouseLeaseHolder(repoKey, ticket));
  const registered = resolveRepoExecutionPath(repoKey);
  check(registered.repoKey === repoKey);
  const observe = () => {
    let current: WorktreeBinding | undefined;
    const selection = resolveTrackedWorktree({ cwd: path, ticket, dryRun: true, env,
      onLease: value => { current = value; } }, deps);
    check(selection.kind === "reused" && selection.repoRoot === registered.repoRoot &&
      isDeepStrictEqual(current, { repoKey, ticket, path, leaseId, leaseHolder }));
    return selection.branch;
  };
  const store = new TicketStore(undefined, resolveTrustedTicketMutationContext(), false);
  store.withWorkflowTransaction(() => {
    store.assertHandoffSettled(ticket);
    const subject = store.get(ticket);
    check(subject?.id === ticket && subject.project === repoKey);
    const links = subject.linkedBranches.filter(link => link.repo === repoKey);
    const head = observe();
    check(links.length <= 1 && (!links.length || links[0]!.branch === head));
    const prefix = `feature/${ticket}-`;
    const feature = head.startsWith(prefix) && head.length > prefix.length;
    const branch = links.length || ((phase === "exit" || phase === "adopt") && feature) ? head : undefined;
    if (phase === "adopt") check(branch && lease.branch === branch);
    if (branch) check(branch !== "unknown" && branch !== "detached HEAD" && branch !== (registered.repo.developBranch ?? "develop"));
    const next = { repoKey, ticket, path, leaseId, leaseHolder, ...(branch ? { branch } : {}) };
    const row = JSON.stringify({ schema: WORKTREE_BINDING_SCHEMA, ...next }) + "\n";
    check(isDeepStrictEqual(parseWorktreeBindings(row)[0], next));
    updateBindingLog(getDataDir(), content => {
      const prior = parseWorktreeBindings(content).filter(item => item.repoKey === repoKey && item.leaseId === leaseId);
      check(prior.every(item => item.path === path && item.ticket === ticket && item.leaseHolder === leaseHolder
        && (!item.branch || item.branch === branch)));
      // Reuse of a lease that predates recording is not an acquisition.
      // Only operator adoption can establish its first binding (AC2.3).
      if (phase === "exit" || phase === "reuse") check(prior.length);
      if (branch && links[0]?.state !== "materialized") {
        const updated = store.update(ticket, { add_linked_branch: { repo: repoKey, branch } }, "worktree-return/" + phase);
        check(updated.linkedBranches.some(link => link.repo === repoKey && link.branch === branch && link.state === "materialized"));
      }
      if (isDeepStrictEqual(prior.at(-1), next)) return;
      check(observe() === head);
      return (content && !content.endsWith("\n") ? "\n" : "") + row;
    });
  });
}
