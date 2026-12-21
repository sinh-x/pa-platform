import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  DEPLOYMENT_TASK_SNAPSHOT_VERSION,
  MAX_DEPLOYMENT_TASK_SECTION_BYTES,
  MAX_DEPLOYMENT_TASK_SECTION_LINES,
  MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES,
  createDeploymentTaskSnapshot,
  deploymentTaskDurationMs,
  OpenTaskChildrenError,
  recordDeploymentTaskEvent,
  transitionDeploymentTask,
  type DeploymentTaskTransition,
  deploymentTaskSnapshotPath,
  deploymentTaskStatusMarker,
  formatDeploymentTaskSection,
  formatDeploymentTasksUnavailable,
  parseDeploymentTaskSnapshot,
  readDeploymentTaskSnapshot,
  sanitizeDeploymentTaskText,
  validateDeploymentTaskSnapshot,
  writeDeploymentTaskSnapshot,
  type DeploymentTask,
  type DeploymentTaskSnapshot,
} from "../index.js";

const UPDATED_AT = "2026-08-29T12:34:56.000Z";
const DEEP_TASK_COUNT = 20_000;

function deepReverseTopologicalTasks(count = DEEP_TASK_COUNT): DeploymentTask[] {
  return Array.from({ length: count }, (_, index) => {
    const id = count - index;
    return {
      id,
      text: "x",
      status: "pending",
      order: index + 1,
      dependencies: id === 1 ? [] : [id - 1],
    };
  });
}

function snapshot(deploymentId = "d-task"): DeploymentTaskSnapshot {
  return createDeploymentTaskSnapshot({
    deploymentId,
    updatedAt: UPDATED_AT,
    nextId: 4,
    tasks: [
      { id: 1, text: "Discover", status: "completed", order: 1, dependencies: [] },
      { id: 2, text: "Implement", status: "in_progress", order: 2, dependencies: [1] },
      { id: 3, text: "Verify", status: "pending", order: 3, dependencies: [1, 2] },
    ],
  });
}

test("deployment task snapshot validates the complete versioned ordered contract", () => {
  const value = snapshot();
  assert.equal(value.schemaVersion, DEPLOYMENT_TASK_SNAPSHOT_VERSION);
  assert.equal(value.deploymentId, "d-task");
  assert.equal(value.updatedAt, UPDATED_AT);
  assert.equal(value.nextId, 4);
  assert.deepEqual(value.tasks.map(({ id, status, dependencies }) => ({ id, status, dependencies })), [
    { id: 1, status: "completed", dependencies: [] },
    { id: 2, status: "in_progress", dependencies: [1] },
    { id: 3, status: "pending", dependencies: [1, 2] },
  ]);
  assert.deepEqual(parseDeploymentTaskSnapshot(JSON.stringify(value), "d-task"), value);

  value.tasks[1]!.dependencies.push(3);
  assert.deepEqual(snapshot().tasks[1]!.dependencies, [1]);
});

test("deployment task snapshot rejects identity, version, and invalid task shapes", () => {
  const valid = snapshot() as DeploymentTaskSnapshot & Record<string, unknown>;
  assert.throws(() => validateDeploymentTaskSnapshot(valid, "d-other"), /does not match d-other/);
  assert.throws(() => validateDeploymentTaskSnapshot({ ...valid, schemaVersion: 2 }, "d-task"), /Unsupported.*version/);
  assert.throws(() => parseDeploymentTaskSnapshot("{broken", "d-task"), /not valid JSON/);

  const invalidValues: unknown[] = [
    { ...valid, updatedAt: "yesterday" },
    { ...valid, nextId: 3 },
    { ...valid, tasks: [{ ...valid.tasks[0], status: "blocked" }, ...valid.tasks.slice(1)] },
    { ...valid, tasks: [valid.tasks[1], valid.tasks[0], valid.tasks[2]] },
    { ...valid, tasks: [valid.tasks[0], { ...valid.tasks[1], dependencies: [99] }, valid.tasks[2]] },
    { ...valid, tasks: [valid.tasks[0], { ...valid.tasks[1], dependencies: [1, 1] }, valid.tasks[2]] },
    { ...valid, tasks: [valid.tasks[0], { ...valid.tasks[1], status: "in_progress" }, { ...valid.tasks[2], status: "in_progress" }] },
  ];
  for (const invalid of invalidValues) {
    assert.throws(() => validateDeploymentTaskSnapshot(invalid, "d-task"), /malformed/);
  }
});

