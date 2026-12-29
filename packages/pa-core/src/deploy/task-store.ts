/*
 * Adapted from the MIT-licensed Pi 0.80.8 todo extension example:
 * examples/extensions/todo.ts
 *
 * Intentional PA changes: full lifecycle actions, stable ordering, dependency
 * validation, one active task, strict terminal states, and monotonic IDs.
 */

import {
  readTaskPublication, recordDeploymentTaskEvent, transitionDeploymentTask, OpenTaskChildrenError,
  hasDeploymentTaskDependencyCycle, type DeploymentTask, type DeploymentTaskStatus, type TaskPublication,
} from "./task-snapshot.js";

export const TODO_ACTIONS = ["list", "add", "update", "start", "complete", "cancel", "reorder"] as const;
export type TodoAction = (typeof TODO_ACTIONS)[number];
export type TodoStatus = DeploymentTaskStatus;

export interface TodoTask extends DeploymentTask {}

export interface TodoInput extends Record<string, unknown> {
  action: TodoAction;
  id?: number;
  text?: string;
  dependencies?: number[];
  parentId?: number;
  estimateSeconds?: number;
  beforeId?: number;
}

export interface TodoDetails extends Record<string, unknown> {
  action: TodoAction;
  tasks: TodoTask[];
  nextId: number;
  error?: string;
  notice?: string;
  frozenAt?: string;
  unverifiedSave?: true;
  waiting?: true;
  lost?: number[];
  latest?: number;
  /** What counts once the session has ended. */
  settled?: TodoDetails;
}

export function readPublishedTodo(path: string, id: string, runtime?: string, now?: Date): TodoDetails {
  return todoDetails(readTaskPublication(path, id, runtime, undefined, now));
}

function todoDetails({ snapshot, notice, frozenAt, unverifiedSave, waiting, lost, latest, settled }: TaskPublication): TodoDetails {
  return { action: "list", ...(snapshot ?? { tasks: [], nextId: 1 }), notice, frozenAt, ...(unverifiedSave ? { unverifiedSave } : {}),
    ...(waiting ? { waiting } : {}), ...(lost ? { lost } : {}), ...(latest !== undefined ? { latest } : {}), ...(settled ? { settled: todoDetails(settled) } : {}) };
}

export class TodoStore {
  constructor(private readonly now = () => new Date().toISOString()) {}

  private tasks: TodoTask[] = [];
  private nextId = 1;

  snapshot(action: TodoAction = "list", error?: string): TodoDetails {
    return {
      action,
      tasks: this.tasks.map(cloneTask),
      nextId: this.nextId,
      ...(error ? { error } : {}),
    };
  }

  restore(details: TodoDetails | undefined): void {
    if (!details || !Array.isArray(details.tasks) || !Number.isInteger(details.nextId) || details.nextId < 1) {
      this.tasks = [];
      this.nextId = 1;
      return;
    }
    this.tasks = details.tasks.map(cloneTask).sort((left, right) => left.order - right.order || left.id - right.id);
    this.nextId = details.nextId;
  }

