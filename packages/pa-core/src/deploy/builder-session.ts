// Bare Builder sessions (PAP-406, DC-1). The same admission runs on every
// runtime: Implement works in the ticket's Treehouse checkout and holds its
// single-writer lease; Manager starts at the canonical root with a write guard
// and takes no lease at launch.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BUILDER_WRITER_CLAIM_FILE, BUILDER_WRITER_CLAIM_SCHEMA, REPOSITORY_WRITE_GUARD_FILE, REPOSITORY_WRITE_GUARD_SCHEMA,
  parseBuilderWriterClaim, type BuilderWriterClaim, type RepositoryWriteGuardConfig,
} from "../policies/repository-write-guard.js";
import { formatBoundedFiveFieldDiagnostic, listRepos, resolveRepoExecutionPath } from "../repos.js";
import { TicketStore } from "../tickets/store.js";
import type { DocRef } from "../tickets/types.js";
import type { DeployMode, RuntimeName } from "../types.js";
import { isPlainInteractiveMode } from "./control.js";
import {
  acquireRepositoryMutationLease, inspectRepositoryMutationLease, readProcessFingerprint, releaseRepositoryMutationLease, repositoryMutationLeasePath,
  type RepositoryAdmissionDependencies, type RepositoryMutationLease,
} from "./repository-admission.js";
import { TreehouseClient, type TreehouseLeaseEvidence } from "./treehouse.js";

export type BareBuilderMode = "implement" | "manager";

/** Bare Builder is the builder team's profile-free interactive implement and manager modes. */
export function bareBuilderMode(team: string | undefined, mode: DeployMode | undefined): BareBuilderMode | undefined {
  if (team?.toLowerCase() !== "builder" || !mode || !isPlainInteractiveMode(mode)) return undefined;
  return mode.id === "implement" || mode.id === "manager" ? mode.id : undefined;
}

/** Runtime capability tiers a bare Builder depends on (DC-4). Data only. */
export const BARE_BUILDER_CAPABILITY_IDS = ["BB-CHECKOUT-LEASE", "BB-WRITE-GUARD", "BB-DELEGATE-HEADLESS", "BB-PA-TOOLS", "BB-MANAGER-WRITE"] as const;
export type BareBuilderCapabilityId = (typeof BARE_BUILDER_CAPABILITY_IDS)[number];
export const BARE_BUILDER_CAPABILITY_LABELS: Readonly<Record<BareBuilderCapabilityId, string>> = Object.freeze({
  "BB-CHECKOUT-LEASE": "ticket-checkout lease",
  "BB-WRITE-GUARD": "write guard",
  "BB-DELEGATE-HEADLESS": "delegate headless",
  "BB-PA-TOOLS": "in-session PA tools",
  "BB-MANAGER-WRITE": "Manager direct write",
});

export interface BuilderSessionDependencies {
  readonly treehouse?: TreehouseClient;
  readonly tickets?: Pick<TicketStore, "get">;
  readonly lease?: Partial<RepositoryAdmissionDependencies>;
  /** Linked worktree roots of one repository; defaults to `git worktree list`. */
  readonly listWorktrees?: (repoRoot: string) => readonly string[];
  readonly resolveRepository?: (repo: string | undefined, cwd: string) => { repoKey: string; repoRoot: string; worktreeKind: "primary" | "linked" };
}

export interface BuilderSessionRequest {
  readonly ticket?: string;
  readonly repo?: string;
  readonly cwd: string;
  readonly runtime: RuntimeName;
  readonly deploymentId: string;
  readonly deploymentDirectory: string;
}

export interface TicketCheckoutLease {
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly ticket: string;
  readonly checkout: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly treehouse: TreehouseLeaseEvidence;
  readonly lease: RepositoryMutationLease;
  readonly leasePath: string;
}

export interface BuilderImplementSession extends TicketCheckoutLease {
  readonly kind: "implement";
  /** Releases the writer lease. The Treehouse checkout stays leased to the ticket. */
  release(): string;
}

