import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { runCoreCommand } from "../cli/core-command.js";
import { worktreePrompt } from "../cli/commands/worktree.js";
import { TreehouseClient } from "../deploy/treehouse.js";
import { getTrashDir } from "../paths.js";
import { closeDb, getDb } from "../registry/db.js";
import { classifyShellCommand } from "../safety-policy.js";
import { TicketStore } from "../tickets/store.js";
import { TrashStore } from "../trash/store.js";
import { ReturnEffect } from "../worktree-return/effect.js";
import { leaseKey, readQueue } from "../worktree-return/queue.js";
import { worktreeReturnStateDir } from "../worktree-return/state.js";
import { withProcessorLock } from "../worktree-return/storage.js";
import { createTreehousePoolFixture, POOL_GRANDCHILD } from "./treehouse-pool-fixture.js";

function manualFixture(t: TestContext, grandchild = false) {
  const pool = createTreehousePoolFixture({ grandchild }), saved = process.env, cwd = process.cwd();
  process.env = { ...pool.env, PA_PLATFORM_CONFIG: pool.dir, PA_AI_USAGE_HOME: pool.dir, NO_COLOR: "1",
    PA_PLATFORM_DATA: join(pool.dir, "data"), PA_REGISTRY_DB: join(pool.dir, "registry.db") };
  t.after(() => { process.chdir(cwd); closeDb(); process.env = saved; pool.cleanup(); });
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
  process.chdir(pool.repo);
  writeFileSync(join(pool.dir, "repos.yaml"), `repos:\n  fixture:\n    path: ${pool.repo}\n    prefix: TST\n    develop_branch: develop\n    feature_branch_pattern: "feature/<ticket>-<topic>"\n`);
  const tickets = new TicketStore();
  const db = getDb();
  const out: string[] = [], err: string[] = [];
  async function run(code: number, ...args: string[]) {
    out.length = err.length = 0;
    const actual = await runCoreCommand(["worktree", ...args], { binaryName: "ppa",
      io: { stdout: line => out.push(line), stderr: line => err.push(line) } });
    assert.equal(actual, code, [...out, ...err].join("\n"));
    if (code) {
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"])
        assert.equal(err.filter(line => line.startsWith(label)).length, 1);
      assert.ok(err.join("\n").length <= 2000);
    } else assert.deepEqual(err, []);
    return [...out, ...err].join("\n");
  }
  return { pool, tickets, db, run };
}

