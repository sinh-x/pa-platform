import { randomUUID } from "node:crypto";
import type { TemplateHost } from "../templates/service.js";
import { readWorkflowEvidence } from "./evidence.js";
import { produceWorkflowSubject } from "./producer.js";
import { RegistryWorkflowJournal, type WorkflowJournalEntry } from "../registry/workflows.js";
import { array, digest, evidenceRef, ID, integer, workflowTicket, literal, object, oneOf, PACKAGE_PERMISSIONS, parseReviewBundle, reject, reviewBundleTemplateId, JsonWorkflowError, SHA256, strictJson, STEP_OUTCOMES, text, unique, type EvidenceRef, type PackagePermission, type ReviewBundle, type StepOutcome, type WorkflowDefinition } from "./contracts.js";
import { evaluatePredicate, parseWorkflowDefinition } from "./definition.js";
import { workflowBundleSchema } from "./operations.js";
import { preflightWorkflow, preflightPinnedWorkflow, projectExecutionPrerequisites, type WorkflowObservations, type WorkflowPreflight } from "./preflight.js";
import { documentRevisionEligibility, subjectRevisionReason, type WorkflowAttempt } from "./revisions.js";
import { selectNewWorkflow, type WorkflowSelection } from "./selected.js";
import { parseWorkflowResources, validateWorkflowResources, requireWorkflowResources, retainedTemplateHost, type CapturedWorkflowResources, type WorkflowResources } from "./resources.js";

