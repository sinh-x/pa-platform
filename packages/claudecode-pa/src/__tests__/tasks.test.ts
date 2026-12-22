import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { formatCompactContext, formatContextLines, initialContextSnapshot } from "@pa-platform/pa-core/session-context";
import { readPublishedTodo } from "@pa-platform/pa-core/task-store";
import { beginClaudePublication, initializeClaudeTasks, readTaskPublication, deploymentTaskSnapshotPath, readDeploymentTaskSnapshot } from "@pa-platform/pa-core/task-snapshot";
import { handle } from "../bridge/hook.js";
import { recoverClaudePublication } from "../bridge/tasks.js";
import { CLAUDE_ORDINARY_TOOLS } from "../envelope.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cpa-task-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const session = "session-fixture", id = "d-task-fixture";
  const dir = join(root, "tasks", session), log = join(root, "activity.jsonl");
  const env = { CLAUDE_CONFIG_DIR: root, PA_CPA_SESSION_ID: session, PA_DEPLOYMENT_ID: id, PA_DEPLOYMENT_DIR: root, PA_ACTIVITY_LOG: log };
  const file = (id: number) => join(dir, `${id}.json`);
  const seed = (id: number, status = "pending", blockedBy: string[] = []) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file(id), JSON.stringify({ id: String(id), subject: `Task ${id}`, status, blockedBy }));
  };
  const hook = (event: string, tool_name: string, tool_input: Record<string, unknown>, tool_response?: unknown, session_id = session, trackOnly = false) => handle(event, { session_id, tool_name, tool_input, tool_response }, env, trackOnly, { reason: undefined });
  const create = (id: number) => hook("PostToolUse", "TaskCreate", { subject: `Task ${id}` }, { task: { id: String(id), subject: `Task ${id}` } });
  const path = deploymentTaskSnapshotPath(root);
  return { root, session, id, file, seed, hook, create, path, snapshot: () => readDeploymentTaskSnapshot(path, id), log: () => readFileSync(log, "utf8") };
}