test("manual PPA dispatch protects original leases and records each consent", async t => {
  const { pool, tickets, db, run } = manualFixture(t);
  assert.match(await run(0, "--help"), /--all-done/);
  for (const args of [["return"], ["list","--json"], ["return","--slot","01"], ["return","--all-done","--yes"], ["return","TST-001","--force"]])
    await run(1, ...args);
  for (const prefix of ["ppa", "env ppa", "command ppa", "sudo -- ppa", "/bin/ppa"])
    assert.equal(classifyShellCommand(prefix + " worktree return --slot 1").allowed, false);
  assert.equal(classifyShellCommand("bash -lc 'ppa worktree return --slot 1'").allowed, false);
  const ticket = "TST-001", branch = "feature/TST-001-work";
  const lease = pool.lease(ticket), path = lease.path, slot = basename(dirname(path));
  pool.git(["checkout", "-qb", branch], path);
  const head = () => pool.git(["rev-parse","HEAD"],path);
  const baseSha = head();
  function save(status: string) {
    writeFileSync(join(pool.dir,"tickets",ticket+".json"), JSON.stringify({ id:ticket, project:"fixture", status,
      linkedBranches:[{repo:"fixture",branch,state:"materialized",linkedAt:new Date().toISOString(),baseSha,headSha:baseSha}] }));
  }
  save("implementing");
  assert.match(await run(0,"list"), /ready for confirmation · implementing · Trash paths 0/);
  assert.match(await run(1,"return",ticket), /foreground terminal/);
  const prompt = t.mock.method(worktreePrompt,"confirm",async (_text: string) => false);
  assert.match(await run(0,"return","--all-done"), /not Done/);
  assert.equal(prompt.mock.callCount(),0);
  assert.match(await run(0,"return","--slot",slot), /kept/);
  db.prepare("INSERT INTO deployments(deployment_id,team,status,worktree_root) VALUES ('d-000001','builder','running',?)").run(path);
  assert.match(await run(1,"return",ticket), /deployment/);
  db.prepare("UPDATE deployments SET status='success'").run();
  const inventory = TreehouseClient.prototype.manualInventory;
  const probe = t.mock.method(TreehouseClient.prototype,"manualInventory",function(this: TreehouseClient, root: string) {
    return inventory.call(this,root).map(r => ({...r, processes:1}));
  });
  assert.match(await run(1,"return",ticket), /reservation/);
  assert.match(await run(0,"return","--all-done"), /not Done/);
  probe.mock.mockImplementation(function(this: TreehouseClient, root: string) {
    const rows = inventory.call(this,root);
    return [...rows,...rows];
  });
  assert.match(await run(1,"return",ticket), /Multiple slots/);
  probe.mock.restore();
  const leaseDigest = createHash("sha256").update(JSON.stringify(["fixture",pool.repo,path,lease.leaseId,lease.leaseHolder])).digest("hex");
  tickets.comment(ticket,"test","ppa-worktree-return/v1 " + leaseDigest + " prior");
  assert.match(await run(1,"return",ticket), /earlier attempt/);
  save("implementing");
  const dirty = join(path,"local");
  writeFileSync(dirty,"keep");
  assert.match(await run(0,"list"), /Local changes/);
  assert.match(await run(1,"return",ticket), /Local changes/);
  unlinkSync(dirty);
  const lock = pool.git(["rev-parse","--absolute-git-dir"],path) + "/index.lock";
  writeFileSync(lock,"");
  try {
    assert.match(await run(0,"list"), /Git has a lock/);
    assert.match(await run(1,"return",ticket), /Git has a lock/);
  } finally { unlinkSync(lock); }
  pool.git(["commit","--allow-empty","-qm","unmerged"],path);
  assert.match(await run(0,"list"), /Branch integration/);
  assert.match(await run(1,"return",ticket), /Branch integration/);
  pool.git(["merge","--ff-only",branch],pool.repo);
  prompt.mock.mockImplementation(async () => { pool.git(["commit","--allow-empty","-qm","changed"],path); return true; });
  assert.match(await run(1,"return",ticket), /No return started.*approved HEAD changed/s);
  assert.equal(tickets.get(ticket)!.comments.length,0);
  assert.equal(pool.inspect(lease),"matches");
  writeFileSync(join(path,".gitignore"),"dist/\ncache/\n");
  pool.git(["add",".gitignore"],path);
  pool.git(["commit","-qm","generated"],path);
  pool.git(["merge","--ff-only",branch],pool.repo);
  mkdirSync(join(path,"dist"));
  writeFileSync(join(path,"dist","output"),"recoverable");
  mkdirSync(worktreeReturnStateDir(),{recursive:true});
  writeFileSync(join(worktreeReturnStateDir(),"policy.json"),JSON.stringify({repos:{fixture:{manifest:["dist/**","cache/**"]}}}));
  prompt.mock.mockImplementation(async () => { writeFileSync(join(path,"dist","output"),"replacement"); return true; });
  assert.match(await run(1,"return",ticket), /No return started.*Generated files changed/s);
  assert.equal(readFileSync(join(path,"dist","output"),"utf8"),"replacement");
  assert.equal(tickets.get(ticket)!.comments.length,0);
  const refs = pool.git(["for-each-ref"],pool.repo);
  prompt.mock.mockImplementation(async text => { assert.ok(text.includes(head()) && text.includes("dist/") && text.includes(lease.leaseId)); return true; });
  await withProcessorLock(join(pool.dir,"data"), async () => {
    assert.match(await run(1,"return",ticket), /No return started.*holds the lock/s);
    assert.equal(tickets.get(ticket)!.comments.length,0);
    assert.deepEqual(readQueue(),[]);
  });
  const refusal = t.mock.method(ReturnEffect.prototype,"run",() => ({
    outcome:"needs-review" as const, preparationStarted:false, reason:"checkout reserved", operation:"test",
  }));
  assert.match(await run(1,"return",ticket), /No return started.*checkout reserved/s);
  refusal.mock.mockImplementation(() => ({
    outcome:"needs-review", preparationStarted:true, reason:"Restore unverified. Check Trash T-012.", operation:"test",
  }));
  assert.match(await run(1,"return",ticket), /Do not repeat.*Restore unverified.*T-012/s);
  refusal.mock.restore();
  db.exec("CREATE TABLE large_history(payload BLOB); INSERT INTO large_history VALUES (zeroblob(68000000))");
  closeDb();
  assert.equal(existsSync(join(pool.dir,"registry.db-wal")),false);
  assert.match(await run(0,"list"),/ready for confirmation/);
  assert.equal(existsSync(join(pool.dir,"registry.db-wal")),false);
  assert.match(await run(0,"return",ticket), /original lease returned/);
  assert.equal(pool.git(["for-each-ref"],pool.repo),refs);
  assert.equal(existsSync(join(path,"dist")),false);
  assert.equal(readQueue()[0]?.state,"released");
  assert.match(tickets.get(ticket)!.comments.at(-1)!.content,/T-001/);
  const next = pool.lease(ticket);
  assert.equal(next.path,path);
  assert.notEqual(next.leaseId,lease.leaseId);
  pool.git(["checkout",branch],path);
  const file = join(pool.dir,"tickets",ticket+".json");
  writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,"utf8")),status:"done"}));
  const second = pool.lease("TST-002");
  const secondBranch = "feature/TST-002-second";
  pool.git(["checkout","-qb",secondBranch],second.path);
  writeFileSync(join(pool.dir,"tickets","TST-002.json"),JSON.stringify({id:"TST-002",project:"fixture",status:"done",
    linkedBranches:[{repo:"fixture",branch:secondBranch,state:"materialized",linkedAt:new Date().toISOString(),baseSha,headSha:head()}]}));
  const prompts: string[] = [];
  prompt.mock.mockImplementation(async text => { prompts.push(text); return false; });
  assert.match(await run(0,"return","--all-done"),/skipped 2/);
  assert.equal(prompts.length,2);
  for (const id of [next.leaseId,second.leaseId]) assert.equal(prompts.filter(p => p.includes(id)).length,1);
  prompt.mock.mockImplementation(async () => true);
  const secondFile = join(second.path,"unsaved");
  writeFileSync(secondFile,"preserve");
  assert.match(await run(1,"return","--all-done"), /original lease returned.*Already returned 1/s);
  assert.equal(readFileSync(secondFile,"utf8"),"preserve");
  assert.equal(pool.inspect(second),"matches");
  unlinkSync(secondFile);
  const attempt = t.mock.method(TreehouseClient.prototype,"requestConditionalReturn",() => "unknown" as const);
  const unknown = await run(1,"return","--all-done");
  const command = "ppa worktree-return reconcile --lease " + leaseKey(readQueue().at(-1)!);
  assert.match(unknown,/unknown/);
  assert.ok(unknown.includes(command));
  assert.ok((await run(1,"return","TST-002")).includes(command));
  assert.equal(attempt.mock.callCount(),1);
  assert.equal(readQueue().at(-1)?.state,"uncertain");
  // Exercise the actual interactive verifier while the first move is in flight.
  const finalLease = pool.lease(ticket);
  assert.equal(finalLease.path,path);
  pool.git(["checkout",branch],path);
  mkdirSync(join(path,"dist"));
  writeFileSync(join(path,"dist","output"),"keep this");
  const publication = t.mock.method(TrashStore.prototype as unknown as { writeRecoveryManifest(): void },
    "writeRecoveryManifest", () => { throw new Error("fixture publication failure"); });
  assert.match(await run(1,"return",ticket), /preparation failed/);
  assert.equal(publication.mock.callCount(),1);
  assert.equal(readFileSync(join(path,"dist","output"),"utf8"),"keep this");
  assert.match(tickets.get(ticket)!.comments.at(-1)!.content, /"stage":"restored"/);
  assert.equal(pool.inspect(finalLease),"matches");
  assert.equal(attempt.mock.callCount(),1);
  publication.mock.restore();
  // Failure on the second publication must also restore the already staged item.
  const third = pool.lease("TST-003");
  const thirdBranch = "feature/TST-003-rollback";
  pool.git(["checkout","-qb",thirdBranch,"develop"],third.path);
  writeFileSync(join(pool.dir,"tickets","TST-003.json"),JSON.stringify({id:"TST-003",project:"fixture",status:"done",
    linkedBranches:[{repo:"fixture",branch:thirdBranch,state:"materialized",linkedAt:new Date().toISOString(),baseSha,headSha:head()}]}));
  for (const name of ["dist","cache"]) {
    mkdirSync(join(third.path,name));
    writeFileSync(join(third.path,name,"output"),name);
  }
  const store = TrashStore.prototype as unknown as { writeRecoveryManifest(rows:unknown[]): void };
  const publish = store.writeRecoveryManifest;
  let writes = 0;
  t.mock.method(store,"writeRecoveryManifest",function(this:typeof store, rows:unknown[]) {
    if (++writes === 2) throw new Error("second publication failed");
    publish.call(this,rows);
  });
  assert.match(await run(1,"return","TST-003"), /preparation failed/);
  assert.equal(writes,3);
  for (const name of ["dist","cache"]) assert.equal(readFileSync(join(third.path,name,"output"),"utf8"),name);
  assert.match(tickets.get("TST-003")!.comments.at(-1)!.content, /"stage":"restored"/);
  assert.equal(pool.inspect(third),"matches");
  assert.equal(attempt.mock.callCount(),1);
  for (const fault of ["policy","queue"]) {
    const newId = fault === "policy" ? "TST-004" : "TST-005";
    const target = pool.lease(newId);
    const feature = "feature/" + newId + "-restore";
    pool.git(["checkout","-qb",feature,"develop"],target.path);
    writeFileSync(join(pool.dir,"tickets",newId+".json"),JSON.stringify({id:newId,project:"fixture",status:"done",
      linkedBranches:[{repo:"fixture",branch:feature,state:"materialized",linkedAt:new Date().toISOString(),baseSha,headSha:head()}]}));
    for (const name of ["cache","dist"]) {
      mkdirSync(join(target.path,name));
      writeFileSync(join(target.path,name,"file"),name);
    }
    const policyPath = join(worktreeReturnStateDir(),"policy.json");
    const policy = readFileSync(policyPath);
    const rename = fs.renameSync;
    let injected = false;
    const mock = t.mock.method(fs,"renameSync", (from:fs.PathLike,to:fs.PathLike) => {
      if (fault === "queue" && basename(String(to)) === "queue.json") {
        injected = true;
        throw new Error("receipt publication failed");
      }
      rename(from,to);
      if (fault === "policy" && from === join(target.path,"cache")) {
        injected = true;
        writeFileSync(policyPath,JSON.stringify({repos:{fixture:{manifest:[]}}}));
      }
    });
    syncBuiltinESMExports();
    try { await run(1,"return",newId); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); writeFileSync(policyPath,policy); }
    assert.ok(injected);
    for (const name of ["cache","dist"]) assert.equal(readFileSync(join(target.path,name,"file"),"utf8"),name);
    assert.match(tickets.get(newId)!.comments.at(-1)!.content, /"stage":"restored"/);
    assert.equal(pool.inspect(target),"matches");
    assert.equal(attempt.mock.callCount(),1);
  }
});


