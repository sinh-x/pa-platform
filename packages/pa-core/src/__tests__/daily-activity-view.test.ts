import assert from "node:assert/strict";
import test from "node:test";
import { buildDayView, NO_TICKET, type ActivityCommitRecord, type ActivityDayView, type ActivityEventRecord, type ActivityFilters, type ActivityRecords, type ActivitySessionRecord, type ActivityTicketRecord } from "../daily-activity/day-view.js";
import { resolveLocalDay, type LocalDay } from "../daily-activity/local-day.js";
import { activityKey, type ActivitySource, type SourceCoverage } from "../daily-activity/model.js";
import type { SessionEnd } from "../daily-activity/session-end.js";

const ZONE = "Asia/Ho_Chi_Minh";
/** A Vietnam clock time on the given December 2026 day. */
const ict = (time: string, date = 22) => `2026-12-${String(date).padStart(2, "0")}T${time.length === 5 ? `${time}:00` : time}+07:00`;
const CUTOFF = ict("17:35");
const text = (value: string) => ({ state: "available" as const, value });

function dayAt(date: string, timezone: string, now: string): LocalDay {
  const resolved = resolveLocalDay({ date, timezone, now: new Date(now) });
  assert.ok(resolved.ok);
  return resolved.day;
}
const TODAY = dayAt("2026-12-22", ZONE, CUTOFF);

const exit = (at: string): SessionEnd => ({ kind: "exit", occurredAt: at, cause: "completed" });
function run(id: string, startedAt: string | null, fields: Partial<ActivitySessionRecord> = {}): ActivitySessionRecord {
  const ticket = fields.launchTicket ?? null;
  return { id, repo: "widget", launchTicket: ticket, currentTicket: ticket, team: "builder", mode: "implement", runtime: "pi", objective: { state: "not-recorded" }, status: fields.end ? "success" : "running", startedAt, end: null, activity: [], ...fields };
}
function commit(digit: string, committedAt: string, fields: Partial<ActivityCommitRecord> = {}): ActivityCommitRecord {
  return { sha: digit.repeat(40), repo: "widget", committedAt, subject: text("Fixture change"), ticketId: null, association: fields.ticketId ? "linked" : "unassigned", run: { state: "unknown" }, ...fields };
}
function record(nativeId: string, occurredAt: string | null, fields: Partial<ActivityEventRecord> = {}): ActivityEventRecord {
  return { key: activityKey("ticket", nativeId), source: "ticket", nativeId, sourceOrder: 1, kind: "ticket-changed", occurredAt, observedAt: null, confidence: "recorded", project: "widget", repo: null, action: "status changed", actor: text("sinh"), detail: { state: "not-recorded" }, ...fields };
}
const ticket = (id: string, project = "widget"): ActivityTicketRecord => ({ id, project, title: text(`Fixture ${id}`), status: "implementing", statusObservedAt: CUTOFF });

function coverage(gaps: Partial<Record<ActivitySource, "partial" | "unavailable">> = {}): SourceCoverage[] {
  return (["registry", "ticket", "task", "activity-log", "file-time", "git", "delivery"] as const).map(source =>
    ({ source, state: gaps[source] ?? "complete", reasons: gaps[source] ? ["budget-time" as const] : [], readAt: CUTOFF, cutoffAt: CUTOFF }));
}
function view(records: Partial<ActivityRecords>, options: { day?: LocalDay; filters?: ActivityFilters; gaps?: Parameters<typeof coverage>[0] } = {}): ActivityDayView {
  return buildDayView({ day: options.day ?? TODAY, records: { tickets: [], sessions: [], commits: [], events: [], ...records }, coverage: coverage(options.gaps), filters: options.filters });
}
const known = (value: number) => ({ state: "known", value });
const row = (result: ActivityDayView, id: string | null) => {
  const found = result.rows.find(item => item.ticketId === id);
  assert.ok(found, `row ${id}`);
  return found;
};

