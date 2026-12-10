// PAP-406 V-21: a Builder Manager's writer claim on the ticket checkout.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runBuilderWriterCommand } from "../cli/commands/builder.js";
import {
  BuilderSessionError, acquireTicketCheckoutLease, admitBuilderManager, builderWriterClaimPath, inspectTicketCheckoutWriter, readBuilderWriterClaim,
  repositoryWriteGuardPath, type BuilderManagerSession,
} from "../deploy/builder-session.js";
import { releaseRepositoryMutationLease, repositoryMutationLeasePath } from "../deploy/repository-admission.js";
import { BUILDER_WRITER_ACTIONS, runBuilderWriter, type BuilderWriterOptions } from "../operations/builder-writer.js";
import {
  BUILDER_WRITER_CLAIM_SCHEMA, REPOSITORY_WRITE_GUARD, activeWriterCheckout, evaluateRepositoryWriteGuard, evaluateRepositoryWriteGuardFromEnvironment,
  REPOSITORY_WRITE_GUARD_ENV,
} from "../policies/repository-write-guard.js";
import type { RuntimeName } from "../types.js";
import {
  REPO_KEY, TICKET, builderFixture, callerSeams, clearPaEnvironment, fakeTickets, fakeTreehouse, git, managerStatus, refusal, type BuilderFixture,
} from "./builder-session-fixture.js";

clearPaEnvironment();

const RUNTIMES: readonly RuntimeName[] = ["pi", "claudecode"];
const ID = "d-aaaaaa";
const OTHER = "d-bbbbbb";
const TICKETS = fakeTickets({ [TICKET]: { id: TICKET, project: REPO_KEY } });

interface Session { readonly f: BuilderFixture; readonly manager: BuilderManagerSession; readonly directory: string; readonly options: BuilderWriterOptions }

/** A launched Manager session: its guard record exists and its registry row says it is running. */
function managerSession(f: BuilderFixture, runtime: RuntimeName, deploymentId = ID, extra: Partial<BuilderWriterOptions> = {}): Session {
  const directory = f.deploymentDirectory(deploymentId);
  const manager = admitBuilderManager({ ticket: TICKET, cwd: f.repo, runtime, deploymentId, deploymentDirectory: directory }, { tickets: TICKETS });
  const options: BuilderWriterOptions = { ...callerSeams(deploymentId, managerStatus(f, deploymentId, runtime)), managerWriteSupported: true, session: { treehouse: f.treehouse }, ...extra };
  return { f, manager, directory, options };
}

function withFixture(run: (f: BuilderFixture) => void): void {
  const f = builderFixture();
  try { run(f); } finally { f.cleanup(); }
}

const leasePath = (f: BuilderFixture): string => repositoryMutationLeasePath(f.checkout, "implement");
const guardWrite = (session: Session, path: string) => evaluateRepositoryWriteGuard(session.manager.guard, { kind: "write", path });
const guardShell = (session: Session, command: string, cwd: string) => evaluateRepositoryWriteGuard(session.manager.guard, { kind: "shell", command, cwd });

test("the three actions are claim, release and status", () => {
  assert.deepEqual(BUILDER_WRITER_ACTIONS, ["claim", "release", "status"]);
});

