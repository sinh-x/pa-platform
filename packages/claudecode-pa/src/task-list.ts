import type { NativeTaskList, NativeTaskLook, NativeTaskRow } from "@pa-platform/pa-core";
import { MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES } from "@pa-platform/pa-core/task-snapshot";
import { fork, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { record, taskId } from "./bridge/tasks.js";

const ATTEMPTS = 5;
const UNTITLED = "(no title)";
/** One very long title must not push the other tasks out of a display. */
const LONGEST_TITLE = 300;

/** Claude Code's folder for one launch, with the environment the session gets. */
export function claudeTaskFolder(session: string, env: NodeJS.ProcessEnv, cwd: string): string {
  return resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "tasks", session);
}

/** Read the list without writing, locking or following a link. */
export async function readTaskFolder(dir: string): Promise<NativeTaskLook> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    // Claude Code may be replacing a file. A short pause lets it finish.
    if (attempt) await new Promise(done => setTimeout(done, 5 * attempt));
    const look = await readOnce(dir).catch((): undefined => undefined);
    if (look) return look;
  }
  return { state: "unreadable" };
}

/** Longer than the pause between two looks. An unused reader ends by itself. */
const IDLE_MS = 10_000;

/**
 * Reads in a small process of its own. Node cannot end while one of its file
 * reads hangs, not even with process.exit, so a slow disk would hold up the end
 * of PA (PAP-470). PA never waits for the reader, and the reader ends with PA.
 */
export function claudeTaskList(dir: string): NativeTaskList {
  let reader: ChildProcess | undefined, last = 0;
  const waiting = new Map<number, { resolve(look: NativeTaskLook): void; reject(error: Error): void }>();
  function start(): ChildProcess {
    // In its own process group, so that Ctrl-C in the terminal does not stop it.
    const child = fork(fileURLToPath(import.meta.url), [dir], { stdio: "ignore", detached: true });
    const lost = () => {
      if (reader !== child) return;
      reader = undefined;
      for (const { reject } of waiting.values()) reject(Error());
      waiting.clear();
    };
    child.once("error", lost).once("exit", lost).once("disconnect", lost);
    child.on("message", ({ id, look }: { id: number; look: NativeTaskLook }) => {
      waiting.get(id)?.resolve(look);
      waiting.delete(id);
    });
    child.unref();
    child.channel?.unref();
    return child;
  }
  // Now and not at the first look, so that a short session on a busy computer still gets its last look.
  try { reader = start(); } catch { /* The next look starts it. */ }
  return () => new Promise((resolve, reject) => {
    const id = ++last;
    waiting.set(id, { resolve, reject });
    reader ??= start();
    reader.send(id, error => { if (error && waiting.delete(id)) reject(error); });
  });
}

function serveReader(dir: string) {
  let idle: ReturnType<typeof setTimeout> | undefined;
  const wait = () => { clearTimeout(idle); idle = setTimeout(() => process.exit(), IDLE_MS); };
  process.on("message", (id: number) => {
    wait();
    void readTaskFolder(dir).then(look => { if (process.connected) process.send!({ id, look }, () => {}); });
  });
  process.once("disconnect", () => process.exit());
  wait();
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

/** Claude Code's own file for the highest number, which it writes when it clears a list. */
async function highestNumber(dir: string): Promise<number | undefined> {
  try {
    const file = await open(join(dir, ".highwatermark"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 20) return;
      const text = (await file.readFile("utf8")).trim();
      return /^[0-9]+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;
    } finally { await file.close(); }
  } catch { return; }
}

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
  const highest = await highestNumber(dir);
  const after = await marks(dir);
  if (after?.size !== before.size || [...before].some(([name, value]) => after.get(name) !== value)) return;
  return { state: "list", rows, ...(highest !== undefined ? { highest } : {}) };
}

const optional = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const cut = (title: string) => title.length <= LONGEST_TITLE ? title : title.slice(0, LONGEST_TITLE).replace(/[\ud800-\udbff]$/, "") + "…";

/** The number and the state must be right. Any other unusable field is left out. */
function nativeRow(name: string, value: unknown, changedAt: number): NativeTaskRow {
  const item = record(value);
  const id = taskId(item["id"]), status = item["status"], subject = item["subject"];
  if (`${id}.json` !== name || (status !== "pending" && status !== "in_progress" && status !== "completed")) throw Error();
  const source = optional(() => record(item["metadata"]));
  const parentId = positive(source?.["parentId"]), estimateSeconds = positive(source?.["estimateSeconds"]);
  const blockedBy = Array.isArray(item["blockedBy"]) ? item["blockedBy"] : [];
  return {
    id, status, changedAt, text: typeof subject === "string" && subject.trim() ? cut(subject) : UNTITLED,
    dependencies: blockedBy.map(link => optional(() => taskId(link))).filter(link => link !== undefined),
    ...(parentId ? { parentId } : {}), ...(estimateSeconds ? { estimateSeconds } : {}),
  };
}

if (process.send && process.argv[2] && process.argv[1] === fileURLToPath(import.meta.url)) serveReader(process.argv[2]);
