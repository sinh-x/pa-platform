import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readDashboardProjects, screenDashboardBranchName } from "../dashboard-projects.js";
import { loadSensitivePatterns } from "../sensitive-patterns.js";
import { loadReposYaml } from "../repos.js";
import { getUserConfigPath } from "../paths.js";
import { DASHBOARD_TICKET_LIMITS, readDashboardTicket, readDashboardTicketIdentity, readDashboardTickets } from "../tickets/dashboard-read.js";
import { ACTIVE_STATUSES, TERMINAL_STATUSES } from "../tickets/types.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "project-dashboard-tickets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = (id: string) => join(dir, `${id}.json`);
  const ticket = (id: string, fields: Record<string, unknown> = {}) => writeFileSync(path(id), JSON.stringify({
    id, project: "widget-lab", status: "idea", priority: "medium", title: "Review widget", assignee: "team/analyst", ...fields,
  }));
  return { dir, path, ticket };
}

test("registered projects include no-session projects and never publish configuration fields", () => {
  const observation = readDashboardProjects(() => ({ "widget-lab": { path: "/private/widget", description: "private description" },
    "no-sessions": { path: "/private/empty" }, "Invalid Case": { path: "/private/invalid" } }));
  assert.equal(observation.state, "partial");
  assert.deepEqual(observation.data, [{ key: "no-sessions", label: "no-sessions" }, { key: "widget-lab", label: "widget-lab" }]);
  assert.ok(!JSON.stringify(observation).includes("private"));
  assert.equal(readDashboardProjects(() => { throw new Error("private source"); }).state, "unavailable");
});

test("branch labels qualify structured long ticket slugs without opening opaque or policy-blocked names", t => {
  const name = "feature/PAP-393-dashboard-branch-details";
  const patterns = loadSensitivePatterns("unused", () => undefined);
  assert.equal(screenDashboardBranchName(name, patterns), true);
  assert.equal(screenDashboardBranchName("feature/abcdefghijklmnopqrstuvwxyzabcdef", patterns), false);
  assert.equal(screenDashboardBranchName("feature/PAP-393-abcdefghijklmnopqrstuvwxyzabcdef", patterns), false);
  assert.equal(screenDashboardBranchName(name, loadSensitivePatterns("unused", () => "contents:\n  - 'dashboard-branch'")), false);
  const f = fixture(t);
  f.ticket("DEMO-42", { linkedBranches: [{ repo: "widget-lab", branch: name, state: "materialized" }] });
  const result = readDashboardTicket("widget-lab", "DEMO-42", f.dir);
  assert.ok(result.state === "available");
  assert.equal(result.data.branches.items[0]?.branch, name);
});

test("only a readable declared repository catalogue can establish a complete empty catalogue", () => {
  const config = (yaml: string) => (path: string) => path === getUserConfigPath() ? yaml : undefined;
  assert.throws(() => loadReposYaml(config("defaults: {}"), true), /unavailable/);
  assert.throws(() => loadReposYaml(config("repos: []"), true), /unavailable/);
  assert.deepEqual(loadReposYaml(config("repos: {}"), true), {});
});

