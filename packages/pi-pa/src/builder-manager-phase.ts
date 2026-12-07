import {
  captureRepositoryGitSnapshot, getDeployPaths, JsonWorkflowError, NativeExecutionEvidence, observeReadonlyRepositoryAuthority,
  observeRetainedRepositoryTicketSlot, parseReviewEvidenceJson, ProtectedWorkflowStore, readCanonicalWorkflowArtifact,
  reserveForegroundBuilderPhaseCapacity, resolveRepoExecutionPath, withPreparedWorkflowLocks, workflowDigest, workflowObject,
  type ForegroundBuilderPhaseIntent, type RepositoryTicketSlot,
} from "@pa-platform/pa-core";
import type { ManagerCaller } from "./builder-manager.js";
import { builderPhaseDescriptorName, builderPhaseEvidenceRoot, builderPhaseLocks, createBuilderPhaseEvidenceRoot, verifyBuilderPhaseAssignment, type BuilderPhaseAssignment } from "./builder-phase-attempt.js";
import { readBuilderPhasePackage, type BuilderPhasePackageSelector } from "./builder-phase-intake.js";
import type { BuilderPhaseWorkerHost } from "./builder-phase-worker.js";
import { observeFreeTicketWorktree } from "./ticket-worktree-recovery.js";
import { TreehouseClient } from "./treehouse.js";

const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const id = /^[a-z][a-z0-9.-]{0,127}$/;
const fail = (gate: string, owner = "builder-manager-phase-owner"): never => { throw new JsonWorkflowError("WORKFLOW_AUTHORITY", gate, owner); };
export type ManagerPackageInput = Omit<BuilderPhasePackageSelector, "repo" | "ticket">;
export interface ManagerPhaseInput extends ManagerPackageInput { readonly requestId: string; readonly phaseId: string }

/** Use bytes already covered by the exact requirements approval. This does not
 * change historical review-bundle schemas or infer a roster from prose. */