test("deployment task snapshot iteratively validates deep reverse-topological acyclic and cyclic graphs", () => {
  const acyclic = {
    schemaVersion: DEPLOYMENT_TASK_SNAPSHOT_VERSION,
    deploymentId: "d-deep",
    updatedAt: UPDATED_AT,
    tasks: deepReverseTopologicalTasks(),
    nextId: DEEP_TASK_COUNT + 1,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(acyclic)) < MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES);
  const validated = validateDeploymentTaskSnapshot(acyclic, "d-deep");
  assert.equal(validated.tasks.length, DEEP_TASK_COUNT);
  assert.match(formatDeploymentTaskSection(validated), new RegExp(`Session tasks: 0/${DEEP_TASK_COUNT} completed`));

  const cyclic = {
    ...acyclic,
    tasks: acyclic.tasks.map((task) => task.id === 1
      ? { ...task, dependencies: [DEEP_TASK_COUNT] }
      : task),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(cyclic)) < MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES);
  assert.throws(() => validateDeploymentTaskSnapshot(cyclic, "d-deep"), /dependencies must not contain a cycle/);
});

test("deployment task snapshot reader rejects files larger than 5 MiB before parsing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pa-task-read-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = deploymentTaskSnapshotPath(root);
  writeFileSync(path, "x".repeat(MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES + 1));
  assert.throws(() => readDeploymentTaskSnapshot(path, "d-task"), /exceeds 5242880 bytes/);
});

test("deployment task snapshot writer atomically installs mode 0600 and preserves prior evidence on failure", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pa-task-write-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = deploymentTaskSnapshotPath(root);
  const prior = snapshot("d-task");
  writeDeploymentTaskSnapshot(path, prior);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readDeploymentTaskSnapshot(path, "d-task"), prior);

  const next = createDeploymentTaskSnapshot({
    deploymentId: "d-task",
    updatedAt: "2026-08-29T12:35:00.000Z",
    nextId: 2,
    tasks: [{ id: 1, text: "Replacement", status: "completed", order: 1, dependencies: [] }],
  });
  assert.throws(() => writeDeploymentTaskSnapshot(path, next, {
    rename: () => { throw new Error("injected replacement failure"); },
  }), /injected replacement failure/);
  assert.equal(readFileSync(path, "utf8"), `${JSON.stringify(prior)}\n`);
  assert.deepEqual(readdirSync(root), [basename(deploymentTaskSnapshotPath(root))]);
});

test("task section renders shared lifecycle markers, active state, dependencies, freshness, and stable order", () => {
  const value = createDeploymentTaskSnapshot({
    deploymentId: "d-render",
    updatedAt: UPDATED_AT,
    nextId: 9,
    tasks: [
      { id: 8, text: "Complete", status: "completed", order: 1, dependencies: [] },
      { id: 2, text: "Active", status: "in_progress", order: 2, dependencies: [8] },
      { id: 7, text: "Pending", status: "pending", order: 3, dependencies: [8, 2] },
      { id: 5, text: "Cancelled", status: "cancelled", order: 4, dependencies: [8] },
    ],
  });
  assert.deepEqual(
    ["pending", "in_progress", "completed", "cancelled"].map((status) => deploymentTaskStatusMarker(status as "pending" | "in_progress" | "completed" | "cancelled")),
    ["○", "▶", "✓", "−"],
  );
  assert.equal(formatDeploymentTaskSection(value), [
    "Session tasks: 1/4 completed",
    `  Freshness: ${UPDATED_AT}`,
    "  ✓ #8 Complete · actual unavailable",
    "  ▶ #2 Active ← #8 · running unavailable",
    "  ○ #7 Pending ← #8,#2",
    "  − #5 Cancelled ← #8 · cancelled · actual unavailable",
  ].join("\n"));
});

