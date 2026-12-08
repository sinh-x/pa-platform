import { isDeepStrictEqual } from "node:util";
import { TicketPairPublication, type TicketPublicationPair } from "../tickets/paired-publication.js";
import type { TicketStore } from "../tickets/store.js";
import type { RegistryWorkflowJournal } from "../registry/workflows.js";
import { digest, parseReviewBundle, reject, type EvidenceRef, type PackagePermission, type ReviewBundle } from "./contracts.js";
import { assertAnalystHandoff, isAnalystWorkflowCaller } from "./analyst-handoff.js";
import { readCanonicalWorkflowReport, readWorkflowReport } from "./evidence.js";
import { replayWorkflow, requireDecision, workflowCoordinator, coordinatorOperationAllowed, type EffectIntent, type WorkflowCaller, type WorkflowEffectOwner, type WorkflowHost } from "./service.js";

/** Closed compatibility inventory for the current native owners. These v1
 * operations recover from refs/lifecycle or protected execution evidence, never
 * complete ticket bytes. Unknown future operations must be classified first. */
export function workflowCommentCompatible(state: ReturnType<typeof replayWorkflow>): boolean {
  return state.pending.every(intent => {
    const step = state.definition.steps.find(step => step.id === intent.stepId);
    return step?.operation.version === "v1" && step.owner === intent.owner && (
      step.owner === "tickets" && ["publication.pair", "ticket.queue"].includes(step.operation.id)
      || step.owner === "execution" && step.operation.id === "source.local"
      || step.owner === "validation" && step.operation.id === "check.matrix"
      || step.owner === "operator" && step.operation.id === "decision.package");
  });
}

