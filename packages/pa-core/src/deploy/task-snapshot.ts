import { taskJournal } from "./task-journal.js";
import { readClaudeTasks, type SavedClaudeTasks } from "./claude-task-list.js";
import { existsSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

export const DEPLOYMENT_TASK_SNAPSHOT_FILE = "deployment-tasks.json";
export const DEPLOYMENT_TASK_SNAPSHOT_VERSION = 1;
export const MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES = 5 * 1024 * 1024;
export const MAX_DEPLOYMENT_TASK_SECTION_BYTES = 50 * 1024;
export const MAX_DEPLOYMENT_TASK_SECTION_LINES = 2_000;

export const DEPLOYMENT_TASK_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export type DeploymentTaskStatus = (typeof DEPLOYMENT_TASK_STATUSES)[number];

export interface DeploymentTask {
  id: number;
  text: string;
  status: DeploymentTaskStatus;
  order: number;
  dependencies: number[];
  parentId?: number;
  estimateSeconds?: number;
  createdAt?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface DeploymentTaskSnapshot {
  schemaVersion: typeof DEPLOYMENT_TASK_SNAPSHOT_VERSION;
  deploymentId: string;
  updatedAt: string;
  tasks: DeploymentTask[];
  nextId: number;
}

export interface CreateDeploymentTaskSnapshotInput {
  deploymentId: string;
  updatedAt?: string;
  tasks: readonly DeploymentTask[];
  nextId: number;
  severalActive?: boolean;
}

export interface DeploymentTaskSnapshotWriteOptions {
  rename?: (source: string, destination: string) => void;
}

export type DeploymentTaskSnapshotErrorKind = "malformed" | "unsupported_version" | "deployment_mismatch" | "oversized";

export class DeploymentTaskSnapshotError extends Error {
  constructor(
    readonly kind: DeploymentTaskSnapshotErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "DeploymentTaskSnapshotError";
  }
}

export function deploymentTaskSnapshotPath(deploymentDir: string): string {
  return resolve(deploymentDir, DEPLOYMENT_TASK_SNAPSHOT_FILE);
}

export function createDeploymentTaskSnapshot(input: CreateDeploymentTaskSnapshotInput): DeploymentTaskSnapshot {
  const candidate = {
    schemaVersion: DEPLOYMENT_TASK_SNAPSHOT_VERSION,
    deploymentId: input.deploymentId,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    tasks: input.tasks.map(cloneTask),
    nextId: input.nextId,
  };
  return validateDeploymentTaskSnapshot(candidate, input.deploymentId, input);
}

/** Only PA's copy of Claude Code's own list may hold several active tasks. */
export function validateDeploymentTaskSnapshot(value: unknown, expectedDeploymentId: string, options: { severalActive?: boolean } = {}): DeploymentTaskSnapshot {
  if (!isRecord(value)) throw malformed("snapshot must be an object");
  if (value["schemaVersion"] !== DEPLOYMENT_TASK_SNAPSHOT_VERSION) {
    throw new DeploymentTaskSnapshotError("unsupported_version", "Unsupported deployment task snapshot schema version");
  }
  if (typeof value["deploymentId"] !== "string" || value["deploymentId"].length === 0) {
    throw malformed("deploymentId must be a non-empty string");
  }
  if (value["deploymentId"] !== expectedDeploymentId) {
    throw new DeploymentTaskSnapshotError("deployment_mismatch", `Deployment task snapshot ID does not match ${expectedDeploymentId}`);
  }
  if (typeof value["updatedAt"] !== "string" || !isIsoTimestamp(value["updatedAt"])) {
    throw malformed("updatedAt must be an ISO timestamp");
  }
  if (!Array.isArray(value["tasks"])) throw malformed("tasks must be an array");
  if (!isPositiveInteger(value["nextId"])) throw malformed("nextId must be a positive integer");

  const tasks = value["tasks"].map((task, index) => validateTask(task, index));
  const ids = new Map<number, DeploymentTask>();
  for (const [index, task] of tasks.entries()) {
    if (ids.has(task.id)) throw malformed(`task #${task.id} is duplicated`);
    ids.set(task.id, task);
    if (task.order !== index + 1) throw malformed("tasks must be stored in complete order");
  }
  for (const task of tasks) {
    // A closed parent is valid in a saved list. Admission belongs to the transition.
    if (task.parentId !== undefined) {
      const parent = ids.get(task.parentId);
      if (!parent || parent === task || parent.parentId !== undefined) {
        throw malformed(`task #${task.id} requires a distinct root parent`);
      }
    }
    const dependencies = new Set<number>();
    for (const dependency of task.dependencies) {
      if (dependencies.has(dependency)) throw malformed(`task #${task.id} has duplicate dependencies`);
      dependencies.add(dependency);
      if (dependency === task.id) throw malformed(`task #${task.id} cannot depend on itself`);
      if (!ids.has(dependency)) throw malformed(`task #${task.id} has unknown dependency #${dependency}`);
    }
  }
  const maximumId = tasks.reduce((maximum, task) => Math.max(maximum, task.id), 0);
  if (value["nextId"] <= maximumId) throw malformed("nextId must be greater than every task ID");
  if (!options.severalActive && tasks.filter((task) => task.status === "in_progress").length > 1) {
    throw malformed("only one task may be in progress");
  }
  if (hasDeploymentTaskDependencyCycle(tasks)) throw malformed("task dependencies must not contain a cycle");

  return {
    schemaVersion: DEPLOYMENT_TASK_SNAPSHOT_VERSION,
    deploymentId: value["deploymentId"],
    updatedAt: value["updatedAt"],
    tasks: tasks.map(cloneTask),
    nextId: value["nextId"],
  };
}

export function parseDeploymentTaskSnapshot(text: string, expectedDeploymentId: string): DeploymentTaskSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw malformed("file is not valid JSON");
  }
  return validateDeploymentTaskSnapshot(value, expectedDeploymentId);
}

