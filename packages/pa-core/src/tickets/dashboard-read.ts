import { createHash, randomUUID } from "node:crypto";
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDashboardProjectKey, readDashboardConfig, type DashboardObservation } from "../dashboard-projects.js";
import { getTicketsDir } from "../paths.js";
import { screenSessionObjective } from "../registry/session-objectives.js";
import { findSensitiveMatch, loadSensitivePatterns, type SensitivePatternSet } from "../sensitive-patterns.js";
import { maskSecrets } from "../activity/index.js";
import { parseReviewEvidenceJson, readReviewEvidenceFile } from "../validation/review-contract.js";
import { compareTicketIds } from "./board.js";
import { ACTIVE_STATUSES, TERMINAL_STATUSES, type TicketPriority, type TicketStatus } from "./types.js";
import { isCanonicalTicketId } from "./validate.js";

const STATUSES = [...ACTIVE_STATUSES, ...TERMINAL_STATUSES];
const ACTIVE = new Set(ACTIVE_STATUSES);
export const DASHBOARD_TICKET_LIMITS = Object.freeze({ entries: 16_384, files: 8_192, fileBytes: 1024 * 1024,
  totalBytes: 32 * 1024 * 1024, deadlineMs: 2_000, blockers: 64, pageSize: 32 });
type TicketReadReason = "ticket-store-unavailable" | "ticket-store-changed" | "ticket-read-limit" | "ticket-record-unavailable";
export interface DashboardTicketCard {
  id: string; project: string; status: TicketStatus;
  title: string | null; priority: TicketPriority | null; assignee: string | null;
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
function assignee(value: unknown, patterns: SensitivePatternSet | undefined) {
  if (!patterns || typeof value !== "string" || !/^[a-zA-Z0-9_.-]{1,64}(?:\/[a-zA-Z0-9_.-]{1,64})?$/.test(value)) return null;
  try {
    return maskSecrets(value) === value && !findSensitiveMatch("content", value, patterns)
      && value.split("/").every(part => screenSessionObjective(part, patterns).state === "available") ? value : null;
  } catch { return null; }
}
function projectCard(id: string, raw: Record<string, unknown>, patterns: SensitivePatternSet | undefined): DashboardTicketCard {
  if (raw.id !== id || !isDashboardProjectKey(raw.project) || !STATUSES.includes(raw.status as TicketStatus)) throw new Error();
  const status = raw.status as TicketStatus;
  const title = patterns ? screenSessionObjective(raw.title, patterns) : null;
  const blockerIds = raw.blockedBy === undefined ? [] : raw.blockedBy;
  const bounded = Array.isArray(blockerIds) ? blockerIds.slice(0, DASHBOARD_TICKET_LIMITS.blockers) : [];
  const exact = bounded.filter(isCanonicalTicketId);
  const priority = raw.priority;
  return { id, project: raw.project, status,
    title: title?.state === "available" ? title.preview : null,
    priority: priority === "critical" || priority === "high" || priority === "medium" || priority === "low" ? priority : null,
    assignee: assignee(raw.assignee, patterns),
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

/** Existing-only owner read. The revision is the set of rechecked observations,
 * not a transactional ticket-store lock or authority to change a ticket. */
export function readDashboardTickets(dir = getTicketsDir()): DashboardObservation<DashboardTicketRevision, TicketReadReason> {
  const startedAt = new Date().toISOString();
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
    let patterns: SensitivePatternSet | undefined;
    try { patterns = loadSensitivePatterns(undefined, readDashboardConfig); } catch { /* withhold free text */ }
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
          byId.set(id, projectCard(id, raw, patterns));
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
