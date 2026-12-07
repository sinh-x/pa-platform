import { closeSync, constants, fsyncSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  assertNoSensitiveMatch, getDeployPaths, organizerStartSubject, processIsWithinFingerprintLineage, queryReadonlyHelperRegistry,
  NativeExecutionEvidence, OrganizerRunBudget, ProtectedWorkflowStore, readOrganizerStart, refreshTicketLinkedBranchHead, resolveRepoExecutionPath, runWithNativeOrganizerMoveCustody, runWithNativeScopedImplementCustody,
  withNativeOrganizerIntegration, withPreparedTicketCapacity, withPreparedWorkflowLocks, workflowDigest,
  type AdvisoryRepositoryContext, type NativeOrganizerIntegrationAuthority, type NativeOrganizerPredecessor, type NativeScopedEffectOutcome, type OrganizerPhase, type OrganizerPlan,
  type PreparedLockOwners, type PreparedLockScope, type PreparedTicketCapacityTransaction, type RepositoryMutationLease,
} from "@pa-platform/pa-core";
import { readOrganizerPhasePackage, type BuilderPhasePackageSelector } from "./builder-phase-intake.js";
import { builderPhaseEvidenceRoot, createBuilderPhaseEvidenceRoot } from "./builder-phase-attempt.js";
import { checkCommittedBuilderPhaseOnce, observeBuilderPhaseHandback, withVerifiedBuilderPhaseHandback, type BuilderPhaseChecksHost, type BuilderPhaseHandback } from "./builder-phase-checks.js";
import { commitBuilderPhaseOnce, type BuilderPhaseCommitBinding } from "./builder-phase-commit.js";
import { applyOrganizerMove, holdImplementScope, ImplementEffectDenied, observeOrganizerMove } from "./implement-effect-executor.js";
import { boundedImplementRequest, runIsolatedImplementPeers } from "./implement-effect-pilot.js";
import { readPiProcessIdentity } from "./process-identity.js";
import { runOrganizerReview, type SelectedOrganizerReviewOwner } from "./organizer-review-run.js";
import { runOrganizerRepairCycle, type OrganizerRepairRunOwner } from "./organizer-repair-run.js";
import type { OrganizerRepairProposal } from "@pa-platform/pa-core";
import { TreehouseClient } from "./treehouse.js";

const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const deny = (code = "SCOPED_IMPLEMENT_CALLER_UNPROVEN"): never => { throw new Error(code); };

/** Deterministic waves preserve dependency and scope exclusion without
 * letting retries repackage the same phase in a different batch. A wave may
 * conservatively wait; unrelated phases within it share active intervals. */
export function organizerWaves(plan: OrganizerPlan): readonly (readonly OrganizerPhase[])[] {
  const pending = [...plan.phases], done = new Set<string>(), result: (readonly OrganizerPhase[])[] = [];
  while (pending.length) {
    const scopes = new Set<string>(), wave: OrganizerPhase[] = [];
    for (const phase of pending) {
      if (wave.length === 8) break;
      if (scopes.has(phase.scope)) continue;
      scopes.add(phase.scope); // Later phases cannot overtake an earlier writer of this scope.
      if (phase.dependsOn.every(id => done.has(id))) wave.push(phase);
    }
    if (!wave.length) return deny("SCOPED_IMPLEMENT_PLAN_INVALID");
    result.push(Object.freeze(wave));
    for (const phase of wave) { pending.splice(pending.indexOf(phase), 1); done.add(phase.id); }
  }
  return Object.freeze(result);
}
const batchId = (index: number) => `worker-batch-${index + 1}`;
const previousBatch = (index: number): NativeOrganizerPredecessor => ({ kind: "batch", id: batchId(index) });