export interface WorkflowCaller { deploymentId: string; repoKey: string; repoRoot: string; ticket: string; team: string; mode: string; identitySha256: string }
export interface WorkflowDecision {
  schemaVersion: "pa-decision/v1"; decisionId: string; kind: "package"; runId: string; stepId: string;
  subjectRef: string; subjectSha256: string; outcome: "approved" | "rejected" | "changes-requested" | "cancelled";
  permissions: PackagePermission[]; captureEvidenceRef: EvidenceRef; principal: string; issuedAt: string;
}
export interface EffectIntent { intentId: string; runId: string; stepId: string; owner: string; decisionId: string; subjectSha256: string }
export type EffectObservation = { state: "absent" } | { state: "pending" } | { state: "unknown" | "conflict" } | { state: "proven"; outcome: StepOutcome; evidence: EvidenceRef[] };
/** Existing service implements admission AND idempotency/reconciliation. Declaration metadata cannot supply these ports. */
export interface WorkflowEffectOwner {
  admit(caller: WorkflowCaller, subject: ReviewBundle, intent: EffectIntent): void;
  observe(intent: EffectIntent): Promise<EffectObservation>;
  execute(intent: EffectIntent): Promise<EffectObservation>;
  verify(intent: EffectIntent, observation: EffectObservation): boolean;
  /** Existing owner may serialize final verification and registry settlement
   * with its effect boundary. Holding a lock is not source/custody authority. */
  settle?<T>(intent: EffectIntent, action: () => T): T;
}
export interface WorkflowHost {
  authenticate(): WorkflowCaller;
  observations(): WorkflowObservations;
  /** Native selected-source owner only; not a public receipt/hash import. */
  resources?(selection: WorkflowSelection, subject: ReviewBundle, caller: WorkflowCaller): CapturedWorkflowResources;
  capture(request: { action: "package" | "revoke" | "recover" | "adopt"; runId: string; revision: number; subject: ReviewBundle; subjectSha256: string; decisionId?: string; resources?: WorkflowResources; succession?: { previous: WorkflowCaller; current: WorkflowCaller; purpose: "cancelled-review" | "queue-reconcile" | "document-continuation"; queueIntent?: EffectIntent } }): Promise<{ outcome: WorkflowDecision["outcome"]; principal: string; evidence: EvidenceRef }>;
  owners: ReadonlyMap<string, WorkflowEffectOwner>;
  /** Runtime-authenticated registry/process continuation only; never a public flag. */
  continues?(original: WorkflowCaller, current: WorkflowCaller): boolean;
  /** Native registry AND historical process-incarnation proof; absence/uncertainty rejects. */
  assertInactive?(owner: WorkflowCaller): void;
  /** Read-only existing custody/materialization owners. No acquisition, release or execution grant. */
  assertDocumentContinuation?(state: WorkflowState, subject: ReviewBundle, requireUnmaterialized: boolean): void;
  now(): string;
}
export interface WorkflowState {
  runId: string; revision: number; definition: WorkflowDefinition; subject: ReviewBundle; subjectSha256: string;
  configRevision: string; resources?: WorkflowResources; caller: WorkflowCaller; coordinator?: WorkflowCaller; coordinatorQueueOnly?: boolean; coordinatorDocumentOnly?: boolean; coordinatorDocumentSubjectSha256?: string; decisions: WorkflowDecision[]; revoked: string[];
  outcomes: Record<string, StepOutcome>; pending: EffectIntent[]; attempts: WorkflowAttempt[];
}
function parseCaller(value: unknown): WorkflowCaller {
  const r = object(value, ["deploymentId", "repoKey", "repoRoot", "ticket", "team", "mode", "identitySha256"]);
  return { deploymentId: text(r.deploymentId, /^d-[a-f0-9]{6}$/), repoKey: text(r.repoKey, ID), repoRoot: text(r.repoRoot), ticket: workflowTicket(r.ticket),
    team: text(r.team, ID), mode: text(r.mode, ID), identitySha256: text(r.identitySha256, SHA256) };
}
function parseDecision(value: unknown): WorkflowDecision {
  const r = object(value, ["schemaVersion", "decisionId", "kind", "runId", "stepId", "subjectRef", "subjectSha256", "outcome", "permissions", "captureEvidenceRef", "principal", "issuedAt"]);
  const issuedAt = text(r.issuedAt); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(issuedAt) || !Number.isFinite(Date.parse(issuedAt))) reject();
  return { schemaVersion: literal(r.schemaVersion, "pa-decision/v1"), decisionId: text(r.decisionId, ID), kind: literal(r.kind, "package"), runId: text(r.runId, ID), stepId: text(r.stepId, ID),
    subjectRef: text(r.subjectRef, ID), subjectSha256: text(r.subjectSha256, SHA256), outcome: oneOf(r.outcome, STEP_OUTCOMES.decision),
    permissions: unique(array(r.permissions, p => oneOf(p, PACKAGE_PERMISSIONS))), captureEvidenceRef: evidenceRef(r.captureEvidenceRef), principal: text(r.principal), issuedAt };
}
function parseIntent(value: unknown): EffectIntent {
  const r = object(value, ["intentId", "runId", "stepId", "owner", "decisionId", "subjectSha256"]);
  return { intentId: text(r.intentId, ID), runId: text(r.runId, ID), stepId: text(r.stepId, ID), owner: text(r.owner, ID), decisionId: text(r.decisionId, ID), subjectSha256: text(r.subjectSha256, SHA256) };
}
function context(state: WorkflowState): Record<string, string> {
  return { "repository.key": state.subject.repository.key, ticket: state.subject.ticket, "route.team": state.subject.route.team, "route.mode": state.subject.route.mode, "handoff.type": state.subject.handoff.type, runtime: "pi" };
}
export function eligibleSteps(state: WorkflowState): string[] {
  return state.definition.steps.filter(s => state.outcomes[s.id] === undefined && !state.pending.some(i => i.stepId === s.id)
    && evaluatePredicate(s.when, context(state)) && s.dependsOn.every(d => d.outcome !== "unknown" && state.outcomes[d.stepId] === d.outcome
      && state.definition.steps.find(producer => producer.id === d.stepId)?.transitions[d.outcome] === s.id)).map(s => s.id);
}
/** Pure replay validates every event's discriminated grammar and semantic predecessor. No exported JSON is accepted as state. */
export function replayWorkflow(journal: RegistryWorkflowJournal, runId: string, entries = journal.read(runId)): WorkflowState {
  const first = entries[0]; if (!first || first.event.type !== "admitted") reject("WORKFLOW_UNCERTAIN");
  const a = object(first.event.data, ["definitionSha256", "subjectSha256", "configRevision", "caller"], ["producerSha256", "resourcesSha256"]);
  let subjectSha256 = text(a.subjectSha256, SHA256); const definitionSha256 = text(a.definitionSha256, SHA256);
  const definition = parseWorkflowDefinition(journal.snapshot(definitionSha256));
  const subjectSchema = workflowBundleSchema(definition);
  let subject = parseReviewBundle(journal.snapshot(subjectSha256), subjectSchema);
  if (subject.workflow.sha256 !== definitionSha256 || subject.workflow.id !== definition.workflowId || subject.workflow.version !== definition.version) reject("WORKFLOW_UNCERTAIN");
  const state: WorkflowState = { runId, revision: 1, definition, subject, subjectSha256, configRevision: text(a.configRevision, /^[a-f0-9]{40}$/), caller: parseCaller(a.caller), decisions: [], revoked: [], outcomes: Object.create(null) as Record<string, StepOutcome>, pending: [], attempts: [] };
  state.attempts.push({ attemptId: `attempt-${runId}`, predecessor: null, subjectRef: subject.subjectId, subjectSha256, revision: 1, reason: "initial", outcomes: state.outcomes });
  assertSubjectCaller(state, state.caller, false);
  if (a.resourcesSha256 !== undefined) {
    const resources = parseWorkflowResources(journal.snapshot(text(a.resourcesSha256, SHA256)));
    if (resources.configRevision !== state.configRevision || !resources.routes.some(route => route.team === state.caller.team && route.mode === state.caller.mode)) reject("WORKFLOW_UNCERTAIN");
    validateWorkflowResources(resources, sha => journal.snapshot(sha), state.subject); state.resources = resources;
  }
  if (a.producerSha256 !== undefined) verifyRetainedProducer(journal, state, a.producerSha256);
  else if (subject.report) reject("WORKFLOW_UNCERTAIN");
  for (const entry of entries.slice(1)) {
    const { type, data } = entry.event;
    if (type === "subject-revised") {
      const r = object(data, ["previousSubjectSha256", "subjectSha256", "previousAttemptId", "attemptId", "reason"], ["producerSha256"]);
      const next = parseReviewBundle(journal.snapshot(text(r.subjectSha256, SHA256)), subjectSchema);
      const previous = state.attempts.at(-1)!;
      if (r.previousSubjectSha256 !== subjectSha256 || r.previousAttemptId !== previous.attemptId || subjectRevisionReason(state, next) !== r.reason) reject("WORKFLOW_UNCERTAIN");
      const attemptId = text(r.attemptId, ID);
      if (state.attempts.some(attempt => attempt.attemptId === attemptId)) reject("WORKFLOW_UNCERTAIN");
      subject = next; subjectSha256 = text(r.subjectSha256, SHA256);
      state.subject = subject; state.subjectSha256 = subjectSha256; state.outcomes = Object.create(null) as Record<string, StepOutcome>;
      state.attempts.push({ attemptId, predecessor: previous.attemptId, subjectRef: subject.subjectId, subjectSha256, revision: entry.revision, reason: oneOf(r.reason, ["changes-requested", "material-amendment", "document-revision"]), outcomes: state.outcomes });
      readWorkflowEvidence(subject, ref => journal.snapshot(ref.sha256));
      if (r.producerSha256 !== undefined) verifyRetainedProducer(journal, state, r.producerSha256);
      else if (subject.report) reject("WORKFLOW_UNCERTAIN");
    } else if (type === "coordinator-adopted") {
      const r = object(data, ["previous", "current", "subjectSha256", "resourcesSha256", "captureEvidenceRef", "principal"], ["purpose"]);
      const previous = parseCaller(r.previous), current = parseCaller(r.current);
      const purpose = r.purpose === undefined ? legacyCoordinatorAdoptionPurpose(state) : oneOf(r.purpose, ["document-continuation"]);
      if (!purpose || (r.purpose !== undefined && coordinatorAdoptionPurpose(state) !== purpose)
        || JSON.stringify(previous) !== JSON.stringify(workflowCoordinator(state))
        || current.deploymentId === previous.deploymentId || current.team !== previous.team || current.mode !== previous.mode
        || r.subjectSha256 !== state.subjectSha256 || r.resourcesSha256 !== digest(JSON.stringify(requireWorkflowResources(state)))) reject("WORKFLOW_UNCERTAIN");
      assertSubjectCaller(state, current, false); evidenceRef(r.captureEvidenceRef); text(r.principal);
      state.coordinatorQueueOnly = purpose === "queue-reconcile";
      state.coordinatorDocumentOnly = purpose === "document-continuation";
      state.coordinatorDocumentSubjectSha256 = purpose === "document-continuation" ? state.subjectSha256 : undefined;
      state.coordinator = current;
    } else if (type === "decision" || type === "decision-recovered") {
      const r = object(data, type === "decision" ? ["record"] : ["record", "cancelledDecisionId"]); const d = parseDecision(r.record);
      const step = definition.steps.find(s => s.id === d.stepId);
      const cancelled = type === "decision-recovered" ? recoverableCancelledDecision(state) : null;
      if (type === "decision-recovered" && (!cancelled || r.cancelledDecisionId !== cancelled.decisionId || d.stepId !== cancelled.stepId)) reject("WORKFLOW_UNCERTAIN");
      if (d.runId !== runId || d.subjectSha256 !== subjectSha256 || d.subjectRef !== subject.subjectId || !step || step.kind !== "decision" || (type === "decision" && !eligibleSteps(state).includes(step.id))
        || state.decisions.some(old => old.decisionId === d.decisionId || old.captureEvidenceRef.ref === d.captureEvidenceRef.ref)
        || (d.outcome === "approved" ? d.permissions.length !== subject.requestedPermissions.length || subject.requestedPermissions.some(p => !d.permissions.includes(p)) : d.permissions.length !== 0)) reject("WORKFLOW_UNCERTAIN");
      state.decisions.push(d); state.outcomes[d.stepId] = d.outcome;
    } else if (type === "revocation") {
      const r = object(data, ["decisionId", "captureEvidenceRef", "principal"]); const id = text(r.decisionId, ID); evidenceRef(r.captureEvidenceRef); text(r.principal);
      if (!state.decisions.some(d => d.decisionId === id) || state.revoked.includes(id)) reject("WORKFLOW_UNCERTAIN");
      state.revoked.push(id);
    } else if (type === "intent") {
      const r = object(data, ["intent"]); const intent = parseIntent(r.intent);
      const step = definition.steps.find(s => s.id === intent.stepId);
      if (!step || step.kind === "decision" || intent.runId !== runId || intent.subjectSha256 !== subjectSha256 || intent.owner !== step.owner || !eligibleSteps(state).includes(step.id)) reject("WORKFLOW_UNCERTAIN");
      if (!coordinatorOperationAllowed(state, step.operation.id)) reject("WORKFLOW_UNCERTAIN");
      requireDecision(state, intent.decisionId, step.authorization); state.pending.push(intent);
    } else if (type === "reconcile") {
      const r = object(data, ["intentId"]); if (!state.pending.some(i => i.intentId === text(r.intentId, ID))) reject("WORKFLOW_UNCERTAIN");
    } else if (type === "result") {
      const r = object(data, ["intentId", "outcome", "evidence"]); const intentId = text(r.intentId, ID);
      const intent = state.pending.find(i => i.intentId === intentId); if (!intent) reject("WORKFLOW_UNCERTAIN");
      const step = definition.steps.find(s => s.id === intent.stepId)!;
      const outcome = oneOf(r.outcome, STEP_OUTCOMES[step.kind]); const refs = array(r.evidence, evidenceRef); if (!refs.length) reject("WORKFLOW_UNCERTAIN");
      state.outcomes[step.id] = outcome; state.pending = state.pending.filter(i => i.intentId !== intentId);
    } else reject("WORKFLOW_UNCERTAIN");
    state.revision = entry.revision;
  }
  return state;
}
export function workflowCoordinator(state: WorkflowState): WorkflowCaller { return state.coordinator ?? state.caller; }
function legacyCoordinatorAdoptionPurpose(state: WorkflowState): "cancelled-review" | "queue-reconcile" | null {
  if (!state.coordinatorDocumentOnly && recoverableCancelledDecision(state)) return "cancelled-review";
  return state.resources && state.pending.length === 1 && state.pending.every(intent => {
    const step = state.definition.steps.find(s => s.id === intent.stepId);
    return step?.operation.id === "ticket.queue" && state.decisions.some(d => d.decisionId === intent.decisionId
      && d.subjectSha256 === state.subjectSha256 && d.outcome === "approved" && !state.revoked.includes(d.decisionId));
  }) ? "queue-reconcile" : null;
}
/** Adoption cannot transfer execution custody or renew a package grant. Old adoption events keep their original scopes. */
export function coordinatorAdoptionPurpose(state: WorkflowState): "cancelled-review" | "queue-reconcile" | "document-continuation" | null {
  const legacy = legacyCoordinatorAdoptionPurpose(state);
  if (legacy) return legacy;
  const latest = state.decisions.filter(d => d.subjectSha256 === state.subjectSha256).at(-1);
  if (!latest || state.revoked.includes(latest.decisionId)) return null;
  if (!state.coordinatorQueueOnly && (documentRevisionEligibility(state).structurallyAvailable || (state.coordinatorDocumentOnly && recoverableCancelledDecision(state)))
    && !state.definition.steps.some(step => step.effects.some(effect => ["source.scoped", "check.scoped", "git.local"].includes(effect)) && state.outcomes[step.id] !== undefined)) return "document-continuation";
  return null;
}
export function coordinatorAdoptionEligible(state: WorkflowState): boolean { return coordinatorAdoptionPurpose(state) !== null; }
/** A document successor cannot execute source/check work or queue the adopted
 * package. A NEW revised subject's exact approval may separately authorize queueing. */
