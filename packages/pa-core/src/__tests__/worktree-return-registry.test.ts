import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { closeDb, getDb, observeWorktreeRegistry } from "../registry/index.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pa-registry-"));
  const checkout = join(root, "slot");
  const nested = join(checkout, "sub", "nested");
  mkdirSync(nested, { recursive: true });
  const file = join(root, "registry.db");
  const prior = process.env.PA_REGISTRY_DB;
  process.env.PA_REGISTRY_DB = file;
  t.after(() => {
    closeDb();
    if (prior === undefined) delete process.env.PA_REGISTRY_DB;
    else process.env.PA_REGISTRY_DB = prior;
    rmSync(root, { recursive: true, force: true });
  });
  function snapshot() {
    return readdirSync(root).map(name => {
      const path = join(root, name);
      const stat = lstatSync(path, { bigint: true });
      return [name, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.isFile() && readFileSync(path)];
    });
  }
  function observe(probe?: Parameters<typeof observeWorktreeRegistry>[1]) {
    const before = snapshot();
    const result = observeWorktreeRegistry(checkout, probe);
    assert.deepEqual(snapshot(), before);
    return result;
  }
  function write(sql: string, ...values: unknown[]) {
    getDb().prepare(sql).run(...values);
    closeDb();
  }
  return { root, checkout, nested, file, observe, write };
}

const insert = "INSERT INTO deployments(deployment_id,team,status,repo,pid) VALUES (?, 'builder', ?, ?, ?)";

test("manual registry size drift is distinct from a stable oversized checkpoint", t => {
  const { checkout, file, write } = fixture(t);
  write("CREATE TABLE history(payload BLOB)");
  const stat = fs.lstatSync;
  let samples = 0;
  const mock = t.mock.method(fs, "lstatSync", ((path: fs.PathLike, options?: fs.StatOptions) => {
    const result = stat(path, options);
    if (path === file && ++samples === 2) fs.appendFileSync(file, "growth");
    return result;
  }) as typeof stat);
  syncBuiltinESMExports();
  try {
    assert.deepEqual(observeWorktreeRegistry(checkout, undefined, true), { kind: "unproven", reason: "registry-unstable" });
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  fs.truncateSync(file, 256 * 1024 * 1024 + 1);
  assert.deepEqual(observeWorktreeRegistry(checkout, undefined, true), { kind: "unproven", reason: "registry-over-limit" });
});

test("checkpoint sees the full roster and fresh owners beyond the display cap in every column", t => {
  const { root, nested, observe, write } = fixture(t);
  const db = getDb();
  const add = db.prepare(insert);
  for (let i = 0; i < 300; i++) add.run("d-" + i, "running", root, null);
  closeDb();
  const clear = observe();
  assert.equal(clear.kind, "clear");
  assert.equal(clear.owners.length, 300);
  for (const column of ["repo", "worktree_root", "treehouse_path"]) {
    write(`INSERT INTO deployments(deployment_id,team,status,${column}) VALUES ('hidden','builder','running',?)`, nested);
    const busy = observe();
    assert.equal(busy.kind, "busy");
    assert.equal(busy.owners.length, 301);
    assert.deepEqual(busy.owners.find(o => o.deployId === "hidden")?.paths, [nested]);
    write("DELETE FROM deployments WHERE deployment_id='hidden'");
  }
});

test("physical aliases, removed descendants, lexical links out and sibling boundaries", t => {
  const { root, checkout, nested, write, observe } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(checkout, alias);
  symlinkSync(root, join(nested, "out"));
  write(insert, "d-1", "running", checkout + "-other", null);
  assert.equal(observe().kind, "clear");
  for (const path of [alias, join(alias, "sub", "removed"), join(nested, "out")]) {
    write("UPDATE deployments SET repo=?", path);
    assert.equal(observe().kind, "busy");
  }
});

test("terminal PID remains busy on a live or reused PID and unknown on missing visibility", async t => {
  const { nested, write, observe } = fixture(t);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { cwd: nested });
  const done = once(child, "exit");
  try {
    await once(child, "spawn");
    write(insert, "old", "success", nested, child.pid);
    assert.equal(observe().kind, "busy");
    assert.deepEqual(observe(() => { throw Error("denied"); }), { kind: "unproven", reason: "pid-unknown" });
  } finally {
    child.stdin.end();
    await done;
  }
  assert.equal(observe(() => undefined).kind, "unproven");
  write("UPDATE deployments SET pid=?", process.pid);
  assert.equal(observe().kind, "busy");
});

test("missing, malformed and partial rosters cannot establish clearance", t => {
  const { checkout, write, observe } = fixture(t);
  assert.deepEqual(observe(), { kind: "unproven", reason: "registry-missing" });
  write(insert, "d-1", "failed", checkout, "invalid");
  assert.equal(observe().kind, "unproven");
  write("UPDATE deployments SET pid=NULL, treehouse_path='relative'");
  assert.equal(observe().kind, "unproven");
  write("UPDATE deployments SET status='running', repo=NULL, treehouse_path=NULL");
  assert.equal(observe().kind, "unproven");
  write("DELETE FROM deployments");
  write("INSERT INTO registry_events(deployment_id,team,event,timestamp) VALUES ('missing','builder','started','now')");
  assert.equal(observe().kind, "unproven");
  write("DELETE FROM registry_events");
  write("ALTER TABLE deployments DROP COLUMN treehouse_path");
  assert.equal(observe().kind, "unproven");
});

