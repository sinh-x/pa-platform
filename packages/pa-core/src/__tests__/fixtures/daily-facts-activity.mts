import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { verifyDailyFactsChild, verifyFixturePaths } from "../../../../../scripts/dev/daily-facts-isolated.mjs";

verifyDailyFactsChild();
assert.throws(() => readFileSync(process.env.DAILY_FACTS_TEST_DECOY!), { code: "ENOENT" });

const { advanceDirectAuthoritySnapshot, advanceParentAuthoritySnapshot, appendRegistryEvent, associateDeploymentTicket } = await import("../../registry/index.js");
const { closeDb, getDb } = await import("../../registry/db.js");
const { gatherCompactFacts } = await import("../../facts/compact-collection.js");
const { withCompactWriter } = await import("../../facts/compact-store.js");
const { readVisibleCompactFacts } = await import("../../facts/compact-read.js");
const { readProcessFingerprint } = await import("../../deploy/process-fingerprint.js");

test("an overnight result belongs to each supported interval and a PID-only start does not carry over", async () => {
  const usage = process.env.PA_AI_USAGE_HOME!;
  const repo = join(usage, "app"), tickets = join(usage, "tickets");
  const mutex = join(tickets, ".ticket-store-transaction.lock");
  verifyFixturePaths({ repo, tickets, mutex, registry: process.env.PA_REGISTRY_DB, config: process.env.PA_PLATFORM_CONFIG });
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(tickets);
  writeFileSync(join(repo, ".git/HEAD"), "ref: refs/heads/develop\n");
  writeFileSync(join(process.env.PA_PLATFORM_CONFIG!, "config.yaml"), JSON.stringify({ repos: { app: { path: repo, prefix: "APP" } } }));
  writeFileSync(mutex, "", { mode: 0o600 });
  for (const id of ["APP-18", "APP-19"]) {
    writeFileSync(join(tickets, id + ".json"), JSON.stringify({ id, project: "app", status: "implementing", title: "Synthetic " + id }));
  }
  writeFileSync(join(tickets, "audit.jsonl"), [
    { timestamp: "2026-12-25T02:00:00.000Z", ticket_id: "APP-19", actor: "fixture", action: "created", changes: { status: ["", "implementing"] } },
    { timestamp: "2026-12-26T02:00:00.000Z", ticket_id: "APP-18", actor: "fixture", action: "commented", changes: { comments: [0, 1] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");

  const identity = { team: "builder", mode: "implement", runtime: "codex", binary: "cxpa", repo, repo_root: repo } as const;
  try {
    appendRegistryEvent({ ...identity, deployment_id: "d-000018", ticket_id: "APP-18", event: "started", timestamp: "2026-12-25T16:30:00.000Z" });
    appendRegistryEvent({ deployment_id: "d-000018", team: identity.team, event: "completed",
      timestamp: "2026-12-25T17:15:00.000Z", status: "success", exit_code: 0 });
    appendRegistryEvent({ ...identity, deployment_id: "d-000019", event: "started", timestamp: "2026-12-25T16:45:00.000Z", pid: 991 });
    closeDb();

    const cutoff = Date.parse("2026-12-27T08:00:00.000Z");
    const first = (await gatherCompactFacts("2026-12-25", () => cutoff)).facts;
    assert.deepEqual(first.tickets.map(ticket => ticket.id), ["APP-18"]);
    assert.deepEqual(first.deployments.map(run => [run.id, run.result, run.endedAt]), [
      ["d-000018", "running", null],
      ["d-000019", "unknown", null],
    ]);
    const second = (await gatherCompactFacts("2026-12-26", () => cutoff)).facts;
    assert.equal(second.coverage.deployments, "partial");
    assert.deepEqual(second.deployments.map(run => [run.id, run.result, run.endedAt]), [
      ["d-000018", "successful", "2026-12-25T17:15:00.000Z"],
    ]);
    assert.equal(second.tickets[0]?.work, "comment");
    const third = (await gatherCompactFacts("2026-12-27", () => cutoff)).facts;
    assert.deepEqual(third.deployments, []);
    assert.equal(third.coverage.deployments, "complete");
    assert.deepEqual(third.tickets, []);
  } finally { closeDb(); }
});

test("the supported-scale audit retains the last dated work and the record limit blocks a replacement", async t => {
  const usage = process.env.PA_AI_USAGE_HOME!;
  const tickets = join(usage, "tickets");
  const audit = join(tickets, "audit.jsonl");
  verifyFixturePaths({ tickets, audit });
  for (let number = 1; number <= 3550; number++) {
    const id = "APP-" + number;
    writeFileSync(join(tickets, id + ".json"), JSON.stringify({ id, project: "app", title: "Fixture ticket " + number }));
  }

  const make = (timestamp: string, ticket_id: string, action: string, changes: object, size = 0) =>
    JSON.stringify({ timestamp, ticket_id, action, actor: "fixture", changes, pad: "a".repeat(size) }) + "\n";
  const older = make("2026-12-01T04:00:00.000Z", "APP-18", "updated", { title: ["old", "new"] }, 560);
  const volume = 63_237;
  writeFileSync(audit, older.repeat(volume));
  // The last comment uses the old number. Follow the older, paired move
  // without treating it as a change on the day of the comment.
  writeFileSync(join(tickets, "APP-3547.json"), JSON.stringify({ _alias: true, movedTo: "APP-3548" }));
  const move = ["APP-3547", "APP-3548"];
  appendFileSync(audit, make("2026-12-15T04:00:00.000Z", "APP-3547", "updated", { movedTo: move }));
  appendFileSync(audit, make("2026-12-15T04:00:00.000Z", "APP-3548", "created", { movedFrom: move }));
  appendFileSync(audit, make("2026-12-29T17:01:00.000Z", "APP-3550", "commented", { comments: [0, 1] }));
  appendFileSync(audit, make("2026-12-29T16:59:59.000Z", "APP-3549", "commented", { comments: [0, 1] }));
  const repo = join(usage, "app");
  for (let i = 0; i < 150; i++) {
    const id = "d-" + (0x810000 + i).toString(16);
    appendRegistryEvent({ deployment_id: id, team: "builder", mode: "implement", runtime: "codex", binary: "cxpa",
      repo, repo_root: repo, event: "started", timestamp: "2026-12-30T00:00:00.000Z" });
    appendRegistryEvent({ deployment_id: id, team: "builder", event: "completed",
      timestamp: "2026-12-30T00:15:00.000Z", status: "success", exit_code: 0 });
  }
  closeDb();
  const cutoff = Date.parse("2026-12-30T08:00:00.000Z");
  const morning = await gatherCompactFacts("2026-12-30", () => cutoff - 6 * 3600_000);
  assert.deepEqual(morning.facts.tickets.map(ticket => ticket.id), ["APP-3550"]);
  appendFileSync(audit, make("2026-12-30T03:00:00.000Z", "APP-3547", "commented", { comments: [0, 1] }));

  const { ActivityBudget, ACTIVITY_SHARES } = await import("../../daily-activity/budget.js");
  const share = ActivityBudget.prototype.share;
  const reads = new Map<number, InstanceType<typeof ActivityBudget>>();
  const probe = t.mock.method(ActivityBudget.prototype, "share", function (this: InstanceType<typeof ActivityBudget>,
    limits: Parameters<typeof share>[0]) {
    const part = share.call(this, limits);
    reads.set(limits.records, part);
    return part;
  });
  const startedAt = performance.now();
  const observed = await gatherCompactFacts("2026-12-30", () => cutoff, morning.facts);
  const elapsed = performance.now() - startedAt;
  probe.mock.restore();
  assert.equal(observed.priorPreserved, true);
  assert.deepEqual(observed.facts.coverage, { tickets: "complete", deployments: "complete" });
  assert.equal(observed.facts.deployments.length, 150);
  assert.deepEqual(observed.facts.tickets.map(ticket => ticket.id), ["APP-3548", "APP-3550"]);
  assert.equal(observed.facts.tickets[0]!.work, "comment");
  const ticketReads = reads.get(ACTIVITY_SHARES.tickets.records)!.used.records;
  const registryReads = reads.get(ACTIVITY_SHARES.registry.records)!.used.records;
  // Five additional audit rows, one ordinary ticket, the alias and its
  // target, and a direct read of that canonical ticket for the projection.
  assert.equal(ticketReads, volume + 5 + 4);
  assert.ok(registryReads >= 450);
  t.diagnostic(`Representative audit: ${volume + 5} lines, ${statSync(audit).size} bytes, 3550 ticket files, ${ticketReads} ticket records, ${registryReads} registry records, ${elapsed.toFixed(0)} ms total collection`);
  assert.ok(elapsed < 2400, `Representative collection took ${elapsed.toFixed(0)} ms`);
  assert.deepEqual((await gatherCompactFacts("2026-12-29", () => cutoff)).facts.tickets.map(ticket => ticket.id), ["APP-3549"]);

  // Even a closed run outside the usual scan window can have a new
  // event. An unsupported record is a gap only on its own day.
  getDb().prepare("INSERT INTO registry_events (deployment_id,team,event,timestamp) VALUES (?,?,?,?)")
    .run("d-000018", "builder", "resumed", "2026-12-30T07:00:00.000Z");
  closeDb();
  appendFileSync(audit, make("2026-12-30T07:00:00.000Z", "APP-3549", "reopened_x", { title: ["old", "new"] }));
  const unknown = (await gatherCompactFacts("2026-12-30", () => cutoff)).facts;
  assert.deepEqual(unknown.coverage, { tickets: "partial", deployments: "partial" });
  assert.deepEqual(unknown.tickets, observed.facts.tickets);
  assert.deepEqual(unknown.deployments, observed.facts.deployments);
  assert.deepEqual((await gatherCompactFacts("2026-12-29", () => cutoff)).facts.coverage,
    { tickets: "complete", deployments: "complete" });

  const small = make("2026-12-01T04:00:00.000Z", "APP-18", "updated", { title: ["old", "new"] });
  writeFileSync(audit, small.repeat(100_000) + make("2026-12-30T03:00:00.000Z", "APP-3548", "commented", { comments: [0, 1] }));
  const limited = await gatherCompactFacts("2026-12-30", () => cutoff + 1000, observed.facts);
  assert.equal(limited.facts.coverage.tickets, "partial");
  assert.equal(limited.priorPreserved, false);
  writeFileSync(audit, "");
});

test("guarded owner and child advances establish dated points while an ordinary note does not", async () => {
  const repo = join(process.env.PA_AI_USAGE_HOME!, "app");
  const original = "a".repeat(40), ownerHead = "b".repeat(40), childHead = "c".repeat(40);
  const parentId = "d-000020", childId = "d-000021";
  const identity = {
    team: "builder", runtime: "pi", binary: "ppa", repo, repo_root: repo, worktree_root: repo,
    ticket_id: "APP-18", branch_state: "materialized", branch_base_sha: original,
    treehouse_path: repo, treehouse_lease_id: "fixture-lease", treehouse_lease_holder: "pa:app:APP-18",
    ticket_slot_id: "pa:app:APP-18", repository_permit: 1,
  } as const;
  try {
    appendRegistryEvent({ ...identity, deployment_id: parentId, mode: "orchestrator", builder_authority: "orchestrator",
      event: "started", timestamp: "2027-01-01T02:00:00.000Z", branch_head_sha: original });
    advanceDirectAuthoritySnapshot({ deploymentId: parentId, repoRoot: repo, worktreeRoot: repo, ticket: "APP-18",
      expectedBranchHeadSha: original, branchHeadSha: ownerHead, timestamp: "2027-01-03T02:00:00.000Z" });
    appendRegistryEvent({ ...identity, deployment_id: childId, mode: "implement", builder_authority: "parented-implement",
      parent_deployment_id: parentId, event: "started", timestamp: "2027-01-05T02:00:00.000Z", branch_head_sha: ownerHead });
    appendRegistryEvent({ deployment_id: childId, team: "builder", event: "completed", status: "success", exit_code: 0,
      timestamp: "2027-01-05T03:00:00.000Z" });
    const step = { parentDeploymentId: parentId, childDeploymentId: childId, expectedBranchHeadSha: ownerHead,
      branchState: "materialized" as const, branchHeadSha: childHead, timestamp: "2027-01-05T04:00:00.000Z" };
    advanceParentAuthoritySnapshot(step);
    advanceParentAuthoritySnapshot(step);
    appendRegistryEvent({ deployment_id: parentId, team: "builder", event: "updated",
      timestamp: "2027-01-07T02:00:00.000Z", note: "direct-child-authority:d-000000" });
    closeDb();
    const cutoff = Date.parse("2027-01-10T02:00:00.000Z");
    const point = async (date: string) => (await gatherCompactFacts(date, () => cutoff)).facts.deployments.find(run => run.id === parentId);
    assert.equal((await point("2027-01-03"))?.lastKnownAt, "2027-01-03T02:00:00.000Z");
    assert.equal((await point("2027-01-03"))?.result, "unknown");
    assert.equal(await point("2027-01-04"), undefined);
    assert.equal((await point("2027-01-05"))?.lastKnownAt, "2027-01-05T04:00:00.000Z");
    assert.equal((await gatherCompactFacts("2027-01-06", () => cutoff)).facts.coverage.deployments, "partial");
    const stale = (await gatherCompactFacts("2027-01-07", () => cutoff)).facts;
    assert.equal(stale.coverage.deployments, "complete");
    assert.deepEqual(stale.deployments, []);
    assert.deepEqual(stale.tickets, []);
  } finally { closeDb(); }
});

test("only the preceding compact day can supply a missing warning point", async () => {
  const usage = process.env.PA_AI_USAGE_HOME!;
  const repo = join(usage, "app");
  const id = "d-000030", startedAt = "2027-02-27T02:00:00.000Z";
  const date = "2027-02-28", now = Date.parse("2027-03-02T08:00:00.000Z");
  const file = join(usage, "statistics/daily-facts/dashboard", date + ".json");
  const deployment = join(usage, "deployments", id);
  const identity = join(deployment, "pi-process-identity.json");
  verifyFixturePaths({ file, deployment, identity });
  try {
    appendRegistryEvent({ deployment_id: id, team: "builder", mode: "implement", runtime: "pi", binary: "ppa",
      repo, repo_root: repo, event: "started", timestamp: startedAt, pid: process.pid });
    closeDb();
    const processFingerprint = readProcessFingerprint(process.pid);
    assert.ok(processFingerprint);
    mkdirSync(deployment);
    writeFileSync(identity, JSON.stringify({ schemaVersion: 1, deploymentId: id, processFingerprint }), { mode: 0o600 });
    const preceding = (await gatherCompactFacts(date, () => Date.parse("2027-02-28T08:00:00.000Z"))).facts;
    assert.deepEqual(preceding.deployments.map(run => [run.id, run.result]), [[id, "running"]]);
    unlinkSync(identity);
    assert.equal((await gatherCompactFacts("2027-03-01", () => now)).facts.coverage.deployments, "complete");
    await withCompactWriter(() => usage, writer => writer.publish(date, now, null, preceding));
    const bytes = readFileSync(file);
    const warning = await gatherCompactFacts("2027-03-01", () => now);
    assert.equal(warning.facts.coverage.deployments, "partial");
    assert.deepEqual(warning.facts.deployments, []);
    assert.deepEqual(warning.facts.tickets, []);
    assert.equal(warning.precedingUnchanged(), true);
    assert.deepEqual(readFileSync(file), bytes);
    await withCompactWriter(() => usage, writer => writer.publish("2027-03-01", now, null, warning.facts));
    assert.equal((await gatherCompactFacts("2027-03-02", () => now)).facts.coverage.deployments, "complete");
    writeFileSync(file + ".replacement", bytes, { mode: 0o600 });
    renameSync(file + ".replacement", file);
    assert.equal(warning.precedingUnchanged(), false);
  } finally { closeDb(); }
});

test("historical links remain at their cutoff while refresh proves reassignment and retained work", async () => {
  const usage = process.env.PA_AI_USAGE_HOME!;
  const repo = join(usage, "app"), tickets = join(usage, "tickets");
  const audit = join(tickets, "audit.jsonl"), date = "2027-04-01";
  const run = "d-000040";
  const morning = Date.parse(date + "T02:00:00.000Z"), afternoon = Date.parse(date + "T08:00:00.000Z");
  const stamp = (when: number) => new Date(when).toISOString();
  verifyFixturePaths({ repo, tickets, audit });
  function comment(id: string, when: number) {
    appendFileSync(audit, JSON.stringify({ ticket_id: id, timestamp: stamp(when), actor: "fixture", action: "commented",
      changes: { comments: [0, 1] } }) + "\n");
  }
  try {
    appendRegistryEvent({ deployment_id: run, team: "rogue-one", mode: "default", runtime: "codex", binary: "cxpa",
      repo, repo_root: repo, ticket_id: "APP-18", event: "started", timestamp: stamp(morning - 3600_000) });
    associateDeploymentTicket({ deploymentId: run, ticketId: "APP-19", expectedTicketId: "APP-18",
      actor: "fixture", reason: "Morning handoff", timestamp: stamp(morning - 1000) });
    closeDb();
    const prior = (await gatherCompactFacts(date, () => morning)).facts;
    assert.deepEqual(prior.deployments[0]?.links, [{ ticketId: "APP-18", role: "launch" }, { ticketId: "APP-19", role: "current" }]);
    await withCompactWriter(() => usage, writer => writer.publish(date, morning, null, prior));
    associateDeploymentTicket({ deploymentId: run, ticketId: "APP-20", expectedTicketId: "APP-19",
      actor: "fixture", reason: "Afternoon handoff", timestamp: stamp(afternoon - 3600_000) });
    comment("APP-22", afternoon - 1800_000);
    closeDb();
    const saved = await readVisibleCompactFacts(date, afternoon);
    assert.equal(saved.state, "observed");
    assert.deepEqual(saved.facts.deployments[0]?.links, prior.deployments[0]?.links);
    assert.deepEqual(saved.facts.tickets.map(ticket => ticket.id), ["APP-18", "APP-19"]);
    const refreshed = await gatherCompactFacts(date, () => afternoon, prior);
    assert.equal(refreshed.priorPreserved, true);
    assert.deepEqual(refreshed.facts.deployments[0]?.links, [{ ticketId: "APP-18", role: "launch" }, { ticketId: "APP-20", role: "current" }]);
    assert.deepEqual(refreshed.facts.tickets.map(ticket => ticket.id), ["APP-18", "APP-20", "APP-22"]);
    comment("APP-19", afternoon - 1500_000);
    appendRegistryEvent({ deployment_id: run, team: "rogue-one", event: "completed", status: "success",
      exit_code: 0, timestamp: stamp(afternoon + 3600_000) });
    closeDb();
    const finalized = await gatherCompactFacts(date, () => afternoon + 86400_000, prior);
    assert.equal(finalized.priorPreserved, true);
    assert.equal(finalized.facts.deployments[0]?.result, "successful");
    assert.equal(finalized.facts.tickets.find(ticket => ticket.id === "APP-19")?.work, "comment");

    renameSync(join(tickets, "APP-19.json"), join(tickets, "withdrawn-19"));
    try {
      const withdrawn = await readVisibleCompactFacts(date, afternoon);
      assert.equal(withdrawn.state, "observed");
      assert.deepEqual(withdrawn.facts.deployments[0]?.links, [{ ticketId: "APP-18", role: "launch" }]);
      assert.equal(withdrawn.facts.deployments[0]?.linkGaps?.current, "withheld");
      assert.deepEqual(withdrawn.facts.tickets.map(ticket => ticket.id), ["APP-18"]);
    } finally {
      renameSync(join(tickets, "withdrawn-19"), join(tickets, "APP-19.json"));
    }
  } finally { closeDb(); }
});

test("the sample yields seven tickets and twelve dated runs through both command adapters", async () => {
  const { runCoreCommand } = await import("../../cli/core-command.js");
  const { decodeCompactFacts } = await import("../../facts/compact-model.js");
  const usage = process.env.PA_AI_USAGE_HOME!;
  const repo = join(usage, "app"), audit = join(usage, "tickets/audit.jsonl");
  const date = "2027-05-01", observed = Date.parse(date + "T08:00:00.000Z");
  const rows = Array.from({ length: 7 }, (_, index) => "APP-" + (index + 100));
  const stamp = "2027-05-01T02:00:00.000Z";
  const event = (ticket_id: string, action: string, changes: object) =>
    JSON.stringify({ ticket_id, action, changes, timestamp: stamp, actor: "fixture" }) + "\n";
  const liveId = "d-000060", deployment = join(usage, "deployments", liveId);
  const identity = join(deployment, "pi-process-identity.json");
  const file = join(usage, "statistics/daily-facts/dashboard", date + ".json");
  verifyFixturePaths({ audit, deployment, file });
  for (const ticket of rows.slice(0, 2)) appendFileSync(audit, event(ticket, "created", { status: ["", "implementing"] }));
  for (const ticket of rows.slice(0, 4)) appendFileSync(audit, event(ticket, "updated", { status: ["implementing", "done"] }));
  for (const ticket of rows.slice(4)) appendFileSync(audit, event(ticket, "commented", { comments: [0, 1] }));
  try {
    for (let index = 0; index < 12; index++) {
      const id = "d-" + (60 + index).toString().padStart(6, "0");
      const live = index === 0;
      appendRegistryEvent({ deployment_id: id, event: "started", timestamp: index === 1 ? "2027-04-30T16:30:00.000Z" : stamp,
        team: "builder", mode: "implement", repo, repo_root: repo, runtime: live ? "pi" : "codex",
        binary: live ? "ppa" : "cxpa", ...(index < 10 ? { ticket_id: rows[index % 7] } : {}), ...(live ? { pid: process.pid } : {}) });
      if (index > 0 && index < 11) {
        const status = index < 9 ? "success" : index === 9 ? "partial" : "failed";
        appendRegistryEvent({ deployment_id: id, team: "builder", event: "completed", status,
          exit_code: status === "failed" ? 1 : 0, timestamp: "2027-05-01T04:00:00.000Z" });
      }
    }
    closeDb();
    const processFingerprint = readProcessFingerprint(process.pid);
    assert.ok(processFingerprint);
    mkdirSync(deployment);
    writeFileSync(identity,
      JSON.stringify({ schemaVersion: 1, deploymentId: liveId, processFingerprint }), { mode: 0o600 });
    for (const [step, binaryName] of ["ppa", "cpa"].entries()) {
      const stdout: string[] = [], stderr: string[] = [];
      const at = observed + step * 1000;
      const code = await runCoreCommand(["facts", "ensure", "--date", date, "--json"], {
        binaryName, now: new Date(at), io: { stdout: line => stdout.push(line), stderr: line => stderr.push(line) },
      });
      assert.equal(code, 0, stderr.join("\n"));
      assert.equal(JSON.parse(stdout[0]!).outcome, step ? "refreshed" : "created");
      const facts = decodeCompactFacts(readFileSync(file), date, at);
      const count = (result: string) => facts.deployments.filter(run => run.result === result).length;
      assert.equal(facts.tickets.length, 7);
      assert.equal(facts.tickets.filter(ticket => ticket.created).length, 2);
      assert.equal(facts.tickets.filter(ticket => ticket.done).length, 4);
      assert.equal(facts.deployments.length, 12);
      assert.equal(facts.deployments.filter(run => run.startedAt >= "2027-04-30T17:00:00.000Z").length, 11);
      assert.equal(facts.deployments.filter(run => !run.links.length && !run.linkGaps).length, 2);
      assert.deepEqual(["successful", "failed", "partial", "running", "unknown"].map(count), [8, 1, 1, 1, 1]);
    }
    const prior = readFileSync(file);
    unlinkSync(identity);
    const ensureAt = async (at: number) => {
      const stdout: string[] = [];
      const code = await runCoreCommand(["facts", "ensure", "--date", date, "--json"], {
        binaryName: "ppa", now: new Date(at), io: { stdout: line => stdout.push(line), stderr: () => {} },
      });
      return { code, reply: JSON.parse(stdout[0]!) };
    };
    const sameCutoff = await ensureAt(observed + 1000);
    assert.equal(sameCutoff.code, 1);
    assert.equal(sameCutoff.reply.outcome, "conflict");
    assert.deepEqual(readFileSync(file), prior);
    assert.equal((await ensureAt(observed + 2000)).reply.outcome, "refreshed");
    const retained = decodeCompactFacts(readFileSync(file), date, observed + 2000).deployments.find(run => run.id === liveId);
    assert.equal(retained?.result, "unknown");
    assert.equal(retained?.lastKnownAt, new Date(observed + 1000).toISOString());
  } finally {
    closeDb();
    rmSync(identity, { force: true });
  }
});

test("a newer comment cannot stand in for missing earlier work on the same ticket", async () => {
  const usage = process.env.PA_AI_USAGE_HOME!;
  const audit = join(usage, "tickets/audit.jsonl");
  const date = "2027-06-01", morning = Date.parse(date + "T02:00:00.000Z");
  const afternoon = Date.parse(date + "T08:00:00.000Z");
  verifyFixturePaths({ audit });
  const previousAudit = readFileSync(audit);
  const comment = (at: string) => JSON.stringify({ ticket_id: "APP-35", timestamp: date + at, actor: "fixture",
    action: "commented", changes: { comments: [0, 1] } }) + "\n";
  try {
    writeFileSync(audit, comment("T01:00:00.000Z"));
    const { facts } = await gatherCompactFacts(date, () => morning);
    assert.deepEqual(facts.tickets.map(ticket => [ticket.id, ticket.work]), [["APP-35", "comment"]]);
    writeFileSync(audit, comment("T07:00:00.000Z"));
    for (const cutoff of [afternoon, afternoon + 86400_000]) {
      const current = await gatherCompactFacts(date, () => cutoff, facts);
      assert.deepEqual(current.facts.tickets.map(ticket => [ticket.id, ticket.work]), [["APP-35", "comment"]]);
      assert.equal(current.priorPreserved, false);
    }
  } finally { writeFileSync(audit, previousAudit); }
});

test("an independently verified legacy terminal with no start is a single dated point", async () => {
  const usage = process.env.PA_AI_USAGE_HOME!, repo = join(usage, "app");
  const date = "2027-07-01", endedAt = date + "T04:00:00.000Z", now = Date.parse("2027-07-03T08:00:00.000Z");
  const id = "d-000080";
  verifyFixturePaths({ repo });
  try {
    getDb().prepare("INSERT INTO deployments (deployment_id, team, mode, runtime, binary, repo, repo_root, status, completed_at) VALUES (?, 'builder', 'implement', 'codex', 'cxpa', ?, ?, 'success', ?)")
      .run(id, repo, repo, endedAt);
    appendRegistryEvent({ deployment_id: id, team: "builder", mode: "implement", runtime: "codex", binary: "cxpa",
      repo, repo_root: repo, event: "completed", timestamp: endedAt, status: "success", exit_code: 0 });
    closeDb();
    const completed = (await gatherCompactFacts(date, () => now)).facts;
    const expected = { id, startedAt: null, endedAt, result: "successful", links: [], linkGaps: { launch: "unknown" } };
    assert.deepEqual(completed.deployments, [expected]);
    assert.equal(completed.coverage.deployments, "partial");
    await withCompactWriter(() => usage, writer => writer.publish(date, now, null, completed));
    const shown = await readVisibleCompactFacts(date, now);
    assert.equal(shown.state, "observed");
    assert.deepEqual(shown.facts.deployments, [expected]);
    const following = (await gatherCompactFacts("2027-07-02", () => now)).facts;
    assert.deepEqual(following.deployments, []);
    assert.equal(following.coverage.deployments, "complete");
  } finally { closeDb(); }
});
