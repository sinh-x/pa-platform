import type { AdmittedField } from "./admission.js";
import { dayFraction, dayScale, localInstant, type DayScale, type LocalInstant } from "./day-scale.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import { countActivity, orderActivity, type ActivityCount, type ActivityEvent, type ActivitySource, type SourceCoverage } from "./model.js";
import type { SessionEnd } from "./session-end.js";

export const ACTIVITY_VIEW_VERSION = "pa-daily-activity-view/v1";
export const SESSION_OUTCOMES = ["success", "running", "partial", "failed", "crashed", "dead", "unknown"] as const;
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number];
/** Selects work that has no ticket. Never a real ticket ID. */
export const NO_TICKET = "none";

// ---- Input: what a collector must supply ----
// Every value is already admitted (see admission.ts). `repo` is a registered
// project key, never a path. Collectors may pass records outside the day: the
// view decides membership, so that every reader applies the same rules.

export interface ActivityTicketRecord {
  id: string;
  project: string;
  title: AdmittedField;
  /** The status at `statusObservedAt`, which is not when the ticket changed to it. */
  status: string | null;
  statusObservedAt: string | null;
}

export type ActivityEvidence = "recorded" | "request" | "possible";

export interface ActivitySessionRecord {
  id: string;
  repo: string | null;
  /** Recorded separately, because the time of a switch is not provided yet.
   * Dated ticket intervals can be added here when PAP-451 defines them. */
  launchTicket: string | null;
  currentTicket: string | null;
  team: string | null;
  mode: string | null;
  runtime: string | null;
  objective: AdmittedField;
  /** The recorded status. Says nothing about process health. */
  status: SessionOutcome;
  startedAt: string | null;
  /** The record names a ticket that may not be shown. That is not the same as none. */
  ticketWithheld?: { launch: boolean; current: boolean };
  /** Null when the registry holds no terminal event. */
  end: SessionEnd | null;
  /** "recorded" is progress that the run reported. "request" is a user's message
   * to the run. "possible" is only a file time. */
  activity: { at: string; evidence: ActivityEvidence }[];
}

/** Why a commit that seemed to belong to a ticket was left without one. */
export type CommitDoubt = "conflict" | "shared-branch" | "imported" | "before-link" | "link-incomplete" | "evidence-incomplete" | "link-not-exact" | "message-only";

export interface ActivityCommitRecord {
  /** The full 40-character commit ID. */
  sha: string;
  repo: string;
  committedAt: string;
  subject: AdmittedField;
  ticketId: string | null;
  association: "linked" | "inferred" | "unassigned";
  /** Only for an unassigned commit. Names no other ticket. */
  doubt?: CommitDoubt;
  /** Which run made the commit. "none" is evidence that no run did. */
  run: { state: "recorded"; deploymentId: string } | { state: "none" } | { state: "unknown" };
}

/** A ticket or delivery record. A run's own events belong in its session record. */
export interface ActivityEventRecord extends ActivityEvent {
  repo: string | null;
  /** Short name of the change, such as "status changed". */
  action: string | null;
  actor: AdmittedField;
  detail: AdmittedField;
}

export interface ActivityRecords {
  tickets: readonly ActivityTicketRecord[];
  sessions: readonly ActivitySessionRecord[];
  commits: readonly ActivityCommitRecord[];
  events: readonly ActivityEventRecord[];
}

export interface ActivityFilters {
  project?: string;
  repo?: string;
  /** A ticket ID, or NO_TICKET. */
  ticket?: string;
  team?: string;
  runtime?: string;
  outcome?: SessionOutcome;
}

// ---- Output ----

export interface ActivitySessionView {
  id: string;
  repo: string | null;
  tickets: string[];
  launchTicket: string | null;
  currentTicket: string | null;
  ticketWithheld: { launch: boolean; current: boolean };
  team: string | null;
  mode: string | null;
  runtime: string | null;
  objective: AdmittedField;
  /** The recorded status at the end of the evidence. */
  outcome: SessionOutcome;
  started: LocalInstant | null;
  /** Started before this day. */
  earlier: boolean;
  end: { state: "ended"; at: LocalInstant }
    /** Still recorded as running, or proven open by a real exit after this day. */
    | { state: "open" }
    /** `settled` is when PA closed the record, in this day or before it. It is not when work stopped. */
    | { state: "unknown"; settled: LocalInstant | null };
  /** Evidence after this day. It never changes the outcome or age above. */
  later: { at: LocalInstant; kind: "exit" | "settled"; outcome: SessionOutcome } | null;
  /** From the true start to the end, or to the end of the evidence while open. */
  elapsedMs: number | null;
  /** Counted only because files changed. */
  possible: boolean;
  /** Work, never a request. */
  lastActivity: { at: LocalInstant; evidence: "recorded" | "possible" } | null;
  /** The last message from a user on this day. It says nothing about progress. */
  lastRequest: LocalInstant | null;
  /** Position on the day scale, clipped to the day. */
  span: { from: number; to: number };
}