/** Two runs and a commit on one ticket, and a manager with only a file change. */
const worked: Partial<ActivityRecords> = {
  tickets: [ticket("WID-1")],
  sessions: [
    run("d-000001", ict("06:13"), { launchTicket: "WID-1", end: exit(ict("07:00")) }),
    run("d-000002", ict("22:00", 21), { launchTicket: "WID-1", end: exit(ict("08:00")) }),
    run("d-000003", ict("09:00", 21), { mode: "manager", activity: [{ at: ict("15:00"), evidence: "possible" }] }),
  ],
  commits: [commit("a", ict("06:50"), { ticketId: "WID-1", association: "inferred" }), commit("a", ict("06:50"), { ticketId: "WID-1", association: "inferred" })],
};

test("the worked day counts three sessions and one inferred commit, and project X keeps two and one", () => {
  const whole = view(worked);
  assert.deepEqual([whole.totals.sessions.count, whole.totals.sessions.possible, whole.totals.sessions.earlier], [known(3), 1, 2]);
  assert.deepEqual(whole.totals.commits, { count: known(1), inferred: 1 });
  assert.deepEqual(whole.totals.tickets, known(1));
  assert.deepEqual(row(whole, null).sessions.ids, ["d-000003"]);

  const project = view(worked, { filters: { project: "widget" } });
  assert.deepEqual([project.totals.sessions.count, project.totals.sessions.possible], [known(2), 0]);
  assert.deepEqual(project.totals.commits, { count: known(1), inferred: 1 });
  assert.deepEqual(project.rows.map(item => item.ticketId), ["WID-1"]);
  assert.deepEqual(project.attention, []);
  // Unticketed work has no project, but its repository still finds it.
  assert.deepEqual(view(worked, { filters: { repo: "widget" } }).totals.sessions.count, known(3));
  assert.deepEqual(view(worked, { filters: { ticket: NO_TICKET } }).sessions.map(item => item.id), ["d-000003"]);
});

test("local midnight and early starts keep their local time, and nothing after the cutoff appears", () => {
  const records = { sessions: [run("d-000001", ict("00:00"), { end: exit(ict("00:30")) }), run("d-000002", ict("06:13"), { end: exit(ict("06:50")) }), run("d-000003", ict("17:36"))],
    commits: [commit("b", ict("17:35"))], events: [record("late", ict("18:00"))] };
  const local = view(records);
  assert.deepEqual(local.sessions.map(item => [item.started?.time, item.started?.offset]), [["00:00:00", "+07:00"], ["06:13:00", "+07:00"]]);
  assert.deepEqual([local.commits, local.events], [[], []]);
  // In UTC the same instants belong to 21 December.
  assert.deepEqual(view(records, { day: dayAt("2026-12-22", "UTC", CUTOFF) }).sessions, []);
  const previous = view(records, { day: dayAt("2026-12-21", "UTC", CUTOFF) });
  assert.deepEqual(previous.sessions.map(item => item.started?.time), ["17:00:00", "23:13:00"]);
});

test("a run on two tickets appears in both rows and counts once", () => {
  const result = view({ tickets: [ticket("WID-1"), ticket("GAD-2", "gadget")], sessions: [run("d-000001", ict("09:00"), { launchTicket: "WID-1", currentTicket: "GAD-2" })] });
  assert.deepEqual(result.rows.map(item => [item.ticketId, item.sessions.count]), [["GAD-2", known(1)], ["WID-1", known(1)]]);
  assert.deepEqual([result.totals.sessions.count, result.totals.inSeveralRows], [known(1), 1]);
  const narrowed = view({ tickets: [ticket("WID-1"), ticket("GAD-2", "gadget")], sessions: [run("d-000001", ict("09:00"), { launchTicket: "WID-1", currentTicket: "GAD-2" })] }, { filters: { project: "gadget" } });
  assert.deepEqual(narrowed.rows.map(item => item.ticketId), ["GAD-2"]);
  assert.equal(narrowed.totals.inSeveralRows, 0);
  // Project and ticket must match the same association.
  assert.deepEqual(view({ tickets: [ticket("WID-1"), ticket("GAD-2", "gadget")], sessions: [run("d-000001", ict("09:00"), { launchTicket: "WID-1", currentTicket: "GAD-2" })] }, { filters: { project: "gadget", ticket: "WID-1" } }).sessions, []);
});

