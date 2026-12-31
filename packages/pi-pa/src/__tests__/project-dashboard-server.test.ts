import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readDashboardProjects, readProjectDashboardTicket, readProjectDashboardTickets } from "@pa-platform/pa-core";
import { DISPLAY_MARKUP } from "./fixtures/dashboard-display.js";
import { startSessionDashboard } from "../session-dashboard-server.js";
import { worktreesReader } from "../project-dashboard-worktrees.js";
import { runDailyFactsChild } from "../../../../scripts/dev/daily-facts-isolated.mjs";

test("the sole project dashboard serves exact details, attention and revision-bound pages", async t => {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-transport-"));
  let reads = 0, exactReads = 0;
  for (let i = 1; i < 35; i++) writeFileSync(join(dir, `DEMO-${i}.json`), JSON.stringify({ id: `DEMO-${i}`, project: "widget-lab", status: "idea", title: i === 34 ? DISPLAY_MARKUP : "Widget ticket",
    ...(i === 34 && { blockedBy: ["DEMO-1"], description: "Open https://fixture.example.invalid as text.", doc_refs: [{ path: "/private/attachment" }] }) }));
  for (let i = 1; i < 35; i++) writeFileSync(join(dir, `CLOSED-${i}.json`), JSON.stringify({ id: `CLOSED-${i}`, project: "widget-lab", status: "done", title: "Historical ticket" }));
  writeFileSync(join(dir, "ARC-1.json"), JSON.stringify({ id: "ARC-1", project: "archive-lab", status: "done", title: "Archive ticket" }));
  const server = await startSessionDashboard({ port: 0, projectReaders: {
    projects: () => readDashboardProjects(() => ({ "widget-lab": { path: "/private/widget" }, "archive-lab": { path: "/private/archive" } })),
    tickets: () => { reads++; return readProjectDashboardTickets(dir); },
    ticket: (project, id) => { exactReads++; return readProjectDashboardTicket(project, id, dir); },
    sessions: async () => ({ state: "unavailable", reasons: ["fixture-unavailable"], capture: { startedAt: "2026-12-03T00:00:00Z", endedAt: "2026-12-03T00:00:00Z" } }),
  } });
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const read = (path: string) => fetch(base + path, { headers: { "X-PPA-Sessions": "1" }, credentials: "omit" });
  for (const path of ["/", "/projects"]) {
    const html = await (await fetch(base + path)).text();
    assert.match(html, /\/projects\.js/);
    assert.doesNotMatch(html, /sessions-legacy/);
  }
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
  const detail = await result.json() as { data: { title: unknown; description: unknown } };
  assert.deepEqual(detail.data.title, { state: 'available', text: DISPLAY_MARKUP, truncated: false });
  assert.deepEqual(detail.data.description, { state: 'available', text: 'Open https://fixture.example.invalid as text.', truncated: false });
  assert.doesNotMatch(JSON.stringify(detail), /\/private\/attachment/);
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
  assert.ok(JSON.stringify(index).includes(DISPLAY_MARKUP), 'attention row title');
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
  assert.ok(JSON.stringify(next.rows[1]).includes(DISPLAY_MARKUP), 'continued card title');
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
  const patch = `${url}&view=patch&observation=${"a".repeat(64)}&file=0`;
  assert.equal((await fetch(patch + "&raw=true", { headers })).status, 400);
  assert.equal((await fetch(patch + "&commit=HEAD", { headers })).status, 400);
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

test("daily history uses guarded canonical selectors and a separate worker", async t => {
  const base = mkdtempSync(join(tmpdir(), "daily-history-"));
  const previous = process.env.PA_AI_USAGE_HOME;
  process.env.PA_AI_USAGE_HOME = base;
  t.after(() => {
    if (previous === undefined) delete process.env.PA_AI_USAGE_HOME;
    else process.env.PA_AI_USAGE_HOME = previous;
    rmSync(base, { recursive: true, force: true });
  });
  const server = await startSessionDashboard({ port: 0 });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = 'http://127.0.0.1:' + address.port + '/v2/daily-facts';
  const headers = { "X-PPA-Sessions": "1" };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, {headers:{...headers, Cookie:"test=yes"}})).status, 400);
  assert.equal((await fetch(url, {headers:{...headers, Origin:"https://example.org"}})).status, 403);
  for(const query of ["?x", "?date=2026-02-29", "?date=2026-01-01&x=y", "?date=..%2Ffoo"]) {
    assert.equal((await fetch(url+query,{headers})).status,400);
  }
  assert.deepEqual((await (await fetch(url,{headers})).json() as {dates:string[]}).dates,[]);
  assert.equal((await fetch(url+"?date=2026-01-01",{headers})).status,404);
});

