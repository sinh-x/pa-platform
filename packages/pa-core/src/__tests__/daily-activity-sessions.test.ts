import assert from "node:assert/strict";
import { linkSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { collectActivity } from "../daily-activity/collect.js";
import { ActivityBudget } from "../daily-activity/budget.js";
import { taskJournal } from "../deploy/task-journal.js";
import { readProgress, wroteSince } from "../daily-activity/progress-read.js";
import { buildDayView } from "../daily-activity/day-view.js";
import type { LocalDay } from "../daily-activity/local-day.js";
import type { ActivitySource } from "../daily-activity/model.js";
import { closeDb, getDb } from "../registry/index.js";
import type { RegistryEvent } from "../types.js";
import { activityFixture, dayOf, ict } from "./daily-activity-fixture.js";

const CUTOFF = ict(22, "17:35:00");
const TODAY = dayOf(22, CUTOFF);

function collect(day: LocalDay = TODAY) {
  closeDb();
  const { records, coverage } = collectActivity(day), view = buildDayView({ day, records, coverage });
  const reasons = (source: ActivitySource) => coverage.find(item => item.source === source)!.reasons;
  return { records, coverage, view, reasons, run: (id: string) => view.sessions.find(item => item.id === id) };
}
function setup(t: TestContext) {
  const fixture = activityFixture(t), widget = fixture.repository("widget");
  fixture.register({ widget: { path: widget, prefix: "WID" } });
  return {
    ...fixture, widget,
    start: (id: string, at: string, fields: Partial<RegistryEvent> = {}) => fixture.event(id, "started", at, { repo_root: widget, runtime: "pi", ...fields }),
    exit: (id: string, at: string) => fixture.event(id, "completed", at, { status: "success", exit_code: 0, summary: "Done" }),
    sweep: (id: string, at: string) => fixture.event(id, "completed", at, { status: "partial", fallback: true, summary: "Resolved by pa registry sweep (fallback)" }),
  };
}
test("daily progress reads a verified journal within budget and withholds stale or mismatched data", t => {
  const id = "d-000001", folder = setup(t).folder(id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const run = { id, folder, runtime: "pi", from: Date.now() - 10000, to: Date.now() + 10000 };
  const journal = taskJournal(folder, id, "G", () => {});
  const owner = { deployment: id, runtime: "pi", generation: "G" };
  writeFileSync(join(folder, "task-owner.json"), JSON.stringify(owner), { mode: 0o600 });
  assert.equal(journal.submit("a", { action: "add", text: "Work" }).state, "committed");
  assert.equal(journal.submit("b", { action: "start", id: 1 }).state, "committed");
  assert.equal(journal.submit("c", { action: "complete", id: 1 }).state, "committed");
  const view = journal.read();
  assert.equal(view.state, "current");
  assert.equal(wroteSince(id, folder, run.from), true);
  const result = readProgress(run, new ActivityBudget());
  assert.deepEqual(result.tasks, []);
  assert.deepEqual(result.activity, [{ evidence: "recorded", at: view.snapshot.tasks[0]!.endedAt }]);
  const small = new ActivityBudget({ collectionMs: 10000, inputBytes: 160, records: 100 });
  assert.deepEqual(readProgress(run, small).tasks, ["budget-bytes"]);
  assert.deepEqual(readProgress({ ...run, runtime: "codex" }, new ActivityBudget()).tasks, ["records-malformed"]);
  writeFileSync(join(folder, "tasks-v2-native"), "{}");
  const stale = readProgress(run, new ActivityBudget());
  assert.deepEqual(stale.tasks, ["source-unreadable"]);
  assert.deepEqual(stale.activity, []);
});

const line = (deployId: string, timestamp: string | undefined, kind = "tool_use", partType = "tool_call") => ({ deployId, timestamp, kind, partType, source: "pi", body: "Invented body" });

test("the worked day has three sessions, and only a nested file suggests that the earlier manager worked", t => {
  const { root, start, exit, folder, write, tasks, log } = setup(t);
  start("d-000001", ict(22, "06:13:00")); exit("d-000001", ict(22, "07:00:00"));
  start("d-000002", ict(21, "22:00:00")); exit("d-000002", ict(22, "08:00:00"));
  start("d-000003", ict(21, "09:00:00"), { mode: "manager" });
  // It ended its last logged turn the day before.
  for (const id of ["d-000001", "d-000002", "d-000003"]) log(id, [line(id, ict(21, "10:00:00"))]);
  const home = folder("d-000003");
  write(join(home, "notes.md"), "top", ict(22, "12:53:00"));
  write(join(home, "artifacts", "deep", "report.html"), "nested", ict(22, "15:00:00"));
  symlinkSync(write(join(root, "outside.md"), "outside", ict(22, "16:00:00")), join(home, "artifacts", "link.md"));
  linkSync(write(join(root, "shared.md"), "shared", ict(22, "16:30:00")), join(home, "artifacts", "hard.md"));
  utimesSync(join(home, "artifacts"), new Date(ict(22, "17:00:00")), new Date(ict(22, "17:00:00")));

  const first = collect();
  assert.deepEqual([first.view.totals.sessions.count, first.view.totals.sessions.possible], [{ state: "known", value: 3 }, 1]);
  assert.deepEqual([first.run("d-000003")?.lastActivity?.at.time, first.run("d-000003")?.lastActivity?.evidence], ["15:00:00", "possible"]);
  assert.deepEqual([first.run("d-000002")?.started?.date, first.run("d-000002")?.end.state], ["2026-12-21", "ended"]);
  // Reading again finds the same evidence: the read itself left none behind.
  assert.deepEqual(collect().records, first.records);

  tasks("d-000003", [{ startedAt: ict(22, "15:10:00"), status: "in_progress" }]);
  const after = collect();
  assert.deepEqual([after.view.totals.sessions.count.value, after.view.totals.sessions.possible], [3, 0]);
  assert.equal(after.run("d-000003")?.lastActivity?.at.time, "15:10:00");
  assert.equal(JSON.stringify(first).includes("report.html"), false);
});

test("an aliased deployment folder cannot supply progress even with the expected ID", t => {
  const { root, start, folder, log, tasks } = setup(t), id = "d-000001";
  start(id, ict(21, "09:00:00"));
  log(id, [line(id, ict(22, "10:00:00"))]);
  tasks(id, [{ startedAt: ict(22, "11:00:00") }]);
  assert.equal(collect().run(id)?.lastActivity?.at.time, "11:00:00");
  const other = join(root, "other");
  renameSync(folder(id), other);
  symlinkSync(other, folder(id));
  const result = collect();
  assert.equal(result.run(id), undefined);
  assert.deepEqual(result.reasons("activity-log"), ["source-unsafe"]);
  assert.deepEqual(result.reasons("task"), ["source-unsafe"]);
});

test("replacing the folder during a log read invalidates already observed activity", t => {
  const { root, folder, log } = setup(t), id = "d-000001";
  const path = log(id, [line(id, ict(22, "10:00:00"))]);
  class SwapFolder extends ActivityBudget {
    override chargeRecords() {
      super.chargeRecords();
      const old = join(root, "old");
      renameSync(folder(id), old);
      mkdirSync(folder(id));
      renameSync(join(old, "activity.jsonl"), path);
    }
  }
  const result = readProgress({ id, runtime: "pi", folder: folder(id), from: TODAY.start, to: TODAY.until }, new SwapFolder());
  assert.deepEqual(result.activity, []);
  assert.deepEqual(result.log, ["source-changed"]);
});

test("only dated signals inside the day count for a run that spans it", t => {
  const { start, exit, log, tasks } = setup(t);
  const middle = dayOf(20, CUTOFF);
  for (const id of ["d-0000a1", "d-0000a2", "d-0000a3", "d-0000a4"]) start(id, ict(19, "09:00:00"));
  log("d-0000a1", [line("d-0000a1", ict(19, "09:01:00")), line("d-0000a1", ict(20, "23:00:00"), "text", "session_end"), { deployId: "d-0000a1", timestamp: ict(20, "22:00:00"), kind: "text", body: "Launcher note" }]);
  log("d-0000a2", [line("d-0000a2", ict(20, "11:00:00"), "text", "user_prompt")]);
  log("d-0000a3", []); tasks("d-0000a3", [{ startedAt: ict(20, "12:00:00"), endedAt: ict(20, "13:00:00") }]);
  log("d-0000a4", [line("d-0000a4", undefined), line("d-0000a4", "2026-12-20T10:00:00")]);

  const before = collect(middle);
  assert.deepEqual(before.view.sessions.map(item => item.id), ["d-0000a2", "d-0000a3"]);
  assert.deepEqual([before.run("d-0000a2")?.lastActivity, before.run("d-0000a2")?.lastRequest?.time], [null, "11:00:00"]);
  assert.deepEqual([before.run("d-0000a3")?.lastActivity?.at.time, before.run("d-0000a3")?.lastRequest], ["13:00:00", null]);
  // A missing time is a gap. The time of this read never replaces it, on any day.
  assert.deepEqual(before.reasons("activity-log"), ["event-time-missing"]);
  assert.equal(before.view.totals.sessions.count.state, "partial");
  assert.ok(!collect().run("d-0000a4"));

  // Ending the runs the next day keeps the day in the middle as it was.
  for (const id of ["d-0000a1", "d-0000a2", "d-0000a3", "d-0000a4"]) exit(id, ict(21, "09:00:00"));
  const later = collect(middle);
  assert.deepEqual(later.view.sessions.map(item => [item.id, item.outcome, item.later?.kind]), [["d-0000a2", "running", "exit"], ["d-0000a3", "running", "exit"]]);
});

test("a settlement places a run on neither day, and only real exits do", t => {
  const { start, exit, sweep, event, log } = setup(t);
  const begin = ict(6, "09:00:00"), closed = ict(16, "15:58:00");
  const settle: Record<string, () => void> = {
    "d-0000b1": () => sweep("d-0000b1", closed),
    "d-0000b2": () => event("d-0000b2", "crashed", closed, { exit_code: -1, summary: "Marked as dead by registry clean" }),
    "d-0000b3": () => event("d-0000b3", "crashed", closed, { exit_code: -1, summary: "status wait detected stale pid 4242", error: "status wait detected stale pid 4242" }),
    "d-0000b4": () => { const text = "Pi supervisor finalization exceeded 5000ms after child pid 4242 exited"; event("d-0000b4", "crashed", closed, { exit_code: -1, summary: text, error: text }); },
    "d-0000b5": () => event("d-0000b5", "completed", closed, { status: "success", summary: "Finished some time ago" }),
    "d-0000b6": () => exit("d-0000b6", closed),
    "d-0000b7": () => event("d-0000b7", "crashed", closed, { exit_code: 1, error: "Stopped" }),
    "d-0000b8": () => sweep("d-0000b8", closed),
  };
  for (const [id, close] of Object.entries(settle)) { start(id, begin); log(id, id === "d-0000b8" ? [line(id, ict(16, "10:00:00"))] : [], ict(16, "10:00:00")); close(); }

  const last = collect(dayOf(16, CUTOFF));
  assert.deepEqual(last.view.sessions.map(item => [item.id, item.end.state]), [["d-0000b6", "ended"], ["d-0000b7", "ended"], ["d-0000b8", "unknown"]]);
  assert.equal(last.run("d-0000b8")?.elapsedMs, null);
  assert.equal(last.view.omitted.endUnknown, 5);
  assert.ok(last.reasons("registry").includes("end-time-unknown"));

  const first = collect(dayOf(6, CUTOFF));
  assert.equal(first.view.sessions.length, 8);
  for (const run of first.view.sessions) {
    const real = run.id === "d-0000b6" || run.id === "d-0000b7";
    assert.deepEqual([run.outcome, run.end.state, run.elapsedMs, run.later?.kind], real ? ["running", "open", 15 * 3_600_000, "exit"] : ["unknown", "unknown", null, "settled"], run.id);
  }
  assert.ok(first.view.attention.every(item => item.reason === "unknown" || ["d-0000b6", "d-0000b7"].includes(item.sessionId)));
});

test("an exit after midnight stays later evidence, and a late report of an earlier exit does not", t => {
  const { start, exit, log } = setup(t);
  for (const id of ["d-0000c1", "d-0000c2"]) { start(id, ict(21, "23:30:00")); log(id, []); }
  const captured = collect(dayOf(21, ict(21, "23:59:00")));
  assert.deepEqual(captured.view.sessions.map(item => item.elapsedMs), [29 * 60_000, 29 * 60_000]);

  exit("d-0000c1", ict(22, "09:00:00")); exit("d-0000c2", ict(21, "23:50:00"));
  const refreshed = collect(dayOf(21, CUTOFF)), one = refreshed.run("d-0000c1")!, two = refreshed.run("d-0000c2")!;
  assert.deepEqual([one.elapsedMs, one.end.state, one.outcome, one.later?.at.time], [30 * 60_000, "open", "running", "09:00:00"]);
  assert.deepEqual([two.elapsedMs, two.end.state, two.outcome, two.later], [20 * 60_000, "ended", "success", null]);
  assert.deepEqual([captured.view.attention, refreshed.view.attention], [[], []]);
  assert.deepEqual(collect().view.sessions.map(item => item.id), ["d-0000c1"]);
});

test("a file rewritten the next day leaves missing history, not proven inactivity", t => {
  const { start, folder, write, log } = setup(t);
  start("d-0000d1", ict(19, "09:00:00")); log("d-0000d1", [], ict(19, "09:00:00"));
  const file = join(folder("d-0000d1"), "notes.md");
  write(file, "first", ict(21, "15:00:00"));
  const yesterday = dayOf(21, CUTOFF);
  assert.deepEqual([collect(yesterday).run("d-0000d1")?.possible, collect(yesterday).reasons("file-time")], [true, []]);

  write(file, "second", ict(22, "09:00:00"));
  const gone = collect(yesterday);
  assert.deepEqual([gone.view.sessions, gone.reasons("file-time")], [[], ["file-history-unknown"]]);
  assert.deepEqual(gone.view.totals.sessions.count, { state: "unknown", value: null, reasons: ["file-history-unknown"] });
  // On a day that is still running, an unchanged folder is a real absence.
  write(file, "third", ict(20, "09:00:00"));
  assert.deepEqual(collect(yesterday).reasons("file-time"), ["file-history-unknown"]);
  assert.deepEqual([collect().view.sessions, collect().reasons("file-time")], [[], []]);
  assert.deepEqual(collect().view.totals.sessions.count, { state: "known", value: 0 });
});

test("a folder over the entry limit keeps what was seen and reports a gap", t => {
  const { start, folder, log } = setup(t);
  start("d-0000e1", ict(21, "09:00:00")); log("d-0000e1", [], ict(21, "09:00:00"));
  const many = join(folder("d-0000e1"), "many");
  mkdirSync(many);
  for (let i = 0; i < 20_001; i++) writeFileSync(join(many, String(i)), "");
  const touch = (time: string) => { for (let i = 0; i < 20_001; i++) utimesSync(join(many, String(i)), new Date(time), new Date(time)); };
  touch(ict(21, "10:00:00"));
  const over = collect();
  assert.deepEqual(over.reasons("file-time"), ["source-over-limit"]);
  assert.equal(over.view.totals.sessions.count.state, "unknown");
  touch(ict(22, "10:00:00"));
  const seen = collect();
  assert.deepEqual([seen.run("d-0000e1")?.possible, seen.reasons("file-time")], [true, ["source-over-limit"]]);
});

test("two shapes of one logged action are one piece of evidence, and foreign lines are none", t => {
  const { start, log } = setup(t);
  start("d-0000f1", ict(21, "09:00:00"));
  log("d-0000f1", [
    { ts: Date.parse(ict(22, "10:00:00")), deploy_id: "d-0000f1", agent: "pi", event: "tool_call", data: { tool: "Bash" } }, line("d-0000f1", ict(22, "10:00:00")),
    { ts: ict(22, "09:00:00"), deploy_id: "d-0000f1", event: "UserPromptSubmit" }, line("d-0000f1", ict(22, "09:00:00"), "text", "user_prompt"),
    line("d-0000f2", ict(22, "11:00:00")),
  ]);
  const read = collect();
  assert.deepEqual(read.records.sessions[0]?.activity, [{ at: ict(22, "09:00:00"), evidence: "request" }, { at: ict(22, "10:00:00"), evidence: "recorded" }]);
  assert.deepEqual(read.reasons("activity-log"), ["records-malformed"]);
});

test("a withheld objective shows only its state, and unregistered runs show nothing", t => {
  const { start, log, repository } = setup(t);
  const stranger = repository("stranger");
  start("d-000011", ict(22, "09:00:00"), { objective: "Check the invented fixture", ticket_id: "WID-1" });
  start("d-000012", ict(22, "09:00:00"), { objective: "Read /home/invented/private.txt" });
  start("d-000013", ict(22, "09:00:00"), { repo_root: stranger, objective: "Unregistered work", ticket_id: "STR-1" });
  for (const id of ["d-000011", "d-000012"]) log(id, []);
  const read = collect();
  assert.deepEqual(read.run("d-000011")?.objective, { state: "available", value: "Check the invented fixture" });
  assert.deepEqual(read.run("d-000012")?.objective, { state: "withheld" });
  assert.deepEqual([read.run("d-000011")?.launchTicket, read.run("d-000011")?.currentTicket], ["WID-1", "WID-1"]);
  const text = JSON.stringify([read.records, read.coverage, read.view]);
  for (const secret of ["private.txt", "d-000013", "Unregistered", "STR-1", "stranger"]) assert.ok(!text.includes(secret), secret);
});

test("a start or end without an offset gives no time and no place in the day", t => {
  const { start, exit } = setup(t);
  start("d-000001", ict(22, "00:15:00")); start("d-000002", ict(22, "00:15:00"));
  start("d-000003", ict(21, "09:00:00")); exit("d-000003", ict(22, "10:00:00"));
  assert.equal(collect().view.sessions.length, 3);
  // PA itself writes UTC. These rows come from somewhere else.
  getDb().exec(`UPDATE deployments SET started_at = '2026-12-22T00:15:00' WHERE deployment_id = 'd-000001';
    UPDATE registry_events SET timestamp = '2026-12-22T10:00:00' WHERE deployment_id = 'd-000003' AND event = 'completed'`);
  const { view, records, reasons } = collect();
  assert.deepEqual(view.sessions.map(run => [run.id, run.started?.time]), [["d-000002", "00:15:00"]]);
  assert.deepEqual(reasons("registry"), ["event-time-missing"]);
  assert.deepEqual(records.sessions.filter(run => run.id !== "d-000002").map(run => [run.id, run.startedAt, run.end?.kind === "exit" && run.end.occurredAt]).sort(), [["d-000001", null, false], ["d-000003", ict(21, "09:00:00"), null]]);
});

test("work that a run logs after PA closed its record still counts, on that day and later", t => {
  const { start, exit, sweep, event, log, tasks } = setup(t), closed = ict(21, "15:58:00");
  const dead = (id: string) => event(id, "crashed", closed, { exit_code: -1, summary: "Marked as dead by registry clean" });
  const closings: Record<string, (id: string) => void> = { "d-0000a1": dead, "d-0000a2": id => event(id, "completed", closed, { status: "success", summary: "Unknown writer" }), "d-0000a3": id => exit(id, closed) };
  for (const [id, close] of Object.entries(closings)) {
    start(id, ict(21, "09:00:00")); close(id);
    log(id, [line(id, ict(21, "10:00:00")), line(id, ict(21, "16:30:00")), line(id, ict(22, "09:00:00"))]);
  }
  // Closed without later work, with only a task as later work, and closed long ago.
  start("d-0000a4", ict(21, "09:00:00")); sweep("d-0000a4", closed); log("d-0000a4", [line("d-0000a4", ict(21, "10:00:00"))], ict(21, "10:00:00"));
  start("d-0000a5", ict(21, "09:00:00")); dead("d-0000a5"); log("d-0000a5", [], ict(21, "10:00:00")); tasks("d-0000a5", [{ startedAt: ict(22, "11:00:00"), status: "in_progress" }]);

  const first = collect(dayOf(21, CUTOFF));
  assert.deepEqual(["d-0000a1", "d-0000a2", "d-0000a3", "d-0000a4"].map(id => first.run(id)?.lastActivity?.at.time), ["16:30:00", "16:30:00", "10:00:00", "10:00:00"]);
  const next = collect();
  assert.deepEqual(next.view.sessions.map(run => [run.id, run.lastActivity?.at.time, run.end.state, run.end.state === "unknown" && run.end.settled?.date, run.elapsedMs]).sort(), [
    ["d-0000a1", "09:00:00", "unknown", "2026-12-21", null], ["d-0000a2", "09:00:00", "unknown", "2026-12-21", null], ["d-0000a5", "11:00:00", "unknown", "2026-12-21", null]]);
  assert.deepEqual(next.reasons("activity-log"), []);

  // It does not matter how long ago PA closed the record. A real exit still ends the work.
  for (const [id, fields] of [["d-0000a6", { event: "crashed", exit_code: -1, summary: "Marked as dead by registry clean" }], ["d-0000a7", { event: "completed", status: "success", exit_code: 0 }]] as const) {
    const { event: kind, ...rest } = fields;
    start(id, "2026-08-01T02:00:00Z"); event(id, kind, "2026-08-02T02:00:00Z", rest);
    log(id, [], ict(21, "10:00:00")); tasks(id, [{ startedAt: ict(22, "12:00:00"), status: "in_progress" }]);
  }
  const old = collect();
  assert.deepEqual([old.run("d-0000a6")?.lastActivity?.at.time, old.run("d-0000a7"), old.reasons("registry")], ["12:00:00", undefined, []]);
});

test("a run in a folder that is gone is a gap on its own day, without a name", t => {
  const { start, event, log, repository, root } = setup(t);
  start("d-0000b1", ict(22, "09:00:00"), { repo_root: `${root}/gone/private`, ticket_id: "WID-1" });
  assert.deepEqual([collect().records.sessions, collect().reasons("registry")], [[], ["run-project-unknown"]]);
  assert.deepEqual(collect(dayOf(23, ict(23, "12:00:00"))).reasons("registry"), []);
  assert.doesNotMatch(JSON.stringify(collect()), /private|d-0000b1/);
  // Its real end places it in a day too. A closing by PA does not.
  start("d-0000b3", ict(19, "09:00:00"), { repo_root: `${root}/gone/private` }); event("d-0000b3", "completed", ict(21, "08:00:00"), { status: "partial", fallback: true, summary: "Resolved by pa registry sweep (fallback)" });
  assert.deepEqual(collect(dayOf(21, CUTOFF)).reasons("registry"), []);
  event("d-0000b1", "completed", ict(23, "08:00:00"), { status: "success", exit_code: 0 });
  assert.deepEqual([23, 24].map(day => collect(dayOf(day, ict(25, "12:00:00"))).reasons("registry")), [["run-project-unknown"], []]);
  // A folder that is there but not registered stays silent.
  start("d-0000b2", ict(20, "09:00:00"), { repo_root: repository("stranger") }); log("d-0000b2", []);
  assert.deepEqual(collect(dayOf(20, CUTOFF)).reasons("registry"), []);
});

test("a ticket of another project is withheld, not absent", t => {
  const { start, log } = setup(t);
  start("d-0000c1", ict(22, "09:00:00"), { ticket_id: "GAD-1" }); start("d-0000c2", ict(22, "09:00:00"));
  for (const id of ["d-0000c1", "d-0000c2"]) log(id, []);
  const read = collect();
  assert.deepEqual(["d-0000c1", "d-0000c2"].map(id => [read.run(id)?.launchTicket, read.run(id)?.ticketWithheld]), [[null, { launch: true, current: true }], [null, { launch: false, current: false }]]);
  assert.doesNotMatch(JSON.stringify([read.records, read.coverage, read.view]), /GAD/);
});