test("copies of one commit merge, and a recorded link outweighs an inferred one", () => {
  const tickets = [ticket("WID-1"), ticket("WID-2")];
  const linked = view({ tickets, commits: [commit("a", ict("09:00"), { ticketId: "WID-1", association: "inferred" }), commit("a", ict("09:00"), { ticketId: "WID-2" })] });
  assert.deepEqual(linked.totals.commits, { count: known(1), inferred: 0 });
  assert.deepEqual(linked.rows.map(item => item.ticketId), ["WID-2"]);
  // Only a commit without a ticket says why it has none.
  const doubted = commit("a", ict("09:00"), { doubt: "conflict" });
  assert.deepEqual([view({ commits: [doubted] }), view({ tickets, commits: [doubted, commit("a", ict("09:00"), { ticketId: "WID-1" })] })].map(result => result.commits[0]?.doubt), ["conflict", null]);
  // The same ID in another repository is a different record.
  assert.deepEqual(view({ commits: [commit("a", ict("09:00")), commit("a", ict("09:00"), { repo: "gadget" })] }).totals.commits.count, known(2));
});

test("attention orders recorded outcomes, then possible activity, then age", () => {
  const ended = (id: string, at: string, status: ActivitySessionRecord["status"]) => run(id, ict(at), { status, end: exit(ict("17:00")) });
  const result = view({ sessions: [
    run("d-0000a1", ict("16:35")),
    run("d-0000a4", ict("13:35")),
    run("d-0000a5", ict("12:35"), { activity: [{ at: ict("17:30"), evidence: "recorded" }] }),
    run("d-0000b1", ict("20:00", 21), { activity: [{ at: ict("03:00"), evidence: "possible" }] }),
    run("d-0000b2", ict("19:00", 21)),
    ended("d-0000c1", "10:00", "partial"), ended("d-0000c2", "09:00", "dead"), ended("d-0000c3", "11:00", "unknown"),
    ended("d-0000d1", "12:00", "crashed"), ended("d-0000d2", "13:00", "failed"), ended("d-0000e1", "08:00", "success"),
  ] });
  assert.deepEqual(result.attention.map(item => [item.sessionId, item.reason]), [
    ["d-0000d1", "crashed"], ["d-0000d2", "failed"],
    ["d-0000c2", "dead"], ["d-0000c1", "partial"], ["d-0000c3", "unknown"],
    ["d-0000b1", "possible-activity"], ["d-0000a5", "long-running"],
  ]);
  assert.ok(!result.sessions.some(item => item.id === "d-0000b2"), "a silent earlier run is not part of the day");
});

test("an age reminder starts after four hours, and an elapsed day measures age at its end", () => {
  assert.deepEqual(view({ sessions: [run("d-000001", ict("13:35:00"))] }).attention, []);
  assert.equal(view({ sessions: [run("d-000001", ict("13:34:59"))] }).attention[0]?.reason, "long-running");

  const yesterday = dayAt("2026-12-21", ZONE, CUTOFF);
  const overnight = run("d-000002", ict("23:30", 21), { status: "failed", end: exit(ict("09:00")) });
  const past = view({ sessions: [overnight, run("d-000003", ict("19:59", 21))] }, { day: yesterday });
  assert.deepEqual(past.attention.map(item => item.sessionId), ["d-000003"]);
  const before = past.sessions.find(item => item.id === "d-000002")!;
  assert.deepEqual([before.outcome, before.end.state, before.elapsedMs], ["running", "open", 30 * 60_000]);
  assert.deepEqual([before.later?.at.date, before.later?.at.time, before.later?.outcome], ["2026-12-22", "09:00:00", "failed"]);
  // On its own day the same run ended and failed.
  const after = view({ sessions: [overnight] }).sessions[0]!;
  assert.deepEqual([after.outcome, after.end.state, after.later, after.earlier], ["failed", "ended", null, true]);
});