import { dailyFactsController } from "../daily-facts-controller.js";
import { collectionResult, collectWithPa, supervisePa, type Collector, type Selection } from "../daily-facts-runner.js";
import type { CompactFacts } from "@pa-platform/pa-core";

const day = "2026-12-27";
const at = Date.parse(day + "T16:00:00+07:00");
function savedDay(version: string, time = at, date = day) {
  const facts: CompactFacts = { date, version: 1, observedAt: new Date(time).toISOString(), timezone: "Asia/Ho_Chi_Minh",
    tickets: [], deployments: [], coverage: { tickets: "complete", deployments: "complete" } };
  return { state: "observed" as const, version, facts };
}

test("Daily Facts admits only a dated empty same-origin POST following a safe selection", async t => {
  let calls = 0;
  const server = await startSessionDashboard({ port: 0, dailyFacts: {
    now: () => at, read: async () => savedDay("a".repeat(64)),
    collect: async () => { calls++; return { state: "failed" }; },
  } });
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const base = origin + "/v2/daily-facts/";
  const headers = { "X-PPA-Sessions": "1" };
  const home = await (await fetch(origin)).text();
  assert.match(home, /href="\/daily-facts"/);
  assert.doesNotMatch(home, /id="daily"/);
  const page = await (await fetch(origin+"/daily-facts")).text();
  assert.match(page, /2026-12-27/);
  assert.doesNotMatch(page, /href="\/activity"/);
  assert.equal((await fetch(base+"clock")).status,403);
  const clock = await (await fetch(base+"clock",{headers})).json() as {visit:string};
  const scoped = {...headers, "X-PA-Visit":clock.visit};
  const url = base+"collect?date="+day;
  assert.equal((await fetch(url,{method:"POST", headers:{...scoped, origin}})).status,409);
  for(const bad of ["2026-12-28","2026-02-30",day+"&date="+day,day+"&file=x"]){
    assert.ok((await fetch(base+"selection?date="+bad,{headers:scoped})).status>=400);
  }
  assert.equal((await fetch(base+"selection?date="+day,{headers:scoped})).status,200);
  assert.equal((await fetch(url,{headers:scoped})).status,405);
  for (const extra of [{origin:"https://other.invalid"}, {cookie:"x=y"}, {"sec-purpose":"prefetch"},
      {"X-PA-Visit":"forged"}, {"X-PA-Visit":clock.visit+", "+clock.visit}, {"X-PA-Retry":clock.visit}]) {
    assert.ok((await fetch(url,{method:"POST",headers:{...scoped,origin,...extra}})).status>=400);
  }
  assert.equal((await fetch(url,{method:"POST",headers:scoped})).status,403);
  assert.equal((await fetch(url,{method:"POST",headers:{...scoped,origin},body:"x"})).status,400);
  assert.equal(calls,0);
  assert.equal((await fetch(url,{method:"POST",headers:{...scoped,origin}})).status,202);
  await fetch(url,{method:"POST",headers:{...scoped,origin}});
  assert.equal(calls,1);
  const status=await (await fetch(base+"status?date="+day,{headers:scoped})).text();
  assert.doesNotMatch(status,/aaaaaaa|publication|expectedVersion/);
});

