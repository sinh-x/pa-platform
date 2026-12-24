/*
 * Adapted from the MIT-licensed Pi 0.80.8 todo extension example:
 * examples/extensions/todo.ts
 *
 * Intentional PA changes: full lifecycle actions, stable ordering, dependency
 * validation, one active task, strict terminal states, and monotonic IDs.
 */

import {
  appendActivityEvent,
  createActivityEvent,
  createDeploymentTaskSnapshot,
  deploymentTaskSnapshotPath,
  deploymentTaskStatusMarker,
  OpenTaskChildrenError,
  openChildrenDiagnostic,
  taskDisplayRows,
  sanitizeDeploymentTaskText,
  startPiTaskPublisher,
  TODO_ACTIONS,
  TodoStore,
  type TodoAction,
  type TodoInput,
  type TodoDetails,
  type TodoTask,
  writeDeploymentTaskSnapshot,
  type ActivityEvent,
  type DeploymentTaskSnapshot,
} from "@pa-platform/pa-core";
import { hasTaskOwner, taskCall, TaskRefusalError, type TaskCommand } from "@pa-platform/pa-core/task-client";
import { resolve } from "node:path";
import { auditPiValueFromEnvironment } from "../diagnostics.js";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type TSchema } from "typebox";
import type { PiExtensionModule, PiToolDefinition } from "./index.js";

export { TODO_ACTIONS, TodoStore } from "@pa-platform/pa-core";
export type { TodoAction, TodoDetails, TodoInput, TodoStatus, TodoTask } from "@pa-platform/pa-core";

const childGuidance = "Before switching tasks, finish or cancel the active task unless starting its child. On add, use optional parentId and estimateSeconds. Start the parent first and close it separately after all children.";

function todoParams(tracked: boolean): TSchema {
  return Type.Object({
    action: StringEnum(tracked ? [...TODO_ACTIONS, "delete"] : TODO_ACTIONS),
    id: Type.Optional(Type.Integer({ minimum: 1, description: tracked ? "Task ID for update, start, complete, cancel, reorder or delete" : "Task ID for update, start, complete, cancel, or reorder" })),
    text: Type.Optional(Type.String({ description: "Task text for add or update" })),
    dependencies: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "Task IDs that must be completed first" })),
    parentId: Type.Optional(Type.Integer({ minimum: 1, description: "Open root task ID for add" })),
    estimateSeconds: Type.Optional(Type.Integer({ minimum: 1, description: "Estimated seconds for add" })),
    beforeId: Type.Optional(Type.Integer({ minimum: 1, description: "For reorder, place the task before this task; omit to move it last" })),
  });
}
export const TodoParams = todoParams(false);

export interface TodoModuleOptions {
  /** Use the lighter guidance for an unmanaged session. Without publishSnapshot, tasks also stay in Pi's session branch. */
  sessionLocalOnly?: boolean;
  /** With sessionLocalOnly, still publish the deployment task snapshot (tracked `pa run`, PAP-423). */
  publishSnapshot?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  writeSnapshot?: (path: string, snapshot: DeploymentTaskSnapshot) => void;
  startPublisher?: typeof startPiTaskPublisher;
  appendActivity?: (event: ActivityEvent, path: string) => void;
}

export function reconstructTodoState(store: TodoStore, entries: unknown[]): void {
  let latest: TodoDetails | undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message" || !("message" in entry)) continue;
    const message = entry.message;
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== "toolResult") continue;
    if (!("toolName" in message) || message.toolName !== "todo" || !("details" in message)) continue;
    const details = message.details;
    if (isTodoDetails(details)) latest = details;
  }
  store.restore(latest);
}

