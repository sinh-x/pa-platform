import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TicketStore } from "../tickets/store.js";
import { TICKET_STATUSES, statusVersion, TicketStatusError } from "../tickets/status-intent.js";
import { ticketStatusService, parseTicketStatusRequest } from "../tickets/status-service.js";
import { createModeCapabilityBinding, parseModeCapabilityPolicy, MODE_CAPABILITY_SESSION } from "../mode-capabilities.js";
import { closeDb, getDb } from "../registry/db.js";
import { emitPidEvent, emitStartedEvent } from "../deploy/events.js";
import { readProcessFingerprint } from "../deploy/repository-admission.js";
const input = { project: "example", title: "Synthetic status ticket", summary: "", description: "", status: "idea" as const, priority: "medium" as const, type: "feature" as const, estimate: "M" as const, assignee: "sinh", from: "", to: "", tags: [], blockedBy: [], comments: [], doc_refs: [] };

// Disposable ticket root; source mechanics only, no production records/decisions.
test("status owner covers all 81 enum edges, lifecycle denials, CAS and original-intent recovery", () => {
  const env = { ...process.env }, root = mkdtempSync(join(tmpdir(), "status-owner-")); closeDb();
  try {
    const config = join(root, "config"); mkdirSync(config);
    Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") });
    writeFileSync(join(config, "config.yaml"), "repos:\n example:\n  path: /tmp/synthetic-status-repo\n  prefix: EX\n");
    const store = new TicketStore(join(root, "tickets"), { privileged: true, team: "requirements", mode: "analyze" });
    let seq = 0;
    const set = (id: string, status: typeof TICKET_STATUSES[number], hooks: any = { assertCurrent() {} }) => store.setStatusWithIntent(id, statusVersion(store.get(id)!), status, "requirements/analyze", { scope: "a".repeat(64), requestId: `request-${seq++}` }, hooks);
    for (const before of TICKET_STATUSES) for (const after of TICKET_STATUSES) {
      const ticket = store.create({ ...input, status: before });
      const result = set(ticket.id, after).ticket;
      assert.equal(result.status, after); assert.equal(result.assignee, ticket.assignee);
      if (before !== after) assert.equal(result.resolvedAt !== null, ["done", "rejected", "cancelled"].includes(after));
    }
    const ticket = store.create(input), expected = statusVersion(ticket), identity = { scope: "a".repeat(64), requestId: "lost-reply" };
    assert.throws(() => store.setStatusWithIntent(ticket.id, expected, "requirement-review", "requirements/analyze", identity, { assertCurrent() {}, afterPersist(stage) { if (stage === "ticket") throw Error("synthetic lost reply"); } }), /synthetic lost reply/);
    const recovered = store.setStatusWithIntent(ticket.id, expected, "requirement-review", "requirements/analyze", identity, { assertCurrent() {} });
    assert.equal(recovered.reused, true); assert.equal(recovered.ticket.status, "requirement-review");
    const audit = store.readAudit();
    assert.equal(store.setStatusWithIntent(ticket.id, expected, "requirement-review", "requirements/analyze", identity, { assertCurrent() {} }).reused, true);
    assert.deepEqual(store.readAudit(), audit);
    assert.throws(() => store.setStatusWithIntent(ticket.id, expected, "done", "requirements/analyze", identity, { assertCurrent() {} }), /TICKET_STATUS_CONFLICT/);
    assert.throws(() => store.setStatusWithIntent(ticket.id, expected, "done", "requirements/analyze", { ...identity, requestId: "stale" }, { assertCurrent() {} }), /TICKET_STATUS_STALE/);
    store.update(ticket.id, { summary: "Later work must survive replay" });
    assert.equal(store.setStatusWithIntent(ticket.id, expected, "requirement-review", "requirements/analyze", identity, { assertCurrent() {} }).ticket.summary, "Later work must survive replay");
    store.addSubTicket(ticket.id, { title: "Open child", summary: "", assignee: "sinh", priority: "medium", estimate: "S" });
    assert.throws(() => set(ticket.id, "done"), /TICKET_STATUS_INPUT/);
    for (const context of [{}, { privileged: false, team: "builder", mode: "implement" }]) {
      const denied = new TicketStore(join(root, "tickets"), context);
      assert.throws(() => denied.setStatusWithIntent(ticket.id, statusVersion(store.get(ticket.id)!), "cancelled", "synthetic", { scope: "a".repeat(64), requestId: `denied-${seq++}` }, { assertCurrent() {} }), /TICKET_STATUS_SESSION/);
    }
    for (const boundary of [2, 3]) {
      const t = store.create(input); let checks = 0;
      assert.throws(() => store.setStatusWithIntent(t.id, statusVersion(t), "requirement-review", "requirements/analyze", { scope: "c".repeat(64), requestId: `reauth-${boundary}` }, {
        assertCurrent() { if (++checks === boundary) store.update(t.id, { summary: "Changed during native reauthentication" }); },
      }), boundary === 2 ? /TICKET_STATUS_STALE/ : /TICKET_STATUS_UNCERTAIN/);
      assert.equal(store.get(t.id)!.summary, "Changed during native reauthentication");
      assert.equal(store.get(t.id)!.status, "idea");
    }
    for (const stage of ["intent", "audit"] as const) {
      const t = store.create(input), version = statusVersion(t), intent = { scope: "b".repeat(64), requestId: stage };
      assert.throws(() => store.setStatusWithIntent(t.id, version, "requirement-review", "requirements/analyze", intent, { assertCurrent() {}, afterPersist(s) { if (s === stage) throw Error("fault"); } }), /fault/);
      assert.equal(store.setStatusWithIntent(t.id, version, "requirement-review", "requirements/analyze", intent, { assertCurrent() {} }).ticket.status, "requirement-review");
    }
  } finally { closeDb(); process.env = env; rmSync(root, { recursive: true, force: true }); }
});

