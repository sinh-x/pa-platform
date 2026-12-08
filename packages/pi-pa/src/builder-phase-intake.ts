import { join } from "node:path";
import {
  adoptedWorkflow, assertRetainedConfigIdentity, assertWorkflowMarkerAvailable, getTicketsDir,
  assertAnalystHandoff, isAnalystWorkflowCaller, JsonWorkflowError, loadRepoEntry, packageDecision, parseReviewEvidenceJson, parseReviewMatrixPlan,
  retainedTemplateHost,
  readCanonicalWorkflowArtifact, readReviewEvidenceFile, readWorkflowEvidence, requireDecision,
  withExistingWorkflowJournal, workflowDigest, type OrganizerPlan, type RepositoryTicketSlot, type Ticket,
} from "@pa-platform/pa-core";
import { observeFreeTicketWorktree } from "./ticket-worktree-recovery.js";
import type { TreehouseClient } from "./treehouse.js";

/** Selectors, not caller identity or grants. The approval and its scope are
 * reread from the existing package owner. There is no legacy prose fallback. */
export interface BuilderPhasePackageSelector {
  readonly repo: string;
  readonly ticket: string;
  readonly runId: string;
  readonly subjectSha256: string;
  readonly decisionId: string;
}
export interface BuilderFirstPhaseSelector extends BuilderPhasePackageSelector {
  readonly worktreeRoot: string;
  readonly leaseId: string;
  readonly startSha: string;
}
const fail = (code: JsonWorkflowError["code"], gate: string, owner: string): never => {
  throw new JsonWorkflowError(code, gate, owner);
};

/** Initial input discovery; deliberately runs before checkout observation or
 * setup. This consumes document approval only, never the package's source
 * permissions. The producer's retained route is not a phase-worker selector. */
export function readBuilderPhasePackage(input: BuilderPhasePackageSelector, requireSourcePermissions = false) {
  const { organizer: _organizer, ...pair } = readPhasePackage(input, requireSourcePermissions, "sequential");
  return Object.freeze(pair);
}

/** Specialized read-only consumer. It does not activate a runtime or transfer
 * capacity from the sequential worker. The caller still needs native custody. */
export function readOrganizerPhasePackage(input: BuilderPhasePackageSelector) {
  const pair = readPhasePackage(input, true, "organizer");
  if (!pair.organizer) return fail("WORKFLOW_AUTHORITY", "organizer-phase-plan", "document-owner");
  return Object.freeze({ ...pair, organizer: pair.organizer });
}

