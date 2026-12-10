import { createHash, randomUUID } from "node:crypto";
import { RepositoryRefError } from "./repository-ref-error.js";
import { LOCAL_GIT_CONTROL_FLAGS, assertSupportedGitMetadataRead } from "./local-git-effects.js";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  constants as fsConstants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { advanceDirectAuthoritySnapshot, advanceParentAuthoritySnapshot, readParentChildSettlementRegistry, queryDeploymentStatus, queryReadonlyHelperRegistry } from "../registry/index.js";
import { formatBoundedFiveFieldDiagnostic, loadReposYaml, MAX_REPOSITORY_DIAGNOSTIC_CHARS } from "../repos.js";
import { readReviewEvidenceFile } from "../validation/review-contract.js";
import { validateBranchNameForTicket } from "../tickets/git-validation.js";
import type { RuntimeName } from "../types.js";
import { assertSupportedRuntime, runtimeBinaryName } from "./runtime-config.js";
import { authenticateNativeExecutionRestart, assertNativeRestartProcessDead, type NativeExecutionRestartSource } from "./execution-restart.js";
import type { ExecutionPlan, ReviewCheckoutEvidence } from "./plan.js";
import { validateCanonicalDeploymentId, validateReviewCheckoutCorrelationEvidence } from "./correlation.js";
import { organizerStartSubject, readAdvisoryStart, readOrganizerStart } from "../operations/runtime.js";
import { withPreparedRepositoryTicketOwner, withRepositoryRefExclusionOwner, observeReadonlyRepositoryTicketSlot, type RepositoryRefExclusion, type PreparedTicketCapacityTransaction } from "./ticket-concurrency.js";

export const REPOSITORY_REVIEW_RESERVATION_FILE = "pa-repository-review.reservation.json";

/** Protected launcher capability. Never include token or authorization in public projections. */
export interface RepositoryReviewReservation {
  readonly schemaVersion: 1;
  readonly reservationToken: string;
  readonly deploymentId: string;
  readonly authorizationId: string;
  readonly reservedAt: string;
  readonly checkout: ReviewCheckoutEvidence;
}

export interface RepositoryReviewFinalEvidence {
  readonly deploymentId: string;
  readonly checkout: ReviewCheckoutEvidence;
  readonly finalGitSnapshot: RepositoryGitSnapshot;
  readonly leaseDisposition: "retained";
}

export const REPOSITORY_MUTATION_LEASE_FILE = "pa-repository-mutation.lease.json";
export const REPOSITORY_MUTATION_BORROWER_FILE = "pa-repository-mutation.borrower.json";
export const REPOSITORY_IMPLEMENT_LEASE_FILE = "pa-repository-mutation.implement.lease.json";
export const REPOSITORY_CHILD_SETTLEMENT_FILE = "pa-repository-child-settlement.json";
const REPOSITORY_SCOPED_IMPLEMENT_FILE = "pa-repository-scoped-implement.json";
export const MAX_REPOSITORY_CHILD_SETTLEMENT_BYTES = 1_048_576;

function settlementPending(gitDir: string): boolean {
  return reviewReservationPresent(join(gitDir, REPOSITORY_CHILD_SETTLEMENT_FILE))
    || reviewReservationPresent(join(gitDir, REPOSITORY_SCOPED_IMPLEMENT_FILE));
}

function settlementDiagnostic(reason: string): string {
  return formatBoundedFiveFieldDiagnostic({ condition: "terminal child settlement blocked", source: "protected repository settlement owner",
    reason, correction: "preserve the exact checkout and retained proof; reconcile the named evidence with its runtime owner",
    resumeAction: "resume the same settlement only after the conflict is resolved; do not launch another writer or reuse approval" });
}
const REPOSITORY_SLOT_MUTEX_ANCHOR = "pa-repository-mutation.slots";
export const REPOSITORY_DIRTY_BORROW_APPROVAL_FILE = "repository-dirty-borrow.approval.json";
export const MAX_REPOSITORY_LEASE_BYTES = 64 * 1024;
export const MAX_REPOSITORY_BORROWER_BYTES = 64 * 1024;
export const MAX_REPOSITORY_DIRTY_APPROVAL_BYTES = 64 * 1024;
export const MAX_GIT_STATUS_SUMMARY_CHARS = 1_024;

const MUTATION_MUTEX_FILE = "pa-repository-mutation.lease.lock";
const MUTEX_TIMEOUT_MS = 5_000;
const MUTEX_POLL_MS = 2;
export const REPOSITORY_BORROWER_CLEANUP_MS = 5_000;
const BORROWER_WAIT_POLL_MS = 100;
const MIN_BORROWER_TIMEOUT_SECONDS = 60;
const MAX_BORROWER_TIMEOUT_SECONDS = 7_200;
const STRING_FIELD_LIMIT = 4_096;

export type RepositoryAccess = "read-only" | "exclusive-builder" | "non-locking";
export type RepositoryEvidenceState = "absent" | "live" | "stale" | "malformed" | "oversized" | "root-conflicting";
export type RepositoryBorrowerEvidenceState = RepositoryEvidenceState;

export interface ProcessFingerprint {
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly bootId: string;
}

export type RepositoryGitStatusKind = "ordinary" | "rename-or-copy" | "unmerged" | "untracked" | "ignored";

export interface RepositoryGitStatusEntry {
  readonly recordIndex: number;
  readonly kind: RepositoryGitStatusKind;
  readonly xy: string;
  readonly path: string;
  readonly pathBase64: string;
  readonly sourcePath?: string;
  readonly sourcePathBase64?: string;
}

export interface RepositoryGitSnapshot {
  readonly branch: string;
  readonly head: string;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly dirty: boolean;
  readonly statusSummary: string;
  /** Lossless complete `git status --porcelain=v2 --untracked-files=all -z` bytes. */
  readonly statusPorcelainV2Base64?: string;
  readonly statusRecordCount?: number;
  readonly statusEntries?: readonly RepositoryGitStatusEntry[];
  /** SHA-256 over 8-byte-length-prefixed branch, HEAD, and raw status bytes. */
  readonly digestSha256?: string;
}

export type RepositoryDirtyBorrowClassificationKind = "active-ticket-produced" | "active-ticket-preserved";

export interface RepositoryDirtyBorrowClassification {
  readonly path: string;
  readonly classification: RepositoryDirtyBorrowClassificationKind;
}

export interface RepositoryDirtyBorrowApproval {
  readonly schemaVersion: 1;
  readonly receiptId: string;
  readonly approvalReference: string;
  readonly approvedAt: string;
  readonly action: "preserve-and-continue";
  readonly parentDeploymentId: string;
  readonly parentDeploymentDirectory: string;
  readonly parentProcessFingerprint: ProcessFingerprint;
  readonly parentLeaseEvidenceIdentity: string;
  readonly canonicalRepoKey: string;
  readonly canonicalRepoRoot: string;
  readonly worktreeRoot?: string;
  readonly ticket: string;
  readonly branch: string;
  readonly snapshot: RepositoryGitSnapshot;
  readonly classifications: readonly RepositoryDirtyBorrowClassification[];
  readonly plannedNewPaths: readonly string[];
}

export type RepositoryAdmissionLaunchMode = "foreground" | "background" | "dry-run";
export type RepositoryOwnershipIntent = "none" | "preview" | "acquire-before-spawn";
export type RepositoryMutationSlot = "orchestrator" | "implement";
export type RepositoryAdmissionOperation = "git-status" | "lease-read" | "lease-write" | "lease-remove" | "lease-quarantine";

/** Immutable repository evidence carried by the shared execution plan. */
export interface RepositoryBranchTransitionPolicy {
  readonly developBranch: string;
  readonly executionFeatureBranchPattern: string;
  readonly ticketProject: string;
  readonly ticketFeatureBranchPattern: string;
}

export interface RepositoryAdmissionEvidence {
  /** Retained resolved profile classification; not an environment capability. */
  readonly plainInteractive?: true;
  readonly access: RepositoryAccess;
  readonly launchMode: RepositoryAdmissionLaunchMode;
  readonly ownershipIntent: RepositoryOwnershipIntent;
  readonly force: boolean;
  readonly slot?: RepositoryMutationSlot;
  readonly gitSnapshot?: RepositoryGitSnapshot;
  readonly approvedMutationPaths?: readonly string[];
  /** Immutable configured policy used only by Pi direct-child transition admission. */
  readonly branchTransitionPolicy?: RepositoryBranchTransitionPolicy;
}

export interface ResolveRepositoryAdmissionEvidenceOptions {
  readonly team: string;
  readonly mode: string;
  readonly canonicalRepoKey: string;
  readonly canonicalRepoRoot: string;
  /** Exact execution root; defaults to canonicalRepoRoot for primary-root compatibility. */
  readonly worktreeRoot?: string;
  readonly runtime: RuntimeName;
  /** From the selected profile, not a request flag. Confers no checkout custody. */
  readonly plainInteractive?: boolean;
  readonly generalSession?: boolean;
  /** Bare Builder Implement only: the deployment that already holds this checkout's writer lease. */
  readonly ownWriterLeaseDeploymentId?: string;
  readonly background?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly ticket?: string;
  readonly captureGitSnapshot?: (canonicalRepoRoot: string) => RepositoryGitSnapshot;
  readonly observeOperation?: (operation: RepositoryAdmissionOperation) => void;
  /** Internal runtime-authenticated intent; never exposed as a CLI flag. */
  readonly allowDirtyInheritedBorrow?: boolean;
  readonly branchTransitionPolicy?: RepositoryBranchTransitionPolicy;
}

export interface RepositoryMutationLease {
  readonly schemaVersion: 1;
  readonly ownershipToken: string;
  readonly canonicalRepoKey: string;
  readonly canonicalRepoRoot: string;
  readonly worktreeRoot?: string;
  readonly slot?: RepositoryMutationSlot;
  readonly deploymentId: string;
  readonly deploymentDirectory: string;
  /** Historical ownership runtime identity is opaque, including unsupported runtimes; not a new-launch selection. */
  readonly runtime: string;
  readonly mode: string;
  readonly team?: string;
  /** Native direct custody remains active until journaled, inventory-proven relinquishment. */
  readonly directExecutionCustody?: "active" | "idle";
  /** Operation-local native barrier, not a plan/phase/retry permission ledger. */
  readonly advisoryOperation?: { readonly id: string; readonly caller: ProcessFingerprint; readonly inputSha256: string; readonly intentRef: string };
  readonly launchMode?: RepositoryAdmissionLaunchMode;
  readonly processFingerprint: ProcessFingerprint;
  readonly acquiredAt: string;
  /** Immutable snapshot captured when the parent first acquired authority. */
  readonly preLaunchGitSnapshot: RepositoryGitSnapshot;
  /** Mutable current authority advanced only by an exact branch transition or matching child finalization. */
  readonly authorityGitSnapshot?: RepositoryGitSnapshot;
  readonly authorityUpdatedAt?: string;
  readonly authorityChildDeploymentId?: string;
  readonly ticket?: string;
  readonly repositoryGitDir?: string;
  readonly repositoryGitCommonDir?: string;
  /** Physical birth identity captured by the existing lease owner. */
  readonly repositoryMetadataIdentity?: string;
  readonly branchTransitionPolicy?: RepositoryBranchTransitionPolicy;
  /** Local remote-tracking HEAD captured with the initial develop snapshot; never fetched. */
  readonly initialDevelopRemoteHead?: string;
  readonly branchTransitioned?: true;
}

export type RepositoryChildMutationScope = { readonly kind: "repository" } | { readonly kind: "paths"; readonly paths: readonly string[] };

/** Separate evidence for the one direct child borrowing a version 1 parent lease. */
export interface RepositoryMutationBorrower {
  readonly schemaVersion: 1;
  readonly borrowerToken: string;
  readonly canonicalRepoKey: string;
  readonly canonicalRepoRoot: string;
  readonly worktreeRoot?: string;
  readonly parentDeploymentId: string;
  readonly parentProcessFingerprint: ProcessFingerprint;
  readonly deploymentId: string;
  readonly deploymentDirectory: string;
  readonly runtime: "pi";
  readonly team: "builder";
  readonly mode: "implement";
  readonly launchMode: "background";
  readonly ticket: string;
  readonly branch: string;
  readonly processFingerprint: ProcessFingerprint;
  readonly registeredAt: string;
  readonly timeoutSeconds: number;
  readonly launchGitSnapshot: RepositoryGitSnapshot;
  /** Admission-owned scope, independent of outcome/final inventory. Missing on legacy borrowers. */
  readonly settlementMutationScope?: RepositoryChildMutationScope;
  readonly repositoryMetadataIdentity?: string;
  readonly approvedMutationPaths?: readonly string[];
  readonly dirtyApprovalReceiptId?: string;
  readonly finalizationState?: "finalizing";
  readonly finalizationAttemptedAt?: string;
  readonly finalizedAt?: string;
  readonly finalGitSnapshot?: RepositoryGitSnapshot;
}

export interface GitCommandOptions {
  /** Immutable physical identity used after repository admission. */
  readonly repositoryGitDir?: string;
  readonly repositoryGitCommonDir?: string;
}

export interface GitCommandRunner {
  (args: readonly string[], cwd: string, options?: GitCommandOptions): string | Buffer;
}

export interface RepositoryAdmissionDependencies {
  readonly getProcessFingerprint: (pid: number) => ProcessFingerprint | undefined;
  readonly runGit: GitCommandRunner;
  readonly now: () => Date;
  readonly createToken: () => string;
  readonly isDeploymentRunning: (deploymentId: string) => boolean;
  readonly isProcessInLineage?: (pid: number, ancestor: ProcessFingerprint) => boolean;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly getCurrentProcessFingerprint?: () => ProcessFingerprint | undefined;
  /** Test-only fault seam exercised after a transition lease replacement. */
  readonly afterParentSnapshotReplacement?: () => void;
  /** Registry publication performed under the repository mutex after lease replacement. */
  readonly publishParentAuthoritySnapshot?: (options: {
    parentDeploymentId: string;
    childDeploymentId: string;
    expectedBranchHeadSha: string;
    branchState: "materialized";
    branchHeadSha: string;
    timestamp: string;
  }) => void;
}

interface ResolvedRepositoryAdmissionDependencies extends RepositoryAdmissionDependencies {
  readonly isProcessInLineage: (pid: number, ancestor: ProcessFingerprint) => boolean;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly getCurrentProcessFingerprint: () => ProcessFingerprint | undefined;
}

export interface RegisterRepositoryMutationBorrowerOptions {
  /** Legacy trusted-caller authentication. Model/tool processes must use verified process lineage instead. */
  readonly capability?: string;
  readonly canonicalRepoKey: string;
  readonly canonicalRepoRoot: string;
  readonly worktreeRoot?: string;
  readonly expectedGitDir?: string;
  readonly expectedGitCommonDir?: string;
  readonly parentDeploymentId: string;
  readonly deploymentId: string;
  readonly deploymentDirectory: string;
  readonly runtime: RuntimeName;
  readonly team: string;
  readonly mode: string;
  readonly launchMode: RepositoryAdmissionLaunchMode;
  readonly ticket: string;
  readonly branch: string;
  readonly timeoutSeconds: number;
  readonly force?: boolean;
  readonly pid?: number;
  readonly processFingerprint?: ProcessFingerprint;
  /** Immutable pre-admission plan snapshot; the mutex-held re-read must match it exactly. */
  readonly expectedGitSnapshot?: RepositoryGitSnapshot;
  /** Deterministic seam for the mutex-held Git snapshot. */
  readonly gitSnapshot?: RepositoryGitSnapshot;
  /** Trusted launcher-only narrowing of ordinary clean repository authority. Never a CLI/environment authority input. */
  readonly settlementMutationPaths?: readonly string[];
  /** Exact parent-owned one-use approval path, required only for dirty admission. */
  readonly dirtyApprovalPath?: string;
  readonly branchTransitionPolicy?: RepositoryBranchTransitionPolicy;
  readonly dependencies?: Partial<RepositoryAdmissionDependencies>;
}

export interface AcquireRepositoryMutationLeaseOptions {
  readonly canonicalRepoKey: string;
  readonly canonicalRepoRoot: string;
  readonly worktreeRoot?: string;
  readonly expectedGitDir?: string;
  readonly expectedGitCommonDir?: string;
  readonly deploymentId: string;
  readonly deploymentDirectory: string;
  readonly runtime: RuntimeName;
  readonly mode: string;
  readonly launchMode?: RepositoryAdmissionLaunchMode;
  readonly team?: string;
  readonly ticket?: string;
  readonly force?: boolean;
  readonly pid?: number;
  readonly ownershipToken?: string;
  readonly processFingerprint?: ProcessFingerprint;
  readonly gitSnapshot?: RepositoryGitSnapshot;
  readonly branchTransitionPolicy?: RepositoryBranchTransitionPolicy;
  /** Bare Builder sessions only (PAP-406): a schema-valid lease whose holder
   * process is proven dead is quarantined and replaced without force, on every
   * runtime. A live holder, pending settlement and malformed evidence still reject. */
  readonly replaceDeadHolder?: boolean;
  readonly dependencies?: Partial<RepositoryAdmissionDependencies>;
}

export interface RepositoryEvidenceInspection {
  readonly state: RepositoryEvidenceState;
  readonly reason: string;
  readonly leasePath: string;
  readonly evidenceIdentity?: string;
  readonly lease?: RepositoryMutationLease;
  readonly observedOwner?: Partial<RepositoryMutationLease>;
}

export interface RepositoryBorrowerInspection {
  readonly state: RepositoryBorrowerEvidenceState;
  readonly reason: string;
  readonly borrowerPath: string;
  readonly evidenceIdentity?: string;
  readonly borrower?: RepositoryMutationBorrower;
  readonly observedBorrower?: Partial<RepositoryMutationBorrower>;
}

export type RepositoryLeaseAcquisition =
  | {
      readonly status: "acquired";
      readonly evidenceState: "absent";
      readonly leasePath: string;
      readonly lease: RepositoryMutationLease;
      readonly diagnostic: string;
      readonly quarantinedPath?: string;
    }
  | {
      readonly status: "rejected";
      readonly evidenceState: Exclude<RepositoryEvidenceState, "absent"> | "dirty-background";
      readonly leasePath: string;
      readonly diagnostic: string;
      readonly lease?: RepositoryMutationLease;
    };

export type RepositoryLeaseMutationResult =
  | { readonly status: "transferred" | "updated" | "released"; readonly lease?: RepositoryMutationLease }
  | { readonly status: "absent" | "token-mismatch" | "invalid-evidence" | "borrower-live" | "borrower-invalid" };

export type RepositoryBorrowRegistration =
  | {
      readonly status: "registered";
      readonly borrowerPath: string;
      readonly borrower: RepositoryMutationBorrower;
      readonly diagnostic: string;
      readonly quarantinedPath?: string;
    }
  | {
      readonly status: "rejected";
      readonly category: string;
      readonly borrowerPath: string;
      readonly diagnostic: string;
      readonly borrower?: RepositoryMutationBorrower;
    };

export type RepositoryBorrowerMutationResult =
  | { readonly status: "transferred" | "released"; readonly borrower?: RepositoryMutationBorrower }
  | { readonly status: "absent" | "token-mismatch" | "invalid-evidence" };

export type RepositoryBorrowerFinalizationResult =
  | {
      readonly status: "finalized" | "scope-noncompliant";
      readonly parentLease: "retained" | "released" | "absent" | "replacement-preserved";
      readonly finalGitSnapshot: RepositoryGitSnapshot;
    }
  | {
      readonly status: "uncertain-live";
      readonly borrower: RepositoryMutationBorrower;
    }
  | { readonly status: "absent" | "token-mismatch" | "invalid-evidence" };

export type RepositoryLeaseFinalizationResult = RepositoryLeaseMutationResult & {
  readonly waitedMs?: number;
  readonly diagnostic?: string;
};

export interface RepositoryLeaseFinalizationDependencies {
  readonly getProcessFingerprint: (pid: number) => ProcessFingerprint | undefined;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

export type RepositoryLeaseQuarantineResult =
  | { readonly status: "quarantined"; readonly quarantinePath: string; readonly diagnostic: string }
  | { readonly status: "rejected"; readonly evidenceState: RepositoryEvidenceState | "identity-mismatch"; readonly diagnostic: string };

export function classifyRepositoryAccess(team: string, _mode?: string): RepositoryAccess {
  const normalizedTeam = team.trim().split("/", 1)[0]?.toLowerCase();
  if (normalizedTeam === "requirements" || normalizedTeam === "analyst") return "read-only";
  if (normalizedTeam === "builder") return "exclusive-builder";
  return "non-locking";
}

export function classifyRepositoryMutationSlot(mode: string): RepositoryMutationSlot {
  return mode.trim().toLowerCase() === "orchestrator" ? "orchestrator" : "implement";
}

export function repositoryMutationLeasePath(worktreeRoot: string, slot: RepositoryMutationSlot = "orchestrator"): string {
  const gitDir = repositoryPhysicalGitDir(worktreeRoot);
  return join(gitDir, slot === "implement" ? REPOSITORY_IMPLEMENT_LEASE_FILE : REPOSITORY_MUTATION_LEASE_FILE);
}

export function repositoryMutationBorrowerPath(worktreeRoot: string): string {
  return join(repositoryPhysicalGitDir(worktreeRoot), REPOSITORY_MUTATION_BORROWER_FILE);
}

function repositoryPhysicalGitDir(worktreeRoot: string): string {
  const root = assertCanonicalRoot(worktreeRoot);
  const dotGit = join(root, ".git");
  try {
    const metadata = lstatSync(dotGit);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) return realpathSync(dotGit);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("invalid .git metadata");
    const output = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const physical = realpathSync(output);
    if (!isAbsolute(output) || resolve(output) !== physical) throw new Error("non-physical Git directory");
    return physical;
  } catch {
    throw new Error(`repository-admission: cannot resolve the physical Git directory for ${root}`);
  }
}

function repositoryMetadataIdentity(root: string, worktree: string, gitDir: string, commonDir: string): string {
  const identities = [root, worktree, join(worktree, ".git"), gitDir, commonDir].map((path) => {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error("symlinked repository metadata");
    return `${path}:${stat.dev}:${stat.ino}`;
  });
  return createHash("sha256").update(JSON.stringify(identities)).digest("hex");
}

function repositoryPhysicalGitCommonDir(worktreeRoot: string): string {
  const root = assertCanonicalRoot(worktreeRoot);
  try {
    const output = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const physical = realpathSync(output);
    if (!isAbsolute(output) || resolve(output) !== physical) throw new Error("non-physical Git common directory");
    return physical;
  } catch {
    throw new Error(`repository-admission: cannot resolve the physical Git common directory for ${root}`);
  }
}

/** Advisory identity for an already authenticated registered primary .git.
 * No exclusion, custody or branch mutation rights are conveyed. */
export function observePrimaryRepositoryIdentity(root: string): string {
  const canonical = assertCanonicalRoot(root), git = join(canonical, ".git");
  if (!lstatSync(git).isDirectory() || realpathSync(git) !== git) throw new Error("primary Git identity is not established");
  assertExpectedGitIdentity(canonical, git, git);
  return repositoryMetadataIdentity(canonical, canonical, git, git);
}

export function assertRepositoryGitIdentity(worktreeRoot: string, expectedGitDir: string, expectedGitCommonDir: string): void {
  assertExpectedGitIdentity(assertCanonicalRoot(worktreeRoot), expectedGitDir, expectedGitCommonDir);
}

/** True when the checkout's implement lease belongs to `deploymentId` (a bare Builder session's own writer lease). */
function implementLeaseOwnedBy(gitDir: string, deploymentId: string | undefined): boolean {
  if (!deploymentId) return false;
  try { return readValidLeaseUnlocked(join(gitDir, REPOSITORY_IMPLEMENT_LEASE_FILE))?.deploymentId === deploymentId; }
  catch { return false; }
}

function assertOrdinaryCheckoutVacant(worktreeRoot: string, ownWriterLeaseDeploymentId?: string): void {
  const gitDir = repositoryPhysicalGitDir(worktreeRoot);
  if ([REPOSITORY_CHILD_SETTLEMENT_FILE, REPOSITORY_SCOPED_IMPLEMENT_FILE, REPOSITORY_MUTATION_LEASE_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE,
    REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_REVIEW_RESERVATION_FILE].some(file => reviewReservationPresent(join(gitDir, file))
      && !(file === REPOSITORY_IMPLEMENT_LEASE_FILE && implementLeaseOwnedBy(gitDir, ownWriterLeaseDeploymentId)))) {
    throw new Error("Session not started: the checkout has retained execution custody.\n\n" + formatBoundedFiveFieldDiagnostic({
      condition: "Ordinary startup is blocked on this checkout.", source: "Checkout custody evidence.",
      reason: "Another operation owns the checkout or has unresolved ownership evidence; an ordinary session cannot take it over.",
      correction: "Ask the checkout owner to inspect the retained evidence. Impact: none. Actor: operator or agent. New approval: not required to ask. Prerequisite: preserve the checkout and custody records.",
      resumeAction: "Retry only once the checkout owner confirms custody is clear; startup checks it again.",
    }));
  }
}

/** Serialize the synchronous launch/admission boundary with existing custody
 * owners. This allocates no custody and promises no exclusive session lifetime;
 * an asynchronous adapter must recheck again at its actual runtime gate. */
export function withOrdinaryRepositoryStartup<T>(plan: Pick<ExecutionPlan, "repoRoot" | "worktreeRoot" | "repositoryGitDir" | "repositoryGitCommonDir"> & Partial<Pick<ExecutionPlan, "builderWriterLeaseOwner">>, start: () => T): T {
  const location = repositoryLeaseLocation(plan.repoRoot, plan.worktreeRoot, "orchestrator");
  return withMutationMutex(location.mutexPath, () => {
    assertExpectedGitIdentity(location.worktree, plan.repositoryGitDir, plan.repositoryGitCommonDir);
    assertExpectedGitIdentity(location.root, undefined, plan.repositoryGitCommonDir);
    assertOrdinaryCheckoutVacant(location.worktree, plan.builderWriterLeaseOwner);
    return start();
  });
}

function assertExpectedGitIdentity(worktree: string, expectedGitDir?: string, expectedGitCommonDir?: string): void {
  if (expectedGitDir !== undefined && repositoryPhysicalGitDir(worktree) !== expectedGitDir) {
    throw new Error("repository-admission: execution worktree Git directory changed after planning; no runtime was started");
  }
  if (expectedGitCommonDir !== undefined && repositoryPhysicalGitCommonDir(worktree) !== expectedGitCommonDir) {
    throw new Error("repository-admission: execution worktree Git common directory changed after planning; no runtime was started");
  }
}

function repositoryLeaseLocation(canonicalRepoRoot: string, worktreeRoot: string | undefined, slot: RepositoryMutationSlot, admittedGitDir?: string): { root: string; worktree: string; gitDir: string; leasePath: string; mutexPath: string; linked: boolean } {
  const root = assertCanonicalRoot(canonicalRepoRoot);
  const worktree = assertCanonicalRoot(worktreeRoot ?? root);
  const linked = worktree !== root;
  const gitDir = admittedGitDir === undefined ? repositoryPhysicalGitDir(worktree) : assertPhysicalDirectory(admittedGitDir, "admitted Git directory");
  const leasePath = join(gitDir, linked && slot === "implement" ? REPOSITORY_IMPLEMENT_LEASE_FILE : REPOSITORY_MUTATION_LEASE_FILE);
  const mutexPath = linked ? resolve(gitDir, REPOSITORY_SLOT_MUTEX_ANCHOR) : leasePath;
  return { root, worktree, gitDir, leasePath, mutexPath, linked };
}

/**
 * Internal preparation owner, nested ONLY under the repository capacity owner.
 * Uses the existing mutation-slot mutex; any lease/borrower/review evidence,
 * including stale or malformed evidence, blocks without cleanup or adoption.
 * This lock is not an approval, source authority or a generic agent entry point.
 */
