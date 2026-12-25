import type Database from "better-sqlite3";
import { parseInventory } from "./agy-inventory.js";
import { agyIntent, selectAgyModel } from "./agy-model.js";
import { plan, present, same, type Scope } from "./agy-assignment.js";
import { startTarget, verifyPhase, type Link, type PhaseEvidence } from "./agy-phase.js";
import { classify, proveEffects, type FinalProof, type Job, type Outcome, type Readbacks, type Stage } from "./agy-result.js";
import { requireProof } from "./task-history.js";

export interface Launch {
  scope: Scope;
  account: string;
  binary: string;
  release: string;
  permissions: string;
  inventory: string;
  model: string;
  effort: string;
  selected: { model: string; level: string };
  job: string;
  root: string;
  lease: string;
}

export interface Registration {
  child: string;
  pid: number;
  process: string;
  checkout: string;
  branch: string;
  start: string;
  parent: string;
  runtime: Scope["assignment"]["child"];
  intent: string;
  job: string;
  key: string;
  args: string[];
  pane?: { name: string; foreground: number[] };
}

interface Claim {
  launch: Launch;
  key: string;
  registration?: Registration;
  released?: boolean;
  stage?: Stage;
}
interface Terminal { outcome: Outcome; questions: string[]; commit?: string }

// A single trusted host owns the private database and authenticated
// adapters. No method accepts an identity or success proof from the child.
// Undefined means missing evidence. Throw on uncertain owner access.
export interface Host {
  current(intent: string): Launch;
  acknowledged(intent: string): Registration | undefined;
  registered(intent: string): Registration[];
  announce(intent: string, notice: string): void;
  running(intent: string): Registration | undefined;
  exit(intent: string): (FinalProof & { registration: Registration }) | undefined;
  read(job: Job): Omit<Readbacks, "phase"> & { phaseEvidence?: PhaseEvidence };
}

function verify(launch: Launch) {
  const { scope, binary, account, release, permissions, root, lease, job } = launch;
  present(binary, account, release, permissions, root, lease, job);
  const { args, notice } = plan(scope);
  const a = scope.assignment;
  let native: string[] | undefined;
  if (a.child === "agy") {
    requireProof(launch.inventory.length <= 65536);
    const ids = parseInventory(launch.inventory);
    const intent = agyIntent(launch, undefined, undefined, { local: {}, external: {} });
    requireProof(ids && intent);
    const selection = selectAgyModel(intent, ids);
    requireProof(selection);
    same(selection, launch.selected);
    native = ["--model", selection.model, a.route === "background" ? "-p" : "-i"];
  }
  return { key: startTarget(a), args, notice, native };
}

function identity(claim: Claim) {
  const { launch, key, registration } = claim;
  requireProof(registration);
  const { intent, attempt, digest, route } = launch.scope.assignment;
  const link: Link = { intent, attempt, digest, key, child: registration.child, job: launch.job };
  const job: Job = { ...link, root: launch.root, mode: route === "background" ? "print" : "interactive" };
  return { link, job };
}