export function readDeploymentTaskSnapshot(path: string, expectedDeploymentId: string): DeploymentTaskSnapshot {
  const size = statSync(path).size;
  if (size > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw oversized(size);
  const content = readFileSync(path);
  if (content.byteLength > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw oversized(content.byteLength);
  return parseDeploymentTaskSnapshot(content.toString("utf8"), expectedDeploymentId);
}

export function writeDeploymentTaskSnapshot(
  path: string,
  snapshot: DeploymentTaskSnapshot,
  options: DeploymentTaskSnapshotWriteOptions = {},
): void {
  const validated = validateDeploymentTaskSnapshot(snapshot, snapshot.deploymentId);
  const body = `${JSON.stringify(validated)}\n`;
  const size = Buffer.byteLength(body, "utf8");
  if (size > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw oversized(size);
  atomicTaskWrite(path, body, options);
}

export function atomicTaskWrite(path: string, body: string, options: DeploymentTaskSnapshotWriteOptions = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(temporary, 0o600);
    (options.rename ?? renameSync)(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {
      // The original write error remains authoritative; a private temporary
      // file is safe to leave for later workspace cleanup.
    }
    throw error;
  }
}

export function deploymentTaskStatusMarker(status: DeploymentTaskStatus): "○" | "▶" | "✓" | "−" {
  switch (status) {
    case "pending": return "○";
    case "in_progress": return "▶";
    case "completed": return "✓";
    case "cancelled": return "−";
  }
}

export function sanitizeDeploymentTaskText(text: string, options?: { emojiJoiners?: boolean }): string {
  return text
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/\u001b[P^_][\s\S]*?\u001b\\/gu, "")
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[@-_]/gu, "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, (controls, offset: number, source: string) => {
      if (options?.emojiJoiners && controls === "\u200d" &&
          /\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?$/u.test(source.slice(Math.max(0, offset - 4), offset)) &&
          /^\p{Extended_Pictographic}/u.test(source.slice(offset + 1, offset + 3))) return controls;
      return " ";
    })
    .replace(/\s+/gu, " ")
    .trim();
}

export function formatTaskSeconds(seconds: number): string {
  if (seconds === 0) return "0s";
  if (seconds < 1) return "<1s";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const rest = whole % 60;
  return [hours && `${hours}h`, minutes && `${minutes}m`, rest && `${rest}s`].filter(Boolean).join(" ");
}

function durationLabel(ms: number | undefined): string {
  return ms === undefined ? "unavailable" : formatTaskSeconds(ms / 1000);
}

