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
  /** Unused. Every saved list has it, and earlier releases expect it. */
  nativeSequence: 0;
  result: History;
}

export type Projection = { state: "unavailable" } |
  ({ revision: number; token: string; snapshot: DeploymentTaskSnapshot } &
    ({ state: "current" } | { state: "stale"; frozenAt: string }));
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
  | { state: "unavailable" | "conflict" };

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
    requireProof(entry.version === 2 && entry.nativeSequence === 0 && entry.revision === revision && entry.generation === generation &&
      holder.pid > 0 && holder.bootId && holder.startTimeTicks && request.predecessor === token &&
      !operations.has(request.operation) && entry.payload === digest(request));
    validateRequest(request);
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
      fault("reader");
      requireProof(digest(disk.read("current") ?? null) === digest(head ?? null));
      if (!latest || !head) return { state: hasJournalFiles || pending ? "unconfirmed" : "absent" };
      const snapshot = latest.result.snapshot;
      return pending ? { ...head, snapshot, state: "stale", frozenAt: snapshot.updatedAt }
        : { ...head, snapshot, state: "current" };
    }, "read", budget);
  }

  function read(budget?: JournalReadBudget): Projection {
    const view = readState(budget);
    return view.state === "absent" || view.state === "unconfirmed" ? { state: "unavailable" } : view;
  }

  function apply(input: TaskRequest, resolveOperation = false): Outcome {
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
      if (old) return old.payload === payload ? receipt(old, "replay") : { state: "conflict" };
      const { latest, head } = log;
      try { validateRequest(request); } catch { return { state: "rejected" }; }
      if (request.change.action === "initialize" && latest) return receipt(latest, "replay");
      if (request.predecessor !== (head?.token ?? null)) return { state: "conflict" };
      const holder = readProcessFingerprint(process.pid);
      requireProof(holder);
      let result: History;
      try {
        result = advance(deploymentId, latest?.result, request.change, new Date().toISOString());
      } catch (error) {
        if (error instanceof OpenTaskChildrenError) {
          const { parentId, action, childIds } = error;
          return { state: "rejected", children: { parentId, action, childIds } };
        }
        return resolveOperation ? { state: "rejected", refusal: refusal(request.change, latest?.result.snapshot) } : { state: "rejected" };
      }
      // Keep the last confirmed list readable. The transport also needs room
      // for its reply envelope.
      if (Buffer.byteLength(JSON.stringify(result.snapshot)) + 1 > MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES) {
        return { state: "rejected", oversized: true };
      }
      const revision = (head?.revision ?? 0) + 1;
      const entry: Intent = { version: 2, generation, revision, holder, request, payload, result, nativeSequence: 0 };
      const pointer = { revision, token: digest(entry) };
      disk.write("intent", entry);
      disk.write("pending", pointer);
      finish(disk, pointer, head);
      fault("ack");
      return receipt(entry, "committed");
    }, "write", undefined, resolveOperation ? { state: "rejected", refusal: { reason: "busy" } } : undefined);
  }
  function submit(operation: string, change: TaskRequest["change"]) {
    return apply({ operation, change, predecessor: null }, true);
  }
  return { read, readState, apply, submit };
}
