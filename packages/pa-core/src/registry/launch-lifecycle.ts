import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type Database from "better-sqlite3";
import { openDurableRegistryDatabase, openReadonlyRegistryDatabase } from "./db.js";
import { readProcessFingerprint, type ProcessFingerprint } from "../deploy/repository-admission.js";

// Native-only journal, deliberately separate from appendRegistryEvent and CLI
// metadata. A terminal label, summary or user-supplied PID cannot mint proof.
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Row = Record<string, unknown>;
export interface TerminalDeploymentScope { deploymentId: string; ticket: string; repoRoot: string }
interface LaunchFact { version: 1; start: string; launcher: ProcessFingerprint; state: "prepared" | "attempting" | "no-start" }
interface SelectedGateFact {
  version: 2;
  route: "selected-pre-dispatch/v1";
  state: "bound";
  attempt: string;
  supervisor: ProcessFingerprint;
  child: ProcessFingerprint;
}
interface SelectedGateClosure { version: 2; state: "settled"; binding: string }
export interface PiLaunchLifecycle {
  attempting(): void;
  noStart(): void;
  /** Native selected-host adapter only, after authenticating the stopped pair. */
  bindSelectedGate(supervisor: ProcessFingerprint, child: ProcessFingerprint): { settled(): void };
}
function fail(): never { throw new Error("DEPLOYMENT_RELEASE_UNPROVEN"); }
const hexDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function fingerprint(value: unknown): value is ProcessFingerprint {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join() !== "bootId,pid,startTimeTicks") return false;
  const f = value as ProcessFingerprint;
  return Number.isSafeInteger(f.pid) && f.pid > 0 && typeof f.startTimeTicks === "string" && /^[0-9]{1,30}$/.test(f.startTimeTicks)
    && typeof f.bootId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(f.bootId);
}
function canonicalFact(body: string): Record<string, unknown> {
  if (body.length > 4096) fail();
  const f = JSON.parse(body) as Record<string, unknown>;
  if (!f || typeof f !== "object" || Array.isArray(f) || JSON.stringify(f) !== body) fail();
  return f;
}
function validScope(s: TerminalDeploymentScope): void {
  if (!/^d-[a-f0-9]{6}$/.test(s.deploymentId) || !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(s.ticket) || !s.repoRoot.startsWith("/")) fail();
}
function rows(db: Database.Database, id: string): { start: Row; current: Row; events: Row[] } {
  const events = db.prepare("SELECT * FROM registry_events WHERE deployment_id = ? ORDER BY id LIMIT 1025").all(id) as Row[];
  const starts = events.filter(e => e.event === "started");
  const current = db.prepare("SELECT * FROM deployments WHERE deployment_id = ?").get(id) as Row | undefined;
  if (events.length > 1024 || starts.length !== 1 || !current) fail();
  return { start: starts[0]!, current, events };
}
function eligible(start: Row, current: Row, scope: TerminalDeploymentScope): void {
  validScope(scope);
  for (const row of [start, current]) {
    if (row.runtime !== "pi" || row.binary !== "ppa" || typeof row.team !== "string" || !row.team || typeof row.mode !== "string" || !row.mode
      || row.rogue_one !== 1 || row.invocation_channel !== "cli" || row.ticket_id !== scope.ticket || row.repo_root !== scope.repoRoot
      || typeof row.worktree_root !== "string" || row.repo !== row.worktree_root) fail();
    // Selected checkout correlation is not execution custody. Protected owners
    // and resumed histories require their own complete settlement contracts.
    for (const key of ["parent_deployment_id", "builder_authority", "treehouse_lease_id", "ticket_slot_id", "repository_permit", "mode_capability_binding", "resumed_from_deployment_id", "review_checkout"]) {
      if (row[key] !== null && row[key] !== undefined && row[key] !== "") fail();
    }
  }
  for (const key of ["team", "mode", "repo", "worktree_root", "ticket_worktree_selection"]) if (start[key] !== current[key]) fail();
}
function facts(db: Database.Database, id: string): [LaunchFact, LaunchFact?, SelectedGateFact?, SelectedGateClosure?] {
  const entries = db.prepare("SELECT sequence, body FROM deployment_launch_lifecycle WHERE deployment_id = ? ORDER BY sequence LIMIT 5").all(id) as { sequence: number; body: string }[];
  if (!entries.length || entries.length > 4) fail();
  const parsed = entries.map((e, i) => { if (e.sequence !== i) fail(); return canonicalFact(e.body); });
  const launch = (f: Row, states: LaunchFact["state"][]): LaunchFact => {
    if (Object.keys(f).sort().join() !== "launcher,start,state,version" || f.version !== 1 || !hexDigest(f.start)
      || !fingerprint(f.launcher) || !states.includes(f.state as LaunchFact["state"])) fail();
    return f as unknown as LaunchFact;
  };
  const initial = launch(parsed[0]!, ["prepared"]);
  const attempt = parsed[1] && launch(parsed[1], ["attempting", "no-start"]);
  if (attempt && (attempt.start !== initial.start || digest(attempt.launcher) !== digest(initial.launcher))) fail();
  if (parsed.length < 3) return attempt ? [initial, attempt] : [initial];

  const bound = parsed[2]!;
  if (attempt?.state !== "attempting" || Object.keys(bound).sort().join() !== "attempt,child,route,state,supervisor,version"
    || bound.version !== 2 || bound.route !== "selected-pre-dispatch/v1" || bound.state !== "bound" || bound.attempt !== digest(attempt)
    || !fingerprint(bound.supervisor) || !fingerprint(bound.child) || bound.supervisor.bootId !== initial.launcher.bootId
    || bound.child.bootId !== initial.launcher.bootId || new Set([initial.launcher.pid, bound.supervisor.pid, bound.child.pid]).size !== 3) fail();
  const binding = bound as unknown as SelectedGateFact, closed = parsed[3];
  if (!closed) return [initial, attempt, binding];
  if (Object.keys(closed).sort().join() !== "binding,state,version" || closed.version !== 2 || closed.state !== "settled" || closed.binding !== digest(binding)) fail();
  return [initial, attempt, binding, closed as unknown as SelectedGateClosure];
}
function insert(db: Database.Database, id: string, sequence: number, fact: LaunchFact | SelectedGateFact | SelectedGateClosure): void {
  db.prepare("INSERT INTO deployment_launch_lifecycle (deployment_id, sequence, body) VALUES (?, ?, ?)").run(id, sequence, JSON.stringify(fact));
}
/** Called by the original launcher after its immutable start. No constructor for
 * historical evidence: a running, PID-less, exact eligible launch is mandatory.
 * The closure seals before handing control to any runtime adapter, even if it
 * throws before publishing its PID. Crash/response loss leaves unknown, not death.
 */
