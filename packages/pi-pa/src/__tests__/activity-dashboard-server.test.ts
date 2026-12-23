import assert from "node:assert/strict";
import { request, type Server } from "node:http";
import test, { type TestContext } from "node:test";
import type { ActivityDayView } from "@pa-platform/pa-core";
import { DASHBOARD_LIMITS, parseActivityQuery, startSessionDashboard, type ActivityReader, type ActivitySelection, type DashboardServerOptions } from "../session-dashboard-server.js";

const DAY = "date=2026-12-10&timezone=Asia/Ho_Chi_Minh";
const PAGES = ["/activity", "/activity.js", "/activity.css"];
const fakeView = (marker: string) => ({ marker }) as unknown as ActivityDayView;

async function host(t: TestContext, options: Partial<DashboardServerOptions> = {}) {
  const server: Server = await startSessionDashboard({ port: 0, ...options });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") => new Promise<{ status: number; body: string; type: string | undefined }>((resolve, reject) => {
    const call = request({ hostname: "127.0.0.1", port, path, method, headers, agent: false }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: response.statusCode!, body, type: response.headers["content-type"] }));
    });
    call.on("error", reject).end();
  });
  return { get, data: (query: string, headers = {}) => get(`/v2/activity?${query}`, { "X-PPA-Sessions": "1", ...headers }) };
}
function counting(reader: ActivityReader = async () => fakeView("ok")) {
  const calls: ActivitySelection[] = [];
  const activity: ActivityReader = (selection, current) => { calls.push(selection); return reader(selection, current); };
  return { calls, activity };
}

test("the page has words for every source and gap that the collector reports", async t => {
  const { body } = await (await host(t, { activity: counting().activity })).get("/activity.js");
  for (const reason of ["source-missing", "source-unsafe", "source-unreadable", "source-over-limit", "source-changed", "records-malformed", "file-history-unknown", "hosted-facts-unavailable", "screening-unavailable", "history-incomplete", "linked-commit-missing"]) assert.ok(body.includes(`'${reason}':'`), reason);
  for (const doubt of ["conflict", "shared-branch", "imported", "before-link", "link-incomplete", "evidence-incomplete", "link-not-exact", "message-only"]) assert.match(body, new RegExp(`'?${doubt}'?:'`), doubt);
  assert.ok(body.includes("Last request on this day") && body.includes("How or when it ended is not known."));
});

test("without a reader there is no page, link or data route", async t => {
  const plain = await host(t), enabled = await host(t, { activity: counting().activity });
  for (const path of [...PAGES, `/v2/activity?${DAY}`]) {
    const reply = await plain.get(path, { "X-PPA-Sessions": "1" });
    assert.deepEqual([reply.status, reply.body], [404, '{"error":"route"}'], path);
  }
  for (const path of ["/", "/projects"]) {
    const [before, after] = [await plain.get(path), await enabled.get(path)];
    assert.doesNotMatch(before.body, /activity/i);
    // The link is the only difference that a reader makes to the project view.
    assert.equal(after.body.replace('<a href="/activity" data-icon="pulse">Daily activity</a>', ""), before.body);
    assert.notEqual(after.body, before.body);
  }
  for (const path of ["/projects.js", "/projects.css"]) assert.equal((await enabled.get(path)).body, (await plain.get(path)).body);
  for (const [index, type] of ["text/html", "text/javascript", "text/css"].entries()) {
    const reply = await enabled.get(PAGES[index]!);
    assert.equal(reply.status, 200);
    assert.ok(reply.type?.startsWith(type));
  }
});

test("every guard answers before the reader is called", async t => {
  const { calls, activity } = counting();
  const { get, data } = await host(t, { activity });
  assert.equal((await get(`/v2/activity?${DAY}`)).status, 403);
  for (const [headers, status] of [[{ Host: "localhost" }, 400], [{ Origin: "http://example.invalid" }, 403], [{ "Sec-Fetch-Site": "cross-site" }, 403], [{ Cookie: "a=b" }, 400], [{ Authorization: "Basic x" }, 400]] as const) {
    assert.equal((await data(DAY, headers)).status, status, JSON.stringify(headers));
  }
  assert.equal((await get(`/v2/activity?${DAY}`, { "X-PPA-Sessions": "1" }, "POST")).status, 405);
  assert.equal(calls.length, 0);
  assert.equal((await data(DAY)).status, 200);
  assert.equal(calls.length, 1);
});

