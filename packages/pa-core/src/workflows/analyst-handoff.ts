import { JsonWorkflowError, REVIEW_BUNDLE_V2, workflowReportPath, type ReviewBundle, type WorkflowDefinition } from "./contracts.js";
import { operationContract, workflowBundleSchema } from "./operations.js";

/** Derive staging from an already parsed subject. The adapter separately
 * authenticates the producer and reads these exact paths under its root. */
export function analystExportPaths(subject: ReviewBundle) {
  if (!subject.report) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "analyst-v2-handoff-contract", "config-runtime-owner");
  const producer = workflowReportPath(subject.report.ref).split("/")[1]!;
  const directory = `deployments/${producer}/artifacts/exports/${subject.ticket}/${subject.subjectId}/r${String(subject.revision).padStart(3, "0")}`;
  return { producer, requirements: `${directory}/requirements.md`, uat: `${directory}/uat.md` };
}

/** A closed adapter contract, not a new operation or permission grant. */
export function isAnalystWorkflowCaller(caller: { team: string; mode: string }): boolean {
  return caller.team === "analyst" && caller.mode === "analyze";
}

export function assertAnalystHandoff(definition: WorkflowDefinition, subject?: ReviewBundle): void {
  const fail = () => { throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "analyst-v2-handoff-contract", "config-runtime-owner"); };
  const [decision, publish, queue] = ["decision.package", "publication.pair", "ticket.queue"].map(id => definition.steps.find(step => step.operation.id === id && step.operation.version === "v1"));
  if (definition.steps.length !== 3 || !decision || !publish || !queue || workflowBundleSchema(definition) !== REVIEW_BUNDLE_V2
    || !publish.dependsOn.some(dep => dep.stepId === decision.id && dep.outcome === "approved")
    || !queue.dependsOn.some(dep => dep.stepId === publish.id && dep.outcome === "completed")
    || definition.requiredCapabilities.some(id => ![decision, publish, queue].some(step => operationContract(step.operation.id, "v1")?.capability === id))) fail();
  if (subject && (subject.schemaVersion !== REVIEW_BUNDLE_V2 || !subject.report || subject.organizer
    || subject.route.team !== "builder" || subject.route.mode !== "manager"
    || subject.requestedPermissions.some(p => p !== "artifact.publish-pair" && p !== "ticket.queue.advance"))) fail();
}
