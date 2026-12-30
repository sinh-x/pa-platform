import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, linkSync, statSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { verifyDailyFactsChild, verifyFixturePaths } from "../../../../../scripts/dev/daily-facts-isolated.mjs";

verifyDailyFactsChild();
const root = process.env.PA_AI_USAGE_HOME!, tickets = join(root, "tickets"), app = join(root, "app"), ops = join(root, "ops");
const config = join(process.env.PA_PLATFORM_CONFIG!, "config.yaml");
const audit = join(tickets, "audit.jsonl"), mutex = join(tickets, ".ticket-store-transaction.lock");
const registry = process.env.PA_REGISTRY_DB!;
verifyFixturePaths({ tickets, app, ops, audit, mutex, registry, config });
const { appendRegistryEvent } = await import("../../registry/index.js");
const { closeDb } = await import("../../registry/db.js");
const { gatherCompactFacts } = await import("../../facts/compact-collection.js");
const { readVisibleCompactFacts } = await import("../../facts/compact-read.js");
const { runCompactFactsCommand } = await import("../../facts/compact-command.js");
const { readCompactDay, withCompactWriter } = await import("../../facts/compact-store.js");

const repos = { app: { path: app, prefix: "APP" }, ops: { path: ops, prefix: "OPS" } };
for (const dir of [app, ops]) {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/develop\n");
}
writeFileSync(config, JSON.stringify({ repos }));
mkdirSync(tickets);
writeFileSync(mutex, "", { mode: 0o600 });
writeFileSync(audit, "");
function ticket(id: string) {
  writeFileSync(join(tickets, id + ".json"), JSON.stringify({
    id, title: "Sample " + id, status: "implementing", project: id.split("-")[0]!.toLowerCase(),
  }));
}
function record(ticket_id: string, timestamp: string, action = "commented", changes: object = { comments: [0,1] }) {
  appendFileSync(audit, JSON.stringify({ ticket_id, timestamp, action, changes, actor: "fixture" }) + "\n");
}
function start(id: string, timestamp: string, ticket_id?: string, repo = app) {
  appendRegistryEvent({ team:"builder", mode:"implement", runtime:"codex", binary:"cxpa", repo, repo_root:repo,
    deployment_id:id, event:"started", timestamp, ticket_id });
}
function finish(id: string, timestamp: string) {
  appendRegistryEvent({ team:"builder", deployment_id:id, event:"completed", timestamp, status:"success", exit_code:0 });
}
async function save(date: string, now: number) {
  const { facts } = await gatherCompactFacts(date, () => now);
  await withCompactWriter(() => root, writer => writer.publish(date, now, null, facts));
  return facts;
}
async function shown(date: string, now: number) {
  const result = await readVisibleCompactFacts(date, now);
  assert.equal(result.state, "observed");
  return result.facts;
}
async function ensure(date: string, now: number, loseReply = false) {
  const out: string[] = [], err: string[] = [];
  const code = await runCompactFactsCommand("ensure", ["--date", date, "--json"], {
    stdout: text => {
      if (loseReply) { loseReply = false; throw Error("deliberately lost"); }
      out.push(text);
    },
    stderr: text => err.push(text),
  }, () => now);
  assert.equal(out.length, 1);
  return { code, result: JSON.parse(out[0]!), error: err.join("\n") };
}