test("task section renders zero tasks and sanitizes multiline, control, ANSI, and bidi text to one safe row", () => {
  const empty = createDeploymentTaskSnapshot({ deploymentId: "d-empty", updatedAt: UPDATED_AT, tasks: [], nextId: 1 });
  assert.equal(formatDeploymentTaskSection(empty), `Session tasks: 0/0 completed\n  Freshness: ${UPDATED_AT}\n  No session tasks`);

  const hostile = "alpha\n\u001b[31mred\u001b[0m\tzero\u0000\u202Eend\u001b]0;title\u0007";
  assert.equal(sanitizeDeploymentTaskText(hostile), "alpha red zero end");
  const section = formatDeploymentTaskSection(createDeploymentTaskSnapshot({
    deploymentId: "d-hostile",
    updatedAt: UPDATED_AT,
    nextId: 2,
    tasks: [{ id: 1, text: hostile, status: "pending", order: 1, dependencies: [] }],
  }));
  assert.equal(section.split("\n").length, 3);
  assert.match(section, /○ #1 alpha red zero end$/);
  assert.doesNotMatch(section, /\u001b|\u009b/);
  assert.doesNotMatch(section.split("\n").at(-1) ?? "", /\p{Cc}|\p{Cf}/u);

  const unavailable = formatDeploymentTasksUnavailable(`bad\n\u001b[31m${"x".repeat(500)}`);
  assert.equal(unavailable.split("\n").length, 2);
  assert.ok(Buffer.byteLength(unavailable) < 1_000);
  assert.doesNotMatch(unavailable, /\u001b/);
});

test("task section enforces exact 2,000-line boundary with an omission notice", () => {
  const makeTasks = (count: number) => Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    text: "x",
    status: "pending" as const,
    order: index + 1,
    dependencies: [],
  }));
  const exact = formatDeploymentTaskSection(createDeploymentTaskSnapshot({
    deploymentId: "d-lines-exact",
    updatedAt: UPDATED_AT,
    tasks: makeTasks(MAX_DEPLOYMENT_TASK_SECTION_LINES - 2),
    nextId: MAX_DEPLOYMENT_TASK_SECTION_LINES - 1,
  }));
  assert.equal(exact.split("\n").length, MAX_DEPLOYMENT_TASK_SECTION_LINES);
  assert.doesNotMatch(exact, /omitted/);

  const oversized = formatDeploymentTaskSection(createDeploymentTaskSnapshot({
    deploymentId: "d-lines-over",
    updatedAt: UPDATED_AT,
    tasks: makeTasks(MAX_DEPLOYMENT_TASK_SECTION_LINES - 1),
    nextId: MAX_DEPLOYMENT_TASK_SECTION_LINES,
  }));
  assert.equal(oversized.split("\n").length, MAX_DEPLOYMENT_TASK_SECTION_LINES);
  assert.match(oversized, /2 tasks omitted: task section limit/);
});

test("task section enforces exact 50 KiB boundary with an omission notice", () => {
  const renderWithText = (text: string) => formatDeploymentTaskSection(createDeploymentTaskSnapshot({
    deploymentId: "d-bytes",
    updatedAt: UPDATED_AT,
    nextId: 2,
    tasks: [{ id: 1, text, status: "pending", order: 1, dependencies: [] }],
  }));
  const oneByte = renderWithText("x");
  const exactText = "x".repeat(1 + MAX_DEPLOYMENT_TASK_SECTION_BYTES - Buffer.byteLength(oneByte));
  const exact = renderWithText(exactText);
  assert.equal(Buffer.byteLength(exact), MAX_DEPLOYMENT_TASK_SECTION_BYTES);
  assert.doesNotMatch(exact, /omitted/);

  const oversized = renderWithText(`${exactText}x`);
  assert.ok(Buffer.byteLength(oversized) <= MAX_DEPLOYMENT_TASK_SECTION_BYTES);
  assert.match(oversized, /1 task omitted: task section limit/);
});

function at(minute: number): string {
  return `2026-12-16T09:${String(minute).padStart(2, "0")}:00.000Z`;
}

function emptyList(): DeploymentTaskSnapshot {
  return createDeploymentTaskSnapshot({ deploymentId: "d-test", tasks: [], nextId: 1, updatedAt: at(0) });
}

function apply(list: DeploymentTaskSnapshot, change: DeploymentTaskTransition, minute = 0) {
  return transitionDeploymentTask(list, "d-test", change, at(minute));
}

function rejectChange(list: DeploymentTaskSnapshot, change: DeploymentTaskTransition, reason: RegExp) {
  const before = JSON.stringify(list);
  assert.throws(() => apply(list, change), reason);
  assert.equal(JSON.stringify(list), before);
}