export interface TaskClock {
  /** Supplied by the reader. Omit when the current state cannot be verified. */
  asOf?: string;
  interrupted?: boolean;
  frozen?: boolean;
  /** Frozen at an unconfirmed save: label open intervals as saved, not actual. */
  saved?: boolean;
  /** Open tasks whose list vanished unseen: no running clock, end unknown. */
  lost?: readonly number[];
}

function taskTiming(task: DeploymentTask, children: DeploymentTask[], clock: TaskClock): string {
  const fields: string[] = [];
  const interrupted = clock.interrupted || !!clock.lost?.includes(task.id);
  const tracking = !interrupted && !terminal(task) && !!task.startedAt &&
    children.some(child => child.status === "in_progress" && !clock.lost?.includes(child.id));
  if (tracking) fields.push("tracking children");
  if (task.status === "cancelled") fields.push("cancelled");
  if (terminal(task)) {
    fields.push("actual " + durationLabel(deploymentTaskDurationMs(task)));
  } else if (task.startedAt || task.status === "in_progress") {
    if (interrupted) fields.push("interrupted", "end unknown");
    else {
      const label = clock.frozen && clock.saved && task.status === "in_progress" ? "saved"
        : tracking || task.status === "pending" || clock.frozen ? "actual" : "running";
      fields.push(label + " " + durationLabel(deploymentTaskDurationMs(task, clock.asOf)));
    }
  }
  if (children.length) {
    let subtotal = 0, timed = 0, pending = 0;
    let incomplete = false;
    for (const child of children) {
      if (child.status === "pending" && !child.startedAt) pending++;
      if (terminal(task) && (!terminal(child) ||
          (task.endedAt && child.endedAt && Date.parse(child.endedAt) > Date.parse(task.endedAt)))) {
        incomplete = true;
      }
      const elapsed = deploymentTaskDurationMs(child, clock.lost?.includes(child.id) ? undefined : clock.asOf);
      if (elapsed !== undefined) {
        timed++;
        subtotal += elapsed;
      }
    }
    if (incomplete) fields.push("inconsistent progress", "total incomplete");
    const ongoing = !terminal(task) && !interrupted && timed > 0;
    fields.push("computed " + durationLabel(timed ? subtotal : undefined) + (ongoing ? " so far" : ""));
    if (timed < children.length) fields.push(`${timed} of ${children.length} timed`);
    if (pending) fields.push(`${pending} pending`);
  }
  if (task.estimateSeconds) fields.push("estimate " + formatTaskSeconds(task.estimateSeconds));
  return fields.length ? " · " + fields.join(" · ") : "";
}

/** Validated snapshots are already in stored order. Aggregate before clipping any view. */
export function taskDisplayRows(tasks: readonly DeploymentTask[], clock: TaskClock) {
  const families = new Map<number, DeploymentTask[]>();
  for (const child of tasks) {
    if (child.parentId === undefined) continue;
    const siblings = families.get(child.parentId) ?? [];
    siblings.push(child);
    families.set(child.parentId, siblings);
  }
  const rows: { task: DeploymentTask; indent: string; timing: string }[] = [];
  for (const task of tasks) {
    if (task.parentId !== undefined) continue;
    const children = families.get(task.id) ?? [];
    rows.push({ task, indent: "", timing: taskTiming(task, children, clock) });
    for (const child of children) rows.push({ task: child, indent: "  ", timing: taskTiming(child, [], clock) });
  }
  return rows;
}

export function formatTaskRows(tasks: readonly DeploymentTask[], clock: TaskClock, limit = tasks.length): string[] {
  return taskDisplayRows(tasks, clock).slice(0, limit).map(({ task, indent, timing }) => {
    const dependencies = task.dependencies.length ? " ← " + task.dependencies.map(id => "#" + id).join(",") : "";
    return `${indent}${deploymentTaskStatusMarker(task.status)} #${task.id} ${sanitizeDeploymentTaskText(task.text)}${dependencies}${timing}`;
  });
}

