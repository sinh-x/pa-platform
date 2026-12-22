import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { getTicketsDir } from "../paths.js";
import { ACTIVE_STATUSES, STANDARD_DOC_REF_TYPES, TERMINAL_STATUSES } from "../tickets/types.js";
import { isCanonicalTicketId } from "../tickets/validate.js";
import { admitFields, admitTicket, textOf, type Admission, type AdmittedField, type FieldContext } from "./admission.js";
import { ActivityBudgetError, type ActivityBudget } from "./budget.js";
import type { ActivityEventRecord, ActivityTicketRecord } from "./day-view.js";
import { gapReason, isRecord, listNames, readLines, readRecord, realFolder, sourceTime } from "./line-reader.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import { activityKey, type CoverageReason } from "./model.js";

const LARGEST_TICKET = 1024 * 1024, LARGEST_AUDIT = 96 * 1024 * 1024;

/** A ticket's claim on a branch, as recorded. Nothing in it is proven yet. */
export interface BranchLink { ticket: string; repo: string; branch: string; materialized: boolean; base?: string; head?: string; linkedAt?: number }
export interface CommitLink { ticket: string; repo: string; sha: string; authoredAt?: number; linkedAt?: number }
/** `complete` is false when a ticket could not be read, so that a claim may be missing. */
export interface TicketLinks { branches: BranchLink[]; commits: CommitLink[]; complete: boolean }

export interface TicketRead {
  /** Every ticket resolved so far. */
  tickets(): ActivityTicketRecord[];
  links: TicketLinks;
  events: ActivityEventRecord[];
  reasons: Set<CoverageReason>;
  /** The admitted ticket that an ID leads to now. A moved ticket has a new ID.
   * A later caller brings its own budget, because time went on for this one. */
  resolve(id: string, budget?: ActivityBudget): ActivityTicketRecord | undefined;
  /** The ID to show for a ticket: its present one, or the same one when its record
   * cannot be read. Null when it now belongs to a project that is not admitted. */
  follow(id: string | null): string | null;
}

interface AuditLine { nativeId: string; index: number; at: number; ticket: string; actor: unknown; action: string; changes: Record<string, unknown> }

/** Read the day's entries from the ticket audit log, the records of the tickets
 * that the day needs, and the branch and commit links of all admitted tickets. */
