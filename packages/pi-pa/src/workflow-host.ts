import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createTicketWorkflowOwners, getAiUsageDir, getDb, RegistryWorkflowJournal, JsonWorkflowService, JsonWorkflowError,
  loadTemplateRegistry, produceWorkflowSubject, loadSelectedWorkflows, readCanonicalWorkflowArtifact, readReviewEvidenceFile,
  queryReadonlyDeploymentStatus, queryReadonlyDeploymentEvents, reviewBundleTemplateId, workflowReportPath,
  analystExportPaths, assertLocalFileSource, checkSourceContent, MAX_WORKFLOW_BYTES, readArtifactFile, readWorkflowEvidence, parseReviewMatrixPlan,
  packageDecision, adoptedWorkflow, assertWorkflowMarkerAvailable, TicketStore, resolveTrustedTicketMutationContext, observeReadonlyRepositoryTicketSlot,
  workflowTemplateError, TemplateError, captureWorkflowResources, retainedTemplateHost, retainedWorkflowSelection,
  assertRetainedConfigIdentity, withExistingWorkflowJournal, readTicketWorkflow, selectNewWorkflow, assertAnalystHandoff, isAnalystWorkflowCaller,
  type TemplateHost,
  type WorkflowRepository, type WorkflowHost, type WorkflowObservations, type WorkflowReadHost, type ReviewBundle, type JsonWorkflowEvidenceRef,
} from "@pa-platform/pa-core";
import { assertPiDocumentContinuation, piDocumentContinuationView } from "./workflow-document.js";
import { ProjectCommandContract } from "./project-command-contract.js";
import { createPiSourceWorkflowOwner } from "./workflow-source.js";
import { createPiMatrixWorkflowOwner } from "./workflow-matrix.js";
import { piWorkflowCallerProof, createPiWorkflowCapture, createPiWorkflowContinuation, assertPiWorkflowCoordinatorInactive, piWorkflowCoordinatorCaller, type PiWorkflowContext } from "./workflow-native.js";

