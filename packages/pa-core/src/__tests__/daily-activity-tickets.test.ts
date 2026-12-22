import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { ActivityBudget } from "../daily-activity/budget.js";
import { collectActivity } from "../daily-activity/collect.js";
import { buildDayView } from "../daily-activity/day-view.js";
import { readLines } from "../daily-activity/line-reader.js";
import type { ActivitySource } from "../daily-activity/model.js";
import { closeDb, getDb } from "../registry/index.js";
import { TicketStore } from "../tickets/store.js";
import { activityFixture, dayOf, ict } from "./daily-activity-fixture.js";

const DAY = dayOf(22, ict(22, "17:35:00"));

function setup(t: TestContext) {
  const fixture = activityFixture(t), widget = fixture.repository("widget"), gadget = fixture.repository("gadget");
  const all = { widget: { path: widget, prefix: "WID" }, gadget: { path: gadget, prefix: "GAD" } };
  fixture.register(all);
  getDb();
  const collect = (day = DAY) => {
    closeDb();
    const { records, coverage } = collectActivity(day);
    return { records, coverage, reasons: (source: ActivitySource) => coverage.find(item => item.source === source)!.reasons, actions: records.events.map(event => [event.ticketId, event.action]) };
  };
  return { ...fixture, all, collect };
}

test("dated ticket records make a row without a session, a commit or an alert", t => {
  const { ticket, change, approval, collect } = setup(t);
  ticket("WID-1", "widget", { title: "Invented ticket", status: "review-uat" }); ticket("WID-2", "widget");
  change("WID-1", "updated", ict(22, "10:00:00"), { status: ["implementing", "review-uat"], updatedAt: ["a", "b"] });
  change("WID-1", "attached", ict(22, "11:00:00"), { reportIntent: [null, "x"], doc_ref: [null, { type: "attachment", path: "deployments/d-0000aa/private-report.html" }] });
  approval("WID-1", "widget", "decision-1", ict(20, "09:00:00"));
  approval("WID-1", "widget", "decision-2", ict(22, "12:00:00"), { operation: "revoke", revokes: "decision-1" });
  approval("WID-2", "widget", "decision-3", ict(22, "13:00:00"));

  const { records, coverage } = collect();
  // The Git reader is not part of this phase. Stand in for a complete, empty one.
  const whole = coverage.map(source => source.source === "git" ? { ...source, state: "complete" as const, reasons: [] } : source);
  const view = buildDayView({ day: DAY, records, coverage: whole });
  assert.deepEqual(view.rows.map(row => [row.ticketId, row.events.length, row.sessions.count, row.commits.count]), [
    ["WID-1", 3, { state: "known", value: 0 }, { state: "known", value: 0 }], ["WID-2", 1, { state: "known", value: 0 }, { state: "known", value: 0 }]]);
  assert.deepEqual(view.events.map(event => [event.occurred.time, event.action, event.kind, event.detail]).slice(0, 2), [
    ["10:00:00", "status changed", "ticket-changed", { state: "available", value: "From implementing to review-uat." }],
    ["11:00:00", "document attached", "delivery", { state: "available", value: "Document type: attachment." }]]);
  assert.deepEqual(view.events.slice(2).map(event => [event.action, event.source, event.actor, event.deploymentId]), [["approval revoked", "delivery", { state: "withheld" }, null], ["approval recorded", "delivery", { state: "withheld" }, null]]);
  assert.deepEqual([view.attention, view.sessions], [[], []]);
  // The status is what the record says now, not a dated change.
  assert.deepEqual([view.rows[0]?.status, view.rows[0]?.statusObserved?.time], ["review-uat", "17:35:00"]);
  assert.doesNotMatch(JSON.stringify([records, view]), /private|local-uid|d-0000aa/);

  // Approval and revocation are separate, ordered facts on the day they happened.
  const earlier = collect(dayOf(20, ict(22, "17:35:00")));
  assert.deepEqual(earlier.actions, [["WID-1", "approval recorded"]]);
  assert.deepEqual(earlier.reasons("delivery"), ["hosted-facts-unavailable"]);
});

