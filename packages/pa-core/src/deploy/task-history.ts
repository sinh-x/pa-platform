import { createHash } from "node:crypto";
import { createDeploymentTaskSnapshot, type DeploymentTaskSnapshot } from "./task-snapshot.js";
import { TodoStore, validateExternalTaskUpdate, type ExternalTaskUpdate, type TodoInput } from "./task-store.js";

export type TaskChange =
  | { action: "initialize" }
  | { action: "add"; text: string; dependencies?: number[]; parentId?: number; estimateSeconds?: number }
  | { action: "update"; id: number; text?: string; dependencies?: number[] }
  | { action: "reorder"; id: number; beforeId?: number }
  | { action: "delete"; id: number }
  | { action: "start" | "complete" | "cancel"; id: number }
  | ({ action: "external" } & ExternalTaskUpdate);

export interface TaskRequest {
  operation: string;
  predecessor: string | null;
  change: TaskChange;
}

export function requireProof(value: unknown): asserts value {
  if (!value) throw Error();
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

const fields = {
  initialize: [], add: ["text", "dependencies", "parentId", "estimateSeconds"],
  update: ["id", "text", "dependencies"], reorder: ["id", "beforeId"],
  external: ["id", "text", "status", "addBlocks", "addBlockedBy"],
  delete: ["id"], start: ["id"], complete: ["id"], cancel: ["id"],
};

function positive(id: unknown) {
  return Number.isSafeInteger(id) && Number(id) > 0;
}

export function validateRequest(request: TaskRequest) {
  const { operation, predecessor, change } = request;
  requireProof(Object.keys(request).length === 3 && typeof operation === "string" && operation.trim() &&
    operation.length <= 256 && (predecessor === null || typeof predecessor === "string" && /^[a-f0-9]{64}$/.test(predecessor)));
  const action = change.action;
  requireProof(typeof action === "string" && Object.hasOwn(fields, action));
  const allowed: string[] = fields[action];
  if (allowed.includes("id")) requireProof("id" in change && positive(change.id));
  for (const [key, value] of Object.entries(change)) {
    if (key === "action") continue;
    requireProof(allowed.includes(key));
    if (key === "text") requireProof(typeof value === "string" && value.trim());
    else if (key === "status") requireProof(["pending", "in_progress", "completed", "cancelled"].includes(value));
    else if (["dependencies", "addBlocks", "addBlockedBy"].includes(key)) {
      requireProof(Array.isArray(value) && value.every(positive) && new Set(value).size === value.length);
    } else requireProof(positive(value));
  }
}

export interface History {
  snapshot: DeploymentTaskSnapshot;
  planning: number[];
  retired: number[];
}

// Only an authenticated add creates planning evidence. A pause, handoff or
// later edit can never put a previously active ID back into this set.
export function advance(deploymentId: string, previous: History | undefined, change: TaskChange, updatedAt: string): History {
  const current = previous?.snapshot ?? { tasks: [], nextId: 1 };
  const planning = new Set(previous?.planning);
  const retired = [...previous?.retired ?? []];
  let { tasks, nextId } = current;
  if (change.action === "initialize") {
    requireProof(!previous);
  } else if (change.action === "delete") {
    const id = change.id;
    requireProof(planning.delete(id) && tasks.some(t => t.id === id && t.status === "pending" && !t.startedAt && !t.endedAt));
    requireProof(!tasks.some(t => t.parentId === id || t.dependencies.includes(id)));
    tasks = tasks.filter(t => t.id !== id).map((t, index) => ({ ...t, order: index + 1 }));
    retired.push(id);
  } else if (change.action === "external") {
    requireProof(Object.keys(change).length > 2);
    const result = validateExternalTaskUpdate(current, change, () => updatedAt);
    requireProof("list" in result);
    tasks = result.list.tasks;
  } else {
    const store = new TodoStore(() => updatedAt);
    store.restore({ ...current, action: "list" });
    const result = store.apply(change satisfies TodoInput, { rejectConcurrentStart: true, transferParent: true, throwOpenChildren: true });
    requireProof(!result.error);
    if (change.action === "add") planning.add(nextId);
    ({ tasks, nextId } = result);
  }
  for (const task of tasks) if (task.status !== "pending" || task.startedAt || task.endedAt) planning.delete(task.id);
  return { snapshot: createDeploymentTaskSnapshot({ deploymentId, tasks, nextId, updatedAt }), planning: [...planning], retired };
}
