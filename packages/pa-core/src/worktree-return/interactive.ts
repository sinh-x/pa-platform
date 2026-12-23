import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { deriveTreehouseLeaseHolder, TreehouseClient } from "../deploy/treehouse.js";
import { getDataDir } from "../paths.js";
import { observeWorktreeRegistry } from "../registry/worktree-observation.js";
import { resolveRepoExecutionPath } from "../repos.js";
import { requireTicketLinkedBranch } from "../tickets/git-validation.js";
import { TicketStore } from "../tickets/store.js";
import { isCanonicalTicketId } from "../tickets/validate.js";
import { TrashStore } from "../trash/store.js";
import { authenticateLinkedCheckout, authenticatePrimaryRepository } from "./checkout.js";
import { ignoredPathGap, MAX_COVERAGE_ENTRIES, NIX_CONFIG } from "./coverage.js";
import { ReturnCheckFailure, ReturnEffect } from "./effect.js";
import { checkUnleasedCheckout, evaluateWorktreeReturn, type EligibilityResult } from "./eligibility.js";
import { readPolicy, validRepoKey } from "./policy.js";
import { checkRepository } from "./preview.js";
import { leaseKey, pending, readQueue, saveQueue, terminal } from "./queue.js";
import { gitReader, isInstance, treehouseObserverEnv } from "./read-env.js";
import { manifestMatches, readWorktreeBindings } from "./state.js";
import { PolicyLockUnavailable, ProcessorBusy, withProcessorLock } from "./storage.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export class ManualBlock extends ReturnCheckFailure {}
export class OutsideDoneSelection extends ManualBlock {}
function requireFact(value: unknown, reason: string): asserts value {
  if (!value) throw new ManualBlock(reason);
}
function repository() {
  const r = resolveRepoExecutionPath(undefined, process.cwd(), { allowLinkedWorktreeCwd: true });
  return { repoKey: r.repoKey, repoRoot: r.repoRoot, targetBranch: r.repo.developBranch ?? "develop" };
}
function ownership(path: string) {
  return observeWorktreeRegistry(path, pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined; }
  }, true);
}
function physical(path: string) {
  const stat = lstatSync(path, { bigint: true });
  requireFact(stat.isDirectory() && realpathSync.native(path) === path, "The physical slot changed.");
  return digest([String(stat.dev), String(stat.ino)]);
}
type Slot = ReturnType<InteractivePool["inventory"]>[number];
type Plan = ReturnType<InteractivePool["plan"]>;

/** Never repeat paths or other untrusted data from Git in the operator guidance. */
function refusal({ verdict, reason }: EligibilityResult) {
  if (verdict === "in-use") return "The checkout is in use.";
  if (reason.startsWith("Git lock ")) return "Git has a lock. Wait for the Git operation to finish.";
  if (reason.startsWith("Git operation ")) return "Finish the pending Git operation before returning this checkout.";
  if (reason.startsWith("untracked file ") || reason.startsWith("uncommitted change ") || reason.startsWith("submodule "))
    return "Local changes or submodule state need attention. Check git status and preserve your work.";
  if (reason === "unknown ignored path " + NIX_CONFIG)
    return NIX_CONFIG + " is not a recognized generated Nix symlink. Preserve the file and review it.";
  if (reason.startsWith("unknown ignored path ")) return "Ignored files outside the manifest could contain local work. Preserve them and review git status --ignored.";
  if (reason.includes(", not integrated") || reason === "exact tree without matching parent")
    return "Branch integration is unverified. Check that the current tip is integrated into the target branch.";
  return "Checkout safety could not be verified. Inspect the branch, Git state and generated files.";
}

export class InteractivePool {
  readonly repo = repository();
  private readonly tickets = new TicketStore(undefined, {}, false);
  private readonly treehouse = new TreehouseClient({ env: treehouseObserverEnv(process.env) });

  inventory() {
    const { repoKey, repoRoot } = this.repo;
    requireFact(validRepoKey(repoKey), "The repository key could not be verified.");
    requireFact(isDeepStrictEqual(repository(), this.repo), "Repository registration changed.");
    checkRepository(repoRoot, process.env);
    const rows = this.treehouse.manualInventory(repoRoot).map(row => {
      const number = basename(dirname(row.path));
      requireFact(/^[1-9]\d{0,8}$/.test(number), "The physical slot number is unclear.");
      const id = row.leaseHolder?.slice(("pa:" + repoKey + ":").length);
      const ticket = isCanonicalTicketId(id) && row.leaseHolder === deriveTreehouseLeaseHolder(repoKey, id) ? id : undefined;
      return { ...row, ticket, number, identity: physical(row.path) };
    });
    requireFact(new Set(rows.map(r => dirname(dirname(r.path)))).size <= 1, "Conflicting physical pool roots.");
    for (const keys of [rows.map(r => r.number), rows.map(r => r.identity), rows.flatMap(r => r.ticket ? [r.ticket] : [])])
      requireFact(new Set(keys).size === keys.length, "Multiple slots match the same ticket or physical identity.");
    return rows;
  }

