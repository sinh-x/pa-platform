// PAP-470 V1: the list reader and the merge rules, with real files and a controlled clock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { emptyClaudeTasks, mergeClaudeTasks, savedClaudeTasks } from "../../../pa-core/src/deploy/claude-task-list.js";
import { deploymentTaskDurationMs, formatDeploymentTaskSection } from "../../../pa-core/src/deploy/task-snapshot.js";
import { claudeTaskFolder, claudeTaskList, readTaskFolder } from "../task-list.js";

const LAUNCH = Date.parse("2026-12-29T01:00:00.000Z");
const iso = (seconds: number) => new Date(LAUNCH + seconds * 1000).toISOString();

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "claude-list-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "list");
  mkdirSync(dir);
  const rows = new Map<number, object>();
  const write = (id: number, body: string, seconds = 0) => {
    const path = join(dir, id + ".json");
    writeFileSync(path, body);
    const time = LAUNCH / 1000 + seconds + 0.0002; // Seconds are not exact in a float.
    utimesSync(path, time, time);
  };
  return {
    root, dir, write, read: () => readTaskFolder(dir),
    /** Change a task `seconds` after the launch. */
    put(seconds: number, id: number, fields: object = {}) {
      const row = { id: String(id), subject: "Task " + id, status: "pending", blocks: [], blockedBy: [], ...rows.get(id), ...fields };
      rows.set(id, row);
      write(id, JSON.stringify(row), seconds);
    },
    remove(...ids: number[]) { for (const id of ids) { rmSync(join(dir, id + ".json")); rows.delete(id); } },
  };
}

function trial(t: TestContext) {
  const list = folder(t);
  const at = (seconds: number, wall = seconds) => ({ start: LAUNCH + wall * 1000, end: LAUNCH + wall * 1000, steady: seconds * 1000 });
  let state = emptyClaudeTasks(at(0));
  const saved = () => savedClaudeTasks("d-abc123", "launch", state);
  return {
    ...list,
    /** One good look. `wall` differs when the computer's clock was changed. */
    async look(seconds: number, wall?: number) {
      const seen = await list.read();
      assert.equal(seen.state, "list");
      if (seen.state === "list") state = mergeClaudeTasks(state, seen.rows, at(seconds, wall));
      saved(); // Every state must be valid in the shared format.
      return state.tasks;
    },
    /** One look each second, as in a session. */
    async looks(from: number, to: number) { for (let s = from; s <= to; s++) await this.look(s); return state.tasks; },
    task(id: number) { return state.tasks.find(task => task.id === id)!; },
    text(clock = {}) { const { snapshot, lost } = saved(); return formatDeploymentTaskSection(snapshot, undefined, { asOf: iso(600), lost, ...clock }); },
    get lost() { return saved().lost; },
    get nextId() { return state.nextId; },
  };
}

test("a look between two others finds a rename, a new dependency and a close among equal titles", async t => {
  const f = trial(t);
  f.put(0.2, 1, { subject: "Same", status: "in_progress" });
  f.put(0.4, 2, { subject: "Same" });
  await f.look(1);
  const other = structuredClone(f.task(2));
  f.put(1.5, 1, { subject: "Renamed", status: "completed", blockedBy: ["2"] });
  await f.look(2);
  assert.deepEqual(f.task(1), { id: 1, order: 1, text: "Renamed", status: "completed", dependencies: [2],
    createdAt: iso(0.2), startedAt: iso(0.2), endedAt: iso(1.5) });
  assert.deepEqual(f.task(2), other);
});

test("a list that changes while it is read is never shown in a state it did not have", async t => {
  const f = folder(t);
  f.put(0, 1, { status: "in_progress" });
  for (let id = 2; id <= 12; id++) f.put(0, id);
  let stop = false;
  const pause = () => new Promise<void>(resolve => { setImmediate(resolve); });
  // The true list never has both tasks active.
  const writer = (async () => {
    for (let n = 1; !stop; n++) {
      f.put(n, 1, { status: "completed" }); await pause();
      f.put(n, 2, { status: "in_progress" }); await pause();
      f.put(n, 2, { status: "pending" }); await pause();
      f.put(n, 1, { status: "in_progress" });
      await new Promise(resolve => setTimeout(resolve, n % 12));
    }
  })();
  let good = 0, moved = 0;
  // Enough good looks, however slow the computer is. The limit only ends a reader that never succeeds.
  const limit = performance.now() + 120_000;
  while (good < 40 && performance.now() < limit) {
    const look = await f.read();
    if (look.state !== "list") { moved++; continue; }
    good++;
    assert.equal(look.rows.length, 12);
    assert.ok(look.rows.filter(row => row.status === "in_progress").length <= 1, "both tasks active");
  }
  stop = true;
  await writer;
  assert.equal(good, 40, `${good} good looks, ${moved} without equal marks`);
  t.diagnostic(`${good} good looks, ${moved} without equal marks`);
});

