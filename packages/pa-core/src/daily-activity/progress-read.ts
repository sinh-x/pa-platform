import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { taskJournal } from "../deploy/task-journal.js";
import { claudeTasksPath, readClaudeTasks, type SavedClaudeTasks } from "../deploy/claude-task-list.js";
import { getActivityLogPath } from "../activity/index.js";
import { CLAUDE_OUTDATED_MS, deploymentTaskSnapshotPath, MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES, readTaskPublication } from "../deploy/task-snapshot.js";
import type { ActivityBudget } from "./budget.js";
import type { ActivitySessionRecord } from "./day-view.js";
import { gapReason, inspectFile, isRecord, readLines, readRecord, SourceGap, sourceTime } from "./line-reader.js";
import type { CoverageReason } from "./model.js";

const LARGEST_LOG = 16 * 1024 * 1024;

export interface RunWindow {
  id: string;
  runtime: string | null;
  /** The run's own folder. */
  folder: string;
  /** The part of the day in which the run could work, in epoch milliseconds. `to` is exclusive. */
  from: number;
  to: number;
  /** When the record of the run was closed, also when that proves no exit. */
  closed?: number;
}
export interface ProgressRead {
  /** At most two entries: the last request and the last progress in the window. */
  activity: ActivitySessionRecord["activity"];
  log: CoverageReason[];
  tasks: CoverageReason[];
}
type Evidence = "recorded" | "request";
type Note = (evidence: Evidence, at: number) => void;

/** Dated evidence that a run worked, from its activity log and its task list.
 * Only the last of each kind is kept, so one action that was logged in two
 * shapes cannot count twice. */
export function readProgress(run: RunWindow, budget: ActivityBudget): ProgressRead {
  // The root was resolved by readSessions. A deployment must be a real
  // directory directly below it, and remain the same through both reads.
  let before;
  try {
    before = lstatSync(run.folder, { bigint: true });
    if (!before.isDirectory() || realpathSync(run.folder) !== run.folder) throw new SourceGap("source-unsafe");
  } catch (error) {
    const reason = gapReason(error);
    return { activity: [], log: [reason], tasks: reason === "source-missing" ? [] : [reason] };
  }
  const last = new Map<Evidence, number>();
  const note: Note = (evidence, at) => {
    if (at >= run.from && at < run.to && at > (last.get(evidence) ?? -Infinity)) last.set(evidence, at);
  };
  const log = readLog(run, budget, note);
  if (log.includes("source-changed")) last.clear();
  const tasks = readTasks(run, budget, note);
  try {
    const after = lstatSync(run.folder, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || realpathSync(run.folder) !== run.folder) throw new SourceGap("source-changed");
  } catch {
    return { activity: [], log: ["source-changed"], tasks: ["source-changed"] };
  }
  const activity = [...last].map(([evidence, at]) => ({ at: new Date(at).toISOString(), evidence }));
  return { activity: activity.sort((a, b) => a.evidence < b.evidence ? 1 : -1), log, tasks };
}

/** A file last written before the window holds nothing from inside it. */
const writtenBefore = (path: string, from: number) => Number(inspectFile(path).mtimeMs) < from;

/** True when a run's log or task list was written at or after a time, or cannot be checked. */
export function wroteSince(id: string, folder: string, from: number): boolean {
  try { if (!lstatSync(folder).isDirectory()) return true; }
  catch (error) { return gapReason(error) !== "source-missing"; }
  function recent(path: string) {
    try { return !writtenBefore(path, from); } catch (error) { return gapReason(error) !== "source-missing"; }
  }
  if (recent(getActivityLogPath(id, folder))) return true;
  try {
    if (lstatSync(join(folder, "task-owner.json"), { throwIfNoEntry: false })) {
      const claude = existsSync(claudeTasksPath(folder)) &&
        claudeList(folder, id, JSON.parse(readFileSync(join(folder, "task-owner.json"), "utf8")));
      // PA renews this file while nothing happens. Only the times of its tasks are work.
      if (claude) return claude.snapshot.tasks.some(task => [task.startedAt, task.endedAt].some(at => (sourceTime(at) ?? -1) >= from));
      return ["current", "pending", "native"].some(key => recent(join(folder, "tasks-v2-" + key)));
    }
    return recent(deploymentTaskSnapshotPath(folder)) || recent(join(folder, "tasks-v2-current"));
  } catch { return true; }
}

/** PA's copy of Claude Code's own list. */
function claudeList(folder: string, id: string, owner: Record<string, unknown>, budget?: ActivityBudget): SavedClaudeTasks | undefined {
  if (owner["runtime"] !== "claudecode" || owner["deployment"] !== id || typeof owner["generation"] !== "string") throw new SourceGap("records-malformed");
  return readClaudeTasks(folder, id, owner["generation"], bytes => { budget?.chargeRecords(); budget?.chargeBytes(bytes); });
}

/** PA stopped looking although the run went on in this part of the day. Later tasks are unknown. */
function stoppedEarly({ state, lookedAt, ended }: SavedClaudeTasks, { from, to, closed = Infinity }: RunWindow): boolean {
  const until = Math.min(to, closed);
  // A watched end leaves its mark. In a run that goes on, a working PA has looked a few seconds ago.
  return !ended && state !== "off" && until > from && until - Date.parse(lookedAt) > (closed <= to ? 0 : CLAUDE_OUTDATED_MS);
}

