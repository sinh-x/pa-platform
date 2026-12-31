import { admitCompactDeployment, admitRepositories, DEPLOYMENT_ID, textOf } from "../daily-activity/admission.js";
import { ACTIVITY_SHARES, ActivityBudget } from "../daily-activity/budget.js";
import { sourceTime } from "../daily-activity/line-reader.js";
import type { LocalDay } from "../daily-activity/local-day.js";
import { classifySessionEnd } from "../daily-activity/session-end.js";
import { readTickets, type CompactTicketActivity, type TicketRead } from "../daily-activity/ticket-records.js";
import { getAiUsageDir, getDeploymentDir, getTicketsDir } from "../paths.js";
import { readCompactRegistry, type CompactRegistryCandidate, type CompactRegistryEvent } from "../registry/daily-facts-read.js";
import { verifyPiProcessOpen } from "../registry/process-identity.js";
import { loadSensitivePatterns } from "../sensitive-patterns.js";
import { CompactTicketSnapshotError, withCompactTicketSnapshot } from "../tickets/daily-facts-lock.js";
import { compactBranchPoints } from "./compact-branch.js";
import type { AssociationGap, CompactCoverage, CompactDeployment, CompactFacts, CompactTicket, CompactWork } from "./compact-model.js";
import { compactExitResult, compactStart, compactUnstartedExit } from "./compact-origin.js";
import { CompactStoreError, getVersion, readCompactDay, type CompactObservation } from "./compact-store.js";
import { dayMs, dayStart, timezone } from "./model.js";

const iso = (value: number) => new Date(value).toISOString();

function localDay(date: string, cutoff: number): LocalDay {
  const start = dayStart(date), end = start + dayMs;
  return { date, start, end, cutoff, timezone, until: Math.min(end, cutoff) };
}

type Roles = { launch: string | null; current: string | null };
type Replay = { at(cutoff: number): Roles; provesTransition(earlier: number, later: number, project: string): boolean };

export function compactAssociations(candidate: CompactRegistryCandidate, start: CompactRegistryEvent, tickets: Map<string, ReturnType<TicketRead["resolve"]>>): Replay | undefined {
  const launch = start.ticket_id;
  let current = launch, last = sourceTime(start.timestamp) ?? Infinity;
  const changes: { at: number; before: string | null; ticket: string | null }[] = [];
  const canonical = (id: string | null) => id === null ? id : tickets.get(id)?.id ?? id;
  for (const event of candidate.events) {
    if (event.event !== "ticket-associated") continue;
    const at = sourceTime(event.timestamp);
    if (at === undefined || at < last || canonical(event.previous_ticket_id) !== canonical(current)) return;
    changes.push({ at, before: current, ticket: event.ticket_id });
    current = event.ticket_id;
    last = at;
  }
  if (canonical(current) !== canonical(candidate.run.ticket_id)) return;
  return {
    at(cutoff) {
      let ticket = launch;
      for (const change of changes) {
        if (change.at >= cutoff) break;
        ticket = change.ticket;
      }
      return { launch, current: ticket };
    },
    provesTransition(earlier, later, project) {
      const admitted = (id: string | null) => id === null || tickets.get(id)?.project === project;
      let changed = false;
      for (const step of changes) {
        if (step.at >= later) break;
        if (!admitted(step.before) || !admitted(step.ticket)) return false;
        if (step.at >= earlier && canonical(step.before) !== canonical(step.ticket)) changed = true;
      }
      return changed;
    },
  };
}

function terminal(events: CompactRegistryEvent[], cutoff: number) {
  return events.flatMap(event => {
    const at = sourceTime(event.timestamp);
    if (at === undefined || at > cutoff) return [];
    const end = classifySessionEnd(event);
    return end ? [{ end, at, status: event.status }] : [];
  });
}