function readPhasePackage(input: BuilderPhasePackageSelector, requireSourcePermissions: boolean, route: "sequential" | "organizer") {
  if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(input.ticket) || input.ticket.length > 64
    || ![input.repo, input.runId, input.decisionId].every(id => /^[a-z][a-z0-9.-]{0,127}$/.test(id))
    || !/^[a-f0-9]{64}$/.test(input.subjectSha256)) return fail("WORKFLOW_CONTRACT", "builder-phase-selection", "builder-phase-owner");
  const repoRoot = loadRepoEntry(input.repo)?.path;
  if (!repoRoot) return fail("WORKFLOW_SOURCE", "builder-phase-repository", "repository-owner");
  const raw = readReviewEvidenceFile(join(getTicketsDir(), `${input.ticket}.json`), 1_048_576, "builder phase ticket");
  const ticket = parseReviewEvidenceJson(raw, "builder phase ticket", 1_048_576) as Ticket | null;
  if (!ticket || ticket.id !== input.ticket || ticket.project !== input.repo || !Array.isArray(ticket.doc_refs)
    || !["pending-implementation", "implementing"].includes(ticket.status) || ticket.assignee !== "builder/team-manager") {
    return fail("WORKFLOW_AUTHORITY", "builder-phase-ticket", "ticket-owner");
  }
  return withExistingWorkflowJournal(journal => {
    const state = journal && adoptedWorkflow(journal, input.repo, input.ticket);
    const subject = state && state.subject;
    if (!state || !subject || state.runId !== input.runId || state.subjectSha256 !== input.subjectSha256
      || subject.ticket !== input.ticket || subject.repository.key !== input.repo || subject.repository.root !== repoRoot
      || subject.route.team !== "builder" || (route === "organizer") !== Boolean(subject.organizer)) {
      return fail("WORKFLOW_AUTHORITY", "builder-phase-package", "document-owner");
    }
    assertWorkflowMarkerAvailable(input.repo, input.ticket, true, { get: () => ticket }, state.runId);
    assertRetainedConfigIdentity(state);
    if (isAnalystWorkflowCaller(state.caller)) {
      assertAnalystHandoff(state.definition, subject);
      if (requireSourcePermissions || route !== "sequential"
        || !state.resources?.routes.some(recipient => recipient.team === "builder" && recipient.mode === "manager")) {
        return fail("WORKFLOW_AUTHORITY", "builder-phase-manager-recipient", "document-owner");
      }
      retainedTemplateHost(journal!, state);
    }
    if (packageDecision(state) !== input.decisionId) return fail("WORKFLOW_AUTHORITY", "builder-phase-decision", "document-owner");
    requireDecision(state, input.decisionId, ["artifact.publish-pair", "ticket.queue.advance",
      ...(requireSourcePermissions ? ["source.edit-scoped", "check.execute-scoped", "git.commit-local"] as const : [])]);
    if (state.pending.length || ["publication.pair", "ticket.queue"].some(operation => {
      const steps = state.definition.steps.filter(step => step.operation.id === operation);
      return steps.length !== 1 || state.outcomes[steps[0]!.id] !== "completed";
    })) return fail("WORKFLOW_AUTHORITY", "builder-phase-publication-queue", "ticket-owner");

    const exactlyLinked = (type: "requirements" | "uat", ref: string, primary: boolean) => {
      if (!ref.startsWith(`${type}:`)) return false;
      const links = ticket.doc_refs.filter(link => link.path === ref.slice(type.length + 1));
      return links.length === 1 && links[0]!.type === type && links[0]!.primary === primary
        && (!isAnalystWorkflowCaller(state.caller) || links[0]!.addedBy === "workflow/tickets");
    };
    if (ticket.doc_refs.filter(link => link.primary).length !== 1
      || !exactlyLinked("requirements", subject.requirements.ref, true) || !exactlyLinked("uat", subject.uat.ref, false)) {
      return fail("WORKFLOW_AUTHORITY", "builder-phase-pair-links", "ticket-owner");
    }
    const [requirements, uat] = readWorkflowEvidence(subject, ref => readCanonicalWorkflowArtifact(ref.ref));
    // The task roster is meaningful only in the same ticket context. A valid
    // hash for an empty UAT or a differently bound check environment is not enough.
    const matrixTicket = parseReviewMatrixPlan(requirements!, subject.matrix.ref).matrix.environment.PA_TICKET_ID;
    if (!Buffer.from(uat!).toString("utf8").trim() || !matrixTicket || !("literal" in matrixTicket) || matrixTicket.literal !== input.ticket) {
      return fail("WORKFLOW_SOURCE", "builder-phase-pair-content", "document-owner");
    }
    const organizer: OrganizerPlan | undefined = subject.organizer;
    return Object.freeze({ schemaVersion: "pa-builder-phase-package-observation/v1" as const,
      repo: input.repo, repoRoot, ticket: input.ticket, ticketSha256: workflowDigest(raw),
      runId: state.runId, workflowRevision: state.revision, subjectId: subject.subjectId, subjectRevision: subject.revision,
      subjectSha256: state.subjectSha256, decisionId: input.decisionId, scopeSha256: workflowDigest(JSON.stringify(subject.scope)),
      scope: Object.freeze({ files: Object.freeze([...subject.scope.files]), newPaths: Object.freeze([...subject.scope.newPaths]),
        directories: Object.freeze([...subject.scope.directories]), requirements: Object.freeze([...subject.scope.requirements]),
        acceptanceCriteria: Object.freeze([...subject.scope.acceptanceCriteria]), checks: Object.freeze(subject.scope.checks.map(check => check.commandId)) }),
      requirements: Object.freeze({ ...subject.requirements }), uat: Object.freeze({ ...subject.uat }), matrix: Object.freeze({ ...subject.matrix }),
      ...(subject.report ? { report: Object.freeze({ ...subject.report }) } : {}),
      organizer, branch: subject.handoff.branch, baseSha: subject.handoff.baseSha,
      initialSha: subject.handoff.type === "fresh" ? subject.handoff.baseSha : subject.handoff.featureSha,
      executionAdmitted: false as const });
  });
}

/** Observe the already attributed checkout only; this cannot acquire a lease,
 * claim writer custody, start Pi or approve a later phase. A later admission
 * must recheck current evidence under the existing capacity owner. */
export function inspectBuilderFirstPhase(input: BuilderFirstPhaseSelector, treehouse?: TreehouseClient, requireSourcePermissions = false, phaseSlot?: RepositoryTicketSlot) {
  const pair = readBuilderPhasePackage(input, requireSourcePermissions);
  if (input.startSha !== pair.initialSha) return fail("WORKFLOW_AUTHORITY", "builder-phase-start", "builder-phase-owner");
  const checkout = observeFreeTicketWorktree(pair.repo, pair.ticket, pair.repoRoot, treehouse, phaseSlot);
  if (!checkout || checkout.ticketSha256 !== pair.ticketSha256 || checkout.canonical.repoRoot !== pair.repoRoot
    || checkout.physical.worktreeRoot === pair.repoRoot || checkout.physical.worktreeRoot !== input.worktreeRoot
    || checkout.lease.leaseId !== input.leaseId || checkout.snapshot.branch !== pair.branch || checkout.snapshot.head !== input.startSha
    || checkout.baseSha !== pair.baseSha) return fail("WORKFLOW_CONFLICT", "builder-phase-checkout", "checkout-owner");
  const current = readBuilderPhasePackage(input, requireSourcePermissions);
  if (JSON.stringify(current) !== JSON.stringify(pair)) return fail("WORKFLOW_UNCERTAIN", "builder-phase-readback", "document-owner");
  return Object.freeze({ schemaVersion: "pa-builder-first-phase-observation/v1" as const, pair,
    worktreeRoot: checkout.physical.worktreeRoot, gitDir: checkout.physical.gitDir, gitCommonDir: checkout.physical.gitCommonDir,
    leaseId: checkout.lease.leaseId, leaseHolder: checkout.lease.leaseHolder, startSha: checkout.snapshot.head,
    checkoutSha256: checkout.observationSha256, executionAdmitted: false as const });
}