function nativeApproval(context: AdvisoryRepositoryContext, treehouse: TreehouseClient) {
  const original = readOrganizerStart(context.deploymentId), binding = organizerStartSubject(original?.note);
  const worktree = context.worktreeRoot, directory = getDeployPaths(context.deploymentId).deployDir;
  if (!original || !binding || !original.ticket_id || process.platform !== "linux" || process.cwd() !== worktree
    || /[\s\\]/.test(worktree) || realpathSync(worktree) !== worktree) return deny();
  const root = resolveRepoExecutionPath(undefined, worktree, { allowLinkedWorktreeCwd: true });
  if (root.worktreeKind !== "linked" || root.repoRoot !== context.repoRoot || root.worktreeRoot !== worktree
    || original.repo_root !== root.repoRoot || original.worktree_root !== worktree) return deny();
  const selector: BuilderPhasePackageSelector = { repo: root.repoKey, ticket: original.ticket_id, ...binding };
  const pair = readOrganizerPhasePackage(selector);
  // Linked-head publication changes the ticket snapshot, not the approved
  // requirements, scopes, branch, approval or queue facts this owner rereads.
  const grantIdentity = ({ ticketSha256: _observation, ...grant }: typeof pair) => hash(grant);
  const anchor = readPiProcessIdentity(context.deploymentId, directory);
  const authorize = (owner: Readonly<RepositoryMutationLease>) => {
    const lease = treehouse.authenticatePrepared(root.repoRoot, root.repoKey, selector.ticket, worktree);
    const status = queryReadonlyHelperRegistry(context.deploymentId).status;
    if (process.cwd() !== worktree || hash(readOrganizerStart(context.deploymentId)) !== hash(original)
      || status?.status !== "running" || status.pid !== anchor.pid || status.worktree_root !== worktree || status.repo_root !== context.repoRoot
      || hash(readPiProcessIdentity(context.deploymentId, directory)) !== hash(anchor) || !processIsWithinFingerprintLineage(process.pid, anchor)
      || hash(resolveRepoExecutionPath(undefined, worktree, { allowLinkedWorktreeCwd: true })) !== hash(root)
      || original.treehouse_lease_id !== lease.leaseId || original.treehouse_lease_holder !== lease.leaseHolder
      || pair.branch !== owner.preLaunchGitSnapshot.branch || pair.baseSha !== original.branch_base_sha
      || pair.initialSha !== owner.preLaunchGitSnapshot.head || pair.initialSha !== original.branch_head_sha
      || grantIdentity(readOrganizerPhasePackage(selector)) !== grantIdentity(pair)) return deny();
  };
  return { root, directory, selector, pair, authorize, worktree, coordinates: { ticket: selector.ticket, subjectSha256: selector.subjectSha256, headSha: pair.initialSha } };
}

/** Only the worker-wave ordinal is a selector. Scope, input, dependencies and
 * attempt identity come from the protected exact approval. No production
 * deployment emits this start correlation yet. */
export function runNativeScopedImplementWorkers(context: AdvisoryRepositoryContext, waveIndex: number, treehouse = new TreehouseClient()) {
  const { pair, authorize, worktree, coordinates } = nativeApproval(context, treehouse);
  const waves = organizerWaves(pair.organizer), wave = waves[waveIndex];
  if (!Number.isSafeInteger(waveIndex) || !wave) return deny("SCOPED_IMPLEMENT_WAVE_INVALID");
  const workers = wave.map(phase => {
    assertNoSensitiveMatch("content", JSON.stringify(phase));
    const request = phase.effect;
    return { scope: phase.scope, inputSha256: workflowDigest(boundedImplementRequest(request)), request };
  });
  return runWithNativeScopedImplementCustody(context, { ...coordinates, attemptId: batchId(waveIndex), workers,
    ...(waveIndex ? { predecessor: previousBatch(waveIndex - 1) } : {}) }, authorize, async batch => {
    await runIsolatedImplementPeers(worktree, workers, (effect, scope, bytes) => {
      let denial: ImplementEffectDenied | undefined;
      batch.effect(scope, workflowDigest(bytes), (): NativeScopedEffectOutcome => {
        try { effect(); return "applied"; }
        catch (error) {
          if (!(error instanceof ImplementEffectDenied)) throw error;
          denial = error; return "denied";
        }
      });
      if (denial) throw denial;
    }, () => batch.confirmFenced());
  });
}