test("a finished list stays after Claude Code removes its files, and a new task goes on counting", async t => {
  const f = trial(t);
  for (const id of [1, 2, 3]) f.put(0.5, id, { status: "in_progress" });
  await f.look(1);
  for (const id of [1, 2, 3]) f.put(id + 0.5, id, { status: "completed" });
  await f.looks(2, 8);
  const done = structuredClone([1, 2, 3].map(f.task));
  f.remove(1, 2, 3);
  await f.looks(9, 14);
  assert.deepEqual([1, 2, 3].map(f.task), done);
  assert.match(f.text(), /3\/3 completed/);
  f.put(14.5, 4);
  await f.looks(15, 18);
  assert.deepEqual([1, 2, 3].map(f.task), done);
  assert.match(f.text(), /3\/4 completed/);
  assert.equal(f.nextId, 5);
});

test("a number that was gone for two seconds is a new task, whatever its title", async t => {
  for (const [status, subject] of [["completed", "Task 1"], ["completed", "Other"], ["in_progress", "Task 1"]] as const) {
    const f = trial(t);
    f.put(0.5, 1, { status });
    f.put(0.5, 2);
    await f.looks(1, 3);
    f.remove(1);
    await f.looks(4, 6);
    assert.equal(f.task(1).status, status === "completed" ? "completed" : "cancelled");
    f.put(6.5, 1, { subject, status: "pending" });
    await f.look(7);
    assert.deepEqual(f.task(1), { id: 1, order: 1, text: subject, status: "pending", dependencies: [], createdAt: iso(6.5) });
  }
});

test("only an open task that is missing for two seconds is cancelled", async t => {
  const f = trial(t);
  f.put(0.5, 1, { status: "in_progress" });
  f.put(0.5, 2);
  await f.look(1);
  f.remove(1);
  await f.look(2);
  await f.look(3.9);
  assert.equal(f.task(1).status, "in_progress");
  await f.look(4);
  assert.equal(f.task(1).status, "cancelled");
  assert.equal(f.task(1).endedAt, iso(2));
  assert.equal(f.task(2).status, "pending");

  // The near miss: two looks within half a second, then it is back.
  const g = trial(t);
  g.put(0.5, 1, { status: "in_progress" });
  g.put(0.5, 2);
  await g.look(1);
  const kept = structuredClone(g.task(1));
  renameSync(join(g.dir, "1.json"), join(g.root, "away"));
  await g.look(1.5);
  await g.look(1.9);
  g.put(2.4, 1, { subject: "New title" });
  await g.look(2.5);
  assert.deepEqual(g.task(1), { ...kept, text: "New title" });
  // The short miss does not count towards a later one.
  g.remove(1);
  await g.look(4);
  await g.look(5.5);
  assert.equal(g.task(1).status, "in_progress");
});

