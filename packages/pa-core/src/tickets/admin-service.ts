import { loadReposYaml } from "../repos.js";
import { assertNoSensitiveMatch } from "../sensitive-patterns.js";
import { sanitizeTextInput } from "../deploy/control.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { creationDigest } from "./create-intent.js";
import { validatePlanningPatch } from "./planning-intent.js";
import { assertOrdinaryTicketIntegrity } from "./status-service.js";
import { TICKET_STATUSES, statusVersion } from "./status-intent.js";
import { isCanonicalTicketId, validateAssignee, validateAuthor } from "./validate.js";
import type { TicketStore } from "./store.js";
import type { CreateTicketInput, Ticket, TicketStatus } from "./types.js";

export type TicketAdminFields = Partial<Pick<Ticket, "title" | "summary" | "description" | "priority" | "estimate" | "type" | "assignee" | "tags" | "blockedBy" | "from" | "to">>;
export type TicketAdminRequest =
  | { action: "inspect"; project: string; id: string }
  | { action: "create"; project: string; requestId: string; fields: TicketAdminFields }
  | { action: "update"; project: string; id: string; expectedVersion: string; fields: TicketAdminFields }
  | { action: "set-status"; project: string; id: string; requestId: string; expectedVersion: string; status: TicketStatus }
  | { action: "archive" | "unarchive"; project: string; id: string; expectedVersion: string }
  | { action: "move"; project: string; id: string; expectedVersion: string; destinationProject: string }
  | { action: "comment"; project: string; id: string; content: string };