for (const runtime of RUNTIMES) {
  test(`${runtime} Manager: claim takes the lease and writes the claim record, a second claim changes nothing`, () => withFixture((f) => {
    const session = managerSession(f, runtime);
    assert.equal(existsSync(leasePath(f)), false, "launch takes no lease");
    assert.equal(guardWrite(session, join(f.checkout, "src.ts")).allowed, false, "before the claim the ticket checkout is guarded too");

    const claimed = runBuilderWriter("claim", session.options);
    assert.deepEqual({ ...claimed, message: undefined }, { action: "claim", state: "claimed", ticket: TICKET, managerDeploymentId: ID, checkout: f.checkout, message: undefined });
    assert.ok(claimed.message.startsWith(`Writer claim taken. This Manager may now write and commit only inside ${f.checkout}.`));

    const lease = JSON.parse(readFileSync(leasePath(f), "utf8")) as Record<string, unknown>;
    assert.equal(lease["deploymentId"], ID);
    assert.equal(lease["worktreeRoot"], f.checkout);
    assert.equal(lease["mode"], "manager");
    assert.equal(lease["runtime"], runtime);
    assert.equal(lease["ticket"], TICKET);
    assert.equal((lease["processFingerprint"] as { pid?: number }).pid, process.pid, "held for the Manager's runtime process from the registry");

    const record = readBuilderWriterClaim(session.directory);
    assert.ok(record);
    assert.deepEqual({ ...record, claimedAt: undefined }, { schemaVersion: BUILDER_WRITER_CLAIM_SCHEMA, deploymentId: ID, ticket: TICKET, repoKey: REPO_KEY, repoRoot: f.repo,
      checkout: f.checkout, leasePath: leasePath(f), ownershipToken: lease["ownershipToken"], claimedAt: undefined });
    assert.ok(Number.isFinite(Date.parse(record.claimedAt)));
    assert.equal(builderWriterClaimPath(session.directory), session.manager.guard.claimPath);
    assert.equal(statSync(session.manager.guard.claimPath).mode & 0o777, 0o600);
    assert.equal(activeWriterCheckout(session.manager.guard), f.checkout);
    assert.deepEqual(inspectTicketCheckoutWriter(f.repo, f.checkout), { state: "live", holder: { deploymentId: ID, mode: "manager", runtime, ticket: TICKET } });
    const entries = f.activity(ID);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.partType, "builder_writer_claim");
    assert.equal(entries[0]!.body, `Writer claim taken for ${TICKET}: ${f.checkout}`);
    assert.deepEqual(entries[0]!.metadata, { checkout: f.checkout, ticket: TICKET });

    const before = { lease: readFileSync(leasePath(f), "utf8"), claim: readFileSync(session.manager.guard.claimPath, "utf8"), calls: f.treehouseCalls.length };
    const again = runBuilderWriter("claim", session.options);
    assert.deepEqual(again, { action: "claim", state: "claimed", ticket: TICKET, managerDeploymentId: ID, checkout: f.checkout, message: `This Manager already holds the writer claim. Write only inside ${f.checkout}.` });
    assert.equal(readFileSync(leasePath(f), "utf8"), before.lease);
    assert.equal(readFileSync(session.manager.guard.claimPath, "utf8"), before.claim);
    assert.equal(f.treehouseCalls.length, before.calls, "an idempotent claim does not ask Treehouse again");
    assert.equal(f.activity(ID).length, 1, "and records no second activity entry");
    // The idempotent answer does not depend on the capability any more: the lease is already held.
    assert.equal(runBuilderWriter("claim", { ...session.options, managerWriteSupported: false }).state, "claimed");
    assert.equal(f.treehouseCalls.some(args => ["return", "prune", "destroy", "force"].includes(args[0] ?? "")), false);
  }));

  test(`${runtime} Manager: after the claim the guard opens the ticket checkout and nothing else`, () => withFixture((f) => {
    const session = managerSession(f, runtime);
    runBuilderWriter("claim", session.options);
    assert.deepEqual(guardWrite(session, join(f.checkout, "src", "a.ts")), { allowed: true });
    assert.deepEqual(guardShell(session, "echo x > f && git add f && git commit -m work", f.checkout), { allowed: true });
    assert.deepEqual(guardShell(session, `git -C ${f.checkout} commit -m work`, f.dir), { allowed: true });
    const canonical = guardWrite(session, join(f.repo, "README.md"));
    assert.equal(canonical.allowed, false);
    assert.equal(canonical.code, REPOSITORY_WRITE_GUARD);
    assert.ok(canonical.reason?.includes(`it is inside repository checkout ${f.repo}, and this Manager holds the writer claim for ${f.checkout} only`));
    assert.equal(guardShell(session, "git commit -m work", f.repo).allowed, false);
    assert.equal(guardShell(session, `cp f ${f.repo}/f`, f.checkout).allowed, false);
    assert.deepEqual(guardWrite(session, join(session.directory, "notes.md")), { allowed: true });
    assert.deepEqual(guardWrite(session, join(f.dir, "scratch.txt")), { allowed: true });
    // The adapter entry point reads the same record from the session's guard file.
    const env = { [REPOSITORY_WRITE_GUARD_ENV]: session.manager.guardPath };
    assert.deepEqual(evaluateRepositoryWriteGuardFromEnvironment(env, { kind: "write", path: join(f.checkout, "a.ts") }), { allowed: true });
    assert.equal(evaluateRepositoryWriteGuardFromEnvironment(env, { kind: "write", path: join(f.repo, "a.ts") }).allowed, false);

    runBuilderWriter("release", session.options);
    const closed = guardWrite(session, join(f.checkout, "src", "a.ts"));
    assert.equal(closed.allowed, false, "release closes the checkout again");
    assert.ok(closed.reason?.includes("a Builder Manager does not write repository files"));
    assert.equal(guardWrite(session, join(f.repo, "README.md")).allowed, false);
  }));

  test(`${runtime} Manager: status reports the holder and changes nothing; release frees the lease and removes the claim`, () => withFixture((f) => {
    const session = managerSession(f, runtime);
    runBuilderWriter("claim", session.options);
    const before = { lease: readFileSync(leasePath(f), "utf8"), claim: readFileSync(session.manager.guard.claimPath, "utf8"), guard: readFileSync(session.manager.guardPath, "utf8"), calls: f.treehouseCalls.length };

    const status = runBuilderWriter("status", session.options);
    assert.deepEqual(status, { action: "status", state: "claimed", ticket: TICKET, managerDeploymentId: ID, checkout: f.checkout,
      holder: { deploymentId: ID, mode: "manager", runtime }, message: `This Manager holds the writer claim for ${f.checkout}.` });
    assert.equal(readFileSync(leasePath(f), "utf8"), before.lease);
    assert.equal(readFileSync(session.manager.guard.claimPath, "utf8"), before.claim);
    assert.equal(readFileSync(session.manager.guardPath, "utf8"), before.guard);
    assert.equal(f.treehouseCalls.length, before.calls);
    assert.equal(f.activity(ID).length, 1, "status records no activity");

    const released = runBuilderWriter("release", session.options);
    assert.deepEqual(released, { action: "release", state: "released", ticket: TICKET, managerDeploymentId: ID, checkout: f.checkout,
      message: `Writer claim released. This Manager can no longer write in ${f.checkout}; an Implement session can now start for ${TICKET}.` });
    assert.equal(existsSync(leasePath(f)), false);
    assert.equal(existsSync(session.manager.guard.claimPath), false);
    assert.equal(readBuilderWriterClaim(session.directory), undefined);
    assert.equal(activeWriterCheckout(session.manager.guard), undefined);
    assert.deepEqual(inspectTicketCheckoutWriter(f.repo, f.checkout), { state: "absent" });
    assert.equal(existsSync(session.manager.guardPath), true, "the guard record stays for the rest of the session");
    const entries = f.activity(ID);
    assert.deepEqual(entries.map(entry => entry.partType), ["builder_writer_claim", "builder_writer_release"]);
    assert.equal(entries[1]!.body, `Writer claim released for ${TICKET}: ${f.checkout}`);

    assert.deepEqual(runBuilderWriter("release", session.options), { action: "release", state: "not-claimed", ticket: TICKET, managerDeploymentId: ID, message: "This Manager holds no writer claim. Nothing was changed." });
    assert.equal(f.activity(ID).length, 2);
    assert.deepEqual(runBuilderWriter("status", session.options), { action: "status", state: "free", ticket: TICKET, managerDeploymentId: ID, checkout: f.checkout, message: `Nobody is writing in ${f.checkout}.` });
    assert.equal(session.manager.release(), "none", "finalize after an explicit release is a no-op");

    // An Implement session can start now, and the Manager can claim again after it ends.
    const implement = acquireTicketCheckoutLease({ mode: "implement", repoKey: REPO_KEY, repoRoot: f.repo, ticket: TICKET, runtime, deploymentId: OTHER, deploymentDirectory: f.deploymentDirectory(OTHER) }, { treehouse: f.treehouse });
    assert.equal(implement.lease.deploymentId, OTHER);
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: f.repo, worktreeRoot: f.checkout, slot: "implement", ownershipToken: implement.lease.ownershipToken }).status, "released");
    assert.equal(runBuilderWriter("claim", session.options).state, "claimed");
    assert.equal(session.manager.release(), "released", "Manager finalize releases a claim that is still held");
    assert.equal(existsSync(leasePath(f)), false);
    assert.equal(existsSync(session.manager.guard.claimPath), false);
    assert.equal(readFileSync(join(f.checkout, "README.md"), "utf8"), "# fixture\n");
    assert.equal(git(["status", "--porcelain"], f.checkout), "");
  }));

  test(`${runtime} Manager: claim is refused by name while another live deployment writes in the checkout`, () => withFixture((f) => {
    const session = managerSession(f, runtime);
    for (const holderRuntime of RUNTIMES) {
      const implement = acquireTicketCheckoutLease({ mode: "implement", repoKey: REPO_KEY, repoRoot: f.repo, ticket: TICKET, runtime: holderRuntime, deploymentId: OTHER, deploymentDirectory: f.deploymentDirectory(OTHER) }, { treehouse: f.treehouse });
      const heldLease = readFileSync(leasePath(f), "utf8");
      const error = refusal(() => runBuilderWriter("claim", session.options), `Writer claim not taken: deployment ${OTHER} is already writing in the ${TICKET} checkout.`);
      assert.equal(error.holderDeploymentId, OTHER);
      assert.match(error.message, /Condition: No second writer was started; the checkout was not changed\./);
      assert.ok(error.message.includes(`deployment ${OTHER} (builder/implement on ${holderRuntime}) holds the lease for ${f.checkout} and its process is alive`));
      assert.equal(readFileSync(leasePath(f), "utf8"), heldLease, "the holder's lease is untouched");
      assert.equal(existsSync(session.manager.guard.claimPath), false, "no claim record is written");
      assert.equal(activeWriterCheckout(session.manager.guard), undefined);
      assert.equal(guardWrite(session, join(f.checkout, "a.ts")).allowed, false);
      assert.deepEqual(f.activity(ID), []);

      assert.deepEqual(runBuilderWriter("status", session.options), { action: "status", state: "held-by-other", ticket: TICKET, managerDeploymentId: ID, checkout: f.checkout,
        holder: { deploymentId: OTHER, mode: "implement", runtime: holderRuntime }, message: `Deployment ${OTHER} (builder/implement on ${holderRuntime}) is writing in ${f.checkout}.` });
      assert.equal(readFileSync(leasePath(f), "utf8"), heldLease);
      assert.equal(runBuilderWriter("release", session.options).state, "not-claimed", "release never frees another deployment's lease");
      assert.equal(readFileSync(leasePath(f), "utf8"), heldLease);
      assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: f.repo, worktreeRoot: f.checkout, slot: "implement", ownershipToken: implement.lease.ownershipToken }).status, "released");
    }
    assert.equal(runBuilderWriter("claim", session.options).state, "claimed", "the claim succeeds once the holder has released");
  }));

  test(`${runtime} Manager: a second Manager cannot claim while the first holds the claim`, () => withFixture((f) => {
    const first = managerSession(f, runtime, ID);
    const second = managerSession(f, runtime, OTHER);
    runBuilderWriter("claim", first.options);
    const error = refusal(() => runBuilderWriter("claim", second.options), `Writer claim not taken: deployment ${ID} is already writing in the ${TICKET} checkout.`);
    assert.equal(error.holderDeploymentId, ID);
    assert.ok(error.message.includes(`(builder/manager on ${runtime})`));
    assert.equal(runBuilderWriter("status", second.options).state, "held-by-other");
    assert.equal(guardWrite(second, join(f.checkout, "a.ts")).allowed, false, "the first Manager's claim opens nothing for the second");
    assert.deepEqual(guardWrite(first, join(f.checkout, "a.ts")), { allowed: true });
    assert.equal(runBuilderWriter("release", second.options).state, "not-claimed");
    assert.equal(activeWriterCheckout(first.manager.guard), f.checkout);
  }));
}

