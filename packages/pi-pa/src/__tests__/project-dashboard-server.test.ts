import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readDashboardProjects, readDashboardTicket, readDashboardTickets } from "@pa-platform/pa-core";
import { startSessionDashboard } from "../session-dashboard-server.js";
import { worktreesReader } from "../project-dashboard-worktrees.js";

test("project landing and bounded scoped pages use the local listener; the classic dashboard remains available", async t => {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-transport-"));
  let reads = 0, exactReads = 0;
  for (let i = 1; i < 35; i++) writeFileSync(join(dir, `DEMO-${i}.json`), JSON.stringify({ id: `DEMO-${i}`, project: "widget-lab", status: "idea", title: "Widget ticket" }));
  for (let i = 1; i < 35; i++) writeFileSync(join(dir, `CLOSED-${i}.json`), JSON.stringify({ id: `CLOSED-${i}`, project: "widget-lab", status: "done", title: "Historical ticket" }));
  writeFileSync(join(dir, "ARC-1.json"), JSON.stringify({ id: "ARC-1", project: "archive-lab", status: "done", title: "Archive ticket" }));
  const server = await startSessionDashboard({ port: 0, projectReaders: {
    projects: () => readDashboardProjects(() => ({ "widget-lab": { path: "/private/widget" }, "archive-lab": { path: "/private/archive" } })),
    tickets: () => { reads++; return readDashboardTickets(dir); },
    ticket: (project, id) => { exactReads++; return readDashboardTicket(project, id, dir); },
    sessions: async () => ({ state: "unavailable", reasons: ["fixture-unavailable"], capture: { startedAt: "2026-12-03T00:00:00Z", endedAt: "2026-12-03T00:00:00Z" } }),
  } });
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const read = (path: string) => fetch(base + path, { headers: { "X-PPA-Sessions": "1" }, credentials: "omit" });
  assert.match(await (await fetch(base + "/")).text(), /\/projects\.js/);
  assert.match(await (await fetch(base + "/projects")).text(), /\/projects\.js/);
  assert.match(await (await fetch(base + "/sessions-legacy")).text(), /\/dashboard\.js/);
  assert.equal((await fetch(base + "/v2/project-tickets")).status, 403);
  assert.equal((await fetch(base + "/v2/project-tickets", { method: "POST", headers: { "X-PPA-Sessions": "1" } })).status, 405);
  const exact = '/v2/project-ticket?project=widget-lab&ticket=DEMO-34';
  assert.equal((await fetch(base + exact)).status, 403);
  for (const headers of [{ Cookie: 'fixture=yes' }, { Origin: 'http://example.test' }]) {
    assert.ok([400, 403].includes((await fetch(base + exact, { headers: { ...headers, 'X-PPA-Sessions': '1' } as Record<string, string> })).status));
  }
  for (const path of ['/v2/project-ticket', exact + '&ticket=DEMO-1', exact + '&offset=32', exact.replace('DEMO-34', 'demo-34')]) {
    assert.equal((await read(path)).status, 400);
  }
  assert.equal((await read(exact.replace('widget-lab', 'unregistered'))).status, 404);
  assert.equal(exactReads, 0);
  const result = await read(exact);
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await result.json() as { data: { title: unknown } }).data.title, { state: 'available', text: 'Widget ticket', truncated: false });
  const mismatch = await read(exact.replace('widget-lab', 'archive-lab'));
  assert.equal(mismatch.status, 404);
  assert.deepEqual(await mismatch.json(), { error: 'ticket-not-found' });
  writeFileSync(join(dir, 'DEMO-99.json'), 'unreadable fixture');
  const corrupt = await read(exact.replace('DEMO-34', 'DEMO-99'));
  assert.equal(corrupt.status, 503);
  assert.deepEqual(await corrupt.json(), { error: 'ticket-unavailable' });
  rmSync(join(dir, 'DEMO-99.json'));
  assert.equal(reads, 0);
  const session = await (await read("/v2/project-sessions")).json() as { state: string };
  assert.equal(session.state, "unavailable");
  const index = await (await read("/v2/project-tickets")).json() as { state: string; data: { revision: string; totals: Record<string, { outstanding: number }> } };
  assert.equal(index.state, "complete");
  assert.equal(index.data.totals["widget-lab"]?.outstanding, 34);
  assert.equal(index.data.totals["archive-lab"]?.outstanding, 0);
  assert.doesNotMatch(JSON.stringify(index), /private\/|Widget ticket|Archive ticket/);
  const query = `revision=${index.data.revision}`;
  const path = `/v2/project-tickets?project=widget-lab&${query}`;
  const page = await (await read(`${path}&group=active`)).json() as { rows: Array<{ project: string; id: string }>; next: { offset: number; group: string }; observedStages: { idea: number; done: number } };
  assert.deepEqual(page.next.group, "active");
  assert.deepEqual([page.observedStages.idea, page.observedStages.done], [34, 34]);
  const closed = await (await read(`${path}&group=closed`)).json() as typeof page;
  assert.equal(closed.rows.length, 32);
  assert.ok(closed.rows.every(row => row.id.startsWith("CLOSED-")));
  assert.deepEqual(closed.next.group, "closed");
  assert.equal((await read(`${path}&group=other`)).status, 400);
  assert.equal(page.rows.length, 32);
  assert.ok(page.rows.every(row => row.project === "widget-lab"));
  const next = await (await read(`${path}&group=active&offset=${page.next.offset}`)).json() as typeof page;
  const closedNext = await (await read(`${path}&group=closed&offset=${closed.next.offset}`)).json() as typeof page;
  assert.deepEqual(closedNext.rows.map(row => row.id), ["CLOSED-33", "CLOSED-34"]);
  assert.deepEqual(next.rows.map(row => row.id), ["DEMO-33", "DEMO-34"]);
  assert.equal(reads, 1);
  assert.equal((await read(`/v2/project-tickets?project=archive-lab&${query}&offset=32`)).status, 400);
  assert.equal((await read(`/v2/project-tickets?project=unknown&${query}`)).status, 404);
  assert.equal((await read(`/v2/project-tickets?project=widget-lab&project=archive-lab&${query}`)).status, 400);
  await read("/v2/project-tickets");
  assert.equal((await read(`/v2/project-tickets?project=widget-lab&${query}`)).status, 409);
  assert.equal(reads, 2);
});

