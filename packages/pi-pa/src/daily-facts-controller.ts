import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { dashboardDate, dashboardDayStart, readVisibleCompactFacts, validDashboardDay,
  type CompactFacts } from "@pa-platform/pa-core";
import { collectWithPa, type Collector, type Operation, type CollectionResult, type FailureReason } from "./daily-facts-runner.js";

export interface DailyFactsOptions {
  now?: () => number;
  read?: typeof readVisibleCompactFacts;
  collect?: Collector;
}
type Status = "ready" | "selected" | "queued" | "running" | "failed" | "conflict" | "unconfirmed" | "unresolved";
interface Visit {
  id: string;
  order: number;
  at: number;
  date?: string;
  status?: Status;
  reason?: FailureReason;
  operation?: Operation;
  submitted?: boolean;
  expected?: string | null;
  retry?: string;
  confirmed?: string;
  expires: number;
  page?: { token: string; identity: string; offset: number };
}
type Saved = Awaited<ReturnType<typeof readVisibleCompactFacts>>;
const version = (s: Saved) => s.state === "observed" ? s.version : null;
const dayEnd = (date: string) => dashboardDayStart(date) + 86_400_000;
const completed = (date: string, saved: Saved) =>
  saved.state === "observed" && Date.parse(saved.facts.observedAt) >= dayEnd(date);

const reply = (status: number, body: object) => ({ status, body });
const problem = (status: number, error: string) => reply(status, { error });
const pending = (v: Visit) => v.status === "queued" || v.status === "running";

function page(visit: Visit, facts: CompactFacts, file: string, cursor?: string) {
  // Bind continuation to the admitted projection too. A policy change can
  // invalidate a page without changing a byte of the saved observation.
  const { tickets, deployments, ...header } = facts;
  const identity = createHash("sha256").update(file).update(JSON.stringify(facts)).digest("hex");
  if (cursor && (visit.page?.token !== cursor || visit.page.identity !== identity)) return;
  const start = cursor ? visit.page!.offset : 0;
  const total = tickets.length + deployments.length;
  let end = start, size = 1024;
  for (; end < total; end++) {
    const row = end < tickets.length ? tickets[end] : deployments[end - tickets.length];
    size += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size > 2 * 1024 * 1024) break;
  }
  if (end === start && end < total) throw Error("Oversized row");
  visit.page = end < total ? { token: randomUUID(), identity, offset: end } : undefined;
  return { ...header, tickets: tickets.slice(start, end),
    deployments: deployments.slice(Math.max(0, start - tickets.length), Math.max(0, end - tickets.length)),
    totalTickets: tickets.length, totalDeployments: deployments.length, next: visit.page?.token };
}

/** A clock request establishes visit order, even on a coarse or frozen clock.
 * Only collect admits work. Neither status polling nor preview reads can enqueue. */