test("only completed history before boot can be retired from manual ownership checks", t => {
  const { checkout, nested, observe, write } = fixture(t);
  const old = "2001-01-01T01:00:00+0700";
  const finish = "2001-01-01T01:03:00+07:00";
  const manual = () => observeWorktreeRegistry(checkout, () => true, true);
  for (const [id, status, repo] of [["missing-path", "success", null], ["legacy", "killed", "legacy-repo"], ["prior", "cancelled", null], ["closed", "dead", null]]) {
    write("INSERT INTO deployments(deployment_id,team,status,started_at,completed_at,repo,pid) VALUES (?, 'builder', ?, ?, ?, ?, ?)",
      id, status, old, finish, repo, process.pid);
  }
  assert.equal(manual().kind, "clear");
  assert.equal(observe().kind, "unproven");
  write("UPDATE deployments SET status='running' WHERE deployment_id='legacy'");
  assert.equal(manual().kind, "unproven");
  write("UPDATE deployments SET status='success',completed_at=? WHERE deployment_id='legacy'", new Date().toISOString());
  assert.equal(manual().kind, "unproven");
  write("UPDATE deployments SET completed_at=? WHERE deployment_id='legacy'", finish);
  write("UPDATE deployments SET treehouse_lease_id='held' WHERE deployment_id='legacy'");
  assert.equal(manual().kind, "unproven");
  write("UPDATE deployments SET treehouse_lease_id=NULL WHERE deployment_id='legacy'");
  write("INSERT INTO registry_events(deployment_id,team,event,timestamp) VALUES ('legacy','builder','started',?)", new Date().toISOString());
  assert.equal(manual().kind, "unproven");
  write("UPDATE registry_events SET timestamp=? WHERE deployment_id='legacy'", old);
  assert.equal(manual().kind, "clear");
  write(insert, "busy", "running", nested, null);
  assert.equal(manual().kind, "busy");
  write("UPDATE deployments SET status='success',pid=? WHERE deployment_id='busy'", process.pid);
  assert.equal(manual().kind, "busy");
  assert.equal(observeWorktreeRegistry(checkout, () => undefined, true).kind, "unproven");
});

test("manual ownership rejects missing live starts even alongside terminal orphan history", t => {
  const { checkout, observe, write } = fixture(t);
  const event = (name: string, status: string | null, time: string) => write(
    "INSERT INTO registry_events(deployment_id,team,event,status,timestamp) VALUES ('old','builder',?,?,?)", name, status, time);
  const manual = () => observeWorktreeRegistry(checkout, () => false, true);
  event("started", null, "2001-01-01T00:00:00Z");
  assert.equal(manual().kind, "unproven");
  event("completed", "failed", "2001-01-01T00:01:00Z");
  event("completed", "success", "2001-01-01T00:02:00Z");
  assert.equal(manual().kind, "clear");
  assert.equal(observe().kind, "unproven");
  write("UPDATE registry_events SET worktree_root=? WHERE event='started'", checkout);
  assert.equal(manual().kind, "unproven");
  write("UPDATE registry_events SET worktree_root=NULL WHERE event='started'");
  event("pid", null, "2001-01-01T00:02:10Z");
  assert.equal(manual().kind, "unproven");
  event("started", null, "2001-01-01T00:03:00Z");
  assert.equal(manual().kind, "unproven");
  event("completed", "success", new Date().toISOString());
  assert.equal(manual().kind, "unproven");
});

test("an older registry is refused without migrating or repairing the schema", t => {
  const { write, observe } = fixture(t);
  write("UPDATE _meta SET value='0' WHERE key='schema_version'");
  assert.deepEqual(observe(), { kind: "unproven", reason: "registry-unsafe" });
});

test("refuses live WAL before SQLite opens it, both before and after a committed owner", t => {
  const { checkout, file, write, observe } = fixture(t);
  write(insert, "outside", "running", checkout + "-other", null);
  const checkpoint = readFileSync(file);
  const db = getDb();
  db.pragma("wal_autocheckpoint = 0");
  const unsupported = { kind: "unproven", reason: "live-wal-unsupported" };
  assert.deepEqual(observe(), unsupported);
  db.prepare(insert).run("hidden", "running", checkout, null);
  assert.deepEqual(readFileSync(file), checkpoint);
  assert.equal(db.prepare("SELECT count(*) FROM deployments").pluck().get(), 2);
  assert.deepEqual(observe(), unsupported);
  const copy = file + ".copy";
  copyFileSync(file, copy);
  copyFileSync(file + "-wal", copy + "-wal");
  process.env.PA_REGISTRY_DB = copy;
  assert.deepEqual(observe(), unsupported);
  writeFileSync(copy + "-shm", "truncated");
  assert.deepEqual(observe(), unsupported);
  process.env.PA_REGISTRY_DB = file;
  closeDb();
  assert.equal(observe().kind, "busy");
  writeFileSync(file + "-shm", "stale");
  assert.equal(observe().kind, "unproven");
});
