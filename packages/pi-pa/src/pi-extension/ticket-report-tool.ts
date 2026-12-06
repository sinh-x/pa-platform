import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { modeCapabilityActor, READONLY_DOCUMENT_SESSION, ReportAttachmentError, reportAttachmentService, reportFail, TicketStore, type ReportAttachmentCaller } from "@pa-platform/pa-core";
import { authenticatePiReadonlyDocumentCaller, type PiDocumentCaller } from "../document-session.js";
import type { PiToolDefinition } from "./index.js";
import type { PiPreparationContext } from "./prepared-workflow.js";
import { boundJson } from "./tool-result.js";

export function createTicketReportTool(original: PiDocumentCaller, lifetime: AbortSignal, authenticate = authenticatePiReadonlyDocumentCaller): PiToolDefinition {
  return createNativeTicketReportTool(lifetime, context => {
    let caller: PiDocumentCaller;
    try { caller = authenticate(context as PiPreparationContext); } catch { return reportFail("REPORT_DENIED"); }
    if (!caller.capabilities?.policy.allow.includes("ticket.report-read") || !original.sessionId || caller.sessionId !== original.sessionId
      || caller.repoKey !== original.repoKey || caller.repoRoot !== original.repoRoot || caller.deploymentId !== original.deploymentId
      || !isDeepStrictEqual(caller.capabilities, original.capabilities)) return reportFail("REPORT_DENIED");
    return { deploymentId: caller.deploymentId, project: caller.repoKey, ticket: caller.ticket,
      actor: modeCapabilityActor(caller.capabilities), identitySha256: caller.identitySha256,
      canAdd: caller.profile !== READONLY_DOCUMENT_SESSION && caller.capabilities.policy.allow.includes("ticket.report-add") };
  });
}

export function createNativeTicketReportTool(lifetime: AbortSignal, authenticate: (context: unknown) => ReportAttachmentCaller): PiToolDefinition {
  return { name: "pa_ticket_report", label: "PA Ticket Report", executionMode: "sequential",
    description: "Inspect and, when available, attach a saved report from your deployment to its current ticket. Send one pa-ticket-report/v1 JSON request: capabilities needs only schemaVersion/action and shows available actions; list needs project/ticket/producer; resolve also needs path relative to deployment artifacts (reports/… .html, .md or .txt). For add-if-missing, supply the resolve fields, a requestId, and the list version as expectedVersion. After response loss, keep the original requestId, path and version for reconciliation. Existing verified attachments retain their original actor and timestamp. A visible link alone does not verify the attachment audit. This tool does not write report content, set a primary link, or grant publication or source rights.",
    parameters: Type.Object({ request: Type.String({ maxLength: 4096 }) }, { additionalProperties: false }),
    execute: async (_id, input, signal, _update, context) => {
      try {
        if (Object.keys(input).length !== 1 || typeof input.request !== "string") return reportFail("REPORT_INPUT");
        const result = reportAttachmentService(input.request, { store: new TicketStore(undefined, {}, false), authenticate: () => {
          if (signal?.aborted || lifetime.aborted) return reportFail("REPORT_DENIED");
          return authenticate(context);
        } });
        return { content: [{ type: "text", text: boundJson(result) }], details: {} };
      } catch (error) {
        const failure = error instanceof ReportAttachmentError ? error : new ReportAttachmentError("REPORT_UNCERTAIN");
        return { content: [{ type: "text", text: failure.message }], details: { code: failure.code }, isError: true };
      }
    },
  };
}
