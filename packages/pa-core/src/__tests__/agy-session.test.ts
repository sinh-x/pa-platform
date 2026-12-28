import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BulletinStore } from "../bulletins/store.js";
import { controlledSession } from "../deploy/agy-session/session.js";
import type { Host } from "../deploy/agy-session/channel.js";
import { closeDb, getDb } from "../registry/db.js";
import { appendRegistryEvent, queryDeploymentStatus } from "../registry/index.js";
import { statusVersion } from "../tickets/status-intent.js";
import { TicketStore } from "../tickets/store.js";

function fixture(t: TestContext) {
  const old = process.env, root = mkdtempSync(join(tmpdir(), "agy-owner-"));
  closeDb();
  t.after(() => { closeDb(); process.env = old; rmSync(root, { recursive: true, force: true }); });
  const config = join(root, "config");
  process.env = { ...Object.fromEntries(Object.entries(old).filter(([k]) => !k.startsWith("PA_"))),
    PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") };
  mkdirSync(config);
  writeFileSync(join(config, "config.yaml"), "repos:\n  fixture:\n    path: " + root + "\n    prefix: FIX\n  other:\n    path: " + config + "\n    prefix: OTH\n");
  const store = new TicketStore();
  new BulletinStore().create({ title: "Maintenance", body: "Wait", block: "all" });
  function launch(deploymentId = "d-123abc", print = false) {
    const directory = join(root, "deployments", deploymentId);
    mkdirSync(join(directory, "artifacts/reports"), { recursive: true, mode: 0o700 });
    const checkout = join(root, deploymentId);
    execFileSync("git", ["init", "-q", "-b", "topic", checkout]);
    writeFileSync(join(checkout, "example"), "changed");
    const start = { deploymentId, mode: "implement", team: "builder", repoRoot: root, worktreeRoot: checkout };
    appendRegistryEvent({ event: "started", deployment_id: deploymentId, runtime: "agy",
      team: start.team, mode: start.mode, timestamp: new Date().toISOString(),
      repo: checkout, worktree_root: checkout, repo_root: root });
    const binding = { ...start, startedAt: queryDeploymentStatus(deploymentId)!.started_at, project: "fixture",
      launchTicket: null, checkout, conversation: "root-" + deploymentId, generation: "first", processFingerprint: "pid-start-" + deploymentId };
    const live = { binding: structuredClone(binding), turn: "one", active: true };
    const host: Host = { root, binding, print, peer: {}, display: true, terse: false,
      resources: ["guide", "skill", "skill"],
      selected: ["tasks", "task", "status", "frame", "display", "terse", "ask", "reply", "bulletins",
        "registry", "create", "associate", "comment", "ticket", "setStatus", "preflight", "attach", "resolve", "reports"],
      observe: () => live, authorize: () => true, allowDelivery: () => true,
      evidence: () => ({ observedAt: Date.now(), related: [{ deploymentId: "d-111111", relation: "child" }], model: "selected", usageTokens: 17 }),
      ask() {}, response: () => undefined };
    const receive = controlledSession(host);
    let sequence = 0;
    const event = (intent?: string) => ({ peer: host.peer, sequence: ++sequence, turn: live.turn, intent: intent ?? String(sequence) });
    const send = (input: object, intent?: string) => receive(event(intent), JSON.stringify(input));
    async function ok(input: object, intent?: string): Promise<any> {
      const result = await send(input, intent);
      assert.equal(result.state, "verified", JSON.stringify(input) + " → " + result.state);
      return result.data;
    }
    return { host, live, ok, send, event, receive, directory };
  }
  return { launch, store };
}

test("private channel rejects pre-bind, unrelated peers, replay, switched roots, cancellation and lost liveness", async t => {
  const { launch } = fixture(t);
  const a = launch(), b = launch("d-456def");
  const first = a.event(), raw = JSON.stringify({ action: "task", change: { action: "add", text: "only A" } });
  for (const key of ["conversation", "generation", "processFingerprint", "checkout", "deploymentId"] as const) {
    const prior = a.live.binding[key];
    a.live.binding[key] = key === "conversation" ? "" : b.host.binding[key] + "x";
    assert.equal((await a.receive(first, raw)).state, "blocked");
    a.live.binding[key] = prior;
  }
  assert.equal((await a.receive({ ...first, peer: b.host.peer }, raw)).state, "blocked");
  assert.equal((await a.receive(first, raw)).state, "verified");
  assert.equal((await a.receive(first, raw)).state, "blocked");
  assert.equal((await b.ok({ action: "tasks" })).state, "unavailable");
  assert.equal((await a.ok({ action: "tasks" })).total, 1);
  const next = a.event();
  a.live.turn = "two";
  assert.equal((await a.receive(next, raw)).state, "blocked");
  a.live.binding.conversation = b.host.binding.conversation;
  assert.equal((await a.receive({ ...next, turn: "two" }, raw)).state, "blocked");
  a.live.binding.conversation = a.host.binding.conversation;
  a.live.active = false;
  assert.equal((await a.receive({ ...next, turn: "two" }, raw)).state, "blocked");
  a.host.observe = () => undefined;
  assert.equal((await a.receive({ ...next, turn: "two" }, '{"action":"tasks"}')).state, "blocked");
});

test("journal acknowledgements agree with ordered history, dependencies, retirement and status", async t => {
  const { ok, directory } = fixture(t).launch();
  async function change(action: string, fields: object, state = "committed") {
    const { result, view } = await ok({ action: "task", change: { action, ...fields } });
    assert.equal(result.state, state);
    const next = (await ok({ action: "status" })).progress;
    assert.deepEqual(next.snapshot, view.snapshot);
    assert.equal(next.active, view.active);
    assert.equal(next.total, view.total);
    return view;
  }
  const parent = await change("add", { text: "private plan" });
  assert.equal(parent.rows[0].durationMs, null);
  await change("add", { text: "child", parentId: 1 });
  await change("add", { text: "later", dependencies: [1] });
  await change("start", { id: 3 }, "rejected");
  await change("update", { id: 3, text: "edited" });
  await change("add", { text: "remove" });
  const ordered = await change("reorder", { id: 4, beforeId: 3 });
  assert.deepEqual(ordered.rows.map((r: { id: number }) => r.id), [1, 2, 4, 3]);
  await change("delete", { id: 4 });
  await change("start", { id: 1 });
  assert.equal((await change("start", { id: 2 })).active, 2);
  await change("complete", { id: 1 }, "rejected");
  await change("cancel", { id: 2 });
  await change("start", { id: 1 });
  const done = await change("complete", { id: 1 });
  assert.ok(done.rows[0].durationMs >= 0);
  assert.equal(done.snapshot.nextId, 5);
  assert.equal(done.rows[2].text, "edited");
  assert.equal((await change("start", { id: 3 })).active, 3);
  assert.doesNotMatch(readFileSync(join(directory, "activity.jsonl"), "utf8"), /private plan|edited/);
});

test("fresh frames, actual Git and context, opt-out, stale evidence and matching replies only", async t => {
  const { launch } = fixture(t);
  const { host, ok, send, event, receive } = launch();
  const frame = event();
  assert.equal((await receive(frame, '{"action":"frame"}')).state, "verified");
  assert.equal((await receive(frame, '{"action":"frame"}')).state, "blocked");
  await ok({ action: "display", enabled: false });
  await ok({ action: "terse", enabled: true });
  assert.deepEqual(await ok({ action: "frame" }), { display: false });
  const status = await ok({ action: "status" });
  assert.equal(status.git.branch, "topic");
  assert.equal(status.git.local.untracked, 1);
  assert.equal(status.badge, "Terse on");
  assert.equal(status.evidence.usage, 17);
  assert.equal(status.evidence.context, null);
  assert.deepEqual(status.resources, ["guide", "skill"]);
  host.evidence = () => ({ observedAt: 0, related: [{ deploymentId: "d-111111", relation: "child", alive: true }] });
  assert.equal((await ok({ action: "status" })).evidence.related[0].liveness, "unverified");
  host.evidence = () => undefined;
  assert.equal((await ok({ action: "status" })).evidence.state, "unknown");
  await ok({ action: "display", enabled: true });
  assert.equal((await ok({ action: "frame" })).badge, "Terse on");
  const { id } = await ok({ action: "ask", question: "Choose" });
  assert.equal((await send({ action: "reply", answer: "invented" })).state, "blocked");
  host.response = () => ({ id: "wrong", turn: "one", answer: "no" });
  assert.equal((await send({ action: "reply" })).state, "unconfirmed");
  host.response = () => ({ id, turn: "one", answer: "yes" });
  assert.equal((await ok({ action: "reply" })).answer, "yes");
  assert.equal((await send({ action: "reply" })).state, "unconfirmed");
  const unattended = launch("d-555555", true);
  unattended.host.ask = () => assert.fail();
  assert.equal((await unattended.ok({ action: "ask", question: "Choose" })).disposition, "partial");
});

test("ticketless association, scoped reads, versioned changes and lost report acknowledgement", async t => {
  const { launch, store } = fixture(t);
  const { ok, send, host, directory } = launch();
  assert.equal((await ok({ action: "bulletins" }))[0].title, "Maintenance");
  assert.equal((await send({ action: "create", project: "other", title: "Denied" })).state, "blocked");
  const foreign = store.create({ project: "other", title: "Other" } as Parameters<TicketStore["create"]>[0]);
  assert.equal((await send({ action: "associate", ticket: foreign.id, version: statusVersion(foreign) })).state, "unconfirmed");
  assert.equal((await ok({ action: "registry" })).ticket, null);
  const idea = await ok({ action: "create", title: "Proposal" }, "idea");
  assert.equal(idea.status, "idea");
  assert.equal((await ok({ action: "create", title: "Proposal" }, "idea")).id, idea.id);
  await ok({ action: "associate", ticket: idea.id, version: idea.version });
  const registry = await ok({ action: "registry" });
  assert.equal(registry.launchTicket, null);
  assert.equal(registry.ticket, idea.id);
  const comment = { action: "comment", content: "Once", version: idea.version };
  const commented = await ok(comment, "comment");
  assert.equal((await ok(comment, "comment")).comment.id, commented.comment.id);
  assert.equal(store.get(idea.id)!.comments.length, 1);
  const status = { action: "setStatus", status: "implementing" };
  assert.equal((await send({ ...status, version: idea.version })).state, "unconfirmed");
  await ok({ ...status, version: commented.version });
  assert.equal((await ok({ action: "ticket" })).ticket.status, "implementing");
  store.update(idea.id, { add_doc_ref: { type: "req", path: "primary.md", primary: true } });
  const path = "reports/session.html", absolute = join(directory, "artifacts", path);
  writeFileSync(absolute, "<h1>Fixture</h1>");
  assert.equal((await send({ action: "preflight", path, producer: "d-234abc" })).state, "blocked");
  assert.equal((await send({ action: "preflight", path: "../other.html" })).state, "unconfirmed");
  const { version, sha256 } = await ok({ action: "preflight", path });
  const add = { action: "attach", path, version, sha256 };
  assert.equal((await send({ ...add, version: "a".repeat(64) })).state, "unconfirmed");
  assert.equal((await send({ ...add, sha256: "b".repeat(64) })).state, "unconfirmed");
  host.allowDelivery = action => action !== "attach";
  assert.equal((await send(add, "lost")).state, "unconfirmed");
  assert.equal(store.get(idea.id)!.doc_refs.length, 2);
  store.update(idea.id, { summary: "Concurrent edit" });
  host.allowDelivery = () => true;
  assert.equal((await ok(add, "lost")).state, "verified-native");
  assert.equal((await ok({ action: "reports" })).entries.length, 1);
  assert.equal((await ok({ action: "resolve", path })).artifact.sha256, sha256);
  const row = store.get(idea.id)!;
  assert.equal(row.summary, "Concurrent edit");
  assert.equal(row.status, "implementing");
  assert.deepEqual(row.doc_refs.map(ref => ref.primary), [true, false]);
  assert.equal(store.readAudit().filter(r => r.action === "attached").length, 1);
  assert.equal((await send({ ...add, path: "reports/changed.html" }, "lost")).state, "blocked");
  store.update(idea.id, { add_doc_ref: { type: "req", path: absolute, primary: false } });
  assert.equal((await send({ action: "resolve", path })).state, "unconfirmed");
  assert.equal((await send(add, "lost")).state, "unconfirmed");
  assert.equal(store.get(idea.id)!.doc_refs.length, 3);
  host.authorize = () => false;
  for (const action of ["registry", "ticket", "reports", "bulletins", "tasks", "status"])
    assert.equal((await send({ action })).state, "blocked");
});

test("independent process cannot forge peer proof and a turn change during a frame withholds it", async t => {
  const { launch } = fixture(t);
  const { event, receive, live, host, directory } = launch();
  const envelope = event();
  const copy = execFileSync(process.execPath, ["-e", "process.stdout.write(process.argv[1])", JSON.stringify(envelope)], { encoding: "utf8" });
  assert.equal((await receive(JSON.parse(copy), '{"action":"registry"}')).state, "blocked");
  const frame = receive(envelope, '{"action":"frame"}');
  live.turn = "two";
  assert.equal((await frame).state, "unconfirmed");
  assert.equal((await receive(event(), '{"action":"registry","action":"tasks"}')).state, "blocked");
  assert.equal((await receive(event(), '{"action":"task","change":{"action":"initialize"}}')).state, "unconfirmed");
  assert.equal((await receive(event(), '{"action":"display","enabled":"true"}')).state, "blocked");
  host.allowDelivery = () => { live.active = false; return true; };
  assert.equal((await receive(event(), '{"action":"registry"}')).state, "unconfirmed");
  assert.throws(() => readFileSync(join(directory, "activity.jsonl")), { code: "ENOENT" });
});

test("both historical start and projection must corroborate the agy channel", async t => {
  const a = fixture(t).launch();
  await a.ok({ action: "status" });
  for (const table of ["registry_events", "deployments"]) {
    for (const runtime of [null, "codex"]) {
      getDb().prepare("UPDATE " + table + " SET runtime = ?").run(runtime);
      assert.equal((await a.send({ action: "status" })).state, "blocked");
    }
    getDb().prepare("UPDATE " + table + " SET runtime = 'agy'").run();
  }
  getDb().prepare("UPDATE registry_events SET mode = 'manager'").run();
  assert.equal((await a.send({ action: "status" })).state, "blocked");
});
