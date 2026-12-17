import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { appendRegistryEvent, closeDb, getDb } from "../registry/index.js";
import { CONTEXT_REGISTRY_TTL_MS, openDisplayCache } from "../context/display-cache.js";
import { observeDisplayContext } from "../context/display-context.js";
import { renderClaudeStatusLine } from "../context/statusline.js";
import { runContextCommand } from "../cli/commands/context.js";
import { deploymentTaskSnapshotPath, writeDeploymentTaskSnapshot } from "../deploy/task-snapshot.js";

const id = "d-400001", start = "2026-12-12T08:00:00.000Z";
const builtStatus = new URL("../../dist/context/statusline.js", import.meta.url).href;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-display-")));
  const cwd = join(root, "repo"), dir = join(root, "deployments", id);
  const env = { PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_PLATFORM_CONFIG: root,
    PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: dir, PA_CONTEXT_STARTED_AT: start, PA_TEAM: "analyst", PA_MODE: "analyze",
    PA_REPO_ROOT: cwd, PA_WORKTREE_ROOT: cwd, PA_PROVIDER: "deepseek", PA_MODEL: "deepseek-flash", PA_THINKING: "max", PA_TRACK_ONLY: "", NO_COLOR: "1" };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  closeDb();
  t.after(() => { closeDb(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(cwd); mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "config.yaml"), `repos:\n  example:\n    path: ${cwd}\n    prefix: EX\n`);
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  git("init", "--initial-branch=develop");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial");
  appendRegistryEvent({ deployment_id: id, team: "analyst", mode: "analyze", event: "started", timestamp: start,
    repo: cwd, repo_root: cwd, worktree_root: cwd, ticket_id: "EX-1", objective: "read-only display objective" });
  const cache = join(dir, "context-cache.json");
  const read = () => JSON.parse(readFileSync(cache, "utf8"));
  const write = (data: unknown) => writeFileSync(cache, JSON.stringify(data), { mode: 0o600 });
  const expire = () => {
    const { readAt, attemptedAt, ...rest } = read();
    write({ ...rest, readAt: readAt - CONTEXT_REGISTRY_TTL_MS, attemptedAt: attemptedAt - CONTEXT_REGISTRY_TTL_MS });
  };
  const payload = (extra = {}) => JSON.stringify({ cwd, context_window: { used_percentage: 20 }, ...extra });
  const render = (extra?: object) => renderClaudeStatusLine(Readable.from([payload(extra)]), { env });
  const builtin = (extra = {}, preload = "") => spawnSync(process.execPath, ["--input-type=module", "-e", `${preload}\nconst {renderClaudeStatusLine} = await import(${JSON.stringify(builtStatus)}); console.log(await renderClaudeStatusLine(process.stdin));`],
    { input: payload(extra), cwd, encoding: "utf8", timeout: 3_000 });
  return { root, cwd, dir, env, git, cache, read, write, expire, render, builtin };
}

test("Claude status command keeps signed Git totals inside the host's COLUMNS margin", async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, "config.yaml"), `repos:\n  example:\n    path: ${f.cwd}\n    prefix: EX\n    developBranch: develop\n`);
  f.git("switch", "-c", "feature/x");
  writeFileSync(join(f.cwd, "edit"), "one\ntwo\n");
  f.git("add", "edit");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "two lines");
  writeFileSync(join(f.cwd, "edit"), "one\nthree\n");
  const payload = JSON.stringify({ cwd: f.cwd, model: { display_name: "Opus" }, effort: { level: "high" } });
  for (const columns of [120, 56]) {
    const value = await renderClaudeStatusLine(Readable.from([payload]), { env: { ...f.env, COLUMNS: String(columns) } });
    assert.ok(value.split("\n").every(row => row.length <= columns - 4), value);
    assert.match(value, /C 1f \+2 -0|C1\+2-0/);
    assert.match(value, /L 1f \+1 -1|L1\+1-1/);
    assert.match(value, /EX-1/);
  }
});

