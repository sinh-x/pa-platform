import type { NativeTaskList, NativeTaskLook, NativeTaskRow } from "@pa-platform/pa-core";
import { MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES } from "@pa-platform/pa-core/task-snapshot";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { record, taskId } from "./bridge/tasks.js";

const ATTEMPTS = 5;
const UNTITLED = "(no title)";

/** Claude Code's folder for one launch, with the environment the session gets. */
export function claudeTaskFolder(session: string, env: NodeJS.ProcessEnv, cwd: string): string {
  return resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "tasks", session);
}

/** Read the list without writing, locking or following a link. */
export function claudeTaskList(dir: string): NativeTaskList {
  return async () => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      // Claude Code may be replacing a file. A short pause lets it finish.
      if (attempt) await new Promise(done => setTimeout(done, 5 * attempt));
      const look = await readOnce(dir).catch((): undefined => undefined);
      if (look) return look;
    }
    return { state: "unreadable" };
  };
}

/** Names and change marks of all task files. */
async function marks(dir: string): Promise<Map<string, string> | undefined> {
  let names: string[];
  try {
    if (!(await lstat(dir)).isDirectory()) throw Error();
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const found = new Map<string, string>();
  for (const name of names.filter(item => /^[1-9][0-9]*\.json$/.test(item)).sort()) found.set(name, mark(await lstat(join(dir, name), { bigint: true })));
  return found;
}

const mark = (stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

/** Undefined when the list changed meanwhile. Equal marks prove that these files existed together. */
async function readOnce(dir: string): Promise<NativeTaskLook | undefined> {
  const before = await marks(dir);
  if (!before) return { state: "missing" };
  const rows: NativeTaskRow[] = [];
  let total = 0;
  for (const [name, expected] of before) {
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      total += Number(stat.size);
      if (!stat.isFile() || total > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES || mark(stat) !== expected) return;
      rows.push(nativeRow(name, JSON.parse(await file.readFile("utf8")), Number(stat.mtimeNs / 1_000_000n)));
    } finally { await file.close(); }
  }
  const after = await marks(dir);
  if (after?.size !== before.size || [...before].some(([name, value]) => after.get(name) !== value)) return;
  return { state: "list", rows };
}

const optional = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** The number and the state must be right. Any other unusable field is left out. */
function nativeRow(name: string, value: unknown, changedAt: number): NativeTaskRow {
  const item = record(value);
  const id = taskId(item["id"]), status = item["status"], subject = item["subject"];
  if (`${id}.json` !== name || (status !== "pending" && status !== "in_progress" && status !== "completed")) throw Error();
  const source = optional(() => record(item["metadata"]));
  const parentId = positive(source?.["parentId"]), estimateSeconds = positive(source?.["estimateSeconds"]);
  const blockedBy = Array.isArray(item["blockedBy"]) ? item["blockedBy"] : [];
  return {
    id, status, changedAt, text: typeof subject === "string" && subject.trim() ? subject : UNTITLED,
    dependencies: blockedBy.map(link => optional(() => taskId(link))).filter(link => link !== undefined),
    ...(parentId ? { parentId } : {}), ...(estimateSeconds ? { estimateSeconds } : {}),
  };
}