function readyFixture(t: TestContext, grandchild = false) {
  const { pool, tickets, run } = manualFixture(t, grandchild);
  const ticket = "TST-001", branch = "feature/TST-001-work";
  const original = pool.lease(ticket);
  pool.git(["checkout", "-qb", branch],original.path);
  const tip = pool.git(["rev-parse","HEAD"],original.path);
  writeFileSync(join(pool.dir,"tickets",ticket+".json"), JSON.stringify({ id:ticket, project:"fixture", status:"done",
    linkedBranches:[{repo:"fixture",branch,state:"materialized",linkedAt:new Date().toISOString(),baseSha:tip,headSha:tip}] }));
  return { pool, tickets, run, ticket, branch, original };
}

test("rollback retains the recovery copy when a nested checkout is replaced", async t => {
  const { pool, tickets, run, ticket, original } = readyFixture(t, true);
  const parent = join(original.path, POOL_GRANDCHILD);
  const file = join(parent, "build.log");
  writeFileSync(file, "preserve");
  mkdirSync(worktreeReturnStateDir(), { recursive: true });
  writeFileSync(join(worktreeReturnStateDir(), "policy.json"),
    JSON.stringify({repos:{fixture:{manifest:[POOL_GRANDCHILD + "/*.log"]}}}));
  t.mock.method(worktreePrompt, "confirm", async () => true);
  const request = t.mock.method(TreehouseClient.prototype, "requestConditionalReturn", () => "unknown" as const);
  const move = TrashStore.prototype.moveRecoverable;
  t.mock.method(TrashStore.prototype, "moveRecoverable", function(this: TrashStore, ...args: Parameters<typeof move>) {
    const entry = move.apply(this, args);
    fs.renameSync(parent, join(pool.dir, "previous"));
    mkdirSync(parent);
    return entry;
  });
  assert.match(await run(1,"return",ticket), /Restore unverified.*T-001/);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(parent), []);
  const item = new TrashStore().get("T-001")!;
  assert.equal(item.status, "trashed");
  assert.equal(readFileSync(join(getTrashDir(), "files", item.trashPath), "utf8"), "preserve");
  assert.match(tickets.get(ticket)!.comments.at(-1)!.content, /"stage":"restore-unverified"/);
});