test("a persistent missing record is partial, but losing any earlier evidence refuses publication", async () => {
  const date = "2026-12-01", now = Date.parse(date+"T02:00:00Z");
  ticket("APP-1"); ticket("APP-2");
  record("APP-1", date+"T00:00:00Z");
  for (let i=0; i<34; i++) {
    const id = "d-" + (100000+i);
    start(id, date+"T00:01:00Z", i===33 ? "APP-99" : "APP-1");
    finish(id, date+"T01:00:00Z");
  }
  closeDb();
  const first = await save(date, now);
  assert.equal(first.coverage.tickets, "partial");
  assert.equal(first.deployments.length, 34);
  record("APP-2", date+"T04:00:00Z");
  start("d-101001", date+"T04:10:00Z", "OPS-99");
  finish("d-101001", date+"T04:20:00Z");
  closeDb();
  const later = now + 6*3600000;
  const attempt = await ensure(date, later);
  assert.equal(attempt.code, 0, attempt.error);
  const refreshed = await shown(date, later);
  assert.equal(refreshed.coverage.tickets, "partial");
  assert.equal(refreshed.deployments.length, 35);
  assert.equal(refreshed.tickets.length, 2);
  assert.equal(refreshed.observedAt, new Date(later).toISOString());
  const saved = readCompactDay(() => root, date, later);
  unlinkSync(join(tickets, "APP-1.json"));
  assert.equal((await ensure(date, later+86400000)).result.outcome, "conflict");
  assert.deepEqual(readCompactDay(() => root, date, later), saved);
  ticket("APP-1");
  assert.equal((await ensure(date, later+86400000)).result.outcome, "refreshed");
});

test("a verified move follows the new route without changing saved bytes or overriding a conflicting checkout", async () => {
  const date = "2026-12-04", now = Date.parse("2026-12-05T05:00:00Z");
  const path = join(root, "removed-checkout");
  ticket("APP-4"); ticket("APP-5");
  record("APP-4", date+"T01:00:00Z");
  start("d-100104", date+"T02:00:00Z", "APP-5", path);
  finish("d-100104", date+"T03:00:00Z");
  closeDb();
  const first = await save(date, now);
  assert.equal(first.tickets.length, 2);
  const saved = readCompactDay(() => root, date, now);
  const move = (from: string, to: string, stamp: string) => {
    writeFileSync(join(tickets, from+".json"), JSON.stringify({_alias:true,movedTo:to}));
    ticket(to);
    record(from, stamp, "updated", { movedTo:[from,to] });
    record(to, stamp, "created", { movedFrom:[from,to] });
  };
  move("APP-4", "OPS-4", "2026-12-05T06:00:00Z");
  move("APP-5", "OPS-5", "2026-12-05T06:01:00Z");
  const later = now + 86400000;
  const moved = await shown(date, later);
  assert.deepEqual(moved.tickets.map(t=>[t.id,t.project,t.created,t.done]).sort(),
    [["OPS-4","ops",false,false],["OPS-5","ops",false,false]]);
  assert.deepEqual(moved.deployments[0]?.links, [{ticketId:"OPS-5",role:"both"}]);
  assert.equal((await gatherCompactFacts(date,()=>later,first)).priorPreserved, true);
  mkdirSync(path);
  assert.equal((await shown(date, later)).deployments.length, 0);
  assert.equal((await gatherCompactFacts(date,()=>later,first)).priorPreserved, false);
  renameSync(path, path+"-gone");
  const good = readFileSync(audit, "utf8");
  writeFileSync(audit, good.trimEnd().split("\n").slice(0,-1).join("\n")+"\n");
  assert.deepEqual((await shown(date, later)).tickets.map(t=>t.id),["OPS-4"]);
  writeFileSync(audit, good);
  writeFileSync(config,JSON.stringify({repos:{app:repos.app}}));
  assert.equal((await shown(date, later)).tickets.length,0);
  writeFileSync(config,JSON.stringify({repos}));
  assert.deepEqual(readCompactDay(() => root, date, later),saved);
});

test("both ticket locks retry before reading and never report empty activity on contention", async () => {
  const date = "2026-12-07", now = Date.parse("2026-12-08T05:00:00Z");
  ticket("APP-7"); record("APP-7", date+"T01:00:00Z");
  await save(date, now);
  for (const path of [tickets, mutex]) {
    const child = spawn("/bin/flock", ["--exclusive", path, "/bin/sh", "-c", "printf 'ready\\n'; IFS= read -r line"],
      { stdio:["pipe","pipe","ignore"] });
    const exit = once(child,"exit");
    try {
      assert.equal(String((await Promise.race([once(child.stdout,"data"),exit.then(()=>[])]))[0]), "ready\n");
      const reading = shown(date,now);
      await delay(130);
      child.stdin.end("done\n");
      assert.deepEqual((await reading).tickets.map(t=>t.id),["APP-7"]);
    } finally { child.stdin.end(); await exit; }
  }
});