export function formatDeploymentTaskSection(snapshot: DeploymentTaskSnapshot, notice?: string, clock: TaskClock = {}): string {
  const completed = snapshot.tasks.filter((task) => task.status === "completed").length;
  const header = [`Session tasks: ${completed}/${snapshot.tasks.length} completed`, `  Freshness: ${snapshot.updatedAt}`, ...(notice ? [notice] : [])];
  if (snapshot.tasks.length === 0) return [...header, "  No session tasks"].join("\n");

  const rows = formatTaskRows(snapshot.tasks, clock).map(row => "  " + row);
  const complete = [...header, ...rows];
  if (fitsTaskSection(complete)) return complete.join("\n");

  const selected: string[] = [];
  let bytes = Buffer.byteLength(header.join("\n"));
  for (const row of rows) {
    const omitted = rows.length - selected.length - 1;
    bytes += 1 + Buffer.byteLength(row);
    if (header.length + selected.length + 2 > MAX_DEPLOYMENT_TASK_SECTION_LINES ||
        bytes + 1 + Buffer.byteLength(taskOmissionNotice(omitted)) > MAX_DEPLOYMENT_TASK_SECTION_BYTES) break;
    selected.push(row);
  }
  const omitted = rows.length - selected.length;
  return [...header, ...selected, taskOmissionNotice(omitted)].join("\n");
}

export function formatDeploymentTasksUnavailable(reason: string): string {
  const normalized = sanitizeDeploymentTaskText(reason) || "snapshot could not be read";
  const safeReason = [...normalized].length > 200 ? `${[...normalized].slice(0, 197).join("")}...` : normalized;
  return `Session tasks: unavailable\n  Tasks unavailable: ${safeReason}`;
}

export function deploymentTaskSnapshotUnavailableReason(error: unknown): string {
  if (error instanceof DeploymentTaskSnapshotError) {
    switch (error.kind) {
      case "malformed": return "snapshot is malformed";
      case "unsupported_version": return "snapshot schema version is unsupported";
      case "deployment_mismatch": return "snapshot deployment ID does not match";
      case "oversized": return `snapshot exceeds ${MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES} byte read limit`;
    }
  }
  return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "snapshot file is missing" : "snapshot could not be read";
}

function fitsTaskSection(lines: string[]): boolean {
  return lines.length <= MAX_DEPLOYMENT_TASK_SECTION_LINES
    && Buffer.byteLength(lines.join("\n"), "utf8") <= MAX_DEPLOYMENT_TASK_SECTION_BYTES;
}

function taskOmissionNotice(omitted: number): string {
  return `  ... [${omitted} ${omitted === 1 ? "task" : "tasks"} omitted: task section limit of ${MAX_DEPLOYMENT_TASK_SECTION_BYTES} bytes/${MAX_DEPLOYMENT_TASK_SECTION_LINES} lines]`;
}

function validateTask(value: unknown, index: number): DeploymentTask {
  if (!isRecord(value)) throw malformed(`task at index ${index} must be an object`);
  if (!isPositiveInteger(value["id"])) throw malformed(`task at index ${index} has an invalid id`);
  if (typeof value["text"] !== "string" || value["text"].trim().length === 0) {
    throw malformed(`task #${value["id"]} has invalid text`);
  }
  if (!isDeploymentTaskStatus(value["status"])) throw malformed(`task #${value["id"]} has an invalid status`);
  if (!isPositiveInteger(value["order"])) throw malformed(`task #${value["id"]} has an invalid order`);
  if (!Array.isArray(value["dependencies"]) || !value["dependencies"].every(isPositiveInteger)) {
    throw malformed(`task #${value["id"]} has invalid dependencies`);
  }
  const metadata: Partial<DeploymentTask> = {};
  for (const key of ["parentId", "estimateSeconds"] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (!isPositiveInteger(field) || !Number.isSafeInteger(field)) throw malformed(`invalid ${key}`);
    metadata[key] = field;
  }
  for (const key of ["createdAt", "startedAt", "endedAt"] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== "string" || !isIsoTimestamp(field)) throw malformed(`invalid ${key}`);
    metadata[key] = field;
  }
  return {
    ...metadata,
    id: value["id"],
    text: value["text"],
    status: value["status"],
    order: value["order"],
    dependencies: [...value["dependencies"]],
  };
}

function cloneTask(task: DeploymentTask): DeploymentTask {
  return { ...task, dependencies: [...task.dependencies] };
}

