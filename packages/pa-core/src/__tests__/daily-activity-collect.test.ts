import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ACTIVITY_LIMITS, ACTIVITY_SHARES, ActivityBudget } from "../daily-activity/budget.js";
import { collectActivity } from "../daily-activity/collect.js";
import { buildDayView } from "../daily-activity/day-view.js";
import type { SourceCoverage } from "../daily-activity/model.js";
import { closeDb, getDb } from "../registry/index.js";
import { activityFixture, dayOf, ict } from "./daily-activity-fixture.js";

const DAY = dayOf(22, ict(22, "17:35:00"));
const states = (coverage: SourceCoverage[]) => Object.fromEntries(coverage.map(({ source, state, reasons }) => [source, [state, ...reasons]]));
const HEALTHY = { registry: ["complete"], "activity-log": ["complete"], task: ["complete"], "file-time": ["complete"], delivery: ["partial", "hosted-facts-unavailable"], ticket: ["complete"], git: ["complete"] };

/** Two projects, each with a run, a ticket change and an approval, and an earlier run with only a file. */
function setup(t: TestContext) {
  const fixture = activityFixture(t), all = { widget: { path: fixture.repository("widget"), prefix: "WID" }, gadget: { path: fixture.repository("gadget"), prefix: "GAD" } };
  fixture.register(all);
  for (const [project, id, ticket] of [["widget", "d-0000a1", "WID-1"], ["gadget", "d-0000b1", "GAD-1"]] as const) {
    fixture.event(id, "started", ict(22, "09:00:00"), { repo_root: all[project].path, ticket_id: ticket, runtime: "pi" });
    fixture.log(id, [{ deployId: id, timestamp: ict(22, "09:30:00"), kind: "tool_use" }]);
    fixture.tasks(id, [{ startedAt: ict(22, "09:20:00"), status: "in_progress" }]);
    fixture.ticket(ticket, project);
    fixture.change(ticket, "commented", ict(22, "10:00:00"), { comments: [0, 1] });
    fixture.approval(ticket, project, "decision-1", ict(22, "11:00:00"), { deploymentId: id });
  }
  fixture.event("d-0000a2", "started", ict(21, "09:00:00"), { repo_root: all.widget.path });
  fixture.log("d-0000a2", [], ict(21, "09:00:00"));
  fixture.write(join(fixture.folder("d-0000a2"), "notes.md"), "Invented", ict(22, "12:00:00"));
  closeDb();
  return { ...fixture, all };
}

test("every source is read under one budget, and a repeated read gives the same records", t => {
  setup(t);
  const budget = new ActivityBudget(), first = collectActivity(DAY, budget);
  assert.deepEqual(states(first.coverage), HEALTHY);
  assert.deepEqual(first.records.sessions.map(run => [run.id, run.activity]).sort(), [
    ["d-0000a1", [{ at: ict(22, "09:30:00"), evidence: "recorded" }]], ["d-0000a2", [{ at: ict(22, "12:00:00"), evidence: "possible" }]], ["d-0000b1", [{ at: ict(22, "09:30:00"), evidence: "recorded" }]]]);
  assert.deepEqual(first.records.events.map(event => [event.ticketId, event.action, event.deploymentId]), [
    ["WID-1", "comment added", undefined], ["GAD-1", "comment added", undefined], ["GAD-1", "approval recorded", "d-0000b1"], ["WID-1", "approval recorded", "d-0000a1"]]);
  assert.ok(budget.used.records > 10 && budget.used.bytes > 1000, "every reader charges the shared budget");
  assert.deepEqual(collectActivity(DAY).records, first.records);
});

test("a read changes no source file and creates none", t => {
  const { root } = setup(t);
  const state = () => Object.fromEntries((readdirSync(root, { recursive: true }) as string[]).sort().map(name => {
    const path = join(root, name), stat = statSync(path, { bigint: true });
    return [name, `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : ""}`];
  }));
  const before = state();
  collectActivity(DAY);
  assert.deepEqual(state(), before);
});

