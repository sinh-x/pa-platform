import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createTicketWorkflowOwners, preparedRepositoryTicketReservationPath, type WorkflowEffectOwner } from "@pa-platform/pa-core";
import { fixtureEvidence } from "../../../pa-core/src/__tests__/workflow-fixtures.js";
import { ticketOwnerFixture } from "../../../pa-core/src/__tests__/workflow-ticket-owner-fixture.js";
import { inspectBuilderFirstPhase } from "../builder-phase-intake.js";
import { TreehouseClient } from "../treehouse.js";

async function withFixture(check: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void> | void, queued = true) {
  const f = ticketOwnerFixture(), env = process.env;
  try { await check(await prepare(f, queued)); }
  finally { process.env = env; f.close(); }
}
async function prepare(f: ReturnType<typeof ticketOwnerFixture>, queued: boolean) {
  const canonical = join(f.root, "canonical"), checkout = join(f.root, "ticket-worktree"), config = join(f.root, "config");
  process.env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PA_|PI_|GIT_)/.test(key) || key === "PA_SQLITE_NATIVE_BINDING"));
  Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_PLATFORM_HOME: config, PA_AI_USAGE_HOME: f.root, PA_REGISTRY_DB: join(f.root, "registry.db"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  for (const path of [canonical, config]) mkdirSync(path);
  writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos: { example: { path: canonical, prefix: "EX", developBranch: "develop" } } }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
  git(canonical, "init", "-b", "develop");
  writeFileSync(join(canonical, "tracked.txt"), "fixture\n");
  git(canonical, "add", "tracked.txt");
  git(canonical, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
  const branch = f.bundle.handoff.branch, startSha = git(canonical, "rev-parse", "HEAD");
  git(canonical, "worktree", "add", "-b", branch, checkout, startSha);
  f.bundle.repository.root = canonical;
  f.bundle.handoff.baseSha = startSha;
  for (const [key, bytes] of fixtureEvidence(f.bundle)) f.evidence.set(key, bytes);
  f.selection = { ...f.selection, configRoot: config, definitions: f.selection.definitions.map(d => ({ ...d, configRoot: config })) };
  const requirements = join(f.root, f.bundle.requirements.ref.slice("requirements:".length)), uat = join(f.root, f.bundle.uat.ref.slice("uat:".length));
  mkdirSync(dirname(requirements), { recursive: true });
  for (const [id, owner] of createTicketWorkflowOwners(f.journal, f.store, f.root, () => f.host.authenticate())) {
    (f.host.owners as Map<string, WorkflowEffectOwner>).set(id, owner);
  }
  const ticket = f.bundle.ticket, ticketPath = join(f.root, "tickets", `${ticket}.json`);
  const run = f.service.admit(f.selection, Buffer.from(JSON.stringify(f.bundle)));
  const decision = await f.service.decide(run.runId, 1, "approve");
  const published = await f.service.requestStep(run.runId, 2, "publish", decision.decisionId);
  const state = queued ? await f.service.requestStep(run.runId, published.revision, "queue", decision.decisionId) : published;
  // Fixture setup only: attest a Git branch linked to this synthetic ticket.
  // If queue is skipped, lifecycle fields alone must not stand in for the owner result.
  writeFileSync(ticketPath, JSON.stringify({ ...f.store.get(ticket), status: "pending-implementation", assignee: "builder/team-manager",
    linkedBranches: [{ repo: "example", branch, state: "materialized", baseSha: startSha, headSha: startSha, sha: startSha }] }));
  const leaseId = "fixture-lease", holder = `pa:example:${ticket}`;
  const calls: string[] = [];
  let onStatus: (() => void) | undefined;
  const treehouse = new TreehouseClient({ run(args, cwd) {
    assert.equal(cwd, canonical);
    const command = args.join(" "); calls.push(command);
    if (command !== "--version") { assert.equal(command, "status --json"); onStatus?.(); }
    return { status: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(command === "--version" ? "v3.1.3\n" : JSON.stringify([
      { path: checkout, status: "leased", leased: true, lease_id: leaseId, lease_holder: holder },
    ])) };
  } });
  const selector = { repo: "example", ticket, runId: run.runId, decisionId: decision.decisionId, subjectSha256: run.subjectSha256,
    worktreeRoot: checkout, startSha, leaseId };
  return { ...f, canonical, checkout, git, ticketPath, selector, calls, requirements, uat, state,
    setStatusProbe: (probe: () => void) => { onStatus = probe; }, inspect: (override: Partial<typeof selector> = {}) => inspectBuilderFirstPhase({ ...selector, ...override }, treehouse) };
}