/** Exact preview location derives from the immutable subject, never directory discovery or a tool path override. */
function sourceBytes(subject: ReviewBundle | undefined, ref: JsonWorkflowEvidenceRef, analyst = false): Uint8Array | null {
  if (ref.ref.startsWith("report-html:")) {
    if (subject?.report?.ref !== ref.ref) return null;
    const producerId = workflowReportPath(ref.ref).split("/")[1]!;
    const producer = queryReadonlyDeploymentStatus(producerId, true);
    if (!producer || producer.deploy_id !== producerId || producer.runtime !== "pi" || producer.rogue_one
      || producer.team !== "analyst" || producer.mode !== "analyze" || producer.repo_root !== subject.repository.root || producer.ticket_id !== subject.ticket) return null;
    if (analyst) {
      const starts = queryReadonlyDeploymentEvents(producerId, true).filter(event => event.event === "started"), start = starts[0];
      if (starts.length !== 1 || !start || start.runtime !== "pi" || start.binary !== "ppa" || producer.binary !== "ppa"
        || start.team !== producer.team || start.mode !== producer.mode || start.rogue_one || start.builder_authority || producer.builder_authority
        || [start, producer].some(row => row.repo_root !== subject.repository.root || row.repo !== row.repo_root || row.worktree_root !== row.repo_root)
        || (!!start.ticket_id && start.ticket_id !== subject.ticket)) return null;
    }
    return readCanonicalWorkflowArtifact(ref.ref);
  }
  if (analyst) {
    if (!subject?.report) return null;
    const paths = analystExportPaths(subject);
    const path = ref.ref === subject.requirements.ref ? paths.requirements : ref.ref === subject.uat.ref ? paths.uat : null;
    if (!path) return null;
    // The Analyst authors ordinary deployment artifacts, never the protected
    // publication targets. Do not fall back even if matching targets exist.
    try {
      const source = join(getAiUsageDir(), path);
      assertLocalFileSource(source);
      const bytes = readArtifactFile(source, MAX_WORKFLOW_BYTES, "ARTIFACT_STALE");
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (!content.trim() || content.includes("\0") || checkSourceContent({ source: { kind: "local-file", path: source }, content }).disposition !== "allow") return null;
      if (ref.ref === subject.requirements.ref) {
        const ticket = parseReviewMatrixPlan(bytes, subject.matrix.ref).matrix.environment.PA_TICKET_ID;
        if (!ticket || !("literal" in ticket) || ticket.literal !== subject.ticket) return null;
      }
      return bytes;
    } catch { return null; }
  }
  const relative = ref.ref.slice(ref.ref.indexOf(":") + 1), canonical = join(getAiUsageDir(), relative);
  try { lstatSync(canonical); return readCanonicalWorkflowArtifact(ref.ref); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !subject) return null;
    const name = ref.ref === subject.requirements.ref ? "requirements.md" : ref.ref === subject.uat.ref ? "uat-preview.md" : null;
    if (!name) return null;
    const revision = `r${String(subject.revision).padStart(3, "0")}`;
    try { return readReviewEvidenceFile(join(getAiUsageDir(), "agent-teams/requirements/artifacts/reviews", subject.ticket, revision, name), 1_048_576, "workflow.preview"); }
    catch { return null; }
  }
}
export function piWorkflowObservations(subject?: ReviewBundle, repository?: WorkflowRepository, retained?: TemplateHost, analyst = false): WorkflowObservations {
  if (subject && repository && (subject.repository.key !== repository.key || subject.repository.root !== repository.root)) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "ticket-repository", "repository-owner");
  const repo = repository ?? subject?.repository;
  let profile: WorkflowObservations["projectProfile"] = "uninspected", producer: WorkflowObservations["producerContract"] = "missing";
  let producerFailure: JsonWorkflowError | undefined;
  if (repo) { try { profile = ProjectCommandContract.inspect(repo.key, repo.root) ? "supported" : "missing"; } catch { profile = "unsupported"; } }
  try {
    const entries = loadTemplateRegistry(retained?.selection, retained?.resources).registry.entries.filter(e => e.validation.kind === "review-bundle"
      && (!subject || e.id === reviewBundleTemplateId(subject.schemaVersion)));
    if (entries.length) {
      producer = entries.some(entry => entry.capabilities.render && entry.capabilities.validate) ? "supported" : "unsupported";
      if (producer === "unsupported") producerFailure = workflowTemplateError("TEMPLATE_CAPABILITY");
    }
  } catch (error) {
    producer = "unsupported";
    producerFailure = workflowTemplateError(error instanceof TemplateError ? error.code : undefined);
  }
  return { capabilities: new Set(["operator.foreground", "artifact.paired-publication", "ticket.queue", "execution.scoped-local", "validation.matrix"]), projectProfile: profile, producerContract: producer, ...(producerFailure ? { producerFailure } : {}), readEvidence: ref => sourceBytes(subject, ref, analyst) };
}
export function piWorkflowReadHost(context?: PiWorkflowContext): WorkflowReadHost {
  const analyst = process.env.PA_TEAM === "analyst";
  return { ...(analyst ? { team: "analyst", mode: "analyze" } : {}), documentContinuation: piDocumentContinuationView, ...(context?.mode === "tui" ? { coordinatorCaller: (state: Parameters<typeof piWorkflowCoordinatorCaller>[0]) => piWorkflowCoordinatorCaller(state, context) } : {}), observations: (subject, repository, state) => withExistingWorkflowJournal(journal => {
  if (!state) return piWorkflowObservations(subject, repository);
  if (!journal || !state.resources) return { ...piWorkflowObservations(subject, repository), producerContract: "unsupported", producerFailure: new JsonWorkflowError("WORKFLOW_SOURCE", "retained-resource-closure", "config-runtime-owner") };
  return piWorkflowObservations(subject, repository, retainedTemplateHost(journal, state), isAnalystWorkflowCaller(state.caller));
}), operations: new Set(["publication.pair", "ticket.queue", "source.local", "check.matrix"]) }; }
/** Unsigned read-context selection only, not caller/effect authority. Public JSON
 * cannot select a run or import resources; all bytes come from the existing journal. */