test("a lost final receipt update reports the verified release and retains the submitting operation", async t => {
  const { pool, run, ticket, original } = readyFixture(t);
  t.mock.method(worktreePrompt, "confirm", async () => true);
  const request = t.mock.method(TreehouseClient.prototype, "requestConditionalReturn");
  let writes = 0;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === "queue.json" && ++writes === 2) throw new Error("publication failed");
    rename(from, to);
  });
  syncBuiltinESMExports();
  let output: string;
  try { output = await run(1, "return", ticket); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(writes, 2);
  assert.equal(pool.inspect(original), "changed");
  const entry = readQueue()[0]!;
  assert.equal(entry.state, "submitting");
  assert.equal(entry.lease, original.leaseId);
  assert.equal(entry.operation, entry.receipt!.operation);
  assert.match(output, /Do not repeat.*Original lease release verified\. Final receipt update unverified/s);
  assert.ok(output.includes(entry.operation!) && output.includes(leaseKey(entry)));
  assert.match(await run(1, "return", ticket), /No unique matching lease/);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(readQueue(), [entry]);
});

test("a new lease of the same slot needs independent consent and never retries a lost acknowledgement", async t => {
  const { pool, tickets, run, ticket, branch, original } = readyFixture(t);
  const request = TreehouseClient.prototype.requestConditionalReturn;
  const attempts: string[] = [];
  t.mock.method(TreehouseClient.prototype,"requestConditionalReturn",function(this: TreehouseClient, ...args: Parameters<typeof request>) {
    attempts.push(args[1].leaseId);
    const result = request.apply(this,args);
    return attempts.length === 1 ? "unknown" : result;
  });
  const prompt = t.mock.method(worktreePrompt,"confirm",async (_text: string) => true);
  assert.match(await run(1,"return",ticket), /outcome unknown/);
  const old = readQueue();
  assert.equal(old.length,1);
  assert.equal(old[0]?.state,"uncertain");
  const audit = tickets.get(ticket)!.comments;
  const next = pool.lease(ticket);
  assert.equal(next.path,original.path);
  assert.notEqual(next.leaseId,original.leaseId);
  pool.git(["checkout",branch],next.path);
  const other = pool.lease("TST-002");
  const inventory = TreehouseClient.prototype.manualInventory;
  let moved = true;
  t.mock.method(TreehouseClient.prototype,"manualInventory",function(this: TreehouseClient, root: string) {
    return inventory.call(this,root).map(row => moved && row.path === other.path ? {...row,leaseId:original.leaseId} : row);
  });
  assert.match(await run(1,"return",ticket), /earlier return is unresolved/);
  assert.equal(prompt.mock.callCount(),1);
  moved = false;
  assert.match(await run(0,"list"), /TST-001 · ready for confirmation/);
  prompt.mock.mockImplementation(async text => {
    assert.ok(text.includes(next.leaseId) && text.includes("Confirm only the new lease"));
    return false;
  });
  assert.match(await run(0,"return","--slot",basename(dirname(next.path))), /kept by operator/);
  prompt.mock.mockImplementation(async () => { moved = true; return true; });
  assert.match(await run(1,"return",ticket), /No return started.*ownership unproven/s);
  assert.deepEqual(attempts,[original.leaseId]);
  assert.deepEqual(readQueue(),old);
  assert.deepEqual(tickets.get(ticket)!.comments,audit);
  assert.equal(pool.inspect(next),"matches");
  moved = false;
  prompt.mock.mockImplementation(async () => true);
  assert.match(await run(0,"return",ticket), /original lease returned/);
  assert.equal(prompt.mock.callCount(),4);
  assert.deepEqual(attempts,[original.leaseId,next.leaseId]);
  assert.deepEqual(readQueue().slice(0,-1),old);
  assert.equal(readQueue().at(-1)?.lease,next.leaseId);
  assert.equal(readQueue().at(-1)?.state,"released");
  assert.deepEqual(tickets.get(ticket)!.comments.slice(0,audit.length),audit);
});