export function createTodoTool(store: TodoStore, onResult?: (details: TodoDetails) => void, beforeApply?: () => void): PiToolDefinition<TodoInput, TodoDetails> {
  return {
    name: "todo",
    label: "Todo",
    description: "Manage session-local tasks with lifecycle, stable ordering, and dependencies. Text output is bounded to 50 KiB and 2,000 lines.",
    promptSnippet: "Plan and track session-local work with ordered, dependency-aware tasks",
    promptGuidelines: [
      "For work with two or more steps, initialize tasks after discovery and before the first target-repository mutation.",
      childGuidance,
      "Before shutdown, complete or cancel any active task.",
      "Use todo list before mutating tasks when task IDs or current state are uncertain.",
    ],
    parameters: TodoParams,
    executionMode: "sequential",

    async execute(_toolCallId, input) {
      beforeApply?.();
      const details = store.apply(input);
      onResult?.(details);
      const text = details.error ? details.error : describeMutation(details);
      return { content: [{ type: "text", text: boundTodoText(text) }], details };
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", args.action);
      if (args.id !== undefined) text += ` ${theme.fg("accent", `#${args.id}`)}`;
      if (args.text) text += ` ${theme.fg("dim", `\"${args.text}\"`)}`;
      if (args.dependencies?.length) text += ` ${theme.fg("dim", `depends on ${args.dependencies.map((id) => `#${id}`).join(", ")}`)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details;
      if (details.error) return new Text(theme.fg("error", details.error), 0, 0);
      if (details.tasks.length === 0) return new Text(theme.fg("dim", "No tasks"), 0, 0);
      const completed = details.tasks.filter((task) => task.status === "completed").length;
      let text = theme.fg("success", `✓ ${completed}/${details.tasks.length} completed`);
      const rows = taskDisplayRows(details.tasks, { asOf: new Date().toISOString() });
      const shown = expanded ? rows : rows.slice(0, 5);
      for (const { task, indent, timing } of shown) text += `\n${indent}${renderTask(task, theme)}${theme.fg("dim", timing)}`;
      if (!expanded && details.tasks.length > shown.length) text += `\n${theme.fg("dim", `... ${details.tasks.length - shown.length} more`)}`;
      return new Text(text, 0, 0);
    },
  };
}

export function createTodoModule(options: TodoModuleOptions = {}): PiExtensionModule {
  return (pi) => {
    const store = new TodoStore(options.now);
    let peer: ReturnType<typeof startPiTaskPublisher> | undefined;
    const invalidate = () => peer?.invalidate();
    const close = () => { peer?.close(); peer = undefined; };
    const env = options.env ?? process.env;
    const tracked = options.sessionLocalOnly && options.publishSnapshot && env.PA_TRACK_ONLY === "1" && !options.writeSnapshot;
    if (tracked && (env.PA_TASK_SOCKET || (env.PA_DEPLOYMENT_DIR && hasTaskOwner(env.PA_DEPLOYMENT_DIR)))) {
      let selection = 0;
      let epoch: number | undefined;
      let disposed = false;
      let reconnect = false;
      const detach = async () => {
        reconnect = false;
        invalidate();
        const selected = ++selection;
        epoch = undefined;
        const result = await taskCall(env, { action: "invalidate" }).catch(() => undefined);
        if (selected === selection && !disposed) {
          epoch = result?.epoch;
          reconnect = !result;
        }
      };
      for (const event of ["session_before_tree", "session_before_switch", "session_before_fork", "session_tree"]) pi.on?.(event, detach);
      pi.on?.("session_start", async () => {
        disposed = false;
        if (!peer && env.PA_DEPLOYMENT_ID) {
          try {
            peer = startPiTaskPublisher(env.PA_DEPLOYMENT_ID, async () => {
              const selected = selection;
              if (disposed || epoch === undefined) return;
              const result = await taskCall(env, { action: "observe" }, { epoch, timeout: 100 });
              if (!disposed && selection === selected && result.view.state === "current") return result.view.token;
            });
          } catch { /* Human inspection keeps the saved duration without a verified launch. */ }
        }
        await detach();
        if (epoch !== undefined) await taskCall(env, { action: "initialize" }, { epoch }).catch(() => undefined);
      });
      pi.on?.("session_shutdown", async () => { disposed = true; close(); await detach(); });
      const tool = createTodoTool(store);
      pi.registerTool?.({
        ...tool, parameters: todoParams(true),
        description: "Manage launch tasks. Update edits a task. Delete removes only an unstarted, unreferenced plan. Cancel retains its history.",
        async execute(operation: string, input: TodoInput) {
          // A lost invalidation reply leaves the selection unknown. Request a
          // fresh epoch before the next operation, never replay a task change.
          if (!disposed && reconnect) {
            const next = selection + 1;
            await detach();
            if (!disposed && selection === next && epoch !== undefined) {
              await taskCall(env, { action: "initialize" }, { epoch }).catch(() => undefined);
            }
            if (selection !== next) throw Error("Task list unavailable. Check the current session before changing tasks.");
          }
          const selected = selection;
          if (disposed || epoch === undefined) throw Error("Task list unavailable. Check the current session before changing tasks.");
          const result = await taskCall(env, input as TaskCommand, { operation, epoch }).catch(error => {
            if (!disposed && selected === selection && error instanceof TaskRefusalError) throw error;
            if (!disposed && selected === selection && error instanceof OpenTaskChildrenError) {
              throw Error(openChildrenDiagnostic(error));
            }
            return undefined;
          });
          if (!result || selected !== selection || disposed || result.view.state !== "current") {
            throw Error("PA could not confirm this task operation. Inspect the list before retrying.");
          }
          const details = { ...result.view.snapshot, action: input.action };
          const text = String(input.action) === "delete" ? "Plan deleted\n" + formatTasks(details.tasks) : describeMutation(details);
          return { content: [{ type: "text", text: boundTodoText(text) }], details };
        },
      });
      return;
    }
    const publish = options.sessionLocalOnly && !options.publishSnapshot ? undefined
      : createTodoSnapshotPublisher(store, options, snapshot => peer?.published(snapshot));
    const restore = (rawContext: unknown): void => {
      invalidate();
      const context = rawContext as { sessionManager: { getBranch(): unknown[]; getSessionId?(): string } };
      if (tracked && env.PA_DEPLOYMENT_ID) {
        const session = context.sessionManager.getSessionId?.();
        if (peer && session !== peer.sessionId) close();
        if (!peer && session) {
          try { peer = (options.startPublisher ?? startPiTaskPublisher)(env.PA_DEPLOYMENT_ID, session); }
          catch { /* No proven listener. Publication still supports saved-time reads. */ }
        }
      }
      reconstructTodoState(store, context.sessionManager.getBranch());
      publish?.();
    };
    if (tracked) {
      for (const event of ["session_before_tree", "session_before_switch", "session_before_fork"]) pi.on?.(event, invalidate);
      pi.on?.("session_shutdown", close);
    }
    pi.on?.("session_start", (_event, rawContext) => restore(rawContext));
    pi.on?.("session_tree", (_event, rawContext) => restore(rawContext));
    const tool = createTodoTool(store, publish, invalidate);
    pi.registerTool?.(options.sessionLocalOnly
      ? { ...tool, promptGuidelines: [childGuidance, "Use todo list before changing tasks if their IDs or current state are uncertain."] }
      : tool);
  };
}

export const registerTodoModule: PiExtensionModule = createTodoModule();

export function createTodoSnapshotPublisher(store: TodoStore, options: TodoModuleOptions = {},
  onPublished?: (snapshot: DeploymentTaskSnapshot) => void): () => void {
  return () => {
    const env = options.env ?? process.env;
    const deploymentDir = env["PA_DEPLOYMENT_DIR"]?.trim();
    const deploymentId = env["PA_DEPLOYMENT_ID"]?.trim();
    if (!deploymentDir || !deploymentId) return;
    try {
      const details = store.snapshot();
      const snapshot = createDeploymentTaskSnapshot({
        deploymentId,
        updatedAt: options.now?.() ?? new Date().toISOString(),
        tasks: details.tasks,
        nextId: details.nextId,
      });
      (options.writeSnapshot ?? writeDeploymentTaskSnapshot)(deploymentTaskSnapshotPath(deploymentDir), snapshot);
      onPublished?.(snapshot);
    } catch (error) {
      const diagnostic = boundedSnapshotDiagnostic(error, env);
      try {
        const activityPath = env["PA_ACTIVITY_LOG"]?.trim() || resolve(deploymentDir, "activity.jsonl");
        const event = createActivityEvent({
          deployId: deploymentId,
          kind: "error",
          source: "pi",
          body: diagnostic,
          partType: "task_snapshot_persistence",
        });
        (options.appendActivity ?? appendActivityEvent)(event, activityPath);
        auditPiValueFromEnvironment(env, "activity", event);
        auditPiValueFromEnvironment(env, "todo-diagnostic", diagnostic);
      } catch {
        // Snapshot evidence is best-effort and must never terminate the session.
      }
    }
  };
}

export function boundTodoText(text: string): string {
  const truncated = truncateHead(text, {
    maxBytes: Math.max(1, DEFAULT_MAX_BYTES - 256),
    maxLines: Math.max(1, DEFAULT_MAX_LINES - 1),
  });
  if (!truncated.truncated) return text;
  return `${truncated.content}\n...[truncated todo result: ${truncated.outputLines} of ${truncated.totalLines} lines, ${truncated.outputBytes} of ${truncated.totalBytes} bytes]`;
}

function boundedSnapshotDiagnostic(error: unknown, _env: NodeJS.ProcessEnv): string {
  const message = `Could not persist deployment task snapshot: ${error instanceof Error ? error.message : String(error)}`;
  return message.length > 500 ? `${message.slice(0, 497)}...` : message;
}

function describeMutation(details: TodoDetails): string {
  if (details.action === "list") return formatTasks(details.tasks);
  const labels: Record<Exclude<TodoAction, "list">, string> = {
    add: "Task added",
    update: "Task updated",
    start: "Task started",
    complete: "Task completed",
    cancel: "Task cancelled",
    reorder: "Tasks reordered",
  };
  return `${labels[details.action]}\n${formatTasks(details.tasks)}`;
}

function formatTasks(tasks: TodoTask[]): string {
  if (tasks.length === 0) return "No tasks";
  return taskDisplayRows(tasks, { asOf: new Date().toISOString() }).map(({ task, indent, timing }) => {
    const status = { pending: " ", in_progress: ">", completed: "x", cancelled: "-" }[task.status];
    const dependencies = task.dependencies.length ? ` (depends on ${task.dependencies.map((id) => `#${id}`).join(", ")})` : "";
    return `${indent}[${status}] #${task.id} ${sanitizeDeploymentTaskText(task.text)}${dependencies}${timing}`;
  }).join("\n");
}

