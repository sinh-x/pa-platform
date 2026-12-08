import { lstatSync } from "node:fs";
import {
  bindManagerBackgroundSupervisor, captureRepositoryGitSnapshot, getDeployPaths, JsonWorkflowError, NativeExecutionEvidence, observeReadonlyRepositoryAuthority,
  observeManagerPhaseCapacity, observeRetainedRepositoryTicketSlot, parseReviewEvidenceJson, ProtectedWorkflowStore, queryReadonlyDeploymentEvents,
  queryReadonlyDeploymentStatus, readCanonicalWorkflowArtifact, readProcessFingerprint, processIsWithinFingerprintLineage,
  refreshTicketLinkedBranchHead, reserveForegroundBuilderPhaseCapacity, resolveRepoExecutionPath, withExecutionWorktreeAdmission,
  withPreparedTicketCapacity, withPreparedWorkflowLocks, workflowDigest, workflowObject,
  type ExecutionWorktreeTransaction, type ForegroundBuilderPhaseIntent, type PreparedLockOwners, type PreparedTicketCapacityTransaction, type ProcessFingerprint, type RepositoryTicketSlot,
} from "@pa-platform/pa-core";
import type { ManagerCaller } from "./builder-manager.js";
import { builderPhaseEvidenceRoot, builderPhaseLaunchNote, createBuilderPhaseEvidenceRoot, readOriginalBuilderPhaseAttempt, verifyBuilderPhaseAssignment, type BuilderPhaseAssignment } from "./builder-phase-attempt.js";
import { withVerifiedBuilderPhaseHandback } from "./builder-phase-checks.js";
import { publishManagerAcceptance, readManagerLineage, type AcceptedManagerPhase } from "./builder-manager-lineage.js";
import { pendingManagerDispatch, publishManagerDispatch, readManagerDispatches, type ManagerDispatchIntent } from "./builder-manager-delegation.js";
import { readBuilderPhasePackage, type BuilderPhasePackageSelector } from "./builder-phase-intake.js";
import type { BuilderPhaseWorkerHost } from "./builder-phase-worker.js";
import { observeFreeTicketWorktree } from "./ticket-worktree-recovery.js";
import { TreehouseClient } from "./treehouse.js";
import { BuilderManagerOwner, type ManagerTicket } from "./builder-manager-owner.js";
import { readPiProcessIdentity } from "./process-identity.js";

const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const id = /^[a-z][a-z0-9.-]{0,127}$/;
const fail = (gate: string, owner = "builder-manager-phase-owner"): never => { throw new JsonWorkflowError("WORKFLOW_AUTHORITY", gate, owner); };
export type ManagerPackageInput = Omit<BuilderPhasePackageSelector, "repo" | "ticket">;
export interface ManagerPhaseInput extends ManagerPackageInput { readonly requestId: string; readonly phaseId: string }

/** Use bytes already covered by the exact requirements approval. This does not
 * change historical review-bundle schemas or infer a roster from prose. */