test("claim is refused when the runtime does not support Manager direct write", () => withFixture((f) => {
  const session = managerSession(f, "claudecode");
  for (const managerWriteSupported of [false, undefined]) {
    const error = refusal(() => runBuilderWriter("claim", { ...session.options, managerWriteSupported, unsupportedReason: "Claude Code cannot bound a Manager's edits to one checkout yet" }),
      "Writer claim not taken: Manager direct write is not supported on this runtime.");
    assert.match(error.message, /Condition: No lease was taken and no checkout was allocated\./);
    assert.match(error.message, /Reason: Claude Code cannot bound a Manager's edits to one checkout yet\./);
    assert.match(error.message, /Correction: Delegate the work to an Implement session with the delegate operation\./);
  }
  const plain = refusal(() => runBuilderWriter("claim", { ...session.options, managerWriteSupported: false }), "Writer claim not taken: Manager direct write is not supported on this runtime.");
  assert.match(plain.message, /Reason: this runtime does not declare Manager direct write as supported\./);
  assert.equal(existsSync(leasePath(f)), false);
  assert.equal(existsSync(session.manager.guard.claimPath), false);
  assert.deepEqual(f.treehouseCalls, [], "no checkout is allocated or looked up");
  assert.deepEqual(f.activity(ID), []);
  // status and release stay available on such a runtime.
  assert.equal(runBuilderWriter("status", { ...session.options, managerWriteSupported: false }).state, "free");
  assert.equal(runBuilderWriter("release", { ...session.options, managerWriteSupported: false }).state, "not-claimed");
}));

test("claim needs the session's guard record and its recorded process", () => withFixture((f) => {
  const directory = f.deploymentDirectory(ID);
  const options: BuilderWriterOptions = { ...callerSeams(ID, managerStatus(f, ID, "pi")), managerWriteSupported: true, session: { treehouse: f.treehouse } };
  const noGuard = refusal(() => runBuilderWriter("claim", options), "Writer claim not taken: this Manager session has no write guard record.");
  assert.match(noGuard.message, /Reason: the write guard record written at launch is missing or unreadable/);
  writeFileSync(repositoryWriteGuardPath(directory), "{ not json");
  refusal(() => runBuilderWriter("claim", options), "Writer claim not taken: this Manager session has no write guard record.");

  const session = managerSession(f, "pi");
  const noPid = refusal(() => runBuilderWriter("claim", { ...session.options, ...callerSeams(ID, managerStatus(f, ID, "pi", { pid: undefined })) }),
    "Writer claim not taken: the Manager session's process is not recorded yet.");
  assert.match(noPid.message, /Reason: the lease is held for the session's runtime process, and the registry has no process ID for this deployment\./);
  assert.equal(existsSync(leasePath(f)), false);
  assert.equal(existsSync(session.manager.guard.claimPath), false);
  assert.deepEqual(f.treehouseCalls, []);
  assert.deepEqual(f.activity(ID), []);
}));

test("a caller that is not a running Builder Manager is refused for every action", () => withFixture((f) => {
  const session = managerSession(f, "pi");
  for (const action of BUILDER_WRITER_ACTIONS) {
    const headline = `Writer ${action} not run: it works only inside a running Builder Manager session with a ticket.`;
    assert.match(refusal(() => runBuilderWriter(action, { ...session.options, ...callerSeams(undefined, null) }), headline).message, /Reason: this shell is not inside a PA deployment\./);
    assert.match(refusal(() => runBuilderWriter(action, { ...session.options, ...callerSeams(ID, null) }), headline).message, /is not in the registry\./);
    assert.match(refusal(() => runBuilderWriter(action, { ...session.options, ...callerSeams(ID, managerStatus(f, ID, "pi", { mode: "implement" })) }), headline).message, /is builder\/implement, not builder\/manager\./);
    assert.match(refusal(() => runBuilderWriter(action, { ...session.options, ...callerSeams(ID, managerStatus(f, ID, "pi", { status: "failed" })) }), headline).message, /is failed, not running\./);
    assert.match(refusal(() => runBuilderWriter(action, { ...session.options, ...callerSeams(ID, managerStatus(f, ID, "pi", { ticket_id: undefined })) }), headline).message, /has no ticket\./);
  }
  assert.equal(existsSync(leasePath(f)), false);
  assert.equal(existsSync(session.manager.guard.claimPath), false);
  assert.deepEqual(f.treehouseCalls, []);
  assert.deepEqual(f.activity(ID), []);
}));

test("when Treehouse has no checkout for the ticket, status says so and allocates nothing", () => withFixture((f) => {
  const calls: string[][] = [];
  const session = managerSession(f, "pi", ID, { session: { treehouse: fakeTreehouse(undefined, calls) } });
  assert.deepEqual(runBuilderWriter("status", session.options), { action: "status", state: "free", ticket: TICKET, managerDeploymentId: ID,
    message: `No ticket checkout was found for ${TICKET}; nobody is writing. A claim or an Implement launch will create it.` });
  assert.deepEqual(calls.filter(args => args[0] !== "--version"), [["status", "--json"]], "status never calls get --lease");
  assert.equal(existsSync(leasePath(f)), false);
}));

test("a Treehouse that cannot provide the checkout refuses the claim without a lease or a record", () => withFixture((f) => {
  const stray = join(f.dir, "stray");
  git(["init", "-b", "develop", stray], f.dir);
  const session = managerSession(f, "pi", ID, { session: { treehouse: fakeTreehouse(stray) } });
  const error = refusal(() => runBuilderWriter("claim", session.options), `Writer claim not taken: the ticket checkout for ${TICKET} is not available.`);
  assert.match(error.message, /the Treehouse path is not a linked worktree of this repository/);
  assert.match(error.message, /PA does not fall back to the canonical checkout/);
  assert.equal(existsSync(leasePath(f)), false);
  assert.equal(existsSync(session.manager.guard.claimPath), false);
  assert.deepEqual(f.activity(ID), []);
}));

test("a leftover claim record for a lease this Manager no longer holds opens nothing and is cleared", () => withFixture((f) => {
  const session = managerSession(f, "pi");
  runBuilderWriter("claim", session.options);
  const record = readBuilderWriterClaim(session.directory)!;
  // The lease goes away behind the Manager's back (for example it was replaced after its process was seen dead).
  assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: f.repo, worktreeRoot: f.checkout, slot: "implement", ownershipToken: record.ownershipToken }).status, "released");
  assert.equal(existsSync(session.manager.guard.claimPath), true);
  assert.equal(activeWriterCheckout(session.manager.guard), undefined);
  assert.equal(guardWrite(session, join(f.checkout, "a.ts")).allowed, false, "the record alone does not open the checkout");
  assert.equal(runBuilderWriter("status", session.options).state, "free");

  const implement = acquireTicketCheckoutLease({ mode: "implement", repoKey: REPO_KEY, repoRoot: f.repo, ticket: TICKET, runtime: "pi", deploymentId: OTHER, deploymentDirectory: f.deploymentDirectory(OTHER) }, { treehouse: f.treehouse });
  const heldLease = readFileSync(leasePath(f), "utf8");
  assert.equal(guardWrite(session, join(f.checkout, "a.ts")).allowed, false, "another deployment's lease does not satisfy the old record");
  assert.equal(runBuilderWriter("status", session.options).state, "held-by-other");
  const released = runBuilderWriter("release", session.options);
  assert.equal(released.state, "released");
  assert.equal(released.message, `This Manager no longer held the lease for ${f.checkout}; the leftover claim record was removed.`);
  assert.equal(existsSync(session.manager.guard.claimPath), false);
  assert.equal(readFileSync(leasePath(f), "utf8"), heldLease, "the new holder's lease is untouched");
  assert.equal(inspectTicketCheckoutWriter(f.repo, f.checkout).holder?.deploymentId, OTHER);
  assert.equal(implement.lease.deploymentId, OTHER);
}));