test("one denied source gets a reason and leaves the others usable", { skip: process.getuid?.() === 0 }, t => {
  const { root, audit, registry, folder } = setup(t);
  const approvals = join(root, "usage", "agent-teams", "requirements", "artifacts", "approvals");
  const whole = collectActivity(DAY).records;
  const denied = (path: string) => {
    const mode = statSync(path).mode & 0o777;
    chmodSync(path, 0);
    try { return collectActivity(DAY); } finally { chmodSync(path, mode); }
  };
  const log = denied(join(folder("d-0000a1"), "activity.jsonl"));
  assert.deepEqual(states(log.coverage), { ...HEALTHY, "activity-log": ["partial", "source-unreadable"] });
  assert.deepEqual(log.records.sessions.find(run => run.id === "d-0000a1")?.activity, [{ at: ict(22, "09:20:00"), evidence: "recorded" }], "the task list still answers");

  const tasks = denied(join(folder("d-0000a1"), "deployment-tasks.json"));
  assert.deepEqual([states(tasks.coverage), tasks.records], [{ ...HEALTHY, task: ["partial", "source-unreadable"] }, whole]);

  const history = denied(audit);
  assert.deepEqual(states(history.coverage), { ...HEALTHY, ticket: ["partial", "source-unreadable"] });
  assert.deepEqual([history.records.sessions, history.records.tickets.length, history.records.events.length], [whole.sessions, 2, 2]);

  assert.deepEqual(states(denied(approvals).coverage), { ...HEALTHY, delivery: ["partial", "hosted-facts-unavailable", "source-unreadable"] });

  const unread = denied(registry);
  assert.deepEqual(states(unread.coverage), { ...HEALTHY, registry: ["unavailable", "registry-unreadable"], "activity-log": ["unavailable", "source-not-read"], task: ["unavailable", "source-not-read"], "file-time": ["unavailable", "source-not-read"] });
  assert.deepEqual([unread.records.sessions, unread.records.events.length], [[], 4]);
  assert.ok(!JSON.stringify(unread.coverage).includes(dirname(registry)));
});

test("a budget that runs out in one reader is labelled there", t => {
  const { change } = setup(t);
  for (let i = 0; i < 200; i++) change("WID-1", "commented", ict(22, "10:30:00"), { comments: [i, i + 1] });
  const spent = new ActivityBudget();
  const whole = collectActivity(DAY, spent);
  // Enough for everything up to some of the audit log. Tickets and Git come last.
  const short = collectActivity(DAY, new ActivityBudget({ ...ACTIVITY_LIMITS, records: spent.used.records - 100 }));
  assert.deepEqual(states(short.coverage), { ...HEALTHY, ticket: ["partial", "budget-records"], git: ["unavailable", "budget-records"] });
  assert.deepEqual(short.records.sessions, whole.records.sessions);

  let clock = 0;
  const late = collectActivity(DAY, new ActivityBudget(ACTIVITY_LIMITS, () => (clock += 400)));
  assert.ok(late.coverage.some(source => source.reasons.includes("budget-time")));
  assert.ok(late.coverage.every(source => source.state !== "complete" || !source.reasons.length));
});

test("dense logs use spare records but leave later readers their shares", t => {
  const { write, folder } = setup(t), id = "d-0000a1";
  const dense = (count: number) => {
    const progress = { deployId: id, timestamp: ict(22, "10:00:00"), kind: "tool_use" };
    write(join(folder(id), "activity.jsonl"), "{}\n".repeat(count - 1) + JSON.stringify(progress) + "\n");
    return collectActivity(DAY, new ActivityBudget(ACTIVITY_LIMITS, () => 0));
  };
  const whole = dense(85_000);
  assert.deepEqual(states(whole.coverage), HEALTHY);
  assert.ok(whole.records.sessions.find(run => run.id === id)?.activity.some(item => item.at === ict(22, "10:00:00")));
  const over = dense(100_001), coverage = states(over.coverage);
  assert.deepEqual(coverage["activity-log"], ["partial", "budget-records"]);
  for (const source of ["delivery", "ticket", "git"]) assert.deepEqual(coverage[source], states(whole.coverage)[source]);
  assert.deepEqual(over.records.events, whole.records.events);
});

