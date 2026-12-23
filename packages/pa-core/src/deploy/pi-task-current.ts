/** Display-only confirmation for a tracked Pi publication. No helper, task text,
 * persistent current flag, or fallback from a missing kernel peer check. */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { getDeploymentDir } from "../paths.js";
import { openReadonlyRegistryDatabase } from "../registry/db.js";
import { readDeploymentRow, type RegistryRow } from "../registry/readonly-context.js";
import { readProcessFingerprint } from "./repository-admission.js";
import { deploymentTaskSnapshotPath, readTaskPublication, type DeploymentTaskSnapshot, type TaskPublication } from "./task-snapshot.js";

const receipt = "pi-task-launch.json";
const socketFile = "task-current.sock";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const unavailable = (): never => { throw Error("Pi publication unverified"); };

function privateDir(id: string) {
  if (process.platform !== "linux" || !/^d-[a-f0-9]{6}$/.test(id)) return unavailable();
  const dir = getDeploymentDir(id);
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700 || realpathSync(dir) !== dir) return unavailable();
  return dir;
}

function evidence(path: string, socket = false) {
  const st = lstatSync(path, { bigint: true });
  if (!(socket ? st.isSocket() : st.isFile()) || Number(st.uid) !== process.getuid?.() ||
      st.nlink !== 1n || (st.mode & 0o777n) !== 0o600n || st.size > 8192n) return unavailable();
  return [st.dev, st.ino, st.ctimeNs].join("/");
}

function processKey(pid: number) {
  const fp = readProcessFingerprint(pid);
  if (!fp || !Number.isSafeInteger(pid) || pid < 1) return unavailable();
  for (const ns of ["pid", "user"]) {
    if (readlinkSync("/proc/self/ns/" + ns) !== readlinkSync("/proc/" + pid + "/ns/" + ns)) return unavailable();
  }
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  if (!/^[RSDTI] /.test(stat.slice(stat.lastIndexOf(")") + 2))) return unavailable();
  return fp;
}

/** Only the tracked launcher's spawn callback writes this immutable receipt.
 * A wrapper that forks a different publisher cannot qualify the new PID. */
export function recordTrackedPiChild(id: string, pid: number, startedAt: string, repo: string) {
  const fp = processKey(pid);
  const dir = privateDir(id);
  const pointer = join(dir, "session-id-pi.txt");
  const pointerKey = evidence(pointer);
  const session = readFileSync(pointer, "utf8").trim();
  if (!/^[a-f0-9-]{36}$/.test(session)) return unavailable();
  const file = join(dir, receipt);
  const raw = JSON.stringify({ id, startedAt, repo, session, fp });
  writeFileSync(file, raw, { flag: "wx", mode: 0o600 });
  return digest([evidence(file), pointerKey, raw].join(":"));
}

// The Pi extension runs on the operator's Node and cannot assume that PA's
// SQLite binding matches its ABI. It can check its own birth and session.
// Only the CLI reader can authorize a display using the registry.
function localIdentity(id: string) {
  const dir = privateDir(id);
  const file = join(dir, receipt);
  const pointer = join(dir, "session-id-pi.txt");
  const identity = [evidence(file), evidence(pointer)];
  const raw = readFileSync(file, "utf8");
  const key = digest([...identity, raw].join(":"));
  const launch = JSON.parse(raw);
  const pid = launch.fp.pid;
  if (launch.id !== id || typeof launch.repo !== "string" || !launch.repo ||
      launch.session !== readFileSync(pointer, "utf8").trim() ||
      JSON.stringify(launch.fp) !== JSON.stringify(processKey(pid))) return unavailable();
  return { path: join(dir, socketFile), key, pid, session: launch.session, launch };
}

function binding(id: string) {
  const owner = localIdentity(id);
  const { pid, launch, key } = owner;
  const db = openReadonlyRegistryDatabase(true, 0);
  try {
    db.transaction(() => {
      const row = readDeploymentRow(db, id);
      const events = db.prepare("SELECT event, runtime, timestamp, repo, note, pid FROM registry_events WHERE deployment_id = ? AND event IN ('started','pid') ORDER BY id LIMIT 3").all(id) as RegistryRow[];
      const [start, child] = events;
      if (!row || row.runtime !== "pi" || row.status !== "running" || row.pid !== pid ||
          row.repo !== launch.repo || row.started_at !== launch.startedAt ||
          events.length !== 2 || start?.event !== "started" || start.runtime !== "pi" ||
          start.timestamp !== row.started_at || start.repo !== row.repo || start.note !== "ppa-run/v1 track-only" ||
          child?.event !== "pid" || child.pid !== pid || child.note !== "pi-task-display/v1:" + key) return unavailable();
    })();
  } finally { db.close(); }
  return owner;
}

// N-API is built into the package. Never select an addon via session input.
function openSocket(path: string, pid: number) {
  const open = createRequire(import.meta.url)("../../dist/pi-task-peer.node");
  const fd = open(path, pid);
  if (!Number.isInteger(fd) || fd < 0) return unavailable();
  return fd as number;
}