export function coordinatorOperationAllowed(state: WorkflowState, operation: string): boolean {
  return !state.coordinatorDocumentOnly || operation === "publication.pair"
    || (operation === "ticket.queue" && state.subjectSha256 !== state.coordinatorDocumentSubjectSha256);
}
function assertSubjectCaller(state: WorkflowState, caller: WorkflowCaller, exactIdentity = true, continues?: WorkflowHost["continues"]): void {
  const coordinator = workflowCoordinator(state);
  if (caller.repoKey !== state.subject.repository.key || caller.repoRoot !== state.subject.repository.root || caller.ticket !== state.subject.ticket
    || (exactIdentity && (caller.team !== coordinator.team || caller.mode !== coordinator.mode
      || ((caller.deploymentId !== coordinator.deploymentId || caller.identitySha256 !== coordinator.identitySha256) && !continues?.(coordinator, caller))))) reject("WORKFLOW_AUTHORITY");
}
function verifyRetainedProducer(journal: RegistryWorkflowJournal, state: WorkflowState, producerSha256: unknown): void {
  const p = object(strictJson(journal.snapshot(text(producerSha256, SHA256))), ["schemaVersion", "unsigned", "requestSha256", "producer"]);
  literal(p.schemaVersion, "pa-workflow-producer-provenance/v1"); text(p.requestSha256, SHA256);
  const producer = p.producer as Record<string, unknown>;
  if (p.unsigned !== true || producer?.candidateSha256 !== state.subjectSha256 || producer.configRevision !== state.configRevision || producer.consumerContract !== state.subject.schemaVersion || (state.subject.report && producer.templateId !== reviewBundleTemplateId(state.subject.schemaVersion)) || (state.resources && producer.registrySha256 !== state.resources.registrySha256)) reject("WORKFLOW_UNCERTAIN");
  readWorkflowEvidence(state.subject, ref => journal.snapshot(ref.sha256));
}
/** Only the current cancelled package decision before any effect can be retried.
 * A recovery replaces no history or subject and is never structurally eligible
 * as an ordinary capture. Bounded retries require a new native operator gesture.
 */