  free(row: Slot) {
    return !row.leased && row.state === "available" && !row.attention && !row.processes
      && ownership(row.path).kind === "clear" && checkUnleasedCheckout({ ...this.repo, slot: row }) === "clean";
  }

  private evidence(row: Slot, bulk = false) {
    const { repoKey, repoRoot, targetBranch } = this.repo;
    const { ticket, path, leaseId, leaseHolder } = row;
    if (bulk && !ticket) throw new OutsideDoneSelection("Outside this repository's PA ticket leases.");
    requireFact(ticket && leaseId && leaseHolder && /^[\w.:-]{1,128}$/.test(leaseId), "No verified PA ticket lease.");
    const summary = TicketStore.readSummary(repoKey, ticket);
    const subject = this.tickets.get(ticket);
    requireFact(subject?.id === ticket && subject.project === repoKey && summary?.status === subject.status, "Ticket ownership is unverified.");
    if (bulk && subject.status !== "done") throw new OutsideDoneSelection("Ticket is not Done.");
    requireFact(!row.attention && !row.processes && row.state === "leased" && !row.detached, "Treehouse reports use or a reservation.");
    const link = requireTicketLinkedBranch(subject, repoKey);
    requireFact(link.state === "materialized" && /^[a-f0-9]{40}$/.test(link.headSha ?? "")
      && (!row.branch || row.branch === link.branch), "The materialized ticket branch is unverified.");
    const binding = { repoKey, ticket, path, leaseId, leaseHolder, branch: link.branch };
    const saved = readWorktreeBindings().find(b => b.repoKey === repoKey && b.leaseId === leaseId);
    requireFact(!saved || isDeepStrictEqual({ ...saved, branch: saved.branch ?? link.branch }, binding), "The saved assignment conflicts with this lease.");
    const git = gitReader(process.env);
    const primary = authenticatePrimaryRepository(git, repoRoot);
    const checkout = authenticateLinkedCheckout(git, primary, path);
    const target = git(["rev-parse", "--verify", "--end-of-options", "refs/heads/" + targetBranch + "^{commit}"], repoRoot).toString().trim();
    const policy = readPolicy(repoKey);
    const identity = digest([row, primary.fingerprint, checkout.fingerprint, link, saved, target, policy, subject.status]);
    return { binding, identity, policy, subject, checkoutIdentity: digest([primary.fingerprint, checkout.fingerprint]) };
  }

