// Claude Code keeps its own task list. PA looks at that list and saves one
// replaced file in the shared list format (PAP-470). It is a copy, not proof:
// no approval, tool check or ticket step may read it.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import {
  activeDeploymentTask, atomicTaskWrite, createDeploymentTaskSnapshot, deploymentTaskSnapshotPath, hasDeploymentTaskDependencyCycle,
  isTerminalDeploymentTask, MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES, validateDeploymentTaskSnapshot,
  type DeploymentTask, type DeploymentTaskSnapshot,
} from "./task-snapshot.js";

/** One task as Claude Code's own file has it, and when that file last changed. */
export interface NativeTaskRow extends Pick<DeploymentTask, "id" | "text" | "status" | "dependencies" | "parentId" | "estimateSeconds"> {
  changedAt: number;
}
/** `highest` is Claude Code's own note of the highest number it used, when there is one. */
export type NativeTaskLook = { state: "list"; rows: NativeTaskRow[]; highest?: number } | { state: "missing" } | { state: "unreadable" };
/** Supplied by the runtime adapter for the list of one launch. Reads only. */
export type NativeTaskList = () => Promise<NativeTaskLook>;

/** When a look began and ended by the computer's clock, and its end by a clock that nobody can set. */
export interface LookTime { start: number; end: number; steady: number }

/** What the shared row format cannot hold. Only the watching process needs it. */
interface Track {
  /** A start time is taken once, even when it had to stay empty. */
  wasActive: boolean;
  /** The first good look that saw it active. A start without a time still has its place in the order. */
  activeAt?: number;
  missing?: { steady: number; at?: string };
  /** Missing for two seconds or more. The same number would be a new task. */
  gone?: true;
  /** It vanished with the whole list while PA could not look. Its end is unknown. */
  lost?: true;
}
export interface ClaudeTaskState {
  tasks: DeploymentTask[];
  nextId: number;
  tracks: ReadonlyMap<number, Track>;
  look: LookTime;
}

/** After a longer pause between two good looks PA cannot date a change. */
const LONGEST_GAP_MS = 4_000;
const GONE_MS = 2_000;

/** The start of the launch counts as the first look. */
export function emptyClaudeTasks(look: LookTime): ClaudeTaskState {
  return { tasks: [], nextId: 1, tracks: new Map(), look };
}

/** Merge one good look with the last one. Never changes its arguments. `deleted` are the tasks whose deletion was reported. */
export function mergeClaudeTasks(prior: ClaudeTaskState, rows: readonly NativeTaskRow[], look: LookTime,
  deleted: ReadonlySet<number> = new Set()): ClaudeTaskState {
  const gap = look.steady - prior.look.steady > LONGEST_GAP_MS;
  const dated = (changedAt?: number): string | undefined => {
    if (gap) return;
    if (changedAt !== undefined && changedAt >= prior.look.start && changedAt <= look.end) return new Date(changedAt).toISOString();
    return look.end - prior.look.start > LONGEST_GAP_MS ? undefined : new Date(look.end).toISOString();
  };
  const native = new Map(rows.map(row => [row.id, row]));
  const live = prior.tasks.filter(task => !prior.tracks.get(task.id)?.gone);
  const cleared = gap && live.length > 0 && !live.some(task => native.has(task.id));
  const tasks: DeploymentTask[] = [];
  const tracks = new Map<number, Track>();

  for (const task of prior.tasks) {
    const track = prior.tracks.get(task.id)!;
    if (native.has(task.id)) continue;
    const missing = track.missing ?? { steady: look.steady, at: dated() };
    const next: Track = { ...track, missing };
    if (look.steady - missing.steady >= GONE_MS) next.gone = true;
    const open = !isTerminalDeploymentTask(task);
    if (open && cleared) next.lost = true;
    if (deleted.has(task.id)) delete next.lost;
    tracks.set(task.id, next);
    tasks.push(open && next.gone && !next.lost
      ? { ...task, status: "cancelled", ...(missing.at ? { endedAt: missing.at } : {}) } : { ...task });
  }
  for (const row of rows) {
    const track = prior.tracks.get(row.id);
    const old = track && !track.gone ? prior.tasks.find(task => task.id === row.id) : undefined;
    const active = row.status === "in_progress";
    const times: Pick<DeploymentTask, "createdAt" | "startedAt" | "endedAt"> = old
      ? { createdAt: old.createdAt, startedAt: old.startedAt, endedAt: old.endedAt } : { createdAt: dated(row.changedAt) };
    const wasActive = !!old && !!track?.wasActive;
    if (active && !wasActive) times.startedAt = dated(row.changedAt);
    if (row.status !== "completed") delete times.endedAt;
    else if (old?.status !== "completed") times.endedAt = dated(row.changedAt);
    const activeAt = wasActive ? track?.activeAt : active ? look.steady : undefined;
    tracks.set(row.id, { wasActive: wasActive || active, ...(activeAt !== undefined ? { activeAt } : {}) });
    const { changedAt: _, ...fields } = row;
    for (const key of ["createdAt", "startedAt", "endedAt"] as const) if (times[key] === undefined) delete times[key];
    tasks.push({ ...fields, ...times, order: 0 });
  }
  tasks.sort((a, b) => a.id - b.id);
  tasks.forEach((task, index) => { task.order = index + 1; });
  dropBadLinks(tasks);
  return { tasks, tracks, look, nextId: Math.max(prior.nextId, (tasks.at(-1)?.id ?? 0) + 1) };
}