test("ticket totals use canonical lanes; exact project scope, safe fields, blockers and moved IDs", t => {
  const { dir, ticket, path } = fixture(t);
  const stages = [...ACTIVE_STATUSES, ...TERMINAL_STATUSES];
  stages.forEach((status, i) => ticket(`DEMO-${i + 1}`, { status }));
  ticket("DEMO-1", { blockedBy: ["DEMO-2", "DEMO-7", "DEMO-10", "DEMO-11"], title: "Do not publish /private/file",
    description: "Raw description", comments: [{ content: "Raw comment" }] });
  ticket("DEMO-10", { project: "widget-lab-other" });
  writeFileSync(path("DEMO-11"), '{"_alias":true,"movedTo":"DEMO-2"}');
  const before = readdirSync(dir).sort();
  const observation = readDashboardTickets(dir);
  assert.equal(observation.state, "complete");
  const page = observation.data.page("widget-lab")!;
  assert.deepEqual(page.totals, { outstanding: 6, stages: Object.fromEntries(stages.map(status => [status, 1])) });
  assert.equal(page.rows.length, stages.length);
  assert.deepEqual(page.rows[0], { id: "DEMO-1", project: "widget-lab", status: "idea", title: null,
    priority: "medium", assignee: "team/analyst", createdAt: null, blockersComplete: true,
    blockers: [{ id: "DEMO-2", disposition: "outstanding" }, { id: "DEMO-7", disposition: "closed" },
      { id: "DEMO-10", disposition: "unverified" }, { id: "DEMO-11", disposition: "unverified" }] });
  assert.deepEqual(observation.data.page("widget-lab-other")?.rows.map(row => row.id), ["DEMO-10"]);
  assert.deepEqual(observation.data.attention("widget-lab"), { count: 1, observed: [{ id: "DEMO-1", blocker: "DEMO-2", title: null }] });
  assert.deepEqual(observation.data.attention("widget-lab-other"), { count: 0, observed: [] });
  assert.equal(observation.data.totals("empty-project")?.outstanding, 0);
  assert.equal(observation.data.page("Widget-Lab"), null);
  assert.doesNotMatch(JSON.stringify(page), /private|description|comments|movedTo|Raw/);
  assert.deepEqual(readdirSync(dir).sort(), before);
});

test("exact ticket identity never follows an alias, mismatched ID or foreign record", t => {
  const { dir, ticket, path } = fixture(t);
  ticket("DOC-42");
  const version = readDashboardTicketIdentity("widget-lab", "DOC-42", dir);
  assert.ok(version);
  assert.equal(readDashboardTicketIdentity("other-project", "DOC-42", dir), null);
  assert.equal(readDashboardTicketIdentity("widget-lab", "DOC-41", dir), null);
  ticket("DOC-42", { title: "Edited ticket" });
  assert.notEqual(readDashboardTicketIdentity("widget-lab", "DOC-42", dir), version);
  ticket("DOC-42", { id: "DOC-11" });
  assert.equal(readDashboardTicketIdentity("widget-lab", "DOC-42", dir), null);
  ticket("DOC-42", { _alias: true, movedTo: "DOC-11" });
  assert.equal(readDashboardTicketIdentity("widget-lab", "DOC-42", dir), null);
  symlinkSync(path("DOC-42"), path("DOC-11"));
  assert.equal(readDashboardTicketIdentity("widget-lab", "DOC-11", dir), null);
});

test("continuations are bound to scope and one immutable capture; a new capture sees edits", t => {
  const { dir, ticket } = fixture(t);
  for (let i = 70; i > 0; i--) ticket(`DEMO-${i}`);
  const view = readDashboardTickets(dir);
  assert.equal(view.state, "complete");
  const first = view.data.page("widget-lab")!;
  assert.equal(first.rows.length, DASHBOARD_TICKET_LIMITS.pageSize);
  assert.ok(first.next);
  first.rows[0]!.title = "caller mutation";
  assert.equal(view.data.page("widget-lab")!.rows[0]!.title, "Review widget");
  ticket("DEMO-33", { status: "done" });
  const fresh = readDashboardTickets(dir);
  assert.equal(fresh.state, "complete");
  assert.equal(fresh.data.page("widget-lab", first.next), null);
  assert.equal(view.data.page("widget-lab-other", first.next), null);
  assert.equal(view.data.page("widget-lab", { ...first.next, offset: 1 }), null);
  const second = view.data.page("widget-lab", first.next)!;
  const third = view.data.page("widget-lab", second.next!)!;
  assert.equal(second.rows[0]!.status, "idea");
  assert.deepEqual(second.totals, first.totals);
  assert.equal(third.next, null);
  assert.deepEqual([...first.rows, ...second.rows, ...third.rows].map(row => row.id), Array.from({ length: 70 }, (_, i) => `DEMO-${i + 1}`));
  assert.equal(fresh.data.totals("widget-lab")?.outstanding, 69);
});

