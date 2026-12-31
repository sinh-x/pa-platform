import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { verifyDailyFactsChild } from "../../../../../scripts/dev/daily-facts-isolated.mjs";
import type { Selection } from "../../daily-facts-runner.js";

verifyDailyFactsChild();
const { dailyFactsController } = await import("../../daily-facts-controller.js");
const { collectionResult } = await import("../../daily-facts-runner.js");
const { readCompactDay, inspectCompactDay } = await import("../../../../pa-core/dist/facts/compact-store.js");
const { runCompactFactsCommand } = await import("../../../../pa-core/dist/facts/compact-command.js");
const root = () => process.env.PA_AI_USAGE_HOME!;
const entry = fileURLToPath(import.meta.url);
const args = ["--import", import.meta.resolve("tsx"), entry];
const marker = (date:string, name:string) => join(process.env.TMPDIR!, date+"-"+name);
const target = (date:string) => join(root(),"statistics/daily-facts/dashboard",date+".json");
const clock = (date:string) => Date.parse(date+"T09:00:00Z");
const read = async (date:string) => readCompactDay(root,date,clock(date));
async function waitFor(check:()=>boolean) {
  for (let i=0;i<1000 && !check();i++) await delay(20);
  assert.ok(check(),"restart fixture did not settle");
}
async function command(request:Selection) {
  let output="";
  const code=await runCompactFactsCommand("ensure",["--date",request.date,"--json","--selection-stdin"],
    { stdout:text=>output+=text, stderr:()=>{} },()=>clock(request.date),Readable.from([JSON.stringify(request)]));
  return { raw:JSON.parse(output), result:collectionResult(Buffer.from(output),code,request) };
}
async function submit(host:ReturnType<typeof dailyFactsController>,date:string) {
  const query="date="+date;
  const {visit}=(await host.handle("clock",undefined)).body as {visit:string};
  assert.equal((await host.handle("selection",query,visit)).status,200);
  assert.equal((await host.handle("collect",query,visit)).status,202);
  return visit;
}