// Each side sends exactly one bounded frame, terminated by EOF.
function receive(socket: Socket, deadline: number, complete: (text: string) => void) {
  const timer = setTimeout(() => socket.destroy(), Math.max(1, deadline - performance.now()));
  let data = "";
  socket.once("close", () => clearTimeout(timer));
  socket.on("error", () => socket.destroy());
  socket.on("data", (part: Buffer) => {
    if (data.length + part.length > 1024) socket.destroy();
    else data += part.toString("latin1");
  });
  socket.once("end", () => {
    if (!socket.destroyed && performance.now() < deadline) complete(data);
    else socket.destroy();
  });
}

export function startPiTaskPublisher(id: string, sessionId: string | (() => Promise<string | undefined>)) {
  const owner = localIdentity(id);
  if (owner.pid !== process.pid || (typeof sessionId === "string" && owner.session !== sessionId)) return unavailable();
  let generation = 0;
  let current: string | undefined;
  const server = createServer({ allowHalfOpen: true }, socket => {
    receive(socket, performance.now() + 150, text => {
      const nonce = text.slice(0, 64);
      if (!/^[a-f0-9]{64}$/.test(nonce) || !text.startsWith([nonce, id, owner.key, ""].join(":"))) return socket.destroy();
      const selected = generation;
      const reply = (token?: string) => {
        if (token && selected === generation && text === [nonce, id, owner.key, token].join(":")) {
          socket.end(text + ":" + selected);
        } else socket.destroy();
      };
      if (typeof sessionId === "string") reply(current);
      else void sessionId().then(reply, () => socket.destroy());
    });
  });
  server.maxConnections = 4;
  const fd = openSocket(owner.path, 0);
  let identity: string;
  try {
    identity = evidence(owner.path, true);
    server.on("error", () => { current = undefined; });
    server.listen({ fd }).unref();
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw error;
  }
  const invalidate = () => { current = undefined; generation++; };
  return {
    sessionId: owner.session as string,
    invalidate,
    published(snapshot: DeploymentTaskSnapshot) {
      if (snapshot.deploymentId === id) current = digest(JSON.stringify(snapshot) + "\n");
    },
    close() {
      invalidate();
      server.close();
      try { if (evidence(owner.path, true) === identity) unlinkSync(owner.path); }
      catch { /* Never clean up a foreign or missing endpoint. */ }
    },
  };
}

async function exchange(path: string, pid: number, request: string, deadline: number) {
  // The native connect checks SO_PEERCRED before returning this exact stream.
  const fd = openSocket(path, pid);
  let socket: Socket;
  try { socket = new Socket({ fd, readable: true, writable: true, allowHalfOpen: true }); }
  catch (error) { closeSync(fd); throw error; }
  return new Promise<string | undefined>(resolve => {
    socket.once("close", () => resolve(undefined));
    receive(socket, deadline, reply => {
      const generation = reply.slice(request.length + 1);
      resolve(reply.startsWith(request + ":") && /^[1-9]\d{0,15}$/.test(generation) ? generation : undefined);
      socket.destroy();
    });
    if (performance.now() >= deadline) socket.destroy();
    else socket.end(request);
  });
}

/** Human detail only. Re-read exact bytes and revalidate the running launch
 * after the exchange. A failure leaves the ordinary saved-time result intact. */
export async function humanTaskPublication(path: string, id: string, runtime: string | undefined,
  running: boolean, now: Date, outerDeadline = Infinity): Promise<TaskPublication> {
  const saved = readTaskPublication(path, id, runtime, undefined, now);
  if (runtime !== "pi" || !running || !saved.unverifiedSave || !saved.snapshot ||
      Date.parse(saved.snapshot.updatedAt) > now.getTime() || !saved.snapshot.tasks.some(t => t.status === "in_progress")) return saved;
  const deadline = Math.min(outerDeadline, performance.now() + 150);
  try {
    if (performance.now() >= deadline || path !== deploymentTaskSnapshotPath(privateDir(id))) return saved;
    const owner = binding(id);
    const endpoint = evidence(owner.path, true);
    const sha = saved.journalToken ?? digest(JSON.stringify(saved.snapshot) + "\n");
    const confirm = () => exchange(owner.path, owner.pid, [randomBytes(32).toString("hex"), id, owner.key, sha].join(":"), deadline);
    if (performance.now() >= deadline) return saved;
    const selected = await confirm();
    if (!selected || performance.now() >= deadline) return saved;
    // A delayed X response must not resume time after X → Y → X. Require
    // a fresh nonce on the same selection, endpoint and journal revision.
    if (saved.journalToken && selected !== await confirm()) return saved;
    if (performance.now() < deadline && binding(id).key === owner.key && evidence(owner.path, true) === endpoint) {
      const checked = readTaskPublication(path, id, runtime, (_, actual) => actual === sha && performance.now() < deadline, now);
      if (checked.snapshot && !checked.notice) return checked;
    }
  } catch { /* Missing, late or changed evidence never unfreezes a task. */ }
  return saved;
}