function renderTask(task: TodoTask, theme: { fg: (color: string, text: string) => string }): string {
  const markerColor = task.status === "completed" ? "success"
    : task.status === "in_progress" ? "accent"
      : task.status === "cancelled" ? "warning"
        : "dim";
  const marker = theme.fg(markerColor, deploymentTaskStatusMarker(task.status));
  const dependencies = task.dependencies.length ? theme.fg("dim", ` ← ${task.dependencies.map((id) => `#${id}`).join(",")}`) : "";
  return `${marker} ${theme.fg("accent", `#${task.id}`)} ${theme.fg(task.status === "pending" || task.status === "in_progress" ? "muted" : "dim", sanitizeDeploymentTaskText(task.text))}${dependencies}`;
}

function isTodoDetails(value: unknown): value is TodoDetails {
  if (!value || typeof value !== "object") return false;
  if (!("tasks" in value) || !Array.isArray(value.tasks) || !("nextId" in value) || !Number.isInteger(value.nextId)) return false;
  return value.tasks.every((task) => task && typeof task === "object" && "id" in task && Number.isInteger(task.id)
    && "text" in task && typeof task.text === "string" && "status" in task
    && ["pending", "in_progress", "completed", "cancelled"].includes(String(task.status))
    && "order" in task && Number.isInteger(task.order) && "dependencies" in task && Array.isArray(task.dependencies));
}