export function piRetainedTemplateHost(): TemplateHost {
  if (!process.env.PA_TICKET_ID || process.env.PA_ROGUE_ONE === "1" || !["requirements", "analyst", "builder"].includes(process.env.PA_TEAM ?? "")) return {};
  try {
    const state = readTicketWorkflow(process.env.PA_TICKET_ID); if (!state) return {};
    const team = process.env.PA_TEAM!, mode = process.env.PA_MODE!;
    if (team === "analyst") {
      if (!isAnalystWorkflowCaller(state.caller) || mode !== "analyze") return {};
      assertAnalystHandoff(state.definition, state.subject);
    }
    assertRetainedConfigIdentity(state);
    if (!state.resources?.routes.some(route => route.team === team && route.mode === mode)) throw new Error("unretained route");
    return withExistingWorkflowJournal(journal => { if (!journal) throw new Error("missing journal"); return { ...retainedTemplateHost(journal, state), team, mode }; });
  } catch { throw new TemplateError("TEMPLATE_PAIR", "retained-resource-closure", "original retained resources and physical selection are required; preserve history and do not fall back to current templates"); }
}

export type PiWorkflowMutation = { action: "admit"; producer: string } | { action: "revise"; revision: number; producer: string } | { action: "request-step"; revision: number; stepId: string }
  | { action: "reconcile"; revision: number; intentId: string } | { action: "capture"; revision: number; stepId: string } | { action: "recover"; revision: number; decisionId: string; subjectSha256: string } | { action: "adopt"; revision: number; subjectSha256: string } | { action: "revoke"; revision: number; decisionId: string };