export type TicketAdminInputRequest = TicketAdminRequest | { action: "comment"; id: string; author: string; content: string };
/** Trusted adapter output only. A request cannot choose its actor or privilege. */
export interface TicketAdminCaller { deploymentId: string; repoKey: string; team: string; mode: string; identitySha256: string }
export type TicketAdminCode = "TICKET_ADMIN_INPUT" | "TICKET_ADMIN_SESSION" | "TICKET_ADMIN_STALE" | "TICKET_ADMIN_INTEGRITY" | "TICKET_ADMIN_UNAVAILABLE";
export class TicketAdminError extends Error {
  constructor(readonly code: TicketAdminCode, inspectTarget = false) {
    const [headline, reason, action, resume] = inspectTarget ? [
      "Ticket inspection stopped: the exact project and ticket were not verified.",
      "The project key is not registered or the exact ticket is not available under that key. This request returned no ticket and did not switch projects.",
      "Confirm the registered project key with the project owner, or use an authorized ticket lookup to confirm the project.",
      "Repeat inspection only with the confirmed registered key and exact ticket ID.",
    ] : {
      TICKET_ADMIN_INPUT: ["Ticket request not accepted.", "The request, registered target, field values or current ticket state did not satisfy the operation's rules.", "Inspect the target ticket and check the requested fields or state.", "Submit a corrected request after confirming the current ticket and operation rules."],
      TICKET_ADMIN_SESSION: ["Ticket request not started on this route.", "The tool call was cancelled or its host could not establish the required session boundary.", "Check the current tool call with the runtime owner.", "Continue only after the host admits a current invocation."],
      TICKET_ADMIN_STALE: ["Ticket edit not started: the ticket changed.", "The current ticket no longer matches the inspected version.", "Inspect the current ticket and compare it with the intended edit.", "If the edit is still needed, prepare a new request with the current version. The write rechecks it."],
      TICKET_ADMIN_INTEGRITY: ["Ticket edit blocked by retained data.", "A protected record or unfinished transaction conflicts with this edit or could not be verified.", "Ask the record owner to inspect the same ticket and retained evidence.", "Continue only when the owner establishes that the edit is compatible; the write rechecks the evidence."],
      TICKET_ADMIN_UNAVAILABLE: ["Ticket operation outcome is unverified.", "The result could not be read back. A partial effect is possible.", "Ask the ticket owner to inspect the ticket and the original request.", "Reconcile the original effect before repeating it. Do not substitute a new request ID or version."],
    }[code];
    super(`${headline}\nCondition: Ticket administration did not return a verified result.\nSource: Ticket administration (${code}).\nReason: ${reason}\nCorrection: ${action} Impact: read-only. Actor: agent or operator. New approval: not required to ask or inspect. Prerequisite: keep the original request, including its ID and version if supplied.\nResume Action: ${resume}`);
  }
}
export const ticketAdminFail = (code: TicketAdminCode): never => { throw new TicketAdminError(code); };
const fail = (): never => ticketAdminFail("TICKET_ADMIN_INPUT");
const projectKey = /^[a-z][a-z0-9._-]{0,127}$/;
const token = (v: unknown, pattern: RegExp): v is string => typeof v === "string" && pattern.test(v) && v === v.trim();
function text(value: unknown, max: number, nonempty = false): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > max || nonempty && !value.trim()
    || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) return fail();
  try { assertNoSensitiveMatch("content", value); } catch { return fail(); }
  const clean = sanitizeTextInput(value).sanitized;
  if (nonempty && !clean.trim()) return fail();
  try { assertNoSensitiveMatch("content", clean); } catch { return fail(); }
  return clean;
}
export function validateTicketAdminFields(value: unknown): TicketAdminFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const row = value as Record<string, unknown>, keys = Object.keys(row), result: TicketAdminFields = {};
  if (!keys.length || keys.length > 11) return fail();
  for (const key of keys) {
    const v = row[key];
    if (["title", "summary", "description", "priority", "estimate"].includes(key)) {
      const cleaned = text(v, key === "description" ? 32768 : key === "summary" ? 8192 : 1024, key === "title");
      Object.assign(result, validatePlanningPatch({ [key]: cleaned }));
    } else if (key === "type") {
      if (typeof v !== "string" || !["feature", "bug", "task", "review-request", "work-report", "fyi", "idea", "question"].includes(v)) return fail();
      result.type = v as Ticket["type"];
    } else if (key === "assignee") {
      const assignee = text(v, 128, true);
      // Avoid the legacy bare-name warning path and its untrusted stderr output.
      if (assignee !== "sinh" && !/^[a-z][a-z0-9_-]{0,63}(\/[a-z][a-z0-9_-]{0,63})?$/.test(assignee)) return fail();
      try { validateAuthor(assignee); validateAssignee(assignee); } catch { return fail(); }
      result.assignee = assignee;
    } else if (key === "tags" || key === "blockedBy") {
      if (!Array.isArray(v) || v.length > 64) return fail();
      const values = v.map(item => text(item, key === "tags" ? 128 : 64, true));
      if (new Set(values).size !== values.length || key === "blockedBy" && values.some(item => !isCanonicalTicketId(item))) return fail();
      result[key] = values;
    } else if (key === "from" || key === "to") result[key] = text(v, 128);
    else return fail();
  }
  return result;
}
/** Strict duplicate-key/UTF-8 JSON boundary, also used on direct native calls. */
export function parseTicketAdminRequest(raw: string): TicketAdminInputRequest {
  try {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 65536) return fail();
    const row = parseReviewEvidenceJson(Buffer.from(raw), "ticket-admin") as Record<string, unknown>;
    if (!row || typeof row !== "object" || Array.isArray(row)) return fail();
    const legacyComment = row.action === "comment" && !Object.hasOwn(row, "project");
    const fields = row.action === "inspect" ? ["action", "project", "id"] : row.action === "create" ? ["action", "project", "requestId", "fields"]
      : row.action === "update" ? ["action", "project", "id", "expectedVersion", "fields"]
        : row.action === "set-status" ? ["action", "project", "id", "requestId", "expectedVersion", "status"]
          : row.action === "comment" ? legacyComment ? ["action", "id", "author", "content"] : ["action", "project", "id", "content"]
            : row.action === "archive" || row.action === "unarchive" ? ["action", "project", "id", "expectedVersion"]
              : row.action === "move" ? ["action", "project", "id", "expectedVersion", "destinationProject"] : [];
    if (!fields.length || Object.keys(row).length !== fields.length || Object.keys(row).some(k => !fields.includes(k))
      || (!legacyComment && !token(row.project, projectKey))
      || row.action === "move" && (!token(row.destinationProject, projectKey) || row.destinationProject === row.project)
      || legacyComment && !token(row.author, /^[a-z][a-z0-9_-]{0,63}\/[a-z][a-z0-9_-]{0,63}$/) || row.action !== "create" && !isCanonicalTicketId(row.id)
      || fields.includes("requestId") && !token(row.requestId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      || fields.includes("expectedVersion") && !token(row.expectedVersion, /^[a-f0-9]{64}$/)
      || row.action === "set-status" && !TICKET_STATUSES.includes(row.status as TicketStatus)) return fail();
    if (fields.includes("fields")) {
      const checked = validateTicketAdminFields(row.fields);
      if (row.action === "create" && !checked.title) return fail();
    }
    if (row.action === "comment") text(row.content, 32768, true);
    return row as unknown as TicketAdminInputRequest;
  } catch { return fail(); }
}
/** The legacy author field is a compatibility label, not audit identity or
 * permission. Project lookup uses the canonical ticket, never an ID prefix. */
