// PAP-406 V-3: bare Builder session admission, the same on every runtime.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  admitBuilderImplement, admitBuilderManager, approvedPlanReferences, assertBuilderTicket, bareBuilderMode, builderWriterClaimPath,
  inspectTicketCheckoutWriter, observeRepositoryGuardRoots, repositoryWriteGuardPath, type BuilderSessionRequest,
} from "../deploy/builder-session.js";
import { repositoryMutationLeasePath } from "../deploy/repository-admission.js";
import {
  REPOSITORY_WRITE_GUARD_FILE, REPOSITORY_WRITE_GUARD_SCHEMA, evaluateRepositoryWriteGuard, parseRepositoryWriteGuardConfig,
} from "../policies/repository-write-guard.js";
import type { DeployMode, RuntimeName } from "../types.js";
import { REPO_KEY, TICKET, builderFixture, clearPaEnvironment, fakeTickets, fakeTreehouse, git, refusal, type BuilderFixture } from "./builder-session-fixture.js";

clearPaEnvironment();

const RUNTIMES: readonly RuntimeName[] = ["pi", "claudecode"];
const ID = "d-aaaaaa";
const OTHER = "d-bbbbbb";
const TICKETS = fakeTickets({ [TICKET]: { id: TICKET, project: REPO_KEY }, "OTH-7": { id: "OTH-7", project: "other-project" } });
const interactive = (id: string, extra: Partial<DeployMode> = {}): DeployMode => ({ id, label: id, mode_type: "interactive", ...extra });

function withFixture(run: (f: BuilderFixture) => void): void {
  const f = builderFixture();
  try { run(f); } finally { f.cleanup(); }
}

function request(f: BuilderFixture, runtime: RuntimeName, deploymentId: string, overrides: Partial<BuilderSessionRequest> = {}): BuilderSessionRequest {
  return { ticket: TICKET, cwd: f.repo, runtime, deploymentId, deploymentDirectory: f.deploymentDirectory(deploymentId), ...overrides };
}

const leasePath = (f: BuilderFixture): string => repositoryMutationLeasePath(f.checkout, "implement");

test("bareBuilderMode: only the builder team's plain interactive implement and manager modes", () => {
  assert.equal(bareBuilderMode("builder", interactive("implement")), "implement");
  assert.equal(bareBuilderMode("builder", interactive("manager")), "manager");
  assert.equal(bareBuilderMode("Builder", interactive("manager")), "manager", "the team name is matched without case");
  assert.equal(bareBuilderMode("BUILDER", interactive("implement")), "implement");

  for (const team of ["requirements", "analyst", "builders", "builder-manager", "", undefined]) {
    assert.equal(bareBuilderMode(team, interactive("implement")), undefined, `team ${String(team)}`);
    assert.equal(bareBuilderMode(team, interactive("manager")), undefined, `team ${String(team)}`);
  }
  assert.equal(bareBuilderMode("builder", undefined), undefined);
  for (const id of ["orchestrate", "review", "Implement", "MANAGER", "manager ", "housekeeping"]) assert.equal(bareBuilderMode("builder", interactive(id)), undefined, `mode ${id}`);
  for (const id of ["implement", "manager"]) {
    assert.equal(bareBuilderMode("builder", { id, label: id }), undefined, "no mode_type");
    assert.equal(bareBuilderMode("builder", { id, label: id, mode_type: "work" }), undefined, "work mode");
    assert.equal(bareBuilderMode("builder", { id, label: id, mode_type: "housekeeping" }), undefined, "housekeeping mode");
    assert.equal(bareBuilderMode("builder", interactive(id, { document_profile: "pa-document-policy/v1" })), undefined, "document profile");
    assert.equal(bareBuilderMode("builder", interactive(id, { capability_policy: { version: "pa-mode-capabilities/v1", allow: [] } as never })), undefined, "capability policy");
    assert.equal(bareBuilderMode("builder", interactive(id, { require_ticket: true, solo: true, timeout: 60 })), id, "other mode settings do not matter");
  }
});

