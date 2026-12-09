import { Type } from "typebox";
import { TicketStore, parseTicketAdminRequest, assertTicketAdminPreflight, ticketAdminService, observeTicketAuditCaller, ordinaryReferenceService, parseOrdinaryReferenceRequest, isOrdinaryReferenceAdd, OrdinaryReferenceError, TicketAdminError, TicketCommentError, TicketCreateIntentError, TicketStatusError, TicketHandoffError, TicketPlanningIntentError, ticketAdminFail, workflowObject, workflowError, workflowDigest, workflowSha } from "@pa-platform/pa-core";
import { authenticatePiTicketCaller, authorizePiOrdinaryReference, type PiTicketContext } from "../ticket-session.js";
import type { PiToolDefinition, PiTicketAction } from "./index.js";
import { boundJson, MAX_TOOL_BYTES, MAX_TOOL_LINES } from "./tool-result.js";
import { bindingForPlan, projectPlannedActual, type PlannedActualProjection, type PlannedActualHost } from "@pa-platform/pa-core/tickets/planned-actual";
import { nativePlannedActualHost } from "../phase-report-native.js";

const project = Type.String({ pattern: "^[a-z][a-z0-9._-]{0,127}$", maxLength: 128 });
const id = Type.String({ pattern: "^[A-Z][A-Z0-9]*-[0-9]+$", maxLength: 64 });
const requestId = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", maxLength: 128 });
const expectedVersion = Type.String({ pattern: "^[a-f0-9]{64}$", maxLength: 64 });
const fields = Type.Object({
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })), summary: Type.Optional(Type.String({ maxLength: 8192 })),
  description: Type.Optional(Type.String({ maxLength: 32768 })),
  priority: Type.Optional(Type.String({ enum: ["critical", "high", "medium", "low"] })),
  estimate: Type.Optional(Type.String({ enum: ["XS", "S", "M", "L", "XL"] })),
  type: Type.Optional(Type.String({ enum: ["feature", "bug", "task", "review-request", "work-report", "fyi", "idea", "question"] })),
  assignee: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  tags: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64, uniqueItems: true })),
  blockedBy: Type.Optional(Type.Array(id, { maxItems: 64, uniqueItems: true })),
  from: Type.Optional(Type.String({ maxLength: 128 })), to: Type.Optional(Type.String({ maxLength: 128 })),
}, { additionalProperties: false, minProperties: 1 });
const administrativeActions = ["inspect", "create", "update", "set-status", "comment", "archive", "unarchive", "move"];
const managerActions = ["inspect", "create", "update", "comment", "read", "show", "list"];
const inspectParams = Type.Object({ action: Type.Literal("inspect"), project, id }, { additionalProperties: false });
const createParams = Type.Object({ action: Type.Literal("create"), project, requestId, fields }, { additionalProperties: false });
const updateParams = Type.Object({ action: Type.Literal("update"), project, id, expectedVersion, fields }, { additionalProperties: false });
const commentParams = Type.Object({ action: Type.Literal("comment"), project, id, content: Type.String({ minLength: 1, maxLength: 32768 }) }, { additionalProperties: false });
const readParams = Type.Object({
  action: Type.Union([Type.Literal("read"), Type.Literal("show"), Type.Literal("list")]),
  id: Type.Optional(id), search: Type.Optional(Type.String({ maxLength: 8192 })), plannedActual: Type.Optional(Type.Boolean()),
  reference: Type.Optional(Type.String()), candidate: Type.Optional(Type.String()),
  page: Type.Optional(Type.Object({ snapshot: Type.String({ pattern: "^[a-f0-9]{64}$" }), offset: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
}, { additionalProperties: false });
/** Shared ticket port without importing the composed extension/editor graph. */
export function createPaTicketTool(options: { store?: TicketStore; plannedActualHost?: PlannedActualHost; assertManagerCurrent?: (context: unknown) => void } = {}): PiToolDefinition {
  return {
    name: "pa_ticket", label: "PA Ticket", executionMode: "sequential", description: options.assertManagerCurrent
      ? "Read and inspect tickets; create an idea, append a comment or update ordinary fields through their native owner. Use requestId for create and the full snapshot version from inspect for update. No status transition, move, archive, association, document edit or workflow grant. Use pa_ticket_report for own-report attachments."
      : "Read/list and native typed administration for any registered project, independent of team/mode or document capability selection. inspect(project,id) returns snapshot metadata/version and the ticket when within 50 KiB/2000 lines; larger replies retain complete metadata and explicitly omit the body. create(project,requestId,fields) creates an idea using a stable original intent. update(project,id,expectedVersion,fields) applies only supplied administrative fields under full-snapshot CAS. After response loss inspect before another update. set-status(project,id,requestId,expectedVersion,status) uses the original durable status intent; preserve original coordinates on retry. Use status=cancelled for a soft cancellation. archive/unarchive and move use the inspected version; move takes destinationProject and returns the new ticket ID. comment(project,id,content) uses observed attribution when available. Legacy comment(id,author,content) resolves the project from the ticket and does not use author as identity. No document profile, active ticket association, source/Git fields, workflow or execution grant. The ticket owner checks data integrity under the ticket mutex. document(request) takes strict JSON with schemaVersion=pa-ticket-reference/v1, action, exact registered project and ticket. For new ordinary links on admitted authenticated foreground Pi routes, use preflight(proposedAction=add, artifact) per saved file and verify the whole batch at one ticket version before the first write. Preflight is read-only, not authorization. Add rechecks scope, version and source; it links non-primary or reuses the exact link without restamping. Requires own deployment producer on this route, not association to the target. Resolve is readback of an existing link, never preflight. To verify a report handback, include the original expectedArtifactSha256 on the resolve request; changed bytes stop readback. artifact={kind,producer,path,sha256 if analysis-package}; report-html uses reports/*.html and analysis-package uses plans/<slug>/analysis-package.json with its whole-file SHA-256. Edits take expectedVersion and requestId; preserve original action, version and ID after uncertain results. remove/replace take target (exact selector plus referenceSha256 from list). Files and protected links are unchanged. " + "Read, show, or list a PA ticket. With read/show, plannedActual=true discovers exact accessible Planned choices, including drafts and plans without Actual. reference reads Planned alone; add candidate for an exact comparison. Large projections return complete JSON fragments: concatenate content.text in page order, then parse JSON. Repeat the same selectors with page=pagination.next until next=null. A changed snapshot rejects continuation; restart the read, not the producer. No latest selection or acceptance authority is inferred.",
    parameters: options.assertManagerCurrent ? Type.Union([inspectParams, createParams, updateParams, commentParams, readParams]) : Type.Union([
      inspectParams,
      Type.Object({ action: Type.Literal("document"), request: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
      createParams, updateParams,
      Type.Object({ action: Type.Literal("set-status"), project, id, requestId, expectedVersion,
        status: Type.String({ enum: ["idea", "requirement-review", "pending-approval", "pending-implementation", "implementing", "review-uat", "done", "rejected", "cancelled"] }) }, { additionalProperties: false }),
      Type.Object({ action: Type.Union([Type.Literal("archive"), Type.Literal("unarchive")]), project, id, expectedVersion }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("move"), project, id, expectedVersion, destinationProject: project }, { additionalProperties: false }),
      commentParams,
      Type.Object({ action: Type.Literal("comment"), id, author: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}/[a-z][a-z0-9_-]{0,63}$", maxLength: 128 }), content: Type.String({ minLength: 1, maxLength: 32768 }) }, { additionalProperties: false }),
      readParams,
    ]),
    execute: async (_toolCallId, input, signal, _update, context) => {
      const assertCurrent = options.assertManagerCurrent ? () => options.assertManagerCurrent!(context) : undefined;
      if (assertCurrent) {
        try {
          if (!managerActions.includes(String(input.action)) || Object.hasOwn(input, "author") || signal?.aborted) ticketAdminFail("TICKET_ADMIN_SESSION");
          assertCurrent();
        } catch { return { content: [{ type: "text", text: new TicketAdminError("TICKET_ADMIN_SESSION").message }], details: {}, isError: true }; }
      }
      if (input.action === "document") {
        try {
          if (signal?.aborted) ticketAdminFail("TICKET_ADMIN_SESSION");
          if (Object.keys(input).length !== 2 || typeof input.request !== "string") throw new OrdinaryReferenceError("REFERENCE_INPUT");
          const parsed = parseOrdinaryReferenceRequest(input.request);
          const needsCustody = parsed.action === "preflight" || isOrdinaryReferenceAdd(parsed);
          const caller = parsed.action === "remove" || parsed.action === "replace" ? observeTicketAuditCaller(() => authenticatePiTicketCaller(context as PiTicketContext)) : undefined;
          const output = ordinaryReferenceService(input.request, options.store ?? new TicketStore(undefined, {}, false), {
            actor: caller ? `${caller.team}/${caller.mode}` : "unknown",
            authorizeAdd: needsCustody ? scope => signal?.aborted ? undefined : authorizePiOrdinaryReference(context as PiTicketContext, scope) : undefined,
          });
          return { content: [{ type: "text", text: boundJson(output) }], details: {} };
        } catch (error) {
          const failure = error instanceof OrdinaryReferenceError || error instanceof TicketAdminError ? error : new OrdinaryReferenceError("REFERENCE_UNCERTAIN");
          const cause = failure instanceof OrdinaryReferenceError ? failure.causeKind : undefined;
          return { content: [{ type: "text", text: failure.message }], details: { code: failure.code, ...(cause ? { cause } : {}) }, isError: true };
        }
      }
      if (!administrativeActions.includes(String(input.action))) return { content: [{ type: "text", text: boundJson(await ticketTool(input, options)) }], details: {} };
      try {
        const raw = JSON.stringify(input);
        const parsed = parseTicketAdminRequest(raw);
        if (signal?.aborted) ticketAdminFail("TICKET_ADMIN_SESSION");
        // Reject invalid creation before initializing an absent directory.
        if (parsed.action === "create") assertTicketAdminPreflight(parsed, options.store ?? new TicketStore(undefined, {}, false));
        const store = options.store ?? new TicketStore(undefined, {}, parsed.action === "create");
        const result = ticketAdminService(raw, { store, signal, assertCurrent, legacyDeploymentId: process.env.PA_DEPLOYMENT_ID,
          authenticate: () => authenticatePiTicketCaller(context as PiTicketContext) });
        const output = fitsTool(result) ? result : { action: result.action, id: result.id, project: result.project, status: result.status,
          version: result.version, requestId: result.requestId, reusedIntent: result.reusedIntent, appliedVersion: result.appliedVersion,
          executionAdmitted: false, output: "bounded-summary-body-omitted",
          notice: "The body exceeds 50 KiB or 2000 lines; result metadata is complete. Read ticket content separately. Do not repeat a mutation solely for a larger reply." };
        return { content: [{ type: "text", text: boundJson(output) }], details: {} };
      } catch (error) {
        const failure = error instanceof TicketCommentError ? error
          : input.action === "comment" && (!(error instanceof TicketAdminError) || error.code === "TICKET_ADMIN_UNAVAILABLE") ? new TicketCommentError("TICKET_COMMENT_UNCERTAIN")
            : error instanceof TicketAdminError || error instanceof TicketCreateIntentError || error instanceof TicketStatusError || error instanceof TicketHandoffError || error instanceof TicketPlanningIntentError ? error : new TicketAdminError("TICKET_ADMIN_UNAVAILABLE");
        return { content: [{ type: "text", text: failure.message }], details: { code: failure.code }, isError: true };
      }
    },
  };
}

async function ticketTool(input: Record<string, unknown>, options: { store?: TicketStore; plannedActualHost?: PlannedActualHost }): Promise<unknown> {
  const action = ticketActionInput(input);
  const store = options.store ?? new TicketStore(undefined, {}, false);
  if (Object.hasOwn(input, "page") && action !== "read" && action !== "show") throw workflowError();
  if ((action === "read" || action === "show") && (input.plannedActual === true || Object.hasOwn(input, "reference") || Object.hasOwn(input, "candidate") || Object.hasOwn(input, "page"))) {
    workflowObject(input, ["action", "id", ...["plannedActual", "reference", "candidate", "page"].filter(key => Object.hasOwn(input, key))]);
    if (Object.hasOwn(input, "plannedActual") && typeof input.plannedActual !== "boolean") throw workflowError();
    if (Object.hasOwn(input, "reference") && (typeof input.reference !== "string" || !input.reference.length)) throw workflowError();
    if (Object.hasOwn(input, "candidate") && (typeof input.candidate !== "string" || typeof input.reference !== "string")) throw workflowError();
    const page = parsePage(input.page);
    const ticket = store.get(stringInput(input, "id"));
    const candidate = typeof input.candidate === "string" ? workflowSha(input.candidate, 40) : undefined;
    const projection: PlannedActualProjection = ticket
      ? await projectPlannedActual(ticket, typeof input.reference === "string" ? input.reference : undefined, candidate, options.plannedActualHost ?? nativePlannedActualHost())
      : { state: "missing", actuals: [], unmatched: [], issues: [] };
    return projectionPage(projection, candidate, page);
  }
  if (action === "read" || action === "show") {
    workflowObject(input, ["action", "id"]);
    return store.get(stringInput(input, "id")) ?? { error: "Ticket not found" };
  }
  workflowObject(input, ["action", ...(Object.hasOwn(input, "search") ? ["search"] : [])]);
  return store.list({ search: typeof input.search === "string" ? input.search : undefined });
}

interface ProjectionPageCoordinate { snapshot: string; offset: number }
function parsePage(value: unknown): ProjectionPageCoordinate | undefined {
  if (value === undefined) return undefined;
  const page = workflowObject(value, ["snapshot", "offset"]);
  if (!Number.isSafeInteger(page.offset) || Number(page.offset) < 0) throw workflowError();
  return { snapshot: workflowSha(page.snapshot), offset: Number(page.offset) };
}
function fitsTool(value: unknown): boolean {
  const encoded = JSON.stringify(value, null, 2);
  return Buffer.byteLength(encoded, "utf8") <= MAX_TOOL_BYTES && encoded.split("\n").length <= MAX_TOOL_LINES;
}
/** Normal ticket dispatch owns continuation, before the unchanged global limiter.
 * Fragments encode the ENTIRE projection, not a preview or protected-store path.
 * The digest detects changed bindings, attachments, issues or evidence between reads. */
function projectionPage(projection: PlannedActualProjection, candidate: string | undefined, page: ProjectionPageCoordinate | undefined): unknown {
  const issues: Partial<Record<PlannedActualProjection["issues"][number]["state"], number>> = {};
  for (const issue of projection.issues) issues[issue.state] = (issues[issue.state] ?? 0) + 1;
  const evidence: { class: string; state: string; applicability: string; count: number }[] = [];
  for (const actual of projection.actuals) for (const fact of actual.evidence) {
    const applicability = fact.applicability ?? "current";
    const group = evidence.find(e => e.class === fact.class && e.state === fact.state && e.applicability === applicability);
    if (group) group.count++; else evidence.push({ class: fact.class, state: fact.state, applicability, count: 1 });
  }
  const plan = projection.planned;
  const selection = plan ? { reference: plan.reference, deliverySha256: plan.deliverySha256,
    binding: candidate ? bindingForPlan(plan, candidate) : { repository: plan.repository, ticket: plan.ticket, subjectSha256: plan.subjectSha256, revision: plan.revision, manifestSha256: plan.manifestSha256 } } : null;
  // Include the selected binding even when no Actual is present, so changing
  // candidates cannot reuse continuation for the same empty comparison.
  const json = JSON.stringify({ ...projection, selection }), snapshot = workflowDigest(json), offset = page?.offset ?? 0;
  if ((page && page.snapshot !== snapshot) || offset >= json.length || (offset > 0 && /[\uD800-\uDBFF]/.test(json[offset - 1]!))) throw workflowError();
  const header = { state: projection.state, selection,
    summary: { choices: projection.choices?.length ?? 0, actuals: projection.actuals.length, unmatched: projection.unmatched.length, issues, evidence } };
  const pagination = (end: number) => ({ snapshot, offset, total: json.length, next: end < json.length ? { snapshot, offset: end } : null });
  const structured = { ...projection, ...header, pagination: pagination(json.length) };
  if (offset === 0 && fitsTool(structured)) return structured;
  const fragment = (end: number) => ({ ...header, pagination: pagination(end), content: { encoding: "json-fragment", text: json.slice(offset, end) } });
  let low = offset + 1, high = json.length, end = offset;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const safeEnd = /[\uD800-\uDBFF]/.test(json[middle - 1]!) ? middle - 1 : middle;
    if (fitsTool(fragment(safeEnd))) { end = safeEnd; low = middle + 1; } else high = middle - 1;
  }
  if (end <= offset) throw workflowError();
  return fragment(end);
}

function ticketActionInput(input: Record<string, unknown>): PiTicketAction {
  const action = stringInput(input, "action");
  if (action === "read" || action === "show" || action === "list") return action;
  throw workflowError();
}

function stringInput(input: Record<string, unknown>, key: string): string { const value = input[key]; if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required.`); return value; }