test("the builder-writer command prints help and refuses unknown actions without a session", () => {
  const out: string[] = [], err: string[] = [];
  const io = { stdout: (text: string) => { out.push(text); }, stderr: (text: string) => { err.push(text); } };
  assert.equal(runBuilderWriterCommand([], io, "cpa"), 1, "no action: help and a failing exit");
  assert.equal(out[0], "Usage: cpa builder-writer <claim|release|status> [--json]");
  out.length = 0;
  assert.equal(runBuilderWriterCommand(["--help"], io, "ppa"), 0);
  assert.equal(runBuilderWriterCommand(["claim", "-h"], io, "ppa"), 0);
  assert.equal(out.filter(line => line === "Usage: ppa builder-writer <claim|release|status> [--json]").length, 2);
  assert.deepEqual(err, []);
  assert.equal(runBuilderWriterCommand(["steal"], io, "ppa"), 1);
  assert.deepEqual(err, ["Unknown builder-writer action: steal. Use claim, release or status."]);
  assert.equal(runBuilderWriterCommand(["status", "--force"], io, "ppa"), 1);
  assert.equal(err.length, 2);
  assert.equal(process.env["PA_DEPLOYMENT_ID"], undefined);
  for (const action of BUILDER_WRITER_ACTIONS) {
    assert.throws(() => runBuilderWriterCommand([action], io, "ppa", { managerWriteSupported: true }),
      (error: unknown) => error instanceof BuilderSessionError && error.message.startsWith(`Writer ${action} not run:`));
  }
});