test("native Task tools replace TodoWrite", () => {
  const tools: readonly string[] = CLAUDE_ORDINARY_TOOLS;
  for (const name of ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"]) assert.ok(tools.includes(name));
  assert.ok(!tools.includes("TodoWrite"));
});

test("refresh reflects native task IDs, completion, deletion and re-creation", t => {
  const f = fixture(t);
  for (const id of [1, 2, 3]) { f.seed(id); assert.equal(f.create(id), undefined); }
  f.seed(1, "completed");
  f.hook("PostToolUse", "TaskUpdate", { taskId: "1", status: "completed" }, { success: true, taskId: "1" });
  assert.deepEqual(f.snapshot().tasks.map(task => [task.id, task.status]), [[1, "completed"], [2, "pending"], [3, "pending"]]);
  unlinkSync(f.file(3));
  f.hook("PostToolUse", "TaskUpdate", { taskId: "3", status: "deleted" }, { success: true, taskId: "3" });
  f.seed(4); f.create(4);
  assert.equal(f.snapshot().nextId, 5);
  assert.equal(f.snapshot().tasks[2]?.status, "cancelled");
  assert.equal(f.log().match(/task_snapshot_updated/g)?.length, 6);
  const before = readFileSync(f.path);
  f.hook("PostToolUse", "TaskCreate", {}, {}, "another-session");
  assert.match(f.log(), /task_snapshot_ignored/);
  assert.deepEqual(readFileSync(f.path), before);
  assert.match(f.hook("PreToolUse", "TaskUpdate", { taskId: "3", status: "in_progress" }) ?? "", /cancelled/);
});

test("PreToolUse denies conflicting, blocked, cyclic and terminal updates without writing", t => {
  const f = fixture(t);
  f.seed(1, "in_progress"); f.seed(2); f.seed(3, "pending", ["2"]); f.seed(4, "completed"); f.create(4);
  const before = readFileSync(f.path);
  for (const [update, reason] of [
    [{ taskId: "2", status: "in_progress" }, /Task #1 is already in progress/],
    [{ taskId: "3", status: "in_progress" }, /Dependency #2 is not completed/],
    [{ taskId: "3", addBlocks: ["2"] }, /cycle/],
    [{ taskId: "4", status: "pending" }, /completed/],
  ] as const) {
    const decision = JSON.parse(f.hook("PreToolUse", "TaskUpdate", update)!).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, reason);
  }
  assert.deepEqual(readFileSync(f.path), before);
});

test("a track-only session persists task results and never denies or checks a task call (PAP-423)", t => {
  const f = fixture(t);
  const track = (event: string, tool: string, input: Record<string, unknown>, response?: unknown, session?: string) => f.hook(event, tool, input, response, session, true);
  f.seed(1);
  assert.equal(track("PostToolUse", "TaskCreate", { subject: "Task 1" }, { task: { id: "1", subject: "Task 1" } }), undefined);
  assert.deepEqual(f.snapshot().tasks.map(task => [task.id, task.text, task.status]), [[1, "Task 1", "pending"]]);
  f.seed(1, "completed");
  assert.equal(track("PostToolUse", "TaskUpdate", { taskId: "1", status: "completed" }, { success: true, taskId: "1" }), undefined);
  assert.deepEqual(f.snapshot().tasks.map(task => [task.id, task.status]), [[1, "completed"]]);

  // A managed session denies reopening a completed task; a track-only session only records the call.
  const before = readFileSync(f.path);
  const reopen = { taskId: "1", status: "pending" };
  assert.match(f.hook("PreToolUse", "TaskUpdate", reopen) ?? "", /"permissionDecision":"deny"/);
  assert.equal(track("PreToolUse", "TaskUpdate", reopen), undefined);
  assert.deepEqual(readFileSync(f.path), before);

  f.seed(2);
  assert.equal(track("PostToolUse", "TaskCreate", { subject: "Task 2" }, { task: { id: "2", subject: "Task 2" } }, "another-session"), undefined);
  assert.match(f.log(), /task_snapshot_ignored/);
  assert.deepEqual(readFileSync(f.path), before);
});

test("missing list uses the accepted payload; persistence and lock errors never block a tool", t => {
  const f = fixture(t);
  assert.equal(f.create(1), undefined);
  assert.match(f.log(), /task_snapshot_fallback/);
  assert.equal(f.snapshot().tasks[0]?.text, "Task 1");
  const before = readFileSync(f.path);
  writeFileSync(`${f.path}.lock`, "fixture");
  assert.equal(f.create(2), undefined);
  assert.match(f.log(), /task_snapshot_persistence/);
  assert.deepEqual(readFileSync(f.path), before);
});

function published(t: TestContext) {
  const f = fixture(t);
  initializeClaudeTasks(f.root, f.id, f.session);
  const add = (id: number, metadata: object = {}, tracked = false) => f.hook("PostToolUse", "TaskCreate",
    { subject: "Test", metadata }, { task: { id: String(id), subject: "Test" } }, f.session, tracked);
  const change = (id: number, status: string, tracked = false, metadata?: object) => f.hook("PostToolUse", "TaskUpdate",
    { taskId: String(id), status, metadata }, { success: true, taskId: String(id) }, f.session, tracked);
  const read = () => readTaskPublication(f.path, f.id);
  const marker = () => JSON.parse(readFileSync(f.path + ".publication", "utf8"));
  return { ...f, add, change, read, marker };
}

test("V4/V10 hook metadata, pending transfer, tracked observation and explicit deletion", t => {
  const f = published(t);
  f.add(1, { estimateSeconds: 120, ignored: "private" });
  f.change(1, "in_progress");
  const start = f.snapshot().tasks[0]!.startedAt;
  assert.ok(start);
  f.add(2, { parentId: 1, estimateSeconds: 60 }, true);
  const early = { taskId: "1", status: "completed" };
  const prior = readFileSync(f.path);
  const reason = JSON.parse(f.hook("PreToolUse", "TaskUpdate", early)!).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /#2/);
  assert.ok(reason.length <= 2000);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(reason.split(label + ":").length, 2);
  assert.equal(f.hook("PreToolUse", "TaskUpdate", early, undefined, f.session, true), undefined);
  assert.match(f.hook("PreToolUse", "TaskUpdate", { taskId: "2", status: "in_progress" })!, /already in progress/);
  for (const metadata of [{ parentId: 2 }, { estimateSeconds: -1 }, { parentId: 99 }]) {
    assert.match(f.hook("PreToolUse", "TaskCreate", { metadata })!, /deny/);
    assert.equal(f.hook("PreToolUse", "TaskCreate", { metadata }, undefined, f.session, true), undefined);
  }
  assert.match(f.hook("PreToolUse", "TaskUpdate", { taskId: "2", metadata: { parentId: 7 } })!, /deny/);
  assert.deepEqual(readFileSync(f.path), prior);
  f.change(1, "pending");
  f.change(2, "in_progress", true, { parentId: 1 });
  f.seed(1); f.seed(2, "in_progress"); f.seed(3);
  f.create(3);
  assert.equal(f.read().snapshot?.tasks[0]?.startedAt, start);
  assert.equal(f.snapshot().tasks[1]?.estimateSeconds, 60);
  assert.ok(f.snapshot().tasks[1]?.startedAt);
  assert.doesNotMatch(readFileSync(f.path, "utf8"), /private/);
  unlinkSync(f.file(2)); f.change(2, "deleted");
  assert.ok(f.snapshot().tasks[1]?.endedAt);
  assert.equal(f.snapshot().tasks[1]?.status, "cancelled");
  assert.equal(f.marker().phase, "current");
  assert.match(f.marker().sha256, /^[0-9a-f]{64}$/);
});

test("V4 conflict stays unavailable across fallback, mixed scans and interrupted publication", t => {
  const f = published(t);
  f.add(1); f.add(2);
  f.change(1, "in_progress");
  const prior = readFileSync(f.path);
  f.change(2, "in_progress", true);
  assert.equal(f.marker().phase, "conflict");
  f.change(1, "pending");
  f.seed(1, "in_progress"); f.seed(2);
  f.change(2, "pending");
  f.seed(1); f.change(1, "pending");
  assert.deepEqual(readFileSync(f.path), prior);
  const label = "Task timing unavailable · last update unverified";
  assert.equal(f.read().notice, label);
  const snapshot = initialContextSnapshot({ cwd: f.root, todo: readPublishedTodo(f.path, f.id) }, { env: {} });
  assert.ok(formatCompactContext(snapshot).includes(label));
  assert.ok(formatContextLines(snapshot).includes(label));
  assert.ok(!formatCompactContext(snapshot, { hideTasks: true }).includes(label));
  assert.equal(snapshot.todo.active, undefined);
  beginClaudePublication(f.path, f.id);
  assert.equal(f.read().notice, label);
  unlinkSync(f.path + ".publication");
  assert.equal(f.read().notice, label);
});

test("V4 invalid accepted metadata, reopen, digest mismatch and reversed delivery preserve evidence", t => {
  for (const failure of ["nested", "rewrite", "estimate", "reopen", "reversed", "digest", "self"]) {
    const f = published(t);
    f.add(1); f.change(1, "in_progress"); f.add(2, { parentId: 1 });
    if (failure === "reopen") f.change(2, "completed");
    const before = readFileSync(f.path);
    if (failure === "nested") f.add(3, { parentId: 2 }, true);
    if (failure === "self") f.add(3, { parentId: 3 }, true);
    if (failure === "rewrite") f.change(2, "pending", true, { parentId: 3 });
    if (failure === "estimate") f.add(3, { estimateSeconds: 0 }, true);
    if (failure === "reopen") f.change(2, "pending", true);
    if (failure === "reversed") { f.seed(1, "completed"); f.seed(2); f.change(1, "in_progress"); }
    if (failure === "digest") writeFileSync(f.path + ".publication", JSON.stringify({ ...f.marker(), sha256: "0".repeat(64) }));
    assert.equal(f.read().snapshot, undefined, failure);
    assert.deepEqual(readFileSync(f.path), before);
  }
});

test("V4 late children retain endpoints and unrelated refresh cannot manufacture a start", t => {
  const f = published(t);
  f.add(1); f.change(1, "in_progress"); f.change(1, "completed");
  f.add(2, { parentId: 1 }, true);
  assert.ok(f.read().snapshot?.tasks[0]?.endedAt);
  assert.match(f.read().notice!, /incomplete/);
  const other = published(t);
  other.seed(1, "in_progress"); other.seed(2); other.create(2);
  assert.equal(other.read().snapshot?.tasks[0]?.startedAt, undefined);
  other.change(1, "in_progress");
  assert.equal(other.read().snapshot?.tasks[0]?.startedAt, undefined);
});

test("V4 owner recovery rejects a mixed scan, requires stable identity and preserves stamps", t => {
  const f = published(t);
  f.add(1); f.add(2); f.change(1, "in_progress");
  const start = f.snapshot().tasks[0]!.startedAt;
  f.change(2, "in_progress", true);
  let rev = 0;
  const host = {
    revision: () => String(rev),
    read: () => {
      const [a, b] = f.snapshot().tasks;
      // A was sampled active before both rows moved to pending.
      rev++;
      return [a!, b!];
    },
    confirmsIdentity: () => true,
  };
  const recover = () => recoverClaudePublication(f.root, f.id, f.session, host);
  assert.throws(recover);
  assert.equal(f.marker().phase, "conflict");
  host.read = () => f.snapshot().tasks.map(task => ({ ...task, status: "pending" as const }));
  host.confirmsIdentity = () => false;
  assert.throws(recover);
  host.confirmsIdentity = () => true;
  recover();
  assert.equal(f.read().snapshot?.tasks[0]?.startedAt, start);
  assert.equal(f.read().snapshot?.tasks[0]?.status, "pending");
});

test("V10 managed Claude bounds many children and retains accepted tracked close", t => {
  const f = published(t);
  f.add(1); f.change(1, "in_progress");
  for (let i = 2; i <= 23; i++) f.add(i, { parentId: 1 });
  const reason = JSON.parse(f.hook("PreToolUse", "TaskUpdate", { taskId: "1", status: "deleted" })!).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.length <= 2000);
  assert.match(reason, /#2, #3.*2 more/);
  assert.equal(f.change(1, "completed", true), undefined);
  assert.ok(f.read().snapshot?.tasks[0]?.endedAt);
  assert.match(f.read().notice!, /incomplete/);
});

test("native creation metadata must agree with the accepted request", t => {
  const f = published(t);
  const before = readFileSync(f.path);
  f.seed(1);
  writeFileSync(f.file(1), JSON.stringify({ id: "1", subject: "Test", status: "pending", metadata: { estimateSeconds: 90 } }));
  f.add(1, { estimateSeconds: 60 }, true);
  assert.equal(f.marker().phase, "conflict");
  assert.deepEqual(readFileSync(f.path), before);
});