export function withVacantPreparationWorktree<T>(canonicalRepoRoot: string, worktreeRoot: string, capacityOwner: PreparedTicketCapacityTransaction, operation: () => T): T {
  return withPreparedRepositoryTicketOwner(capacityOwner, canonicalRepoRoot, () => {
    const location = repositoryLeaseLocation(canonicalRepoRoot, worktreeRoot, "orchestrator");
    if (!location.linked) throw new Error("preparation requires a distinct linked worktree");
    const common = repositoryPhysicalGitCommonDir(location.worktree);
    if (common !== repositoryPhysicalGitCommonDir(location.root)) throw new Error("preparation worktree common directory conflicts with canonical identity");
    return withMutationMutex(location.mutexPath, () => {
      const assertVacant = (): void => {
        assertExpectedGitIdentity(location.worktree, location.gitDir, common);
        for (const name of [REPOSITORY_CHILD_SETTLEMENT_FILE, REPOSITORY_SCOPED_IMPLEMENT_FILE, REPOSITORY_MUTATION_LEASE_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_REVIEW_RESERVATION_FILE]) {
          try { lstatSync(join(location.gitDir, name)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
          throw new Error("preparation worktree has retained execution or review custody; preserve it for its owner");
        }
      };
      assertVacant();
      const result = operation();
      if (result && (typeof result === "object" || typeof result === "function") && "then" in result) throw new Error("preparation worktree callback must be synchronous");
      assertVacant();
      return result;
    });
  });
}

/** Ticketless administrative writer exclusion, NOT role/approval authority.
 * Native setup callers must authenticate their exact live deployment separately.
 * Capacity -> primary slot -> sorted linked slots; retained/uncertain owners are
 * never reclaimed, and every registered worktree is checked, not only the root.
 */
export function withVacantRepositorySetup<T>(canonicalRepoRoot: string, capacityOwner: PreparedTicketCapacityTransaction, operation: (worktrees: readonly string[]) => T): T {
  return withPreparedRepositoryTicketOwner(capacityOwner, canonicalRepoRoot, () => {
    if (capacityOwner.inventory().length) throw new Error("repo setup overlaps retained ticket capacity");
    const root = assertCanonicalRoot(canonicalRepoRoot), primary = repositoryPhysicalGitDir(root);
    if (primary !== join(root, ".git") || repositoryPhysicalGitCommonDir(root) !== primary) throw new Error("repo setup requires a primary physical Git directory");
    const locations = () => {
      const result = [{ root, gitDir: primary, mutexPath: join(primary, REPOSITORY_MUTATION_LEASE_FILE) }];
      const directory = join(primary, "worktrees");
      let names: string[];
      try {
        if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error("unsafe worktree inventory");
        names = readdirSync(directory).sort();
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
      if (names.length > 256) throw new Error("worktree inventory exceeds setup limit");
      for (const name of names) {
        const gitDir = join(directory, name);
        if (!lstatSync(gitDir).isDirectory() || realpathSync(gitDir) !== gitDir) throw new Error("unsafe worktree metadata");
        const backlink = new TextDecoder("utf-8", { fatal: true }).decode(readReviewEvidenceFile(join(gitDir, "gitdir"), 4096, "setup worktree identity")).trimEnd();
        if (!isAbsolute(backlink) || resolve(backlink) !== backlink || !backlink.endsWith("/.git")) throw new Error("unsafe worktree backlink");
        const worktree = resolve(backlink, "..");
        if (repositoryPhysicalGitDir(worktree) !== gitDir || repositoryPhysicalGitCommonDir(worktree) !== primary) throw new Error("setup worktree identity conflicts");
        result.push({ root: worktree, gitDir, mutexPath: join(gitDir, REPOSITORY_SLOT_MUTEX_ANCHOR) });
      }
      return result;
    };
    // Primary admission blocks concurrent primary owners before inventory. The
    // shared capacity owner blocks builder materialization during enumeration.
    return withMutationMutex(join(primary, REPOSITORY_MUTATION_LEASE_FILE), () => {
      const initial = locations();
      const metadata = initial.map(item => repositoryMetadataIdentity(root, item.root, item.gitDir, primary));
      const vacant = () => {
        if (JSON.stringify(locations()) !== JSON.stringify(initial) || initial.some((item, i) => repositoryMetadataIdentity(root, item.root, item.gitDir, primary) !== metadata[i])) throw new Error("setup worktree inventory changed");
        for (const item of initial) for (const name of [REPOSITORY_CHILD_SETTLEMENT_FILE, REPOSITORY_SCOPED_IMPLEMENT_FILE, REPOSITORY_MUTATION_LEASE_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_REVIEW_RESERVATION_FILE]) {
          try { lstatSync(join(item.gitDir, name)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
          throw new Error("repo setup overlaps retained repository custody");
        }
      };
      const locked = (index: number): T => {
        if (index < initial.length) return withMutationMutex(initial[index]!.mutexPath, () => locked(index + 1));
        vacant();
        const result = operation(Object.freeze(initial.map(item => item.root)));
        if (result && (typeof result === "object" || typeof result === "function") && "then" in result) throw new Error("repo setup callback must be synchronous");
        vacant(); return result;
      };
      return locked(1);
    });
  });
}

/** Opaque live exclusion-only admission. Reuses already-held repository locks;
 * never a grant to mutate refs or a way to reacquire locks under TicketStore. */
export interface RepositoryRefAdmission { readonly identitySha256: string }
const activeRefAdmissions = new WeakMap<RepositoryRefAdmission, { root: string; check(): void }>();
export function withActiveRepositoryRefAdmission<T>(owner: RepositoryRefAdmission, root: string, run: (identitySha256: string) => T): T {
  const active = activeRefAdmissions.get(owner);
  if (!active || active.root !== root) throw new Error("repository ref admission is absent, expired or root-conflicting");
  active.check();
  const result = run(owner.identitySha256);
  if (result && (typeof result === "object" || typeof result === "function") && "then" in result) throw new Error("ref owner callback must be synchronous");
  active.check(); return result;
}

/** Exclusion-only branch-ref boundary: ticket-slot mutex -> primary mutation
 * mutex -> sorted linked mutation mutexes. NO capacity/reservation/lease writes.
 * Every retained custody marker blocks, even if a process appears dead. No
 * generic permission is conveyed by this internal synchronous composition. */
export function withRepositoryRefAdmission<T>(canonicalRepoRoot: string, exclusion: RepositoryRefExclusion, operation: (identitySha256: string, admission: RepositoryRefAdmission) => T): T {
  return withRepositoryRefExclusionOwner(exclusion, canonicalRepoRoot, () => {
    const root = assertCanonicalRoot(canonicalRepoRoot), primary = repositoryPhysicalGitDir(root);
    if (primary !== join(root, ".git") || repositoryPhysicalGitCommonDir(root) !== primary) throw new Error("ref owner requires the registered primary physical Git directory");
    const locations = () => {
      const result = [{ root, gitDir: primary }], directory = join(primary, "worktrees");
      let names: string[];
      try {
        if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error("unsafe ref worktree inventory");
        names = readdirSync(directory).sort();
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
      if (names.length > 256) throw new Error("ref worktree inventory exceeds limit");
      for (const name of names) {
        const gitDir = join(directory, name);
        if (!lstatSync(gitDir).isDirectory() || realpathSync(gitDir) !== gitDir) throw new Error("unsafe ref worktree metadata");
        const backlink = new TextDecoder("utf-8", { fatal: true }).decode(readReviewEvidenceFile(join(gitDir, "gitdir"), 4096, "ref worktree identity")).trimEnd();
        if (!isAbsolute(backlink) || resolve(backlink) !== backlink || !backlink.endsWith("/.git")) throw new Error("unsafe ref worktree backlink");
        const worktree = resolve(backlink, "..");
        if (repositoryPhysicalGitDir(worktree) !== gitDir || repositoryPhysicalGitCommonDir(worktree) !== primary) throw new Error("ref worktree identity conflicts");
        result.push({ root: worktree, gitDir });
      }
      return result;
    };
    return withMutationMutex(join(primary, REPOSITORY_MUTATION_LEASE_FILE), () => {
      const initial = locations(), metadata = initial.map(item => repositoryMetadataIdentity(root, item.root, item.gitDir, primary));
      const unchanged = () => {
        exclusion.assertNoActiveWriters();
        if (JSON.stringify(locations()) !== JSON.stringify(initial) || initial.some((item, index) => repositoryMetadataIdentity(root, item.root, item.gitDir, primary) !== metadata[index])) throw new RepositoryRefError("inventory-changed");
        for (const item of initial) for (const name of [REPOSITORY_CHILD_SETTLEMENT_FILE, REPOSITORY_SCOPED_IMPLEMENT_FILE, REPOSITORY_MUTATION_LEASE_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_REVIEW_RESERVATION_FILE]) {
          try { lstatSync(join(item.gitDir, name)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
          throw new RepositoryRefError("retained-custody");
        }
      };
      const locked = (index: number): T => {
        if (index < initial.length) return withMutationMutex(join(initial[index]!.gitDir, REPOSITORY_SLOT_MUTEX_ANCHOR), () => locked(index + 1));
        unchanged();
        const admission: RepositoryRefAdmission = Object.freeze({ identitySha256: metadata[0]! });
        activeRefAdmissions.set(admission, { root, check: unchanged });
        try { return withActiveRepositoryRefAdmission(admission, root, identity => operation(identity, admission)); }
        finally { activeRefAdmissions.delete(admission); }
      };
      return locked(1);
    });
  });
}

export interface ExecutionWorktreeTransaction {
  /** Retained native direct owner only. The pending execution intent is the barrier. */
  handoffDirectOwner(expected: RepositoryMutationLease, source: NativeExecutionRestartSource): RepositoryMutationLease;
  setDirectCustody(input: { deploymentId: string; ownershipToken: string; custody: "active" | "idle" }): void;
  /** Native direct-holder settlement only; never rewrites the immutable launch snapshot. */
  advanceDirectSnapshot(input: { deploymentId: string; ownershipToken: string; expected: RepositoryGitSnapshot; next: RepositoryGitSnapshot }): void;
}
const activeExecutionWorktreeOwners = new WeakMap<ExecutionWorktreeTransaction, { repoRoot: string; worktreeRoot: string; gitDir: string }>();
/** Internal capability check, not a public process/token assertion. */
export function assertExecutionWorktreeOwner(transaction: ExecutionWorktreeTransaction, repoRoot: string, worktreeRoot: string): string {
  const owner = activeExecutionWorktreeOwners.get(transaction);
  if (!owner || owner.repoRoot !== repoRoot || owner.worktreeRoot !== worktreeRoot) throw new Error("native worktree transaction is absent or expired");
  return owner.gitDir;
}
/** Existing lock composition for native execution: capacity -> worktree. This
 * wrapper is not authority; the native host must authenticate each command. */
export function withExecutionWorktreeAdmission<T>(canonicalRepoRoot: string, worktreeRoot: string, capacityOwner: PreparedTicketCapacityTransaction, operation: (transaction: ExecutionWorktreeTransaction) => T): T {
  return withPreparedRepositoryTicketOwner(capacityOwner, canonicalRepoRoot, () => {
    const location = repositoryLeaseLocation(canonicalRepoRoot, worktreeRoot, "orchestrator");
    const common = repositoryPhysicalGitCommonDir(location.worktree);
    if (!location.linked || common !== repositoryPhysicalGitCommonDir(location.root)) throw new Error("native execution requires the exact linked repository");
    return withMutationMutex(location.mutexPath, () => {
      let active = true;
      const transaction: ExecutionWorktreeTransaction = Object.freeze({
        handoffDirectOwner(expected: RepositoryMutationLease, source: NativeExecutionRestartSource) {
          if (!active || settlementPending(location.gitDir)) throw new Error("native restart worktree transaction unavailable");
          const binding = source.binding, native = authenticateNativeExecutionRestart(source);
          assertExpectedGitIdentity(location.worktree, location.gitDir, common);
          if (binding.repoRoot !== location.root || binding.worktreeRoot !== location.worktree || expected.canonicalRepoRoot !== location.root
            || expected.canonicalRepoKey !== binding.repoKey || expected.worktreeRoot !== location.worktree || expected.ticket !== binding.ticket
            || expected.deploymentId !== native.previous.deploymentId || expected.runtime !== "pi" || expected.team !== "builder" || expected.mode !== "orchestrator"
            || expected.slot !== "orchestrator" || expected.directExecutionCustody !== native.custody
            || expected.repositoryGitDir !== location.gitDir || expected.repositoryGitCommonDir !== common
            || !expected.repositoryMetadataIdentity || expected.repositoryMetadataIdentity !== repositoryMetadataIdentity(location.root, location.worktree, location.gitDir, common))
            throw new Error("native restart physical owner identity conflicts");
          assertNativeRestartProcessDead(expected.processFingerprint);
          for (const name of [REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_REVIEW_RESERVATION_FILE]) {
            if (reviewReservationPresent(join(location.gitDir, name))) throw new Error("native restart overlaps retained custody");
          }
          const snapshot = captureRepositoryGitSnapshot(location.worktree);
          if (snapshot.dirty || snapshot.branch !== binding.branch || snapshot.head !== native.candidateSha
            || !repositoryGitSnapshotsEqual(snapshot, expected.authorityGitSnapshot ?? expected.preLaunchGitSnapshot)) throw new Error("native restart snapshot is unknown or changed");
          const next = Object.freeze({ ...expected, deploymentId: native.actor.deploymentId,
            deploymentDirectory: native.deploymentDirectory, processFingerprint: native.actor.process });
          const current = readValidLeaseUnlocked(location.leasePath);
          if (!current || (JSON.stringify(current) !== JSON.stringify(expected) && JSON.stringify(current) !== JSON.stringify(next)))
            throw new Error("native restart owner compare-and-swap failed");
          if (JSON.stringify(current) !== JSON.stringify(next)) replaceLeaseAtomic(location.leasePath, next, randomUUID);
          return next;
        },
        setDirectCustody(input: Parameters<ExecutionWorktreeTransaction["setDirectCustody"]>[0]) {
          if (!active || settlementPending(location.gitDir)) throw new Error("native custody transaction is unavailable");
          assertExpectedGitIdentity(location.worktree, location.gitDir, common);
          const inspection = inspectLeaseUnlocked(location.root, location.leasePath, readProcessFingerprint);
          const lease = inspection.lease;
          if (inspection.state !== "live" || !lease || lease.deploymentId !== input.deploymentId || lease.runtime !== "pi" || lease.mode !== "orchestrator"
            || !secureStringsEqual(lease.ownershipToken, input.ownershipToken) || queryDeploymentStatus(input.deploymentId)?.status !== "running"
            || !["active", "idle"].includes(input.custody)) throw new Error("native custody identity conflicts");
          for (const name of [REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_REVIEW_RESERVATION_FILE]) {
            if (reviewReservationPresent(join(location.gitDir, name))) throw new Error("native custody overlaps retained evidence");
          }
          if (lease.directExecutionCustody !== input.custody) replaceLeaseAtomic(location.leasePath, { ...lease, directExecutionCustody: input.custody }, randomUUID);
        },
        advanceDirectSnapshot(input: Parameters<ExecutionWorktreeTransaction["advanceDirectSnapshot"]>[0]) {
        if (!active) throw new Error("native execution transaction expired");
        if (settlementPending(location.gitDir)) throw new Error(settlementDiagnostic("unresolved settlement blocks direct authority advancement"));
        assertExpectedGitIdentity(location.worktree, location.gitDir, common);
        const inspection = inspectLeaseUnlocked(location.root, location.leasePath, readProcessFingerprint);
        const lease = inspection.lease;
        if (inspection.state !== "live" || !lease || lease.deploymentId !== input.deploymentId || lease.mode !== "orchestrator" || lease.runtime !== "pi"
          || !secureStringsEqual(lease.ownershipToken, input.ownershipToken) || !isCompleteGitSnapshot(input.next)
          || !repositoryGitSnapshotsEqual(lease.authorityGitSnapshot ?? lease.preLaunchGitSnapshot, input.expected)
          || input.next.branch !== input.expected.branch || queryDeploymentStatus(input.deploymentId)?.status !== "running") throw new Error("native direct settlement identity conflicts");
        for (const name of [REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_REVIEW_RESERVATION_FILE]) {
          try { lstatSync(join(location.gitDir, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
          throw new Error("native direct settlement has overlapping custody");
        }
        if (!repositoryGitSnapshotsEqual(captureRepositoryGitSnapshot(location.worktree), input.next)) throw new Error("native direct settlement Git drift");
        // Non-descendant/rebase adoption needs its explicit scope/base verifier;
        // this direct owner primitive never infers that authorization.
        execFileSync("git", ["--no-optional-locks", "merge-base", "--is-ancestor", input.expected.head, input.next.head], { cwd: location.worktree, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
        const next = { ...lease, authorityGitSnapshot: Object.freeze({ ...input.next }), authorityUpdatedAt: new Date().toISOString() };
        // A direct operation is not a fabricated child finalization. Historical
        // child evidence remains in its original records, not this new mapping.
        delete next.authorityChildDeploymentId;
        replaceLeaseAtomic(location.leasePath, Object.freeze(next), randomUUID);
        advanceDirectAuthoritySnapshot({ deploymentId: input.deploymentId, repoRoot: location.root, worktreeRoot: location.worktree, ticket: lease.ticket!,
          expectedBranchHeadSha: input.expected.head, branchHeadSha: input.next.head, timestamp: next.authorityUpdatedAt });
      } });
      activeExecutionWorktreeOwners.set(transaction, { repoRoot: location.root, worktreeRoot: location.worktree, gitDir: location.gitDir });
      try { const result = operation(transaction); if (result && (typeof result === "object" || typeof result === "function") && "then" in result) throw new Error("native execution transaction must be synchronous"); return result; }
      finally { active = false; activeExecutionWorktreeOwners.delete(transaction); }
    });
  });
}

export function repositoryReviewReservationPath(worktreeRoot: string): string {
  return join(repositoryPhysicalGitDir(worktreeRoot), REPOSITORY_REVIEW_RESERVATION_FILE);
}

function reviewReservationError(reason: string): Error {
  return new Error(formatBoundedFiveFieldDiagnostic({
    condition: "read-only review reservation stopped", source: "serialized repository admission evidence",
    reason, correction: "preserve the candidate, builder custody, and Treehouse lease; reconcile the exact protected evidence",
    resumeAction: "retry only with matching candidate and review authority; start no matrix command or reviewer",
  }));
}

function reviewReservationPresent(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function validateReviewCheckout(checkout: ReviewCheckoutEvidence): ReviewCheckoutEvidence {
  const { repositoryGitDir, repositoryGitCommonDir, gitSnapshot, ...identity } = checkout;
  const correlation = validateReviewCheckoutCorrelationEvidence(identity);
  if (!boundedString(repositoryGitDir) || !isAbsolute(repositoryGitDir)
    || !boundedString(repositoryGitCommonDir) || !isAbsolute(repositoryGitCommonDir)
    || !isGitSnapshot(gitSnapshot) || !isCompleteGitSnapshot(gitSnapshot)
    || gitSnapshot.branch !== correlation.branch || gitSnapshot.head !== correlation.featureSha
    || gitSnapshot.dirty || gitSnapshot.statusPorcelainV2Base64 !== "" || gitSnapshot.statusRecordCount !== 0) {
    throw reviewReservationError("candidate requires exact physical Git identity and complete clean snapshot");
  }
  return Object.freeze({ ...correlation, repositoryGitDir, repositoryGitCommonDir,
    gitSnapshot: Object.freeze({ ...gitSnapshot, statusEntries: Object.freeze([]) }) });
}

export function reviewCheckoutsEqual(left: ReviewCheckoutEvidence, right: ReviewCheckoutEvidence): boolean {
  const keys = ["kind", "repoKey", "repoRoot", "worktreeRoot", "ticket", "leaseId", "leaseHolder", "branch", "branchState", "baseSha", "headSha", "featureSha", "repositoryGitDir", "repositoryGitCommonDir"] as const;
  const referenceKeys = ["sha", "matrixSource", "matrixAuthoritySha256", "matrixApprovalEvidence"] as const;
  return keys.every((key) => left[key] === right[key])
    && Boolean(left.approvedReference) === Boolean(right.approvedReference)
    && referenceKeys.every((key) => left.approvedReference?.[key] === right.approvedReference?.[key])
    && repositoryGitSnapshotsEqual(left.gitSnapshot, right.gitSnapshot);
}

function readReviewReservation(path: string): RepositoryReviewReservation {
  const descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  let value: unknown;
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600
      || stat.size === 0 || stat.size > MAX_REPOSITORY_LEASE_BYTES) throw reviewReservationError("reservation is missing, insecure, or oversized");
    const bytes = Buffer.alloc(MAX_REPOSITORY_LEASE_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(descriptor, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size !== stat.size || size > MAX_REPOSITORY_LEASE_BYTES) throw reviewReservationError("reservation size changed during bounded read");
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } finally { closeSync(descriptor); }
  return parseRepositoryReviewReservation(value);
}

/** Protected handoff parser; the token is authenticated against durable state at each boundary. */
export function parseRepositoryReviewReservation(value: unknown): RepositoryReviewReservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw reviewReservationError("malformed reservation");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== "authorizationId,checkout,deploymentId,reservationToken,reservedAt,schemaVersion"
    || row["schemaVersion"] !== 1 || !boundedString(row["reservationToken"]) || !validTimestamp(row["reservedAt"])
    || typeof row["authorizationId"] !== "string" || !/^review-auth:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row["authorizationId"])) {
    throw reviewReservationError("malformed reservation binding");
  }
  return Object.freeze({ schemaVersion: 1, reservationToken: row["reservationToken"] as string,
    deploymentId: validateCanonicalDeploymentId(row["deploymentId"]), authorizationId: row["authorizationId"],
    reservedAt: row["reservedAt"] as string, checkout: validateReviewCheckout(row["checkout"] as ReviewCheckoutEvidence) });
}

function assertIdleReviewCustody(checkout: ReviewCheckoutEvidence, dependencies: ResolvedRepositoryAdmissionDependencies): void {
  const root = checkout.repoRoot;
  const gitDir = checkout.repositoryGitDir;
  // Even stale/malformed implement evidence is blocking; review never repairs builder state.
  for (const file of [REPOSITORY_CHILD_SETTLEMENT_FILE, REPOSITORY_SCOPED_IMPLEMENT_FILE, REPOSITORY_IMPLEMENT_LEASE_FILE, REPOSITORY_MUTATION_BORROWER_FILE]) {
    if (reviewReservationPresent(join(gitDir, file))) throw reviewReservationError("active or unresolved implement ownership/borrower evidence blocks review");
  }
  const leasePath = join(gitDir, REPOSITORY_MUTATION_LEASE_FILE);
  if (!reviewReservationPresent(leasePath)) return;
  const stat = lstatSync(leasePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
    throw reviewReservationError("idle orchestrator ownership evidence is not a protected regular file");
  }
  const inspection = inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint);
  const lease = inspection.lease;
  if (inspection.state !== "live" || !lease || !dependencies.isDeploymentRunning(lease.deploymentId)
    || lease.runtime !== "pi" || lease.mode !== "orchestrator" || normalizedTeam(lease.team ?? "") !== "builder"
    || lease.directExecutionCustody === "active"
    || lease.canonicalRepoKey !== checkout.repoKey || lease.canonicalRepoRoot !== root || lease.worktreeRoot !== checkout.worktreeRoot
    || lease.ticket !== checkout.ticket || lease.slot !== "orchestrator"
    || lease.repositoryGitDir !== gitDir || lease.repositoryGitCommonDir !== checkout.repositoryGitCommonDir
    || !repositoryGitSnapshotsEqual(lease.authorityGitSnapshot ?? lease.preLaunchGitSnapshot, checkout.gitSnapshot)) {
    throw reviewReservationError("only one process-verified registry-running idle orchestrator for the exact ticket/check-out snapshot may retain custody");
  }
}

function fsyncReviewDirectory(gitDir: string): void {
  const descriptor = openSync(gitDir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

/** Same per-worktree mutex as both builder slots and direct borrowers. No capacity or mutation lease is acquired. */
export function reserveRepositoryReview(options: {
  checkout: ReviewCheckoutEvidence;
  deploymentId: string;
  authorizationId: string;
  /** Trusted selector rereads Treehouse, ticket and registered physical Git identity while serialized. */
  rereadCheckout: () => ReviewCheckoutEvidence;
  dependencies?: Partial<RepositoryAdmissionDependencies>;
}): RepositoryReviewReservation {
  try {
    const checkout = validateReviewCheckout(options.checkout);
    const deploymentId = validateCanonicalDeploymentId(options.deploymentId);
    if (!/^review-auth:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(options.authorizationId)) throw new Error("invalid authorization");
    const { mutexPath } = repositoryLeaseLocation(checkout.repoRoot, checkout.worktreeRoot, "orchestrator", checkout.repositoryGitDir);
    const dependencies = resolveDependencies(options.dependencies);
    return withMutationMutex(mutexPath, () => {
      assertExpectedGitIdentity(checkout.worktreeRoot, checkout.repositoryGitDir, checkout.repositoryGitCommonDir);
      const path = join(checkout.repositoryGitDir, REPOSITORY_REVIEW_RESERVATION_FILE);
      if (reviewReservationPresent(path)) throw reviewReservationError("an existing reservation blocks duplicate or replacement review");
      assertIdleReviewCustody(checkout, dependencies);
      if (!reviewCheckoutsEqual(checkout, validateReviewCheckout(options.rereadCheckout()))) throw reviewReservationError("candidate binding changed before reservation publication");
      const reservation: RepositoryReviewReservation = Object.freeze({ schemaVersion: 1, reservationToken: randomUUID(),
        deploymentId, authorizationId: options.authorizationId, reservedAt: dependencies.now().toISOString(), checkout });
      const temporary = temporaryPath(path, randomUUID());
      try {
        const body = `${JSON.stringify(reservation)}\n`;
        if (Buffer.byteLength(body) > MAX_REPOSITORY_LEASE_BYTES) throw reviewReservationError("reservation exceeds its durable size bound");
        writeFileSync(temporary, body, { flag: "wx", mode: 0o600 });
        const descriptor = openSync(temporary, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
        linkSync(temporary, path);
      } finally { if (reviewReservationPresent(temporary)) unlinkSync(temporary); }
      fsyncReviewDirectory(checkout.repositoryGitDir);
      const persisted = readReviewReservation(path);
      if (!reviewReservationMatches(persisted, reservation)) throw reviewReservationError("reservation durable readback mismatch");
      return reservation;
    });
  } catch { throw reviewReservationError("reservation admission failed: candidate, idle custody, or durable reservation evidence did not agree"); }
}

function reviewReservationMatches(actual: RepositoryReviewReservation, expected: RepositoryReviewReservation): boolean {
  return actual.schemaVersion === expected.schemaVersion && secureStringsEqual(actual.reservationToken, expected.reservationToken)
    && actual.deploymentId === expected.deploymentId && secureStringsEqual(actual.authorizationId, expected.authorizationId)
    && actual.reservedAt === expected.reservedAt && reviewCheckoutsEqual(actual.checkout, expected.checkout);
}

/** Synchronous protected boundary: reread and initiate the next action before releasing the admission mutex. */
export function withRepositoryReviewReservation<T>(options: {
  reservation: RepositoryReviewReservation;
  rereadCheckout: () => ReviewCheckoutEvidence;
  dependencies?: Partial<RepositoryAdmissionDependencies>;
}, action: () => T): T {
  const checkout = options.reservation.checkout;
  let actionStarted = false;
  try {
    const { mutexPath } = repositoryLeaseLocation(checkout.repoRoot, checkout.worktreeRoot, "orchestrator", checkout.repositoryGitDir);
    return withMutationMutex(mutexPath, () => {
      assertExpectedGitIdentity(checkout.worktreeRoot, checkout.repositoryGitDir, checkout.repositoryGitCommonDir);
      const path = join(checkout.repositoryGitDir, REPOSITORY_REVIEW_RESERVATION_FILE);
      if (!reviewReservationMatches(readReviewReservation(path), options.reservation)) throw new Error("reservation mismatch");
      assertIdleReviewCustody(checkout, resolveDependencies(options.dependencies));
      if (!reviewCheckoutsEqual(checkout, validateReviewCheckout(options.rereadCheckout()))) throw new Error("candidate drift");
      // Recheck after the external selector callback; it cannot replace the capability mid-boundary.
      if (!reviewReservationMatches(readReviewReservation(path), options.reservation)) throw new Error("reservation changed");
      actionStarted = true;
      return action();
    });
  } catch (error) {
    if (actionStarted) throw error;
    throw reviewReservationError("protected reread rejected candidate, reservation, or idle builder custody drift");
  }
}

/** Trusted terminal caller publishes candidate evidence before removing ONLY this token-bound reservation. */
export function finalizeRepositoryReview(options: {
  reservation: RepositoryReviewReservation;
  verifyTerminal: (deploymentId: string) => boolean;
  publishFinalEvidence: (evidence: RepositoryReviewFinalEvidence) => void;
}): "finalized" | "absent" | "mismatch" | "not-terminal" {
  try {
    const checkout = options.reservation.checkout;
    const { mutexPath } = repositoryLeaseLocation(checkout.repoRoot, checkout.worktreeRoot, "orchestrator", checkout.repositoryGitDir);
    return withMutationMutex(mutexPath, () => {
      const path = join(checkout.repositoryGitDir, REPOSITORY_REVIEW_RESERVATION_FILE);
      if (!reviewReservationPresent(path)) return "absent";
      if (!reviewReservationMatches(readReviewReservation(path), options.reservation)) return "mismatch";
      if (!options.verifyTerminal(options.reservation.deploymentId)) return "not-terminal";
      assertExpectedGitIdentity(checkout.worktreeRoot, checkout.repositoryGitDir, checkout.repositoryGitCommonDir);
      const finalGitSnapshot = captureRepositoryGitSnapshot(checkout.worktreeRoot,
        (args, cwd, identity) => defaultGitRunner(["--no-optional-locks", ...args], cwd, identity), {
          repositoryGitDir: checkout.repositoryGitDir, repositoryGitCommonDir: checkout.repositoryGitCommonDir,
        });
      options.publishFinalEvidence(Object.freeze({ deploymentId: options.reservation.deploymentId, checkout, finalGitSnapshot, leaseDisposition: "retained" }));
      if (!reviewReservationMatches(readReviewReservation(path), options.reservation)) return "mismatch";
      unlinkSync(path);
      fsyncReviewDirectory(checkout.repositoryGitDir);
      return "finalized";
    });
  } catch { throw reviewReservationError("terminal evidence publication or matching-only reservation finalization failed; preserve checkout custody"); }
}

export function repositoryDirtyBorrowApprovalPath(parentDeploymentDirectory: string): string {
  return join(assertCanonicalRoot(parentDeploymentDirectory), REPOSITORY_DIRTY_BORROW_APPROVAL_FILE);
}

/**
 * Plans mode-aware admission without touching repository ownership evidence.
 * Requirements and other non-exclusive teams return before Git status capture.
 */
export function resolveRepositoryAdmissionEvidence(options: ResolveRepositoryAdmissionEvidenceOptions): RepositoryAdmissionEvidence {
  assertSupportedRuntime(options.runtime);
  const canonicalRepoRoot = assertCanonicalRoot(options.canonicalRepoRoot);
  const worktreeRoot = assertCanonicalRoot(options.worktreeRoot ?? canonicalRepoRoot);
  const launchMode: RepositoryAdmissionLaunchMode = options.dryRun ? "dry-run" : options.background ? "background" : "foreground";
  if (options.generalSession) return Object.freeze({ access: "non-locking", launchMode, ownershipIntent: "none", force: Boolean(options.force) });
  if (options.plainInteractive) {
    if (launchMode !== "dry-run") assertOrdinaryCheckoutVacant(worktreeRoot, options.ownWriterLeaseDeploymentId);
    return Object.freeze({ plainInteractive: true, access: "non-locking", launchMode, ownershipIntent: "none", force: Boolean(options.force) });
  }
  const access = classifyRepositoryAccess(options.team, options.mode);
  if (access !== "exclusive-builder") {
    return Object.freeze({ access, launchMode, ownershipIntent: "none", force: Boolean(options.force) });
  }

  options.observeOperation?.("git-status");
  const snapshot = Object.freeze({ ...(options.captureGitSnapshot ?? captureRepositoryGitSnapshot)(worktreeRoot) });
  if (snapshot.dirty && launchMode === "background" && worktreeRoot === canonicalRepoRoot && !options.allowDirtyInheritedBorrow) {
    throw new Error(formatDirtyBackgroundBuilderDiagnostic({
      canonicalRepoKey: options.canonicalRepoKey,
      canonicalRepoRoot,
      ...(worktreeRoot !== canonicalRepoRoot ? { worktreeRoot } : {}),
      team: options.team,
      mode: options.mode,
      runtime: options.runtime,
      snapshot,
      ...(options.ticket ? { ticket: options.ticket } : {}),
    }));
  }

  return Object.freeze({
    access,
    launchMode,
    ownershipIntent: launchMode === "dry-run" ? "preview" : "acquire-before-spawn",
    force: Boolean(options.force),
    slot: classifyRepositoryMutationSlot(options.mode),
    gitSnapshot: snapshot,
    ...(options.branchTransitionPolicy ? { branchTransitionPolicy: Object.freeze({ ...options.branchTransitionPolicy }) } : {}),
  });
}

export function captureRepositoryGitSnapshot(canonicalRepoRoot: string, runGit: GitCommandRunner = defaultGitRunner, gitIdentity?: GitCommandOptions): RepositoryGitSnapshot {
  const root = assertCanonicalRoot(canonicalRepoRoot);
  const identity = gitIdentity === undefined ? undefined : {
    repositoryGitDir: assertPhysicalDirectory(gitIdentity.repositoryGitDir ?? "", "admitted Git directory"),
    repositoryGitCommonDir: assertPhysicalDirectory(gitIdentity.repositoryGitCommonDir ?? "", "admitted Git common directory"),
  };
  let branch = "(detached)";
  try {
    branch = boundedField(gitText(runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], root, identity)).trim(), STRING_FIELD_LIMIT) || "(detached)";
  } catch {
    // Detached HEAD is valid evidence and does not cause admission to mutate Git.
  }
  const head = boundedField(gitText(runGit(["rev-parse", "HEAD"], root, identity)).trim(), STRING_FIELD_LIMIT);
  const rawStatus = gitBytes(runGit(["status", "--porcelain=v2", "--untracked-files=all", "-z"], root, identity));
  const entries = parseRepositoryGitStatus(rawStatus);
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  for (const entry of entries) {
    if (entry.kind === "untracked") untrackedCount += 1;
    else if (entry.kind !== "ignored") {
      if ((entry.xy[0] ?? ".") !== ".") stagedCount += 1;
      if ((entry.xy[1] ?? ".") !== ".") unstagedCount += 1;
    }
  }
  const statusSummary = entries.map((entry) => `${entry.xy} ${displayPath(entry.path)}${entry.sourcePath ? ` <- ${displayPath(entry.sourcePath)}` : ""}`);
  return Object.freeze({
    branch,
    head,
    stagedCount,
    unstagedCount,
    untrackedCount,
    dirty: entries.some((entry) => entry.kind !== "ignored"),
    statusSummary: boundedField(statusSummary.join("\n"), MAX_GIT_STATUS_SUMMARY_CHARS),
    statusPorcelainV2Base64: rawStatus.toString("base64"),
    statusRecordCount: entries.length,
    statusEntries: Object.freeze(entries),
    digestSha256: repositoryGitSnapshotDigest(branch, head, rawStatus),
  });
}

export function repositoryGitSnapshotDigest(branch: string, head: string, rawStatus: Buffer): string {
  const hash = createHash("sha256");
  for (const field of [Buffer.from(branch, "utf8"), Buffer.from(head, "utf8"), rawStatus]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(field.length));
    hash.update(length).update(field);
  }
  return hash.digest("hex");
}

export function parseRepositoryGitStatus(rawStatus: Buffer): readonly RepositoryGitStatusEntry[] {
  if (rawStatus.length === 0) return Object.freeze([]);
  if (rawStatus[rawStatus.length - 1] !== 0) throw new Error("repository-admission: incomplete porcelain-v2 status is not NUL terminated");
  const fields = splitNulFields(rawStatus);
  const entries: RepositoryGitStatusEntry[] = [];
  for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
    const record = fields[fieldIndex]!;
    const tag = String.fromCharCode(record[0] ?? 0);
    let kind: RepositoryGitStatusKind;
    let xy: string;
    let pathBytes: Buffer;
    let sourceBytes: Buffer | undefined;
    if (tag === "1") {
      kind = "ordinary";
      xy = asciiField(record, 1);
      pathBytes = trailingField(record, 8);
    } else if (tag === "2") {
      kind = "rename-or-copy";
      xy = asciiField(record, 1);
      pathBytes = trailingField(record, 9);
      sourceBytes = fields[++fieldIndex];
      if (!sourceBytes) throw new Error("repository-admission: porcelain-v2 rename/copy source path is incomplete");
    } else if (tag === "u") {
      kind = "unmerged";
      xy = asciiField(record, 1);
      pathBytes = trailingField(record, 10);
    } else if (tag === "?" || tag === "!") {
      kind = tag === "?" ? "untracked" : "ignored";
      xy = tag === "?" ? "??" : "!!";
      pathBytes = trailingField(record, 1);
    } else {
      throw new Error("repository-admission: unsupported or malformed porcelain-v2 status record");
    }
    const path = decodeGitPath(pathBytes);
    const sourcePath = sourceBytes ? decodeGitPath(sourceBytes) : undefined;
    entries.push(Object.freeze({
      recordIndex: entries.length + 1,
      kind,
      xy,
      path,
      pathBase64: pathBytes.toString("base64"),
      ...(sourcePath && sourceBytes ? { sourcePath, sourcePathBase64: sourceBytes.toString("base64") } : {}),
    }));
  }
  return Object.freeze(entries);
}

export function validateRepositoryDirtyBorrowScope(
  canonicalRepoRoot: string,
  snapshot: RepositoryGitSnapshot,
  classifications: readonly RepositoryDirtyBorrowClassification[],
  plannedNewPaths: readonly string[],
): readonly string[] {
  const root = assertCanonicalRoot(canonicalRepoRoot);
  if (!isCompleteGitSnapshot(snapshot) || !snapshot.dirty || !snapshot.statusEntries) {
    throw new Error("dirty-borrow-approval: a complete dirty porcelain-v2 snapshot is required");
  }
  if (classifications.length !== snapshot.statusEntries.length) {
    throw new Error("dirty-borrow-approval: exactly one classification is required for every status record");
  }
  const classificationsByPath = new Map<string, RepositoryDirtyBorrowClassificationKind>();
  for (const item of classifications) {
    if (!isApprovedClassification(item.classification) || !validRepositoryRelativePath(root, item.path) || hasSymlinkTraversal(root, item.path)) {
      throw new Error("dirty-borrow-approval: every classification must name one exact repository-relative active-ticket path");
    }
    if (classificationsByPath.has(item.path)) throw new Error("dirty-borrow-approval: duplicate classifications are forbidden");
    classificationsByPath.set(item.path, item.classification);
  }
  const currentPaths: string[] = [];
  for (const entry of snapshot.statusEntries) {
    if (!classificationsByPath.has(entry.path)) throw new Error("dirty-borrow-approval: classification path set does not exactly match the status records");
    if (hasSymlinkTraversal(root, entry.path) || (entry.sourcePath && hasSymlinkTraversal(root, entry.sourcePath))) {
      throw new Error("dirty-borrow-approval: symlinked current paths cannot receive mutation authority");
    }
    currentPaths.push(entry.path);
    if (entry.sourcePath) currentPaths.push(entry.sourcePath);
  }
  if (classificationsByPath.size !== snapshot.statusEntries.length) throw new Error("dirty-borrow-approval: unrelated classifications are forbidden");
  const planned = new Set<string>();
  for (const path of plannedNewPaths) {
    if (!validRepositoryRelativePath(root, path) || containsGlobSyntax(path) || currentPaths.includes(path) || pathEntryExists(resolve(root, path)) || hasSymlinkTraversal(root, path)) {
      throw new Error("dirty-borrow-approval: planned new paths must be unique, nonexistent, exact repository-relative paths without glob syntax");
    }
    if (planned.has(path)) throw new Error("dirty-borrow-approval: duplicate planned new paths are forbidden");
    planned.add(path);
  }
  return Object.freeze([...new Set([...currentPaths, ...planned])].sort());
}

export function publishRepositoryDirtyBorrowApproval(
  approval: RepositoryDirtyBorrowApproval,
  dependencies?: Partial<RepositoryAdmissionDependencies>,
): string {
  const { root, worktree, leasePath, mutexPath } = repositoryLeaseLocation(approval.canonicalRepoRoot, approval.worktreeRoot, "orchestrator");
  const approvalPath = repositoryDirtyBorrowApprovalPath(approval.parentDeploymentDirectory);
  const resolvedDependencies = resolveDependencies(dependencies);
  return withMutationMutex(mutexPath, () => {
    if (settlementPending(repositoryPhysicalGitDir(worktree))) throw new Error(settlementDiagnostic("unresolved settlement blocks fresh dirty approval"));
    if (!isRepositoryDirtyBorrowApproval(approval)) throw new Error("dirty-borrow-approval: generated receipt is invalid or incomplete");
    validateRepositoryDirtyBorrowScope(worktree, approval.snapshot, approval.classifications, approval.plannedNewPaths);
    const inspection = inspectLeaseUnlocked(root, leasePath, resolvedDependencies.getProcessFingerprint);
    if (inspection.state !== "live" || !inspection.lease
      || inspection.lease.deploymentId !== approval.parentDeploymentId
      || inspection.lease.deploymentDirectory !== approval.parentDeploymentDirectory
      || inspection.lease.runtime !== "pi"
      || inspection.lease.mode !== "orchestrator"
      || normalizedTeam(inspection.lease.team ?? "") !== "builder"
      || inspection.lease.launchMode !== "foreground"
      || inspection.lease.canonicalRepoKey !== approval.canonicalRepoKey
      || (inspection.lease.worktreeRoot ?? root) !== worktree
      || inspection.evidenceIdentity !== approval.parentLeaseEvidenceIdentity
      || !fingerprintsEqual(inspection.lease.processFingerprint, approval.parentProcessFingerprint)
      || !resolvedDependencies.isDeploymentRunning(approval.parentDeploymentId)) {
      throw new Error("dirty-borrow-approval: parent owner identity is not process-verified and registry-running");
    }
    publishApprovalExclusive(approvalPath, approval, resolvedDependencies.createToken);
    return approvalPath;
  });
}

export function removeRepositoryDirtyBorrowApproval(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  approvalPath: string;
  receiptId: string;
}): "removed" | "absent" | "replacement-preserved" {
  const { root, worktree, mutexPath } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator");
  return withMutationMutex(mutexPath, () => {
    if (settlementPending(repositoryPhysicalGitDir(worktree))) return "replacement-preserved";
    const approval = readValidApprovalUnlocked(options.approvalPath);
    if (approval === undefined) return "absent";
    if (!approval || approval.canonicalRepoRoot !== root || (approval.worktreeRoot ?? root) !== worktree || !secureStringsEqual(approval.receiptId, options.receiptId)) return "replacement-preserved";
    unlinkSync(options.approvalPath);
    return "removed";
  });
}

export function readProcessFingerprint(pid: number): ProcessFingerprint | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closingParenthesis = stat.lastIndexOf(")");
    if (closingParenthesis < 0) return undefined;
    const fieldsFromState = stat.slice(closingParenthesis + 2).trim().split(/\s+/);
    const startTimeTicks = fieldsFromState[19];
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!startTimeTicks || !bootId) return undefined;
    return Object.freeze({ pid, startTimeTicks, bootId });
  } catch {
    return undefined;
  }
}

/** Lock-free protected observation for helpers: no mutex, recovery, acquisition, or write. */
export function observeReadonlyRepositoryAuthority(repositoryGitDir: string): {
  readonly owner?: RepositoryMutationLease;
  readonly implement?: RepositoryMutationLease;
  readonly borrower?: RepositoryMutationBorrower;
  readonly review?: RepositoryReviewReservation;
  readonly identity: string;
} {
  if (settlementPending(repositoryGitDir)) throw new Error(settlementDiagnostic("unresolved settlement blocks usable helper authority"));
  const digest = createHash("sha256");
  const read = (name: string): unknown => {
    const path = join(repositoryGitDir, name);
    let stat;
    try { stat = lstatSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      digest.update(`${name}:absent;`); return undefined;
    }
    if ((stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("helper evidence is not protected");
    const bytes = readReviewEvidenceFile(path, MAX_REPOSITORY_LEASE_BYTES, "helper authority");
    digest.update(name).update(`${stat.dev}:${stat.ino}:${stat.ctimeMs}:`).update(bytes);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  };
  const owner = read(REPOSITORY_MUTATION_LEASE_FILE);
  const implement = read(REPOSITORY_IMPLEMENT_LEASE_FILE);
  const borrower = read(REPOSITORY_MUTATION_BORROWER_FILE);
  const review = read(REPOSITORY_REVIEW_RESERVATION_FILE);
  if ((owner !== undefined && !isRepositoryMutationLease(owner)) || (implement !== undefined && !isRepositoryMutationLease(implement))
    || (borrower !== undefined && !isRepositoryMutationBorrower(borrower))) throw new Error("helper authority schema is malformed");
  const complete = (snapshot: RepositoryGitSnapshot) => isCompleteGitSnapshot(snapshot) && /^[0-9a-f]{40}$/.test(snapshot.head);
  for (const value of [owner, implement]) {
    if (isRepositoryMutationLease(value) && (!complete(value.preLaunchGitSnapshot) || (value.authorityGitSnapshot && !complete(value.authorityGitSnapshot)))) throw new Error("helper requires complete protected launch/authority snapshots");
  }
  if (isRepositoryMutationBorrower(borrower) && !complete(borrower.launchGitSnapshot)) throw new Error("helper requires complete protected borrower launch snapshot");
  return { ...(owner ? { owner: owner as RepositoryMutationLease } : {}), ...(implement ? { implement: implement as RepositoryMutationLease } : {}),
    ...(borrower ? { borrower: borrower as RepositoryMutationBorrower } : {}), ...(review !== undefined ? { review: parseRepositoryReviewReservation(review) } : {}), identity: digest.digest("hex") };
}

export function inspectRepositoryMutationLease(
  canonicalRepoRoot: string,
  dependencies: Pick<RepositoryAdmissionDependencies, "getProcessFingerprint"> & { worktreeRoot?: string; slot?: RepositoryMutationSlot; repositoryGitDir?: string } = { getProcessFingerprint: readProcessFingerprint },
): RepositoryEvidenceInspection {
  const { root, leasePath, mutexPath } = repositoryLeaseLocation(canonicalRepoRoot, dependencies.worktreeRoot, dependencies.slot ?? "orchestrator", dependencies.repositoryGitDir);
  return withMutationMutex(mutexPath, () => inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint));
}

/** Observational inspection after helper authentication: no mutation mutex or repair. */
export function inspectReadonlyRepositoryMutationLease(
  canonicalRepoRoot: string,
  worktreeRoot: string,
  repositoryGitDir: string,
  slot: RepositoryMutationSlot = "orchestrator",
): RepositoryEvidenceInspection {
  const { root, leasePath } = repositoryLeaseLocation(canonicalRepoRoot, worktreeRoot, slot, repositoryGitDir);
  return inspectLeaseUnlocked(root, leasePath, readProcessFingerprint);
}

export type RepositoryMutationLeaseAuthentication =
  | { readonly status: "authenticated"; readonly evidenceIdentity: string; readonly processFingerprint: ProcessFingerprint }
  | { readonly status: "rejected"; readonly reason: "absent" | "stale" | "malformed" | "oversized" | "root-conflicting" | "identity-mismatch" | "registry-not-running" | "replaced" };

export function authenticateRepositoryMutationLease(options: {
  canonicalRepoKey: string;
  canonicalRepoRoot: string;
  worktreeRoot: string;
  deploymentId: string;
  deploymentDirectory: string;
  runtime: RuntimeName;
  team: string;
  mode: string;
  ticket: string;
  expectedGitSnapshot?: RepositoryGitSnapshot;
  processFingerprint?: ProcessFingerprint;
  expectedEvidenceIdentity?: string;
  dependencies?: Pick<RepositoryAdmissionDependencies, "getProcessFingerprint" | "isDeploymentRunning">;
}): RepositoryMutationLeaseAuthentication {
  assertSupportedRuntime(options.runtime);
  const dependencies = {
    getProcessFingerprint: options.dependencies?.getProcessFingerprint ?? readProcessFingerprint,
    isDeploymentRunning: options.dependencies?.isDeploymentRunning ?? ((deploymentId: string) => queryDeploymentStatus(deploymentId)?.status === "running"),
  };
  const { root, worktree, leasePath, mutexPath } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator");
  return withMutationMutex(mutexPath, () => {
    if (settlementPending(repositoryPhysicalGitDir(worktree))) return { status: "rejected", reason: "malformed" };
    const inspection = inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint);
    if (inspection.state !== "live") return { status: "rejected", reason: inspection.state };
    if (!inspection.lease || !inspection.evidenceIdentity) return { status: "rejected", reason: "malformed" };
    const lease = inspection.lease;
    if (lease.canonicalRepoKey !== options.canonicalRepoKey
      || lease.canonicalRepoRoot !== root
      || (lease.worktreeRoot ?? root) !== worktree
      || lease.deploymentId !== options.deploymentId
      || lease.deploymentDirectory !== options.deploymentDirectory
      || lease.runtime !== options.runtime
      || normalizedTeam(lease.team ?? "") !== normalizedTeam(options.team)
      || lease.mode !== options.mode
      || lease.ticket !== options.ticket
      || (options.expectedGitSnapshot !== undefined && !repositoryGitSnapshotsEqual(lease.authorityGitSnapshot ?? lease.preLaunchGitSnapshot, options.expectedGitSnapshot))
      || (options.processFingerprint !== undefined && !fingerprintsEqual(lease.processFingerprint, options.processFingerprint))) {
      return { status: "rejected", reason: "identity-mismatch" };
    }
    if (!dependencies.isDeploymentRunning(options.deploymentId)) return { status: "rejected", reason: "registry-not-running" };
    if (options.expectedEvidenceIdentity !== undefined && !secureStringsEqual(inspection.evidenceIdentity, options.expectedEvidenceIdentity)) {
      return { status: "rejected", reason: "replaced" };
    }
    return { status: "authenticated", evidenceIdentity: inspection.evidenceIdentity, processFingerprint: Object.freeze({ ...lease.processFingerprint }) };
  });
}

export function inspectRepositoryMutationBorrower(
  canonicalRepoRoot: string,
  dependencies: Pick<RepositoryAdmissionDependencies, "getProcessFingerprint"> & { worktreeRoot?: string; repositoryGitDir?: string } = { getProcessFingerprint: readProcessFingerprint },
): RepositoryBorrowerInspection {
  const { root, gitDir, mutexPath } = repositoryLeaseLocation(canonicalRepoRoot, dependencies.worktreeRoot, "orchestrator", dependencies.repositoryGitDir);
  const borrowerPath = join(gitDir, REPOSITORY_MUTATION_BORROWER_FILE);
  return withMutationMutex(mutexPath, () => inspectBorrowerUnlocked(root, borrowerPath, dependencies.getProcessFingerprint));
}

/**
 * Authenticates a direct Pi builder/implement child against the live parent lease
 * and publishes separate borrower evidence before the adapter spawns the child.
 */
export function registerRepositoryMutationBorrower(options: RegisterRepositoryMutationBorrowerOptions): RepositoryBorrowRegistration {
  assertSupportedRuntime(options.runtime);
  const { root, worktree, leasePath, mutexPath, linked } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator");
  const borrowerPath = repositoryMutationBorrowerPath(worktree);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    const reject = (category: string, reason: string, borrower?: RepositoryMutationBorrower): RepositoryBorrowRegistration => ({
      status: "rejected",
      category,
      borrowerPath,
      diagnostic: formatRepositoryBorrowerDiagnostic({ category, reason, canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree, slot: "implement" }),
      ...(borrower ? { borrower } : {}),
    });
    if (settlementPending(repositoryPhysicalGitDir(worktree))) return reject("settlement-pending", "unresolved terminal settlement blocks every borrower, including force, without consuming approval");
    try { assertExpectedGitIdentity(worktree, options.expectedGitDir, options.expectedGitCommonDir); }
    catch (error) { return reject("repository-identity", error instanceof Error ? error.message : String(error)); }
    if (reviewReservationPresent(repositoryReviewReservationPath(worktree))) {
      return reject("review-reservation", "read-only review reservation blocks every new implement borrower, including force requests");
    }
    const leaseInspection = inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint);
    const lease = leaseInspection.lease;
    if (leaseInspection.state !== "live" || !lease) return reject("parent-state", "the claimed parent lease is not process-verified live version 1 evidence");
    if (!dependencies.isDeploymentRunning(lease.deploymentId)) return reject("parent-registry", "the claimed parent deployment is not registry-running");
    if (lease.runtime !== "pi" || lease.mode !== "orchestrator" || (lease.team !== undefined && normalizedTeam(lease.team) !== "builder")) return reject("parent-identity", "the live owner is not a Pi builder/orchestrator parent");
    if (lease.deploymentId !== options.parentDeploymentId) return reject("parent-identity", "the claimed parent deployment does not own the live lease");
    if (lease.canonicalRepoKey !== options.canonicalRepoKey || lease.canonicalRepoRoot !== root || (lease.worktreeRoot ?? root) !== worktree) return reject("repository-identity", "the claimed canonical repository or execution worktree does not match the parent lease");
    const pid = options.pid ?? process.pid;
    const observedFingerprint = dependencies.getProcessFingerprint(pid);
    const fingerprint = options.processFingerprint ?? observedFingerprint;
    if (!fingerprint || fingerprint.pid !== pid || !fingerprintsEqual(fingerprint, observedFingerprint)) {
      return reject("child-process", "the registering child launch process fingerprint could not be verified");
    }
    const capabilityPresented = options.capability !== undefined;
    const capabilityAuthenticated = capabilityPresented
      && Buffer.byteLength(options.capability ?? "") <= MAX_REPOSITORY_BORROWER_BYTES
      && secureStringsEqual(lease.ownershipToken, options.capability ?? "");
    const lineageAuthenticated = !capabilityPresented && dependencies.isProcessInLineage(pid, lease.processFingerprint);
    if (!capabilityAuthenticated && !lineageAuthenticated) {
      return reject(capabilityPresented ? "capability" : "parent-lineage", capabilityPresented
        ? "the private parent capability is malformed or did not authenticate"
        : "the registering process is not within the process-verified parent launcher lineage");
    }
    if (options.deploymentId === lease.deploymentId) return reject("child-identity", "a parent cannot borrow its own lease");
    if (options.runtime !== "pi" || normalizedTeam(options.team) !== "builder" || options.mode !== "implement" || options.launchMode !== "background") {
      return reject("launch-mode", "only a background Pi builder/implement direct child may borrow authority");
    }
    if (!options.ticket.trim() || (lease.ticket !== undefined && lease.ticket !== options.ticket)) {
      return reject("child-context", "the child ticket must exactly match the parent ticket authority");
    }
    const parentAuthoritySnapshot = lease.authorityGitSnapshot ?? lease.preLaunchGitSnapshot;
    const branchChangedSinceParentLaunch = options.branch !== parentAuthoritySnapshot.branch;
    if (lease.branchTransitionPolicy && (!options.branchTransitionPolicy || !branchTransitionPoliciesEqual(lease.branchTransitionPolicy, options.branchTransitionPolicy))) {
      return reject("child-context", "the current ticket and repository branch policy does not match the immutable parent policy");
    }
    if (!branchChangedSinceParentLaunch && !branchMatchesTicketPolicy(options.branch, options.ticket, options.branchTransitionPolicy ?? lease.branchTransitionPolicy)) {
      return reject("child-context", "ticket and exact linked feature branch must match the parent launch snapshot and configured branch policy");
    }
    if (!Number.isInteger(options.timeoutSeconds) || options.timeoutSeconds < MIN_BORROWER_TIMEOUT_SECONDS || options.timeoutSeconds > MAX_BORROWER_TIMEOUT_SECONDS) {
      return reject("child-timeout", `the child timeout must be an integer from ${MIN_BORROWER_TIMEOUT_SECONDS} through ${MAX_BORROWER_TIMEOUT_SECONDS} seconds`);
    }

    // This read is authoritative: it occurs under the same mutex as receipt
    // consumption and borrower publication.
    const gitSnapshot = Object.freeze({ ...(options.gitSnapshot ?? captureRepositoryGitSnapshot(worktree, dependencies.runGit)) });
    if (!isGitSnapshot(gitSnapshot)) return reject("git-state", "the mutex-held Git snapshot is malformed");
    if (!gitSnapshot.dirty && options.expectedGitSnapshot && (!isGitSnapshot(options.expectedGitSnapshot) || !repositoryGitSnapshotsEqual(options.expectedGitSnapshot, gitSnapshot))) {
      return reject("launch-snapshot", "the mutex-held child launch Git snapshot does not exactly match its immediate immutable reread");
    }
    if (!gitSnapshot.dirty && gitSnapshot.branch !== options.branch) return reject("launch-snapshot", "the child launch Git branch does not exactly match the requested branch");

    if (branchChangedSinceParentLaunch) {
      const transitionFailure = validateBranchTransition({ root, worktree, lease, options, gitSnapshot, runGit: dependencies.runGit });
      if (transitionFailure) return reject("branch-transition", transitionFailure);
    } else if (!gitSnapshot.dirty && !repositoryGitSnapshotsEqual(parentAuthoritySnapshot, gitSnapshot)) {
      return reject("parent-authority-snapshot", "the child launch snapshot does not match the live parent's current authority snapshot");
    }

    let approvedMutationPaths: readonly string[] | undefined;
    let dirtyApprovalReceiptId: string | undefined;
    if (gitSnapshot.dirty) {
      if (lease.launchMode !== "foreground" || normalizedTeam(lease.team ?? "") !== "builder") return reject("dirty-approval", "dirty borrowing requires the exact foreground Pi builder/orchestrator parent");
      const expectedApprovalPath = repositoryDirtyBorrowApprovalPath(lease.deploymentDirectory);
      if (!options.dirtyApprovalPath || options.dirtyApprovalPath !== expectedApprovalPath) {
        return reject("dirty-approval", "dirty inherited admission requires the exact parent-owned one-use approval receipt; force does not bypass this condition");
      }
      const approval = readValidApprovalUnlocked(expectedApprovalPath);
      // A presented exact-path receipt is consumed once before every remaining
      // matching-attempt check, including drift, sibling, and process failures.
      if (existsSync(expectedApprovalPath)) {
        try { unlinkSync(expectedApprovalPath); }
        catch { return reject("dirty-approval", "the parent-owned approval receipt could not be safely consumed"); }
      }
      if (!approval) return reject("dirty-approval", "the parent-owned approval receipt is missing, malformed, oversized, insecure, or already consumed");
      let scope: readonly string[];
      try {
        scope = validateRepositoryDirtyBorrowScope(worktree, approval.snapshot, approval.classifications, approval.plannedNewPaths);
      } catch {
        return reject("dirty-approval", "the approval receipt classifications or planned new paths are incomplete or invalid");
      }
      if (approval.parentDeploymentId !== lease.deploymentId
        || approval.parentDeploymentDirectory !== lease.deploymentDirectory
        || approval.parentLeaseEvidenceIdentity !== leaseInspection.evidenceIdentity
        || !fingerprintsEqual(approval.parentProcessFingerprint, lease.processFingerprint)
        || approval.canonicalRepoKey !== options.canonicalRepoKey
        || approval.canonicalRepoRoot !== root
        || (approval.worktreeRoot ?? root) !== worktree
        || approval.ticket !== options.ticket
        || approval.branch !== options.branch
        || approval.action !== "preserve-and-continue"
        || !repositoryGitSnapshotsEqual(approval.snapshot, gitSnapshot)) {
        return reject("dirty-approval", "the consumed approval receipt does not exactly match parent, child, repository, ticket, branch, lineage, or complete Git state");
      }
      if (options.expectedGitSnapshot && (!isGitSnapshot(options.expectedGitSnapshot) || !repositoryGitSnapshotsEqual(options.expectedGitSnapshot, gitSnapshot))) {
        return reject("launch-snapshot", "the consumed receipt attempt changed between immediate and mutex-held complete Git rereads");
      }
      if (!branchChangedSinceParentLaunch && gitSnapshot.head !== parentAuthoritySnapshot.head) {
        return reject("parent-authority-snapshot", "the consumed dirty child snapshot does not descend from the live parent's current authority snapshot");
      }
      approvedMutationPaths = scope;
      dirtyApprovalReceiptId = approval.receiptId;
    }

    if (options.settlementMutationPaths !== undefined && (!options.settlementMutationPaths.length || !isExactPathArray(options.settlementMutationPaths, worktree)
      || (approvedMutationPaths && (options.settlementMutationPaths.length !== approvedMutationPaths.length
        || options.settlementMutationPaths.some((path) => !approvedMutationPaths.includes(path)))))) return reject("approved-path-containment", "trusted launch scope conflicts with the admitted exact path authority");

    if (linked) {
      const implementLeasePath = repositoryMutationLeasePath(worktree, "implement");
      const implementInspection = inspectLeaseUnlocked(root, implementLeasePath, dependencies.getProcessFingerprint);
      if (implementInspection.state === "live") return reject("borrower-state", "a process-verified live implement owner already occupies the worktree implement slot");
      if (implementInspection.state !== "absent") return reject("borrower-state", `recoverable implement-slot evidence is ${implementInspection.state}`);
    }

    const inspection = inspectBorrowerUnlocked(root, borrowerPath, dependencies.getProcessFingerprint);
    if (inspection.state !== "absent") {
      return reject("borrower-state", inspection.state === "live" ? "a process-verified live sibling already occupies the parent execution slot" : `unreconciled borrower evidence is ${inspection.state}`, inspection.borrower);
    }

    const borrower: RepositoryMutationBorrower = Object.freeze({
      schemaVersion: 1,
      borrowerToken: boundedRequired(dependencies.createToken(), "borrower token"),
      canonicalRepoKey: boundedRequired(options.canonicalRepoKey, "canonical repository key"),
      canonicalRepoRoot: root,
      ...(worktree !== root ? { worktreeRoot: worktree } : {}),
      parentDeploymentId: lease.deploymentId,
      parentProcessFingerprint: Object.freeze({ ...lease.processFingerprint }),
      deploymentId: boundedRequired(options.deploymentId, "child deployment ID"),
      deploymentDirectory: assertCanonicalRoot(options.deploymentDirectory),
      runtime: "pi",
      team: "builder",
      mode: "implement",
      launchMode: "background",
      ticket: boundedRequired(options.ticket, "ticket"),
      branch: boundedRequired(options.branch, "branch"),
      processFingerprint: Object.freeze({ ...fingerprint }),
      registeredAt: dependencies.now().toISOString(),
      timeoutSeconds: options.timeoutSeconds,
      launchGitSnapshot: gitSnapshot,
      settlementMutationScope: approvedMutationPaths || options.settlementMutationPaths
        ? { kind: "paths" as const, paths: [...(approvedMutationPaths ?? options.settlementMutationPaths!)] } : { kind: "repository" as const },
      ...(lease.repositoryMetadataIdentity ? { repositoryMetadataIdentity: lease.repositoryMetadataIdentity } : {}),
      ...(approvedMutationPaths ? { approvedMutationPaths } : {}),
      ...(dirtyApprovalReceiptId ? { dirtyApprovalReceiptId } : {}),
    });
    assertBorrower(borrower);
    const parentBytes = branchChangedSinceParentLaunch ? readFileSync(leasePath) : undefined;
    let parentReplaced = false;
    try {
      if (branchChangedSinceParentLaunch) {
        const reconciledLease: RepositoryMutationLease = Object.freeze({
          ...lease,
          authorityGitSnapshot: gitSnapshot,
          authorityUpdatedAt: dependencies.now().toISOString(),
          branchTransitioned: true,
        });
        replaceLeaseAtomic(leasePath, reconciledLease, dependencies.createToken);
        parentReplaced = true;
        dependencies.afterParentSnapshotReplacement?.();
      }
      publishBorrowerExclusive(borrowerPath, borrower, dependencies.createToken);
    } catch {
      if (parentReplaced && parentBytes) {
        const published = readValidBorrowerUnlocked(borrowerPath);
        if (published && secureStringsEqual(published.borrowerToken, borrower.borrowerToken)) unlinkSync(borrowerPath);
        replaceEvidenceBytesAtomic(leasePath, parentBytes, dependencies.createToken);
      }
      return reject("transition-transaction", "parent reconciliation and borrower publication did not complete atomically");
    }
    return {
      status: "registered",
      borrowerPath,
      borrower,
      diagnostic: formatRepositoryBorrowerDiagnostic({ category: "registered", reason: inspection.reason, canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree, slot: "implement" }),
    };
  });
}

function validateBranchTransition(input: {
  root: string;
  worktree: string;
  lease: RepositoryMutationLease;
  options: RegisterRepositoryMutationBorrowerOptions;
  gitSnapshot: RepositoryGitSnapshot;
  runGit: GitCommandRunner;
}): string | undefined {
  const { root, worktree, lease, options, gitSnapshot, runGit } = input;
  if (worktree !== root) return "branch reconciliation is allowed only in the registered primary repository root";
  if (lease.launchMode !== "foreground") return "branch reconciliation requires the foreground Pi builder/orchestrator parent";
  if (lease.branchTransitioned) return "the parent has already consumed its one-way branch transition";
  if (!lease.ticket || lease.ticket !== options.ticket) return "parent and child must be bound to the same exact ticket";
  if (!lease.repositoryGitDir || !lease.repositoryGitCommonDir
    || lease.repositoryGitDir !== options.expectedGitDir
    || lease.repositoryGitCommonDir !== options.expectedGitCommonDir) {
    return "the parent launch Git directory or common-directory identity is absent or changed";
  }
  const policy = lease.branchTransitionPolicy;
  if (!policy || !isBranchTransitionPolicy(policy) || !isBranchTransitionPolicy(options.branchTransitionPolicy)
    || !branchTransitionPoliciesEqual(policy, options.branchTransitionPolicy)) {
    return "execution-repository and ticket-project branch policy evidence is absent, stale, or inconsistent";
  }
  if (!isCompleteGitSnapshot(lease.preLaunchGitSnapshot) || lease.preLaunchGitSnapshot.dirty
    || lease.preLaunchGitSnapshot.branch !== policy.developBranch) {
    return "the parent did not launch from a complete clean configured develop snapshot";
  }
  if (!lease.initialDevelopRemoteHead
    || !/^[0-9a-f]{40}$/.test(lease.initialDevelopRemoteHead)
    || lease.initialDevelopRemoteHead !== lease.preLaunchGitSnapshot.head) {
    return "the immutable launch-time origin develop HEAD is absent, malformed, or not synchronized with the initial develop HEAD";
  }
  if (!isCompleteGitSnapshot(gitSnapshot) || gitSnapshot.dirty) return "the current ticket branch is not a complete clean Git snapshot";
  if (!options.expectedGitSnapshot || !isCompleteGitSnapshot(options.expectedGitSnapshot)
    || !repositoryGitSnapshotsEqual(options.expectedGitSnapshot, gitSnapshot)) {
    return "the immediate child-plan snapshot is absent, malformed, or stale";
  }
  if (!/^[0-9a-f]{40}$/.test(lease.preLaunchGitSnapshot.head) || !/^[0-9a-f]{40}$/.test(gitSnapshot.head)) {
    return "the initial or current HEAD is not an exact 40-lowercase-hex commit";
  }
  if (!branchMatchesTicketPolicy(gitSnapshot.branch, options.ticket, policy)) {
    return "the current branch does not satisfy the exact ticket under both configured feature-branch patterns";
  }
  let remoteDevelopHead: string;
  try {
    remoteDevelopHead = gitText(runGit(
      ["rev-parse", "--verify", `refs/remotes/origin/${policy.developBranch}`],
      worktree,
      { repositoryGitDir: lease.repositoryGitDir, repositoryGitCommonDir: lease.repositoryGitCommonDir },
    )).trim();
  } catch {
    return "the local origin develop reference is absent or unreadable; admission performs no network access";
  }
  if (!/^[0-9a-f]{40}$/.test(remoteDevelopHead) || remoteDevelopHead !== lease.initialDevelopRemoteHead) {
    return "the local origin develop reference changed after the synchronized parent launch";
  }
  return undefined;
}

function branchMatchesTicketPolicy(branch: string, ticket: string, policy?: RepositoryBranchTransitionPolicy): boolean {
  if (!policy) return branch.startsWith(`feature/${ticket}-`);
  return isBranchTransitionPolicy(policy)
    && validateBranchNameForTicket(branch, ticket, policy.executionFeatureBranchPattern)
    && validateBranchNameForTicket(branch, ticket, policy.ticketFeatureBranchPattern);
}

function branchTransitionPoliciesEqual(left: RepositoryBranchTransitionPolicy, right: RepositoryBranchTransitionPolicy): boolean {
  return left.developBranch === right.developBranch
    && left.executionFeatureBranchPattern === right.executionFeatureBranchPattern
    && left.ticketProject === right.ticketProject
    && left.ticketFeatureBranchPattern === right.ticketFeatureBranchPattern;
}

function isBranchTransitionPolicy(value: unknown): value is RepositoryBranchTransitionPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return boundedString(row["developBranch"])
    && safeGitRefComponent(row["developBranch"] as string)
    && boundedString(row["executionFeatureBranchPattern"])
    && (row["executionFeatureBranchPattern"] as string).includes("<ticket>")
    && (row["executionFeatureBranchPattern"] as string).includes("<topic>")
    && boundedString(row["ticketProject"])
    && boundedString(row["ticketFeatureBranchPattern"])
    && (row["ticketFeatureBranchPattern"] as string).includes("<ticket>")
    && (row["ticketFeatureBranchPattern"] as string).includes("<topic>");
}

