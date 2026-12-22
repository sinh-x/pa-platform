import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { existsSync, unlinkSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runTicketCommand } from "../cli/commands/ticket.js";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";
import { selectWithSweep, trackedWorktreeNotStarted } from "../deploy/tracked-worktree.js";
import { TicketStore } from "../tickets/store.js";
import { changePolicy, readPolicy } from "../worktree-return/policy.js";
import { worktreeReturnStateDir } from "../worktree-return/state.js";
import { timerFiles, updateTimerUnits } from "../worktree-return/timer.js";
import { Installation, superviseSweep, kickDone } from "../worktree-return/triggers.js";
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
    if (args.includes("--ticket")) {
      if (requests.length === 1) throw new Error("kick unavailable");
      const child = Object.assign(new EventEmitter(), {unref() {}});
      queueMicrotask(() => child.emit("error", new Error("kick unavailable")));
      return child;
    }
    assert.equal(opts.detached, true);
    assert.equal(opts.stdio[3], "ipc");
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
  await new Promise(resolve => setImmediate(resolve));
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
  writeFileSync(join(worktreeReturnStateDir(), "policy.json"), "{");
  assert.equal(await full(), before);
  assert.equal(requests.length,5);
  kickDone("fixture", "A2-001");
  assert.equal(requests.at(-1)?.at(-1), "A2-001");
  const files = timerFiles(binary,["fixture"],"15m");
  const user = join(pool.dir, "units");
  assert.match(files.service, /TimeoutStartSec=2min/);
  updateTimerUnits(user, process.getuid!(), undefined, () => assert.fail());
  assert.equal(existsSync(user), false);
  mkdirSync(user);
  const service = join(user, "pa-worktree-return.service");
  const timer = join(user, "pa-worktree-return.timer");
  const calls: string[] = [];
  const apply = (install: boolean) => updateTimerUnits(user, process.getuid!(), install ? files : undefined,
    (...args) => calls.push(args[0]!));
  writeFileSync(service, files.service);
  apply(true);
  assert.equal(readFileSync(timer, "utf8"), files.timer);
  unlinkSync(service);
  apply(false);
  assert.equal(existsSync(timer), false);
  assert.deepEqual(calls, ["daemon-reload", "enable", "disable", "daemon-reload"]);
  writeFileSync(service, "foreign");
  assert.throws(() => apply(false));
  assert.equal(readFileSync(service, "utf8"), "foreign");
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

test("the launch deadline terminates a blocked observer and its subprocess", async t => {
  const pool = createTreehousePoolFixture();
  t.after(() => pool.cleanup());
  const executable = join(pool.dir, "blocked.cjs");
  writeFileSync(executable, `#!${process.execPath}
    const nested = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
    require("node:fs").writeFileSync("pids", JSON.stringify([process.pid, nested.pid]));
    setInterval(()=>{},1000);
  `, {mode: 0o700});
  const src = new URL("../worktree-return/observer-transport.ts", import.meta.url).href;
  const input = {cwd: pool.dir, executable, env: {}};
  const code = `import {runObserver} from ${JSON.stringify(src)}; await runObserver(${JSON.stringify(input)})`;
  const result = await superviseSweep(process.execPath, ["--import=tsx", "--input-type=module", "-e", code],
    process.cwd(), {PATH: process.env.PATH}, 4000);
  assert.equal(result, "blocked");
  for (const pid of JSON.parse(readFileSync(join(pool.dir, "pids"), "utf8"))) {
    const alive = () => {
      try { return !readFileSync("/proc/" + pid + "/stat", "utf8").includes(") Z "); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return false; }
    };
    for (let i = 0; i < 30 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(alive(), false);
  }
});
