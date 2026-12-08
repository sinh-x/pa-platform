import { createHash, randomUUID } from "node:crypto";
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDashboardBranchName, isDashboardProjectKey, readDashboardConfig, screenDashboardBranchName, type DashboardObservation } from "../dashboard-projects.js";
import { getTicketsDir } from "../paths.js";
import { OBJECTIVE_TEXT_LIMIT, projectDashboardText, screenDashboardTicketProse, screenSessionObjective } from "../registry/session-objectives.js";
import { findSensitiveMatch, loadSensitivePatterns, type SensitivePatternSet } from "../sensitive-patterns.js";
import { maskSecrets } from "../activity/index.js";
import { parseReviewEvidenceJson, readReviewEvidenceFile } from "../validation/review-contract.js";
import { compareTicketIds } from "./board.js";
import { ACTIVE_STATUSES, STANDARD_DOC_REF_TYPES, TERMINAL_STATUSES, type TicketPriority, type TicketStatus } from "./types.js";
import { isCanonicalTicketId } from "./validate.js";

const STATUSES = [...ACTIVE_STATUSES, ...TERMINAL_STATUSES];
const ACTIVE = new Set(ACTIVE_STATUSES);
export const DASHBOARD_TICKET_LIMITS = Object.freeze({ entries: 16_384, files: 8_192, fileBytes: 1024 * 1024,
  totalBytes: 32 * 1024 * 1024, deadlineMs: 2_000, blockers: 64, pageSize: 32 });
type TicketReadReason = "ticket-store-unavailable" | "ticket-store-changed" | "ticket-read-limit" | "ticket-record-unavailable";
export interface DashboardTicketCard {
  id: string; project: string; status: TicketStatus;
  title: string | null; priority: TicketPriority | null; assignee: string | null; createdAt: string | null;
  blockersComplete: boolean;
  blockers: Array<{ id: string; disposition: "outstanding" | "closed" | "unverified" }>;
}
export type DashboardTicketGroup = "active" | "closed";
export interface DashboardTicketCursor { revision: string; project: string; offset: number; group?: DashboardTicketGroup }
export interface DashboardTicketTotals { outstanding: number; stages: Record<TicketStatus, number> }
export interface DashboardTicketAttention {
  count: number | null;
  observed: Array<{ id: string; title: string | null; blocker: string }>;
}
const ATTENTION_LIMIT = 3;
export interface DashboardTicketSlice {
  revision: string; rows: DashboardTicketCard[]; totals: DashboardTicketTotals | null; next: DashboardTicketCursor | null;
  observedStages: DashboardTicketTotals["stages"]; pageSize: number;
}
/** Held only in memory; methods close over the sanitized revision, not record bytes. */
export interface DashboardTicketRevision {
  revision: string;
  totals(project: string): DashboardTicketTotals | null;
  observedOutstanding(project: string): number;
  attention(project: string): DashboardTicketAttention;
  page(project: string, cursor?: DashboardTicketCursor, group?: DashboardTicketGroup): DashboardTicketSlice | null;
}

type Identity = ReturnType<typeof identity>;
function identity(path: string) {
  const info = lstatSync(path, { bigint: true });
  return { info, version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
}
type DisplayPolicy = SensitivePatternSet | "local-project" | undefined;
function assignee(value: unknown, policy: DisplayPolicy) {
  if (!policy || typeof value !== "string" || !/^[a-zA-Z0-9_.-]{1,64}(?:\/[a-zA-Z0-9_.-]{1,64})?$/.test(value)) return null;
  if (policy === "local-project") return value;
  const patterns = policy;
  try {
    return maskSecrets(value) === value && !findSensitiveMatch("content", value, patterns)
      && value.split("/").every(part => screenSessionObjective(part, patterns).state === "available") ? value : null;
  } catch { return null; }
}
function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return null;
  // Date.parse normalizes impossible calendar dates; check the source day first.
  const day = new Date(value.slice(0, 10) + "T00:00:00Z");
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value.slice(0, 10) || value.slice(11, 13) === "24") return null;
  const iso = new Date(ms).toISOString();
  return iso.length === 24 ? iso : null;
}
function created(value: unknown, asOf: number): string | null {
  const iso = timestamp(value);
  return iso && Date.parse(iso) <= asOf ? iso : null;
}
function priority(value: unknown): TicketPriority | null {
  return value === "critical" || value === "high" || value === "medium" || value === "low" ? value : null;
}
function projectCard(id: string, raw: Record<string, unknown>, policy: DisplayPolicy, asOf: number): DashboardTicketCard {
  if (raw.id !== id || !isDashboardProjectKey(raw.project) || !STATUSES.includes(raw.status as TicketStatus)) throw new Error();
  const status = raw.status as TicketStatus;
  const title = policy === "local-project" ? projectDashboardText(raw.title)
    : policy ? screenDashboardTicketProse(raw.title, policy) : null;
  const blockerIds = raw.blockedBy === undefined ? [] : raw.blockedBy;
  const bounded = Array.isArray(blockerIds) ? blockerIds.slice(0, DASHBOARD_TICKET_LIMITS.blockers) : [];
  const exact = bounded.filter(isCanonicalTicketId);
  return { id, project: raw.project, status,
    title: title?.state === "available" ? title.preview : null,
    priority: priority(raw.priority), assignee: assignee(raw.assignee, policy), createdAt: created(raw.createdAt, asOf),
    blockersComplete: Array.isArray(blockerIds) && exact.length === blockerIds.length,
    blockers: [...new Set(exact)].sort(compareTicketIds).map(id => ({ id, disposition: "unverified" })) };
}