function safeGitRefComponent(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
    && !value.includes("..")
    && !value.includes("@{")
    && !value.endsWith("/")
    && !value.endsWith(".lock");
}

export interface AdvisoryRepositoryContext {
  readonly deploymentId: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string;
}
/** Reuse the existing worktree mutex and live lease. Arguments select an
 * observation, not authority: native immutable start, physical roots, actual
 * runtime/launcher ancestry and (for Pi ticket writers) capacity are reread. */
export function withAdvisoryRepositoryOwner<T>(context: AdvisoryRepositoryContext, action: (lease: RepositoryMutationLease) => T): T {
  return withAuthenticatedAdvisoryOwner(context, false, action);
}

function withAuthenticatedAdvisoryOwner<T>(context: AdvisoryRepositoryContext, scoped: boolean, action: (lease: RepositoryMutationLease, gitDir: string, startNote: string | undefined) => T): T {
  const start = scoped ? readOrganizerStart(context.deploymentId) : readAdvisoryStart(context.deploymentId);
  if (!start || start.team !== "builder" || start.repo_root !== context.repoRoot || start.worktree_root !== context.worktreeRoot) throw new Error("ADVISORY_CALLER_UNPROVEN");
  const slot = classifyRepositoryMutationSlot(start.mode ?? "");
  const location = repositoryLeaseLocation(context.repoRoot, context.worktreeRoot, slot);
  return withMutationMutex(location.mutexPath, () => {
    const status = queryReadonlyHelperRegistry(context.deploymentId).status;
    const runtimeProcess = status?.pid ? readProcessFingerprint(status.pid) : undefined;
    if (!status || status.status !== "running" || !runtimeProcess || !processIsWithinFingerprintLineage(process.pid, runtimeProcess)
      || status.repo_root !== context.repoRoot || status.worktree_root !== context.worktreeRoot || status.team !== start.team || status.runtime !== start.runtime) throw new Error("ADVISORY_CALLER_UNPROVEN");
    if (scoped ? reviewReservationPresent(join(location.gitDir, REPOSITORY_CHILD_SETTLEMENT_FILE)) : settlementPending(location.gitDir)) throw new Error("ADVISORY_WRITER_CONFLICT");
    const inspection = inspectLeaseUnlocked(location.root, location.leasePath, readProcessFingerprint), lease = inspection.lease;
    if (inspection.state !== "live" || !lease || lease.deploymentId !== context.deploymentId || lease.runtime !== start.runtime || lease.team !== "builder" || lease.mode !== start.mode
      || (lease.worktreeRoot ?? lease.canonicalRepoRoot) !== context.worktreeRoot || !processIsWithinFingerprintLineage(process.pid, lease.processFingerprint)) throw new Error("ADVISORY_WRITER_CONFLICT");
    assertExpectedGitIdentity(context.worktreeRoot, lease.repositoryGitDir, lease.repositoryGitCommonDir);
    if (lease.repositoryMetadataIdentity && lease.repositoryMetadataIdentity !== repositoryMetadataIdentity(location.root, location.worktree, location.gitDir, repositoryPhysicalGitCommonDir(location.worktree))) throw new Error("ADVISORY_IDENTITY_CHANGED");
    const other = slot === "orchestrator" ? REPOSITORY_IMPLEMENT_LEASE_FILE : REPOSITORY_MUTATION_LEASE_FILE;
    for (const name of [REPOSITORY_MUTATION_BORROWER_FILE, REPOSITORY_REVIEW_RESERVATION_FILE, ...(location.linked ? [other] : [])]) if (reviewReservationPresent(join(location.gitDir, name))) throw new Error("ADVISORY_WRITER_CONFLICT");
    if (start.runtime === "pi" && start.ticket_id) {
      const capacity = observeReadonlyRepositoryTicketSlot(location.root, start.ticket_id).slot;
      if (capacity.deploymentId !== start.deployment_id || capacity.slotId !== start.ticket_slot_id || capacity.repositoryPermit !== start.repository_permit
        || !processIsWithinFingerprintLineage(process.pid, capacity.processFingerprint)) throw new Error("ADVISORY_CAPACITY_UNPROVEN");
    }
    const result = action(lease, location.gitDir, start.note);
    if (result && typeof result === "object" && "then" in result) throw new Error("ADVISORY_ASYNC_LOCK_CALLBACK");
    return result;
  });
}
export interface NativeScopedImplementIntent {
  readonly ticket: string;
  readonly subjectSha256: string;
  readonly attemptId: string;
  readonly headSha: string;
  readonly predecessor?: NativeOrganizerPredecessor;
  readonly workers: readonly { readonly scope: string; readonly inputSha256: string }[];
}
export interface NativeOrganizerPredecessor {
  readonly kind: "batch" | "move";
  readonly id: string;
}
export type NativeScopedEffectOutcome = "applied" | "denied";
export interface NativeScopedImplementBatch {
  /** Called only by the authenticated supervisor over an already-bound peer channel. */
  effect(scope: string, inputSha256: string, run: () => NativeScopedEffectOutcome): void;
  /** Only after the supervisor closes and reaps every private worker channel. */
  confirmFenced(): void;
}

