import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  advanceForegroundBuilderPhaseDispatch, assertNoSensitiveMatch, getDeployPaths, JsonWorkflowError, loadRepoEntry, observeRetainedRepositoryTicketSlot,
  operatorTerminal, queryReadonlyDeploymentEvents, queryReadonlyDeploymentStatus, readProcessFingerprint, reserveForegroundBuilderPhaseCapacity, workflowDigest,
  ProtectedWorkflowStore, withExecutionWorktreeAdmission, withPreparedTicketCapacity, withPreparedWorkflowLocks,
  type ForegroundBuilderPhaseIntent, type PreparedLockOwners, type PreparedTicketCapacityTransaction, type ProcessFingerprint, type RepositoryTicketSlot,
} from "@pa-platform/pa-core";
import { inspectBuilderFirstPhase, type BuilderFirstPhaseSelector } from "./builder-phase-intake.js";
import type { TreehouseClient } from "./treehouse.js";
import { readPiProcessIdentity } from "./process-identity.js";

export interface BuilderPhaseAssignment {
  readonly phaseId: string;
  readonly paths: readonly string[];
  readonly criteria: readonly string[];
  readonly checks: readonly string[];
}
export interface BuilderPhaseRequest extends BuilderFirstPhaseSelector {
  readonly requestId: string;
  readonly assignment: BuilderPhaseAssignment;
}
const identifier = /^[a-z][a-z0-9.-]{0,127}$/;
const deployment = /^d-[a-f0-9]{6}$/;
const ticketId = /^[A-Z][A-Z0-9]*-[0-9]{1,12}$/;
const deny = (gate: string, code: JsonWorkflowError["code"] = "WORKFLOW_AUTHORITY"): never => {
  throw new JsonWorkflowError(code, gate, "builder-phase-owner");
};
const digest = (value: unknown) => workflowDigest(JSON.stringify(value));

function cloneAssignment(raw: BuilderPhaseAssignment): BuilderPhaseAssignment {
  const list = (values: readonly string[], valid: (value: string) => boolean) => {
    if (!Array.isArray(values) || values.length < 1 || values.length > 64
      || [...values].some(value => typeof value !== "string" || !valid(value)) || new Set(values).size !== values.length) {
      return deny("builder-phase-assignment", "WORKFLOW_CONTRACT");
    }
    return Object.freeze([...values]);
  };
  if (!raw || Object.keys(raw).sort().join(",") !== "checks,criteria,paths,phaseId"
    || typeof raw.phaseId !== "string" || !identifier.test(raw.phaseId)) return deny("builder-phase-assignment", "WORKFLOW_CONTRACT");
  const paths = list(raw.paths, path => path.length <= 240 && path.split("/").every(part =>
    /^(?:[A-Za-z0-9_@-]|\.(?!\.?$))[A-Za-z0-9._@+-]*$/.test(part) && part.toLowerCase() !== ".git"));
  const criteria = list(raw.criteria, value => /^(?:FR|AC)-[0-9]{1,12}$/.test(value));
  const checks = list(raw.checks, value => identifier.test(value));
  const plan = Object.freeze({ phaseId: raw.phaseId, paths, criteria, checks });
  if (Buffer.byteLength(JSON.stringify(plan)) > 4096) return deny("builder-phase-assignment", "WORKFLOW_CONTRACT");
  assertNoSensitiveMatch("content", JSON.stringify(plan));
  for (const path of plan.paths) assertNoSensitiveMatch("path", path);
  return plan;
}

/** Read-only phase snapshot, never an execution token. An exact operator choice
 * may narrow the approved package but cannot supply commands or broaden scope. */
export function verifyBuilderPhaseAssignment(input: BuilderPhaseAssignment, scope: ReturnType<typeof import("./builder-phase-intake.js").readBuilderPhasePackage>["scope"]) {
  const assignment = cloneAssignment(input);
  if (assignment.paths.some(path => !scope.files.includes(path) && !scope.newPaths.includes(path)
    && !scope.directories.some(dir => path.startsWith(`${dir}/`)))
    || assignment.criteria.some(id => !scope.requirements.includes(id) && !scope.acceptanceCriteria.includes(id))
    || assignment.checks.some(id => !scope.checks.includes(id))) return deny("builder-phase-approved-scope");
  return assignment;
}
export function inspectFirstBuilderAssignment(input: BuilderPhaseRequest, treehouse?: TreehouseClient, phaseSlot?: RepositoryTicketSlot) {
  if (typeof input.requestId !== "string" || !identifier.test(input.requestId)) return deny("builder-phase-request", "WORKFLOW_CONTRACT");
  cloneAssignment(input.assignment);
  const evidence = inspectBuilderFirstPhase(input, treehouse, true, phaseSlot);
  const assignment = verifyBuilderPhaseAssignment(input.assignment, evidence.pair.scope);
  return Object.freeze({ assignment, assignmentSha256: digest(assignment), evidence });
}