test("an entry keeps its ID after an append, and equal times keep file order", t => {
  const { ticket, change, collect } = setup(t);
  ticket("WID-1", "widget");
  const at = ict(22, "10:00:00");
  change("WID-1", "commented", at, { comments: [0, 1] }); change("WID-1", "commented", at, { comments: [1, 2] }, "builder/team-manager");
  const before = collect().records.events;
  change("WID-1", "created", ict(22, "09:00:00")); change("WID-1", "commented", at, { comments: [2, 3] });
  const after = collect().records.events;
  assert.deepEqual(after.filter(event => event.sourceOrder < 2), before);
  assert.equal(new Set(after.map(event => event.key)).size, 4);
  const view = buildDayView({ day: DAY, records: collect().records, coverage: [] });
  assert.deepEqual(view.events.map(event => [event.action, event.actor]), [["ticket created", { state: "available", value: "sinh" }], ["comment added", { state: "available", value: "sinh" }],
    ["comment added", { state: "available", value: "builder/team-manager" }], ["comment added", { state: "available", value: "sinh" }]]);
});

test("the ticket store's own writes give one event for each change", t => {
  const { all, git, audit } = setup(t), store = new TicketStore();
  const id = store.create({ project: "widget", title: "Invented ticket", summary: "", description: "", status: "done", priority: "low", type: "task", assignee: "sinh", estimate: "S", from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] } as never, "sinh").id;
  git(all.widget.path, "branch", `feature/${id}-sample`);
  const sha = git(all.widget.path, "rev-parse", "HEAD").trim();
  store.update(id, { add_linked_branch: { repo: "widget", branch: `feature/${id}-sample` } }, "sinh");
  store.update(id, { add_linked_commit: { repo: "widget", sha } }, "sinh");
  store.update(id, { title: "Another title", priority: "high" }, "sinh");
  const comment = store.comment(id, "sinh", "Invented private comment");
  store.editComment(id, comment.id, "Invented private edit", "sinh");
  store.archive(id, "sinh");
  const moved = store.move(id, "gadget", "sinh");
  closeDb();

  const lines = readFileSync(audit, "utf8").trim().split("\n").length;
  const written = { start: Date.now() - 86_400_000, end: Date.now() + 86_400_000, cutoff: Date.now(), until: Date.now() + 1, date: "invented", timezone: "UTC" };
  const { records } = collectActivity(written);
  assert.deepEqual(records.events.map(event => event.action), ["ticket created", "branch linked", "commit link recorded", "details changed", "comment added", "comment edited", "ticket archived", "ticket moved"]);
  assert.ok(lines > records.events.length);
  assert.ok(records.events.every(event => event.ticketId === moved.id && event.project === "gadget"));
  assert.deepEqual(records.events[2]?.detail, { state: "available", value: `Reported link to commit ${sha.slice(0, 10)}. It does not show that the commit was merged.` });
  assert.deepEqual(records.events[3]?.detail, { state: "available", value: "Changed: priority, title." });
  assert.doesNotMatch(JSON.stringify(records), /private/);
  assert.deepEqual(records.commits, [], "a link is not a commit");
});

test("a combined change keeps what its companion entries do not say", t => {
  const { ticket, change, collect } = setup(t);
  ticket("WID-1", "widget");
  const branch = { repo: "widget", branch: "feature/WID-1-x" };
  change("WID-1", "branch_link_added", ict(22, "10:00:00"), { branch: [null, branch] });
  change("WID-1", "updated", ict(22, "10:00:00"), { status: ["implementing", "review-uat"], linkedBranches: [[], [branch]] });
  change("WID-1", "updated", ict(22, "11:00:00"), { status: ["review-uat", "cancelled"], updatedAt: ["a", "b"] });
  change("WID-1", "deleted", ict(22, "11:00:00"), { status: ["review-uat", "cancelled"] });
  change("WID-1", "updated", ict(22, "12:00:00"), { updatedAt: ["a", "b"] });
  const { actions, records } = collect();
  assert.deepEqual(actions, [["WID-1", "branch linked"], ["WID-1", "status changed"], ["WID-1", "ticket cancelled"]]);
  assert.deepEqual(records.events[1]?.detail, { state: "available", value: "From implementing to review-uat." });
});