export function readManagerPhaseRoster(requirements: Uint8Array, scope: ReturnType<typeof readBuilderPhasePackage>["scope"]): readonly BuilderPhaseAssignment[] {
  const body = new TextDecoder("utf-8", { fatal: true }).decode(requirements);
  const marker = "```pa-builder-manager-phases";
  const matches = [...body.matchAll(/^```pa-builder-manager-phases\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  const payload = matches[0]?.[1];
  if (body.split(marker).length !== 2 || matches.length !== 1 || !payload || Buffer.byteLength(payload) > 65_536) return fail("manager-phase-roster", "document-owner");
  const row = workflowObject(parseReviewEvidenceJson(Buffer.from(payload), "approved Manager roster", 65_536), ["schemaVersion", "phases"]);
  if (row.schemaVersion !== "pa-builder-manager-phases/v1" || !Array.isArray(row.phases) || !row.phases.length || row.phases.length > 32) return fail("manager-phase-roster", "document-owner");
  const assignments = row.phases.map(raw => verifyBuilderPhaseAssignment(raw, scope));
  if (new Set(assignments.map(phase => phase.phaseId)).size !== assignments.length) return fail("manager-phase-roster", "document-owner");
  return Object.freeze(assignments);
}
function readApproved(caller: ManagerCaller, input: ManagerPackageInput) {
  const selector = { repo: caller.key.repoKey, ticket: caller.key.ticket, runId: input.runId, subjectSha256: input.subjectSha256, decisionId: input.decisionId };
  const pair = readBuilderPhasePackage(selector, true);
  if (pair.repoRoot !== caller.key.repoRoot) return fail("manager-approved-repository", "document-owner");
  const requirements = readCanonicalWorkflowArtifact(pair.requirements.ref);
  if (workflowDigest(requirements) !== pair.requirements.sha256) return fail("manager-approved-requirements", "document-owner");
  const roster = readManagerPhaseRoster(requirements, pair.scope);
  const { ticketSha256: _ticketSnapshot, ...authority } = pair;
  return { selector, pair, roster, approval: hash(authority) };
}
function assertLive(caller: ManagerCaller) { caller.owner.assertCurrent(caller.actor, caller.generation); }

/** This is reuse of an already attributed checkout, not allocation or a
 * fallback to a similarly named checkout. The pair and roster precede Treehouse. */
export function inspectManagerCheckout(caller: ManagerCaller, input: ManagerPackageInput, treehouse = new TreehouseClient()) {
  assertLive(caller);
  const approved = readApproved(caller, input), { pair } = approved;
  const checkout = observeFreeTicketWorktree(pair.repo, pair.ticket, pair.repoRoot, treehouse);
  if (!checkout || checkout.ticketSha256 !== pair.ticketSha256 || checkout.canonical.repoRoot !== pair.repoRoot
    || checkout.snapshot.branch !== pair.branch || checkout.snapshot.head !== pair.initialSha || checkout.baseSha !== pair.baseSha) return fail("manager-attributed-checkout", "checkout-owner");
  if (hash(readApproved(caller, approved.selector)) !== hash(approved)) return fail("manager-approved-input-drift", "document-owner");
  assertLive(caller);
  return { approved, checkout };
}

interface DirectDescriptor {
  readonly schemaVersion: "pa-builder-manager-direct/v1";
  readonly requestId: string;
  readonly assignment: BuilderPhaseAssignment;
  readonly selector: BuilderPhasePackageSelector;
  readonly approval: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly leaseId: string;
  readonly leaseHolder: string;
  readonly checkoutSha256: string;
}
const receipt = (slot: RepositoryTicketSlot) => ({
  outcome: "direct-writer-admitted" as const, lane: "direct" as const, deploymentId: slot.deploymentId,
  requestId: slot.foregroundPhase!.requestId, phaseId: slot.foregroundPhase!.phaseId, startSha: slot.foregroundPhase!.startSha,
  worktreeRoot: slot.foregroundPhase!.worktreeRoot, managerCoordinationOnly: false as const,
});
const attemptId = (slot: RepositoryTicketSlot) => hash([slot.deploymentId, slot.foregroundPhase]);
const directory = (caller: ManagerCaller) => getDeployPaths(caller.actor.deploymentId).deployDir;

/** Shared native ticket slot, also used by the delegated worker and legacy
 * admission. Persist the original descriptor before the slot permits effects.
 * Lock order: capacity then linked worktree for effects. No await under locks. */
export function reserveManagerDirectPhase(caller: ManagerCaller, input: ManagerPhaseInput, treehouse = new TreehouseClient()) {
  if (!id.test(input.requestId) || !id.test(input.phaseId)) return fail("manager-phase-request");
  assertLive(caller);
  const key = caller.key;
  let original: RepositoryTicketSlot | undefined;
  try { original = observeRetainedRepositoryTicketSlot(key.repoRoot, key.ticket); } catch { /* reservation owner rechecks absence and uncertainty */ }
  if (original) {
    const host = openManagerDirectPhase(caller, treehouse);
    const selector = host.assignment().package;
    if (original.foregroundPhase?.requestId !== input.requestId || original.foregroundPhase.phaseId !== input.phaseId
      || selector.runId !== input.runId || selector.subjectSha256 !== input.subjectSha256 || selector.decisionId !== input.decisionId) return fail("manager-original-attempt");
    return receipt(original);
  }
  const deploymentId = caller.actor.deploymentId;
  const deploymentDirectory = directory(caller);
  const reservation = reserveForegroundBuilderPhaseCapacity({ canonicalRepoKey: key.repoKey, canonicalRepoRoot: key.repoRoot, ticket: key.ticket, deploymentId, deploymentDirectory }, () => {
    const { approved, checkout } = inspectManagerCheckout(caller, input, treehouse);
    const assignment = approved.roster[0]!;
    if (assignment.phaseId !== input.phaseId) return fail("manager-phase-order");
    const value: DirectDescriptor = { schemaVersion: "pa-builder-manager-direct/v1", requestId: input.requestId,
      assignment, selector: approved.selector, approval: approved.approval, gitDir: checkout.physical.gitDir,
      gitCommonDir: checkout.physical.gitCommonDir, leaseId: checkout.lease.leaseId, leaseHolder: checkout.lease.leaseHolder, checkoutSha256: checkout.observationSha256 };
    const intent: ForegroundBuilderPhaseIntent = { schemaVersion: "foreground-builder-phase/v1", requestId: input.requestId,
      phaseId: assignment.phaseId, worktreeRoot: checkout.physical.worktreeRoot, startSha: checkout.snapshot.head,
      subjectSha256: approved.pair.subjectSha256, assignmentSha256: hash(assignment), observationSha256: hash(value),
      initiatorSha256: hash(caller.actor), managerGeneration: caller.generation };
    // reserveForegroundBuilderPhaseCapacity is synchronously holding capacity.
    withPreparedWorkflowLocks({ repository: run => run(), worktree: run => run() }, scope => {
      createBuilderPhaseEvidenceRoot(deploymentDirectory);
      new ProtectedWorkflowStore(builderPhaseEvidenceRoot(deploymentDirectory)).publish(scope, builderPhaseDescriptorName(deploymentId, intent), value);
    });
    assertLive(caller);
    return intent;
  });
  if (reservation.status !== "acquired") return fail("manager-writer-capacity", "ticket-capacity-owner");
  return receipt(reservation.slot);
}

/** Ordinary-shaped operations are adapters over the same worker effect owners.
 * A location in the descriptor is insufficient without current slot, exact
 * Manager generation, approved bytes, lease, and physical Git association. */
export function openManagerDirectPhase(caller: ManagerCaller, treehouse = new TreehouseClient()): BuilderPhaseWorkerHost {
  assertLive(caller);
  const { key, actor } = caller, deploymentId = actor.deploymentId, deploymentDirectory = directory(caller);
  const readSlot = () => observeRetainedRepositoryTicketSlot(key.repoRoot, key.ticket);
  const slot = readSlot(), phase = slot.foregroundPhase;
  if (!phase || phase.managerGeneration !== caller.generation || phase.initiatorSha256 !== hash(actor) || slot.foregroundDispatch
    || slot.canonicalRepoKey !== key.repoKey || slot.canonicalRepoRoot !== key.repoRoot || slot.ticket !== key.ticket
    || slot.deploymentId !== deploymentId || slot.deploymentDirectory !== deploymentDirectory || hash(slot.processFingerprint) !== hash(actor.process)) return fail("manager-direct-writer");
  const worktreeRoot = phase.worktreeRoot;
  const root = builderPhaseEvidenceRoot(deploymentDirectory), store = new ProtectedWorkflowStore(root);
  const name = builderPhaseDescriptorName(deploymentId, phase), descriptor = store.read(name) as DirectDescriptor;
  if (!descriptor || descriptor.schemaVersion !== "pa-builder-manager-direct/v1" || hash(descriptor) !== phase.observationSha256
    || descriptor.requestId !== phase.requestId || hash(descriptor.assignment) !== phase.assignmentSha256
    || descriptor.selector.repo !== key.repoKey || descriptor.selector.ticket !== key.ticket || descriptor.selector.subjectSha256 !== phase.subjectSha256
    || descriptor.assignment.phaseId !== phase.phaseId || descriptor.gitCommonDir !== key.gitCommonDir) return fail("manager-phase-descriptor");
  const approved = readApproved(caller, descriptor.selector);
  const binding = Object.freeze({ deploymentId, attemptSha256: attemptId(slot), worktreeRoot, gitDir: descriptor.gitDir,
    gitCommonDir: descriptor.gitCommonDir, branch: approved.pair.branch, startSha: phase.startSha, paths: Object.freeze(descriptor.assignment.paths) });
  const locks = builderPhaseLocks(key.repoKey, key.repoRoot, worktreeRoot);
  const authenticate = () => {
    assertLive(caller);
    const physical = resolveRepoExecutionPath(undefined, worktreeRoot, { allowLinkedWorktreeCwd: true });
    if (physical.repoKey !== key.repoKey || physical.repoRoot !== key.repoRoot || physical.worktreeKind !== "linked" || physical.worktreeRoot !== worktreeRoot
      || physical.gitDir !== binding.gitDir || physical.gitCommonDir !== key.gitCommonDir || hash(readSlot()) !== hash(slot)
      || hash(store.read(name)) !== phase.observationSha256) return fail("manager-worktree-identity");
    const lease = treehouse.authenticatePrepared(key.repoRoot, key.repoKey, key.ticket, worktreeRoot);
    const current = readApproved(caller, descriptor.selector);
    const custody = observeReadonlyRepositoryAuthority(binding.gitDir);
    if (descriptor.leaseId !== lease.leaseId || descriptor.leaseHolder !== lease.leaseHolder || lease.leaseHolder !== slot.slotId
      || current.approval !== descriptor.approval || hash(current.roster[0]) !== phase.assignmentSha256 || current.pair.initialSha !== phase.startSha
      || captureRepositoryGitSnapshot(worktreeRoot).branch !== binding.branch || custody.owner || custody.borrower || custody.implement || custody.review) return fail("manager-phase-input-drift");
    return binding;
  };
  authenticate();
  return { locks, store, authenticate, evidence: new NativeExecutionEvidence(store, root, locks),
    assignment: () => { authenticate(); return { bindingSha256: hash(binding), package: descriptor.selector, checks: descriptor.assignment.checks }; },
    description: () => { authenticate(); return { phaseId: phase.phaseId, paths: binding.paths, checks: descriptor.assignment.checks }; },
  };
}
