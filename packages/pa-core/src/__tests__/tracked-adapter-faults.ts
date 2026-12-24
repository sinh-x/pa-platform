import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, { existsSync, readFileSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

/* Shared V3/V4 fixture for the Pi, Claude Code and Codex run suites. The
 * supervisor runs inside the test process, so a fault can interrupt its own
 * file and socket calls once. The adapters stay real child processes. Nothing
 * here is reachable from production code. */

export type Fault = "writer" | "pointer" | "switched" | "reader" | "ack" | "delay";

export function ownerFaults(t: TestContext) {
  const { renameSync, openSync } = fs;
  const { end } = Socket.prototype;
  let armed: Fault | undefined;
  let deliver: (() => void) | undefined;
  let announce: (() => void) | undefined;
  const hit = (step: Fault) => {
    if (armed !== step) return false;
    armed = undefined;
    return true;
  };
  fs.renameSync = (from, to) => {
    const name = String(to).split("/tasks-v2-")[1];
    // The intent and its pending pointer are durable. The body is not.
    if (name?.startsWith("revision-") && hit("writer")) throw Error("writer interrupted");
    if (name === "current" && hit("pointer")) throw Error("pointer interrupted");
    renameSync(from, to);
    if (name === "current" && hit("switched")) throw Error("interrupted after the switch");
  };
  fs.openSync = ((path: fs.PathLike, ...rest: [fs.OpenMode, fs.Mode?]) => {
    if (String(path).endsWith("/tasks-v2-current") && hit("reader")) throw Error("reader interrupted");
    return openSync(path, ...rest);
  }) as typeof openSync;
  Socket.prototype.end = function (this: Socket, ...args: unknown[]) {
    if (typeof args[0] === "string" && args[0].includes('"delivery"')) {
      if (hit("ack")) return this.destroy();
      if (hit("delay")) {
        deliver = () => { Reflect.apply(end, this, args); };
        announce?.();
        return this;
      }
    }
    return Reflect.apply(end, this, args);
  } as typeof end;
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fs, { renameSync, openSync });
    Socket.prototype.end = end;
    syncBuiltinESMExports();
  });
  return {
    arm(step: Fault) { assert.equal(armed, undefined); armed = step; },
    get armed() { return armed; },
    /** Hold the next reply. Resolves once the owner has computed it. */
    delay() {
      this.arm("delay");
      const computed = new Promise<void>(resolve => { announce = resolve; });
      return { computed, release() { assert.ok(deliver); deliver(); deliver = undefined; } };
    },
  };
}

