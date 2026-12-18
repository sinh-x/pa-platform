import { creationDigest } from "../tickets/create-intent.js";
import type { Ticket } from "../tickets/types.js";

// Stored handoff histories and branch observation still need the original
// digest inputs, even though native intake and planning have been retired.
export interface NativeHandoffPlanningCaller {
  deploymentId: string;
  sessionId: string;
  repoKey: string;
  repoRoot: string;
  selectionSha256: string;
  identitySha256: string;
  ticket: string;
}

export function nativeHandoffTicketVersion(ticket: Ticket): string { return creationDigest(ticket); }
export function nativeHandoffPlanIdentity(caller: NativeHandoffPlanningCaller, requestId: string) {
  return { scope: creationDigest({ domain: "pa-handoff-plan/v1", deploymentId: caller.deploymentId, sessionId: caller.sessionId,
    identitySha256: caller.identitySha256, selectionSha256: caller.selectionSha256, repoKey: caller.repoKey, repoRoot: caller.repoRoot, ticket: caller.ticket }), requestId };
}