export function normalizeTicketAdminRequest(request: TicketAdminInputRequest, store: Pick<TicketStore, "get">): TicketAdminRequest {
  if (request.action !== "comment" || !("author" in request)) return request;
  const ticket = store.get(request.id);
  if (!ticket) return fail();
  return { action: "comment", project: ticket.project, id: request.id, content: request.content };
}
/** Read-only semantic boundary, safe before writable store/context construction.
 * This is an early rejection only; the owner repeats these checks under lock. */
export function assertTicketAdminPreflight(request: TicketAdminRequest, store: Pick<TicketStore, "get">): void {
  if (request.action === "inspect") { inspectExactTarget(request, store); return; }
  const repos = loadReposYaml();
  if (!Object.hasOwn(repos, request.project) || request.action === "move" && !Object.hasOwn(repos, request.destinationProject)) return fail();
  if (request.action === "create") assertTicketAdminCandidate(ticketAdminCreateInput(request));
  else {
    const ticket = store.get(request.id);
    if (!ticket || ticket.id !== request.id || ticket.project !== request.project) return fail();
  }
}
function inspectExactTarget(request: Extract<TicketAdminRequest, { action: "inspect" }>, store: Pick<TicketStore, "get">): Ticket {
  const reject = (): never => { throw new TicketAdminError("TICKET_ADMIN_INPUT", true); };
  if (!Object.hasOwn(loadReposYaml(), request.project)) return reject();
  const ticket = store.get(request.id);
  if (!ticket || ticket.id !== request.id || ticket.project !== request.project) return reject();
  return ticket;
}
function ticketAdminCreateInput(request: Extract<TicketAdminRequest, { action: "create" }>): CreateTicketInput {
  const fields = validateTicketAdminFields({ assignee: "sinh", ...request.fields });
  return { summary: "", description: "", status: "idea", priority: "medium", type: "task", assignee: "sinh", estimate: "M",
    from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [], ...fields, title: fields.title!, project: request.project };
}
/** Recheck exact serialized candidate AND individual strings without transforming
 * it. The current sensitive-input policy is loaded at each effect fence. */
export function assertTicketAdminCandidate(ticket: Ticket | CreateTicketInput): void {
  const check = (value: unknown): void => {
    if (typeof value === "string") assertNoSensitiveMatch("content", value);
    else if (Array.isArray(value)) value.forEach(check);
    else if (value && typeof value === "object") Object.values(value).forEach(check);
  };
  try { check(ticket); assertNoSensitiveMatch("content", JSON.stringify(ticket)); } catch { return fail(); }
}
export function observeTicketAuditCaller(observe?: () => TicketAdminCaller | undefined): TicketAdminCaller | undefined {
  try {
    const current = observe?.();
    if (current && token(current.deploymentId, /^d-[a-f0-9]{6}$/) && token(current.identitySha256, /^[a-f0-9]{64}$/)
      && token(current.team, /^[a-z][a-z0-9_-]{0,63}$/) && token(current.mode, /^[a-z][a-z0-9_-]{0,63}$/)) return current;
  } catch { /* Optional observation, never effect admission. */ }
}

/** The local/native ordinary data contract. Frontend registration and transport
 * restrictions are independent. No use of the optional actor to authorize an edit. */
