import { spawn } from "node:child_process";
import { assertOrdinaryReportRef, ReportAttachmentError, readReportIntents, reportAudit, reportAuditComplete, reportFail, reportIntentName, reportRefMatches, type ReportAdd, type ReportIntent } from "./report-attachment.js";
import { checkOrdinaryReferenceSource, isOrdinaryReferenceAdd, ordinaryReferenceAddFence, ordinaryReferenceAudit, ordinaryReferenceAuditComplete, ordinaryReferenceCandidate, ordinaryReferenceIntentName, planOrdinaryReference, readOrdinaryReferenceIntents, projectOrdinaryRef, referenceFail, type OrdinaryReferenceMutation, type OrdinaryReferenceIntent, type OrdinaryReferenceOwner } from "./ordinary-reference.js";
import { commentFail, TicketCommentError } from "./comment-admission.js";
import { assertTicketAdminCandidate, validateTicketAdminFields, ticketAdminFail, type TicketAdminFields } from "./admin-service.js";
import { TicketHandoffError, handoffKey, handoffFail, parseTicketHandoffChange, handoffCandidate, readHandoffIntent, handoffIntents, publishHandoffIntent, handoffAudit, handoffAuditComplete, type TicketHandoffChange, type TicketHandoffHooks } from "./handoff-intent.js";
import { statusFail, statusKey, statusVersion, statusCandidate, statusIntents, readStatusIntent, publishStatusIntent, statusAudit, statusAuditComplete, TICKET_STATUSES, type TicketStatusHooks, type TicketStatusIntent } from "./status-intent.js";
import { assertOrdinaryTicketIntegrity, assertTicketAdminOwner, assertWorkflowQueueTicketOwner, withTicketRegistryCustody } from "./status-service.js";
import { TicketPlanningIntentError, ticketPlanningVersion, validatePlanningPatch, validPlanningDigest, assertPlanningScope, planningKey, readPlanningIntent, planningIntents, publishPlanningIntent, planningAudit, planningAuditComplete, type TicketPlanningPatch, type TicketPlanningHooks } from "./planning-intent.js";
import { AdvisoryFiles } from "../operations/files.js";
import { AUTO_DRAFT_APPEND_ACTOR, AutoDraftTicketAppendError, parseAutoDraftTicketAppend, autoDraftTicketVersion, autoDraftAppendKey, assertAutoDraftAppendScope, autoDraftAppendCandidate, readAutoDraftAppendIntent, autoDraftAppendIntents, autoDraftAppendAudit, autoDraftAppendAuditComplete, type AutoDraftAppendIntent, type AutoDraftTicketAppendHooks } from "./auto-draft-append.js";
import { parseReviewEvidenceJson } from "../validation/review-contract.js";
import { TicketCreateIntentError, creationDigest, creationKey, creationReservations, publishCreationIntent, readCreationIntent, type TicketCreateIntentIdentity, type TicketCreateIntentHooks, type TicketCreateIntentRecord } from "./create-intent.js";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getTicketsDir } from "../paths.js";
import { resolveProject } from "../repos.js";
import { nowUtc, parseTimestamp } from "../time.js";
import { resolveLinkedBranch, resolveLinkedCommit } from "./git-validation.js";
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from "./types.js";
import { isCanonicalTicketId, matchAssignee } from "./validate.js";
import { parseModeCapabilityBinding } from "../mode-capabilities.js";
import { queryDeploymentStatus } from "../registry/index.js";
import type { EffectIntent } from "../workflows/service.js";
import type { AddDocRefInput, AddLinkedBranchInput, AddLinkedCommitInput, AuditEntry, Comment, CounterStore, CreateTicketInput, DocRef, LinkedBranch, LinkedCommit, SubTicket, Ticket, TicketListFilters, TicketStatus, UpdateTicketInput } from "./types.js";

const VALID_STATUSES = new Set<TicketStatus>([...ACTIVE_STATUSES, ...TERMINAL_STATUSES]);
const TICKET_TRANSACTION_MUTEX_FILE = ".ticket-store-transaction.lock";
const TICKET_TRANSACTION_MUTEX_TIMEOUT_MS = 5_000;
const TICKET_TRANSACTION_MUTEX_POLL_MS = 25;

export interface TicketMutationContext {
  team?: string;
  mode?: string;
  privileged?: boolean;
}

export interface TicketMutationPrincipal {
  deploymentId?: string;
  operator?: boolean;
}

/** Native materialization/metadata-refresh precondition, not a caller SHA override. */
export interface TicketLinkedHeadExpectation {
  readonly repo: string;
  readonly branch: string;
  readonly baseSha?: string;
  readonly expectedHeadSha: string;
  readonly headSha: string;
}

interface AuditBytes { bytes: Buffer; identity: string | undefined }
interface StrictAudits { raw: string; entries: AuditEntry[] }
interface CasAuditScope { observed?: AuditBytes & StrictAudits }

function fileIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.uid}:${stat.gid}:${stat.mode}:${stat.nlink}`;
}

export class TicketStore {
  private readonly dir: string;
  private readonly context: TicketMutationContext;
  private transactionDepth = 0;
  private assertTransactionOwner?: () => void;

  constructor(dir = getTicketsDir(), context: TicketMutationContext = {}, initialize = true) {
    this.dir = dir;
    this.context = context;
    if (initialize) mkdirSync(this.dir, { recursive: true });
  }

  /** Bounded, exact, existing-file projection for an operator reader. No alias
   * following, initialization, attachments, mutation admission or audit writes. */
  static readSummary(project: string, id: string, dir = getTicketsDir()): Pick<Ticket, "id" | "project" | "title" | "status" | "priority" | "assignee" | "summary" | "description"> | undefined {
    if (!isCanonicalTicketId(id)) return undefined;
    const bytes = new AdvisoryFiles(dir, 1024 * 1024).file(`${id}.json`) as Buffer;
    const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (!raw || raw["_alias"] || raw["id"] !== id || raw["project"] !== project) return undefined;
    const fields = ["id", "project", "title", "status", "priority", "assignee", "summary", "description"] as const;
    if (fields.some(field => raw[field] !== undefined && typeof raw[field] !== "string")) return undefined;
    if (!VALID_STATUSES.has(raw["status"] as TicketStatus)) return undefined;
    return Object.fromEntries(fields.map(field => [field, raw[field] ?? ""])) as ReturnType<typeof TicketStore.readSummary>;
  }

  /** Pure existing-file observation, without constructor initialization or mutex
   * creation. Double-read rejects visible concurrent changes; this snapshot is
   * never an effect admission and cannot reconcile an unfinished operation. */
  static observeHandoffWithIntent(identity: TicketCreateIntentIdentity, ticketId: string, dir = getTicketsDir()) {
    if (!isCanonicalTicketId(ticketId)) handoffFail("TICKET_HANDOFF_INPUT");
    const store = new TicketStore(dir, {}, false), files = new AdvisoryFiles(dir), key = handoffKey(identity);
    const snapshot = () => {
      const record = readHandoffIntent(dir, key);
      const bytes = files.file(`${ticketId}.json`) as Buffer;
      const raw = parseReviewEvidenceJson(bytes, "handoff-ticket") as Record<string, unknown>;
      if (!raw || raw.id !== ticketId || raw._alias || typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string"
        || typeof raw.project !== "string" || raw.status !== undefined && !VALID_STATUSES.has(raw.status as TicketStatus)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      for (const field of ["title", "summary", "description", "assignee", "priority", "type", "estimate", "from", "to"])
        if (raw[field] !== undefined && typeof raw[field] !== "string") handoffFail("TICKET_HANDOFF_UNCERTAIN");
      // Omitted legacy collections retain their existing defaults; malformed
      // present collections cannot be normalized into apparently valid evidence.
      for (const field of ["tags", "blockedBy", "doc_refs", "comments", "linkedBranches", "linkedCommits", "subTickets"]) {
        const value = raw[field];
        if (value !== undefined && (!Array.isArray(value) || value.some(item => field === "tags" || field === "blockedBy"
          ? typeof item !== "string" : !item || typeof item !== "object" || Array.isArray(item)))) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      }
      const ticket = store.normalizeTicket(raw), audits = store.readCreationAudits();
      if (!record && audits.entries.some(row => row.changes?.handoffIntent?.[1] === key)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      if (record && record.before.id !== ticketId) handoffFail("TICKET_HANDOFF_CONFLICT");
      return { record, ticket, complete: record ? handoffAuditComplete(record, audits.entries) : false, auditSha256: creationDigest(audits.raw), ticketSha256: creationDigest(bytes) };
    };
    try {
      const first = snapshot(), second = snapshot();
      if (!isDeepStrictEqual(first, second)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      return { record: first.record, ticket: first.ticket, complete: first.complete };
    } catch (error) {
      // Only the owner-established conflict is specific; all unreadable or
      // unstable evidence stays unknown, never an absent intent.
      if (error instanceof TicketHandoffError && error.code === "TICKET_HANDOFF_CONFLICT") throw error;
      return handoffFail("TICKET_HANDOFF_UNCERTAIN");
    }
  }

  private withTransaction<T>(operation: () => T): T {
    if (this.transactionDepth > 0) return operation();
    return withTicketTransactionMutex(this.dir, assertOwner => {
      this.transactionDepth += 1;
      this.assertTransactionOwner = assertOwner;
      try {
        return operation();
      } finally {
        this.assertTransactionOwner = undefined;
        this.transactionDepth -= 1;
      }
    });
  }

  /** Trusted service adapter seam. Serializes paired publication/queue with ALL ordinary ticket writers.
   * Holding this mutex conveys no authority; the adapter must reauthenticate inside it. */
  withWorkflowTransaction<T>(operation: () => T): T {
    return this.withTransaction(operation);
  }

  create(input: CreateTicketInput, actor = "pa-core"): Ticket {
    const { key, prefix } = resolveProject(input.project);
    return this.withTransaction(() => {
      const id = this.allocateId(prefix);
      const now = nowUtc();
      const ticket = this.normalizeTicket({
        ...input,
        id,
        project: key,
        createdAt: now,
        updatedAt: now,
        resolvedAt: input.resolvedAt ?? null,
        subTickets: [],
        nextSubTicketCounter: 0,
        linkedBranches: input.linkedBranches ?? [],
        linkedCommits: input.linkedCommits ?? [],
      });
      this.writeTicket(ticket);
      this.appendAudit(id, "created", actor, { status: ["", ticket.status], assignee: ["", ticket.assignee] });
      return ticket;
    });
  }

  /** New finite creation primitive. Legacy create/document-intake behavior is
   * retained; adapters must separately authenticate their selected writer profile.
   * The SAME ticket mutex owns reservation, ticket and audit reconciliation.
   * An immutable intent reserves an ID before counter/ticket/audit effects. */
  createWithIntent(input: CreateTicketInput, actor: string, identity: TicketCreateIntentIdentity, hooks: TicketCreateIntentHooks): { ticket: Ticket; reused: boolean } {
    const key = creationKey(identity);
    if (!actor || actor.length > 128 || /[\u0000-\u001f\u007f]/.test(actor)) throw new TicketCreateIntentError("TICKET_CREATE_INPUT");
    const { key: project, prefix } = resolveProject(input.project);
    const normalizedInput = { ...input, project };
    if (hooks.requestBinding !== undefined && (typeof hooks.requestBinding !== "string" || hooks.requestBinding.length !== 64 || !/^[a-f0-9]{64}$/.test(hooks.requestBinding))) throw new TicketCreateIntentError("TICKET_CREATE_INPUT");
    // Keep retained unbound-intent digests unchanged. The optional new adapter
    // binding detects changed raw requests even when sanitization loses bytes.
    const payloadSha256 = creationDigest({ input: normalizedInput, actor, ...(hooks.requestBinding === undefined ? {} : { requestBinding: hooks.requestBinding }) });
    let candidate: Ticket | undefined;
    const assertCurrent = (): void => {
      const result: unknown = hooks.assertCurrent();
      if (candidate) hooks.assertCandidate?.(structuredClone(candidate));
      if (result instanceof Promise) void result.catch(() => {});
      if (result !== undefined) throw new TicketCreateIntentError("TICKET_CREATE_INPUT");
    };
    const observed = (stage: "intent" | "ticket" | "audit"): void => {
      const result: unknown = hooks.afterPersist?.(stage);
      if (result instanceof Promise) void result.catch(() => {});
      if (result !== undefined) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    };
    return this.withTransaction(() => {
      assertCurrent();
      let record = readCreationIntent(this.dir, key);
      const reused = record !== undefined;
      if (record && (record.payloadSha256 !== payloadSha256 || record.actor !== actor)) throw new TicketCreateIntentError("TICKET_CREATE_CONFLICT");
      if (!record) {
        const id = this.nextAvailableId(prefix), now = nowUtc();
        const ticket = this.normalizeTicket({ ...normalizedInput, id, createdAt: now, updatedAt: now, resolvedAt: input.resolvedAt ?? null,
          subTickets: [], nextSubTicketCounter: 0, linkedBranches: input.linkedBranches ?? [], linkedCommits: input.linkedCommits ?? [] });
        record = { schemaVersion: "pa-ticket-create-intent/v1", key, ...identity, payloadSha256, ticketSha256: creationDigest(ticket), actor, ticket };
        candidate = ticket;
        assertCurrent();
        publishCreationIntent(this.dir, record);
        observed("intent");
      }
      const planned = record.ticket;
      candidate = planned;
      // Never silently normalize malformed persisted candidate bytes.
      if (!isDeepStrictEqual(this.normalizeTicket(planned as unknown as Record<string, unknown>), planned) || planned.project !== project) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
      const expectedAudit: AuditEntry = { ticket_id: planned.id, action: "created", actor, timestamp: planned.createdAt,
        changes: { status: ["", planned.status], assignee: ["", planned.assignee] } };
      let audits: AuditEntry[], current: Ticket | undefined;
      try { audits = this.readCreationAudits().entries.filter(row => row.ticket_id === planned.id && row.action === "created"); current = this.get(planned.id); }
      catch { throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
      if (audits.length > 1 || (audits.length === 1 && (creationDigest(audits[0]) !== creationDigest(expectedAudit) || !current || current.id !== planned.id || current.project !== project))) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
      if (audits.length === 0) {
        if (current && !isDeepStrictEqual(current, planned)) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
        if (!current) {
          assertCurrent();
          // The durable reservation is already visible to all ordinary ID allocators.
          this.advanceCounter(prefix, planned.id);
          // A symlink/foreign inode or corrupt existing file is not an absent ticket.
          const files = new AdvisoryFiles(this.dir);
          try { files.file(`${planned.id}.json`); throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
          assertCurrent();
          files.file(`${planned.id}.json`, JSON.stringify(planned, null, 2));
          observed("ticket");
        }
        assertCurrent();
        const readback = this.get(planned.id);
        if (!readback || !isDeepStrictEqual(readback, planned)) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
        const previous = this.readCreationAudits().raw;
        new AdvisoryFiles(this.dir).file("audit.jsonl", `${previous}${JSON.stringify(expectedAudit)}\n`);
        observed("audit");
      }
      assertCurrent();
      const persisted = this.get(planned.id);
      const finalAudits = this.readCreationAudits().entries.filter(row => row.ticket_id === planned.id && row.action === "created");
      if (!persisted || persisted.id !== planned.id || persisted.project !== project || finalAudits.length !== 1 || creationDigest(finalAudits[0]) !== creationDigest(expectedAudit)) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
      return { ticket: persisted, reused };
    });
  }

  /** Original creation inspection only; never reserve an ID or repair an audit.
   * Used by the separate native intake/association owner after response loss. */
  inspectCreationWithIntent(identity: TicketCreateIntentIdentity) {
    return this.withTransaction(() => {
      const record = readCreationIntent(this.dir, creationKey(identity));
      if (!record) return undefined;
      const current = this.get(record.ticket.id);
      return { record: structuredClone(record), ticket: current, complete: this.creationComplete(record, current, this.readCreationAudits().entries) };
    });
  }

  private creationComplete(record: TicketCreateIntentRecord, current: Ticket | undefined, entries: AuditEntry[]): boolean {
    const audits = entries.filter(row => row.ticket_id === record.ticket.id && row.action === "created");
    const expected: AuditEntry = { ticket_id: record.ticket.id, action: "created", actor: record.actor, timestamp: record.ticket.createdAt,
      changes: { status: ["", record.ticket.status], assignee: ["", record.ticket.assignee] } };
    if (audits.length > 1 || audits.length === 1 && (!current || current.project !== record.ticket.project || creationDigest(audits[0]) !== creationDigest(expected))
      || audits.length === 0 && current && !isDeepStrictEqual(current, record.ticket)) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    return audits.length === 1;
  }

  /** Finite scalar planning data primitive, NOT native role/lifecycle authority.
   * A future admitted adapter must authenticate ownership on every locked callback.
   * Immutable intent precedes effects; unknown partial state is never rolled back. */
  patchPlanningWithIntent(id: string, expectedVersion: string, rawPatch: TicketPlanningPatch, actor: string, identity: TicketCreateIntentIdentity, hooks: TicketPlanningHooks): { ticket: Ticket; appliedVersion: string; reused: boolean } {
    const boundIdentity = Object.freeze({ ...identity }), key = planningKey(boundIdentity), patch = validatePlanningPatch(rawPatch);
    if (!isCanonicalTicketId(id) || !validPlanningDigest(expectedVersion) || typeof actor !== "string" || !actor || actor.length > 128 || /[\u0000-\u001f\u007f]/.test(actor)
      || (hooks.requestBinding !== undefined && !validPlanningDigest(hooks.requestBinding))) throw new TicketPlanningIntentError("TICKET_PLAN_INPUT");
    const payloadSha256 = creationDigest({ id, expectedVersion, patch, actor, ...(hooks.requestBinding === undefined ? {} : { requestBinding: hooks.requestBinding }) });
    const assertCurrent = () => {
      const result: unknown = hooks.assertCurrent();
      if (result instanceof Promise) void result.catch(() => {});
      if (result !== undefined) throw new TicketPlanningIntentError("TICKET_PLAN_INPUT");
    };
    const observed = (stage: "intent" | "ticket" | "audit") => {
      const result: unknown = hooks.afterPersist?.(stage);
      if (result instanceof Promise) void result.catch(() => {});
      if (result !== undefined) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
    };
    const readAudits = () => {
      try { return this.readCreationAudits(); } catch { throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN"); }
    };
    return this.withTransaction(() => {
      assertCurrent();
      let record = readPlanningIntent(this.dir, key);
      const reused = record !== undefined;
      if (record && (record.payloadSha256 !== payloadSha256 || record.before.id !== id || record.actor !== actor
        || record.expectedVersion !== expectedVersion || !isDeepStrictEqual(record.patch, patch))) throw new TicketPlanningIntentError("TICKET_PLAN_CONFLICT");
      const assertSnapshot = (ticket: Ticket) => {
        // A copy prevents a trusted validation callback from accidentally editing
        // the historical record that the owner will subsequently publish/replay.
        const result: unknown = hooks.assertSnapshot?.(JSON.parse(JSON.stringify(ticket)) as Ticket);
        if (result instanceof Promise) void result.catch(() => {});
        if (result !== undefined) throw new TicketPlanningIntentError("TICKET_PLAN_INPUT");
      };
      if (record) assertSnapshot(record.before);
      // A missing final audit is a pending owner effect, including when the
      // candidate ticket is already visible. Fresh IDs may not bypass it.
      const audits = readAudits().entries;
      for (const previous of planningIntents(this.dir)) {
        if (previous.before.id === id && previous.key !== key && !planningAuditComplete(previous, audits)) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
      }
      if (!record) {
        const before = this.get(id);
        assertPlanningScope(before, id);
        if (ticketPlanningVersion(before) !== expectedVersion) throw new TicketPlanningIntentError("TICKET_PLAN_STALE");
        assertSnapshot(before);
        if (Object.entries(patch).every(([field, value]) => before[field as keyof TicketPlanningPatch] === value)) throw new TicketPlanningIntentError("TICKET_PLAN_INPUT");
        const after = { ...before, ...patch, updatedAt: nowUtc() };
        record = { schemaVersion: "pa-ticket-planning-intent/v1", key, ...boundIdentity, payloadSha256, actor, expectedVersion,
          appliedVersion: ticketPlanningVersion(after), patch, before, after };
        assertCurrent();
        if (!isDeepStrictEqual(this.get(id), before)) throw new TicketPlanningIntentError("TICKET_PLAN_STALE");
        validatePlanningPatch(patch); // Recheck current sensitive-input policy under the owner lock.
        publishPlanningIntent(this.dir, record);
        observed("intent");
      }
      if (!isDeepStrictEqual(this.normalizeTicket(record.before as unknown as Record<string, unknown>), record.before)
        || !isDeepStrictEqual(this.normalizeTicket(record.after as unknown as Record<string, unknown>), record.after)) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
      if (!planningAuditComplete(record, readAudits().entries)) {
        const current = this.get(id);
        if (!isDeepStrictEqual(current, record.before) && !isDeepStrictEqual(current, record.after)) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
        if (isDeepStrictEqual(current, record.before)) {
          assertCurrent();
          if (!isDeepStrictEqual(this.get(id), record.before)) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
          validatePlanningPatch(patch);
          new AdvisoryFiles(this.dir).file(`${id}.json`, JSON.stringify(record.after, null, 2));
          observed("ticket");
        }
        assertCurrent();
        if (!isDeepStrictEqual(this.get(id), record.after)) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
        const previous = readAudits().raw;
        new AdvisoryFiles(this.dir).file("audit.jsonl", `${previous}${JSON.stringify(planningAudit(record))}\n`);
        observed("audit");
      }
      assertCurrent();
      const persisted = this.get(id);
      if (!persisted || persisted.id !== id || persisted.project !== record.after.project || !planningAuditComplete(record, readAudits().entries)) throw new TicketPlanningIntentError("TICKET_PLAN_UNCERTAIN");
      return { ticket: persisted, appliedVersion: record.appliedVersion, reused };
    });
  }

  /** Finite own-draft additions ONLY. This is a data-owner primitive, not a
   * native policy/actor/generation grant or a public raw ticket-update port. */
  appendAutoDraftWithIntent(raw: Uint8Array, hooks: AutoDraftTicketAppendHooks): { ticket: Ticket; appliedVersion: string; reused: boolean } {
    const input = parseAutoDraftTicketAppend(raw), key = autoDraftAppendKey(input), payloadSha256 = creationDigest(input);
    const fail = (code: AutoDraftTicketAppendError["code"]): never => { throw new AutoDraftTicketAppendError(code); };
    if (typeof hooks?.assertCurrent !== "function" || typeof hooks.assertArtifacts !== "function") return fail("TICKET_APPEND_INPUT");
    const callback = (fn: () => unknown, code: AutoDraftTicketAppendError["code"]) => {
      const result = fn(); if (result instanceof Promise) void result.catch(() => {});
      if (result !== undefined) fail(code);
    };
    const check = () => {
      callback(() => hooks.assertCurrent(structuredClone(input)), "TICKET_APPEND_INPUT");
      callback(() => hooks.assertArtifacts(structuredClone(input)), "TICKET_APPEND_INPUT");
    };
    const observed = (stage: "intent" | "ticket" | "audit") => callback(() => hooks.afterPersist?.(stage), "TICKET_APPEND_UNCERTAIN");
    const audits = () => { try { return this.readCreationAudits(); } catch { return fail("TICKET_APPEND_UNCERTAIN"); } };
    const readExact = (): Ticket => {
      try {
        const bytes = new AdvisoryFiles(this.dir).file(`${input.ticket}.json`) as Buffer;
        if (bytes.length > 1_048_576) throw new Error();
        const raw = JSON.parse(JSON.stringify(parseReviewEvidenceJson(bytes, "auto-draft-append-ticket")));
        const ticket = this.get(input.ticket);
        // Do not silently drop unknown fields or normalize legacy timestamps
        // while appending. Aliases, links and unsupported snapshots refuse.
        if (!ticket || !isDeepStrictEqual(raw, ticket)) throw new Error();
        return ticket;
      } catch { return fail("TICKET_APPEND_UNCERTAIN"); }
    };
    return this.withTransaction(() => {
      check(); let record = readAutoDraftAppendIntent(this.dir, key); const reused = Boolean(record);
      if (record && (record.payloadSha256 !== payloadSha256 || !isDeepStrictEqual(record.input, input))) return fail("TICKET_APPEND_CONFLICT");
      const history = audits().entries;
      for (const other of autoDraftAppendIntents(this.dir)) if (other.before.id === input.ticket && other.key !== key && !autoDraftAppendAuditComplete(other, history)) return fail("TICKET_APPEND_UNCERTAIN");
      if (!record) {
        const before = readExact(); assertAutoDraftAppendScope(before, input);
        if (autoDraftTicketVersion(before) !== input.expectedVersion) return fail("TICKET_APPEND_STALE");
        const after = autoDraftAppendCandidate(before, input, nowUtc(), key);
        record = { schemaVersion: "pa-auto-draft-append-intent/v1", key, payloadSha256, actor: AUTO_DRAFT_APPEND_ACTOR, input, expectedVersion: input.expectedVersion,
          appliedVersion: autoDraftTicketVersion(after), before, after };
        check(); if (!isDeepStrictEqual(readExact(), before)) return fail("TICKET_APPEND_STALE");
        new AdvisoryFiles(this.dir).file(`.ticket-auto-draft-${key}.json`, JSON.stringify(record));
        if (!isDeepStrictEqual(readAutoDraftAppendIntent(this.dir, key), record)) return fail("TICKET_APPEND_UNCERTAIN");
        observed("intent");
      }
      if (!isDeepStrictEqual(this.normalizeTicket(record.before as unknown as Record<string, unknown>), record.before)
        || !isDeepStrictEqual(this.normalizeTicket(record.after as unknown as Record<string, unknown>), record.after)) return fail("TICKET_APPEND_UNCERTAIN");
      if (!autoDraftAppendAuditComplete(record, audits().entries)) {
        const current = readExact();
        if (!isDeepStrictEqual(current, record.before) && !isDeepStrictEqual(current, record.after)) return fail("TICKET_APPEND_UNCERTAIN");
        if (isDeepStrictEqual(current, record.before)) {
          check(); if (!isDeepStrictEqual(readExact(), record.before)) return fail("TICKET_APPEND_UNCERTAIN");
          new AdvisoryFiles(this.dir).file(`${input.ticket}.json`, JSON.stringify(record.after, null, 2)); observed("ticket");
        }
        check(); if (!isDeepStrictEqual(readExact(), record.after)) return fail("TICKET_APPEND_UNCERTAIN");
        new AdvisoryFiles(this.dir).file("audit.jsonl", `${audits().raw}${JSON.stringify(autoDraftAppendAudit(record))}\n`); observed("audit");
      }
      check(); const ticket = readExact();
      if (ticket.id !== input.ticket || ticket.project !== input.project || !autoDraftAppendAuditComplete(record, audits().entries)) return fail("TICKET_APPEND_UNCERTAIN");
      return { ticket, appliedVersion: record.appliedVersion, reused };
    });
  }

  /** Private native recovery observation, NOT admission. Reports only the
   * original intent's exact data/audit relationship; never repairs or writes. */
  observeAutoDraftAppend(raw: Uint8Array): { state: "absent" | "intent" | "ticket" | "completed" | "conflict"; expectedVersion: string; appliedVersion: string | null; currentVersion: string | null } {
    const input = parseAutoDraftTicketAppend(raw), key = autoDraftAppendKey(input);
    return this.withTransaction(() => {
      const record = readAutoDraftAppendIntent(this.dir, key), current = this.get(input.ticket), currentVersion = current ? autoDraftTicketVersion(current) : null;
      const result = { expectedVersion: input.expectedVersion, appliedVersion: record?.appliedVersion ?? null, currentVersion };
      if (!record) return { state: "absent", ...result };
      if (record.payloadSha256 !== creationDigest(input) || !isDeepStrictEqual(record.input, input) || !current) return { state: "conflict", ...result };
      const bytes = new AdvisoryFiles(this.dir).file(`${input.ticket}.json`) as Buffer;
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(parseReviewEvidenceJson(bytes, "auto-draft-append-observation"))), current)) return { state: "conflict", ...result };
      const complete = autoDraftAppendAuditComplete(record, this.readCreationAudits().entries);
      if (complete) return { state: "completed", ...result };
      if (isDeepStrictEqual(current, record.before)) return { state: "intent", ...result };
      if (isDeepStrictEqual(current, record.after)) return { state: "ticket", ...result };
      return { state: "conflict", ...result };
    });
  }

  /** Native quarantine owner can inspect unresolved append identities; absence
   * of a process or a terminal label is not used to settle these data effects. */
  pendingAutoDraftAppends(id: string): string[] {
    if (typeof id !== "string" || id.length > 64 || id !== id.trim() || !/^(?:PAP|PAPC)-\d+$/.test(id)) throw new AutoDraftTicketAppendError("TICKET_APPEND_INPUT");
    return this.withTransaction(() => {
      const audits = this.readCreationAudits().entries, pending: string[] = [];
      for (const record of autoDraftAppendIntents(this.dir)) {
        if (!isDeepStrictEqual(this.normalizeTicket(record.before as unknown as Record<string, unknown>), record.before)
          || !isDeepStrictEqual(this.normalizeTicket(record.after as unknown as Record<string, unknown>), record.after)) throw new AutoDraftTicketAppendError("TICKET_APPEND_UNCERTAIN");
        if (record.before.id === id && !autoDraftAppendAuditComplete(record, audits)) pending.push(record.key);
      }
      return pending;
    });
  }

  private reportSnapshot(ticket: string, project: string) {
    if (!isCanonicalTicketId(ticket)) return reportFail("REPORT_INPUT");
    const raw = JSON.parse(JSON.stringify(parseReviewEvidenceJson(new AdvisoryFiles(this.dir, 1_048_576).file(`${ticket}.json`) as Buffer, "report ticket"))) as Record<string, unknown>;
    if (!raw || raw._alias || raw.id !== ticket || raw.project !== project) return reportFail("REPORT_DENIED");
    if (raw.doc_refs !== undefined && (!Array.isArray(raw.doc_refs) || raw.doc_refs.some(ref => !ref || typeof ref.path !== "string"))) return reportFail("REPORT_UNCERTAIN");
    return { raw, value: this.normalizeTicket(raw), digest: creationDigest(raw) };
  }

  inspectReportSnapshot(ticket: string, project: string): { version: string; doc_refs: DocRef[] } {
    const observed = this.reportSnapshot(ticket, project);
    return { version: observed.digest, doc_refs: observed.value.doc_refs };
  }

  private ordinaryReferenceSnapshot(id: string, project: string) {
    if (!isCanonicalTicketId(id)) return referenceFail("REFERENCE_INPUT");
    try { return this.reportSnapshot(id, project); }
    catch (error) {
      if (error instanceof ReportAttachmentError && error.code === "REPORT_DENIED") return referenceFail("REFERENCE_INPUT");
      return referenceFail("REFERENCE_UNCERTAIN");
    }
  }

  inspectOrdinaryReferences(id: string, project: string): { version: string; refs: DocRef[] } {
    const snapshot = this.ordinaryReferenceSnapshot(id, project);
    return { version: statusVersion(snapshot.value), refs: (snapshot.raw.doc_refs ?? []) as DocRef[] };
  }

  /** Persist one exact ref-set transition and its audit without touching source
   * bytes. Replay may only finish an unfinished original intent, or observe its
   * historical effect. No replay puts back an already superseded reference. */
  applyOrdinaryReference(request: OrdinaryReferenceMutation, owner: OrdinaryReferenceOwner) {
    const scope = isOrdinaryReferenceAdd(request) ? ordinaryReferenceAddFence(request, owner.authorizeAdd) : undefined;
    const actor = scope?.actor ?? owner.actor ?? "unknown", { afterPersist } = owner;
    const { ticket, project } = request;
    const key = creationDigest({ domain: "ordinary-reference/v1", project, ticket, requestId: request.requestId });
    const binding = creationDigest(request), file = ordinaryReferenceIntentName(ticket, key);
    const snapshot = () => this.ordinaryReferenceSnapshot(ticket, project), files = new AdvisoryFiles(this.dir, 1_048_576);
    const intents = () => readOrdinaryReferenceIntents(this.dir, readdirSync(this.dir), ticket);
    const rawRefs = (raw: Record<string, unknown>) => (raw.doc_refs ?? []) as DocRef[];
    const completed = (intent: OrdinaryReferenceIntent) => ordinaryReferenceAuditComplete(ticket, intent, this.readCreationAudits().entries);
    return this.withTransaction(() => {
      scope?.confirm();
      const before = snapshot();
      let intent = intents().find(row => row.key === key);
      const replay = intent !== undefined;
      if (intent && intent.binding !== binding) return referenceFail("REFERENCE_CONFLICT");
      const result = (record: OrdinaryReferenceIntent, current: typeof before) => {
        const refs = rawRefs(current.raw), next = record.newRef, previous = record.oldRef;
        const matching = next ? refs.filter(ref => ref.path === next.path) : [];
        const currentEffect = (!next || matching.length === 1 && isDeepStrictEqual(matching[0], next))
          && (!previous || previous.path === next?.path || !refs.some(ref => ref.path === previous.path));
        return { state: !currentEffect ? "superseded" : record.before === record.after ? "compatible-existing" : "verified-changed",
          replay, requestId: request.requestId, version: statusVersion(current.value),
          ...(currentEffect && next ? { attachment: projectOrdinaryRef(next), referenceSha256: creationDigest(next) } : {}) };
      };
      if (intent && completed(intent)) {
        scope?.confirm();
        return result(intent, before);
      }
      this.assertHandoffSettledExcept(ticket, { reference: key, pending: () => referenceFail("REFERENCE_UNCERTAIN") });
      assertOrdinaryTicketIntegrity(before.value);
      let source: ReturnType<typeof checkOrdinaryReferenceSource> | undefined;
      if (!intent) {
        if (this.readCreationAudits().entries.some(row => row.ticket_id === ticket && row.changes?.referenceIntent?.[1] === key)) return referenceFail("REFERENCE_UNCERTAIN");
        if (statusVersion(before.value) !== request.expectedVersion) return referenceFail("REFERENCE_STALE");
        scope?.confirm();
        const at = nowUtc(), change = planOrdinaryReference(request, rawRefs(before.raw), at, actor);
        source = "artifact" in request ? checkOrdinaryReferenceSource(request.artifact) : undefined;
        intent = { ...change, key, binding, at, actor, before: before.digest, after: isDeepStrictEqual(change.oldRef, change.newRef) ? before.digest : "", sourceSha256: source?.sha256 ?? null };
        intent.after = creationDigest(ordinaryReferenceCandidate(before.raw, intent));
        source?.confirm();
        if (snapshot().digest !== before.digest) return referenceFail("REFERENCE_STALE");
        scope?.confirm();
        files.file(file, JSON.stringify(intent));
        if (!isDeepStrictEqual(intents().find(row => row.key === key), intent)) return referenceFail("REFERENCE_UNCERTAIN");
        afterPersist?.("intent");
      }
      try {
        scope?.confirm();
        const current = snapshot();
        if (current.digest !== intent.before && current.digest !== intent.after) return referenceFail("REFERENCE_UNCERTAIN");
        const writesLink = current.digest === intent.before && intent.before !== intent.after;
        if (writesLink || scope && intent.before === intent.after) {
          if (!source && "artifact" in request) source = checkOrdinaryReferenceSource(request.artifact);
          if ((source?.sha256 ?? null) !== intent.sourceSha256) return referenceFail("REFERENCE_UNCERTAIN");
          // Revalidate exact paths/aliases against the same persisted request,
          // including after interruption. Do not adopt a renamed predecessor.
          const change = planOrdinaryReference(request, rawRefs(current.raw), intent.at, intent.actor);
          if (change.index !== intent.index || !isDeepStrictEqual(change.oldRef, intent.oldRef) || !isDeepStrictEqual(change.newRef, intent.newRef)) return referenceFail("REFERENCE_UNCERTAIN");
          const next = ordinaryReferenceCandidate(current.raw, intent);
          source?.confirm();
          if (snapshot().digest !== current.digest || creationDigest(next) !== intent.after) return referenceFail("REFERENCE_UNCERTAIN");
          if (writesLink) {
            scope?.confirm();
            files.file(`${ticket}.json`, JSON.stringify(next, null, 2));
            afterPersist?.("ticket");
          }
        }
        if (snapshot().digest !== intent.after) return referenceFail("REFERENCE_UNCERTAIN");
        const audit = `${this.readCreationAudits().raw}${JSON.stringify(ordinaryReferenceAudit(ticket, intent))}\n`;
        scope?.confirm();
        new AdvisoryFiles(this.dir).file("audit.jsonl", audit);
        afterPersist?.("audit");
        const currentResult = snapshot();
        if (!completed(intent) || currentResult.digest !== intent.after) return referenceFail("REFERENCE_UNCERTAIN");
        scope?.confirm();
        return result(intent, currentResult);
      } catch { return referenceFail("REFERENCE_UNCERTAIN"); }
    });
  }

  /** Advisory existing-file evidence. A read is not permission to settle a journal. */
  observeReportAttachments(ticket: string): DocRef[] {
    if (!isCanonicalTicketId(ticket)) return reportFail("REPORT_INPUT");
    const audit = this.readCreationAudits().entries;
    return readReportIntents(this.dir, ticket).filter(intent => !intent.duplicate && reportAuditComplete(ticket, intent, audit)).map(intent => intent.ref);
  }

  /** Ordinary reports only; records the intent before any ticket bytes and
   * reconciles only its exact ticket and audit effects. An unproven row is not
   * an idempotent success. Trusted service supplies the locked effect fence. */
  addReportWithIntent(request: ReportAdd, path: string, actor: string, assertCurrent: () => void, afterPersist?: (stage: "intent" | "ticket" | "audit") => void) {
    const { ticket, project, producer, requestId, expectedVersion } = request;
    if (!isCanonicalTicketId(ticket) || path !== `deployments/${producer}/artifacts/${request.path}`) return reportFail("REPORT_INPUT");
    const key = creationDigest({ project, ticket, producer, requestId });
    const binding = creationDigest({ request, actor });
    const files = new AdvisoryFiles(this.dir, 1_048_576);
    const snapshot = () => this.reportSnapshot(ticket, project);
    const audit = () => this.readCreationAudits();
    const observe = () => readReportIntents(this.dir, ticket);
    const append = (base: Record<string, unknown>, ref: DocRef) => ({ ...base, doc_refs: [...((base.doc_refs ?? []) as DocRef[]), ref], updatedAt: ref.addedAt });
    const one = (current: Ticket) => {
      const matches = reportRefMatches(current.doc_refs, path);
      if (matches.length > 1) return reportFail("REPORT_CONFLICT");
      if (matches[0]) assertOrdinaryReportRef(matches[0], path);
      return matches[0];
    };
    return this.withTransaction(() => {
      assertCurrent();
      this.assertHandoffSettledExcept(ticket, { report: key, pending: () => reportFail("REPORT_UNCERTAIN") });
      const intents = observe(), history = audit().entries;
      let intent = intents.find(row => row.key === key);
      const replay = !!intent;
      if (intent && (intent.binding !== binding || intent.ref.path !== path || intent.actor !== actor)) return reportFail("REPORT_CONFLICT");
      if (!intent) {
        if (history.some(row => row.ticket_id === ticket && row.changes?.reportIntent?.[1] === key)) return reportFail("REPORT_UNCERTAIN");
        const before = snapshot(), existing = one(before.value), at = nowUtc();
        if (existing) {
          // The visible row must be attributable to one settled native append.
          const origins = intents.filter(row => !row.duplicate && isDeepStrictEqual(row.ref, existing) && reportAuditComplete(ticket, row, history));
          if (origins.length !== 1) return reportFail("REPORT_UNCERTAIN");
        } else if (before.digest !== expectedVersion) return reportFail("REPORT_STALE");
        const ref = existing ?? { type: "attachment", path, primary: false, addedAt: at, addedBy: actor };
        const after = existing ? before.digest : creationDigest(append(before.raw, ref));
        intent = { key, binding, before: before.digest, after, ref, duplicate: !!existing, at, actor };
        assertCurrent();
        if (snapshot().digest !== before.digest) return reportFail("REPORT_STALE");
        files.file(reportIntentName(ticket, key), JSON.stringify(intent));
        if (!isDeepStrictEqual(observe().find(row => row.key === key), intent)) return reportFail("REPORT_UNCERTAIN");
        afterPersist?.("intent");
      }
      if (!reportAuditComplete(ticket, intent, audit().entries)) {
        const current = snapshot();
        if (current.digest !== intent.before && current.digest !== intent.after) return reportFail("REPORT_UNCERTAIN");
        if (!intent.duplicate && current.digest === intent.before) {
          const next = append(current.raw, intent.ref);
          if (one(current.value) || creationDigest(next) !== intent.after) return reportFail("REPORT_UNCERTAIN");
          assertCurrent();
          if (snapshot().digest !== current.digest) return reportFail("REPORT_UNCERTAIN");
          files.file(`${ticket}.json`, JSON.stringify(next, null, 2));
          afterPersist?.("ticket");
        }
        assertCurrent();
        const persisted = snapshot();
        if (persisted.digest !== intent.after || !isDeepStrictEqual(one(persisted.value), intent.ref)) return reportFail("REPORT_UNCERTAIN");
        new AdvisoryFiles(this.dir).file("audit.jsonl", `${audit().raw}${JSON.stringify(reportAudit(ticket, intent))}\n`);
        afterPersist?.("audit");
      }
      assertCurrent();
      const result = snapshot();
      if (!isDeepStrictEqual(one(result.value), intent.ref) || !reportAuditComplete(ticket, intent, audit().entries)) return reportFail("REPORT_UNCERTAIN");
      return { state: intent.duplicate ? "compatible-existing" : "verified-added", replay, version: result.digest, attachment: intent.ref };
    });
  }

  /** Status-only finite owner. Durable intent precedes ticket/audit writes under
   * the same mutex as legacy writers and protected publication. No approval effect. */
  setStatusWithIntent(id: string, expectedVersion: string, status: TicketStatus, actor: string, identity: TicketCreateIntentIdentity, hooks: TicketStatusHooks): { ticket: Ticket; appliedVersion: string; reused: boolean } {
    return this.writeStatusIntent(id, expectedVersion, status, actor, identity, hooks, false);
  }

  setOrdinaryStatusWithIntent(id: string, expectedVersion: string, status: TicketStatus, actor: string, identity: TicketCreateIntentIdentity, hooks: TicketStatusHooks): { ticket: Ticket; appliedVersion: string; reused: boolean } {
    return this.writeStatusIntent(id, expectedVersion, status, actor, identity, hooks, true);
  }

  private writeStatusIntent(id: string, expectedVersion: string, status: TicketStatus, actor: string, identity: TicketCreateIntentIdentity, hooks: TicketStatusHooks, ordinary: boolean): { ticket: Ticket; appliedVersion: string; reused: boolean } {
    const key = statusKey(identity);
    if (!isCanonicalTicketId(id) || !/^[a-f0-9]{64}$/.test(expectedVersion) || !TICKET_STATUSES.includes(status)
      || !actor || actor.length > 128 || /[\u0000-\u001f\u007f]/.test(actor)) return statusFail("TICKET_STATUS_INPUT");
    const payloadSha256 = creationDigest({ id, expectedVersion, status, actor });
    let candidate: Ticket | undefined;
    const check = () => {
      const checked: unknown = hooks.assertCurrent();
      if (candidate) hooks.assertCandidate?.(structuredClone(candidate));
      if (checked instanceof Promise) void checked.catch(() => {});
      if (checked !== undefined) statusFail("TICKET_STATUS_SESSION");
      if (!ordinary) assertLifecycleOwnership(status, this.context);
    };
    const observed = (stage: "intent" | "ticket" | "audit") => {
      const result: unknown = hooks.afterPersist?.(stage);
      if (result instanceof Promise) void result.catch(() => {});
      if (result !== undefined) statusFail("TICKET_STATUS_UNCERTAIN");
    };
    return this.withTransaction(() => {
      check();
      // Administration cannot overwrite another native operation's uncertain
      // effect. Only this exact status intent may reconcile its own partials.
      const audit: CasAuditScope = {};
      let record = this.assertHandoffSettledExcept(id, { status: key, audit });
      const reused = record !== undefined;
      if (record && (record.payloadSha256 !== payloadSha256 || record.before.id !== id || record.expectedVersion !== expectedVersion || record.actor !== actor || record.status !== status)) statusFail("TICKET_STATUS_CONFLICT");
      if (!record) {
        const before = this.get(id);
        if (!before) return statusFail("TICKET_STATUS_INPUT");
        if (statusVersion(before) !== expectedVersion) return statusFail("TICKET_STATUS_STALE");
        if (status === "done" && before.subTickets.some(sub => sub.status !== "done")) return statusFail("TICKET_STATUS_INPUT");
        const after = before.status === status ? before : statusCandidate(before, status, nowUtc());
        record = { schemaVersion: "pa-ticket-status-intent/v1", key, scope: identity.scope, requestId: identity.requestId, payloadSha256, actor, expectedVersion, status, before, after };
        candidate = after;
        check();
        if (!isDeepStrictEqual(this.get(id), before)) statusFail("TICKET_STATUS_STALE");
        publishStatusIntent(this.dir, record); observed("intent");
      }
      candidate = record.after;
      if (!isDeepStrictEqual(this.normalizeTicket(record.before as unknown as Record<string, unknown>), record.before)
        || !isDeepStrictEqual(this.normalizeTicket(record.after as unknown as Record<string, unknown>), record.after)) statusFail("TICKET_STATUS_UNCERTAIN");
      if (!statusAuditComplete(record, this.readCreationAudits(audit).entries)) {
        const current = this.get(id);
        if (!isDeepStrictEqual(current, record.before) && !isDeepStrictEqual(current, record.after)) statusFail("TICKET_STATUS_UNCERTAIN");
        if (isDeepStrictEqual(current, record.before)) {
          check();
          if (!isDeepStrictEqual(this.get(id), record.before)) statusFail("TICKET_STATUS_UNCERTAIN");
          new AdvisoryFiles(this.dir).file(`${id}.json`, JSON.stringify(record.after, null, 2)); observed("ticket");
        }
        check();
        if (!isDeepStrictEqual(this.get(id), record.after)) statusFail("TICKET_STATUS_UNCERTAIN");
        const previous = this.readCreationAudits(audit).raw;
        audit.observed = undefined;
        new AdvisoryFiles(this.dir).file("audit.jsonl", `${previous}${JSON.stringify(statusAudit(record))}\n`); observed("audit");
      }
      check();
      const current = this.get(id);
      if (!current || current.id !== id || current.project !== record.after.project || !statusAuditComplete(record, this.readCreationAudits().entries)) return statusFail("TICKET_STATUS_UNCERTAIN");
      return { ticket: current, appliedVersion: statusVersion(record.after), reused };
    });
  }

  /** Finite handoff owner primitive. No public tool dispatch or retained-profile
   * upgrade. A trusted native adapter must prove association, historical owners,
   * review/ref evidence and current authority in the synchronous locked hooks.
   * Original intent precedes ticket/audit effects; no rollback or renamed retry. */
  applyHandoffWithIntent(id: string, expectedVersion: string, rawChange: TicketHandoffChange, actor: string, identity: TicketCreateIntentIdentity, hooks: TicketHandoffHooks): { ticket: Ticket; appliedVersion: string; key: string; reused: boolean } {
    const boundIdentity = Object.freeze({ ...identity }), key = handoffKey(boundIdentity), change = parseTicketHandoffChange(rawChange);
    if (!isCanonicalTicketId(id) || !validPlanningDigest(expectedVersion) || typeof actor !== "string" || !actor || actor.length > 128 || /[\u0000-\u001f\u007f]/.test(actor)
      || typeof hooks.assertCurrent !== "function" || typeof hooks.assertSnapshot !== "function") return handoffFail("TICKET_HANDOFF_INPUT");
    const payloadSha256 = creationDigest({ id, expectedVersion, change, actor });
    const sync = (value: unknown, code: "TICKET_HANDOFF_INPUT" | "TICKET_HANDOFF_UNCERTAIN") => {
      if (value instanceof Promise) void value.catch(() => {});
      if (value !== undefined) handoffFail(code);
    };
    const check = () => sync(hooks.assertCurrent(), "TICKET_HANDOFF_INPUT");
    const observed = (stage: "intent" | "ticket" | "audit") => sync(hooks.afterPersist?.(stage), "TICKET_HANDOFF_UNCERTAIN");
    return this.withTransaction(() => {
      check();
      let record = readHandoffIntent(this.dir, key);
      const reused = record !== undefined;
      if (record && (record.payloadSha256 !== payloadSha256 || record.before.id !== id || record.actor !== actor)) handoffFail("TICKET_HANDOFF_CONFLICT");
      const audits = () => {
        try { return this.readCreationAudits(); } catch { return handoffFail("TICKET_HANDOFF_UNCERTAIN"); }
      };
      const snapshot = (before: Ticket) => {
        const current = this.get(id);
        if (!current) return handoffFail("TICKET_HANDOFF_SCOPE");
        sync(hooks.assertSnapshot(structuredClone(before), structuredClone(current)), "TICKET_HANDOFF_INPUT");
      };
      // All incomplete handoff operations on this ticket, even a visible
      // candidate with a missing audit, block replacement identities.
      for (const pending of handoffIntents(this.dir)) if (pending.before.id === id && pending.key !== key && !handoffAuditComplete(pending, audits().entries)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      for (const pending of planningIntents(this.dir)) if (pending.before.id === id && !planningAuditComplete(pending, audits().entries)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      for (const pending of statusIntents(this.dir)) if (pending.before.id === id && !statusAuditComplete(pending, audits().entries)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      if (!record) {
        const before = this.get(id);
        if (!before) return handoffFail("TICKET_HANDOFF_SCOPE");
        if (creationDigest(before) !== expectedVersion) return handoffFail("TICKET_HANDOFF_STALE");
        snapshot(before);
        const predecessorKey = change.kind === "materialize" ? change.planKey : change.kind === "plan" ? change.predecessorPlanKey : undefined;
        const plan = predecessorKey ? readHandoffIntent(this.dir, predecessorKey, true) : undefined;
        if (predecessorKey && (!plan || !handoffAuditComplete(plan, audits().entries))) handoffFail("TICKET_HANDOFF_UNCERTAIN");
        const after = handoffCandidate(before, change, actor, nowUtc(), plan);
        record = { schemaVersion: "pa-ticket-handoff-intent/v1", key, ...boundIdentity, payloadSha256, actor, expectedVersion, change, before, after };
        check(); snapshot(before);
        if (!isDeepStrictEqual(this.get(id), before)) handoffFail("TICKET_HANDOFF_STALE");
        publishHandoffIntent(this.dir, record); observed("intent");
      }
      snapshot(record.before);
      if (!isDeepStrictEqual(this.normalizeTicket(record.before as unknown as Record<string, unknown>), record.before)
        || !isDeepStrictEqual(this.normalizeTicket(record.after as unknown as Record<string, unknown>), record.after)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
      if (!handoffAuditComplete(record, audits().entries)) {
        const current = this.get(id);
        if (!isDeepStrictEqual(current, record.before) && !isDeepStrictEqual(current, record.after)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
        if (!isDeepStrictEqual(current, record.after)) {
          check(); snapshot(record.before);
          if (!isDeepStrictEqual(this.get(id), record.before)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
          new AdvisoryFiles(this.dir).file(`${id}.json`, JSON.stringify(record.after, null, 2)); observed("ticket");
        }
        check(); snapshot(record.before);
        if (!isDeepStrictEqual(this.get(id), record.after)) handoffFail("TICKET_HANDOFF_UNCERTAIN");
        new AdvisoryFiles(this.dir).file("audit.jsonl", `${audits().raw}${JSON.stringify(handoffAudit(record))}\n`); observed("audit");
      }
      check(); snapshot(record.before);
      const ticket = this.get(id);
      if (!ticket || ticket.project !== record.after.project || !handoffAuditComplete(record, audits().entries)) return handoffFail("TICKET_HANDOFF_UNCERTAIN");
      return { ticket, key, appliedVersion: creationDigest(record.after), reused };
    });
  }

  /** Read-only final-review gate. Incomplete native ticket/audit operations are
   * not repaired or hidden by a new approval. Same-operation writers keep their
   * existing recovery path instead of calling this new-review check. */
  assertHandoffSettled(id: string): void { this.assertHandoffSettledExcept(id); }

  /** Native materialization continuation only, not a relaxed new-review gate.
   * Exempt solely its derived original link identity; all other intents fence it.
   * The adapter must separately prove the original plan, snapshot and actual ref. */
  assertHandoffMaterializationSettled(id: string, subjectSha256: string, operationId: string): void {
    if (!validPlanningDigest(subjectSha256) || !validPlanningDigest(operationId)) handoffFail("TICKET_HANDOFF_INPUT");
    this.withTransaction(() => {
      const key = handoffKey({ scope: subjectSha256, requestId: `branch-link-${operationId}` }), original = readHandoffIntent(this.dir, key);
      if (original && (original.before.id !== id || original.change.kind !== "materialize" || original.change.operationId !== operationId)) handoffFail("TICKET_HANDOFF_CONFLICT");
      this.assertHandoffSettledExcept(id, { handoff: original?.key });
    });
  }
  /** Same exact-snapshot owners, with an append-specific no-write result. Must
   * run under the append's outer transaction; never reconciles another intent. */
  assertCommentAppendCompatible(id: string): void {
    try { this.assertHandoffSettledExcept(id, { pending: () => commentFail("TICKET_COMMENT_PENDING") }); }
    catch (error) {
      if (error instanceof TicketCommentError) throw error;
      commentFail("TICKET_COMMENT_UNPROVEN");
    }
  }

  private assertHandoffSettledExcept(id: string, { handoff, status, report, reference, audit,
    pending = () => handoffFail("TICKET_HANDOFF_UNCERTAIN"),
  }: { handoff?: string; status?: string; report?: string; reference?: string; audit?: CasAuditScope; pending?: () => never } = {}): TicketStatusIntent | undefined {
    return this.withTransaction(() => {
      const audits = this.readCreationAudits(audit).entries;
      // This inventory ends at the next possible publication/callback. Each
      // fence enumerates again, and retains the existing lazy family order.
      const names = readdirSync(this.dir);
      for (const file of names.filter(name => /^\.ticket-create-[a-f0-9]{64}\.json$/.test(name))) {
        const record = readCreationIntent(this.dir, file.slice(15, -5));
        if (!record) return handoffFail("TICKET_HANDOFF_UNCERTAIN");
        if (record.ticket.id === id && !this.creationComplete(record, this.get(id), audits)) pending();
      }
      if (handoffIntents(this.dir, names).some(record => record.before.id === id && record.key !== handoff && !handoffAuditComplete(record, audits))
        || planningIntents(this.dir, names).some(record => record.before.id === id && !planningAuditComplete(record, audits))
        || autoDraftAppendIntents(this.dir, names).some(record => record.before.id === id && !autoDraftAppendAuditComplete(record, audits))) pending();
      const statuses = statusIntents(this.dir, names);
      if (statuses.some(record => record.before.id === id && record.key !== status && !statusAuditComplete(record, audits))
        || readReportIntents(this.dir, id, names).some(record => record.key !== report && !reportAuditComplete(id, record, audits))
        || readOrdinaryReferenceIntents(this.dir, names, id).some(record => record.key !== reference && !ordinaryReferenceAuditComplete(id, record, audits))) pending();
      return status === undefined ? undefined : statuses.find(record => record.key === status);
    });
  }

  /** Internal original-operation observation; no repair, authority or public
   * request dispatch. Used under the same outer native admission as the writer. */
  inspectHandoffWithIntent(identity: TicketCreateIntentIdentity) {
    return this.withTransaction(() => {
      const record = readHandoffIntent(this.dir, handoffKey(identity));
      return record ? { record, complete: handoffAuditComplete(record, this.readCreationAudits().entries) } : undefined;
    });
  }

  get(id: string): Ticket | undefined {
    const raw = this.readTicket(id, new Set<string>());
    return raw === undefined ? undefined : this.normalizeTicket(raw);
  }

  update(id: string, input: UpdateTicketInput, actor = "pa-core", context = this.context): Ticket {
    return this.updateWithLinkedHeadExpectation(id, input, actor, context);
  }

  /** Resolve an original intent without modifying its scope or audit actor.
   * Must be called inside the same transaction as the subsequent owner. */
  ordinaryIntent(kind: "create" | "status", scope: string, previousScopes: string[], requestId: string, actor: string): TicketCreateIntentIdentity & { actor: string } {
    return this.withTransaction(() => {
      const found = [...new Set([scope, ...previousScopes])].flatMap(candidate => {
        const identity = { scope: candidate, requestId };
        const record = kind === "create" ? readCreationIntent(this.dir, creationKey(identity)) : readStatusIntent(this.dir, statusKey(identity));
        return record ? [{ ...identity, actor: record.actor }] : [];
      });
      if (found.length > 1) {
        if (kind === "status") return statusFail("TICKET_STATUS_CONFLICT");
        throw new TicketCreateIntentError("TICKET_CREATE_CONFLICT");
      }
      return found[0] ?? { scope, requestId, actor };
    });
  }

  /** Local legacy scalar edit: use the latest snapshot under the mutex, not CAS.
   * The public adapter must not dispatch mixed Git or reference edits here. */
  updateOrdinaryTicket(id: string, input: TicketAdminFields & { status?: TicketStatus }, actor: string, opts: { archive?: boolean; cancel?: boolean } = {}): Ticket {
    const { status, ...rawFields } = input;
    const fields = Object.keys(rawFields).length ? validateTicketAdminFields(rawFields) : {};
    if (status !== undefined && !VALID_STATUSES.has(status)) return ticketAdminFail("TICKET_ADMIN_INPUT");
    return this.withTransaction(() => {
      const before = this.get(id);
      if (!before || before.id !== id || !isCanonicalTicketId(id)) return ticketAdminFail("TICKET_ADMIN_INPUT");
      this.assertHandoffSettled(id);
      assertOrdinaryTicketIntegrity(before);
      const nextStatus = opts.cancel ? "cancelled" : status;
      const tags = fields.tags ?? before.tags;
      if (opts.archive === true && !TERMINAL_STATUSES.includes(nextStatus ?? before.status)
        || nextStatus === "done" && before.subTickets.some(sub => sub.status !== "done")) return ticketAdminFail("TICKET_ADMIN_INPUT");
      const archive = opts.archive === undefined ? {} : { tags: opts.archive ? [...new Set([...tags, "archived"])] : tags.filter(tag => tag !== "archived") };
      if (opts.archive !== undefined && !Object.keys(fields).length && nextStatus === undefined && isDeepStrictEqual(archive.tags, tags)) return before;
      const lifecycleAudit = opts.cancel ? "cancel" : opts.archive === undefined ? undefined : opts.archive ? "archive" : "unarchive";
      return this.updateWithLinkedHeadExpectation(id, { ...fields, ...archive, ...(nextStatus ? { status: nextStatus } : {}) }, actor, {}, undefined, undefined, assertTicketAdminCandidate, true, lifecycleAudit);
    });
  }

  /** Preserve the old alias and both audit entries, with readback/rollback.
   * A counter reservation may leave a harmless gap on persistence failure. */
  moveOrdinaryTicket(id: string, destination: string, actor: string): Ticket {
    const { key, prefix } = resolveProject(destination);
    return this.withTransaction(() => {
      const before = this.get(id);
      if (!before || before.id !== id || !isCanonicalTicketId(id) || before.project === key) return ticketAdminFail("TICKET_ADMIN_INPUT");
      this.assertHandoffSettled(id);
      assertOrdinaryTicketIntegrity(before, "move");
      const files = new AdvisoryFiles(this.dir), original = files.file(`${id}.json`) as Buffer;
      const audit = this.readAuditSnapshot(), now = nowUtc(), newId = this.allocateId(prefix);
      const moved = { ...before, id: newId, project: key, updatedAt: now };
      const alias = JSON.stringify({ _alias: true, movedTo: newId, movedAt: now, movedBy: actor }, null, 2);
      assertTicketAdminCandidate(moved);
      try {
        files.file(`${newId}.json`, JSON.stringify(moved, null, 2));
        files.file(`${id}.json`, alias);
        this.appendAudits([{ ticketId: id, action: "updated", actor, changes: { movedTo: [id, newId] } },
          { ticketId: newId, action: "created", actor, changes: { movedFrom: [id, newId] } }]);
        const persisted = this.get(newId);
        if (persisted && ticketsEqual(persisted, moved) && ticketsEqual(this.get(id)!, persisted)) return persisted;
      } catch { /* Restore while holding the same mutex. */ }
      try { files.file(`${id}.json`, original); unlinkSync(this.ticketPath(newId)); this.restoreAuditSnapshot(audit); } catch { /* The result remains unverified. */ }
      return ticketAdminFail("TICKET_ADMIN_UNAVAILABLE");
    });
  }

  /** Generic native administrative fields only. Compare the
   * complete snapshot under the same mutex, including at the final write fence.
   * No linked evidence, lifecycle or full-ticket replacement is accepted. */
  updateAdministrativeFields(id: string, expectedVersion: string, fields: TicketAdminFields, actor: string, assertCurrent: () => void): Ticket {
    if (!isCanonicalTicketId(id) || !validPlanningDigest(expectedVersion)) ticketAdminFail("TICKET_ADMIN_INPUT");
    const patch = validateTicketAdminFields(fields);
    // Private to this synchronous scalar CAS. Reentrant writers have their own
    // scopes and every observation checks ownership and the actual disk bytes.
    const audit: CasAuditScope = {};
    return this.updateWithLinkedHeadExpectation(id, patch, actor, this.context, undefined, () => {
      const checked: unknown = assertCurrent();
      if (checked instanceof Promise) void checked.catch(() => {});
      if (checked !== undefined) ticketAdminFail("TICKET_ADMIN_INPUT");
      validateTicketAdminFields(patch);
      const current = this.get(id);
      if (!current || statusVersion(current) !== expectedVersion) ticketAdminFail("TICKET_ADMIN_STALE");
      this.assertHandoffSettledExcept(id, { audit });
    }, candidate => { assertCurrent(); assertTicketAdminCandidate(candidate); }, false, undefined, audit);
  }

  /** Existing ticket writer/audit owner, with native Git resolution compared to
   * the exact intended predecessor and target BEFORE publishing any bytes. */
  refreshLinkedBranchHead(id: string, expected: TicketLinkedHeadExpectation, actor: string): Ticket {
    return this.updateWithLinkedHeadExpectation(id, { add_linked_branch: { repo: expected.repo, branch: expected.branch, linkedBy: actor } }, actor, this.context, expected);
  }

  /** Internal paired-publication owner only. The general update surface never
   * passes a workflow intent, and this writer cannot accept arbitrary fields. */
  advancePublishedWorkflowQueue(id: string, currentStatus: TicketStatus, intent: EffectIntent, authorize: () => void): Ticket {
    const patch = { ...(currentStatus === "pending-implementation" ? {} : { status: "pending-implementation" as const }), assignee: "builder/team-manager" };
    return this.updateWithLinkedHeadExpectation(id, patch, "workflow/tickets", this.context, undefined, authorize, undefined, false, undefined, undefined, intent);
  }

  private updateWithLinkedHeadExpectation(id: string, input: UpdateTicketInput, actor: string, context: TicketMutationContext, expected?: TicketLinkedHeadExpectation, assertCurrent?: () => void, assertCandidate?: (ticket: Ticket) => void, ordinary = false, lifecycleAudit?: "cancel" | "archive" | "unarchive", casAudit?: CasAuditScope, ownQueueIntent?: EffectIntent): Ticket {
    if (Object.prototype.hasOwnProperty.call(input, "linkedBranches")) {
      throw new Error("Direct linkedBranches replacement is not allowed. Correction: use add_linked_branch so repository and Git evidence are authenticated.");
    }
    const principal = trustedMutationPrincipals.get(context);
    const guarded = (input.status !== undefined || ownQueueIntent !== undefined) && principal !== undefined;
    const check = () => {
      assertCurrent?.();
      if (!ordinary) assertLifecycleOwnership(ownQueueIntent ? "pending-implementation" : input.status, context);
      if (guarded) {
        const ticket = this.get(id);
        if (!ticket) throw new Error(`Ticket not found: ${id}`);
        const caller = { deploymentId: principal.deploymentId ?? "", repoKey: ticket.project };
        if (ownQueueIntent) assertWorkflowQueueTicketOwner(this, ticket.id, caller, ownQueueIntent);
        else assertTicketAdminOwner(this, ticket.id, caller);
        this.assertHandoffSettled(ticket.id);
      }
    };
    const run = () => {
      check();
      const current = this.get(id);
      if (!current) throw new Error(`Ticket not found: ${id}`);
      if (input.status !== undefined && !VALID_STATUSES.has(input.status)) throw new Error(`Invalid status: ${input.status}`);
      if (input.status === "done" && current.subTickets.some((sub) => sub.status !== "done")) {
        throw new Error(`Cannot mark ${id} as done while sub-tickets are open`);
      }

      const {
        add_doc_ref: addDocRef,
        remove_doc_ref: removeDocRef,
        add_linked_branch: addLinkedBranch,
        remove_linked_branch: removeLinkedBranch,
        add_linked_commit: addLinkedCommit,
        remove_linked_commit: removeLinkedCommit,
        ...rest
      } = input;
      const linkedAuditIntents: AuditIntent[] = [];
      const collectLinkedAudit: AuditAppender = (ticketId, action, auditActor, changes) => {
        linkedAuditIntents.push({ ticketId, action, actor: auditActor, changes });
      };
      let next: Ticket = { ...current, ...rest, updatedAt: nowUtc() };
      if (input.status && TERMINAL_STATUSES.includes(input.status)) next.resolvedAt = next.resolvedAt ?? next.updatedAt;
      if (input.status && !TERMINAL_STATUSES.includes(input.status)) next.resolvedAt = null;
      if (addDocRef) next = { ...next, doc_refs: this.addDocRef(next.doc_refs, addDocRef, actor, next.updatedAt) };
      if (removeDocRef) next = { ...next, doc_refs: next.doc_refs.filter((ref) => ref.path !== removeDocRef) };
      next = applyLinkedBranchMutation(id, next, addLinkedBranch, removeLinkedBranch, actor, collectLinkedAudit, expected);
      next = applyLinkedCommitMutation(id, next, addLinkedCommit, removeLinkedCommit, actor, collectLinkedAudit);
      next = this.normalizeTicket(next as unknown as Record<string, unknown>);

      const changes = diffTicket(current, next);
      const auditSnapshot = casAudit ? undefined : this.readAuditSnapshot();
      // CAS observes bytes for rollback at the last settlement/version fence,
      // after candidate callbacks. Preserve legacy check order on other routes.
      if (casAudit) assertCandidate?.(next);
      check();
      if (!casAudit) assertCandidate?.(next);
      const casBefore = casAudit?.observed;
      let auditAttempted = false, persisted: Ticket;
      try {
        this.writeTicket(next);
        const readback = this.get(id);
        if (!readback || !ticketsEqual(readback, next)) {
          throw new Error("the disk-backed ticket did not equal the validated candidate");
        }
        persisted = readback;
        assertCandidate?.(persisted);
        if (casBefore) {
          const currentAudit = this.readCasAuditBytes();
          if (currentAudit.identity !== casBefore.identity || !currentAudit.bytes.equals(casBefore.bytes)) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
        }
        // Never answer readback from an observation taken before an effect.
        if (casAudit) casAudit.observed = undefined;
        auditAttempted = true;
        const appended = this.appendAudits([
          ...linkedAuditIntents,
          { ticketId: id, action: "updated", actor, changes },
          ...(lifecycleAudit === "cancel" ? [{ ticketId: id, action: "deleted" as const, actor, changes: { status: [current.status, "cancelled"] as [unknown, unknown] } }]
            : lifecycleAudit && !isDeepStrictEqual(current.tags, next.tags) ? [{ ticketId: id, action: lifecycleAudit === "archive" ? "archived" as const : "unarchived" as const, actor,
              changes: { tags: [current.tags, next.tags] as [unknown, unknown] } }] : []),
        ]);
        if (casBefore) {
          const after = this.readCasAuditBytes(), length = casBefore.bytes.length;
          if (!appended || !after.identity || casBefore.identity !== undefined && after.identity !== casBefore.identity
            || !after.bytes.subarray(0, length).equals(casBefore.bytes) || !after.bytes.subarray(length).equals(Buffer.from(appended))) {
            throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
          }
        }
      } catch (error) {
        let restored = false;
        try {
          if (casBefore) this.assertTransactionOwner!();
          this.writeTicket(current);
          if (casBefore) {
            if (casAudit) casAudit.observed = undefined;
            if (auditAttempted) {
              const observed = this.readCasAuditBytes();
              if (casBefore.identity !== undefined && observed.identity !== casBefore.identity) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
              this.restoreAuditSnapshot(casBefore.identity === undefined ? undefined : casBefore.bytes);
            }
            const restorationReadback = this.get(id), audit = this.readCasAuditBytes();
            restored = restorationReadback !== undefined && ticketsEqual(restorationReadback, current)
              && (audit.identity === undefined) === (casBefore.identity === undefined) && audit.bytes.equals(casBefore.bytes);
          } else {
            this.restoreAuditSnapshot(auditSnapshot);
            const restorationReadback = this.get(id);
            restored = restorationReadback !== undefined && ticketsEqual(restorationReadback, current)
              && this.readAuditSnapshot() === auditSnapshot;
          }
        } catch {
          restored = false;
        }
        throw new Error(linkedBranchPostconditionDiagnostic(id, removeLinkedBranch, error, restored));
      }
      return persisted;
    };
    return this.withTransaction(() => {
      if (!guarded) return run();
      check(); // Preflight only. All admission is replayed in the writer reservation.
      return withTicketRegistryCustody(run);
    });
  }

  comment(id: string, author: string, content: string, assertCandidate?: (ticket: Ticket) => void): Comment {
    return this.withTransaction(() => {
      const ticket = this.get(id);
      if (!ticket) throw new Error(`Ticket not found: ${id}`);
      const now = nowUtc();
      const comment: Comment = { id: `c-${now.replace(/[^0-9]/g, "")}`, author, content, timestamp: now };
      const candidate = { ...ticket, comments: [...ticket.comments, comment], updatedAt: now };
      const auditSnapshot = this.readAuditSnapshot();
      // Current identity/policy admission ends BEFORE the first write. A later
      // revocation cannot strand an unaudited comment by throwing mid-effect.
      assertCandidate?.(candidate);
      try {
        this.writeTicket(candidate);
        const readback = this.get(id);
        if (!readback || !ticketsEqual(readback, candidate)) ticketAdminFail("TICKET_ADMIN_UNAVAILABLE");
        this.appendAudit(id, "commented", author, { comments: [ticket.comments.length, ticket.comments.length + 1] });
        const final = this.get(id), audit = this.readAuditSnapshot();
        const suffix = auditSnapshot === undefined ? audit : audit?.startsWith(auditSnapshot) ? audit.slice(auditSnapshot.length) : undefined;
        const entries = suffix?.split("\n").filter(Boolean).map(line => JSON.parse(line) as AuditEntry);
        if (!final || !ticketsEqual(final, candidate) || !audit?.endsWith("\n") || entries?.length !== 1
          || entries[0]!.ticket_id !== id || entries[0]!.action !== "commented" || entries[0]!.actor !== author
          || !isDeepStrictEqual(entries[0]!.changes, { comments: [ticket.comments.length, ticket.comments.length + 1] })) commentFail("TICKET_COMMENT_UNCERTAIN");
      } catch (error) {
        // Persistence failures restore both owners under the same mutex. Only a
        // verified restoration permits propagating the original failure; unknown
        // recovery remains explicitly uncertain and never authorizes a replay.
        try {
          this.writeTicket(ticket);
          this.restoreAuditSnapshot(auditSnapshot);
          const restored = this.get(id);
          if (!restored || !ticketsEqual(restored, ticket) || this.readAuditSnapshot() !== auditSnapshot) ticketAdminFail("TICKET_ADMIN_UNAVAILABLE");
        } catch { ticketAdminFail("TICKET_ADMIN_UNAVAILABLE"); }
        throw error;
      }
      return comment;
    });
  }

  editComment(id: string, commentId: string, content: string, actor = "pa-core"): { ticket: Ticket; comment: Comment } {
    return this.withTransaction(() => {
      const ticket = this.get(id);
      if (!ticket) throw new Error(`Ticket not found: ${id}`);
      const index = ticket.comments.findIndex((comment) => comment.id === commentId);
      if (index < 0) throw new Error(`Comment not found: ${commentId}`);
      const now = nowUtc();
      const comment: Comment = { ...ticket.comments[index]!, content, editedAt: now };
      const comments = ticket.comments.map((existing, existingIndex) => existingIndex === index ? comment : existing);
      const next = { ...ticket, comments, updatedAt: now };
      this.writeTicket(next);
      this.appendAudit(id, "updated", actor, { comment: [ticket.comments[index], comment] });
      return { ticket: next, comment };
    });
  }

  deleteComment(id: string, commentId: string, actor = "pa-core"): Ticket {
    return this.withTransaction(() => {
      const ticket = this.get(id);
      if (!ticket) throw new Error(`Ticket not found: ${id}`);
      const comments = ticket.comments.filter((comment) => comment.id !== commentId);
      if (comments.length === ticket.comments.length) throw new Error(`Comment not found: ${commentId}`);
      const next = { ...ticket, comments, updatedAt: nowUtc() };
      this.writeTicket(next);
      this.appendAudit(id, "updated", actor, { comments: [ticket.comments.length, comments.length] });
      return next;
    });
  }

  attach(id: string, path: string, actor = "pa-core"): Ticket {
    return this.update(id, { add_doc_ref: { type: "attachment", path } }, actor);
  }

  move(id: string, project: string, actor = "pa-core"): Ticket {
    const { key, prefix } = resolveProject(project);
    return this.withTransaction(() => {
      const current = this.get(id);
      if (!current) throw new Error(`Ticket not found: ${id}`);
      const newId = this.allocateId(prefix);
      const now = nowUtc();
      const moved = this.normalizeTicket({ ...current, id: newId, project: key, updatedAt: now });
      this.writeTicket(moved);
      writeFileSync(this.ticketPath(id), JSON.stringify({ _alias: true, movedTo: newId, movedAt: now, movedBy: actor }, null, 2));
      this.appendAudit(id, "updated", actor, { movedTo: [id, newId] });
      this.appendAudit(newId, "created", actor, { movedFrom: [id, newId] });
      return moved;
    });
  }

  delete(id: string, actor = "pa-core", hard = false, context = this.context): void {
    this.withTransaction(() => {
      assertDeletionOwnership(context);
      const ticket = this.get(id);
      if (!ticket) throw new Error(`Ticket not found: ${id}`);
      if (hard) {
        unlinkSync(this.ticketPath(id));
        this.appendAudit(id, "deleted", actor, { hard: [false, true] });
        return;
      }
      this.update(id, { status: "cancelled" }, actor, context);
      this.appendAudit(id, "deleted", actor, { status: [ticket.status, "cancelled"] });
    });
  }

  archive(id: string, actor = "pa-core"): Ticket {
    return this.withTransaction(() => {
      const current = this.get(id);
      if (!current) throw new Error(`Ticket not found: ${id}`);
      if (!TERMINAL_STATUSES.includes(current.status)) {
        throw new Error(`Cannot archive ${id}: status is '${current.status}'. Only terminal-status tickets (${TERMINAL_STATUSES.join(", ")}) can be archived.`);
      }
      if (current.tags.includes("archived")) return current;
      const now = nowUtc();
      const next: Ticket = { ...current, tags: [...current.tags, "archived"], updatedAt: now };
      this.writeTicket(next);
      this.appendAudit(id, "archived", actor, { tags: [current.tags, next.tags] });
      return next;
    });
  }

  unarchive(id: string, actor = "pa-core"): Ticket {
    return this.withTransaction(() => {
      const current = this.get(id);
      if (!current) throw new Error(`Ticket not found: ${id}`);
      if (!current.tags.includes("archived")) return current;
      const now = nowUtc();
      const next: Ticket = { ...current, tags: current.tags.filter((tag) => tag !== "archived"), updatedAt: now };
      this.writeTicket(next);
      this.appendAudit(id, "unarchived", actor, { tags: [current.tags, next.tags] });
      return next;
    });
  }

  addSubTicket(parentId: string, input: Pick<SubTicket, "title" | "summary" | "assignee" | "priority" | "estimate">, actor = "pa-core"): { ticket: Ticket; subTicket: SubTicket } {
    return this.withTransaction(() => {
      const ticket = this.get(parentId);
      if (!ticket) throw new Error(`Ticket not found: ${parentId}`);
      const now = nowUtc();
      const nextCounter = ticket.nextSubTicketCounter + 1;
      const subTicket: SubTicket = { id: `${ticket.id}-ST-${nextCounter}`, title: input.title, summary: input.summary, assignee: input.assignee, priority: input.priority, estimate: input.estimate, status: "open", createdAt: now, updatedAt: now };
      const next = { ...ticket, subTickets: [...ticket.subTickets, subTicket], nextSubTicketCounter: nextCounter, updatedAt: now };
      this.writeTicket(next);
      this.appendAudit(parentId, "updated", actor, { subTickets: [ticket.subTickets.length, next.subTickets.length] });
      return { ticket: next, subTicket };
    });
  }

  updateSubTicket(parentId: string, subTicketId: string, input: Partial<Pick<SubTicket, "title" | "summary" | "status" | "assignee" | "priority" | "estimate">>, actor = "pa-core"): { ticket: Ticket; subTicket: SubTicket } {
    return this.withTransaction(() => {
      const ticket = this.get(parentId);
      if (!ticket) throw new Error(`Ticket not found: ${parentId}`);
      const index = ticket.subTickets.findIndex((sub) => sub.id === subTicketId);
      if (index < 0) throw new Error(`Sub-ticket not found: ${subTicketId}`);
      const now = nowUtc();
      const subTicket = { ...ticket.subTickets[index]!, ...input, updatedAt: now };
      const subTickets = ticket.subTickets.map((sub, i) => (i === index ? subTicket : sub));
      const next = { ...ticket, subTickets, updatedAt: now };
      this.writeTicket(next);
      this.appendAudit(parentId, "updated", actor, { subTicket: [ticket.subTickets[index], subTicket] });
      return { ticket: next, subTicket };
    });
  }

  listSubTickets(parentId: string): SubTicket[] {
    const ticket = this.get(parentId);
    if (!ticket) throw new Error(`Ticket not found: ${parentId}`);
    return ticket.subTickets;
  }

  list(filters: TicketListFilters = {}): Ticket[] {
    const tickets: Ticket[] = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith(".json") || file === "counter.json") continue;
      const raw = this.readTicket(file.slice(0, -5), new Set<string>());
      if (raw === undefined || excludesCleanTicket(raw, filters)) continue;
      tickets.push(this.normalizeTicket(raw));
    }
    return tickets.filter(ticket => matchesFilters(ticket, filters)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getProjectCounts(): Array<{ key: string; count: number }> {
    const tickets = this.list({ excludeTags: ["archived", "backlog"] });
    const counts = new Map<string, number>();
    for (const ticket of tickets) {
      if (TERMINAL_STATUSES.includes(ticket.status)) continue;
      counts.set(ticket.project, (counts.get(ticket.project) ?? 0) + 1);
    }
    return [...counts.entries()]
      .filter(([, count]) => count > 0)
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  readAudit(): AuditEntry[] {
    const path = resolve(this.dir, "audit.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditEntry);
  }

  private readCasAuditBytes(): AuditBytes {
    if (!this.assertTransactionOwner) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    try {
      const path = resolve(this.dir, "audit.jsonl");
      const observe = () => {
        this.assertTransactionOwner!();
        try { return lstatSync(path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      };
      const before = observe();
      const sameRead = (expected: Stats, actual: Stats) => expected.size === actual.size && expected.ctimeMs === actual.ctimeMs
        && expected.mtimeMs === actual.mtimeMs && fileIdentity(expected) === fileIdentity(actual);
      let bytes: Buffer | undefined;
      try {
        bytes = new AdvisoryFiles(this.dir).file("audit.jsonl", undefined, false, (opened, closed) => {
          if (!before || !sameRead(before, opened) || !sameRead(opened, closed)) throw new Error();
        }) as Buffer;
      } catch (error) { if (before || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const after = observe();
      if (!before && !after && !bytes) return { bytes: Buffer.alloc(0), identity: undefined };
      if (!before?.isFile() || !after || !bytes || before.size !== bytes.length || !sameRead(before, after)) throw new Error();
      return { bytes, identity: fileIdentity(after) };
    } catch { throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
  }

  private readCreationAudits(scope?: CasAuditScope): StrictAudits {
    if (scope) {
      const observation = this.readCasAuditBytes(), old = scope.observed;
      if (old && old.identity === observation.identity && old.bytes.equals(observation.bytes)) return old;
      return scope.observed = { ...observation, ...this.parseAuditBytes(observation.bytes) };
    }
    let bytes: Buffer;
    try { bytes = new AdvisoryFiles(this.dir).file("audit.jsonl") as Buffer; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { raw: "", entries: [] }; throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
    return this.parseAuditBytes(bytes);
  }

  private parseAuditBytes(bytes: Buffer): StrictAudits {
    let raw: string;
    try { raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
    // A torn final row is unknown; never concatenate a new event onto it.
    if (raw && !raw.endsWith("\n")) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    try {
      const entries = raw.split("\n").filter(Boolean).map(line => parseReviewEvidenceJson(Buffer.from(line), "ticket-audit") as AuditEntry);
      if (entries.some(entry => !entry || typeof entry !== "object" || typeof entry.ticket_id !== "string" || typeof entry.action !== "string" || typeof entry.actor !== "string" || !entry.changes)) throw new Error();
      return { raw, entries };
    } catch { throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
  }

  private ticketPath(id: string): string {
    if (!isCanonicalTicketId(id)) throw new Error("Ticket ID must be canonical");
    const directory = resolve(this.dir);
    const path = resolve(directory, `${id}.json`);
    if (dirname(path) !== directory) throw new Error("Ticket path must remain inside the ticket store");
    return path;
  }

  private readTicket(id: string, visited: Set<string>): Record<string, unknown> | undefined {
    if (!isCanonicalTicketId(id) || visited.has(id)) return undefined;
    visited.add(id);
    const path = this.ticketPath(id);
    let descriptor: number;
    try {
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return undefined;
      throw error;
    }
    let contents: string;
    try {
      if (!fstatSync(descriptor).isFile()) return undefined;
      contents = readFileSync(descriptor, "utf8");
    } finally {
      closeSync(descriptor);
    }
    const raw = JSON.parse(contents) as Record<string, unknown>;
    if (raw["_alias"] === true) {
      return isCanonicalTicketId(raw["movedTo"]) ? this.readTicket(raw["movedTo"], visited) : undefined;
    }
    return raw["id"] === id ? raw : undefined;
  }

  private readCreationCounters(): CounterStore {
    let bytes: Buffer;
    try { bytes = new AdvisoryFiles(this.dir).file("counter.json") as Buffer; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
    try {
      const counters = parseReviewEvidenceJson(bytes, "ticket-counter") as CounterStore;
      if (!counters || typeof counters !== "object" || Array.isArray(counters)
        || Object.entries(counters).some(([prefix, value]) => !/^[A-Z][A-Z0-9]*$/.test(prefix) || !Number.isSafeInteger(value) || value < 0)) throw new Error();
      return { ...counters };
    } catch { throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN"); }
  }

  private nextAvailableId(prefix: string): string {
    const counters = this.readCreationCounters();
    const reservations = creationReservations(this.dir);
    let next = (counters[prefix] ?? 0) + 1;
    while (reservations.has(`${prefix}-${String(next).padStart(3, "0")}`)) next++;
    if (!Number.isSafeInteger(next) || next < 1) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    return `${prefix}-${String(next).padStart(3, "0")}`;
  }

  private advanceCounter(prefix: string, id: string): void {
    const counters = this.readCreationCounters();
    const next = Number(id.slice(prefix.length + 1));
    if (!Number.isSafeInteger(next) || next < 1) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    counters[prefix] = Math.max(counters[prefix] ?? 0, next);
    new AdvisoryFiles(this.dir).file("counter.json", JSON.stringify(counters, null, 2));
  }

  private allocateId(prefix: string): string {
    const id = this.nextAvailableId(prefix);
    this.advanceCounter(prefix, id);
    return id;
  }

  private normalizeTicket(raw: Record<string, unknown>): Ticket {
    return {
      id: String(raw["id"] ?? ""),
      project: String(raw["project"] ?? TICKET_FILTER_DEFAULTS.project),
      title: String(raw["title"] ?? TICKET_FILTER_DEFAULTS.title),
      summary: String(raw["summary"] ?? TICKET_FILTER_DEFAULTS.summary),
      description: String(raw["description"] ?? TICKET_FILTER_DEFAULTS.description),
      status: (raw["status"] as Ticket["status"] | undefined) ?? TICKET_FILTER_DEFAULTS.status,
      priority: (raw["priority"] as Ticket["priority"] | undefined) ?? "medium",
      type: (raw["type"] as Ticket["type"] | undefined) ?? "task",
      assignee: String(raw["assignee"] ?? ""),
      estimate: (raw["estimate"] as Ticket["estimate"] | undefined) ?? "M",
      from: String(raw["from"] ?? ""),
      to: String(raw["to"] ?? ""),
      tags: (raw["tags"] as string[] | undefined) ?? [],
      blockedBy: (raw["blockedBy"] as string[] | undefined) ?? [],
      doc_refs: normalizeDocRefs((raw["doc_refs"] as DocRef[] | undefined) ?? []),
      linkedBranches: normalizeLinkedBranches(Array.isArray(raw["linkedBranches"]) ? raw["linkedBranches"] : []),
      linkedCommits: normalizeLinkedCommits((raw["linkedCommits"] as Ticket["linkedCommits"] | undefined) ?? []),
      comments: normalizeComments((raw["comments"] as Comment[] | undefined) ?? []),
      subTickets: normalizeSubTickets((raw["subTickets"] as Ticket["subTickets"] | undefined) ?? []),
      nextSubTicketCounter: Number(raw["nextSubTicketCounter"] ?? 0),
      createdAt: normalizeTimestamp(raw["createdAt"]),
      updatedAt: normalizeTimestamp(raw["updatedAt"]),
      resolvedAt: normalizeOptionalTimestamp(raw["resolvedAt"]),
    };
  }

  private addDocRef(existing: DocRef[], input: AddDocRefInput, actor: string, now: string): DocRef[] {
    const next = existing.filter((ref) => ref.path !== input.path).map((ref) => ({ ...ref, primary: input.primary ? false : ref.primary }));
    next.push({ type: input.type ?? "attachment", path: input.path, primary: input.primary ?? false, addedAt: now, addedBy: input.addedBy ?? actor });
    return next;
  }

  private writeTicket(ticket: Ticket): void {
    writeFileSync(this.ticketPath(ticket.id), JSON.stringify(ticket, null, 2));
  }

  private appendAudit(ticketId: string, action: AuditEntry["action"], actor: string, changes: AuditEntry["changes"]): void {
    this.appendAudits([{ ticketId, action, actor, changes }]);
  }

  private appendAudits(intents: AuditIntent[]): string | undefined {
    if (intents.length === 0) return;
    const entries = intents.map((intent): AuditEntry => ({
      ticket_id: intent.ticketId,
      action: intent.action,
      actor: intent.actor,
      timestamp: nowUtc(),
      changes: intent.changes,
    }));
    const appended = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    writeFileSync(resolve(this.dir, "audit.jsonl"), appended, { flag: "a" });
    return appended;
  }

  private readAuditSnapshot(): string | undefined {
    const path = resolve(this.dir, "audit.jsonl");
    return existsSync(path) ? readFileSync(path, "utf-8") : undefined;
  }

  private restoreAuditSnapshot(snapshot: string | Buffer | undefined): void {
    const path = resolve(this.dir, "audit.jsonl");
    if (snapshot === undefined) {
      if (existsSync(path)) unlinkSync(path);
      return;
    }
    writeFileSync(path, snapshot);
  }
}

function withTicketTransactionMutex<T>(dir: string, operation: (assertOwner: () => void) => T): T {
  const mutexPath = resolve(dir, TICKET_TRANSACTION_MUTEX_FILE);
  if (realpathSync(dir) !== resolve(dir)) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
  const directory = lstatSync(dir);
  // This owner is now reachable from a finite native writer. Never chmod or
  // lock through an aliased/special file; pin the verified inode for flock.
  const descriptor = openSync(mutexPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const mutex = fstatSync(descriptor);
    if (!mutex.isFile() || mutex.nlink !== 1) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
    fchmodSync(descriptor, 0o600);
    const pinnedMutexPath = `/proc/${process.pid}/fd/${descriptor}`;
    const signalDirectory = mkdtempSync(join(tmpdir(), "pa-ticket-transaction-"));
    const readyPath = join(signalDirectory, "ready");
    const donePath = join(signalDirectory, "done");
    const script = "trap 'rm -f -- \"$1\"; : > \"$2\"' EXIT; : > \"$1\"; IFS= read -r _";
    const holder = spawn("flock", ["--exclusive", "--wait", String(TICKET_TRANSACTION_MUTEX_TIMEOUT_MS / 1000), pinnedMutexPath, "/bin/sh", "-c", script, "pa-ticket-transaction", readyPath, donePath], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    holder.on("error", () => { /* handshake timeout reports helper startup failure */ });
    holder.stdin.on("error", () => { /* handshake timeout reports helper failure */ });
    try {
      waitForTicketTransactionPath(readyPath, "acquire");
      const assertOwner = () => {
        const currentMutex = lstatSync(mutexPath);
        if (!existsSync(readyPath) || realpathSync(dir) !== resolve(dir) || fileIdentity(lstatSync(dir)) !== fileIdentity(directory)
          || !currentMutex.isFile() || currentMutex.dev !== mutex.dev || currentMutex.ino !== mutex.ino || currentMutex.nlink !== 1
          || currentMutex.uid !== mutex.uid || currentMutex.gid !== mutex.gid || (currentMutex.mode & 0o7777) !== 0o600) throw new TicketCreateIntentError("TICKET_CREATE_UNCERTAIN");
      };
      assertOwner();
      return operation(assertOwner);
    } finally {
      holder.stdin.end("release\n");
      try { waitForTicketTransactionPath(donePath, "release"); }
      catch { holder.kill("SIGKILL"); }
      rmSync(signalDirectory, { recursive: true, force: true });
    }
  } finally { closeSync(descriptor); }
}

function waitForTicketTransactionPath(path: string, action: string): void {
  const deadline = Date.now() + TICKET_TRANSACTION_MUTEX_TIMEOUT_MS;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`ticket-store: could not ${action} transaction mutex within ${TICKET_TRANSACTION_MUTEX_TIMEOUT_MS}ms`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TICKET_TRANSACTION_MUTEX_POLL_MS);
  }
}

interface TicketMutationAuthority {
  context: TicketMutationContext;
  deletionAllowed: boolean;
  binding?: string;
}

// Keep authenticated principals out of public context fields and serialized
// output. Re-resolve them under the ticket mutex, including immediately before
// generic update effects; a captured running context is not a permanent grant.
const trustedMutationPrincipals = new WeakMap<TicketMutationContext, TicketMutationPrincipal>();
const currentMutationAuthorities = new WeakMap<TicketMutationContext, () => TicketMutationAuthority>();

function currentMutationAuthority(context: TicketMutationContext): TicketMutationAuthority {
  return currentMutationAuthorities.get(context)?.() ?? {
    context,
    deletionAllowed: context.privileged === true && context.team !== "analyst" && !(context.team === "builder" && context.mode === "implement"),
  };
}

function assertLifecycleOwnership(status: TicketStatus | undefined, context: TicketMutationContext): void {
  if (status !== undefined && currentMutationAuthority(context).context.privileged !== true) statusFail("TICKET_STATUS_SESSION");
}

function assertDeletionOwnership(context: TicketMutationContext): void {
  if (!currentMutationAuthority(context).deletionAllowed) {
    throw new Error("Ticket status transitions belong to the parent flow; implement-child agents must report completion without changing status.");
  }
}

function resolveTicketMutationAuthority(principal: TicketMutationPrincipal, allowLocalOperator: boolean): TicketMutationAuthority {
  if (principal.operator === true && allowLocalOperator) return { context: { privileged: true }, deletionAllowed: true };
  const deployment = principal.deploymentId ? queryDeploymentStatus(principal.deploymentId) : undefined;
  if (!deployment || deployment.status !== "running") return { context: { privileged: false }, deletionAllowed: false };
  const context = { team: deployment.team, mode: deployment.mode, privileged: true };
  let readonlyProfile = false;
  if (deployment.mode_capability_binding !== undefined) {
    try { readonlyProfile = parseModeCapabilityBinding(JSON.parse(deployment.mode_capability_binding)).schemaVersion === "pa-mode-capability-binding/v3"; }
    catch { return { context: { ...context, privileged: false }, deletionAllowed: false }; }
  }
  // Administrative ticket access is independent of role/profile spelling. It
  // does not confer native workflow, branch, approval or execution authority.
  return { context, binding: deployment.mode_capability_binding,
    deletionAllowed: deployment.team !== "analyst" && !readonlyProfile && !(deployment.team === "builder" && deployment.mode === "implement") };
}

export function resolveTrustedTicketMutationContext(principal: TicketMutationPrincipal = { deploymentId: process.env["PA_DEPLOYMENT_ID"], operator: !process.env["PA_DEPLOYMENT_ID"] }, allowLocalOperator = true): TicketMutationContext {
  const boundPrincipal = Object.freeze({ ...principal }), authority = resolveTicketMutationAuthority(boundPrincipal, allowLocalOperator);
  trustedMutationPrincipals.set(authority.context, boundPrincipal);
  currentMutationAuthorities.set(authority.context, () => {
    const current = resolveTicketMutationAuthority(boundPrincipal, allowLocalOperator);
    return isDeepStrictEqual(current, authority) ? current : { context: { privileged: false }, deletionAllowed: false };
  });
  return authority.context;
}

function normalizeTimestamp(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? parseTimestamp(value).toISOString() : nowUtc();
}

function normalizeOptionalTimestamp(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? parseTimestamp(value).toISOString() : null;
}

function normalizeDocRefs(refs: DocRef[]): DocRef[] {
  return refs.map((ref) => ({ ...ref, addedAt: normalizeTimestamp(ref.addedAt) }));
}

function normalizeComments(comments: Comment[]): Comment[] {
  return comments.map((comment) => ({ ...comment, timestamp: normalizeTimestamp(comment.timestamp), ...(comment.editedAt ? { editedAt: normalizeTimestamp(comment.editedAt) } : {}) }));
}

function normalizeSubTickets(subTickets: SubTicket[]): SubTicket[] {
  return subTickets.map((subTicket) => ({ ...subTicket, createdAt: normalizeTimestamp(subTicket.createdAt), updatedAt: normalizeTimestamp(subTicket.updatedAt) }));
}

function normalizeLinkedBranches(branches: unknown[]): LinkedBranch[] {
  return branches.map((value) => {
    const branch = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const legacySha = nonEmptyString(branch["sha"]);
    const headSha = nonEmptyString(branch["headSha"]) ?? legacySha;
    const baseSha = nonEmptyString(branch["baseSha"]);
    const explicitState = branch["state"];
    const state = explicitState === "planned" || explicitState === "materialized"
      ? explicitState
      : headSha ? "materialized" : "planned";
    return {
      repo: String(branch["repo"] ?? ""),
      branch: String(branch["branch"] ?? ""),
      state,
      ...(baseSha ? { baseSha } : {}),
      ...(headSha ? { headSha, sha: headSha } : {}),
      linkedAt: normalizeTimestamp(branch["linkedAt"]),
      linkedBy: String(branch["linkedBy"] ?? "pa-core"),
    };
  });
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeLinkedCommits(commits: LinkedCommit[]): LinkedCommit[] {
  return commits.map((commit) => ({ ...commit, timestamp: normalizeTimestamp(commit.timestamp), linkedAt: normalizeTimestamp(commit.linkedAt) }));
}

const TICKET_FILTER_DEFAULTS = { project: "unknown", title: "(untitled)", summary: "", description: "", status: "idea" } as const;

function matchesProjectStatus(project: string, status: unknown, filters: TicketListFilters): boolean {
  return (!filters.project || filters.project === project) && (!filters.status || filters.status === status);
}

function matchesTicketSearch(id: string, title: string, summary: string, description: string, search: string): boolean {
  return `${id} ${title} ${summary} ${description}`.toLowerCase().includes(search.toLowerCase());
}

/** Only omit obvious non-matches after resolving aliases. A filtered-out row
 * can still fail normalization; non-scalar or nested records take the original
 * path. Keep this proof in step with normalizeTicket. */
function excludesCleanTicket(raw: Record<string, unknown>, filters: TicketListFilters): boolean {
  const search = filters.search;
  // Assignee matching consults team files. Never skip an earlier filter that
  // may have its own error or observation semantics.
  const canSearch = typeof search === "string" && !!search && !filters.assignee
    && [filters.tags, filters.excludeTags, filters.excludeTypes, raw.tags].every(value => value == null || Array.isArray(value));
  if (!filters.project && !filters.status && !canSearch) return false;
  const project = raw.project ?? TICKET_FILTER_DEFAULTS.project;
  const status = raw.status ?? TICKET_FILTER_DEFAULTS.status;
  const title = raw.title ?? TICKET_FILTER_DEFAULTS.title, summary = raw.summary ?? TICKET_FILTER_DEFAULTS.summary;
  const description = raw.description ?? TICKET_FILTER_DEFAULTS.description;
  if (typeof project !== "string" || typeof title !== "string" || typeof summary !== "string" || typeof description !== "string") return false;
  if (matchesProjectStatus(project, status, filters) && (!canSearch || matchesTicketSearch(raw.id as string, title, summary, description, search))) return false;
  // All possible throwing coercions and collection/timestamp normalization
  // must be known safe before rejecting a candidate without materializing it.
  for (const field of ["assignee", "from", "to", "nextSubTicketCounter"]) {
    if (raw[field] !== null && typeof raw[field] === "object") return false;
  }
  for (const field of ["doc_refs", "linkedBranches", "linkedCommits", "comments", "subTickets"]) {
    const value = raw[field];
    if (value != null && (!Array.isArray(value) || value.length !== 0)) return false;
  }
  for (const field of ["createdAt", "updatedAt", "resolvedAt"]) {
    const value = raw[field];
    if (typeof value === "string" && value && !Number.isFinite(Date.parse(value))) return false;
  }
  return true;
}

function matchesFilters(ticket: Ticket, filters: TicketListFilters): boolean {
  if (!matchesProjectStatus(ticket.project, ticket.status, filters)) return false;
  if (filters.assignee && !matchAssignee(ticket.assignee, filters.assignee)) return false;
  if (filters.priority && ticket.priority !== filters.priority) return false;
  if (filters.type && ticket.type !== filters.type) return false;
  if (filters.tags?.some((tag) => !ticket.tags.includes(tag))) return false;
  if (filters.excludeTags?.some((tag) => ticket.tags.includes(tag))) return false;
  if (filters.excludeTypes?.some((type) => ticket.type === type)) return false;
  if (filters.search && !matchesTicketSearch(ticket.id, ticket.title, ticket.summary, ticket.description, filters.search)) return false;
  return true;
}

function diffTicket(before: Ticket, after: Ticket): Record<string, [unknown, unknown]> {
  const changes: Record<string, [unknown, unknown]> = {};
  for (const key of Object.keys(after) as Array<keyof Ticket>) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changes[key] = [before[key], after[key]];
  }
  return changes;
}

type AuditAppender = (ticketId: string, action: AuditEntry["action"], actor: string, changes: AuditEntry["changes"]) => void;

type AuditIntent = {
  ticketId: string;
  action: AuditEntry["action"];
  actor: string;
  changes: AuditEntry["changes"];
};

function applyLinkedBranchMutation(id: string, ticket: Ticket, add: AddLinkedBranchInput | undefined, remove: string | undefined, actor: string, appendAudit: AuditAppender, expected?: TicketLinkedHeadExpectation): Ticket {
  let linkedBranches = ticket.linkedBranches;
  if (remove) {
    const matches = linkedBranchSelectorMatches(linkedBranches, remove);
    if (!remove.includes(":") && matches.length > 1) {
      throw new Error(linkedBranchAmbiguityDiagnostic(id, remove, matches.length));
    }
    if (matches.length > 0) {
      const matched = new Set(matches);
      linkedBranches = linkedBranches.filter((branch) => !matched.has(branch));
      appendAudit(id, "branch_link_removed", actor, { branch: [matches.length === 1 ? matches[0] : matches, null] });
    }
  }
  if (add) {
    const resolvedBranch = resolveLinkedBranch(add, ticket, actor);
    const repositoryBranches = linkedBranches.filter((branch) => branch.repo === resolvedBranch.repo);
    const exactMatches = repositoryBranches.filter((branch) => branch.branch === resolvedBranch.branch);
    if (repositoryBranches.length > exactMatches.length) {
      throw new Error(`Ambiguous linked-branch evidence for ${id} in "${resolvedBranch.repo}". Correction: remove the other repository branch before linking "${resolvedBranch.branch}".`);
    }
    if (exactMatches.length > 1) {
      throw new Error(`Duplicate linked-branch evidence for ${id}: found ${exactMatches.length} entries for "${resolvedBranch.repo}|${resolvedBranch.branch}". Correction: retain one entry before retrying.`);
    }
    const existing = exactMatches[0];
    if (expected && (expected.repo !== resolvedBranch.repo || expected.branch !== resolvedBranch.branch
      || existing?.state !== "materialized" || existing.baseSha !== expected.baseSha || existing.headSha !== expected.expectedHeadSha
      || resolvedBranch.state !== "materialized" || resolvedBranch.headSha !== expected.headSha)) {
      throw new Error("Ticket linked-HEAD refresh precondition changed; no ticket update was published");
    }
    if (existing?.state === "planned" && resolvedBranch.state === "planned") {
      throw new Error(`Duplicate planned linked branch for ${id}: "${resolvedBranch.repo}|${resolvedBranch.branch}" is already recorded. Correction: materialize the branch or keep the existing intent.`);
    }
    if (existing?.state === "materialized" && resolvedBranch.state === "planned") {
      throw new Error(`Authenticated branch "${resolvedBranch.repo}|${resolvedBranch.branch}" disappeared after materialization. Correction: restore or explicitly reconcile the local branch; its materialized evidence was preserved.`);
    }
    const newBranch = mergeLinkedBranchEvidence(existing, resolvedBranch);
    linkedBranches = upsertLinkedBranch(linkedBranches, newBranch);
    appendAudit(id, "branch_link_added", actor, { branch: [existing ?? null, newBranch] });
  }
  return linkedBranches === ticket.linkedBranches ? ticket : { ...ticket, linkedBranches };
}

function applyLinkedCommitMutation(id: string, ticket: Ticket, add: AddLinkedCommitInput | undefined, remove: string | undefined, actor: string, appendAudit: AuditAppender): Ticket {
  let linkedCommits = ticket.linkedCommits;
  if (remove) {
    const before = linkedCommits;
    linkedCommits = linkedCommits.filter((commit) => commit.sha !== remove);
    if (linkedCommits.length !== before.length) appendAudit(id, "commit_link_removed", actor, { sha: [remove, null] });
  }
  if (add) {
    const newCommit = resolveLinkedCommit(add, actor);
    const before = linkedCommits;
    linkedCommits = upsertLinkedCommit(linkedCommits, newCommit);
    appendAudit(id, "commit_link_added", actor, { commit: [before.find((commit) => commit.sha === newCommit.sha) ?? null, newCommit] });
  }
  return linkedCommits === ticket.linkedCommits ? ticket : { ...ticket, linkedCommits };
}

function mergeLinkedBranchEvidence(existing: LinkedBranch | undefined, resolved: LinkedBranch): LinkedBranch {
  if (!existing) return resolved;
  if (resolved.state !== "materialized" || !resolved.headSha) return existing;
  const baseSha = existing.state === "materialized" ? existing.baseSha : resolved.baseSha;
  const { baseSha: _resolvedBaseSha, ...resolvedWithoutBase } = resolved;
  return {
    ...resolvedWithoutBase,
    ...(baseSha ? { baseSha } : {}),
    linkedAt: existing.linkedAt,
    linkedBy: existing.linkedBy,
  };
}

function upsertLinkedBranch(branches: LinkedBranch[], next: LinkedBranch): LinkedBranch[] {
  const index = branches.findIndex((branch) => branch.repo === next.repo && branch.branch === next.branch);
  if (index < 0) return [...branches, next];
  return branches.map((branch, i) => (i === index ? next : branch));
}

function upsertLinkedCommit(commits: LinkedCommit[], next: LinkedCommit): LinkedCommit[] {
  const index = commits.findIndex((commit) => commit.sha === next.sha);
  if (index < 0) return [...commits, next];
  return commits.map((commit, i) => (i === index ? { ...commit, ...next } : commit));
}

function linkedBranchSelectorMatches(branches: LinkedBranch[], selector: string): LinkedBranch[] {
  if (!selector.includes(":")) return branches.filter((branch) => branch.repo === selector);
  return branches.filter((branch) => `${branch.repo}:${branch.branch}` === selector);
}

function ticketsEqual(left: Ticket, right: Ticket): boolean {
  return isDeepStrictEqual(left, right);
}

function linkedBranchAmbiguityDiagnostic(ticketId: string, selector: string, count: number): string {
  return boundedFiveFieldDiagnostic({
    condition: "Linked-branch removal rejected before persistence.",
    source: `TicketStore.update ticket ${boundedDiagnosticValue(ticketId)} selector ${boundedDiagnosticValue(selector)}.`,
    reason: `Bare repository selector matched ${count} normalized records; removal is ambiguous.`,
    correction: "Retain one repository record or use an exact repo:branch selector.",
    resumeAction: "Retry only after the ticket has one unambiguous match or with the intended exact selector.",
  });
}

function linkedBranchPostconditionDiagnostic(ticketId: string, selector: string | undefined, cause: unknown, restored: boolean): string {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return boundedFiveFieldDiagnostic({
    condition: "Ticket update postcondition failed.",
    source: `TicketStore.update ticket ${boundedDiagnosticValue(ticketId)}${selector ? ` selector ${boundedDiagnosticValue(selector)}` : ""}.`,
    reason: `${boundedDiagnosticValue(reason)} Prior normalized snapshot ${restored ? "was restored and verified" : "could not be restored and verified"}.`,
    correction: "Reconcile disk-backed ticket storage and preserve the prior snapshot before retrying.",
    resumeAction: "Retry the complete update only after readback and restoration storage are healthy.",
  });
}

function boundedDiagnosticValue(value: string): string {
  const limit = 320;
  return value.length <= limit ? JSON.stringify(value) : `${JSON.stringify(value.slice(0, limit))}…`;
}

function boundedFiveFieldDiagnostic(fields: { condition: string; source: string; reason: string; correction: string; resumeAction: string }): string {
  const diagnostic = [
    `Condition: ${fields.condition}`,
    `Source: ${fields.source}`,
    `Reason: ${fields.reason}`,
    `Correction: ${fields.correction}`,
    `Resume Action: ${fields.resumeAction}`,
  ].join("\n");
  return diagnostic.slice(0, 2000);
}