/** Organizer-only, after all planned workers and earlier moves have proved
 * settlement. Caller supplies an approved move identifier, never operands. */
export function runNativeOrganizerMove(context: AdvisoryRepositoryContext, moveId: string, treehouse = new TreehouseClient()) {
  const { pair, authorize, worktree, coordinates } = nativeApproval(context, treehouse);
  const index = pair.organizer.moves.findIndex(move => move.id === moveId), move = pair.organizer.moves[index];
  if (move === undefined) return deny("SCOPED_IMPLEMENT_MOVE_NOT_APPROVED");
  const { source, sourceScope, destination, destinationScope } = move;
  for (const path of [`${sourceScope}/${source}`, `${destinationScope}/${destination}`]) assertNoSensitiveMatch("path", path);
  const predecessor = index === 0 ? previousBatch(organizerWaves(pair.organizer).length - 1)
    : { kind: "move" as const, id: pair.organizer.moves[index - 1]!.id };
  const operands = <T>(action: (from: ReturnType<typeof holdImplementScope>["scope"], to: ReturnType<typeof holdImplementScope>["scope"]) => T): T => {
    const from = holdImplementScope(worktree, sourceScope);
    try {
      const to = holdImplementScope(worktree, destinationScope);
      try { return action(from.scope, to.scope); } finally { to.close(); }
    } finally { from.close(); }
  };
  // Pin both directories even across the native marker publication/readback.
  return operands((from, to) => runWithNativeOrganizerMoveCustody(context, { ...coordinates, moveId, inputSha256: hash(move), predecessor }, {
    authorize,
    prepare() {
      const before = observeOrganizerMove(from, source, to, destination);
      if (!before.source) return deny("SCOPED_IMPLEMENT_MOVE_SOURCE_UNPROVEN");
      return { before: hash(before), after: hash({ source: null, destination: before.source }),
        apply: () => applyOrganizerMove(from, source, to, destination, before) };
    },
    observe: () => hash(observeOrganizerMove(from, source, to, destination, true)),
  }));
}