test("a closed record suppresses tomorrow's warning without fabricating an exit", async () => {
  const date = "2026-12-10", now = Date.parse("2026-12-12T05:00:00Z");
  for(const id of ["d-100110","d-100111","d-100112","d-100113"])start(id,date+"T01:00:00Z");
  appendRegistryEvent({deployment_id:"d-100110",team:"builder",event:"completed",status:"success",timestamp:date+"T08:00:00Z"});
  appendRegistryEvent({deployment_id:"d-100111",team:"builder",event:"completed",status:"partial",fallback:true,
    summary:"Resolved by pa registry sweep (fallback)",timestamp:date+"T09:00:00Z"});
  finish("d-100112",date+"T17:00:00Z");
  appendRegistryEvent({deployment_id:"d-100113",team:"builder",event:"crashed",error:"fixture",exit_code:1,timestamp:date+"T10:00:00Z"});
  closeDb();
  const active = (await gatherCompactFacts(date,()=>now)).facts;
  assert.deepEqual(active.deployments.map(r=>[r.id,r.result]).sort(),
    [["d-100110","unknown"],["d-100111","unknown"],["d-100112","successful"],["d-100113","failed"]]);
  const next = (await gatherCompactFacts("2026-12-11",()=>now)).facts;
  assert.equal(next.deployments.length,0);
  assert.equal(next.coverage.deployments,"complete");
});

test("a lost reply after publication remains uncertain and a concurrent past-day visit reuses the winner", async () => {
  const date="2026-12-13", now=Date.parse("2026-12-15T05:00:00Z");
  const lost=await ensure(date,now,true);
  assert.equal(lost.result.outcome,"unconfirmed");
  assert.equal(readCompactDay(()=>root,date,now).state,"observed");
  const other="2026-12-14";
  const gathered=await gatherCompactFacts(other,()=>now);
  const first=withCompactWriter(()=>root,async writer=>{
    await delay(1850);
    writer.publish(other,now,null,gathered.facts);
  });
  const second=await ensure(other,now);
  await first;
  assert.equal(second.result.outcome,"reused",second.error);
  assert.equal(second.result.saved,false);
});

test("removed checkout keeps verified ticket roles, but losing independent ticketless proof blocks replacement", async () => {
  const date="2026-12-16", morning=Date.parse(date+"T02:00:00Z");
  const checkout=join(root,"temporary"), pointer=join(app,".git/worktrees/demo");
  mkdirSync(pointer,{recursive:true});
  mkdirSync(checkout);
  writeFileSync(join(checkout,".git"),"gitdir: "+pointer+"\n");
  writeFileSync(join(pointer,"gitdir"),join(checkout,".git")+"\n");
  writeFileSync(join(pointer,"commondir"),"../..\n");
  ticket("APP-16");
  start("d-100116",date+"T00:05:00Z","APP-16",checkout);
  finish("d-100116",date+"T01:10:00Z");
  closeDb();
  const first=(await gatherCompactFacts(date,()=>morning)).facts;
  assert.equal(first.deployments.length,1);
  start("d-100117",date+"T01:15:00Z",undefined,checkout);
  finish("d-100117",date+"T01:30:00Z");
  closeDb();
  const withUnlinked=(await gatherCompactFacts(date,()=>morning)).facts;
  assert.equal(withUnlinked.deployments.length,2);
  renameSync(checkout,checkout+"-gone");
  record("APP-16",date+"T05:00:00Z");
  for(const time of [morning+6*3600000,morning+86400000]){
    const current=await gatherCompactFacts(date,()=>time,first);
    assert.equal(current.priorPreserved,true);
    assert.deepEqual(current.facts.deployments,first.deployments);
    assert.equal(current.facts.tickets[0]?.work,"comment");
    assert.equal((await gatherCompactFacts(date,()=>time,withUnlinked)).priorPreserved,false);
  }
  mkdirSync(join(checkout,".git"),{recursive:true});
  writeFileSync(join(checkout,".git/HEAD"),"ref: refs/heads/develop\n");
  writeFileSync(config,JSON.stringify({repos:{...repos,other:{path:checkout,prefix:"NEW"}}}));
  assert.equal((await gatherCompactFacts(date,()=>morning+86400000,first)).priorPreserved,false);
  writeFileSync(config,JSON.stringify({repos}));
});