const scopedSha = (value: string, length: number) => typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
const scopedLabel = (value: string) => typeof value === "string" && value.trim() === value && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const organizerLineage = (ctx: AdvisoryRepositoryContext, owner: RepositoryMutationLease, ticket: string, subject: string, head: string, branch: string) =>
  settlementHash([ctx.deploymentId, ctx.repoRoot, ctx.worktreeRoot, ticket, subject, head, branch, owner.repositoryMetadataIdentity, settlementHash(owner.ownershipToken)]);
const scopedBatchPath = (gitDir: string, deploymentId: string, id: string) =>
  join(gitDir, `pa-repository-scoped-implement.${settlementHash(["pa-scoped-implement/v1", deploymentId, id])}.json`);
const organizerMovePath = (gitDir: string, deploymentId: string, id: string) =>
  join(gitDir, `pa-repository-organizer-move.${settlementHash([deploymentId, id])}.json`);
function requireOrganizerPredecessor(gitDir: string, deploymentId: string, lineage: string, previous: NativeOrganizerPredecessor | undefined): void {
  if (previous === undefined) return;
  if (!scopedLabel(previous.id) || !["batch", "move"].includes(previous.kind)) throw new Error("SCOPED_IMPLEMENT_INTENT_INVALID");
  const path = previous.kind === "batch" ? scopedBatchPath(gitDir, deploymentId, previous.id) : organizerMovePath(gitDir, deploymentId, previous.id);
  const wait = () => { throw new Error("SCOPED_IMPLEMENT_PREDECESSOR_UNSETTLED"); };
  if (!reviewReservationPresent(path)) return wait();
  const retained = readSettlementPrivate(path, 8192) as Record<string, unknown>;
  if (retained?.lineage !== lineage) return wait();
  if (previous.kind === "move") {
    if (retained.schemaVersion !== "pa-organizer-move/v1" || retained.outcome !== "applied") return wait();
  } else if (retained.schemaVersion !== "pa-scoped-implement/v1" || !Array.isArray(retained.states) || !retained.states.length
    || retained.fenced !== true || retained.states.some(state => state?.outcome !== "applied")) return wait();
}

/** Internal P1 custody owner. The caller supplies an already authorized subject
 * and a trusted, isolated supervisor. This is not a tool input, approval reader
 * or launch registration. A successful supervisor return is only permitted
 * after positively settling its worker channels and process namespaces. */
export async function runWithNativeScopedImplementCustody<T>(context: AdvisoryRepositoryContext, coordinates: NativeScopedImplementIntent,
  authorize: (owner: Readonly<RepositoryMutationLease>) => void,
  supervise: (batch: NativeScopedImplementBatch) => Promise<T>): Promise<{ readonly replayed: boolean; readonly outcomes: Readonly<Record<string, NativeScopedEffectOutcome>> }> {
  const ctx = Object.freeze({ ...context });
  const { ticket, subjectSha256, attemptId, headSha } = coordinates;
  const predecessor = coordinates.predecessor && Object.freeze({ ...coordinates.predecessor });
  if (!scopedLabel(attemptId) || !scopedSha(subjectSha256, 64) || !scopedSha(headSha, 40) || !Array.isArray(coordinates.workers)
    || coordinates.workers.length < 1 || coordinates.workers.length > 8) throw new Error("SCOPED_IMPLEMENT_INTENT_INVALID");
  const workers = coordinates.workers.map(({ scope, inputSha256 }) => {
    if (!scopedLabel(scope) || !scopedSha(inputSha256, 64)) throw new Error("SCOPED_IMPLEMENT_INTENT_INVALID");
    return Object.freeze({ scope, inputSha256 });
  });
  if (new Set(workers.map(worker => worker.scope)).size !== workers.length) throw new Error("SCOPED_IMPLEMENT_SCOPE_CONFLICT");
  type State = { readonly scope: string; readonly outcome: "ready" | "running" | NativeScopedEffectOutcome };
  const caller = readProcessFingerprint(process.pid);
  if (!caller) throw new Error("SCOPED_IMPLEMENT_CALLER_UNPROVEN");
  const scopeIdentity = (scope: string) => {
    const path = join(ctx.worktreeRoot, scope), stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || realpathSync(path) !== path) throw new Error("SCOPED_IMPLEMENT_SCOPE_CONFLICT");
    return `${stat.dev}:${stat.ino}`;
  };
  const lock = <R>(run: (gitDir: string, binding: Record<string, unknown>) => R): R => withAuthenticatedAdvisoryOwner(ctx, true, (owner, gitDir, note) => {
    if (organizerStartSubject(note)?.subjectSha256 !== subjectSha256 || ctx.repoRoot === ctx.worktreeRoot || owner.runtime !== "pi" || owner.mode !== "orchestrator" || !ticket || owner.ticket !== ticket
      || owner.directExecutionCustody === "active" || owner.advisoryOperation || !owner.repositoryMetadataIdentity
      || !fingerprintsEqual(caller, readProcessFingerprint(process.pid))) throw new Error("SCOPED_IMPLEMENT_CALLER_UNPROVEN");
    const authority = owner.authorityGitSnapshot ?? owner.preLaunchGitSnapshot;
    const gitHead = gitText(defaultGitRunner(["rev-parse", "--verify", "HEAD"], ctx.worktreeRoot)).trim();
    const gitBranch = gitText(defaultGitRunner(["symbolic-ref", "--quiet", "--short", "HEAD"], ctx.worktreeRoot)).trim();
    if (headSha !== authority.head || gitHead !== headSha || gitBranch !== authority.branch) throw new Error("SCOPED_IMPLEMENT_CANDIDATE_CHANGED");
    const scopes = workers.map(worker => ({ ...worker, directory: scopeIdentity(worker.scope) }));
    if (new Set(scopes.map(scope => scope.directory)).size !== scopes.length) throw new Error("SCOPED_IMPLEMENT_SCOPE_CONFLICT");
    const lineage = organizerLineage(ctx, owner, ticket, subjectSha256, headSha, gitBranch);
    authorize(owner);
    requireOrganizerPredecessor(gitDir, ctx.deploymentId, lineage, predecessor);
    return run(gitDir, { lineage, attemptId, scopes, predecessor });
  });
  let states: State[] = workers.map(({ scope }) => ({ scope, outcome: "ready" }));
  let bindingSha256 = "", lineage = "", fenced = false;
  const project = (value: readonly State[]): Readonly<Record<string, NativeScopedEffectOutcome>> => {
    if (!Array.isArray(value) || value.length !== workers.length || value.some((state, index) => state?.scope !== workers[index]!.scope
      || (state.outcome !== "applied" && state.outcome !== "denied"))) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
    return Object.freeze(Object.fromEntries(value.map(state => [state.scope, state.outcome as NativeScopedEffectOutcome])));
  };
  const frame = () => ({ schemaVersion: "pa-scoped-implement/v1", bindingSha256, lineage, caller, states, fenced });
  const complete = (gitDir: string, record: ReturnType<typeof frame>) => {
    if (record.fenced !== true) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
    const outcomes = project(record.states);
    writeSettlementPrivate(retainedPath(gitDir), record, true);
    unlinkSync(join(gitDir, REPOSITORY_SCOPED_IMPLEMENT_FILE));
    fsyncReviewDirectory(gitDir);
    return outcomes;
  };
  const retainedPath = (gitDir: string) => scopedBatchPath(gitDir, ctx.deploymentId, attemptId);
  const resumed = lock((gitDir, binding) => {
    bindingSha256 = settlementHash(binding);
    lineage = binding.lineage as string;
    const marker = join(gitDir, REPOSITORY_SCOPED_IMPLEMENT_FILE), retained = retainedPath(gitDir);
    if (reviewReservationPresent(retained)) {
      const old = readSettlementPrivate(retained, 8192) as ReturnType<typeof frame>;
      if (old?.schemaVersion !== "pa-scoped-implement/v1" || old.bindingSha256 !== bindingSha256 || old.lineage !== lineage || old.fenced !== true || !isProcessFingerprint(old.caller)) throw new Error("SCOPED_IMPLEMENT_REPLAY_CONFLICT");
      const outcomes = project(old.states);
      fsyncReviewDirectory(gitDir);
      if (reviewReservationPresent(marker) && settlementHash(readSettlementPrivate(marker, 8192)) === settlementHash(old)) {
        // Resume only the final cleanup of the exact completed attempt. Merely
        // seeing all effects recorded in the active marker is not settlement.
        unlinkSync(marker);
        fsyncReviewDirectory(gitDir);
      }
      return outcomes;
    }
    if (reviewReservationPresent(marker)) {
      const old = readSettlementPrivate(marker, 8192) as ReturnType<typeof frame>;
      if (old?.schemaVersion !== "pa-scoped-implement/v1" || old.bindingSha256 !== bindingSha256 || old.lineage !== lineage
        || old.fenced !== true || !isProcessFingerprint(old.caller)) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
      return complete(gitDir, old);
    }
    writeSettlementPrivate(marker, frame(), true);
    return null;
  });
  if (resumed) return { replayed: true, outcomes: resumed };
  const active = (gitDir: string, binding: Record<string, unknown>) => {
    const marker = join(gitDir, REPOSITORY_SCOPED_IMPLEMENT_FILE);
    if (settlementHash(binding) !== bindingSha256 || settlementHash(readSettlementPrivate(marker, 8192)) !== settlementHash(frame())) throw new Error("SCOPED_IMPLEMENT_CUSTODY_CHANGED");
    return marker;
  };
  let supervisorOpen = true;
  const batch = Object.freeze({ effect(scope: string, inputSha256: string, run: () => NativeScopedEffectOutcome) {
    if (!supervisorOpen || fenced || typeof run !== "function" || run.constructor.name === "AsyncFunction") throw new Error("SCOPED_IMPLEMENT_EFFECT_INVALID");
    lock((gitDir, binding) => {
      const marker = active(gitDir, binding), index = workers.findIndex(worker => worker.scope === scope && worker.inputSha256 === inputSha256);
      if (index < 0 || states[index]?.outcome !== "ready") throw new Error("SCOPED_IMPLEMENT_EFFECT_NOT_ADMITTED");
      states[index] = { scope, outcome: "running" };
      writeSettlementPrivate(marker, frame());
      const outcome = run();
      if (outcome !== "applied" && outcome !== "denied") throw new Error("SCOPED_IMPLEMENT_EFFECT_INVALID");
      states[index] = { scope, outcome };
      writeSettlementPrivate(marker, frame());
    });
  }, confirmFenced() {
    if (!supervisorOpen) throw new Error("SCOPED_IMPLEMENT_EFFECT_INVALID");
    lock((gitDir, binding) => {
      const marker = active(gitDir, binding);
      if (fenced) throw new Error("SCOPED_IMPLEMENT_EFFECT_INVALID");
      project(states); // Never assert an outcome that was not durably observed.
      fenced = true;
      writeSettlementPrivate(marker, frame());
    });
  } });
  try { await supervise(batch); } finally { supervisorOpen = false; }
  return lock((gitDir, binding) => {
    active(gitDir, binding);
    return { replayed: false, outcomes: complete(gitDir, frame()) };
  });
}

