import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { taskJournal, type NativeSource } from "../deploy/task-journal.js";
import { MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES } from "../deploy/task-snapshot.js";
import { advance, type TaskChange, type TaskRequest } from "../deploy/task-history.js";
import { launchTasks, taskPublication } from "../tracked-hooks/tasks.js";

import { emitTrackedStart } from "../deploy/events.js";
import { readProcessFingerprint } from "../deploy/repository-admission.js";
import { closeDb } from "../registry/db.js";
import { launchMembership } from "../tracked-hooks/membership.js";
import { saveStart } from "../tracked-hooks/start.js";

const add = { action: "add", text: "same" } as const;
const first = { operation: "first", predecessor: null, change: add };
const noop = () => {};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "task-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const journal = taskJournal(root, "d-test", "X", noop);
  function current() {
    const view = journal.read();
    assert.equal(view.state, "current");
    return view;
  }
  let counter = 0;
  function request(change: TaskChange): TaskRequest {
    const prior = journal.read();
    return { operation: "op-" + ++counter, predecessor: prior.state === "current" ? prior.token : null, change };
  }
  function commit(change: TaskChange) {
    const input = request(change);
    const result = journal.apply(input);
    assert.equal(result.state, "committed");
    assert.deepEqual(journal.apply(input), { ...result, state: "replay" });
    assert.equal(current().token, result.token);
    return input;
  }
  function reject(change: TaskChange) {
    const before = current();
    assert.equal(journal.apply(request(change)).state, "rejected");
    assert.deepEqual(current(), before);
  }
  return { ...journal, root, current, request, commit, reject };
}

test("V3 a task edit crossing the delivery limit preserves the last readable revision", t => {
  const x = fixture(t);
  // Use a large owner seed so the crossing change itself fits in one client message.
  const text = "é".repeat((MAX_DEPLOYMENT_TASK_SNAPSHOT_BYTES - 2048) / 2);
  assert.equal(x.submit("seed", { action: "add", text }).state, "committed");
  const prior = x.current();
  const change = { action: "add", text: "🙂".repeat(1024) } as const;
  assert.deepEqual(x.submit("too-big", change), { state: "rejected", oversized: true });
  assert.equal(x.current().token, prior.token);
  assert.equal(x.current().snapshot.nextId, 2);
  assert.equal(x.submit("smaller", add).state, "committed");
  assert.equal(x.current().snapshot.nextId, 3);
});

test("V3 owner resolves a repeated tool intent against its original predecessor", t => {
  const x = fixture(t);
  const first = x.submit("a", add);
  assert.equal(first.state, "committed");
  assert.equal(x.submit("b", add).state, "committed");
  assert.deepEqual(x.submit("a", add), { ...first, state: "replay" });
  assert.equal(x.submit("a", { action: "add", text: "changed" }).state, "conflict");
  assert.equal(x.current().snapshot.nextId, 3);
});

test("V3 empty startup, identical additions, 3/8 to 4/8, delayed and foreign frames", t => {
  const x = fixture(t);
  assert.equal(x.read().state, "unavailable");
  x.commit({ action: "initialize" });
  assert.equal(x.current().snapshot.tasks.length, 0);
  for (let i = 0; i < 8; i++) x.commit(add);
  for (const id of [1, 2, 3]) x.commit({ action: "complete", id });
  x.commit({ action: "start", id: 7 });
  const prior = x.current().snapshot;
  assert.equal(prior.tasks.filter(t => t.status === "completed").length, 3);
  const publish = taskPublication(x.read);
  const delayed = publish();
  const done = x.commit({ action: "complete", id: 7 });
  assert.equal(delayed().state, "unavailable");
  assert.equal(x.apply({ ...done, change: add }).state, "conflict");
  assert.equal(x.apply({ ...done, operation: "older" }).state, "conflict");
  assert.equal(x.apply({ operation: "late", predecessor: null, change: { action: "initialize" } }).state, "replay");
  const latest = x.current().snapshot;
  assert.equal(latest.tasks.filter(t => t.status === "completed").length, 4);
  assert.equal(latest.tasks[6].startedAt, prior.tasks[6].startedAt);
  const old = publish();
  assert.deepEqual(publish()(), x.current());
  assert.equal(old().state, "unavailable");
  const foreign = taskJournal(x.root, "d-test", "Y", noop);
  assert.equal(foreign.read().state, "unavailable");
  assert.equal(foreign.apply(first).state, "unavailable");
  let attached = true;
  const selection = taskPublication(taskJournal(x.root, "d-test", "X", () => assert.ok(attached)).read)();
  attached = false;
  assert.equal(selection().state, "unavailable");
  assert.deepEqual(x.current().snapshot, latest);
});

