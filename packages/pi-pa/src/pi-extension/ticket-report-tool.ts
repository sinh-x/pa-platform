import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { modeCapabilityActor, READONLY_DOCUMENT_SESSION, ReportAttachmentError, reportAttachmentService, reportFail, TicketStore } from "@pa-platform/pa-core";
import { authenticatePiReadonlyDocumentCaller, type PiDocumentCaller } from "../document-session.js";
import type { PiToolDefinition } from "./index.js";
import type { PiPreparationContext } from "./prepared-workflow.js";
import { boundJson } from "./tool-result.js";

export function createTicketReportTool(original: PiDocumentCaller, lifetime: AbortSignal, authenticate = authenticatePiReadonlyDocumentCaller): PiToolDefinition {
  return { name: "pa_ticket_report", label: "PA Ticket Report", executionMode: "sequential",
    description: "Discover or inspect ordinary report attachments for your exact associated ticket and own deployment. Send one pa-ticket-report/v1 JSON request: capabilities needs only schemaVersion/action; list needs project/ticket/producer; resolve also needs path relative to deployment artifacts (reports/… .html, .md or .txt). If add-if-missing is selected, supply the same exact fields plus requestId and expectedVersion from list. Preserve the original ID, path and version after response loss. Existing verified attachments retain their original actor/time. Visible read results are not audit completion. No content, primary designation, controlled publication or source authority.",
    parameters: Type.Object({ request: Type.String({ maxLength: 4096 }) }, { additionalProperties: false }),
    execute: async (_id, input, signal, _update, context) => {
      try {
        if (Object.keys(input).length !== 1 || typeof input.request !== "string") return reportFail("REPORT_INPUT");
        const result = reportAttachmentService(input.request, { store: new TicketStore(undefined, {}, false), authenticate: () => {
          if (signal?.aborted || lifetime.aborted) return reportFail("REPORT_DENIED");
          let caller: PiDocumentCaller;
          try { caller = authenticate(context as PiPreparationContext); } catch { return reportFail("REPORT_DENIED"); }
          if (!caller.capabilities?.policy.allow.includes("ticket.report-read") || !original.sessionId || caller.sessionId !== original.sessionId
            || caller.repoKey !== original.repoKey || caller.repoRoot !== original.repoRoot || caller.deploymentId !== original.deploymentId
            || !isDeepStrictEqual(caller.capabilities, original.capabilities)) return reportFail("REPORT_DENIED");
          return { deploymentId: caller.deploymentId, project: caller.repoKey, ticket: caller.ticket,
            actor: modeCapabilityActor(caller.capabilities), identitySha256: caller.identitySha256,
            canAdd: caller.profile !== READONLY_DOCUMENT_SESSION && caller.capabilities.policy.allow.includes("ticket.report-add") };
        } });
        return { content: [{ type: "text", text: boundJson(result) }], details: {} };
      } catch (error) {
        const failure = error instanceof ReportAttachmentError ? error : new ReportAttachmentError("REPORT_UNCERTAIN");
        return { content: [{ type: "text", text: failure.message }], details: { code: failure.code }, isError: true };
      }
    },
  };
}
