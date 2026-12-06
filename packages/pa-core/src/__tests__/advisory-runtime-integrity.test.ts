import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireRepositoryMutationLease, captureRepositoryGitSnapshot, releaseRepositoryMutationLease, beginAdvisoryRepositoryOperation, registerRepositoryMutationBorrower, runWithNativeOrganizerMoveCustody, runWithNativeScopedImplementCustody, withAdvisoryRepositoryOwner } from "../deploy/repository-admission.js";
import { acquireRepositoryTicketSlot } from "../deploy/ticket-concurrency.js";
import { emitStartedEvent, emitPidEvent } from "../deploy/events.js";
import { ensureDeployDir } from "../deploy/paths.js";
import { closeDb } from "../registry/index.js";
import { ADVISORY_RUNTIME_VERSION, executeOperation, executeAdvisoryFile } from "../operations/service.js";
import { resolveAdvisoryOperationHost } from "../operations/host.js";
import { advisoryStartFromEvents } from "../operations/runtime.js";
import { AdvisoryFiles } from "../operations/files.js";
import { operationExitCode } from "../operations/result.js";
import type { RegistryEvent } from "../types.js";

function git(root: string, ...args: string[]): string { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
const approvedOrganizer = `organizer/v1:fixture-run:fixture-decision:${"b".repeat(64)}`;
const fixtureAuthority = () => {}; // Production rereads the native protected package.
async function fixture(run: (f: { root: string; repo: string; worktree: string; context: { deploymentId: string; repoRoot: string; worktreeRoot: string }; token: string }) => Promise<void>,
  note = ADVISORY_RUNTIME_VERSION): Promise<void> {
  const env = { ...process.env }, cwd = process.cwd(), root = mkdtempSync(join(tmpdir(), "pap277-integrity-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("PA_") && key !== "PA_SQLITE_NATIVE_BINDING") delete process.env[key];
  try {
    Object.assign(process.env, { PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), PA_PLATFORM_CONFIG: join(root, "config") });
    const repo = join(root, "repo"), worktree = join(root, "task"); mkdirSync(repo); mkdirSync(join(root, "config"));
    git(repo, "init", "-b", "develop"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, "fixture.txt"), "before\n"); git(repo, "add", "fixture.txt"); git(repo, "commit", "-m", "fixture");
    git(repo, "worktree", "add", "-b", "feature/EX-1-fixture", worktree);
    writeFileSync(join(root, "config/config.yaml"), JSON.stringify({ repos: { example: { path: repo, prefix: "EX" } } }));
    const deploymentId = "d-123abc", deploymentDirectory = ensureDeployDir(deploymentId);
    const slot = acquireRepositoryTicketSlot({ canonicalRepoKey: "example", canonicalRepoRoot: repo, ticket: "EX-1", deploymentId, deploymentDirectory });
    assert.equal(slot.status, "acquired"); if (slot.status !== "acquired") throw new Error("fixture slot");
    const snapshot = captureRepositoryGitSnapshot(worktree);
    const lease = acquireRepositoryMutationLease({ canonicalRepoKey: "example", canonicalRepoRoot: repo, worktreeRoot: worktree, deploymentId, deploymentDirectory, runtime: "pi", team: "builder", mode: "orchestrator", ticket: "EX-1",
      expectedGitDir: join(repo, ".git/worktrees/task"), expectedGitCommonDir: join(repo, ".git") });
    assert.equal(lease.status, "acquired"); if (lease.status !== "acquired") throw new Error("fixture lease");
    emitStartedEvent({ deploymentId, team: "builder", mode: "orchestrator", runtime: "pi", binary: "ppa", repo: worktree, repoRoot: repo, worktreeRoot: worktree,
      ticketId: "EX-1", builderAuthority: "orchestrator", treehousePath: worktree, treehouseLeaseId: "fixture-lease", treehouseLeaseHolder: "pa:example:EX-1", branchState: "materialized", branchBaseSha: snapshot.head, branchHeadSha: snapshot.head,
      ticketSlotId: slot.slot.slotId, repositoryPermit: slot.slot.repositoryPermit, note });
    emitPidEvent({ deploymentId, team: "builder", pid: process.pid });
    Object.assign(process.env, { PA_DEPLOYMENT_ID: deploymentId, PA_DEPLOYMENT_DIR: deploymentDirectory }); process.chdir(worktree);
    await run({ root, repo, worktree, context: { deploymentId, repoRoot: repo, worktreeRoot: worktree }, token: lease.lease.ownershipToken });
  } finally { process.chdir(cwd); closeDb(); process.env = env; rmSync(root, { recursive: true, force: true }); }
}
test("native new-run owner: fail, inspect, atomic edit, rerun and local commit without setup/catalogue/plan", async () => fixture(async f => {
  const host = resolveAdvisoryOperationHost("pi")!;
  assert.ok(host); assert.equal(existsSync(join(f.worktree, ".pa")), false);
  const fail = await executeOperation('{"action":"run","command":"exit 12"}', "pi", host);
  assert.equal(fail.outcome, "failed"); assert.equal(operationExitCode(fail), 1);
  const original = JSON.stringify(fail);
  const file = await executeAdvisoryFile(host, "edit", { path: "fixture.txt" }, async files => { files.file(join(f.worktree, "fixture.txt"), "after\n"); return { complete: true }; });
  assert.equal(file.outcome, "passed"); assert.equal(readFileSync(join(f.worktree, "fixture.txt"), "utf8"), "after\n");
  for (const command of ["pwd", "exit 0", "git add -- fixture.txt", "git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m repaired"]) {
    assert.equal((await executeOperation(JSON.stringify({ action: "run", command }), "pi", host)).outcome, "passed", command);
  }
  assert.equal(JSON.stringify(fail), original);
  const denied = await executeOperation('{"action":"run","command":"rm fixture.txt"}', "pi", host);
  assert.equal(denied.enforcement, "denied"); assert.equal(existsSync(join(f.worktree, "fixture.txt")), true);
  assert.equal((await executeOperation('{"action":"run","command":"pwd"}', "pi", host)).outcome, "passed");
  const timeout = await executeOperation('{"action":"run","command":"sleep 5","timeoutSeconds":0.05}', "pi", host);
  assert.equal(timeout.completion, "timed-out"); assert.equal(operationExitCode(timeout), 124); assert.equal(timeout.process?.cleanup, "settled");
  assert.equal((await executeOperation('{"action":"run","command":"pwd"}', "pi", host)).outcome, "passed");
}));
test("32 real processes reserve the SAME existing lease operation: one winner,31 conflicts; uncertainty keeps custody,not reads", async () => fixture(async f => {
  const moduleUrl = new URL("../deploy/repository-admission.ts", import.meta.url).href;
  const script = `import { beginAdvisoryRepositoryOperation } from ${JSON.stringify(moduleUrl)};
    try { beginAdvisoryRepositoryOperation(JSON.parse(process.argv[1]), {id:'contender-'+process.pid,inputSha256:'a'.repeat(64),intentRef:'fixture:unsettled'}); console.log('winner'); }
    catch { console.log('conflict'); }`;
  const results = await Promise.all(Array.from({ length: 32 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script, JSON.stringify(f.context)], { cwd: f.worktree, env: process.env });
    let output = "", error = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { error += chunk; });
    child.on("error", reject); child.on("close", code => code === 0 ? resolve(output.trim()) : reject(new Error(error)));
  })));
  assert.equal(results.filter(s => s === "winner").length, 1); assert.equal(results.filter(s => s === "conflict").length, 31);
  assert.throws(() => beginAdvisoryRepositoryOperation(f.context, { id: "second", inputSha256: "a".repeat(64), intentRef: "fixture:second" }));
  assert.equal(readFileSync(join(f.worktree, "fixture.txt"), "utf8"), "before\n");
  assert.ok(captureRepositoryGitSnapshot(f.worktree).head);
  const retained = withAdvisoryRepositoryOwner(f.context, lease => JSON.stringify(lease));
  const host = resolveAdvisoryOperationHost("pi");
  for (const command of ["pwd", "git status --short"]) assert.equal((await executeOperation(JSON.stringify({ action: "run", command }), "pi", host)).outcome, "passed");
  assert.equal(withAdvisoryRepositoryOwner(f.context, lease => JSON.stringify(lease)), retained, "safe diagnosis never rewrites the uncertain writer");
  assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: f.repo, worktreeRoot: f.worktree, ownershipToken: f.token }).status, "invalid-evidence");
}));
test("native scoped custody fences existing direct and borrower writers, then replays exact settlement", async () => fixture(async f => {
  const scope = join(f.worktree, "alpha"); mkdirSync(scope);
  const headSha = captureRepositoryGitSnapshot(f.worktree).head;
  const inputSha256 = "1".repeat(64);
  const intent = { ticket: "EX-1", headSha, attemptId: "scope-1", subjectSha256: "b".repeat(64), workers: [{ scope: "alpha", inputSha256 }] };
  const legacy = { ...f.context, parentDeploymentId: f.context.deploymentId, deploymentId: "d-332abc", deploymentDirectory: f.root,
    canonicalRepoKey: "example", canonicalRepoRoot: f.repo, runtime: "pi" as const, team: "builder", mode: "implement", launchMode: "background" as const,
    ticket: "EX-1", branch: "feature/EX-1-fixture", timeoutSeconds: 60 };
  const result = await runWithNativeScopedImplementCustody(f.context, intent, fixtureAuthority, async batch => {
    assert.throws(() => beginAdvisoryRepositoryOperation(f.context, { id: "overlap", inputSha256, intentRef: "test:overlap" }), /ADVISORY_CALLER_UNPROVEN/);
    const borrow = registerRepositoryMutationBorrower(legacy);
    assert.equal(borrow.status, "rejected");
    if (borrow.status === "rejected") assert.equal(borrow.category, "settlement-pending");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: f.repo, worktreeRoot: f.worktree, ownershipToken: f.token }).status, "invalid-evidence");
    assert.throws(() => batch.effect("alpha", "2".repeat(64), () => assert.fail("wrong input ran")), /SCOPED_IMPLEMENT_EFFECT_NOT_ADMITTED/);
    batch.effect("alpha", inputSha256, () => { writeFileSync(join(scope, "result"), "written once"); return "applied"; });
    assert.throws(() => batch.effect("alpha", inputSha256, () => assert.fail("same scope ran twice")), /SCOPED_IMPLEMENT_EFFECT_NOT_ADMITTED/);
    batch.confirmFenced();
  });
  assert.deepEqual(result, { replayed: false, outcomes: { alpha: "applied" } });
  assert.deepEqual(await runWithNativeScopedImplementCustody(f.context, intent, fixtureAuthority, async () => assert.fail("settled attempt relaunched")), { replayed: true, outcomes: result.outcomes });
  await assert.rejects(runWithNativeScopedImplementCustody(f.context, { ...intent, subjectSha256: "c".repeat(64) }, fixtureAuthority, async () => assert.fail("changed subject ran")), /SCOPED_IMPLEMENT_CALLER_UNPROVEN/);
  assert.equal(readFileSync(join(scope, "result"), "utf8"), "written once");
}, approvedOrganizer));
test("native scoped custody retains uncertain effects and never relaunches or releases them", async () => fixture(async f => {
  const scope = join(f.worktree, "alpha"); mkdirSync(scope);
  const inputSha256 = "1".repeat(64);
  const intent = { ticket: "EX-1", headSha: captureRepositoryGitSnapshot(f.worktree).head, attemptId: "unknown", subjectSha256: "b".repeat(64), workers: [{ scope: "alpha", inputSha256 }] };
  await assert.rejects(runWithNativeScopedImplementCustody(f.context, intent, fixtureAuthority, async batch => {
    batch.effect("alpha", inputSha256, () => { writeFileSync(join(scope, "result"), "keep this"); throw new Error("fixture interruption"); });
  }), /fixture interruption/);
  for (const attemptId of [intent.attemptId, "new-attempt"]) {
    await assert.rejects(runWithNativeScopedImplementCustody(f.context, { ...intent, attemptId }, fixtureAuthority, async () => assert.fail("uncertain scope ran again")), /SCOPED_IMPLEMENT_UNSETTLED/);
  }
  assert.throws(() => runWithNativeOrganizerMoveCustody(f.context, { ...intent, inputSha256, moveId: "early" }, {
    authorize: fixtureAuthority, prepare: () => assert.fail("unsettled custody permitted a move"), observe: () => assert.fail("uncertain worker resolved as move"),
  }), /SCOPED_IMPLEMENT_UNSETTLED/);
  assert.throws(() => withAdvisoryRepositoryOwner(f.context, () => assert.fail("legacy owner bypassed custody")), /ADVISORY_CALLER_UNPROVEN/);
  assert.equal(readFileSync(join(scope, "result"), "utf8"), "keep this");
}, approvedOrganizer));

