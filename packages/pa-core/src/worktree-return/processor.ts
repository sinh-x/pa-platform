import { TreehouseClient } from "../deploy/treehouse.js";
import { getDataDir } from "../paths.js";
import { TicketStore } from "../tickets/store.js";
import { TrashStore } from "../trash/store.js";
import { ReturnEffect } from "./effect.js";
import { readPolicy } from "./policy.js";
import { inspectPool, type PreviewInput } from "./preview.js";
import { leaseKey, pending, readQueue, saveQueue, terminal, type Entry } from "./queue.js";
import { readWorktreeBindings } from "./state.js";
import { processorFile, withProcessorLock } from "./storage.js";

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

export class PolicyUnverified extends Error {}

export async function processReturns(load: () => PreviewInput, ticket?: string) {
  const data = getDataDir();
  return withProcessorLock(data, async () => {
    const rows = readQueue(data);
    for (const row of rows) if (row.state === "submitting") row.state = "uncertain";
    const view = await snapshot(load);
    let policy;
    try { policy = readPolicy(view.repoKey); }
    catch { throw new PolicyUnverified(); }
    const tickets = new TicketStore(undefined, {}, false);
    const audit = tickets.readAudit();
    const offset = Number(processorFile(data, "cursor.json"));
    const events = audit.slice(Number.isSafeInteger(offset) && offset >= 0 && offset <= audit.length ? offset : 0);
    const changed = new Set(events.filter(e => ["done", "cancelled"].includes(String(e.changes.status?.[1]))).map(e => e.ticket_id));
    // Always scan all bindings. This covers missed events, truncated logs and
    // local target changes even when no new ticket event was appended.
    const work = intake(rows, view);
    saveQueue(data, rows);
    processorFile(data, "cursor.json", audit.length);
    let returnedVerified = 0;
    if (policy.mode === "auto") {
      const effect = new ReturnEffect({
        tickets, treehouse: new TreehouseClient({ protocol: "validated-json" }),
        get trash() { return new TrashStore(); },
        policy: readPolicy, bindings: () => readWorktreeBindings(),
        submitting(repo, lease, intent) {
          const row = rows.find(e => e.repo === repo && e.lease === lease);
          if (row?.state !== "ready") throw new Error();
          Object.assign(row, {state: "submitting", receipt: intent, operation: intent.operation});
          return saveQueue(data, rows).find(e => e.repo === repo && e.lease === lease)!.receipt!;
        },
      });
      work.sort((a,b) => Number(changed.has(b.ticket)) - Number(changed.has(a.ticket)));
      for (const binding of work) {
        if (ticket && binding.ticket !== ticket) continue;
        const row = rows.find(e => e.repo === view.repoKey && e.lease === binding.leaseId)!;
        if (row.state !== "ready") continue;
        const result = effect.run(view.repoRoot, view.targetBranch, binding);
        if (result.outcome === "released") returnedVerified++;
        row.state = result.outcome;
        row.reason = result.outcome === "needs-review" ? result.reason : result.outcome;
        // A pre-submit rollback invalidates the prepared receipt. Only a
        // submitted or ambiguous outcome may retain a submission record.
        if (result.outcome === "needs-review") delete row.receipt;
        if ("operation" in result) row.operation = result.operation;
        saveQueue(data, rows);
      }
    }
    // Never add a later release to an earlier capacity sample. A fresh
    // paired observation is mandatory after any possible submission.
    const { preview } = policy.mode === "auto" && work.length ? await snapshot(load) : view;
    const { availableNow } = preview.totals;
    return {mode: policy.mode, returnedVerified, availableNow, preview, entries: rows.filter(e => e.repo === view.repoKey), unresolved: outstanding(view.repoKey, rows)};
  });
}

export function intake(rows: Entry[], view: Awaited<ReturnType<typeof snapshot>>) {
  const { repoKey: repo, pool, bindings, preview } = view;
  const work = [];
  for (const row of rows) {
    if (row.repo !== repo || terminal(row)) continue;
    const slot = pool.find(s => s.path === row.path);
    if (slot && slot.leaseId !== row.lease && !pool.some(s => s.leaseId === row.lease)) {
      row.state = "superseded";
      row.reason = "Original lease no longer present";
    } else {
      row.state = "needs-review";
      row.reason = "Binding or slot missing";
    }
  }
  for (const binding of bindings) {
    if (binding.repoKey !== repo) continue;
    const { leaseId: lease, path, ticket } = binding;
    const slot = pool.find(s => s.path === path && s.leased && s.leaseId === lease);
    if (!slot) continue;
    let row = rows.find(e => e.repo === repo && e.lease === lease);
    if (!row) {
      row = {repo, lease, path, ticket, state: "waiting", reason: ""};
      rows.push(row);
    }
    if (terminal(row)) continue;
    const result = preview.slots.find(s => s.path === path);
    if (!result || result.kind !== "leased" || result.verdict === "free" || row.path !== path || row.ticket !== ticket
      || slot.leaseHolder !== binding.leaseHolder || bindings.filter(b => b.repoKey === repo && b.leaseId === lease).length !== 1) {
      row.state = "needs-review";
      row.reason = "Lease binding changed";
      continue;
    }
    row.state = result.verdict === "wait" ? "waiting" : result.verdict === "generated-to-move" ? "ready" : result.verdict;
    row.reason = result.reason;
    if (row.state === "ready") work.push(binding);
  }
  return work;
}