  plan(row: Slot, bulk: boolean) {
    const { binding, identity, policy, subject, checkoutIdentity } = this.evidence(row, bulk);
    const { repoKey, ticket, leaseId, leaseHolder, path } = binding;
    const receipts = readQueue().filter(e => e.repo === repoKey && (e.lease === leaseId || e.path === path));
    // Receipts follow the lease, even if a slot is later assigned to the same
    // ticket. A new approval cannot reconcile or retry an earlier operation.
    const prior = receipts.filter(pending);
    if (prior.length) {
      const pool = this.inventory();
      const unresolved = prior.find(e => e.lease === leaseId || pool.some(s => s.leaseId === e.lease));
      if (unresolved) throw new ManualBlock("An earlier return is unresolved. " + reconcileHint(leaseKey(unresolved)));
      requireFact(isDeepStrictEqual(pool.find(s => s.path === path), row), "The selected lease changed during inspection.");
    }
    const lease = digest([repoKey, this.repo.repoRoot, path, leaseId, leaseHolder]);
    requireFact(!subject.comments.some(c => ["ppa-worktree-return/v1 ", "pa-worktree-return/v2 "].some(p => c.content.startsWith(p + lease + " ")))
      && !receipts.some(e => e.lease === leaseId && (e.path !== path || e.ticket !== ticket || terminal(e) || e.operation || e.receipt)), "An earlier attempt needs operator review.");
    const registry = ownership(path);
    requireFact(registry.kind === "clear", registry.kind === "busy" ? "A PA deployment uses this checkout."
      : registry.kind === "unproven" && registry.reason === "registry-over-limit"
        ? "The idle PA registry exceeds the 256 MiB manual inspection limit. Ask the PA maintainer to inspect it."
        : "PA ownership is unverified.");
    const slot = { path, leased: row.leased, leaseId, leaseHolder, state: row.state, processes: row.processes };
    const result = evaluateWorktreeReturn({ ...this.repo, slot, pool: [slot], manualNix: true, bindings: [binding], manifest: policy.manifest,
      owners: () => registry.owners, ticketStatus: () => subject.status, explicitSelection: !bulk });
    requireFact((result.verdict === "ready" || result.verdict === "generated-to-move") && result.tip && result.proof,
      refusal(result));
    const manualNix = result.generated.includes(NIX_CONFIG) && !manifestMatches(policy.manifest, NIX_CONFIG);
    const inventory: string[] = [];
    let length = 0;
    const files = result.generated.map(name => this.generated(row, name, policy.manifest, manualNix, line => {
      length += line.length + 1;
      requireFact(length <= 8000, "The full return plan cannot be displayed safely. Keep the checkout leased.");
      inventory.push(line);
    }));
    const approval = { identity, status: subject.status, tip: result.tip, proof: result.proof, generated: result.generated,
      manualNix, inventoryDigest: digest(files) };
    const identifiers = [repoKey, this.repo.repoRoot, this.repo.targetBranch, path, binding.branch, ...approval.generated];
    requireFact(identifiers.every(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)), "The return plan contains unsafe characters.");
    const details = [
      "Repository " + repoKey + " · " + this.repo.repoRoot,
      "Ticket " + ticket + " · slot " + row.number + " · " + path,
      "Branch " + binding.branch + " · HEAD " + approval.tip,
      "Integrated into " + this.repo.targetBranch + " · " + approval.proof,
      "Lease " + leaseId + " · holder " + leaseHolder,
      ...(prior.length ? ["An earlier return for this slot is unresolved. Confirm only the new lease. The earlier receipt will be kept."] : []),
      ...(inventory.length ? ["Move to recoverable Trash (relative to this slot). Symlinks move without following their targets.",
        ...inventory] : ["Nothing will move to Trash."]),
    ].join("\n");
    requireFact(details.length <= 8000, "The full return plan cannot be displayed safely.");
    return { row, binding, approval, files, details, receipts, checkoutIdentity };
  }

  private generated(row: Slot, name: string, manifest: string[], manualNix: boolean, display?: (line: string) => void) {
    const hash = createHash("sha256");
    const changed = "Generated files changed during confirmation.";
    try {
      const gap = ignoredPathGap(manifest, row.path, "", name, {
        left: MAX_COVERAGE_ENTRIES, manualNix,
        visit(path, stat) {
          requireFact(!/[^ -~]/.test(path) && !path.includes("\\"), "An ignored name cannot be displayed safely. Keep the checkout leased.");
          requireFact(path === NIX_CONFIG ? stat.isSymbolicLink() : !path.split("/").some(part =>
            /(?:^|[._-])(?:env|envrc|secrets?|credentials?|private|local|tokens?|passwords?|pem|key|p12|pfx|npmrc|netrc|ssh|aws|gnupg|kube|git|configstore|config|docker|auth|gpg|mozilla|apikey|passwd|keystore|pypirc|gitconfig|gitcredentials|direnv|tfstate)(?:[._-]|$)|^id_(?:rsa|ed25519|ecdsa|dsa)/i.test(part)),
          "An ignored path may contain private data or local settings. Preserve it and inspect the checkout.");
          const type = stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "symlink" : "file";
          const target = stat.isSymbolicLink() ? readlinkSync(join(row.path, path), { encoding: "buffer" }).toString("hex") : "";
          hash.update(JSON.stringify([path, type, target, ...[stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]));
          display?.(type + " " + JSON.stringify(path + (stat.isDirectory() ? "/" : ""))
            + (manualNix && path === NIX_CONFIG ? " (one-time confirmation outside the manifest)" : ""));
        },
      });
      requireFact(!gap, changed);
      return hash.digest("hex");
    } catch (error) {
      if (error instanceof ManualBlock) throw error;
      throw new ManualBlock(changed);
    }
  }

  async submit(plan: Plan) {
    const { row, binding, approval } = plan;
    const { repoKey, repoRoot, targetBranch } = this.repo;
    const data = getDataDir();
    let entered = false;
    return withProcessorLock(data, async () => {
      const rows = readQueue();
      const relevant = rows.filter(e => e.repo === repoKey && (e.lease === binding.leaseId || e.path === row.path));
      requireFact(isDeepStrictEqual(relevant, plan.receipts), "Prior return records changed during confirmation.");
      const previous = new Set(relevant.filter(pending).map(e => e.lease));
      const verify = (moved: number) => {
        const current = this.evidence(row);
        requireFact(current.identity === approval.identity && isDeepStrictEqual(rows, readQueue()), "Checkout identity or return records changed.");
        requireFact(gitReader(process.env)(["rev-parse", "--verify", "HEAD"], row.path).toString().trim() === approval.tip,
          "The approved HEAD changed.");
        for (let i = moved; i < approval.generated.length; i++)
          requireFact(plan.files[i] === this.generated(row, approval.generated[i]!, current.policy.manifest, approval.manualNix), "Generated files changed during confirmation.");
      };
      const effect = new ReturnEffect({
        tickets: this.tickets, treehouse: this.treehouse, get trash() { return new TrashStore(); },
        approval, verify, policy: readPolicy, bindings: () => [binding],
        verifyRollback() {
          // A changed target, manifest or receipt stops submission. None of
          // them identifies the checkout that must get its own files back.
          const git = gitReader(process.env);
          const primary = authenticatePrimaryRepository(git, repoRoot);
          const checkout = authenticateLinkedCheckout(git, primary, row.path);
          requireFact(digest([primary.fingerprint, checkout.fingerprint]) === plan.checkoutIdentity
            && git(["symbolic-ref", "--quiet", "HEAD"], row.path).toString().trim() === "refs/heads/" + binding.branch
            && git(["rev-parse", "--verify", "HEAD"], row.path).toString().trim() === approval.tip,
          "Checkout changed before rollback.");
        },
        observe: () => {
          const pool = this.inventory();
          if (pool.some(s => s.leaseId && previous.has(s.leaseId))) return undefined;
          const slot = pool.find(s => s.path === row.path);
          if (!slot || slot.leased && slot.leaseId === row.leaseId && !isDeepStrictEqual(slot, row)) return undefined;
          const registry = ownership(row.path);
          if (registry.kind === "unproven") return undefined;
          return { registry: registry.kind, owners: registry.owners, slots: pool.map(s => ({
            path: s.path, leased: s.leased, state: s.state, processCount: s.processes, checkoutIdentity: s.identity,
            ownerState: s.attention ? "reserved" : "none", attention: s.attention ? ["reserved"] : [],
            ...(s.leased ? { leaseId: s.leaseId!, holder: s.leaseHolder! } : {}),
          })) };
        },
        submitting(repo, lease, receipt) {
          verify(approval.generated.length);
          let entry = rows.find(e => e.repo === repo && e.lease === lease);
          if (!entry) {
            entry = { repo, lease, ticket: binding.ticket, path: row.path, state: "ready", reason: "" };
            rows.push(entry);
          }
          if (entry.path !== row.path || entry.ticket !== binding.ticket || terminal(entry) || entry.operation || entry.receipt) throw new Error();
          Object.assign(entry, { state: "submitting", receipt, operation: receipt.operation });
          return saveQueue(data, rows).find(e => e.operation === receipt.operation)!.receipt!;
        },
      });
      entered = true;
      const result = effect.run(repoRoot, targetBranch, binding);
      if (result.outcome === "released" || result.outcome === "uncertain") {
        const entry = rows.find(e => e.repo === repoKey && e.lease === binding.leaseId);
        try {
          if (entry?.operation !== result.operation || entry.state !== "submitting") throw new Error();
          entry.state = result.outcome;
          entry.reason = result.outcome;
          const saved = saveQueue(data, rows).find(e => e.operation === result.operation);
          if (!isDeepStrictEqual(saved, entry)) throw new Error();
        } catch {
          // The conditional request already ran. Preserve the operation and
          // its observed outcome even if publishing the final state failed.
          return { outcome: "record-incomplete" as const, operation: result.operation, observed: result.outcome };
        }
      }
      return result;
    }).catch(error => {
      if (!entered && (isInstance(error, ProcessorBusy) || isInstance(error, PolicyLockUnavailable)))
        throw new ManualBlock("Another return or policy operation holds the lock. Wait for it to finish before inspecting again.");
      throw error;
    });
  }
}

export function reconcileHint(key: string) {
  return "Preserve the receipt and ask the PA maintainer to verify the original lease. This build lacks trusted observer coverage. " +
    "Only with coverage and verified absence can an operator record release using ppa worktree-return reconcile --lease " + key + ".";
}