test("manual inventory rejects duplicate keys and scheduled entrypoints stay absent", () => {
  const client = new TreehouseClient({ run(args) {
    return { status: 0, stdout: Buffer.from(args[0] === "--version" ? "v3.1.8\n"
      : '[{"path":"/a","status":"available","processes":[1],"processes":[]}]'), stderr: Buffer.alloc(0) };
  } });
  assert.throws(() => client.manualInventory("/a"));
  for (const source of ["cli/commands/ticket","deploy/tracked-run","deploy/tracked-worktree"])
    assert.doesNotMatch(readFileSync(new URL("../" + source + ".ts",import.meta.url),"utf8"), /kickDone|sweepFull|selectWithSweep|worktree-return\/triggers/);
});

function generatedFixture(t: TestContext) {
  const fixture = readyFixture(t);
  const { pool, original: { path }, branch } = fixture;
  writeFileSync(join(path, ".gitignore"), ".pre-commit-config.yaml\ndist/\n.env\n");
  pool.git(["add", ".gitignore"], path);
  pool.git(["commit", "-qm", "ignore build outputs"], path);
  pool.git(["merge", "--ff-only", branch], pool.repo);
  return { ...fixture, path, policy: join(worktreeReturnStateDir(), "policy.json") };
}

test("manual confirmation covers only the exact Nix link once and never writes policy", async t => {
  const { path, ticket, run, policy, tickets } = generatedFixture(t);
  const link = join(path, ".pre-commit-config.yaml");
  const target = "/nix/store/" + "a".repeat(32) + "-pre-commit-config.json";
  const prompt = t.mock.method(worktreePrompt, "confirm", async () => false);
  assert.match(await run(0, "return", "--help"), /symlink can be confirmed once/);
  writeFileSync(link, "hand edited");
  assert.match(await run(1, "return", ticket), /not a recognized generated Nix symlink/);
  unlinkSync(link);
  fs.symlinkSync(target + ".bak", link);
  assert.match(await run(1, "return", ticket), /not a recognized/);
  unlinkSync(link);
  fs.symlinkSync(target, link);
  assert.match(await run(0, "list"), /\.pre-commit-config.yaml symlink needs one-time confirmation/);
  assert.equal(prompt.mock.callCount(), 0);
  assert.match(await run(0, "return", "--all-done"), /kept/);
  const details = prompt.mock.calls[0]!.arguments[0];
  assert.match(details, /symlink ".pre-commit-config.yaml" \(one-time confirmation/);
  assert.match(details, /recoverable Trash.*without following/);
  assert.ok(!details.includes(target));
  assert.equal(fs.readlinkSync(link), target);
  prompt.mock.mockImplementation(async () => {
    unlinkSync(link);
    fs.symlinkSync(target.replace("aaaa", "bbbb"), link);
    return true;
  });
  assert.match(await run(1, "return", ticket), /Generated files changed/);
  assert.equal(tickets.get(ticket)!.comments.length, 0);
  prompt.mock.mockImplementation(async () => true);
  assert.match(await run(0, "return", ticket), /original lease returned/);
  const entry = new TrashStore().get("T-001")!;
  assert.equal(fs.readlinkSync(join(getTrashDir(), "files", entry.trashPath)), target.replace("aaaa", "bbbb"));
  assert.equal(existsSync(policy), false);
});

test("manual directory inventory protects local files and detects late changes", async t => {
  const { path, ticket, run, policy, pool } = generatedFixture(t);
  const dir = join(path, "dist", "sub");
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(policy), { recursive: true });
  writeFileSync(policy, JSON.stringify({ repos: { fixture: { manifest: ["dist/**"] } } }));
  const prompt = t.mock.method(worktreePrompt, "confirm", async () => false);
  for (const name of [".env", "settings.local.json", "credentials.json", ".git", "bad\x1b[31m", "bad\u202e"]) {
    writeFileSync(join(dir, name), "never print this");
    assert.doesNotMatch(await run(1, "return", ticket), /never print|\x1b|\u202e/);
    unlinkSync(join(dir, name));
  }
  const large = Array.from({length: 42}, (_, i) => join(dir, "x".repeat(200) + i));
  for (const file of large) writeFileSync(file, "");
  assert.match(await run(1, "return", ticket), /cannot be displayed safely/);
  for (const file of large) unlinkSync(file);
  assert.equal(prompt.mock.callCount(), 0);
  const outside = join(pool.dir, "outside");
  writeFileSync(outside, "untouched");
  fs.symlinkSync(outside, join(dir, "link"));
  writeFileSync(join(dir, ".hidden"), "data");
  assert.match(await run(0, "return", "--all-done"), /kept/);
  const details = prompt.mock.calls[0]!.arguments[0];
  for (const line of ['directory "dist/"', 'directory "dist/sub/"', 'file "dist/sub/.hidden"', 'symlink "dist/sub/link"'])
    assert.ok(details.includes(line));
  assert.ok(!details.includes(outside));
  prompt.mock.mockImplementation(async () => { unlinkSync(join(dir, ".hidden")); return true; });
  assert.match(await run(1, "return", ticket), /Generated files changed/);
  prompt.mock.mockImplementation(async () => true);
  const move = TrashStore.prototype.moveRecoverable;
  t.mock.method(TrashStore.prototype, "moveRecoverable", function(this: TrashStore, ...args: Parameters<typeof move>) {
    writeFileSync(join(path, "late-source"), "preserve");
    return move.apply(this, args);
  });
  assert.match(await run(1, "return", ticket), /Checkout safety checks no longer pass/);
  assert.equal(readFileSync(join(path, "late-source"), "utf8"), "preserve");
  assert.equal(fs.readlinkSync(join(dir, "link")), outside);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
  assert.ok(!new TrashStore().get("T-001"));
});