test("archive and restamp are inert while editing and deleting comments are real changes", async () => {
  const date="2026-12-17", at=date+"T01:00:00Z";
  for (let n=20;n<=25;n++) ticket("APP-"+n);
  record("APP-20",at,"updated",{tags:[[],["archived"]]});
  record("APP-21",at,"doc_ref_updated",{doc_ref:[{path:"a",addedAt:"a"},{path:"a",addedAt:"b"}]});
  record("APP-22",at,"comment_edited",{commentId:"c1",comment:[{id:"c1",content:"a"},{id:"c1",content:"b"}]});
  record("APP-23",at,"comment_deleted",{commentId:"c2",comment:["c2",null]});
  record("APP-24",at,"comment_edited",{commentId:"c3",comment:[{id:"c3",content:"a"},{id:"c3",content:"a"}]});
  record("APP-25",at,"commented",{comments:[0,1]});
  record("APP-25",date+"T02:00:00Z","updated",{status:["implementing","done"]});
  record("APP-25",date+"T03:00:00Z","updated",{status:["done","implementing"]});
  const {facts}=await gatherCompactFacts(date,()=>Date.parse("2026-12-18T03:00:00Z"));
  assert.deepEqual(facts.tickets.map(t=>[t.id,t.work,t.done]).sort(),[
    ["APP-22","change",false],["APP-23","change",false],["APP-25","comment_and_change",true],
  ]);
});

test("status refuses concurrent writers, loose permissions and linked targets without changing them",async()=>{
  const date="2026-12-18", time=Date.parse("2026-12-20T03:00:00Z");
  await save(date,time);
  const folder=join(root,"statistics/daily-facts/dashboard"), target=join(folder,date+".json");
  const bytes=readFileSync(target);
  const check=async(reason:string)=>{
    const out:string[]=[],err:string[]=[];
    const code=await runCompactFactsCommand("status",["--date",date,"--json"],
      {stdout:x=>out.push(x),stderr:x=>err.push(x)},()=>time);
    assert.equal(code,1);
    assert.equal(out.length,1);
    assert.equal(JSON.parse(out[0]!).state,reason);
    assert.equal(err.length,1);
    assert.ok(!err[0]!.includes(root));
  };
  await withCompactWriter(()=>root,()=>check("busy"));
  for (const [path,mode] of [[folder,0o755],[join(root,"statistics"),0o775],[join(root,"statistics/daily-facts"),0o777]] as const) {
    const original=statSync(path).mode & 0o777;
    chmodSync(path,mode);
    try {
      await check("unsafe");
      assert.equal(statSync(path).mode & 0o777,mode);
    } finally {chmodSync(path,original);}
  }
  linkSync(target,target+".linked");
  try {await check("unsafe");} finally {unlinkSync(target+".linked");}
  assert.deepEqual(readFileSync(target),bytes);
});

test("losing both inputs refuses a new day and explains the source outage",async()=>{
  const date="2026-12-21",time=Date.parse("2026-12-22T01:00:00Z");
  closeDb();
  renameSync(tickets,tickets+".away");
  renameSync(registry,registry+".away");
  try {
    const result=await ensure(date,time);
    assert.equal(result.code,1);
    assert.equal(result.result.reason,"unavailable");
    assert.match(result.error,/Neither ticket nor deployment/);
    assert.equal(readCompactDay(()=>root,date,time).state,"absent");
  } finally {
    renameSync(registry+".away",registry);
    renameSync(tickets+".away",tickets);
  }
});