test("assertBuilderTicket: a missing, malformed, unknown or foreign ticket is refused with five fields", () => {
  for (const [mode, label] of [["implement", "Builder Implement"], ["manager", "Builder Manager"]] as const) {
    assert.equal(assertBuilderTicket(mode, TICKET, REPO_KEY, TICKETS), TICKET);

    for (const missing of [undefined, ""]) {
      const error = refusal(() => assertBuilderTicket(mode, missing, REPO_KEY, TICKETS), `${label} not started: a ticket is required.`);
      assert.match(error.message, /Condition: The session was not started and no checkout or lease was touched\./);
      assert.match(error.message, /Reason: no --ticket was given, and a Builder session always works on one ticket\./);
      assert.match(error.message, /Correction: Add --ticket with the exact ticket ID\./);
    }
    for (const malformed of ["pap-1", "PAP1", "PAP-", "PAP-1 ", "../PAP-1", "PAP-1;ls", "1"]) {
      const error = refusal(() => assertBuilderTicket(mode, malformed, REPO_KEY, TICKETS), `${label} not started: a ticket is required.`);
      assert.match(error.message, /Reason: the --ticket value is not a ticket ID such as PAP-123\./, malformed);
    }
    const unknown = refusal(() => assertBuilderTicket(mode, "PAP-999", REPO_KEY, TICKETS), `${label} not started: ticket PAP-999 does not belong to repository ${REPO_KEY}.`);
    assert.match(unknown.message, /Reason: ticket PAP-999 was not found in the ticket store\./);
    const foreign = refusal(() => assertBuilderTicket(mode, "OTH-7", REPO_KEY, TICKETS), `${label} not started: ticket OTH-7 does not belong to repository ${REPO_KEY}.`);
    assert.match(foreign.message, /Reason: ticket OTH-7 is in project other-project, not fixture\./);
    assert.match(foreign.message, /Source: Builder session admission, ticket and project check\./);
    const wrongRepo = refusal(() => assertBuilderTicket(mode, TICKET, "another-repo", TICKETS), `${label} not started: ticket ${TICKET} does not belong to repository another-repo.`);
    assert.match(wrongRepo.message, /Reason: ticket PAP-1 is in project fixture, not another-repo\./);
    refusal(() => assertBuilderTicket(mode, "LONG-1", REPO_KEY, fakeTickets({ "LONG-1": { id: "LONG-1", project: "p".repeat(5_000) } })), `${label} not started: ticket LONG-1 does not belong to repository ${REPO_KEY}.`);
  }
  let lookups = 0;
  const counting = { get: () => { lookups += 1; return undefined; } } as never;
  refusal(() => assertBuilderTicket("implement", "not a ticket", REPO_KEY, counting));
  assert.equal(lookups, 0, "a malformed ID never reaches the ticket store");
});

test("assertBuilderTicket reads the real ticket store by default", () => withFixture((f) => {
  const error = refusal(() => assertBuilderTicket("implement", "PAP-404", REPO_KEY), `Builder Implement not started: ticket PAP-404 does not belong to repository ${REPO_KEY}.`);
  assert.match(error.message, /was not found in the ticket store/);
  assert.equal(existsSync(leasePath(f)), false);
}));