export interface BuilderManagerSession {
  readonly kind: "manager";
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly ticket: string;
  readonly guardPath: string;
  readonly guard: RepositoryWriteGuardConfig;
  /** Releases a writer claim the Manager still holds; safe to call when none exists. */
  release(): string;
}

export class BuilderSessionError extends Error {
  constructor(headline: string, fields: Parameters<typeof formatBoundedFiveFieldDiagnostic>[0], readonly holderDeploymentId?: string) {
    super(`${headline}\n\n${formatBoundedFiveFieldDiagnostic(fields)}`);
    this.name = "BuilderSessionError";
  }
}

const TICKET_ID = /^[A-Z]+-\d+$/;
const label = (mode: BareBuilderMode): string => mode === "implement" ? "Builder Implement" : "Builder Manager";

function resolveRepository(dependencies: BuilderSessionDependencies, repo: string | undefined, cwd: string): { repoKey: string; repoRoot: string; worktreeKind: "primary" | "linked" } {
  if (dependencies.resolveRepository) return dependencies.resolveRepository(repo, cwd);
  return resolveRepoExecutionPath(repo, cwd, { allowLinkedWorktreeCwd: repo === undefined });
}

/** Ticket exists and belongs to the repository's project. No Treehouse or lease effect. */
export function assertBuilderTicket(mode: BareBuilderMode, ticket: string | undefined, repoKey: string, tickets: Pick<TicketStore, "get"> = new TicketStore()): string {
  const notStarted = `${label(mode)} not started`;
  if (!ticket || !TICKET_ID.test(ticket)) throw new BuilderSessionError(`${notStarted}: a ticket is required.`, {
    condition: "The session was not started and no checkout or lease was touched", source: "Builder session admission, ticket check",
    reason: ticket ? "the --ticket value is not a ticket ID such as PAP-123" : "no --ticket was given, and a Builder session always works on one ticket",
    correction: "Add --ticket with the exact ticket ID. Impact: none. Actor: operator. New approval: not required. Prerequisite: the ticket exists in this repository's project",
    resumeAction: "Run the same deploy command again with --ticket; admission is checked again",
  });
  const row = tickets.get(ticket);
  if (!row || row.project !== repoKey) throw new BuilderSessionError(`${notStarted}: ticket ${ticket} does not belong to repository ${repoKey}.`, {
    condition: "The session was not started and no checkout or lease was touched", source: "Builder session admission, ticket and project check",
    reason: row ? `ticket ${ticket} is in project ${String(row.project).slice(0, 80)}, not ${repoKey}` : `ticket ${ticket} was not found in the ticket store`,
    correction: "Check the ticket ID and the repository. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: launch from the ticket's own registered repository or pass it with --repo",
    resumeAction: "Run the deploy command again with the matching ticket and repository; admission is checked again",
  });
  return ticket;
}

