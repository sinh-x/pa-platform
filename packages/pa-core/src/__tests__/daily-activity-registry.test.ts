import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ActivityBudget, ACTIVITY_LIMITS } from "../daily-activity/budget.js";
import { resolveLocalDay, type LocalDay } from "../daily-activity/local-day.js";
import { readRegistryDay, type RegistryDayRead } from "../daily-activity/registry-read.js";
import { closeDb, getDb } from "../registry/index.js";
import { activityFixture, ZONE } from "./daily-activity-fixture.js";

const NOW = new Date("2026-12-23T03:00:00Z");
const INSIDE = "2026-12-22T03:00:00.000Z";
const resolved = resolveLocalDay({ date: "2026-12-22", timezone: ZONE, now: NOW });
assert.ok(resolved.ok);
const DAY: LocalDay = resolved.day;
const read = (budget = new ActivityBudget(), stage?: Parameters<typeof readRegistryDay>[2]) => readRegistryDay(DAY, budget, stage);
const ids = (result: RegistryDayRead) => result.deployments.map(row => row.deployment_id);

const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");
const CONNECT = `const db = new (require(${JSON.stringify(sqlite)}))(process.argv[1], { timeout: 5000 });`;
/** Another process with the registry open. It runs `body`, reports ready, then waits. */
async function otherProcess(t: TestContext, registry: string, body: string): Promise<{ child: ChildProcess; stop(): Promise<void> }> {
  const child = spawn(process.execPath, ["-e", `${CONNECT}${body}; console.log("ready"); process.stdin.on("end", () => { db.close(); process.exit(0); }).resume();`, registry], { stdio: ["pipe", "pipe", "inherit"] });
  const stop = async () => { if (child.exitCode === null) { const exit = once(child, "exit"); child.stdin!.end(); await exit; } };
  t.after(stop);
  await once(child.stdout!, "data");
  return { child, stop };
}
const insertRun = (id: string) => `db.transaction(() => {
  db.prepare("INSERT INTO deployments (deployment_id, team, status, started_at) VALUES (?, 'builder', 'running', ?)").run(${id}, "${INSIDE}");
  db.prepare("INSERT INTO registry_events (deployment_id, team, event, timestamp) VALUES (?, 'builder', 'started', ?)").run(${id}, "${INSIDE}");
})()`;

/** Only for a registry this process does not have open. Closing any descriptor
 * for the file would drop this process's own SQLite locks on it. */