test("store unavailable is not empty; unreadable/oversized records don't produce complete counts", t => {
  const { dir, ticket, path } = fixture(t);
  assert.equal(readDashboardTickets(join(dir, "missing")).state, "unavailable");
  assert.equal(readDashboardTickets(dir).state, "complete");
  ticket("DEMO-1");
  ticket("DEMO-3");
  truncateSync(path("DEMO-3"), DASHBOARD_TICKET_LIMITS.fileBytes + 1);
  symlinkSync(path("DEMO-1"), path("DEMO-2"));
  writeFileSync(path("DEMO-4"), '{"id":"DEMO-4","project":"widget-lab","project":"another-project","status":"idea"}');
  const view = readDashboardTickets(dir);
  assert.equal(view.state, "partial");
  assert.deepEqual(view.reasons, ["ticket-read-limit", "ticket-record-unavailable"]);
  assert.deepEqual(view.data.page("widget-lab")?.rows.map(row => row.id), ["DEMO-1"]);
  assert.equal(view.data.totals("widget-lab"), null);
  assert.equal(view.data.observedOutstanding("widget-lab"), 1);
  assert.equal(view.data.observedOutstanding("empty-project"), 0);
  assert.equal(view.data.totals("empty-project"), null);
  assert.deepEqual(view.data.attention("widget-lab"), { count: null, observed: [] });
});

test("exact read screens entire fields, bounds collections and uses only exact dependency facts", t => {
  const { dir, ticket, path } = fixture(t);
  ticket("DEMO-1", { summary: "Line one\nLine two", description: "safe prefix ".repeat(130) + "/private/tail",
    blockedBy: ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4", "DEMO-5"],
    subTickets: [{ id: "DEMO-1-ST-1", title: "Subtask", status: "open" }, { id: "foreign" }],
    comments: Array.from({ length: 14 }, () => ({ author: "team/analyst", content: "Readable note. ".repeat(100) })),
    doc_refs: [{ path: "relative/storage-location", type: "attachment" }, { title: "Safe label", path: "https://private.example" }],
    linkedBranches: [{ repo: "widget-lab", branch: "feature/demo-change", state: "materialized", headSha: "abcd".repeat(10) }],
    linkedCommits: [{ repo: "widget-lab", sha: "1234".repeat(10), message: "Stored commit" }],
    tags: [], createdAt: "2020-03-08T03:00:00-04:00", updatedAt: "2020-03-08T07:00:00Z" });
  ticket("DEMO-2"); ticket("DEMO-3", { status: "done" }); ticket("DEMO-4", { project: "foreign", title: "Foreign title" });
  writeFileSync(path("DEMO-5"), '{"_alias":true,"movedTo":"DEMO-2"}');
  writeFileSync(path("DEMO-6"), "an unrelated malformed record");
  const before = readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), "utf8")]);
  const result = readDashboardTicket("widget-lab", "DEMO-1", dir);
  assert.equal(result.state, "available");
  if (result.state !== "available") return;
  assert.deepEqual(result.data.summary, { state: "available", text: "Line one\nLine two", truncated: false });
  assert.deepEqual(result.data.description, { state: "withheld" });
  assert.equal(result.data.comments.state, "partial");
  assert.equal(result.data.comments.items.length, 12);
  assert.equal(result.data.comments.items[0]?.content.state, "available");
  assert.match(JSON.stringify(result.data.comments.items[0]), /"truncated":true/);
  assert.deepEqual(result.data.tags, { state: "complete", items: [] });
  assert.equal(result.data.subtickets.state, "partial");
  assert.equal(result.data.attachments.items[0]?.title.state, "not-recorded");
  assert.equal(result.data.branches.items[0]?.branch, "feature/demo-change");
  assert.equal(result.data.commits.items[0]?.sha, "123412341234");
  assert.equal(result.data.createdAt, "2020-03-08T07:00:00.000Z");
  assert.deepEqual(result.data.blockers.map(b => b.disposition), ["unverified", "outstanding", "closed", "unverified", "unverified"]);
  assert.doesNotMatch(JSON.stringify(result), /safe prefix|private|storage-location|Foreign title|movedTo|unrelated|headSha/);
  assert.deepEqual(readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), "utf8")]), before);
});

