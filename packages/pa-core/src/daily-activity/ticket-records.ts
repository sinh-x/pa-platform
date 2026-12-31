import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getTicketsDir } from "../paths.js";
import { ACTIVE_STATUSES, STANDARD_DOC_REF_TYPES, TERMINAL_STATUSES } from "../tickets/types.js";
import { isCanonicalTicketId } from "../tickets/validate.js";
import { admitFields, admitTicket, textOf, type Admission, type AdmittedField, type FieldContext } from "./admission.js";
import { ActivityBudgetError, type ActivityBudget } from "./budget.js";
import type { ActivityEventRecord, ActivityTicketRecord } from "./day-view.js";
import { gapReason, isRecord, listNames, readLines, readRecord, realFolder, sourceTime } from "./line-reader.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import { activityKey, type CoverageReason } from "./model.js";

const LARGEST_TICKET = 1024 * 1024, LARGEST_AUDIT = 96 * 1024 * 1024, ONE_WRITE_MS = 1000;

/** A ticket's claim on a branch, as recorded. Nothing in it is proven yet. */
export interface BranchLink { ticket: string; repo: string; branch: string; materialized: boolean; base?: string; head?: string; linkedAt?: number }
export interface CommitLink { ticket: string; repo: string; sha: string; authoredAt?: number; linkedAt?: number }
/** `complete` is false when a ticket could not be read, so that a claim may be missing. */
export interface TicketLinks { branches: BranchLink[]; commits: CommitLink[]; complete: boolean }

export interface CompactTicketActivity {
  id: string;
  created: boolean;
  comment: boolean;
  change: boolean;
  done: boolean;
  earlier?: Omit<CompactTicketActivity, "id" | "earlier">;
}

export interface TicketRead {
  /** Every ticket resolved so far. */
  tickets(): ActivityTicketRecord[];
  links: TicketLinks;
  events: ActivityEventRecord[];
  compactActivity?: CompactTicketActivity[];
  /** A failed ticket file is not a failed audit. Candidates from other
   * days must not change the coverage of this day merely by being read. */
  recordGaps?: ReadonlySet<string>;
  reasons: Set<CoverageReason>;
  /** The admitted ticket that an ID leads to now. A moved ticket has a new ID.
   * A later caller brings its own budget, because time went on for this one. */
  resolve(id: string, budget?: ActivityBudget): ActivityTicketRecord | undefined;
  /** The ID to show for a ticket: its present one, or the same one when its record
   * cannot be read. Null when it now belongs to a project that is not admitted. */
  follow(id: string | null): string | null;
  denied(id: string): boolean;
}

interface AuditLine { nativeId: string; index: number; at: number; ticket: string; actor: unknown; action: string; changes: Record<string, unknown> }
interface MoveEvidence {
  from: string;
  to: string;
  side: "source" | "destination";
}

function compactMove(ticket: string, action: string, changes: Record<string, unknown>, admission: Admission): MoveEvidence | undefined {
  let [from, to] = pair(action === "updated" ? changes["movedTo"] : action === "created" ? changes["movedFrom"] : undefined);
  if (action === "moved") {
    const before = changes["from"], after = changes["to"];
    if (!isRecord(before) || !isRecord(after) || typeof before["id"] !== "string" || typeof after["id"] !== "string" ||
        typeof before["project"] !== "string" || typeof after["project"] !== "string" ||
        !admitTicket(admission, { id: before["id"], project: before["project"] }) ||
        !admitTicket(admission, { id: after["id"], project: after["project"] })) return;
    from = before["id"];
    to = after["id"];
  }
  if (!isCanonicalTicketId(from) || !isCanonicalTicketId(to) || from === to) return;
  if (ticket === from && action !== "created") return { from, to, side: "source" };
  if (ticket === to && action !== "updated") return { from, to, side: "destination" };
}

/** Read the day's entries from the ticket audit log, the records of the tickets
 * that the day needs, and the branch and commit links of all admitted tickets. */