/** Claude Code does not check links between tasks. Drop the link, never the task. */
function dropBadLinks(tasks: DeploymentTask[]): void {
  const byId = new Map(tasks.map(task => [task.id, task]));
  for (const task of tasks) {
    task.dependencies = [...new Set(task.dependencies)].filter(id => id !== task.id && byId.has(id));
    if (task.parentId === undefined || task.parentId === task.id || !byId.has(task.parentId)) delete task.parentId;
  }
  // The shared format has one level of sub-tasks.
  for (const task of tasks) if (task.parentId !== undefined && byId.get(task.parentId)!.parentId !== undefined) delete task.parentId;
  for (let repairs = 0; hasDeploymentTaskDependencyCycle(tasks); repairs++) {
    if (repairs === 20) {
      for (const task of tasks) task.dependencies = [];
      return;
    }
    // Find the first task that closes a cycle without testing every one.
    let low = 1, high = tasks.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (hasDeploymentTaskDependencyCycle(tasks.slice(0, middle))) high = middle; else low = middle + 1;
    }
    const last = tasks[low - 1]!;
    if (last.dependencies.length) last.dependencies = [];
    else for (const task of tasks) task.dependencies = task.dependencies.filter(id => id !== last.id);
  }
}

export interface SavedClaudeTasks {
  launch: string;
  /** Off: the session was started without task tools, so PA never looks. */
  state: "waiting" | "current" | "unreadable" | "off";
  /** The last good look. It is renewed while nothing changes. */
  lookedAt: string;
  snapshot: DeploymentTaskSnapshot;
  /** Open tasks that vanished with their list. Their end is unknown. */
  lost: number[];
  /** The active task that started last. A start time can be unknown, and the clock can be set back. */
  latest?: number;
  /** Only when unreadable: the last good look at the right list. Clocks stop here. */
  since?: string;
  /** PA was there when the session ended. Without this mark tasks may have changed after the last look. */
  ended?: true;
}

export const claudeTasksPath = (deployDir: string) => deploymentTaskSnapshotPath(deployDir) + ".claude";

/** Names the list and its state, not the time of the last look. */
export function claudeTasksToken({ state, snapshot, lost, since }: Pick<SavedClaudeTasks, "state" | "snapshot" | "lost" | "since">): string {
  return createHash("sha256").update(JSON.stringify([state, snapshot.tasks, snapshot.nextId, lost, since])).digest("hex");
}

export function savedClaudeTasks(deploymentId: string, launch: string, { tasks, nextId, tracks, look }: ClaudeTaskState, unreadableSince?: number, ended = false): SavedClaudeTasks {
  const lookedAt = new Date(look.end).toISOString();
  const lost = tasks.filter(task => tracks.get(task.id)?.lost).map(task => task.id);
  // Between two starts that one look found together, their times decide.
  const latest = activeDeploymentTask(tasks, lost, task => tracks.get(task.id)?.activeAt)?.id;
  return { launch, lookedAt, state: unreadableSince !== undefined ? "unreadable" : tasks.length ? "current" : "waiting",
    ...(unreadableSince !== undefined ? { since: new Date(unreadableSince).toISOString() } : {}),
    lost, ...(latest !== undefined ? { latest } : {}), ...(ended ? { ended } : {}),
    snapshot: createDeploymentTaskSnapshot({ deploymentId, updatedAt: lookedAt, tasks, nextId, severalActive: true }) };
}

/** Saved once, in place of a watched list. */
export function claudeTasksOff(deploymentId: string, launch: string): SavedClaudeTasks {
  const now = Date.now();
  return { ...savedClaudeTasks(deploymentId, launch, emptyClaudeTasks({ start: now, end: now, steady: 0 })), state: "off" };
}

export function writeClaudeTasks(deployDir: string, saved: SavedClaudeTasks): void {
  const { launch, state, lookedAt, snapshot, lost, latest, since, ended } = saved;
  const body = JSON.stringify({ version: 1, deployment: snapshot.deploymentId, launch, state, lookedAt, since, ended, lost, latest, snapshot }) + "\n";
  if (Buffer.byteLength(body) > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw Error("Task list is too large");
  atomicTaskWrite(claudeTasksPath(deployDir), body);
}

/** Undefined when this run has no such file. Throws when it cannot be trusted. */
export function readClaudeTasks(deployDir: string, deploymentId: string, launch: string, charge?: (bytes: number) => void): SavedClaudeTasks | undefined {
  let fd: number;
  try { fd = openSync(claudeTasksPath(deployDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw Error();
    charge?.(stat.size);
    text = readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
  const value = JSON.parse(text);
  const { state, lookedAt, lost, latest, since, ended } = value;
  const snapshot = validateDeploymentTaskSnapshot(value.snapshot, deploymentId, { severalActive: true });
  if (value.version !== 1 || value.deployment !== deploymentId || value.launch !== launch || lookedAt !== snapshot.updatedAt || (ended !== undefined && ended !== true) ||
      (state === "unreadable" ? typeof since !== "string" || new Date(since).toISOString() !== since
        : since !== undefined || (state !== (snapshot.tasks.length ? "current" : "waiting") && (state !== "off" || snapshot.tasks.length))) ||
      !Array.isArray(lost) || !lost.every(id => snapshot.tasks.some(task => task.id === id)) ||
      (latest !== undefined && !snapshot.tasks.some(task => task.id === latest && task.status === "in_progress"))) throw Error();
  return { launch, state, lookedAt, snapshot, lost, ...(latest !== undefined ? { latest } : {}), ...(since ? { since } : {}), ...(ended ? { ended } : {}) };
}
