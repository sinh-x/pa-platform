import { randomUUID } from "node:crypto";
import { assertNoSensitiveMatch, workflowDigest, workflowObject, type PreparedLockScope, type ProtectedWorkflowStore } from "@pa-platform/pa-core";
import type { BuilderPhaseHandback } from "./builder-phase-checks.js";
import { inspectOrganizerPair } from "./organizer-pair.js";

const digest = (value: unknown) => workflowDigest(JSON.stringify(value));
const fail = (reason: string): never => { throw new Error(reason); };
const sha = /^[0-9a-f]{64}$/;

export interface OrganizerReviewIntent {
  readonly schemaVersion: "pa-organizer-review-intent/v1";
  readonly intentId: string;
  readonly organizerDeploymentId: string;
  readonly ticket: string;
  readonly runId: string;
  readonly subjectSha256: string;
  readonly candidateSha: string;
  readonly sealSha256: string;
  readonly headPublicationSha256: string;
  readonly selectionSha256: string;
  readonly requirements: NonNullable<BuilderPhaseHandback["requirements"]>;
  readonly uat: NonNullable<BuilderPhaseHandback["uat"]>;
  readonly criteria: readonly string[];
}
export interface OrganizerReviewFindings {
  readonly schemaVersion: "pa-organizer-review-findings/v1";
  readonly team: "reviewer";
  readonly mode: "auto";
  readonly reviewerDeploymentId: string;
  readonly intentSha256: string;
  readonly candidateSha: string;
  readonly subjectSha256: string;
  readonly goalObservation: string;
  readonly observations: readonly { readonly criterion: string; readonly outcome: "matches" | "deviates" | "unverified"; readonly finding: string }[];
}
export type OrganizerReviewObservation = { readonly state: "pending" | "unknown" }
  | { readonly state: "completed"; readonly findings: OrganizerReviewFindings; readonly evidenceSha256: string };

/** Private config-selected Reviewer owner. Must own independent read-only
 * reservation, actual process/terminal observations, and exact evidence
 * validation. Not a caller port or a path to the legacy requirements reviewer. */
export interface SelectedOrganizerReviewOwner {
  readonly team: "reviewer";
  readonly mode: "auto";
  selection(): string;
  pairBytes(): Uint8Array;
  start(intent: OrganizerReviewIntent, reread: () => void): Promise<void>;
  observe(intent: OrganizerReviewIntent): Promise<OrganizerReviewObservation>;
  verify(intent: OrganizerReviewIntent, observation: Extract<OrganizerReviewObservation, { state: "completed" }>): boolean;
}

export interface OrganizerReviewIntake {
  readonly store: ProtectedWorkflowStore;
  readonly ticket: string;
  readonly runId: string;
  readonly criteria: readonly string[];
  /** Reread original immutable seal, actual roster/input bytes and authority
   * under capacity/execution locks. No user-supplied seal or passed flag. */
  verified<T>(use: (seal: BuilderPhaseHandback, publicationSha256: string, scope: PreparedLockScope) => T): T;
  chargeInitialReview(scope: PreparedLockScope, intent: OrganizerReviewIntent, seal: BuilderPhaseHandback): void;
  observeInitialReview(scope: PreparedLockScope, intent: OrganizerReviewIntent, seal: BuilderPhaseHandback, findings: OrganizerReviewFindings): void;
}

function verifiedFindings(intent: OrganizerReviewIntent, observation: Extract<OrganizerReviewObservation, { state: "completed" }>): OrganizerReviewFindings {
  const row = workflowObject(observation.findings, ["schemaVersion", "team", "mode", "reviewerDeploymentId", "intentSha256", "candidateSha", "subjectSha256", "goalObservation", "observations"]);
  if (row.schemaVersion !== "pa-organizer-review-findings/v1" || row.team !== "reviewer" || row.mode !== "auto"
    || typeof row.reviewerDeploymentId !== "string" || !/^d-[0-9a-f]{6}$/.test(row.reviewerDeploymentId) || row.reviewerDeploymentId === intent.organizerDeploymentId
    || row.intentSha256 !== digest(intent) || row.candidateSha !== intent.candidateSha || row.subjectSha256 !== intent.subjectSha256
    || !sha.test(observation.evidenceSha256) || !Array.isArray(row.observations) || row.observations.length !== intent.criteria.length) return fail("ORGANIZER_REVIEW_RESULT_UNPROVEN");
  const bounded = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 2000 && value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
  if (!bounded(row.goalObservation)) return fail("ORGANIZER_REVIEW_RESULT_UNPROVEN");
  for (const [index, value] of row.observations.entries()) {
    const entry = workflowObject(value, ["criterion", "outcome", "finding"]);
    if (entry.criterion !== intent.criteria[index] || !["matches", "deviates", "unverified"].includes(String(entry.outcome)) || !bounded(entry.finding)) return fail("ORGANIZER_REVIEW_RESULT_UNPROVEN");
  }
  assertNoSensitiveMatch("content", JSON.stringify(row));
  return observation.findings;
}

