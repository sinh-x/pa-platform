// Internal processor dependency only. Never export through a package barrel.
// OP2 observation is asynchronous and cannot be carried into synchronous
// mutation fences. Until a qualified owner exists there is no live proof.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withVacantPreparationWorktree } from "../deploy/repository-admission.js";
import { withPreparedTicketCapacity } from "../deploy/ticket-concurrency.js";
import type { TreehouseClient } from "../deploy/treehouse.js";
import { openDurableRegistryDatabase } from "../registry/db.js";
import type { TicketStore } from "../tickets/store.js";
import { TrashRollbackUnverified, type TrashStore } from "../trash/store.js";
import { checkUnleasedCheckout, evaluateWorktreeReturn } from "./eligibility.js";
import type { ObserverSlot } from "./observer-protocol.js";
import type { WorktreeBinding } from "./state.js";

interface Observation {
  // Complete paired inventory and registry observation for this checkout.
  slots: readonly ObserverSlot[];
  registry: "clear" | "busy" | "unproven";
}

interface Submission {
  operation: string;
  leaseDigest: string;
  trash: readonly { path: string; id: string }[];
}

interface Owners {
  tickets: TicketStore;
  treehouse: TreehouseClient;
  trash: TrashStore;
  policy(repo: string): { mode: string; revision: number; manifest: readonly string[] };
  bindings(repo: string): readonly WorktreeBinding[];
  // P5 owns atomic ready -> submitting, fsync and readback under its lock.
  submitting(repo: string, leaseId: string, intent: Submission): Submission;
}

type Result =
  | { outcome: "needs-review"; reason: string; operation: string }
  | { outcome: "superseded" }
  | { outcome: "uncertain"; operation: string }
  | { outcome: "released"; operation: string; availableNow: boolean };

const actor = "pa-worktree-return";
class Stop extends Error {}

export class ReturnEffect {
  constructor(private readonly owners: Owners) {}

  // Only disposable tests mock this method. Neither a preview result nor
  // Treehouse status is evidence of process or registry coverage.
  protected observe(_root: string, _path: string): Observation | undefined { return undefined; }

