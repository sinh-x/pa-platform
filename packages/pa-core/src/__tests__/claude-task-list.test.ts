// PAP-470: the saved copy of Claude Code's own list and its readers.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ActivityBudget } from "../daily-activity/budget.js";
import { readProgress, wroteSince } from "../daily-activity/progress-read.js";
import { claudeTasksPath, claudeTasksToken, emptyClaudeTasks, mergeClaudeTasks, readClaudeTasks, savedClaudeTasks, writeClaudeTasks,
  type LookTime, type NativeTaskLook, type NativeTaskRow } from "../deploy/claude-task-list.js";
import { taskJournal } from "../deploy/task-journal.js";
import { activeDeploymentTask, createDeploymentTaskSnapshot, deploymentTaskSnapshotPath, formatDeploymentTaskSection, readTaskPublication, TASK_TIMING_UNAVAILABLE } from "../deploy/task-snapshot.js";
import { readPublishedTodo } from "../deploy/task-store.js";
import { initialContextSnapshot, todoContext } from "../context/context-state.js";
import { formatContextLines } from "../context/render.js";
import { statusTasksFromSnapshot } from "../context/status-layout.js";
import { watchTasks } from "../tracked-hooks/task-watcher.js";

const ID = "d-abc123", LAUNCH = "launch-1", BASE = Date.parse("2026-12-20T01:00:00.000Z");
const at = (seconds: number): LookTime => ({ start: BASE + seconds * 1000, end: BASE + seconds * 1000, steady: seconds * 1000 });
/** The displays read soon after the last look. */
const NOW = new Date(BASE + 3000);
const iso = (seconds: number) => new Date(BASE + seconds * 1000).toISOString();
const row = (id: number, status: NativeTaskRow["status"] = "pending", changed = 0, fields: Partial<NativeTaskRow> = {}): NativeTaskRow =>
  ({ id, text: "Task " + id, status, dependencies: [], changedAt: BASE + changed * 1000, ...fields });