export function recoverableCancelledDecision(state: WorkflowState): WorkflowDecision | null {
  const decisions = state.decisions.filter(d => d.subjectSha256 === state.subjectSha256);
  const latest = decisions.at(-1);
  if (!state.resources || state.pending.length || decisions.length >= 16 || !latest || latest.outcome !== "cancelled" || state.revoked.includes(latest.decisionId)
    || state.outcomes[latest.stepId] !== "cancelled" || Object.keys(state.outcomes).some(id => id !== latest.stepId)) return null;
  const step = state.definition.steps.find(s => s.id === latest.stepId);
  return step?.kind === "decision" && evaluatePredicate(step.when, context(state)) ? latest : null;
}

export function requireDecision(state: WorkflowState, id: string, permissions: readonly PackagePermission[]): WorkflowDecision {
  const decision = state.decisions.find(d => d.decisionId === id);
  if (!decision || decision.outcome !== "approved" || decision.subjectSha256 !== state.subjectSha256 || state.revoked.includes(id)
    || permissions.some(p => !decision.permissions.includes(p))) reject("WORKFLOW_AUTHORITY");
  return decision;
}
function requiresProjectCommands(step: WorkflowDefinition["steps"][number]): boolean {
  return step.effects.some(effect => effect === "source.scoped" || effect === "check.scoped" || effect === "git.local");
}
export function workflowPackageReview(state: WorkflowState) {
  const decision = state.decisions.filter(d => d.subjectSha256 === state.subjectSha256).at(-1);
  const cancelled = recoverableCancelledDecision(state);
  const outcome = decision ? state.revoked.includes(decision.decisionId) ? "revoked" : decision.outcome : "not-captured";
  const recovery = outcome === "cancelled" ? cancelled ? {
    available: true, correctionOwner: "operator", nextAction: "Ask the operator explicitly through pa_decision recover in the authenticated foreground requirements coordinator or supported continuation. A fresh same-role session must first request native adoption with inactive-owner proof and operator consent; never auto-retry.",
    request: { action: "recover", revision: state.revision, decisionId: cancelled.decisionId, subjectSha256: state.subjectSha256 },
  } : { available: false, correctionOwner: "workflow-owner", nextAction: "Cancellation retained. Recovery bounds/resources/state do not permit recapture; preserve history and ask the workflow owner. Do not create a duplicate run or fabricate a subject revision." } : null;
  return { outcome, decisionId: decision?.decisionId ?? null, approved: outcome === "approved", recovery };
}

