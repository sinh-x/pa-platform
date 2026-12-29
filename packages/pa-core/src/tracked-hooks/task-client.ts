import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { claudeTasksPath } from "../deploy/claude-task-list.js";
import { getDeploymentDir } from "../paths.js";
import { MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES, OpenTaskChildrenError } from "../deploy/task-snapshot.js";
import { Socket } from "node:net";
import { nativeSocket, receive } from "./channel.js";
import type { Projection, TaskChange } from "./tasks.js";

// Do not run Git or rely on inherited Git variables on the callback path.
// A nested repository, submodule or linked worktree starts a new boundary.
export function inLaunchDirectory(root?: string, directory?: string): boolean {
  if (!root || !directory || !isAbsolute(root) || !isAbsolute(directory)) return false;
  try {
    const launch = realpathSync(root);
    let current = realpathSync(directory);
    const path = relative(launch, current);
    if (path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) return false;
    while (current !== launch) {
      if (lstatSync(join(current, ".git"), { throwIfNoEntry: false })) return false;
      current = dirname(current);
    }
    return true;
  } catch { return false; }
}

export type NativeEvent = {
  action: "native";
  phase: "reserve" | "result";
  session: string;
  list: string;
  change: TaskChange;
  resultId?: number;
};
/** Asks PA to look at Claude Code's list. It carries no title and no state, so nothing in it can reach a display. */
export interface TaskNews {
  action: "look";
  list: string;
  task: number;
  change: "new" | "changed" | "deleted";
}
export type TaskCommand = NativeEvent | TaskNews | TaskChange | { action: "list" | "observe" | "invalidate" };
export interface TaskDelivery {
  view: Projection;
  epoch: number;
  waiting?: boolean;
  /** The task owner did not answer. Only this launch's own saved Claude Code list may be shown. */
  saved?: true;
}

export class TaskRefusalError extends Error {}
/** Nobody answered in time. A refusal is an answer. */
class NoAnswerError extends Error {}

function taskRefusal(value: unknown): Error {
  if (!value || typeof value !== "object") return Error();
  const { reason, taskId } = value as Record<string, unknown>;
  const identified = typeof taskId === "number" && Number.isSafeInteger(taskId) && taskId > 0;
  let cause: string, resume: string;
  switch (reason) {
    case "busy":
      cause = "Another operation holds the task list lock.";
      resume = "Wait for that operation to finish, check the current list and retry if still needed.";
      break;
    case "prerequisite":
      cause = "The request did not meet the task prerequisites.";
      resume = "Check the arguments, parent and dependencies before submitting a corrected request.";
      break;
    default:
      if (!identified) return Error();
      if (reason === "missing") {
        cause = `Task #${taskId} does not exist in this list.`;
        resume = "Use an ID from the current list.";
      } else if (reason === "closed") {
        cause = `Task #${taskId} is already closed.`;
        resume = "Leave its history intact. Add a new task if more work is needed.";
      } else if (reason === "active") {
        cause = `Task #${taskId} is already in progress.`;
        resume = "Finish or cancel the active task before starting another unrelated task.";
      } else if (reason === "delete") {
        cause = `Only unstarted, unreferenced plans can be deleted. Task #${taskId} does not qualify.`;
        resume = "Keep its history. Cancel the task if the work has been abandoned.";
      } else return Error();
  }
  return new TaskRefusalError([
    "PA refused this task change.",
    "Condition: This request did not change the saved list.",
    "Source: Tracked task owner.",
    "Reason: " + cause,
    "Correction: Inspect the current task list. Impact: read-only. Actor: agent. Approval: none. Prerequisite: task access.",
    "Resume Action: " + resume,
  ].join("\n"));
}

export class TaskSizeError extends TaskRefusalError {
  constructor() {
    super([
      "PA refused this task change. The saved list is unchanged.",
      "Condition: The requested change would make the saved task list too large.",
      "Source: Tracked task owner.",
      "Reason: The full list must fit within 5 MiB so PA can return it to the session.",
      "Correction: Inspect the list for text you can shorten. Impact: read-only. Actor: agent. Approval: none. Prerequisite: task access.",
      "Resume Action: Shorten the proposed text or an editable task description, then retry the change.",
    ].join("\n"));
  }
}