test("V1 first timestamps survive refresh, edit, reorder, pause, resume and duplicate events", () => {
  let list = apply(emptyList(), { action: "add", text: "work", estimateSeconds: 1800 });
  list = apply(list, { action: "add", text: "other" }, 1);
  list = apply(list, { action: "start", id: 1 }, 3);
  list = createDeploymentTaskSnapshot({ ...list, updatedAt: at(4) });
  list = apply(list, { action: "update", id: 1, text: "edited" }, 4);
  list.tasks.reverse().forEach((task, index) => { task.order = index + 1; });
  rejectChange(list, { action: "start", id: 2 }, /only one/);
  list = apply(list, { action: "pause", id: 1 }, 5);
  assert.equal(deploymentTaskDurationMs(list.tasks[1]!, at(7)), 240_000);
  list = apply(list, { action: "start", id: 1 }, 8);
  for (const action of ["complete", "cancel"] as const) {
    const closed = apply(list, { action, id: 1 }, 10);
    const task = parseDeploymentTaskSnapshot(JSON.stringify(closed), "d-test").tasks[1]!;
    assert.deepEqual(task, {
      id: 1, text: "edited", order: 2, dependencies: [], estimateSeconds: 1800,
      status: action === "complete" ? "completed" : "cancelled",
      createdAt: at(0), startedAt: at(3), endedAt: at(10),
    });
    assert.equal(deploymentTaskDurationMs(task, at(15)), 420_000);
    for (const event of ["create", "start", "end"] as const) {
      assert.deepEqual(recordDeploymentTaskEvent(task, event, at(15)), task);
    }
    rejectChange(closed, { action, id: 1 }, /closed/);
  }
});

test("V1 reading, saving and incidental observations never backfill legacy stamps", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pa-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = deploymentTaskSnapshotPath(root);
  const bytes = JSON.stringify(snapshot("d-test"), null, 2);
  writeFileSync(path, bytes);
  let list = readDeploymentTaskSnapshot(path, "d-test");
  assert.equal(readFileSync(path, "utf8"), bytes);
  list = apply(list, { action: "update", id: 3, text: "inspect" });
  writeDeploymentTaskSnapshot(path, list);
  list = readDeploymentTaskSnapshot(path, "d-test");
  assert.deepEqual(list.tasks[1], snapshot().tasks[1]);
  assert.equal(apply(list, { action: "start", id: 2 }).tasks[1]!.startedAt, undefined);
  list = apply(list, { action: "complete", id: 2 }, 2);
  assert.equal(list.tasks[1]!.endedAt, at(2));
  assert.equal(deploymentTaskDurationMs(list.tasks[1]!), undefined);
  const direct = apply(list, { action: "complete", id: 3 }, 3).tasks[2]!;
  assert.equal(deploymentTaskDurationMs(direct), undefined);
  assert.equal(deploymentTaskDurationMs({ ...direct, startedAt: at(4) }), undefined);
  assert.equal(deploymentTaskDurationMs({ ...direct, startedAt: at(3) }), 0);
  assert.equal(deploymentTaskDurationMs({ ...direct, startedAt: at(3), endedAt: undefined }, at(4)), undefined);
  const started = apply(list, { action: "start", id: 3 }, 3).tasks[2]!;
  assert.equal(started.createdAt, undefined);
  assert.equal(started.startedAt, at(3));
  for (const key of ["createdAt", "startedAt", "endedAt"]) {
    assert.throws(() => createDeploymentTaskSnapshot({ ...list, tasks: [{ ...direct, order: 1, dependencies: [], [key]: "today" }] }), /invalid/);
  }
});

test("V1 exact UTF-8 limit includes metadata and newline, preserves bytes on failures and recovers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pa-size-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = deploymentTaskSnapshotPath(root);
  const exact = apply(emptyList(), { action: "add", text: "時間", estimateSeconds: 60 });
  exact.tasks[0]!.text += "x".repeat(MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify(exact)) - 1);
  writeDeploymentTaskSnapshot(path, exact);
  const bytes = readFileSync(path);
  assert.equal(bytes.length, MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES);
  assert.deepEqual(readDeploymentTaskSnapshot(path, "d-test"), exact);
  const retry = apply(emptyList(), { action: "add", text: "retry" }, 5);
  exact.tasks[0]!.text += "x";
  assert.throws(() => writeDeploymentTaskSnapshot(path, exact), /5242881/);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => writeDeploymentTaskSnapshot(path, retry, { rename() { throw Error("rename failed"); } }), /rename failed/);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  writeDeploymentTaskSnapshot(path, retry);
  assert.deepEqual(readDeploymentTaskSnapshot(path, "d-test"), retry);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