test("a foreign or unregistered project never appears, not even in a gap", t => {
  const { ticket, change, approval, collect, register, all } = setup(t);
  ticket("WID-1", "widget"); ticket("WID-9", "gadget"); ticket("STR-1", "stranger"); ticket("GAD-1", "gadget");
  for (const id of ["WID-1", "WID-9", "STR-1", "GAD-1"]) change(id, "commented", ict(22, "10:00:00"), { comments: [0, 1] });
  change("STR-1", "commented", undefined);
  approval("STR-1", "stranger", "decision-1", ict(22, "10:00:00")); approval("WID-1", "gadget", "decision-2", ict(22, "10:00:00"));
  const both = collect();
  assert.deepEqual(both.actions, [["WID-1", "comment added"], ["GAD-1", "comment added"]]);
  assert.deepEqual([both.reasons("ticket"), both.reasons("delivery")], [[], ["hosted-facts-unavailable"]]);
  assert.doesNotMatch(JSON.stringify([both.records, both.coverage]), /STR|stranger|WID-9/);

  register({ widget: all.widget });
  const one = collect();
  assert.deepEqual([one.actions, one.records.tickets.map(item => item.id), one.reasons("ticket")], [[["WID-1", "comment added"]], ["WID-1"], []]);
});

test("a torn, corrupt or untimed entry leaves the good ones and a gap", t => {
  const { ticket, change, audit, collect } = setup(t);
  ticket("WID-1", "widget");
  change("WID-1", "commented", ict(22, "10:00:00"), { comments: [0, 1] });
  const good = readFileSync(audit, "utf8");
  for (const [broken, reason] of [[good.slice(0, 40), "records-malformed"], ["{\"ticket_id\":\n", "records-malformed"], ["{\"ticket_id\":\"WID-1\",\"action\":\"commented\"}\n", "event-time-missing"]] as const) {
    writeFileSync(audit, good);
    appendFileSync(audit, broken);
    const read = collect();
    assert.deepEqual([read.actions, read.reasons("ticket")], [[["WID-1", "comment added"]], [reason]]);
  }
  rmSync(audit);
  assert.deepEqual([collect().actions, collect().reasons("ticket")], [[], ["source-missing"]]);
  // A named ticket without a readable record is a gap as well.
  writeFileSync(audit, good.replaceAll("WID-1", "WID-2"));
  assert.deepEqual([collect().actions, collect().reasons("ticket")], [[], ["ticket-record-missing"]]);
});

test("a log that is replaced or cut during the read is reported, and growth is not", t => {
  const { change, audit } = setup(t);
  const entries = () => { rmSync(audit, { force: true }); for (let i = 0; i < 3; i++) change("WID-1", "commented", ict(22, "10:00:00")); };
  const during = (act: () => void) => {
    entries();
    let count = 0;
    const reasons = readLines(audit, 1024 * 1024, new ActivityBudget(), () => { if (count++ === 0) act(); });
    return [count, reasons];
  };
  assert.deepEqual(during(() => change("WID-1", "commented", ict(22, "11:00:00"))), [3, []]);
  assert.deepEqual(during(() => { const copy = `${audit}.new`; writeFileSync(copy, readFileSync(audit)); renameSync(copy, audit); }), [3, ["source-changed"]]);
  assert.deepEqual(during(() => writeFileSync(audit, "")), [3, ["source-changed"]]);
});
