import { lstatSync, realpathSync } from "node:fs";
import { getActivityLogPath } from "../activity/index.js";
import { deploymentTaskSnapshotPath, MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES, readTaskPublication } from "../deploy/task-snapshot.js";
import type { ActivityBudget } from "./budget.js";
import type { ActivitySessionRecord } from "./day-view.js";
import { gapReason, inspectFile, isRecord, readLines, SourceGap, sourceTime } from "./line-reader.js";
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
  return [getActivityLogPath(id, folder), deploymentTaskSnapshotPath(folder)].some(path => {
    try { return !writtenBefore(path, from); } catch (error) { return gapReason(error) !== "source-missing"; }
  });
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
    const { snapshot } = readTaskPublication(path, run.id, run.runtime ?? undefined);
    if (!snapshot) return ["source-unreadable"];
    for (const task of snapshot.tasks) for (const text of [task.startedAt, task.endedAt]) {
      const at = sourceTime(text);
      if (at !== undefined) note("recorded", at);
    }
    return [];
  } catch (error) {
    const reason = gapReason(error);
    return reason === "source-missing" ? [] : [reason]; // Many runs keep no task list.
  }
}