const add = { action: "add", text: "root" } as const;
const child = { action: "add", text: "child", parentId: 1 } as const;

test("V2 parent admission, immutable identity and combined event cycles across families", () => {
  let list = apply(emptyList(), add);
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    rejectChange(list, { ...child, parentId: value }, /invalid/);
    rejectChange(list, { ...child, estimateSeconds: value }, /invalid/);
  }
  for (const parentId of [2, 99]) rejectChange(list, { ...child, parentId }, /root parent/);
  const foreign = apply(emptyList(), { ...add, text: "foreign" });
  assert.throws(() => transitionDeploymentTask(foreign, "d-other", child, at(0)), /does not match/);
  rejectChange(apply(list, { action: "complete", id: 1 }), child, /closed parent/);
  rejectChange(list, { ...child, dependencies: [1] }, /cycle/);
  list = apply(list, child);
  rejectChange(list, { ...child, parentId: 2 }, /root parent/);
  rejectChange(list, { action: "update", id: 1, dependencies: [2] }, /cycle/);
  list = apply(list, add);
  list = apply(list, { ...child, parentId: 3, dependencies: [1] });
  rejectChange(list, { action: "update", id: 2, dependencies: [3] }, /cycle/);
  assert.deepEqual(list.tasks.map(({ id, order, dependencies }) => [id, order, dependencies]),
    [[1, 1, []], [2, 2, []], [3, 3, []], [4, 4, [1]]]);
  assert.equal(list.nextId, 5);
});