/** Deliberately not wired into deploy. A later protected launcher must supply
 * its own deployment ID and use native process registration and the start gate.
 * The optional terminal and Treehouse ports are trusted isolated-test seams. */
export async function reserveOperatorBuilderFirstPhase(request: BuilderPhaseRequest, deploymentId: string, ports: {
  terminal?: Pick<ReturnType<typeof operatorTerminal>, "assertAvailable" | "confirm">;
  treehouse?: TreehouseClient;
} = {}) {
  if (!deployment.test(deploymentId)) return deny("builder-phase-deployment", "WORKFLOW_CONTRACT");
  const input = structuredClone(request);
  const terminal = ports.terminal ?? operatorTerminal();
  function identity() {
    terminal.assertAvailable();
    const processAnchor = readProcessFingerprint(process.pid);
    if (!processAnchor) return deny("builder-phase-operator");
    return digest(["foreground-operator/v1", deploymentId, processAnchor]);
  }
  const initiatorSha256 = identity();
  const before = inspectFirstBuilderAssignment(input, ports.treehouse);
  const intent: ForegroundBuilderPhaseIntent = Object.freeze({ schemaVersion: "foreground-builder-phase/v1",
    requestId: input.requestId, phaseId: before.assignment.phaseId, worktreeRoot: before.evidence.worktreeRoot,
    startSha: before.evidence.startSha, subjectSha256: before.evidence.pair.subjectSha256,
    assignmentSha256: before.assignmentSha256, observationSha256: digest(before.evidence), initiatorSha256 });
  const confirmation = digest(["builder-phase-reserve/v1", before.evidence.pair.repo, before.evidence.pair.ticket, deploymentId, intent]);
  const prompt = [
    `Reserve one ${input.ticket} foreground Builder phase? This reserves capacity; it does not start the worker.`,
    `Phase: ${before.assignment.phaseId}  Starting commit: ${before.evidence.startSha}`,
    `Paths: ${before.assignment.paths.join(", ")}`,
    `Criteria: ${before.assignment.criteria.join(", ")}`,
    `Checks: ${before.assignment.checks.join(", ")}`,
    `Type ${confirmation} to reserve, or press Enter to cancel: `,
  ].join("\n");
  if (await terminal.confirm(prompt, confirmation) !== true) return { outcome: "cancelled" as const, executionAdmitted: false as const };
  const reservation = reserveForegroundBuilderPhaseCapacity({ canonicalRepoKey: input.repo, canonicalRepoRoot: before.evidence.pair.repoRoot,
    ticket: input.ticket, deploymentId, deploymentDirectory: getDeployPaths(deploymentId).deployDir }, () => {
    if (identity() !== initiatorSha256) return deny("builder-phase-operator");
    const current = inspectFirstBuilderAssignment(input, ports.treehouse);
    if (current.assignmentSha256 !== intent.assignmentSha256 || digest(current.evidence) !== intent.observationSha256
      || identity() !== initiatorSha256) return deny("builder-phase-reservation-drift", "WORKFLOW_UNCERTAIN");
    return intent;
  });
  if (reservation.status === "rejected") return { outcome: "blocked" as const, reason: reservation.reason, executionAdmitted: false as const };
  return { outcome: "reserved" as const, requestId: intent.requestId, deploymentId, phaseId: intent.phaseId,
    assignmentSha256: intent.assignmentSha256, executionAdmitted: false as const };
}