test("a record that PA closed later gives no membership, end time or duration", () => {
  const settled = (at: string): SessionEnd => ({ kind: "administrative", settledAt: at, by: "registry-sweep" });
  const silent = run("d-000001", ict("09:00", 21), { status: "partial", end: settled(ict("10:00")) });
  const result = view({ sessions: [silent, run("d-000002", ict("09:00", 21), { status: "dead", end: { kind: "unknown", recordedAt: ict("11:00") } })] });
  assert.deepEqual([result.sessions, result.omitted.endUnknown], [[], 2]);

  const worker = view({ sessions: [run("d-000003", ict("09:00"), { status: "partial", end: settled(ict("16:00")), activity: [{ at: ict("09:40"), evidence: "recorded" }] })] }).sessions[0]!;
  assert.equal(worker.elapsedMs, null);
  assert.equal(worker.end.state === "unknown" && worker.end.settled?.time, "16:00:00");
  assert.ok(Math.abs(worker.span.to * 24 - (9 + 40 / 60)) < 1e-9, "the bar stops at the last evidence, not at the settlement");
  // A real exit does place an earlier run in the day.
  assert.equal(view({ sessions: [run("d-000004", ict("09:00", 21), { end: exit(ict("00:00")) })] }).sessions.length, 1);
});

test("a run that PA only closed after the day has an unknown end on that day, not an open one", () => {
  const sixth = dayAt("2026-12-06", ZONE, CUTOFF), started = ict("09:00", 6), swept = ict("15:58", 16);
  const closings: SessionEnd[] = [{ kind: "administrative", settledAt: swept, by: "registry-sweep" }, { kind: "unknown", recordedAt: swept }];
  for (const end of closings) {
    const result = view({ sessions: [run("d-000001", started, { status: "partial", end })] }, { day: sixth }), seen = result.sessions[0]!;
    assert.deepEqual([seen.outcome, seen.end, seen.elapsedMs, seen.span.to], ["unknown", { state: "unknown", settled: null }, null, seen.span.from]);
    assert.deepEqual([seen.later?.kind, seen.later?.at.date, seen.later?.at.time], ["settled", "2026-12-16", "15:58:00"]);
    // The unknown outcome needs a look. Nothing claims an age or a run that was still open.
    assert.deepEqual(result.attention, [{ sessionId: "d-000001", reason: "unknown", severity: 2 }]);
    const touched = view({ sessions: [run("d-000001", started, { status: "partial", end, activity: [{ at: ict("10:00", 10), evidence: "possible" }] })] }, { day: dayAt("2026-12-10", ZONE, CUTOFF) });
    assert.deepEqual([touched.sessions[0]?.possible, touched.attention.map(item => item.reason)], [true, ["unknown"]]);
    assert.equal(touched.sessions[0]!.span.to, 10 / 24, "the bar stops at the last evidence");
    assert.deepEqual(view({ sessions: [run("d-000001", started, { status: "partial", end })] }, { day: dayAt("2026-12-16", ZONE, CUTOFF) }).sessions, []);
  }
  // A real exit proves that the run was open, and a run with no end is still recorded as open.
  for (const fields of [{ end: exit(swept) }, {}]) {
    const seen = view({ sessions: [run("d-000001", started, fields)] }, { day: sixth });
    assert.deepEqual([seen.sessions[0]?.outcome, seen.sessions[0]?.end.state, seen.sessions[0]?.elapsedMs, seen.attention[0]?.reason], ["running", "open", 15 * 3_600_000, "long-running"]);
  }
});

test("a request can place a run in the day but is never its progress", () => {
  const asked = { at: ict("10:00"), evidence: "request" as const };
  const only = view({ sessions: [run("d-000001", ict("09:00", 21), { activity: [asked] })] }).sessions[0]!;
  assert.deepEqual([only.lastActivity, only.lastRequest?.time, only.possible], [null, "10:00:00", false]);
  const both = view({ sessions: [run("d-000001", ict("09:00", 21), { activity: [asked, { at: ict("09:30"), evidence: "recorded" }] })] }).sessions[0]!;
  assert.deepEqual([both.lastActivity?.at.time, both.lastRequest?.time], ["09:30:00", "10:00:00"]);
  // Without a start or an end, the request is all there is to place it by.
  assert.equal(view({ sessions: [run("d-000001", null, { activity: [asked] })] }).rows[0]?.first.time, "10:00:00");
});

test("file changes outside a run's own lifetime are not its activity", () => {
  const touched = [{ at: ict("15:00"), evidence: "possible" as const }];
  assert.deepEqual(view({ sessions: [run("d-000001", ict("09:00", 21), { end: exit(ict("10:00", 21)), activity: touched })] }).sessions, []);
  assert.deepEqual(view({ sessions: [run("d-000002", ict("09:00", 21), { status: "dead", activity: touched })] }).sessions, []);
});