/** Concrete adapters to the existing ticket mutex/audit/lifecycle owner. No default registration or enablement. */
export function createTicketWorkflowOwners(journal: RegistryWorkflowJournal, store: TicketStore, artifactRoot: string, authenticate: () => WorkflowCaller, continues?: WorkflowHost["continues"], assertAnalystSources?: (subject: ReviewBundle) => void): ReadonlyMap<string, WorkflowEffectOwner> {
  const publication = new TicketPairPublication(store, artifactRoot);
  const checkReport = (state: ReturnType<typeof replayWorkflow>) => readWorkflowReport(state.subject, ref => readCanonicalWorkflowReport(ref.ref, artifactRoot));
  const pair = (intent: EffectIntent): TicketPublicationPair => {
    const state = replayWorkflow(journal, intent.runId);
    if (intent.subjectSha256 !== state.subjectSha256 || intent.owner !== "tickets") reject("WORKFLOW_AUTHORITY");
    const subject = state.subject;
    // Publication and queue only; a typed Organizer package does not activate
    // a Builder mode and cannot be consumed by the legacy source owners.
    if (isAnalystWorkflowCaller(state.caller)) assertAnalystHandoff(state.definition, subject);
    else if (subject.route.team !== "builder" || (subject.route.mode !== "orchestrator" && !(subject.route.mode === "organizer" && subject.organizer))) reject("WORKFLOW_CAPABILITY");
    const member = (ref: EvidenceRef) => ({ path: ref.ref.slice(ref.ref.indexOf(":") + 1), sha256: ref.sha256, raw: journal.snapshot(ref.sha256) });
    const result: TicketPublicationPair = { ticket: subject.ticket, project: subject.repository.key, requirements: member(subject.requirements), uat: member(subject.uat) };
    const publications = state.definition.steps.filter(step => step.operation.id === "publication.pair");
    const queues = state.definition.steps.filter(step => step.operation.id === "ticket.queue");
    // Follow ONLY the replay-validated explicit attempt chain. An intervening
    // changes-requested attempt has no publication; an observed failed/unknown
    // publication cannot be skipped in favour of a convenient older primary.
    for (const attempt of state.attempts.slice(0, -1).reverse()) {
      const outcomes = publications.map(step => attempt.outcomes[step.id]).filter(outcome => outcome !== undefined);
      if (!outcomes.length) continue;
      if (publications.length !== 1 || outcomes.length !== 1 || outcomes[0] !== "completed") reject("WORKFLOW_UNCERTAIN");
      const previous = parseReviewBundle(journal.snapshot(attempt.subjectSha256));
      result.predecessor = { requirements: member(previous.requirements), uat: member(previous.uat), queued: queues.length === 1 && attempt.outcomes[queues[0]!.id] === "completed" };
      break;
    }
    return result;
  };
  const authority = (intent: EffectIntent, permission: PackagePermission, operation: string, pending = true): void => {
    const state = replayWorkflow(journal, intent.runId), caller = authenticate();
    if ((state.coordinatorQueueOnly && operation !== "ticket.queue") || !coordinatorOperationAllowed(state, operation)) reject("WORKFLOW_AUTHORITY");
    const step = state.definition.steps.find(s => s.id === intent.stepId);
    const analyst = isAnalystWorkflowCaller(state.caller), coordinator = workflowCoordinator(state);
    if (caller.team !== coordinator.team || caller.mode !== coordinator.mode
      || (!isDeepStrictEqual(caller, coordinator) && !continues?.(coordinator, caller)) || caller.repoKey !== state.subject.repository.key || caller.repoRoot !== state.subject.repository.root || caller.ticket !== state.subject.ticket
      || (analyst ? !isAnalystWorkflowCaller(caller) : caller.team !== "requirements" || caller.mode !== "analyze")
      || intent.owner !== "tickets" || intent.subjectSha256 !== state.subjectSha256
      || !step || step.operation.id !== operation || (pending && !state.pending.some(i => isDeepStrictEqual(i, intent)))) reject("WORKFLOW_AUTHORITY");
    requireDecision(state, intent.decisionId, [permission]);
    if (analyst) {
      assertAnalystHandoff(state.definition, state.subject);
      if (!assertAnalystSources) reject("WORKFLOW_CAPABILITY");
      assertAnalystSources(state.subject);
    } else checkReport(state);
  };
  const evidence = (intent: EffectIntent, operation: string): EvidenceRef[] => {
    const p = pair(intent);
    const identity = { ticket: p.ticket, project: p.project, requirements: { path: p.requirements.path, sha256: p.requirements.sha256 }, uat: { path: p.uat.path, sha256: p.uat.sha256 },
      ...(p.predecessor ? { predecessor: { requirements: { path: p.predecessor.requirements.path, sha256: p.predecessor.requirements.sha256 }, uat: { path: p.predecessor.uat.path, sha256: p.predecessor.uat.sha256 }, queued: p.predecessor.queued } } : {}) };
    return [{ schemaVersion: "pa-workflow-evidence-ref/v1", ref: `registry-workflow:${intent.runId}:${intent.intentId}:${operation}`, version: "v1", sha256: digest(JSON.stringify({ intent, operation, pair: identity })) }];
  };
  const owners = new Map<string, WorkflowEffectOwner>();
  for (const operation of ["publication.pair", "ticket.queue"] as const) {
    const permission = operation === "publication.pair" ? "artifact.publish-pair" : "ticket.queue.advance";
    const observe: WorkflowEffectOwner["observe"] = async intent => {
      const p = pair(intent), observed = publication.observe(p);
      if (observed === "conflict" || observed === "unknown") return { state: observed };
      if (operation === "ticket.queue" && observed !== "complete") return { state: "unknown" };
      const proven = operation === "publication.pair" ? observed === "complete" : publication.queued(p);
      if (!proven) return { state: "absent" };
      checkReport(replayWorkflow(journal, intent.runId));
      return { state: "proven", outcome: "completed", evidence: evidence(intent, operation) };
    };
    owners.set(operation, {
      admit: (caller, subject, intent) => {
        authority(intent, permission, operation, false);
        const state = replayWorkflow(journal, intent.runId);
        if ((!isDeepStrictEqual(caller, workflowCoordinator(state)) && !continues?.(workflowCoordinator(state), caller)) || !isDeepStrictEqual(subject, state.subject)) reject("WORKFLOW_AUTHORITY");
        pair(intent);
      },
      observe,
      execute: async intent => {
        const p = pair(intent), authorize = () => authority(intent, permission, operation);
        authorize();
        if (operation === "publication.pair") publication.publish(p, authorize); else publication.queue(p, intent, authorize);
        return observe(intent);
      },
      verify: (intent, result) => {
        checkReport(replayWorkflow(journal, intent.runId));
        const p = pair(intent);
        return result.state === "proven" && result.outcome === "completed" && isDeepStrictEqual(result.evidence, evidence(intent, operation))
          && (operation === "publication.pair" ? publication.observe(p) === "complete" : publication.queued(p));
      },
    });
  }
  return owners;
}