export interface ActivityCommitView {
  key: string;
  sha: string;
  repo: string;
  subject: AdmittedField;
  committed: LocalInstant;
  fraction: number;
  tickets: string[];
  association: ActivityCommitRecord["association"];
  doubt: CommitDoubt | null;
}

export interface ActivityEventView extends Pick<ActivityEventRecord, "key" | "source" | "kind" | "confidence" | "repo" | "action" | "actor" | "detail"> {
  ticketId: string | null;
  deploymentId: string | null;
  occurred: LocalInstant;
  /** When PA first recorded it. Null when that is not known. */
  observed: LocalInstant | null;
}

export type AttentionReason = "failed" | "crashed" | "partial" | "dead" | "unknown" | "possible-activity" | "long-running";
export interface AttentionItem { sessionId: string; reason: AttentionReason; severity: 1 | 2 | 3 | 4 }

export interface SessionTotals {
  count: ActivityCount;
  earlier: number;
  possible: number;
  outcomes: Record<SessionOutcome, number>;
}
export interface CommitTotals { count: ActivityCount; inferred: number }

export interface ActivityRow {
  /** Null for the No ticket group. */
  ticketId: string | null;
  project: string | null;
  title: AdmittedField;
  status: string | null;
  statusObserved: LocalInstant | null;
  sessions: SessionTotals & { ids: string[] };
  commits: CommitTotals & { keys: string[] };
  events: string[];
  /** The earliest record shown, with its real date even when that is before this day. */
  first: LocalInstant;
  attention: boolean;
}

export interface ActivityDayView {
  schemaVersion: typeof ACTIVITY_VIEW_VERSION;
  date: string;
  timezone: string;
  /** The filters that were applied. */
  filters: ActivityFilters;
  cutoff: LocalInstant;
  /** Ages and open bars stop here: the end of an elapsed day, or the cutoff. */
  until: LocalInstant;
  coverage: SourceCoverage[];
  /** Records in scope that could not be placed in any day, and earlier runs
   * that PA closed during this day without a real end time. */
  omitted: { undated: number; endUnknown: number };
  totals: {
    tickets: ActivityCount;
    commits: CommitTotals;
    sessions: SessionTotals;
    /** Counted once above, but present in more than one row. */
    inSeveralRows: number;
  };
  attention: AttentionItem[];
  rows: ActivityRow[];
  sessions: ActivitySessionView[];
  commits: ActivityCommitView[];
  events: ActivityEventView[];
  /** Values that occur in this day before any filter. */
  choices: Record<"project" | "repo" | "ticket" | "team" | "runtime", string[]>;
  scale: DayScale;
}

const AGE_REMINDER_MS = 4 * 3_600_000;
const SESSION_SOURCES = ["registry", "task", "activity-log", "file-time"] as const;
const TICKET_SOURCES = [...SESSION_SOURCES, "ticket", "git", "delivery"] as const;

/** PAP-9 before PAP-10. */
export function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
}