for (const runtime of RUNTIMES) {
  test(`${runtime} Implement: admission works in the Treehouse checkout and holds its lease until release`, () => withFixture((f) => {
    const session = admitBuilderImplement(request(f, runtime, ID), { treehouse: f.treehouse, tickets: TICKETS });
    assert.equal(session.kind, "implement");
    assert.equal(session.checkout, f.checkout);
    assert.equal(session.repoKey, REPO_KEY);
    assert.equal(session.repoRoot, f.repo);
    assert.equal(session.ticket, TICKET);
    assert.deepEqual(session.treehouse, { path: f.checkout, leaseId: "lease-1", leaseHolder: `pa:${REPO_KEY}:${TICKET}` });
    assert.equal(session.gitCommonDir, join(f.repo, ".git"));
    assert.notEqual(session.gitDir, session.gitCommonDir);
    assert.equal(session.leasePath, leasePath(f));
    assert.equal(session.lease.deploymentId, ID);
    assert.equal(session.lease.runtime, runtime);
    assert.equal(session.lease.mode, "implement");
    assert.equal(session.lease.team, "builder");
    assert.equal(session.lease.ticket, TICKET);
    assert.equal(session.lease.worktreeRoot, f.checkout);
    assert.equal(session.lease.processFingerprint.pid, process.pid);
    assert.ok(Object.isFrozen(session));
    assert.deepEqual(inspectTicketCheckoutWriter(f.repo, f.checkout), { state: "live", holder: { deploymentId: ID, mode: "implement", runtime, ticket: TICKET } });
    assert.deepEqual(f.treehouseCalls.filter(args => args[0] !== "--version"), [["status", "--json"]], "the existing ticket lease is reused, not allocated again");
    assert.equal(existsSync(repositoryWriteGuardPath(f.deploymentDirectory(ID))), false, "Implement gets no write guard");
    assert.equal(existsSync(repositoryMutationLeasePath(f.repo)), false, "the canonical checkout is not leased");

    for (const other of RUNTIMES) {
      const error = refusal(() => admitBuilderImplement(request(f, other, OTHER), { treehouse: f.treehouse, tickets: TICKETS }),
        `Builder Implement not started: deployment ${ID} is already writing in the ${TICKET} checkout.`);
      assert.equal(error.holderDeploymentId, ID);
      assert.ok(error.message.includes(`deployment ${ID} (builder/implement on ${runtime}) holds the lease for ${f.checkout} and its process is alive`));
      assert.match(error.message, /Correction: Wait for deployment d-aaaaaa to finish, or have its Manager release the writer claim\./);
    }
    assert.equal(JSON.parse(readFileSync(leasePath(f), "utf8")).deploymentId, ID, "the refused launch left the holder's lease alone");

    assert.equal(session.release(), "released");
    assert.equal(existsSync(leasePath(f)), false);
    assert.deepEqual(inspectTicketCheckoutWriter(f.repo, f.checkout), { state: "absent" });
    assert.equal(session.release(), "released", "release is remembered, not repeated");

    const next = admitBuilderImplement(request(f, runtime, OTHER), { treehouse: f.treehouse, tickets: TICKETS });
    assert.equal(next.lease.deploymentId, OTHER);
    assert.equal(session.release(), "released", "a late release of the first session");
    assert.equal(JSON.parse(readFileSync(leasePath(f), "utf8")).deploymentId, OTHER, "does not free the next holder's lease");
    assert.equal(next.release(), "released");
    assert.equal(f.treehouseCalls.some(args => ["return", "prune", "destroy", "force"].includes(args[0] ?? "")), false, "the Treehouse checkout stays leased to the ticket");
    assert.equal(git(["status", "--porcelain"], f.checkout), "");
  }));

  test(`${runtime} Implement: the repository is resolved from the launch directory or --repo, and the ticket is checked first`, () => withFixture((f) => {
    const fromWorktree = admitBuilderImplement(request(f, runtime, ID, { cwd: f.checkout }), { treehouse: f.treehouse, tickets: TICKETS });
    assert.equal(fromWorktree.repoRoot, f.repo, "launching from the ticket checkout resolves its canonical repository");
    assert.equal(fromWorktree.checkout, f.checkout);
    assert.equal(fromWorktree.release(), "released");
    const explicit = admitBuilderImplement(request(f, runtime, ID, { cwd: f.dir, repo: REPO_KEY }), { treehouse: f.treehouse, tickets: TICKETS });
    assert.equal(explicit.repoRoot, f.repo);
    assert.equal(explicit.release(), "released");

    const calls = f.treehouseCalls.length;
    refusal(() => admitBuilderImplement(request(f, runtime, ID, { ticket: undefined }), { treehouse: f.treehouse, tickets: TICKETS }), "Builder Implement not started: a ticket is required.");
    refusal(() => admitBuilderImplement(request(f, runtime, ID, { ticket: "PAP-999" }), { treehouse: f.treehouse, tickets: TICKETS }), `Builder Implement not started: ticket PAP-999 does not belong to repository ${REPO_KEY}.`);
    refusal(() => admitBuilderImplement(request(f, runtime, ID, { ticket: "OTH-7" }), { treehouse: f.treehouse, tickets: TICKETS }), `Builder Implement not started: ticket OTH-7 does not belong to repository ${REPO_KEY}.`);
    assert.equal(f.treehouseCalls.length, calls, "a refused ticket never reaches Treehouse");
    assert.equal(existsSync(leasePath(f)), false);

    const unavailable = refusal(() => admitBuilderImplement(request(f, runtime, ID), { treehouse: fakeTreehouse(f.repo), tickets: TICKETS }), `Builder Implement not started: the ticket checkout for ${TICKET} is not available.`);
    assert.match(unavailable.message, /PA does not fall back to the canonical checkout/);
    assert.equal(existsSync(leasePath(f)), false);
    assert.equal(existsSync(repositoryMutationLeasePath(f.repo, "implement")), false);
  }));

  test(`${runtime} Manager: admission stays at the canonical root, writes the guard record and takes no lease`, () => withFixture((f) => {
    const directory = f.deploymentDirectory(ID);
    const session = admitBuilderManager(request(f, runtime, ID), { treehouse: f.treehouse, tickets: TICKETS });
    assert.equal(session.kind, "manager");
    assert.equal(session.repoKey, REPO_KEY);
    assert.equal(session.repoRoot, f.repo);
    assert.equal(session.ticket, TICKET);
    assert.equal(session.guardPath, join(directory, REPOSITORY_WRITE_GUARD_FILE));
    assert.equal(session.guardPath, repositoryWriteGuardPath(directory));
    assert.ok(Object.isFrozen(session) && Object.isFrozen(session.guard) && Object.isFrozen(session.guard.roots) && Object.isFrozen(session.guard.allowRoots));

    assert.equal(statSync(session.guardPath).mode & 0o777, 0o600);
    const written = parseRepositoryWriteGuardConfig(readFileSync(session.guardPath, "utf8"));
    assert.deepEqual(written, session.guard);
    assert.deepEqual(session.guard, { schemaVersion: REPOSITORY_WRITE_GUARD_SCHEMA, deploymentId: ID, roots: [f.checkout, f.repo].sort(), allowRoots: [directory], claimPath: builderWriterClaimPath(directory) });
    assert.deepEqual(observeRepositoryGuardRoots(), [f.checkout, f.repo].sort(), "registered roots plus their linked worktrees");

    assert.deepEqual(f.treehouseCalls, [], "no Treehouse call at Manager launch");
    assert.equal(existsSync(leasePath(f)), false, "no lease at Manager launch");
    assert.equal(existsSync(repositoryMutationLeasePath(f.repo)), false);
    assert.equal(existsSync(session.guard.claimPath), false);
    assert.deepEqual(readdirSync(directory), [REPOSITORY_WRITE_GUARD_FILE]);
    assert.equal(session.release(), "none", "release with no claim is a no-op");
    assert.equal(session.release(), "none");
    assert.equal(existsSync(session.guardPath), true);

    // The written record guards the canonical root and the existing worktree, and leaves the deployment directory open.
    assert.equal(evaluateRepositoryWriteGuard(written, { kind: "write", path: join(f.repo, "README.md") }).allowed, false);
    assert.equal(evaluateRepositoryWriteGuard(written, { kind: "write", path: join(f.checkout, "README.md") }).allowed, false);
    assert.equal(evaluateRepositoryWriteGuard(written, { kind: "shell", command: "git commit -am work", cwd: f.repo }).allowed, false);
    assert.deepEqual(evaluateRepositoryWriteGuard(written, { kind: "write", path: join(directory, "notes.md") }), { allowed: true });
    assert.deepEqual(evaluateRepositoryWriteGuard(written, { kind: "shell", command: "git status && git log -1 && git diff", cwd: f.repo }), { allowed: true });
    // A worktree added after launch is found through its .git pointer.
    const later = join(f.dir, "pool", "2", "repo");
    mkdirSync(join(f.dir, "pool", "2"));
    git(["worktree", "add", "--detach", later], f.repo);
    assert.equal(session.guard.roots.includes(later), false);
    assert.equal(evaluateRepositoryWriteGuard(written, { kind: "write", path: join(later, "src", "a.ts") }).allowed, false);
  }));

  test(`${runtime} Manager: launch from a linked worktree, or without a valid ticket, is refused and writes nothing`, () => withFixture((f) => {
    const directory = f.deploymentDirectory(ID);
    const linked = refusal(() => admitBuilderManager(request(f, runtime, ID, { cwd: f.checkout }), { treehouse: f.treehouse, tickets: TICKETS }),
      "Builder Manager not started: it must be launched from the repository's canonical root.");
    assert.match(linked.message, /Condition: The session was not started; nothing was changed\./);
    assert.match(linked.message, /Reason: the launch directory is a linked worktree\./);
    assert.ok(linked.message.includes(`Correction: Change to ${f.repo} and launch again.`));
    refusal(() => admitBuilderManager(request(f, runtime, ID, { cwd: join(f.checkout) , ticket: undefined }), { tickets: TICKETS }), "Builder Manager not started: it must be launched from the repository's canonical root.");

    refusal(() => admitBuilderManager(request(f, runtime, ID, { ticket: undefined }), { tickets: TICKETS }), "Builder Manager not started: a ticket is required.");
    refusal(() => admitBuilderManager(request(f, runtime, ID, { ticket: "PAP-999" }), { tickets: TICKETS }), `Builder Manager not started: ticket PAP-999 does not belong to repository ${REPO_KEY}.`);
    refusal(() => admitBuilderManager(request(f, runtime, ID, { ticket: "OTH-7" }), { tickets: TICKETS }), `Builder Manager not started: ticket OTH-7 does not belong to repository ${REPO_KEY}.`);
    assert.deepEqual(readdirSync(directory), [], "no guard record for a refused launch");
    assert.deepEqual(f.treehouseCalls, []);
    assert.equal(existsSync(leasePath(f)), false);

    const explicit = admitBuilderManager(request(f, runtime, ID, { cwd: f.dir, repo: REPO_KEY }), { tickets: TICKETS });
    assert.equal(explicit.repoRoot, f.repo, "--repo names the canonical root from anywhere");
  }));
}

