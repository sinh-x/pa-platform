import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";
import { TreehouseClient } from "../deploy/treehouse.js";
import { closeDb, getDb } from "../registry/db.js";
import { TicketStore } from "../tickets/store.js";
import { TrashStore } from "../trash/store.js";
import { ReturnEffect } from "../worktree-return/effect.js";
import { changePolicy, readPolicy } from "../worktree-return/policy.js";
import { processReturns } from "../worktree-return/processor.js";
import { leaseKey, readQueue, saveQueue } from "../worktree-return/queue.js";
import { reconcile } from "../worktree-return/reconcile.js";
import { readWorktreeBindings, WORKTREE_BINDING_SCHEMA, worktreeReturnStateDir } from "../worktree-return/state.js";
import { processorFile, withProcessorLock, ProcessorBusy } from "../worktree-return/storage.js";
import { createTreehousePoolFixture, fixtureObserver, overlapDirectoryWriter } from "./treehouse-pool-fixture.js";

test("V7 audit, scan, merge, durable one-shot submission and reconciliation", async t => {
  const pool = createTreehousePoolFixture(), saved = process.env;
  const data = join(pool.dir, "data");
  process.env = {...pool.env, PA_PLATFORM_CONFIG: pool.dir, PA_PLATFORM_DATA: data,
    PA_AI_USAGE_HOME: pool.dir, PA_REGISTRY_DB: join(pool.dir, "registry.db")};
  t.after(() => { closeDb(); process.env = saved; pool.cleanup(); });
  // The admission owner requires an unredirected Git environment.
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
  getDb(); closeDb();
  const tickets = new TicketStore();
  const ticket = "PAP-001", branch = "feature/PAP-001-test", repoKey = "fixture";
  const {path, leaseHolder, leaseId} = pool.lease(ticket);
  pool.git(["checkout", "-qb", branch], path);
  writeFileSync(join(path, ".gitignore"), "node_modules/\n");
  pool.git(["add", ".gitignore"], path);
  pool.git(["commit", "-qm", "ignore generated files"], path);
  pool.git(["commit", "--allow-empty", "-qm", "second"], path);
  writeFileSync(join(pool.dir, "tickets", ticket + ".json"), JSON.stringify({id:ticket, project:repoKey, status:"done"}));
  const log = join(pool.dir, "tickets/audit.jsonl");
  const event = JSON.stringify({ticket_id:ticket,action:"updated",actor:"test",timestamp:new Date().toISOString(),changes:{status:["implementing","done"]}}) + "\n";
  writeFileSync(log, event.repeat(2));
  const dir = worktreeReturnStateDir();
  mkdirSync(dir, {recursive:true});
  const manifest = ["node_modules/**"];
  writeFileSync(join(dir, "policy.json"), JSON.stringify({repos:{fixture:{manifest}}}));
  writeFileSync(join(dir, "bindings.jsonl"), JSON.stringify({schema:WORKTREE_BINDING_SCHEMA,repoKey,leaseId,leaseHolder,ticket,path,branch}));
  const observer = fixtureObserver(pool,[{path, leased:true, leaseId, leaseHolder, state:"leased", processes:0}]);
  let selection = observer.install();
  const load = () => ({repoKey, repoRoot:pool.repo, targetBranch:"develop", selection, bindings:readWorktreeBindings(),
    manifest, ticketStatus: () => "done", registry: () => ({kind:"clear" as const,owners:[]})});
  const host = {resolveRepository: () => ({repoKey,repoRoot:pool.repo,targetBranch:"develop"}),input:load};
  const out:string[]=[], err:string[]=[];
  const cli = (args:string[]) => {
    out.length=0; err.length=0;
    return runWorktreeReturnCommand(args,{stdout:s=>out.push(s),stderr:s=>err.push(s)},"ppa",host);
  };
  await withProcessorLock(data, async () => {
    await assert.rejects(processReturns(load), ProcessorBusy);
    assert.equal(await cli(["run"]),1);
    assert.match(err.join(" "),/already running/);
    assert.match(err.join(" "),/no queue changes or return attempts/);
    assert.match(err.join(" "),/ppa worktree-return preview/);
    assert.equal(out.length,0);
  });
  writeFileSync(join(dir, "policy.json"), "{");
  assert.equal(await cli(["run"]), 1);
  assert.match(err.join(" "), /policy or its history/);
  for (const name of ["cursor.json", "queue.json"]) assert.equal(existsSync(join(dir,name)), false);
  writeFileSync(join(dir, "policy.json"), JSON.stringify({repos:{fixture:{manifest}}}));
  await overlapDirectoryWriter(dir, () => saveQueue(data, []));
  assert.equal((await processReturns(load)).entries[0]?.state, "waiting");
  assert.equal(processorFile(data,"cursor.json"), "2");
  writeFileSync(log,event);
  pool.git(["merge","--squash",branch],pool.repo);
  pool.git(["commit","-qm","integrate"],pool.repo);
  const modules = join(path,"node_modules");
  for (let i=0;i<100;i++) {
    const pkg = join(modules,"pkg-"+i);
    mkdirSync(pkg,{recursive:true});
    writeFileSync(join(pkg,"index.js"),"x".repeat(4096));
  }
  const run = () => processReturns(load,ticket);
  assert.equal((await run()).entries[0]?.state,"ready");
  assert.equal(processorFile(data,"cursor.json"), "1");
  const transition = (action: "enable" | "pause") => changePolicy(repoKey,action,readPolicy(repoKey),data);
  transition("enable"); transition("pause");
  assert.equal((await run()).mode,"paused");
  assert.equal(tickets.get(ticket)?.comments.length,0);
  transition("enable");
  assert.equal((await run()).entries[0]?.reason,"ownership unproven");
  assert.equal(await cli(["run", "--ticket", "A2-001"]), 0);
  assert.equal(await cli(["run"]), 0);
  assert.match(out.join("\n"), /Automatic returns remain disabled.*host operator/);
  const entries = readQueue();
  assert.equal(saveQueue(data, [{...entries[0]!, ticket:"A2-001"}])[0]!.ticket, "A2-001");
  assert.throws(() => saveQueue(data, [{...entries[0]!, ticket:"bad"}]));
  assert.equal(readQueue()[0]!.ticket, "A2-001");
  saveQueue(data, entries);
  assert.equal(tickets.get(ticket)?.comments.length,0);
  t.mock.method(ReturnEffect.prototype,"observe",()=>({slots:observer.snapshot.slots,registry:"clear"}));
  const move = TrashStore.prototype.moveRecoverable;
  t.mock.method(TrashStore.prototype,"moveRecoverable",function(this: TrashStore,...args: Parameters<typeof move>) {
    const start = performance.now();
    const entry = move.apply(this,args);
    t.diagnostic("Synthetic node_modules move including audit and recheck (100 packages, 400 KiB): " + (performance.now()-start).toFixed(1)+" ms");
    return entry;
  });
  let calls = 0;
  t.mock.method(TreehouseClient.prototype,"requestConditionalReturn",()=>{
    calls++;
    const [row] = readQueue();
    assert.equal(row!.state,"submitting");
    assert.equal(row!.receipt?.trash.length,1);
    assert.ok(tickets.get(ticket)!.comments.at(-1)!.content.includes(row!.receipt!.operation));
    return "unknown";
  });
  const result = await run();
  assert.equal(calls,1,JSON.stringify(result.entries));
  assert.equal(result.entries.length,1);
  assert.equal(result.entries[0]?.state,"uncertain");
  const row = readQueue()[0]!;
  writeFileSync(log, "");
  assert.equal((await run()).entries[0]?.state, "uncertain");
  assert.equal(processorFile(data, "cursor.json"), "0");
  assert.equal(calls, 1);
  assert.equal(await cli(["preview","--json"]),0);
  assert.match(JSON.parse(out.join("\n")).unresolved[0].action,/reconcile --lease/);
  saveQueue(data,[{...row,state:"submitting"}]);
  assert.equal((await run()).unresolved[0]?.operation,row.operation);
  assert.equal(calls,1);
  await assert.rejects(reconcile(leaseKey(row),load));
  const successor = fixtureObserver(pool,[{path, leased:true, leaseId:"replacement", leaseHolder:"other", state:"leased",processes:0}]);
  selection = successor.install();
  const terminal = {assertAvailable(){},display(){},confirm:async()=>false};
  assert.equal(await reconcile(leaseKey(row),load,terminal),"cancelled");
  assert.equal(readQueue()[0]?.state,"uncertain");
  assert.equal(await reconcile(leaseKey(row),load,{...terminal,confirm:async()=>true}),"released");
  assert.equal((await run()).entries[0]?.state,"released");
  assert.equal(calls,1);
  // Simulate loss of the queue. The persisted audit still fences a replay.
  saveQueue(data,[]);
  selection = observer.install();
  assert.equal((await run()).entries[0]?.state,"uncertain");
  assert.equal(calls,1);
  // A different lease with its own recorded assignment can proceed.
  const next = "next-lease";
  writeFileSync(join(dir,"bindings.jsonl"),JSON.stringify({schema:WORKTREE_BINDING_SCHEMA,repoKey,leaseId:next,leaseHolder,ticket,path,branch}));
  const fresh = fixtureObserver(pool,[{path, leased:true, leaseId:next, leaseHolder, state:"leased", processes:0}]);
  selection = fresh.install();
  t.mock.restoreAll();
  let released = false;
  t.mock.method(ReturnEffect.prototype,"observe",()=>({slots:(released ? successor : fresh).snapshot.slots,registry:"clear"}));
  t.mock.method(TreehouseClient.prototype,"requestConditionalReturn",()=>{released=true;return "released";});
  const final = await run();
  assert.equal(final.returnedVerified,1,JSON.stringify(final.entries));
  assert.equal(final.availableNow,0);
  assert.equal((await run()).returnedVerified,0);
  // The initially free second slot is taken during the return. Only the
  // original slot is available on the final paired observation.
  const other = pool.lease("PAP-002");
  const last = "last-lease";
  writeFileSync(join(dir,"bindings.jsonl"),JSON.stringify({schema:WORKTREE_BINDING_SCHEMA,repoKey,leaseId:last,leaseHolder,ticket,path,branch}));
  const before = fixtureObserver(pool, [
    {path, leased:true, leaseId:last, leaseHolder, state:"leased", processes:0},
    {path:other.path, leased:false, state:"available", processes:0},
  ]);
  const after = fixtureObserver(pool, [
    {path, leased:false, state:"available", processes:0},
    {path:other.path, leased:true, leaseId:other.leaseId, leaseHolder:other.leaseHolder, state:"leased", processes:0},
  ]);
  selection = before.install();
  t.mock.restoreAll();
  released = false;
  t.mock.method(ReturnEffect.prototype,"observe",()=>({slots:(released ? after : before).snapshot.slots,registry:"clear"}));
  t.mock.method(TreehouseClient.prototype,"requestConditionalReturn",()=>{
    released = true;
    selection = after.install();
    return "released";
  });
  const capacity = await run();
  assert.equal(capacity.returnedVerified, 1, JSON.stringify(capacity.entries));
  assert.equal(capacity.availableNow, 1);
  assert.equal(capacity.preview.slots[0]?.kind, "free");
  const historical = {...row, lease:"older", state:"waiting" as const};
  saveQueue(data,[...readQueue(),historical]);
  selection = successor.install();
  const stale = (await run()).entries.at(-1)!;
  assert.equal(stale.state,"superseded");
  assert.equal(stale.reason,"Original lease no longer present");
  selection = successor.install("process.exit(1)");
  assert.equal(await cli(["run"]),1);
  assert.equal(out.length,0);
});
