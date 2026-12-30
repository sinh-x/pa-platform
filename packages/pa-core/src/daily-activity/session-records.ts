import { join } from "node:path";
import { getDeploymentsDir } from "../paths.js";
import { admitDeployment, admitFields, lostRoot, textOf, type FieldContext } from "./admission.js";
import type { ActivityBudget } from "./budget.js";
import { SESSION_OUTCOMES, type ActivitySessionRecord } from "./day-view.js";
import { latestFileTime } from "./file-times.js";
import { gapReason, realFolder, sourceTime } from "./line-reader.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import type { CoverageReason } from "./model.js";
import { readProgress } from "./progress-read.js";
import type { RegistryDayRead, RegistryEventRow } from "./registry-read.js";
import { classifySessionEnd, type SessionEnd } from "./session-end.js";

export interface SessionRead {
  sessions: ActivitySessionRecord[];
  reasons: Record<"registry" | "activity-log" | "task" | "file-time", Set<CoverageReason>>;
}

const instant = (value: string | null | undefined): number | undefined => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? undefined : at;
};

/** Turn registry rows into session records, and look for dated activity in the
 * folders of those runs that can matter to the day. Files come last, and their
 * time starts only then. */
export function readSessions(day: LocalDay, read: RegistryDayRead, access: Omit<FieldContext, "project">, budgets: { progress: ActivityBudget; files(): ActivityBudget }): SessionRead {
  const reasons: SessionRead["reasons"] = { registry: new Set(), "activity-log": new Set(), task: new Set(), "file-time": new Set() };
  const events = eventsByRun(read.events), sessions = admittedRuns(read, events, access);
  // Without its folder, a run that started or ended on the day could belong to any project. Say so, and nothing else.
  if (read.deployments.some(row => {
    const end = endOf(events.get(row.deployment_id) ?? []), times = [sourceTime(row.started_at), end?.kind === "exit" ? instant(end.occurredAt) : undefined];
    return times.some(at => at !== undefined && inLocalDay(day, at)) && lostRoot(access.admission, row);
  })) reasons.registry.add("run-project-unknown");
  let root: string;
  try { root = realFolder(getDeploymentsDir()); }
  catch (error) {
    for (const source of ["activity-log", "task", "file-time"] as const) if (sessions.length) reasons[source].add(gapReason(error));
    return { sessions, reasons };
  }
  const silent: { run: ActivitySessionRecord; folder: string; from: number; to: number }[] = [];
  for (const run of sessions) {
    const { end } = run, start = instant(run.startedAt), exit = end?.kind === "exit" ? instant(end.occurredAt) : undefined;
    const closed = exit ?? instant(end?.kind === "administrative" ? end.settledAt : end?.kind === "unknown" ? end.recordedAt : null);
    if ((start !== undefined && start >= day.until) || (exit !== undefined && exit < day.start)) continue;
    const earlier = start !== undefined && start < day.start;
    // An unknown writer may have recorded a real end inside the day.
    if (earlier && end?.kind === "unknown" && closed !== undefined && inLocalDay(day, closed)) reasons.registry.add("end-time-unknown");

    // Only a real exit ends the work. PA can close the record of a run that goes on.
    const window = { id: run.id, runtime: run.runtime, folder: join(root, run.id), from: Math.max(day.start, start ?? day.start), to: Math.min(day.until, (exit ?? Infinity) + 1), closed };
    const progress = readProgress(window, budgets.progress);
    run.activity = progress.activity;
    for (const reason of progress.log) reasons["activity-log"].add(reason);
    for (const reason of progress.tasks) reasons.task.add(reason);

    // File times are the last resort, for an earlier run that could be open and left nothing better.
    const couldBeOpen = end === null ? run.status === "running" : closed !== undefined && closed >= day.start && !(exit !== undefined && inLocalDay(day, exit));
    if (earlier && couldBeOpen && !run.activity.length) silent.push({ ...window, to: Math.min(day.until, (closed ?? Infinity) + 1), run });
  }
  const budget = budgets.files();
  for (const { run, folder, from, to } of silent) {
    const files = latestFileTime(folder, from, to, budget);
    for (const reason of files.reasons) reasons["file-time"].add(reason);
    if (files.at !== null) run.activity = [{ at: new Date(files.at).toISOString(), evidence: "possible" }];
    // A file keeps only its last time. For a past day, or after a newer write,
    // finding nothing does not show that nothing happened.
    else if (day.cutoff >= day.end || files.later) reasons["file-time"].add("file-history-unknown");
  }
  return { sessions, reasons };
}

/** The registry events of each run, in recorded order. */
function eventsByRun(events: readonly RegistryEventRow[]): Map<string | null, RegistryEventRow[]> {
  const runs = new Map<string | null, RegistryEventRow[]>();
  for (const event of events) {
    const own = runs.get(event.deployment_id);
    if (own) own.push(event); else runs.set(event.deployment_id, [event]);
  }
  return runs;
}

function admittedRuns(read: RegistryDayRead, events: ReadonlyMap<string | null, RegistryEventRow[]>, access: Omit<FieldContext, "project">): ActivitySessionRecord[] {
  const sessions = read.deployments.flatMap((row): ActivitySessionRecord[] => {
    const project = admitDeployment(access.admission, row);
    if (project === undefined) return [];
    const context = { ...access, project }, fields = admitFields("session", row, context), id = textOf(fields.deployment_id);
    if (id === null) return [];
    const own = events.get(id) ?? [], launch = own.find(event => event.event === "started"), status = textOf(fields.status);
    const launched = launch ? admitFields("session-event", launch, context).ticket_id : undefined;
    return [{
      id, repo: project,
      launchTicket: launched ? textOf(launched) : null, currentTicket: textOf(fields.ticket_id),
      ticketWithheld: { launch: launched?.state === "withheld", current: fields.ticket_id.state === "withheld" },
      team: textOf(fields.team), mode: textOf(fields.mode), runtime: textOf(fields.runtime), objective: fields.objective,
      status: SESSION_OUTCOMES.find(outcome => outcome === status) ?? "unknown",
      startedAt: textOf(fields.started_at), end: endOf(own), activity: [],
    }];
  });
  // Newest first, so a limit leaves out the runs that most likely ended long ago without a record.
  return sessions.sort((a, b) => (instant(b.startedAt) ?? 0) - (instant(a.startedAt) ?? 0) || (a.id < b.id ? -1 : 1));
}

/** A real exit outweighs any settlement, whichever PA recorded first. */
function endOf(events: readonly RegistryEventRow[]): SessionEnd | null {
  const ends = events.map(classifySessionEnd).filter(end => end !== null);
  return ends.filter(end => end.kind === "exit").at(-1) ?? ends.at(-1) ?? null;
}