// Never retry an uncertain write. A caller retaining an operation identifier
// can ask the same launch owner to reconcile it.
export async function taskCall(env: NodeJS.ProcessEnv, command: TaskCommand, options: {
  operation?: string; epoch?: number; timeout?: number;
} = {}): Promise<TaskDelivery> {
  const { PA_TASK_SOCKET: path, PA_TASK_OWNER: owner, PA_DEPLOYMENT_ID: deployment } = env;
  const pid = Number(owner);
  if (!path || !/^\/tmp\/pa-tasks-[\w-]{6}\/peer$/.test(path) || !Number.isSafeInteger(pid) || pid <= 0 || !deployment) throw Error();
  const id = randomUUID();
  const message = JSON.stringify({ id, deployment, command, operation: options.operation ?? id, epoch: options.epoch });
  const deadline = performance.now() + (options.timeout ?? 2000);
  const fd = nativeSocket()(path, pid);
  if (!Number.isInteger(fd) || fd < 0) throw new NoAnswerError();
  const socket = new Socket({ fd, readable: true, writable: true, allowHalfOpen: true });
  try {
    return await new Promise<TaskDelivery>((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => { late = true; socket.destroy(); }, Math.max(1, deadline - performance.now()));
      socket.once("close", () => { clearTimeout(timer); reject(late ? new NoAnswerError() : Error()); });
      receive(socket, reply => {
        if (reply.id !== id) return reject(Error());
        if (performance.now() >= deadline) return reject(new NoAnswerError());
        if (reply.refusal && !reply.delivery && !reply.openChildren && !reply.oversized) return reject(taskRefusal(reply.refusal));
        if (reply.oversized === true && !reply.delivery && !reply.openChildren) return reject(new TaskSizeError());
        if (reply.openChildren && !reply.delivery && (command.action === "complete" || command.action === "cancel")) {
          const { parentId, action, childIds } = reply.openChildren as Partial<OpenTaskChildrenError>;
          if (parentId === command.id && action === command.action && Array.isArray(childIds) &&
              childIds.length && childIds.every(id => Number.isSafeInteger(id) && id > 0)) {
            return reject(new OpenTaskChildrenError(parentId, action, childIds));
          }
        }
        if (!reply.delivery) return reject(Error());
        resolve(reply.delivery as TaskDelivery);
      }, MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES + 1024 * 1024); // Snapshot limit plus the reply envelope.
      socket.end(message);
    });
  } finally { socket.destroy(); }
}

/** The list that PA saved for exactly the launch this environment names. */
function ownSavedList(env: NodeJS.ProcessEnv): boolean {
  try {
    const id = env.PA_DEPLOYMENT_ID!, dir = getDeploymentDir(id);
    const owner = JSON.parse(readFileSync(join(dir, "task-owner.json"), "utf8"));
    return owner.runtime === "claudecode" && owner.deployment === id && !!owner.generation && owner.generation === env.PA_CPA_SESSION_ID &&
      owner.path === env.PA_TASK_SOCKET && String(owner.pid) === env.PA_TASK_OWNER && existsSync(claudeTasksPath(dir));
  } catch { return false; }
}

export function hasTaskOwner(dir: string) {
  // A legacy publisher can be handed a non-directory destination. Leave
  // that error to its existing best-effort write diagnostic.
  if (lstatSync(dir, { throwIfNoEntry: false })?.isFile()) return false;
  return ["task-owner.json", "codex-generation", "tasks-v2-current"].some(name =>
    !!lstatSync(join(dir, name), { throwIfNoEntry: false }));
}

export async function observeTasks(env: NodeJS.ProcessEnv, previous?: TaskDelivery, timeout?: number): Promise<TaskDelivery> {
  if (previous?.saved) return previous;
  let result: TaskDelivery;
  try { result = await taskCall(env, { action: "observe" }, { epoch: previous?.epoch, timeout }); }
  catch (error) {
    if (error instanceof NoAnswerError && ownSavedList(env)) return { saved: true, epoch: 0, view: { state: "unavailable" } };
    throw error;
  }
  if (previous && (previous.waiting !== result.waiting || previous.view.state !== result.view.state ||
      (previous.view.state === "stale" && result.view.state === "stale" && previous.view.reason !== result.view.reason) ||
      (previous.view.state !== "unavailable" && result.view.state !== "unavailable" &&
        previous.view.token !== result.view.token))) throw Error();
  return result;
}