/** Another process holds the real kernel lock on the launch directory. */
export async function holdLock(dir: string, shared = false) {
  const native = fileURLToPath(new URL("../../dist/pi-task-peer.node", import.meta.url));
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const fd = fs.openSync(process.argv[1], fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    process.send(require(process.argv[2]).lockTasks(fd, ${shared}));
    setInterval(() => {}, 1000);
  `, dir, native], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  assert.equal((await once(child, "message"))[0], true);
  return async () => {
    child.kill("SIGKILL");
    await once(child, "exit");
  };
}

interface SavedChange { action: string; id?: number; text?: string; status?: string }
/** Digests and requests only. Compare these before and after a fault. */
export function savedTasks(dir: string) {
  const names = readdirSync(dir).filter(name => /^tasks-v2-revision-\d+$/.test(name))
    .sort((a, b) => Number(a.split("-")[3]) - Number(b.split("-")[3]));
  const bytes = names.map(name => readFileSync(join(dir, name), "utf8"));
  const has = (name: string) => existsSync(join(dir, "tasks-v2-" + name));
  return {
    pointer: has("current") ? JSON.parse(readFileSync(join(dir, "tasks-v2-current"), "utf8")) as { revision: number; token: string } : undefined,
    digests: bytes.map(text => createHash("sha256").update(text).digest("hex")),
    requests: bytes.map(text => JSON.parse(text).request as { operation: string; change: SavedChange }),
    tasks: (bytes.length ? JSON.parse(bytes.at(-1)!).result.snapshot.tasks : []) as Row[],
    pending: has("pending"),
    native: has("native"),
  };
}
type Saved = ReturnType<typeof savedTasks>;

export function assertHistory(before: Saved, after: Saved) {
  assert.deepEqual(after.digests.slice(0, before.digests.length), before.digests, "an earlier revision changed");
  assert.ok((after.pointer?.revision ?? 0) >= (before.pointer?.revision ?? 0), "the saved pointer moved back");
}

export interface Row {
  id: number; text: string; status: string; startedAt?: string; endedAt?: string; parentId?: number;
}
export type Change = { action: "add"; text: string; parentId?: number } | { action: "update"; id: number; text: string }
  | { action: "start" | "complete" | "cancel" | "delete"; id: number };

export interface TaskAdapter {
  host: "pi" | "claudecode" | "codex";
  dir: string;
  /** One native attempt. True only when the adapter itself confirmed it. */
  apply(operation: string, change: Change): Promise<boolean>;
  /** The adapter's automatic task view. Undefined when it withholds the list. */
  read(): Promise<Row[] | undefined>;
  /** The host can present the same operation identity again. */
  replays: boolean;
  /** Host event before the fault, such as a native preflight. */
  prepare?(operation: string, change: Change): Promise<void>;
  /** The host changed nothing it can prove. The adapter must keep withholding. */
  unproven?(operation: string, change: Change): Promise<void>;
  /** Attempt a change that the owner must refuse. */
  refuse(operation: string, change: Change): Promise<void>;
}

/** V3 through one real adapter. Every fault is followed by a healthy call. */
export async function faultCorpus(t: TestContext, faults: ReturnType<typeof ownerFaults>, a: TaskAdapter) {
  let serial = 0;
  const ok = async (change: Change) => assert.equal(await a.apply("step-" + ++serial, change), true, JSON.stringify(change));
  const rows = async () => {
    const list = await a.read();
    assert.ok(list, "healthy read withheld");
    return list;
  };
  const effects = (change: Change) => savedTasks(a.dir).requests.filter(({ change: saved }) =>
    saved.id === ("id" in change ? change.id : undefined) &&
    (change.action === "update" ? saved.text === change.text : saved.action === change.action || saved.status === "completed")).length;
  for (let id = 1; id <= 8; id++) await ok({ action: "add", text: "Plan" });
  for (let id = 1; id <= 3; id++) {
    await ok({ action: "start", id });
    await ok({ action: "complete", id });
  }
  await ok({ action: "start", id: 7 });
  const original = await rows();
  // Some automatic views omit timestamps by design. Timer continuity is
  // checked in the saved revision that every view reads.
  const { startedAt } = savedTasks(a.dir).tasks[6]!;
  assert.equal(original[6]!.status, "in_progress");
  assert.ok(startedAt);
  const intact = async (done: number) => {
    const list = await rows();
    assert.deepEqual(list.map(row => row.id), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(list.filter(row => row.status === "completed").length, done);
    assert.equal(savedTasks(a.dir).tasks[6]!.startedAt, startedAt);
    for (const id of [1, 2, 3]) assert.deepEqual(list[id - 1], original[id - 1]);
    return list;
  };
  await intact(3);
  const record = (fault: string, before: Saved, middle: Saved, effect: number) => t.diagnostic(JSON.stringify({
    host: a.host, fault, predecessor: before.pointer?.token.slice(0, 12), interrupted: middle.pointer?.token.slice(0, 12),
    pending: middle.pending, divergence: middle.native, successor: savedTasks(a.dir).pointer?.token.slice(0, 12), effect,
  }));

  for (const fault of ["lock", "writer", "pointer", "switched"] as const) {
    const change: Change = { action: "update", id: 6, text: "after " + fault };
    const operation = "fault-" + fault;
    await a.prepare?.(operation, change);
    const before = savedTasks(a.dir);
    let release;
    if (fault === "lock") release = await holdLock(a.dir);
    else faults.arm(fault);
    assert.equal(await a.apply(operation, change), false, fault + " was reported as saved");
    if (release) {
      assert.equal(await a.read(), undefined);
      await release();
    }
    assert.equal(faults.armed, undefined, fault + " was not reached");
    const middle = savedTasks(a.dir);
    assertHistory(before, middle);
    assert.equal(middle.pointer?.revision, before.pointer!.revision + (fault === "switched" ? 1 : 0));
    assert.equal(middle.pending, fault !== "lock");
    // A reader sees a complete frame or nothing. It cannot call the old one current.
    if (middle.pending) assert.equal(await a.read(), undefined);
    await a.unproven?.(operation, change);
    if (a.replays) {
      assert.equal(await a.apply(operation, change), true, "the original operation did not reconcile");
      const settled = savedTasks(a.dir);
      assert.equal(await a.apply(operation, change), true);
      assert.deepEqual(savedTasks(a.dir), settled, "an exact replay changed the save");
    }
    await ok({ action: "update", id: 8, text: "healthy after " + fault });
    const list = await intact(3);
    const expected = a.replays || fault !== "lock" ? 1 : 0;
    assert.equal(effects(change), expected);
    if (expected) assert.equal(list[5]!.text, change.text);
    assert.equal(list[7]!.text, "healthy after " + fault);
    assertHistory(middle, savedTasks(a.dir));
    record(fault, before, middle, effects(change));
  }

  const quiet = savedTasks(a.dir);
  faults.arm("reader");
  assert.equal(await a.read(), undefined);
  assert.equal(faults.armed, undefined);
  await intact(3);
  assert.deepEqual(savedTasks(a.dir), quiet, "a read changed the save");
  record("reader", quiet, quiet, 0);

  // The save commits and only its reply is lost: 3/8 becomes 4/8 exactly once.
  const done: Change = { action: "complete", id: 7 };
  await a.prepare?.("fault-ack", done);
  const before = savedTasks(a.dir);
  faults.arm("ack");
  const confirmed = await a.apply("fault-ack", done);
  assert.equal(faults.armed, undefined);
  if (a.host !== "claudecode") assert.equal(confirmed, false);
  const middle = savedTasks(a.dir);
  assert.equal(middle.pointer?.revision, before.pointer!.revision + 1);
  const finished = (await intact(4))[6]!;
  if (a.replays) assert.equal(await a.apply("fault-ack", done), true);
  else await a.refuse("again", done);
  assert.deepEqual((await intact(4))[6], finished);
  assert.equal(effects(done), 1);
  assert.deepEqual(savedTasks(a.dir).digests, middle.digests);
  record("ack", before, middle, effects(done));

  if (a.replays) {
    // The same operation identity cannot carry a different change.
    const saved = savedTasks(a.dir);
    await a.apply("fault-writer", { action: "update", id: 6, text: "conflict" });
    assert.deepEqual(savedTasks(a.dir).digests, saved.digests);
    assert.notEqual((await rows())[5]!.text, "conflict");
  }
  // Terminal and referenced rows keep their history. Healthy work continues.
  await a.refuse("terminal", { action: "delete", id: 7 });
  await ok({ action: "add", text: "Child", parentId: 8 });
  await a.refuse("referenced", { action: "delete", id: 8 });
  const nested = await rows();
  assert.equal(nested.length, 9);
  assert.equal(savedTasks(a.dir).tasks[8]!.parentId, 8);
  assert.deepEqual(nested[6], finished);
}

export interface Reply { status: number | null; out: string; err: string }

/** A stand-in runtime process. It starts real adapter commands as its direct
 * children and can overlap them. A replaced environment copies launch IDs. */
export function commandHost(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    process.on("message", ({ id, argv, input, env, cwd }) => {
      const p = spawn(process.execPath, argv, { env, cwd, stdio: ["pipe", "pipe", "pipe"], timeout: 15000 });
      let out = "", err = "";
      p.stdout.on("data", chunk => { out += chunk; });
      p.stderr.on("data", chunk => { err += chunk; });
      p.stdin.on("error", () => {});
      p.stdin.end(input);
      p.on("close", status => process.send({ id, status, out, err }));
    });
  `], { cwd, env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const waiting = new Map<number, (reply: Reply) => void>();
  child.on("message", ({ id, ...reply }: Reply & { id: number }) => { waiting.get(id)?.(reply); waiting.delete(id); });
  let id = 0;
  return {
    pid: child.pid!,
    run(argv: string[], input = "", selected = env, directory = cwd): Promise<Reply> {
      const reply = new Promise<Reply>(resolve => { waiting.set(++id, resolve); });
      child.send({ id, argv, input, env: selected, cwd: directory });
      return reply;
    },
    kill() { child.kill(); },
  };
}

/** Put another runtime between the host and the command. */
export const throughNested = (argv: string[]) => ["-e", `
  const r = require("node:child_process").spawnSync(process.execPath, process.argv.slice(1), { input: require("node:fs").readFileSync(0) });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status;
`, "--", ...argv];

export interface Surface {
  name: string;
  /** Text the surface automatically shows or returns, and whether it succeeded. */
  run(from: "owner" | "nested" | "copied" | "own"): Promise<{ ok: boolean; text: string }>;
  /** Some surfaces fail silently by contract. Others must report failure. */
  silent?: boolean;
  /** Text proving that the owner's request worked. */
  shows?: RegExp;
}

/** V2/V4/AC4. L owns `dir`. "nested" inherits L's environment below L's host.
 * "copied" is the second launch M presenting L's IDs. "own" is M as itself. */
export async function isolationMatrix(t: TestContext, host: string, dir: string, other: string, surfaces: Surface[],
  secret: RegExp, own: RegExp) {
  for (const surface of surfaces) {
    const start = savedTasks(dir);
    const first = await surface.run("owner");
    assert.ok(first.ok, `${surface.name}: the owner was refused`);
    if (surface.shows) assert.match(first.text, surface.shows, surface.name);
    const before = savedTasks(dir), mine = savedTasks(other);
    for (const from of ["nested", "copied"] as const) {
      const denied = await surface.run(from);
      if (!surface.silent) assert.equal(denied.ok, false, `${surface.name}: ${from} was accepted`);
      assert.doesNotMatch(denied.text, secret, `${surface.name}: ${from} saw the other launch`);
      assert.deepEqual(savedTasks(dir), before, `${surface.name}: ${from} changed the other launch`);
      assert.deepEqual(savedTasks(other), mine, `${surface.name}: ${from} changed its own launch`);
    }
    const theirs = await surface.run("own");
    assert.ok(theirs.ok, `${surface.name}: the second launch lost its own list`);
    assert.doesNotMatch(theirs.text, secret);
    if (surface.shows) assert.match(theirs.text, own, surface.name);
    assert.deepEqual(savedTasks(dir), before);
    const again = await surface.run("owner");
    assert.ok(again.ok, `${surface.name}: the healthy follow-up failed`);
    if (surface.shows) assert.match(again.text, surface.shows, surface.name);
    assertHistory(start, savedTasks(dir));
    t.diagnostic(JSON.stringify({ host, surface: surface.name, owner: "accepted", nested: "withheld", copied: "withheld", own: "separate" }));
  }
}