/** An exact existing record only: no aliases, project scan or store creation.
 * The opaque revision is for server-side rechecks, never browser exposure. */
export function readDashboardTicketIdentity(project: string, id: string, dir = getTicketsDir()): string | null {
  if (!isDashboardProjectKey(project) || !isCanonicalTicketId(id)) return null;
  try {
    const root = resolve(dir), path = join(root, `${id}.json`);
    const store = identity(root), record = identity(path);
    if (!store.info.isDirectory() || realpathSync(root) !== root || !record.info.isFile() || record.info.nlink !== 1n
      || record.info.size > DASHBOARD_TICKET_LIMITS.fileBytes) return null;
    const bytes = readReviewEvidenceFile(path, Number(record.info.size), "dashboard-ticket-identity");
    const raw = parseReviewEvidenceJson(bytes, "dashboard-ticket-identity") as Record<string, unknown> | null;
    if (!raw || raw.id !== id || raw.project !== project || Object.hasOwn(raw, "_alias") || !STATUSES.includes(raw.status as TicketStatus)
      || identity(path).version !== record.version || identity(root).version !== store.version) return null;
    return `${store.version}:${record.version}:${createHash("sha256").update(bytes).digest("hex")}`;
  } catch { return null; }
}

const DETAIL_LIMITS = { entries: 12, totalBytes: 8 * 1024 * 1024, responseBytes: 192 * 1024 } as const;
type DetailText = { state: "available"; text: string; truncated: boolean } | { state: "withheld" | "not-recorded" | "unavailable" };
function text(value: unknown, policy: DisplayPolicy): DetailText {
  if (value == null || value === "") return { state: "not-recorded" };
  if (!policy) return { state: "unavailable" };
  if (policy === "local-project") {
    const checked = projectDashboardText(value, true);
    return checked.state === "available" ? { state: "available", text: checked.text, truncated: checked.truncated }
      : { state: checked.reason === "not-recorded" ? "not-recorded" : "unavailable" };
  }
  const checked = screenDashboardTicketProse(value, policy);
  if (checked.state !== "available") return { state: checked.state === "unavailable" && checked.reason === "not-recorded" ? "not-recorded" : checked.state };
  // Preserve the admitted plain text; only the existing display bound clips it.
  const original = value as string;
  const admitted = original.slice(0, OBJECTIVE_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/u, "");
  return { state: "available", text: admitted, truncated: original.length > admitted.length };
}
function oneOf<T extends string>(value: unknown, choices: readonly T[]): T | null {
  return choices.includes(value as T) ? value as T : null;
}
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function collection<T>(input: unknown, project: (value: unknown) => T | null) {
  if (input === undefined) return { state: "not-recorded" as const, items: [] as T[] };
  if (!Array.isArray(input)) return { state: "unavailable" as const, items: [] as T[] };
  const items = input.slice(0, DETAIL_LIMITS.entries).map(project).filter((item): item is NonNullable<T> => item !== null);
  return { state: items.length === input.length ? "complete" as const : "partial" as const, items };
}
const estimate = (value: unknown) => oneOf(value, ["XS", "S", "M", "L", "XL"]);
function branchLabel(value: unknown, policy: DisplayPolicy): string | null {
  // Only a simple ref or an established branch category, never arbitrary path fragments.
  if (typeof value !== "string" || !/^(?:(?:feature|hotfix|release|fix)\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value)) return null;
  return (policy === "local-project" ? isDashboardBranchName(value) : policy && screenDashboardBranchName(value, policy)) ? value : null;
}
function detailFields(raw: Record<string, unknown>, card: DashboardTicketCard, policy: DisplayPolicy) {
  const prose = (value: unknown) => text(value, policy);
  const actor = (value: unknown) => assignee(value, policy);
  const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value.slice(0, 12) : null;
  return { ...card, title: prose(raw.title), summary: prose(raw.summary), description: prose(raw.description),
    type: oneOf(raw.type, ["feature", "bug", "task", "review-request", "work-report", "fyi", "idea", "question"]),
    estimate: estimate(raw.estimate), from: actor(raw.from), to: actor(raw.to),
    updatedAt: timestamp(raw.updatedAt), resolvedAt: timestamp(raw.resolvedAt), tags: collection(raw.tags, prose),
    subtickets: collection(raw.subTickets, value => {
      const item = record(value), id = item?.id;
      if (!item || typeof id !== "string" || !id.startsWith(card.id + "-ST-") || !/^\d{1,12}$/.test(id.slice(card.id.length + 4))) return null;
      return { id, title: prose(item.title), summary: prose(item.summary), status: oneOf(item.status, ["open", "in-progress", "done"]),
        assignee: actor(item.assignee), priority: priority(item.priority), estimate: estimate(item.estimate),
        createdAt: timestamp(item.createdAt), updatedAt: timestamp(item.updatedAt) };
    }), comments: collection(raw.comments, value => {
      const item = record(value);
      return item && { author: actor(item.author), content: prose(item.content), timestamp: timestamp(item.timestamp), editedAt: timestamp(item.editedAt) };
    }), attachments: collection(raw.doc_refs, value => {
      const item = record(value);
      return item && { title: prose(item.title), type: oneOf(item.type, STANDARD_DOC_REF_TYPES), addedAt: timestamp(item.addedAt), addedBy: actor(item.addedBy) };
    }), branches: collection(raw.linkedBranches, value => {
      const item = record(value);
      return item && { repo: policy === "local-project" && !isDashboardProjectKey(item.repo) ? null : actor(item.repo),
        branch: branchLabel(item.branch, policy), state: oneOf(item.state, ["planned", "materialized"]), head: sha(item.headSha ?? item.sha) };
    }), commits: collection(raw.linkedCommits, value => {
      const item = record(value);
      return item && { repo: actor(item.repo), sha: sha(item.sha), message: prose(item.message), author: actor(item.author), timestamp: timestamp(item.timestamp) };
    }) };
}
export type DashboardTicketDetail = ReturnType<typeof detailFields>;
export type DashboardTicketDetailRead = { state: "available"; observedAt: string; data: DashboardTicketDetail } | { state: "not-found" | "unavailable" };

