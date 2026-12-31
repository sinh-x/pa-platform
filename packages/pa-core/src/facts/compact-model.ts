import { DEPLOYMENT_ID } from "../daily-activity/admission.js";
import { isDashboardProjectKey } from "../dashboard-projects.js";
import { dayMs, dayStart, timezone, validDay } from "./model.js";

export const compactByteLimit = 64 * 1024 * 1024;
const coverageStates = ["complete", "partial", "unavailable"] as const;
const workTypes = ["linked", "comment", "change", "comment_and_change"] as const;
const resultTypes = ["successful", "partial", "failed", "running", "unknown"] as const;
const associationRoles = ["launch", "current", "both"] as const;
const associationGaps = ["withheld", "unknown"] as const;
const ticketId = /^[A-Z][A-Z0-9]*-[0-9]+$/;

export type CompactCoverage = typeof coverageStates[number];
export type CompactWork = typeof workTypes[number];
export type CompactResult = typeof resultTypes[number];
export type AssociationRole = typeof associationRoles[number];
export type AssociationGap = typeof associationGaps[number];

export interface CompactTicket {
  id: string;
  project: string;
  title: string | null;
  created: boolean;
  done: boolean;
  work: CompactWork;
}

export interface CompactDeployment {
  id: string;
  links: { ticketId: string; role: AssociationRole }[];
  startedAt: string | null;
  endedAt: string | null;
  lastKnownAt?: string;
  result: CompactResult;
  linkGaps?: Partial<Record<"launch" | "current", AssociationGap>>;
}

export interface CompactFacts {
  version: 1;
  date: string;
  timezone: typeof timezone;
  observedAt: string;
  coverage: { tickets: CompactCoverage; deployments: CompactCoverage };
  tickets: CompactTicket[];
  deployments: CompactDeployment[];
}

const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value);

function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      !required.every(key => Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw Error("compact-shape");
  return value as Record<string, unknown>;
}

function instant(value: unknown): number {
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !validDay(value.slice(0, 10))) throw Error("compact-instant");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw Error("compact-instant");
  return time;
}

function validTicket(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && ticketId.test(value);
}

export function validateCompactFacts(value: unknown, date: string, now: number): CompactFacts {
  const row = record(value, ["version", "date", "timezone", "observedAt", "coverage", "tickets", "deployments"]);
  if (!validDay(date) || row.date !== date || row.version !== 1 || row.timezone !== timezone ||
      !Array.isArray(row.tickets) || !Array.isArray(row.deployments)) throw Error("compact-day");
  const start = dayStart(date);
  const observed = instant(row.observedAt);
  const until = Math.min(start + dayMs, observed);
  if (!Number.isFinite(now) || observed > now || observed < start) throw Error("compact-cutoff");

  const coverage = record(row.coverage, ["tickets", "deployments"]);
  if (!oneOf(coverageStates, coverage.tickets) || !oneOf(coverageStates, coverage.deployments) ||
      (coverage.tickets === "unavailable" && (row.tickets.length || coverage.deployments === "unavailable")) ||
      (coverage.deployments === "unavailable" && row.deployments.length)) throw Error("compact-coverage");

  const tickets = new Map<string, Record<string, unknown>>();
  for (const item of row.tickets) {
    const ticket = record(item, ["id", "project", "title", "created", "done", "work"]);
    if (!validTicket(ticket.id) || tickets.has(ticket.id) ||
        typeof ticket.project !== "string" || !isDashboardProjectKey(ticket.project) ||
        (ticket.title !== null && (typeof ticket.title !== "string" || !ticket.title.trim())) ||
        typeof ticket.created !== "boolean" || typeof ticket.done !== "boolean" ||
        !oneOf(workTypes, ticket.work) ||
        (ticket.done && (ticket.work === "linked" || ticket.work === "comment"))) throw Error("compact-ticket");
    tickets.set(ticket.id, ticket);
  }

  const deployments = new Set<string>();
  const linkedTickets = new Set<string>();
  for (const item of row.deployments) {
    const run = record(item, ["id", "links", "startedAt", "endedAt", "result"], ["lastKnownAt", "linkGaps"]);
    if (typeof run.id !== "string" || !DEPLOYMENT_ID.test(run.id) || deployments.has(run.id) ||
        !Array.isArray(run.links) || run.links.length > 2 || !oneOf(resultTypes, run.result)) throw Error("compact-deployment");
    deployments.add(run.id);

    const started = run.startedAt === null ? undefined : instant(run.startedAt);
    const ended = run.endedAt === null ? undefined : instant(run.endedAt);
    const point = Object.hasOwn(run, "lastKnownAt") ? instant(run.lastKnownAt) : undefined;
    if ((started !== undefined && started >= until) ||
        (ended !== undefined && (ended > until || ended <= start || (started !== undefined && ended < started))) ||
        (point !== undefined && (point < start || point >= until || (started !== undefined && point < started))) ||
        (run.result === "running" && ended !== undefined) ||
        (run.result !== "running" && run.result !== "unknown" && ended === undefined) ||
        (point !== undefined && (run.result !== "unknown" || ended !== undefined))) throw Error("compact-interval");
    if ((started === undefined || started < start) && ended === undefined && point === undefined &&
        (run.result !== "running" || until === start)) throw Error("compact-membership");

    const roles = new Set<string>(), targets = new Set<string>(), projects = new Set<unknown>();
    for (const item of run.links) {
      const link = record(item, ["ticketId", "role"]);
      if (!validTicket(link.ticketId) || !oneOf(associationRoles, link.role) || targets.has(link.ticketId))
        throw Error("compact-association");
      const ticket = tickets.get(link.ticketId);
      if (!ticket) throw Error("compact-association");
      for (const role of link.role === "both" ? ["launch", "current"] : [link.role]) {
        if (roles.has(role)) throw Error("compact-association");
        roles.add(role);
      }
      linkedTickets.add(link.ticketId);
      targets.add(link.ticketId);
      projects.add(ticket.project);
    }
    if (projects.size > 1) throw Error("compact-association");
    if (Object.hasOwn(run, "linkGaps")) {
      const gaps = Object.entries(record(run.linkGaps, [], ["launch", "current"]));
      if (!gaps.length || (coverage.tickets === "complete" && coverage.deployments === "complete") ||
          gaps.some(([role, gap]) => roles.has(role) || !oneOf(associationGaps, gap))) throw Error("compact-link-gap");
    }
  }
  for (const [id, ticket] of tickets) {
    if (ticket.work === "linked" && !linkedTickets.has(id)) throw Error("compact-unlinked-ticket");
  }
  return row as unknown as CompactFacts;
}

/** Scan object keys before parsing so escaped duplicates cannot override evidence. */
function rejectDuplicateKeys(text: string) {
  const scopes: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{" || text[i] === "[") {
      if (scopes.length >= 16) throw Error("compact-depth");
      scopes.push(text[i] === "{" ? new Set<string>() : null);
    } else if (text[i] === "}" || text[i] === "]") {
      scopes.pop();
    } else if (text[i] === '"') {
      const start = i++;
      for (; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      const scope = scopes.at(-1);
      if (!scope) continue;
      let next = i + 1;
      while (/[ \t\r\n]/.test(text[next] ?? "!")) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1)) as string;
      if (scope.has(key)) throw Error("compact-duplicate-key");
      scope.add(key);
    }
  }
}

export function decodeCompactFacts(bytes: Uint8Array, date: string, now: number): CompactFacts {
  if (bytes.byteLength > compactByteLimit) throw Error("compact-size");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  rejectDuplicateKeys(text);
  return validateCompactFacts(JSON.parse(text), date, now);
}