export function readTickets(day: LocalDay, wanted: Iterable<string>, access: Omit<FieldContext, "project">, budget: ActivityBudget,
  mode: "activity" | "compact" | "saved-ids" = "activity", earlierCutoff?: number): TicketRead {
  const compact = mode !== "activity";
  const reasons = new Set<CoverageReason>(), found = new Map<string, ActivityTicketRecord | undefined>(), foreign = new Set<string>();
  let root: string;
  try { root = realFolder(getTicketsDir()); }
  catch (error) {
    return { tickets: () => [], links: { branches: [], commits: [], complete: false }, events: [],
      reasons: reasons.add(gapReason(error)), resolve: () => undefined, follow: id => id, denied: () => false };
  }

  const prefixes = new Set([...access.admission.projects.values()].map(project => project.prefix));
  const registered = (id: string) => isCanonicalTicketId(id) && prefixes.has(id.slice(0, id.lastIndexOf("-")));
  const moves = new Map<string, { from: string; to: string; source?: number; destination?: number; conflict?: boolean }>();
  let moveAuditComplete: boolean | undefined;
  const recordMove = (move: MoveEvidence, at: number) => {
    if (!registered(move.from) || !registered(move.to)) return;
    const entry = moves.get(move.from) ?? { from: move.from, to: move.to };
    if (entry.to !== move.to || (entry[move.side] !== undefined && entry[move.side] !== at)) entry.conflict = true;
    entry[move.side] = at;
    moves.set(move.from, entry);
  };
  const moveVerified = (from: string, to: string, source: ActivityBudget) => {
    if (moveAuditComplete === undefined) {
      const gaps = readLines(join(root, "audit.jsonl"), LARGEST_AUDIT, source, ({ row }) => {
        const { action, ticket_id, changes } = row;
        if (typeof action !== "string" || typeof ticket_id !== "string" || !isRecord(changes)) return;
        const move = compactMove(ticket_id, action, changes, access.admission), at = sourceTime(row["timestamp"]);
        if (move && at !== undefined) recordMove(move, at);
      });
      moveAuditComplete = gaps.length === 0;
      for (const gap of gaps) reasons.add(gap);
    }
    const entry = moves.get(from);
    return moveAuditComplete && entry?.to === to && !entry.conflict &&
      entry.source !== undefined && entry.destination !== undefined &&
      entry.destination >= entry.source && entry.destination - entry.source <= ONE_WRITE_MS;
  };
  const resolve = (id: string, source = budget): ActivityTicketRecord | undefined => {
    if (!registered(id)) return undefined;
    if (!found.has(id)) found.set(id, load(id, source));
    return found.get(id);
  };
  const follow = (id: string | null) => id === null ? null : resolve(id)?.id ?? (registered(id) && !foreign.has(id) ? id : null);
  const denied = (id: string) => foreign.has(id) || (isCanonicalTicketId(id) && !registered(id));
  const recordGaps = new Set<string>();
  const load = (asked: string, source: ActivityBudget): ActivityTicketRecord | undefined => {
    const gap = (reason: CoverageReason) => {
      if (mode === "compact" && !reason.startsWith("budget-")) recordGaps.add(asked);
      else reasons.add(reason);
      return undefined;
    };
    let id = asked;
    try {
      let row = readRecord(join(root, `${id}.json`), LARGEST_TICKET, source);
      const visited = new Set<string>();
      for (let count = 0; row["_alias"] === true && count < 4; count++) {
        const next = row["movedTo"];
        // A move into a project that is not registered leaves nothing to show.
        if (typeof next !== "string" || !registered(next)) { foreign.add(asked); return undefined; }
        if (compact && (visited.has(next) || !moveVerified(id, next, source))) {
          return gap("records-malformed");
        }
        visited.add(id);
        id = next;
        row = readRecord(join(root, `${id}.json`), LARGEST_TICKET, source);
      }
      if (row["_alias"] === true || row["id"] !== id || typeof row["project"] !== "string") return gap("records-malformed");
      const project = admitTicket(access.admission, { id, project: row["project"] });
      if (project === undefined) { foreign.add(asked); return undefined; }
      const fields = admitFields("ticket", row, { ...access, project });
      return { id, project, title: fields.title, status: textOf(fields.status), statusObservedAt: new Date(day.cutoff).toISOString() };
    } catch (error) {
      const reason = gapReason(error);
      return gap(reason === "source-missing" ? "ticket-record-missing" : reason);
    }
  };

  const tickets = () => [...new Map([...found.values()].flatMap(ticket => ticket ? [[ticket.id, ticket] as const] : [])).values()].sort((a, b) => a.id < b.id ? -1 : 1);
  if (mode === "saved-ids") {
    for (const id of wanted) resolve(id);
    return { tickets, links: { branches: [], commits: [], complete: false }, events: [], reasons, resolve, follow, denied };
  }

  const lines: AuditLine[] = [], begun = new Map<string, number>();
  for (const reason of readLines(join(root, "audit.jsonl"), LARGEST_AUDIT, budget, ({ row, bytes, offset, index }) => {
    const { ticket_id: ticket, action, actor, changes } = row;
    if (typeof ticket !== "string" || typeof action !== "string") { reasons.add("records-malformed"); return; }
    const at = sourceTime(row["timestamp"]);
    const branch = !compact && action === "branch_link_added" ? begins(changes, access.admission) : undefined;
    if (branch !== undefined) begun.set(branch, Math.max(begun.get(branch) ?? -Infinity, at ?? Infinity));
    if (!registered(ticket)) return;
    if (at === undefined) { reasons.add("event-time-missing"); return; }
    if (compact && isRecord(changes)) {
      const move = compactMove(ticket, action, changes, access.admission);
      if (move) recordMove(move, at);
    }
    // Keep the entries just outside the day, so that a write across midnight stays one change.
    if (at < day.start - ONE_WRITE_MS || at >= day.end + ONE_WRITE_MS) return;
    // The log only grows, so an entry keeps its position. The hash notices a log that was rewritten.
    const nativeId = `${offset}-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;
    lines.push({ nativeId, index, at, ticket, actor, action, changes: isRecord(changes) ? changes : {} });
  })) reasons.add(reason);
  const dated = !reasons.size;
  moveAuditComplete = dated;
  const compactActivity = new Map<string, CompactTicketActivity>();

  const events = groupWrites(lines).flatMap(write => write.flatMap((line): ActivityEventRecord[] => {
    if (!inLocalDay(day, line.at)) return [];
    if (compact) {
      const move = compactMove(line.ticket, line.action, line.changes, access.admission);
      if (move && !moveVerified(move.from, move.to, budget)) { reasons.add("records-malformed"); return []; }
      if (!move && (line.action === "moved" || Object.hasOwn(line.changes, "movedFrom") || Object.hasOwn(line.changes, "movedTo"))) {
        reasons.add("records-malformed");
        return [];
      }
      if (move?.side === "source") return [];
      const activity = move ? { created: false, comment: false, change: true, done: false } : compactWork(line, write, access.admission, reasons);
      if (!activity) return [];
      const ticket = resolve(line.ticket);
      if (!ticket) {
        if (recordGaps.has(line.ticket)) reasons.add("ticket-record-missing");
        return [];
      }
      const previous = compactActivity.get(ticket.id);
      const merged = {
        id: ticket.id, ...mergeCompactFlags(activity, previous),
        earlier: previous?.earlier,
      };
      if (earlierCutoff !== undefined && line.at < earlierCutoff) merged.earlier = mergeCompactFlags(activity, previous?.earlier);
      compactActivity.set(ticket.id, merged);
      return [];
    }
    const change = describe(line, write, access.admission), ticket = change && resolve(line.ticket);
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
  if (compact) {
    return { tickets, links: { branches: [], commits: [], complete: false }, events, reasons, resolve, follow, denied,
      recordGaps, compactActivity: [...compactActivity.values()] };
  }
  return { tickets, links: readLinks(root, registered, access.admission, budget, reasons, dated ? begun : undefined),
    events, reasons, resolve, follow, denied };
}

type CompactFlags = Omit<CompactTicketActivity, "id" | "earlier">;

function mergeCompactFlags(activity: CompactFlags, previous?: CompactFlags): CompactFlags {
  return {
    created: activity.created || !!previous?.created, done: activity.done || !!previous?.done,
    comment: activity.comment || !!previous?.comment, change: activity.change || !!previous?.change,
  };
}

function compactWork(line: AuditLine, write: readonly AuditLine[], admission: Admission,
  reasons: Set<CoverageReason>): CompactFlags | undefined {
  const { action, changes } = line;
  if (action === "archived" || action === "unarchived") return;
  if (action === "created") return { created: true, change: false, comment: false, done: false };
  const change = { created: false, comment: false, change: true, done: false };
  if (action === "commented") {
    return same(...pair(changes["comments"])) ? undefined : { created: false, change: false, comment: true, done: false };
  }
  if (action === "updated" && write.some(entry => entry.action === "created" &&
      !Object.hasOwn(entry.changes, "movedFrom") && Object.keys(changes).length > 0 &&
      Object.keys(changes).every(key => Object.hasOwn(entry.changes, key) && same(changes[key], entry.changes[key])))) return;
  const meaningful = { ...changes };
  // A repeated link can restamp both the single entry and the companion
  // ticket update. Keep changes to the actual reference or its metadata.
  const withoutLinkStamp = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutLinkStamp);
    if (!isRecord(value)) return value;
    const { linkedAt, linkedBy, ...content } = value;
    return content;
  };
  for (const field of ["commit", "branch", "linkedCommits", "linkedBranches"]) {
    if (!Object.hasOwn(changes, field)) continue;
    const [before, after] = pair(changes[field]);
    if (!isDeepStrictEqual(withoutLinkStamp(before), withoutLinkStamp(after))) continue;
    if ((field === "commit" && action === "commit_link_added") ||
        (field === "branch" && action === "branch_link_added")) return;
    if (action === "updated") delete meaningful[field];
  }
  if (action === "comment_edited" || action === "comment_deleted") {
    const [before, after] = pair(changes["comment"]);
    const key = changes["commentId"];
    if (typeof key === "string" && key.length > 0 && key.length <= 128) {
      if (action === "comment_deleted" && before === key && after === null) return change;
      if (action === "comment_edited" && isRecord(before) && isRecord(after) && before["id"] === key && after["id"] === key) {
        return same(before["content"], after["content"]) ? undefined : change;
      }
    }
    reasons.add("records-malformed");
    return;
  }
  if (action === "doc_ref_updated") {
    const [before, after] = pair(changes["doc_ref"]);
    if (!isRecord(before) || !isRecord(after) || typeof before["path"] !== "string" || typeof after["path"] !== "string") {
      reasons.add("records-malformed");
      return;
    }
    if (["path", "type", "role", "primary"].some(field => !same(before[field], after[field]))) return change;
    return;
  }
  if (!["updated", "attached", "doc_ref_added", "doc_ref_removed", "branch_link_added", "branch_link_removed",
    "commit_link_added", "commit_link_removed", "deleted"].includes(action)) {
    reasons.add("records-malformed");
    return;
  }
  const [olderTags, newerTags] = pair(changes["tags"]);
  if (Array.isArray(olderTags) && Array.isArray(newerTags) &&
      same(olderTags.filter(tag => tag !== "archived"), newerTags.filter(tag => tag !== "archived")))
    delete meaningful["tags"];
  for (const field of ["doc_refs", "doc_ref"]) {
    if (!Object.hasOwn(changes, field)) continue;
    const [before, after] = pair(changes[field]);
    const stripRestamp = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stripRestamp);
      if (!isRecord(value)) return value;
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "addedAt" && key !== "addedBy"));
    };
    if (same(stripRestamp(before), stripRestamp(after))) {
      if (action !== "updated") return;
      delete meaningful[field];
    }
  }
  const result = describe({ ...line, changes: meaningful }, write, admission);
  if (!result) return;
  const [before, after] = pair(changes["status"]);
  const done = action === "updated" && before !== after && STATUSES.includes(before) && after === "done";
  return { ...change, done };
}

const branchKey = (repo: string, branch: string) => `${repo}:${branch}`;

/** The branch that a change turned from a plan into a real link. The ticket keeps
 * the time of the plan, so only this entry shows when the link really began. */
function begins(changes: unknown, admission: Admission): string | undefined {
  const [before, after] = pair(isRecord(changes) ? changes["branch"] : undefined);
  if (!isRecord(before) || !isRecord(after) || before["state"] !== "planned" || after["state"] !== "materialized" || typeof after["repo"] !== "string" || typeof after["branch"] !== "string") return undefined;
  const repo = admission.projects.get(after["repo"])?.key;
  return repo === undefined ? undefined : branchKey(repo, after["branch"]);
}

/** Collect what every admitted ticket says about branches and commits. A claim
 * competes with others whatever the day, so no ticket can be skipped. Without a
 * whole audit log, `begun` is absent and nobody knows when a link began. */
function readLinks(root: string, registered: (id: string) => boolean, admission: Admission, budget: ActivityBudget, reasons: Set<CoverageReason>, begun?: ReadonlyMap<string, number>): TicketLinks {
  const links: TicketLinks = { branches: [], commits: [], complete: begun !== undefined };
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
            links.branches.push({ ticket, repo, branch: branch!, materialized: state === "materialized" || (state !== "planned" && head !== undefined), base: text(link["baseSha"]), head, linkedAt: linkedAt === undefined ? undefined : Math.max(linkedAt, begun?.get(branchKey(repo, branch!)) ?? linkedAt) });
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
    if (last && last.index + 1 === line.index && last.ticket === line.ticket && last.actor === line.actor && Math.abs(line.at - last.at) <= ONE_WRITE_MS) write!.push(line);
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
function describe(line: AuditLine, write: readonly AuditLine[], admission: Admission): Change | undefined {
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
      const [before, after] = pair(changes["commit"]), commit = isRecord(after) ? after : {}, { sha, repo } = commit, admitted = typeof repo === "string" && admission.projects.has(repo);
      return { action: before === null ? "commit link recorded" : "commit link updated", delivery: true, ...(typeof repo === "string" ? { repo } : {}),
        detail: `Reported link${admitted && typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) ? ` to commit ${sha.slice(0, 10)}` : ""}. It does not show that the commit was merged.` };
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
