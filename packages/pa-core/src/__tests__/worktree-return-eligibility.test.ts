// PAP-433 V1: shared read-only eligibility against a real disposable Treehouse
// pool (P0 fixture, two submodules). Each case names its acceptance criterion and
// asserts the exact verdict and single reason. No operator pool is observed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { TreehouseLeaseEvidence } from "../deploy/treehouse.js";
import { evaluateWorktreeReturn, type CheckoutOwnerObservation, type EligibilityInput } from "../worktree-return/eligibility.js";
import { isManifestPattern, manifestMatches, parseWorktreeBindings, WorktreeReturnStateError, type WorktreeBinding } from "../worktree-return/state.js";
import { fixtureRows, createTreehousePoolFixture, POOL_REPO_KEY, type TreehousePoolFixture } from "./treehouse-pool-fixture.js";

const MANIFEST = ["dist/**", "node_modules/**"];
const IGNORE = ".pre-commit-config.yaml\ndist/\nnode_modules/\n.env.local\n";

describe("PAP-433 V1 worktree-return eligibility (disposable Treehouse pool)", () => {
  let pool: TreehousePoolFixture;
  const statuses = new Map<string, string>();
  const bindings: WorktreeBinding[] = [];
  let owners: CheckoutOwnerObservation[] = [];
  const git = (args: readonly string[], cwd: string) => pool.git(args, cwd);
  const commit = (dir: string, file: string, content: string, message: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
    git(["add", "--", file], dir);
    git(["commit", "-q", "-m", message], dir);
  };
  /** Lease a slot for `ticket`, create the feature branch and record the binding. */
  const slot = (ticket: string, branch: string, status = "done"): TreehouseLeaseEvidence => {
    const lease = pool.lease(ticket);
    git(["checkout", "-q", "-b", branch], lease.path);
    statuses.set(ticket, status);
    bindings.push({ repoKey: POOL_REPO_KEY, ticket, leaseId: lease.leaseId, leaseHolder: lease.leaseHolder, path: lease.path, branch });
    return lease;
  };
  const evaluate = (lease: TreehouseLeaseEvidence, extra: Partial<EligibilityInput> = {}) => {
    const observed = extra.pool ?? fixtureRows(pool);
    const current = observed.find(row => row.path === lease.path);
    assert.ok(current, `slot ${lease.path} is in the pool`);
    return evaluateWorktreeReturn({
      repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", slot: current, pool: observed, bindings, manifest: MANIFEST,
      ticketStatus: ticket => statuses.get(ticket), owners: () => owners, processAlive: () => false, gitEnv: pool.env, ...extra,
    });
  };
  const squashIntoDevelop = (branch: string): string => {
    git(["merge", "-q", "--squash", branch], pool.repo);
    git(["commit", "-q", "-m", `squash ${branch}`], pool.repo);
    return git(["rev-parse", "HEAD"], pool.repo);
  };

  // PAP-432-shaped slot: two commits squashed into develop, ignored generated data.
  let squashed: TreehouseLeaseEvidence;
  let squashCommit: string;

  before(() => {
    pool = createTreehousePoolFixture();
    squashed = slot("PAP-1", "feature/PAP-1-squash");
    commit(squashed.path, ".gitignore", IGNORE, "ignore generated data");
    commit(squashed.path, "src/feature.txt", "feature\n", "feature");
    squashCommit = squashIntoDevelop("feature/PAP-1-squash");
    commit(pool.repo, "later.txt", "later\n", "later develop work");
    mkdirSync(join(squashed.path, "dist"), { recursive: true });
    writeFileSync(join(squashed.path, "dist/bundle.js"), "bundle\n");
    mkdirSync(join(squashed.path, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(squashed.path, "node_modules/pkg/index.js"), "pkg\n");
  });
  after(() => pool?.cleanup());

  it("AC4.1 strict squash, clean pinned submodules, manifest-only ignored data -> generated-to-move with proof 'squash <C>'", () => {
    const result = evaluate(squashed);
    assert.equal(result.verdict, "generated-to-move", result.reason);
    assert.equal(result.proof, `squash ${squashCommit}`);
    assert.deepEqual([...result.generated].sort(), ["dist/", "node_modules/"]);
    assert.equal(result.reason, "integrated; 2 generated paths to move");
    assert.equal(result.ticket, "PAP-1");
    assert.equal(result.branch, "feature/PAP-1-squash");
    assert.equal(result.tip, git(["rev-parse", "HEAD"], squashed.path));
  });

  it("ordinary eligibility still requires manifest coverage for the generated Nix link", () => {
    const link = join(squashed.path, ".pre-commit-config.yaml");
    symlinkSync("/nix/store/" + "a".repeat(32) + "-pre-commit-config.json", link);
    try {
      assert.equal(evaluate(squashed).reason, "unknown ignored path .pre-commit-config.yaml");
    } finally { rmSync(link); }
  });

  it("AC4.2 unknown ignored path .env.local -> needs-review", () => {
    writeFileSync(join(squashed.path, ".env.local"), "SECRET=x\n");
    try {
      const result = evaluate(squashed);
      assert.equal(result.verdict, "needs-review");
      assert.equal(result.reason, "unknown ignored path .env.local");
      assert.deepEqual(result.generated, []);
    } finally { rmSync(join(squashed.path, ".env.local")); }
  });

  it("AC4.4 dirty submodule -> needs-review naming the submodule", () => {
    writeFileSync(join(squashed.path, "mods/alpha/README.md"), "changed\n");
    try {
      const result = evaluate(squashed);
      assert.equal(result.verdict, "needs-review");
      assert.equal(result.reason, "submodule mods/alpha has changes (mods/alpha/README.md)");
    } finally { git(["checkout", "-q", "--", "README.md"], join(squashed.path, "mods/alpha")); }
    writeFileSync(join(squashed.path, "mods/beta/untracked.txt"), "x\n");
    try { assert.equal(evaluate(squashed).reason, "submodule mods/beta has changes (mods/beta/untracked.txt)"); }
    finally { rmSync(join(squashed.path, "mods/beta/untracked.txt")); }
  });

  it("AC4.5 index.lock -> needs-review 'Git lock index.lock', also inside a submodule gitdir", () => {
    const gitDir = git(["rev-parse", "--absolute-git-dir"], squashed.path);
    writeFileSync(join(gitDir, "index.lock"), "");
    try {
      const result = evaluate(squashed);
      assert.equal(result.verdict, "needs-review");
      assert.equal(result.reason, "Git lock index.lock");
    } finally { rmSync(join(gitDir, "index.lock")); }
    const subGitDir = git(["rev-parse", "--absolute-git-dir"], join(squashed.path, "mods/beta"));
    writeFileSync(join(subGitDir, "index.lock"), "");
    try { assert.equal(evaluate(squashed).reason, "Git lock index.lock in submodule mods/beta"); }
    finally { rmSync(join(subGitDir, "index.lock")); }
    writeFileSync(join(gitDir, "MERGE_HEAD"), `${squashCommit}\n`);
    try { assert.equal(evaluate(squashed).reason, "Git operation MERGE_HEAD in progress"); }
    finally { rmSync(join(gitDir, "MERGE_HEAD")); }
  });

  it("additional Git locks and active rebase prevent a return", () => {
    // Capture the slot before introducing the Git hazard. Legacy status
    // itself rejects extra fields during a rebase, before the Git checks.
    const observed = fixtureRows(pool);
    const admin = git(["rev-parse", "--absolute-git-dir"], squashed.path);
    for (const [base, name] of [[admin, "HEAD.lock"], [join(pool.repo, ".git"), "packed-refs.lock"]] as const) {
      writeFileSync(join(base, name), "");
      try { assert.equal(evaluate(squashed, {pool: observed}).reason, "Git lock " + name); }
      finally { rmSync(join(base, name)); }
    }
    mkdirSync(join(admin, "rebase-merge"));
    try { assert.equal(evaluate(squashed, {pool: observed}).reason, "Git operation rebase-merge in progress"); }
    finally { rmSync(join(admin, "rebase-merge"), {recursive: true}); }
  });

  it("additional flags, undeclared submodules and non-ASCII names cannot hide changes", () => {
    const local = (args: string[]) => git(args, squashed.path);
    local(["update-index", "--assume-unchanged", "src/feature.txt"]);
    try { assert.equal(evaluate(squashed).reason, "assume-unchanged flag on src/feature.txt"); }
    finally { local(["update-index", "--no-assume-unchanged", "src/feature.txt"]); }
    const name = "tài liệu";
    writeFileSync(join(squashed.path, name), "keep");
    try { assert.equal(evaluate(squashed).reason, "untracked file " + name); }
    finally { rmSync(join(squashed.path, name)); }
    local(["update-index", "--add", "--cacheinfo", "160000," + squashCommit + ",extra"]);
    try { assert.equal(evaluate(squashed).reason, "gitlink extra is not declared in .gitmodules"); }
    finally { local(["update-index", "--force-remove", "extra"]); }
  });

  it("AC4.6 PA deployment using the checkout -> in-use", () => {
    owners = [{ deployId: "d-aaaaaa", status: "running", pid: 4242, paths: [squashed.path] }];
    try {
      const result = evaluate(squashed);
      assert.equal(result.verdict, "in-use");
      assert.equal(result.reason, "deployment d-aaaaaa is running in the checkout");
      assert.equal(evaluate(squashed, { owners: () => [{ deployId: "d-bbbbbb", status: "success", pid: 4242, paths: [squashed.path] }], processAlive: () => true }).reason,
        "deployment d-bbbbbb process 4242 is still running");
      assert.equal(evaluate(squashed, { owners: () => { throw new Error("registry locked"); } }).reason, "could not observe deployment registry");
    } finally { owners = []; }
    // A finished deployment whose process is gone does not veto.
    assert.equal(evaluate(squashed, { owners: () => [{ deployId: "d-cccccc", status: "success", pid: 4242, paths: [squashed.path] }] }).verdict, "generated-to-move");
  });

  it("AC4.6 live process in the slot -> in-use (Treehouse process count)", async () => {
    const child = spawn("sleep", ["30"], { cwd: squashed.path, env: pool.env, stdio: "ignore" });
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      const result = evaluate(squashed);
      assert.equal(result.verdict, "in-use", result.reason);
      assert.match(result.reason, /^\d+ process(?:es)? running in the checkout$/);
    } finally { child.kill("SIGKILL"); await new Promise(resolve => child.once("exit", resolve)); }
  });

  it("AC2.4 HEAD on another branch -> needs-review 'branch differs from binding'", () => {
    git(["checkout", "-q", "-b", "feature/PAP-1-other"], squashed.path);
    try {
      const result = evaluate(squashed);
      assert.equal(result.verdict, "needs-review");
      assert.equal(result.reason, "branch differs from binding");
    } finally { git(["checkout", "-q", "feature/PAP-1-squash"], squashed.path); }
    git(["checkout", "-q", "--detach"], squashed.path);
    try { assert.equal(evaluate(squashed).reason, "detached HEAD; binding expects a branch"); }
    finally { git(["checkout", "-q", "feature/PAP-1-squash"], squashed.path); }
  });

  it("source changes, index flags and unknown observations never become ready", () => {
    writeFileSync(join(squashed.path, "notes.txt"), "draft\n");
    try { assert.equal(evaluate(squashed).reason, "untracked file notes.txt"); }
    finally { rmSync(join(squashed.path, "notes.txt")); }
    writeFileSync(join(squashed.path, "src/feature.txt"), "edited\n");
    try { assert.equal(evaluate(squashed).reason, "uncommitted change src/feature.txt"); }
    finally { git(["checkout", "-q", "--", "src/feature.txt"], squashed.path); }
    git(["update-index", "--skip-worktree", "src/feature.txt"], squashed.path);
    try { assert.equal(evaluate(squashed).reason, "skip-worktree flag on src/feature.txt"); }
    finally { git(["update-index", "--no-skip-worktree", "src/feature.txt"], squashed.path); }
    const unknownTicket = evaluate(squashed, { ticketStatus: () => undefined });
    assert.deepEqual([unknownTicket.verdict, unknownTicket.reason], ["needs-review", "could not observe ticket PAP-1"]);
    const unknownProcesses = evaluateWorktreeReturn({
      repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", bindings, manifest: MANIFEST, ticketStatus: t => statuses.get(t), owners: () => [], gitEnv: pool.env,
      ...(() => { const observed = fixtureRows(pool); const s = observed.find(r => r.path === squashed.path)!; const { processes: _omit, ...rest } = s; return { slot: rest, pool: observed }; })(),
    });
    assert.deepEqual([unknownProcesses.verdict, unknownProcesses.reason], ["needs-review", "Treehouse did not report processes"]);
    assert.equal(evaluate(squashed, { targetBranch: "missing-target" }).reason, "could not observe target branch missing-target");
    // Without a manifest entry (no broad default), generated data is unknown.
    assert.equal(evaluate(squashed, { manifest: [] }).reason, "unknown ignored path dist");
  });

  it("ancestor proof with no ignored data -> ready", () => {
    const lease = slot("PAP-2", "feature/PAP-2-merged");
    commit(lease.path, "src/two.txt", "two\n", "two");
    git(["merge", "-q", "--no-ff", "-m", "merge PAP-2", "feature/PAP-2-merged"], pool.repo);
    const develop = git(["rev-parse", "develop"], pool.repo);
    const result = evaluate(lease);
    assert.equal(result.verdict, "ready", result.reason);
    assert.equal(result.proof, `ancestor ${develop}`);
    assert.equal(result.reason, "integrated, clean and idle");
  });

  it("AC4.7 cancelled with an unmerged tip -> needs-review 'cancelled, not integrated'; done unmerged waits; open ticket waits", () => {
    const lease = slot("PAP-3", "feature/PAP-3-unmerged", "cancelled");
    commit(lease.path, "src/three.txt", "three\n", "three");
    const result = evaluate(lease);
    assert.deepEqual([result.verdict, result.reason], ["needs-review", "cancelled, not integrated"]);
    statuses.set("PAP-3", "done");
    const done = evaluate(lease);
    assert.deepEqual([done.verdict, done.reason], ["wait", "done, not integrated into develop"]);
    statuses.set("PAP-3", "implementing");
    const open = evaluate(lease);
    assert.deepEqual([open.verdict, open.reason], ["wait", "ticket is implementing"]);
    statuses.set("PAP-3", "cancelled");
  });

  it("AC4.3 matching tree with the wrong parent -> needs-review 'exact tree without matching parent'", () => {
    const lease = slot("PAP-4", "feature/PAP-4-tree");
    commit(lease.path, "src/four.txt", "four\n", "four");
    const tipTree = git(["rev-parse", "HEAD^{tree}"], lease.path);
    commit(pool.repo, "unrelated.txt", "unrelated\n", "unrelated develop work");
    const develop = git(["rev-parse", "develop"], pool.repo);
    const forged = git(["commit-tree", tipTree, "-p", develop, "-m", "same tree, wrong parent"], pool.repo);
    git(["update-ref", "refs/heads/develop", forged, develop], pool.repo);
    git(["reset", "-q", "--hard", "develop"], pool.repo);
    const result = evaluate(lease);
    assert.deepEqual([result.verdict, result.reason], ["needs-review", "exact tree without matching parent"]);
    assert.equal(result.proof, undefined);
  });

  it("missing binding, stale lease and binding without branch fail closed", () => {
    const lease = pool.lease("PAP-5");
    statuses.set("PAP-5", "done");
    assert.equal(evaluate(lease).reason, "No binding was recorded for this lease. Keep the checkout leased for operator review.");
    const stale = { repoKey: POOL_REPO_KEY, ticket: "PAP-5", leaseId: "lease-from-before", leaseHolder: lease.leaseHolder, path: lease.path, branch: "feature/PAP-5-x" };
    const staleReason = evaluate(lease, { bindings: [stale] }).reason;
    assert.equal(staleReason, "The recorded binding belongs to an earlier lease of this slot. Keep the checkout leased for operator review.");
    assert.ok(!staleReason.includes("lease-from-before") && !staleReason.includes(lease.leaseId), "no lease identifiers in reasons");
    const { branch: _branch, ...noBranch } = stale;
    assert.equal(evaluate(lease, { bindings: [{ ...noBranch, leaseId: lease.leaseId }] }).reason, "The recorded binding has no branch. Keep the checkout leased for operator review.");
    const wrongHolder = { ...stale, leaseId: lease.leaseId, ticket: "PAP-6" };
    assert.equal(evaluate(lease, { bindings: [wrongHolder] }).reason, "lease holder does not match the bound ticket");
  });

  it("uninitialized submodule -> needs-review naming it", () => {
    const lease = slot("PAP-7", "feature/PAP-7-deinit");
    commit(lease.path, "src/seven.txt", "seven\n", "seven");
    git(["merge", "-q", "--no-ff", "-m", "merge PAP-7", "feature/PAP-7-deinit"], pool.repo);
    assert.equal(evaluate(lease).verdict, "ready");
    git(["submodule", "deinit", "-q", "-f", "--", "mods/beta"], lease.path);
    const result = evaluate(lease);
    assert.deepEqual([result.verdict, result.reason], ["needs-review", "submodule mods/beta is not initialized"]);
  });

  it("new changes after squash invalidate the earlier proof", () => {
    commit(squashed.path, "src/new.txt", "later\n", "advance after squash");
    const result = evaluate(squashed);
    assert.equal(result.verdict, "wait", result.reason);
    assert.equal(result.proof, undefined);
  });

  it("manifest globs are anchored and binding rows are strict", () => {
    assert.equal(manifestMatches(["dist/**"], "dist/"), true);
    assert.equal(manifestMatches(["dist/*"], "dist/private/key"), false);
    assert.equal(manifestMatches(["dist/**"], "dist/private/key"), true);
    assert.equal(manifestMatches(["dist/**"], "dist"), false, "a file named dist is not covered by dist/**");
    assert.equal(manifestMatches(["dist/**"], "pkg/dist/"), false);
    assert.equal(manifestMatches(["**/dist/**"], "pkg/dist/"), true);
    assert.equal(manifestMatches(["*.log"], "a/b.log"), false);
    assert.equal(manifestMatches([], ".env.local"), false);
    assert.throws(() => parseWorktreeBindings('{"schema":"pa-worktree-binding/v1","repoKey":"x"}\n'), (error: unknown) => error instanceof WorktreeReturnStateError && error.problem === "malformed" && error.line === 1);
    for (const pattern of ["/dist/**", "../x", "a//b", "dist/**x", ".git/**", "a\nb", ""]) assert.equal(isManifestPattern(pattern), false, JSON.stringify(pattern));
    assert.equal(isManifestPattern("**/dist/**"), true);
    assert.equal(parseWorktreeBindings("").length, 0);
  });
});