/** Foreground mutation host. Public JSON never supplies a caller, callback, selected config, effect owner or outcome. */
export async function mutatePiWorkflow(request: PiWorkflowMutation, context: PiWorkflowContext, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let assertMarkers = () => {};
  const { caller, binding } = piWorkflowCallerProof(context);
  const authenticate = () => {
    const { caller: current } = piWorkflowCallerProof(context);
    if (!isDeepStrictEqual(current, caller)) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "stale-native-caller", "launcher-owner");
    assertMarkers(); return current;
  };
  const journal = new RegistryWorkflowJournal(getDb()), continues = createPiWorkflowContinuation(authenticate);
  let state = adoptedWorkflow(journal, caller.repoKey, caller.ticket);
  if (binding && state) {
    if (!isAnalystWorkflowCaller(state.caller) || binding.configRoot !== state.resources?.configRoot)
      throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "analyst-retained-route", "workflow-owner");
    assertAnalystHandoff(state.definition, state.subject);
  }
  let subject = state?.subject;
  if (state?.resources && request.action !== "revoke" && request.action !== "reconcile") assertRetainedConfigIdentity(state);
  const pinnedTemplates = state?.resources ? retainedTemplateHost(journal, state) : undefined;
  const selection = request.action === "admit" ? loadSelectedWorkflows() : request.action === "revise" && state ? retainedWorkflowSelection(journal, state) : undefined;
  if (request.action === "admit" || request.action === "revise") {
    if (request.action === "admit") {
      let occupied = false;
      try { observeReadonlyRepositoryTicketSlot(caller.repoRoot, caller.ticket); occupied = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new JsonWorkflowError("WORKFLOW_UNCERTAIN", "existing-ticket-lineage", "custody-owner"); }
      if (occupied) throw new JsonWorkflowError("WORKFLOW_CONFLICT", "existing-ticket-lineage", "custody-owner");
    }
    if (!selection) throw new JsonWorkflowError("WORKFLOW_SOURCE", "retained-resource-closure", "workflow-owner");
    const analystDefinition = binding && (request.action === "admit" ? selectNewWorkflow(selection, caller.team, caller.mode).definition : state?.definition);
    if (binding && request.action === "admit" && (binding.configRoot !== selection.configRoot || binding.configRevision !== selection.configRevision))
      throw new JsonWorkflowError("WORKFLOW_SOURCE", "analyst-launch-config", "config-runtime-owner");
    if (analystDefinition) assertAnalystHandoff(analystDefinition);
    subject = produceWorkflowSubject(selection, Buffer.from(request.producer), { ...(request.action === "revise" ? pinnedTemplates : {}), team: caller.team, mode: caller.mode }).subject;
    if (analystDefinition) {
      assertAnalystHandoff(analystDefinition, subject);
      if (subject.ticket !== caller.ticket || subject.repository.key !== caller.repoKey || subject.repository.root !== caller.repoRoot)
        throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "ticket-repository", "repository-owner");
      if (analystExportPaths(subject).producer !== caller.deploymentId)
        throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "analyst-export-producer", "report-owner");
      if (request.action === "revise" && state?.subject.report?.ref === subject.report!.ref && state.subject.report.sha256 !== subject.report!.sha256)
        throw new JsonWorkflowError("WORKFLOW_CONFLICT", "analyst-frozen-report", "report-owner");
    }
  }
  const store = new TicketStore(undefined, resolveTrustedTicketMutationContext({ deploymentId: caller.deploymentId }, false));
  assertMarkers = () => assertWorkflowMarkerAvailable(caller.repoKey, caller.ticket, Boolean(state), store, state?.runId);
  assertMarkers();
  const readAnalystSources = (exact: ReviewBundle) => readWorkflowEvidence(exact, ref => sourceBytes(exact, ref, true));
  const ticketOwners = createTicketWorkflowOwners(journal, store, getAiUsageDir(), authenticate, continues, exact => {
    if (!state) throw new JsonWorkflowError("WORKFLOW_SOURCE", "admitted-run", "workflow-owner");
    assertRetainedConfigIdentity(state);
    readAnalystSources(exact);
  });
  const host: WorkflowHost = { authenticate, resources: (selected, exact, nativeCaller) => {
    const pinned = captureWorkflowResources(selected, exact, nativeCaller, binding?.resources);
    return binding ? { ...pinned, assertCurrent: () => { pinned.assertCurrent(); readAnalystSources(exact); } } : pinned;
  }, observations: () => piWorkflowObservations(subject, undefined, pinnedTemplates, !!binding), capture: createPiWorkflowCapture(context, authenticate, signal),
    owners: binding ? ticketOwners : new Map([...ticketOwners, ["source.local", createPiSourceWorkflowOwner(journal, authenticate, continues)] as const, ["check.matrix", createPiMatrixWorkflowOwner(journal, authenticate, continues)] as const]), continues, assertInactive: assertPiWorkflowCoordinatorInactive, assertDocumentContinuation: assertPiDocumentContinuation, now: () => new Date().toISOString() };
  const service = new JsonWorkflowService(journal, host);
  let decision: unknown;
  if (request.action === "admit") {
    if (state) throw new JsonWorkflowError("WORKFLOW_CONFLICT", "existing-admitted-run", "workflow-owner");
    state = store.withWorkflowTransaction(() => {
      assertMarkers();
      const admitted = service.admitProduced(selection!, Buffer.from(request.producer), {});
      // Serialize lineage admission with standalone document effect intent.
      store.update(caller.ticket, { add_doc_ref: { type: "workflow", path: `registry-workflow:${admitted.runId}` } }, "workflow/runtime");
      return admitted;
    });
  } else {
    if (!state) throw new JsonWorkflowError("WORKFLOW_SOURCE");
    if (request.action === "revise") state = service.reviseProduced(state.runId, request.revision, selection!, Buffer.from(request.producer), {});
    else if (request.action === "capture") decision = await service.decide(state.runId, request.revision, request.stepId);
    else if (request.action === "adopt") state = await service.adoptCoordinator(state.runId, request.revision, request.subjectSha256);
    else if (request.action === "recover") decision = await service.recoverCancelled(state.runId, request.revision, request.decisionId, request.subjectSha256);
    else if (request.action === "revoke") await service.revoke(state.runId, request.revision, request.decisionId);
    else if (request.action === "request-step") await service.requestStep(state.runId, request.revision, request.stepId, packageDecision(state));
    else await service.reconcile(state.runId, request.revision, request.intentId);
    state = service.status(state.runId);
  }
  return { schemaVersion: "pa-workflow-result/v1", ok: true, action: request.action, result: { runId: state.runId, revision: state.revision, subjectSha256: state.subjectSha256, outcomes: state.outcomes, attempts: state.attempts, revoked: state.revoked, reconcile: state.pending, ...(decision ? { decision } : {}) }, executionAdmitted: false };
}