function fixture(collect: Collector, date=day) {
  let time=at, saved: ReturnType<typeof savedDay>|undefined, busy=false;
  const host=dailyFactsController({ now:()=>time, read:async()=>{
    if (busy) { busy=false; throw Error("busy"); }
    return saved??{state:"absent"};
  }, collect });
  const query="date="+date;
  const get=(action:string,visit:string,retry?:string,cursor?:string)=>host.handle(action,query,visit,retry,cursor);
  async function select() {
    const { visit }=(await host.handle("clock",undefined)).body as {visit:string};
    const result=await get("selection",visit);
    return {visit, ...result.body as {retry?:string; state:string;facts?:CompactFacts & {next?:string}}};
  }
  return { get,select,busy:()=>busy=true,save:(value:ReturnType<typeof savedDay>)=>saved=value,advance:(n:number)=>time+=n };
}
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
test("same-tick visits after dispatch need a second collection and the exact preceding receipt",async()=>{
 for (const substituted of [false,true]) {
  const requests:Selection[]=[];
  let release!:()=>void;
  const f=fixture(async request=>{
    requests.push(request);
    await new Promise<void>(resolve=>release=resolve);
    const saved=savedDay((substituted?"b":"a").repeat(64));
    f.save(saved);
    return {state:"saved",version:"a".repeat(64),observedAt:saved.facts.observedAt};
  });
  const a=await f.select(),b=await f.select();
  await f.get("collect",a.visit);
  await f.get("collect",b.visit);
  const c=await f.select();
  await f.get("collect",c.visit);
  assert.equal(requests.length,1);
  f.advance(70_000);
  assert.equal((await f.get("status",c.visit)).status,202);
  release();await tick();
  assert.equal(requests.length,substituted?1:2);
  if(substituted) assert.equal(((await f.get("status",c.visit)).body as {state:string}).state,"conflict");
  else {
    assert.equal(requests[1].expectedVersion,"a".repeat(64));
    assert.equal(requests[1].operation,"refresh-today");
    release();await tick();
  }
 }
});
test("a past zero is reusable and a failed early finalization needs an explicit one-use retry",async()=>{
 const past="2026-12-26";
 let calls=0;
 const f=fixture(async()=>{calls++;return {state:"failed"};},past);
 f.save(savedDay("a",at,past));
 assert.equal((await f.select()).state,"ready");
 assert.equal(calls,0);
 f.save(savedDay("b",at-86400000,past));
 const a=await f.select();
 await f.get("collect",a.visit);await tick();
 const b=await f.select(),c=await f.select();
 assert.ok(b.retry&&c.retry);
 assert.equal((await f.get("collect",b.visit)).status,409);
 assert.equal((await f.get("collect",b.visit,b.retry)).status,202);
 assert.equal((await f.get("collect",c.visit,c.retry)).status,409);
 assert.equal(calls,2);
});
test("a changing projection cannot be combined across bounded result pages",async()=>{
 const f=fixture(async()=>{throw Error("unexpected");});
 const saved=savedDay("a");
 saved.facts.tickets=Array.from({length:3000},(_,i)=>({id:"ABC-"+i,title:"x".repeat(800),created:false,done:false,project:"abc",work:"change"}));
 f.save(saved);
 const a=await f.select();
 assert.ok(a.facts?.next);
 assert.ok(Buffer.byteLength(JSON.stringify(a))<2*1024*1024);
 assert.ok(a.facts.tickets.length<3000);
 f.busy();
 assert.deepEqual((await f.get("status",a.visit,undefined,a.facts.next)).body,{error:"busy"});
 const second=await f.get("status",a.visit,undefined,a.facts.next);
 assert.equal(second.status,200);
 assert.equal(a.facts.tickets.length+(second.body as {facts:CompactFacts}).facts.tickets.length,3000);
 const another=await f.select();
 assert.ok(another.facts?.next);
 saved.facts.tickets.pop();
 assert.equal((await f.get("status",another.visit,undefined,another.facts.next)).status,409);
});
test("collector rejects a mismatched receipt, duplicate fields, excess output or failed exit",()=>{
 const request:Selection={version:"pa-facts-selection/v1",operation:"create",date:day,visitAt:new Date(at).toISOString(),requestId:"one",expectedVersion:null};
 const payload=JSON.stringify({version:"pa-facts-ensure/v1",date:day,outcome:"created",saved:true,observedAt:request.visitAt,
   publication:{operation:"create",requestId:"one",version:"a".repeat(64)}});
 assert.equal(collectionResult(Buffer.from(payload),0,request).state,"saved");
 assert.equal(collectionResult(Buffer.from(payload),1,request).state,"unconfirmed");
 for(const bad of [payload.replace("one","two"),payload.replace("{",'{"date":"x",'),payload+" ".repeat(4096),payload+payload,"x"]){
  assert.equal(collectionResult(Buffer.from(bad),0,request).state,"unconfirmed");
 }
});