export function hasDeploymentTaskDependencyCycle(
  tasks: readonly Pick<DeploymentTask, "id" | "dependencies" | "parentId">[],
): boolean {
  // Positive nodes represent finishes, negative nodes starts. Each edge
  // points to a prerequisite event. Never persist these synthetic edges.
  const prerequisites = new Map<number, number[]>();
  for (const { id, dependencies, parentId } of tasks) {
    prerequisites.set(id, [-id]);
    prerequisites.set(-id, parentId === undefined ? dependencies : [...dependencies, -parentId]);
  }
  for (const { id, parentId } of tasks) {
    if (parentId !== undefined) prerequisites.get(parentId)?.push(id);
  }
  const state = new Map<number, "visiting" | "visited">();

  for (const task of tasks) {
    if (state.get(task.id) === "visited") continue;
    const stack: Array<{ id: number; dependencyIndex: number }> = [{ id: task.id, dependencyIndex: 0 }];

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (state.get(frame.id) === undefined) state.set(frame.id, "visiting");
      const dependencies = prerequisites.get(frame.id) ?? [];
      if (frame.dependencyIndex >= dependencies.length) {
        state.set(frame.id, "visited");
        stack.pop();
        continue;
      }

      const dependency = dependencies[frame.dependencyIndex++]!;
      const dependencyState = state.get(dependency);
      if (dependencyState === "visiting") return true;
      if (dependencyState !== "visited") stack.push({ id: dependency, dependencyIndex: 0 });
    }
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && typeof value === "number" && value >= 1;
}

function isDeploymentTaskStatus(value: unknown): value is DeploymentTaskStatus {
  return typeof value === "string" && (DEPLOYMENT_TASK_STATUSES as readonly string[]).includes(value);
}

function isIsoTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function malformed(reason: string): Error {
  return new DeploymentTaskSnapshotError("malformed", `Deployment task snapshot is malformed: ${reason}`);
}

function oversized(size: number): Error {
  return new DeploymentTaskSnapshotError("oversized", `Deployment task snapshot exceeds ${MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES} bytes (${size} bytes)`);
}

export type DeploymentTaskTransition =
  | { action: "add"; text: string; dependencies?: number[]; parentId?: number; estimateSeconds?: number }
  | { action: "update"; id: number; text?: string; dependencies?: number[] }
  | { action: "start" | "pause" | "complete" | "cancel"; id: number };

export class OpenTaskChildrenError extends Error {
  constructor(
    readonly parentId: number,
    readonly action: "complete" | "cancel",
    readonly childIds: readonly number[],
  ) {
    const shown = childIds.slice(0, 20).map((id) => `#${id}`).join(", ");
    const more = childIds.length > 20 ? ` and ${childIds.length - 20} more` : "";
    super(`Cannot ${action} #${parentId}. Complete or cancel open children ${shown}${more} first.`);
    this.name = "OpenTaskChildrenError";
  }
}

function terminal(task: DeploymentTask): boolean {
  return task.status === "completed" || task.status === "cancelled";
}

export const isTerminalDeploymentTask = terminal;

/** The task a status line names: the active one started last, or the higher number. `seen` knows more than the times. */
export function activeDeploymentTask<T extends DeploymentTask>(tasks: readonly T[], lost: readonly number[] = [],
  seen: (task: T) => number | undefined = () => undefined): T | undefined {
  return tasks.filter(task => task.status === "in_progress" && !lost.includes(task.id))
    .sort((a, b) => (seen(b) ?? 0) - (seen(a) ?? 0) || (Date.parse(b.startedAt ?? "") || 0) - (Date.parse(a.startedAt ?? "") || 0) || b.id - a.id)[0];
}

/** Only call for a proven event. Reading or restoring a list supplies no such evidence. */
export function recordDeploymentTaskEvent(
  task: DeploymentTask,
  event: "create" | "start" | "end",
  observedAt: string,
): DeploymentTask {
  if (!isIsoTimestamp(observedAt)) throw malformed("invalid observation time");
  const key = event === "create" ? "createdAt" : event === "start" ? "startedAt" : "endedAt";
  return { ...cloneTask(task), [key]: task[key] ?? observedAt };
}

export function deploymentTaskDurationMs(task: DeploymentTask, asOf?: string): number | undefined {
  const end = terminal(task) ? task.endedAt : asOf;
  if (!task.startedAt || !end) return undefined;
  const elapsed = Date.parse(end) - Date.parse(task.startedAt);
  return elapsed >= 0 ? elapsed : undefined;
}