export interface NativeOrganizerMoveIntent {
  readonly ticket: string;
  readonly subjectSha256: string;
  readonly headSha: string;
  readonly moveId: string;
  readonly inputSha256: string;
  readonly predecessor?: NativeOrganizerPredecessor;
}
export interface NativeOrganizerMoveEffect {
  /** Trusted package owner rereads the operative approval under worktree exclusion. */
  readonly authorize: (owner: Readonly<RepositoryMutationLease>) => void;
  /** No mutation until the custody owner has persisted both digests. */
  readonly prepare: () => { readonly before: string; readonly after: string; readonly apply: () => void };
  /** Measure both protected endpoints; make an observed result durable. */
  readonly observe: () => string;
}

/** Exclusive cross-scope operation, using the same active fence as worker
 * batches. This internal owner accepts no process, ticket grant, or callback
 * from tool input. The only supported operation is one atomic namespace rename.
 * Reconciliation observes the original intent; it never redispatches it. */
export function runWithNativeOrganizerMoveCustody(context: AdvisoryRepositoryContext, coordinates: NativeOrganizerMoveIntent,
  effect: NativeOrganizerMoveEffect): { readonly replayed: boolean; readonly outcome: "applied" | "not-applied" } {
  const { ticket, subjectSha256, headSha, moveId, inputSha256 } = coordinates;
  if (!ticket || !scopedLabel(moveId) || !scopedSha(subjectSha256, 64) || !scopedSha(inputSha256, 64) || !scopedSha(headSha, 40)) throw new Error("SCOPED_IMPLEMENT_INTENT_INVALID");
  return withAuthenticatedAdvisoryOwner(context, true, (owner, gitDir, note) => {
    if (organizerStartSubject(note)?.subjectSha256 !== subjectSha256 || context.repoRoot === context.worktreeRoot || owner.runtime !== "pi" || owner.mode !== "orchestrator" || owner.ticket !== ticket
      || owner.directExecutionCustody === "active" || owner.advisoryOperation || !owner.repositoryMetadataIdentity) throw new Error("SCOPED_IMPLEMENT_CALLER_UNPROVEN");
    const authority = owner.authorityGitSnapshot ?? owner.preLaunchGitSnapshot;
    const gitHead = gitText(defaultGitRunner(["rev-parse", "--verify", "HEAD"], context.worktreeRoot)).trim();
    const branch = gitText(defaultGitRunner(["symbolic-ref", "--quiet", "--short", "HEAD"], context.worktreeRoot)).trim();
    if (headSha !== authority.head || gitHead !== headSha || branch !== authority.branch) throw new Error("SCOPED_IMPLEMENT_CANDIDATE_CHANGED");
    const lineage = organizerLineage(context, owner, ticket, subjectSha256, headSha, branch);
    effect.authorize(owner);
    requireOrganizerPredecessor(gitDir, context.deploymentId, lineage, coordinates.predecessor);
    const binding = settlementHash([lineage, moveId, inputSha256, coordinates.predecessor]);
    const marker = join(gitDir, REPOSITORY_SCOPED_IMPLEMENT_FILE);
    const retained = organizerMovePath(gitDir, context.deploymentId, moveId);
    const schemaVersion = "pa-organizer-move/v1";
    const readFrame = (path: string) => {
      const frame = readSettlementPrivate(path, 8192) as Record<string, unknown>;
      if (!frame || frame.schemaVersion !== schemaVersion || frame.binding !== binding || frame.lineage !== lineage
        || !scopedSha(frame.before as string, 64) || !scopedSha(frame.after as string, 64) || frame.before === frame.after) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
      return frame;
    };
    const clear = () => { unlinkSync(marker); fsyncReviewDirectory(gitDir); };
    if (reviewReservationPresent(retained)) {
      const receipt = readFrame(retained);
      if (receipt.outcome !== "applied" && receipt.outcome !== "not-applied") throw new Error("SCOPED_IMPLEMENT_REPLAY_CONFLICT");
      if (reviewReservationPresent(marker)) {
        const active = readFrame(marker);
        if (Object.keys(active).length !== 5 || active.before !== receipt.before || active.after !== receipt.after
          || effect.observe() !== (receipt.outcome === "applied" ? receipt.after : receipt.before)) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
        fsyncReviewDirectory(gitDir);
        clear();
      }
      return { replayed: true, outcome: receipt.outcome };
    }
    const settle = (before: string, after: string, replayed: boolean) => {
      const current = effect.observe();
      const outcome = current === after ? "applied" : replayed && current === before ? "not-applied" : undefined;
      if (!outcome) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
      writeSettlementPrivate(retained, { schemaVersion, binding, lineage, before, after, outcome }, true);
      clear();
      return { replayed, outcome } as const;
    };
    if (reviewReservationPresent(marker)) {
      const active = readFrame(marker); // other moves and all worker custody fail closed
      if (Object.keys(active).length !== 5) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
      return settle(active.before as string, active.after as string, true);
    }
    const before = effect.prepare();
    if (!scopedSha(before.before, 64) || !scopedSha(before.after, 64) || before.before === before.after) throw new Error("SCOPED_IMPLEMENT_EFFECT_INVALID");
    writeSettlementPrivate(marker, { schemaVersion, binding, lineage, before: before.before, after: before.after }, true);
    before.apply();
    return settle(before.before, before.after, false);
  });
}

/** Use the existing mutation mutex for a combined Git/check handback. The
 * trusted native consumer supplies the last step from the protected plan,
 * never a caller-supplied success flag. No scope remains writable here. */
export interface NativeOrganizerIntegrationAuthority {
  /** Native sealed handback owner only. Replaying the same head repairs the
   * original registry projection, never creates another integration. */
  publishSealedHead(candidateSha: string): void;
}
export function withNativeOrganizerIntegration<T>(context: AdvisoryRepositoryContext,
  coordinates: { readonly ticket: string; readonly subjectSha256: string; readonly headSha: string; readonly finalStep: NativeOrganizerPredecessor },
  authorize: (owner: Readonly<RepositoryMutationLease>) => void, action: (authority: NativeOrganizerIntegrationAuthority) => T): T {
  return withAuthenticatedAdvisoryOwner(context, true, (owner, gitDir, note) => {
    const { ticket, subjectSha256, headSha } = coordinates;
    if (organizerStartSubject(note)?.subjectSha256 !== subjectSha256 || context.repoRoot === context.worktreeRoot || owner.ticket !== ticket
      || owner.runtime !== "pi" || owner.mode !== "orchestrator" || owner.advisoryOperation || owner.directExecutionCustody === "active"
      || !owner.repositoryMetadataIdentity || owner.preLaunchGitSnapshot.dirty || owner.preLaunchGitSnapshot.head !== headSha) throw new Error("SCOPED_IMPLEMENT_CALLER_UNPROVEN");
    if (!coordinates.finalStep || settlementPending(gitDir)) throw new Error("SCOPED_IMPLEMENT_UNSETTLED");
    const branch = gitText(defaultGitRunner(["symbolic-ref", "--quiet", "--short", "HEAD"], context.worktreeRoot)).trim();
    if (branch !== owner.preLaunchGitSnapshot.branch) throw new Error("SCOPED_IMPLEMENT_CANDIDATE_CHANGED");
    authorize(owner);
    requireOrganizerPredecessor(gitDir, context.deploymentId, organizerLineage(context, owner, ticket, subjectSha256, headSha, branch), coordinates.finalStep);
    let active = true;
    const authority: NativeOrganizerIntegrationAuthority = Object.freeze({ publishSealedHead(candidateSha: string) {
      if (!active || !scopedSha(candidateSha, 40) || candidateSha === headSha) throw new Error("ORGANIZER_HEAD_PUBLICATION_UNPROVEN");
      authorize(owner);
      const current = captureRepositoryGitSnapshot(context.worktreeRoot), leasePath = join(gitDir, REPOSITORY_MUTATION_LEASE_FILE);
      if (!isCompleteGitSnapshot(current) || current.head !== candidateSha || current.branch !== branch || current.dirty
        || gitText(defaultGitRunner(["rev-list", "--parents", "-n", "1", candidateSha], context.worktreeRoot)).trim() !== `${candidateSha} ${headSha}`) {
        throw new Error("ORGANIZER_HEAD_PUBLICATION_UNPROVEN");
      }
      const retained = readValidLeaseUnlocked(leasePath);
      if (!retained || !secureStringsEqual(retained.ownershipToken, owner.ownershipToken) || retained.deploymentId !== context.deploymentId) throw new Error("ORGANIZER_HEAD_PUBLICATION_UNPROVEN");
      const last = retained.authorityGitSnapshot ?? retained.preLaunchGitSnapshot;
      if (!repositoryGitSnapshotsEqual(last, current)) {
        if (!repositoryGitSnapshotsEqual(last, retained.preLaunchGitSnapshot) || retained.authorityChildDeploymentId) throw new Error("ORGANIZER_HEAD_PUBLICATION_UNPROVEN");
        replaceLeaseAtomic(leasePath, { ...retained, authorityGitSnapshot: current, authorityUpdatedAt: new Date().toISOString() }, randomUUID);
      }
      advanceDirectAuthoritySnapshot({ deploymentId: context.deploymentId, repoRoot: context.repoRoot, worktreeRoot: context.worktreeRoot, ticket,
        expectedBranchHeadSha: headSha, branchHeadSha: candidateSha });
    } });
    try { return action(authority); } finally { active = false; }
  });
}

export function beginAdvisoryRepositoryOperation(context: AdvisoryRepositoryContext, operation: { id: string; inputSha256: string; intentRef: string }): void {
  withAdvisoryRepositoryOwner(context, lease => {
    const caller = readProcessFingerprint(process.pid);
    const next = { ...operation, caller };
    if (!caller || !isAdvisoryOperation(next) || lease.advisoryOperation || lease.directExecutionCustody === "active") throw new Error("ADVISORY_OPERATION_CONFLICT");
    const current = captureRepositoryGitSnapshot(context.worktreeRoot);
    if (current.branch !== lease.preLaunchGitSnapshot.branch) throw new Error("ADVISORY_CHECKOUT_CHANGED");
    const path = repositoryLeaseLocation(context.repoRoot, context.worktreeRoot, classifyRepositoryMutationSlot(lease.mode)).leasePath;
    replaceLeaseAtomic(path, { ...lease, directExecutionCustody: "active", advisoryOperation: next as NonNullable<RepositoryMutationLease["advisoryOperation"]> }, randomUUID);
  });
}
export function finishAdvisoryRepositoryOperation(context: AdvisoryRepositoryContext, operationId: string, settled: boolean): void {
  withAdvisoryRepositoryOwner(context, lease => {
    if (!lease.advisoryOperation || lease.advisoryOperation.id !== operationId || !fingerprintsEqual(lease.advisoryOperation.caller, readProcessFingerprint(process.pid))) throw new Error("ADVISORY_OPERATION_CONFLICT");
    if (!settled) return; // uncertain effects retain ONLY the conflicting writer barrier
    const next = captureRepositoryGitSnapshot(context.worktreeRoot);
    if (next.branch !== lease.preLaunchGitSnapshot.branch) throw new Error("ADVISORY_CHECKOUT_CHANGED");
    const { advisoryOperation: _finished, ...rest } = lease;
    const path = repositoryLeaseLocation(context.repoRoot, context.worktreeRoot, classifyRepositoryMutationSlot(lease.mode)).leasePath;
    replaceLeaseAtomic(path, { ...rest, directExecutionCustody: "idle", authorityGitSnapshot: next, authorityUpdatedAt: new Date().toISOString() }, randomUUID);
  });
}

export function acquireRepositoryMutationLease(options: AcquireRepositoryMutationLeaseOptions): RepositoryLeaseAcquisition {
  assertSupportedRuntime(options.runtime);
  const slot = classifyRepositoryMutationSlot(options.mode);
  const { root, worktree, leasePath, mutexPath, linked } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, slot);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    assertExpectedGitIdentity(worktree, options.expectedGitDir, options.expectedGitCommonDir);
    if (settlementPending(repositoryPhysicalGitDir(worktree))) return { status: "rejected", evidenceState: "malformed", leasePath,
      diagnostic: settlementDiagnostic("unresolved terminal settlement blocks new ownership, including force") };
    if (reviewReservationPresent(repositoryReviewReservationPath(worktree))) {
      return { status: "rejected", evidenceState: "live", leasePath,
        diagnostic: reviewReservationError("read-only review reservation blocks new builder ownership, including force requests").message };
    }
    // Runtime adapters intentionally omit gitSnapshot so this read occurs after
    // planning/tool setup and inside the same admission-critical section that
    // publishes ownership. Tests and lower-level callers may provide a fixed
    // snapshot when exercising the ownership primitive in synthetic fixtures.
    const gitSnapshot = Object.freeze({ ...(options.gitSnapshot ?? captureRepositoryGitSnapshot(worktree, dependencies.runGit)) });
    let initialDevelopRemoteHead: string | undefined;
    if (options.branchTransitionPolicy
      && isBranchTransitionPolicy(options.branchTransitionPolicy)
      && gitSnapshot.branch === options.branchTransitionPolicy.developBranch) {
      try {
        const observed = gitText(dependencies.runGit(
          ["rev-parse", "--verify", `refs/remotes/origin/${options.branchTransitionPolicy.developBranch}`],
          worktree,
          options.expectedGitDir && options.expectedGitCommonDir
            ? { repositoryGitDir: options.expectedGitDir, repositoryGitCommonDir: options.expectedGitCommonDir }
            : undefined,
        )).trim();
        if (/^[0-9a-f]{40}$/.test(observed)) initialDevelopRemoteHead = observed;
      } catch {
        // Absence is immutable evidence too; a later transition remains ineligible.
      }
    }
    if (options.launchMode === "background" && gitSnapshot.dirty && worktree === root) {
      return {
        status: "rejected",
        evidenceState: "dirty-background",
        leasePath,
        diagnostic: formatDirtyBackgroundBuilderDiagnostic({
          canonicalRepoKey: options.canonicalRepoKey,
          canonicalRepoRoot: root,
          ...(worktree !== root ? { worktreeRoot: worktree } : {}),
          team: options.team ?? "builder",
          mode: options.mode,
          runtime: options.runtime,
          snapshot: gitSnapshot,
          ...(options.ticket ? { ticket: options.ticket } : {}),
        }),
      };
    }

    let inspection = inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint);
    const replaceDeadHolder = options.replaceDeadHolder === true && inspection.state === "stale";
    if (options.runtime === "pi" && inspection.state !== "absent" && !replaceDeadHolder) return {
      status: "rejected", evidenceState: inspection.state, leasePath,
      diagnostic: settlementDiagnostic("live or unreconciled legacy ownership blocks takeover; PID death and force are not settlement") };
    if (inspection.state === "live") {
      return {
        status: "rejected",
        evidenceState: inspection.state,
        leasePath,
        diagnostic: formatRepositoryAdmissionDiagnostic({ canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree, slot, inspection }),
        ...(inspection.lease ? { lease: inspection.lease } : {}),
      };
    }
    const borrowerPath = repositoryMutationBorrowerPath(worktree);
    // Pi has one source/check holder, not independent simultaneous slot owners.
    if (options.runtime === "pi" && linked) {
      const otherPath = join(repositoryPhysicalGitDir(worktree), slot === "orchestrator" ? REPOSITORY_IMPLEMENT_LEASE_FILE : REPOSITORY_MUTATION_LEASE_FILE);
      if (reviewReservationPresent(otherPath)) return { status: "rejected", evidenceState: "malformed", leasePath,
        diagnostic: settlementDiagnostic("retained legacy owner evidence blocks a second source/check holder") };
    }
    const borrowerInspection = options.runtime === "pi" || slot === "implement" || !linked
      ? inspectBorrowerUnlocked(root, borrowerPath, dependencies.getProcessFingerprint)
      : { state: "absent" as const, reason: "orchestrator slot is independent", borrowerPath };
    let quarantinedPath: string | undefined;
    if (borrowerInspection.state === "live") {
      return {
        status: "rejected",
        evidenceState: borrowerInspection.state,
        leasePath,
        diagnostic: formatRepositoryBorrowerDiagnostic({
          category: "borrower-state",
          reason: "a process-verified live borrower retains repository authority",
          canonicalRepoKey: options.canonicalRepoKey,
          canonicalRepoRoot: root,
          worktreeRoot: worktree,
          slot,
        }),
      };
    }
    if (inspection.state !== "absent" && !replaceDeadHolder && (options.runtime === "pi" || !options.force)) {
      return {
        status: "rejected",
        evidenceState: inspection.state,
        leasePath,
        diagnostic: formatRepositoryAdmissionDiagnostic({ canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree, slot, inspection }),
        ...(inspection.lease ? { lease: inspection.lease } : {}),
      };
    }
    if (borrowerInspection.state !== "absent") {
      if (options.runtime === "pi" || !options.force) {
        return {
          status: "rejected",
          evidenceState: borrowerInspection.state,
          leasePath,
          diagnostic: formatRepositoryBorrowerDiagnostic({
            category: "borrower-state",
            reason: `borrower evidence is ${borrowerInspection.state}`,
            canonicalRepoKey: options.canonicalRepoKey,
            canonicalRepoRoot: root,
            worktreeRoot: worktree,
            slot,
          }),
        };
      }
      quarantinedPath = quarantineLeaseUnlocked(borrowerPath, dependencies.now, dependencies.createToken);
    }

    if (inspection.state !== "absent") {
      quarantinedPath = quarantineLeaseUnlocked(leasePath, dependencies.now, dependencies.createToken);
      inspection = { state: "absent", reason: "recoverable evidence was atomically quarantined", leasePath };
    }

    const pid = options.pid ?? process.pid;
    const observedFingerprint = dependencies.getProcessFingerprint(pid);
    const fingerprint = options.processFingerprint ?? observedFingerprint;
    if (!fingerprint || fingerprint.pid !== pid || !fingerprintsEqual(fingerprint, observedFingerprint)) {
      throw new Error(`repository-admission: cannot verify process start fingerprint for PID ${pid}`);
    }
    const lease: RepositoryMutationLease = Object.freeze({
      schemaVersion: 1,
      ownershipToken: boundedRequired(options.ownershipToken ?? dependencies.createToken(), "ownership token"),
      canonicalRepoKey: boundedRequired(options.canonicalRepoKey, "canonical repository key"),
      canonicalRepoRoot: root,
      ...(worktree !== root ? { worktreeRoot: worktree, slot } : {}),
      deploymentId: boundedRequired(options.deploymentId, "deployment ID"),
      deploymentDirectory: boundedRequired(options.deploymentDirectory, "deployment directory"),
      runtime: options.runtime,
      mode: boundedRequired(options.mode, "mode"),
      ...(options.team ? { team: boundedRequired(options.team, "team") } : {}),
      ...(options.launchMode ? { launchMode: options.launchMode } : {}),
      processFingerprint: Object.freeze({ ...fingerprint }),
      acquiredAt: dependencies.now().toISOString(),
      preLaunchGitSnapshot: Object.freeze({ ...gitSnapshot }),
      ...(options.ticket ? { ticket: boundedRequired(options.ticket, "ticket") } : {}),
      ...(options.expectedGitDir && options.expectedGitCommonDir
        ? { repositoryGitDir: options.expectedGitDir, repositoryGitCommonDir: options.expectedGitCommonDir,
          repositoryMetadataIdentity: repositoryMetadataIdentity(root, worktree, options.expectedGitDir, options.expectedGitCommonDir) }
        : {}),
      ...(options.branchTransitionPolicy ? { branchTransitionPolicy: Object.freeze({ ...options.branchTransitionPolicy }) } : {}),
      ...(initialDevelopRemoteHead ? { initialDevelopRemoteHead } : {}),
    });
    assertLease(lease);
    publishLeaseExclusive(leasePath, lease, dependencies.createToken);
    return {
      status: "acquired",
      evidenceState: "absent",
      leasePath,
      lease,
      diagnostic: formatRepositoryAdmissionDiagnostic({ canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree, slot, inspection, recovered: Boolean(quarantinedPath) }),
      ...(quarantinedPath ? { quarantinedPath } : {}),
    };
  });
}

export function repositoryGitSnapshotsEqual(left: RepositoryGitSnapshot, right: RepositoryGitSnapshot): boolean {
  return left.branch === right.branch
    && left.head === right.head
    && left.stagedCount === right.stagedCount
    && left.unstagedCount === right.unstagedCount
    && left.untrackedCount === right.untrackedCount
    && left.dirty === right.dirty
    && left.statusSummary === right.statusSummary
    && left.statusPorcelainV2Base64 === right.statusPorcelainV2Base64
    && left.statusRecordCount === right.statusRecordCount
    && left.digestSha256 === right.digestSha256
    && JSON.stringify(left.statusEntries) === JSON.stringify(right.statusEntries);
}

export function updateRepositoryMutationLeaseGitSnapshot(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  slot?: RepositoryMutationSlot;
  ownershipToken: string;
  gitSnapshot: RepositoryGitSnapshot;
  dependencies?: Pick<RepositoryAdmissionDependencies, "createToken">;
}): RepositoryLeaseMutationResult {
  const { root, worktree, leasePath, mutexPath } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, options.slot ?? "orchestrator", options.repositoryGitDir);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    const parsed = readValidLeaseUnlocked(leasePath);
    if (parsed === undefined) return { status: "absent" };
    if (parsed === null || parsed.canonicalRepoRoot !== root || (parsed.worktreeRoot ?? root) !== worktree || !isGitSnapshot(options.gitSnapshot)) return { status: "invalid-evidence" };
    if (parsed.ownershipToken !== options.ownershipToken) return { status: "token-mismatch" };
    const lease = Object.freeze({ ...parsed, authorityGitSnapshot: Object.freeze({ ...options.gitSnapshot }), authorityUpdatedAt: dependencies.now().toISOString() });
    replaceLeaseAtomic(leasePath, lease, dependencies.createToken);
    return { status: "updated", lease };
  });
}

export function transferRepositoryMutationBorrower(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  repositoryGitCommonDir?: string;
  borrowerToken: string;
  nextProcessFingerprint: ProcessFingerprint;
  dependencies?: Pick<RepositoryAdmissionDependencies, "getProcessFingerprint" | "createToken">;
}): RepositoryBorrowerMutationResult {
  const root = assertCanonicalRoot(options.canonicalRepoRoot);
  const worktree = assertCanonicalRoot(options.worktreeRoot ?? root);
  try { assertExpectedGitIdentity(worktree, options.repositoryGitDir, options.repositoryGitCommonDir); }
  catch { return { status: "invalid-evidence" }; }
  const { gitDir, mutexPath } = repositoryLeaseLocation(root, worktree, "orchestrator", options.repositoryGitDir);
  const borrowerPath = join(gitDir, REPOSITORY_MUTATION_BORROWER_FILE);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    const parsed = readValidBorrowerUnlocked(borrowerPath);
    if (parsed === undefined) return { status: "absent" };
    if (parsed === null || parsed.canonicalRepoRoot !== root || (parsed.worktreeRoot ?? root) !== worktree) return { status: "invalid-evidence" };
    if (!secureStringsEqual(parsed.borrowerToken, options.borrowerToken)) return { status: "token-mismatch" };
    if (!isProcessFingerprint(options.nextProcessFingerprint)
      || !fingerprintsEqual(options.nextProcessFingerprint, dependencies.getProcessFingerprint(options.nextProcessFingerprint.pid))) {
      return { status: "invalid-evidence" };
    }
    const borrower = Object.freeze({ ...parsed, processFingerprint: Object.freeze({ ...options.nextProcessFingerprint }) });
    replaceBorrowerAtomic(borrowerPath, borrower, dependencies.createToken);
    return { status: "transferred", borrower };
  });
}

export function releaseRepositoryMutationBorrower(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  borrowerToken: string;
  /** Pre-spawn adapter rollback additionally pins the still-current allocator. */
  expectedProcessFingerprint?: ProcessFingerprint;
}): RepositoryBorrowerMutationResult {
  const { root, worktree, gitDir, mutexPath } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator", options.repositoryGitDir);
  const borrowerPath = join(gitDir, REPOSITORY_MUTATION_BORROWER_FILE);
  return withMutationMutex(mutexPath, () => {
    const parsed = readValidBorrowerUnlocked(borrowerPath);
    if (parsed === undefined) return { status: "absent" };
    if (parsed === null || parsed.canonicalRepoRoot !== root || (parsed.worktreeRoot ?? root) !== worktree) return { status: "invalid-evidence" };
    if (!secureStringsEqual(parsed.borrowerToken, options.borrowerToken)) return { status: "token-mismatch" };
    if (options.expectedProcessFingerprint && (!fingerprintsEqual(parsed.processFingerprint, options.expectedProcessFingerprint)
      || !fingerprintsEqual(options.expectedProcessFingerprint, readProcessFingerprint(process.pid)))) return { status: "invalid-evidence" };
    unlinkSync(borrowerPath);
    return { status: "released" };
  });
}

/** Trusted adapters supply owner operations, not model snapshots or approval flags.
 * publishTicket must use the ticket owner's exact predecessor CAS and be replay-safe.
 * verifyExecution supplies independently retained runtime process/scope evidence;
 * it is NOT an operator confirmation or an execution/retry capability. */
export interface RepositoryChildSettlementHost {
  verifyExecution(borrower: Readonly<RepositoryMutationBorrower>): {
    /** Runtime-classified normal exit, never inferred from a status label. */
    readonly termination: "normal-exit";
    readonly rawOutcome: { readonly source: "foreground" | "background-supervisor"; readonly status: "success" | "partial" | "failed"; readonly exitCode: number };
    readonly processes: readonly ProcessFingerprint[];
  };
  readTicket(): { readonly branch: string; readonly baseSha: string; readonly headSha: string };
  publishTicket(input: { readonly branch: string; readonly baseSha: string; readonly expectedHeadSha: string; readonly headSha: string; readonly settlementDigest: string }): void;
  /** Test-only interruption seam. Production adapters must not provide it. */
  boundary?(stage: RepositoryChildSettlementStage): void;
}

export type RepositoryChildSettlementStage = "intent" | "lease" | "registry" | "ticket" | "published" | "cleanup" | "complete";
interface RepositoryChildSettlementIntent {
  readonly schemaVersion: "pa-child-settlement/v1";
  readonly borrower: RepositoryMutationBorrower;
  readonly parent: RepositoryMutationLease;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly baseSha: string;
  readonly expectedAuthorityEventId: number | null;
  readonly terminal: ReturnType<typeof readParentChildSettlementRegistry>["terminal"];
  readonly terminalDigest: string;
  readonly execution: ReturnType<RepositoryChildSettlementHost["verifyExecution"]>;
  readonly finalSnapshot: RepositoryGitSnapshot;
  readonly createdAt: string;
}
interface RepositoryChildSettlementRecord {
  readonly intent: RepositoryChildSettlementIntent;
  readonly digest: string;
  readonly stage: RepositoryChildSettlementStage;
  readonly firstFailure?: string;
}
export interface RepositoryChildSettlementResult {
  readonly schemaVersion: "pa-child-reconciliation/v1";
  readonly outcome: "eligible" | "reconciled" | "already-reconciled" | "blocked";
  readonly canonicalRepoKey?: string;
  readonly canonicalRepoRoot?: string;
  readonly worktreeRoot?: string;
  readonly parentId?: string;
  readonly childId?: string;
  readonly ticket?: string;
  readonly branch?: string;
  readonly head?: string;
  readonly snapshotDigest?: string;
  readonly settlementDigest?: string;
  /** Exact observation binding, not an execution capability. */
  readonly observationDigest?: string;
  readonly predecessorHead?: string;
  readonly softwareOutcome?: "success" | "partial" | "failed";
  readonly executionOutcome?: "success" | "partial" | "failed";
  readonly projection: { readonly lease: boolean; readonly registry: boolean; readonly ticket: boolean };
  readonly cleanup: boolean;
  readonly diagnostic?: string;
}

function settlementHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function readSettlementPrivate(path: string, maximum: number): unknown {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size === 0 || stat.size > maximum) throw new Error("insecure private evidence");
    const bytes = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < bytes.length) { const count = readSync(fd, bytes, size, bytes.length - size, null); if (!count) break; size += count; }
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (stat.dev !== current.dev || stat.ino !== current.ino || size !== stat.size || size > maximum || stat.size !== after.size || stat.ctimeMs !== after.ctimeMs) throw new Error("private evidence changed");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))) as unknown;
  } finally { closeSync(fd); }
}
function readSettlementRecord(path: string): RepositoryChildSettlementRecord {
  const value = readSettlementPrivate(path, MAX_REPOSITORY_CHILD_SETTLEMENT_BYTES) as RepositoryChildSettlementRecord;
  const intent = value?.intent;
  if (!intent || intent.schemaVersion !== "pa-child-settlement/v1" || !isRepositoryMutationBorrower(intent.borrower)
    || !isRepositoryMutationLease(intent.parent) || Buffer.byteLength(JSON.stringify(intent.parent)) > MAX_REPOSITORY_LEASE_BYTES
    || Buffer.byteLength(JSON.stringify(intent.borrower)) > MAX_REPOSITORY_BORROWER_BYTES || !isCompleteGitSnapshot(intent.finalSnapshot)
    || !isCompleteGitSnapshot(intent.borrower.launchGitSnapshot) || !isCompleteGitSnapshot(intent.parent.preLaunchGitSnapshot)
    || !/^[0-9a-f]{40}$/.test(intent.finalSnapshot.head) || !/^[0-9a-f]{40}$/.test(intent.baseSha)
    || intent.execution?.termination !== "normal-exit" || !intent.execution.rawOutcome
    || !["foreground", "background-supervisor"].includes(intent.execution.rawOutcome.source)
    || !["success", "partial", "failed"].includes(intent.execution.rawOutcome.status) || !Number.isInteger(intent.execution.rawOutcome.exitCode)
    || !Array.isArray(intent.execution.processes) || !intent.execution.processes.every(isProcessFingerprint)
    || !isChildMutationScope(intent.borrower.settlementMutationScope, intent.borrower.worktreeRoot ?? intent.borrower.canonicalRepoRoot)
    || !validTimestamp(intent.createdAt) || !["intent", "lease", "registry", "ticket", "published", "cleanup", "complete"].includes(value.stage)
    || !/^[0-9a-f]{64}$/.test(value.digest) || value.digest !== settlementHash(intent)
    || intent.terminal?.event !== "completed" || intent.terminal.deployment_id !== intent.borrower.deploymentId
    || !["success", "partial", "failed"].includes(intent.terminal.status ?? "")
    || intent.terminalDigest !== settlementHash(intent.terminal)
    || (value.firstFailure !== undefined && !["authentication", "intent", "lease", "registry", "ticket", "published", "cleanup", "complete"].includes(value.firstFailure))) throw new Error("invalid settlement evidence");
  return value;
}
/** Atomic, exclusive private writes, file and directory fsync before dependent effects. */
function writeSettlementPrivate(path: string, value: unknown, exclusive = false): void {
  const body = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(body) > MAX_REPOSITORY_CHILD_SETTLEMENT_BYTES) throw new Error("settlement evidence exceeds bound");
  const temporary = temporaryPath(path, randomUUID());
  try {
    const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    if (exclusive) linkSync(temporary, path); else renameSync(temporary, path);
  } finally { if (reviewReservationPresent(temporary)) unlinkSync(temporary); }
  fsyncReviewDirectory(resolve(path, ".."));
}
function settlementAdvancedParent(intent: RepositoryChildSettlementIntent): RepositoryMutationLease {
  return { ...intent.parent, authorityGitSnapshot: intent.finalSnapshot, authorityUpdatedAt: intent.createdAt, authorityChildDeploymentId: intent.borrower.deploymentId };
}

/** Shared factual settlement. Inspection traverses the same authentication and
 * containment checks, without opening a mutex or performing any durable write.
 * No outcome rewrite, admission, branch action, check or allocation occurs here. */
export function reconcileRepositoryTerminalChild(options: {
  canonicalRepoKey: string; canonicalRepoRoot: string; worktreeRoot: string;
  repositoryGitDir: string; repositoryGitCommonDir: string;
  parentDeploymentId: string; childDeploymentId: string; ticket: string;
  borrowerToken: string;
  host: RepositoryChildSettlementHost;
  /** Runtime adapter only; not CLI authority inputs. */
  inspection?: boolean;
  expectedObservationDigest?: string;
  dependencies?: Partial<RepositoryAdmissionDependencies>;
}): RepositoryChildSettlementResult {
  let record: RepositoryChildSettlementRecord | undefined;
  let stage = "authentication";
  const projection = { lease: false, registry: false, ticket: false };
  let cleanup = false;
  let observationDigest: string | undefined;
  const result = (outcome: RepositoryChildSettlementResult["outcome"], reason?: string): RepositoryChildSettlementResult => {
    const intent = record?.intent;
    return { schemaVersion: "pa-child-reconciliation/v1", outcome,
      ...(intent ? { canonicalRepoKey: intent.borrower.canonicalRepoKey, canonicalRepoRoot: intent.borrower.canonicalRepoRoot,
        worktreeRoot: intent.borrower.worktreeRoot ?? intent.borrower.canonicalRepoRoot,
        parentId: intent.parent.deploymentId, childId: intent.borrower.deploymentId, ticket: intent.borrower.ticket,
        branch: intent.finalSnapshot.branch, head: intent.finalSnapshot.head, snapshotDigest: intent.finalSnapshot.digestSha256,
        settlementDigest: record!.digest, predecessorHead: intent.borrower.launchGitSnapshot.head,
        ...(observationDigest ? { observationDigest } : {}), softwareOutcome: intent.terminal.status as "success" | "partial" | "failed", executionOutcome: intent.execution.rawOutcome.status } : {}),
      projection: { ...projection }, cleanup, ...(reason ? { diagnostic: settlementDiagnostic(reason) } : {}) };
  };
  try {
    const location = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator", options.repositoryGitDir);
    const { root, worktree, gitDir, leasePath, mutexPath } = location;
    assertPhysicalDirectory(root, "canonical repository root"); assertPhysicalDirectory(worktree, "authenticated worktree");
    assertExpectedGitIdentity(worktree, gitDir, options.repositoryGitCommonDir);
    if (loadReposYaml()[options.canonicalRepoKey]?.path !== root || repositoryPhysicalGitCommonDir(root) !== options.repositoryGitCommonDir) throw new Error("registered canonical identity conflicts");
    const dependencies = resolveDependencies({
      ...(options.inspection ? {
        isDeploymentRunning: (id: string) => queryReadonlyHelperRegistry(id, undefined, true).status?.status === "running",
        runGit: (args: readonly string[], cwd: string, identity?: GitCommandOptions) => defaultGitRunner(["--no-optional-locks", ...args], cwd, identity),
      } : {}), ...options.dependencies,
    });
    const run = () => {
      const activePath = join(gitDir, REPOSITORY_CHILD_SETTLEMENT_FILE);
      const borrowerPath = join(gitDir, REPOSITORY_MUTATION_BORROWER_FILE);
      // Keyed to the protected borrower capability, not an agent's narrative ID.
      if (!boundedString(options.borrowerToken)) return result("blocked", "protected borrower authentication failed");
      const key = settlementHash([options.childDeploymentId, options.borrowerToken]);
      const retainedPath = join(gitDir, `pa-repository-child-settlement.${key}.json`);
      let authenticatedRecord = false;
      try {
        assertExpectedGitIdentity(worktree, gitDir, options.repositoryGitCommonDir);
        if (repositoryPhysicalGitCommonDir(root) !== options.repositoryGitCommonDir) throw new Error("canonical common directory conflict");
        if (reviewReservationPresent(join(gitDir, REPOSITORY_REVIEW_RESERVATION_FILE))
          || (location.linked && reviewReservationPresent(join(gitDir, REPOSITORY_IMPLEMENT_LEASE_FILE)))) throw new Error("competing custody");
        const active = reviewReservationPresent(activePath);
        const retained = reviewReservationPresent(retainedPath);
        if (active || retained) record = readSettlementRecord(active ? activePath : retainedPath);
        let borrower: RepositoryMutationBorrower;
        if (record) borrower = record.intent.borrower;
        else {
          if (!reviewReservationPresent(borrowerPath)) return result("blocked", "legacy-proof-unavailable: absent borrower has no retained runtime settlement proof");
          const value = readSettlementPrivate(borrowerPath, MAX_REPOSITORY_BORROWER_BYTES);
          if (!isRepositoryMutationBorrower(value)) throw new Error("invalid borrower");
          borrower = value;
        }
        if (!borrower.repositoryMetadataIdentity || borrower.repositoryMetadataIdentity !== repositoryMetadataIdentity(root, worktree, gitDir, options.repositoryGitCommonDir)) throw new Error("legacy physical proof unavailable or replaced");
        if (borrower.canonicalRepoKey !== options.canonicalRepoKey || borrower.canonicalRepoRoot !== root || (borrower.worktreeRoot ?? root) !== worktree
          || borrower.parentDeploymentId !== options.parentDeploymentId || borrower.deploymentId !== options.childDeploymentId || borrower.ticket !== options.ticket
          || !secureStringsEqual(borrower.borrowerToken, options.borrowerToken) || !isCompleteGitSnapshot(borrower.launchGitSnapshot)
          || !/^[0-9a-f]{40}$/.test(borrower.launchGitSnapshot.head)) throw new Error("borrower binding conflict");
        if (reviewReservationPresent(borrowerPath)) {
          const current = readSettlementPrivate(borrowerPath, MAX_REPOSITORY_BORROWER_BYTES);
          if (settlementHash(current) !== settlementHash(borrower)) throw new Error("borrower replacement");
        } else if (!record) throw new Error("borrower proof absent");
        const observed = dependencies.getProcessFingerprint(borrower.processFingerprint.pid);
        const current = dependencies.getCurrentProcessFingerprint();
        const matchingExecutor = current && fingerprintsEqual(borrower.processFingerprint, current) && fingerprintsEqual(current, observed);
        if (!matchingExecutor && (observed !== undefined || dependencies.isProcessAlive(borrower.processFingerprint.pid))) throw new Error("executor live, reused or uncertain");
        const execution = options.host.verifyExecution(borrower);
        if (execution.termination !== "normal-exit" || !execution.rawOutcome || !["foreground", "background-supervisor"].includes(execution.rawOutcome.source)
          || !["success", "partial", "failed"].includes(execution.rawOutcome.status) || !Number.isInteger(execution.rawOutcome.exitCode)
          || [124, 130, 137, 143].includes(execution.rawOutcome.exitCode) || !execution.processes.length || !execution.processes.every((process) => isProcessFingerprint(process)
          && dependencies.getProcessFingerprint(process.pid) === undefined && !dependencies.isProcessAlive(process.pid))
          || !isChildMutationScope(borrower.settlementMutationScope, worktree)) throw new Error("execution termination or retained scope unavailable");
        const registry = readParentChildSettlementRegistry({ canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree,
          parentDeploymentId: borrower.parentDeploymentId, childDeploymentId: borrower.deploymentId, ticket: borrower.ticket, launchHead: borrower.launchGitSnapshot.head }, options.inspection);
        const parentValue = readSettlementPrivate(leasePath, MAX_REPOSITORY_LEASE_BYTES);
        if (!isRepositoryMutationLease(parentValue)) throw new Error("parent evidence invalid");
        const parent = parentValue;
        if (parent.canonicalRepoKey !== borrower.canonicalRepoKey || parent.canonicalRepoRoot !== root || (parent.worktreeRoot ?? root) !== worktree
          || parent.deploymentId !== borrower.parentDeploymentId || parent.ticket !== borrower.ticket || parent.runtime !== "pi" || parent.mode !== "orchestrator"
          || parent.repositoryGitDir !== gitDir || parent.repositoryGitCommonDir !== options.repositoryGitCommonDir || parent.repositoryMetadataIdentity !== borrower.repositoryMetadataIdentity
          || !fingerprintsEqual(parent.processFingerprint, borrower.parentProcessFingerprint)
          || !fingerprintsEqual(parent.processFingerprint, dependencies.getProcessFingerprint(parent.processFingerprint.pid))
          || !dependencies.isDeploymentRunning(parent.deploymentId) || !isCompleteGitSnapshot(parent.preLaunchGitSnapshot)) throw new Error("parent owner terminal or replaced");
        authenticatedRecord = true;
        const finalSnapshot = captureRepositoryGitSnapshot(worktree, dependencies.runGit, { repositoryGitDir: gitDir, repositoryGitCommonDir: options.repositoryGitCommonDir });
        if (!isCompleteGitSnapshot(finalSnapshot) || !/^[0-9a-f]{40}$/.test(finalSnapshot.head) || finalSnapshot.branch !== borrower.branch) throw new Error("complete final identity unavailable");
        if (!record) {
          if (options.inspection || options.expectedObservationDigest) return result("blocked", "legacy-proof-unavailable: retained native terminal execution proof is required for operator recovery");
          const previous = parent.authorityGitSnapshot ?? parent.preLaunchGitSnapshot;
          if (!isCompleteGitSnapshot(previous) || previous.branch !== borrower.branch || previous.head !== borrower.launchGitSnapshot.head) throw new Error("parent predecessor mismatch");
          const intent: RepositoryChildSettlementIntent = { schemaVersion: "pa-child-settlement/v1", borrower, parent, gitDir,
            gitCommonDir: options.repositoryGitCommonDir, baseSha: registry.baseSha, expectedAuthorityEventId: registry.authorityEventId,
            terminal: registry.terminal, terminalDigest: registry.terminalDigest, execution, finalSnapshot, createdAt: dependencies.now().toISOString() };
          record = { intent, digest: settlementHash(intent), stage: "intent" };
          stage = "intent";
          writeSettlementPrivate(activePath, record, true);
          options.host.boundary?.("intent");
        }
        const intent = record.intent;
        if (intent.gitDir !== gitDir || intent.gitCommonDir !== options.repositoryGitCommonDir || intent.baseSha !== registry.baseSha
          || intent.terminalDigest !== registry.terminalDigest || settlementHash(intent.execution) !== settlementHash(execution)
          || !repositoryGitSnapshotsEqual(intent.finalSnapshot, finalSnapshot)) throw new Error("retained evidence or current Git drift");
        // Preserve even noncompliant observed facts in the intent, but never
        // publish usable authority or clean up its blocking record.
        const scope = borrower.settlementMutationScope!;
        const approved = scope.kind === "paths" ? new Set(scope.paths) : undefined;
        if (borrower.approvedMutationPaths && (!approved || borrower.approvedMutationPaths.length !== approved.size
          || borrower.approvedMutationPaths.some((path) => !approved.has(path)))) throw new Error("original approved scope conflict");
        const allowed = (path: string) => isExactPathArray([path], worktree) && (!approved || approved.has(path)) && !hasSymlinkTraversal(worktree, path);
        if (finalSnapshot.statusEntries.some((entry) => entry.kind === "unmerged" || !allowed(entry.path)
          || (entry.sourcePath !== undefined && !allowed(entry.sourcePath)))) throw new Error("final inventory outside retained approved scope");
        const changedPaths = splitOptionalNulPaths(gitBytes(dependencies.runGit(["diff", "--name-only", "--no-renames", "-z", borrower.launchGitSnapshot.head, finalSnapshot.head, "--"], worktree, { repositoryGitDir: gitDir, repositoryGitCommonDir: options.repositoryGitCommonDir })));
        if (changedPaths.some((path) => !allowed(path))) throw new Error("committed inventory outside retained approved scope");
        dependencies.runGit(["merge-base", "--is-ancestor", intent.baseSha, finalSnapshot.head], worktree, { repositoryGitDir: gitDir, repositoryGitCommonDir: options.repositoryGitCommonDir });
        dependencies.runGit(["merge-base", "--is-ancestor", borrower.launchGitSnapshot.head, finalSnapshot.head], worktree, { repositoryGitDir: gitDir, repositoryGitCommonDir: options.repositoryGitCommonDir });
        const advanced = settlementAdvancedParent(intent);
        const parentMatches = (value: unknown) => settlementHash(value) === settlementHash(advanced);
        const assertGit = () => {
          assertExpectedGitIdentity(worktree, gitDir, intent.gitCommonDir);
          if (borrower.repositoryMetadataIdentity !== repositoryMetadataIdentity(root, worktree, gitDir, intent.gitCommonDir)) throw new Error("physical metadata replaced before effect");
          if (!repositoryGitSnapshotsEqual(captureRepositoryGitSnapshot(worktree, dependencies.runGit, { repositoryGitDir: gitDir, repositoryGitCommonDir: intent.gitCommonDir }), intent.finalSnapshot)) throw new Error("Git drift before effect");
          const owner = readSettlementPrivate(leasePath, MAX_REPOSITORY_LEASE_BYTES);
          if (!parentMatches(owner) && (projection.lease || settlementHash(owner) !== settlementHash(intent.parent))) throw new Error("parent replacement before effect");
          if (!fingerprintsEqual(intent.parent.processFingerprint, dependencies.getProcessFingerprint(intent.parent.processFingerprint.pid))
            || !dependencies.isDeploymentRunning(intent.parent.deploymentId)) throw new Error("parent terminated before effect");
          if (reviewReservationPresent(borrowerPath) && settlementHash(readSettlementPrivate(borrowerPath, MAX_REPOSITORY_BORROWER_BYTES)) !== settlementHash(borrower)) throw new Error("borrower replacement before effect");
          const observed = readParentChildSettlementRegistry({ canonicalRepoKey: borrower.canonicalRepoKey, canonicalRepoRoot: root, worktreeRoot: worktree,
            parentDeploymentId: borrower.parentDeploymentId, childDeploymentId: borrower.deploymentId, ticket: borrower.ticket, launchHead: borrower.launchGitSnapshot.head }, options.inspection);
          const predecessor = observed.authorityEventId === intent.expectedAuthorityEventId && observed.headSha === borrower.launchGitSnapshot.head;
          const published = observed.authorityNote === `direct-child-authority:${borrower.deploymentId}:${record!.digest}` && observed.headSha === intent.finalSnapshot.head;
          if ((!predecessor && !published) || (projection.registry && !published) || observed.terminalDigest !== intent.terminalDigest) throw new Error("registry successor before effect");
        };
        const assertTicket = (head: string) => {
          const ticket = options.host.readTicket();
          if (ticket.branch !== borrower.branch || ticket.baseSha !== intent.baseSha || ticket.headSha !== head) throw new Error("ticket projection conflict");
        };
        const publishRegistry = () => advanceParentAuthoritySnapshot({ parentDeploymentId: borrower.parentDeploymentId, childDeploymentId: borrower.deploymentId,
          expectedBranchHeadSha: borrower.launchGitSnapshot.head, branchState: "materialized", branchHeadSha: intent.finalSnapshot.head,
          timestamp: intent.createdAt, settlement: { digest: record!.digest, expectedAuthorityEventId: intent.expectedAuthorityEventId } });
        const progress = (next: RepositoryChildSettlementStage) => {
          const order: readonly RepositoryChildSettlementStage[] = ["intent", "lease", "registry", "ticket", "published", "cleanup", "complete"];
          if (order.indexOf(next) <= order.indexOf(record!.stage)) return;
          record = { ...record!, stage: next }; writeSettlementPrivate(activePath, record); options.host.boundary?.(next);
        };
        const observe = () => {
          assertGit();
          const ticket = options.host.readTicket();
          if (ticket.branch !== borrower.branch || ticket.baseSha !== intent.baseSha
            || (ticket.headSha !== borrower.launchGitSnapshot.head && ticket.headSha !== intent.finalSnapshot.head)) throw new Error("ticket identity or predecessor conflict");
          projection.lease = parentMatches(parent);
          projection.registry = registry.authorityNote === `direct-child-authority:${borrower.deploymentId}:${record!.digest}` && registry.headSha === intent.finalSnapshot.head;
          projection.ticket = ticket.headSha === intent.finalSnapshot.head;
          cleanup = !reviewReservationPresent(borrowerPath) && record!.stage === "complete" && !active;
          observationDigest = settlementHash({ record, parent, registry, ticket, finalSnapshot, borrowerPresent: reviewReservationPresent(borrowerPath), active });
          if (options.expectedObservationDigest !== undefined && observationDigest !== options.expectedObservationDigest) throw new Error("confirmed observation drift");
        };
        observe();
        if (retained && !active) {
          if (record.stage !== "complete" || !projection.lease || !projection.registry || !projection.ticket || !cleanup) throw new Error("completed replay conflicts with successor");
          return result(options.inspection ? "eligible" : "already-reconciled");
        }
        if (options.inspection) return result("eligible");
        // Authenticate the ticket tuple before the first authority effect, not
        // merely after publishing the lease/registry. A retained intent still
        // blocks admission if this cross-store preflight detects a conflict.
        const initialTicket = options.host.readTicket();
        if (initialTicket.branch !== borrower.branch || initialTicket.baseSha !== intent.baseSha
          || (initialTicket.headSha !== borrower.launchGitSnapshot.head && initialTicket.headSha !== intent.finalSnapshot.head)) throw new Error("ticket identity or predecessor conflict");
        stage = "lease";
        assertGit();
        const currentParent = readSettlementPrivate(leasePath, MAX_REPOSITORY_LEASE_BYTES);
        if (!parentMatches(currentParent)) {
          if (settlementHash(currentParent) !== settlementHash(intent.parent)) throw new Error("parent predecessor or successor conflict");
          // Preserve the stricter existing lease bound; oversize blocks before any cleanup.
          assertLease(advanced); writeSettlementPrivate(leasePath, advanced);
        }
        if (!parentMatches(readSettlementPrivate(leasePath, MAX_REPOSITORY_LEASE_BYTES))) throw new Error("parent readback conflict");
        projection.lease = true; progress("lease");
        stage = "registry"; assertGit(); publishRegistry(); projection.registry = true; progress("registry");
        stage = "ticket"; assertGit();
        const before = options.host.readTicket();
        if (before.branch !== borrower.branch || before.baseSha !== intent.baseSha || (before.headSha !== borrower.launchGitSnapshot.head && before.headSha !== intent.finalSnapshot.head)) throw new Error("ticket predecessor conflict");
        if (before.headSha !== intent.finalSnapshot.head) options.host.publishTicket({ branch: borrower.branch, baseSha: intent.baseSha, expectedHeadSha: borrower.launchGitSnapshot.head, headSha: intent.finalSnapshot.head, settlementDigest: record.digest });
        assertTicket(intent.finalSnapshot.head); projection.ticket = true; progress("ticket");
        stage = "published"; assertGit();
        if (!parentMatches(readSettlementPrivate(leasePath, MAX_REPOSITORY_LEASE_BYTES))) throw new Error("parent changed before cleanup");
        publishRegistry(); assertTicket(intent.finalSnapshot.head); progress("published");
        stage = "cleanup"; assertGit(); assertTicket(intent.finalSnapshot.head);
        // The durable published proof is fsynced before any transient deletion.
        if (reviewReservationPresent(borrowerPath)) {
          if (settlementHash(readSettlementPrivate(borrowerPath, MAX_REPOSITORY_BORROWER_BYTES)) !== settlementHash(borrower)) throw new Error("replacement borrower preserved");
          unlinkSync(borrowerPath); fsyncReviewDirectory(gitDir);
        }
        if (borrower.dirtyApprovalReceiptId) {
          const approvalPath = repositoryDirtyBorrowApprovalPath(intent.parent.deploymentDirectory);
          if (reviewReservationPresent(approvalPath)) {
            const approval = readSettlementPrivate(approvalPath, MAX_REPOSITORY_DIRTY_APPROVAL_BYTES);
            if (!isRepositoryDirtyBorrowApproval(approval)) throw new Error("approval cleanup evidence invalid");
            if (secureStringsEqual(approval.receiptId, borrower.dirtyApprovalReceiptId)) {
              unlinkSync(approvalPath); fsyncReviewDirectory(intent.parent.deploymentDirectory);
            }
          }
        }
        cleanup = true; progress("cleanup");
        stage = "complete"; assertGit(); assertTicket(intent.finalSnapshot.head);
        record = { ...record, stage: "complete" };
        if (reviewReservationPresent(retainedPath)) {
          if (readSettlementRecord(retainedPath).digest !== record.digest) throw new Error("completion collision");
        } else writeSettlementPrivate(retainedPath, record, true);
        unlinkSync(activePath); fsyncReviewDirectory(gitDir); options.host.boundary?.("complete");
        return result("reconciled");
      } catch {
        // Never surface arbitrary host/Git/database error messages (may contain
        // capabilities). Keep the first causal stage across every retry.
        if (!options.inspection && !options.expectedObservationDigest && authenticatedRecord && record && reviewReservationPresent(activePath) && !record.firstFailure) {
          try { record = { ...record, firstFailure: stage }; writeSettlementPrivate(activePath, record); } catch { /* sole durable proof remains blocking */ }
        }
        return result("blocked", `conflicting or unavailable ${stage} evidence; first failure=${record?.firstFailure ?? stage}`);
      }
    };
    return options.inspection ? run() : withMutationMutex(mutexPath, run);
  } catch { return result("blocked", "repository identity, serialization or protected evidence unavailable"); }
}

/** Native foreground caller correlation, not approval. Reading this digest
 * neither locks nor grants execution custody. The Pi adapter must additionally
 * require a native interactive event, exact registered Pi PID/session and UI. */
export function repositoryTerminalOperatorIdentity(options: {
  canonicalRepoRoot: string; worktreeRoot: string; repositoryGitDir: string; repositoryGitCommonDir: string;
  parentDeploymentId: string; ticket: string;
}): string {
  const { root, worktree, gitDir, leasePath } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator", options.repositoryGitDir);
  assertExpectedGitIdentity(worktree, gitDir, options.repositoryGitCommonDir);
  const parent = readSettlementPrivate(leasePath, MAX_REPOSITORY_LEASE_BYTES);
  const current = readProcessFingerprint(process.pid);
  if (!isRepositoryMutationLease(parent) || !current || parent.deploymentId !== options.parentDeploymentId || parent.ticket !== options.ticket
    || parent.canonicalRepoRoot !== root || (parent.worktreeRoot ?? root) !== worktree || parent.runtime !== "pi" || parent.team !== "builder"
    || parent.mode !== "orchestrator" || parent.launchMode !== "foreground" || parent.repositoryGitDir !== gitDir || parent.repositoryGitCommonDir !== options.repositoryGitCommonDir
    || parent.repositoryMetadataIdentity !== repositoryMetadataIdentity(root, worktree, gitDir, options.repositoryGitCommonDir)
    || !fingerprintsEqual(parent.processFingerprint, readProcessFingerprint(parent.processFingerprint.pid))
    || !processIsWithinFingerprintLineage(current.pid, parent.processFingerprint)) throw new Error("native terminal caller lineage conflicts");
  return settlementHash({ parent, current });
}

/** Operator adapter port: resolve only existing private runtime proof. The CLI
 * cannot supply a capability, snapshot, path, outcome or execution evidence.
 * This function does not itself authenticate a human decision; the native
 * adapter must do that before passing the exact inspected digest for apply. */