test("Manager guard roots: seams, pruned worktrees and an unregistered canonical root", () => withFixture((f) => {
  const asked: string[] = [];
  const session = admitBuilderManager(request(f, "pi", ID), { tickets: TICKETS,
    listWorktrees: (root) => { asked.push(root); return [root, f.checkout, join(f.dir, "pruned-worktree")]; } });
  assert.deepEqual(asked, [f.repo]);
  assert.deepEqual(session.guard.roots, [f.checkout, f.repo].sort(), "a worktree that no longer exists is not a root");

  // The repository the Manager was resolved to is always guarded, even when the registry scan does not return it.
  writeFileSync(join(f.dir, "config", "config.yaml"), `repos:\n  gone:\n    path: ${join(f.dir, "missing")}\n    prefix: GON\n`);
  assert.deepEqual(observeRepositoryGuardRoots(), []);
  const resolved = admitBuilderManager(request(f, "pi", OTHER), { tickets: TICKETS, resolveRepository: () => ({ repoKey: REPO_KEY, repoRoot: f.repo, worktreeKind: "primary" }) });
  assert.deepEqual(resolved.guard.roots, [f.repo]);
  assert.deepEqual(resolved.guard.allowRoots, [f.deploymentDirectory(OTHER)]);
  refusal(() => admitBuilderManager(request(f, "pi", OTHER), { tickets: TICKETS, resolveRepository: () => ({ repoKey: REPO_KEY, repoRoot: f.repo, worktreeKind: "linked" }) }),
    "Builder Manager not started: it must be launched from the repository's canonical root.");
}));

