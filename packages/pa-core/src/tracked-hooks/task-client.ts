import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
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
export type TaskCommand = NativeEvent | TaskChange | { action: "list" | "observe" | "invalidate" };
export interface TaskDelivery {
  view: Projection;
  epoch: number;
  waiting?: boolean;
}

export class TaskSizeError extends Error {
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
  if (!Number.isInteger(fd) || fd < 0) throw Error();
  const socket = new Socket({ fd, readable: true, writable: true, allowHalfOpen: true });
  try {
    return await new Promise<TaskDelivery>((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(), Math.max(1, deadline - performance.now()));
      socket.once("close", () => { clearTimeout(timer); reject(Error()); });
      receive(socket, reply => {
        if (reply.id !== id || performance.now() >= deadline) return reject(Error());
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

export function hasTaskOwner(dir: string) {
  // A legacy publisher can be handed a non-directory destination. Leave
  // that error to its existing best-effort write diagnostic.
  if (lstatSync(dir, { throwIfNoEntry: false })?.isFile()) return false;
  return ["task-owner.json", "codex-generation", "tasks-v2-current"].some(name =>
    !!lstatSync(join(dir, name), { throwIfNoEntry: false }));
}

export async function observeTasks(env: NodeJS.ProcessEnv, previous?: TaskDelivery, timeout?: number) {
  const result = await taskCall(env, { action: "observe" }, { epoch: previous?.epoch, timeout });
  if (previous && (previous.view.state !== result.view.state ||
      (previous.view.state !== "unavailable" && result.view.state !== "unavailable" &&
        previous.view.token !== result.view.token))) throw Error();
  return result;
}
