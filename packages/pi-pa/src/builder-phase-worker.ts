import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  assertNoSensitiveMatch, getDeployPaths, JsonWorkflowError, NativeExecutionEvidence, observeReadonlyRepositoryAuthority,
  observeRetainedRepositoryTicketSlot, processIsWithinFingerprintLineage, ProtectedWorkflowStore, queryReadonlyDeploymentEvents,
  queryReadonlyDeploymentStatus, readProcessFingerprint, readReviewEvidenceFile, resolveRepoExecutionPath, withPreparedWorkflowLocks, workflowDigest,
} from "@pa-platform/pa-core";
import { builderPhaseDescriptorName, builderPhaseEvidenceRoot, builderPhaseLaunchNote, builderPhaseLocks, verifyBuilderPhaseAssignment, type BuilderPhaseRequest } from "./builder-phase-attempt.js";
import { checkCommittedBuilderPhaseOnce, observeBuilderPhaseHandback, readOriginalBuilderPhaseChecks, type BuilderPhaseChecksHost } from "./builder-phase-checks.js";
import { assertBuilderPhaseCommitNotStarted, commitBuilderPhaseOnce, type BuilderPhaseCommitBinding } from "./builder-phase-commit.js";
import { readBuilderPhasePackage } from "./builder-phase-intake.js";
import { captureNativeScope } from "./execution-native.js";
import { readPiProcessIdentity } from "./process-identity.js";
import { interceptToolCall } from "./pi-extension/safety.js";
import { TreehouseClient } from "./treehouse.js";

const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const deny = (gate: string): never => { throw new JsonWorkflowError("WORKFLOW_AUTHORITY", gate, "builder-phase-worker-owner"); };
const maximumBytes = 128 * 1024;
export interface BuilderPhaseWorkerHost extends BuilderPhaseChecksHost {
  description(): { phaseId: string; paths: readonly string[]; checks: readonly string[] };
}

/** Eager exact-child authentication. No env value, extension load, ticket ID or
 * descriptor alone enables a worker. No permit/lease is acquired in this process. */