export function beginPiLaunchLifecycle(input: TerminalDeploymentScope): PiLaunchLifecycle {
  const scope = { deploymentId: input.deploymentId, ticket: input.ticket, repoRoot: input.repoRoot };
  const launcher = readProcessFingerprint(process.pid); if (!launcher) fail();
  const db = openDurableRegistryDatabase();
  let original!: LaunchFact;
  try { db.transaction(() => {
    const { start, current } = rows(db, scope.deploymentId); eligible(start, current, scope);
    if (current.status !== "running" || current.pid != null || start.pid != null) fail();
    original = { version: 1, start: digest(start), launcher, state: "prepared" };
    insert(db, scope.deploymentId, 0, original);
  }).immediate(); } finally { db.close(); }
  let sealed = false;
  const seal = (state: "attempting" | "no-start"): void => {
    if (sealed) { if (state === "no-start") return; fail(); }
    if (digest(readProcessFingerprint(process.pid)) !== digest(launcher)) fail();
    const connection = openDurableRegistryDatabase();
    try { connection.transaction(() => {
      const { start, current, events } = rows(connection, scope.deploymentId); eligible(start, current, scope);
      const history = facts(connection, scope.deploymentId);
      if (history.length !== 1 || digest(history[0]) !== digest(original) || digest(start) !== original.start || current.pid != null
        || events.some(e => e.pid != null) || (state === "attempting" ? current.status !== "running" : !terminal(current.status))) fail();
      insert(connection, scope.deploymentId, 1, { ...original, state });
    }).immediate(); sealed = true; } finally { connection.close(); }
  };
  const updateAttempt = (update: (connection: Database.Database, history: ReturnType<typeof facts>) => void): void => {
    if (!sealed || digest(readProcessFingerprint(process.pid)) !== digest(launcher)) fail();
    const connection = openDurableRegistryDatabase();
    try { connection.transaction(() => {
      const { start, current, events } = rows(connection, scope.deploymentId); eligible(start, current, scope);
      const history = facts(connection, scope.deploymentId);
      if (digest(history[0]) !== digest(original) || digest(start) !== original.start || history[1]?.state !== "attempting"
        || current.status !== "running" || current.pid != null || events.some(e => e.pid != null || e.event === "completed" || e.event === "crashed")) fail();
      update(connection, history);
      facts(connection, scope.deploymentId); // Replay the newly persisted fact before commit.
    }).immediate(); } finally { connection.close(); }
  };
  const bindSelectedGate: PiLaunchLifecycle["bindSelectedGate"] = (supervisor, child) => {
    let binding!: SelectedGateFact;
    updateAttempt((connection, history) => {
      if (history.length !== 2 || !fingerprint(supervisor) || !fingerprint(child)
        || digest(readProcessFingerprint(supervisor.pid)) !== digest(supervisor) || digest(readProcessFingerprint(child.pid)) !== digest(child)) fail();
      binding = { version: 2, route: "selected-pre-dispatch/v1", state: "bound", attempt: digest(history[1]), supervisor: { ...supervisor }, child: { ...child } };
      insert(connection, scope.deploymentId, 2, binding);
    });
    return Object.freeze({ settled: () => updateAttempt((connection, history) => {
      if (history.length !== 3 || digest(history[2]) !== digest(binding)) fail();
      // This is a conflict check, never a proof producer. The trusted adapter
      // calls only on the original native receipt + PTY wait, before dispatch.
      for (const pid of [binding.child.pid, binding.supervisor.pid]) {
        try { lstatSync(`/proc/${pid}`); fail(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail(); }
      }
      insert(connection, scope.deploymentId, 3, { version: 2, state: "settled", binding: digest(binding) });
    }) });
  };
  return Object.freeze({ attempting: () => seal("attempting"), noStart: () => seal("no-start"), bindSelectedGate });
}
const terminal = (status: unknown): boolean => ["success", "partial", "failed", "crashed", "dead"].includes(String(status));
export interface TerminalDeploymentInspection {
  schemaVersion: "pa-terminal-deployment/v1";
  outcome: "eligible" | "reconciled" | "blocked";
  cause: "no-start" | "unknown";
  observationDigest?: string;
}
export interface TerminalSettlementInspection {
  schemaVersion: "pa-terminal-settlement/v1";
  outcome: TerminalDeploymentInspection["outcome"];
  cause: "settled-after-spawn" | "unknown";
  observationDigest?: string;
}
type ProofKind = "no-start" | "settled-after-spawn";
function observe(db: Database.Database, scope: TerminalDeploymentScope, kind: "no-start"): TerminalDeploymentInspection;
function observe(db: Database.Database, scope: TerminalDeploymentScope, kind: "settled-after-spawn"): TerminalSettlementInspection;
function observe(db: Database.Database, scope: TerminalDeploymentScope, kind: ProofKind): TerminalDeploymentInspection | TerminalSettlementInspection;
function observe(db: Database.Database, scope: TerminalDeploymentScope, kind: ProofKind): TerminalDeploymentInspection | TerminalSettlementInspection {
  const { start, current, events } = rows(db, scope.deploymentId); eligible(start, current, scope);
  if (!terminal(current.status) || current.pid != null || events.some(e => e.pid != null)
    || events.filter(e => ["completed", "crashed"].includes(String(e.event))).length !== 1) fail();
  const history = facts(db, scope.deploymentId);
  if (digest(start) !== history[0].start) fail();
  const noStart = kind === "no-start";
  if (noStart ? history.length !== 2 || history[1]?.state !== "no-start"
    : history.length !== 4 || history[3]?.state !== "settled" || !["failed", "crashed"].includes(String(current.status))) fail();
  const observationDigest = noStart ? digest({ scope, current, events, history }) : digest({ kind, scope, current, events, history });
  const stored = db.prepare("SELECT body FROM deployment_process_releases WHERE deployment_id = ?").get(scope.deploymentId) as { body: string } | undefined;
  if (stored) {
    if (stored.body.length > 4096) fail();
    const release = JSON.parse(stored.body) as Record<string, unknown>;
    if (JSON.stringify(release) !== stored.body || (noStart
      ? Object.keys(release).sort().join() !== "actor,observationDigest,reconciledAt,scope,version" || release.version !== 1
      : Object.keys(release).sort().join() !== "actor,kind,observationDigest,reconciledAt,scope,version" || release.version !== 2 || release.kind !== kind)
      || typeof release.reconciledAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(release.reconciledAt)
      || release.observationDigest !== observationDigest || digest(release.scope) !== digest(scope) || typeof release.actor !== "string" || !/^[a-f0-9]{64}$/.test(release.actor)) fail();
  }
  const outcome = stored ? "reconciled" : "eligible";
  return noStart ? { schemaVersion: "pa-terminal-deployment/v1", outcome, cause: "no-start", observationDigest }
    : { schemaVersion: "pa-terminal-settlement/v1", outcome, cause: "settled-after-spawn", observationDigest };
}
const blocked = (): TerminalDeploymentInspection => ({ schemaVersion: "pa-terminal-deployment/v1", outcome: "blocked", cause: "unknown" });
const settlementBlocked = (): TerminalSettlementInspection => ({ schemaVersion: "pa-terminal-settlement/v1", outcome: "blocked", cause: "unknown" });
/** Existing-only coherent inspection; older schemas and missing proof stay unknown. */
function inspect(scope: TerminalDeploymentScope, kind: ProofKind): TerminalDeploymentInspection | TerminalSettlementInspection {
  try { const db = openReadonlyRegistryDatabase(true); try { return db.transaction(() => observe(db, scope, kind))(); } finally { db.close(); } }
  catch { return kind === "no-start" ? blocked() : settlementBlocked(); }
}
export function inspectTerminalDeployment(scope: TerminalDeploymentScope): TerminalDeploymentInspection {
  return inspect(scope, "no-start") as TerminalDeploymentInspection;
}
export function inspectTerminalSettlement(scope: TerminalDeploymentScope): TerminalSettlementInspection {
  return inspect(scope, "settled-after-spawn") as TerminalSettlementInspection;
}
/** Trusted adapter only: caller authentication and native foreground consent must
 * be rechecked inside this transaction. No request-supplied actor/outcome/proof.
 * SQLite IMMEDIATE serializes against registry publication and competing applies.
 */
function reconcile(scope: TerminalDeploymentScope, expected: string, authenticate: () => string, kind: ProofKind): TerminalDeploymentInspection | TerminalSettlementInspection {
  const refuse = kind === "no-start" ? blocked : settlementBlocked;
  if (!hexDigest(expected)) return refuse();
  try {
    const db = openDurableRegistryDatabase();
    try { return db.transaction(() => {
      const actor = authenticate(); if (!/^[a-f0-9]{64}$/.test(actor)) fail();
      const observation = observe(db, scope, kind);
      if (observation.observationDigest !== expected) fail();
      if (observation.outcome === "reconciled") return observation;
      const release = { scope, observationDigest: expected, actor, reconciledAt: new Date().toISOString() };
      db.prepare("INSERT INTO deployment_process_releases (deployment_id, body) VALUES (?, ?)").run(scope.deploymentId,
        JSON.stringify(kind === "no-start" ? { version: 1, ...release } : { version: 2, kind, ...release }));
      return observe(db, scope, kind);
    }).immediate(); } finally { db.close(); }
  } catch { return refuse(); }
}
export function reconcileTerminalDeployment(scope: TerminalDeploymentScope, expected: string, authenticate: () => string): TerminalDeploymentInspection {
  return reconcile(scope, expected, authenticate, "no-start") as TerminalDeploymentInspection;
}
export function reconcileTerminalSettlement(scope: TerminalDeploymentScope, expected: string, authenticate: () => string): TerminalSettlementInspection {
  return reconcile(scope, expected, authenticate, "settled-after-spawn") as TerminalSettlementInspection;
}
/** Custody consumes durable owner proof, not an inspection result or terminal
 * label. Each use replays original history and rejects post-release drift. */
export function terminalDeploymentReleased(scope: TerminalDeploymentScope): boolean {
  try {
    const db = openReadonlyRegistryDatabase(true);
    try { return db.transaction(() => {
      const row = db.prepare("SELECT body FROM deployment_process_releases WHERE deployment_id = ?").get(scope.deploymentId) as { body: string } | undefined;
      if (!row) return false;
      const kind = canonicalFact(row.body).version === 1 ? "no-start" : "settled-after-spawn";
      return observe(db, scope, kind).outcome === "reconciled";
    })(); } finally { db.close(); }
  } catch { return false; }
}
