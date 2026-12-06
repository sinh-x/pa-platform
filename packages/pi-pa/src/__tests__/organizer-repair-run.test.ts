import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { OrganizerRunBudget, ProtectedWorkflowStore, withPreparedWorkflowLocks, workflowDigest,
  type OrganizerBudgetBinding, type OrganizerBudgetCommand, type OrganizerCheckedCandidate, type OrganizerRepairProposal, type OrganizerReviewEvidence } from "@pa-platform/pa-core";
import { ORGANIZER_RUNTIME_CONTRACT, inspectOrganizerPair } from "../organizer-pair.js";
import { runOrganizerRepairCycle, type OrganizerRepairRunOwner } from "../organizer-repair-run.js";

const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const stub = (n: number): OrganizerCheckedCandidate => ({ candidateSha: String(n).repeat(40), treeSha256: hash(["tree", n]), sealSha256: hash(["seal", n]) });
const locks = { repository: <T>(run: () => T) => run(), worktree: <T>(run: () => T) => run() };
const findings = (candidate: OrganizerCheckedCandidate, intentSha256: string): OrganizerReviewEvidence => ({ ...candidate, intentSha256,
  findingsSha256: hash(["findings", intentSha256, candidate]), deviates: ["AC-01"], unverified: [] });
const proposalFor = (id: string, initial: OrganizerReviewEvidence): OrganizerRepairProposal => ({ repairId: id, candidateSha: initial.candidateSha,
  findingsSha256: initial.findingsSha256, criterion: "AC-01", path: "alpha/item.ts", expectedSha256: hash(["before", id]), replacementSha256: hash(["after", id]) });
function fixture(t: TestContext, repairCap: number) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pap353-repair-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binding: OrganizerBudgetBinding = { runId: "fixture-run", ticket: "EX-1", subjectSha256: hash("approved"), worktreeSha256: hash(root), repairCap, scopes: ["alpha"], criteria: ["FR-01", "AC-01"] };
  const open = (bind = binding) => new OrganizerRunBudget(new ProtectedWorkflowStore(root), bind);
  const locked: OrganizerRepairRunOwner["locked"] = use => withPreparedWorkflowLocks(locks, scope => use(open(), scope));
  const add = (command: OrganizerBudgetCommand) => locked((budget, scope) => budget.record(scope, command));
  const start = (candidate = stub(1)) => {
    const intentSha256 = hash(["initial", candidate]), first = findings(candidate, intentSha256);
    add({ kind: "initial-review", candidate, intentSha256 }); add({ kind: "review-observed", review: first });
    return first;
  };
  return { root, binding, open, locked, add, start };
}

test("PAP-353 cap zero, wrong scope, no progress, and changed approved subject cannot restart the budget", t => {
  const f = fixture(t, 0), prior = f.start(), proposed = proposalFor("first", prior);
  assert.throws(() => f.add({ kind: "repair-reserved", proposal: proposed }), /BUDGET_EXHAUSTED/);
  assert.throws(() => f.add({ kind: "repair-reserved", proposal: { ...proposed, path: "beta/file.ts" } }), /BUDGET_MATERIAL_CHANGE/);
  assert.throws(() => f.add({ kind: "repair-reserved", proposal: { ...proposed, replacementSha256: proposed.expectedSha256 } }), /BUDGET_NO_PROGRESS/);
  assert.throws(() => f.open({ ...f.binding, subjectSha256: hash("fresh approval") }).status(), /BUDGET_CONFLICT/);
  assert.throws(() => f.open({ ...f.binding, repairCap: 3 }).status(), /BUDGET_CONFLICT/);
  assert.equal(f.open().status().cycles.length, 0);
});

test("PAP-353 three distinct repairs reserve three paired Reviews; fourth repair and fifth Review cannot start", t => {
  const f = fixture(t, 3);
  let prior = f.start();
  for (let n = 2; n <= 4; n++) {
    const repairId = `repair-${n}`, proposal = proposalFor(repairId, prior), candidate = stub(n), intentSha256 = hash(["pair", n]);
    assert.equal(f.add({ kind: "repair-reserved", proposal }).replayed, false);
    assert.equal(f.add({ kind: "repair-reserved", proposal }).replayed, true);
    assert.throws(() => f.add({ kind: "paired-review", repairId, intentSha256 }), /BUDGET_UNSETTLED/);
    f.add({ kind: "repair-dispatch", repairId });
    assert.throws(() => f.add({ kind: "repair-candidate", repairId, candidate: stub(1) }), /BUDGET_NO_PROGRESS/);
    f.add({ kind: "repair-candidate", repairId, candidate });
    // The last pre-charged Review remains usable when no unreserved capacity remains.
    f.add({ kind: "paired-review", repairId, intentSha256 });
    prior = findings(candidate, intentSha256); f.add({ kind: "review-observed", review: prior });
  }
  assert.throws(() => f.add({ kind: "repair-reserved", proposal: proposalFor("fourth", prior) }), /BUDGET_EXHAUSTED/);
  assert.throws(() => f.add({ kind: "paired-review", repairId: "repair-4", intentSha256: hash("fifth") }), /BUDGET_CONFLICT/);
  assert.equal(f.open().status().cycles.length, 3);
  assert.ok(f.open().status().cycles.every(cycle => cycle.review));
});

