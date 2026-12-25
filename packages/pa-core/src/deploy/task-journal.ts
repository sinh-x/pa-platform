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
    ({ state: "current" } | { state: "stale"; frozenAt: string; reason: "pending" | "native-unconfirmed" | "divergence" }));
export type JournalView = Projection | { state: "absent" } | { state: "unconfirmed" };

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
  readonly resultId?: number;
}

type NativeStamp = ReturnType<NativeSource["stamp"]>;
type NativeReservation = Pick<Intent, "generation" | "holder" | "request" | "payload"> & {
  difference?: { token: string; stamp: NativeStamp };
};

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
  function inventory() {
    let revisions = 0;
    let hasJournalFiles = false;
    function inspect(name: string) {
      if (!name.startsWith(prefix)) return;
      hasJournalFiles = true;
      if (name.startsWith(prefix + "revision-")) revisions++;
    }
    if (budget) {
      const folder = opendirSync(root);
      try {
        for (let item = folder.readSync(); item; item = folder.readSync()) {
          budget.chargeRecords();
          inspect(item.name);
        }
      } finally { folder.closeSync(); }
    } else readdirSync(root).forEach(inspect);
    return { revisions, hasJournalFiles };
  }
  return { text, read, write, clear, inventory };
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
  const { revisions: count, hasJournalFiles } = disk.inventory();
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
  return { head, pending, latest, operations, hasJournalFiles };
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

  function readState(budget?: JournalReadBudget): JournalView {
    return locked<JournalView>(disk => {
      const { latest, head, pending, hasJournalFiles } = load(disk, deploymentId, generation);
      const dirty = readNative(disk);
      fault("reader");
      requireProof(digest(disk.read("current") ?? null) === digest(head ?? null));
      if (!latest || !head) return { state: hasJournalFiles || dirty || pending ? "unconfirmed" : "absent" };
      const snapshot = latest.result.snapshot;
      const difference = dirty?.difference;
      const reason = !pending && difference?.token === head.token &&
          dirty?.request.predecessor === head.token && ordered(difference.stamp, dirty.request, latest, false)
        ? "divergence" : dirty ? "native-unconfirmed" : pending ? "pending" : undefined;
      return reason ? { ...head, snapshot, state: "stale", frozenAt: snapshot.updatedAt, reason }
        : { ...head, snapshot, state: "current" };
    }, "read", budget);
  }

  function read(budget?: JournalReadBudget): Projection {
    const view = readState(budget);
    return view.state === "absent" || view.state === "unconfirmed" ? { state: "unavailable" } : view;
  }

  function readNative(disk: Disk): NativeReservation | undefined {
    const dirty: NativeReservation | undefined = disk.read("native");
    if (dirty) {
      validateRequest(dirty.request);
      requireProof(dirty.generation === generation && dirty.payload === digest(dirty.request) &&
        dirty.holder.pid > 0 && dirty.holder.bootId && dirty.holder.startTimeTicks);
    }
    return dirty;
  }

  function ordered(stamp: NativeStamp, request: TaskRequest, latest: Intent | undefined, replay: boolean) {
    return stamp.generation === generation && stamp.operation === request.operation && !!stamp.source &&
      (!latest?.nativeSource || latest.nativeSource === stamp.source) && Number.isSafeInteger(stamp.sequence) &&
      stamp.sequence === (latest?.nativeSequence ?? 0) + (replay ? 0 : 1);
  }

  function recordDifference(disk: Disk, dirty: NativeReservation, head: Pointer, stamp: NativeStamp): Outcome {
    if (!dirty.difference) disk.write("native", { ...dirty, difference: { token: head.token, stamp } });
    return { state: "divergence" };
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
      const dirty = readNative(disk);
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
    const dirty: NativeReservation = { generation, holder, request, payload };
    disk.write("native", dirty);
    return dirty;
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
      const dirty = readNative(disk);
      if (old?.restored && old.payload === payload && !dirty) return receipt(old, "replay");
      requireProof(latest && head && dirty?.generation === generation && dirty.payload === payload);
      const before = structuredClone(native.stamp());
      requireProof(ordered(before, request, latest, !!old));
      const saved = latest.result.snapshot;
      requireProof(native.resultId === undefined || native.resultId ===
        (request.change.action === "add" ? saved.nextId - 1 : "id" in request.change ? request.change.id : undefined));
      const restored = native.matches(structuredClone(saved));
      requireProof(digest(before) === digest(native.stamp()));
      if (!restored) {
        if (!old && request.predecessor === head.token) return recordDifference(disk, dirty, head, before);
        return { state: "unavailable" };
      }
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
      let dirty = readNative(disk);
      if (dirty && (!native || dirty.payload !== payload)) return { state: "unavailable" };
      if (old?.restored) return { state: "conflict" };
      if (old && old.payload === payload && !dirty) return receipt(old, "replay");
      if (old && old.payload !== payload) return { state: "conflict" };
      const { latest, head } = log;
      try { validateRequest(request); } catch { return { state: "rejected" }; }
      if (native && !dirty) dirty = markNative(disk, request, payload);
      if (!old && request.change.action === "initialize" && latest && !native) return receipt(latest, "replay");
      if (!old && request.predecessor !== (head?.token ?? null)) return { state: "conflict" };
      const holder = readProcessFingerprint(process.pid);
      requireProof(holder);
      let result: History | undefined;
      try {
        result = old?.result ?? advance(deploymentId, latest?.result, request.change, new Date().toISOString());
      } catch (error) {
        if (!native && error instanceof OpenTaskChildrenError) {
          const { parentId, action, childIds } = error;
          return { state: "rejected", children: { parentId, action, childIds } };
        }
        if (resolveOperation && !native) return { state: "rejected", refusal: refusal(request.change, latest?.result.snapshot) };
        if (!native) return { state: "rejected" };
      }
      // Keep the last confirmed list readable. The transport also needs room
      // for its reply envelope. Native changes already made must stay stale.
      if (result && Buffer.byteLength(JSON.stringify(result.snapshot)) + 1 > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) {
        if (!native) return { state: "rejected", oversized: true };
        result = undefined;
      }
      let nativeSequence = latest?.nativeSequence ?? 0;
      let nativeSource = latest?.nativeSource;
      if (native) {
        requireProof(dirty && (!old || latest === old));
        const before = structuredClone(native.stamp());
        requireProof(ordered(before, request, latest, !!old));
        const expectedId = request.change.action === "add" ? (result ? result.snapshot.nextId - 1 : latest?.result.snapshot.nextId ?? 1)
          : "id" in request.change ? request.change.id : undefined;
        requireProof(native.resultId === undefined || native.resultId === expectedId);
        const matches = result && native.matches(structuredClone(result.snapshot));
        const differsFromSave = !matches && !old && latest && !native.matches(structuredClone(latest.result.snapshot));
        requireProof(digest(before) === digest(native.stamp()));
        if (!matches) {
          if (differsFromSave && head) return recordDifference(disk, dirty, head, before);
          return { state: "unavailable" };
        }
        // A contradictory result cannot overwrite a known difference for
        // this reservation. Verified restoration goes through reconcile.
        if (dirty.difference) return { state: "unavailable" };
        nativeSequence = before.sequence;
        nativeSource = before.source;
        if (old) {
          disk.clear("native");
          return receipt(old, "replay");
        }
      }
      requireProof(result);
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
  return { read, readState, apply, submit, reconcile, reserveNative };
}
