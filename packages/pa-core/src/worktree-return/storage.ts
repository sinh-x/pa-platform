import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants as C, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { MAX_STATE_BYTES, readStateFile, worktreeReturnStateDir } from "./state.js";

export class PolicyLockUnavailable extends Error {}

function verify(fd: number, directory: boolean): void {
  const s = fstatSync(fd);
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1)
    || s.uid !== process.getuid?.() || (s.mode & 0o022)) throw new Error("Unsafe policy storage");
}

/** Pin the directory, including across the history append and snapshot rename.
 * As in the artifact lock owner, flock on inherited fd 3 survives helper exit. */
export function withPolicyDirectory<T>(data: string, write: boolean, action: (dir?: string, fd?: number) => T): T {
  const path = worktreeReturnStateDir(data);
  if (!isAbsolute(data) || resolve(data) !== data) throw new Error("Expected canonical data root");
  for (let parent = data; parent !== "/"; parent = dirname(parent)) {
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Unsafe data root");
  }
  if (write) mkdirSync(data, { recursive: true, mode: 0o700 });
  const root = lstatSync(data, { throwIfNoEntry: false });
  if (root && (root.uid !== process.getuid?.() || (root.mode & 0o022))) throw new Error("Unsafe data root");
  if (write) mkdirSync(path, { recursive: true, mode: 0o700 });
  let fd: number;
  try { fd = openSync(path, C.O_DIRECTORY | C.O_NOFOLLOW | C.O_RDONLY); }
  catch (error) {
    if (!write && (error as NodeJS.ErrnoException).code === "ENOENT") return action();
    throw error;
  }
  try {
    verify(fd, true);
    const dir = `/proc/self/fd/${fd}`;
    if (realpathSync(dir) !== path) throw new Error("Unsafe policy directory");
    if (write && spawnSync("flock", ["-w", "2", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status !== 0)
      throw new PolicyLockUnavailable("Policy lock unavailable");
    if (write && realpathSync(dir) !== path) throw new Error("Policy directory changed");
    return action(dir, fd);
  } finally { closeSync(fd); }
}

export function readPolicyFile(dir: string | undefined, name: "policy.json" | "policy-history.jsonl") {
  if (!dir) return undefined;
  return readStateFile(join(dir, name), "policy.json", fd => verify(fd, false));
}

/** Publish history first. An interrupted pair is evidence, never permission to replay. */
export function publishPolicy(dir: string, root: number, priorBytes: number, row: string, snapshot: string): void {
  if (priorBytes + Buffer.byteLength(row) > MAX_STATE_BYTES || Buffer.byteLength(snapshot) > MAX_STATE_BYTES)
    throw new Error("Policy storage full");
  const temp = join(dir, `.policy-${randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, snapshot); fsyncSync(fd); } finally { closeSync(fd); }
  const history = openSync(join(dir, "policy-history.jsonl"), C.O_WRONLY | C.O_CREAT | C.O_APPEND | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
  try {
    verify(history, false);
    if (fstatSync(history).size !== priorBytes) throw new Error("History changed");
    writeFileSync(history, row);
    fsyncSync(history);
  } finally { closeSync(history); }
  fsyncSync(root);
  renameSync(temp, join(dir, "policy.json"));
  fsyncSync(root);
}

/** Use the same pinned directory and writer lock as policy publication. */
export function updateBindingLog(data: string, prepare: (content: string) => string | undefined): void {
  withPolicyDirectory(data, true, (dir, root) => {
    if (!dir || root === undefined) throw new Error("Missing binding directory");
    const file = join(dir, "bindings.jsonl");
    const prior = readStateFile(file, "bindings.jsonl", fd => verify(fd, false)) ?? "";
    const row = prepare(prior);
    if (!row) return;
    const bytes = Buffer.byteLength(prior);
    if (bytes + Buffer.byteLength(row) > MAX_STATE_BYTES) throw new Error("Binding storage full");
    const fd = openSync(file, C.O_WRONLY | C.O_CREAT | C.O_APPEND | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
    try {
      verify(fd, false);
      if (fstatSync(fd).size !== bytes) throw new Error("Bindings changed");
      writeFileSync(fd, row);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    fsyncSync(root);
  });
}

/** Independent lock survives awaits, but never holds a policy or admission fence. */
export class ProcessorBusy extends Error {}
export async function withProcessorLock<T>(data: string, action: () => Promise<T>): Promise<T> {
  const lock = withPolicyDirectory(data, true, dir => {
    const fd = openSync(join(dir!, "processor.lock"), C.O_RDWR | C.O_CREAT | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
    try {
      verify(fd, false);
      if (spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status !== 0)
        throw new ProcessorBusy();
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  });
  try { return await action(); } finally { closeSync(lock); }
}

type ProcessorFile = "queue.json" | "cursor.json";
export function processorFile(data: string, name: ProcessorFile, value?: unknown): string | undefined {
  return withPolicyDirectory(data, value !== undefined, (dir, root) => {
    if (!dir) return undefined;
    const path = join(dir, name);
    const read = () => readStateFile(path, "queue.json", fd => verify(fd, false));
    if (value === undefined) return read();
    const bytes = JSON.stringify(value);
    if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) throw new Error("Processor storage full");
    const temp = join(dir, "." + randomUUID());
    const fd = openSync(temp, "wx", 0o600);
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    fsyncSync(root!);
    if (read() !== bytes) throw new Error("Processor write unverified");
    return bytes;
  });
}
