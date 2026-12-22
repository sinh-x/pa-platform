import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runTicketCommand } from "../cli/commands/ticket.js";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";
import { selectWithSweep, trackedWorktreeNotStarted } from "../deploy/tracked-worktree.js";
import { TicketStore } from "../tickets/store.js";
import { changePolicy, readPolicy } from "../worktree-return/policy.js";
import { timerFiles } from "../worktree-return/timer.js";
import { Installation } from "../worktree-return/triggers.js";
import { createTreehousePoolFixture } from "./treehouse-pool-fixture.js";

test("V8 Done survives failed dispatch on ordinary and shared routes. V9 full-pool fallback", async t => {
  const pool = createTreehousePoolFixture(), saved = process.env;
  const data = join(pool.dir,"data");
  process.env = {...pool.env, PA_PLATFORM_CONFIG:pool.dir, PA_AI_USAGE_HOME:pool.dir,
    PA_PLATFORM_DATA:data, PA_REGISTRY_DB:join(pool.dir,"registry.db")};
  t.after(()=>{process.env=saved;pool.cleanup();});
  writeFileSync(join(pool.dir,"repos.yaml"),"repos:\n  fixture:\n    path: "+pool.repo+"\n    prefix: TST\n");
  const tickets = new TicketStore();
  const lines: string[] = [];
  const io = {stdout:(s:string)=>lines.push(s),stderr:(s:string)=>lines.push(s)};
  assert.throws(Installation.command);
  const binary = "/nix/store/"+"a".repeat(32)+"-pa-platform/bin/ppa";
  t.mock.method(Installation,"command",()=>({binary,env:{HOME:pool.dir,PATH:""}}));
  let exit: number | null = 1;
  const requests: string[][] = [];
  const spawn = childProcess.spawn;
  t.mock.method(childProcess,"spawn",(file:string,args:string[],opts:any)=>{
    if (file !== binary) return spawn(file,args,opts);
    requests.push(args);
    if (opts.detached) throw new Error("kick unavailable");
    assert.equal(opts.timeout,5000);
    assert.equal(opts.killSignal,"SIGKILL");
    const child = new EventEmitter();
    queueMicrotask(()=>child.emit("exit",exit));
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  for (const ordinary of [true,false]) {
    const ticket = tickets.create({project:"fixture",title:"Example",summary:"Example",description:"",status:"implementing",
      priority:"high",type:"feature",assignee:"builder",estimate:"M",from:"",to:"",tags:[],blockedBy:[],doc_refs:[],comments:[]},"test");
    assert.equal(runTicketCommand(["update",ticket.id,"--status","done"],io,ordinary),0);
    assert.equal(tickets.get(ticket.id)?.status,"done");
    assert.equal(tickets.readAudit().at(-1)?.changes.status?.[1],"done");
  }
  assert.equal(requests.length,2);
  assert.deepEqual(requests[0],["worktree-return","run","--repo","fixture","--ticket","TST-001"]);
  const input = {cwd:pool.repo,ticket:"TST-300",dryRun:false,env:pool.env};
  let scans=0;
  let acquired = false;
  const checkout = pool.lease(input.ticket);
  const deps = {treehouse:{
    inspectAvailability(){
      scans++;
      const entries = acquired ? [{...checkout,leased:true}] : [];
      return {entries,hasAvailable:exit===0 && scans===5};
    },
    getLease(){ acquired=true; return checkout; },
  }};
  const full = async () => {
    try { await selectWithSweep(input,deps); } catch (e) { return trackedWorktreeNotStarted(e); }
    throw new Error("Unexpected acquisition");
  };
  const before = await full();
  assert.match(before,/no available worktree/);
  changePolicy("fixture","enable",readPolicy("fixture"),data);
  assert.match(await full(),/worktree-return preview/);
  exit=null;
  assert.match(await full(),/worktree-return preview/);
  exit=0;
  assert.equal((await selectWithSweep(input,deps)).kind,"acquired");
  assert.equal(requests.length,5);
  acquired=false;
  changePolicy("fixture","pause",readPolicy("fixture"),data);
  assert.equal(await full(),before);
  assert.equal(scans,7);
  assert.equal(requests.length,5);
  const files = timerFiles(binary,["fixture"],"15m");
  for (const [name,body] of Object.entries(files)) {
    const path = join(pool.dir,"inspection."+name);
    writeFileSync(path,body);
    assert.match(readFileSync(path,"utf8"),name==="service"?/run --repo fixture/:/OnUnitInactiveSec=15m/);
  }
  assert.throws(()=>timerFiles(binary,["bad\nExecStart=x"],"1m"));
  assert.throws(()=>timerFiles("/tmp/ppa",["fixture"],"1m"));
  for (const args of [["run","--ticket","--bad"],["timer","install","--every","1m\nBad"],["reconcile","--lease","x".repeat(2001)]]) {
    lines.length=0;
    assert.equal(await runWorktreeReturnCommand(args,io,"ppa"),1);
    assert.ok(lines.join("\n").length<=2000);
    assert.equal(lines.filter(s=>s.startsWith("Condition:")).length,1);
  }
});