test("V2 only a verified absence can survive publication as waiting", t => {
  const x = fixture(t);
  assert.deepEqual(x.readState(), { state: "absent" });
  assert.deepEqual(readdirSync(x.root), []);
  const waiting = taskPublication(x.readState)();
  const interrupted = taskJournal(x.root, "d-test", "X", noop, step => {
    if (step === "intent:rename") throw Error();
  });
  assert.equal(interrupted.apply(first).state, "unavailable");
  assert.deepEqual(x.readState(), { state: "unconfirmed" });
  assert.deepEqual(waiting(), { state: "unavailable" });
  assert.deepEqual(readdirSync(x.root), ["tasks-v2-intent"]);
  assert.equal(x.apply(first).state, "committed");
  assert.equal(x.submit("late-startup", { action: "initialize" }).state, "replay");
  const start = x.commit({ action: "start", id: 1 });
  const current = x.current();
  assert.equal(x.submit("later-startup", { action: "initialize" }).state, "replay");
  assert.equal(x.apply(start).state, "replay");
  assert.deepEqual(x.current(), current);
  assert.equal(current.snapshot.tasks.length, 1);
  assert.ok(current.snapshot.tasks[0].startedAt);
  rmSync(join(x.root, "tasks-v2-current"));
  assert.deepEqual(x.readState(), { state: "unavailable" });
});

test("V2 the first reserved native edit is unconfirmed without a saved snapshot", t => {
  const x = fixture(t);
  assert.equal(x.reserveNative(first), "reserved");
  assert.deepEqual(x.readState(), { state: "unconfirmed" });
  assert.deepEqual(readdirSync(x.root), ["tasks-v2-native"]);
  const source: NativeSource = {
    stamp: () => ({ generation: "X", sequence: 1, source: "fixture", operation: first.operation }),
    matches: s => s.tasks[0]?.text === add.text,
  };
  const result = x.apply(first, source);
  assert.equal(result.state, "committed");
  assert.deepEqual(x.apply(first, source), { ...result, state: "replay" });
  assert.equal(x.current().snapshot.tasks.length, 1);
});

test("a contradictory native result cannot replace a proven difference", t => {
  const x = fixture(t);
  x.commit(add);
  const edit = x.request({ action: "start", id: 1 });
  const source: NativeSource = {
    stamp: () => ({ generation: "X", sequence: 1, source: "fixture", operation: edit.operation }),
    matches: () => false,
  };
  assert.equal(x.apply(edit, source).state, "divergence");
  const saved = x.read();
  source.matches = s => s.tasks[0]?.status === "in_progress";
  assert.equal(x.apply(edit, source).state, "unavailable");
  assert.deepEqual(x.read(), saved);
  source.matches = s => s.tasks[0]?.status === "pending";
  assert.equal(x.reconcile(edit, source).state, "replay");
  assert.equal(x.current().snapshot.tasks[0]?.startedAt, undefined);
});

