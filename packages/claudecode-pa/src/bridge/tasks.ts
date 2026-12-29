import { inLaunchDirectory, taskCall, type NativeEvent, type TaskNews } from "@pa-platform/pa-core/task-client";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  beginClaudePublication, claudeTaskLaunch, readTaskPublication, recordDeploymentTaskEvent, transitionDeploymentTask,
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

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected task object");
  return value as Record<string, unknown>;
}

export function taskId(value: unknown): number {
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
    tasks.push({ ...metadata(item), id, text: subject(item["subject"]), status, dependencies: dependencies(item["blockedBy"]), order: 0 });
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

type Metadata = Pick<DeploymentTask, "parentId" | "estimateSeconds">;

function metadata(input: Record<string, unknown>): Metadata {
  const source = input["metadata"] === undefined ? {} : record(input["metadata"]);
  const allowed: Metadata = {};
  for (const key of ["parentId", "estimateSeconds"] as const) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw Error();
    allowed[key] = value;
  }
  return allowed;
}

function assertMatches(expected: Metadata, supplied: Metadata) {
  for (const key of ["parentId", "estimateSeconds"] as const) {
    if (supplied[key] !== undefined && supplied[key] !== expected[key]) throw Error();
  }
}

function reconcile(rows: DeploymentTask[], before: ExternalTaskList): ExternalTaskList {
  const prior = new Map(before.tasks.map(t => [t.id, t]));
  for (const row of rows) {
    const old = prior.get(row.id);
    if (!old) continue;
    assertMatches(old, row);
    if ((old.status === "completed" || old.status === "cancelled") && old.status !== row.status) throw Error();
    Object.assign(row, { ...old, ...row });
  }
  const list = fromExternalTaskList(rows, before);
  for (const task of list.tasks) {
    // Absence alone is not a new cancellation of completed work.
    if (task.status === "cancelled" && prior.get(task.id)?.status === "completed") task.status = "completed";
  }
  return list;
}

const invalidMetadata = [
  "Task change blocked.",
  "Condition: The managed task request did not start.",
  "Source: Task metadata check.",
  "Reason: Parent links and estimates must be valid at creation and cannot change later.",
  "Correction: Check the original values and choose an open root parent and positive whole seconds when adding a task. Impact: read-only. Actor: agent. Approval: none. Prerequisite: access to the task list.",
  "Resume Action: Retry with valid creation fields or omit metadata on update. PA checks permissions and task state again.",
].join("\n");