test("a slow log leaves the time for file changes untouched", t => {
  const { log } = setup(t);
  log("d-0000a1", Array.from({ length: 4000 }, () => ({ deployId: "d-0000a1", timestamp: ict(22, "09:30:00"), kind: "tool_use" })));
  // Every look at this clock takes a moment, so the log takes between one and two and a half seconds.
  let clock = 0;
  const { records, coverage } = collectActivity(DAY, new ActivityBudget(ACTIVITY_LIMITS, () => (clock += 0.1)));
  assert.ok(clock > 1_000, String(clock));
  assert.deepEqual([states(coverage)["activity-log"], states(coverage)["file-time"]], [["complete"], ["complete"]]);
  assert.deepEqual(records.sessions.find(run => run.id === "d-0000a2")?.activity, [{ at: ict(22, "12:00:00"), evidence: "possible" }]);
});

test("a slow Git read does not cost a commit its ticket", t => {
  const { root, all, commit, ticket, write } = setup(t), sha = commit(all.widget.path, "Own", ict(22, "10:00:00"));
  ticket("WID-5", "widget", { linkedCommits: [{ repo: "widget", sha }] });
  // Reading tickets takes 1.4 seconds and each Git call 0.1, so together they need more than the time for tickets alone.
  const path = process.env["PATH"], real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), calls = join(root, "calls");
  chmodSync(write(join(root, "bin", "git"), `#!/bin/sh\nprintf x >> ${calls}\nexec ${real} "$@"\n`), 0o755);
  process.env["PATH"] = `${join(root, "bin")}:${path}`;
  t.after(() => { process.env["PATH"] = path; });
  writeFileSync(calls, "");
  let earlier = 0;
  class SlowTickets extends ActivityBudget {
    override share(limits: Parameters<ActivityBudget["share"]>[0]) { if (limits === ACTIVITY_SHARES.git) earlier = 1_400; return super.share(limits); }
  }
  const { records, coverage } = collectActivity(DAY, new SlowTickets(ACTIVITY_LIMITS, () => earlier + statSync(calls).size * 100));
  assert.ok(statSync(calls).size > 11, String(statSync(calls).size));
  assert.deepEqual([states(coverage), records.commits.map(item => item.ticketId), records.tickets.map(item => item.id)], [HEALTHY, ["WID-5"], ["GAD-1", "WID-1", "WID-5"]]);
});

