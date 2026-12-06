import { OrganizerBudgetError, workflowDigest, type OrganizerCheckedCandidate, type OrganizerRepairProposal,
  type OrganizerReviewEvidence, type OrganizerRunBudget, type PreparedLockScope } from "@pa-platform/pa-core";
import { inspectOrganizerPair } from "./organizer-pair.js";

export type CheckedRepairObservation = { readonly state: "pending" | "unknown" }
  | { readonly state: "stopped"; readonly reason: "material-change" | "no-progress" | "uncertain-custody" }
  | { readonly state: "checked"; readonly candidate: OrganizerCheckedCandidate };
export interface OrganizerRepairRunOwner {
  readonly subjectSha256: string;
  reviewerSelection(): string;
  pairBytes(): Uint8Array;
  /** Existing protected worktree/capacity/budget owner. */
  locked<T>(use: (budget: OrganizerRunBudget, scope: PreparedLockScope) => T): T;
  /** Native effect owner derives one concrete same-scope patch from a verified
   * finding and expected current version. No executable or shell is supplied. */
  authorizeRepair(proposal: OrganizerRepairProposal): void;
  dispatchRepair(proposal: OrganizerRepairProposal, reread: () => void): Promise<void>;
  observeRepair(proposal: OrganizerRepairProposal): Promise<CheckedRepairObservation>;
  verifyRepair(proposal: OrganizerRepairProposal, observation: Extract<CheckedRepairObservation, { state: "checked" }>): boolean;
  /** Selected independent reviewer only. Result observation contains no
   * authority to alter the original subject or restart the budget. */
  dispatchReview(intent: OrganizerPairedReview, reread: () => void): Promise<void>;
  observeReview(intent: OrganizerPairedReview): Promise<OrganizerReviewEvidence | null>;
  verifyReview(intent: OrganizerPairedReview, observation: OrganizerReviewEvidence): boolean;
}
export interface OrganizerPairedReview {
  readonly schemaVersion: "pa-organizer-paired-review/v1";
  readonly subjectSha256: string;
  readonly selectionSha256: string;
  readonly repairId: string;
  readonly candidate: OrganizerCheckedCandidate;
  readonly intentSha256: string;
}
const hash = (value: unknown) => workflowDigest(JSON.stringify(value));

/** All mutations (including dispatch decisions) are reserved by the shared
 * budget before invoking a selected effect owner. A restart can observe an
 * already attempted effect but cannot dispatch it twice. */
export async function runOrganizerRepairCycle(owner: OrganizerRepairRunOwner, proposal: OrganizerRepairProposal) {
  proposal = Object.freeze({ ...proposal });
  const inspect = () => inspectOrganizerPair(owner.pairBytes(), owner.reviewerSelection());
  const selected = inspect();
  if (!selected.compatible) throw new OrganizerBudgetError("invalid");
  const assertSelection = () => {
    const current = inspect();
    if (!current.compatible || current.selectionSha256 !== selected.selectionSha256) throw new OrganizerBudgetError("conflict");
  };
  const repairId = proposal.repairId;
  const stop = (reason: "material-change" | "no-progress" | "uncertain-custody") => {
    owner.locked((budget, scope) => budget.record(scope, { kind: "stop", reason }));
    return { outcome: "stopped", reason } as const;
  };
  const repairAdmission = (): boolean => owner.locked((budget, scope) => {
    const state = budget.status();
    if (state.stop) return false;
    // This rereads original finding, scope and expected version before
    // reservation/dispatch. Reconciliation of a prior dispatch must not demand
    // that the pre-effect bytes still exist.
    const existing = state.cycles.find(cycle => cycle.proposal.repairId === repairId);
    budget.record(scope, { kind: "repair-reserved", proposal }); // validate the scope before any owner handles its path
    if (!existing?.dispatched) owner.authorizeRepair(proposal);
    return !budget.record(scope, { kind: "repair-dispatch", repairId }).replayed;
  });
  let firstDispatch: boolean;
  try { firstDispatch = repairAdmission(); }
  catch (error) {
    if (error instanceof OrganizerBudgetError && (error.code === "material-change" || error.code === "no-progress")) return stop(error.code);
    throw error;
  }
  const stopped = () => owner.locked(budget => budget.status().stop);
  const reason = stopped();
  if (reason) return { outcome: "stopped", reason } as const;
  if (firstDispatch) await owner.dispatchRepair(proposal, () => owner.locked(budget => {
    assertSelection();
    const state = budget.status(), active = state.cycles.at(-1);
    if (state.stop || !active?.dispatched || active.checked || hash(active.proposal) !== hash(proposal)) throw new OrganizerBudgetError("unsettled");
    owner.authorizeRepair(proposal);
  }));
  const observed = await owner.observeRepair(proposal);
  if (observed.state === "pending" || observed.state === "unknown") return { outcome: observed.state, repairId } as const;
  if (observed.state === "stopped") return stop(observed.reason);
  if (observed.state !== "checked" || !owner.verifyRepair(proposal, observed)) throw new OrganizerBudgetError("unsettled");
  const candidate = Object.freeze({ ...observed.candidate });
  const basis = { schemaVersion: "pa-organizer-paired-review/v1" as const, subjectSha256: owner.subjectSha256, selectionSha256: selected.selectionSha256, repairId, candidate };
  const review = Object.freeze({ ...basis, intentSha256: hash(basis) });
  let firstReview: boolean;
  try {
    firstReview = owner.locked((budget, scope) => {
      budget.record(scope, { kind: "repair-candidate", repairId, candidate });
      return !budget.record(scope, { kind: "paired-review", repairId, intentSha256: review.intentSha256 }).replayed;
    });
  } catch (error) {
    if (error instanceof OrganizerBudgetError && error.code === "no-progress") return stop(error.code);
    throw error;
  }
  if (firstReview) await owner.dispatchReview(review, () => owner.locked(budget => {
    assertSelection();
    const state = budget.status(), active = state.cycles.at(-1);
    if (state.stop || active?.reviewIntent !== review.intentSha256 || !owner.verifyRepair(proposal, observed)) throw new OrganizerBudgetError("unsettled");
  }));
  const findings = await owner.observeReview(review);
  if (!findings) return { outcome: "review-pending", repairId } as const;
  assertSelection();
  if (!owner.verifyReview(review, findings)) throw new OrganizerBudgetError("unsettled");
  owner.locked((budget, scope) => budget.record(scope, { kind: "review-observed", review: findings }));
  return { outcome: "review-observed", repairId, review: findings } as const;
}