function checkTaskLifecycle(
  tasks: DeploymentTask[],
  byId: Map<number, DeploymentTask>,
  task: DeploymentTask,
  action: "start" | "complete" | "cancel",
): void {
  if (action !== "start") {
    const children = tasks.filter((child) => child.parentId === task.id);
    const open = children.filter((child) => !terminal(child));
    if (open.length) throw new OpenTaskChildrenError(task.id, action, open.map(({ id }) => id));
    if (action === "complete" && children.length && !task.startedAt) {
      throw malformed("start the parent before completing it");
    }
  }
  if (action !== "cancel") {
    const blocked = task.dependencies.find((id) => byId.get(id)?.status !== "completed");
    if (blocked !== undefined) throw malformed(`dependency #${blocked} is not completed`);
    if (task.parentId !== undefined) {
      const parent = byId.get(task.parentId)!;
      if (!parent.startedAt || terminal(parent)) throw malformed("child work requires a started, open parent");
    }
  }
}

/** Apply one local operation on a private copy. Native observations bypass local admission. */
export function transitionDeploymentTask(
  previous: DeploymentTaskSnapshot,
  expectedDeploymentId: string,
  change: DeploymentTaskTransition,
  observedAt: string,
): DeploymentTaskSnapshot {
  const next = validateDeploymentTaskSnapshot(previous, expectedDeploymentId);
  next.updatedAt = observedAt;
  const { tasks } = next;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (change.action === "add") {
    const parent = change.parentId === undefined ? undefined : byId.get(change.parentId);
    if (parent && terminal(parent)) throw malformed("cannot add a child to a closed parent");
    tasks.push(recordDeploymentTaskEvent({
      id: next.nextId++, order: tasks.length + 1, status: "pending", text: change.text,
      dependencies: change.dependencies ?? [], parentId: change.parentId, estimateSeconds: change.estimateSeconds,
    }, "create", observedAt));
  } else {
    const task = byId.get(change.id);
    if (!task) throw malformed("unknown task");
    if (terminal(task)) throw malformed("cannot change a closed task");
    if (change.action === "update") {
      if (change.text !== undefined) task.text = change.text;
      if (change.dependencies !== undefined) task.dependencies = change.dependencies;
    } else if (change.action === "pause") {
      task.status = "pending";
    } else {
      checkTaskLifecycle(tasks, byId, task, change.action);
      if (change.action === "start" && task.status !== "in_progress") {
        if (task.parentId !== undefined) byId.get(task.parentId)!.status = "pending";
        task.status = "in_progress";
        tasks[task.order - 1] = recordDeploymentTaskEvent(task, "start", observedAt);
      } else if (change.action === "complete" || change.action === "cancel") {
        task.status = change.action === "complete" ? "completed" : "cancelled";
        tasks[task.order - 1] = recordDeploymentTaskEvent(task, "end", observedAt);
      }
    }
  }
  return validateDeploymentTaskSnapshot(next, expectedDeploymentId);
}

export const TASK_TIMING_UNAVAILABLE = "Task timing unavailable · last update unverified";
export const WAITING_FOR_FIRST_TASK = "Waiting for first task";
export const NO_TASKS_IN_SESSION = "No tasks in this session";
export const NO_TASK_TOOLS = "This session has no task tools";
type PublicationPhase = "updating" | "conflict" | "current";

export function initializeClaudeTasks(dir: string, deploymentId: string, sessionId: string): void {
  const path = deploymentTaskSnapshotPath(dir);
  if (existsSync(path) || existsSync(path + ".publication")) throw Error(TASK_TIMING_UNAVAILABLE);
  writeFileSync(path + ".launch", JSON.stringify({ deploymentId, sessionId, protocol: 1 }), { flag: "wx", mode: 0o600 });
  const publish = beginClaudePublication(path, deploymentId);
  writeDeploymentTaskSnapshot(path, createDeploymentTaskSnapshot({ deploymentId, tasks: [], nextId: 1 }));
  publish("current");
}

export function claudeTaskLaunch(path: string, deploymentId: string, sessionId?: string): boolean {
  if (!existsSync(path + ".launch") && !existsSync(path + ".publication")) return false;
  const launch = JSON.parse(readFileSync(path + ".launch", "utf8"));
  if (launch.protocol !== 1 || launch.deploymentId !== deploymentId || !launch.sessionId ||
      (sessionId !== undefined && launch.sessionId !== sessionId)) throw Error(TASK_TIMING_UNAVAILABLE);
  return true;
}