/** Turn admitted records into one day. Reads no source and no clock. */
export function buildDayView(input: { day: LocalDay; records: ActivityRecords; coverage: readonly SourceCoverage[]; filters?: ActivityFilters }): ActivityDayView {
  const { day, records, filters = {} } = input;
  const tickets = new Map(records.tickets.map(ticket => [ticket.id, ticket]));
  const local = (at: number) => localInstant(at, day.timezone);
  const localOrNull = (at: string | null) => { const value = instant(at); return value === undefined ? null : local(value); };

  // Scope: project and ticket belong to one association, repository to the record.
  const inScope = (repo: string | null, ticket: string | null) =>
    (filters.project === undefined || (ticket !== null && tickets.get(ticket)?.project === filters.project))
    && (filters.ticket === undefined || (ticket ?? NO_TICKET) === filters.ticket)
    && (filters.repo === undefined || repo === filters.repo);
  const scoped = <T extends { repo: string | null; tickets: string[] }>(items: readonly T[]) =>
    items.filter(item => associations(item).some(ticket => inScope(item.repo, ticket)));

  // Membership.
  const omitted = { undated: 0, endUnknown: 0 };
  const members: ActivitySessionView[] = [];
  for (const run of new Map(records.sessions.map(item => [item.id, item])).values()) {
    const seen = observeSession(run, day);
    if (typeof seen === "object") members.push(seen);
    else if (seen !== "outside" && scoped([{ repo: run.repo, tickets: ticketsOf(run) }]).length) omitted[seen]++;
  }
  members.sort((a, b) => compareStart(a, b) || compareNatural(a.id, b.id));
  const dayCommits = mergeCommits(records.commits).flatMap(commit => {
    const at = instant(commit.committedAt);
    if (at === undefined) { if (scoped([commit]).length) omitted.undated++; return []; }
    return inLocalDay(day, at) ? [{ ...commit, at }] : [];
  }).sort((a, b) => a.at - b.at || compareNatural(a.repo, b.repo) || compareNatural(a.sha, b.sha));
  const dayEvents = orderActivity(records.events).flatMap(event => {
    const at = instant(event.occurredAt), item = { event, repo: event.repo, tickets: event.ticketId ? [event.ticketId] : [] };
    if (at === undefined) { if (scoped([item]).length) omitted.undated++; return []; }
    return inLocalDay(day, at) ? [{ ...item, at }] : [];
  });

  // Filters, all together. Run filters keep only work that is tied to a matching run.
  const byRun = filters.team !== undefined || filters.runtime !== undefined || filters.outcome !== undefined;
  const sessions = scoped(members).filter(run => (filters.team === undefined || run.team === filters.team)
    && (filters.runtime === undefined || run.runtime === filters.runtime)
    && (filters.outcome === undefined || run.outcome === filters.outcome));
  const runs = new Set(sessions.map(run => run.id));
  const candidates = scoped(dayCommits);
  const matches = (commit: MergedCommit) => !byRun || (commit.run.state === "recorded" && runs.has(commit.run.deploymentId));
  const commits = candidates.filter(matches);
  const events = scoped(dayEvents).filter(({ event }) => !byRun || (event.deploymentId !== undefined && runs.has(event.deploymentId)));

  // Coverage. A ticket without a record has no known project, so project totals may miss it.
  const missingTicket = [...members, ...dayCommits, ...dayEvents].some(item => item.tickets.some(id => !tickets.has(id)));
  const coverage = input.coverage.map(source => missingTicket && source.source === "ticket" && source.state !== "unavailable"
    ? { ...source, state: "partial" as const, reasons: [...new Set([...source.reasons, "ticket-record-missing" as const])] } : source);
  const evidence = (sources: readonly ActivitySource[]): SourceCoverage[] =>
    [...new Set<ActivitySource>([...sources, ...(filters.project === undefined ? [] : ["ticket" as const])])].map(source => coverage.find(item => item.source === source)
      ?? { source, state: "unavailable", reasons: ["source-not-read"], readAt: local(day.cutoff).at, cutoffAt: local(day.cutoff).at });

  const sessionTotals = (items: readonly ActivitySessionView[]): SessionTotals => ({
    count: countActivity(items.length, evidence(SESSION_SOURCES)),
    earlier: items.filter(run => run.earlier).length,
    possible: items.filter(run => run.possible).length,
    outcomes: Object.fromEntries(SESSION_OUTCOMES.map(outcome => [outcome, items.filter(run => run.outcome === outcome).length])) as Record<SessionOutcome, number>,
  });
  const commitTotals = (items: readonly MergedCommit[], byTicket: boolean): CommitTotals => {
    // An unread ticket can prevent attribution without changing the repository's object count.
    const matched = items.filter(matches), count = countActivity(matched.length, evidence(byTicket ? ["git", "ticket"] : ["git"]));
    const inferred = matched.filter(commit => commit.association === "inferred").length;
    // Without knowing which run made a commit, it neither matches nor fails a run filter.
    if (!byRun || items.every(commit => commit.run.state !== "unknown")) return { count, inferred };
    if (!matched.length) return { count: { state: "inapplicable", value: null, reasons: ["run-attribution-unavailable"] }, inferred };
    const reasons = count.state === "partial" ? count.reasons : [];
    return { count: { state: "partial", value: matched.length, reasons: [...reasons, "run-attribution-partial"] }, inferred };
  };

  const attention = sessions.flatMap(run => attentionFor(run) ?? []).sort((a, b) => a.severity - b.severity);
  const flagged = new Set(attention.map(item => item.sessionId));

  // Rows. One record can appear under several tickets, but only under tickets in scope.
  const rowIds = [...new Set([...sessions, ...commits, ...events].flatMap(item => associations(item).filter(ticket => inScope(item.repo, ticket))))]
    .sort((a, b) => a === null ? 1 : b === null ? -1 : compareNatural(a, b));
  const rows = rowIds.map((ticketId): ActivityRow => {
    const here = <T extends { repo: string | null; tickets: string[] }>(items: readonly T[]) =>
      items.filter(item => associations(item).includes(ticketId) && inScope(item.repo, ticketId));
    const rowSessions = here(sessions), rowCommits = here(commits), rowEvents = here(events), ticket = ticketId === null ? undefined : tickets.get(ticketId);
    const first = Math.min(...rowSessions.map(firstShown), ...[...rowCommits, ...rowEvents].map(item => item.at));
    return {
      ticketId, project: ticket?.project ?? null,
      title: ticket?.title ?? { state: "not-recorded" },
      status: ticket?.status ?? null,
      statusObserved: localOrNull(ticket?.statusObservedAt ?? null),
      sessions: { ...sessionTotals(rowSessions), ids: rowSessions.map(run => run.id) },
      commits: { ...commitTotals(here(candidates), true), keys: rowCommits.map(commit => commit.key) },
      events: rowEvents.map(({ event }) => event.key),
      first: local(first),
      attention: rowSessions.some(run => flagged.has(run.id)),
    };
  });

  const present = [...members, ...dayCommits, ...dayEvents];
  const choice = (values: (string | null | undefined)[]) => [...new Set(values.filter(value => typeof value === "string"))].sort(compareNatural);
  return {
    schemaVersion: ACTIVITY_VIEW_VERSION,
    date: day.date, timezone: day.timezone, filters: { ...filters },
    cutoff: local(day.cutoff), until: local(day.until),
    coverage, omitted,
    totals: {
      tickets: countActivity(rowIds.filter(id => id !== null).length, evidence(TICKET_SOURCES)),
      commits: commitTotals(candidates, filters.ticket !== undefined),
      sessions: sessionTotals(sessions),
      inSeveralRows: [...sessions, ...commits].filter(item => associations(item).filter(ticket => inScope(item.repo, ticket)).length > 1).length,
    },
    attention, rows, sessions,
    commits: commits.map(({ key, sha, repo, subject, tickets, association, doubt, at }) => ({ key, sha, repo, subject, tickets, association, doubt: association === "unassigned" ? doubt ?? null : null, committed: local(at), fraction: dayFraction(day, at) })),
    events: events.map(({ event, at }) => ({
      key: event.key, source: event.source, kind: event.kind, confidence: event.confidence, repo: event.repo, action: event.action, actor: event.actor, detail: event.detail,
      ticketId: event.ticketId ?? null, deploymentId: event.deploymentId ?? null, occurred: local(at), observed: localOrNull(event.observedAt),
    })),
    choices: {
      project: choice(present.flatMap(item => item.tickets.map(id => tickets.get(id)?.project))),
      repo: choice(present.map(item => item.repo)),
      ticket: [...choice(present.flatMap(item => item.tickets)), ...(present.some(item => !item.tickets.length) ? [NO_TICKET] : [])],
      team: choice(members.map(run => run.team)),
      runtime: choice(members.map(run => run.runtime)),
    },
    scale: dayScale(day),
  };
}