export const builderPhaseLaunchNote = (deploymentId: string, intent: ForegroundBuilderPhaseIntent) => `${intent.managerBackground ? "manager-background-phase" : "foreground-builder-phase"}/v1:${digest([deploymentId, intent])}`;
export const builderPhaseDescriptorName = (deploymentId: string, intent: ForegroundBuilderPhaseIntent) => `${digest(["foreground-phase-worker/v1", deploymentId, intent])}.intent.json`;
export const builderPhaseEvidenceRoot = (deploymentDirectory: string) => join(deploymentDirectory, "builder-phase");
export function createBuilderPhaseEvidenceRoot(directory: string): void {
  // Validate the deployment workspace before effect. Keep the phase journal
  // separate from process, primer and other native deployment sidecars.
  new ProtectedWorkflowStore(directory);
  const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchor = `/proc/self/fd/${parent}`;
    if (realpathSync(anchor) !== directory) return deny("builder-phase-descriptor");
    try { mkdirSync(join(anchor, "builder-phase"), { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    fsyncSync(parent);
  } finally { closeSync(parent); }
}
export function builderPhaseLocks(repo: string, repoRoot: string, worktreeRoot: string): PreparedLockOwners {
  let owner: PreparedTicketCapacityTransaction | undefined;
  return { repository: run => withPreparedTicketCapacity({ canonicalRepoKey: repo, canonicalRepoRoot: repoRoot }, tx => {
    owner = tx; try { return run(); } finally { owner = undefined; }
  }), worktree: run => withExecutionWorktreeAdmission(repoRoot, worktreeRoot, owner!, run) };
}

export interface BuilderPhaseDispatchGate {
  readonly deploymentId: string;
  readonly worktreeRoot: string;
  readonly repoRoot: string;
  readonly ticket: string;
  readonly note: string;
  readonly descriptorName: string;
  publishWorkerDescriptor(): void;
  beforeSpawn(): void;
  bindStoppedChild(child: ProcessFingerprint, supervisor: ProcessFingerprint): void;
  observeSelectedExit(exitCode: number): void;
}

/** Private selected-PPA handoff, not a route or a source grant. The deployment
 * owner must prepare a scoped worker before using this gate. The note binds the
 * private launch record to the exact reservation, never to caller prose. */
export function prepareBuilderPhaseDispatchGate(request: BuilderPhaseRequest, deploymentId: string, treehouse?: TreehouseClient): BuilderPhaseDispatchGate {
  const input = structuredClone(request);
  const repoRoot = loadRepoEntry(input.repo)?.path;
  if (!repoRoot || !identifier.test(input.repo) || !ticketId.test(input.ticket) || !deployment.test(deploymentId)) return deny("builder-phase-dispatch");
  const directory = getDeployPaths(deploymentId).deployDir;
  let expected = observeRetainedRepositoryTicketSlot(repoRoot, input.ticket);
  const intent = expected.foregroundPhase;
  if (!intent || intent.managerGeneration || intent.managerBackground || expected.foregroundDispatch || expected.deploymentId !== deploymentId || expected.deploymentDirectory !== directory
    || expected.canonicalRepoRoot !== repoRoot || expected.canonicalRepoKey !== input.repo || expected.ticket !== input.ticket
    || intent.requestId !== input.requestId || intent.worktreeRoot !== input.worktreeRoot || intent.startSha !== input.startSha
    || intent.subjectSha256 !== input.subjectSha256) return deny("builder-phase-dispatch");
  const note = builderPhaseLaunchNote(deploymentId, intent);
  const descriptorName = builderPhaseDescriptorName(deploymentId, intent);
  const descriptor = Object.freeze({ schemaVersion: "foreground-phase-worker/v1", request: input });
  const store = () => new ProtectedWorkflowStore(builderPhaseEvidenceRoot(directory));
  let launchStartSha256: string | undefined;
  function registry() {
    const starts = queryReadonlyDeploymentEvents(deploymentId).filter(e => e.event === "started"), start = starts[0];
    const status = queryReadonlyDeploymentStatus(deploymentId);
    if (starts.length !== 1 || !start || !status || status.status !== "running" || start.note !== note
      || (launchStartSha256 && digest(start) !== launchStartSha256)) return deny("builder-phase-registry");
    return { start, status };
  }
  function verify(child?: ProcessFingerprint) {
    const current = inspectFirstBuilderAssignment(input, treehouse, expected);
    if (current.assignmentSha256 !== intent!.assignmentSha256 || digest(current.evidence) !== intent!.observationSha256) {
      return deny("builder-phase-dispatch-drift", "WORKFLOW_UNCERTAIN");
    }
    const { start, status } = registry();
    if (start.rogue_one || start.fallback || start.parent_deployment_id || start.resumed_from_deployment_id
      || [start, status].some(e => e.team !== "builder" || e.mode !== "implement" || e.runtime !== "pi" || e.binary !== "ppa"
        || e.builder_authority !== "foreground-phase" || e.ticket_id !== input.ticket || e.repo_root !== repoRoot || e.repo !== input.worktreeRoot || e.worktree_root !== input.worktreeRoot
        || e.treehouse_path !== input.worktreeRoot || e.treehouse_lease_id !== current.evidence.leaseId || e.treehouse_lease_holder !== current.evidence.leaseHolder
        || e.branch_head_sha !== intent!.startSha || e.branch_base_sha !== current.evidence.pair.baseSha
        || e.ticket_slot_id !== expected.slotId || e.repository_permit !== expected.repositoryPermit)) return deny("builder-phase-registry");
    if (child) {
      const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "T" || status.pid !== child.pid
        || digest(readPiProcessIdentity(deploymentId, directory)) !== digest(child)) return deny("builder-phase-child");
    }
    if (!child && status.pid != null) return deny("builder-phase-registry");
    launchStartSha256 = digest(start);
  }
  return Object.freeze({ deploymentId, worktreeRoot: input.worktreeRoot, repoRoot, ticket: input.ticket, note, descriptorName,
    publishWorkerDescriptor() {
      withPreparedWorkflowLocks(builderPhaseLocks(input.repo, repoRoot, input.worktreeRoot), scope => {
        if (digest(observeRetainedRepositoryTicketSlot(repoRoot, input.ticket)) !== digest(expected) || expected.foregroundDispatch) return deny("builder-phase-descriptor");
        verify();
        createBuilderPhaseEvidenceRoot(directory);
        store().publish(scope, descriptorName, descriptor);
        if (digest(store().read(descriptorName)) !== digest(descriptor)) return deny("builder-phase-descriptor");
      });
    },
    beforeSpawn() { expected = advanceForegroundBuilderPhaseDispatch(expected, { state: "dispatching" }, () => {
      verify();
      if (digest(store().read(descriptorName)) !== digest(descriptor)) return deny("builder-phase-descriptor");
    }); },
    bindStoppedChild(child: ProcessFingerprint, supervisor: ProcessFingerprint) {
      expected = advanceForegroundBuilderPhaseDispatch(expected, { state: "child-bound", child, supervisor }, () => {
        verify(child);
        if (digest(store().read(descriptorName)) !== digest(descriptor)) return deny("builder-phase-descriptor");
      });
    },
    observeSelectedExit(exitCode: number) {
      const dispatch = expected.foregroundDispatch;
      if (!launchStartSha256 || dispatch?.state !== "child-bound") return deny("builder-phase-exit");
      expected = advanceForegroundBuilderPhaseDispatch(expected, { ...dispatch, state: "exit-observed", exitCode }, () => {
        const { status } = registry();
        if (status.pid !== dispatch.child.pid || digest(readPiProcessIdentity(deploymentId, directory)) !== digest(dispatch.child)) return deny("builder-phase-exit");
      });
    },
  });
}

/** Inspect by the ORIGINAL request and deployment. No current approval/lease
 * inference, transfer, replay, or guessing that missing evidence means no spawn. */
export function readOriginalBuilderPhaseAttempt(input: { repo: string; ticket: string; requestId: string; deploymentId: string }) {
  const unknown = { outcome: "unknown" as const, executionAdmitted: false as const };
  if (!identifier.test(input.repo) || !ticketId.test(input.ticket) || !identifier.test(input.requestId) || !deployment.test(input.deploymentId)) return unknown;
  try {
    const root = loadRepoEntry(input.repo)?.path;
    if (!root) return unknown;
    const slot = observeRetainedRepositoryTicketSlot(root, input.ticket), intent = slot.foregroundPhase;
    if (!intent || slot.canonicalRepoKey !== input.repo || slot.canonicalRepoRoot !== root || slot.ticket !== input.ticket
      || slot.deploymentId !== input.deploymentId || slot.deploymentDirectory !== getDeployPaths(slot.deploymentId).deployDir
      || intent.requestId !== input.requestId) return unknown;
    return { outcome: "reservation-observed" as const, requestId: intent.requestId, deploymentId: slot.deploymentId,
      phaseId: intent.phaseId, startSha: intent.startSha, subjectSha256: intent.subjectSha256,
      assignmentSha256: intent.assignmentSha256, observationSha256: intent.observationSha256,
      dispatch: slot.foregroundDispatch?.state ?? "not-requested",
      ...(slot.foregroundDispatch?.state === "exit-observed" ? { observedSupervisorExitCode: slot.foregroundDispatch.exitCode } : {}),
      runtimeRelease: "unproven" as const, executionAdmitted: false as const };
  } catch { return unknown; }
}