export function recoverRepositoryTerminalChild(options: {
  canonicalRepoKey: string; canonicalRepoRoot: string; worktreeRoot: string;
  repositoryGitDir: string; repositoryGitCommonDir: string;
  parentDeploymentId: string; childDeploymentId: string; ticket: string;
  host: Pick<RepositoryChildSettlementHost, "readTicket" | "publishTicket">;
  expectedObservationDigest?: string;
  dependencies?: Partial<RepositoryAdmissionDependencies>;
}): RepositoryChildSettlementResult {
  const blocked = (reason: string): RepositoryChildSettlementResult => ({ schemaVersion: "pa-child-reconciliation/v1", outcome: "blocked",
    projection: { lease: false, registry: false, ticket: false }, cleanup: false, diagnostic: settlementDiagnostic(reason) });
  try {
    validateCanonicalDeploymentId(options.parentDeploymentId, "parent"); validateCanonicalDeploymentId(options.childDeploymentId, "child");
    if (!/^[A-Z][A-Z0-9]*-\d+$/.test(options.ticket) || options.parentDeploymentId === options.childDeploymentId
      || (options.expectedObservationDigest !== undefined && !/^[0-9a-f]{64}$/.test(options.expectedObservationDigest))) throw new Error("invalid identity");
    const { gitDir } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator", options.repositoryGitDir);
    assertExpectedGitIdentity(options.worktreeRoot, gitDir, options.repositoryGitCommonDir);
    const activePath = join(gitDir, REPOSITORY_CHILD_SETTLEMENT_FILE);
    let record: RepositoryChildSettlementRecord | undefined;
    if (reviewReservationPresent(activePath)) record = readSettlementRecord(activePath);
    else {
      // Bounded retained evidence discovery. Never create an index or borrower to
      // make historical recovery possible. Ambiguity/oversize is a safe refusal.
      const names = readdirSync(gitDir).filter((name) => /^pa-repository-child-settlement\.[0-9a-f]{64}\.json$/.test(name));
      if (names.length > 128) throw new Error("retained inventory bound");
      for (const name of names) {
        const candidate = readSettlementRecord(join(gitDir, name));
        if (candidate.intent.borrower.deploymentId !== options.childDeploymentId) continue;
        if (record) throw new Error("ambiguous retained identity");
        record = candidate;
      }
    }
    if (!record) return blocked("legacy-proof-unavailable: no retained native terminal execution proof; reports and borrower absence are not authority");
    const borrower = record.intent.borrower;
    if (borrower.parentDeploymentId !== options.parentDeploymentId || borrower.deploymentId !== options.childDeploymentId || borrower.ticket !== options.ticket) throw new Error("retained identity conflict");
    return reconcileRepositoryTerminalChild({ ...options, borrowerToken: borrower.borrowerToken,
      inspection: options.expectedObservationDigest === undefined,
      host: { ...options.host, verifyExecution: () => record!.intent.execution },
    });
  } catch { return blocked("retained identity or protected evidence conflicts; preserve all existing records"); }
}

function splitOptionalNulPaths(bytes: Buffer): readonly string[] {
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0) throw new Error("incomplete changed-path inventory");
  return bytes.length === 0 ? [] : splitNulFields(bytes).map(decodeGitPath);
}

export function finalizeRepositoryMutationBorrower(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  repositoryGitCommonDir?: string;
  borrowerToken: string;
  deploymentId: string;
  finalGitSnapshot?: RepositoryGitSnapshot;
  /** False when the child did not complete successfully; cleanup then preserves the prior parent snapshot. */
  advanceParentAuthority?: boolean;
  dependencies?: Partial<RepositoryAdmissionDependencies>;
}): RepositoryBorrowerFinalizationResult {
  const { root, worktree, gitDir, leasePath, mutexPath } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, "orchestrator", options.repositoryGitDir);
  const borrowerPath = join(gitDir, REPOSITORY_MUTATION_BORROWER_FILE);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    const parsed = readValidBorrowerUnlocked(borrowerPath);
    if (parsed === undefined) return { status: "absent" };
    if (parsed === null || parsed.canonicalRepoRoot !== root || (parsed.worktreeRoot ?? root) !== worktree) return { status: "invalid-evidence" };
    if (!secureStringsEqual(parsed.borrowerToken, options.borrowerToken) || parsed.deploymentId !== options.deploymentId) return { status: "token-mismatch" };

    const terminalFingerprint = dependencies.getCurrentProcessFingerprint();
    const matchingTerminalProcess = Boolean(
      terminalFingerprint
      && fingerprintsEqual(parsed.processFingerprint, terminalFingerprint)
      && fingerprintsEqual(terminalFingerprint, dependencies.getProcessFingerprint(terminalFingerprint.pid)),
    );
    const observedRunner = dependencies.getProcessFingerprint(parsed.processFingerprint.pid);
    const recordedRunnerIsLive = fingerprintsEqual(parsed.processFingerprint, observedRunner);
    const runnerLivenessUnverifiable = observedRunner === undefined && dependencies.isProcessAlive(parsed.processFingerprint.pid);
    if (!matchingTerminalProcess && (recordedRunnerIsLive || runnerLivenessUnverifiable)) {
      const finalizing = Object.freeze({
        ...parsed,
        finalizationState: "finalizing" as const,
        finalizationAttemptedAt: dependencies.now().toISOString(),
      });
      replaceBorrowerAtomic(borrowerPath, finalizing, dependencies.createToken);
      return { status: "uncertain-live", borrower: finalizing };
    }

    // A dead PID is not terminal execution proof. External terminal recovery uses
    // reconcileRepositoryTerminalChild's retained process/Git/registry protocol.
    if (!matchingTerminalProcess) return { status: "invalid-evidence" };
    const finalGitSnapshot = Object.freeze({ ...(options.finalGitSnapshot ?? captureRepositoryGitSnapshot(worktree, dependencies.runGit, options.repositoryGitDir && options.repositoryGitCommonDir ? { repositoryGitDir: options.repositoryGitDir, repositoryGitCommonDir: options.repositoryGitCommonDir } : undefined)) });
    if (!isCompleteGitSnapshot(parsed.launchGitSnapshot) || !isCompleteGitSnapshot(finalGitSnapshot)
      || finalGitSnapshot.branch !== parsed.branch) return { status: "invalid-evidence" };
    const approved = new Set(parsed.approvedMutationPaths ?? []);
    const finalEntries = finalGitSnapshot.statusEntries ?? [];
    const scopeCompliant = parsed.dirtyApprovalReceiptId === undefined || (
      isCompleteGitSnapshot(finalGitSnapshot)
      && finalGitSnapshot.branch === parsed.branch
      && finalEntries.every((entry) => approved.has(entry.path) && (!entry.sourcePath || approved.has(entry.sourcePath)))
    );
    const finalized = Object.freeze({
      ...parsed,
      finalizedAt: dependencies.now().toISOString(),
      finalGitSnapshot,
    });
    replaceBorrowerAtomic(borrowerPath, finalized, dependencies.createToken);

    const parentInspection = inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint);
    const parent = parentInspection.lease;
    let parentLease: "retained" | "released" | "absent" | "replacement-preserved";
    if (parentInspection.state === "absent") parentLease = "absent";
    else if (!parent || parent.deploymentId !== parsed.parentDeploymentId || parent.canonicalRepoRoot !== root || (parent.worktreeRoot ?? root) !== worktree || !fingerprintsEqual(parent.processFingerprint, parsed.parentProcessFingerprint)) parentLease = "replacement-preserved";
    else if (parentInspection.state === "live" && dependencies.isDeploymentRunning(parent.deploymentId)) {
      const previousAuthority = parent.authorityGitSnapshot ?? parent.preLaunchGitSnapshot;
      if (scopeCompliant && options.advanceParentAuthority !== false) {
        if (previousAuthority.branch !== finalGitSnapshot.branch) return { status: "invalid-evidence" };
        const parentBytes = readFileSync(leasePath);
        const authorityUpdatedAt = dependencies.now().toISOString();
        const advancedParent: RepositoryMutationLease = Object.freeze({
          ...parent,
          authorityGitSnapshot: finalGitSnapshot,
          authorityUpdatedAt,
          authorityChildDeploymentId: parsed.deploymentId,
        });
        try {
          replaceLeaseAtomic(leasePath, advancedParent, dependencies.createToken);
          dependencies.publishParentAuthoritySnapshot?.({
            parentDeploymentId: parent.deploymentId,
            childDeploymentId: parsed.deploymentId,
            expectedBranchHeadSha: previousAuthority.head,
            branchState: "materialized",
            branchHeadSha: finalGitSnapshot.head,
            timestamp: authorityUpdatedAt,
          });
        } catch {
          replaceEvidenceBytesAtomic(leasePath, parentBytes, dependencies.createToken);
          return { status: "invalid-evidence" };
        }
      }
      parentLease = "retained";
    } else {
      unlinkSync(leasePath);
      parentLease = "released";
    }
    if (parsed.dirtyApprovalReceiptId && parent) {
      const approvalPath = repositoryDirtyBorrowApprovalPath(parent.deploymentDirectory);
      const matchingApproval = readValidApprovalUnlocked(approvalPath);
      if (matchingApproval && secureStringsEqual(matchingApproval.receiptId, parsed.dirtyApprovalReceiptId)) unlinkSync(approvalPath);
    }
    unlinkSync(borrowerPath);
    return { status: scopeCompliant ? "finalized" : "scope-noncompliant", parentLease, finalGitSnapshot };
  });
}

/**
 * Normal owner finalization waits only for its matching live direct borrower.
 * The absolute deadline is the borrower's admission time plus its configured
 * timeout and the fixed cleanup allowance; force never shortens this wait.
 */
export async function finalizeRepositoryMutationLease(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  repositoryGitCommonDir?: string;
  slot?: RepositoryMutationSlot;
  ownershipToken: string;
  dependencies?: Partial<RepositoryLeaseFinalizationDependencies>;
}): Promise<RepositoryLeaseFinalizationResult> {
  const startedAt = options.dependencies?.now?.() ?? Date.now();
  const now = options.dependencies?.now ?? Date.now;
  const sleep = options.dependencies?.sleep ?? ((milliseconds: number) => new Promise<void>((resolveValue) => setTimeout(resolveValue, milliseconds)));
  const getProcessFingerprint = options.dependencies?.getProcessFingerprint ?? readProcessFingerprint;
  const ownerInspection = inspectRepositoryMutationLease(options.canonicalRepoRoot, { getProcessFingerprint, worktreeRoot: options.worktreeRoot, repositoryGitDir: options.repositoryGitDir, slot: options.slot });
  if (ownerInspection.state === "absent") return { status: "absent", waitedMs: 0 };
  if (!ownerInspection.lease || ownerInspection.lease.canonicalRepoRoot !== options.canonicalRepoRoot) return { status: "invalid-evidence", waitedMs: 0 };
  if (!secureStringsEqual(ownerInspection.lease.ownershipToken, options.ownershipToken)) return { status: "token-mismatch", waitedMs: 0 };
  const parentDeploymentId = ownerInspection.lease.deploymentId;

  while (true) {
    const inspection = options.slot === "implement"
      ? { state: "absent" as const }
      : inspectRepositoryMutationBorrower(options.canonicalRepoRoot, { getProcessFingerprint, worktreeRoot: options.worktreeRoot, repositoryGitDir: options.repositoryGitDir });
    if (inspection.state !== "live") break;
    const borrower = inspection.borrower;
    if (!borrower || borrower.parentDeploymentId !== parentDeploymentId) {
      return {
        status: "borrower-live",
        waitedMs: Math.max(0, now() - startedAt),
        diagnostic: formatRepositoryBorrowerDiagnostic({
          category: "parent-finalization",
          reason: "verified live borrower evidence is not safely attributable to this parent",
          canonicalRepoKey: "unknown",
          canonicalRepoRoot: options.canonicalRepoRoot,
        }),
      };
    }
    const admittedAt = Date.parse(borrower.registeredAt);
    const maximumWait = borrower.timeoutSeconds * 1_000 + REPOSITORY_BORROWER_CLEANUP_MS;
    const deadline = Math.min(admittedAt + maximumWait, startedAt + maximumWait);
    const remaining = deadline - now();
    if (!Number.isFinite(deadline) || remaining <= 0) {
      return {
        status: "borrower-live",
        waitedMs: Math.max(0, now() - startedAt),
        diagnostic: formatRepositoryBorrowerDiagnostic({
          category: "parent-finalization",
          reason: `the live child exceeded its configured timeout plus ${REPOSITORY_BORROWER_CLEANUP_MS}ms cleanup; parent ownership remains retained`,
          canonicalRepoKey: borrower.canonicalRepoKey,
          canonicalRepoRoot: options.canonicalRepoRoot,
        }),
      };
    }
    await sleep(Math.min(BORROWER_WAIT_POLL_MS, remaining));
  }

  const released = releaseRepositoryMutationLease({
    canonicalRepoRoot: options.canonicalRepoRoot,
    worktreeRoot: options.worktreeRoot,
    repositoryGitDir: options.repositoryGitDir,
    slot: options.slot,
    ownershipToken: options.ownershipToken,
    dependencies: { getProcessFingerprint },
  });
  return { ...released, waitedMs: Math.max(0, now() - startedAt) };
}

export function transferRepositoryMutationLease(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  repositoryGitCommonDir?: string;
  slot?: RepositoryMutationSlot;
  ownershipToken: string;
  nextProcessFingerprint: ProcessFingerprint;
  dependencies?: Partial<RepositoryAdmissionDependencies>;
}): RepositoryLeaseMutationResult {
  const root = assertCanonicalRoot(options.canonicalRepoRoot);
  const worktree = assertCanonicalRoot(options.worktreeRoot ?? root);
  try { assertExpectedGitIdentity(worktree, options.repositoryGitDir, options.repositoryGitCommonDir); }
  catch { return { status: "invalid-evidence" }; }
  const { leasePath, mutexPath } = repositoryLeaseLocation(root, worktree, options.slot ?? "orchestrator", options.repositoryGitDir);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    const parsed = readValidLeaseUnlocked(leasePath);
    if (parsed === undefined) return { status: "absent" };
    if (parsed === null || parsed.canonicalRepoRoot !== root || (parsed.worktreeRoot ?? root) !== worktree) return { status: "invalid-evidence" };
    if (parsed.ownershipToken !== options.ownershipToken) return { status: "token-mismatch" };
    if (!isProcessFingerprint(options.nextProcessFingerprint)
      || !fingerprintsEqual(options.nextProcessFingerprint, dependencies.getProcessFingerprint(options.nextProcessFingerprint.pid))) {
      return { status: "invalid-evidence" };
    }
    const lease = Object.freeze({ ...parsed, processFingerprint: Object.freeze({ ...options.nextProcessFingerprint }) });
    replaceLeaseAtomic(leasePath, lease, dependencies.createToken);
    return { status: "transferred", lease };
  });
}

export function releaseRepositoryMutationLease(options: {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir?: string;
  slot?: RepositoryMutationSlot;
  ownershipToken: string;
  dependencies?: Pick<RepositoryAdmissionDependencies, "getProcessFingerprint">;
}): RepositoryLeaseMutationResult {
  const slot = options.slot ?? "orchestrator";
  const { root, worktree, gitDir, leasePath, mutexPath, linked } = repositoryLeaseLocation(options.canonicalRepoRoot, options.worktreeRoot, slot, options.repositoryGitDir);
  const borrowerPath = join(gitDir, REPOSITORY_MUTATION_BORROWER_FILE);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(mutexPath, () => {
    const parsed = readValidLeaseUnlocked(leasePath);
    if (parsed === undefined) return { status: "absent" };
    if (parsed === null || parsed.canonicalRepoRoot !== root || (parsed.worktreeRoot ?? root) !== worktree) return { status: "invalid-evidence" };
    if (!secureStringsEqual(parsed.ownershipToken, options.ownershipToken)) return { status: "token-mismatch" };
    if (parsed.directExecutionCustody === "active" || parsed.advisoryOperation) return { status: "invalid-evidence" };
    const borrowerInspection = slot === "implement" && linked
      ? { state: "absent" as const, reason: "independent implement owner has no borrower", borrowerPath }
      : inspectBorrowerUnlocked(root, borrowerPath, dependencies.getProcessFingerprint);
    if (borrowerInspection.state === "live") return { status: "borrower-live" };
    // Only matching borrower finalization may close child custody. Parent exit,
    // force and PID death are not permission to erase unresolved child evidence.
    if (borrowerInspection.state !== "absent") return { status: "borrower-invalid" };
    const approvalPath = repositoryDirtyBorrowApprovalPath(parsed.deploymentDirectory);
    if (existsSync(approvalPath)) {
      try { unlinkSync(approvalPath); } catch { /* unsafe replacement evidence is preserved for diagnosis */ }
    }
    unlinkSync(leasePath);
    return { status: "released" };
  });
}

/**
 * Safely quarantines the exact recoverable evidence named by a prior diagnostic.
 * The shared advisory mutex is reacquired, evidence is re-read, verified-live
 * ownership is refused, and replacement evidence fails the identity check.
 */
export function quarantineRepositoryMutationLease(options: {
  canonicalRepoKey: string;
  canonicalRepoRoot: string;
  expectedEvidenceIdentity: string;
  dependencies?: Pick<RepositoryAdmissionDependencies, "getProcessFingerprint" | "now" | "createToken">;
}): RepositoryLeaseQuarantineResult {
  const root = assertCanonicalRoot(options.canonicalRepoRoot);
  const leasePath = repositoryMutationLeasePath(root);
  const dependencies = resolveDependencies(options.dependencies);
  return withMutationMutex(leasePath, () => {
    if (settlementPending(repositoryPhysicalGitDir(root))) return { status: "rejected", evidenceState: "malformed", diagnostic: settlementDiagnostic("unresolved settlement blocks quarantine") };
    const inspection = inspectLeaseUnlocked(root, leasePath, dependencies.getProcessFingerprint);
    if (inspection.state === "absent") {
      return { status: "rejected", evidenceState: "absent", diagnostic: boundDiagnostic(`Repository quarantine: repo=${boundedField(options.canonicalRepoKey, 160)} root=${boundedField(root, 700)}; state=absent; reason=ownership evidence no longer exists.`) };
    }
    if (inspection.state === "live") {
      return { status: "rejected", evidenceState: "live", diagnostic: formatRepositoryAdmissionDiagnostic({ canonicalRepoKey: options.canonicalRepoKey, canonicalRepoRoot: root, inspection }) };
    }
    if (inspection.lease?.runtime !== "opencode") return { status: "rejected", evidenceState: inspection.state,
      diagnostic: settlementDiagnostic("legacy or uncertain ownership requires matching terminal proof, not quarantine") };
    if (!inspection.evidenceIdentity || inspection.evidenceIdentity !== options.expectedEvidenceIdentity) {
      return { status: "rejected", evidenceState: "identity-mismatch", diagnostic: boundDiagnostic(`Repository quarantine: repo=${boundedField(options.canonicalRepoKey, 160)} root=${boundedField(root, 700)}; state=identity-mismatch; reason=ownership evidence changed after inspection. Re-inspect before retrying; replacement evidence was preserved.`) };
    }
    const quarantinePath = quarantineLeaseUnlocked(leasePath, dependencies.now, dependencies.createToken);
    return { status: "quarantined", quarantinePath, diagnostic: boundDiagnostic(`Repository quarantine: repo=${boundedField(options.canonicalRepoKey, 160)} root=${boundedField(root, 700)}; state=quarantined; evidence=${boundedField(options.expectedEvidenceIdentity, 240)}; destination=${boundedField(quarantinePath, 700)}.`) };
  });
}

export function formatDirtyBackgroundBuilderDiagnostic(input: {
  canonicalRepoKey: string;
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  team: string;
  mode: string;
  runtime: RuntimeName;
  snapshot: RepositoryGitSnapshot;
  ticket?: string;
}): string {
  const retry = [runtimeBinary(input.runtime), "deploy", input.team, "--mode", input.mode, "--repo", input.canonicalRepoKey];
  if (input.ticket) retry.push("--ticket", input.ticket);
  const snapshot = input.snapshot;
  const roots = input.worktreeRoot && input.worktreeRoot !== input.canonicalRepoRoot
    ? `repo_root=${boundedField(input.canonicalRepoRoot, 700)} worktree_root=${boundedField(input.worktreeRoot, 700)}`
    : `root=${boundedField(input.canonicalRepoRoot, 700)}`;
  return boundDiagnostic(
    `Repository admission: repo=${boundedField(input.canonicalRepoKey, 160)} ${roots}; state=dirty-background; reason=dirty builder repositories require foreground interaction and no ownership was acquired. Git: branch=${boundedField(snapshot.branch, 160)}, head=${boundedField(snapshot.head, 160)}, staged=${snapshot.stagedCount}, unstaged=${snapshot.unstagedCount}, untracked=${snapshot.untrackedCount}. Recovery: retry in the foreground with ${shellCommand(retry)}. Deploy force does not bypass dirty-background interaction.`,
  );
}

export function formatRepositoryBorrowerDiagnostic(input: {
  category: string;
  reason: string;
  canonicalRepoKey: string;
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  slot?: RepositoryMutationSlot;
}): string {
  const dirtyRecovery = new Set(["dirty-approval", "launch-snapshot", "immediate-reread", "pre-spawn-reread", "child-context", "repository-identity", "parent-identity", "parent-registry", "parent-state", "approved-path-containment"]);
  const siblingRecovery = new Set([
    "borrower-state",
    "sibling-finalizing",
    "parent-finalization",
    "uncertain-live",
    "owner-finalization-borrower-live",
  ]);
  const [correction, resumeAction] = dirtyRecovery.has(input.category)
    ? [
        "preserve parent ownership and capture a fresh complete NUL-safe Git snapshot with one classification for every entry and exact context",
        "obtain a fresh one-use Sinh approval, then require unchanged immediate and mutex-held rereads before retrying",
      ]
    : siblingRecovery.has(input.category)
      ? [
          "preserve the blocking borrower/finalizing evidence and verify the recorded sibling runner has terminated",
          "finalize the matching borrower only after verified death; do not dispatch a sibling or unrelated builder while liveness is uncertain",
        ]
      : [
          "preserve parent ownership and provide fresh runtime-authenticated exact-context evidence",
          "for clean borrowing, retry only after the parent confirms no live sibling and a zero-entry Git snapshot",
        ];
  const roots = input.worktreeRoot && input.worktreeRoot !== input.canonicalRepoRoot
    ? `repo_root=${input.canonicalRepoRoot} worktree_root=${input.worktreeRoot}`
    : `root=${input.canonicalRepoRoot}`;
  const slot = input.slot ? ` slot=${input.slot}` : "";
  return formatBoundedFiveFieldDiagnostic({
    condition: `inherited repository admission ${input.category}`,
    source: `repository-admission borrower evidence for repo=${input.canonicalRepoKey} ${roots}${slot}`,
    reason: input.reason,
    correction,
    resumeAction,
  });
}

export function formatRepositoryAdmissionDiagnostic(input: {
  canonicalRepoKey: string;
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  slot?: RepositoryMutationSlot;
  inspection: RepositoryEvidenceInspection;
  recovered?: boolean;
}): string {
  const key = boundedField(input.canonicalRepoKey, 160);
  const root = boundedField(input.canonicalRepoRoot, 700);
  const worktree = boundedField(input.worktreeRoot ?? input.canonicalRepoRoot, 700);
  const slot = input.slot ? ` slot=${input.slot}` : "";
  const owner = input.inspection.lease ?? input.inspection.observedOwner;
  const ownerText = owner
    ? ` Owner: deployment=${boundedField(owner.deploymentId ?? "unknown", 160)}, runtime=${boundedField(owner.runtime ?? "unknown", 80)}, mode=${boundedField(owner.mode ?? "unknown", 120)}, pid=${owner.processFingerprint?.pid ?? "unknown"}.`
    : " Owner: unavailable.";
  let recovery = "";
  if (input.inspection.state === "live") {
    recovery = owner?.deploymentId
      ? ` Recovery: wait for the owner to finish or inspect it with ${shellCommand(["ppa", "status", owner.deploymentId])}. Do not remove or force the live lease.`
      : " Recovery: wait for the verified live process to finish. Do not remove or force the live lease.";
  } else if (input.inspection.state !== "absent") {
    const safeQuarantine = worktree !== root
      ? " Linked-worktree recovery remains scoped to this exact worktree and slot; retry from that physical worktree with --force after verifying the recorded owner is dead."
      : input.inspection.evidenceIdentity
        ? ` Safe manual quarantine: ${shellCommand(["ppa", "repository", "quarantine", "--repo", input.canonicalRepoKey, "--expected-evidence", input.inspection.evidenceIdentity])}.`
        : " Safe manual quarantine requires a fresh `ppa repository inspect --repo <key>` result.";
    recovery = ` Recovery: retry the same deploy command with --force.${safeQuarantine}`;
  } else if (input.recovered) {
    recovery = " Recovery: recoverable evidence was quarantined exactly and replacement ownership was acquired.";
  }
  const location = worktree === root ? `root=${root}` : `repo_root=${root} worktree_root=${worktree}`;
  const message = `Repository admission: repo=${key} ${location}${slot}; state=${input.inspection.state}; reason=${boundedField(input.inspection.reason, 500)}.${ownerText}${recovery}`;
  return boundDiagnostic(message);
}

function inspectLeaseUnlocked(
  root: string,
  leasePath: string,
  getProcessFingerprint: (pid: number) => ProcessFingerprint | undefined,
): RepositoryEvidenceInspection {
  if (!reviewReservationPresent(leasePath)) return { state: "absent", reason: "no ownership evidence exists", leasePath };
  const metadata = lstatSync(leasePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) return { state: "malformed", reason: "ownership evidence is not a protected regular file", leasePath };
  const evidenceIdentity = evidenceIdentityUnlocked(leasePath);
  const size = statSync(leasePath).size;
  if (size > MAX_REPOSITORY_LEASE_BYTES) return { state: "oversized", reason: `ownership evidence exceeds ${MAX_REPOSITORY_LEASE_BYTES} bytes`, leasePath, evidenceIdentity };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(leasePath, "utf8"));
  } catch {
    return { state: "malformed", reason: "ownership evidence is not valid JSON", leasePath, evidenceIdentity };
  }
  const observedOwner = objectEvidence(value);
  const observedFingerprint = observedOwner?.processFingerprint;
  if (observedFingerprint && fingerprintsEqual(observedFingerprint, getProcessFingerprint(observedFingerprint.pid))) {
    const lease = isRepositoryMutationLease(value) ? value : undefined;
    const rootReason = lease && lease.canonicalRepoRoot !== root ? "verified live process owns root-conflicting evidence" : "PID and process-start fingerprint match a live owner";
    return { state: "live", reason: rootReason, leasePath, evidenceIdentity, ...(lease ? { lease } : {}), ...(observedOwner ? { observedOwner } : {}) };
  }
  if (!isRepositoryMutationLease(value)) return { state: "malformed", reason: "ownership evidence does not match schema version 1", leasePath, evidenceIdentity, ...(observedOwner ? { observedOwner } : {}) };
  if (value.canonicalRepoRoot !== root) return { state: "root-conflicting", reason: "evidence canonical root does not match the lease location", leasePath, evidenceIdentity, lease: value };
  return { state: "stale", reason: "owner PID is dead or its process-start fingerprint was reused", leasePath, evidenceIdentity, lease: value };
}

function inspectBorrowerUnlocked(
  root: string,
  borrowerPath: string,
  getProcessFingerprint: (pid: number) => ProcessFingerprint | undefined,
): RepositoryBorrowerInspection {
  if (!reviewReservationPresent(borrowerPath)) return { state: "absent", reason: "no borrower evidence exists", borrowerPath };
  const metadata = lstatSync(borrowerPath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) return { state: "malformed", reason: "borrower evidence is not a protected regular file", borrowerPath };
  const evidenceIdentity = evidenceIdentityUnlocked(borrowerPath);
  const size = statSync(borrowerPath).size;
  if (size > MAX_REPOSITORY_BORROWER_BYTES) return { state: "oversized", reason: `borrower evidence exceeds ${MAX_REPOSITORY_BORROWER_BYTES} bytes`, borrowerPath, evidenceIdentity };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(borrowerPath, "utf8"));
  } catch {
    return { state: "malformed", reason: "borrower evidence is not valid JSON", borrowerPath, evidenceIdentity };
  }
  const observedBorrower = objectBorrowerEvidence(value);
  const observedFingerprint = observedBorrower?.processFingerprint;
  if (observedFingerprint && fingerprintsEqual(observedFingerprint, getProcessFingerprint(observedFingerprint.pid))) {
    const borrower = isRepositoryMutationBorrower(value) ? value : undefined;
    const reason = borrower && borrower.canonicalRepoRoot !== root ? "verified live process owns root-conflicting borrower evidence" : "PID and process-start fingerprint match a live borrower";
    return { state: "live", reason, borrowerPath, evidenceIdentity, ...(borrower ? { borrower } : {}), ...(observedBorrower ? { observedBorrower } : {}) };
  }
  if (!isRepositoryMutationBorrower(value)) return { state: "malformed", reason: "borrower evidence does not match schema version 1", borrowerPath, evidenceIdentity, ...(observedBorrower ? { observedBorrower } : {}) };
  if (value.canonicalRepoRoot !== root) return { state: "root-conflicting", reason: "borrower canonical root does not match its evidence location", borrowerPath, evidenceIdentity, borrower: value };
  return { state: "stale", reason: "borrower PID is dead or its process-start fingerprint was reused", borrowerPath, evidenceIdentity, borrower: value };
}

