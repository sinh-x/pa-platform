import { Worker, parentPort, workerData } from "node:worker_threads";
import { admitCompactDeployment, admitRepositories } from "../daily-activity/admission.js";
import { ACTIVITY_SHARES, ActivityBudget } from "../daily-activity/budget.js";
import { sourceTime } from "../daily-activity/line-reader.js";
import { readTickets, type TicketRead } from "../daily-activity/ticket-records.js";
import { getAiUsageDir, getTicketsDir } from "../paths.js";
import { readCompactRegistry } from "../registry/daily-facts-read.js";
import { screenDashboardTicketProse } from "../registry/session-objectives.js";
import { loadSensitivePatterns } from "../sensitive-patterns.js";
import { CompactTicketSnapshotError, withCompactTicketSnapshot } from "../tickets/daily-facts-lock.js";
import { compactAssociations } from "./compact-collection.js";
import type { CompactCoverage, CompactDeployment, CompactTicket } from "./compact-model.js";
import { compactStart, compactUnstartedExit } from "./compact-origin.js";
import { CompactStoreError, readCompactDay } from "./compact-store.js";
import { dayMs, dayStart, timezone } from "./model.js";

/** Read the saved observation and independently apply today's data admission.
 * Saved identities do not grant access and the reader does not collect dated work. */