test("ticket prose preserves ordinary slashes and formatting, not locators or secrets", t => {
  const { dir, ticket } = fixture(t);
  const summary = "  Compare before/after.\n\nUse and/or without changing spacing.  ";
  const locators = ["https://example.test/private", "/home/fixture/report", "../private/report", "~/report", "C:\\Users\\fixture", "docs/private.txt", "local/data/archive", "\\\\server\\share"];
  ticket("DEMO-1", { title: "Review input/output", summary, description: "Scope: UI/API/UAT",
    comments: [{ content: summary }, ...locators.map(path => ({ content: "Read " + path })), { content: `before/after ${"x".repeat(64)}` }] });
  const result = readDashboardTicket("widget-lab", "DEMO-1", dir);
  assert.equal(result.state, "available");
  if (result.state !== "available") return;
  assert.deepEqual(result.data.summary, { state: "available", text: summary, truncated: false });
  assert.deepEqual(result.data.description, { state: "available", text: "Scope: UI/API/UAT", truncated: false });
  assert.deepEqual(result.data.comments.items[0]?.content, result.data.summary);
  for (const comment of result.data.comments.items.slice(1)) assert.deepEqual(comment.content, { state: "withheld" });
  assert.equal(readDashboardTickets(dir).data?.page("widget-lab")?.rows[0]?.title, "Review input/output");
});

test("exact read distinguishes absence or wrong scope from uncertainty; card and detail validate Created identically", t => {
  const { dir, ticket, path } = fixture(t);
  const values = [undefined, "2055-01-01T00:00:00Z", "2020-03-08T03:00:00", "2021-02-29T00:00:00Z", "2020-03-08T03:00:00-04:00"];
  values.forEach((createdAt, i) => ticket(`DEMO-${i + 1}`, { createdAt }));
  const expected = [null, null, null, null, "2020-03-08T07:00:00.000Z"];
  const capture = readDashboardTickets(dir);
  assert.equal(capture.data?.page("widget-lab")?.rows.length, 5);
  assert.deepEqual(capture.data?.page("widget-lab")?.rows.map(row => row.createdAt), expected);
  for (let i = 0; i < values.length; i++) {
    const exact = readDashboardTicket("widget-lab", `DEMO-${i + 1}`, dir);
    assert.equal(exact.state, "available");
    if (exact.state === "available") assert.equal(exact.data.createdAt, expected[i]);
  }
  assert.deepEqual(readDashboardTicket("other", "DEMO-1", dir), { state: "not-found" });
  assert.deepEqual(readDashboardTicket("widget-lab", "DEMO-99", dir), { state: "not-found" });
  assert.deepEqual(readDashboardTicket("widget-lab", "DEMO-1", join(dir, "missing")), { state: "unavailable" });
  writeFileSync(path("DEMO-6"), '{"_alias":true,"movedTo":"DEMO-1"}');
  assert.deepEqual(readDashboardTicket("widget-lab", "DEMO-6", dir), { state: "not-found" });
  symlinkSync(path("DEMO-1"), path("DEMO-7"));
  assert.deepEqual(readDashboardTicket("widget-lab", "DEMO-7", dir), { state: "unavailable" });
  truncateSync(path("DEMO-1"), DASHBOARD_TICKET_LIMITS.fileBytes + 1);
  assert.deepEqual(readDashboardTicket("widget-lab", "DEMO-1", dir), { state: "unavailable" });
});

test("aggregate ticket byte budget bounds a large store with independently readable records", t => {
  const { dir, ticket } = fixture(t);
  const description = "x".repeat(DASHBOARD_TICKET_LIMITS.fileBytes - 512);
  for (let i = 0; i <= 40; i++) ticket(`DEMO-${i}`, { description });
  const view = readDashboardTickets(dir);
  assert.equal(view.state, "partial");
  assert.deepEqual(view.reasons, ["ticket-read-limit"]);
  assert.equal(view.data.page("widget-lab")?.rows.length, 32);
  assert.equal(view.data.totals("widget-lab"), null);
});
