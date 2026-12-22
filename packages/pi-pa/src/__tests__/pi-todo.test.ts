import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES,
  createDeploymentTaskSnapshot,
  deploymentTaskSnapshotPath,
  readActivityEvents,
  readDeploymentTaskSnapshot,
  readTaskPublication,
  writeDeploymentTaskSnapshot,
  type DeploymentTaskSnapshot,
} from "@pa-platform/pa-core";
import { piTrackedRuntime } from "../run.js";
import { Check } from "typebox/value";
import {
  TodoParams,
  TodoStore,
  boundTodoText,
  createTodoModule,
  createTodoTool,
  reconstructTodoState,
  type TodoDetails,
  type TodoInput,
  type TodoTask,
} from "../pi-extension/todo.js";
import type { PiRuntime, PiToolDefinition } from "../pi-extension/index.js";

function tasks(store: TodoStore): TodoTask[] {
  return store.snapshot().tasks;
}

function add(store: TodoStore, text: string, dependencies?: number[]): TodoDetails {
  return store.apply({ action: "add", text, ...(dependencies ? { dependencies } : {}) });
}

function assertIncludes(actual: string | undefined, expected: string): void {
  assert.match(actual ?? "", new RegExp(expected));
}

function resultEntry(details: TodoDetails): unknown {
  return {
    type: "message",
    message: { role: "toolResult", toolName: "todo", details },
  };
}

const DEEP_TASK_COUNT = 20_000;

function deepReverseTopologicalDetails(): TodoDetails {
  return {
    action: "list",
    nextId: DEEP_TASK_COUNT + 1,
    tasks: Array.from({ length: DEEP_TASK_COUNT }, (_, index) => {
      const id = DEEP_TASK_COUNT - index;
      return {
        id,
        text: "x",
        status: "pending",
        order: index + 1,
        dependencies: id === 1 ? [] : [id - 1],
      };
    }),
  };
}

test("todo schema exposes the approved lifecycle and strict typed fields", () => {
  const tool = createTodoTool(new TodoStore());
  for (const action of ["list", "add", "update", "start", "complete", "cancel", "reorder"]) {
    assert.equal(Check(TodoParams, { action }), true);
  }
  assert.equal(Check(TodoParams, { action: "toggle" }), false);
  assert.equal(Check(TodoParams, { action: "start", id: 0 }), false);
  assert.equal(tool.name, "todo");
  assert.equal(tool.executionMode, "sequential");
  assert.deepEqual(tool.promptGuidelines, [
    "For work with two or more steps, initialize tasks after discovery and before the first target-repository mutation.",
    "Before switching tasks, finish or cancel the active task unless starting its child. On add, use optional parentId and estimateSeconds. Start the parent first and close it separately after all children.",
    "Before shutdown, complete or cancel any active task.",
    "Use todo list before mutating tasks when task IDs or current state are uncertain.",
  ]);
});

test("todo lifecycle keeps monotonic IDs, complete snapshots, and stable order", () => {
  const store = new TodoStore();
  assert.deepEqual(store.apply({ action: "list" }), { action: "list", tasks: [], nextId: 1 });
  add(store, "Question");
  add(store, "Todo");
  const third = add(store, "Context");
  assert.equal(third.nextId, 4);
  assert.deepEqual(third.tasks.map(({ id, text, order, status }) => ({ id, text, order, status })), [
    { id: 1, text: "Question", order: 1, status: "pending" },
    { id: 2, text: "Todo", order: 2, status: "pending" },
    { id: 3, text: "Context", order: 3, status: "pending" },
  ]);

  store.apply({ action: "update", id: 2, text: "Session todo" });
  store.apply({ action: "start", id: 2 });
  store.apply({ action: "reorder", id: 3, beforeId: 1 });
  store.apply({ action: "complete", id: 2 });
  const final = store.apply({ action: "cancel", id: 1 });
  assert.deepEqual(final.tasks.map(({ id, text, order, status }) => ({ id, text, order, status })), [
    { id: 3, text: "Context", order: 1, status: "pending" },
    { id: 1, text: "Question", order: 2, status: "cancelled" },
    { id: 2, text: "Session todo", order: 3, status: "completed" },
  ]);
  assert.equal(add(store, "Packaging").tasks.at(-1)?.id, 4);
});