function folder(t: TestContext, runtime = "claudecode") {
  const dir = mkdtempSync(join(tmpdir(), "claude-saved-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "task-owner.json"), JSON.stringify({ deployment: ID, runtime, generation: LAUNCH }), { mode: 0o600 });
  return dir;
}

test("the saved list is one private file that readers trust only as a whole", t => {
  const dir = folder(t), path = claudeTasksPath(dir), plain = deploymentTaskSnapshotPath(dir);
  // A run from the time of the fault has the owner record and no list.
  assert.deepEqual(readTaskPublication(plain, ID, "claudecode", undefined, NOW), { notice: TASK_TIMING_UNAVAILABLE });
  let state = emptyClaudeTasks(at(0));
  writeClaudeTasks(dir, savedClaudeTasks(ID, LAUNCH, state));
  const { settled, ...waiting } = readTaskPublication(plain, ID, "claudecode", undefined, NOW);
  assert.deepEqual(waiting, { notice: "Waiting for first task", waiting: true });
  assert.match(settled!.notice!, /^PA no longer updates/);
  state = mergeClaudeTasks(state, [row(1, "in_progress", 0.5), row(2, "in_progress", 0.7), row(3, "in_progress", 0.7)], at(1));
  const saved = savedClaudeTasks(ID, LAUNCH, state);
  writeClaudeTasks(dir, saved);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ["deployment-tasks.json.claude", "task-owner.json"]);
  assert.deepEqual(readClaudeTasks(dir, ID, LAUNCH), saved);
  const todo = readPublishedTodo(plain, ID, "claudecode", NOW);
  // The one started last, and the higher number when two started together.
  assert.equal(activeDeploymentTask(todo.tasks)?.id, 3);
  // Every other saved list still allows one active task only.
  assert.throws(() => createDeploymentTaskSnapshot({ deploymentId: ID, tasks: saved.snapshot.tasks, nextId: 4 }), /only one task/);

  const good = readFileSync(path, "utf8"), value = JSON.parse(good);
  const refused = () => assert.deepEqual(readTaskPublication(plain, ID, "claudecode", undefined, NOW), { notice: TASK_TIMING_UNAVAILABLE });
  for (const change of [{ launch: "other" }, { deployment: "d-other1" }, { version: 2 }, { state: "waiting" }, { lost: [9] }, { lookedAt: iso(9) }, { snapshot: {} }]) {
    writeFileSync(path, JSON.stringify({ ...value, ...change }));
    refused();
  }
  writeFileSync(path, good.slice(0, 80));
  refused();
  writeFileSync(path, good);
  chmodSync(path, 0o644);
  refused();
  chmodSync(path, 0o600);
  assert.equal(readTaskPublication(plain, ID, "claudecode", undefined, NOW).notice, undefined);
  renameSync(path, join(dir, "away"));
  symlinkSync(join(dir, "away"), path);
  refused();
});

test("the token names the list, not the time of the look", () => {
  const one = mergeClaudeTasks(emptyClaudeTasks(at(0)), [row(1, "pending", 0.5)], at(1));
  const later = mergeClaudeTasks(one, [row(1, "pending", 0.5)], at(2));
  const changed = mergeClaudeTasks(later, [row(1, "in_progress", 2.5)], at(3));
  const token = (state: typeof one) => claudeTasksToken(savedClaudeTasks(ID, LAUNCH, state));
  assert.equal(token(one), token(later));
  assert.notEqual(token(later), token(changed));
});

test("the watcher saves a change at once, renews a quiet list every five seconds and outlives errors", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const dir = folder(t);
  let time = 0, looks = 0, answer: () => Promise<NativeTaskLook> = async () => ({ state: "missing" });
  const watcher = watchTasks({ deployDir: dir, deploymentId: ID, generation: LAUNCH }, () => { looks++; return answer(); },
    { now: () => BASE + time, steady: () => time });
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const tick = async (seconds = 1) => { for (let i = 0; i < seconds; i++) { time += 1000; t.mock.timers.tick(1000); await settle(); } };
  const looked = () => (Date.parse(readClaudeTasks(dir, ID, LAUNCH)!.lookedAt) - BASE) / 1000;
  assert.equal(watcher.view().state, "absent");
  await tick(4);
  assert.equal(looked(), 0);
  await tick();
  assert.equal(looked(), 5);
  answer = async () => ({ state: "list", rows: [row(1)] });
  await tick();
  assert.equal(looked(), 6);
  const view = watcher.view();
  assert.ok(view.state === "current" && view.snapshot.tasks.length === 1);
  await tick(5);
  assert.equal(looked(), 11);
  assert.deepEqual({ ...watcher.view(), snapshot: 0 }, { ...view, snapshot: 0 }, "a renewal changed the token");
  // Neither a failed look nor a missing folder changes a list that PA has seen.
  for (const bad of [async () => { throw Error("disk"); }, async () => ({ state: "unreadable" as const }), async () => ({ state: "missing" as const })]) {
    answer = bad;
    await tick(6);
    assert.equal(looked(), 11);
  }
  // Only one look runs at a time.
  let release = (_: NativeTaskLook) => {};
  answer = () => new Promise(resolve => { release = resolve; });
  const before = looks;
  await tick(3);
  assert.equal(looks, before + 1);
  release({ state: "list", rows: [row(1, "completed", 30)] });
  await settle();
  assert.equal(readClaudeTasks(dir, ID, LAUNCH)!.snapshot.tasks[0]!.status, "completed");
  // A save that fails is repeated by the next look.
  answer = async () => ({ state: "list", rows: [row(1, "completed", 30), row(2)] });
  chmodSync(dir, 0o500);
  await tick();
  if (process.getuid?.() !== 0) assert.equal(readClaudeTasks(dir, ID, LAUNCH)!.snapshot.tasks.length, 1);
  chmodSync(dir, 0o700);
  await tick();
  assert.equal(readClaudeTasks(dir, ID, LAUNCH)!.snapshot.tasks.length, 2);
  await watcher.finish();
  const end = looks;
  await tick(5);
  assert.equal(looks, end);
});