function observeRun(candidate: CompactRegistryCandidate, start: CompactRegistryEvent, day: LocalDay, prior: CompactDeployment | undefined, observedAt?: string) {
  const started = sourceTime(start.timestamp);
  if (started === undefined || started >= day.until) return {};
  const ends = terminal(candidate.events, day.cutoff);
  const exits = ends.filter(closure => closure.end.kind === "exit");
  const exit = exits[0];
  // Disagreement invalidates the interval, not the independent start or
  // a previously verified point. Never infer a carryover from it.
  const conflicting = exits.some(other => other.at < started || other.at !== exit?.at || other.status !== exit.status);
  if (exit && !conflicting) {
    if (exit.at <= day.start) return {};
    const dayEnd = exit.at <= day.until;
    const result = dayEnd ? compactExitResult(exit.status) : "running";
    return { observation: { startedAt: iso(started), endedAt: dayEnd ? iso(exit.at) : null, result } as const };
  }
  const authoritativeClosure = ends.some(closure => closure.end.kind === "administrative");
  const live = !conflicting && !authoritativeClosure && candidate.run.status === "running" && candidate.run.runtime === "pi" &&
    candidate.run.binary === "ppa" && candidate.run.pid !== null &&
    verifyPiProcessOpen(candidate.run.deployment_id, getDeploymentDir(candidate.run.deployment_id), candidate.run.pid);
  if (live) return { observation: { startedAt: iso(started), endedAt: null, result: "running" } as const };
  const branch = compactBranchPoints(candidate, start, day.start - dayMs, day.start, day.until);
  const priorPoint = prior?.lastKnownAt ? sourceTime(prior.lastKnownAt) :
    prior?.result === "running" && observedAt
      ? Math.min(Date.parse(observedAt), day.end - 1)
      : undefined;
  const retained = priorPoint !== undefined && priorPoint >= day.start && priorPoint < day.until ? priorPoint : undefined;
  const point = branch.current === undefined || retained === undefined ? branch.current ?? retained : Math.max(branch.current, retained);
  if (started >= day.start || point !== undefined) return {
    gap: conflicting || branch.gap,
    observation: { startedAt: iso(started), endedAt: null, result: "unknown",
      ...(point !== undefined ? { lastKnownAt: iso(point) } : {}) } as const,
  };
  if (conflicting) return { gap: true };
  // A prior record closure suppresses only the one-day warning. Without
  // a verified exit it never supplies a duration, result or carryover.
  if (ends.some(closure => started <= closure.at && closure.at <= day.start &&
      (closure.end.kind === "administrative" || closure.at === sourceTime(candidate.run.completed_at)))) return {};
  return { gap: branch.gap || started >= day.start - dayMs || branch.preceding !== undefined,
    needPreceding: started < day.start - dayMs && branch.preceding === undefined };
}

type Gathered = {
  facts: CompactFacts;
  priorPreserved: boolean;
  precedingUnchanged(): boolean;
  accessUnchanged(): boolean;
};

function accessIdentity(admission: ReturnType<typeof admitRepositories>, rules: ReturnType<typeof loadSensitivePatterns>) {
  return JSON.stringify([admission.reasons, [...admission.projects].sort(), [...admission.paths].sort(),
    rules.configPath, rules.patterns.map(p => [p.inputClass, p.source, p.regex.source, p.regex.flags])]);
}