const rosterOpen = /^```pa-builder-manager-phases[ \t]*$/;
const fenceOpen = /^```(?!`)/;
/** One top-level fenced block only. An example copied inside another fence,
 * an unclosed block, or a prose mention is ambiguous and holds admission. */
function rosterPayload(body: string): string | undefined {
  const lines = body.split(/\r?\n/);
  let fence: "none" | "other" | "roster" = "none", payload: string | undefined, found = false;
  const content: string[] = [];
  for (const line of lines) {
    if (fence === "roster") {
      if (/^```[ \t]*$/.test(line)) { fence = "none"; payload = content.join("\n"); continue; }
      if (fenceOpen.test(line)) return;
      content.push(line);
      continue;
    }
    if (fence === "other") { if (/^```[ \t]*$/.test(line)) fence = "none"; continue; }
    if (rosterOpen.test(line)) {
      if (found) return;
      found = true; fence = "roster"; continue;
    }
    if (line.includes("pa-builder-manager-phases")) return;
    if (fenceOpen.test(line)) fence = "other";
  }
  if (fence !== "none" || !found) return;
  return payload;
}
export function readManagerPhaseRoster(requirements: Uint8Array, scope: ReturnType<typeof readBuilderPhasePackage>["scope"]): readonly BuilderPhaseAssignment[] {
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(requirements);
    const payload = rosterPayload(body);
    if (!payload || Buffer.byteLength(payload) > 65_536) return fail("manager-phase-roster", "document-owner");
    const row = workflowObject(parseReviewEvidenceJson(Buffer.from(payload), "approved Manager roster", 65_536), ["schemaVersion", "phases"]);
    if (row.schemaVersion !== "pa-builder-manager-phases/v1" || !Array.isArray(row.phases) || !row.phases.length || row.phases.length > 32) return fail("manager-phase-roster", "document-owner");
    const assignments = row.phases.map(raw => verifyBuilderPhaseAssignment(raw, scope));
    if (new Set(assignments.map(phase => phase.phaseId)).size !== assignments.length) return fail("manager-phase-roster", "document-owner");
    return Object.freeze(assignments);
  } catch (error) {
    // Never leak the review-contract reader's prose; owned scope failures keep
    // their exact gates, every other malformed roster becomes one roster stop.
    if (error instanceof JsonWorkflowError) throw error;
    return fail("manager-phase-roster", "document-owner");
  }
}
function readApproved(caller: Pick<ManagerCaller, "key">, input: ManagerPackageInput) {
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
function checkoutIdentity(physical: { worktreeRoot: string; gitDir: string; gitCommonDir: string }, lease: { leaseId: string; leaseHolder: string }): string {
  return hash([[physical.worktreeRoot, physical.gitDir, physical.gitCommonDir].map(path => {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return fail("manager-worktree-identity", "checkout-owner");
    return [path, stat.dev, stat.ino];
  }), lease.leaseId, lease.leaseHolder]);
}
function lineage(caller: Pick<ManagerCaller, "owner">, approved: ReturnType<typeof readApproved>) {
  const rows = readManagerLineage(caller.owner);
  if (rows.some((row, index) => row.approval !== approved.approval || row.subjectSha256 !== approved.pair.subjectSha256
    || row.phaseId !== approved.roster[index]?.phaseId || index === 0 && row.startSha !== approved.pair.initialSha)) return fail("manager-accepted-lineage");
  return rows;
}
function managerLocks(caller: Pick<ManagerCaller, "key">, worktreeRoot: string) {
  let capacity: PreparedTicketCapacityTransaction | undefined, worktree: ExecutionWorktreeTransaction | undefined;
  const locks: PreparedLockOwners = {
    repository: run => withPreparedTicketCapacity({ canonicalRepoKey: caller.key.repoKey, canonicalRepoRoot: caller.key.repoRoot }, current => {
      capacity = current; try { return run(); } finally { capacity = undefined; }
    }), worktree: run => withExecutionWorktreeAdmission(caller.key.repoRoot, worktreeRoot, capacity!, current => {
      worktree = current; try { return run(); } finally { worktree = undefined; }
    }),
  };
  return { locks, owners: () => {
    if (!capacity || !worktree) return fail("manager-settlement-locks");
    return { capacity, worktree };
  } };
}

/** This is reuse of an already attributed checkout, not allocation or a
 * fallback to a similarly named checkout. The pair and roster precede Treehouse. */
export function inspectManagerCheckout(caller: ManagerCaller, input: ManagerPackageInput, treehouse = new TreehouseClient(), retained?: RepositoryTicketSlot) {
  assertLive(caller);
  const approved = readApproved(caller, input), { pair } = approved;
  const accepted = lineage(caller, approved), previous = accepted.at(-1);
  const checkout = observeFreeTicketWorktree(pair.repo, pair.ticket, pair.repoRoot, treehouse, retained);
  if (!checkout || checkout.ticketSha256 !== pair.ticketSha256 || checkout.canonical.repoRoot !== pair.repoRoot
    || checkout.snapshot.branch !== pair.branch || checkout.snapshot.head !== (previous?.candidateSha ?? pair.initialSha)
    || checkout.baseSha !== pair.baseSha || previous && previous.checkoutSha256 !== checkoutIdentity(checkout.physical, checkout.lease)) return fail("manager-attributed-checkout", "checkout-owner");
  if (hash(readApproved(caller, approved.selector)) !== hash(approved) || hash(lineage(caller, approved)) !== hash(accepted)) return fail("manager-approved-input-drift", "document-owner");
  assertLive(caller);
  return { approved, checkout, accepted };
}

interface DirectDescriptor {
  readonly schemaVersion: "pa-builder-manager-direct/v1";
  readonly requestId: string;
  readonly assignment: BuilderPhaseAssignment;
  readonly ordinal: number;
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
const descriptorName = (deploymentId: string, requestId: string) => `${hash(["manager-direct-descriptor/v1", deploymentId, requestId])}.intent.json`;
const directory = (caller: ManagerCaller) => getDeployPaths(caller.actor.deploymentId).deployDir;

/** Shared native ticket slot, also used by the delegated worker and legacy
 * admission. Persist the original descriptor before the slot permits effects.
 * Lock order: capacity then linked worktree for effects. No await under locks. */
export function reserveManagerDirectPhase(caller: ManagerCaller, input: ManagerPhaseInput, treehouse = new TreehouseClient()) {
  if (!id.test(input.requestId) || !id.test(input.phaseId)) return fail("manager-phase-request");
  assertLive(caller);
  const key = caller.key;
  const acceptedNow = readManagerLineage(caller.owner);
  const prior = acceptedNow.find(row => row.requestId === input.requestId);
  if (prior) {
    const approved = readApproved(caller, input);
    if (prior.deploymentId !== caller.actor.deploymentId || prior.phaseId !== input.phaseId || prior.approval !== approved.approval) return fail("manager-original-attempt");
    return acceptanceView(prior, observeManagerPhaseCapacity(key.repoRoot, key.ticket));
  }
  if (readManagerDispatches(caller.owner).some(row => row.ordinal === acceptedNow.length)) return fail("manager-delegated-intent");
  const original = observeManagerPhaseCapacity(key.repoRoot, key.ticket);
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
    const { approved, checkout, accepted } = inspectManagerCheckout(caller, input, treehouse);
    if (readManagerDispatches(caller.owner).some(row => row.ordinal === accepted.length)) return fail("manager-delegated-intent");
    const assignment = approved.roster[accepted.length];
    if (!assignment || assignment.phaseId !== input.phaseId || accepted.some(row => row.requestId === input.requestId)) return fail("manager-phase-order");
    const value: DirectDescriptor = { schemaVersion: "pa-builder-manager-direct/v1", requestId: input.requestId,
      assignment, ordinal: accepted.length, selector: approved.selector, approval: approved.approval, gitDir: checkout.physical.gitDir,
      gitCommonDir: checkout.physical.gitCommonDir, leaseId: checkout.lease.leaseId, leaseHolder: checkout.lease.leaseHolder,
      checkoutSha256: checkoutIdentity(checkout.physical, checkout.lease) };
    const intent: ForegroundBuilderPhaseIntent = { schemaVersion: "foreground-builder-phase/v1", requestId: input.requestId,
      phaseId: assignment.phaseId, worktreeRoot: checkout.physical.worktreeRoot, startSha: checkout.snapshot.head,
      subjectSha256: approved.pair.subjectSha256, assignmentSha256: hash(assignment), observationSha256: hash(value),
      initiatorSha256: hash(caller.actor), managerGeneration: caller.generation };
    // reserveForegroundBuilderPhaseCapacity is synchronously holding capacity.
    withPreparedWorkflowLocks({ repository: run => run(), worktree: run => run() }, scope => {
      createBuilderPhaseEvidenceRoot(deploymentDirectory);
      new ProtectedWorkflowStore(builderPhaseEvidenceRoot(deploymentDirectory)).publish(scope, descriptorName(deploymentId, input.requestId), value);
    });
    assertLive(caller);
    return intent;
  });
  if (reservation.status !== "acquired") return fail("manager-writer-capacity", "ticket-capacity-owner");
  return receipt(reservation.slot);
}

const delegatedView = (intent: ManagerDispatchIntent) => ({
  outcome: "delegated-dispatch-retained" as const, lane: "delegated" as const, deploymentId: intent.deploymentId,
  requestId: intent.requestId, phaseId: intent.phaseId, startSha: intent.startSha, worktreeRoot: intent.worktreeRoot,
  dispatchSha256: hash(intent), workerLauncher: "unavailable" as const, custodyReleased: false as const, executionAdmitted: false as const,
});

/** Record the exact next phase for a separate guarded worker launcher. This
 * reserves nothing, starts nothing and grants no writer while the direct slot,
 * a worker or the checkout is otherwise retained. */
export function reserveManagerDelegatedPhase(caller: ManagerCaller, input: ManagerPhaseInput, treehouse = new TreehouseClient()) {
  if (!id.test(input.requestId) || !id.test(input.phaseId)) return fail("manager-phase-request");
  assertLive(caller);
  const approved = readApproved(caller, input), acceptedRows = lineage(caller, approved);
  const sameInput = (row: ManagerDispatchIntent) => row.requestId === input.requestId && row.phaseId === input.phaseId
    && row.runId === input.runId && row.subjectSha256 === input.subjectSha256 && row.decisionId === input.decisionId
    && row.deploymentId === caller.actor.deploymentId && row.generation === caller.generation && row.approval === approved.approval;
  const existing = readManagerDispatches(caller.owner).find(row => row.requestId === input.requestId);
  if (existing) { if (!sameInput(existing)) return fail("manager-original-attempt"); return delegatedView(existing); }
  const recordFor = (checkout: Awaited<ReturnType<typeof inspectManagerCheckout>>): ManagerDispatchIntent | undefined => {
    const accepted = checkout.accepted, assignment = checkout.approved.roster[accepted.length];
    if (!assignment || assignment.phaseId !== input.phaseId || accepted.some(row => row.requestId === input.requestId)) return fail("manager-phase-order");
    return { schemaVersion: "pa-builder-manager-dispatch/v1", ordinal: accepted.length, phaseId: assignment.phaseId, requestId: input.requestId,
      deploymentId: caller.actor.deploymentId, generation: caller.generation, runId: input.runId, decisionId: input.decisionId,
      approval: checkout.approved.approval, subjectSha256: checkout.approved.pair.subjectSha256, assignmentSha256: hash(assignment),
      worktreeRoot: checkout.checkout.physical.worktreeRoot, startSha: checkout.checkout.snapshot.head,
      checkoutSha256: checkoutIdentity(checkout.checkout.physical, checkout.checkout.lease) };
  };
  const pending = pendingManagerDispatch(caller.owner, acceptedRows.length);
  if (pending) { if (!sameInput(pending)) return fail("manager-dispatch-intent"); return delegatedView(pending); }
  if (observeManagerPhaseCapacity(caller.key.repoRoot, caller.key.ticket)) return fail("manager-writer-held", "ticket-capacity-owner");
  const first = inspectManagerCheckout(caller, input, treehouse), intent = recordFor(first)!;
  const { locks } = managerLocks(caller, first.checkout.physical.worktreeRoot);
  return withPreparedWorkflowLocks(locks, scope => {
    assertLive(caller);
    if (observeManagerPhaseCapacity(caller.key.repoRoot, caller.key.ticket)) return fail("manager-writer-held", "ticket-capacity-owner");
    const current = inspectManagerCheckout(caller, input, treehouse);
    if (hash(current) !== hash(first)) return fail("manager-approved-input-drift", "document-owner");
    const race = pendingManagerDispatch(caller.owner, current.accepted.length);
    if (race) { if (!sameInput(race)) return fail("manager-dispatch-intent"); return delegatedView(race); }
    publishManagerDispatch(caller.owner, scope, intent);
    return delegatedView(intent);
  });
}

function verifyManagerBackgroundRequest(caller: ManagerCaller, input: ManagerPhaseInput, treehouse: TreehouseClient, slot?: RepositoryTicketSlot) {
  assertLive(caller);
  const observed = inspectManagerCheckout(caller, input, treehouse, slot);
  const { approved, checkout, accepted } = observed;
  const intent = pendingManagerDispatch(caller.owner, accepted.length), assignment = approved.roster[accepted.length];
  if (!intent || !assignment || intent.deploymentId !== caller.actor.deploymentId || intent.generation !== caller.generation
    || intent.requestId !== input.requestId || intent.phaseId !== input.phaseId || intent.phaseId !== assignment.phaseId
    || intent.runId !== input.runId || intent.decisionId !== input.decisionId || intent.subjectSha256 !== input.subjectSha256
    || intent.approval !== approved.approval || intent.assignmentSha256 !== hash(assignment) || intent.startSha !== checkout.snapshot.head
    || intent.worktreeRoot !== checkout.physical.worktreeRoot || intent.checkoutSha256 !== checkoutIdentity(checkout.physical, checkout.lease)
    || (slot && (slot.foregroundPhase?.managerBackground?.dispatchSha256 !== hash(intent) || slot.foregroundPhase.observationSha256 !== checkout.observationSha256))) {
    return fail("manager-background-original-request");
  }
  assertLive(caller);
  return { intent, observationSha256: checkout.observationSha256 };
}

/** Internal launcher seam. Only this exact retained request can reserve the
 * same writer slot used by the direct lane. No process is started here. */
export function reserveManagerBackgroundWorker(caller: ManagerCaller, input: ManagerPhaseInput, workerDeploymentId: string, treehouse = new TreehouseClient()) {
  if (!/^d-[a-f0-9]{6}$/.test(workerDeploymentId) || workerDeploymentId === caller.actor.deploymentId) return fail("manager-background-worker-id");
  assertLive(caller);
  const key = caller.key;
  const reservation = reserveForegroundBuilderPhaseCapacity({ canonicalRepoKey: key.repoKey, canonicalRepoRoot: key.repoRoot, ticket: key.ticket,
    deploymentId: workerDeploymentId, deploymentDirectory: getDeployPaths(workerDeploymentId).deployDir }, () => {
    const { intent, observationSha256 } = verifyManagerBackgroundRequest(caller, input, treehouse);
    return { schemaVersion: "foreground-builder-phase/v1", requestId: intent.requestId, phaseId: intent.phaseId, worktreeRoot: intent.worktreeRoot,
      startSha: intent.startSha, subjectSha256: intent.subjectSha256, assignmentSha256: intent.assignmentSha256, observationSha256,
      initiatorSha256: hash(caller.actor), managerBackground: { deploymentId: caller.actor.deploymentId, generation: caller.generation,
        dispatchSha256: hash(intent), process: caller.actor.process } };
  });
  if (reservation.status !== "acquired") return fail("manager-writer-capacity", "ticket-capacity-owner");
  return reservation.slot;
}

/** The native caller supplies the supervisor sampled from its own stopped
 * child. Re-read approval, checkout and original intent under the same mutex
 * as the custody CAS. No resume signal or writer admission is issued here. */
export function handoffManagerBackgroundWorker(caller: ManagerCaller, input: ManagerPhaseInput, expected: RepositoryTicketSlot,
  supervisor: ProcessFingerprint, treehouse = new TreehouseClient()) {
  const binding = expected.foregroundPhase?.managerBackground;
  if (!binding || binding.deploymentId !== caller.actor.deploymentId || binding.generation !== caller.generation
    || hash(binding.process) !== hash(caller.actor.process) || expected.foregroundPhase?.initiatorSha256 !== hash(caller.actor)
    || expected.canonicalRepoRoot !== caller.key.repoRoot || expected.canonicalRepoKey !== caller.key.repoKey || expected.ticket !== caller.key.ticket) {
    return fail("manager-background-original-request");
  }
  return bindManagerBackgroundSupervisor(expected, supervisor, () => {
    const retained = observeRetainedRepositoryTicketSlot(caller.key.repoRoot, caller.key.ticket);
    verifyManagerBackgroundRequest(caller, input, treehouse, retained);
  });
}

export function inspectBackgroundPhase(key: ManagerTicket, slot: RepositoryTicketSlot, treehouse: TreehouseClient, clean = false) {
  const phase = slot.foregroundPhase, origin = phase?.managerBackground;
  if (!phase || !origin || !slot.backgroundSupervisor || slot.canonicalRepoKey !== key.repoKey || slot.canonicalRepoRoot !== key.repoRoot || slot.ticket !== key.ticket
    || slot.deploymentDirectory !== getDeployPaths(slot.deploymentId).deployDir
    || hash(observeRetainedRepositoryTicketSlot(key.repoRoot, key.ticket)) !== hash(slot)) return fail("manager-background-slot");
  const caller = { key, owner: new BuilderManagerOwner(key) };
  const intent = readManagerDispatches(caller.owner).find(row => row.deploymentId === origin.deploymentId && row.requestId === phase.requestId);
  if (!intent || hash(intent) !== origin.dispatchSha256 || intent.generation !== origin.generation || intent.worktreeRoot !== phase.worktreeRoot
    || intent.startSha !== phase.startSha || intent.subjectSha256 !== phase.subjectSha256 || intent.assignmentSha256 !== phase.assignmentSha256) return fail("manager-background-original-request");
  const approved = readApproved(caller, intent), rows = lineage(caller, approved), assignment = approved.roster[intent.ordinal];
  if (!assignment || hash(assignment) !== intent.assignmentSha256 || approved.approval !== intent.approval
    || rows.length < intent.ordinal || rows.length > intent.ordinal + 1 || (rows[intent.ordinal - 1]?.candidateSha ?? approved.pair.initialSha) !== phase.startSha
    || rows[intent.ordinal] && rows[intent.ordinal]?.slotSha256 !== hash(slot)) return fail("manager-background-approved-phase");
  const physical = resolveRepoExecutionPath(undefined, phase.worktreeRoot, { allowLinkedWorktreeCwd: true });
  if (physical.repoKey !== key.repoKey || physical.repoRoot !== key.repoRoot || physical.worktreeKind !== "linked" || physical.worktreeRoot !== phase.worktreeRoot
    || physical.gitCommonDir !== key.gitCommonDir || phase.worktreeRoot === key.repoRoot) return fail("manager-background-worktree");
  const lease = treehouse.authenticatePrepared(key.repoRoot, key.repoKey, key.ticket, phase.worktreeRoot);
  const custody = observeReadonlyRepositoryAuthority(physical.gitDir);
  if (custody.owner || custody.borrower || custody.implement || custody.review || lease.leaseHolder !== slot.slotId
    || checkoutIdentity(physical, lease) !== intent.checkoutSha256 || captureRepositoryGitSnapshot(phase.worktreeRoot).branch !== approved.pair.branch) return fail("manager-background-worktree");
  if (clean) {
    const checkout = observeFreeTicketWorktree(key.repoKey, key.ticket, key.repoRoot, treehouse, slot);
    if (!checkout || checkout.observationSha256 !== phase.observationSha256 || checkout.snapshot.head !== phase.startSha
      || checkout.baseSha !== approved.pair.baseSha || checkout.ticketSha256 !== approved.pair.ticketSha256) return fail("manager-background-start-drift");
  }
  return { phase, origin, intent, approved, assignment, physical, lease };
}

export function readManagerBackgroundRegistry(slot: RepositoryTicketSlot, observed: ReturnType<typeof inspectBackgroundPhase>, pid: number | undefined, terminal = false): void {
  const starts = queryReadonlyDeploymentEvents(slot.deploymentId).filter(row => row.event === "started"), start = starts[0];
  const status = queryReadonlyDeploymentStatus(slot.deploymentId), { phase, lease, approved } = observed;
  if (starts.length !== 1 || !start || !status || start.note !== builderPhaseLaunchNote(slot.deploymentId, phase)
    || (terminal ? status.status !== "success" : status.status !== "running") || (status.pid ?? undefined) !== pid
    || [start, status].some(row => row.team !== "builder" || row.mode !== "implement" || row.runtime !== "pi" || row.binary !== "ppa"
      || row.builder_authority !== "manager-background-phase" || row.rogue_one || row.fallback || row.resumed_from_deployment_id || row.parent_deployment_id
      || row.repo !== phase.worktreeRoot || row.worktree_root !== phase.worktreeRoot || row.repo_root !== slot.canonicalRepoRoot || row.ticket_id !== slot.ticket
      || row.branch_head_sha !== phase.startSha || row.branch_base_sha !== approved.pair.baseSha || row.treehouse_path !== phase.worktreeRoot
      || row.treehouse_lease_id !== lease.leaseId || row.treehouse_lease_holder !== lease.leaseHolder || row.ticket_slot_id !== slot.slotId
      || row.repository_permit !== slot.repositoryPermit)) return fail("manager-background-registry");
  if (pid !== undefined && hash(readPiProcessIdentity(slot.deploymentId, slot.deploymentDirectory)) !== hash(slot.foregroundDispatch?.state === "child-bound" || slot.foregroundDispatch?.state === "exit-observed" ? slot.foregroundDispatch.child : readProcessFingerprint(pid))) return fail("manager-background-incarnation");
}

function openBackgroundEffects(key: ManagerTicket, slot: RepositoryTicketSlot, treehouse: TreehouseClient, recovery: boolean) {
  const original = inspectBackgroundPhase(key, slot, treehouse), dispatch = slot.foregroundDispatch;
  if (!dispatch || dispatch.state === "dispatching" || (recovery ? dispatch.state !== "exit-observed" || dispatch.exitCode !== 0 : dispatch.state !== "child-bound")) return fail("manager-background-terminal-state");
  const { physical, phase, intent, assignment, approved } = original;
  const { locks, owners } = managerLocks({ key }, phase.worktreeRoot);
  const root = builderPhaseEvidenceRoot(slot.deploymentDirectory), store = new ProtectedWorkflowStore(root);
  const binding = Object.freeze({ deploymentId: slot.deploymentId, attemptSha256: attemptId(slot), worktreeRoot: phase.worktreeRoot,
    gitDir: physical.gitDir, gitCommonDir: physical.gitCommonDir, branch: approved.pair.branch, startSha: phase.startSha, paths: assignment.paths,
    managerTrace: Object.freeze({ phaseId: phase.phaseId, ordinal: intent.ordinal, subjectSha256: phase.subjectSha256 }) });
  const authenticate = () => {
    if (!recovery && (process.pid !== dispatch.child.pid || hash(readProcessFingerprint(process.pid)) !== hash(dispatch.child)
      || !processIsWithinFingerprintLineage(dispatch.child.pid, dispatch.supervisor) || !processIsWithinFingerprintLineage(dispatch.supervisor.pid, slot.backgroundSupervisor!))) return fail("manager-background-worker");
    const now = inspectBackgroundPhase(key, slot, treehouse);
    if (hash(now.physical) !== hash(physical) || now.approved.approval !== approved.approval || hash(now.assignment) !== hash(assignment)) return fail("manager-background-worker-drift");
    readManagerBackgroundRegistry(slot, now, dispatch.child.pid, recovery);
    return binding;
  };
  authenticate();
  const host: BuilderPhaseWorkerHost = { locks, store, authenticate, evidence: new NativeExecutionEvidence(store, root, locks),
    assignment: () => { authenticate(); return { bindingSha256: hash(binding), package: approved.selector, checks: assignment.checks }; },
    description: () => { authenticate(); return { phaseId: phase.phaseId, paths: binding.paths, checks: assignment.checks }; } };
  return { host, owners, original };
}

/** The selected headless factory calls this only with the current child CWD. */
export function openManagerBackgroundWorkerHost(context: unknown, treehouse = new TreehouseClient()): BuilderPhaseWorkerHost {
  const env = process.env, cwd = process.cwd();
  if ((context as { cwd?: unknown } | null)?.cwd !== cwd || env.PA_TEAM !== "builder" || env.PA_MODE !== "implement" || env.PA_PI_EXECUTION_MODE !== "background"
    || typeof env.PA_TICKET_ID !== "string" || !/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(env.PA_TICKET_ID) || env.PA_REPO !== cwd || env.PA_WORKTREE_ROOT !== cwd) return fail("manager-background-worker");
  const root = resolveRepoExecutionPath(undefined, cwd, { allowLinkedWorktreeCwd: true });
  if (root.worktreeKind !== "linked" || root.worktreeRoot !== cwd || env.PA_REPO_ROOT !== root.repoRoot || env.PA_REPO_KEY !== root.repoKey) return fail("manager-background-worker");
  const key = { repoKey: root.repoKey, repoRoot: root.repoRoot, gitCommonDir: root.gitCommonDir, ticket: env.PA_TICKET_ID };
  const slot = observeRetainedRepositoryTicketSlot(key.repoRoot, key.ticket);
  if (env.PA_DEPLOYMENT_ID !== slot.deploymentId || env.PA_DEPLOYMENT_DIR !== slot.deploymentDirectory || slot.foregroundPhase?.worktreeRoot !== cwd) return fail("manager-background-worker");
  return openBackgroundEffects(key, slot, treehouse, false).host;
}

/** Ordinary-shaped operations are adapters over the same worker effect owners.
 * A location in the descriptor is insufficient without current slot, exact
 * Manager generation, approved bytes, lease, and physical Git association. */
export function openManagerDirectPhase(caller: ManagerCaller, treehouse = new TreehouseClient()): BuilderPhaseWorkerHost {
  return openManagerOriginal(caller, treehouse).host;
}
interface OriginalAttempt { readonly deploymentId: string; readonly requestId: string }
function openManagerOriginal(caller: ManagerCaller, treehouse: TreehouseClient, recovery?: OriginalAttempt) {
  assertLive(caller);
  const { key, actor } = caller;
  const readSlot = () => observeRetainedRepositoryTicketSlot(key.repoRoot, key.ticket);
  const slot = readSlot(), phase = slot.foregroundPhase;
  const deploymentId = slot.deploymentId, deploymentDirectory = getDeployPaths(deploymentId).deployDir;
  if (!phase?.managerGeneration || slot.foregroundDispatch || slot.canonicalRepoKey !== key.repoKey || slot.canonicalRepoRoot !== key.repoRoot
    || slot.ticket !== key.ticket || slot.deploymentDirectory !== deploymentDirectory || !/^d-[a-f0-9]{6}$/.test(deploymentId)
    || (recovery ? recovery.deploymentId !== deploymentId || phase.requestId !== recovery.requestId : phase.managerGeneration !== caller.generation
      || phase.initiatorSha256 !== hash(actor) || deploymentId !== actor.deploymentId || hash(slot.processFingerprint) !== hash(actor.process))) return fail("manager-direct-writer");
  const verifyActor = () => {
    assertLive(caller);
    if (recovery) caller.owner.assertOriginalWriter(actor, phase.managerGeneration!, deploymentId, phase.initiatorSha256, slot.processFingerprint);
  };
  verifyActor();
  const worktreeRoot = phase.worktreeRoot;
  const root = builderPhaseEvidenceRoot(deploymentDirectory), store = new ProtectedWorkflowStore(root);
  const name = descriptorName(deploymentId, phase.requestId), descriptor = store.read(name) as DirectDescriptor;
  if (!descriptor || descriptor.schemaVersion !== "pa-builder-manager-direct/v1" || hash(descriptor) !== phase.observationSha256
    || descriptor.requestId !== phase.requestId || hash(descriptor.assignment) !== phase.assignmentSha256
    || descriptor.selector.repo !== key.repoKey || descriptor.selector.ticket !== key.ticket || descriptor.selector.subjectSha256 !== phase.subjectSha256
    || descriptor.assignment.phaseId !== phase.phaseId || !Number.isSafeInteger(descriptor.ordinal) || descriptor.ordinal < 0 || descriptor.ordinal >= 32
    || descriptor.gitCommonDir !== key.gitCommonDir) return fail("manager-phase-descriptor");
  const approved = readApproved(caller, descriptor.selector);
  const binding = Object.freeze({ deploymentId, attemptSha256: attemptId(slot), worktreeRoot, gitDir: descriptor.gitDir,
    gitCommonDir: descriptor.gitCommonDir, branch: approved.pair.branch, startSha: phase.startSha, paths: Object.freeze(descriptor.assignment.paths),
    managerTrace: Object.freeze({ phaseId: phase.phaseId, ordinal: descriptor.ordinal, subjectSha256: phase.subjectSha256 }) });
  const { locks, owners } = managerLocks(caller, worktreeRoot);
  const authenticate = () => {
    verifyActor();
    const physical = resolveRepoExecutionPath(undefined, worktreeRoot, { allowLinkedWorktreeCwd: true });
    if (physical.repoKey !== key.repoKey || physical.repoRoot !== key.repoRoot || physical.worktreeKind !== "linked" || physical.worktreeRoot !== worktreeRoot
      || physical.gitDir !== binding.gitDir || physical.gitCommonDir !== key.gitCommonDir || hash(readSlot()) !== hash(slot)
      || hash(store.read(name)) !== phase.observationSha256) return fail("manager-worktree-identity");
    const lease = treehouse.authenticatePrepared(key.repoRoot, key.repoKey, key.ticket, worktreeRoot);
    const current = readApproved(caller, descriptor.selector), rows = lineage(caller, current), prior = rows[descriptor.ordinal - 1];
    const acceptedHere = rows[descriptor.ordinal];
    if (readManagerDispatches(caller.owner).some(row => row.ordinal === descriptor.ordinal)) return fail("manager-delegated-intent");
    const custody = observeReadonlyRepositoryAuthority(binding.gitDir);
    if (descriptor.leaseId !== lease.leaseId || descriptor.leaseHolder !== lease.leaseHolder || lease.leaseHolder !== slot.slotId
      || current.approval !== descriptor.approval || hash(current.roster[descriptor.ordinal]) !== phase.assignmentSha256
      || (prior?.candidateSha ?? current.pair.initialSha) !== phase.startSha || checkoutIdentity(physical, lease) !== descriptor.checkoutSha256
      || rows.length < descriptor.ordinal || rows.length > descriptor.ordinal + 1 || acceptedHere && (!recovery || acceptedHere.slotSha256 !== hash(slot))
      || captureRepositoryGitSnapshot(worktreeRoot).branch !== binding.branch || custody.owner || custody.borrower || custody.implement || custody.review) return fail("manager-phase-input-drift");
    return binding;
  };
  authenticate();
  const host: BuilderPhaseWorkerHost = { locks, store, authenticate, evidence: new NativeExecutionEvidence(store, root, locks),
    assignment: () => { authenticate(); return { bindingSha256: hash(binding), package: descriptor.selector, checks: descriptor.assignment.checks }; },
    description: () => { authenticate(); return { phaseId: phase.phaseId, paths: binding.paths, checks: descriptor.assignment.checks }; },
  };
  return { host, slot, phase, approved, descriptor, owners };
}

function acceptanceView(row: AcceptedManagerPhase, retained?: RepositoryTicketSlot) {
  const held = retained !== undefined && (hash(retained) === row.slotSha256
    || (retained.foregroundPhase?.managerBackground?.deploymentId ?? retained.deploymentId) === row.deploymentId && retained.foregroundPhase?.requestId === row.requestId);
  return { outcome: held ? "acceptance-recorded-release-pending" as const : "accepted" as const,
    requestId: row.requestId, deploymentId: row.deploymentId, phaseId: row.phaseId, startSha: row.startSha,
    candidateSha: row.candidateSha, handbackSha256: row.handbackSha256, custodyReleased: !held, executionAdmitted: false as const };
}
function originalObservation(caller: ManagerCaller, input: OriginalAttempt) {
  if (!/^d-[a-f0-9]{6}$/.test(input.deploymentId) || !id.test(input.requestId)) return fail("manager-original-attempt");
  assertLive(caller);
  const { repoKey: repo, repoRoot, ticket } = caller.key;
  const slot = observeManagerPhaseCapacity(repoRoot, ticket);
  const accepted = readManagerLineage(caller.owner).find(row => row.deploymentId === input.deploymentId && row.requestId === input.requestId);
  const dispatch = readManagerDispatches(caller.owner).find(row => row.deploymentId === input.deploymentId && row.requestId === input.requestId);
  const origin = slot?.foregroundPhase?.managerBackground;
  const background = slot && origin && dispatch && origin.deploymentId === input.deploymentId && origin.dispatchSha256 === hash(dispatch)
    && origin.generation === dispatch.generation && slot.canonicalRepoRoot === repoRoot && slot.canonicalRepoKey === repo && slot.ticket === ticket
    && slot.foregroundPhase?.requestId === input.requestId && slot.foregroundPhase.worktreeRoot === dispatch.worktreeRoot
    && slot.foregroundPhase.startSha === dispatch.startSha && slot.foregroundPhase.assignmentSha256 === dispatch.assignmentSha256
    ? { ...delegatedView(dispatch), workerDeploymentId: slot.deploymentId,
      backgroundCustody: slot.backgroundSupervisor ? "supervisor-bound" as const : "manager-reserved" as const,
      workerLauncher: "supervised-background" as const, workerStage: slot.foregroundDispatch?.state ?? "not-started",
      ...(slot.foregroundDispatch?.state === "exit-observed" ? { workerExitCode: slot.foregroundDispatch.exitCode } : {}) } : undefined;
  return { slot, accepted, dispatch, background, delegated: () => readOriginalBuilderPhaseAttempt({ repo, ticket, ...input }) };
}
/** Read original acceptance or retained custody without replaying any effect. */
export function readManagerOriginalAttempt(caller: ManagerCaller, input: OriginalAttempt) {
  const { slot, accepted, delegated, dispatch, background } = originalObservation(caller, input), phase = slot?.foregroundPhase;
  if (accepted) return acceptanceView(accepted, slot);
  if (background) return background;
  if (!slot && dispatch) return delegatedView(dispatch);
  if (!slot || !phase?.managerGeneration || slot.deploymentId !== input.deploymentId || phase.requestId !== input.requestId) return delegated();
  return { outcome: "direct-writer-retained" as const, requestId: phase.requestId, deploymentId: slot.deploymentId, phaseId: phase.phaseId,
    startSha: phase.startSha, custodyReleased: false, executionAdmitted: false };
}

/** A successor may verify original evidence, never replay source effects. Only
 * an exact checked candidate on the original worktree can advance the link.
 * Keep the permit held until both the exact accepted head and ledger record
 * are durable; any intermediate observation is reconciliation, not a redo. */
export function reconcileManagerOriginal(caller: ManagerCaller, input: OriginalAttempt, treehouse = new TreehouseClient()) {
  const { slot: observed, accepted, dispatch, background } = originalObservation(caller, input);
  if (accepted && acceptanceView(accepted, observed).custodyReleased) return acceptanceView(accepted, observed);
  if (background && observed) {
    if (observed.foregroundDispatch?.state !== "exit-observed" || observed.foregroundDispatch.exitCode !== 0) return background;
    const { host, owners, original } = openBackgroundEffects(caller.key, observed, treehouse, true);
    const { origin, intent, approved, phase } = original;
    const verifyManager = () => {
      assertLive(caller);
      caller.owner.assertOriginalWriter(caller.actor, origin.generation, origin.deploymentId, phase.initiatorSha256, origin.process);
    };
    verifyManager();
    return withVerifiedBuilderPhaseHandback(host, false, (seal, scope) => {
      const { capacity, worktree } = owners();
      if (seal.attemptSha256 !== attemptId(observed) || seal.subjectSha256 !== phase.subjectSha256 || seal.startSha !== phase.startSha) return fail("manager-background-original-handback");
      const row: AcceptedManagerPhase = { schemaVersion: "pa-builder-manager-acceptance/v1", ordinal: intent.ordinal, phaseId: phase.phaseId,
        requestId: phase.requestId, deploymentId: origin.deploymentId, approval: approved.approval, subjectSha256: seal.subjectSha256,
        slotSha256: hash(observed), checkoutSha256: intent.checkoutSha256, startSha: seal.startSha, candidateSha: seal.candidateSha, handbackSha256: seal.recordSha256 };
      capacity.settleManagerBackground(observed, worktree, () => {
        verifyManager(); host.authenticate();
        refreshTicketLinkedBranchHead({ canonicalRepoKey: caller.key.repoKey, canonicalRepoRoot: caller.key.repoRoot, ticketId: caller.key.ticket,
          worktreeRoot: phase.worktreeRoot, actor: "ppa/builder-manager", preparedCapacityOwner: capacity, authenticateHeadRefresh: verifyManager,
          settlement: { branch: approved.pair.branch, baseSha: approved.pair.baseSha, expectedHeadSha: phase.startSha, headSha: seal.candidateSha } });
        host.authenticate();
        publishManagerAcceptance(caller.owner, scope, row);
      });
      return acceptanceView(row);
    });
  }
  if (dispatch && !observed) return delegatedView(dispatch);
  const { host, slot, phase, approved, descriptor, owners } = openManagerOriginal(caller, treehouse, input);
  return withVerifiedBuilderPhaseHandback(host, true, (seal, scope) => {
    const { capacity, worktree } = owners();
    if (seal.subjectSha256 !== phase.subjectSha256 || seal.attemptSha256 !== attemptId(slot) || seal.startSha !== phase.startSha) return fail("manager-original-handback");
    const row: AcceptedManagerPhase = { schemaVersion: "pa-builder-manager-acceptance/v1", ordinal: descriptor.ordinal,
      phaseId: phase.phaseId, requestId: phase.requestId, deploymentId: slot.deploymentId, approval: approved.approval,
      subjectSha256: seal.subjectSha256, slotSha256: hash(slot), checkoutSha256: descriptor.checkoutSha256,
      startSha: seal.startSha, candidateSha: seal.candidateSha, handbackSha256: seal.recordSha256 };
    capacity.settleManagerDirect(slot, worktree, () => {
      host.authenticate();
      refreshTicketLinkedBranchHead({ canonicalRepoKey: caller.key.repoKey, canonicalRepoRoot: caller.key.repoRoot, ticketId: caller.key.ticket,
        worktreeRoot: phase.worktreeRoot, actor: "ppa/builder-manager", preparedCapacityOwner: capacity,
        authenticateHeadRefresh: () => { caller.owner.assertCurrent(caller.actor, caller.generation); },
        settlement: { branch: approved.pair.branch, baseSha: approved.pair.baseSha, expectedHeadSha: phase.startSha, headSha: seal.candidateSha } });
      host.authenticate();
      publishManagerAcceptance(caller.owner, scope, row);
    });
    return acceptanceView(row);
  });
}