/** Issue one original initial-Review intent. After uncertainty only observe or
 * reaffirm that exact intent. A missing response never creates another spawn. */
export async function runOrganizerReview(intake: OrganizerReviewIntake, owner: SelectedOrganizerReviewOwner) {
  if (owner.team !== "reviewer" || owner.mode !== "auto") return fail("ORGANIZER_REVIEW_OWNER_UNAVAILABLE");
  const inspect = () => inspectOrganizerPair(owner.pairBytes(), owner.selection());
  const selected = inspect();
  if (!selected.compatible) return fail("ORGANIZER_REVIEW_OWNER_UNAVAILABLE");
  const selectionSha256 = selected.selectionSha256;
  const sameSelection = () => { const current = inspect(); return current.compatible && current.selectionSha256 === selectionSha256; };
  const { name, fresh, intent } = intake.verified((seal, publication, scope) => {
    if (!seal.organizerTrace || !seal.requirements || !seal.uat || seal.organizerTrace.ticket !== intake.ticket || !sha.test(publication)
      || !intake.criteria.length || new Set(intake.criteria).size !== intake.criteria.length) return fail("ORGANIZER_REVIEW_SEAL_UNPROVEN");
    const name = digest(["organizer-initial-review/v1", seal.deploymentId, intake.runId]);
    const names = intake.store.records(), fresh = !names.includes(`${name}.intent.json`);
    if (fresh && names.includes(`${name}.1.json`)) return fail("ORGANIZER_REVIEW_INTENT_UNPROVEN");
    const existing = fresh ? null : intake.store.read(`${name}.intent.json`) as OrganizerReviewIntent;
    const intent: OrganizerReviewIntent = Object.freeze({ schemaVersion: "pa-organizer-review-intent/v1", intentId: existing?.intentId ?? randomUUID(),
      organizerDeploymentId: seal.deploymentId, ticket: intake.ticket, runId: intake.runId, subjectSha256: seal.subjectSha256, candidateSha: seal.candidateSha,
      sealSha256: seal.recordSha256, headPublicationSha256: publication, selectionSha256,
      requirements: seal.requirements, uat: seal.uat, criteria: Object.freeze([...intake.criteria]) });
    if (existing && digest(existing) !== digest(intent)) return fail("ORGANIZER_REVIEW_INTENT_CONFLICT");
    if (fresh && intake.store.publish(scope, `${name}.intent.json`, intent) !== "published") return fail("ORGANIZER_REVIEW_INTENT_CONFLICT");
    intake.chargeInitialReview(scope, intent, seal);
    return { name, fresh, intent };
  });
  const reread = () => intake.verified((seal, publication) => {
    if (seal.recordSha256 !== intent.sealSha256 || publication !== intent.headPublicationSha256 || !sameSelection()
      || digest(intake.store.read(`${name}.intent.json`)) !== digest(intent)) return fail("ORGANIZER_REVIEW_INTENT_CONFLICT");
  });
  if (fresh) { reread(); await owner.start(intent, reread); }
  const observation = await owner.observe(intent);
  if (observation.state !== "completed") return { outcome: observation.state, replayed: !fresh, intentId: intent.intentId } as const;
  const findings = verifiedFindings(intent, observation);
  if (!owner.verify(intent, observation)) return fail("ORGANIZER_REVIEW_RESULT_UNPROVEN");
  return intake.verified((seal, publication, scope) => {
    if (seal.recordSha256 !== intent.sealSha256 || publication !== intent.headPublicationSha256 || !sameSelection()
      || digest(intake.store.read(`${name}.intent.json`)) !== digest(intent)) return fail("ORGANIZER_REVIEW_INTENT_CONFLICT");
    intake.store.publish(scope, `${name}.1.json`, { intentSha256: digest(intent), evidenceSha256: observation.evidenceSha256, findings });
    intake.observeInitialReview(scope, intent, seal, findings);
    return { outcome: "review-observed", replayed: !fresh, intentId: intent.intentId, findings } as const;
  });
}
