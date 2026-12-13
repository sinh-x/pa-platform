import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { appendRegistryEvent } from "../registry/index.js";
import { closeDb, getDb } from "../registry/db.js";
import { observeImplementIntent, reserveImplementIntent, type ImplementIntent } from "../registry/tracked-implement.js";
import { assertImplementStartTarget, inspectImplementHandback } from "../operations/tracked-implement-target.js";
import { observeTrackedImplement, requestTrackedImplement, type TrackedImplementAdapter, type WorkerObservation } from "../operations/tracked-implement.js";
import { TicketStore } from "../tickets/store.js";
import { statusVersion } from "../tickets/status-intent.js";
import { builderFixture, clearPaEnvironment, git, REPO_KEY, TICKET } from "./builder-session-fixture.js";

clearPaEnvironment();
const parent = "d-123abc";
const branch = "feature/PAP-1-fixture";
function setup() {
  const f = builderFixture();
  const intent: ImplementIntent = { parent, runtime: "pi", request: "req-1", project: REPO_KEY, ticket: TICKET, phase: "P0", ticketVersion: "a".repeat(64),
    checkout: f.checkout, branch, startSha: git(["rev-parse", "HEAD"], f.checkout), assignmentDigest: "c".repeat(64) };
  const start = { timestamp: new Date().toISOString(), deployment_id: parent, ticket_id: TICKET, event: "started" as const, team: "builder", mode: "manager", runtime: "pi" as const, binary: "ppa" as const,
    note: "ppa-run/v1 track-only", repo_root: f.repo, worktree_root: f.checkout, repo: f.checkout };
  return { f, intent, start, cleanup() { closeDb(); f.cleanup(); } };
}

test("missing registry, wrong role, changed assignment and changed parent never yield a launch receipt", () => {
  const { f, intent, start, cleanup } = setup();
  try {
    assert.throws(() => reserveImplementIntent(intent));
    assert.throws(() => observeImplementIntent(intent));
    assert.equal(existsSync(process.env.PA_REGISTRY_DB!), false);
    appendRegistryEvent({ ...start, deployment_id: "d-aa0000", mode: "implement" });
    assert.throws(() => reserveImplementIntent({ ...intent, parent: "d-aa0000" }), /manager-mismatch/);
    appendRegistryEvent(start);
    assert.equal(observeImplementIntent(intent), undefined);
    const first = reserveImplementIntent(intent);
    assert.ok(first.inserted);
    closeDb(); // nobody received the response; reopen and reconcile the original
    assert.deepEqual(observeImplementIntent(intent), first.receipt);
    assert.deepEqual(reserveImplementIntent(intent), { inserted: false, receipt: first.receipt });
    appendRegistryEvent({ ...start, deployment_id: "d-bbbbbb" });
    for (const delta of [{ phase: "P1" }, { request: "req-2" }, { startSha: "d".repeat(40) }, { ticketVersion: "b".repeat(64) }, { assignmentDigest: "e".repeat(64) }, { parent: "d-bbbbbb" }]) {
      assert.throws(() => reserveImplementIntent({ ...intent, ...delta }), /assignment-mismatch/);
    }
    assert.throws(() => reserveImplementIntent({ ...intent, request: "next", phase: "P1" }), /target-unreconciled/);
    assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM tracked_implement_intents").get() as { n: number }).n, 1);
    assert.equal(git(["status", "--porcelain"], f.checkout), "");
  } finally { cleanup(); }
});