test("PAP-353 native fence reconciles lost worker reply before exclusive move; move resumes the original intent", async () => fixture(async f => {
  const alpha = join(f.worktree, "alpha"), beta = join(f.worktree, "beta"); mkdirSync(alpha); mkdirSync(beta);
  const headSha = captureRepositoryGitSnapshot(f.worktree).head, subjectSha256 = "b".repeat(64), inputSha256 = "1".repeat(64);
  const source = join(alpha, "from"), destination = join(beta, "to");
  const worker = { ticket: "EX-1", headSha, subjectSha256, attemptId: "source-phase", workers: [{ scope: "alpha", inputSha256 }] };
  const move = { ticket: "EX-1", headSha, subjectSha256, moveId: "approved-move", inputSha256, predecessor: { kind: "batch" as const, id: worker.attemptId } };
  let dispatched = 0;
  const proof = { authorize: fixtureAuthority, prepare: () => ({ before: "a".repeat(64), after: "c".repeat(64), apply() {
    ++dispatched; renameSync(source, destination); throw new Error("move reply lost");
  } }), observe: () => (existsSync(source) ? "a" : "c").repeat(64) };
  const requestMove = () => runWithNativeOrganizerMoveCustody(f.context, move, proof);
  await assert.rejects(runWithNativeScopedImplementCustody(f.context, worker, fixtureAuthority, async batch => {
    assert.throws(requestMove, /SCOPED_IMPLEMENT_PREDECESSOR_UNSETTLED/);
    batch.effect("alpha", inputSha256, () => { writeFileSync(source, "unchanged by replay"); return "applied"; });
    batch.confirmFenced();
    assert.throws(requestMove, /SCOPED_IMPLEMENT_PREDECESSOR_UNSETTLED/);
    throw new Error("worker reply lost");
  }), /worker reply lost/);
  assert.throws(requestMove, /SCOPED_IMPLEMENT_PREDECESSOR_UNSETTLED/);
  assert.deepEqual(await runWithNativeScopedImplementCustody(f.context, worker, fixtureAuthority, async () => assert.fail("duplicate worker")),
    { replayed: true, outcomes: { alpha: "applied" } });
  assert.throws(requestMove, /move reply lost/);
  await assert.rejects(runWithNativeScopedImplementCustody(f.context, { ...worker, attemptId: "contender" }, fixtureAuthority, async () => assert.fail("competing worker")), /SCOPED_IMPLEMENT_UNSETTLED/);
  assert.deepEqual(requestMove(), { replayed: true, outcome: "applied" });
  assert.deepEqual(requestMove(), { replayed: true, outcome: "applied" });
  assert.equal(dispatched, 1);
  assert.equal(readFileSync(destination, "utf8"), "unchanged by replay");
  assert.equal(readFileSync(join(f.worktree, "fixture.txt"), "utf8"), "before\n");
  assert.equal(captureRepositoryGitSnapshot(f.worktree).head, headSha);
}, approvedOrganizer));
test("native path boundary refuses traversal,protected metadata,symlinks and hardlink aliases before mutation", async () => fixture(async f => {
  const files = new AdvisoryFiles(f.worktree), external = join(f.root, "external.txt"); writeFileSync(external, "private fixture");
  symlinkSync(external, join(f.worktree, "alias")); linkSync(external, join(f.worktree, "alias-hard"));
  for (const path of ["../external.txt", ".git/config", "../task/fixture.txt", ".env", "alias", "alias-hard"]) assert.throws(() => files.file(`${f.worktree}/${path}`, "changed"));
  assert.equal(readFileSync(external, "utf8"), "private fixture");
  assert.equal((await executeOperation('{"action":"run","command":"pwd"}', "pi", resolveAdvisoryOperationHost("pi"))).outcome, "passed");
}));
test("unmarked,pinned,resumed,ambiguous,rogue or spoofed projections never upgrade retained start bytes", () => {
  const start: RegistryEvent = { deployment_id: "d-123abc", team: "builder", event: "started", timestamp: "2026-11-05T00:00:00.000Z", repo: "/fixture", repo_root: "/fixture", worktree_root: "/fixture", runtime: "pi", binary: "ppa", note: ADVISORY_RUNTIME_VERSION };
  const cases: RegistryEvent[][] = [[{ ...start, note: undefined }], [{ ...start, note: "ordinary-native-execution/v1" }], [{ ...start, resumed_from_deployment_id: "d-111111" }], [{ ...start, parent_deployment_id: "d-111111" }], [{ ...start, rogue_one: true }], [start, start], [{ ...start, note: undefined }, { ...start, event: "updated" }]];
  for (const events of cases) { const before = JSON.stringify(events); assert.equal(advisoryStartFromEvents(events), null); assert.equal(JSON.stringify(events), before); }
  assert.equal(advisoryStartFromEvents([start]), start);
});