test("a return to the launch ticket merges roles, and a missing association step prevents replacement", async () => {
  const { associateDeploymentTicket } = await import("../../registry/index.js");
  const { getDb } = await import("../../registry/db.js");
  const date="2026-12-23", id="d-100123";
  ticket("APP-31"); ticket("APP-32"); ticket("APP-33");
  // Only ordinary, non-Builder deployments admit reassignment.
  appendRegistryEvent({ deployment_id:id, team:"rogue-one", mode:"default", runtime:"codex",binary:"cxpa",
    repo:app,repo_root:app,ticket_id:"APP-31",event:"started",timestamp:date+"T00:00:00Z" });
  const associate=(from:string,to:string,time:string)=>associateDeploymentTicket({
    deploymentId:id,ticketId:to,expectedTicketId:from,actor:"fixture",reason:"Synthetic handoff",timestamp:date+time,
  });
  associate("APP-31","APP-32","T00:15:00.000Z");
  closeDb();
  const earlier=await save(date,Date.parse(date+"T02:00:00Z"));
  associate("APP-32","APP-33","T04:00:00.000Z");
  associate("APP-33","APP-31","T05:00:00.000Z");
  appendRegistryEvent({ deployment_id:id,team:"rogue-one",event:"completed",timestamp:date+"T06:00:00Z",status:"success",exit_code:0 });
  closeDb();
  const later=Date.parse(date+"T09:00:00Z");
  const current=await gatherCompactFacts(date,()=>later,earlier);
  assert.equal(current.priorPreserved,true);
  assert.deepEqual(current.facts.deployments[0]?.links,[{ticketId:"APP-31",role:"both"}]);
  assert.deepEqual(current.facts.tickets.map(t=>t.id),["APP-31"]);
  assert.equal(getDb().prepare("DELETE FROM registry_events WHERE deployment_id=? AND event='ticket-associated' AND ticket_id=?")
    .run(id,"APP-33").changes,1);
  closeDb();
  assert.equal((await gatherCompactFacts(date,()=>later,earlier)).priorPreserved,false);
});

test("only settled comments at an ICT boundary contribute to a waiting reader",async()=>{
  const date="2026-12-24", time=Date.parse("2026-12-25T06:00:00Z");
  ticket("APP-41");ticket("APP-42");
  for (const commit of [true,false]) {
    const holder=spawn("/bin/flock",["--exclusive",mutex,"/bin/sh","-c","printf 'ready\\n'; IFS= read -r line"],
      {stdio:["pipe","pipe","ignore"]});
    const exit=once(holder,"exit");
    try {
      assert.equal(String((await Promise.race([once(holder.stdout,"data"),exit.then(()=>[])]))[0]),"ready\n");
      const before=readFileSync(audit);
      record(commit?"APP-41":"APP-42",date+"T16:59:59.999Z");
      const pending=gatherCompactFacts(date,()=>time);
      await delay(90);
      if (!commit) writeFileSync(audit,before);
      holder.stdin.end("done\n");
      assert.deepEqual((await pending).facts.tickets.map(t=>t.id),["APP-41"]);
      assert.deepEqual((await gatherCompactFacts("2026-12-25",()=>time)).facts.tickets,[]);
    } finally {holder.stdin.end();await exit;}
  }
});

test("a queued ticket writer progresses while more saved-day readers arrive",async()=>{
  const { withCompactTicketSnapshot } = await import("../../tickets/daily-facts-lock.js");
  const date="2026-12-24", time=Date.parse("2026-12-25T06:00:00Z");
  await save(date,time);
  const first=withCompactTicketSnapshot(tickets,()=>{
    const writer=spawn("/bin/flock",["--exclusive","--timeout","3",mutex,"/bin/sh","-c","exit 0"],{stdio:"ignore"});
    return once(writer,"exit");
  });
  const followers=[0,10,20,30].map(async ms=>{await delay(ms);return shown(date,time);});
  assert.equal((await first)[0],0);
  for(const snapshot of await Promise.all(followers))assert.equal(snapshot.tickets.length,1);
});