test("V3 edit, unlink, retire, terminal and uncertain history", t => {
  const x = fixture(t);
  const original = x.commit(add);
  x.commit({ ...add, estimateSeconds: 15 });
  x.commit({ action: "update", id: 1, dependencies: [2] });
  x.reject({ action: "delete", id: 2 });
  x.commit({ action: "update", id: 1, dependencies: [], text: "edited" });
  x.commit({ action: "reorder", id: 2, beforeId: 1 });
  x.commit({ action: "delete", id: 2 });
  assert.equal(x.apply(original).state, "replay");
  assert.equal(x.current().snapshot.nextId, 3);
  x.commit({ ...add, parentId: 1 });
  x.reject({ action: "delete", id: 1 });
  x.commit({ action: "start", id: 1 });
  x.reject({ action: "delete", id: 1 });
  x.commit({ action: "start", id: 3 });
  x.reject({ action: "cancel", id: 1 });
  x.commit({ action: "complete", id: 3 });
  x.reject({ action: "delete", id: 3 });
  x.commit({ action: "cancel", id: 1 });
  x.reject({ action: "delete", id: 1 });
  x.commit(add);
  x.commit({ action: "cancel", id: 4 });
  x.reject({ action: "delete", id: 4 });
  x.commit(add);
  const snapshot = x.current().snapshot;
  assert.throws(() => advance("d-test", { snapshot, planning: [], retired: [] },
    { action: "delete", id: 5 }, snapshot.updatedAt));
  x.commit({ action: "external", id: 5, status: "in_progress" });
  x.commit({ action: "external", id: 5, status: "pending" });
  x.reject({ action: "delete", id: 5 });
  x.reject({ action: "delete", id: 5, cascade: true } as TaskChange);
});

test("V3 mixed, foreign, missing and protected native evidence freezes until stable reconciliation", t => {
  const x = fixture(t);
  x.commit(add);
  const request = x.request({ action: "start", id: 1 });
  let stamp = { generation: "Y", sequence: 1, operation: request.operation, source: "a" };
  const source: NativeSource = { stamp: () => stamp, matches: () => true };
  assert.equal(x.apply(request, source).state, "unavailable");
  stamp.generation = "X";
  source.matches = () => { stamp.sequence++; return true; };
  assert.equal(x.apply(request, source).state, "unavailable");
  const stale = x.read();
  assert.equal(stale.state, "stale");
  assert.equal(stale.reason, "native-unconfirmed");
  assert.equal(stale.frozenAt, stale.snapshot.updatedAt);
  stamp.sequence = 1;
  source.matches = s => s.tasks[0].status === "in_progress";
  assert.equal(x.apply(request, source).state, "committed");
  const deletion = x.request({ action: "delete", id: 1 });
  stamp = { ...stamp, sequence: 2, operation: deletion.operation };
  assert.equal(x.apply(deletion, source).state, "unavailable");
  source.matches = s => s.tasks.length === 0;
  assert.equal(x.apply(deletion, source).state, "divergence");
  assert.equal(x.reconcile(deletion, source).state, "divergence");
  const mismatch = x.read();
  assert.equal(mismatch.state, "stale");
  assert.equal(mismatch.reason, "divergence");
  assert.equal(mismatch.frozenAt, mismatch.snapshot.updatedAt);
  source.matches = s => s.tasks.length === 1;
  assert.equal(x.reconcile(deletion, source).state, "replay");
  assert.equal(x.current().snapshot.tasks[0].status, "in_progress");
  const restored = x.current();
  assert.equal(x.reconcile(deletion, source).state, "replay");
  assert.equal(x.apply(deletion, source).state, "conflict");
  assert.deepEqual(x.current(), restored);
  const next = x.request({ action: "complete", id: 1 });
  stamp = { ...stamp, sequence: 3, operation: next.operation };
  source.matches = s => s.tasks[0].status === "completed";
  assert.equal(x.apply(next, source).state, "committed");
  assert.equal(x.current().snapshot.tasks[0].status, "completed");
});

test("V3 injected failures preserve evidence and exactly one successor", t => {
  for (const point of ["locked", "intent:rename", "intent:verified", "pending:rename", "pending:verified",
    "revision-2:rename", "revision-2:verified", "current:rename", "current:verified", "ack", "reader"]) {
    const x = fixture(t);
    x.commit(add);
    const prior = x.current();
    const request = x.request(add);
    const broken = taskJournal(x.root, "d-test", "X", noop, step => { if (point === step) throw Error(); });
    assert.equal((point === "reader" ? broken.read() : broken.apply(request)).state, "unavailable");
    const interrupted = x.read();
    assert.notEqual(interrupted.state, "unavailable");
    const result = x.apply(request);
    assert.ok(result.state === "committed" || result.state === "replay");
    assert.equal(x.current().snapshot.nextId, 3);
    assert.equal(x.apply(request).state, "replay");
    const record = JSON.parse(readFileSync(join(x.root, "tasks-v2-revision-2"), "utf8"));
    assert.equal(record.request.predecessor, prior.token);
    t.diagnostic(JSON.stringify({ point, operation: request.operation, predecessor: prior.token,
      successor: result.token, interrupted: interrupted.state, recovered: result.state }));
  }
});

