import { inspectPool, type PreviewInput } from "./preview.js";
import { leaseKey, pending, readQueue } from "./queue.js";

export function snapshot(load: () => PreviewInput) {
  return inspectPool(load, ({repoKey, repoRoot, bindings, targetBranch}, pool, preview) =>
    ({repoKey, repoRoot, bindings, targetBranch, pool, preview}));
}

export function outstanding(repo: string, rows = readQueue()) {
  return rows.filter(e => e.repo === repo && pending(e)).map(e => ({
    operation: e.operation!, lease: leaseKey(e),
    action: "Operator must verify the original lease with worktree-return reconcile --lease " + leaseKey(e) + ". Do not repeat the return.",
  }));
}
