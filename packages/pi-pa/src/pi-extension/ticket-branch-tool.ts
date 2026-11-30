import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { BranchObservationError, ticketBranchObservation, workflowDigest } from "@pa-platform/pa-core";
import { authenticatePiDocumentPlanObserver, type PiDocumentCaller } from "../document-session.js";
import type { PiToolDefinition } from "./index.js";
import type { PiPreparationContext } from "./prepared-workflow.js";
import { boundJson } from "./tool-result.js";

export function createTicketBranchTool(original: PiDocumentCaller, lifetime: AbortSignal): PiToolDefinition {
  return { name: "pa_ticket_branch", label: "PA Ticket Branch Observation", executionMode: "sequential",
    description: "Read-only local ref and ticket-link observation for your exact registered repository and associated ticket, independent of Treehouse checkout or lease. Send one pa-ticket-branch/v1 JSON request. capabilities needs only schemaVersion/action. inspect needs repository (registered key), ticket; optionally specify the exact ticket branch and/or original operation {subjectSha256,decisionId} from the native handoff owner. This tool never prepares or reconciles writes and cannot grant authority or readiness. Use the existing separately selected and admitted requirements handoff owner for exact remaining effects.",
    parameters: Type.Object({ request: Type.String({ maxLength: 4096 }) }, { additionalProperties: false }),
    execute: async (_id, input, signal, _update, context) => {
      try {
        if (Object.keys(input).length !== 1 || typeof input.request !== "string") throw new BranchObservationError("BRANCH_INPUT");
        const result = ticketBranchObservation(input.request, () => {
          if (signal?.aborted || lifetime.aborted) throw new BranchObservationError("BRANCH_DENIED");
          let caller: PiDocumentCaller;
          try { caller = authenticatePiDocumentPlanObserver(context as PiPreparationContext); } catch { throw new BranchObservationError("BRANCH_DENIED"); }
          if (!caller.capabilities?.policy.allow.includes("ticket.branch-observe") || !original.sessionId || caller.sessionId !== original.sessionId
            || caller.repoKey !== original.repoKey || caller.repoRoot !== original.repoRoot || caller.deploymentId !== original.deploymentId
            || !isDeepStrictEqual(caller.capabilities, original.capabilities)) throw new BranchObservationError("BRANCH_DENIED");
          return { deploymentId: caller.deploymentId, repoKey: caller.repoKey, repoRoot: caller.repoRoot, ticket: caller.ticket, identitySha256: caller.identitySha256,
            ...(caller.handoffIdentitySha256 && caller.sessionId ? { handoff: { identitySha256: caller.handoffIdentitySha256, sessionId: caller.sessionId,
              selectionSha256: workflowDigest(JSON.stringify(caller.capabilities)) } } : {}) };
        });
        return { content: [{ type: "text", text: boundJson(result) }], details: {} };
      } catch (error) {
        const failure = error instanceof BranchObservationError ? error : new BranchObservationError("BRANCH_UNVERIFIED");
        return { content: [{ type: "text", text: failure.message }], details: { code: failure.code }, isError: true };
      }
    },
  };
}
