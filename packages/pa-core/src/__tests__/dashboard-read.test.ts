import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readDashboardProjects } from "../dashboard-projects.js";
import { loadReposYaml } from "../repos.js";
import { getUserConfigPath } from "../paths.js";
import { DASHBOARD_TICKET_LIMITS, readDashboardTicketIdentity, readDashboardTickets } from "../tickets/dashboard-read.js";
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
    priority: "medium", assignee: "team/analyst", blockersComplete: true,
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