test("starting a second task returns the prior active task to pending", () => {
  const store = new TodoStore();
  add(store, "First");
  add(store, "Second");
  store.apply({ action: "start", id: 1 });
  const second = store.apply({ action: "start", id: 2 });
  assert.equal(second.tasks.find((task) => task.id === 1)?.status, "pending");
  assert.equal(second.tasks.find((task) => task.id === 2)?.status, "in_progress");
  assert.equal(second.tasks.filter((task) => task.status === "in_progress").length, 1);
});

test("dependency validation rejects unknown IDs, self-dependencies, cycles, and incomplete completion atomically", () => {
  const store = new TodoStore();
  add(store, "Foundation");
  add(store, "Feature", [1]);

  const assertRejectedWithoutMutation = (mutation: Parameters<TodoStore["apply"]>[0], pattern: RegExp) => {
    const before = store.snapshot();
    const rejected = store.apply(mutation);
    assert.match(rejected.error ?? "", pattern);
    assert.deepEqual(rejected.tasks, before.tasks);
    assert.equal(rejected.nextId, before.nextId);
  };

  assertRejectedWithoutMutation({ action: "add", text: "Unknown", dependencies: [99] }, /#99/);
  assertRejectedWithoutMutation({ action: "update", id: 1, dependencies: [1] }, /itself/);
  assertRejectedWithoutMutation({ action: "update", id: 1, dependencies: [2] }, /cycle/i);
  assertRejectedWithoutMutation({ action: "complete", id: 2 }, /#1 is not completed/);
  assertRejectedWithoutMutation({ action: "start", id: 2 }, /#1 is not completed/);

  store.apply({ action: "complete", id: 1 });
  assert.equal(store.apply({ action: "complete", id: 2 }).tasks.find((task) => task.id === 2)?.status, "completed");
});

test("TodoStore iteratively validates deep reverse-topological acyclic and cyclic mutations", () => {
  const store = new TodoStore();
  const details = deepReverseTopologicalDetails();
  assert.ok(Buffer.byteLength(JSON.stringify(details)) < MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES);
  store.restore(details);

  const acyclic = store.apply({ action: "update", id: 1, dependencies: [] });
  assert.equal(acyclic.error, undefined);
  assert.equal(acyclic.tasks.length, DEEP_TASK_COUNT);

  const cyclic = store.apply({ action: "update", id: 1, dependencies: [DEEP_TASK_COUNT] });
  assert.match(cyclic.error ?? "", /Dependency cycle detected/);
  assert.deepEqual(cyclic.tasks.at(-1)?.dependencies, []);
});

test("cancelled dependencies remain unsatisfied and terminal tasks reject every mutation", () => {
  const store = new TodoStore();
  add(store, "Dependency");
  add(store, "Dependent", [1]);
  store.apply({ action: "cancel", id: 1 });
  assert.match(store.apply({ action: "complete", id: 2 }).error ?? "", /not completed/);

  for (const mutation of [
    { action: "update", id: 1, text: "Reopen" },
    { action: "start", id: 1 },
    { action: "complete", id: 1 },
    { action: "cancel", id: 1 },
    { action: "reorder", id: 1 },
  ] as const) {
    const before = store.snapshot();
    const rejected = store.apply(mutation);
    assert.match(rejected.error ?? "", /cancelled/);
    assert.deepEqual(rejected.tasks, before.tasks);
  }
});

test("unknown targets and invalid reorder operations retain the prior snapshot", () => {
  const store = new TodoStore();
  add(store, "One");
  add(store, "Two");
  const before = store.snapshot();
  for (const mutation of [
    { action: "start", id: 99 },
    { action: "reorder", id: 1, beforeId: 99 },
    { action: "reorder", id: 1, beforeId: 1 },
  ] as const) {
    const rejected = store.apply(mutation);
    assert.ok(rejected.error);
    assert.deepEqual(rejected.tasks, before.tasks);
    assert.equal(rejected.nextId, before.nextId);
  }
});

test("managed Todo registers once and preserves add, list, and active-branch restore", async () => {
  const tools: Array<PiToolDefinition<TodoInput, TodoDetails>> = [];
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  const runtime: PiRuntime = {
    registerTool: (tool) => { tools.push(tool as PiToolDefinition<TodoInput, TodoDetails>); },
    on: ((event: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(event, handler); }) as NonNullable<PiRuntime["on"]>,
  };
  createTodoModule({ env: {} })(runtime);
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.name, "todo");

  const tool = tools[0]!;
  const added = await tool.execute("todo-managed-add", { action: "add", text: "active branch task" }, undefined, undefined, undefined);
  assertIncludes(added.content[0]?.text, "Task added");
  const listed = await tool.execute("todo-managed-list", { action: "list" }, undefined, undefined, undefined);
  assertIncludes(listed.content[0]?.text, "active branch task");

  await tool.execute("todo-managed-other-branch", { action: "add", text: "inactive branch task" }, undefined, undefined, undefined);
  handlers.get("session_tree")?.({}, { sessionManager: { getBranch: () => [resultEntry(added.details)] } });
  const restored = await tool.execute("todo-managed-restored-list", { action: "list" }, undefined, undefined, undefined);
  assertIncludes(restored.content[0]?.text, "active branch task");
  assert.doesNotMatch(restored.content[0]?.text ?? "", /inactive branch task/);
});

test("active-branch reconstruction selects the latest todo snapshot and isolates sessions", () => {
  const source = new TodoStore();
  const first = add(source, "Question");
  const second = add(source, "Todo");
  const restored = new TodoStore();

  reconstructTodoState(restored, [
    resultEntry(first),
    { type: "message", message: { role: "toolResult", toolName: "bash", details: second } },
    resultEntry(second),
  ]);
  assert.deepEqual(tasks(restored).map((task) => task.text), ["Question", "Todo"]);
  assert.equal(restored.snapshot().nextId, 3);

  reconstructTodoState(restored, [resultEntry(first)]); // tree navigation to the earlier leaf
  assert.deepEqual(tasks(restored).map((task) => task.text), ["Question"]);
  assert.equal(restored.snapshot().nextId, 2);

  reconstructTodoState(restored, []); // new or separate session
  assert.deepEqual(tasks(restored), []);
  assert.equal(restored.snapshot().nextId, 1);
});

test("managed lifecycle and every todo result synchronously persist the complete active-branch snapshot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-todo-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deploymentId = "d-pi-todo";
  const env = {
    PA_DEPLOYMENT_ID: deploymentId,
    PA_DEPLOYMENT_DIR: root,
    PA_ACTIVITY_LOG: join(root, "activity.jsonl"),
  };
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  let tool: PiToolDefinition<TodoInput, TodoDetails> | undefined;
  let writes = 0;
  const runtime = {
    on(event: string, handler: (event: unknown, context: unknown) => unknown) { handlers.set(event, handler); },
    registerTool(candidate: PiToolDefinition) { tool = candidate as unknown as typeof tool; },
  } as unknown as PiRuntime;
  createTodoModule({
    env,
    now: () => "2026-08-29T12:34:56.000Z",
    writeSnapshot(path: string, value: DeploymentTaskSnapshot) {
      writes++;
      writeDeploymentTaskSnapshot(path, value);
    },
  })(runtime);

  const source = new TodoStore();
  const first = add(source, "Discover");
  handlers.get("session_start")?.({}, { sessionManager: { getBranch: () => [resultEntry(first)] } });
  assert.equal(writes, 1);
  assert.deepEqual(readDeploymentTaskSnapshot(deploymentTaskSnapshotPath(root), deploymentId).tasks.map((task) => task.text), ["Discover"]);

  const second = add(source, "Implement", [1]);
  handlers.get("session_tree")?.({}, { sessionManager: { getBranch: () => [resultEntry(first), resultEntry(second)] } });
  assert.equal(writes, 2);
  assert.deepEqual(readDeploymentTaskSnapshot(deploymentTaskSnapshotPath(root), deploymentId).tasks.map((task) => task.text), ["Discover", "Implement"]);

  assert.ok(tool);
  const added = await tool.execute("todo-result", { action: "add", text: "Verify" }, undefined, undefined, undefined);
  assert.equal(writes, 3);
  assert.equal(added.details.tasks.length, 3);
  const persisted = readDeploymentTaskSnapshot(deploymentTaskSnapshotPath(root), deploymentId);
  assert.equal(persisted.nextId, 4);
  assert.deepEqual(persisted.tasks, added.details.tasks);
  assert.equal(statSync(deploymentTaskSnapshotPath(root)).mode & 0o777, 0o600);

  const rejected = await tool.execute("todo-rejected", { action: "start", id: 2 }, undefined, undefined, undefined);
  assert.ok(rejected.details.error);
  assert.equal(writes, 4);
  assert.deepEqual(readDeploymentTaskSnapshot(deploymentTaskSnapshotPath(root), deploymentId).tasks, rejected.details.tasks);
});

test("snapshot write failure is non-fatal, preserves prior evidence, and records bounded diagnostics", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-todo-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deploymentId = "d-pi-failure";
  const sentinel = "todo-snapshot-synthetic-value";
  const activityPath = join(root, "activity.jsonl");
  const path = deploymentTaskSnapshotPath(root);
  const prior = createDeploymentTaskSnapshot({
    deploymentId,
    updatedAt: "2026-08-29T12:34:00.000Z",
    nextId: 2,
    tasks: [{ id: 1, text: "Prior evidence", status: "completed", order: 1, dependencies: [] }],
  });
  writeDeploymentTaskSnapshot(path, prior);

  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  let tool: PiToolDefinition | undefined;
  const runtime = {
    on(event: string, handler: (event: unknown, context: unknown) => unknown) { handlers.set(event, handler); },
    registerTool(candidate: PiToolDefinition) { tool = candidate; },
  } as unknown as PiRuntime;
  createTodoModule({
    env: { PA_DEPLOYMENT_ID: deploymentId, PA_DEPLOYMENT_DIR: root, PA_ACTIVITY_LOG: activityPath, PAP_214_TOKEN: sentinel },
    writeSnapshot: () => { throw new Error(`injected failure ${sentinel} ${"x".repeat(2_000)}`); },
  })(runtime);

  assert.doesNotThrow(() => handlers.get("session_start")?.({}, { sessionManager: { getBranch: () => [] } }));
  assert.ok(tool);
  await assert.doesNotReject(() => tool.execute("todo-list", { action: "list" }, undefined, undefined, undefined));
  assert.deepEqual(readDeploymentTaskSnapshot(path, deploymentId), prior);
  const diagnostics = readActivityEvents(activityPath);
  assert.equal(diagnostics.length, 2);
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.kind, "error");
    assert.equal(diagnostic.partType, "task_snapshot_persistence");
    assert.match(diagnostic.body, /^Could not persist deployment task snapshot: injected failure/);
    assert.match(diagnostic.body, new RegExp(sentinel));
    assert.ok(diagnostic.body.length <= 500);
  }
  const auditPath = join(root, "pi-redaction-audit.jsonl");
  const audit = readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { surfaceId: string; ruleId: string });
  assert.equal(audit.filter((record) => record.surfaceId === "activity" && record.ruleId === "configured-value").length, 2);
  assert.equal(audit.filter((record) => record.surfaceId === "todo-diagnostic" && record.ruleId === "configured-value").length, 2);
  assert.equal(statSync(auditPath).mode & 0o777, 0o600);
});