function readValidLeaseUnlocked(path: string): RepositoryMutationLease | null | undefined {
  if (settlementPending(resolve(path, ".."))) return null;
  if (!existsSync(path)) return undefined;
  if (statSync(path).size > MAX_REPOSITORY_LEASE_BYTES) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRepositoryMutationLease(value) ? value : null;
  } catch {
    return null;
  }
}

function readValidBorrowerUnlocked(path: string): RepositoryMutationBorrower | null | undefined {
  if (settlementPending(resolve(path, ".."))) return null;
  if (!existsSync(path)) return undefined;
  if (statSync(path).size > MAX_REPOSITORY_BORROWER_BYTES) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRepositoryMutationBorrower(value) ? value : null;
  } catch {
    return null;
  }
}

function readValidApprovalUnlocked(path: string): RepositoryDirtyBorrowApproval | null | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_REPOSITORY_DIRTY_APPROVAL_BYTES) return null;
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRepositoryDirtyBorrowApproval(value) ? value : null;
  } catch {
    return null;
  }
}

function objectEvidence(value: unknown): Partial<RepositoryMutationLease> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const fingerprint = isProcessFingerprint(row["processFingerprint"]) ? row["processFingerprint"] : undefined;
  return {
    ...(typeof row["deploymentId"] === "string" ? { deploymentId: row["deploymentId"] } : {}),
    ...(boundedString(row["runtime"]) ? { runtime: row["runtime"] as string } : {}),
    ...(typeof row["mode"] === "string" ? { mode: row["mode"] } : {}),
    ...(fingerprint ? { processFingerprint: fingerprint } : {}),
  };
}

function objectBorrowerEvidence(value: unknown): Partial<RepositoryMutationBorrower> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const fingerprint = isProcessFingerprint(row["processFingerprint"]) ? row["processFingerprint"] : undefined;
  return {
    ...(typeof row["parentDeploymentId"] === "string" ? { parentDeploymentId: row["parentDeploymentId"] } : {}),
    ...(typeof row["deploymentId"] === "string" ? { deploymentId: row["deploymentId"] } : {}),
    ...(fingerprint ? { processFingerprint: fingerprint } : {}),
  };
}

function isRepositoryMutationLease(value: unknown): value is RepositoryMutationLease {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row["schemaVersion"] === 1
    && boundedString(row["ownershipToken"])
    && boundedString(row["canonicalRepoKey"])
    && boundedString(row["canonicalRepoRoot"])
    && isAbsolute(row["canonicalRepoRoot"] as string)
    && (row["worktreeRoot"] === undefined || (boundedString(row["worktreeRoot"]) && isAbsolute(row["worktreeRoot"] as string)))
    && (row["slot"] === undefined || row["slot"] === "orchestrator" || row["slot"] === "implement")
    && boundedString(row["deploymentId"])
    && boundedString(row["deploymentDirectory"])
    && isAbsolute(row["deploymentDirectory"] as string)
    && boundedString(row["runtime"])
    && (row["directExecutionCustody"] === undefined || row["directExecutionCustody"] === "active" || row["directExecutionCustody"] === "idle")
    && (row["advisoryOperation"] === undefined || isAdvisoryOperation(row["advisoryOperation"]))
    && boundedString(row["mode"])
    && (row["team"] === undefined || boundedString(row["team"]))
    && (row["launchMode"] === undefined || row["launchMode"] === "foreground" || row["launchMode"] === "background" || row["launchMode"] === "dry-run")
    && isProcessFingerprint(row["processFingerprint"])
    && validTimestamp(row["acquiredAt"])
    && isGitSnapshot(row["preLaunchGitSnapshot"])
    && (row["authorityGitSnapshot"] === undefined || isGitSnapshot(row["authorityGitSnapshot"]))
    && (row["authorityUpdatedAt"] === undefined || validTimestamp(row["authorityUpdatedAt"]))
    && ((row["authorityGitSnapshot"] === undefined) === (row["authorityUpdatedAt"] === undefined))
    && (row["authorityChildDeploymentId"] === undefined || (row["authorityGitSnapshot"] !== undefined && boundedString(row["authorityChildDeploymentId"])))
    && (row["ticket"] === undefined || boundedString(row["ticket"]))
    && ((row["repositoryGitDir"] === undefined && row["repositoryGitCommonDir"] === undefined)
      || (boundedString(row["repositoryGitDir"]) && isAbsolute(row["repositoryGitDir"] as string)
        && boundedString(row["repositoryGitCommonDir"]) && isAbsolute(row["repositoryGitCommonDir"] as string)))
    && (row["repositoryMetadataIdentity"] === undefined || (typeof row["repositoryMetadataIdentity"] === "string" && /^[0-9a-f]{64}$/.test(row["repositoryMetadataIdentity"])))
    && (row["branchTransitionPolicy"] === undefined || isBranchTransitionPolicy(row["branchTransitionPolicy"]))
    && (row["initialDevelopRemoteHead"] === undefined || (typeof row["initialDevelopRemoteHead"] === "string" && /^[0-9a-f]{40}$/.test(row["initialDevelopRemoteHead"])))
    && (row["branchTransitioned"] === undefined || row["branchTransitioned"] === true);
}

function isAdvisoryOperation(value: unknown): value is NonNullable<RepositoryMutationLease["advisoryOperation"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).sort().join(",") === "caller,id,inputSha256,intentRef" && boundedString(row.id) && boundedString(row.intentRef)
    && typeof row.inputSha256 === "string" && /^[0-9a-f]{64}$/.test(row.inputSha256) && isProcessFingerprint(row.caller);
}

function isChildMutationScope(value: unknown, worktree: string): value is RepositoryChildMutationScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row["kind"] === "repository" ? Object.keys(row).length === 1
    : row["kind"] === "paths" && Object.keys(row).length === 2 && Array.isArray(row["paths"]) && row["paths"].length > 0 && isExactPathArray(row["paths"], worktree);
}

function isRepositoryMutationBorrower(value: unknown): value is RepositoryMutationBorrower {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row["schemaVersion"] === 1
    && boundedString(row["borrowerToken"])
    && boundedString(row["canonicalRepoKey"])
    && boundedString(row["canonicalRepoRoot"])
    && isAbsolute(row["canonicalRepoRoot"] as string)
    && (row["worktreeRoot"] === undefined || (boundedString(row["worktreeRoot"]) && isAbsolute(row["worktreeRoot"] as string)))
    && boundedString(row["parentDeploymentId"])
    && isProcessFingerprint(row["parentProcessFingerprint"])
    && boundedString(row["deploymentId"])
    && boundedString(row["deploymentDirectory"])
    && isAbsolute(row["deploymentDirectory"] as string)
    && row["runtime"] === "pi"
    && row["team"] === "builder"
    && row["mode"] === "implement"
    && row["launchMode"] === "background"
    && boundedString(row["ticket"])
    && boundedString(row["branch"])
    && isProcessFingerprint(row["processFingerprint"])
    && validTimestamp(row["registeredAt"])
    && Number.isInteger(row["timeoutSeconds"])
    && Number(row["timeoutSeconds"]) >= MIN_BORROWER_TIMEOUT_SECONDS
    && Number(row["timeoutSeconds"]) <= MAX_BORROWER_TIMEOUT_SECONDS
    && isGitSnapshot(row["launchGitSnapshot"])
    && (row["settlementMutationScope"] === undefined || isChildMutationScope(row["settlementMutationScope"], (row["worktreeRoot"] ?? row["canonicalRepoRoot"]) as string))
    && (row["repositoryMetadataIdentity"] === undefined || (typeof row["repositoryMetadataIdentity"] === "string" && /^[0-9a-f]{64}$/.test(row["repositoryMetadataIdentity"])))
    && (row["approvedMutationPaths"] === undefined || isExactPathArray(row["approvedMutationPaths"], (row["worktreeRoot"] ?? row["canonicalRepoRoot"]) as string))
    && (row["dirtyApprovalReceiptId"] === undefined || boundedString(row["dirtyApprovalReceiptId"]))
    && ((row["dirtyApprovalReceiptId"] === undefined) === (row["approvedMutationPaths"] === undefined))
    && (row["finalizationState"] === undefined || row["finalizationState"] === "finalizing")
    && (row["finalizationAttemptedAt"] === undefined || validTimestamp(row["finalizationAttemptedAt"]))
    && ((row["finalizationState"] === undefined) === (row["finalizationAttemptedAt"] === undefined))
    && (row["finalizedAt"] === undefined || validTimestamp(row["finalizedAt"]))
    && (row["finalGitSnapshot"] === undefined || isGitSnapshot(row["finalGitSnapshot"]));
}

function isRepositoryDirtyBorrowApproval(value: unknown): value is RepositoryDirtyBorrowApproval {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row["schemaVersion"] !== 1
    || !boundedString(row["receiptId"])
    || !boundedString(row["approvalReference"])
    || !validTimestamp(row["approvedAt"])
    || row["action"] !== "preserve-and-continue"
    || !boundedString(row["parentDeploymentId"])
    || !boundedString(row["parentDeploymentDirectory"])
    || !isAbsolute(row["parentDeploymentDirectory"] as string)
    || !isProcessFingerprint(row["parentProcessFingerprint"])
    || !boundedString(row["parentLeaseEvidenceIdentity"])
    || !boundedString(row["canonicalRepoKey"])
    || !boundedString(row["canonicalRepoRoot"])
    || !isAbsolute(row["canonicalRepoRoot"] as string)
    || (row["worktreeRoot"] !== undefined && (!boundedString(row["worktreeRoot"]) || !isAbsolute(row["worktreeRoot"] as string)))
    || !boundedString(row["ticket"])
    || !boundedString(row["branch"])
    || !isCompleteGitSnapshot(row["snapshot"] as RepositoryGitSnapshot)
    || (row["snapshot"] as RepositoryGitSnapshot).branch !== row["branch"]
    || !Array.isArray(row["classifications"])
    || !Array.isArray(row["plannedNewPaths"])) return false;
  return (row["classifications"] as unknown[]).every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const classification = item as Record<string, unknown>;
    return typeof classification["path"] === "string" && isApprovedClassification(classification["classification"]);
  }) && (row["plannedNewPaths"] as unknown[]).every((path) => typeof path === "string");
}

function isProcessFingerprint(value: unknown): value is ProcessFingerprint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Number.isInteger(row["pid"]) && Number(row["pid"]) > 0 && boundedString(row["startTimeTicks"]) && boundedString(row["bootId"]);
}

function isGitSnapshot(value: unknown): value is RepositoryGitSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const counts = [row["stagedCount"], row["unstagedCount"], row["untrackedCount"]];
  const completeFields = [row["statusPorcelainV2Base64"], row["statusRecordCount"], row["statusEntries"], row["digestSha256"]];
  return boundedString(row["branch"])
    && boundedString(row["head"])
    && counts.every((count) => Number.isInteger(count) && Number(count) >= 0)
    && typeof row["dirty"] === "boolean"
    && row["dirty"] === counts.some((count) => Number(count) > 0)
    && typeof row["statusSummary"] === "string"
    && row["statusSummary"].length <= MAX_GIT_STATUS_SUMMARY_CHARS
    && (completeFields.every((field) => field === undefined) || isCompleteGitSnapshot(row as unknown as RepositoryGitSnapshot));
}

function isCompleteGitSnapshot(value: unknown): value is RepositoryGitSnapshot & Required<Pick<RepositoryGitSnapshot, "statusPorcelainV2Base64" | "statusRecordCount" | "statusEntries" | "digestSha256">> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as RepositoryGitSnapshot;
  if (typeof snapshot.statusPorcelainV2Base64 !== "string"
    || !Number.isInteger(snapshot.statusRecordCount)
    || !Array.isArray(snapshot.statusEntries)
    || typeof snapshot.digestSha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(snapshot.digestSha256)) return false;
  let raw: Buffer;
  try {
    raw = Buffer.from(snapshot.statusPorcelainV2Base64, "base64");
    if (raw.toString("base64") !== snapshot.statusPorcelainV2Base64) return false;
    const parsed = parseRepositoryGitStatus(raw);
    if (parsed.length !== snapshot.statusRecordCount || JSON.stringify(parsed) !== JSON.stringify(snapshot.statusEntries)) return false;
  } catch {
    return false;
  }
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const entry of snapshot.statusEntries) {
    if (!isGitStatusEntry(entry)) return false;
    if (entry.kind === "untracked") untracked += 1;
    else if (entry.kind !== "ignored") {
      if ((entry.xy[0] ?? ".") !== ".") staged += 1;
      if ((entry.xy[1] ?? ".") !== ".") unstaged += 1;
    }
  }
  return snapshot.statusRecordCount === snapshot.statusEntries.length
    && snapshot.stagedCount === staged
    && snapshot.unstagedCount === unstaged
    && snapshot.untrackedCount === untracked
    && snapshot.dirty === snapshot.statusEntries.some((entry) => entry.kind !== "ignored")
    && snapshot.digestSha256 === repositoryGitSnapshotDigest(snapshot.branch, snapshot.head, raw);
}

function isGitStatusEntry(value: unknown): value is RepositoryGitStatusEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const kinds: readonly RepositoryGitStatusKind[] = ["ordinary", "rename-or-copy", "unmerged", "untracked", "ignored"];
  return Number.isInteger(row["recordIndex"])
    && Number(row["recordIndex"]) > 0
    && typeof row["kind"] === "string"
    && kinds.includes(row["kind"] as RepositoryGitStatusKind)
    && typeof row["xy"] === "string"
    && (row["xy"] as string).length === 2
    && typeof row["path"] === "string"
    && canonicalBase64Matches(row["pathBase64"], row["path"])
    && ((row["sourcePath"] === undefined && row["sourcePathBase64"] === undefined)
      || (typeof row["sourcePath"] === "string" && canonicalBase64Matches(row["sourcePathBase64"], row["sourcePath"] as string)));
}

function assertLease(lease: RepositoryMutationLease): void {
  if (!isRepositoryMutationLease(lease)) throw new Error("repository-admission: generated ownership evidence is invalid");
  const bytes = Buffer.byteLength(`${JSON.stringify(lease, null, 2)}\n`);
  if (bytes > MAX_REPOSITORY_LEASE_BYTES) throw new Error(`repository-admission: generated ownership evidence exceeds ${MAX_REPOSITORY_LEASE_BYTES} bytes`);
}

function assertBorrower(borrower: RepositoryMutationBorrower): void {
  if (!isRepositoryMutationBorrower(borrower)) throw new Error("repository-admission: generated borrower evidence is invalid");
  const bytes = Buffer.byteLength(`${JSON.stringify(borrower, null, 2)}\n`);
  if (bytes > MAX_REPOSITORY_BORROWER_BYTES) throw new Error(`repository-admission: generated borrower evidence exceeds ${MAX_REPOSITORY_BORROWER_BYTES} bytes`);
}

function publishLeaseExclusive(path: string, lease: RepositoryMutationLease, createToken: () => string): void {
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temporary = temporaryPath(path, createToken());
  try {
    writeLeaseFile(temporary, lease);
    linkSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* no temporary remains after a successful cleanup */ }
  }
}

function assertProtectedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("repository-admission: protected evidence parent must be a real directory");
}

function publishApprovalExclusive(path: string, approval: RepositoryDirtyBorrowApproval, createToken: () => string): void {
  mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
  assertProtectedDirectory(resolve(path, ".."));
  const temporary = temporaryPath(path, createToken());
  try {
    writeApprovalFile(temporary, approval);
    linkSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* no temporary remains after a successful cleanup */ }
  }
}

function publishBorrowerExclusive(path: string, borrower: RepositoryMutationBorrower, createToken: () => string): void {
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temporary = temporaryPath(path, createToken());
  try {
    writeBorrowerFile(temporary, borrower);
    linkSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* no temporary remains after a successful cleanup */ }
  }
}

function replaceLeaseAtomic(path: string, lease: RepositoryMutationLease, createToken: () => string): void {
  assertLease(lease);
  const temporary = temporaryPath(path, createToken());
  try {
    writeLeaseFile(temporary, lease);
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* rename already consumed it */ }
  }
}

function replaceBorrowerAtomic(path: string, borrower: RepositoryMutationBorrower, createToken: () => string): void {
  assertBorrower(borrower);
  const temporary = temporaryPath(path, createToken());
  try {
    writeBorrowerFile(temporary, borrower);
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* rename already consumed it */ }
  }
}

function replaceEvidenceBytesAtomic(path: string, bytes: Buffer, createToken: () => string): void {
  if (bytes.length > MAX_REPOSITORY_LEASE_BYTES) throw new Error("repository-admission: prior parent evidence exceeds the rollback limit");
  const temporary = temporaryPath(path, createToken());
  try {
    writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* rename already consumed it */ }
  }
}

function writeLeaseFile(path: string, lease: RepositoryMutationLease): void {
  writeFileSync(path, `${JSON.stringify(lease, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

function writeBorrowerFile(path: string, borrower: RepositoryMutationBorrower): void {
  writeFileSync(path, `${JSON.stringify(borrower, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

function writeApprovalFile(path: string, approval: RepositoryDirtyBorrowApproval): void {
  const body = `${JSON.stringify(approval, null, 2)}\n`;
  if (Buffer.byteLength(body) > MAX_REPOSITORY_DIRTY_APPROVAL_BYTES) throw new Error(`dirty-borrow-approval: receipt exceeds ${MAX_REPOSITORY_DIRTY_APPROVAL_BYTES} bytes`);
  writeFileSync(path, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

function quarantineLeaseUnlocked(path: string, now: () => Date, createToken: () => string): string {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const quarantine = `${path}.quarantine.${now().toISOString().replace(/[:.]/g, "-")}.${boundedField(createToken(), 80)}${attempt === 0 ? "" : `-${attempt}`}`;
    try {
      // A hard link gives no-clobber publication. Removing the source only after
      // that succeeds preserves exact bytes across a crash at either step.
      linkSync(path, quarantine);
      unlinkSync(path);
      return quarantine;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("repository-admission: could not allocate a unique quarantine destination");
}

/**
 * Runs a synchronous lease operation while a crash-releasing OS advisory lock is
 * held by a tiny `flock` helper. The helper waits on a parent-owned stdin pipe, so
 * abrupt parent death closes the pipe and the kernel releases the lock. The mutex
 * file is durable coordination metadata, not ownership, and is never unlinked.
 */
function withMutationMutex<T>(leasePath: string, operation: () => T): T {
  const mutexPath = join(resolve(leasePath, ".."), MUTATION_MUTEX_FILE);
  mkdirSync(resolve(mutexPath, ".."), { recursive: true });
  const descriptor = openSync(mutexPath, "a", 0o600);
  closeSync(descriptor);
  chmodSync(mutexPath, 0o600);

  const signalDirectory = mkdtempSync(join(tmpdir(), "pa-repository-mutex-"));
  const readyPath = join(signalDirectory, "ready");
  const donePath = join(signalDirectory, "done");
  const script = "trap 'rm -f -- \"$1\"; : > \"$2\"' EXIT; : > \"$1\"; IFS= read -r _";
  const holder = spawn("flock", ["--exclusive", "--wait", String(MUTEX_TIMEOUT_MS / 1000), mutexPath, "/bin/sh", "-c", script, "pa-repository-mutex", readyPath, donePath], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  holder.stdin.on("error", () => { /* a failed helper is reported by the handshake timeout */ });
  try {
    waitForPath(readyPath, MUTEX_TIMEOUT_MS, "acquire crash-safe ownership-operation mutex");
    return operation();
  } finally {
    holder.stdin.end("release\n");
    try {
      waitForPath(donePath, MUTEX_TIMEOUT_MS, "release crash-safe ownership-operation mutex");
    } catch {
      holder.kill("SIGKILL");
    }
    rmSync(signalDirectory, { recursive: true, force: true });
  }
}

function waitForPath(path: string, timeoutMs: number, action: string): void {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`repository-admission: could not ${action} within ${timeoutMs}ms`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, MUTEX_POLL_MS);
  }
}

function evidenceIdentityUnlocked(path: string): string {
  const descriptor = openSync(path, "r");
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    const prefixBytes = Number(stat.size < BigInt(MAX_REPOSITORY_LEASE_BYTES) ? stat.size : BigInt(MAX_REPOSITORY_LEASE_BYTES));
    const buffer = Buffer.alloc(prefixBytes);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const hash = createHash("sha256")
      .update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:`)
      .update(buffer.subarray(0, offset))
      .digest("hex");
    return `v1-${hash}`;
  } finally {
    closeSync(descriptor);
  }
}

function resolveDependencies(overrides: Partial<RepositoryAdmissionDependencies> | undefined): ResolvedRepositoryAdmissionDependencies {
  return {
    getProcessFingerprint: overrides?.getProcessFingerprint ?? readProcessFingerprint,
    runGit: overrides?.runGit ?? defaultGitRunner,
    now: overrides?.now ?? (() => new Date()),
    createToken: overrides?.createToken ?? randomUUID,
    isDeploymentRunning: overrides?.isDeploymentRunning ?? ((deploymentId) => queryDeploymentStatus(deploymentId)?.status === "running"),
    isProcessInLineage: overrides?.isProcessInLineage ?? processIsWithinFingerprintLineage,
    isProcessAlive: overrides?.isProcessAlive ?? processIsAlive,
    getCurrentProcessFingerprint: overrides?.getCurrentProcessFingerprint ?? (() => readProcessFingerprint(process.pid)),
    afterParentSnapshotReplacement: overrides?.afterParentSnapshotReplacement,
    publishParentAuthoritySnapshot: overrides?.publishParentAuthoritySnapshot,
  };
}

export function processIsWithinFingerprintLineage(pid: number, ancestor: ProcessFingerprint): boolean {
  if (!fingerprintsEqual(ancestor, readProcessFingerprint(ancestor.pid))) return false;
  let current = pid;
  for (let depth = 0; depth < 64 && current > 0; depth += 1) {
    if (current === ancestor.pid) return true;
    const parent = readProcessParentPid(current);
    if (parent === undefined || parent === current) return false;
    current = parent;
  }
  return false;
}

function readProcessParentPid(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closingParenthesis = stat.lastIndexOf(")");
    if (closingParenthesis < 0) return undefined;
    const parent = Number(stat.slice(closingParenthesis + 2).trim().split(/\s+/)[1]);
    return Number.isInteger(parent) && parent >= 0 ? parent : undefined;
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function defaultGitRunner(args: readonly string[], cwd: string, options?: GitCommandOptions): Buffer {
  if (args[0] === "status") assertSupportedGitMetadataRead(cwd, (read, root) => defaultGitRunner(read, root, options));
  const env = options?.repositoryGitDir && options.repositoryGitCommonDir
    ? { ...process.env, GIT_DIR: options.repositoryGitDir, GIT_COMMON_DIR: options.repositoryGitCommonDir, GIT_WORK_TREE: cwd }
    : process.env;
  return execFileSync("git", [...LOCAL_GIT_CONTROL_FLAGS, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
}

function gitText(output: string | Buffer): string {
  return typeof output === "string" ? output : output.toString("utf8");
}

function gitBytes(output: string | Buffer): Buffer {
  return typeof output === "string" ? Buffer.from(output, "utf8") : Buffer.from(output);
}

function splitNulFields(raw: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== 0) continue;
    fields.push(raw.subarray(start, index));
    start = index + 1;
  }
  if (fields.some((field) => field.length === 0)) throw new Error("repository-admission: porcelain-v2 contains an empty record");
  return fields;
}

function asciiField(record: Buffer, tokenIndex: number): string {
  let start = 0;
  for (let current = 0; current < tokenIndex; current += 1) {
    const separator = record.indexOf(0x20, start);
    if (separator < 0) throw new Error("repository-admission: malformed porcelain-v2 fixed fields");
    start = separator + 1;
  }
  const end = record.indexOf(0x20, start);
  if (end < 0) throw new Error("repository-admission: malformed porcelain-v2 fixed fields");
  return record.subarray(start, end).toString("ascii");
}

function trailingField(record: Buffer, separatorCount: number): Buffer {
  let offset = 0;
  for (let count = 0; count < separatorCount; count += 1) {
    const separator = record.indexOf(0x20, offset);
    if (separator < 0) throw new Error("repository-admission: malformed porcelain-v2 path field");
    offset = separator + 1;
  }
  const path = record.subarray(offset);
  if (path.length === 0) throw new Error("repository-admission: empty porcelain-v2 path is forbidden");
  return path;
}

function decodeGitPath(path: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(path);
  } catch {
    throw new Error("repository-admission: non-UTF-8 Git paths cannot be safely approved for mutation");
  }
}

function displayPath(path: string): string {
  return JSON.stringify(path);
}

function canonicalBase64Matches(value: unknown, decoded: string): boolean {
  if (typeof value !== "string") return false;
  try {
    const bytes = Buffer.from(value, "base64");
    return bytes.toString("base64") === value && decodeGitPath(bytes) === decoded;
  } catch {
    return false;
  }
}

function isApprovedClassification(value: unknown): value is RepositoryDirtyBorrowClassificationKind {
  return value === "active-ticket-produced" || value === "active-ticket-preserved";
}

function validRepositoryRelativePath(root: string, path: string): boolean {
  if (!path || path.includes("\0") || isAbsolute(path) || path.includes("\\")) return false;
  const absolute = resolve(root, path);
  const back = relative(root, absolute);
  return back === path && back !== ".." && !back.startsWith(`..${sep}`);
}

function containsGlobSyntax(path: string): boolean {
  return /[*?\[\]{}]/.test(path);
}

function pathEntryExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function hasSymlinkTraversal(root: string, path: string): boolean {
  const components = path.split("/");
  let current = root;
  for (const component of components) {
    current = join(current, component);
    try { if (lstatSync(current).isSymbolicLink()) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  return false;
}

function isExactPathArray(value: unknown, root: string): value is readonly string[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every((path) => typeof path === "string" && validRepositoryRelativePath(root, path))
    && new Set(value).size === value.length;
}

function normalizedTeam(team: string): string {
  return team.trim().split("/", 1)[0]?.toLowerCase() ?? "";
}

function secureStringsEqual(expected: string, observed: string): boolean {
  const expectedHash = createHash("sha256").update(expected).digest();
  const observedHash = createHash("sha256").update(observed).digest();
  return expectedHash.equals(observedHash);
}

function fingerprintsEqual(expected: ProcessFingerprint, observed: ProcessFingerprint | undefined): boolean {
  return Boolean(observed && expected.pid === observed.pid && expected.startTimeTicks === observed.startTimeTicks && expected.bootId === observed.bootId);
}

function assertCanonicalRoot(value: string): string {
  if (!value || !isAbsolute(value) || resolve(value) !== value) throw new Error("repository-admission: canonical repository root must be an exact absolute normalized path");
  return value;
}

function assertPhysicalDirectory(value: string, label: string): string {
  const path = assertCanonicalRoot(value);
  try {
    if (!statSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("not physical");
    return path;
  } catch {
    throw new Error(`repository-admission: ${label} must remain an exact physical directory`);
  }
}

function boundedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= STRING_FIELD_LIMIT;
}

function boundedRequired(value: string, label: string): string {
  const bounded = boundedField(value.trim(), STRING_FIELD_LIMIT);
  if (!bounded) throw new Error(`repository-admission: ${label} is required`);
  return bounded;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function boundedField(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}

function boundDiagnostic(value: string): string {
  if (value.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS) return value;
  return `${value.slice(0, MAX_REPOSITORY_DIAGNOSTIC_CHARS - 3)}...`;
}

function temporaryPath(path: string, token: string): string {
  return `${path}.${process.pid}.${boundedField(token.replace(/[^A-Za-z0-9_-]/g, "_"), 80)}.tmp`;
}

function shellCommand(parts: readonly string[]): string {
  return parts.map((part) => `'${part.replace(/'/g, `'\\''`)}'`).join(" ");
}

function runtimeBinary(runtime: RuntimeName): string {
  return runtimeBinaryName(runtime);
}