test("a sub-task stays visible without its parent, and an unusable link is dropped alone", async t => {
  const f = trial(t);
  f.put(0.5, 1);
  f.put(0.5, 2, { metadata: { parentId: 1, estimateSeconds: 90 } });
  await f.look(1);
  assert.match(f.text(), /\n {4}○ #2 Task 2 · estimate 1m 30s/);
  f.remove(1);
  await f.looks(2, 5);
  assert.match(f.text(), /− #1 Task 1 · cancelled.*\n {4}○ #2 Task 2/);

  const g = trial(t);
  g.put(0.5, 1, { metadata: { estimateSeconds: "90" } });
  g.put(0.5, 2, { metadata: { estimateSeconds: 0 } });
  g.put(0.5, 3, { metadata: { estimateSeconds: 1.5, parentId: 1 } });
  g.put(0.5, 4, { metadata: { estimateSeconds: 60, parentId: "1" } });
  g.put(0.5, 5, { metadata: { parentId: 77 }, blockedBy: ["88", "4", 3, "x", "4", "5"] });
  g.put(0.5, 6, { metadata: { parentId: 3 } });
  g.put(0.5, 7, { metadata: "none", subject: "  " });
  g.put(0.5, 8, { blockedBy: ["9"] });
  g.put(0.5, 9, { blockedBy: ["8", "4"] });
  await g.look(1);
  const fields = (id: number) => { const { estimateSeconds, parentId, dependencies } = g.task(id); return { estimateSeconds, parentId, dependencies }; };
  const none = { estimateSeconds: undefined, parentId: undefined, dependencies: [] };
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(fields), [none, none, { ...none, parentId: 1 }, { ...none, estimateSeconds: 60 },
    { ...none, dependencies: [4] }, none, none]);
  assert.equal(g.task(7).text, "(no title)");
  // Two tasks that wait for each other cannot both keep the link.
  assert.deepEqual([fields(8).dependencies, fields(9).dependencies], [[9], []]);
  assert.match(g.text(), /0\/9 completed/);
});

test("after a pause a list that is gone as a whole cancels nothing", async t => {
  const f = trial(t);
  f.put(0.2, 1, { status: "completed" });
  f.put(0.4, 2, { status: "in_progress" });
  await f.look(1);
  f.remove(1, 2);
  await f.look(13);
  await f.looks(14, 18);
  assert.deepEqual([f.task(1).status, f.task(2).status, f.task(2).endedAt], ["completed", "in_progress", undefined]);
  assert.deepEqual(f.lost, [2]);
  assert.match(f.text(), /✓ #1 .*\n.*▶ #2 Task 2 · interrupted · end unknown/);

  // The near miss: another known task is still there, so this one was deleted.
  const g = trial(t);
  g.put(0.2, 1);
  g.put(0.4, 2, { status: "in_progress" });
  await g.look(1);
  g.remove(2);
  await g.looks(13, 15);
  assert.equal(g.task(2).status, "cancelled");
  assert.equal(g.task(2).endedAt, undefined);
  assert.deepEqual(g.lost, []);
});

test("times come from the change of the file between two looks and then stay", async t => {
  const f = trial(t);
  f.put(0.3, 1, { status: "completed" });
  f.put(0.6, 2, { status: "in_progress" });
  await f.look(1);
  assert.equal(f.task(1).startedAt, undefined);
  assert.match(f.text(), /✓ #1 Task 1 · actual unavailable/);
  for (let s = 2; s <= 10; s++) await f.look(s);
  f.put(10.6, 2, { status: "completed" });
  await f.look(11);
  assert.equal(deploymentTaskDurationMs(f.task(2)), 10_000);
  assert.match(f.text(), /✓ #2 Task 2 · actual 10s/);
  // A closed task that is opened again keeps its start and loses its end.
  f.put(11.5, 2, { status: "in_progress" });
  await f.look(12);
  assert.deepEqual([f.task(2).startedAt, f.task(2).endedAt], [iso(0.6), undefined]);
  f.put(12.5, 2, { subject: "Renamed" });
  await f.look(13);
  assert.equal(f.task(2).startedAt, iso(0.6));
  f.put(13.5, 2, { status: "pending" });
  await f.look(14);
  assert.equal(f.task(2).startedAt, iso(0.6));
  f.put(14.5, 2, { status: "completed" });
  await f.look(15);
  assert.deepEqual([f.task(2).startedAt, f.task(2).endedAt], [iso(0.6), iso(14.5)]);
  // A file time outside the two looks is not used.
  f.put(-500, 3);
  await f.look(16);
  assert.equal(f.task(3).createdAt, iso(16));
});

test("after nine minutes without a look a start stays unknown", async t => {
  const f = trial(t);
  f.put(0.5, 1);
  f.put(0.5, 2, { status: "in_progress" });
  await f.look(1);
  f.put(100, 1, { status: "in_progress" });
  f.put(530, 1, { subject: "Renamed" });
  f.put(200, 2, { status: "completed" });
  await f.look(541);
  for (const s of [542, 543]) await f.look(s);
  assert.deepEqual([f.task(1).status, f.task(1).startedAt], ["in_progress", undefined]);
  assert.match(f.text(), /▶ #1 Renamed · running unavailable/);
  assert.match(f.text(), /✓ #2 Task 2 · actual unavailable/);
  // Going back to waiting and on again gives no late start either.
  f.put(543.5, 1, { status: "pending" });
  await f.look(544);
  f.put(544.5, 1, { status: "in_progress" });
  await f.look(545);
  assert.equal(f.task(1).startedAt, undefined);
  // The near miss: a pause of four seconds can still be dated.
  f.put(548, 3, { status: "in_progress" });
  await f.look(549);
  assert.equal(f.task(3).startedAt, iso(548));
});

test("a clock that is set back gives no negative duration and cancels nothing", async t => {
  const f = trial(t);
  f.put(0.5, 1, { status: "in_progress" });
  f.put(0.5, 2);
  await f.look(1);
  f.put(-298.5, 1, { status: "completed" });
  await f.look(2, -298);
  assert.equal(deploymentTaskDurationMs(f.task(1)), undefined);
  assert.match(f.text(), /✓ #1 Task 1 · actual unavailable/);
  // Two seconds are measured by a clock that nobody can set.
  f.remove(2);
  await f.look(3, 900);
  await f.look(4, 1800);
  assert.equal(f.task(2).status, "pending");
});

test("the reader follows no link, reads no large file and tells a missing folder from an unreadable one", async t => {
  const f = folder(t);
  assert.deepEqual(await f.read(), { state: "list", rows: [] });
  assert.deepEqual(await readTaskFolder(join(f.root, "none")), { state: "missing" });
  f.put(1, 1);
  writeFileSync(join(f.dir, ".lock"), "");
  writeFileSync(join(f.dir, "notes.json"), "{");
  const look = await f.read();
  assert.ok(look.state === "list" && look.rows.length === 1);
  const unreadable = async () => assert.deepEqual(await f.read(), { state: "unreadable" });
  writeFileSync(join(f.root, "outside.json"), JSON.stringify({ id: "2", subject: "Outside", status: "pending" }));
  symlinkSync(join(f.root, "outside.json"), join(f.dir, "2.json"));
  await unreadable();
  rmSync(join(f.dir, "2.json"));
  for (const body of ["{", "[]", JSON.stringify({ id: "3", subject: "x", status: "pending" }), JSON.stringify({ id: "2", subject: "x", status: "paused" }),
    JSON.stringify({ id: "2", subject: "x".repeat(5 * 1024 * 1024), status: "pending" })]) {
    f.write(2, body);
    await unreadable();
  }
  rmSync(join(f.dir, "2.json"));
  symlinkSync(f.dir, join(f.root, "linked"));
  assert.deepEqual(await readTaskFolder(join(f.root, "linked")), { state: "unreadable" });
  assert.equal((await f.read()).state, "list");
});

test("Claude Code's own highest number is read when it is sound, and never spoils the list", async t => {
  const f = folder(t), path = join(f.dir, ".highwatermark");
  f.put(1, 1);
  const highest = async () => { const look = await f.read(); assert.equal(look.state, "list"); return look.state === "list" ? look.highest : undefined; };
  assert.equal(await highest(), undefined);
  for (const [body, value] of [["7", 7], ["12\n", 12], ["", undefined], ["x", undefined], ["-1", undefined], ["1".repeat(30), undefined]] as const) {
    writeFileSync(path, body);
    assert.equal(await highest(), value);
  }
  rmSync(path);
  writeFileSync(join(f.root, "outside"), "9");
  symlinkSync(join(f.root, "outside"), path);
  assert.equal(await highest(), undefined);
  rmSync(path);
  mkdirSync(path);
  assert.equal(await highest(), undefined);
});

test("the reading process starts with the session, before the first look", t => {
  const { dir } = folder(t);
  claudeTaskList(dir);
  assert.ok(spawnSync("ps", ["--ppid", String(process.pid), "-o", "args="], { encoding: "utf8" }).stdout.includes(dir));
});

test("the folder follows the environment of the session", () => {
  assert.equal(claudeTaskFolder("s", { CLAUDE_CONFIG_DIR: "/c", HOME: "/h" }, "/w"), "/c/tasks/s");
  assert.equal(claudeTaskFolder("s", { CLAUDE_CONFIG_DIR: "", HOME: "/h" }, "/w"), "/h/.claude/tasks/s");
  assert.equal(claudeTaskFolder("s", { CLAUDE_CONFIG_DIR: "own" }, "/w"), "/w/own/tasks/s");
});