test("fresh cache skips the registry import, keeps static identity, and refreshes Git and task counts", async t => {
  const f = fixture(t);
  writeFileSync(join(f.cwd, "dirty"), "fixture");
  // PAP-456: no configured base, so comparison is off; a missing task file is unavailable, never 0/0.
  assert.equal(await f.render({ model: { display_name: "Opus" }, effort: { level: "high" } }),
    `Opus high · ${f.cwd} · develop · comparison off · ctx 20%\nanalyst/analyze · ${id} · EX-1 · Tasks unavailable · L 1u`);
  assert.equal(statSync(f.cache).mode & 0o777, 0o600);
  const saved = f.read();
  assert.equal(saved.projection.startedAt, start);
  assert.equal(saved.projection.location.root, f.cwd);
  assert.equal(saved.projection.objective, "read-only display objective");
  assert.equal(saved.projection.status, "running");
  let imports = 0;
  const record = await observeDisplayContext(id, f.env, performance.now() + 500, undefined, { loadReader: async () => { imports++; throw new Error(); } });
  assert.equal(record?.projection.ticket, "EX-1");
  assert.equal(imports, 0);
  const registry = `${f.env.PA_REGISTRY_DB}.missing`;
  // A changed registry locator must not reuse a cache from another registry.
  process.env.PA_REGISTRY_DB = registry;
  assert.equal(openDisplayCache(id, f.env)?.read(Date.now()), undefined);
  process.env.PA_REGISTRY_DB = f.env.PA_REGISTRY_DB;
  f.git("switch", "-c", "feature/x");
  writeDeploymentTaskSnapshot(deploymentTaskSnapshotPath(f.dir), { schemaVersion: 1, deploymentId: id,
    updatedAt: start, nextId: 2, tasks: [{ id: 1, order: 1, status: "in_progress", text: "Read current Git", dependencies: [] }] });
  // A launch default is not proof of the live model or effort (PAP-456 R7).
  assert.match(await f.render(), /^model \? effort \? · .* · feature\/x · comparison off · ctx 20%\n.* · 0\/1 · #1 Read current Git · L 1u$/);
  assert.match(await f.render({ effort: { level: "medium" } }), /^model \? medium · /);
  assert.deepEqual(f.read(), saved);
  assert.doesNotMatch(await f.render(), /deepseek|max/);
});

test("TTL failure keeps the last verified ticket and timestamp, retries once per TTL, and recovers", async t => {
  const f = fixture(t);
  assert.match(await f.render(), / · EX-1 · /);
  f.expire();
  const expired = f.read();
  let imports = 0;
  const failure = { loadReader: async () => { imports++; throw new Error("fixture"); } };
  const observe = () => observeDisplayContext(id, f.env, performance.now() + 500, undefined, failure);
  const result = await observe();
  assert.equal(result?.readAt, expired.readAt);
  assert.ok(result!.attemptedAt > expired.attemptedAt);
  assert.match(await f.render(), / · EX-1~ · /);
  assert.equal((await observe())?.readAt, expired.readAt);
  assert.equal(imports, 1);
  getDb().prepare("UPDATE deployments SET ticket_id = NULL WHERE deployment_id = ?").run(id);
  f.expire();
  assert.match(await f.render(), / · <> · /);
  f.expire();
  await observe();
  assert.match(await f.render(), / · <>~ · /);
});

test("rejects wrong deployment/start, public, corrupt and oversized cache files; dead writers are reaped", async t => {
  const f = fixture(t);
  await f.render();
  const valid = f.read();
  for (const damaged of [
    () => f.write({ ...valid, id: "d-400002" }),
    () => f.write({ ...valid, projection: { ...valid.projection, startedAt: "2026-12-11T08:00:00.000Z" } }),
    () => f.write({ ...valid, projection: { ...valid.projection, location: { ...valid.projection.location, root: f.root } } }),
    () => writeFileSync(f.cache, "{partial"),
    () => writeFileSync(f.cache, "x".repeat(16 * 1024 + 1)),
    () => { rmSync(f.cache); writeFileSync(f.cache, JSON.stringify(valid), { mode: 0o644 }); },
  ]) {
    damaged();
    assert.equal(openDisplayCache(id, f.env)?.read(Date.now()), undefined);
    assert.match(await f.render(), / · EX-1 · /);
    assert.equal(f.read().id, id);
    assert.equal(f.read().projection.startedAt, start);
    assert.equal(statSync(f.cache).mode & 0o777, 0o600);
  }
  const name = (pid: number) => join(f.dir, `.context-cache.${pid}.11111111-1111-1111-1111-111111111111.tmp`);
  const live = name(process.pid);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { writeFileSync } from 'node:fs';
    const file = ${JSON.stringify(f.dir)} + '/.context-cache.' + process.pid + '.11111111-1111-1111-1111-111111111111.tmp';
    writeFileSync(file, '{partial', { mode: 0o600 }); console.log('written'); setInterval(() => {}, 1000);
  `]);
  const closed = new Promise(resolve => child.once("close", resolve));
  await new Promise<void>(resolve => child.stdout!.once("data", () => resolve()));
  child.kill("SIGKILL");
  await closed;
  writeFileSync(live, "retained", { mode: 0o600 });
  assert.deepEqual(f.read().projection, valid.projection);
  assert.match(await f.render(), / · EX-1 · /);
  assert.equal(existsSync(name(child.pid!)), false);
  assert.equal(existsSync(live), true);
});

test("a first read without registry evidence still renders launch identity and exits zero", t => {
  const f = fixture(t);
  process.env.PA_REGISTRY_DB = join(f.root, "absent.db");
  const result = f.builtin({ model: { display_name: "Opus" } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trimEnd().split("\n").length, 2);
  assert.match(result.stdout.split("\n")[1] ?? "", new RegExp(`^analyst/analyze · ${id} · ticket \\? · `));
  assert.equal(existsSync(f.cache), false);
});

test("an exclusive SQLite writer leaves the status line readable and the cached ticket stale", async t => {
  const f = fixture(t);
  await f.render();
  f.expire();
  const readAt = f.read().readAt;
  closeDb();
  const binding = import.meta.resolve("better-sqlite3");
  const writer = spawn(process.execPath, ["--input-type=module", "-e", `
    import Database from ${JSON.stringify(binding)};
    const db = new Database(process.env.PA_REGISTRY_DB);
    db.pragma('locking_mode = EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE; UPDATE deployments SET ticket_id = NULL');
    console.log('locked'); setInterval(() => {}, 1000);
  `]);
  const closed = new Promise(resolve => writer.once("close", resolve));
  try {
    await Promise.race([new Promise(resolve => writer.stdout!.once("data", resolve)), closed.then(() => assert.fail("lock writer exited before readiness"))]);
    const started = performance.now();
    const result = f.builtin();
    const elapsed = performance.now() - started;
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, / · EX-1~ · /);
    assert.equal(f.read().readAt, readAt);
    t.diagnostic(`exclusive SQLite writer render: ${Math.round(elapsed)} ms (includes Node startup)`);
  } finally { writer.kill("SIGKILL"); await closed; }
});

test("ticket view re-verifies live rather than treating a display projection as current", async t => {
  const f = fixture(t);
  await f.render();
  getDb().prepare("UPDATE deployments SET ticket_id = NULL WHERE deployment_id = ?").run(id);
  const out: string[] = [];
  assert.equal(await runContextCommand(["--view", "ticket"], { stdout: s => out.push(s), stderr: assert.fail }), 0);
  assert.match(out.join("\n"), /No associated ticket/);
  assert.match(await f.render(), / · EX-1 · /);
});

test("built statusline spawns Git only, and the reader graph excludes broad owners", t => {
  const f = fixture(t);
  const spy = `
    const cp = await import('node:child_process');
    const original = cp.default.execFile;
    cp.default.execFile = (file, ...args) => {
      if (file !== 'git') throw new Error('unexpected subprocess');
      console.error('git call'); return original(file, ...args);
    };
    (await import('node:module')).syncBuiltinESMExports();`;
  for (let i = 0; i < 2; i++) {
    const result = f.builtin({}, spy);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, / · EX-1 · /);
    // PAP-456 replaces the single Git command with bounded read-only Git reads.
    const calls = result.stderr.trim().split("\n");
    assert.ok(calls.length >= 1 && calls.every(line => line === "git call"), result.stderr);
  }
  const url = new URL("../../dist/context-reader.js", import.meta.url).href;
  const trace = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`],
    { env: { ...process.env, NODE_DEBUG: "esm" }, encoding: "utf8" });
  assert.equal(trace.status, 0, trace.stderr);
  assert.match(trace.stderr, /readonly-context\.js/);
  assert.doesNotMatch(trace.stderr, /(?:registry\/index|tickets\/store)\.js/);
});

