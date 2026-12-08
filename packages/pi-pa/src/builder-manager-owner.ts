import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  inspectRetainedProcess, ProtectedWorkflowStore, readProcessFingerprint, withPreparedTicketCapacity, withPreparedWorkflowLocks,
  workflowDigest, workflowObject, type PreparedLockScope, type ProcessFingerprint,
} from "@pa-platform/pa-core";

export interface ManagerTicket {
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly gitCommonDir: string;
  readonly ticket: string;
}
interface ProcessScope { readonly pidNamespace: string; readonly init: ProcessFingerprint }
export interface ManagerActor {
  readonly deploymentId: string;
  readonly sessionId: string;
  readonly process: ProcessFingerprint;
  readonly scope: ProcessScope;
}
interface Binding {
  readonly schemaVersion: "pa-builder-manager/v1";
  readonly ticketIdentity: string;
  readonly expected: string | null;
  readonly generation: string;
  readonly actor: ManagerActor;
}
interface Release { readonly schemaVersion: "pa-builder-manager-release/v1"; readonly generation: string }
export type ManagerState = "unbound" | "bound-to-caller" | "live-contention" | "proven-stale" | "unknown";
export class ManagerOwnerError extends Error {
  constructor(readonly state: ManagerState | "changed") { super("Builder Manager ownership not established"); }
}
const deny = (state: ManagerOwnerError["state"] = "unknown"): never => { throw new ManagerOwnerError(state); };
const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const namespace = /^pid:\[[0-9]+\]$/;