  run(repoRoot: string, targetBranch: string, expected: WorktreeBinding): Result {
    const binding = Object.freeze({ ...expected });
    const { repoKey, ticket, path, leaseId, leaseHolder } = binding;
    const { tickets, treehouse } = this.owners;
    const leaseDigest = createHash("sha256").update(JSON.stringify([repoKey, repoRoot, path, leaseId, leaseHolder])).digest("hex");
    const marker = "pa-worktree-return/v2 " + leaseDigest + " ";
    const operation = randomUUID();
    const review = (reason: string): Result => ({ outcome: "needs-review", reason, operation });
    const uncertain = (): Result => ({ outcome: "uncertain", operation });
    let submitted = false;
    const inventory = (afterReturn = false) => {
      const observation = this.observe(repoRoot, path);
      if (!observation || !(observation.registry === "clear" || (afterReturn && observation.registry === "busy"))
        || !observation.slots.length) throw new Stop("ownership unproven");
      const rows = observation.slots;
      const leases = rows.filter(row => row.leased).map(row => row.leaseId);
      const slot = rows.find(row => row.path === path);
      if (!slot || rows.some(row => row.processCoverage !== "complete" || !Number.isSafeInteger(row.processCount)
          || row.processCount < 0 || !/^[a-f0-9]{64}$/.test(row.checkoutIdentity)
          || (row.leased ? !row.leaseId?.trim() || !row.holder?.trim() : row.leased !== false || "leaseId" in row || "holder" in row)
          || row.state !== (row.processCount ? "in-use" : row.attention.length ? "locked"
            : row.ownerState === "reserved" ? "unverified" : row.leased ? "leased" : "available"))
        || new Set(rows.map(row => row.checkoutIdentity)).size !== rows.length
        || new Set(rows.map(row => row.path)).size !== rows.length || new Set(leases).size !== leases.length)
        throw new Stop("inventory unproven");
      return { rows, slot, leases, registry: observation.registry };
    };

    const execute = (): Result => {
      const first = structuredClone(inventory());
      const current = () => {
        const row = tickets.get(ticket);
        if (!row || row.id !== ticket || row.project !== repoKey || row.status !== "done") throw new Stop("ticket changed");
        return row;
      };
      const history = current().comments.filter(row => row.content.startsWith(marker));
      const prior = history.at(-1);
      if (prior) {
        const id = prior.content.slice(marker.length).split(" ")[0]!;
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return review("prior audit unverified");
        // Only "prepared" can precede a submission. A lost queue must never
        // make it safe to repeat the request. Earlier stages need file review.
        const prefix = marker + id + " ";
        const stage = prior.content.slice(prefix.length);
        if (stage.startsWith('{"stage":"restored",'))
          return { outcome: "needs-review", operation: id,
            reason: "Preparation was rolled back. The operator should inspect the audit and retained lease." };
        if (/^\{"stage":"(intent|moving|staged|restore-unverified)",/.test(stage)) {
          const ids = new Set(history.filter(row => row.content.startsWith(prefix))
            .flatMap(row => [...row.content.matchAll(/"id":"(T-[0-9]+)"/g)].map(match => match[1])));
          return { outcome: "needs-review", operation: id,
            reason: "Preparation interrupted. The operator should inspect the ticket audit and verify recovery" +
              (ids.size ? " for Trash " + [...ids].join(", ") : "") + " before any further action." };
        }
        return { outcome: "uncertain", operation: id };
      }
      if (!first.slot.leased || first.slot.leaseId !== leaseId) {
        if (first.leases.includes(leaseId)) return review("lease moved");
        return { outcome: "superseded" };
      }
      const policy = structuredClone(this.owners.policy(repoKey));
      if (policy.mode !== "auto" || !Number.isSafeInteger(policy.revision) || policy.revision < 1) return review("policy inactive");
      const inspect = () => {
        const { rows, slot } = inventory();
        if (!isDeepStrictEqual(first.slot, slot) || slot.ownerState !== "none" || slot.attention.length
          || !isDeepStrictEqual(policy, this.owners.policy(repoKey))) throw new Stop("lease or policy changed");
        const bindings = this.owners.bindings(repoKey);
        const matches = bindings.filter(row => row.repoKey === repoKey && row.leaseId === leaseId);
        if (!isDeepStrictEqual(matches, [binding])) throw new Stop("binding changed");
        const pool = rows.map(row => ({ path: row.path, state: row.state, leased: row.leased, processes: row.processCount,
          ...(row.leased ? { leaseId: row.leaseId, leaseHolder: row.holder } : {}) }));
        const result = evaluateWorktreeReturn({ repoKey, repoRoot, targetBranch, pool, slot: pool.find(row => row.path === path)!,
          manifest: policy.manifest, bindings, owners: () => [], ticketStatus: id => id === ticket ? current().status : undefined });
        if (result.verdict !== "ready" && result.verdict !== "generated-to-move") throw new Stop("eligibility changed");
        return result;
      };
      const initial = inspect();
      const trash = this.owners.trash;
      const moved: { path: string; id: string }[] = [];
      const beforeRestore = (original: string) => {
        if (!isDeepStrictEqual(inventory().slot, first.slot) || realpathSync.native(dirname(original)) !== dirname(original))
          throw new Stop("restore unverified");
      };
      const audit = (stage: string, entries = moved) => {
        const body = marker + operation + " " + JSON.stringify({ stage, policyRevision: policy.revision,
          tip: initial.tip, proof: initial.proof, trash: entries });
        try {
          tickets.comment(ticket, actor, body);
          if (current().comments.at(-1)?.content !== body) throw new Error();
        } catch { throw new Stop("audit write failed"); }
      };
      const recheck = () => {
        const now = inspect();
        if (now.tip !== initial.tip || now.proof !== initial.proof ||
          !isDeepStrictEqual(now.generated, initial.generated.slice(moved.length))) throw new Stop("checkout changed");
      };
      try {
        audit("intent");
        for (const name of initial.generated) {
          const source = resolve(path, name);
          if (!source.startsWith(path + "/") || realpathSync.native(dirname(source)) !== dirname(source)) throw new Stop("unsafe path");
          const before = lstatSync(source, { bigint: true });
          const entry = trash.moveRecoverable(source, actor, operation, planned => {
            audit("moving", [{ path: name, id: planned.id }]);
            recheck();
            const after = lstatSync(source, { bigint: true });
            if (realpathSync.native(dirname(source)) !== dirname(source) || before.dev !== after.dev || before.ino !== after.ino)
              throw new Stop("generated path changed");
          }, () => beforeRestore(source));
          moved.push({ path: name, id: entry.id });
          if (!isDeepStrictEqual(trash.get(entry.id), entry)) throw new Stop("Trash record unverified");
        }
        audit("staged");
        recheck();
        const intent = { operation, leaseDigest, trash: moved };
        const receipt = this.owners.submitting(repoKey, leaseId, structuredClone(intent));
        if (!isDeepStrictEqual(receipt, intent)) throw new Stop("submission unverified");
        audit("prepared");
        recheck();
        submitted = true;
        const outcome = treehouse.requestConditionalReturn(repoRoot, { path, leaseId, leaseHolder }, "absent");
        if (outcome === "refused") {
          submitted = false;
          throw new Stop("Checkout path changed before the return request.");
        }
        if (outcome !== "released") return uncertain();
        const after = inventory(true);
        if (after.slot.checkoutIdentity !== first.slot.checkoutIdentity || after.leases.includes(leaseId)) return uncertain();
        const row = after.slot;
        return { outcome: "released", operation, availableNow: after.registry === "clear" && !row.leased && row.state === "available"
          && row.ownerState === "none" && row.processCount === 0 && !row.attention.length
          && checkUnleasedCheckout({repoRoot, targetBranch, slot: row}) === "clean" };
      } catch (error) {
        if (submitted) return uncertain();
        let restored = !(error instanceof TrashRollbackUnverified);
        for (const entry of [...moved].reverse()) {
          try {
            const original = resolve(path, entry.path);
            if (trash.get(entry.id)?.originalPath !== original || realpathSync.native(dirname(original)) !== dirname(original))
              throw new Error();
            trash.restore(entry.id, { actor, atomic: true, beforeRestore: () => beforeRestore(original) });
          } catch { restored = false; }
        }
        if (current().comments.some(row => row.content.startsWith(marker + operation + " "))) {
          audit(restored ? "restored" : "restore-unverified");
        }
        if (!restored) {
          const ids = moved.map(entry => entry.id);
          if (error instanceof TrashRollbackUnverified) ids.push(error.id);
          return review("Restore unverified. The operator should check the ticket audit and Trash " + ids.join(", ") + ".");
        }
        return review(error instanceof Stop ? error.message : "preparation failed");
      }
    };

    try {
      inventory(); // Refuse before acquiring any writable owner.
      return withPreparedTicketCapacity({ canonicalRepoKey: repoKey, canonicalRepoRoot: repoRoot }, capacity => {
        if (capacity.inventory().some(row => row.ticket === ticket || ("worktreeRoot" in row && row.worktreeRoot === path)))
          return review("checkout reserved");
        return withVacantPreparationWorktree(repoRoot, path, capacity, () => tickets.withWorkflowTransaction(() => {
          tickets.assertHandoffSettled(ticket);
          // Serialize START without inventing a foreground Pi deployment.
          const db = openDurableRegistryDatabase();
          try { return db.transaction(execute).immediate(); }
          finally { db.close(); }
        }));
      });
    } catch (error) {
      return submitted ? uncertain() : review(error instanceof Stop ? error.message : "return fence unproven");
    }
  }
}