test("only a guarded exact Worktrees POST can invoke status; holds its slot until settlement", async t => {
  const root = mkdtempSync(join(tmpdir(), "worktrees-route-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const server = await startSessionDashboard({ port: 0,
    projectReaders: { projects: () => readDashboardProjects(() => ({ docs: { path: root } })) },
    worktrees: worktreesReader({ repositories: () => ({ docs: { path: root } }), provider: async cwd => {
      assert.equal(cwd, root); calls++; entered.resolve(); await release.promise;
      return Buffer.from(JSON.stringify({ schema: "ppa-treehouse-dashboard/v1", presence: "absent", maxTrees: 16, rows: [] }));
    } }),
  });
  t.after(async () => { release.resolve(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, path = "/v2/project-worktrees", url = `${base}${path}?project=docs`;
  const headers = { "X-PPA-Sessions": "1", Origin: base };
  const send = (query: string, options: RequestInit = {}) => fetch(`${base}${path}${query}`, { method: "POST", headers, ...options });
  assert.equal((await fetch(url, { headers })).status, 405);
  assert.equal((await send("?project=docs", { headers: { "X-PPA-Sessions": "1" } })).status, 403);
  assert.equal((await send("?project=docs", { headers: { ...headers, Origin: "https://elsewhere.invalid" } })).status, 403);
  assert.equal((await send("?project=docs", { headers: { ...headers, Cookie: "a=b" } })).status, 400);
  assert.equal((await send("?project=docs", { body: "unexpected" })).status, 400);
  for (const query of ["", "?project=%64ocs", "?project=docs&project=docs", "?project=../docs", "?project=docs&root=/tmp"]) {
    assert.equal((await send(query)).status, 400);
  }
  assert.equal((await send("?project=unknown")).status, 404);
  assert.equal(calls, 0);
  const controller = new AbortController();
  const pending = assert.rejects(send("?project=docs", { signal: controller.signal }), { name: "AbortError" });
  await entered.promise;
  controller.abort(); await pending;
  const busy = await send("?project=docs"); assert.equal(busy.status, 503); assert.deepEqual(await busy.json(), { error: "busy" });
  assert.equal((await fetch(`${base}/v2/projects`, { headers })).status, 200);
  assert.equal(calls, 1);
  release.resolve();
  let response = await send("?project=docs");
  for (let i = 0; response.status === 503 && i < 10; i++) response = await send("?project=docs");
  assert.equal(response.status, 200);
  const sample = await response.json() as { data: { presence: string; rows: unknown[] } };
  assert.deepEqual([sample.data.presence, sample.data.rows], ["absent", []]);
  assert.equal(calls, 2);
});

test("branch comparisons use the guarded read transport and never invoke Worktrees status", async t => {
  let calls = 0, providerCalls = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const server = await startSessionDashboard({ port: 0,
    worktrees: async () => { providerCalls++; throw new Error(); },
    branchDetails: async (selection, current) => {
      ++calls;
      assert.deepEqual(selection, { project: "docs", branch: "feature/export", ticket: "DEMO-1" });
      assert.ok(current()); entered.resolve(); await release.promise;
      return { state: "unavailable", reason: "branch-missing", capture: { startedAt: "before", endedAt: "after" } };
    },
  });
  t.after(async () => { release.resolve(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const url = `${base}/v2/project-branch?project=docs&branch=feature%2Fexport&ticket=DEMO-1`;
  const headers = { "X-PPA-Sessions": "1" };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, Origin: "http://elsewhere.invalid" } })).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, Cookie: "a=b" } })).status, 400);
  assert.equal((await fetch(url, { method: "POST", headers })).status, 405);
  assert.equal((await fetch(url + "&root=%2Ftmp", { headers })).status, 400);
  assert.equal(calls, 0);
  const pending = fetch(url, { headers }); await entered.promise;
  assert.equal((await fetch(url, { headers })).status, 503);
  const script = await fetch(`${base}/projects.js`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /function branchReview\(/);
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { state: "unavailable", reason: "branch-missing", capture: { startedAt: "before", endedAt: "after" } });
  assert.deepEqual([calls, providerCalls], [1, 0]);
});