test("rejected tool mutations still return complete details and bounded text", async () => {
  const store = new TodoStore();
  const tool = createTodoTool(store);
  add(store, "x".repeat(60_000));
  for (let index = 0; index < 2_100; index++) add(store, `task-${index}`);

  const listed = await tool.execute("todo-list", { action: "list" }, undefined, undefined, undefined);
  assert.equal(listed.details.tasks.length, 2_101);
  assert.equal(listed.details.nextId, 2_102);
  assert.ok(Buffer.byteLength(listed.content[0]!.text, "utf8") <= 50 * 1024);
  assert.ok(listed.content[0]!.text.split("\n").length <= 2_000);
  assert.match(listed.content[0]!.text, /truncated todo result/);
  assert.match(boundTodoText("z".repeat(60_000)), /truncated todo result/);

  const rejected = await tool.execute("todo-error", { action: "update", id: 9_999, text: "missing" }, undefined, undefined, undefined);
  assert.ok(rejected.details.error);
  assert.equal(rejected.details.tasks.length, 2_101);
});

test("V3/V10 Pi branch details survive failed rename and early parent closure", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-branch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = deploymentTaskSnapshotPath(root), id = "d-fixture";
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  let tool!: PiToolDefinition<TodoInput, TodoDetails>;
  let fail = false, writes = 0;
  const pi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => void) { handlers.set(name, fn); },
    registerTool(value: typeof tool) { tool = value; },
  } as unknown as PiRuntime;
  const options = { env: { PA_DEPLOYMENT_DIR: root, PA_DEPLOYMENT_ID: id }, sessionLocalOnly: true,
    writeSnapshot(file: string, snapshot: DeploymentTaskSnapshot) {
      writes++;
      writeDeploymentTaskSnapshot(file, snapshot, fail ? { rename() { throw Error("rename failed"); } } : {});
    } };
  const call = (input: TodoInput) => tool.execute("branch", input, undefined, undefined, undefined);
  createTodoModule(options)(pi);
  await call({ action: "add", text: "Plain" });
  assert.equal(writes, 0);
  createTodoModule({ ...options, publishSnapshot: true })(pi);
  await call({ action: "add", text: "Root A" });
  await call({ action: "add", text: "Other" });
  await call({ action: "add", text: "Child", parentId: 1, estimateSeconds: 30 });
  await call({ action: "start", id: 1 });
  const a = (await call({ action: "start", id: 3 })).details;
  assert.ok(a.tasks[2]?.startedAt);
  const denied = await call({ action: "complete", id: 1 });
  assert.deepEqual(denied.details.tasks, a.tasks);
  assert.match(denied.content[0]!.text, /#3/);
  const before = readFileSync(path);
  const bStore = new TodoStore(() => "2026-01-01T00:00:00.000Z");
  add(bStore, "Other"); add(bStore, "Root B");
  bStore.apply({ action: "add", text: "B", parentId: 2, estimateSeconds: 60 });
  bStore.apply({ action: "start", id: 2 });
  bStore.apply({ action: "start", id: 3 });
  const b = bStore.apply({ action: "complete", id: 3 });
  const restore = (details: TodoDetails) => handlers.get("session_tree")!({}, { sessionManager: { getBranch: () => [resultEntry(details)] } });
  fail = true;
  restore(b);
  assert.deepEqual((await call({ action: "list" })).details.tasks, b.tasks);
  assert.deepEqual(readFileSync(path), before);
  const stale = readTaskPublication(path, id, "pi");
  assert.equal(stale.frozenAt, stale.snapshot?.updatedAt);
  assert.match(stale.notice!, /session branch unverified/);
  assert.equal(stale.unverifiedSave, true);
  assert.deepEqual(stale.snapshot?.tasks, a.tasks);
  fail = false;
  restore(b);
  assert.deepEqual(readTaskPublication(path, id, "pi").snapshot?.tasks, b.tasks);
  assert.ok(readTaskPublication(path, id, "pi").frozenAt);
  assert.equal(readTaskPublication(path, id, "pi", s => JSON.stringify(s.tasks) === JSON.stringify(b.tasks)).notice, undefined);
  restore(a);
  assert.deepEqual((await call({ action: "list" })).details.tasks, a.tasks);
  for (let i = 0; i < 22; i++) await call({ action: "add", text: "Child", parentId: 1 });
  const text = (await call({ action: "cancel", id: 1 })).content[0]!.text;
  assert.match(text, /3 more/);
  assert.ok(text.length <= 2000);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(label + ":").length, 2);
});