export function openNativeBuilderPhaseWorker(context: unknown): BuilderPhaseWorkerHost {
  const deploymentId = process.env.PA_DEPLOYMENT_ID, ticket = process.env.PA_TICKET_ID;
  const worktreeRoot = process.cwd();
  if (!deploymentId || !/^d-[0-9a-f]{6}$/.test(deploymentId) || !ticket || !/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(ticket)
    || (context as { cwd?: unknown } | null)?.cwd !== worktreeRoot) return deny("phase-worker-context");
  const physical = resolveRepoExecutionPath(undefined, worktreeRoot, { allowLinkedWorktreeCwd: true });
  if (physical.worktreeKind !== "linked" || physical.worktreeRoot !== worktreeRoot) return deny("phase-worker-worktree");
  const directory = getDeployPaths(deploymentId).deployDir;
  const { repoKey, repoRoot, gitDir, gitCommonDir } = physical;
  const treehouse = new TreehouseClient();
  const readSlot = () => observeRetainedRepositoryTicketSlot(repoRoot, ticket);
  const slot = readSlot(), intent = slot.foregroundPhase;
  if (!intent || intent.managerBackground || slot.foregroundDispatch?.state !== "child-bound") return deny("phase-worker-capacity");
  const { child, supervisor } = slot.foregroundDispatch;
  const note = builderPhaseLaunchNote(deploymentId, intent), descriptorName = builderPhaseDescriptorName(deploymentId, intent);
  const locks = builderPhaseLocks(repoKey, repoRoot, worktreeRoot);
  function assertIdentity() {
    if (process.cwd() !== worktreeRoot || process.env.PA_DEPLOYMENT_ID !== deploymentId || process.env.PA_DEPLOYMENT_DIR !== directory
      || process.env.PA_TICKET_ID !== ticket || process.env.PA_TEAM !== "builder" || process.env.PA_MODE !== "implement"
      || process.env.PA_PI_EXECUTION_MODE !== "foreground" || process.env.PA_REPO !== worktreeRoot || process.env.PA_WORKTREE_ROOT !== worktreeRoot
      || hash(resolveRepoExecutionPath(undefined, worktreeRoot, { allowLinkedWorktreeCwd: true })) !== hash(physical)
      || hash(readSlot()) !== hash(slot) || slot.canonicalRepoKey !== repoKey || slot.canonicalRepoRoot !== repoRoot
      || slot.deploymentId !== deploymentId || slot.deploymentDirectory !== directory || slot.ticket !== ticket || intent!.worktreeRoot !== worktreeRoot
      || child.pid !== process.pid || hash(readProcessFingerprint(process.pid)) !== hash(child)
      || !processIsWithinFingerprintLineage(process.pid, supervisor)
      || hash(readPiProcessIdentity(deploymentId!, directory)) !== hash(child)) return deny("phase-worker-incarnation");
    const starts = queryReadonlyDeploymentEvents(deploymentId!).filter(event => event.event === "started"), start = starts[0];
    const status = queryReadonlyDeploymentStatus(deploymentId!);
    if (starts.length !== 1 || !start || start.note !== note || !status || status.status !== "running" || status.pid !== process.pid
      || [start, status].some(row => row.team !== "builder" || row.mode !== "implement" || row.runtime !== "pi" || row.binary !== "ppa"
        || row.builder_authority !== "foreground-phase" || row.rogue_one || row.fallback || row.parent_deployment_id || row.resumed_from_deployment_id
        || row.ticket_id !== ticket || row.repo_root !== repoRoot || row.repo !== worktreeRoot || row.worktree_root !== worktreeRoot
        || row.treehouse_path !== worktreeRoot || row.branch_head_sha !== intent!.startSha || row.ticket_slot_id !== slot.slotId
        || row.repository_permit !== slot.repositoryPermit || row.treehouse_lease_holder !== slot.slotId)) return deny("phase-worker-registry");
    const lease = treehouse.authenticatePrepared(repoRoot, repoKey, ticket!, worktreeRoot);
    if (start.treehouse_lease_id !== lease.leaseId || status.treehouse_lease_id !== lease.leaseId || start.treehouse_lease_holder !== lease.leaseHolder) return deny("phase-worker-lease");
    const custody = observeReadonlyRepositoryAuthority(gitDir);
    if (custody.owner || custody.implement || custody.borrower || custody.review) return deny("phase-worker-overlap");
    return { start, lease };
  }
  assertIdentity();
  const root = builderPhaseEvidenceRoot(directory);
  const store = new ProtectedWorkflowStore(root), descriptor = store.read(descriptorName) as { schemaVersion?: string; request?: BuilderPhaseRequest };
  const request = descriptor?.request;
  if (descriptor.schemaVersion !== "foreground-phase-worker/v1" || !request || request.repo !== repoKey || request.ticket !== ticket
    || request.requestId !== intent.requestId || request.assignment?.phaseId !== intent.phaseId || request.worktreeRoot !== worktreeRoot
    || request.startSha !== intent.startSha || request.subjectSha256 !== intent.subjectSha256) return deny("phase-worker-descriptor");
  const packageSelector = Object.freeze({ repo: request.repo, ticket: request.ticket, runId: request.runId, decisionId: request.decisionId, subjectSha256: request.subjectSha256 });
  const approved = readBuilderPhasePackage(packageSelector, true);
  const assignment = verifyBuilderPhaseAssignment(request.assignment, approved.scope);
  if (hash(assignment) !== intent.assignmentSha256) return deny("phase-worker-assignment");
  const binding: BuilderPhaseCommitBinding = Object.freeze({ deploymentId, attemptSha256: hash([deploymentId, intent]),
    worktreeRoot, gitDir, gitCommonDir, branch: approved.branch, startSha: intent.startSha, paths: assignment.paths });
  const descriptorSha256 = hash(descriptor), approvalSha256 = hash(approved);
  const authenticate = () => {
    const { start, lease } = assertIdentity();
    if (request.leaseId !== lease.leaseId || start.branch_base_sha !== approved.baseSha || approved.initialSha !== binding.startSha
      || hash(store.read(descriptorName)) !== descriptorSha256 || hash(readBuilderPhasePackage(packageSelector, true)) !== approvalSha256) return deny("phase-worker-input-drift");
    return binding;
  };
  const evidence = new NativeExecutionEvidence(store, root, locks);
  return { store, locks, evidence, authenticate,
    assignment: () => { authenticate(); return { bindingSha256: hash(binding), package: packageSelector, checks: assignment.checks }; },
    description: () => { authenticate(); return { phaseId: assignment.phaseId, paths: assignment.paths, checks: assignment.checks }; } };
}