test("rejected selectors never reach the reader", async t => {
  const { calls, activity } = counting();
  const { data } = await host(t, { activity });
  const zone = "timezone=UTC";
  for (const [query, error] of [
    ["", "timezone"], ["date=2026-12-10", "timezone"], ["timezone=", "timezone"], ["timezone=Mars/Base", "timezone"], ["timezone=%2B07:00", "timezone"],
    [`date=2026-02-30&${zone}`, "date"], [`date=10-12-2026&${zone}`, "date"], [`date=&${zone}`, "date"], [`date=2999-01-01&${zone}`, "date"],
    ["date=2011-12-30&timezone=Pacific/Apia", "date"],
    [`${DAY}&${zone}`, "filters"], [`${DAY}&team=builder&team=builder`, "filters"], [`${DAY}&limit=5`, "filters"], [`${DAY}&__proto__=x`, "filters"],
    [`${DAY}&project=../widget`, "filters"], [`${DAY}&repo=/private`, "filters"], [`${DAY}&ticket=wid-1`, "filters"], [`${DAY}&ticket=`, "filters"],
    [`${DAY}&runtime=%0A`, "filters"], [`${DAY}&outcome=great`, "filters"],
  ] as const) {
    const reply = await data(query);
    assert.deepEqual([reply.status, JSON.parse(reply.body)], [400, { error }], query);
  }
  assert.equal(calls.length, 0);
});

test("the reader receives the resolved day and the named filters", async t => {
  const { calls, activity } = counting();
  const { data } = await host(t, { activity });
  await data(`${DAY}&project=widget&repo=widget&ticket=WID-1&team=builder&runtime=pi&outcome=failed`);
  assert.equal(new Date(calls[0]!.day.start).toISOString(), "2026-12-09T17:00:00.000Z");
  assert.deepEqual(calls[0]!.filters, { project: "widget", repo: "widget", ticket: "WID-1", team: "builder", runtime: "pi", outcome: "failed" });
  await data(`${DAY}&ticket=none`);
  assert.deepEqual(calls[1]!.filters, { ticket: "none" });
});

test("without a date the day is today in the requested zone", () => {
  const now = new Date("2026-12-22T18:00:00Z");
  const date = (query: string) => { const parsed = parseActivityQuery(query, now); return typeof parsed === "string" ? parsed : parsed.day.date; };
  assert.equal(date("timezone=UTC"), "2026-12-22");
  assert.equal(date("timezone=Asia/Ho_Chi_Minh"), "2026-12-23");
  // The same date can already exist in one zone and still be in the future in another.
  assert.equal(date("timezone=UTC&date=2026-12-23"), "date");
});

test("one read runs at a time, and the slot is free again after it ends", async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { calls, activity } = counting(async () => { entered.resolve(); await release.promise; return fakeView("first"); });
  const { data } = await host(t, { activity });
  const first = data(DAY);
  await entered.promise;
  const second = await data(DAY);
  assert.deepEqual([second.status, second.body, calls.length], [503, '{"error":"busy"}', 1]);
  release.resolve();
  assert.match((await first).body, /first/);
  assert.equal((await data(DAY)).status, 200);
});

test("a late reader gets no reply and is told that its request is over", async t => {
  const release = Promise.withResolvers<void>(), finished = Promise.withResolvers<boolean>();
  const { activity } = counting(async (_selection, current) => { await release.promise; finished.resolve(current()); return fakeView("late"); });
  const { data } = await host(t, { activity, deadlines: { overallMs: 100 } });
  await assert.rejects(data(DAY));
  release.resolve();
  assert.equal(await finished.promise, false);
});

test("failures and oversized views answer with a code only", async t => {
  const failing = await host(t, { activity: async () => { throw new Error("/private/registry.db is broken"); } });
  const throwing = await host(t, { activity: () => { throw new Error("/private/registry.db is broken"); } });
  for (const { data } of [failing, throwing]) {
    const reply = await data(DAY);
    assert.deepEqual([reply.status, reply.body], [503, '{"error":"capture-unavailable"}']);
  }
  // The limit is the plan's 2 MiB in bytes, not the larger one of the other pages.
  const LIMIT = 2 * 1024 * 1024, frame = Buffer.byteLength(JSON.stringify(fakeView("")));
  const sized = async (bytes: number) => (await host(t, { activity: async () => fakeView("\u00e9".repeat(Math.floor((bytes - frame) / 2)) + "x".repeat((bytes - frame) % 2)) })).data(DAY);
  const [below, at] = [await sized(LIMIT - 1), await sized(LIMIT)];
  assert.deepEqual([below.status, Buffer.byteLength(below.body)], [200, LIMIT - 1]);
  assert.deepEqual([at.status, at.body], [503, '{"error":"response-limit"}']);
  assert.equal(DASHBOARD_LIMITS.responseBytes, 32 * 1024 * 1024);
});