test("V3 missing pointer, symlink and corrupt body fail closed", t => {
  for (const file of ["current", "revision-1", "symlink"]) {
    const x = fixture(t);
    x.commit(add);
    if (file === "current") rmSync(join(x.root, "tasks-v2-current"));
    else if (file === "symlink") symlinkSync("tasks-v2-current", join(x.root, "tasks-v2-pending"));
    else writeFileSync(join(x.root, "tasks-v2-" + file), "{}");
    assert.equal(x.read().state, "unavailable");
    assert.equal(x.apply(first).state, "unavailable");
  }
});

test("V3 a long history is hashed again on every read and a proven prefix never hides a change", t => {
  const x = fixture(t);
  x.commit(add);
  for (let i = 0; i < 150; i++) x.commit({ action: "update", id: 1, text: "text " + i });
  const healthy = x.current();
  assert.equal(healthy.revision, 151);
  // The same bytes prove nothing for another launch or deployment.
  assert.equal(taskJournal(x.root, "d-test", "Y", noop).read().state, "unavailable");
  assert.equal(taskJournal(x.root, "d-other", "X", noop).read().state, "unavailable");
  for (const revision of [1, 75, 151]) {
    const file = join(x.root, "tasks-v2-revision-" + revision);
    const bytes = readFileSync(file, "utf8");
    const { request } = JSON.parse(bytes);
    const changed = bytes.replaceAll(JSON.stringify(request.change.text), JSON.stringify(request.change.text + "!"));
    for (const bad of [changed, bytes + " ", bytes.slice(0, -1)]) {
      assert.notEqual(bad, bytes);
      writeFileSync(file, bad);
      assert.equal(x.read().state, "unavailable");
      assert.equal(x.apply(first).state, "unavailable");
    }
    writeFileSync(file, bytes);
    assert.deepEqual(x.current(), healthy);
  }
  x.commit({ action: "update", id: 1, text: "healthy successor" });
  assert.equal(x.current().revision, 152);
});

