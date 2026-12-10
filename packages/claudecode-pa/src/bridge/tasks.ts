import { closeSync, lstatSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  createDeploymentTaskSnapshot, deploymentTaskSnapshotPath, MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES,
  readDeploymentTaskSnapshot, writeDeploymentTaskSnapshot, type DeploymentTask,
} from "@pa-platform/pa-core/task-snapshot";
import { fromExternalTaskList, validateExternalTaskUpdate, type ExternalTaskList, type ExternalTaskUpdate } from "@pa-platform/pa-core/task-store";

interface TaskPayload {
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
}
type Observe = (kind: "text" | "error", body: string, partType: string) => void;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected task object");
  return value as Record<string, unknown>;
}

function taskId(value: unknown): number {
  const id = typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid task ID");
  return id;
}

function dependencies(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Invalid dependencies");
  return [...new Set(value.map(taskId))];
}

function subject(value: unknown): string {
  if (typeof value !== "string") throw new Error("Missing task subject");
  return value;
}

function update(input: Record<string, unknown>): ExternalTaskUpdate {
  const status = input["status"] === "deleted" ? "cancelled" : input["status"];
  if (status !== undefined && status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "cancelled") throw new Error("Unknown task status");
  return {
    id: taskId(input["taskId"]), status, addBlockedBy: dependencies(input["addBlockedBy"]), addBlocks: dependencies(input["addBlocks"]),
    ...(input["subject"] !== undefined ? { text: subject(input["subject"]) } : {}),
  };
}

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function readList(dir: string): DeploymentTask[] | undefined {
  let names: string[];
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error("Task directory is not a directory");
    names = readdirSync(dir);
  } catch (error) { if (errno(error) === "ENOENT") return undefined; throw error; }
  const tasks: DeploymentTask[] = [];
  let total = 0;
  for (const name of names) {
    if (!/^[1-9][0-9]*\.json$/.test(name)) continue;
    const path = resolve(dir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || total + stat.size > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw new Error("Invalid native task file");
    const bytes = readFileSync(path);
    total += bytes.length;
    if (total > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw new Error("Native task list is too large");
    const item = record(JSON.parse(bytes.toString("utf8")));
    const id = taskId(item["id"]);
    const status = item["status"];
    if (`${id}.json` !== name || (status !== "pending" && status !== "in_progress" && status !== "completed")) throw new Error("Invalid native task record");
    tasks.push({ id, text: subject(item["subject"]), status, dependencies: dependencies(item["blockedBy"]), order: 0 });
  }
  return tasks;
}

function withSnapshotLock(path: string, action: () => void): void {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 250;
  let fd: number;
  for (;;) {
    try { fd = openSync(lock, "wx", 0o600); break; }
    catch (error) {
      if (errno(error) !== "EEXIST" || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { action(); } finally { closeSync(fd); unlinkSync(lock); }
}

/** Task evidence is fail-open; only a known lifecycle violation returns a denial. */
export function handleTaskEvent(event: string, payload: TaskPayload, env: NodeJS.ProcessEnv, observe: Observe): string | undefined {
  const check = event === "PreToolUse" && payload.tool_name === "TaskUpdate";
  const persist = event === "PostToolUse" && (payload.tool_name === "TaskCreate" || payload.tool_name === "TaskUpdate");
  if (!check && !persist) return;
  const deploymentId = env["PA_DEPLOYMENT_ID"], deployDir = env["PA_DEPLOYMENT_DIR"], session = env["PA_CPA_SESSION_ID"];
  if (!deploymentId || !deployDir || !session) return;
  const report: Observe = (...args) => { try { observe(...args); } catch { /* observation only */ } };
  if (session !== payload.session_id) {
    report("text", "Ignored task evidence from a session other than the PA launch.", "task_snapshot_ignored");
    return;
  }
  try {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session)) throw new Error("Invalid CPA session ID");
    const dir = resolve(env["CLAUDE_CONFIG_DIR"] || resolve(homedir(), ".claude"), "tasks", session);
    const path = deploymentTaskSnapshotPath(deployDir);
    const prior = () => {
      try { return readDeploymentTaskSnapshot(path, deploymentId); }
      catch (error) { if (errno(error) === "ENOENT") return undefined; throw error; }
    };
    const input = payload.tool_input ?? {};
    if (check) {
      const before = prior();
      const live = readList(dir);
      const current = live ? fromExternalTaskList(live, before) : before;
      if (!current) return;
      const result = validateExternalTaskUpdate(current, update(input));
      if ("error" in result) return result.error;
      return;
    }
    const response = record(payload.tool_response);
    const creating = payload.tool_name === "TaskCreate";
    if (!creating && response["success"] !== true) return;
    const created = creating ? record(response["task"]) : undefined;
    const id = taskId(created?.["id"] ?? response["taskId"]);
    if (!creating && id !== taskId(input["taskId"])) throw new Error("Task response ID mismatch");
    withSnapshotLock(path, () => {
      const before = prior();
      const live = readList(dir);
      let list: ExternalTaskList;
      if (live) list = fromExternalTaskList(live, before);
      else {
        report("text", "Native task list is missing; using the accepted tool result to update task status.", "task_snapshot_fallback");
        const current = before ?? { tasks: [], nextId: 1 };
        if (created) {
          list = fromExternalTaskList([...current.tasks.filter(task => task.id !== id), {
            id, text: subject(created["subject"]), status: "pending", dependencies: [], order: 0,
          }], current);
        } else {
          const result = validateExternalTaskUpdate(current, update(input));
          if ("error" in result) throw new Error("Task update could not be projected");
          list = result.list;
        }
      }
      writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({ deploymentId, ...list }));
      report("text", `${creating ? "Created" : "Updated"} task #${id}.`, "task_snapshot_updated");
    });
  } catch {
    report("error", check ? "Could not check the current native task list. The task rule check did not block the call." : "Could not refresh deployment task status. The tool call was not blocked.", "task_snapshot_persistence");
  }
}