function gitPath(checkout: string, flag: string): string {
  return realpathSync(resolve(checkout, execFileSync("git", ["rev-parse", flag], { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()));
}

/**
 * Treehouse acquire-or-reuse for holder pa:<repo>:<ticket>, then the implement
 * mutation lease for `pid` (default: this process). A live holder refuses; a
 * dead holder is replaced without force. Shared by Implement admission and the
 * Manager writer claim, so both contend for the same single-writer lease.
 */
export function acquireTicketCheckoutLease(input: {
  mode: BareBuilderMode; repoKey: string; repoRoot: string; ticket: string; runtime: RuntimeName;
  deploymentId: string; deploymentDirectory: string; pid?: number;
}, dependencies: BuilderSessionDependencies = {}): TicketCheckoutLease {
  const notStarted = input.mode === "implement" ? "Builder Implement not started" : "Writer claim not taken";
  let treehouse: TreehouseLeaseEvidence, gitDir: string, gitCommonDir: string;
  try {
    treehouse = (dependencies.treehouse ?? new TreehouseClient()).acquireOrReuse(input.repoRoot, input.repoKey, input.ticket);
    gitDir = gitPath(treehouse.path, "--absolute-git-dir");
    gitCommonDir = gitPath(treehouse.path, "--git-common-dir");
    if (gitCommonDir !== realpathSync(resolve(input.repoRoot, ".git")) || gitDir === gitCommonDir) throw new Error("the Treehouse path is not a linked worktree of this repository");
  } catch (error) {
    throw new BuilderSessionError(`${notStarted}: the ticket checkout for ${input.ticket} is not available.`, {
      condition: "No writer lease was taken and no session was started", source: "Treehouse ticket checkout for this repository",
      reason: `Treehouse could not provide one verified checkout for ${input.ticket} (${(error instanceof Error ? error.message : String(error)).slice(0, 700)}). PA does not fall back to the canonical checkout`,
      correction: "Inspect the pool with treehouse status in the repository. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: the supported Treehouse version is installed; keep existing leases and branches",
      resumeAction: "Run the same command again once Treehouse shows at most one checkout for this ticket; admission is checked again",
    });
  }
  const acquisition = acquireRepositoryMutationLease({
    canonicalRepoKey: input.repoKey, canonicalRepoRoot: input.repoRoot, worktreeRoot: treehouse.path,
    expectedGitDir: gitDir, expectedGitCommonDir: gitCommonDir,
    deploymentId: input.deploymentId, deploymentDirectory: input.deploymentDirectory, runtime: input.runtime,
    mode: input.mode, team: "builder", ticket: input.ticket, launchMode: "foreground", replaceDeadHolder: true,
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    ...(dependencies.lease ? { dependencies: dependencies.lease } : {}),
  });
  if (acquisition.status === "rejected") {
    // The Pi path of the primitive rejects without the lease attached; read the holder for the message.
    const holder = acquisition.evidenceState !== "live" ? undefined : acquisition.lease ?? (() => {
      try { return inspectRepositoryMutationLease(input.repoRoot, { getProcessFingerprint: dependencies.lease?.getProcessFingerprint ?? readProcessFingerprint, worktreeRoot: treehouse.path, slot: "implement" }).lease; }
      catch { return undefined; }
    })();
    if (holder) throw new BuilderSessionError(`${notStarted}: deployment ${holder.deploymentId} is already writing in the ${input.ticket} checkout.`, {
      condition: "No second writer was started; the checkout was not changed", source: "Single-writer lease of the ticket checkout",
      reason: `deployment ${holder.deploymentId} (builder/${holder.mode} on ${holder.runtime}) holds the lease for ${treehouse.path} and its process is alive. Only one session may write in a ticket checkout at a time`,
      correction: `Wait for deployment ${holder.deploymentId} to finish, or have its Manager release the writer claim. Impact: none. Actor: operator. New approval: not required. Prerequisite: do not remove the lease file`,
      resumeAction: "Run the same command again after that deployment has ended or released; admission is checked again",
    }, holder.deploymentId);
    throw new BuilderSessionError(`${notStarted}: the ${input.ticket} checkout has ownership evidence that could not be verified.`, {
      condition: "No writer lease was taken and no session was started", source: "Single-writer lease of the ticket checkout",
      // Only the owner's reason: its own five fields must not appear inside this message's fields.
      reason: `the lease check found ${acquisition.evidenceState} ownership evidence in ${treehouse.path}: ${(/Reason: (.*?)\. Correction:/s.exec(acquisition.diagnostic)?.[1] ?? "it could not be read as a valid lease").slice(0, 400)}`,
      correction: "Inspect the ownership evidence in the checkout with the repository owner. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: keep the checkout and its evidence files",
      resumeAction: "Run the same command again once the evidence is settled; admission is checked again",
    });
  }
  return Object.freeze({ repoKey: input.repoKey, repoRoot: input.repoRoot, ticket: input.ticket, checkout: treehouse.path, gitDir, gitCommonDir,
    treehouse, lease: acquisition.lease, leasePath: acquisition.leasePath });
}

function releaseTicketCheckoutLease(held: Pick<TicketCheckoutLease, "repoRoot" | "checkout" | "gitDir">, ownershipToken: string): string {
  try {
    return releaseRepositoryMutationLease({ canonicalRepoRoot: held.repoRoot, worktreeRoot: held.checkout, repositoryGitDir: held.gitDir, slot: "implement", ownershipToken }).status;
  } catch (error) { return `failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`; }
}

/** DC-1, implement: ticket and project check, checkout, lease before spawn. */
export function admitBuilderImplement(request: BuilderSessionRequest, dependencies: BuilderSessionDependencies = {}): BuilderImplementSession {
  const repository = resolveRepository(dependencies, request.repo, request.cwd);
  const ticket = assertBuilderTicket("implement", request.ticket, repository.repoKey, dependencies.tickets);
  const held = acquireTicketCheckoutLease({ mode: "implement", repoKey: repository.repoKey, repoRoot: repository.repoRoot, ticket,
    runtime: request.runtime, deploymentId: request.deploymentId, deploymentDirectory: request.deploymentDirectory }, dependencies);
  let released: string | undefined;
  return Object.freeze({ kind: "implement" as const, ...held,
    release: () => released ??= releaseTicketCheckoutLease(held, held.lease.ownershipToken) });
}

function defaultWorktrees(repoRoot: string): string[] {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    return out.split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
  } catch { return []; }
}

/** Every registered repository root plus the linked worktrees seen now. */
export function observeRepositoryGuardRoots(dependencies: BuilderSessionDependencies = {}): string[] {
  const roots = new Set<string>();
  for (const repo of listRepos()) {
    if (!repo.path || !existsSync(repo.path)) continue;
    let root: string;
    try { root = realpathSync(repo.path); } catch { continue; }
    roots.add(root);
    for (const worktree of (dependencies.listWorktrees ?? defaultWorktrees)(root)) {
      try { roots.add(realpathSync(worktree)); } catch { /* a pruned worktree is not a write target */ }
    }
  }
  return [...roots].sort();
}

export function repositoryWriteGuardPath(deploymentDirectory: string): string { return resolve(deploymentDirectory, REPOSITORY_WRITE_GUARD_FILE); }
export function builderWriterClaimPath(deploymentDirectory: string): string { return resolve(deploymentDirectory, BUILDER_WRITER_CLAIM_FILE); }

/** DC-1, manager: canonical root, guard roots written for the session, no lease. */
export function admitBuilderManager(request: BuilderSessionRequest, dependencies: BuilderSessionDependencies = {}): BuilderManagerSession {
  const repository = resolveRepository(dependencies, request.repo, request.cwd);
  if (repository.worktreeKind !== "primary") throw new BuilderSessionError("Builder Manager not started: it must be launched from the repository's canonical root.", {
    condition: "The session was not started; nothing was changed", source: "Builder session admission, launch directory check",
    reason: "the launch directory is a linked worktree. A Manager coordinates from the canonical checkout and never writes there",
    correction: `Change to ${repository.repoRoot} and launch again. Impact: none. Actor: operator. New approval: not required. Prerequisite: the canonical checkout exists`,
    resumeAction: "Run the same deploy command from the canonical root; admission is checked again",
  });
  const ticket = assertBuilderTicket("manager", request.ticket, repository.repoKey, dependencies.tickets);
  mkdirSync(request.deploymentDirectory, { recursive: true });
  const roots = observeRepositoryGuardRoots(dependencies);
  if (!roots.includes(realpathSync(repository.repoRoot))) roots.push(realpathSync(repository.repoRoot));
  const guard: RepositoryWriteGuardConfig = Object.freeze({ schemaVersion: REPOSITORY_WRITE_GUARD_SCHEMA, deploymentId: request.deploymentId,
    roots: Object.freeze(roots), allowRoots: Object.freeze([realpathSync(request.deploymentDirectory)]), claimPath: builderWriterClaimPath(request.deploymentDirectory) });
  const guardPath = repositoryWriteGuardPath(request.deploymentDirectory);
  writeFileSync(guardPath, `${JSON.stringify(guard, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return Object.freeze({ kind: "manager" as const, repoKey: repository.repoKey, repoRoot: repository.repoRoot, ticket, guardPath, guard,
    release: () => releaseBuilderWriterClaim(request.deploymentDirectory) });
}

export function readBuilderWriterClaim(deploymentDirectory: string): BuilderWriterClaim | undefined {
  const path = builderWriterClaimPath(deploymentDirectory);
  if (!existsSync(path)) return undefined;
  try { return parseBuilderWriterClaim(readFileSync(path, "utf8")); } catch { return undefined; }
}

export function writeBuilderWriterClaim(deploymentDirectory: string, held: TicketCheckoutLease, deploymentId: string): BuilderWriterClaim {
  const claim: BuilderWriterClaim = Object.freeze({ schemaVersion: BUILDER_WRITER_CLAIM_SCHEMA, deploymentId, ticket: held.ticket, repoKey: held.repoKey,
    repoRoot: held.repoRoot, checkout: held.checkout, leasePath: held.leasePath, ownershipToken: held.lease.ownershipToken, claimedAt: new Date().toISOString() });
  writeFileSync(builderWriterClaimPath(deploymentDirectory), `${JSON.stringify(claim, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return claim;
}

/**
 * Release the Manager's writer lease and remove the claim record. Used by the
 * release action and by Manager finalize. Returns "none" when nothing was claimed.
 */
export function releaseBuilderWriterClaim(deploymentDirectory: string): string {
  const claim = readBuilderWriterClaim(deploymentDirectory);
  if (!claim) return "none";
  let status: string;
  try {
    status = releaseRepositoryMutationLease({ canonicalRepoRoot: claim.repoRoot, worktreeRoot: claim.checkout, slot: "implement", ownershipToken: claim.ownershipToken }).status;
  } catch (error) { status = `failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`; }
  // "absent" and "token-mismatch" mean this Manager no longer holds the lease
  // (released already, or replaced after its process was seen dead).
  if (status === "released" || status === "absent" || status === "token-mismatch") rmSync(builderWriterClaimPath(deploymentDirectory), { force: true });
  return status;
}

/** Who holds the writer lease of a ticket checkout right now, without changing anything. */
export function inspectTicketCheckoutWriter(repoRoot: string, checkout: string): { state: string; holder?: Pick<RepositoryMutationLease, "deploymentId" | "mode" | "runtime" | "ticket"> } {
  if (!existsSync(repositoryMutationLeasePath(checkout, "implement"))) return { state: "absent" };
  const inspection = inspectRepositoryMutationLease(repoRoot, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: checkout, slot: "implement" });
  const lease = inspection.lease;
  return { state: inspection.state, ...(lease ? { holder: { deploymentId: lease.deploymentId, mode: lease.mode, runtime: lease.runtime, ...(lease.ticket ? { ticket: lease.ticket } : {}) } } : {}) };
}

/** Approved-plan references for a Builder primer (DC-5): analysis packages and reports attached to the ticket. */
export function approvedPlanReferences(ticket: string | undefined, tickets: Pick<TicketStore, "get"> = new TicketStore()): Array<Pick<DocRef, "path" | "type" | "primary">> {
  if (!ticket) return [];
  let refs: readonly DocRef[] = [];
  try { refs = tickets.get(ticket)?.doc_refs ?? []; } catch { return []; }
  return refs.filter(ref => typeof ref.path === "string" && (/analysis-package\.json$/.test(ref.path) || /\.html?$/.test(ref.path)))
    .map(ref => ({ path: ref.path, type: ref.type, primary: ref.primary === true }));
}