test("Manager admission creates a missing deployment directory", () => withFixture((f) => {
  const directory = join(f.dir, "ai-usage", "deployments", "d-cccccc");
  const session = admitBuilderManager({ ticket: TICKET, cwd: f.repo, runtime: "pi", deploymentId: "d-cccccc", deploymentDirectory: directory }, { tickets: TICKETS });
  assert.equal(existsSync(session.guardPath), true);
}));

test("approvedPlanReferences: analysis packages and HTML reports of the ticket, nothing else", () => {
  const added = { addedAt: "2026-12-01T00:00:00.000Z", addedBy: "requirements" };
  const tickets = fakeTickets({
    "PAP-1": { id: "PAP-1", project: REPO_KEY, doc_refs: [
      { type: "attachment", path: "/art/PAP-1/r1/analysis-package.json", primary: false, ...added },
      { type: "report", path: "/art/PAP-1/r1/report.html", primary: true, title: "Report r1", ...added },
      { type: "requirements", path: "/art/PAP-1/requirements.md", primary: false, ...added },
      { type: "attachment", path: "/art/PAP-1/r2/analysis-package.json", primary: true, ordinaryArtifact: { sha256: "abc" }, ...added },
      { type: "report", path: "/art/PAP-1/r2/summary.htm", ...added },
      { type: "attachment", path: "/art/PAP-1/screenshot.png", primary: false, ...added },
      { type: "attachment", path: "/art/PAP-1/analysis-package.json.bak", primary: false, ...added },
      { type: "attachment", path: "/art/PAP-1/other-package.json", primary: false, ...added },
      { type: "attachment", path: 42, primary: false, ...added },
    ] },
    "PAP-2": { id: "PAP-2", project: REPO_KEY, doc_refs: [] },
    "PAP-3": { id: "PAP-3", project: REPO_KEY },
    "PAP-4": { id: "PAP-4", project: REPO_KEY, doc_refs: [{ type: "requirements", path: "/art/PAP-4/requirements.md", primary: true, ...added }] },
  });
  assert.deepEqual(approvedPlanReferences("PAP-1", tickets), [
    { path: "/art/PAP-1/r1/analysis-package.json", type: "attachment", primary: false },
    { path: "/art/PAP-1/r1/report.html", type: "report", primary: true },
    { path: "/art/PAP-1/r2/analysis-package.json", type: "attachment", primary: true },
    { path: "/art/PAP-1/r2/summary.htm", type: "report", primary: false },
  ]);
  for (const ticket of ["PAP-2", "PAP-3", "PAP-4", "PAP-999"]) assert.deepEqual(approvedPlanReferences(ticket, tickets), [], ticket);
  assert.deepEqual(approvedPlanReferences(undefined, tickets), []);
  assert.deepEqual(approvedPlanReferences("", tickets), []);
  assert.deepEqual(approvedPlanReferences("PAP-1", { get: () => { throw new Error("ticket store unreadable"); } } as never), []);
  let lookups = 0;
  approvedPlanReferences(undefined, { get: () => { lookups += 1; return undefined; } } as never);
  assert.equal(lookups, 0, "no ticket, no lookup");
});

test("approvedPlanReferences reads the real ticket store by default and tolerates a missing ticket", () => withFixture(() => {
  assert.deepEqual(approvedPlanReferences("PAP-404"), []);
}));