test("guarded status still refuses the same running Pi record after its recorded process exits", { skip: process.platform !== "linux" }, async () => {
  const env = { ...process.env }, root = mkdtempSync(join(tmpdir(), "status-stale-pi-")); closeDb();
  // Inert stand-in for the recorded Pi process. The test owns the wait result;
  // it does not write a terminal receipt or supply that result to the service.
  const proc = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], timeout: 15000 });
  const spawned = once(proc, "spawn"), closed = new Promise<[number | null, NodeJS.Signals | null]>(resolve => {
    proc.once("close", (code, signal) => resolve([code, signal]));
  });
  try {
    await spawned;
    const pid = proc.pid!;
    assert.ok(readProcessFingerprint(pid), "the original process has a visible incarnation");
    const config = join(root, "config"); mkdirSync(config);
    Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") });
    writeFileSync(join(config, "config.yaml"), `repos:\n example:\n  path: ${root}\n  prefix: EX\n`);
    const tickets = join(root, "tickets");
    const store = new TicketStore(tickets, { privileged: true, team: "requirements", mode: "analyze" });
    const ticket = store.create(input);
    const caller = {
      deploymentId: "d-292001", repoKey: "example", profile: MODE_CAPABILITY_SESSION,
      capabilities: createModeCapabilityBinding("a".repeat(40), Buffer.from("fixture"),
        parseModeCapabilityPolicy({ version: "pa-mode-capabilities/v1", allow: ["ticket.status"] })),
    };
    const deploymentId = "d-292002";
    emitStartedEvent({ deploymentId, team: "rogue-one", mode: "rogue-one", runtime: "pi", binary: "ppa", ticketId: ticket.id,
      repo: root, repoRoot: root, worktreeRoot: root, rogueOne: true, invocationChannel: "cli" });
    emitPidEvent({ deploymentId, team: "rogue-one", pid });
    const request = { schemaVersion: "pa-ticket-status/v1", project: "example", ticket: ticket.id };
    const owner = { store, authenticate: () => caller };
    const inspect = () => ticketStatusService(JSON.stringify({ ...request, action: "inspect" }), owner);
    const raw = JSON.stringify({ ...request, action: "set", status: "done", expectedVersion: statusVersion(ticket), requestId: "same-status-intent" });
    const registry = () => ({
      row: getDb().prepare("SELECT status, pid FROM deployments WHERE deployment_id = ?").get(deploymentId),
      events: getDb().prepare("SELECT * FROM registry_events WHERE deployment_id = ? ORDER BY id").all(deploymentId),
      releases: getDb().prepare("SELECT * FROM deployment_process_releases WHERE deployment_id = ?").all(deploymentId),
    });
    const before = registry(), audit = store.readAudit(), files = readdirSync(tickets).sort();
    assert.deepEqual(before.row, { status: "running", pid });
    assert.deepEqual(before.events.map(event => (event as { event: string }).event), ["started", "pid"]);
    assert.deepEqual(before.releases, []);
    const checkBlocked = () => {
      assert.equal(inspect().version, statusVersion(ticket));
      assert.throws(() => ticketStatusService(raw, owner), error => {
        assert.ok(error instanceof TicketStatusError);
        assert.equal(error.code, "TICKET_STATUS_OWNER");
        assert.match(error.message, /registered outside the terminal release states/);
        assert.match(error.message, /Its process was not checked/);
        assert.match(error.message, /does not establish settlement or authorize checkout return/);
        assert.match(error.message, /compare the registry record and the original process/);
        assert.match(error.message, /Registry deployment: d-292002/);
        return true;
      });
      assert.deepEqual(store.get(ticket.id), ticket);
      assert.deepEqual(store.readAudit(), audit);
      assert.deepEqual(readdirSync(tickets).sort(), files, "no new intent was persisted");
      assert.deepEqual(registry(), before);
    };
    checkBlocked();
    proc.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.throws(() => lstatSync(`/proc/${pid}`), { code: "ENOENT" });
    checkBlocked();
  } finally {
    proc.stdin.destroy();
    await closed;
    closeDb(); process.env = env; rmSync(root, { recursive: true, force: true });
  }
});