/** Exact existing-only read for a project already admitted by the dashboard
 * catalogue. Never enumerate the store, follow aliases, or use list revisions. */
export function readDashboardTicket(project: string, id: string, dir = getTicketsDir()): DashboardTicketDetailRead {
  return readTicketDetail(project, id, dir, false);
}

/** Local project dashboard only: project bounded display fields without content screening. */
export function readProjectDashboardTicket(project: string, id: string, dir = getTicketsDir()): DashboardTicketDetailRead {
  return readTicketDetail(project, id, dir, true);
}

function readTicketDetail(project: string, id: string, dir: string, localProject: boolean): DashboardTicketDetailRead {
  const notFound = { state: "not-found" } as const, unavailable = { state: "unavailable" } as const;
  if (!isDashboardProjectKey(project) || !isCanonicalTicketId(id)) return notFound;
  const root = resolve(dir), asOf = new Date(), expires = performance.now() + DASHBOARD_TICKET_LIMITS.deadlineMs;
  let bytes = 0;
  const seen = new Map<string, string>();
  const read = (id: string) => {
    if (performance.now() >= expires) throw new Error();
    const path = join(root, id + ".json");
    let info: Identity;
    try { info = identity(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (!info.info.isFile() || info.info.nlink !== 1n || info.info.size > DASHBOARD_TICKET_LIMITS.fileBytes) throw new Error();
    const size = Number(info.info.size);
    bytes += size + 1;
    if (bytes > DETAIL_LIMITS.totalBytes) throw new Error();
    const raw = record(parseReviewEvidenceJson(readReviewEvidenceFile(path, size, "dashboard-ticket"), "dashboard-ticket"));
    if (identity(path).version !== info.version || !raw) throw new Error();
    seen.set(path, info.version);
    if (raw._alias === true && isCanonicalTicketId(raw.movedTo)) return null;
    if (raw._alias !== undefined || raw.id !== id || !isDashboardProjectKey(raw.project) || !STATUSES.includes(raw.status as TicketStatus)) throw new Error();
    return raw.project === project ? raw : null;
  };
  try {
    const before = identity(root);
    if (!before.info.isDirectory() || realpathSync(root) !== root) return unavailable;
    const raw = read(id);
    let result: DashboardTicketDetailRead = notFound;
    if (raw) {
      const policy = ticketDisplayPolicy(localProject);
      const card = projectCard(id, raw, policy, +asOf);
      for (const blocker of card.blockers) {
        if (blocker.id === id) continue;
        try {
          const target = read(blocker.id);
          if (target) blocker.disposition = ACTIVE.has(target.status as TicketStatus) ? "outstanding" : "closed";
        } catch { /* independently unverified */ }
      }
      const data = detailFields(raw, card, policy);
      if (Buffer.byteLength(JSON.stringify(data)) > DETAIL_LIMITS.responseBytes) return unavailable;
      result = { state: "available", observedAt: asOf.toISOString(), data };
    }
    for (const [path, version] of seen) if (identity(path).version !== version) return unavailable;
    return performance.now() < expires && identity(root).version === before.version ? result : unavailable;
  } catch { return unavailable; }
}

function ticketDisplayPolicy(localProject: boolean): DisplayPolicy {
  if (localProject) return "local-project";
  try { return loadSensitivePatterns(undefined, readDashboardConfig); } catch { return undefined; }
}

/** Existing-only owner read. The revision is the set of rechecked observations,
 * not a transactional ticket-store lock or authority to change a ticket. */
export function readDashboardTickets(dir = getTicketsDir()) {
  return readTicketList(dir, false);
}

/** Local project dashboard only; never use this revision for other consumers. */
export function readProjectDashboardTickets(dir = getTicketsDir()) {
  return readTicketList(dir, true);
}

function readTicketList(dir: string, localProject: boolean): DashboardObservation<DashboardTicketRevision, TicketReadReason> {
  const now = new Date(), startedAt = now.toISOString();
  const capture = () => ({ startedAt, endedAt: new Date().toISOString() });
  const unavailable = (reason: TicketReadReason) => ({ state: "unavailable" as const, capture: capture(), reasons: [reason] });
  const limits = DASHBOARD_TICKET_LIMITS;
  const expires = performance.now() + limits.deadlineMs;
  const budgetSpent = () => performance.now() >= expires;
  const reasons = new Set<TicketReadReason>();
  const byId = new Map<string, DashboardTicketCard>();
  const seen = new Map<string, Identity["version"]>();
  try {
    const root = resolve(dir), before = identity(root);
    if (!before.info.isDirectory() || realpathSync(root) !== root) return unavailable("ticket-store-unavailable");
    const policy = ticketDisplayPolicy(localProject);
    const directory = opendirSync(root, { bufferSize: 32 });
    let entries = 0, bytesRead = 0, files = 0;
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (++entries > limits.entries || budgetSpent()) { reasons.add("ticket-read-limit"); break; }
        if (!entry.name.endsWith(".json")) continue;
        const id = entry.name.slice(0, -5);
        if (!isCanonicalTicketId(id)) continue;
        if (++files > limits.files) { reasons.add("ticket-read-limit"); break; }
        const path = join(root, entry.name);
        try {
          const { info, version } = identity(path);
          if (!info.isFile() || info.nlink !== 1n) throw new Error();
          if (info.size > limits.fileBytes) { reasons.add("ticket-read-limit"); continue; }
          // Reserve the entire read budget before touching record contents.
          const size = Number(info.size);
          if (bytesRead + size + 1 > limits.totalBytes) { reasons.add("ticket-read-limit"); break; }
          bytesRead += size + 1;
          const bytes = readReviewEvidenceFile(path, size, "dashboard-ticket");
          seen.set(path, version);
          const raw = parseReviewEvidenceJson(bytes, "dashboard-ticket") as Record<string, unknown>;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
          if (raw._alias === true && isCanonicalTicketId(raw.movedTo)) continue; // Never follow a moved ID.
          if (raw._alias !== undefined) throw new Error();
          byId.set(id, projectCard(id, raw, policy, +now));
        } catch { reasons.add("ticket-record-unavailable"); }
      }
    } finally { directory.closeSync(); }
    // Legacy ticket writers can edit in place. Recheck the directory and each
    // observed inode before returning totals or making a continuation usable.
    try {
      for (const [path, version] of seen) {
        if (budgetSpent()) return unavailable("ticket-read-limit");
        if (identity(path).version !== version) return unavailable("ticket-store-changed");
      }
      if (identity(root).version !== before.version) return unavailable("ticket-store-changed");
    } catch { return unavailable("ticket-store-changed"); }
  } catch { return unavailable("ticket-store-unavailable"); }

  const complete = reasons.size === 0;
  const projects = new Map<string, DashboardTicketCard[]>();
  const tallies = new Map<string, DashboardTicketTotals>();
  const emptyTotals = () => ({ outstanding: 0, stages: Object.fromEntries(STATUSES.map(status => [status, 0])) as DashboardTicketTotals["stages"] });
  for (const card of byId.values()) {
    for (const blocker of card.blockers) {
      const target = byId.get(blocker.id);
      if (target?.project === card.project && target.id !== card.id) blocker.disposition = ACTIVE.has(target.status) ? "outstanding" : "closed";
    }
    const rows = projects.get(card.project) ?? [];
    const counts = tallies.get(card.project) ?? emptyTotals();
    if (!projects.has(card.project)) { projects.set(card.project, rows); tallies.set(card.project, counts); }
    rows.push(card);
    counts.stages[card.status]++;
    if (ACTIVE.has(card.status)) counts.outstanding++;
  }
  const attention = new Map<string, DashboardTicketAttention>();
  const groups = new Map<string, Record<DashboardTicketGroup, DashboardTicketCard[]>>();
  for (const [project, rows] of projects) {
    rows.sort((a, b) => compareTicketIds(a.id, b.id));
    const grouped: Record<DashboardTicketGroup, DashboardTicketCard[]> = { active: [], closed: [] };
    for (const row of rows) grouped[ACTIVE.has(row.status) ? "active" : "closed"].push(row);
    groups.set(project, grouped);
    const observed: DashboardTicketAttention["observed"] = [];
    let count = 0, dependenciesComplete = complete;
    for (const row of rows) {
      if (!ACTIVE.has(row.status)) continue;
      const blocker = row.blockers.find(item => item.disposition === "outstanding");
      if (!blocker) {
        if (!row.blockersComplete || row.blockers.some(item => item.disposition === "unverified")) dependenciesComplete = false;
        continue;
      }
      count++;
      if (observed.length < ATTENTION_LIMIT) observed.push({ id: row.id, title: row.title, blocker: blocker.id });
    }
    attention.set(project, { count: dependenciesComplete ? count : null, observed });
  }
  const revision = randomUUID();
  const totals = (project: string) => complete && isDashboardProjectKey(project) ? structuredClone(tallies.get(project) ?? emptyTotals()) : null;
  const data: DashboardTicketRevision = {
    revision, totals,
    observedOutstanding: project => tallies.get(project)?.outstanding ?? 0,
    attention: project => structuredClone(attention.get(project) ?? { count: complete && isDashboardProjectKey(project) ? 0 : null, observed: [] }),
    page(project, cursor, group) {
      if (!isDashboardProjectKey(project) || (group !== undefined && group !== "active" && group !== "closed")) return null;
      const rows = (group === undefined ? projects.get(project) : groups.get(project)?.[group]) ?? [];
      if (cursor !== undefined && (!cursor || cursor.revision !== revision || cursor.project !== project || cursor.group !== group || !Number.isSafeInteger(cursor.offset)
        || cursor.offset < limits.pageSize || cursor.offset % limits.pageSize !== 0 || cursor.offset >= rows.length)) return null;
      const offset = cursor?.offset ?? 0, end = offset + limits.pageSize;
      return { revision, rows: structuredClone(rows.slice(offset, end)), totals: totals(project),
        observedStages: structuredClone(tallies.get(project)?.stages ?? emptyTotals().stages), pageSize: limits.pageSize,
        next: end < rows.length ? { revision, project, offset: end, ...(group && { group }) } : null };
    },
  };
  return complete ? { state: "complete", capture: capture(), data } : { state: "partial", capture: capture(), data, reasons: [...reasons].sort() };
}