function publicationBytes(path: string, deploymentId: string) {
  if (statSync(path).size > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw Error();
  const bytes = readFileSync(path);
  if (bytes.length > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw Error();
  const snapshot = parseDeploymentTaskSnapshot(bytes.toString("utf8"), deploymentId);
  return { snapshot, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Called under the publisher lock or before launch. Never store native task text here. */
export function beginClaudePublication(path: string, deploymentId: string) {
  const attemptId = randomBytes(16).toString("hex");
  const set = (phase: PublicationPhase) => {
    const sha256 = phase === "current" ? publicationBytes(path, deploymentId).sha256 : undefined;
    atomicTaskWrite(path + ".publication", JSON.stringify({ deploymentId, attemptId, phase, sha256 }) + "\n");
  };
  set("updating");
  return set;
}

export interface TaskPublication {
  snapshot?: DeploymentTaskSnapshot;
  notice?: string;
  frozenAt?: string;
  /** A Pi list whose session branch was not confirmed current: frozen at its save. */
  unverifiedSave?: true;
  /** The list can be read, and nobody has added a task yet. */
  waiting?: true;
  /** Open tasks of a Claude Code list that vanished unseen. */
  lost?: number[];
  /** The task a status line names, when PA knows more than the start times. */
  latest?: number;
  /** The notice is about reading the list itself and stands above it. */
  unread?: true;
  /** What counts instead once the session has ended: the list as PA left it, or that PA stopped before the end. */
  settled?: TaskPublication;
  /** Internal revision binding for the Pi display challenge. */
  journalToken?: string;
}

/** A working watcher renews its save every five seconds. */
export const CLAUDE_OUTDATED_MS = 15_000;
/** A look from the future: the clock was set back. */
const FUTURE_MS = 5_000;
const clockTime = (iso: string) => iso.slice(11, 16) + " UTC";

export const claudeUnreadableNotice = (since?: string) => since
  ? `PA cannot read Claude Code’s task list since ${clockTime(since)}. See the session` : "PA cannot read Claude Code’s task list. See the session";
export const claudeOutdatedNotice = (lookedAt: string) => `PA no longer updates this task list. Last look ${clockTime(lookedAt)}`;
/** The same two sentences where a narrow status line has no room for them. The time stays. */
export function shortClaudeNotice(notice: string): string | undefined {
  const [, unreadable, time] = /^PA (?:(cannot read)|no longer updates) .*?(?: (?:since|Last look) (\d\d:\d\d UTC)|$)/.exec(notice) ?? [];
  if (time) return `${unreadable ? "Unreadable" : "Not updated"} since ${time}`;
  return unreadable && "PA cannot read tasks";
}

function claudePublication({ state, lookedAt, snapshot, lost, latest, since, ended }: SavedClaudeTasks, now: Date): TaskPublication {
  if (state === "off") return { notice: NO_TASK_TOOLS };
  const known = snapshot.tasks.length > 0;
  /** The last list with its clocks stopped, or the sentence alone when PA never read one. */
  const stopped = (at: string, notice: string): TaskPublication => ({ notice, unread: true,
    ...(known ? { snapshot: { ...snapshot, updatedAt: at }, frozenAt: at, ...(lost.length ? { lost } : {}) } : {}) });
  const saved: TaskPublication = state === "unreadable" ? stopped(since!, claudeUnreadableNotice(known ? since : undefined))
    : state === "waiting" ? { notice: WAITING_FOR_FIRST_TASK, waiting: true } : { snapshot, ...(lost.length ? { lost } : {}), ...(latest !== undefined ? { latest } : {}) };
  const age = now.getTime() - Date.parse(lookedAt);
  const outdated = stopped(lookedAt, claudeOutdatedNotice(lookedAt));
  if (age > CLAUDE_OUTDATED_MS || age < -FUTURE_MS) return ended ? { ...outdated, settled: saved } : outdated;
  return ended ? saved : { ...saved, settled: outdated };
}

/**
 * PAP-456 R9 fallback. Names the save time and its age so a stopped timer is
 * never read as current. An invalid or future save time has an unknown age.
 */
export function unverifiedSaveNotice(savedAt: string, now: Date): string {
  const saved = Date.parse(savedAt);
  const valid = Number.isFinite(saved) && Number.isFinite(now.getTime()) && saved <= now.getTime();
  const at = Number.isFinite(saved) ? new Date(saved).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "unknown time";
  const age = valid ? formatTaskSeconds(Math.floor((now.getTime() - saved) / 1000)) : "unknown";
  return `Last saved ${at} · age ${age} · session branch unverified · timer stopped at save`;
}

/** A deleted task leaves its number behind. */
export const noTaskYet = ({ tasks, nextId }: Pick<DeploymentTaskSnapshot, "tasks" | "nextId">) => !tasks.length && nextId === 1;

/** Only the Pi owner can independently attest the selected branch AND task revision. */
export function readTaskPublication(path: string, id: string, runtime?: string,
  confirmsPi?: (snapshot: DeploymentTaskSnapshot, sha256: string) => boolean, now: Date = new Date(), legacyOnly = false): TaskPublication {
  try {
    const dir = dirname(path);
    const owner = resolve(dir, "task-owner.json");
    if (existsSync(owner)) {
      if (legacyOnly) return { notice: TASK_TIMING_UNAVAILABLE };
      const record = JSON.parse(readFileSync(owner, "utf8"));
      if (record.deployment !== id || (runtime && record.runtime !== runtime) || !record.generation) throw Error();
      const claude = record.runtime === "claudecode" ? readClaudeTasks(dir, id, record.generation) : undefined;
      if (claude) return claudePublication(claude, now);
      const view = taskJournal(dir, id, record.generation, () => {}).readState();
      // Only a list without any saved file is new. A damaged one is unconfirmed or unavailable.
      if (view.state === "absent" && record.runtime === "codex") return { notice: WAITING_FOR_FIRST_TASK, waiting: true };
      if (view.state === "unconfirmed" || view.state === "unavailable" || view.state === "absent") return { notice: TASK_TIMING_UNAVAILABLE };
      if (view.state === "stale") return { snapshot: view.snapshot, frozenAt: view.frozenAt,
        notice: "Task save unconfirmed. Timer stopped. Check the original operation before retrying." };
      if (record.runtime === "pi" && !confirmsPi?.(view.snapshot, view.token)) {
        return { snapshot: view.snapshot, journalToken: view.token, frozenAt: view.snapshot.updatedAt,
          unverifiedSave: true, notice: unverifiedSaveNotice(view.snapshot.updatedAt, now) };
      }
      return { snapshot: view.snapshot, ...(record.runtime === "codex" && noTaskYet(view.snapshot) ? { waiting: true } : {}) };
    }
    if (claudeTaskLaunch(path, id)) {
      const marker = path + ".publication";
      const before = readFileSync(marker, "utf8");
      const proof = JSON.parse(before);
      const { snapshot, sha256 } = publicationBytes(path, id);
      if (proof.deploymentId !== id || !/^[a-f0-9]{32}$/.test(proof.attemptId) || proof.phase !== "current" ||
          proof.sha256 !== sha256 || before !== readFileSync(marker, "utf8")) throw Error();
      const parents = new Set(snapshot.tasks.filter(t => t.status === "completed" || t.status === "cancelled").map(t => t.id));
      if (snapshot.tasks.some(t => t.parentId && parents.has(t.parentId) && t.status !== "completed" && t.status !== "cancelled")) {
        return { snapshot, notice: "Inconsistent progress · open child under a closed parent · total incomplete", frozenAt: snapshot.updatedAt };
      }
      return { snapshot };
    }
  } catch { return { notice: TASK_TIMING_UNAVAILABLE }; }
  const publication = confirmsPi ? publicationBytes(path, id) : undefined;
  const snapshot = publication?.snapshot ?? readDeploymentTaskSnapshot(path, id);
  const session = (name: string) => existsSync(resolve(dirname(path), `session-id-${name}.txt`));
  if ((runtime === "claudecode" || session("claudecode")) &&
      snapshot.tasks.some(t => t.createdAt || t.startedAt || t.endedAt || t.parentId || t.estimateSeconds)) {
    return { notice: TASK_TIMING_UNAVAILABLE };
  }
  if ((runtime === "pi" || session("pi")) && !confirmsPi?.(snapshot, publication!.sha256)) {
    return { snapshot, frozenAt: snapshot.updatedAt, unverifiedSave: true, notice: unverifiedSaveNotice(snapshot.updatedAt, now) };
  }
  return { snapshot };
}