test("a new visit always refreshes today, even when results are unchanged or partial", async () => {
  const calls: Selection[]=[];
  let saved=savedDay("a".repeat(64),at-7*3600000);
  saved.facts.coverage.tickets="partial";
  const f=fixture(async request=>{
    calls.push(request);
    const latest=savedDay(String(calls.length).repeat(64));
    latest.facts.tickets.push({id:"APP-18",project:"app",title:"At noon",created:false,done:false,work:"comment"});
    f.save(latest);
    return {state:"saved",version:latest.version,observedAt:latest.facts.observedAt};
  });
  f.save(saved);
  for (let n=0;n<3;n++){
    const selected=await f.select();
    assert.equal(selected.facts?.tickets.length,n?1:0);
    assert.equal((await f.get("collect",selected.visit)).status,202);
    await tick();
    const result=await f.get("status",selected.visit);
    assert.equal((result.body as {facts:CompactFacts}).facts.tickets[0].id,"APP-18");
    assert.equal(calls.length,n+1);
  }
});
test("an unused visit expires and a visit across midnight cannot gain finalization authority",async()=>{
 let calls=0;
 const f=fixture(async()=>{calls++;return {state:"failed"};});
 const before=await f.select();
 f.advance(60_001);
 assert.equal((await f.get("collect",before.visit)).status,409);
 f.advance(8*3600_000-60_001-2_000);
 const late=await f.select();
 f.advance(4000);
 assert.equal((await f.get("collect",late.visit)).status,409);
 assert.equal(calls,0);
 const past=await f.select();
 assert.equal((await f.get("collect",past.visit)).status,202);
 await tick();
 assert.equal(calls,1);
});
test("an uncertain reply cannot authorize a waiting replacement",async()=>{
 let release!:()=>void,calls=0;
 const f=fixture(async()=>{
  calls++;
  await new Promise<void>(resolve=>release=resolve);
  f.save(savedDay("c".repeat(64)));
  return {state:"unconfirmed"};
 });
 const a=await f.select();
 await f.get("collect",a.visit);
 const b=await f.select();
 await f.get("collect",b.visit);
 release();await tick();
 assert.equal(calls,1);
 assert.equal(((await f.get("status",b.visit)).body as {state:string}).state,"unconfirmed");
});

test("a confirmed visit cannot silently adopt a different saved file", async () => {
  const past = "2026-12-26";
  const f = fixture(async () => { throw Error("unexpected"); }, past);
  f.save(savedDay("a", at, past));
  const visit = await f.select();
  assert.equal(visit.state, "ready");
  f.save(savedDay("b", at, past));
  assert.equal((await f.get("status", visit.visit)).status, 409);
  assert.equal((await f.select()).state, "ready");
});

test("visits either side of a publication coalesce only after readback and follow confirmed successors", async () => {
  const requests: Selection[] = [];
  let release!: () => void;
  const f = fixture(async request => {
    requests.push(request);
    await new Promise<void>(resolve => release = resolve);
    const saved = savedDay((requests.length === 1 ? "b" : "c").repeat(64), at + requests.length);
    f.save(saved);
    if (requests.length === 1) f.busy();
    return { state: "saved", version: saved.version, observedAt: saved.facts.observedAt };
  });
  const a = await f.select();
  await f.get("collect", a.visit);
  const b = await f.select();
  await f.get("collect", b.visit);
  f.save(savedDay("b".repeat(64), at + 1));
  const c = await f.select();
  assert.equal((await f.get("collect", c.visit)).status, 202);
  release();
  for (let i=0; i<100 && requests.length<2; i++) await delay(20);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].expectedVersion, "b".repeat(64));
  f.save(savedDay("c".repeat(64), at + 2));
  assert.equal((await f.get("status", a.visit)).status, 202);
  release();
  await tick();
  for (const v of [a,b,c]) {
    const result = await f.get("status", v.visit);
    assert.equal(result.status, 200);
    assert.equal((result.body as {facts: CompactFacts}).facts.observedAt, new Date(at+2).toISOString());
  }
  f.save(savedDay("d".repeat(64), at + 2));
  assert.equal((await f.get("status", a.visit)).status, 409);
  assert.equal(requests.length, 2);
});