/** One small plan, entered in each runtime: an estimate of 120 seconds and one sub-task. */
function plan(t: TestContext, runtime: "claudecode" | "codex" | "pi") {
  const dir = folder(t, runtime);
  if (runtime === "claudecode") {
    const parent = { estimateSeconds: 120 }, child = { parentId: 1 };
    let state = emptyClaudeTasks(at(0));
    state = mergeClaudeTasks(state, [row(1, "in_progress", 0.5, parent), row(2, "pending", 0.6, child)], at(1));
    state = mergeClaudeTasks(state, [row(1, "pending", 1.4, parent), row(2, "in_progress", 1.5, child)], at(2));
    const step = (done: boolean) => {
      if (done) state = mergeClaudeTasks(state, [row(1, "pending", 1.4, parent), row(2, "completed", 2.5, child)], at(3));
      writeClaudeTasks(dir, savedClaudeTasks(ID, LAUNCH, state, undefined, done));
    };
    return { dir, step };
  }
  const journal = taskJournal(dir, ID, LAUNCH, () => {});
  let operation = 0;
  const submit = (change: Parameters<typeof journal.submit>[1]) => assert.equal(journal.submit("o" + ++operation, change).state, "committed");
  submit({ action: "add", text: "Task 1", estimateSeconds: 120 });
  submit({ action: "add", text: "Task 2", parentId: 1 });
  submit({ action: "start", id: 1 });
  submit({ action: "start", id: 2 });
  return { dir, step(done: boolean) { if (done) submit({ action: "complete", id: 2 }); } };
}

