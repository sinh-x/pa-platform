import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fs, fstatSync, fsyncSync, openSync, opendirSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { readProcessFingerprint, type ProcessFingerprint } from "./process-fingerprint.js";
import { advance, digest, requireProof, validateRequest, type History, type TaskRequest } from "./task-history.js";
import { MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES, OpenTaskChildrenError, type DeploymentTaskSnapshot } from "./task-snapshot.js";

interface Intent {
  version: 2;
  generation: string;
  holder: ProcessFingerprint;
  revision: number;
  request: TaskRequest;
  payload: string;
  nativeSequence: number;
  nativeSource?: string;
  result: History;
  restored?: true;
}

export type Projection = { state: "unavailable" } |
  ({ revision: number; token: string; snapshot: DeploymentTaskSnapshot } &
    ({ state: "current" } | { state: "stale"; frozenAt: string; reason: "pending" | "divergence" }));

type Refusal = "busy" | "missing" | "closed" | "active" | "delete" | "prerequisite";

// Only classify validated requests refused before publication. Never forward
// exception strings or task text from the owner to another process.
function refusal(change: TaskRequest["change"], snapshot?: DeploymentTaskSnapshot): { reason: Refusal; taskId?: number } {
  const rows = snapshot?.tasks ?? [];
  if ("id" in change) {
    const task = rows.find(row => row.id === change.id);
    if (!task) return { reason: "missing", taskId: change.id };
    if (task.status === "completed" || task.status === "cancelled") return { reason: "closed", taskId: task.id };
    if (change.action === "delete") return { reason: "delete", taskId: task.id };
    if (change.action === "start") {
      const active = rows.find(row => row.status === "in_progress" && row.id !== task.id && row.id !== task.parentId);
      if (active) return { reason: "active", taskId: active.id };
    }
  }
  return { reason: "prerequisite" };
}

export type Outcome = { state: "committed" | "replay"; revision: number; token: string; taskId?: number }
  | { state: "rejected"; oversized?: true; refusal?: ReturnType<typeof refusal>; children?: Pick<OpenTaskChildrenError, "parentId" | "action" | "childIds"> }
  | { state: "unavailable" | "conflict" | "divergence" };

export interface NativeSource {
  // The adapter supplies these observations independently of the request.
  stamp(): { generation: string; sequence: number; operation: string; source: string };
  matches(snapshot: DeploymentTaskSnapshot): boolean;
}

const limit = 16 * 1024 * 1024;
const prefix = "tasks-v2-";
const body = (revision: number) => "revision-" + revision;

// All names resolve through the same locked directory descriptor. Neither
// closing an unrelated descriptor nor replacing a pathname releases flock.
export interface JournalReadBudget {
  chargeRecords(): void;
  chargeBytes(count: number): void;
}