export function projectWorkflowNext(state: WorkflowState, operations: ReadonlySet<string>, observations?: Pick<WorkflowObservations, "projectProfile">) {
  const blocked: { stepId: string; code: "WORKFLOW_AUTHORITY" | "WORKFLOW_CAPABILITY" | "WORKFLOW_SOURCE" }[] = [];
  const eligible = eligibleSteps(state).filter(id => {
    const step = state.definition.steps.find(s => s.id === id)!;
    if (!state.resources) { blocked.push({ stepId: id, code: "WORKFLOW_SOURCE" }); return false; }
    if (step.kind === "decision") return true;
    if (!coordinatorOperationAllowed(state, step.operation.id)) { blocked.push({ stepId: id, code: "WORKFLOW_AUTHORITY" }); return false; }
    if (!state.decisions.some(d => d.subjectSha256 === state.subjectSha256 && d.outcome === "approved" && !state.revoked.includes(d.decisionId) && step.authorization.every(p => d.permissions.includes(p)))) {
      blocked.push({ stepId: id, code: "WORKFLOW_AUTHORITY" }); return false;
    }
    if (!operations.has(step.operation.id) || (requiresProjectCommands(step) && observations?.projectProfile !== "supported")) { blocked.push({ stepId: id, code: "WORKFLOW_CAPABILITY" }); return false; }
    return true;
  });
  const packageReview = workflowPackageReview(state);
  if (packageReview.outcome === "cancelled") {
    const decision = state.decisions.find(d => d.decisionId === packageReview.decisionId)!;
    blocked.push({ stepId: decision.stepId, code: "WORKFLOW_AUTHORITY" });
  }
  return { runId: state.runId, revision: state.revision, eligible, reconcile: state.pending, blocked, packageReview, documentRevision: documentRevisionEligibility(state),
    ...(packageReview.recovery ? { nextAction: packageReview.recovery.nextAction, nextOwner: packageReview.recovery.correctionOwner } : {}) };
}
function requireStaticCompatibility(report: WorkflowPreflight): void {
  if (report.status === "static-compatible") return;
  const blocked = report.gates.find(g => g.outcome === "blocked");
  if (!blocked || blocked.code === "WORKFLOW_STATIC_COMPATIBLE" || blocked.code === "WORKFLOW_LIVE_DEFERRED") throw new JsonWorkflowError("WORKFLOW_CAPABILITY", "preflight", "runtime-owner");
  throw new JsonWorkflowError(blocked.code, blocked.gateId, blocked.correctionOwner);
}
export class JsonWorkflowService {
  constructor(private readonly journal: RegistryWorkflowJournal, private readonly host: WorkflowHost) {}
  status(runId: string): WorkflowState { return replayWorkflow(this.journal, runId); }
  private caller(state: WorkflowState, queueSettlement = false): WorkflowCaller {
    if (state.coordinatorQueueOnly && !queueSettlement) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "adopted-queue-intent-only", "coordinator-owner");
    const caller = parseCaller(this.host.authenticate()); assertSubjectCaller(state, caller, true, this.host.continues); return caller;
  }
  private documentBoundary(state: WorkflowState, subject: ReviewBundle, requireUnmaterialized: boolean): void {
    if (!this.host.assertDocumentContinuation && (requireUnmaterialized || state.coordinatorDocumentOnly)) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", "document-custody-proof", "custody-owner");
    this.host.assertDocumentContinuation?.(state, subject, requireUnmaterialized);
  }
  next(runId: string): ReturnType<typeof projectWorkflowNext> {
    return projectWorkflowNext(this.status(runId), new Set(this.host.owners.keys()), this.host.observations());
  }
  admitProduced(selection: WorkflowSelection, request: Uint8Array, templateHost: TemplateHost): WorkflowState {
    const caller = parseCaller(this.host.authenticate());
    if (!this.host.resources) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", "selected-resource-closure", "runtime-owner");
    const produced = produceWorkflowSubject(selection, request, { ...templateHost, team: caller.team, mode: caller.mode });
    return this.admitInternal(selection, produced.raw, produced.provenance, caller);
  }
  /** Trusted-host seam for non-template internal fixtures; not a public raw-subject import. */
  admit(selection: WorkflowSelection, rawSubject: Uint8Array): WorkflowState {
    return this.admitInternal(selection, rawSubject);
  }
  private admitInternal(selection: WorkflowSelection, rawSubject: Uint8Array, provenance?: Uint8Array, originalCaller?: WorkflowCaller): WorkflowState {
    const caller = parseCaller(this.host.authenticate()); const subject = parseReviewBundle(rawSubject);
    if (subject.report && !provenance) reject("WORKFLOW_SOURCE");
    if (originalCaller && JSON.stringify(caller) !== JSON.stringify(originalCaller)) reject("WORKFLOW_AUTHORITY");
    const selected = selectNewWorkflow(selection, caller.team, caller.mode);
    const report = preflightWorkflow(selection, caller.team, caller.mode, this.host.observations(), subject);
    requireStaticCompatibility(report);
    const runId = `wf-${randomUUID()}`;
    const state = { subject, caller } as WorkflowState; assertSubjectCaller(state, caller, false);
    const evidence = readWorkflowEvidence(subject, this.host.observations().readEvidence);
    const resources = this.host.resources?.(selection, subject, caller);
    if (resources) {
      const manifest = parseWorkflowResources(resources.manifest);
      if (manifest.configRoot !== selection.configRoot || manifest.configRevision !== selection.configRevision || !manifest.routes.some(route => route.team === caller.team && route.mode === caller.mode)) reject("WORKFLOW_SOURCE");
      validateWorkflowResources(manifest, sha => resources.files.find(file => file.sha256 === sha)?.raw ?? reject("WORKFLOW_SOURCE"), subject);
    }
    this.journal.append(runId, 0, () => {
      resources?.assertCurrent();
      if (JSON.stringify(parseCaller(this.host.authenticate())) !== JSON.stringify(caller)) reject("WORKFLOW_AUTHORITY");
      // All new-run admissions serialize through the existing SQLite owner too.
      if (this.journal.runs(caller.repoKey, caller.ticket).length) reject("WORKFLOW_CONFLICT");
      return { eventId: `event-${randomUUID()}`, type: "admitted", data: { definitionSha256: selected.sha256, subjectSha256: digest(rawSubject), configRevision: selected.configRevision, caller, ...(provenance ? { producerSha256: digest(provenance) } : {}), ...(resources ? { resourcesSha256: digest(resources.manifest) } : {}) } };
    }, [selected.raw, rawSubject, ...evidence, ...(provenance ? [provenance] : []), ...(resources ? [resources.manifest, ...resources.files.map(file => file.raw)] : [])]);
    return this.status(runId);
  }
  /** A new linked attempt in the SAME pinned run, never a second lineage or
   * an implicit latest-subject selection. Publication/custody still belong to
   * their existing owners; public JSON cannot supply result/authority fields. */
  reviseProduced(runId: string, expectedRevision: number, selection: WorkflowSelection, request: Uint8Array, templateHost: TemplateHost): WorkflowState {
    const state = this.status(runId); const caller = this.caller(state);
    if (state.revision !== expectedRevision) reject("WORKFLOW_CONFLICT");
    if (selection.configRevision !== state.configRevision) reject("WORKFLOW_SOURCE");
    const produced = produceWorkflowSubject(selection, request, { ...templateHost, ...retainedTemplateHost(this.journal, state), team: caller.team, mode: caller.mode });
    return this.reviseInternal(state, expectedRevision, produced.raw, produced.provenance, caller);
  }
  /** Trusted raw-subject seam for isolated owner tests, never a public import. */
  revise(runId: string, expectedRevision: number, rawSubject: Uint8Array): WorkflowState {
    return this.reviseInternal(this.status(runId), expectedRevision, rawSubject);
  }
  private reviseInternal(state: WorkflowState, expectedRevision: number, rawSubject: Uint8Array, provenance?: Uint8Array, originalCaller?: WorkflowCaller): WorkflowState {
    const caller = this.caller(state);
    if (originalCaller && JSON.stringify(caller) !== JSON.stringify(originalCaller)) reject("WORKFLOW_AUTHORITY");
    if (state.revision !== expectedRevision) reject("WORKFLOW_CONFLICT");
    requireWorkflowResources(state);
    const subject = parseReviewBundle(rawSubject, workflowBundleSchema(state.definition));
    if (subject.report && !provenance) reject("WORKFLOW_SOURCE");
    const reason = subjectRevisionReason(state, subject);
    const unmaterialized = reason === "document-revision" || (state.subject.handoff.type === "fresh" && subject.handoff.type === "fresh");
    this.documentBoundary(state, subject, unmaterialized);
    const report = preflightPinnedWorkflow({ definition: state.definition, sha256: state.subject.workflow.sha256, configRevision: state.configRevision }, this.host.observations(), subject);
    requireStaticCompatibility(report);
    const evidence = readWorkflowEvidence(subject, this.host.observations().readEvidence);
    this.journal.append(state.runId, expectedRevision, entries => {
      const current = replayWorkflow(this.journal, state.runId, entries);
      if (subjectRevisionReason(current, subject) !== reason || JSON.stringify(this.caller(current)) !== JSON.stringify(caller)) reject("WORKFLOW_CONFLICT");
      readWorkflowEvidence(subject, this.host.observations().readEvidence);
      this.documentBoundary(current, subject, unmaterialized);
      return { eventId: `event-${randomUUID()}`, type: "subject-revised", data: { previousSubjectSha256: current.subjectSha256, subjectSha256: digest(rawSubject), previousAttemptId: current.attempts.at(-1)!.attemptId,
        attemptId: `attempt-${randomUUID()}`, reason, ...(provenance ? { producerSha256: digest(provenance) } : {}) } };
    }, [rawSubject, ...evidence, ...(provenance ? [provenance] : [])]);
    return this.status(state.runId);
  }
  async decide(runId: string, expectedRevision: number, stepId: string): Promise<WorkflowDecision> {
    const state = this.status(runId); this.caller(state); requireWorkflowResources(state);
    const step = state.definition.steps.find(s => s.id === stepId);
    if (state.revision !== expectedRevision || !step || step.kind !== "decision" || !eligibleSteps(state).includes(stepId)) reject("WORKFLOW_CONFLICT");
    readWorkflowEvidence(state.subject, this.host.observations().readEvidence);
    const capture = await this.host.capture({ action: "package", runId, revision: expectedRevision, subject: structuredClone(state.subject), subjectSha256: state.subjectSha256, resources: structuredClone(requireWorkflowResources(state)) });
    this.caller(state);
    readWorkflowEvidence(state.subject, this.host.observations().readEvidence);
    const issuedAt = this.host.now();
    const decision = parseDecision({ schemaVersion: "pa-decision/v1", decisionId: `decision-${randomUUID()}`, kind: "package", runId, stepId, subjectRef: state.subject.subjectId, subjectSha256: state.subjectSha256,
      outcome: capture.outcome, permissions: capture.outcome === "approved" ? state.subject.requestedPermissions : [], captureEvidenceRef: capture.evidence, principal: capture.principal, issuedAt });
    this.journal.append(runId, expectedRevision, entries => {
      const current = replayWorkflow(this.journal, runId, entries); this.caller(current);
      if (current.subjectSha256 !== state.subjectSha256 || !eligibleSteps(current).includes(stepId)) reject("WORKFLOW_CONFLICT");
      if (current.subject.report) readWorkflowEvidence(current.subject, this.host.observations().readEvidence);
      return { eventId: `event-${randomUUID()}`, type: "decision", data: { record: decision } };
    });
    return decision;
  }
  async adoptCoordinator(runId: string, expectedRevision: number, subjectSha256: string): Promise<WorkflowState> {
    const state = this.status(runId), current = parseCaller(this.host.authenticate()), previous = workflowCoordinator(state);
    const purpose = coordinatorAdoptionPurpose(state);
    const check = (s: WorkflowState) => {
      assertSubjectCaller(s, current, false);
      if (s.revision !== expectedRevision || s.subjectSha256 !== subjectSha256 || !coordinatorAdoptionEligible(s)
        || JSON.stringify(workflowCoordinator(s)) !== JSON.stringify(previous)) reject("WORKFLOW_CONFLICT");
      if (current.team !== previous.team || current.mode !== previous.mode || current.deploymentId === previous.deploymentId
        || JSON.stringify(parseCaller(this.host.authenticate())) !== JSON.stringify(current)) reject("WORKFLOW_AUTHORITY");
      if (!this.host.assertInactive) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", "coordinator-inactive-proof", "runtime-owner");
      this.host.assertInactive(previous);
      if (purpose === "document-continuation") {
        if (!this.host.assertDocumentContinuation) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", "document-custody-proof", "custody-owner");
        this.host.assertDocumentContinuation(s, s.subject, false);
      }
      readWorkflowEvidence(s.subject, this.host.observations().readEvidence);
    };
    check(state);
    const capture = await this.host.capture({ action: "adopt", runId, revision: expectedRevision, subject: structuredClone(state.subject), subjectSha256,
      resources: structuredClone(requireWorkflowResources(state)), succession: { previous, current, purpose: purpose!,
        ...(state.pending[0] ? { queueIntent: structuredClone(state.pending[0]) } : {}) } });
    check(this.status(runId));
    if (capture.outcome !== "approved") return this.status(runId);
    this.journal.append(runId, expectedRevision, entries => {
      const s = replayWorkflow(this.journal, runId, entries); check(s);
      return { eventId: `event-${randomUUID()}`, type: "coordinator-adopted", data: { previous, current, subjectSha256,
        resourcesSha256: digest(JSON.stringify(requireWorkflowResources(s))), captureEvidenceRef: evidenceRef(capture.evidence), principal: text(capture.principal),
        ...(purpose === "document-continuation" ? { purpose } : {}) } };
    });
    return this.status(runId);
  }
  async recoverCancelled(runId: string, expectedRevision: number, decisionId: string, subjectSha256: string): Promise<WorkflowDecision> {
    const state = this.status(runId), caller = this.caller(state); requireWorkflowResources(state);
    const cancelled = recoverableCancelledDecision(state);
    if (state.revision !== expectedRevision || subjectSha256 !== state.subjectSha256 || !cancelled || cancelled.decisionId !== decisionId) throw new JsonWorkflowError("WORKFLOW_CONFLICT", "cancelled-decision-recovery", "operator");
    readWorkflowEvidence(state.subject, this.host.observations().readEvidence);
    const capture = await this.host.capture({ action: "recover", runId, revision: expectedRevision, decisionId, subject: structuredClone(state.subject), subjectSha256, resources: structuredClone(requireWorkflowResources(state)) });
    if (JSON.stringify(this.caller(state)) !== JSON.stringify(caller)) reject("WORKFLOW_CONFLICT");
    readWorkflowEvidence(state.subject, this.host.observations().readEvidence);
    const decision = parseDecision({ schemaVersion: "pa-decision/v1", decisionId: `decision-${randomUUID()}`, kind: "package", runId, stepId: cancelled.stepId,
      subjectRef: state.subject.subjectId, subjectSha256, outcome: capture.outcome, permissions: capture.outcome === "approved" ? state.subject.requestedPermissions : [], captureEvidenceRef: capture.evidence, principal: capture.principal, issuedAt: this.host.now() });
    this.journal.append(runId, expectedRevision, entries => {
      const current = replayWorkflow(this.journal, runId, entries);
      if (current.subjectSha256 !== subjectSha256 || recoverableCancelledDecision(current)?.decisionId !== decisionId || JSON.stringify(this.caller(current)) !== JSON.stringify(caller)) reject("WORKFLOW_CONFLICT");
      readWorkflowEvidence(current.subject, this.host.observations().readEvidence);
      return { eventId: `event-${randomUUID()}`, type: "decision-recovered", data: { cancelledDecisionId: decisionId, record: decision } };
    });
    return decision;
  }
  async revoke(runId: string, expectedRevision: number, decisionId: string): Promise<WorkflowState> {
    const state = this.status(runId); this.caller(state);
    if (state.revision !== expectedRevision || !state.decisions.some(d => d.decisionId === decisionId) || state.revoked.includes(decisionId)) reject("WORKFLOW_CONFLICT");
    const decision = state.decisions.find(d => d.decisionId === decisionId)!;
    const subject = parseReviewBundle(this.journal.snapshot(decision.subjectSha256));
    const capture = await this.host.capture({ action: "revoke", runId, revision: expectedRevision, subject, subjectSha256: decision.subjectSha256, decisionId, ...(state.resources ? { resources: structuredClone(state.resources) } : {}) });
    if (capture.outcome !== "approved") return this.status(runId);
    this.caller(state);
    this.journal.append(runId, expectedRevision, entries => { this.caller(replayWorkflow(this.journal, runId, entries)); return { eventId: `event-${randomUUID()}`, type: "revocation", data: { decisionId, captureEvidenceRef: evidenceRef(capture.evidence), principal: text(capture.principal) } }; });
    return this.status(runId);
  }
  async requestStep(runId: string, expectedRevision: number, stepId: string, decisionId: string): Promise<WorkflowState> {
    const state = this.status(runId); const caller = this.caller(state);
    if (state.revision !== expectedRevision || !eligibleSteps(state).includes(stepId)) reject("WORKFLOW_CONFLICT");
    const step = state.definition.steps.find(s => s.id === stepId)!; if (step.kind === "decision") reject("WORKFLOW_AUTHORITY");
    if (!coordinatorOperationAllowed(state, step.operation.id)) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "adopted-document-continuation-only", "coordinator-owner");
    requireDecision(state, decisionId, step.authorization); requireWorkflowResources(state);
    if (requiresProjectCommands(step)) {
      const blocked = projectExecutionPrerequisites(this.host.observations())[0];
      if (blocked) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", blocked.gateId, blocked.correctionOwner);
    }
    const owner = this.host.owners.get(step.operation.id); if (!owner) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", step.operation.id, step.owner);
    const intent: EffectIntent = { intentId: `intent-${randomUUID()}`, runId, stepId, owner: step.owner, decisionId, subjectSha256: state.subjectSha256 };
    owner.admit(caller, state.subject, intent);
    this.journal.append(runId, expectedRevision, entries => { const current = replayWorkflow(this.journal, runId, entries); this.caller(current); requireDecision(current, decisionId, step.authorization); return { eventId: `event-${randomUUID()}`, type: "intent", data: { intent } }; });
    return this.perform(intent, owner);
  }
  async reconcile(runId: string, expectedRevision: number, intentId: string): Promise<WorkflowState> {
    const state = this.status(runId);
    const intent = state.pending.find(i => i.intentId === intentId);
    this.caller(state, Boolean(intent && state.definition.steps.find(s => s.id === intent.stepId)?.operation.id === "ticket.queue")); if (!intent || state.revision !== expectedRevision) reject("WORKFLOW_CONFLICT");
    const step = state.definition.steps.find(s => s.id === intent.stepId)!;
    if (!coordinatorOperationAllowed(state, step.operation.id)) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "adopted-document-continuation-only", "coordinator-owner");
    const owner = this.host.owners.get(step.operation.id); if (!owner) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", step.operation.id, step.owner);
    this.journal.append(runId, expectedRevision, entries => { this.caller(replayWorkflow(this.journal, runId, entries), step.operation.id === "ticket.queue"); return { eventId: `event-${randomUUID()}`, type: "reconcile", data: { intentId } }; });
    return this.perform(intent, owner);
  }
  private async perform(intent: EffectIntent, owner: WorkflowEffectOwner): Promise<WorkflowState> {
    let observed = await owner.observe(intent);
    if (observed.state === "absent") {
      const state = this.status(intent.runId);
      const step = state.definition.steps.find(s => s.id === intent.stepId)!;
      const caller = this.caller(state, step.operation.id === "ticket.queue");
      // Revocation blocks NEW work, not settlement of an already proven effect.
      requireDecision(state, intent.decisionId, step.authorization); requireWorkflowResources(state);
      if (requiresProjectCommands(step)) {
        const blocked = projectExecutionPrerequisites(this.host.observations())[0];
        if (blocked) throw new JsonWorkflowError("WORKFLOW_CAPABILITY", blocked.gateId, blocked.correctionOwner);
      }
      owner.admit(caller, state.subject, intent);
      // Owner must execute idempotently by intentId, including overlapping original/recovery callers.
      observed = await owner.execute(intent);
    }
    // Interactive native owners can acknowledge the SAME durable intent while
    // awaiting their authenticated caller. This is neither a result nor a
    // license to retry uncertain work; native custody still owns every effect.
    if (observed.state === "pending") return this.status(intent.runId);
    if (observed.state !== "proven") throw new JsonWorkflowError("WORKFLOW_UNCERTAIN", `effect.${intent.stepId}`, intent.owner);
    const result = observed;
    const settle = () => {
      if (!owner.verify(intent, result)) throw new JsonWorkflowError("WORKFLOW_UNCERTAIN", `effect.${intent.stepId}`, intent.owner);
      const current = this.status(intent.runId); this.caller(current, current.definition.steps.find(s => s.id === intent.stepId)?.operation.id === "ticket.queue");
      if (!current.pending.some(i => i.intentId === intent.intentId)) return current;
      const step = current.definition.steps.find(s => s.id === intent.stepId)!;
      oneOf(result.outcome, STEP_OUTCOMES[step.kind]); if (!result.evidence.length) reject("WORKFLOW_UNCERTAIN");
      this.journal.append(intent.runId, current.revision, entries => {
        if (!replayWorkflow(this.journal, intent.runId, entries).pending.some(i => i.intentId === intent.intentId)) reject("WORKFLOW_CONFLICT");
        return { eventId: `event-${randomUUID()}`, type: "result", data: { intentId: intent.intentId, outcome: result.outcome, evidence: result.evidence.map(evidenceRef) } };
      });
      return this.status(intent.runId);
    };
    return owner.settle ? owner.settle(intent, settle) : settle();
  }
}
