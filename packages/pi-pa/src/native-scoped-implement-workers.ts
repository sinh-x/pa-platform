import { realpathSync } from "node:fs";
import {
  assertNoSensitiveMatch, getDeployPaths, organizerStartSubject, processIsWithinFingerprintLineage, queryReadonlyHelperRegistry,
  readOrganizerStart, resolveRepoExecutionPath, runWithNativeOrganizerMoveCustody, runWithNativeScopedImplementCustody, workflowDigest,
  type AdvisoryRepositoryContext, type NativeOrganizerPredecessor, type NativeScopedEffectOutcome, type OrganizerPhase, type OrganizerPlan, type RepositoryMutationLease,
} from "@pa-platform/pa-core";
import { readOrganizerPhasePackage, type BuilderPhasePackageSelector } from "./builder-phase-intake.js";
import { applyOrganizerMove, holdImplementScope, ImplementEffectDenied, observeOrganizerMove } from "./implement-effect-executor.js";
import { boundedImplementRequest, runIsolatedImplementPeers } from "./implement-effect-pilot.js";
import { readPiProcessIdentity } from "./process-identity.js";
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
      if (!scopes.has(phase.scope) && phase.dependsOn.every(id => done.has(id))) {
        scopes.add(phase.scope); wave.push(phase);
      }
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
      || hash(readOrganizerPhasePackage(selector)) !== hash(pair)) return deny();
  };
  return { pair, authorize, worktree, coordinates: { ticket: selector.ticket, subjectSha256: selector.subjectSha256, headSha: pair.initialSha } };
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