test("a run filter reports commits as inapplicable, zero or partial by what is known", () => {
  const tickets = [ticket("WID-1")], sessions = [run("d-000001", ict("09:00"), { launchTicket: "WID-1" }), run("d-000002", ict("09:00"), { launchTicket: "WID-1", runtime: "codex" })];
  const by = (deploymentId: string) => ({ ticketId: "WID-1", run: { state: "recorded" as const, deploymentId } });
  const filtered = (commits: ActivityCommitRecord[], gaps = {}) => view({ tickets, sessions, commits }, { filters: { runtime: "pi" }, gaps });

  const unsupported = filtered([commit("a", ict("10:00"), { ticketId: "WID-1" })]);
  assert.deepEqual(unsupported.totals.commits.count, { state: "inapplicable", value: null, reasons: ["run-attribution-unavailable"] });
  assert.deepEqual(row(unsupported, "WID-1").commits.count.state, "inapplicable");
  assert.deepEqual(unsupported.sessions.map(item => item.id), ["d-000001"]);

  assert.deepEqual(filtered([commit("a", ict("10:00"), by("d-000002")), commit("b", ict("10:00"), { run: { state: "none" } })]).totals.commits.count, known(0));

  const mixed = filtered([commit("a", ict("10:00"), by("d-000001")), commit("b", ict("10:00"), { ticketId: "WID-1" })]);
  assert.deepEqual(mixed.totals.commits.count, { state: "partial", value: 1, reasons: ["run-attribution-partial"] });
  assert.deepEqual(mixed.commits.map(item => item.sha), ["a".repeat(40)]);
  // A gap in Git turns the empty case into an unknown.
  assert.equal(filtered([], { git: "partial" }).totals.commits.count.state, "unknown");
});

test("an event-only ticket has ordered records, real zeros, and no run or alert", () => {
  const events = [record("3", ict("12:00")), record("1", ict("10:00"), { observedAt: ict("10:05") }), record("2", ict("11:00"))].map(item => ({ ...item, ticketId: "WID-1" }));
  const delivery = record("9", ict("13:00"), { key: activityKey("delivery", "9"), source: "delivery", kind: "delivery", ticketId: "WID-2" });
  const tickets = [ticket("WID-1"), ticket("WID-2")];
  const result = view({ tickets, events: [...events, delivery] });
  assert.deepEqual(result.totals.tickets, known(2));
  assert.deepEqual([row(result, "WID-1").sessions.count, row(result, "WID-1").commits.count, row(result, "WID-1").attention], [known(0), known(0), false]);
  assert.deepEqual(row(result, "WID-1").events, ["ticket:1", "ticket:2", "ticket:3"]);
  assert.deepEqual(result.events.slice(0, 2).map(item => item.observed?.time ?? null), ["10:05:00", null]);
  assert.deepEqual([result.sessions, result.attention, result.choices.runtime], [[], [], []]);
  for (const filters of [{ runtime: "pi" }, { project: "gadget" }, { ticket: "WID-3" }]) assert.deepEqual(view({ tickets, events }, { filters }).rows, []);
});

test("a mixed row keeps all three records until a runtime filter removes the independent event", () => {
  const records = { tickets: [ticket("WID-1")], sessions: [run("d-000001", ict("14:15"), { launchTicket: "WID-1", end: exit(ict("14:27")) })],
    commits: [commit("c", ict("14:20"), { ticketId: "WID-1" })], events: [record("1", ict("14:45"), { ticketId: "WID-1", action: "report attached" })] };
  const all = row(view(records), "WID-1");
  assert.deepEqual([all.sessions.ids.length, all.commits.keys.length, all.events.length], [1, 1, 1]);
  const filtered = row(view(records, { filters: { runtime: "pi" } }), "WID-1");
  assert.deepEqual([filtered.sessions.ids, filtered.commits.keys, filtered.commits.count.state, filtered.events], [["d-000001"], [], "inapplicable", []]);
  // An event that names the run stays with it.
  const attributed = view({ ...records, events: [{ ...records.events[0]!, deploymentId: "d-000001" }] }, { filters: { runtime: "pi" } });
  assert.equal(attributed.events.length, 1);
});