export function readTickets(day: LocalDay, wanted: Iterable<string>, access: Omit<FieldContext, "project">, budget: ActivityBudget): TicketRead {
  const reasons = new Set<CoverageReason>(), found = new Map<string, ActivityTicketRecord | undefined>(), foreign = new Set<string>();
  let root: string;
  try { root = realFolder(getTicketsDir()); }
  catch (error) { return { tickets: () => [], links: { branches: [], commits: [], complete: false }, events: [], reasons: reasons.add(gapReason(error)), resolve: () => undefined, follow: id => id }; }

  const prefixes = new Set([...access.admission.projects.values()].map(project => project.prefix));
  const registered = (id: string) => isCanonicalTicketId(id) && prefixes.has(id.slice(0, id.lastIndexOf("-")));
  const resolve = (id: string, source = budget): ActivityTicketRecord | undefined => {
    if (!registered(id)) return undefined;
    if (!found.has(id)) found.set(id, load(id, source));
    return found.get(id);
  };
  const follow = (id: string | null) => id === null ? null : resolve(id)?.id ?? (registered(id) && !foreign.has(id) ? id : null);
  const load = (asked: string, source: ActivityBudget): ActivityTicketRecord | undefined => {
    let id = asked;
    try {
      let row = readRecord(join(root, `${id}.json`), LARGEST_TICKET, source);
      for (let moves = 0; row["_alias"] === true && moves < 4; moves++) {
        const next = row["movedTo"];
        // A move into a project that is not registered leaves nothing to show.
        if (typeof next !== "string" || !registered(next)) { foreign.add(asked); return undefined; }
        id = next;
        row = readRecord(join(root, `${id}.json`), LARGEST_TICKET, source);
      }
      if (row["id"] !== id || typeof row["project"] !== "string") { reasons.add("records-malformed"); return undefined; }
      const project = admitTicket(access.admission, { id, project: row["project"] });
      if (project === undefined) { foreign.add(asked); return undefined; }
      const fields = admitFields("ticket", row, { ...access, project });
      return { id, project, title: fields.title, status: textOf(fields.status), statusObservedAt: new Date(day.cutoff).toISOString() };
    } catch (error) {
      const reason = gapReason(error);
      reasons.add(reason === "source-missing" ? "ticket-record-missing" : reason);
      return undefined;
    }
  };

  const lines: AuditLine[] = [];
  for (const reason of readLines(join(root, "audit.jsonl"), LARGEST_AUDIT, budget, ({ row, bytes, offset, index }) => {
    const { ticket_id: ticket, action, actor, changes } = row;
    if (typeof ticket !== "string" || typeof action !== "string") { reasons.add("records-malformed"); return; }
    if (!registered(ticket)) return;
    const at = sourceTime(row["timestamp"]);
    if (at === undefined) { reasons.add("event-time-missing"); return; }
    if (!inLocalDay(day, at)) return;
    // The log only grows, so an entry keeps its position. The hash notices a log that was rewritten.
    const nativeId = `${offset}-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;
    lines.push({ nativeId, index, at, ticket, actor, action, changes: isRecord(changes) ? changes : {} });
  })) reasons.add(reason);

  const events = groupWrites(lines).flatMap(write => write.flatMap((line): ActivityEventRecord[] => {
    const change = describe(line, write), ticket = change && resolve(line.ticket);
    if (!ticket) return [];
    const { actor } = admitFields("ticket-change", { actor: line.actor }, { ...access, project: ticket.project });
    const repo = change.repo === undefined ? undefined : access.admission.projects.get(change.repo)?.key;
    return [{
      key: activityKey("ticket", line.nativeId), source: "ticket", nativeId: line.nativeId, sourceOrder: line.index,
      kind: change.delivery ? "delivery" : "ticket-changed", occurredAt: new Date(line.at).toISOString(), observedAt: null, confidence: "recorded",
      project: ticket.project, ticketId: ticket.id, repo: repo === ticket.project ? repo : null, action: change.action, actor,
      detail: change.detail ? { state: "available", value: change.detail } : { state: "not-recorded" } satisfies AdmittedField,
    }];
  }));
  for (const id of wanted) resolve(id);
  const tickets = () => [...new Map([...found.values()].flatMap(ticket => ticket ? [[ticket.id, ticket] as const] : [])).values()].sort((a, b) => a.id < b.id ? -1 : 1);
  return { tickets, links: readLinks(root, registered, access.admission, budget, reasons), events, reasons, resolve, follow };
}

/** Collect what every admitted ticket says about branches and commits. A claim
 * competes with others whatever the day, so no ticket can be skipped. */
function readLinks(root: string, registered: (id: string) => boolean, admission: Admission, budget: ActivityBudget, reasons: Set<CoverageReason>): TicketLinks {
  const links: TicketLinks = { branches: [], commits: [], complete: true };
  const missed = (reason: CoverageReason) => { links.complete = false; reasons.add(reason); };
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  let names: string[] = [];
  try { names = listNames(root, budget); } catch (error) { missed(gapReason(error)); }
  for (const name of names) {
    const ticket = basename(name, ".json");
    if (!name.endsWith(".json") || !registered(ticket)) continue;
    try {
      const row = readRecord(join(root, name), LARGEST_TICKET, budget);
      if (row["_alias"] === true) continue; // The ticket that it moved to has the links.
      if (row["id"] !== ticket || typeof row["project"] !== "string") { missed("records-malformed"); continue; }
      if (admitTicket(admission, { id: ticket, project: row["project"] }) === undefined) continue;
      for (const field of ["linkedBranches", "linkedCommits"] as const) {
        const entries = row[field] ?? [];
        if (!Array.isArray(entries)) { missed("records-malformed"); continue; }
        for (const entry of entries as unknown[]) {
          const link = isRecord(entry) ? entry : {}, project = text(link["repo"]), branch = text(link["branch"]), sha = text(link["sha"]);
          if (project === undefined || (field === "linkedBranches" ? branch : sha) === undefined) { missed("records-malformed"); continue; }
          const repo = admission.projects.get(project)?.key, linkedAt = sourceTime(link["linkedAt"]);
          if (repo === undefined) continue;
          if (field === "linkedCommits") links.commits.push({ ticket, repo, sha: sha!.toLowerCase(), authoredAt: sourceTime(link["timestamp"]), linkedAt });
          else {
            // Older records have no state, and only one ID.
            const head = text(link["headSha"]) ?? sha, state = link["state"];
            links.branches.push({ ticket, repo, branch: branch!, materialized: state === "materialized" || (state !== "planned" && head !== undefined), base: text(link["baseSha"]), head, linkedAt });
          }
        }
      }
    } catch (error) {
      missed(gapReason(error));
      if (error instanceof ActivityBudgetError) break;
    }
  }
  return links;
}

/** One change can write several neighbouring entries, such as a linked branch
 * and the update that stored it. They share a ticket and an actor, and are
 * stamped one after the other. */
function groupWrites(lines: readonly AuditLine[]): AuditLine[][] {
  const writes: AuditLine[][] = [];
  for (const line of lines) {
    const write = writes.at(-1), last = write?.at(-1);
    if (last && last.index + 1 === line.index && last.ticket === line.ticket && last.actor === line.actor && Math.abs(line.at - last.at) <= 1000) write!.push(line);
    else writes.push([line]);
  }
  return writes;
}

// ---- Wording. Only fixed text and known values, never the recorded prose. ----

interface Change { action: string; detail?: string; delivery?: true; repo?: string }

/** Fields that a more specific entry in the same write can describe. */
const COMPANIONS: Record<string, string> = {
  branch_link_added: "linkedBranches", branch_link_removed: "linkedBranches", commit_link_added: "linkedCommits", commit_link_removed: "linkedCommits",
  deleted: "status", archived: "tags", unarchived: "tags",
};
const FIELD_NAMES: Record<string, string> = {
  title: "title", summary: "summary", description: "description", priority: "priority", type: "type", assignee: "assignee", estimate: "estimate", from: "sender", to: "recipient",
  tags: "tags", blockedBy: "blockers", doc_refs: "documents", doc_ref: "documents", linkedBranches: "linked branches", linkedCommits: "linked commits",
  comments: "comments", comment: "comments", subTickets: "sub-tickets", subTicket: "sub-tickets",
};
const STATUSES: readonly unknown[] = [...ACTIVE_STATUSES, ...TERMINAL_STATUSES];

const pair = (value: unknown): [unknown, unknown] => Array.isArray(value) ? [value[0] ?? null, value[1] ?? null] : [null, null];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Undefined when the entry repeats another one or changes nothing that a reader can use. */
function describe(line: AuditLine, write: readonly AuditLine[]): Change | undefined {
  const { changes } = line;
  switch (line.action) {
    case "created": return { action: "movedFrom" in changes ? "ticket moved" : "ticket created" };
    case "commented": return { action: "comment added" };
    case "attached": case "doc_ref_added": case "doc_ref_removed": return documents(changes) ?? { action: line.action === "doc_ref_removed" ? "document removed" : "document attached", delivery: true };
    case "branch_link_added": {
      const [before, after] = pair(changes["branch"]);
      return same(before, after) ? undefined : { action: before === null ? "branch linked" : "branch link updated" };
    }
    case "branch_link_removed": return { action: "branch link removed" };
    case "commit_link_added": {
      const [before, after] = pair(changes["commit"]), commit = isRecord(after) ? after : {}, { sha, repo } = commit;
      return { action: before === null ? "commit link recorded" : "commit link updated", delivery: true, ...(typeof repo === "string" ? { repo } : {}),
        detail: `Reported link${typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) ? ` to commit ${sha.slice(0, 10)}` : ""}. It does not show that the commit was merged.` };
    }
    case "commit_link_removed": return { action: "commit link removed", delivery: true };
    case "deleted": return { action: "hard" in changes ? "ticket deleted" : "ticket cancelled" };
    case "archived": return { action: "ticket archived" };
    case "unarchived": return { action: "ticket restored from the archive" };
    case "updated": return update(changes, new Set(write.flatMap(other => {
      const field = COMPANIONS[other.action];
      // A status or tag change of its own can stand next to that entry. It has other values.
      return field === undefined || (Object.hasOwn(other.changes, field) && !same(other.changes[field], changes[field])) ? [] : [field];
    })));
    default: return { action: "ticket changed" };
  }
}

function update(changes: Record<string, unknown>, described: ReadonlySet<string | undefined>): Change | undefined {
  // A moved ticket is described by the entry that created its new ID.
  if ("movedTo" in changes) return undefined;
  const fields = Object.keys(changes).filter(field => (field === "status" || Object.hasOwn(FIELD_NAMES, field)) && !described.has(field) && !same(...pair(changes[field])));
  const names = (left: string[]) => [...new Set(left.map(field => FIELD_NAMES[field]!))].sort().join(", ");
  const also = (main: string) => { const left = names(fields.filter(field => field !== main)); return left ? ` Also changed: ${left}.` : ""; };
  const [first] = fields;
  if (first === undefined) return undefined;
  if (fields.includes("status")) {
    const [before, after] = pair(changes["status"]);
    return { action: "status changed", detail: `${STATUSES.includes(before) && STATUSES.includes(after) ? `From ${String(before)} to ${String(after)}.` : "The new status is not a known one."}${also("status")}` };
  }
  const main = ["doc_refs", "doc_ref"].find(field => fields.includes(field)), change = main && documents(changes);
  if (change) return { ...change, detail: `${change.detail ?? ""}${also(main)}`.trim() };
  if (fields.length === 1) {
    const [before, after] = pair(changes[first]);
    if (first === "comment") return { action: "comment edited" };
    if (first === "comments") return { action: Number(after) < Number(before) ? "comment removed" : "comment added" };
    if (first === "subTickets") return { action: "sub-ticket added" };
    if (first === "subTicket") return { action: "sub-ticket changed" };
  }
  return { action: "details changed", detail: `Changed: ${names(fields)}.` };
}

/** Say what happened to the documents of a ticket: one reference, or the lists before and after. */
function documents(changes: Record<string, unknown>): Change | undefined {
  const lists = "doc_refs" in changes, [before, after] = pair(changes[lists ? "doc_refs" : "doc_ref"]).map(value => (lists ? Array.isArray(value) ? value : [] : [value]).filter(isRecord)) as [Record<string, unknown>[], Record<string, unknown>[]];
  const without = (items: typeof before, others: typeof before) => items.filter(item => !others.some(other => other["path"] === item["path"]));
  const added = without(after, before), removed = without(before, after);
  if (!added.length && !removed.length) return same(before, after) ? undefined : { action: "document link changed", delivery: true };
  const types = [...new Set((added.length ? added : removed).map(item => item["type"]).filter(type => STANDARD_DOC_REF_TYPES.includes(type as string)))];
  return { action: !removed.length ? "document attached" : !added.length ? "document removed" : "document link changed", delivery: true, ...(types.length ? { detail: `Document type: ${types.join(", ")}.` } : {}) };
}