  apply(input: TodoInput, options: { rejectConcurrentStart?: boolean; transferParent?: boolean; throwOpenChildren?: boolean } = {}): TodoDetails {
    if (input.action === "list") return this.snapshot("list");

    const candidate = this.tasks.map(cloneTask);
    const candidateNextId = this.nextId;
    const reject = (message: string) => this.snapshot(input.action, message);
    const task = input.id === undefined ? undefined : candidate.find((item) => item.id === input.id);

    if (input.action !== "add" && input.id === undefined) return reject(`id is required for ${input.action}`);
    if (input.action !== "add" && !task) return reject(`Task #${input.id} not found`);

    if (input.action !== "add" && (input.parentId !== undefined || input.estimateSeconds !== undefined)) {
      return reject("Set parentId and estimateSeconds only when adding a task.");
    }
    const transition = (change: Parameters<typeof transitionDeploymentTask>[2]) => {
      const updatedAt = this.now();
      const deploymentId = "local";
      try {
        const previous = { schemaVersion: 1 as const, deploymentId, updatedAt, tasks: candidate, nextId: candidateNextId };
        const next = transitionDeploymentTask(previous, deploymentId, change, updatedAt);
        this.tasks = next.tasks;
        this.nextId = next.nextId;
        return this.snapshot(input.action);
      } catch (error) {
        if (error instanceof OpenTaskChildrenError) {
          if (options.throwOpenChildren) throw error;
          return reject(openChildrenDiagnostic(error));
        }
        return reject("Check the parent, estimate and task prerequisites before retrying.");
      }
    };

    switch (input.action) {
      case "add": {
        const text = normalizedText(input.text);
        if (!text) return reject("text is required for add");
        const dependencies = uniqueIds(input.dependencies ?? []);
        if (dependencies.includes(candidateNextId)) return reject(`Task #${candidateNextId} cannot depend on itself`);
        const invalid = unknownDependency(dependencies, candidate);
        if (invalid !== undefined) return reject(`Dependency #${invalid} not found`);
        // An unlinked new leaf cannot change the existing dependency graph.
        if (input.parentId === undefined && input.estimateSeconds === undefined) {
          const leaf = recordDeploymentTaskEvent({ id: candidateNextId, text, status: "pending",
            order: candidate.length + 1, dependencies }, "create", this.now());
          this.tasks.push(leaf);
          this.nextId++;
          return this.snapshot(input.action);
        }
        return transition({ action: "add", text, dependencies, parentId: input.parentId, estimateSeconds: input.estimateSeconds });
      }
      case "update": {
        if (isTerminal(task!.status)) return reject(`Task #${task!.id} is ${task!.status} and cannot be updated`);
        if (input.text === undefined && input.dependencies === undefined) return reject("text or dependencies is required for update");
        if (input.text !== undefined) {
          const text = normalizedText(input.text);
          if (!text) return reject("text must not be empty");
          task!.text = text;
        }
        if (input.dependencies !== undefined) {
          const dependencies = uniqueIds(input.dependencies);
          if (dependencies.includes(task!.id)) return reject(`Task #${task!.id} cannot depend on itself`);
          const invalid = unknownDependency(dependencies, candidate);
          if (invalid !== undefined) return reject(`Dependency #${invalid} not found`);
          task!.dependencies = dependencies;
          if (hasDeploymentTaskDependencyCycle(candidate)) return reject("Dependency cycle detected");
        }
        break;
      }
      case "start": {
        if (isTerminal(task!.status)) return reject(`Task #${task!.id} is ${task!.status} and cannot be started`);
        const blocked = incompleteDependency(task!, candidate);
        if (blocked !== undefined) return reject(`Dependency #${blocked} is not completed`);
        const active = candidate.find((item) => item.id !== task!.id && item.status === "in_progress");
        if (active && options.rejectConcurrentStart && !(options.transferParent && task!.parentId === active.id)) return reject(`Task #${active.id} is already in progress. Complete or cancel it first.`);
        if (active) active.status = "pending";
        return transition({ action: "start", id: task!.id });
      }
      case "complete": {
        if (isTerminal(task!.status)) return reject(`Task #${task!.id} is ${task!.status} and cannot be completed`);
        if (!candidate.some(child => child.parentId === task!.id && !isTerminal(child.status))) {
          const blocked = incompleteDependency(task!, candidate);
          if (blocked !== undefined) return reject(`Dependency #${blocked} is not completed`);
        }
        return transition({ action: "complete", id: task!.id });
      }
      case "cancel": {
        if (isTerminal(task!.status)) return reject(`Task #${task!.id} is ${task!.status} and cannot be cancelled`);
        return transition({ action: "cancel", id: task!.id });
      }
      case "reorder": {
        if (isTerminal(task!.status)) return reject(`Task #${task!.id} is ${task!.status} and cannot be reordered`);
        if (input.beforeId === input.id) return reject(`Task #${task!.id} cannot be reordered before itself`);
        if (input.beforeId !== undefined && !candidate.some((item) => item.id === input.beforeId)) {
          return reject(`Task #${input.beforeId} not found`);
        }
        const from = candidate.findIndex((item) => item.id === task!.id);
        const [moved] = candidate.splice(from, 1);
        const to = input.beforeId === undefined ? candidate.length : candidate.findIndex((item) => item.id === input.beforeId);
        candidate.splice(to, 0, moved!);
        break;
      }
    }

    normalizeOrder(candidate);
    this.tasks = candidate;
    return this.snapshot(input.action);
  }
}

export type ExternalTaskList = Pick<TodoDetails, "tasks" | "nextId">;