test("PAP-353 a persisted repair and paired Review each reconcile after lost replies without consuming a second slot", async t => {
  const f = fixture(t, 1), worktree = join(f.root, "worktree");
  mkdirSync(join(worktree, "alpha"), { recursive: true });
  const source = join(worktree, "alpha", "item.ts"), original = "export const value = 1;\n", repaired = "export const value = 2;\n";
  const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd: worktree, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "-b", "fixture"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  const commit = () => { git("add", "--", "alpha/item.ts"); git("commit", "-m", "fixture"); };
  writeFileSync(source, original); commit();
  const checked = (): OrganizerCheckedCandidate => {
    const candidateSha = git("rev-parse", "HEAD");
    const bytes = readFileSync(source);
    assert.equal(git("status", "--porcelain"), "");
    const treeSha256 = workflowDigest(bytes);
    return { candidateSha, treeSha256, sealSha256: hash(["fixture actual check", candidateSha, treeSha256]) };
  };
  const prior = f.start(checked());
  const proposal = { ...proposalFor("first-repair", prior), expectedSha256: workflowDigest(original), replacementSha256: workflowDigest(repaired) };
  const receipt = join(f.root, "fixture-paired-review.txt");
  let repairs = 0, reviews = 0;
  const reviewer = hash("fixture reviewer");
  const pair = Buffer.from(JSON.stringify({ schemaVersion: "pa-organizer-runtime-selection/v1", runtime: ORGANIZER_RUNTIME_CONTRACT,
    worker: "bounded-effects/v1", review: "reviewer/auto", repair: "paired-reservations/v1", reviewerSelectionSha256: reviewer }));
  const owner: OrganizerRepairRunOwner = {
    subjectSha256: f.binding.subjectSha256, locked: f.locked, reviewerSelection: () => reviewer, pairBytes: () => pair,
    authorizeRepair(p) { assert.equal(p.path, "alpha/item.ts"); assert.equal(git("rev-parse", "HEAD"), p.candidateSha); assert.equal(workflowDigest(readFileSync(source)), p.expectedSha256); },
    async dispatchRepair(_p, reread) {
      reread(); repairs++; writeFileSync(source, repaired); commit();
      throw new Error("fixture repair reply lost");
    },
    async observeRepair() { return { state: "checked", candidate: checked() }; },
    verifyRepair(p, seen) { return hash(seen.candidate) === hash(checked()) && seen.candidate.treeSha256 === p.replacementSha256; },
    async dispatchReview(intent, reread) {
      reread(); reviews++;
      const read = execFileSync(process.execPath, ["-e", 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', source]);
      assert.equal(workflowDigest(read), intent.candidate.treeSha256);
      writeFileSync(receipt, JSON.stringify({ ...findings(intent.candidate, intent.intentSha256), deviates: [] }), { flag: "wx", mode: 0o600 });
      throw new Error("fixture paired Review reply lost");
    },
    async observeReview() { return JSON.parse(readFileSync(receipt, "utf8")) as OrganizerReviewEvidence; },
    verifyReview(intent, seen) { return intent.intentSha256 === seen.intentSha256 && intent.candidate.candidateSha === checked().candidateSha; },
  };
  await assert.rejects(runOrganizerRepairCycle(owner, proposal), /fixture repair reply lost/);
  // A new Node incarnation sees the charged repair and does not initialize a new budget.
  const child = `import {OrganizerRunBudget,ProtectedWorkflowStore} from '@pa-platform/pa-core';
    const b=new OrganizerRunBudget(new ProtectedWorkflowStore(process.argv[1]),JSON.parse(process.argv[2]));
    process.stdout.write(JSON.stringify(b.status()));`;
  const restart = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child, f.root, JSON.stringify(f.binding)], { encoding: "utf8" }));
  assert.equal(restart.cycles.length, 1); assert.equal(restart.cycles[0].dispatched, true);
  await assert.rejects(runOrganizerRepairCycle(owner, proposal), /fixture paired Review reply lost/);
  const result = await runOrganizerRepairCycle(owner, proposal);
  assert.equal(result.outcome, "review-observed");
  assert.equal(repairs, 1); assert.equal(reviews, 1);
  assert.equal(f.open().status().initial?.review?.candidateSha, prior.candidateSha);
  assert.notEqual(f.open().status().cycles[0]?.review?.candidateSha, prior.candidateSha);
  assert.equal(readFileSync(source, "utf8"), repaired);
});

test("PAP-353 compatible and incompatible configuration use identical runtime bytes without enabling Organizer", () => {
  const profile = hash("isolated reviewer owner"), pair = { schemaVersion: "pa-organizer-runtime-selection/v1", runtime: ORGANIZER_RUNTIME_CONTRACT,
    worker: "bounded-effects/v1", review: "reviewer/auto", repair: "paired-reservations/v1", reviewerSelectionSha256: profile };
  const inspect = (input: unknown, expected = profile) => inspectOrganizerPair(Buffer.from(JSON.stringify(input)), expected);
  assert.equal(inspect(pair).compatible, true);
  assert.equal(inspect(pair).executionAdmitted, false);
  for (const change of [{ runtime: "unsupported" }, { review: "requirements/review-auto" }, { repair: "unbounded" }, { enabled: true }]) assert.deepEqual(inspect({ ...pair, ...change }), { compatible: false, executionAdmitted: false });
  assert.equal(inspect(pair, hash("different")).compatible, false);
});