// Only in an isolated, already opened owner store. Unique indexes cover
// different connections and runtimes. A lost reply never rolls back a
// committed transition. No elapsed-time or PID-based release path.
export function supervisor(db: Database.Database, host: Host) {
  db.pragma("synchronous = FULL");
  db.exec("CREATE TABLE IF NOT EXISTS agy_claims (" +
    "intent TEXT PRIMARY KEY, attempt TEXT UNIQUE, target TEXT, job TEXT UNIQUE, child TEXT UNIQUE, value TEXT NOT NULL, terminal TEXT);" +
    "CREATE UNIQUE INDEX IF NOT EXISTS agy_active ON agy_claims(target) WHERE terminal IS NULL");
  function read(intent: string) {
    const row = db.prepare("SELECT value, terminal FROM agy_claims WHERE intent=?").get(intent) as
      { value: string; terminal: string | null } | undefined;
    requireProof(row);
    const claim: Claim = JSON.parse(row.value);
    const terminal: Terminal | undefined = row.terminal ? JSON.parse(row.terminal) : undefined;
    return { claim, terminal };
  }
  function save(claim: Claim, terminal?: Terminal) {
    const result = db.prepare("UPDATE agy_claims SET value=?, child=?, terminal=? WHERE intent=? AND terminal IS NULL")
      .run(JSON.stringify(claim), claim.registration?.child ?? null, terminal ? JSON.stringify(terminal) : null,
        claim.launch.scope.assignment.intent);
    requireProof(result.changes === 1);
  }
  function fresh(intent: string) {
    const { claim, terminal } = read(intent);
    requireProof(!terminal && !claim.released);
    same(host.current(intent), claim.launch);
    const verified = verify(claim.launch);
    same(verified.key, claim.key);
    const rows = host.registered(intent);
    requireProof(rows.length === 1);
    const registration = rows[0];
    const a = claim.launch.scope.assignment;
    present(registration.process);
    requireProof(/^d-[0-9a-f]{6}$/.test(registration.child) && registration.child !== a.parent &&
      Number.isSafeInteger(registration.pid) && registration.pid > 0 && registration.intent === intent &&
      registration.job === claim.launch.job && registration.key === claim.key && registration.runtime === a.child);
    same(registration.args, verified.args);
    requireProof(registration.checkout === a.checkout && registration.branch === a.branch &&
      registration.start === a.start && registration.parent === a.parent);
    if (a.route === "pane") requireProof(registration.pane && registration.pane.name === claim.launch.scope.direction!.pane &&
      registration.pane.foreground.includes(registration.pid));
    else requireProof(!registration.pane);
    same(host.running(intent), registration);
    return { claim, verified, registration };
  }
  function results(claim: Claim) {
    const { job, link } = identity(claim);
    const evidence = host.read(job);
    let commit: string | undefined;
    const owner: Readbacks = {
      ...evidence,
      phase() {
        if (evidence.phaseEvidence) commit = verifyPhase(claim.launch.scope.assignment, link, evidence.phaseEvidence);
        return commit;
      },
    };
    return { job, owner, candidate: () => commit };
  }
  return {
    read,
    reserve: db.transaction((issued: Launch) => {
      const intent = issued.scope.assignment.intent;
      const launch = host.current(intent);
      same(launch, issued);
      same(JSON.parse(JSON.stringify(launch)), launch);
      const a = launch.scope.assignment;
      same(a.intent, intent);
      const { key } = verify(launch);
      const attempt = JSON.stringify([a.parent, a.ticket, a.phase, a.attempt]);
      db.prepare("INSERT INTO agy_claims (intent, attempt, target, job, value) VALUES (?,?,?,?,?)")
        .run(intent, attempt, key, launch.job, JSON.stringify({ launch, key }));
      return key;
    }).immediate,
    register: db.transaction((intent: string) => {
      const { claim, registration } = fresh(intent);
      requireProof(!claim.registration);
      claim.registration = registration;
      save(claim);
      return identity(claim);
    }).immediate,
    takeover: db.transaction((intent: string) => {
      const { claim, registration, verified } = fresh(intent);
      same(claim.registration, registration);
      same(host.acknowledged(intent), registration);
      host.announce(intent, verified.notice);
      // No release on a changed binding during notice delivery.
      same(fresh(intent).registration, registration);
      claim.released = true;
      save(claim);
      return { ...identity(claim), native: verified.native };
    }).immediate,
    stage: db.transaction((intent: string, stage: Stage) => {
      const { claim, terminal } = read(intent);
      requireProof(!terminal && claim.released && ["success", "partial", "failed"].includes(stage));
      same(host.running(intent), claim.registration);
      if (claim.stage) same(claim.stage, stage);
      claim.stage = stage;
      save(claim);
    }).immediate,
    settle: db.transaction((intent: string): Terminal | undefined => {
      const { claim, terminal } = read(intent);
      if (terminal) return terminal;
      const proof = host.exit(intent);
      if (!proof || !claim.registration || host.running(intent)) return;
      same(proof.registration, claim.registration);
      same(proof.job, identity(claim).job);
      if (!claim.released && proof.exit !== "abandoned") return;
      if (proof.exit !== "clean") {
        requireProof(["signal", "error", "abandoned"].includes(proof.exit));
        const crash: Terminal = { outcome: "crashed", questions: [] };
        save(claim, crash);
        return crash;
      }
      const { job, owner, candidate } = results(claim);
      const result = classify(job, claim.launch.scope.assignment.declaration, claim.stage, proof, owner);
      const end = result.outcome === "success" ? { ...result, commit: candidate() } : result;
      save(claim, end);
      return end;
    }).immediate,
    // The owner publishes through the original intent only. On a lost
    // acknowledgement the caller can read this same pending handback.
    handback(intent: string) {
      const { claim, terminal } = read(intent);
      if (!terminal?.questions.length) return;
      const { parent, phase, attempt } = claim.launch.scope.assignment;
      return { intent, parent, phase, attempt, child: claim.registration!.child, questions: terminal.questions };
    },
    credit(intent: string, expected: Scope) {
      const { claim, terminal } = read(intent);
      same(claim.launch.scope, expected);
      requireProof(terminal?.outcome === "success" && terminal.commit);
      const { job, owner, candidate } = results(claim);
      const a = claim.launch.scope.assignment;
      requireProof(proveEffects(job, a.declaration, owner, 0));
      same(candidate(), terminal.commit);
      return { obligation: a.obligation, commit: terminal.commit };
    },
  };
}