function integrationHost(context: AdvisoryRepositoryContext, treehouse: TreehouseClient): BuilderPhaseChecksHost & {
  readonly package: ReturnType<typeof readOrganizerPhasePackage>;
  budget(): OrganizerRunBudget;
  publishHead(seal: BuilderPhaseHandback, scope: PreparedLockScope): { readonly candidateSha: string; readonly publicationSha256: string };
} {
  const { root, directory, selector, pair, authorize, worktree, coordinates } = nativeApproval(context, treehouse);
  const plan = pair.organizer, lastMove = plan.moves.at(-1);
  const finalStep = lastMove ? { kind: "move" as const, id: lastMove.id } : previousBatch(organizerWaves(plan).length - 1);
  const paths = [...new Set([
    ...plan.phases.flatMap(({ scope, effect }) => effect.kind === "move-file/v1" ? [`${scope}/${effect.source}`, `${scope}/${effect.destination}`] : [`${scope}/index.ts`]),
    ...plan.moves.flatMap(move => [`${move.sourceScope}/${move.source}`, `${move.destinationScope}/${move.destination}`]),
  ])].sort();
  const contributors = [...plan.phases.map(phase => phase.id), ...plan.moves.map(move => move.id)];
  const binding: BuilderPhaseCommitBinding = Object.freeze({ deploymentId: context.deploymentId, attemptSha256: hash([selector, finalStep, contributors, paths]),
    worktreeRoot: worktree, gitDir: root.gitDir, gitCommonDir: root.gitCommonDir, branch: pair.branch, startSha: coordinates.headSha, paths: Object.freeze(paths),
    organizerTrace: Object.freeze({ ticket: pair.ticket, integrationId: plan.integrationId, contributors: Object.freeze(contributors) }) });
  let owner: Readonly<RepositoryMutationLease> | undefined;
  let capacity: PreparedTicketCapacityTransaction | undefined;
  let integration: NativeOrganizerIntegrationAuthority | undefined;
  const locks: PreparedLockOwners = {
    repository: run => withPreparedTicketCapacity({ canonicalRepoKey: root.repoKey, canonicalRepoRoot: root.repoRoot }, current => {
      capacity = current; try { return run(); } finally { capacity = undefined; }
    }),
    worktree: run => withNativeOrganizerIntegration(context, { ...coordinates, finalStep }, current => {
      authorize(current);
      owner = current;
    }, current => { integration = current; try { return run(); } finally { owner = undefined; integration = undefined; } }),
  };
  const authenticate = () => {
    if (integration && owner) { authorize(owner); return binding; }
    return locks.repository(() => locks.worktree(() => binding));
  };
  if (!pair.scope.checks.length || paths.length > 64) return deny("SCOPED_IMPLEMENT_INTEGRATION_CONTRACT");
  for (const path of paths) assertNoSensitiveMatch("path", path);
  locks.repository(() => locks.worktree(() => createBuilderPhaseEvidenceRoot(directory)));
  const evidenceRoot = builderPhaseEvidenceRoot(directory), store = new ProtectedWorkflowStore(evidenceRoot);
  return { store, locks, package: pair, evidence: new NativeExecutionEvidence(store, evidenceRoot, locks), authenticate,
    budget() {
      if (!integration || !capacity) return deny("ORGANIZER_BUDGET_CUSTODY_UNPROVEN");
      authenticate();
      // One protected repository-owned root spans process/deployment restarts.
      // The budget's own retention key is the native workflow run ID.
      const child = "pa-organizer-budget", parent = openSync(root.gitCommonDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const anchor = `/proc/self/fd/${parent}`;
        if (realpathSync(anchor) !== root.gitCommonDir) return deny("ORGANIZER_BUDGET_CUSTODY_UNPROVEN");
        try { mkdirSync(join(anchor, child), { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        fsyncSync(parent);
      } finally { closeSync(parent); }
      return new OrganizerRunBudget(new ProtectedWorkflowStore(join(root.gitCommonDir, child)), { runId: pair.runId, ticket: pair.ticket,
        subjectSha256: pair.subjectSha256, worktreeSha256: hash(root), repairCap: plan.repairCap,
        scopes: [...new Set(plan.phases.map(phase => phase.scope))].sort(), criteria: [...pair.scope.requirements, ...pair.scope.acceptanceCriteria] });
    },
    organizerPlan: () => { authenticate(); return plan; },
    assignment: () => { authenticate(); return { bindingSha256: hash(binding), package: selector, checks: pair.scope.checks }; },
    publishHead(seal, scope) {
      if (!capacity || !integration || seal.deploymentId !== binding.deploymentId || seal.attemptSha256 !== binding.attemptSha256
        || seal.subjectSha256 !== pair.subjectSha256 || !seal.organizerTrace || hash(seal.organizerTrace) !== hash(binding.organizerTrace)) {
        return deny("ORGANIZER_HEAD_PUBLICATION_UNPROVEN");
      }
      const id = hash(["organizer-sealed-head/v1", binding.deploymentId, binding.attemptSha256]);
      const intent = { schemaVersion: "pa-organizer-head-intent/v1", subjectSha256: pair.subjectSha256, originalSha: pair.initialSha,
        candidateSha: seal.candidateSha, sealSha256: seal.recordSha256 };
      store.publish(scope, `${id}.intent.json`, intent);
      const linked = refreshTicketLinkedBranchHead({ canonicalRepoKey: pair.repo, canonicalRepoRoot: pair.repoRoot, worktreeRoot: worktree,
        ticketId: pair.ticket, actor: "ppa/organizer", preparedCapacityOwner: capacity,
        authenticateHeadRefresh: () => { authenticate(); },
        settlement: { branch: pair.branch, baseSha: pair.baseSha, expectedHeadSha: pair.initialSha, headSha: seal.candidateSha } });
      if (linked.headSha !== seal.candidateSha || linked.branch !== pair.branch || linked.baseSha !== pair.baseSha) return deny("ORGANIZER_HEAD_PUBLICATION_UNPROVEN");
      integration.publishSealedHead(seal.candidateSha);
      const published = { schemaVersion: "pa-organizer-head-publication/v1", intentSha256: hash(intent), candidateSha: seal.candidateSha };
      store.publish(scope, `${id}.1.json`, published);
      const publicationSha256 = workflowDigest(`${JSON.stringify(published)}\n`);
      store.read(`${id}.1.json`, publicationSha256);
      return { candidateSha: seal.candidateSha, publicationSha256 };
    } };
}

/** Only the Organizer integrator can stage/commit. Ordinary phase workers and
 * namespace peers do not have access to this host or its mutation authority. */
export function commitNativeOrganizerCandidate(context: AdvisoryRepositoryContext, treehouse = new TreehouseClient()) {
  return commitBuilderPhaseOnce(integrationHost(context, treehouse));
}
export function checkNativeOrganizerCandidate(context: AdvisoryRepositoryContext, signal?: AbortSignal, treehouse = new TreehouseClient()) {
  return checkCommittedBuilderPhaseOnce(integrationHost(context, treehouse), signal);
}
/** The exact native check receipt is reverified even on readback. This does
 * not start Review, grant a permission or accept the candidate. */
export function sealNativeOrganizerCandidate(context: AdvisoryRepositoryContext, publish = false, treehouse = new TreehouseClient()) {
  return observeBuilderPhaseHandback(integrationHost(context, treehouse), publish);
}

/** Publish only the exact sealed SHA. The native original intent spans both
 * owner updates, and readback never grants a Review dispatch by itself. */
export function publishNativeOrganizerReviewHead(context: AdvisoryRepositoryContext, treehouse = new TreehouseClient()) {
  const host = integrationHost(context, treehouse);
  return withVerifiedBuilderPhaseHandback(host, false, (seal, scope) => host.publishHead(seal, scope));
}

const budgetCandidate = (seal: BuilderPhaseHandback) => ({ candidateSha: seal.candidateSha, treeSha256: seal.treeSha256, sealSha256: seal.recordSha256 });

/** Native wiring only. The selected Reviewer owner is not a tool argument;
 * absent a protected compatible owner there is no dispatch path. */
export function requestNativeOrganizerReview(context: AdvisoryRepositoryContext, reviewer: SelectedOrganizerReviewOwner, treehouse = new TreehouseClient()) {
  const host = integrationHost(context, treehouse), pair = host.package;
  return runOrganizerReview({ store: host.store, ticket: pair.ticket, runId: pair.runId,
    criteria: [...pair.scope.requirements, ...pair.scope.acceptanceCriteria],
    verified: use => withVerifiedBuilderPhaseHandback(host, false, (seal, scope) => use(seal, host.publishHead(seal, scope).publicationSha256, scope)),
    chargeInitialReview(scope, intent, seal) { host.budget().record(scope, { kind: "initial-review", candidate: budgetCandidate(seal), intentSha256: hash(intent) }); },
    observeInitialReview(scope, intent, seal, findings) {
      host.budget().record(scope, { kind: "review-observed", review: { ...budgetCandidate(seal), intentSha256: hash(intent), findingsSha256: hash(findings),
        deviates: findings.observations.filter(row => row.outcome === "deviates").map(row => row.criterion),
        unverified: findings.observations.filter(row => row.outcome === "unverified").map(row => row.criterion) } });
    },
  }, reviewer);
}

/** Native repair dispatch uses the same persistent run budget, not a new
 * approval or a new counter for a replacement deployment. The selected owner
 * must still prove the actual repair and new independent checked seal. */
export function requestNativeOrganizerRepair(context: AdvisoryRepositoryContext, proposal: OrganizerRepairProposal,
  owner: Omit<OrganizerRepairRunOwner, "locked" | "subjectSha256">, treehouse = new TreehouseClient()) {
  const host = integrationHost(context, treehouse);
  return runOrganizerRepairCycle({ ...owner, subjectSha256: host.package.subjectSha256,
    locked: use => withPreparedWorkflowLocks(host.locks, scope => use(host.budget(), scope)),
  }, proposal);
}