test("context JSON keeps the original task fields while plain views show timing", async t => {
  const f = fixture(t);
  const row = { id: 1, order: 1, status: "in_progress" as const, text: "Read current Git", dependencies: [] };
  writeDeploymentTaskSnapshot(deploymentTaskSnapshotPath(f.dir), { schemaVersion: 1, deploymentId: id,
    updatedAt: start, nextId: 2, tasks: [{ ...row, startedAt: start, estimateSeconds: 90 }] });
  const out: string[] = [];
  assert.equal(await runContextCommand(["--json"], { stdout: s => out.push(s), stderr: assert.fail }), 0);
  assert.deepEqual(JSON.parse(out.join("")).todo, { tasks: [row], total: 1, completed: 0, active: row });
  assert.match(await f.render(), /Read current Git · .* \/ est 1m 30s/);
});

test("external Pi context freezes the published interval even without a session pointer", async t => {
  const f = fixture(t);
  getDb().prepare("UPDATE deployments SET runtime = 'pi' WHERE deployment_id = ?").run(id);
  writeDeploymentTaskSnapshot(deploymentTaskSnapshotPath(f.dir), { schemaVersion: 1, deploymentId: id,
    updatedAt: "2026-12-12T08:02:00.000Z", nextId: 2, tasks: [
      { id: 1, order: 1, status: "in_progress", text: "Work", dependencies: [], startedAt: start },
    ] });
  const out: string[] = [];
  assert.equal(await runContextCommand(["--deployment", id], { stdout: s => out.push(s), stderr: assert.fail }), 0);
  assert.match(out.join(""), /Last saved 2026-12-12 08:02 UTC · age \S.* · session branch unverified[\s\S]*saved 2m/);
  assert.doesNotMatch(out.join(""), /· running|actual 2m/);
  assert.doesNotMatch(await f.render(), /#1 Work|#1:Work/);
});