function files(registry: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dirname(registry)).sort().map(name => {
    const path = join(dirname(registry), name), stat = statSync(path);
    return [name, `${stat.dev}:${stat.ino}:${stat.size}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  }));
}
/** The index may receive SQLite's own bookkeeping. Nothing else may change. */
function withoutIndex(state: Record<string, string>) {
  return { names: Object.keys(state), content: Object.entries(state).filter(([name]) => !name.endsWith("-shm")) };
}
/** Pad with a few large values in a column that the reader never selects. */
function pad(megabytes: number) {
  const insert = getDb().prepare("INSERT INTO registry_events (deployment_id, team, event, timestamp, primer) VALUES ('d-0000ff', 'builder', 'updated', '2026-01-01T00:00:00Z', ?)");
  for (let written = 0; written < megabytes; written += 10) insert.run("x".repeat(10 * 1024 * 1024));
}
function assertGap(result: RegistryDayRead, reason: string) {
  assert.equal(result.coverage.state, "unavailable");
  assert.deepEqual(result.coverage.reasons, [reason]);
  assert.deepEqual([result.deployments, result.events], [[], []]);
}

test("a registry over 64 MiB is read idle and live without changing the database or log", async t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  pad(70);
  closeDb();
  assert.ok(statSync(fixture.registry).size > 64 * 1024 * 1024);

  const idle = files(fixture.registry);
  assert.deepEqual(Object.keys(idle), ["registry.db"]);
  const budget = new ActivityBudget();
  const first = read(budget);
  assert.equal(first.coverage.state, "complete");
  assert.deepEqual(ids(first), ["d-aaaaaa"]);
  assert.deepEqual(files(fixture.registry), idle);
  assert.equal(budget.used.bytes, statSync(fixture.registry).size, "the image is charged once");

  // This run exists only in the log. The database file does not have it yet.
  await otherProcess(t, fixture.registry, `db.pragma("wal_autocheckpoint = 0"); ${insertRun("'d-bbbbbb'")}`);
  assert.equal(readFileSync(fixture.registry).includes("d-bbbbbb"), false);
  const live = files(fixture.registry);
  assert.deepEqual(Object.keys(live), ["registry.db", "registry.db-shm", "registry.db-wal"]);
  const second = read();
  assert.equal(second.coverage.state, "complete");
  assert.deepEqual(ids(second), ["d-aaaaaa", "d-bbbbbb"]);
  assert.deepEqual(withoutIndex(files(fixture.registry)), withoutIndex(live));
});

test("reads stay coherent while another process commits and checkpoints", async t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  pad(70);
  closeDb();
  // Each transaction writes a run and its event. A torn read would see one without the other.
  await otherProcess(t, fixture.registry, `
    let next = 0;
    db.pragma("wal_autocheckpoint = 20");
    const add = () => { const id = "w-" + String(next++).padStart(6, "0"); ${insertRun("id")}; };
    add(); setInterval(add, 1)`);
  let previous = 0;
  for (let round = 0; round < 15; round += 1) {
    const result = read();
    assert.equal(result.coverage.state, "complete", result.coverage.reasons.join());
    assert.deepEqual(result.events.map(row => row.deployment_id).sort(), ids(result));
    assert.ok(result.deployments.length > previous, "each read sees newer commits");
    previous = result.deployments.length;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test("a process that already has the registry open can read it", t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  assert.deepEqual(ids(read()), ["d-aaaaaa"]);
  // The reader must not have dropped or blocked this process's own connection.
  fixture.event("d-bbbbbb", "started", INSIDE);
  assert.deepEqual(ids(read()), ["d-aaaaaa", "d-bbbbbb"]);
});

test("a log without its index is a gap and nothing is created", async t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  closeDb();
  await otherProcess(t, fixture.registry, insertRun("'d-bbbbbb'"));
  const index = `${fixture.registry}-shm`;
  renameSync(index, join(fixture.root, "kept"));
  const before = files(fixture.registry);
  assertGap(read(), "registry-index-missing");
  assert.deepEqual(files(fixture.registry), before);
  renameSync(join(fixture.root, "kept"), index);

  // The index disappears after the first check instead.
  assertGap(read(undefined, stage => { if (stage === "inspected") renameSync(index, join(fixture.root, "kept")); }), "registry-index-missing");
  assert.equal(existsSync(index), false);
  renameSync(join(fixture.root, "kept"), index);
});

test("the last writer closing during the read never makes the reader create files", async t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  closeDb();
  const lastWriter = (body: string) => {
    const result = spawnSync(process.execPath, ["-e", `${CONNECT}${body}; db.close();`, fixture.registry], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  // Closing before the pin deletes both files. The reader reports a gap and creates neither.
  const writer = new (createRequire(import.meta.url)(sqlite))(fixture.registry);
  writer.exec("UPDATE deployments SET team = 'builder'");
  assert.ok(existsSync(`${fixture.registry}-wal`));
  assertGap(read(undefined, stage => { if (stage === "inspected") writer.close(); }), "registry-unstable");
  assert.deepEqual(readdirSync(dirname(fixture.registry)), ["registry.db"]);

  // Closing after the pin cannot delete them, so the open finds what was checked.
  const other = await otherProcess(t, fixture.registry, "db.exec(\"UPDATE deployments SET team = 'builder'\")");
  const before = files(fixture.registry);
  const result = read(undefined, stage => {
    if (stage !== "pinned") return;
    // Leave this commit in the log, then close every writer.
    lastWriter(`db.pragma("wal_autocheckpoint = 0"); ${insertRun("'d-bbbbbb'")}`);
    process.kill(other.child.pid!, "SIGKILL");
    lastWriter("db.prepare('SELECT count(*) FROM deployments').get()");
  });
  assert.equal(result.coverage.state, "complete", result.coverage.reasons.join());
  assert.deepEqual(ids(result), ["d-aaaaaa", "d-bbbbbb"]);
  assert.deepEqual(Object.keys(files(fixture.registry)), Object.keys(before));
});

test("files replaced during the read are a gap, not complete data", t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  const replace = (path: string) => { copyFileSync(path, `${path}.new`); renameSync(`${path}.new`, path); };
  for (const suffix of ["", "-wal", "-shm"]) {
    assertGap(read(undefined, stage => { if (stage === "read") replace(`${fixture.registry}${suffix}`); }), "registry-unstable");
    closeDb();
    rmSync(`${fixture.registry}-wal`, { force: true }); rmSync(`${fixture.registry}-shm`, { force: true });
    getDb().exec("UPDATE deployments SET team = 'builder'");
  }
  closeDb();
  assert.equal(existsSync(`${fixture.registry}-wal`), false);
  assertGap(read(undefined, stage => { if (stage === "read") replace(fixture.registry); }), "registry-unstable");
  // A writer that starts after the idle image was taken has newer data.
  assertGap(read(undefined, stage => { if (stage === "read") fixture.event("d-bbbbbb", "started", INSIDE); }), "registry-unstable");
  closeDb();
  writeFileSync(`${fixture.registry}-journal`, "unfinished");
  assertGap(read(), "registry-unstable");
});

test("missing, linked and damaged registries are refused", t => {
  const fixture = activityFixture(t);
  assertGap(read(), "registry-missing");
  assert.deepEqual(readdirSync(dirname(fixture.registry)), []);
  fixture.event("d-aaaaaa", "started", INSIDE);
  closeDb();
  chmodSync(fixture.registry, 0o000);
  if (process.getuid?.() !== 0) assertGap(read(), "registry-unreadable");
  chmodSync(fixture.registry, 0o600);
  const real = join(fixture.root, "elsewhere.db");
  linkSync(fixture.registry, real);
  assertGap(read(), "registry-unsafe");
  rmSync(fixture.registry);
  symlinkSync(real, fixture.registry);
  assertGap(read(), "registry-unsafe");
  assert.ok(lstatSync(fixture.registry).isSymbolicLink());
  rmSync(fixture.registry);
  writeFileSync(fixture.registry, "not a database".repeat(20));
  assertGap(read(), "registry-unreadable");
  writeFileSync(fixture.registry, "");
  assertGap(read(), "registry-unreadable");
});

test("each limit gives an explicit gap, and retries share one budget", t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE, { objective: "o".repeat(500) });
  const small = (limits: Partial<{ collectionMs: number; inputBytes: number; records: number }>, clock?: () => number) =>
    new ActivityBudget({ collectionMs: 1e6, inputBytes: 1e9, records: 1e6, ...limits }, clock);
  assertGap(read(small({ inputBytes: 400 })), "budget-bytes");
  assertGap(read(small({ records: 2 })), "budget-records");
  let now = 0;
  assertGap(read(small({ collectionMs: 50 }, () => now += 20)), "budget-time");

  closeDb();
  const size = statSync(fixture.registry).size;
  assertGap(read(small({ inputBytes: size - 1 })), "budget-bytes");
  const shared = small({ inputBytes: size * 2 });
  assert.equal(read(shared).coverage.state, "complete");
  assert.equal(read(shared).coverage.state, "complete");
  assertGap(read(shared), "budget-bytes");
});

test("an idle registry over the image limit is refused before it is loaded", t => {
  const fixture = activityFixture(t);
  fixture.event("d-aaaaaa", "started", INSIDE);
  closeDb();
  // Sparse, so the test needs no disk space.
  spawnSync("truncate", ["-s", String(ACTIVITY_LIMITS.registryImageBytes + 4096), fixture.registry]);
  assert.ok(statSync(fixture.registry).size > ACTIVITY_LIMITS.registryImageBytes);
  const budget = new ActivityBudget();
  assertGap(read(budget), "registry-over-limit");
  assert.equal(budget.used.bytes, 0);
});

test("runs that ended long ago cost nothing", t => {
  const fixture = activityFixture(t);
  fixture.event("d-000001", "started", "2026-12-20T03:00:00Z");
  getDb().exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
    INSERT INTO deployments (deployment_id, team, status, started_at, completed_at) SELECT printf('d-1%05d', i), 'builder', 'success', '2026-06-01T00:00:00Z', '2026-06-01T01:00:00Z' FROM n`);
  const budget = new ActivityBudget(), result = read(budget);
  assert.deepEqual([result.coverage.state, ids(result)], ["complete", ["d-000001"]]);
  assert.ok(budget.used.records < 10, String(budget.used.records));
});

