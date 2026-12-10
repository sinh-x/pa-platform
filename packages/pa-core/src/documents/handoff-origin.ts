import type Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import { isModeCapabilitySession, hasModeResources, modeCapabilitySessionMatches, modeCapabilityRouteMatches, modeCapabilityActor, parseHistoricalHandoffBinding } from "../mode-capabilities.js";
import type { TicketStore } from "../tickets/store.js";
import { digest, object, strictJson, text } from "../workflows/contracts.js";
import { handoffBranchIntentSha, type HandoffBranchIntent, type LocalHandoffReviewSubject } from "./handoff-contract.js";
import { nativeHandoffPlanIdentity } from "./handoff-planning.js";
import { documentReject } from "./package-contract.js";

/** Read-only provenance verification for saved Planned/Actual references.
 * Never authenticates a current caller or grants retired capabilities. */
export function verifyLocalReviewOrigin(db: Database.Database, tickets: TicketStore, subject: LocalHandoffReviewSubject, intent: HandoffBranchIntent): void {
  const fields = ["event", "note", "runtime", "binary", "team", "mode", "repo", "repo_root", "worktree_root", "rogue_one", "builder_authority", "treehouse_path", "ticket_slot_id", "repository_permit", "parent_deployment_id", "resumed_from_deployment_id", "fallback", "review_checkout", "ticket_worktree_selection", "mode_capability_binding", "ticket_id", "previous_ticket_id", "actor"];
  const rows = db.prepare(`SELECT ${fields.join(",")} FROM registry_events WHERE deployment_id=? ORDER BY id LIMIT 1025`).all(subject.origin.deploymentId);
  if (rows.length > 1024) documentReject("DOCUMENT_UNCERTAIN");
  const events = rows.map(value => object(value, fields));
  const starts = events.filter(e => e.event === "started"), start = starts[0];
  if (starts.length !== 1 || !start || !isModeCapabilitySession(start.note) || start.runtime !== "pi" || start.binary !== "ppa"
    || start.repo !== intent.repository.root
    || start.repo_root !== intent.repository.root || start.worktree_root !== intent.repository.root
    || start.rogue_one || start.builder_authority || start.treehouse_path || start.ticket_slot_id || start.repository_permit
    || start.parent_deployment_id || start.resumed_from_deployment_id || start.fallback || start.review_checkout || start.ticket_worktree_selection) documentReject("DOCUMENT_AUTHORITY");
  let raw: string, binding: ReturnType<typeof parseHistoricalHandoffBinding>;
  try {
    raw = text(start.mode_capability_binding, undefined, 65536);
    binding = parseHistoricalHandoffBinding(strictJson(Buffer.from(raw), 65536));
  } catch { return documentReject("DOCUMENT_AUTHORITY"); }
  if (JSON.stringify(binding) !== raw || !modeCapabilitySessionMatches(binding, start.note) || !modeCapabilityRouteMatches(binding, start.team, start.mode)
    || hasModeResources(binding) && binding.repoKey !== intent.repository.key || digest(raw) !== subject.selectionSha256
    || !["document.local-review", "document.handoff", "document.package"].every(id => binding.policy.allow.includes(id))) documentReject("DOCUMENT_AUTHORITY");
  let associated = start.ticket_id || null;
  const edges = events.filter(e => e.event === "ticket-associated");
  if (edges.length > 1) documentReject("DOCUMENT_AUTHORITY");
  for (const edge of edges) {
    if (associated !== null || edge.previous_ticket_id || edge.actor !== modeCapabilityActor(binding) || edge.ticket_id !== intent.ticket) documentReject("DOCUMENT_AUTHORITY");
    associated = edge.ticket_id;
  }
  if (associated !== intent.ticket) documentReject("DOCUMENT_AUTHORITY");
  const originCoordinates = { identitySha256: subject.callerIdentitySha256, selectionSha256: subject.selectionSha256,
    deploymentId: subject.origin.deploymentId, sessionId: subject.origin.sessionId, repoKey: intent.repository.key, repoRoot: intent.repository.root, ticket: intent.ticket };
  if (!isDeepStrictEqual(nativeHandoffPlanIdentity(originCoordinates, intent.requestId), subject.origin.planIdentity)) documentReject("DOCUMENT_AUTHORITY");
  const plan = tickets.inspectHandoffWithIntent(subject.origin.planIdentity);
  if (!plan?.complete || plan.record.actor !== modeCapabilityActor(binding) || plan.record.change.kind !== "plan"
    || handoffBranchIntentSha(plan.record.change.intent) !== handoffBranchIntentSha(intent)
    || plan.record.after.id !== intent.ticket || plan.record.after.project !== intent.repository.key
    || subject.callerIdentitySha256 !== intent.callerIdentitySha256) documentReject("DOCUMENT_AUTHORITY");
}