const [role,day] = process.argv.slice(2);
if (role==="writer") {
  const request=JSON.parse(fs.readFileSync(0,"utf8")) as Selection;
  const sync=fs.fsyncSync;
  let held=false;
  fs.fsyncSync=fd=>{
    // Stop after the atomic publication, before the directory sync.
    if (!held && fs.existsSync(target(day))) {
      held=true;
      fs.writeFileSync(marker(day,"held"),String(process.pid));
      const until=performance.now()+30000;
      const wait=new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(marker(day,"release")) && performance.now()<until) Atomics.wait(wait,0,0,20);
      assert.ok(fs.existsSync(marker(day,"release")));
      if (day.endsWith("28")) throw Error("injected post-publication sync failure");
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  const {result}=await command(request);
  fs.writeFileSync(marker(day,"ended"),result.state);
} else if (role==="listener") {
  const host=dailyFactsController({now:()=>clock(day),read,collect:async request=>{
    const child=spawn(process.execPath,[...args,"writer",day],{detached:true,stdio:["pipe","ignore","inherit"]});
    child.stdin.end(JSON.stringify(request));
    await once(child,"exit");
    return {state:"unconfirmed"};
  }});
  fs.writeFileSync(marker(day,"visit"),await submit(host,day));
} else {
  const repo=join(root(),"repo"), tickets=join(root(),"tickets");
  fs.mkdirSync(join(repo,".git"),{recursive:true});
  fs.writeFileSync(join(repo,".git/HEAD"),"ref: refs/heads/develop\n");
  fs.mkdirSync(tickets);
  fs.writeFileSync(join(tickets,".ticket-store-transaction.lock"),"",{mode:0o600});
  fs.writeFileSync(join(tickets,"audit.jsonl"),"");
  fs.writeFileSync(join(process.env.PA_PLATFORM_CONFIG!,"config.yaml"),JSON.stringify({repos:{app:{path:repo,prefix:"APP"}}}));
  const {getDb,closeDb}=await import("../../../../pa-core/dist/registry/db.js");
  getDb();closeDb();
  for (const date of ["2026-12-27","2026-12-28"]) test("restart after "+(date.endsWith("28")?"failed sync":"publication"),async t=>{
    const listener=spawn(process.execPath,[...args,"listener",date],{stdio:"inherit"});
    const exited=once(listener,"exit");
    const mark=(name:string)=>marker(date,name);
    t.after(()=>{
      if(!fs.existsSync(mark("release")))fs.writeFileSync(mark("release"),"release");
      if(listener.exitCode===null&&listener.signalCode===null)listener.kill();
    });
    await waitFor(()=>fs.existsSync(mark("held")));
    const writer=Number(fs.readFileSync(mark("held"),"utf8"));
    listener.kill("SIGKILL");
    await exited;
    const prior=await read(date);
    assert.equal(prior.state,"observed");
    const outcomes:string[]=[];
    const fresh=dailyFactsController({now:()=>clock(date),read,collect:async request=>{
      assert.equal(request.operation,"refresh-today");
      assert.equal(request.expectedVersion,prior.version);
      const {raw,result}=await command(request);
      outcomes.push(raw.outcome);
      return result;
    }});
    const query="date="+date;
    const old=fs.readFileSync(mark("visit"),"utf8");
    assert.equal((await fresh.handle("collect",query,old)).status,409);
    const busy=await submit(fresh,date);
    await waitFor(()=>outcomes.length===1);
    assert.deepEqual(outcomes,["busy"]);
    assert.equal((await fresh.handle("status",query,busy)).body.state,"failed");
    assert.equal(process.kill(writer,0),true);
    await assert.rejects(inspectCompactDay(root,date,clock(date)),{reason:"busy"});
    assert.deepEqual(await read(date),prior);
    fs.writeFileSync(mark("release"),"release");
    await waitFor(()=>fs.existsSync(mark("ended"))&&!fs.existsSync("/proc/"+writer));
    assert.equal(fs.readFileSync(mark("ended"),"utf8"),date.endsWith("28")?"unconfirmed":"saved");
    assert.deepEqual(await inspectCompactDay(root,date,clock(date)),prior);
    // First force the existing file's under-lock recovery sync to fail.
    // Neither it nor the earlier busy attempt may replace the observation.
    const sync=fs.fsyncSync;
    let reconciled=0;
    fs.fsyncSync=fd=>{
      if(fs.readlinkSync("/proc/self/fd/"+fd)===target(date)&&++reconciled===1)throw Error("recovery sync failure");
      sync(fd);
    };
    syncBuiltinESMExports();
    try {
      await submit(fresh,date);
      await waitFor(()=>outcomes.length===2);
      assert.equal(reconciled,1);
      assert.deepEqual(await read(date),prior);
      const ready=await submit(fresh,date);
      await waitFor(()=>outcomes.length===3);
      assert.equal(reconciled,2);
      assert.equal(outcomes[2],"refreshed");
      assert.equal((await fresh.handle("status",query,ready)).body.state,"ready");
      assert.notDeepEqual(await read(date),prior);
    } finally {
      fs.fsyncSync=sync;
      syncBuiltinESMExports();
      fresh.close();
    }
  });
}

if (!role) test("the worker reports busy across a ticket lock and a concurrent replacement", async () => {
  const { createRequire }=await import("node:module");
  const { withCompactWriter }=await import("../../../../pa-core/dist/facts/compact-store.js");
  const { readVisibleCompactFacts }=await import("@pa-platform/pa-core");
  const native=createRequire(import.meta.url)("../../../../pa-core/dist/daily-facts.node");
  const tickets=join(root(),"tickets"), date="2026-12-29", now=clock(date);
  fs.writeFileSync(join(tickets,"APP-18.json"),JSON.stringify({id:"APP-18",project:"app",title:"Event",status:"implementing"}));
  const save=(expected:string|null,title:string)=>withCompactWriter(root,writer=>writer.publish(date,now,expected,{
    version:1,date,timezone:"Asia/Ho_Chi_Minh",observedAt:new Date(now).toISOString(),
    coverage:{tickets:"complete",deployments:"complete"},deployments:[],
    tickets:[{id:"APP-18",project:"app",title,created:false,done:false,work:"comment"}],
  }));
  const prior=await save(null,"Before");
  const gate=fs.openSync(tickets,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
  let pending,after;
  try {
    native.lockDirectory(gate,true);
    await assert.rejects(readVisibleCompactFacts(date,now),{message:"busy"});
    pending=readVisibleCompactFacts(date,now).catch(error=>{
      assert.equal(error.message,"busy");
      return null;
    });
    await delay(900);
    after=await save(prior.version,"After");
  } finally { fs.closeSync(gate); }
  const result=await pending;
  if(result)assert.equal(result.version,after.version);
  const current=await readVisibleCompactFacts(date,now);
  assert.equal(current.state,"observed");
  assert.equal(current.version,after.version);
  assert.equal(current.facts.tickets[0].title,"After");
});