function instant(value: string | null): number | undefined {
  const at = value === null ? NaN : Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
}

const associations = (item: { tickets: string[] }): (string | null)[] => item.tickets.length ? item.tickets : [null];
const ticketsOf = (run: ActivitySessionRecord) => [...new Set([run.launchTicket, run.currentTicket].filter(id => id !== null))];
const firstShown = (run: ActivitySessionView) => Date.parse((run.started ?? (run.end.state === "ended" ? run.end.at : run.lastActivity?.at ?? run.lastRequest!)).at);
const compareStart = (a: ActivitySessionView, b: ActivitySessionView) => (a.started ? 0 : 1) - (b.started ? 0 : 1) || firstShown(a) - firstShown(b);

/** Place one run in the day. It belongs when it started, really ended, or was
 * active while open inside the day. Spanning the day is not enough, and neither
 * is a record that PA closed later. */
function observeSession(run: ActivitySessionRecord, day: LocalDay): ActivitySessionView | "outside" | "undated" | "endUnknown" {
  const start = instant(run.startedAt);
  if (start !== undefined && start >= day.until) return "outside";
  const { end } = run;
  const exit = end?.kind === "exit" ? instant(end.occurredAt) : undefined;
  const settled = end?.kind === "administrative" ? instant(end.settledAt) : end?.kind === "unknown" ? instant(end.recordedAt) : undefined;
  const closed = exit ?? settled;
  const closedLater = closed !== undefined && closed >= day.until;
  // Only a real exit proves that the run was still open when the day ended. A
  // record that PA closed later says nothing about that.
  const open = end === null ? run.status === "running" : exit !== undefined && closedLater;

  const activity = run.activity.flatMap(({ at: text, evidence }) => {
    const at = instant(text);
    if (at === undefined || !inLocalDay(day, at) || (start !== undefined && at < start) || (exit !== undefined && at > exit)) return [];
    // A file can change after a run is over, so it needs a record that was still open.
    // What the run itself reported counts even after PA closed its record.
    return evidence !== "possible" || (closed === undefined ? open : at <= closed) ? [{ at, evidence }] : [];
  }).sort((a, b) => a.at - b.at);

  const started = start !== undefined && inLocalDay(day, start), ended = exit !== undefined && inLocalDay(day, exit);
  if (!started && !ended && !activity.length) {
    if (settled !== undefined && inLocalDay(day, settled)) return "endUnknown";
    return start === undefined && closed === undefined ? "undated" : "outside";
  }
  const local = (at: number) => localInstant(at, day.timezone);
  const last = activity.at(-1), work = activity.filter(item => item.evidence !== "request").at(-1), request = activity.filter(item => item.evidence === "request").at(-1);
  const until = open ? day.until : exit;
  const from = start === undefined ? 0 : dayFraction(day, start);
  return {
    id: run.id, repo: run.repo, tickets: ticketsOf(run), launchTicket: run.launchTicket, currentTicket: run.currentTicket, ticketWithheld: run.ticketWithheld ?? { launch: false, current: false },
    team: run.team, mode: run.mode, runtime: run.runtime, objective: run.objective,
    // A later end must not decide what the record said during this day.
    outcome: open ? "running" : closedLater || run.status === "running" ? "unknown" : run.status,
    started: start === undefined ? null : local(start),
    earlier: start !== undefined && start < day.start,
    end: open ? { state: "open" } : exit !== undefined ? { state: "ended", at: local(exit) } : { state: "unknown", settled: settled === undefined || closedLater ? null : local(settled) },
    later: closedLater ? { at: local(closed), kind: exit === undefined ? "settled" : "exit", outcome: run.status } : null,
    elapsedMs: start === undefined || until === undefined || until < start ? null : until - start,
    possible: !started && !ended && activity.every(item => item.evidence === "possible"),
    lastActivity: work ? { at: local(work.at), evidence: work.evidence === "possible" ? "possible" : "recorded" } : null,
    lastRequest: request ? local(request.at) : null,
    span: { from, to: Math.max(from, dayFraction(day, until ?? last?.at ?? start ?? day.start)) },
  };
}