export function ticketAdminService(raw: string, owner: { store: TicketStore;
  /** Authenticate audit attribution if available; never authorizes an action. */
  authenticate?: () => TicketAdminCaller | undefined;
  /** An owning transport may require current caller proof in addition to audit attribution. */
  assertCurrent?: () => void;
  local?: boolean; legacyDeploymentId?: string; legacyStatus?: boolean; signal?: AbortSignal }): Record<string, unknown> {
  const parsed = parseTicketAdminRequest(raw);
  const request = normalizeTicketAdminRequest(parsed, owner.store);
  const checkTarget = () => assertTicketAdminPreflight(request, owner.store);
  const checkSignal = () => { if (owner.signal?.aborted) ticketAdminFail("TICKET_ADMIN_SESSION"); owner.assertCurrent?.(); };
  const result = (ticket: Ticket, extra: Record<string, unknown> = {}) => ({ action: request.action, id: ticket.id, project: ticket.project,
    status: ticket.status, version: statusVersion(ticket), executionAdmitted: false, ...extra });
  if (request.action === "inspect") {
    const ticket = inspectExactTarget(request, owner.store);
    checkSignal();
    return result(ticket, { ticket, statuses: TICKET_STATUSES, effect: "read-only" });
  }
  checkTarget();
  checkSignal();
  const caller = observeTicketAuditCaller(owner.authenticate);
  const actor = caller ? `${caller.team}/${caller.mode}` : owner.local ? "local" : "unknown";
  return owner.store.withWorkflowTransaction(() => {
    const check = () => { checkSignal(); checkTarget(); };
    check();
    const scope = creationDigest({ domain: "ordinary-ticket-admin/v1", project: request.project });
    // Environment is a lookup hint only. Never recast an existing on-disk
    // intent into a new namespace or use its recorded actor for a new effect.
    const deploymentId = caller?.deploymentId ?? owner.legacyDeploymentId;
    const previousScopes = token(deploymentId, /^d-[a-f0-9]{6}$/) ? [
      creationDigest({ domain: "native-ticket-admin/v1", deploymentId, project: request.project }),
      ...(owner.legacyStatus ? [creationDigest({ domain: "requirements-status/v1", deploymentId, project: request.project })] : []),
    ] : [];
    if (request.action === "create") {
      const { actor: recordedActor, ...identity } = owner.store.ordinaryIntent("create", scope, previousScopes, request.requestId, actor);
      const created = owner.store.createWithIntent(ticketAdminCreateInput(request), recordedActor, identity,
        { requestBinding: creationDigest(request), assertCurrent: check, assertCandidate: assertTicketAdminCandidate });
      return result(created.ticket, { requestId: request.requestId, reusedIntent: created.reused });
    }
    const ticket = owner.store.get(request.id)!;
    const checkIntegrity = () => {
      check();
      assertOrdinaryTicketIntegrity(owner.store.get(request.id)!, request.action === "move" ? "move" : request.action === "comment" ? "comment" : "edit");
    };
    if (request.action === "set-status") {
      const { actor: recordedActor, ...identity } = owner.store.ordinaryIntent("status", scope, previousScopes, request.requestId, actor);
      const changed = owner.store.setOrdinaryStatusWithIntent(request.id, request.expectedVersion, request.status, recordedActor,
        identity, { assertCurrent: checkIntegrity, assertCandidate: assertTicketAdminCandidate });
      return result(changed.ticket, { requestId: request.requestId, reusedIntent: changed.reused, appliedVersion: changed.appliedVersion });
    }
    if (request.action === "comment") {
      checkIntegrity();
      owner.store.assertCommentAppendCompatible(request.id);
      const comment = owner.store.comment(request.id, actor, text(request.content, 32768, true), candidate => { checkSignal(); assertTicketAdminCandidate(candidate); });
      return result(owner.store.get(request.id)!, { comment });
    }
    if (statusVersion(ticket) !== request.expectedVersion) ticketAdminFail("TICKET_ADMIN_STALE");
    checkIntegrity();
    if (request.action !== "update") owner.store.assertHandoffSettled(request.id);
    if (request.action === "move") return result(owner.store.moveOrdinaryTicket(request.id, request.destinationProject, actor), { previousId: request.id });
    if (request.action === "archive" || request.action === "unarchive") {
      return result(owner.store.updateOrdinaryTicket(request.id, {}, actor, { archive: request.action === "archive" }), { effect: "archive-tag-only" });
    }
    if (request.action !== "update") return fail();
    const patch = validateTicketAdminFields(request.fields);
    return result(owner.store.updateAdministrativeFields(request.id, request.expectedVersion, patch, actor, checkSignal), { effect: "administrative-fields-only" });
  });
}