function writer(root: string, request: TaskRequest, pause: string) {
  const module = new URL("../../dist/deploy/task-journal.js", import.meta.url);
  return spawn(process.execPath, ["--input-type=module", "-e", `
    import { taskJournal } from "${module.href}";
    const journal = taskJournal(process.argv[1], "d-test", "X", () => {}, step => {
      if (step === process.argv[3]) {
        process.send("locked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
      }
    });
    process.send(journal.apply(JSON.parse(process.argv[2])).state);
  `, root, JSON.stringify(request), pause], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
}

test("V3 real kernel exclusion, SIGKILL recovery and delete versus start in both orders", { timeout: 20000 }, async t => {
  for (const action of ["start", "delete"] as const) {
    const x = fixture(t);
    x.commit(add);
    const winner = x.request({ action, id: 1 });
    const loser = x.request({ action: action === "start" ? "delete" : "start", id: 1 });
    const child = writer(x.root, winner, "pending:verified");
    t.after(() => { if (!child.signalCode) child.kill("SIGKILL"); });
    assert.equal((await once(child, "message"))[0], "locked");
    assert.equal(x.apply(loser).state, "unavailable");
    assert.equal(x.read().state, "unavailable");
    child.kill("SIGKILL");
    await once(child, "exit");
    assert.equal(x.read().state, "stale");
    assert.equal(x.apply(loser).state, "conflict");
    assert.equal(x.apply(winner).state, "replay");
    assert.equal(x.current().snapshot.tasks.length, action === "start" ? 1 : 0);
    x.commit(add);
  }
});

test("V3 real F1 receipt, display separation, X to Y to X, revocation and v1 isolation", t => {
  const { root } = fixture(t);
  const original = process.env;
  process.env = { ...original, PA_AI_USAGE_HOME: root, PA_PLATFORM_CONFIG: root, PA_REGISTRY_DB: join(root, "registry.db") };
  t.after(() => { closeDb(); process.env = original; });
  const deploymentId = "d-abcdef";
  const launch = { deploymentId, team: "demo", binary: "ppa", args: [], cwd: process.cwd(), runtimeName: "pi",
    generation: "X", startedAt: new Date().toISOString(), deployDir: root, identityFile: "generation" };
  const primer = "deployments/" + deploymentId + "/primer.md";
  for (const name of ["generation", "primer.md", "deployment-tasks.json"]) {
    writeFileSync(join(root, name), "X\n", { mode: 0o600 });
  }
  saveStart(launch, () => emitTrackedStart({ deploymentId, runtime: "pi", binary: "ppa", team: launch.team,
    repo: launch.cwd, startedAt: launch.startedAt, primer, note: "ppa-run/v1 track-only" }));
  const runtime = readProcessFingerprint(process.pid)!;
  const tool = {}, display = {};
  let generation = "X";
  const membership = launchMembership("X", launch.cwd, runtime, channel => ({
    generation, channel, runtime, process: runtime, checkout: launch.cwd, role: channel === tool ? "tasks" : "display",
  }));
  assert.equal(launchTasks(launch, membership, display, "tasks"), undefined);
  const x = launchTasks(launch, membership, tool, "tasks")!;
  const screen = launchTasks(launch, membership, display, "display")!;
  assert.equal(screen.apply(first).state, "unavailable");
  assert.equal(x.apply(first).state, "committed");
  const old = screen.publication();
  generation = "Y";
  assert.equal(screen.read().state, "unavailable");
  assert.equal(x.apply(first).state, "unavailable");
  screen.dispose();
  generation = "X";
  const back = launchTasks(launch, membership, display, "display")!;
  assert.equal(old().state, "unavailable");
  assert.equal(back.read().state, "current");
  writeFileSync(join(root, "primer.md"), "changed");
  assert.equal(back.read().state, "unavailable");
  assert.equal(x.apply(first).state, "unavailable");
  assert.equal(readFileSync(join(root, "deployment-tasks.json"), "utf8"), "X\n");
});

test("a context read can overlap a footer read while writers stay excluded", t => {
  const x = fixture(t);
  x.commit(add);
  const next = x.request(add);
  const outcomes: string[] = [];
  const footer = taskJournal(x.root, "d-test", "X", noop, step => {
    if (step === "reader") outcomes.push(x.read().state, x.apply(next).state);
  });
  assert.equal(footer.read().state, "current");
  assert.deepEqual(outcomes, ["current", "unavailable"]);
  assert.equal(x.apply(next).state, "committed");
  assert.equal(x.current().snapshot.tasks.length, 2);
});

test("V3 preflight survives a lost native notification, mixed scan and lost acknowledgement", t => {
  const x = fixture(t);
  const original = x.commit(add);
  const remove = x.request({ action: "delete", id: 1 });
  assert.equal(x.reserveNative(remove), "reserved");
  assert.equal(x.read().state, "stale");
  assert.equal(x.apply(original).state, "unavailable");
  const stamp = { generation: "X", source: "a", sequence: 1, operation: remove.operation };
  const source: NativeSource = { stamp: () => stamp, matches: () => { stamp.source = "b"; return true; } };
  assert.equal(x.apply(remove, source).state, "unavailable");
  source.matches = s => s.tasks.length === 0;
  const interrupted = taskJournal(x.root, "d-test", "X", noop, step => {
    if (step === "current:verified") throw Error();
  });
  assert.equal(interrupted.apply(remove, source).state, "unavailable");
  assert.equal(x.read().state, "stale");
  assert.equal(x.apply(remove, source).state, "replay");
  assert.equal(x.current().snapshot.nextId, 2);
  assert.equal(x.apply(original).state, "replay");
  assert.equal(x.current().snapshot.tasks.length, 0);
  x.commit(add);
});
