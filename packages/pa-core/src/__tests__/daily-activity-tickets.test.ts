import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { ACTIVITY_LIMITS, ActivityBudget } from "../daily-activity/budget.js";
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
  const view = buildDayView({ day: DAY, records, coverage });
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
  // The fixture dates its first commit long ago. Linking it does not move it.
  assert.deepEqual(records.commits, [], "a link is not a commit of its day");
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

  // A link to a commit of a repository that is not registered now keeps no part of its ID.
  change("WID-1", "commit_link_added", ict(22, "11:00:00"), { commit: [null, { repo: "gadget", sha: "abcdef0123".repeat(4) }] });
  assert.match(JSON.stringify(collect().records), /to commit abcdef0123\./);
  register({ widget: all.widget });
  assert.doesNotMatch(JSON.stringify(collect().records), /abcdef0123|gadget/);
  const one = collect();
  assert.deepEqual([one.actions, one.records.tickets.map(item => item.id), one.reasons("ticket")], [[["WID-1", "comment added"], ["WID-1", "commit link recorded"]], ["WID-1"], []]);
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

test("a log that is replaced, cut or rewritten during the read is reported, but an append is not", t => {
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
  assert.deepEqual(during(() => {
    const original = readFileSync(audit, "utf8");
    writeFileSync(audit, original.replace("WID-1", "WID-2") + original);
  }), [3, ["source-changed"]]);
  entries();
  const size = readFileSync(audit).length;
  const budget = new ActivityBudget({ ...ACTIVITY_LIMITS, inputBytes: size });
  assert.deepEqual(readLines(audit, size, budget, ({ index }) => {
    if (index === 0) appendFileSync(audit, "{}\n");
  }), ["budget-bytes"]);
  assert.equal(budget.used.bytes, size);
});

test("a run follows its ticket to another project, and out of view with it", t => {
  const { event, change, ticket, write, root, collect, register, all } = setup(t);
  event("d-000001", "started", ict(22, "09:00:00"), { repo_root: all.widget.path, ticket_id: "WID-1" });
  write(`${root}/usage/tickets/WID-1.json`, JSON.stringify({ _alias: true, id: "WID-1", movedTo: "GAD-7" }));
  ticket("GAD-7", "gadget"); change("GAD-7", "commented", ict(22, "10:00:00"), { comments: [0, 1] });
  const view = (filters = {}) => { const { records, coverage } = collect(); return buildDayView({ day: DAY, records, coverage, filters }); };
  assert.deepEqual(view().rows.map(row => [row.ticketId, row.project, row.sessions.ids, row.events.length]), [["GAD-7", "gadget", ["d-000001"], 1]]);
  assert.deepEqual([view().choices.ticket, view({ project: "gadget" }).totals.sessions.count.value], [["GAD-7"], 1]);

  register({ widget: all.widget });
  const without = view();
  assert.deepEqual([without.rows.map(row => [row.ticketId, row.sessions.ids]), without.choices.ticket], [[[null, ["d-000001"]]], ["none"]]);
  assert.deepEqual(without.sessions[0]?.ticketWithheld, { launch: true, current: true });
  // A ticket that cannot be read keeps its ID, with a gap.
  rmSync(`${root}/usage/tickets/WID-1.json`);
  assert.deepEqual([view().rows.map(row => row.ticketId), collect().reasons("ticket")], [["WID-1"], ["ticket-record-missing"]]);
  assert.deepEqual(view().coverage.find(source => source.source === "ticket")?.reasons, ["ticket-record-missing"]);
});

test("a tag edit next to an archive entry stays a change of its own", t => {
  const { ticket, change, collect } = setup(t);
  ticket("WID-1", "widget");
  change("WID-1", "updated", ict(22, "10:00:00"), { tags: [["a"], ["a", "b"]] });
  change("WID-1", "archived", ict(22, "10:00:00"), { tags: [["a", "b"], ["a", "b", "archived"]] });
  // One update that archives writes the same values twice.
  change("WID-1", "updated", ict(22, "11:00:00"), { tags: [["a"], ["a", "archived"]] });
  change("WID-1", "archived", ict(22, "11:00:00"), { tags: [["a"], ["a", "archived"]] });
  assert.deepEqual(collect().actions.map(([, action]) => action), ["details changed", "ticket archived", "ticket archived"]);
});

test("only an approval is described as permission", t => {
  const { ticket, approval, collect } = setup(t);
  ticket("WID-1", "widget");
  const permits = /It allows publishing|It covers the content only/;
  for (const [index, decision] of ["approved", "rejected", "changes-requested", "cancelled"].entries()) for (const publish of [true, false]) {
    approval("WID-1", "widget", "decision-1", ict(22, "10:00:00"), { decision, scope: { content: true, publish, queue: false } });
    const { detail } = collect().records.events[0]!, text = detail.state === "available" ? String(detail.value) : "";
    assert.deepEqual([permits.test(text), /It gives no permission/.test(text), /was part of the request/.test(text)], [index === 0, index > 0, index > 0 && publish], `${decision} ${publish}`);
  }
});

test("unrelated files in the ticket folder count against the limit", t => {
  const { ticket, root, write, collect } = setup(t);
  ticket("WID-1", "widget");
  for (let i = 0; i < 60; i++) write(`${root}/usage/tickets/note-${i}.txt`, "");
  collect();
  const used = (records: number) => { const budget = new ActivityBudget({ ...ACTIVITY_LIMITS, records }), { coverage } = collectActivity(DAY, budget); return { records: budget.used.records, reasons: coverage.find(item => item.source === "ticket")!.reasons }; };
  assert.ok(used(1000).records > 60);
  assert.ok(used(40).reasons.includes("budget-records"));
});

test("a decision that PA did not name is left out whole", t => {
  const { ticket, approval, collect } = setup(t);
  ticket("WID-1", "widget");
  approval("WID-1", "widget", "decision-1", ict(22, "10:00:00")); approval("WID-1", "widget", "decision-private-label", ict(22, "11:00:00"));
  const { records, coverage, actions, reasons } = collect();
  assert.deepEqual([actions, reasons("delivery")], [[["WID-1", "approval recorded"]], ["hosted-facts-unavailable", "records-malformed"]]);
  assert.doesNotMatch(JSON.stringify([records, coverage]), /private-label/);
});

test("one write across midnight is one change, on the day of its first entry", t => {
  const { ticket, change, collect } = setup(t), link = { repo: "widget", branch: "feature/WID-1-x" };
  ticket("WID-1", "widget");
  change("WID-1", "branch_link_added", ict(21, "23:59:59.900"), { branch: [null, link] });
  change("WID-1", "updated", ict(22, "00:00:00.100"), { linkedBranches: [[], [link]] });
  assert.deepEqual([collect(dayOf(21, ict(22, "17:35:00"))).actions, collect().actions], [[["WID-1", "branch linked"]], []]);
});