function storage(dir: number, check: () => void, fault: (step: string) => void, budget?: JournalReadBudget) {
  const root = "/proc/self/fd/" + dir + "/";
  const path = (name: string) => root + prefix + name;
  function text(name: string) {
    let fd;
    try {
      fd = openSync(path(name), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const st = fstatSync(fd);
      requireProof(st.isFile() && st.uid === process.getuid?.() && !(st.mode & 0o077) && st.nlink === 1 && st.size <= limit);
      budget?.chargeRecords();
      budget?.chargeBytes(st.size);
      return readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  }
  function read(name: string) {
    const bytes = text(name);
    return bytes === undefined ? undefined : parse(bytes);
  }
  function write(name: string, record: unknown) {
    const bytes = JSON.stringify(record);
    requireProof(Buffer.byteLength(bytes) <= limit);
    const temp = path("temp-" + randomUUID());
    const fd = openSync(temp, fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL | fs.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    check();
    renameSync(temp, path(name));
    fault(name + ":rename");
    fsyncSync(dir);
    requireProof(digest(read(name)) === digest(record));
    fault(name + ":verified");
  }
  function clear(name: string) {
    check();
    unlinkSync(path(name));
    fsyncSync(dir);
  }
  function count() {
    if (budget) {
      const folder = opendirSync(root);
      let revisions = 0;
      try {
        for (let item = folder.readSync(); item; item = folder.readSync()) {
          budget.chargeRecords();
          if (item.name.startsWith(prefix + "revision-")) revisions++;
        }
      } finally { folder.closeSync(); }
      return revisions;
    }
    return readdirSync(root).filter(name => name.startsWith(prefix + "revision-")).length;
  }
  return { text, read, write, clear, count };
}

function parse(bytes: string) {
  const record = JSON.parse(bytes);
  requireProof(record && JSON.stringify(record) === bytes);
  return record;
}

// Every read hashes the complete saved chain again. This remembers only the
// chains whose exact bytes this process already proved, never their contents.
// A changed byte or predecessor yields another key and full verification.
const proven = new Map<string, string>();
const chain = (previous: string, bytes: string) => createHash("sha256").update(previous).update(bytes).digest("hex");

type Disk = ReturnType<typeof storage>;
type Pointer = { revision: number; token: string };

function load(disk: Disk, deploymentId: string, generation: string) {
  const head: Pointer | undefined = disk.read("current");
  const pending: Pointer | undefined = disk.read("pending");
  const count = disk.count();
  requireProof(!head || Number.isSafeInteger(head.revision) && head.revision > 0);
  requireProof(count === (head?.revision ?? 0) || pending && count === (head?.revision ?? 0) + 1);
  const operations = new Map<string, Intent>();
  let latest: Intent | undefined;
  let token: string | null = null;
  function verify(entry: Intent, revision: number) {
    const { request, result, holder } = entry;
    const previousSequence = latest?.nativeSequence ?? 0;
    requireProof(entry.nativeSequence === previousSequence || entry.nativeSequence === previousSequence + 1);
    requireProof(!entry.nativeSequence || entry.nativeSource && (!latest?.nativeSource || entry.nativeSource === latest.nativeSource));
    requireProof(entry.version === 2 && entry.revision === revision && entry.generation === generation &&
      holder.pid > 0 && holder.bootId && holder.startTimeTicks && request.predecessor === token &&
      !operations.has(request.operation) && entry.payload === digest(request));
    validateRequest(request);
    if (entry.restored) {
      requireProof(entry.restored === true && latest && entry.nativeSequence === previousSequence + 1 &&
        digest(latest.result) === digest(result));
      return;
    }
    requireProof(digest(advance(deploymentId, latest?.result, request.change, result.snapshot.updatedAt)) === digest(result));
  }
  let link = chain("", JSON.stringify([deploymentId, generation]));
  for (let i = 1; i <= (head?.revision ?? 0); i++) {
    const bytes = disk.text(body(i));
    requireProof(bytes !== undefined);
    link = chain(link, bytes);
    const known = proven.get(link);
    const entry: Intent = known ? JSON.parse(bytes) : parse(bytes);
    if (!known) verify(entry, i);
    operations.set(entry.request.operation, entry);
    latest = entry;
    token = known ?? digest(entry);
    if (!known) {
      if (proven.size >= 4096) proven.clear();
      proven.set(link, token);
    }
  }
  requireProof(!head || head.token === token);
  if (pending) {
    requireProof(pending.revision === head?.revision || pending.revision === (head?.revision ?? 0) + 1);
    const intent: Intent = disk.read("intent");
    requireProof(intent.revision === pending.revision && digest(intent) === pending.token);
    if (pending.revision === head?.revision) requireProof(pending.token === token);
    else verify(intent, pending.revision);
    if (count === pending.revision) requireProof(digest(disk.read(body(count))) === pending.token);
  }
  return { head, pending, latest, operations };
}

// The pending pointer identifies exactly one durable intent. Reacquiring
// the exclusive kernel lock proves its former critical section has ended.
// Finish only that successor, or confirm the already switched pointer.
function finish(disk: Disk, pending: Pointer, head?: Pointer) {
  if (head?.revision !== pending.revision) {
    if (!disk.read(body(pending.revision))) disk.write(body(pending.revision), disk.read("intent"));
    requireProof(digest(disk.read(body(pending.revision))) === pending.token);
    requireProof(digest(disk.read("current") ?? null) === digest(head ?? null));
    disk.write("current", pending);
  }
  requireProof(digest(disk.read("current")) === digest(pending) && digest(disk.read(body(pending.revision))) === pending.token);
  disk.clear("pending");
}

function receipt(entry: Intent, state: "committed" | "replay"): Outcome {
  const change = entry.request.change;
  const taskId = change.action === "add" ? entry.result.snapshot.nextId - 1 : "id" in change ? change.id : undefined;
  return { state, revision: entry.revision, token: digest(entry), taskId };
}

export function taskJournal(deployDir: string, deploymentId: string, generation: string,
  check: () => void, fault: (step: string) => void = () => {}) {
  function locked<T>(run: (disk: Disk) => T, mode: "read" | "write" = "write", budget?: JournalReadBudget, busy?: T): T | { state: "unavailable" } {
    try {
      check();
      const fd = openSync(deployDir, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW);
      try {
        const native = createRequire(import.meta.url)("../../dist/pi-task-peer.node");
        const acquired = native.lockTasks(fd, mode === "read");
        if (acquired === false && busy !== undefined) return busy;
        requireProof(acquired);
        check();
        fault("locked");
        const result = run(storage(fd, check, fault, budget));
        check();
        return result;
      } finally { closeSync(fd); }
    } catch (error) {
      // The reporting reader distinguishes exhausted budgets from missing data.
      if (budget) throw error;
      return { state: "unavailable" };
    }
  }

  function read(budget?: JournalReadBudget): Projection {
    return locked<Projection>(disk => {
      const { latest, head, pending } = load(disk, deploymentId, generation);
      if (!latest || !head) return { state: "unavailable" };
      const snapshot = latest.result.snapshot;
      const reason = disk.read("native") ? "divergence" : pending ? "pending" : undefined;
      fault("reader");
      requireProof(digest(disk.read("current")) === digest(head));
      return reason ? { ...head, snapshot, state: "stale", frozenAt: snapshot.updatedAt, reason }
        : { ...head, snapshot, state: "current" };
    }, "read", budget);
  }

  // An adapter that can observe the operation before the host write must
  // reserve it first. No automatic reader can then call the old list current
  // during a lost notification or while another process owns the lock.
  function reserveNative(input: TaskRequest): "reserved" | "unavailable" {
    const outcome = locked(disk => {
      const { head, pending, operations } = load(disk, deploymentId, generation);
      const request: TaskRequest = JSON.parse(JSON.stringify(input));
      validateRequest(request);
      requireProof(!pending && !operations.has(request.operation) && request.predecessor === (head?.token ?? null));
      const dirty = disk.read("native");
      const payload = digest(request);
      if (dirty) requireProof(dirty.generation === generation && dirty.payload === payload);
      else markNative(disk, request, payload);
      return true;
    });
    return outcome === true ? "reserved" : "unavailable";
  }

  function markNative(disk: Disk, request: TaskRequest, payload: string) {
    const holder = readProcessFingerprint(process.pid);
    requireProof(holder);
    disk.write("native", { generation, holder, request, payload });
  }

  // A protected native deletion can only be reconciled after the source
  // owner restores the exact PA state and proves the next ordered event.
  function reconcile(input: TaskRequest, native: NativeSource): Outcome {
    return locked<Outcome>(disk => {
      const request: TaskRequest = structuredClone(input);
      validateRequest(request);
      const payload = digest(request);
      let log = load(disk, deploymentId, generation);
      if (log.pending) {
        finish(disk, log.pending, log.head);
        log = load(disk, deploymentId, generation);
      }
      const { latest, head, operations } = log;
      const old = operations.get(request.operation);
      const dirty = disk.read("native");
      if (old?.restored && old.payload === payload && !dirty) return receipt(old, "replay");
      requireProof(latest && head && dirty?.generation === generation && dirty.payload === payload);
      const before = structuredClone(native.stamp());
      requireProof(before.generation === generation && before.operation === request.operation && before.source &&
        (!latest.nativeSource || latest.nativeSource === before.source) &&
        before.sequence === latest.nativeSequence + (old ? 0 : 1) &&
        native.matches(structuredClone(latest.result.snapshot)) && digest(before) === digest(native.stamp()));
      if (old) {
        requireProof(old === latest && old.restored && old.payload === payload);
        disk.clear("native");
        return receipt(old, "replay");
      }
      // Restoration consumes the native event but leaves every PA row and
      // timestamp intact. Persist its sequence before removing divergence.
      requireProof(request.predecessor === head.token);
      const holder = readProcessFingerprint(process.pid);
      requireProof(holder);
      const entry: Intent = { version: 2, generation, holder, revision: head.revision + 1,
        request, payload, result: latest.result, restored: true,
        nativeSequence: before.sequence, nativeSource: before.source };
      const pointer = { revision: entry.revision, token: digest(entry) };
      disk.write("intent", entry);
      disk.write("pending", pointer);
      finish(disk, pointer, head);
      disk.clear("native");
      return receipt(entry, "replay");
    });
  }

  function apply(input: TaskRequest, native?: NativeSource, resolveOperation = false): Outcome {
    return locked<Outcome>(disk => {
      let log = load(disk, deploymentId, generation);
      if (log.pending) {
        finish(disk, log.pending, log.head);
        log = load(disk, deploymentId, generation);
      }
      const request: TaskRequest = JSON.parse(JSON.stringify(input));
      const old = log.operations.get(request.operation);
      // Local tools submit an intent. Resolve its original predecessor under
      // this same lock, including after an acknowledgement was lost.
      if (resolveOperation) request.predecessor = old ? old.request.predecessor : log.head?.token ?? null;
      const payload = digest(request);
      const dirty = disk.read("native");
      if (dirty && (!native || dirty.payload !== payload || dirty.generation !== generation)) return { state: "divergence" };
      if (old?.restored) return { state: "conflict" };
      if (old && old.payload === payload && !dirty) return receipt(old, "replay");
      if (native && !dirty) markNative(disk, request, payload);
      const reject = (state: "conflict" | "rejected"): Outcome => ({ state: native ? "divergence" : state });
      if (old && old.payload !== payload) return reject("conflict");
      const { latest, head } = log;
      try { validateRequest(request); } catch { return reject("rejected"); }
      if (!old && request.change.action === "initialize" && latest && !native) return receipt(latest, "replay");
      if (!old && request.predecessor !== (head?.token ?? null)) return reject("conflict");
      const holder = readProcessFingerprint(process.pid);
      requireProof(holder);
      let result: History;
      try {
        result = old?.result ?? advance(deploymentId, latest?.result, request.change, new Date().toISOString());
      } catch (error) {
        if (!native && error instanceof OpenTaskChildrenError) {
          const { parentId, action, childIds } = error;
          return { state: "rejected", children: { parentId, action, childIds } };
        }
        if (resolveOperation && !native) return { state: "rejected", refusal: refusal(request.change, latest?.result.snapshot) };
        return reject("rejected");
      }
      // Keep the last confirmed list readable. The transport also needs room
      // for its reply envelope. Native changes already made must stay stale.
      if (Buffer.byteLength(JSON.stringify(result.snapshot)) + 1 > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) {
        return native ? { state: "divergence" } : { state: "rejected", oversized: true };
      }
      let nativeSequence = latest?.nativeSequence ?? 0;
      let nativeSource = latest?.nativeSource;
      if (native) {
        const before = structuredClone(native.stamp());
        if (before.generation !== generation || before.operation !== request.operation || !before.source ||
            (nativeSource && nativeSource !== before.source) ||
            !Number.isSafeInteger(before.sequence) || before.sequence !== nativeSequence + (old ? 0 : 1) ||
            !native.matches(structuredClone(result.snapshot)) || digest(before) !== digest(native.stamp())) {
          return { state: "divergence" };
        }
        nativeSequence = before.sequence;
        nativeSource = before.source;
        if (old) {
          requireProof(latest === old);
          disk.clear("native");
          return receipt(old, "replay");
        }
      }
      const revision = (head?.revision ?? 0) + 1;
      const entry: Intent = { version: 2, generation, revision, holder, request, payload, result, nativeSequence, nativeSource };
      const pointer = { revision, token: digest(entry) };
      disk.write("intent", entry);
      disk.write("pending", pointer);
      finish(disk, pointer, head);
      if (native) disk.clear("native");
      fault("ack");
      return receipt(entry, "committed");
    }, "write", undefined, resolveOperation && !native ? { state: "rejected", refusal: { reason: "busy" } } : undefined);
  }
  function submit(operation: string, change: TaskRequest["change"]) {
    return apply({ operation, change, predecessor: null }, undefined, true);
  }
  return { read, apply, submit, reconcile, reserveNative };
}
