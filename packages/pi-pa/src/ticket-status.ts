import { realpathSync } from "node:fs";
import { TicketStore, TicketStatusError, TicketAdminError, ticketAdminService, ticketStatusService, parseTicketStatusRequest, getAiUsageDir, getTicketsDir } from "@pa-platform/pa-core";
import { authenticatePiDocumentCaller, authenticatePiDocumentCliProcess, documentTicketMutationContext, type PiDocumentCaller } from "./document-session.js";
import type { PiWorkflowContext } from "./workflow-native.js";

/** Retain the selected native tool and its authorization for retained sessions.
 * New local CLI requests use the ordinary ticket owner; matching historical
 * intents keep their original scope and recorded audit actor. */
export function executePiTicketStatus(raw: string, context?: PiWorkflowContext, initialIdentity?: string, signal?: AbortSignal): Record<string, unknown> {
  const request = parseTicketStatusRequest(raw);
  if (!context && initialIdentity === undefined) {
    const { action, ticket, project } = request;
    if (realpathSync(getAiUsageDir()) !== getAiUsageDir() || realpathSync(getTicketsDir()) !== getTicketsDir()) throw new TicketStatusError("TICKET_STATUS_INPUT");
    const store = new TicketStore(undefined, {}, false);
    const result = ticketAdminService(JSON.stringify(action === "inspect" ? { action, project, id: ticket } : {
      action: "set-status", project, id: ticket, requestId: request.requestId, expectedVersion: request.expectedVersion, status: request.status,
    }), { store, signal, local: !process.env.PA_DEPLOYMENT_ID, legacyDeploymentId: process.env.PA_DEPLOYMENT_ID, legacyStatus: true });
    const header = { schemaVersion: "pa-ticket-status-result/v1", action, ticket, project, status: result.status, version: result.version };
    return action === "inspect" ? { ...header, statuses: result.statuses, effect: "read-only" }
      : { ...header, appliedVersion: result.appliedVersion, requestId: result.requestId, reusedIntent: result.reusedIntent,
        effect: "administrative-status-only", executionAdmitted: false };
  }
  const authenticate = () => {
    let caller: PiDocumentCaller;
    try {
      if (signal?.aborted) throw Error();
      caller = context ? authenticatePiDocumentCaller(context) : authenticatePiDocumentCliProcess();
      if (initialIdentity !== undefined && caller.identitySha256 !== initialIdentity) throw Error();
      if (realpathSync(getAiUsageDir()) !== getAiUsageDir() || realpathSync(getTicketsDir()) !== getTicketsDir()) throw Error();
    } catch { throw new TicketStatusError("TICKET_STATUS_SESSION"); }
    return caller;
  };
  const caller = authenticate();
  const store = new TicketStore(undefined, documentTicketMutationContext(caller, "pa_ticket_status"));
  return ticketStatusService(raw, { store, authenticate });
}
export function runTicketStatusCommand(args: string[], io: { stdout(text: string): void; stderr(text: string): void }): number {
  if (args.length === 1 && args[0] === "--help") {
    io.stdout('Usage: ppa ticket-status --request <JSON>\nInspect an exact registered ticket, then use its version for a status edit. No document profile or active ticket association is needed on this local route. pa-ticket-status/v1: inspect(project,ticket), then set(project,ticket,requestId,expectedVersion,status). Preserve the same request after an uncertain result. Status edits do not publish, queue, accept or launch work.'); return 0;
  }
  try {
    if (args.length !== 2 || args[0] !== "--request") throw new TicketStatusError("TICKET_STATUS_INPUT");
    io.stdout(JSON.stringify(executePiTicketStatus(args[1]!))); return 0;
  } catch (error) {
    const failure = error instanceof TicketStatusError || error instanceof TicketAdminError ? error : new TicketStatusError("TICKET_STATUS_UNCERTAIN");
    io.stderr(failure.message); return 1;
  }
}
