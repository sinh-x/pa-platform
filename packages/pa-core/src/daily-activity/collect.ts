import { loadSensitivePatterns } from "../sensitive-patterns.js";
import { admitRepositories, type Admission } from "./admission.js";
import { ACTIVITY_SHARES, ActivityBudget } from "./budget.js";
import type { ActivityEventRecord, ActivityRecords } from "./day-view.js";
import { readApprovals } from "./delivery-records.js";
import { gapReason } from "./line-reader.js";
import type { LocalDay } from "./local-day.js";
import { activityKey, type ActivitySource, type CoverageReason, type SourceCoverage } from "./model.js";
import { readRegistryDay } from "./registry-read.js";
import { readSessions } from "./session-records.js";
import { readTickets } from "./ticket-records.js";

/** Read one day from PA's own records: registered projects first, then runs,
 * their logs, tasks and files, then approvals and tickets. Writes nothing. A
 * source that fails gets a reason, and the others go on.
 *
 * Synchronous, as the registry read requires. Git is not read yet. */
export function collectActivity(day: LocalDay, budget = new ActivityBudget()): { records: ActivityRecords; coverage: SourceCoverage[] } {
  const cutoffAt = new Date(day.cutoff).toISOString();
  const covered = (source: ActivitySource, reasons: Iterable<CoverageReason>, unavailable = false): SourceCoverage => {
    const found = [...new Set(reasons)].sort();
    return { source, state: unavailable ? "unavailable" : found.length ? "partial" : "complete", reasons: found, readAt: new Date().toISOString(), cutoffAt };
  };
  const nothing = (reason: CoverageReason) => ({
    records: { tickets: [], sessions: [], commits: [], events: [] },
    coverage: (["registry", "activity-log", "task", "file-time", "delivery", "ticket", "git"] as const).map(source => covered(source, [source === "git" ? "source-not-read" : reason], true)),
  });

  let admission: Admission, patterns: ReturnType<typeof loadSensitivePatterns>;
  try { patterns = loadSensitivePatterns(); } catch { return nothing("screening-unavailable"); }
  try { admission = admitRepositories(budget); } catch (error) { return nothing(gapReason(error)); }
  if (admission.reasons.includes("repositories-unavailable")) return nothing("repositories-unavailable");
  const access = { admission, patterns }, share = (reader: keyof typeof ACTIVITY_SHARES) => budget.share(ACTIVITY_SHARES[reader]);

  const registry = readRegistryDay(day, share("registry")), unread = registry.coverage.state === "unavailable";
  const { sessions, reasons } = readSessions(day, registry, access, { progress: share("progress"), files: share("files") });
  // Without the registry, nobody knows which logs, tasks and files to look for.
  const perRun = (source: "activity-log" | "task" | "file-time") => unread ? covered(source, ["source-not-read"], true) : covered(source, reasons[source]);
  const coverage = [
    { ...registry.coverage, ...(unread ? {} : covered("registry", [...registry.coverage.reasons, ...admission.reasons, ...reasons.registry])), readAt: registry.coverage.readAt },
    perRun("activity-log"), perRun("task"), perRun("file-time"),
  ];

  const delivery = readApprovals(day, admission, share("delivery"));
  coverage.push(covered("delivery", [...delivery.reasons, ...admission.reasons]));

  const wanted = [...sessions.flatMap(run => [run.launchTicket, run.currentTicket]), ...delivery.approvals.map(item => item.ticket)].filter(id => id !== null);
  const tickets = readTickets(day, wanted, access, share("tickets"));
  coverage.push(covered("ticket", [...tickets.reasons, ...admission.reasons]), covered("git", ["source-not-read"], true));

  const runs = new Map(sessions.map(run => [run.id, run.repo]));
  const approvals = delivery.approvals.flatMap((item): ActivityEventRecord[] => {
    const ticket = tickets.resolve(item.ticket);
    if (!ticket) return [];
    return [{
      key: activityKey("delivery", item.nativeId), source: "delivery", nativeId: item.nativeId, sourceOrder: item.order, kind: "delivery",
      occurredAt: item.at, observedAt: null, confidence: "recorded", project: ticket.project, ticketId: ticket.id, repo: null,
      // Name a run only when the registry admits it for the same project.
      ...(item.deploymentId !== null && runs.get(item.deploymentId) === ticket.project ? { deploymentId: item.deploymentId } : {}),
      action: item.action, actor: { state: "withheld" }, detail: { state: "available", value: item.detail },
    }];
  });
  return { records: { tickets: tickets.tickets, sessions, commits: [], events: [...tickets.events, ...approvals] }, coverage };
}