/** Task evidence is fail-open; only a known lifecycle violation returns a denial. */
export function handleTaskEvent(event: string, payload: TaskPayload, env: NodeJS.ProcessEnv, observe: Observe): string | undefined {
  const check = event === "PreToolUse" && (payload.tool_name === "TaskUpdate" || payload.tool_name === "TaskCreate");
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
    const creating = payload.tool_name === "TaskCreate";
    const protocol = claudeTaskLaunch(path, deploymentId, session);
    if (check) {
      const before = protocol ? readTaskPublication(path, deploymentId).snapshot : prior() ?? { tasks: [], nextId: 1 };
      if (!before) throw Error();
      const live = readList(dir);
      const current = live ? reconcile(live, before) : before;
      const preview = createDeploymentTaskSnapshot({ deploymentId, ...current });
      try {
        const fields = metadata(input);
        if (creating) {
          transitionDeploymentTask(preview, deploymentId,
            { action: "add", text: "Preview", ...fields }, new Date().toISOString());
          return;
        }
        const task = current.tasks.find(t => t.id === taskId(input["taskId"]));
        if (task) assertMatches(task, fields);
      } catch { return invalidMetadata; }
      const result = validateExternalTaskUpdate(current, update(input));
      return "error" in result ? result.error : undefined;
    }

    withSnapshotLock(path, () => {
      const before = protocol ? readTaskPublication(path, deploymentId).snapshot : prior() ?? { tasks: [], nextId: 1 };
      // A scan of individual files cannot prove coherent membership or clear a conflict.
      const publish = protocol ? beginClaudePublication(path, deploymentId) : undefined;
      try {
        if (!before) throw Error();
        const response = record(payload.tool_response);
        const created = creating ? record(response["task"]) : undefined;
        const id = taskId(created?.["id"] ?? response["taskId"]);
        if (!creating && (response["success"] !== true || id !== taskId(input["taskId"]))) throw Error();
        const fields = metadata(input);
        const old = before.tasks.find(t => t.id === id);
        const change = creating ? undefined : update(input);
        const live = readList(dir);
        if (!live) report("text", "Native task list is missing; using the accepted tool result to update task status.", "task_snapshot_fallback");
        if (protocol && live) {
          const seen = new Set(live.map(task => task.id));
          // Only an accepted deletion proves why a previously open row vanished.
          if (before.tasks.some(t => !seen.has(t.id) && t.status !== "completed" && t.status !== "cancelled" &&
            !(t.id === id && change?.status === "cancelled"))) throw Error();
        }
        const rows = live ?? before.tasks.map(t => ({ ...t }));
        let row = rows.find(t => t.id === id);
        if (created) {
          if (!live) {
            row = { id, text: subject(created["subject"]), status: "pending", dependencies: [], order: 0 };
            rows.push(row);
          }
          if (!row || old && (old.createdAt === undefined || old.status !== "pending")) throw Error();
          if (protocol && row.status !== "pending") throw Error();
          const supplied: Metadata = { ...metadata(created), ...fields };
          if (row.parentId !== undefined) supplied.parentId ??= row.parentId;
          if (row.estimateSeconds !== undefined) supplied.estimateSeconds ??= row.estimateSeconds;
          assertMatches(supplied, metadata(created));
          assertMatches(supplied, row);
          if (old) assertMatches(old, supplied);
          Object.assign(row, supplied);
        } else if (change) {
          if (!old && !row) throw Error();
          assertMatches(old ?? row!, fields);
          if (!live && row) {
            if (change.status) row.status = change.status;
            if (change.text !== undefined) row.text = change.text;
            row.dependencies = [...new Set([...row.dependencies, ...change.addBlockedBy ?? []])];
            for (const target of change.addBlocks ?? []) {
              const other = rows.find(t => t.id === target);
              if (!other) throw Error();
              other.dependencies = [...new Set([...other.dependencies, id])];
            }
          }
          if (live && !row && change.status !== "cancelled") throw Error();
        }
        const list = reconcile(rows, before);
        const target = list.tasks.find(t => t.id === id)!;
        if (change?.status && target.status !== change.status) throw Error();
        if (old && (old.status === "completed" || old.status === "cancelled") && old.status !== target.status) throw Error();
        if (protocol && old && !change?.status && old.status !== target.status) throw Error();
        const now = new Date().toISOString();
        const event = creating && !old && target.status === "pending" ? "create"
          : old && change?.status && old.status !== target.status
            ? target.status === "in_progress" ? "start" : target.status !== "pending" ? "end" : undefined
            : undefined;
        if (event) Object.assign(target, recordDeploymentTaskEvent(target, event, now));
        const snapshot = createDeploymentTaskSnapshot({ deploymentId, ...list, updatedAt: now });
        writeDeploymentTaskSnapshot(path, snapshot);
        publish?.("current");
        report("text", `${creating ? "Created" : "Updated"} task #${id}.`, "task_snapshot_updated");
      } catch (error) {
        publish?.("conflict");
        throw error;
      }
    });
  } catch {
    report("error", check ? "Could not check the current native task list. The task rule check did not block the call." : "Could not refresh deployment task status. The tool call was not blocked.", "task_snapshot_persistence");
  }
}

/** The host must cover membership and every intervening write with a non-repeating
 * revision. A directory scan has no such guarantee. No installed provider yet. */
export interface CoherentTaskSource {
  revision(session: string): string;
  read(session: string): DeploymentTask[];
  confirmsIdentity(session: string, prior: DeploymentTask, current: DeploymentTask): boolean;
}

