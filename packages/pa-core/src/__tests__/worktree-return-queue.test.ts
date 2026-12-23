import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";
import { closeDb, getDb } from "../registry/db.js";
import { TicketStore } from "../tickets/store.js";
import { leaseKey, readQueue, saveQueue } from "../worktree-return/queue.js";
import { reconcile } from "../worktree-return/reconcile.js";
import { readWorktreeBindings, WORKTREE_BINDING_SCHEMA, worktreeReturnStateDir } from "../worktree-return/state.js";
import { withProcessorLock, ProcessorBusy } from "../worktree-return/storage.js";
import { createTreehousePoolFixture, fixtureObserver } from "./treehouse-pool-fixture.js";

test("Legacy receipts remain visible and reconcile without scheduling", async t => {
  const pool = createTreehousePoolFixture(), saved = process.env;
  const data = join(pool.dir, "data");
  process.env = {...pool.env, PA_PLATFORM_CONFIG: pool.dir, PA_PLATFORM_DATA: data,
    PA_AI_USAGE_HOME: pool.dir, PA_REGISTRY_DB: join(pool.dir, "registry.db")};
  t.after(() => { closeDb(); process.env = saved; pool.cleanup(); });
  // The admission owner requires an unredirected Git environment.
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
  getDb(); closeDb();
  new TicketStore();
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
  const row = {repo:repoKey, lease:leaseId, path, ticket, operation:"01234567-0123-0123-0123-0123456789ab", state:"uncertain" as const, reason:"unknown"};
  saveQueue(data,[row]);
  await withProcessorLock(data, async () => {
    await assert.rejects(withProcessorLock(data,async()=>{}),ProcessorBusy);
  });
  for (const args of [["run"],["timer","install"],["timer","remove"]]) assert.equal(await cli(args),1);
  assert.equal(await cli(["preview","--json"]),0);
  assert.match(JSON.parse(out.join("\n")).unresolved[0].action,/reconcile --lease/);
  await assert.rejects(reconcile(leaseKey(row),load));
  const successor = fixtureObserver(pool,[{path, leased:true, leaseId:"replacement", leaseHolder:"other", state:"leased",processes:0}]);
  selection = successor.install();
  const terminal = {assertAvailable(){},display(){},confirm:async()=>false};
  assert.equal(await reconcile(leaseKey(row),load,terminal),"cancelled");
  assert.equal(readQueue()[0]?.state,"uncertain");
  assert.equal(await reconcile(leaseKey(row),load,{...terminal,confirm:async()=>true}),"released");
  assert.equal(readQueue()[0]?.state,"released");
});