export async function readVisibleCompactFacts(date: string, now: number) {
  const saved = readCompactDay(getAiUsageDir, date, now);
  if (saved.state === "absent") return saved;
  const { facts, version } = saved;
  const budget = new ActivityBudget();
  const admission = admitRepositories(budget.share(ACTIVITY_SHARES.admission));
  const patterns = loadSensitivePatterns();
  const start = dayStart(date), end = start + dayMs, cutoff = Date.parse(facts.observedAt);
  const day = { date, timezone, start, end, cutoff, until: Math.min(end, cutoff) };
  const coverage: { tickets: CompactCoverage; deployments: CompactCoverage } = { ...facts.coverage };
  const ids = new Set(facts.tickets.map(ticket => ticket.id));
  let candidates: ReturnType<typeof readCompactRegistry> = [];
  try {
    if (facts.deployments.length) {
      candidates = readCompactRegistry(day, facts.deployments.map(run => run.id), budget.share(ACTIVITY_SHARES.registry), true);
    }
    for (const candidate of candidates) {
      if (candidate.run.ticket_id) ids.add(candidate.run.ticket_id);
      for (const event of candidate.events) {
        if (event.ticket_id) ids.add(event.ticket_id);
        if (event.previous_ticket_id) ids.add(event.previous_ticket_id);
      }
    }
  } catch {
    candidates = [];
    coverage.deployments = "unavailable";
  }
  const resolved = new Map<string, ReturnType<TicketRead["resolve"]>>();
  try {
    if (ids.size) await withCompactTicketSnapshot(getTicketsDir(), (empty, deadline) => {
      if (empty) return;
      const source = readTickets(day, ids, { admission, patterns },
        budget.share({ ...ACTIVITY_SHARES.tickets, collectionMs: deadline - performance.now() }), "saved-ids");
      for (const id of ids) resolved.set(id, source.resolve(id));
      if (!source.tickets().length && source.reasons.size) coverage.tickets = "unavailable";
    });
  } catch (error) {
    if (error instanceof CompactTicketSnapshotError && error.reason === "busy") throw error;
    resolved.clear();
    coverage.tickets = "unavailable";
  }

  const tickets = new Map<string, CompactTicket>();
  const represented = new Map<string, string>();
  for (const row of facts.tickets) {
    const current = resolved.get(row.id);
    // A different ID is returned only after validating each move against
    // the audit and current admission. Do not reroute an unchanged ID.
    if (!current || (current.id === row.id && current.project !== row.project)) {
      if (coverage.tickets === "complete") coverage.tickets = "partial";
      continue;
    }
    const screen = row.title === null ? undefined : screenDashboardTicketProse(row.title, patterns);
    const title = current.title.state === "withheld" || screen?.state !== "available" ? null : screen.text;
    if (title === null && row.title !== null && coverage.tickets === "complete") coverage.tickets = "partial";
    const prior = tickets.get(current.id);
    if (prior) {
      // Conflicting saved rows that now point to one ticket cannot safely be merged by guessing.
      if (coverage.tickets === "complete") coverage.tickets = "partial";
      continue;
    }
    tickets.set(current.id, { ...row, id: current.id, project: current.project, title });
    represented.set(row.id, current.id);
  }

  const byRun = new Map(candidates.map(candidate => [candidate.run.deployment_id, candidate]));
  const deployments: CompactDeployment[] = [];
  const linked = new Set<string>();
  for (const row of facts.deployments) {
    const candidate = byRun.get(row.id);
    const original = candidate && compactStart(candidate);
    const terminalOnly = candidate && !original && compactUnstartedExit(candidate, day);
    const admitted = original
      ? sourceTime(original.timestamp) === sourceTime(row.startedAt)
      : terminalOnly && row.startedAt === null && row.endedAt === terminalOnly.endedAt && row.result === terminalOnly.result;
    if (!admitted || !candidate) {
      if (coverage.deployments === "complete") coverage.deployments = "partial";
      continue;
    }
    const replay = original ? compactAssociations(candidate, original, resolved) : undefined;
    const roles = replay?.at(day.until);
    const launch = original?.ticket_id ? resolved.get(original.ticket_id) : undefined;
    const currentId = terminalOnly ? candidate.run.ticket_id : roles?.current;
    const current = currentId ? resolved.get(currentId) : undefined;
    const project = admitCompactDeployment(admission, candidate.run, replay ? launch?.project ?? current?.project : undefined);
    if (!project || (launch && current && launch.project !== current.project)) {
      if (coverage.deployments === "complete") coverage.deployments = "partial";
      continue;
    }
    const gaps = { ...row.linkGaps };
    const links: CompactDeployment["links"] = [];
    for (const link of row.links) {
      const id = represented.get(link.ticketId);
      const admittedTicket = id && tickets.get(id)?.project === project;
      const keepLaunch = admittedTicket && link.role !== "current" && launch?.id === id;
      const keepCurrent = admittedTicket && link.role !== "launch" && current?.id === id;
      if (id && (keepLaunch || keepCurrent)) {
        links.push({ ticketId: id, role: keepLaunch && keepCurrent ? "both" : keepLaunch ? "launch" : "current" });
        linked.add(id);
      }
      if ((!keepLaunch && link.role !== "current") || (!keepCurrent && link.role !== "launch")) {
        if (!keepLaunch && link.role !== "current") gaps.launch = "withheld";
        if (!keepCurrent && link.role !== "launch") gaps.current = "withheld";
        if (coverage.deployments === "complete") coverage.deployments = "partial";
      }
    }
    if (!row.links.length && !row.linkGaps && (roles?.launch !== null || roles?.current !== null)) {
      if (coverage.deployments === "complete") coverage.deployments = "partial";
      continue;
    }
    deployments.push({ ...row, links, ...(Object.keys(gaps).length ? { linkGaps: gaps } : {}) });
  }
  return { state: "observed" as const, version, facts: { ...facts, coverage, deployments,
    tickets: [...tickets.values()].filter(ticket => ticket.work !== "linked" || linked.has(ticket.id)),
  } };
}

// Decode and re-admit off the listener thread. A large day must not block
// the collection watchdog, status requests or the other dashboard views.
async function readInWorker() {
  const { date, now } = workerData;
  const result = await readVisibleCompactFacts(date, now);
  if (result.state === "observed") {
    const current = readCompactDay(getAiUsageDir, date, Date.now());
    if (current.state !== "observed" || current.version !== result.version) throw Error("busy");
  }
  parentPort!.postMessage(result);
}
if (parentPort && workerData?.compactDashboard === true) void readInWorker().catch(error => {
  // A concurrent atomic replacement can also interrupt the store's own
  // double read. Return no bytes and let the same visit retry its read.
  if (error instanceof CompactStoreError && error.reason === "conflict") throw Error("busy");
  throw error;
});

export const compactDashboardWorker: typeof readVisibleCompactFacts = (date, now) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { compactDashboard: true, date, now },
    });
    const timer = setTimeout(() => void worker.terminate(), 12_000);
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(Error("Daily Facts unavailable"));
    });
  });