test("without Git, or with an unread ticket, the other sources stay complete and nothing is inferred", { skip: process.getuid?.() === 0 }, t => {
  const { root, all, git, commit, ticket } = setup(t), base = git(all.widget.path, "rev-parse", "HEAD").trim();
  git(all.widget.path, "switch", "-q", "-c", "feature/WID-1-x");
  commit(all.widget.path, "Own", ict(22, "10:00:00"));
  ticket("WID-1", "widget", { linkedBranches: [{ repo: "widget", branch: "feature/WID-1-x", state: "materialized", baseSha: base, headSha: base, linkedAt: ict(22, "09:00:00") }] });
  const other = ticket("GAD-2", "gadget"), whole = collectActivity(DAY);
  assert.deepEqual([states(whole.coverage), whole.records.commits.map(item => [item.ticketId, item.association])], [HEALTHY, [["WID-1", "inferred"]]]);
  assert.deepEqual(collectActivity(DAY).records, whole.records);

  chmodSync(other, 0);
  const unread = collectActivity(DAY);
  assert.deepEqual([states(unread.coverage), unread.records.commits.map(item => [item.ticketId, item.doubt])], [{ ...HEALTHY, ticket: ["partial", "source-unreadable"] }, [[null, "evidence-incomplete"]]]);
  const view = buildDayView({ day: DAY, ...unread });
  assert.deepEqual(view.totals.commits.count, { state: "known", value: 1 });
  const unknown = { state: "unknown", value: null, reasons: ["source-unreadable"] };
  assert.deepEqual(view.rows.find(row => row.ticketId === "WID-1")?.commits.count, unknown);
  for (const filters of [{ ticket: "WID-1" }, { ticket: "WID-1", project: "widget" }]) {
    assert.deepEqual(buildDayView({ day: DAY, ...unread, filters }).totals.commits.count, unknown);
  }
  chmodSync(other, 0o600);
  assert.deepEqual(buildDayView({ day: DAY, ...collectActivity(DAY), filters: { ticket: "WID-1" } }).totals.commits.count, { state: "known", value: 1 });

  // The branch decides the ticket of a commit, so a gap in the registry does not matter to it.
  getDb().exec("INSERT INTO registry_events (deployment_id, team, event, timestamp) VALUES ('d-0000a1', 'builder', 'amended', '2026-12-22T10:30:00')");
  closeDb();
  const undated = collectActivity(DAY);
  assert.deepEqual([states(undated.coverage).registry, undated.records.commits], [["partial", "event-time-missing"], whole.records.commits]);
  getDb().exec("DELETE FROM registry_events WHERE timestamp = '2026-12-22T10:30:00'");
  closeDb();
  assert.deepEqual(collectActivity(DAY).records, whole.records);

  const path = process.env["PATH"];
  process.env["PATH"] = join(root, "nowhere");
  try {
    const without = collectActivity(DAY);
    assert.deepEqual([states(without.coverage), without.records], [{ ...HEALTHY, git: ["unavailable", "source-unreadable"] }, { ...whole.records, commits: [] }]);
  } finally { process.env["PATH"] = path; }
});

test("a repository with too many worktrees costs the others nothing", t => {
  const { all, commit } = setup(t);
  commit(all.widget.path, "Invented", ict(22, "10:00:00"));
  const whole = collectActivity(DAY), many = join(all.gadget.path, ".git", "worktrees"), before = new ActivityBudget();
  collectActivity(DAY, before);
  for (let i = 0; i < 6_000; i++) mkdirSync(join(many, `w${i}`), { recursive: true });
  const spent = new ActivityBudget(), { records, coverage } = collectActivity(DAY, spent);
  assert.deepEqual(records, whole.records);
  assert.ok(["registry", "delivery", "ticket", "git"].every(name => states(coverage)[name]?.includes("budget-records")), JSON.stringify(states(coverage)));
  assert.ok(spent.used.records - before.used.records <= 1_000, String(spent.used.records - before.used.records));
  assert.equal(Object.values(ACTIVITY_SHARES).reduce((sum, item) => sum + item.records, 0), ACTIVITY_LIMITS.records);
});

test("withdrawing a project removes its runs, tickets and events from the next read", t => {
  const { register, all, commit } = setup(t);
  commit(all.widget.path, "Invented", ict(22, "10:00:00")); commit(all.gadget.path, "Invented", ict(22, "10:00:00"));
  assert.equal(collectActivity(DAY).records.commits.length, 2);
  register({ gadget: all.gadget });
  const { records, coverage } = collectActivity(DAY);
  assert.deepEqual([records.sessions.map(run => run.id), records.tickets.map(ticket => ticket.id), records.events.map(event => event.ticketId)], [["d-0000b1"], ["GAD-1"], ["GAD-1", "GAD-1"]]);
  assert.deepEqual([states(coverage), records.commits.map(item => item.repo)], [HEALTHY, ["gadget"]]);
  assert.doesNotMatch(JSON.stringify([records, coverage]), /widget|WID|d-0000a/);
});

test("without readable settings nothing is read and nothing looks complete", t => {
  const { root, write } = setup(t);
  write(join(root, "config", "config.yaml"), "repos: [");
  const { records, coverage } = collectActivity(DAY);
  assert.deepEqual(records, { tickets: [], sessions: [], commits: [], events: [] });
  assert.ok(coverage.every(source => source.state === "unavailable"));
});