/** One entry per run, under its most serious reason. Age never proves a fault. */
function attentionFor(run: ActivitySessionView): AttentionItem | undefined {
  const item = (severity: AttentionItem["severity"], reason: AttentionReason) => ({ sessionId: run.id, reason, severity });
  switch (run.outcome) {
    case "failed": case "crashed": return item(1, run.outcome);
    case "partial": case "dead": case "unknown": return item(2, run.outcome);
    case "running":
      if (run.possible) return item(3, "possible-activity");
      return run.elapsedMs !== null && run.elapsedMs > AGE_REMINDER_MS ? item(4, "long-running") : undefined;
    default: return undefined;
  }
}

type MergedCommit = Omit<ActivityCommitRecord, "ticketId"> & { key: string; tickets: string[] };

/** One entry per repository and commit ID. A recorded link outweighs an inferred one. */
function mergeCommits(records: readonly ActivityCommitRecord[]): MergedCommit[] {
  const groups = new Map<string, ActivityCommitRecord[]>();
  for (const record of records) {
    const key = `${record.repo}:${record.sha}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups].map(([key, group]) => {
    const association = (["linked", "inferred"] as const).find(basis => group.some(record => record.association === basis && record.ticketId !== null)) ?? "unassigned";
    const run = (state: MergedCommit["run"]["state"]) => group.find(record => record.run.state === state)?.run;
    const { ticketId: _ticketId, ...first } = group[0]!;
    return {
      ...first, key, association,
      subject: (group.find(record => record.subject.state === "available") ?? first).subject,
      run: run("recorded") ?? run("none") ?? first.run,
      tickets: association === "unassigned" ? [] : [...new Set(group.filter(record => record.association === association).flatMap(record => record.ticketId ?? []))].sort(compareNatural),
    };
  });
}
