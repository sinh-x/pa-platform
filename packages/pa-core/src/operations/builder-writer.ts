// Writer claim (PAP-406, DC-7): a running Builder Manager takes the ticket
// checkout's single-writer lease so it can implement directly, then gives it
// back. The lease is held for the Manager's runtime process, so it outlives
// the short helper that takes it and frees itself when the session dies.
import { existsSync, readFileSync } from "node:fs";
import {
  BuilderSessionError, acquireTicketCheckoutLease, inspectTicketCheckoutWriter, readBuilderWriterClaim, releaseBuilderWriterClaim,
  repositoryWriteGuardPath, writeBuilderWriterClaim, type BuilderSessionDependencies,
} from "../deploy/builder-session.js";
import { TreehouseClient, deriveTreehouseLeaseHolder } from "../deploy/treehouse.js";
import { activeWriterCheckout, parseRepositoryWriteGuardConfig, type RepositoryWriteGuardConfig } from "../policies/repository-write-guard.js";
import { noteBuilderManagerActivity, resolveBuilderManagerCaller, type BuilderManagerCallerDependencies } from "./builder-manager-caller.js";

export type BuilderWriterAction = "claim" | "release" | "status";
export const BUILDER_WRITER_ACTIONS: readonly BuilderWriterAction[] = ["claim", "release", "status"];

export interface BuilderWriterOptions extends BuilderManagerCallerDependencies {
  /** From the calling runtime's profile: can a Manager session edit in the ticket checkout? */
  readonly managerWriteSupported?: boolean;
  readonly unsupportedReason?: string;
  readonly session?: BuilderSessionDependencies;
}

export interface BuilderWriterResult {
  readonly action: BuilderWriterAction;
  readonly state: "claimed" | "released" | "not-claimed" | "held-by-other" | "free";
  readonly ticket: string;
  readonly managerDeploymentId: string;
  readonly checkout?: string;
  readonly holder?: { deploymentId: string; mode: string; runtime: string };
  readonly message: string;
}

function guardOf(deploymentDirectory: string): RepositoryWriteGuardConfig | undefined {
  const path = repositoryWriteGuardPath(deploymentDirectory);
  try { return existsSync(path) ? parseRepositoryWriteGuardConfig(readFileSync(path, "utf8")) : undefined; } catch { return undefined; }
}