export function recoverClaudePublication(dir: string, deploymentId: string, session: string, host: CoherentTaskSource): void {
  const path = deploymentTaskSnapshotPath(dir);
  withSnapshotLock(path, () => {
    if (!claudeTaskLaunch(path, deploymentId, session)) throw Error();
    const before = readDeploymentTaskSnapshot(path, deploymentId);
    const publish = beginClaudePublication(path, deploymentId);
    try {
      const revision = host.revision(session);
      const rows = host.read(session);
      const byId = new Map(rows.map(t => [t.id, t]));
      for (const prior of before.tasks) {
        const row = byId.get(prior.id);
        if (!row || !host.confirmsIdentity(session, prior, row)) throw Error();
        for (const key of ["startedAt", "createdAt", "endedAt", "parentId", "estimateSeconds"] as const) {
          if (row[key] !== undefined && row[key] !== prior[key]) throw Error();
        }
      }
      if (!revision || revision !== host.revision(session)) throw Error();
      const list = reconcile(rows, before);
      const snapshot = createDeploymentTaskSnapshot({ deploymentId, ...list });
      for (const task of snapshot.tasks) {
        if (task.parentId === undefined) continue;
        const parent = byId.get(task.parentId)!;
        if (task.status !== "cancelled" && task.status !== "pending" && !parent.startedAt) throw Error();
        if ((parent.status === "completed" || parent.status === "cancelled") &&
          (task.status === "in_progress" || task.status === "pending")) throw Error();
      }
      writeDeploymentTaskSnapshot(path, snapshot);
      publish("current");
    } catch (error) {
      publish("conflict");
      throw error;
    }
  });
}

/** Tell PA that a task is new, changed or deleted, so that it looks at the list now. Every conversation of the launch counts. */
export async function reportTask(payload: TaskPayload, env: NodeJS.ProcessEnv, timeout = 250) {
  const list = env.CLAUDE_CODE_TASK_LIST_ID;
  const create = payload.tool_name === "TaskCreate";
  if (!list || (!create && payload.tool_name !== "TaskUpdate")) return;
  const response = record(payload.tool_response);
  if (response["success"] === false) return;
  const task = taskId(create ? record(response["task"])["id"] : record(payload.tool_input)["taskId"]);
  const change: TaskNews["change"] = create ? "new" : payload.tool_input!["status"] === "deleted" ? "deleted" : "changed";
  await taskCall(env, { action: "look", list, task, change }, { timeout });
}

// The native response supplies correlation only. Independent state and
// sequence checks run under the owner lock, outside this callback process.
export async function trackedTaskEvent(event: string, payload: TaskPayload & { tool_use_id?: string; cwd?: string },
  env: NodeJS.ProcessEnv, timeout = 1000) {
  const session = payload.session_id;
  const list = env.CLAUDE_CODE_TASK_LIST_ID;
  if (!session || !list || list !== env.PA_CPA_SESSION_ID || !inLaunchDirectory(env.PA_REPO, payload.cwd)) return;
  if (event === "SessionStart" || event === "SessionEnd") {
    await taskCall(env, { action: "invalidate" }, { timeout });
    if (event === "SessionStart" && session === list) await taskCall(env, { action: "initialize" }, { timeout });
    return;
  }
  const operation = payload.tool_use_id;
  const create = payload.tool_name === "TaskCreate";
  if (!operation || (!create && payload.tool_name !== "TaskUpdate") ||
      (event !== "PreToolUse" && event !== "PostToolUse")) return;
  const input = record(payload.tool_input);
  const change: NativeEvent["change"] = create ? { action: "add", text: subject(input["subject"]), ...metadata(input) }
    : input["status"] === "deleted" ? { action: "delete", id: taskId(input["taskId"]) }
    : { action: "external", ...update(input) };
  let resultId;
  if (event === "PostToolUse") {
    const response = record(payload.tool_response);
    if (create) {
      const task = record(response["task"]);
      if (response["success"] === false || task["subject"] !== input["subject"]) throw Error();
      resultId = taskId(task["id"]);
    } else {
      resultId = taskId(response["taskId"]);
      if (response["success"] !== true || resultId !== taskId(input["taskId"])) throw Error();
    }
  }
  await taskCall(env, { action: "native", phase: event === "PreToolUse" ? "reserve" : "result",
    session, list, change, resultId }, { operation, timeout });
}