test("runs are selected by evidence, not only by their start date", t => {
  const fixture = activityFixture(t);
  const before = "2026-12-20T03:00:00Z", after = "2026-12-23T01:00:00Z";
  fixture.event("d-000001", "started", before); // still open
  fixture.event("d-000002", "started", before); fixture.event("d-000002", "completed", INSIDE, { status: "success", exit_code: 0 });
  fixture.event("d-000003", "started", before); fixture.event("d-000003", "completed", after, { status: "success", exit_code: 0 });
  fixture.event("d-000004", "started", before); fixture.event("d-000004", "completed", before, { status: "success", exit_code: 0 });
  fixture.event("d-000005", "started", before); fixture.event("d-000005", "completed", before, { status: "success", exit_code: 0 });
  // The same instant as INSIDE, stored with an offset that changes its date text.
  fixture.event("d-000005", "amended", "2026-12-21T22:30:00-05:00", { note: "later" });
  fixture.event("d-000006", "started", after);
  const result = read();
  assert.equal(result.coverage.state, "complete");
  assert.deepEqual(ids(result), ["d-000001", "d-000002", "d-000003", "d-000005"]);
  assert.deepEqual(result.events.filter(row => row.deployment_id === "d-000005").map(row => row.event), ["started", "completed", "amended"]);
  assert.equal("primer" in result.events[0]!, false);

  // Without an offset, the time depends on the machine that reads it. It is a gap, not a time.
  // PA writes every time in UTC, so only a foreign writer can leave one like this.
  fixture.event("d-000004", "amended", INSIDE, { note: "later" });
  getDb().exec("UPDATE registry_events SET timestamp = '2026-12-22T10:30:00' WHERE deployment_id = 'd-000004' AND event = 'amended'");
  const unclear = read();
  assert.deepEqual([ids(unclear), unclear.coverage.reasons], [ids(result), ["event-time-missing"]]);
  getDb().exec("DELETE FROM registry_events WHERE timestamp = '2026-12-22T10:30:00'");
  assert.equal(read().coverage.state, "complete");

  getDb().exec("UPDATE deployments SET started_at = 'unknown' WHERE deployment_id = 'd-000001'");
  const undated = read();
  assert.deepEqual([undated.coverage.state, undated.coverage.reasons], ["partial", ["event-time-missing"]]);
  assert.ok(ids(undated).includes("d-000001"));
});