export interface ExternalTaskUpdate {
  id: number;
  text?: string;
  status?: TodoStatus;
  addBlockedBy?: number[];
  addBlocks?: number[];
}

/** Rebuild the PA projection without reusing IDs or dropping deletion evidence. */
export function fromExternalTaskList(tasks: readonly TodoTask[], prior?: ExternalTaskList): ExternalTaskList {
  const present = new Set(tasks.map(task => task.id));
  const ordered = [...tasks.map(cloneTask), ...(prior?.tasks ?? []).filter(task => !present.has(task.id))
    .map(task => ({ ...cloneTask(task), status: "cancelled" as const }))].sort((a, b) => a.id - b.id);
  normalizeOrder(ordered);
  return { tasks: ordered, nextId: Math.max(prior?.nextId ?? 1, (ordered.at(-1)?.id ?? 0) + 1) };
}

/** Preview an atomic native update using the same rules as the Pi actions. */
export function validateExternalTaskUpdate(current: ExternalTaskList, change: ExternalTaskUpdate, now?: () => string):
  { list: ExternalTaskList } | { error: string } {
  const task = current.tasks.find(item => item.id === change.id);
  if (!task) return { error: `Task #${change.id} not found` };
  if (isTerminal(task.status)) return { error: `Task #${task.id} is ${task.status} and cannot be updated` };
  const store = new TodoStore(now);
  store.restore({ action: "list", ...current });
  if (change.text !== undefined || change.addBlockedBy?.length) {
    const result = store.apply({ action: "update", id: task.id, text: change.text,
      ...(change.addBlockedBy?.length ? { dependencies: [...task.dependencies, ...change.addBlockedBy] } : {}) });
    if (result.error) return { error: result.error };
  }
  for (const id of change.addBlocks ?? []) {
    const other = store.snapshot().tasks.find(item => item.id === id);
    if (!other) return { error: `Task #${id} not found` };
    const result = store.apply({ action: "update", id, dependencies: [...other.dependencies, task.id] });
    if (result.error) return { error: result.error };
  }
  const action = change.status === "in_progress" ? "start" : change.status === "completed" ? "complete" : change.status === "cancelled" ? "cancel" : undefined;
  if (action) {
    const result = store.apply({ action, id: task.id }, { rejectConcurrentStart: true });
    if (result.error) return { error: result.error };
  }
  const { tasks, nextId } = store.snapshot();
  if (change.status === "pending") tasks.find(item => item.id === task.id)!.status = "pending";
  return { list: { tasks, nextId } };
}

function cloneTask(task: TodoTask): TodoTask {
  return { ...task, dependencies: [...task.dependencies] };
}

function normalizedText(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function uniqueIds(ids: number[]): number[] {
  return [...new Set(ids)];
}

function unknownDependency(ids: number[], tasks: TodoTask[]): number | undefined {
  return ids.find((id) => !tasks.some((task) => task.id === id));
}

function incompleteDependency(task: TodoTask, tasks: TodoTask[]): number | undefined {
  return task.dependencies.find((id) => tasks.find((candidate) => candidate.id === id)?.status !== "completed");
}

function isTerminal(status: TodoStatus): boolean {
  return status === "completed" || status === "cancelled";
}

function normalizeOrder(tasks: TodoTask[]): void {
  tasks.forEach((task, index) => { task.order = index + 1; });
}

export function openChildrenDiagnostic(error: OpenTaskChildrenError): string {
  const ids = error.childIds.slice(0, 20);
  if (![error.parentId, ...ids].every(id => Number.isSafeInteger(id) && id > 0)) throw Error();
  const rest = error.childIds.length - ids.length;
  const children = ids.map(id => `#${id}`).join(", ") + (rest ? ` and ${rest} more` : "");
  return [
    `Task #${error.parentId} remains open.`,
    `Condition: The request to ${error.action} #${error.parentId} did not change any task.`,
    "Source: Task hierarchy check.",
    `Reason: Unfinished children block closure (${children}).`,
    "Correction: Finish the open children or cancel abandoned work. Impact: state-changing. Actor: agent. Approval: none. Prerequisite: task access and known child outcomes.",
    "Resume Action: Once every child is resolved, retry the parent request. PA will check permissions and task state again.",
  ].join("\n");
}