export function runBuilderWriter(action: BuilderWriterAction, options: BuilderWriterOptions = {}): BuilderWriterResult {
  const caller = resolveBuilderManagerCaller(`Writer ${action}`, options);
  const base = { action, ticket: caller.ticket, managerDeploymentId: caller.deploymentId };
  const guard = guardOf(caller.deploymentDirectory);
  const held = guard ? activeWriterCheckout(guard) : undefined;

  if (action === "claim") {
    if (held) return { ...base, state: "claimed", checkout: held, message: `This Manager already holds the writer claim. Write only inside ${held}.` };
    if (options.managerWriteSupported !== true) throw new BuilderSessionError("Writer claim not taken: Manager direct write is not supported on this runtime.", {
      condition: "No lease was taken and no checkout was allocated", source: "Runtime capability profile, Manager direct write",
      reason: options.unsupportedReason ?? "this runtime does not declare Manager direct write as supported",
      correction: "Delegate the work to an Implement session with the delegate operation. Impact: none. Actor: agent. New approval: not required. Prerequisite: none",
      resumeAction: "Use delegate; a writer claim needs a runtime that supports Manager direct write",
    });
    if (!guard) throw new BuilderSessionError("Writer claim not taken: this Manager session has no write guard record.", {
      condition: "No lease was taken and no checkout was allocated", source: "Manager deployment directory",
      reason: "the write guard record written at launch is missing or unreadable, so a claim could not be bounded to the ticket checkout",
      correction: "Ask the operator to relaunch the Manager session. Impact: none. Actor: operator. New approval: not required. Prerequisite: none",
      resumeAction: "Claim again from the relaunched session; the caller is checked again",
    });
    if (!caller.pid) throw new BuilderSessionError("Writer claim not taken: the Manager session's process is not recorded yet.", {
      condition: "No lease was taken and no checkout was allocated", source: "Deployment registry record of this Manager",
      reason: "the lease is held for the session's runtime process, and the registry has no process ID for this deployment",
      correction: "Wait a few seconds and claim again. Impact: none. Actor: agent. New approval: not required. Prerequisite: the session is running",
      resumeAction: "Claim again; the registry is read again",
    });
    // A leftover record from a lease this Manager no longer holds must not survive a new claim.
    if (readBuilderWriterClaim(caller.deploymentDirectory)) releaseBuilderWriterClaim(caller.deploymentDirectory);
    const lease = acquireTicketCheckoutLease({ mode: "manager", repoKey: caller.repoKey, repoRoot: caller.repoRoot, ticket: caller.ticket, runtime: caller.runtime,
      deploymentId: caller.deploymentId, deploymentDirectory: caller.deploymentDirectory, pid: caller.pid }, options.session);
    writeBuilderWriterClaim(caller.deploymentDirectory, lease, caller.deploymentId);
    noteBuilderManagerActivity(caller, `Writer claim taken for ${caller.ticket}: ${lease.checkout}`, "builder_writer_claim", { checkout: lease.checkout, ticket: caller.ticket });
    return { ...base, state: "claimed", checkout: lease.checkout,
      message: `Writer claim taken. This Manager may now write and commit only inside ${lease.checkout}. No Implement session can start for ${caller.ticket} until you release the claim or this session ends.` };
  }

  if (action === "release") {
    const claim = readBuilderWriterClaim(caller.deploymentDirectory);
    if (!claim) return { ...base, state: "not-claimed", message: "This Manager holds no writer claim. Nothing was changed." };
    const status = releaseBuilderWriterClaim(caller.deploymentDirectory);
    if (status !== "released" && status !== "absent" && status !== "token-mismatch") throw new BuilderSessionError("Writer claim not released: the lease could not be removed.", {
      condition: "The claim record is kept; the lease state is unknown", source: "Single-writer lease of the ticket checkout",
      reason: `the lease release answered ${status}`,
      correction: "Inspect the lease with the builder-writer status action. Impact: read-only. Actor: agent or operator. New approval: not required. Prerequisite: keep the checkout and its lease file",
      resumeAction: "Release again after the status is understood; the lease is checked again",
    });
    noteBuilderManagerActivity(caller, `Writer claim released for ${caller.ticket}: ${claim.checkout}`, "builder_writer_release", { checkout: claim.checkout, ticket: caller.ticket });
    return { ...base, state: "released", checkout: claim.checkout,
      message: status === "released" ? `Writer claim released. This Manager can no longer write in ${claim.checkout}; an Implement session can now start for ${caller.ticket}.`
        : `This Manager no longer held the lease for ${claim.checkout}; the leftover claim record was removed.` };
  }

  if (held) return { ...base, state: "claimed", checkout: held, holder: { deploymentId: caller.deploymentId, mode: "manager", runtime: caller.runtime }, message: `This Manager holds the writer claim for ${held}.` };
  // Read-only: look up an existing checkout, never allocate one.
  let checkout: string | undefined;
  try {
    const holder = deriveTreehouseLeaseHolder(caller.repoKey, caller.ticket);
    checkout = (options.session?.treehouse ?? new TreehouseClient()).status(caller.repoRoot).find(entry => entry.leased && entry.leaseHolder === holder)?.path;
  } catch { /* reported as no checkout below */ }
  if (!checkout) return { ...base, state: "free", message: `No ticket checkout was found for ${caller.ticket}; nobody is writing. A claim or an Implement launch will create it.` };
  const writer = inspectTicketCheckoutWriter(caller.repoRoot, checkout);
  if (writer.state === "live" && writer.holder) return { ...base, state: "held-by-other", checkout, holder: { deploymentId: writer.holder.deploymentId, mode: writer.holder.mode, runtime: writer.holder.runtime },
    message: `Deployment ${writer.holder.deploymentId} (builder/${writer.holder.mode} on ${writer.holder.runtime}) is writing in ${checkout}.` };
  return { ...base, state: "free", checkout, message: writer.state === "absent" ? `Nobody is writing in ${checkout}.` : `The last writer of ${checkout} is no longer running (lease state: ${writer.state}); a claim or an Implement launch will replace it.` };
}