test("approved exact pair and free physical ticket checkout produce a read-only observation", async () => withFixture(f => {
  const canonicalIndex = readFileSync(join(f.canonical, ".git", "index")), ticket = readFileSync(f.ticketPath);
  const gitHead = f.git(f.canonical, "symbolic-ref", "HEAD");
  const result = f.inspect();
  assert.equal(result.executionAdmitted, false);
  assert.equal(result.pair.executionAdmitted, false);
  assert.equal(result.pair.repoRoot, f.canonical);
  assert.equal(result.worktreeRoot, f.checkout);
  assert.equal(result.startSha, f.selector.startSha);
  assert.equal(result.pair.requirements.sha256, f.bundle.requirements.sha256);
  assert.equal(result.pair.uat.sha256, f.bundle.uat.sha256);
  assert.equal(result.leaseId, f.selector.leaseId);
  assert.equal(result.pair.workflowRevision, f.state.revision);
  assert.match(result.checkoutSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.calls, ["--version", "status --json"]);
  assert.equal(f.git(f.canonical, "symbolic-ref", "HEAD"), gitHead);
  assert.equal(f.git(f.canonical, "status", "--porcelain"), "");
  assert.deepEqual(readFileSync(join(f.canonical, ".git", "index")), canonicalIndex);
  assert.deepEqual(readFileSync(f.ticketPath), ticket);
  assert.equal(f.journal.read(f.selector.runId).length, f.state.revision);
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM deployments").get() as { n: number }).n, 0);
}));

test("document drift during checkout read cannot be reported as a successful intake", async () => withFixture(f => {
  f.setStatusProbe(() => writeFileSync(f.requirements, "Changed requirements during status"));
  assert.throws(() => f.inspect(), /WORKFLOW_SOURCE/);
  assert.deepEqual(f.calls, ["--version", "status --json"]);
}));

test("missing, changed, stale or revoked document evidence is rejected before even observing Treehouse", async () => withFixture(async f => {
  assert.throws(() => f.inspect({ subjectSha256: "c".repeat(64) }), /builder-phase-package/);
  assert.throws(() => f.inspect({ decisionId: "other-decision" }), /builder-phase-decision/);
  assert.throws(() => f.inspect({ startSha: "c".repeat(40) }), /builder-phase-start/);
  const uat = readFileSync(f.uat), ticket = readFileSync(f.ticketPath);
  const row = JSON.parse(ticket.toString());
  writeFileSync(f.ticketPath, JSON.stringify({ ...row, doc_refs: row.doc_refs.filter((ref: { type: string }) => ref.type !== "uat") }));
  assert.throws(() => f.inspect(), /builder-phase-pair-links/);
  writeFileSync(f.ticketPath, ticket);
  rmSync(f.uat);
  assert.throws(() => f.inspect(), /WORKFLOW_SOURCE/);
  writeFileSync(f.uat, "Changed UAT");
  assert.throws(() => f.inspect(), /WORKFLOW_SOURCE/);
  writeFileSync(f.uat, uat);
  await f.service.revoke(f.selector.runId, f.state.revision, f.selector.decisionId);
  assert.throws(() => f.inspect(), /WORKFLOW_AUTHORITY/);
  assert.deepEqual(f.calls, []);
}));

test("publication and lifecycle fields without the native queue result cannot reach checkout", async () => withFixture(f => {
  assert.throws(() => f.inspect(), /builder-phase-publication-queue/);
  assert.deepEqual(f.calls, []);
}, false));

test("crossed roots, changed lease, occupied or dirty checkout cannot qualify", async () => withFixture(f => {
  assert.throws(() => f.inspect({ worktreeRoot: f.canonical }), /builder-phase-checkout/);
  assert.throws(() => f.inspect({ leaseId: "another-lease" }), /builder-phase-checkout/);
  const reservation = preparedRepositoryTicketReservationPath(f.canonical, f.selector.ticket);
  writeFileSync(reservation, "{}", { mode: 0o600 });
  assert.throws(() => f.inspect(), /builder-phase-checkout/);
  assert.equal(readFileSync(reservation, "utf8"), "{}");
  rmSync(reservation);
  writeFileSync(join(f.checkout, "tracked.txt"), "dirty\n");
  assert.throws(() => f.inspect(), /builder-phase-checkout/);
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "dirty\n");
  assert.equal(f.git(f.canonical, "status", "--porcelain"), "");
}));
