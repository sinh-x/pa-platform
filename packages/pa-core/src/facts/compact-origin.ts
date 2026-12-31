import { sourceTime } from "../daily-activity/line-reader.js";
import type { LocalDay } from "../daily-activity/local-day.js";
import { classifySessionEnd } from "../daily-activity/session-end.js";
import type { CompactRegistryCandidate, CompactRegistryEvent } from "../registry/daily-facts-read.js";

const identity = ["team", "mode", "runtime", "binary", "repo", "repo_root", "worktree_root"] as const;

export function compactStart(candidate: CompactRegistryCandidate): CompactRegistryEvent | undefined {
  const [start, duplicate] = candidate.events.filter(event => event.event === "started");
  const timestamp = sourceTime(start?.timestamp);
  if (start && !duplicate && timestamp !== undefined && timestamp === sourceTime(candidate.run.started_at) &&
      identity.every(field => start[field] === candidate.run[field])) return start;
}

export function compactExitResult(status: string | null): "successful" | "partial" | "failed" {
  return status === "success" ? "successful" : status === "partial" ? "partial" : "failed";
}

/** A coherent legacy terminal can prove an in-day point even when launch evidence is absent. */
export function compactUnstartedExit(candidate: CompactRegistryCandidate, day: LocalDay) {
  const { run, events } = candidate;
  if (run.started_at !== null || events.some(event => event.event === "started" || event.event === "ticket-associated")) return;
  const [exit, duplicate] = events.filter(event => event.event === "completed" || event.event === "crashed");
  const at = sourceTime(exit?.timestamp);
  if (!exit || duplicate || at === undefined || at <= day.start || at > day.until ||
      sourceTime(run.completed_at) !== at || !exit.runtime || !exit.binary ||
      (exit.event === "crashed" ? run.status !== "crashed" : run.status !== exit.status) ||
      exit.ticket_id !== run.ticket_id || identity.some(field => exit[field] !== run[field]) ||
      classifySessionEnd(exit)?.kind !== "exit") return;
  return { startedAt: null, endedAt: new Date(at).toISOString(), result: compactExitResult(exit.status) } as const;
}