test("one ticket selection narrows totals, attention and rows together", () => {
  const failed = (id: string, launchTicket: string) => run(id, ict("09:00"), { launchTicket, status: "failed", end: exit(ict("09:10")) });
  const records = { tickets: [ticket("WID-1"), ticket("WID-2")], sessions: [failed("d-000001", "WID-1"), failed("d-000002", "WID-2")] };
  assert.equal(view(records).attention.length, 2);
  const one = view(records, { filters: { ticket: "WID-2" } });
  assert.deepEqual([one.attention.map(item => item.sessionId), one.rows.map(item => item.ticketId), one.totals.sessions.count, one.totals.sessions.outcomes.failed], [["d-000002"], ["WID-2"], known(1), 1]);
  assert.deepEqual(one.choices.ticket, ["WID-1", "WID-2"], "the other choices stay available");
});

test("first activity uses the real date of an earlier start", () => {
  const result = view({ tickets: [ticket("WID-9"), ticket("WID-10")], sessions: [run("d-000001", ict("23:00", 20), { launchTicket: "WID-10", end: exit(ict("16:00")) })], commits: [commit("a", ict("00:05"), { ticketId: "WID-9" })] });
  assert.deepEqual(result.rows.map(item => [item.ticketId, item.first.date, item.first.time]), [["WID-9", "2026-12-22", "00:05:00"], ["WID-10", "2026-12-20", "23:00:00"]]);
  assert.deepEqual(result.sessions[0]?.span, { from: 0, to: 16 / 24 });
});

test("New York clock changes keep ticks and records on the true scale", () => {
  const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
  const spring = view({ commits: [commit("a", "2026-03-08T03:00:00-04:00")] }, { day: dayAt("2026-03-08", "America/New_York", CUTOFF) });
  assert.equal(spring.scale.hours, 23);
  assert.ok(!spring.scale.ticks.some(tick => tick.time === "02:00"), "02:00 never happened");
  near(spring.scale.ticks.find(tick => tick.time === "03:00")?.fraction, 2 / 23);
  near(spring.commits[0]?.fraction, 2 / 23);

  const autumn = view({ commits: [commit("b", "2026-11-01T01:30:00-04:00"), commit("c", "2026-11-01T01:30:00-05:00")] }, { day: dayAt("2026-11-01", "America/New_York", CUTOFF) });
  near(autumn.scale.ticks.find(tick => tick.time === "03:00")?.fraction, 4 / 25);
  assert.deepEqual(autumn.scale.ticks.filter(tick => tick.time === "01:00").map(tick => tick.offset), ["-04:00", "-05:00"]);
  assert.deepEqual(autumn.commits.map(item => [item.committed.time, item.committed.offset]), [["01:30:00", "-04:00"], ["01:30:00", "-05:00"]]);
  near(autumn.commits[0]?.fraction, 1.5 / 25);
  near(autumn.commits[1]?.fraction, 2.5 / 25);
  assert.equal(autumn.scale.offsetChanges, true);
});

test("a gap never becomes a clean zero, and undated records are reported", () => {
  const empty = view({}, { gaps: { registry: "unavailable", git: "partial" } });
  assert.deepEqual([empty.totals.sessions.count.value, empty.totals.commits.count.value, empty.totals.tickets.value], [null, null, null]);
  const some = view({ sessions: [run("d-000001", ict("09:00"))] }, { gaps: { "file-time": "unavailable" } });
  assert.deepEqual(some.totals.sessions.count, { state: "partial", value: 1, reasons: ["budget-time"] });
  assert.deepEqual(view({}).totals.sessions.count, known(0));
  // A source that nobody read is a gap as well.
  assert.deepEqual(buildDayView({ day: TODAY, records: { tickets: [], sessions: [], commits: [], events: [] }, coverage: [] }).totals.commits.count, { state: "unknown", value: null, reasons: ["source-not-read"] });

  assert.equal(view({ sessions: [run("d-000002", null)], events: [record("1", null)] }).omitted.undated, 2);
  // Without a ticket record its project is unknown, so a project total is not certain.
  const missing = view({ sessions: [run("d-000003", ict("09:00"), { launchTicket: "WID-7" })] }, { filters: { project: "widget" } });
  assert.deepEqual(missing.totals.sessions.count, { state: "unknown", value: null, reasons: ["ticket-record-missing"] });
});
