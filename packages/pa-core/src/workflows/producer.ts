import { templateService, type TemplateHost, type TemplateConsumerPort } from "../templates/service.js";
import { digest, object, parseReviewBundle, reject, REVIEW_BUNDLE_V1, REVIEW_BUNDLE_V2, reviewBundleTemplateId, strictJson, MAX_WORKFLOW_RECORD_BYTES, WORKFLOW_INPUT_RULES, WorkflowInputError, type WorkflowInputField, type ReviewBundle } from "./contracts.js";
import type { WorkflowSelection } from "./selected.js";
import { workflowTemplateError } from "./template-diagnostics.js";

/** Shared structural consumer; registration enables unsigned drafts only, not
 * workflow selection, capture or effects. Never a callback in public JSON. */
export const reviewBundleTemplateConsumer: TemplateConsumerPort = Object.freeze({ schemaVersion: REVIEW_BUNDLE_V1, validate: (raw: Uint8Array) => parseReviewBundle(raw, REVIEW_BUNDLE_V1) });
export const reviewBundleWithReportTemplateConsumer: TemplateConsumerPort = Object.freeze({ schemaVersion: REVIEW_BUNDLE_V2, validate: (raw: Uint8Array) => parseReviewBundle(raw, REVIEW_BUNDLE_V2) });

/** Invoke the shared PAP-270 producer afresh. A caller-supplied receipt is never an admission input. */
export function produceWorkflowSubject(selection: WorkflowSelection, request: Uint8Array, host: TemplateHost): { raw: Uint8Array; subject: ReviewBundle; provenance: Uint8Array } {
  const input = object(strictJson(request, MAX_WORKFLOW_RECORD_BYTES), ["action", "id", "version", "bindings"]);
  const schema = input.id === reviewBundleTemplateId(REVIEW_BUNDLE_V2) ? REVIEW_BUNDLE_V2 : REVIEW_BUNDLE_V1;
  if (input.action !== "render" || input.id !== reviewBundleTemplateId(schema)) reject("WORKFLOW_SOURCE");
  const result = templateService(request, { ...host, reviewBundleConsumer: reviewBundleTemplateConsumer, reviewBundleWithReportConsumer: reviewBundleWithReportTemplateConsumer });
  if (!result.ok) {
    const diagnostic = result.inputDiagnostic as { field?: unknown; rule?: unknown } | undefined;
    if (result.code === "TEMPLATE_BINDING" && diagnostic && typeof diagnostic.field === "string" && Object.hasOwn(WORKFLOW_INPUT_RULES, diagnostic.field)
      && diagnostic.rule === WORKFLOW_INPUT_RULES[diagnostic.field as WorkflowInputField]) throw new WorkflowInputError(diagnostic.field as WorkflowInputField);
    throw workflowTemplateError(result.code);
  }
  if (typeof result.candidate !== "string") reject("WORKFLOW_SOURCE");
  const registry = result.registry as { root: string; configRevision: string };
  if (registry.root !== selection.configRoot || registry.configRevision !== selection.configRevision) reject("WORKFLOW_SOURCE");
  const raw = Buffer.from(result.candidate); const subject = parseReviewBundle(raw, schema);
  const provenance = Buffer.from(JSON.stringify({ schemaVersion: "pa-workflow-producer-provenance/v1", unsigned: true, requestSha256: digest(request), producer: result.producer }));
  return { raw, subject, provenance };
}