function parseProcess(input: unknown): ProcessFingerprint {
  const value = workflowObject(input, ["pid", "startTimeTicks", "bootId"]);
  if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid < 1
    || typeof value.startTimeTicks !== "string" || !/^[0-9]{1,30}$/.test(value.startTimeTicks)
    || typeof value.bootId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.bootId)) return deny();
  return { pid: value.pid, startTimeTicks: value.startTimeTicks, bootId: value.bootId };
}
function parseActor(input: unknown): ManagerActor {
  const value = workflowObject(input, ["deploymentId", "sessionId", "process", "scope"]);
  if (typeof value.deploymentId !== "string" || !/^d-[a-f0-9]{6}$/.test(value.deploymentId)
    || typeof value.sessionId !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(value.sessionId)) return deny();
  const scope = workflowObject(value.scope, ["pidNamespace", "init"]), init = parseProcess(scope.init), process = parseProcess(value.process);
  if (typeof scope.pidNamespace !== "string" || !namespace.test(scope.pidNamespace) || init.pid !== 1 || process.pid === 1 || process.bootId !== init.bootId) return deny();
  return { deploymentId: value.deploymentId, sessionId: value.sessionId, process, scope: { pidNamespace: scope.pidNamespace, init } };
}
function processScope(): ProcessScope {
  if (process.platform !== "linux" || readlinkSync("/proc/self") !== String(process.pid)
    || /^NSpid:[ \t]+([^\n]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1]?.trim() !== String(process.pid)) return deny();
  const pidNamespace = readlinkSync("/proc/self/ns/pid"), init = readProcessFingerprint(1);
  if (!namespace.test(pidNamespace) || !init) return deny();
  return { pidNamespace, init };
}
export function sampleManagerActor(deploymentId: string, sessionId: string, pid: number): ManagerActor {
  const scope = processScope(), fp = readProcessFingerprint(pid);
  if (!fp || readlinkSync(`/proc/${pid}/ns/pid`) !== scope.pidNamespace || hash(readProcessFingerprint(pid)) !== hash(fp)) return deny();
  return parseActor({ deploymentId, sessionId, process: fp, scope });
}
function lifetime(actor: ManagerActor): "live" | "dead" | "unknown" {
  try {
    if (hash(processScope()) !== hash(actor.scope)) return "unknown";
    const result = inspectRetainedProcess(actor.process);
    // Different PID birth is reported separately by the observer. Be conservative:
    // require kernel ESRCH in the same boot and PID observation namespace.
    if (result === "dead") return "dead";
    if (result === "live" && readlinkSync(`/proc/${actor.process.pid}/ns/pid`) === actor.scope.pidNamespace) return "live";
  } catch { /* observation unavailable */ }
  return "unknown";
}
function ensureChild(parent: string, name: string): string {
  const fd = openSync(parent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const anchor = `/proc/self/fd/${fd}`;
    if (realpathSync(anchor) !== parent) return deny();
    try { mkdirSync(join(anchor, name), { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    fsyncSync(fd);
    const child = join(parent, name);
    new ProtectedWorkflowStore(child); // Never repair, chmod or follow an unexpected directory.
    return child;
  } finally { closeSync(fd); }
}

/** Coordination only. Every mutation serializes with repository capacity.
 * The append-only chain preserves original launch results across replacement;
 * replay does not roll a newer generation back or renew an older one. */
export class BuilderManagerOwner {
  readonly #key: ManagerTicket;
  readonly #identity: string;
  readonly #parent: string;
  readonly #path: string;
  readonly #lifetime: typeof lifetime;
  constructor(key: ManagerTicket, observe = lifetime) {
    const { repoKey, repoRoot, gitCommonDir, ticket } = key;
    if (!/^[a-z][a-z0-9._-]{0,127}$/.test(repoKey) || !/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(ticket)) deny();
    this.#key = { repoKey, repoRoot, gitCommonDir, ticket };
    this.#identity = hash(this.#key);
    this.#parent = join(gitCommonDir, "pa-builder-managers");
    this.#path = join(this.#parent, this.#identity);
    this.#lifetime = observe;
  }
  #store(create: boolean): ProtectedWorkflowStore | undefined {
    if (create) return new ProtectedWorkflowStore(ensureChild(ensureChild(this.#key.gitCommonDir, "pa-builder-managers"), this.#identity));
    for (const path of [this.#parent, this.#path]) {
      try { lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      new ProtectedWorkflowStore(path);
    }
    return new ProtectedWorkflowStore(this.#path);
  }
  #history(store = this.#store(false)): { claims: Binding[]; last?: Binding; released: boolean; next: number } {
    const claims: Binding[] = [], names = store?.records() ?? [];
    const nameSet = new Set(names);
    let last: Binding | undefined, released = false;
    if (names.length > 512) return deny();
    for (let index = 1; index <= names.length; index++) {
      const name = this.#name(index);
      if (!nameSet.has(name)) return deny();
      const raw = store!.read(name);
      if ((raw as Partial<Release> | null)?.schemaVersion === "pa-builder-manager-release/v1") {
        const release = workflowObject(raw, ["schemaVersion", "generation"]);
        if (released || !last || release.generation !== last.generation) return deny();
        released = true;
      } else {
        const row = workflowObject(raw, ["schemaVersion", "ticketIdentity", "expected", "generation", "actor"]);
        const actor = parseActor(row.actor);
        if (row.schemaVersion !== "pa-builder-manager/v1" || row.ticketIdentity !== this.#identity || row.expected !== (last?.generation ?? null)
          || typeof row.generation !== "string" || !uuid.test(row.generation)
          || claims.some(item => item.generation === row.generation || item.actor.deploymentId === actor.deploymentId)) return deny();
        last = { schemaVersion: row.schemaVersion, ticketIdentity: row.ticketIdentity, expected: last?.generation ?? null, generation: row.generation, actor };
        claims.push(last);
        released = false;
      }
    }
    return { claims, last, released, next: names.length + 1 };
  }
  #name(index: number) { return `${this.#identity}.transaction-${index}.json`; }
  #locked<T>(run: (scope: PreparedLockScope) => T): T {
    return withPreparedWorkflowLocks({ repository: operation => withPreparedTicketCapacity({ canonicalRepoKey: this.#key.repoKey, canonicalRepoRoot: this.#key.repoRoot }, operation), worktree: operation => operation() }, run);
  }
  #state(row: ReturnType<BuilderManagerOwner["snapshot"]>, actor?: ManagerActor): ManagerState {
    if (!row.last || row.released) return "unbound";
    const state = this.#lifetime(row.last.actor);
    return state === "dead" ? "proven-stale" : state !== "live" ? "unknown"
      : actor && hash(actor) === hash(row.last.actor) ? "bound-to-caller" : "live-contention";
  }
  private snapshot() { return this.#history(); }
  /** Internal pre-spawn observation; not accepted from CLI/tool JSON. */
  expected(): string | null {
    const row = this.snapshot(), state = this.#state(row);
    if (state !== "unbound" && state !== "proven-stale") return deny(state);
    return row.last?.generation ?? null;
  }
  status(actor?: ManagerActor) {
    try {
      const row = this.snapshot(), state = this.#state(row, actor);
      return { schemaVersion: "pa-builder-manager-status/v1" as const, state, owner: "builder-manager-owner", ticket: this.#key.ticket,
        ...(row.last && !row.released ? { owningDeploymentId: row.last.actor.deploymentId } : {}), executionAdmitted: false as const };
    } catch { return { schemaVersion: "pa-builder-manager-status/v1" as const, state: "unknown" as const, owner: "builder-manager-owner", ticket: this.#key.ticket, executionAdmitted: false as const }; }
  }
  acquire(input: ManagerActor, expected: string | null, verifyLaunch: () => void) {
    const actor = parseActor(input);
    return this.#locked(scope => {
      const existing = this.#store(false), row = this.#history(existing);
      const original = row.claims.find(claim => claim.actor.deploymentId === actor.deploymentId);
      if (original) {
        if (original.expected !== expected || hash(original.actor) !== hash(actor)) return deny("changed");
        existing!.reaffirm(scope);
        return { generation: original.generation, current: this.#state(row, actor) === "bound-to-caller" };
      }
      if ((row.last?.generation ?? null) !== expected) return deny("changed");
      const state = this.#state(row);
      if (state !== "unbound" && state !== "proven-stale") return deny(state);
      verifyLaunch();
      if (this.#lifetime(actor) !== "live" || row.next > 511) return deny();
      const generation = randomUUID(), next: Binding = { schemaVersion: "pa-builder-manager/v1", ticketIdentity: this.#identity, actor, expected, generation };
      (existing ?? this.#store(true))!.publish(scope, this.#name(row.next), next);
      return { generation, current: true };
    });
  }
  release(actor: ManagerActor, generation: string) {
    return this.#locked(scope => {
      const store = this.#store(false), row = this.#history(store);
      if (!row.last || row.last.generation !== generation || hash(row.last.actor) !== hash(actor)) return false;
      if (row.released) { store!.reaffirm(scope); return true; }
      if (this.#lifetime(row.last.actor) !== "dead") return false;
      store!.publish(scope, this.#name(row.next), { schemaVersion: "pa-builder-manager-release/v1", generation } satisfies Release);
      return true;
    });
  }
  /** Called under the existing capacity transaction when creating the ledger. */
  phaseLedger(create = false): ProtectedWorkflowStore | undefined {
    return this.#ledger("phases", create);
  }
  /** Delegated dispatch intents only. Separate chain so acceptance parsing is
   * never weakened by an intent record. */
  dispatchLedger(create = false): ProtectedWorkflowStore | undefined {
    return this.#ledger("dispatches", create);
  }
  #ledger(name: "phases" | "dispatches", create: boolean): ProtectedWorkflowStore | undefined {
    const path = join(this.#path, name);
    if (create) {
      if (!this.#store(false)) return deny();
      return new ProtectedWorkflowStore(ensureChild(this.#path, name));
    }
    if (!this.#store(false)) return;
    try { lstatSync(path); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
    return new ProtectedWorkflowStore(path);
  }
  /** Verify the phase's original actor without inheriting writer authority. */
  assertOriginalWriter(actor: ManagerActor, generation: string, deploymentId: string, initiatorSha256: string, fingerprint: ProcessFingerprint): void {
    const original = this.snapshot().claims.find(claim => claim.generation === generation);
    if (!original || original.actor.deploymentId !== deploymentId || hash(original.actor) !== initiatorSha256
      || hash(original.actor.process) !== hash(fingerprint) || (hash(original.actor) !== hash(actor) && this.#lifetime(original.actor) !== "dead")) deny("changed");
  }
  /** Use from an existing capacity transaction. No additional lock or effect. */
  assertCurrent(actor: ManagerActor, generation: string): void {
    const row = this.snapshot();
    if (row.last?.generation !== generation || this.#state(row, actor) !== "bound-to-caller") deny("changed");
  }
  currentGeneration(actor: ManagerActor): string {
    const row = this.snapshot();
    if (!row.last || this.#state(row, actor) !== "bound-to-caller") return deny("changed");
    return row.last.generation;
  }
}