export async function gatherCompactFacts(date: string, clock: () => number, previous?: CompactFacts): Promise<Gathered> {
  const budget = new ActivityBudget();
  const admission = admitRepositories(budget.share(ACTIVITY_SHARES.admission));
  const patterns = loadSensitivePatterns();
  const initialAccess = accessIdentity(admission, patterns);
  const priorRuns = new Map(previous?.deployments.map(run => [run.id, run]));
  let deploymentsCoverage: CompactCoverage = admission.reasons.length ? "partial" : "complete";
  let ticketsCoverage: CompactCoverage = admission.reasons.length ? "partial" : "complete";

  let candidates: CompactRegistryCandidate[] = [];
  let registryUnavailable = false;
  let day: LocalDay;
  const wanted = new Set(previous?.tickets.map(ticket => ticket.id));
  function captureRegistry(deadline: number) {
    const observedDay = localDay(date, clock());
    try {
      const share = { ...ACTIVITY_SHARES.registry, collectionMs: Math.min(ACTIVITY_SHARES.registry.collectionMs, deadline - performance.now()) };
      candidates = readCompactRegistry(observedDay, [...priorRuns.keys()], budget.share(share));
    } catch { registryUnavailable = true; }
    for (const candidate of candidates) {
      if (candidate.run.ticket_id) wanted.add(candidate.run.ticket_id);
      for (const event of candidate.events) {
        if (event.ticket_id) wanted.add(event.ticket_id);
        if (event.previous_ticket_id) wanted.add(event.previous_ticket_id);
      }
    }
    return observedDay;
  }
  const resolved = new Map<string, ReturnType<TicketRead["resolve"]>>();
  const denied = new Set<string>();
  let recordGaps: ReadonlySet<string> | undefined;
  const tickets = new Map<string, CompactTicket>();
  const earlierFlags = new Map<string, NonNullable<CompactTicketActivity["earlier"]>>();
  const created = new Set<string>();
  const earlier = previous ? Date.parse(previous.observedAt) : undefined;
  let ticketSourceComplete = true;
  try {
    day = await withCompactTicketSnapshot(getTicketsDir(), (empty, deadline) => {
      const observedDay = captureRegistry(deadline);
      if (empty) return observedDay;
      const ticketBudget = budget.share({ ...ACTIVITY_SHARES.tickets, collectionMs: deadline - performance.now() });
      const source = readTickets(observedDay, wanted, { admission, patterns }, ticketBudget, "compact", earlier);
      recordGaps = source.recordGaps;
      for (const id of wanted) {
        resolved.set(id, source.resolve(id));
        if (source.denied(id)) denied.add(id);
      }
      for (const entry of source.compactActivity ?? []) {
        if (entry.earlier) earlierFlags.set(entry.id, entry.earlier);
        if (entry.created) created.add(entry.id);
        if (!entry.comment && !entry.change) continue;
        const record = source.resolve(entry.id);
        if (!record) continue;
        const work: CompactWork = entry.comment ? entry.change ? "comment_and_change" : "comment" : "change";
        tickets.set(entry.id, { id: entry.id, project: record.project, title: textOf(record.title), work,
          created: entry.created, done: entry.done });
        if (record.title.state === "withheld") ticketsCoverage = "partial";
      }
      for (const record of source.tickets()) {
        if (!resolved.has(record.id)) resolved.set(record.id, record);
      }
      if (source.reasons.size) {
        ticketsCoverage = !source.compactActivity ||
          [...source.reasons].some(reason => reason === "source-missing" || reason === "source-unreadable" || reason === "source-unsafe")
          ? "unavailable" : "partial";
        if (ticketsCoverage === "unavailable") {
          tickets.clear();
          resolved.clear();
          created.clear();
        }
        // An isolated bad row may remain a gap across observations. The
        // comparisons below still require proof of every earlier flag and
        // link. A truncated or unstable source cannot support that proof.
        ticketSourceComplete = ticketsCoverage !== "unavailable" && [...source.reasons].every(reason =>
          reason === "ticket-record-missing" || reason === "records-malformed" || reason === "event-time-missing");
      }
      return observedDay;
    });
  } catch (cause) {
    if (cause instanceof CompactTicketSnapshotError) throw new CompactStoreError(cause.reason, { cause });
    if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw new CompactStoreError("conflict", { cause });
    day = captureRegistry(Infinity);
    resolved.clear();
    tickets.clear();
    created.clear();
    ticketsCoverage = "unavailable";
    ticketSourceComplete = false;
  }

  const { cutoff } = day;
  if (registryUnavailable) deploymentsCoverage = "unavailable";
  let priorPreserved = !previous || (
    (previous.coverage.deployments === "unavailable" || !registryUnavailable) &&
    (previous.coverage.tickets === "unavailable" || ticketSourceComplete)
  );
  const deployments: CompactDeployment[] = [];
  const eligibleReassignments = new Set<string>();
  const precedingDate = iso(day.start - 1).slice(0, 10);
  let preceding: CompactObservation | undefined;
  let precedingRows: Map<string, CompactDeployment> | undefined;
  let precedingTickets: Map<string, CompactTicket> | undefined;
  let precedingFailed = false;

  function precedingWarns(id: string, start: CompactRegistryEvent, replay: Replay | undefined, project: string | undefined) {
    if (!preceding && !precedingFailed) {
      try {
        preceding = readCompactDay(getAiUsageDir, precedingDate, cutoff);
        if (preceding.state === "observed") {
          precedingRows = new Map(preceding.facts.deployments.map(run => [run.id, run]));
          precedingTickets = new Map(preceding.facts.tickets.map(ticket => [ticket.id, ticket]));
        }
      } catch {
        precedingFailed = true;
      }
    }
    if (precedingFailed) return true;
    const row = precedingRows?.get(id);
    if (!row || preceding?.state !== "observed") return false;
    const observed = Date.parse(preceding.facts.observedAt);
    const point = row.lastKnownAt ? Date.parse(row.lastKnownAt) :
      row.result === "running" ? Math.min(observed, day.start - 1) : undefined;
    if (point === undefined || point < day.start - dayMs || point >= day.start) return false;
    const roles = replay?.at(Math.min(observed, day.start));
    const admitsRole = (role: "launch" | "current") => {
      const link = row.links.find(link => link.role === role || link.role === "both");
      const raw = roles?.[role];
      return raw === null ? !link : !!(link && raw &&
        precedingTickets?.get(link.ticketId)?.project === project &&
        resolved.get(link.ticketId)?.id && resolved.get(link.ticketId)?.id === resolved.get(raw)?.id);
    };
    // A withheld role in a safely identified observation is enough for
    // partial coverage, never for a count. Refuse an unverified identity.
    if (!project || sourceTime(start.timestamp) !== sourceTime(row.startedAt) || !roles ||
        (!row.linkGaps?.launch && !admitsRole("launch")) ||
        (!row.linkGaps?.current && !admitsRole("current"))) precedingFailed = true;
    return true;
  }

  for (const candidate of candidates) {
    const run = candidate.run;
    if (candidate.unknownEvent) deploymentsCoverage = "partial";
    if (!DEPLOYMENT_ID.test(run.deployment_id)) { deploymentsCoverage = "partial"; continue; }
    const start = compactStart(candidate);
    const terminalOnly = start ? undefined : compactUnstartedExit(candidate, day);
    if (!start && !terminalOnly) {
      const completed = sourceTime(run.completed_at);
      if (run.started_at !== null || completed === undefined || (completed > day.start && completed <= day.until))
        deploymentsCoverage = "partial";
      continue;
    }

    const replay = start ? compactAssociations(candidate, start, resolved) : undefined;
    const current = replay?.at(day.until);
    const launchId = start?.ticket_id;
    const currentId = terminalOnly ? run.ticket_id : current?.current;
    const launchTicket = launchId ? resolved.get(launchId) : undefined;
    const currentTicket = currentId ? resolved.get(currentId) : undefined;
    if (launchTicket && currentTicket && launchTicket.project !== currentTicket.project) {
      deploymentsCoverage = "partial";
      continue;
    }
    const project = admitCompactDeployment(admission, run, replay ? launchTicket?.project ?? currentTicket?.project : undefined);
    const prior = priorRuns.get(run.deployment_id);
    const observation = start ? observeRun(candidate, start, day, prior, previous?.observedAt)
      : { observation: terminalOnly, gap: false, needPreceding: false };
    const warning = observation.gap || (start && observation.needPreceding && precedingWarns(run.deployment_id, start, replay, project));
    if (!project) {
      if (observation.observation || warning) deploymentsCoverage = "partial";
      continue;
    }
    if (warning) deploymentsCoverage = "partial";
    if (!observation.observation) continue;

    const links: CompactDeployment["links"] = [];
    const linkGaps: NonNullable<CompactDeployment["linkGaps"]> = {};
    function role(name: "launch" | "current", raw: string | null | undefined, ticket: ReturnType<TicketRead["resolve"]>) {
      if (raw === null) return;
      if (!ticket || ticket.project !== project) {
        if (raw && recordGaps?.has(raw) && ticketsCoverage === "complete") ticketsCoverage = "partial";
        const state: AssociationGap = raw && (ticket || denied.has(raw)) ? "withheld" : "unknown";
        linkGaps[name] = state;
        deploymentsCoverage = "partial";
        return;
      }
      const already = links.find(link => link.ticketId === ticket.id);
      if (already) already.role = "both";
      else links.push({ ticketId: ticket.id, role: name });
      if (!tickets.has(ticket.id)) {
        tickets.set(ticket.id, { id: ticket.id, project, title: textOf(ticket.title), work: "linked",
          created: created.has(ticket.id), done: false });
      }
      if (ticket.title.state === "withheld") ticketsCoverage = "partial";
    }
    role("launch", launchId, launchTicket);
    role("current", currentId, currentTicket);
    const row: CompactDeployment = {
      id: run.deployment_id, ...observation.observation, links,
      ...(Object.keys(linkGaps).length ? { linkGaps } : {}),
    };
    if (prior && earlier !== undefined && replay?.provesTransition(earlier, day.until, project)) {
      const old = replay.at(earlier);
      const previousCurrent = prior.links.find(link => link.role !== "launch")?.ticketId;
      const resolvedOld = old.current && resolved.get(old.current)?.id;
      if (resolvedOld && previousCurrent && resolvedOld === resolved.get(previousCurrent)?.id) {
        eligibleReassignments.add(row.id);
      }
    }
    deployments.push(row);
  }

  const byId = new Map(deployments.map(row => [row.id, row]));
  if (previous) {
    for (const prior of previous.deployments) {
      const next = byId.get(prior.id);
      const previousPoint = prior.result === "running" ? Math.min(Date.parse(previous.observedAt), day.end - 1) :
        prior.lastKnownAt ? Date.parse(prior.lastKnownAt) : undefined;
      // A single recorded exit can still contradict a previously verified
      // observation. Apply the same lower bound to terminal and open rows.
      const nextPoint = next?.endedAt ?? next?.lastKnownAt;
      if (!next || next.startedAt !== prior.startedAt ||
          (prior.endedAt !== null && (next.endedAt !== prior.endedAt || next.result !== prior.result)) ||
          (previousPoint !== undefined && next.result !== "running" &&
            (!nextPoint || Date.parse(nextPoint) < previousPoint))) {
        priorPreserved = false;
        continue;
      }
      const matches = (role: "launch" | "current") => {
        const old = prior.links.find(link => link.role === role || link.role === "both");
        if (!old) return true;
        const comparable = resolved.get(old.ticketId)?.id;
        return !!comparable && (next.links.some(link => link.ticketId === comparable && (link.role === role || link.role === "both")) ||
          (role === "current" && eligibleReassignments.has(prior.id) && !next.linkGaps?.current));
      };
      priorPreserved &&= matches("launch") && matches("current");
    }
    for (const old of previous.tickets) {
      const comparable = resolved.get(old.id)?.id;
      const next = comparable ? tickets.get(comparable) : undefined;
      if (!next && old.work === "linked" && comparable &&
          previous.deployments.some(run => eligibleReassignments.has(run.id) &&
            run.links.some(link => link.ticketId === old.id && link.role === "current"))) continue;
      const flags = comparable ? earlierFlags.get(comparable) : undefined;
      const hadComment = old.work === "comment" || old.work === "comment_and_change";
      const hadChange = old.work === "change" || old.work === "comment_and_change";
      priorPreserved &&= !!next && (!hadComment || !!flags?.comment) && (!hadChange || !!flags?.change) &&
        (!old.created || !!flags?.created) && (!old.done || !!flags?.done) &&
        (old.title === null || next.title !== null);
    }
  }

  return {
    facts: { version: 1, date, timezone, observedAt: iso(cutoff),
      coverage: { tickets: ticketsCoverage, deployments: deploymentsCoverage },
      tickets: [...tickets.values()].sort((a, b) => a.id.localeCompare(b.id)),
      deployments: deployments.sort((a, b) => a.id.localeCompare(b.id)),
    },
    priorPreserved: priorPreserved && !(previous && precedingFailed),
    accessUnchanged() {
      try {
        const current = admitRepositories(budget.share(ACTIVITY_SHARES.admission));
        return initialAccess === accessIdentity(current, loadSensitivePatterns());
      } catch { return false; }
    },
    precedingUnchanged() {
      if (!preceding) return true;
      try { return getVersion(readCompactDay(getAiUsageDir, precedingDate, cutoff)) === getVersion(preceding); }
      catch { return false; }
    },
  };
}