export function dailyFactsController(options: DailyFactsOptions = {}) {
  const { now = Date.now, read = readVisibleCompactFacts, collect = collectWithPa } = options;
  const visits = new Map<string, Visit>();
  const failedFinalizations = new Map<string, string>();
  const queue = new Map<string, Visit[]>();
  const controller = new AbortController();
  let order = 0, reading = false;
  let selecting: { date: string; changed: boolean } | undefined;
  let unresolved: (() => boolean) | undefined;
  let retiredThrough = 0;
  let active: { date: string; cutoff: number; visits: Visit[]; leader: Visit } | undefined;

  function finish(visit: Visit, state: Status) {
    visit.status = state;
    visit.expires = now() + 600_000;
  }
  function clock() {
    const at = now();
    for (const [id, v] of visits) if (v.expires <= at && !pending(v)) visits.delete(id);
    if (visits.size >= 256) return problem(503, "busy");
    // Only a fresh visit after proven group exit may reserve the slot.
    // Old handles, including requests held in transit, cannot restart work.
    if (unresolved?.()) {
      retiredThrough = order;
      unresolved = undefined;
    }
    const id = randomUUID();
    visits.set(id, { id, order: ++order, at, expires: at + 60_000 });
    return reply(200, { visit: id, today: dashboardDate(at) });
  }

  async function readAfterCollection(date: string) {
    for (let attempt = 0; ; attempt++) {
      try { return await read(date, now()); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "busy" || attempt >= 2) throw error;
        await delay(200 * (attempt + 1), undefined, { signal: controller.signal });
      }
    }
  }

  async function drain() {
    if (active || controller.signal.aborted || unresolved) return;
    const next = queue.entries().next().value;
    if (!next) return;
    const [date, group] = next;
    queue.delete(date);
    const job = { date, cutoff: order, visits: group, leader: group[0]! };
    active = job;
    const leader = job.leader;
    for (const v of group) v.status = "running";
    let outcome: CollectionResult = { state: "unconfirmed" };
    let state: Status = "unconfirmed";
    try {
      if (leader.at < dayEnd(date) && now() >= dayEnd(date)) {
        outcome = { state: "conflict" };
      } else {
        outcome = await collect({ version: "pa-facts-selection/v1", requestId: randomUUID(), date,
          operation: leader.operation!, expectedVersion: leader.expected!, visitAt: new Date(leader.at).toISOString() },
          controller.signal);
      }
      if (outcome.state === "unresolved") {
        unresolved = outcome.groupExited ?? (() => false);
        state = "unresolved";
        for (const pendingGroup of queue.values()) for (const v of pendingGroup) finish(v, state);
        queue.clear();
        return;
      }
      const installed = await readAfterCollection(date);
      const current = version(installed);
      if (outcome.state === "saved") {
        state = installed.state === "observed" && current === outcome.version &&
          installed.facts.observedAt === outcome.observedAt ? "ready" : "conflict";
        if (state === "ready") {
          // A selection may still be reading the replaced file. Have it
          // reread on the same visit before issuing an operation.
          if (selecting?.date === date) selecting.changed = true;
          // Follow only a chain of this listener's verified replacements.
          // A continuation still has to match its original projection.
          for (const v of visits.values()) {
            if (v.date !== date) continue;
            if (v.status === "ready" && v.confirmed === leader.expected)
              v.confirmed = current!;
            // The client may have selected before the save and held its
            // POST until after settlement. Do not queue it here or extend
            // its lifetime. PA still checks this exact version on submit.
            if (v.status !== "selected" || v.expected !== leader.expected || v.retry) continue;
            if (v.at >= dayEnd(date) && completed(date, installed)) {
              v.confirmed = current!;
              v.status = "ready";
            } else {
              v.expected = current;
              v.operation = v.at < dayEnd(date) ? "refresh-today" : "finalize-past";
            }
          }
        }
      } else if (outcome.state === "reused") {
        state = leader.at >= dayEnd(date) && completed(date, installed) ? "ready" : "conflict";
      } else state = outcome.state;
      if (state === "ready") for (const v of group) v.confirmed = current!;
      // Only the exact private receipt (or unchanged prior bytes on known
      // failure) permits pending visits to follow a different file identity.
      const waiting = queue.get(date);
      if (waiting) {
        const keep: Visit[] = [];
        for (const v of waiting) {
          if (v.at < dayEnd(date) && now() >= dayEnd(date)) {
            finish(v, state === "unconfirmed" ? state : "conflict");
          } else if (state !== "unconfirmed" && v.at >= dayEnd(date) && completed(date, installed)) {
            v.confirmed = current!;
            finish(v, "ready");
          } else if (state === "ready" && outcome.state === "saved" &&
              (v.expected === leader.expected || v.expected === current)) {
            v.expected = current;
            v.operation = v.at < dayEnd(date) ? "refresh-today" : "finalize-past";
            keep.push(v);
          } else if ((state === "failed" || (outcome.state === "conflict" &&
              leader.at < dayEnd(date) && v.at >= dayEnd(date))) &&
              current === leader.expected && current === v.expected &&
              leader.operation !== "finalize-past") keep.push(v);
          else finish(v, state === "unconfirmed" ? state : "conflict");
        }
        if (keep.length) queue.set(date, keep);
        else queue.delete(date);
      }
    } catch {
      for (const v of queue.get(date) ?? []) finish(v, "unconfirmed");
      queue.delete(date);
    } finally {
      if (leader.operation === "finalize-past" && state !== "ready" && leader.expected) {
        failedFinalizations.set(date, leader.expected);
      }
      if (state === "ready") failedFinalizations.delete(date);
      for (const v of group) {
        if (state === "failed" && outcome.state === "failed") v.reason = outcome.reason;
        finish(v, state);
      }
      active = undefined;
      void drain();
    }
  }

  function submit(v: Visit, retry?: string) {
    const date = v.date!;
    if (v.submitted || !v.operation) return problem(409, "selection");
    if (unresolved) return problem(503, "unresolved");
    if (v.order <= retiredThrough) return problem(409, "selection");
    // A verified past winner can settle an outstanding selection while
    // its first POST is still in transit. Acknowledge that POST only once.
    if (v.status === "ready" && retry === undefined) {
      v.submitted = true;
      return reply(200, { date, state: "ready" });
    }
    if (v.status !== "selected" || retry !== v.retry) return problem(409, "selection");
    if (failedFinalizations.get(date) === v.expected && !retry) return problem(409, "retry");
    if (v.at < dayEnd(date) && now() >= dayEnd(date)) return problem(409, "midnight");
    if (v.operation === "finalize-past" && failedFinalizations.size >= 256 && !failedFinalizations.has(date))
      return problem(503, "busy");
    if (!queue.has(date) && queue.size >= 8) return problem(503, "busy");
    if (retry) {
      for (const other of visits.values()) {
        if (other !== v && other.retry && other.date === date && other.expected === v.expected) finish(other, "conflict");
      }
      v.retry = undefined;
    }
    if (active?.date === date && v.order <= active.cutoff && v.operation === active.leader.operation &&
        v.expected === active.leader.expected && (v.at < dayEnd(date)) === (active.leader.at < dayEnd(date))) {
      active.visits.push(v);
      v.status = "running";
    } else {
      const group = queue.get(date) ?? [];
      // A new visit can see the just-published file before the active
      // command returns its receipt. Keep each original selection until
      // drain verifies it. Never merge unrelated versions behind other dates.
      if (active?.date !== date) {
        if (v.at >= dayEnd(date)) {
          for (const other of group) if (other.at < dayEnd(date)) finish(other, "conflict");
        }
        if (group.some(other => pending(other) && (other.expected !== v.expected ||
            v.operation !== other.operation))) return problem(409, "conflict");
      }
      v.status = "queued";
      group.push(v);
      queue.set(date, group.filter(pending));
      void drain();
    }
    v.submitted = true;
    return reply(202, { date, state: v.status });
  }

  async function handle(action: string, query: string | undefined, id?: string, retry?: string, cursor?: string) {
    if (action === "clock") return query === undefined && !id && !retry && !cursor ? clock() : problem(400, "request");
    const date = query?.slice(5);
    if (!date || query !== "date=" + date || !validDashboardDay(date) ||
        (retry !== undefined && action !== "collect") || (cursor !== undefined && action !== "status")) return problem(400, "request");
    const v = id && visits.get(id);
    if (!v || (v.expires <= now() && !pending(v)) || date > dashboardDate(v.at) ||
        (v.date && v.date !== date)) return problem(409, "visit");
    if (action === "collect") return v.date === date ? submit(v, retry) : problem(409, "visit");
    if (action !== "selection" && action !== "status") return problem(404, "route");
    if (action === "status" && !v.status) return problem(409, "visit");
    if (action === "status" && pending(v) && !cursor) return reply(202, { date, state: v.status });
    if (action === "selection" && pending(v)) return problem(409, "selection");
    if (reading) return problem(503, "busy");
    reading = true;
    try {
      v.date = date;
      if (!v.status) selecting = { date, changed: false };
      const saved = await read(date, now());
      if (!v.status) {
        if (v.expires <= now()) return problem(409, "visit");
        if (selecting?.changed) return problem(503, "busy");
        v.expected = version(saved);
        if (v.at >= dayEnd(date) && completed(date, saved)) {
          v.confirmed = v.expected!;
          v.status = "ready";
        }
        else {
          v.status = "selected";
          v.operation = saved.state === "absent" ? "create" : v.at < dayEnd(date) ? "refresh-today" : "finalize-past";
          if (v.operation === "finalize-past" && failedFinalizations.get(date) === v.expected) v.retry = randomUUID();
        }
      }
      if (cursor && !v.page) return problem(409, "changed");
      if (!cursor && v.status === "ready" && v.confirmed !== version(saved) &&
          active?.date === date && active.leader.expected === v.confirmed) {
        return reply(202, { date, state: "running" });
      }
      const facts = saved.state === "observed" ? page(v, saved.facts, saved.version, cursor) : undefined;
      if (cursor && !facts) return problem(409, "changed");
      if (v.status === "ready" && (!facts || v.confirmed !== version(saved))) return problem(409, "changed");
      return reply(200, { date, state: v.status, facts, retry: v.retry, reason: v.reason });
    } catch (error) {
      return error instanceof Error && error.message === "busy"
        ? problem(503, "busy") : problem(503, "unavailable");
    } finally { selecting = undefined; reading = false; }
  }
  return { handle, today: () => dashboardDate(now()), close: () => controller.abort() };
}