test("a distinct visit after midnight can finalize only unchanged bytes after a calendar conflict", async () => {
  for (const foreign of [false,true]) {
    const calls: Selection[] = [];
    let release!: () => void;
    const f = fixture(async request => {
      calls.push(request);
      if (calls.length === 1) await new Promise<void>(resolve => release=resolve);
      return { state: "conflict" };
    });
    f.save(savedDay("a".repeat(64)));
    f.advance(8*3600000-2000);
    await f.get("collect", (await f.select()).visit);
    f.advance(3000);
    const after = await f.select();
    assert.equal((await f.get("collect", after.visit)).status, 202);
    if (foreign) f.save(savedDay("b".repeat(64)));
    release(); await tick();
    assert.equal(calls.length, foreign ? 1 : 2);
    if (!foreign) assert.equal(calls[1].operation, "finalize-past");
  }
});

test("one active job and eight waiting dates are bounded, unresolved ownership blocks every new dispatch", async () => {
  let release!: () => void, calls=0;
  const host = dailyFactsController({ now:()=>at, read:async()=>({state:"absent"}), collect:async()=>{
    calls++;
    await new Promise<void>(resolve=>release=resolve);
    return {state:"unresolved"};
  }});
  const submit = async (n:number) => {
    const {visit} = (await host.handle("clock",undefined)).body as {visit:string};
    const query = "date=2026-12-"+n;
    await host.handle("selection",query,visit);
    return host.handle("collect",query,visit);
  };
  for (let n=10;n<19;n++) assert.equal((await submit(n)).status,202);
  assert.deepEqual((await submit(19)).body,{error:"busy"});
  release(); await tick();
  assert.deepEqual((await submit(20)).body,{error:"unresolved"});
  assert.equal(calls,1);
});

const selection: Selection = {version:"pa-facts-selection/v1", operation:"create", date:day,
  visitAt:new Date(at).toISOString(), requestId:"unique", expectedVersion:null};

async function waitForFile(path:string) {
  for (let i=0; i<500 && !existsSync(path); i++) await delay(20);
  assert.ok(existsSync(path));
}

test("PA supervisor uses only the selected binary, private input and allowlisted environment", async t => {
  const dir = mkdtempSync(join(tmpdir(),"pa supervisor "));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const command = join(dir,"pa with spaces");
  const signal = new AbortController().signal;
  assert.deepEqual(await collectWithPa(selection,signal),{state:"failed",reason:"unsupported"});
  assert.equal((await supervisePa(command,selection,signal)).state,"unconfirmed");
  const script = (body:string) => writeFileSync(command, "#!"+process.execPath+"\n"+
    'const fs=require("node:fs"), input=JSON.parse(fs.readFileSync(0,"utf8"));\n'+body,{mode:0o700});
  const record = join(dir,"request");
  script(`
    fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({input,args:process.argv.slice(2),keys:Object.keys(process.env)}));
    console.log(JSON.stringify({version:"pa-facts-ensure/v1",date:input.date,saved:true,outcome:"created",
      observedAt:input.visitAt,publication:{operation:input.operation,requestId:input.requestId,version:"a".repeat(64)}}));`);
  assert.equal((await supervisePa(command,selection,signal)).state,"saved");
  const data=JSON.parse(readFileSync(record,"utf8"));
  assert.deepEqual(data.input,selection);
  assert.deepEqual(data.args,["facts","ensure","--date",day,"--json","--selection-stdin"]);
  assert.deepEqual(data.keys.sort(),["HOME","LANG","NO_COLOR","PA_AI_USAGE_HOME","PA_PLATFORM_DATA","PA_PLATFORM_CONFIG",
    ...(process.env.PA_REGISTRY_DB?["PA_REGISTRY_DB"]:[])].sort());
  for (const body of ['process.exit(43)','process.stdout.write("x".repeat(4097))','process.stderr.write("x".repeat(4097))']) {
    script(body+';setInterval(()=>{},1000)');
    assert.equal((await supervisePa(command,selection,signal,3000,100)).state,"unconfirmed");
  }
  const pid=join(dir,"pid");
  script('process.on("SIGTERM",()=>{});fs.writeFileSync('+JSON.stringify(pid)+',String(process.pid));setInterval(()=>{},1000)');
  const abort=new AbortController();
  const running=supervisePa(command,selection,abort.signal,10000,100);
  await waitForFile(pid);
  abort.abort();
  assert.equal((await running).state,"unconfirmed");
  assert.throws(()=>process.kill(-Number(readFileSync(pid,"utf8")),0),{code:"ESRCH"});
  assert.equal((await supervisePa(command,selection,signal,500,100)).state,"unconfirmed");
  assert.throws(()=>process.kill(-Number(readFileSync(pid,"utf8")),0),{code:"ESRCH"});
  assert.equal(process.kill(process.pid,0),true);
});