test("the same plan gives the same rows for Claude Code, Codex and Pi in every display", t => {
  const shown = (["claudecode", "codex", "pi"] as const).map(runtime => {
    const { dir, step } = plan(t, runtime), path = deploymentTaskSnapshotPath(dir);
    const views = [false, true].flatMap(done => {
      step(done);
      // Pi names the time of its save; that note is known and not compared here.
      const { snapshot } = readTaskPublication(path, ID, runtime, undefined, NOW);
      const todo = readPublishedTodo(path, ID, runtime, NOW);
      if (runtime === "pi") { delete todo.notice; delete todo.frozenAt; delete todo.unverifiedSave; }
      const context = initialContextSnapshot({ cwd: dir, todo }, { env: {} });
      const tasks = statusTasksFromSnapshot(context);
      assert.equal(tasks.state, "ok");
      if (tasks.state === "ok" && tasks.active) delete tasks.active.elapsedMs;
      const times = (text: string) => text.replace(/\d{4}-\S+Z/g, "<time>").replace(/(running|actual|computed) (?:<1s|[\dhms ]*\d[hms])/g, "$1 <span>");
      return [times(formatDeploymentTaskSection(snapshot!, undefined, { asOf: new Date().toISOString() })), tasks,
        formatContextLines(context).slice(-3).map(times)];
    });
    const from = Date.parse("2026-12-01T00:00:00Z");
    const daily = readProgress({ id: ID, folder: dir, runtime, from, to: Date.now() + 60_000 }, new ActivityBudget());
    assert.deepEqual([daily.tasks, daily.activity.map(item => item.evidence)], [[], ["recorded"]]);
    assert.equal(wroteSince(ID, dir, from), true);
    return views;
  });
  assert.match(String(shown[0]![0]), /0\/2 completed[^]*○ #1 Task 1 · tracking children · actual <span> · computed <span> so far · estimate 2m\n {4}▶ #2 Task 2 · running <span>/);
  assert.match(String(shown[0]![3]), /1\/2 completed[^]*✓ #2 Task 2 · actual <span>/);
  assert.deepEqual(shown[0], shown[1]);
  assert.deepEqual(shown[0], shown[2]);
});

test("the daily view counts the days on which a task started or ended, not the renewals", t => {
  const dir = folder(t), day = 24 * 3600;
  let state = emptyClaudeTasks(at(0));
  state = mergeClaudeTasks(state, [row(1, "in_progress", 0.5), row(2, "pending", 0.6)], at(1));
  // Created is not worked. The renewed copy is written three days later.
  state = { ...state, look: at(3 * day - 1) };
  state = mergeClaudeTasks(state, [row(1, "completed", 3 * day - 0.5), row(2, "pending", 0.6)], at(3 * day));
  state = mergeClaudeTasks({ ...state, look: at(5 * day - 1) }, [row(1, "completed", 0), row(2, "pending", 0)], at(5 * day));
  writeClaudeTasks(dir, savedClaudeTasks(ID, LAUNCH, state));
  const read = (from: number) => readProgress({ id: ID, folder: dir, runtime: "claudecode", from: BASE + from * day * 1000, to: BASE + (from + 1) * day * 1000 }, new ActivityBudget());
  const worked = (from: number) => read(from).activity.map(item => item.at);
  // A file time before the day hides nothing, and one inside it proves nothing.
  for (const time of [BASE / 1000 - day, BASE / 1000 + 5 * day]) {
    utimesSync(claudeTasksPath(dir), time, time);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(worked), [[iso(0.5)], [], [iso(3 * day - 0.5)], [], [], []]);
    assert.equal(wroteSince(ID, dir, BASE + 2 * day * 1000), true);
    assert.equal(wroteSince(ID, dir, BASE + 3 * day * 1000), false);
  }
  const small = new ActivityBudget({ collectionMs: 10000, inputBytes: 200, records: 100 });
  assert.deepEqual(readProgress({ id: ID, folder: dir, runtime: "claudecode", from: BASE, to: BASE + 1000 }, small).tasks, ["budget-bytes"]);
  writeFileSync(claudeTasksPath(dir), "{");
  assert.deepEqual(read(0).tasks, ["source-unreadable"]);
  assert.equal(wroteSince(ID, dir, BASE + 3 * day * 1000), true);
});

/** A watcher with a controlled clock. `clock` moves only the time that somebody can set. */
function watched(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const dir = folder(t), path = deploymentTaskSnapshotPath(dir);
  let time = 0, set = 0, answer: () => Promise<NativeTaskLook> = async () => ({ state: "missing" });
  const watcher = watchTasks({ deployDir: dir, deploymentId: ID, generation: LAUNCH }, () => answer(), { now: () => BASE + time + set, steady: () => time });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const todo = () => readPublishedTodo(path, ID, "claudecode", new Date(BASE + time + set));
  return {
    dir, watcher, settle, todo,
    list(rows: NativeTaskRow[], highest?: number) { answer = async () => ({ state: "list", rows, ...(highest ? { highest } : {}) }); },
    answer(value: typeof answer) { answer = value; },
    clock(seconds: number) { set = seconds * 1000; },
    async tick(seconds = 1, each?: () => void) { for (let i = 0; i < seconds; i++) { time += 1000; t.mock.timers.tick(1000); await settle(); each?.(); } },
    /** The first words of the sentence, or nothing for a current list. */
    says: () => todo().notice?.split(" ").slice(0, 3).join(" "),
    saved: () => readClaudeTasks(dir, ID, LAUNCH)!,
  };
}

test("a list in which nothing happens for ten minutes stays current all the time", async t => {
  const w = watched(t);
  w.list([row(1, "in_progress", 0.5)]);
  await w.tick();
  await w.tick(600, () => assert.equal(w.todo().notice, undefined));
  assert.equal(w.saved().lookedAt, iso(601));
  // The near miss: without looks the same list is old after 15 seconds.
  const old = (seconds: number) => readPublishedTodo(deploymentTaskSnapshotPath(w.dir), ID, "claudecode", new Date(BASE + seconds * 1000));
  assert.equal(old(601 + 15).notice, undefined);
  assert.equal(old(601 + 15.1).notice, "PA no longer updates this task list. Last look 01:10 UTC");
  assert.equal(old(601 + 15.1).frozenAt, iso(601));
  assert.equal(old(601 - 5).notice, undefined);
  assert.match(old(601 - 5.1).notice!, /^PA no longer/);
  // After the end the list is history and its age means nothing.
  const context = initialContextSnapshot({ cwd: w.dir, todo: old(9999) }, { env: { PA_DEPLOYMENT_ID: ID } });
  assert.match(formatContextLines(context).join("\n"), /PA no longer[^]*0\/1 completed/);
  await w.watcher.finish();
  assert.equal(todoContext(old(9999), true).notice, undefined);
});

test("only a PA process that saw the end lets an ended session speak for its list", async t => {
  const lost = "PA no longer updates this task list. Last look 01:00 UTC";
  for (const rows of [[], [row(1, "completed", 0.5), row(2, "in_progress", 0.5)]]) {
    const w = watched(t), after = (seconds: number) => {
      const todo = readPublishedTodo(deploymentTaskSnapshotPath(w.dir), ID, "claudecode", new Date(BASE + seconds * 1000));
      const { notice, waiting, total, active } = todoContext(todo, true);
      return { notice, waiting, total, active: active?.id };
    };
    w.list(rows);
    await w.tick(2);
    // PA stops without a word. Tasks may follow, so the last look proves nothing about the end.
    const unseen = { notice: lost, waiting: undefined, total: rows.length, active: undefined };
    assert.deepEqual([after(3), after(9999)], [unseen, unseen]);
    assert.equal(w.todo().notice, rows.length ? undefined : "Waiting for first task");
    // The same after an end that PA saw but could not save.
    chmodSync(w.dir, 0o500);
    const twin = watchTasks({ deployDir: w.dir, deploymentId: ID, generation: LAUNCH }, async () => ({ state: "list", rows }));
    await twin.finish();
    chmodSync(w.dir, 0o700);
    if (process.getuid?.() !== 0) assert.deepEqual(after(9999), unseen);
    await w.watcher.finish();
    const seen = rows.length ? { notice: undefined, waiting: undefined, total: 2, active: 2 } : { notice: "Waiting for first task", waiting: true, total: 0, active: undefined };
    assert.deepEqual([after(3), after(9999)], [seen, seen]);
    const path = claudeTasksPath(w.dir), value = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(value.ended, true);
    writeFileSync(path, JSON.stringify({ ...value, ended: "yes" }));
    assert.throws(() => readClaudeTasks(w.dir, ID, LAUNCH));
    t.mock.timers.reset();
  }
});

test("a clock that is set back or forward is corrected by the next renewal", async t => {
  const w = watched(t);
  w.list([row(1, "in_progress", 0.5)]);
  await w.tick(2);
  for (const seconds of [-3600, 3600]) {
    w.clock(seconds);
    assert.equal(w.says(), "PA no longer");
    await w.tick(6);
    assert.equal(w.says(), undefined);
  }
});

test("the two reasons for an unreadable list end separately", async t => {
  const w = watched(t);
  const rows = [row(1, "completed", 0.5), row(2, "completed", 0.5), row(3, "in_progress", 0.6)];
  w.list(rows);
  await w.tick(11);
  assert.equal(w.saved().lookedAt, iso(11));
  // First reason alone: a good look ends it.
  w.answer(async () => ({ state: "unreadable" }));
  await w.tick(4);
  assert.equal(w.says(), undefined);
  await w.tick();
  assert.equal(w.says(), "PA cannot read");
  assert.equal(w.todo().frozenAt, iso(11));
  // Without any good look for 15 seconds PA knows nothing newer at all.
  await w.tick(11);
  assert.equal(w.says(), "PA no longer");
  w.list(rows);
  await w.tick();
  assert.equal(w.says(), undefined);
  // Both together: the good look leaves the second.
  w.watcher.report(4, "new");
  w.answer(async () => { throw Error("disk"); });
  await w.tick(6);
  assert.equal(w.says(), "PA cannot read");
  w.list(rows);
  await w.tick(20);
  assert.equal(w.says(), "PA cannot read");
  assert.equal(w.todo().frozenAt, iso(28));
  assert.equal(w.watcher.view().state, "current");
  // A found task shows that this is the right list. A report after it stands for itself.
  w.watcher.report(5, "new");
  w.watcher.report(6, "new");
  w.list([...rows, row(5)]);
  await w.tick();
  assert.equal(w.says(), undefined);
  await w.tick(5);
  assert.equal(w.says(), "PA cannot read");
  w.list([...rows, row(5)], 6);
  await w.tick();
  assert.equal(w.says(), undefined);
});

test("a reported number that PA knew five seconds before belongs to another list", async t => {
  for (const [wait, notice] of [[4, undefined], [5, "PA cannot read"]] as const) {
    const w = watched(t);
    w.list([row(1), row(2)]);
    await w.tick(1 + wait);
    w.watcher.report(2, "new");
    await w.tick(6);
    assert.equal(w.says(), notice, `known for ${wait} seconds`);
    w.watcher.close();
    t.mock.timers.reset();
  }
});

test("a message during a look asks for exactly one more look", async t => {
  const w = watched(t);
  let looks = 0, release = (_: NativeTaskLook) => {};
  w.answer(() => { looks++; return new Promise(resolve => { release = resolve; }); });
  await w.tick();
  for (const id of [1, 2, 3]) w.watcher.report(id, "changed");
  await w.settle();
  assert.equal(looks, 1);
  release({ state: "list", rows: [row(1)] });
  await w.settle();
  assert.equal(looks, 2);
  release({ state: "list", rows: [row(1)] });
  await w.settle();
  assert.equal(looks, 2);
});

test("a list that is gone after a pause cancels only a task whose deletion was reported", async t => {
  const w = watched(t);
  w.list([row(1, "in_progress", 0.5), row(2, "in_progress", 0.5)]);
  await w.tick(2);
  w.answer(async () => ({ state: "unreadable" }));
  await w.tick(5);
  w.watcher.report(1, "deleted");
  await w.settle();
  w.list([]);
  await w.tick(4);
  assert.deepEqual(w.saved().snapshot.tasks.map(task => [task.status, task.endedAt]), [["cancelled", undefined], ["in_progress", undefined]]);
  assert.deepEqual(w.saved().lost, [2]);
});

test("the status line names the task that started last, also when its start has no time", async t => {
  const w = watched(t), active = () => todoContext(w.todo()).active?.id;
  const rows = [row(1, "in_progress", 0.5), row(2), row(3)];
  w.list(rows);
  await w.tick(2);
  assert.equal(active(), 1);
  // Nine minutes without a good look: PA knows the order, but not when task 2 started.
  w.answer(async () => ({ state: "unreadable" }));
  await w.tick(540);
  rows[1] = row(2, "in_progress", 300);
  w.list(rows);
  await w.tick(2);
  assert.equal(w.saved().snapshot.tasks[1]!.startedAt, undefined);
  assert.equal(active(), 2);
  // An older number that starts later, with a known time.
  rows[2] = row(3, "completed", 543);
  rows[0] = row(1, "completed", 543);
  w.list(rows);
  await w.tick(2);
  assert.equal(active(), 2);
  // The clock is set back by an hour. The later start then has the earlier time.
  w.clock(-3600);
  rows.push(row(4, "in_progress", 546.5 - 3600));
  w.list(rows);
  await w.tick(6);
  rows.push(row(5, "in_progress", 552.5 - 3600));
  w.list(rows);
  await w.tick(2);
  w.clock(-7200);
  await w.tick(6);
  rows[3] = row(4, "in_progress", 546.5 - 3600);
  rows.push(row(6, "in_progress", 560.5 - 7200));
  w.list(rows);
  await w.tick(2);
  const { tasks } = w.saved().snapshot;
  assert.ok(Date.parse(tasks[5]!.startedAt!) < Date.parse(tasks[4]!.startedAt!));
  assert.equal(active(), 6);
  const path = claudeTasksPath(w.dir), value = JSON.parse(readFileSync(path, "utf8"));
  for (const latest of [1, 9, "6"]) {
    writeFileSync(path, JSON.stringify({ ...value, latest }));
    assert.throws(() => readClaudeTasks(w.dir, ID, LAUNCH));
  }
});

test("a deletion says nothing about a later task with the same number", async t => {
  for (const again of [false, true]) {
    const w = watched(t);
    w.list([row(1, "in_progress", 0.5)]);
    await w.tick(2);
    w.watcher.report(1, "deleted");
    w.list([]);
    await w.tick(4);
    assert.equal(w.saved().snapshot.tasks[0]!.status, "cancelled");
    w.list([row(1, "in_progress", 6.5)]);
    await w.tick(2);
    assert.equal(w.saved().snapshot.tasks[0]!.status, "in_progress");
    w.answer(async () => ({ state: "unreadable" }));
    await w.tick(12);
    if (again) w.watcher.report(1, "deleted");
    w.list([]);
    await w.tick(4);
    const { snapshot, lost } = w.saved();
    assert.deepEqual([snapshot.tasks[0]!.status, lost], again ? ["cancelled", []] : ["in_progress", [1]]);
    w.watcher.close();
    t.mock.timers.reset();
  }
});

test("a failed last look leaves no word about the end, and the daily view reports the gap", async t => {
  for (const [name, last, gap] of [["good", "list", []], ["failed", "unreadable", ["source-unreadable"]]] as const) {
    const w = watched(t);
    w.list([row(1, "completed", 0.5), row(2, "in_progress", 0.5)]);
    await w.tick(2);
    if (last === "unreadable") w.answer(async () => ({ state: "unreadable" }));
    await w.watcher.finish();
    const { notice, total } = todoContext(w.todo(), true);
    assert.deepEqual([notice, total], [last === "list" ? undefined : "PA no longer updates this task list. Last look 01:00 UTC", 2], name);
    const read = (from: number, to: number, closed?: number) => readProgress({ id: ID, folder: w.dir, runtime: "claudecode", from: BASE + from * 1000, to: BASE + to * 1000, closed: closed && BASE + closed * 1000 }, new ActivityBudget()).tasks;
    // The run ended at second 3, or PA was killed and the run goes on.
    assert.deepEqual(read(0, 3.001, 3), gap, name);
    assert.deepEqual(read(0, 3600), gap, name);
    // A working PA has looked just now, and a day after the end has no gap.
    assert.deepEqual([read(0, 15), read(3600, 7200, 3)], [[], []], name);
    t.mock.timers.reset();
  }
});

test("an unreadable list has no rows when PA never read one, and keeps its sentence after the end", async t => {
  const w = watched(t);
  w.answer(async () => ({ state: "unreadable" }));
  await w.tick(6);
  const todo = w.todo();
  assert.deepEqual([todo.notice, todo.waiting, todo.frozenAt, todo.tasks], ["PA cannot read Claude Code’s task list. See the session", undefined, undefined, []]);
  assert.deepEqual(w.watcher.view(), { state: "unavailable" });
  await w.watcher.finish();
  await w.tick(60);
  assert.equal(w.says(), "PA no longer");
  assert.equal(w.todo().settled?.notice, todo.notice);
  const daily = readProgress({ id: ID, folder: w.dir, runtime: "claudecode", from: BASE, to: BASE + 60_000 }, new ActivityBudget());
  assert.deepEqual(daily.tasks, ["source-unreadable"]);
  // The file is trusted only as a whole.
  const path = claudeTasksPath(w.dir), value = JSON.parse(readFileSync(path, "utf8"));
  for (const change of [{ since: undefined }, { since: "soon" }, { state: "waiting" }, { state: "current" }]) {
    writeFileSync(path, JSON.stringify({ ...value, ...change }));
    assert.throws(() => readClaudeTasks(w.dir, ID, LAUNCH));
  }
});