test("finite service rejects forged fields, omission and foreign scope; diagnostics bounded", () => {
  for (const raw of ['{}', '{"action":"inspect","action":"set"}', JSON.stringify({ schemaVersion: "pa-ticket-status/v1", action: "set", project: "example", ticket: "EX-001", requestId: "r", expectedVersion: "a".repeat(64), status: "approved" })]) assert.throws(() => parseTicketStatusRequest(raw));
  for (const code of ["TICKET_STATUS_INPUT", "TICKET_STATUS_SESSION", "TICKET_STATUS_OWNER", "TICKET_STATUS_STALE", "TICKET_STATUS_CONFLICT", "TICKET_STATUS_UNCERTAIN"] as const) {
    const text = new TicketStatusError(code).message; assert.ok(text.length <= 2000);
    for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(`${label}:`).length, 2);
  }
  const caller = { deploymentId: "d-292001", repoKey: "example", profile: MODE_CAPABILITY_SESSION, capabilities: createModeCapabilityBinding("a".repeat(40), Buffer.from("fixture"), parseModeCapabilityPolicy({ version: "pa-mode-capabilities/v1", allow: [] })) };
  const raw = JSON.stringify({ schemaVersion: "pa-ticket-status/v1", action: "inspect", project: "example", ticket: "EX-001" });
  assert.throws(() => ticketStatusService(raw, { store: {} as TicketStore, authenticate: () => caller }), /TICKET_STATUS_SESSION/);
  assert.throws(() => parseTicketStatusRequest(JSON.stringify({ ...JSON.parse(raw), actor: "sinh" })), /TICKET_STATUS_INPUT/);
});