test("a reaped launcher only permits non-signalling checks of a surviving group", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pa late exit "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "launcher");
  writeFileSync(command, "#!" + process.execPath + "\nrequire('node:fs').readFileSync(0);\n", { mode: 0o700 });
  // Use a real short-lived leader. Model a descendant that outlives the
  // close event without leaving orphaned processes in the test environment.
  let remaining = 1;
  const probes: Array<[number, unknown]> = [];
  t.mock.method(process, "kill", (pid: number, sig: unknown) => {
    probes.push([pid, sig]);
    if (remaining-- > 0) return true;
    throw Object.assign(new Error("group exited"), { code: "ESRCH" });
  });
  const attempt = () => supervisePa(command, selection, new AbortController().signal, 10_000, 25);
  assert.equal((await attempt()).state, "unconfirmed");
  remaining = Infinity;
  const late = await attempt();
  assert.equal(late.state, "unresolved");
  assert.equal(late.groupExited?.(), false);
  remaining = 0;
  assert.equal(late.groupExited?.(), true);
  assert.ok(probes.every(([pid, sig]) => pid < 0 && sig === 0));
});

test("a fresh listener respects the previous writer lock and reconciles before dispatch", () => {
  const result=runDailyFactsChild(new URL("./fixtures/daily-facts-restart.mts",import.meta.url));
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr||result.stdout);
  assert.match(result.stdout,/# pass 3\b/);
  assert.doesNotMatch(result.stdout,/not opened in unmanaged mode/);
});

test("a killed listener cannot transfer its selection to a new listener", async t => {
  const dir=mkdtempSync(join(tmpdir(),"pa-listener-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const command=join(dir,"pa"), started=join(dir,"started"), finished=join(dir,"finished");
  // A short-lived launcher and its synchronous child can outlive the listener.
  // No new listener may adopt their request, signal them or use their receipt.
  writeFileSync(command,"#!"+process.execPath+"\n"+`
    const child=require("node:child_process");
    child.spawnSync(process.execPath,["-e",${JSON.stringify(`
      const fs=require("node:fs");
      fs.readFileSync(0);
      fs.writeFileSync(${JSON.stringify(started)},"running");
      setTimeout(()=>fs.writeFileSync(${JSON.stringify(finished)},"ended"),750);
    `)}],{stdio:"inherit"});
  `,{mode:0o700});
  const listener=spawn(process.execPath,["--import",import.meta.resolve("tsx"),"--input-type=module","-e",`
    import {supervisePa} from ${JSON.stringify(new URL("../daily-facts-runner.ts",import.meta.url).href)};
    await supervisePa(${JSON.stringify(command)},${JSON.stringify(selection)},new AbortController().signal);
  `],{stdio:["ignore","ignore","inherit"]});
  t.after(()=>{ if (listener.exitCode===null && listener.signalCode===null) listener.kill(); });
  const ended=once(listener,"exit");
  await waitForFile(started);
  listener.kill("SIGKILL");
  await ended;
  const fresh=dailyFactsController({now:()=>at, read:async()=>({state:"absent"}),collect:async()=>{throw Error("unexpected");}});
  assert.equal((await fresh.handle("collect","date="+day,selection.requestId)).status,409);
  await waitForFile(finished);
  fresh.close();
});

test("only known PA failure categories reach the dated browser status",async()=>{
  for (const reason of ["busy","unsafe","unsupported","invalid","unavailable","private-text"]) {
    const f=fixture(async request=>collectionResult(Buffer.from(JSON.stringify({
      version:"pa-facts-ensure/v1",date:day,saved:false,outcome:reason,reason
    })),1,request));
    const v=await f.select();
    await f.get("collect",v.visit);
    await tick();
    const status=(await f.get("status",v.visit)).body;
    assert.deepEqual(JSON.parse(JSON.stringify(status)),reason==="private-text"
      ? {date:day,state:"unconfirmed"} : {date:day,state:"failed",reason});
  }
});