function observeFile(target: string, physical: string): { sha256: string | null; text: string; mode: number } {
  let stat;
  try { stat = lstatSync(target); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sha256: null, text: "", mode: 0o644 };
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || realpathSync(target) !== physical) return deny("phase-worker-file");
  const bytes = readReviewEvidenceFile(physical, maximumBytes, "phase worker assigned source");
  const current = lstatSync(target);
  if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1 || current.ctimeMs !== stat.ctimeMs) return deny("phase-worker-file-drift");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes("\0")) return deny("phase-worker-file");
  assertNoSensitiveMatch("content", text);
  return { sha256: workflowDigest(bytes), text, mode: stat.mode & 0o777 };
}

/** Finite text I/O; exact assigned path, no shell or caller-selected CWD. This
 * is cooperation under PA owners, not a sandbox against the account owner. */
export function accessBuilderPhaseFile(host: BuilderPhaseWorkerHost, path: string, edit?: { expectedSha256: string | null; content: string }) {
  return withPreparedWorkflowLocks(host.locks, () => {
    const binding = host.authenticate();
    if (!binding.paths.includes(path) || !interceptToolCall({ toolName: edit ? "write" : "read", input: { path } }).allowed) return deny("phase-worker-path");
    assertNoSensitiveMatch("path", path);
    assertNoSensitiveMatch("filename", basename(path));
    const file = join(binding.worktreeRoot, path), parent = dirname(file);
    if (!file.startsWith(`${binding.worktreeRoot}/`) || realpathSync(parent) !== parent) return deny("phase-worker-path");
    const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const anchor = `/proc/self/fd/${directory}`;
      const target = join(anchor, basename(file));
      if (realpathSync(anchor) !== parent) return deny("phase-worker-path");
      const before = observeFile(target, file);
      if (!edit) return { sha256: before.sha256, content: before.text };
      assertBuilderPhaseCommitNotStarted(host, binding);
      const scope = captureNativeScope(binding.worktreeRoot);
      if (scope.git.head !== binding.startSha || scope.git.branch !== binding.branch || scope.files.some(row => !binding.paths.includes(row.path))
        || edit.expectedSha256 !== before.sha256 || typeof edit.content !== "string" || /[\p{Cs}\u0000]/u.test(edit.content)
        || Buffer.byteLength(edit.content) > maximumBytes) return deny("phase-worker-write-input");
      assertNoSensitiveMatch("content", edit.content);
      const nonce = join(anchor, `.pa-phase-${randomUUID()}.tmp`);
      const fd = openSync(nonce, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, before.mode);
      try {
        try { writeFileSync(fd, edit.content); fsyncSync(fd); } finally { closeSync(fd); }
        const liveParent = lstatSync(parent), opened = fstatSync(directory);
        if (liveParent.dev !== opened.dev || liveParent.ino !== opened.ino || realpathSync(anchor) !== parent
          || hash(host.authenticate()) !== hash(binding) || hash(observeFile(target, file)) !== hash(before)) return deny("phase-worker-file-drift");
        if (before.sha256 === null) linkSync(nonce, target);
        else renameSync(nonce, target);
      } finally { try { unlinkSync(nonce); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
      fsyncSync(directory);
      const after = observeFile(target, file);
      if (after.sha256 !== workflowDigest(edit.content)) return deny("phase-worker-write-readback");
      return { sha256: after.sha256 };
    } finally { closeSync(directory); }
  });
}

export const builderPhaseWorkerEffects = {
  commit: commitBuilderPhaseOnce, check: checkCommittedBuilderPhaseOnce, readChecks: readOriginalBuilderPhaseChecks,
  handback: observeBuilderPhaseHandback,
};