test("raw diff unlock requires the opted-in listener and exact key; only patch reads gain raw scope", async t => {
  const fixture = "a".repeat(64), digest = createHash("sha256").update(fixture).digest("hex");
  const observed: (string | undefined)[] = [];
  const branchDetails = async (_selection: unknown, _current: () => boolean, projection?: string) => {
    observed.push(projection);
    return { state: "unavailable" as const, reason: "branch-missing" as const, capture: { startedAt: "before", endedAt: "after" } };
  };
  const screened = await startSessionDashboard({ port: 0, branchDetails });
  const unlocked = await startSessionDashboard({ port: 0, branchDetails, rawDiffKeyDigest: digest });
  t.after(async () => {
    for (const server of [screened, unlocked]) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const base = (server: typeof unlocked) => {
    const address = server.address(); assert.ok(address && typeof address !== "string"); return `http://127.0.0.1:${address.port}`;
  };
  const unlock = "/v2/project-branch-raw", branch = "/v2/project-branch?project=docs&branch=main";
  const patch = branch + `&view=patch&observation=${"c".repeat(64)}&file=0`;
  const get = (server: typeof unlocked, path: string, headers: Record<string, string> = {}) => fetch(base(server) + path,
    { headers: { "X-PPA-Sessions": "1", ...headers }, credentials: "omit" });
  const key = { "X-PPA-Raw-Diff-Key": fixture };
  assert.doesNotMatch(await (await get(screened, "/")).text(), /data-raw-diff-review/);
  assert.match(await (await get(unlocked, "/")).text(), /data-raw-diff-review/);
  assert.equal((await get(screened, unlock, key)).status, 403);
  assert.equal((await get(screened, patch, key)).status, 403);
  assert.equal((await get(unlocked, unlock)).status, 403);
  assert.equal((await get(unlocked, unlock, { ...key, Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await get(unlocked, patch, { "X-PPA-Raw-Diff-Key": "b".repeat(64) })).status, 403);
  assert.equal((await get(unlocked, patch, { "X-PPA-Raw-Diff-Key": `${fixture}, ${fixture}` })).status, 403);
  assert.equal((await get(unlocked, unlock + "?key=anything", key)).status, 400);
  assert.equal((await get(unlocked, branch, key)).status, 403);
  assert.equal((await get(unlocked, "/v2/projects", key)).status, 400);
  assert.deepEqual(observed, []);
  const proof = await get(unlocked, unlock, key);
  assert.equal(proof.headers.get("cache-control"), "no-store");
  assert.deepEqual(await proof.json(), { state: "authorized" });
  assert.equal((await get(unlocked, patch)).status, 200);
  const raw = await get(unlocked, patch, key);
  assert.equal(raw.status, 200);
  assert.doesNotMatch(await raw.text(), new RegExp(fixture));
  assert.deepEqual(observed, ["screened", "authorized-raw"]);
});
