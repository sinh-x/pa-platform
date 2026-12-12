import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { deploymentTaskSnapshotPath, readDeploymentTaskSnapshot } from "@pa-platform/pa-core/task-snapshot";
import { handle } from "../bridge/hook.js";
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
  const hook = (event: string, tool_name: string, tool_input: Record<string, unknown>, tool_response?: unknown, session_id = session, trackOnly = false) => handle(event, { session_id, tool_name, tool_input, tool_response }, env, trackOnly);
  const create = (id: number) => hook("PostToolUse", "TaskCreate", { subject: `Task ${id}` }, { task: { id: String(id), subject: `Task ${id}` } });
  const path = deploymentTaskSnapshotPath(root);
  return { file, seed, hook, create, path, snapshot: () => readDeploymentTaskSnapshot(path, id), log: () => readFileSync(log, "utf8") };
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