test("two separate Manager deliveries released together get one initial insert and the same child", { timeout: 15000 }, async () => {
  const { f, intent, start, cleanup } = setup();
  const source = new URL("../registry/tracked-implement.js", import.meta.url);
  // The test runner may execute TypeScript or the built JS. Use an actual
  // process boundary: no in-memory lock or common DB connection can help.
  if (import.meta.url.endsWith(".ts")) source.pathname = source.pathname.replace(/\.js$/, ".ts");
  const script = join(f.dir, "delivery.mjs");
  writeFileSync(script, `import {reserveImplementIntent} from ${JSON.stringify(source.href)}; process.once('message', i => { process.send(reserveImplementIntent(i)); process.disconnect(); }); process.send('ready');`);
  const children: ReturnType<typeof fork>[] = [];
  try {
    appendRegistryEvent(start);
    const gates = Array.from({ length: 2 }, () => {
      const child = fork(script, [], { execArgv: import.meta.url.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      children.push(child);
      return once(child, "message");
    });
    await Promise.all(gates);
    const replies = children.map(c => once(c, "message"));
    for (const child of children) child.send(intent);
    const results = (await Promise.all(replies)).map(([r]) => r as ReturnType<typeof reserveImplementIntent>);
    assert.deepEqual(results.map(r => r.inserted).sort(), [false, true]);
    assert.deepEqual(results[0]!.receipt, results[1]!.receipt);
  } finally { for (const child of children) child.kill(); cleanup(); }
});

test("qualified-port contract: preserve the original child after lost reply, relay its question, never substitute runtimes", async () => {
  const { f, intent, start, cleanup } = setup();
  try {
    const ticket = new TicketStore().create({ project: REPO_KEY, title: "Implement fixture", summary: "fixture", description: "edit change.txt", status: "pending-implementation", priority: "medium", type: "feature", estimate: "S", assignee: "sinh", from: "", to: "", tags: [], blockedBy: [], comments: [], doc_refs: [] });
    const a = { ...intent, ticket: ticket.id, objective: "Update the fixture", allowedPaths: ["change.txt"], requiredChecks: ["unit"], dependencies: [], ticketVersion: statusVersion(ticket) };
    git(["switch", "-c", branch], f.checkout);
    process.env.PA_DEPLOYMENT_ID = parent;
    appendRegistryEvent({ ...start, ticket_id: ticket.id });
    appendRegistryEvent({ deployment_id: parent, team: "builder", event: "pid", timestamp: start.timestamp, pid: process.pid });
    let launches = 0;
    let state: WorkerObservation = { state: "started" };
    const adapter: TrackedImplementAdapter = { runtime: "pi", admit() {}, async launch() { launches++; throw new Error("lost reply"); }, observe() { return state; } };
    assert.deepEqual(observeTrackedImplement(a, adapter), { state: "uncertain" });
    await assert.rejects(requestTrackedImplement(a), /unsupported-background-adapter/);
    await assert.rejects(requestTrackedImplement(a, { ...adapter, runtime: "claudecode" }), /unsupported-background-adapter/);
    await assert.rejects(requestTrackedImplement({ ...a, ticketVersion: "b".repeat(64) }, adapter), /ticket-mismatch/);
    assert.equal(launches, 0);
    const first = await requestTrackedImplement(a, adapter);
    assert.equal(first.state, "uncertain");
    closeDb();
    assert.deepEqual(await requestTrackedImplement(a, adapter), { ...first, state: "started" });
    state = { state: "waiting-for-input", question: "Which fixture should change?" };
    assert.deepEqual(observeTrackedImplement(a, adapter), { ...first, ...state });
    // A changed HEAD and a stale check belong in the Manager's evidence, not
    // in a generic uncertain result. Observation must not dispatch again.
    git(["commit", "--allow-empty", "-m", "advance checkout"], f.checkout);
    const head = git(["rev-parse", "HEAD"], f.checkout);
    state = { state: "returned", handback: { ...first, baseSha: intent.startSha, endSha: intent.startSha,
      checks: [{ name: "unit", sha: head, result: "passed" }], residual: ["repeat unit on the candidate"] } };
    const seen = observeTrackedImplement(a, adapter);
    assert.equal(seen.state, "returned");
    assert.ok("handback" in seen && seen.handback);
    assert.equal(seen.handback.observedHead, head);
    assert.deepEqual(seen.handback.staleChecks, ["unit"]);
    assert.deepEqual(seen.handback.residual, state.handback.residual);
    assert.equal(launches, 1);
  } finally { delete process.env.PA_DEPLOYMENT_ID; cleanup(); }
});

test("verify actual checkout and handback; do not repair wrong, dirty or stale targets", () => {
  const { f, intent, cleanup } = setup();
  try {
    assert.throws(() => assertImplementStartTarget(f.repo, intent), /wrong-target/); // detached ticket checkout
    git(["switch", "-c", branch], f.checkout);
    assertImplementStartTarget(f.repo, intent);
    assert.throws(() => assertImplementStartTarget(f.repo, { ...intent, startSha: "a".repeat(40) }), /wrong-target/);
    writeFileSync(join(f.checkout, "change.txt"), "candidate");
    assert.throws(() => assertImplementStartTarget(f.repo, intent), /dirty-target/);
    git(["add", "change.txt"], f.checkout); git(["commit", "-m", "phase work"], f.checkout);
    const sha = git(["rev-parse", "HEAD"], f.checkout);
    const receipt = { parent, child: "d-abc000", phase: intent.phase, request: intent.request };
    const report = { ...receipt, baseSha: intent.startSha, endSha: sha, checks: [{ name: "unit", sha, result: "passed" as const }], residual: [] };
    const inspect = (input = report, paths = ["change.txt"]) => inspectImplementHandback(f.repo, intent, receipt, paths, ["unit"], input);
    assert.deepEqual(inspect().changedPaths, ["change.txt"]);
    assert.equal(inspect().allChecksReportedPassed, true);
    assert.throws(() => inspect({ ...report, child: "d-aaaaaa" }), /handback-identity-mismatch/);
    const older = inspect({ ...report, endSha: intent.startSha });
    assert.equal(older.observedHead, sha);
    assert.equal(older.endSha, intent.startSha);
    assert.deepEqual(older.staleChecks, ["unit"]);
    assert.equal(older.allChecksReportedPassed, false);
    assert.deepEqual(inspect({ ...report, checks: [] }).missingChecks, ["unit"]);
    assert.deepEqual(inspect(report, ["README.md"]).outsideAssignment, ["change.txt"]);
    assert.equal(inspect({ ...report, endSha: "a".repeat(40) }).changedPaths, null);
    assert.equal(inspectImplementHandback(f.repo, intent, receipt, ["change.txt"], ["unit"], { ...report, checks: [{ name: "unit", sha, result: "failed" }] }).allChecksReportedPassed, false);
  } finally { cleanup(); }
});