test("tracked Pi confirms only successful publications from its active session", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-confirm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "deployment");
  mkdirSync(dir);
  const path = deploymentTaskSnapshotPath(dir);
  const env = { PA_TRACK_ONLY: "1", PA_DEPLOYMENT_DIR: dir, PA_DEPLOYMENT_ID: "d-123abc" };
  const trace: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  let tool!: PiToolDefinition<TodoInput, TodoDetails>;
  const pi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => void) { handlers.set(name, fn); },
    registerTool(value: typeof tool) { tool = value; },
  } as unknown as PiRuntime;
  const options = {
    env, sessionLocalOnly: true, publishSnapshot: true,
    startPublisher(id: string, sessionId: string) {
      trace.push("open " + id + " " + sessionId);
      return {
        sessionId,
        invalidate() { trace.push("invalidate"); },
        published(snapshot: DeploymentTaskSnapshot) {
          trace.push(readFileSync(path, "utf8") === JSON.stringify(snapshot) + "\n" ? "published" : "wrong bytes");
        },
        close() { trace.push("close " + sessionId); },
      };
    },
  };
  const event = (name: string, sessionId = "a") => handlers.get(name)!({}, {
    sessionManager: { getBranch: () => [], getSessionId: () => sessionId },
  });
  for (const override of [{ publishSnapshot: false }, { sessionLocalOnly: false }, { env: { ...env, PA_TRACK_ONLY: "0" } }]) {
    createTodoModule({ ...options, ...override })(pi);
    event("session_start");
    assert.deepEqual(trace.splice(0), []);
    assert.equal(handlers.has("session_before_tree"), false);
  }
  createTodoModule(options)(pi);
  event("session_start");
  assert.deepEqual(trace.splice(0), ["open d-123abc a", "published"]);
  for (const name of ["session_before_tree", "session_before_switch", "session_before_fork"]) {
    event(name);
    assert.deepEqual(trace.splice(0), ["invalidate"], "cancelled transition must stay invalid");
    await tool.execute("list", { action: "list" }, undefined, undefined, undefined);
    assert.deepEqual(trace.splice(0), ["invalidate", "published"]);
  }
  const previous = readFileSync(path);
  renameSync(dir, join(root, "saved"));
  writeFileSync(dir, "unwritable deployment path");
  event("session_tree");
  await tool.execute("add", { action: "add", text: "new task" }, undefined, undefined, undefined);
  assert.deepEqual(trace.splice(0), ["invalidate", "invalidate"]);
  rmSync(dir);
  renameSync(join(root, "saved"), dir);
  assert.deepEqual(readFileSync(path), previous);
  event("session_tree");
  assert.deepEqual(trace.splice(0), ["invalidate", "published"]);
  event("session_start", "b");
  assert.deepEqual(trace.splice(0), ["invalidate", "close a", "open d-123abc b", "published"]);
  event("session_shutdown", "b");
  assert.deepEqual(trace.splice(0), ["close b"]);
});

test("V3 disabled tracked utilities omit the task extension", () => {
  const runtime = piTrackedRuntime({ env: { PA_RUN_UTILITIES: "0" }, utilitiesExtensionPath: "task-extension" });
  const command = runtime.command({ hooks: { resources: ["pi.track@1"], selected: new Map() }, sessionId: "session", primerPath: "primer", skills: [], request: { passthrough: [] } } as unknown as Parameters<typeof runtime.command>[0]);
  assert.ok(!command.args.includes("task-extension"));
});