function readLog(run: RunWindow, budget: ActivityBudget, note: Note): CoverageReason[] {
  const path = getActivityLogPath(run.id, run.folder), reasons = new Set<CoverageReason>();
  try { if (writtenBefore(path, run.from)) return []; } catch (error) { return [gapReason(error)]; }
  const problems = readLines(path, LARGEST_LOG, budget, ({ row }) => {
    const evidence = classify(row);
    if (!evidence) return;
    if ((row["deployId"] ?? row["deploy_id"]) !== run.id) { reasons.add("records-malformed"); return; }
    const at = sourceTime(row["timestamp"] ?? row["ts"]);
    // Never the time of this read.
    if (at === undefined) reasons.add("event-time-missing"); else note(evidence, at);
  });
  return [...new Set([...reasons, ...problems])];
}

// Hook lines name an event. Names are compared without case and punctuation.
const HOOK_REQUESTS = new Set(["userpromptsubmit", "userprompt", "tuipromptappend"]);
const HOOK_WORK = new Set(["pretooluse", "posttooluse", "posttoolusefailure", "toolcall", "tooluse", "toolsuccess", "toolfailure", "toolerror", "toolresult",
  "toolexecutebefore", "toolexecuteafter", "commandexecuted", "fileedited", "todoupdated"]);

/** Accept only lines that an agent, its tools or its user caused. Everything
 * else, such as session starts and ends and launcher notes, is bookkeeping. */
function classify(row: Record<string, unknown>): Evidence | undefined {
  const { kind, partType } = row;
  if (typeof kind !== "string") {
    const event = typeof row["event"] === "string" ? row["event"].toLowerCase().replace(/[^a-z]/g, "") : "";
    if (HOOK_REQUESTS.has(event)) return "request";
    if (HOOK_WORK.has(event)) return "recorded";
    if (event !== "messageupdated" || !isRecord(row["data"])) return undefined;
    const { message, role } = row["data"], author = isRecord(message) ? message["role"] : role;
    return author === "user" ? "request" : author === "assistant" ? "recorded" : undefined;
  }
  if (partType === "user_prompt") return "request";
  if (kind === "tool_use" || kind === "tool_result" || kind === "thinking") return "recorded";
  // A finished turn, a failed or refused tool call, and Pi's stream of the agent's own message.
  return partType === "turn_end" || partType === "tool_result" || partType === "tool_denied" || partType === "message_update" ? "recorded" : undefined;
}

/** The task list holds the latest state only. Its own `updatedAt` is not an event. */
function readTasks(run: RunWindow, budget: ActivityBudget, note: Note): CoverageReason[] {
  const path = deploymentTaskSnapshotPath(run.folder);
  try {
    const owner = join(run.folder, "task-owner.json");
    if (lstatSync(owner, { throwIfNoEntry: false })) {
      if (lstatSync(claudeTasksPath(run.folder), { throwIfNoEntry: false })) {
        const claude = claudeList(run.folder, run.id, readRecord(owner, 4096, budget), budget);
        if (claude) noteTimes(claude.snapshot.tasks);
        return claude && (claude.state === "unreadable" || stoppedEarly(claude, run)) ? ["source-unreadable"] : [];
      }
      const pointer = join(run.folder, "tasks-v2-current");
      const dirty = ["pending", "native"].some(key => lstatSync(join(run.folder, "tasks-v2-" + key), { throwIfNoEntry: false }));
      if (dirty) return ["source-unreadable"];
      if (!lstatSync(pointer, { throwIfNoEntry: false }) || writtenBefore(pointer, run.from)) return [];
      const before = inspectFile(owner);
      const record = readRecord(owner, 4096, budget);
      if (record.deployment !== run.id || (run.runtime && record.runtime !== run.runtime) ||
          typeof record.generation !== "string" || !record.generation) return ["records-malformed"];
      const view = taskJournal(run.folder, run.id, record.generation, () => budget.remainingMs()).read(budget);
      const after = inspectFile(owner);
      if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) return ["source-changed"];
      if (view.state !== "current") return ["source-unreadable"];
      noteTimes(view.snapshot.tasks);
      return [];
    }
    if (lstatSync(join(run.folder, "tasks-v2-current"), { throwIfNoEntry: false })) return ["source-unreadable"];
    if (writtenBefore(path, run.from)) return [];
    // The list, and the files that prove who published it.
    for (const file of [path, `${path}.launch`, `${path}.publication`]) {
      try {
        const size = Number(inspectFile(file).size);
        if (size > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) throw new SourceGap("source-over-limit");
        budget.chargeBytes(size);
      } catch (error) { if (gapReason(error) !== "source-missing") throw error; }
    }
    budget.chargeRecords();
    const { snapshot } = readTaskPublication(path, run.id, run.runtime ?? undefined, undefined, undefined, true);
    if (!snapshot) return ["source-unreadable"];
    noteTimes(snapshot.tasks);
    return [];
  } catch (error) {
    const reason = gapReason(error);
    return reason === "source-missing" ? [] : [reason]; // Many runs keep no task list.
  }
  function noteTimes(tasks: readonly { startedAt?: string; endedAt?: string }[]) {
    for (const task of tasks) for (const text of [task.startedAt, task.endedAt]) {
      const at = sourceTime(text);
      if (at !== undefined) note("recorded", at);
    }
  }
}