test("V2 transfer requires explicit parent start and completed prerequisites, closure is separate", () => {
  let list = apply(apply(emptyList(), add), add);
  list = apply(list, { ...child, dependencies: [2] });
  list = apply(list, child);
  rejectChange(list, { action: "start", id: 4 }, /started, open parent/);
  rejectChange(list, { action: "complete", id: 4 }, /started, open parent/);
  list = apply(list, { action: "start", id: 1 }, 1);
  rejectChange(list, { action: "start", id: 3 }, /dependency/);
  rejectChange(list, { action: "complete", id: 3 }, /dependency/);
  list = apply(list, { action: "complete", id: 2 }, 2);
  list = apply(list, { action: "start", id: 3 }, 3);
  assert.deepEqual(list.tasks.map((task) => task.status), ["pending", "completed", "in_progress", "pending"]);
  rejectChange(list, { action: "start", id: 4 }, /only one/);
  for (const action of ["complete", "cancel"] as const) {
    const before = JSON.stringify(list);
    assert.throws(() => apply(list, { action, id: 1 }), (error) => {
      assert.ok(error instanceof OpenTaskChildrenError);
      assert.deepEqual(error.childIds, [3, 4]);
      assert.match(error.message, /Complete or cancel open children #3, #4 first/);
      return true;
    });
    assert.equal(JSON.stringify(list), before);
  }
  list = apply(list, { action: "complete", id: 3 }, 4);
  list = apply(list, { action: "cancel", id: 4 }, 5);
  assert.equal(list.tasks[0]!.status, "pending");
  assert.equal(list.tasks[0]!.endedAt, undefined);
  const blocked = apply(apply(list, add), { action: "update", id: 1, dependencies: [5] });
  rejectChange(blocked, { action: "complete", id: 1 }, /dependency/);
  for (const action of ["complete", "cancel"] as const) {
    const closed = apply(list, { action, id: 1 }, 6);
    assert.equal(closed.tasks[0]!.startedAt, at(1));
    assert.equal(closed.tasks[0]!.endedAt, at(6));
    assert.equal(closed.tasks[3]!.status, "cancelled");
    assert.deepEqual(parseDeploymentTaskSnapshot(JSON.stringify(closed), "d-test"), closed);
  }
});

test("V2 cancelled sole children permit cancellation but never imply a parent start", () => {
  let list = apply(apply(emptyList(), add), add);
  for (const parentId of [1, 2]) {
    list = apply(list, { ...child, parentId });
    list = apply(list, { action: "cancel", id: parentId + 2 });
  }
  rejectChange(list, { action: "complete", id: 1 }, /start the parent/);
  list = apply(list, { action: "cancel", id: 2 });
  assert.equal(list.tasks[1]!.status, "cancelled");
  assert.equal(deploymentTaskDurationMs(list.tasks[1]!), undefined);
  list = apply(list, { action: "start", id: 1 }, 1);
  assert.equal(apply(list, { action: "complete", id: 1 }, 2).tasks[0]!.status, "completed");
});

test("V6 groups families in stored order and recomputes open intervals without mutating tasks", () => {
  const value = createDeploymentTaskSnapshot({ deploymentId: "d-clock", updatedAt: at(14), nextId: 5, tasks: [
    { id: 1, order: 1, status: "pending", text: "Verify persistence", dependencies: [], startedAt: at(0), estimateSeconds: 1800 },
    { id: 4, order: 2, status: "pending", text: "Publish", dependencies: [1] },
    { id: 2, order: 3, parentId: 1, status: "completed", text: "Check restore", dependencies: [], startedAt: at(2), endedAt: at(12) },
    { id: 3, order: 4, parentId: 1, status: "in_progress", text: "Check recovery", dependencies: [2], startedAt: at(14), estimateSeconds: 480 },
  ] });
  const before = JSON.stringify(value);
  const view = (minute: number) => formatDeploymentTaskSection(value, undefined, { asOf: at(minute) });
  assert.match(view(19), /1\/4 completed[\s\S]*tracking children · actual 19m · computed 15m so far · estimate 30m\n    ✓ #2 .*actual 10m\n    ▶ #3 Check recovery ← #2 · running 5m · estimate 8m\n  ○ #4 Publish ← #1/);
  assert.match(view(20), /actual 20m · computed 16m so far[\s\S]*running 6m/);
  assert.match(formatDeploymentTaskSection(value, undefined, { interrupted: true }), /interrupted · end unknown/);
  assert.equal(JSON.stringify(value), before);
  Object.assign(value.tasks[0]!, { status: "completed", endedAt: at(25) });
  assert.match(view(26), /inconsistent progress · total incomplete/);
  Object.assign(value.tasks[3]!, { status: "completed", endedAt: at(24) });
  assert.match(view(26), /3\/4 completed[\s\S]*actual 25m · computed 20m · estimate 30m/);
  assert.equal(view(26), view(35));
  value.tasks[3]!.endedAt = at(26);
  assert.match(view(27), /total incomplete/);
});

test("V6 sums overlapping and cancelled intervals before rounding, with explicit partial coverage", () => {
  const value = createDeploymentTaskSnapshot({ deploymentId: "d-clock", updatedAt: at(20), nextId: 4, tasks: [
    { id: 1, order: 1, status: "pending", text: "Root", dependencies: [], startedAt: at(0) },
    { id: 2, order: 2, parentId: 1, status: "cancelled", text: "A", dependencies: [], startedAt: at(1), endedAt: at(11) },
    { id: 3, order: 3, parentId: 1, status: "pending", text: "B", dependencies: [] },
  ] });
  const view = () => formatDeploymentTaskSection(value, undefined, { asOf: at(20) });
  assert.match(view(), /computed 10m so far · 1 of 2 timed · 1 pending/);
  Object.assign(value.tasks[2]!, { status: "completed", startedAt: at(9), endedAt: at(19) });
  assert.match(view(), /computed 20m so far/);
  for (const child of value.tasks.slice(1)) {
    child.startedAt = at(0);
    child.endedAt = "2026-12-16T09:00:00.999Z";
  }
  assert.match(view(), /computed 1s so far[\s\S]*cancelled · actual <1s/);
  value.tasks[1]!.endedAt = at(0);
  assert.match(view(), /actual 0s/);
  value.tasks[1]!.startedAt = at(1);
  assert.match(view(), /actual unavailable/);
  value.tasks[2]!.endedAt = "2026-12-16T09:05:30.999Z";
  assert.match(view(), /computed 5m 30s so far · 1 of 2 timed/);
  value.tasks[2]!.endedAt = "2026-12-16T10:05:00.000Z";
  assert.match(view(), /computed 1h 5m so far/);
  value.tasks[2]!.text = "x".repeat(MAX_DEPLOYMENT_TASK_SECTION_BYTES);
  assert.match(view(), /computed 1h 5m so far[\s\S]*1 task omitted/);
});
