import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireRepositoryMutationLease, acquireRepositoryTicketSlot, appendRegistryEvent, captureRepositoryGitSnapshot, closeDb, inspectRepositoryMutationLease, publishRepositoryDirtyBorrowApproval, queryDeploymentStatus, readProcessFingerprint, releaseRepositoryMutationLease, releaseRepositoryTicketSlot, repositoryMutationBorrowerPath, repositoryMutationLeasePath, repositoryTicketSlotPath, runCoreCommand, TicketStore, type DeployRequest, type RepositoryMutationBorrower, type RepositoryDirtyBorrowApproval, type RuntimeAdapter, type SpawnOpts } from "@pa-platform/pa-core";
import { authenticateTicketWorktreeSelection, createPiHooks, deployWithPi, selectPiReviewCandidateBeforePlanning, type PiDeployDependencies, type PiReviewCandidateBinding, type PiReviewCandidateOperation } from "../deploy.js";
import { validateDeploymentCorrelationEvidence, validateReviewCheckoutCorrelationEvidence, type RuntimeName } from "@pa-platform/pa-core";
import { deriveTreehouseLeaseHolder, MAX_TREEHOUSE_JSON_BYTES, TREEHOUSE_TIMEOUT_MS, type TreehouseCommandResult } from "../treehouse.js";
import { TreehouseClient } from "./treehouse-fixture.js";
import { seedOrdinaryTaskBaseline } from "./ordinary-task-fixture.js";
import { runPiManagedProcess } from "../adapter.js";

function result(stdout: unknown, status = 0): TreehouseCommandResult {
  const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(typeof stdout === "string" ? stdout : JSON.stringify(stdout));
  return { status, stdout: bytes, stderr: Buffer.alloc(0) };
}

function git(args: string[], cwd: string): string { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function initializeRepo(path: string): void {
  mkdirSync(path);
  git(["init", "-b", "develop"], path);
  git(["config", "user.name", "Test"], path);
  git(["config", "user.email", "test@example.com"], path);
  writeFileSync(join(path, "README.md"), "initial\n");
  git(["add", "README.md"], path);
  git(["commit", "-m", "initial"], path);
}

test("review-auto selects the exact existing candidate", async (t) => {
  // No fixture may inherit deployment/task, checkout, registry, or Git redirection paths.
  const isolatedKeys = Object.keys(process.env).filter((key) => /^(PA_|PI_|GIT_)/.test(key));
  const prior = Object.fromEntries(isolatedKeys.map((key) => [key, process.env[key]]));
  for (const key of isolatedKeys) delete process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pi-review-existing-"));
  const operations: PiReviewCandidateOperation[] = ["ticket-read", "treehouse-status", "physical-authentication", "git-read", "checkout", "branch", "linked-branch-write", "project-file-write", "slot", "permit", "mutation-lease", "matrix-start", "reviewer-start"];
  const prohibited = operations.filter((operation) => !["ticket-read", "treehouse-status", "physical-authentication", "git-read"].includes(operation));
  type Fixture = {
    dir: string; repo: string; worktree: string; ticketPath: string;
    request: DeployRequest; binding: PiReviewCandidateBinding;
    linked: Record<string, unknown>; ticket: Record<string, unknown>;
    rows: Array<Record<string, unknown>>; output?: TreehouseCommandResult;
  };
  const snapshotFiles = (dir: string): Record<string, string> => {
    const snapshot: Record<string, string> = {};
    const walk = (path: string): void => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) walk(child);
        else snapshot[child] = entry.isSymbolicLink() ? `symlink:${readlinkSync(child)}` : readFileSync(child).toString("base64");
      }
    };
    walk(dir);
    return snapshot;
  };
  const cases: Array<{ name: string; change?: (fixture: Fixture) => void; source?: RegExp }> = [
    { name: "distinct exact candidate" },
    { name: "exact canonical-path selector", change: (f) => { f.request.repo = f.repo; } },
    { name: "implicit canonical selector", change: (f) => { delete f.request.repo; } },
    { name: "absent exact ticket", change: (f) => { delete f.request.ticket; }, source: /authorized feature binding/ },
    { name: "absent ticket file", change: (f) => { f.ticketPath = join(f.dir, "other-ticket.json"); }, source: /durable ticket read/ },
    { name: "missing ticket", change: (f) => { f.ticket.id = "ALT-99"; }, source: /durable ticket read/ },
    { name: "malformed ticket file", change: (f) => { f.ticket.linkedBranches = "not-an-array"; }, source: /durable ticket read/ },
    { name: "missing branch", change: (f) => { f.ticket.linkedBranches = []; }, source: /linked branch/ },
    { name: "duplicate repository branches", change: (f) => { f.ticket.linkedBranches = [f.linked, { ...f.linked, branch: "feature/ALT-7-other" }]; }, source: /linked branch/ },
    { name: "wrong repository", change: (f) => { f.linked.repo = "other"; }, source: /linked branch/ },
    { name: "wrong ticket project", change: (f) => { f.ticket.project = "other"; }, source: /linked branch/ },
    { name: "planned branch", change: (f) => { f.linked.state = "planned"; }, source: /linked branch/ },
    { name: "malformed branch state", change: (f) => { f.linked.state = "invented"; }, source: /durable ticket read/ },
    { name: "wrong ticket branch", change: (f) => { f.linked.branch = "feature/ALT-77-candidate"; }, source: /linked branch/ },
    { name: "different exact branch", change: (f) => { f.linked.branch = "feature/ALT-7-other"; }, source: /feature binding/ },
    { name: "missing immutable base", change: (f) => { delete f.linked.baseSha; }, source: /feature binding/ },
    { name: "uppercase base", change: (f) => { f.linked.baseSha = "A".repeat(40); }, source: /feature binding/ },
    { name: "malformed HEAD", change: (f) => { f.linked.headSha = "abc"; }, source: /feature binding/ },
    { name: "legacy-only HEAD", change: (f) => { delete f.linked.headSha; }, source: /linked branch/ },
    { name: "stale ticket HEAD", change: (f) => { f.linked.headSha = f.binding.baseSha; }, source: /feature binding/ },
    { name: "conflicting legacy alias", change: (f) => { f.linked.sha = f.binding.baseSha; }, source: /feature binding/ },
    { name: "missing lease", change: (f) => { f.rows = []; }, source: /Treehouse/ },
    { name: "duplicate deterministic leases", change: (f) => { f.rows.push({ ...f.rows[0], path: join(f.dir, "another"), lease_id: "lease-2" }); }, source: /Treehouse/ },
    { name: "wrong ticket holder", change: (f) => { f.rows[0]!.lease_holder = "pa:generic-repo:ALT-77"; }, source: /Treehouse/ },
    { name: "wrong repository holder", change: (f) => { f.rows[0]!.lease_holder = "pa:other:ALT-7"; }, source: /Treehouse/ },
    { name: "stale free lease", change: (f) => { f.rows[0]!.status = "free"; }, source: /Treehouse/ },
    { name: "missing lease identity", change: (f) => { delete f.rows[0]!.lease_id; }, source: /Treehouse/ },
    { name: "primary-root lease", change: (f) => { f.rows[0]!.path = f.repo; }, source: /linked worktree/ },
    { name: "nested lease path", change: (f) => { const nested = join(f.worktree, "nested"); mkdirSync(nested); f.rows[0]!.path = nested; }, source: /linked worktree/ },
    { name: "registered worktree nested in canonical root", change: (f) => { const nested = join(f.repo, "nested-tree"); git(["worktree", "add", "--detach", nested, "HEAD"], f.repo); f.rows[0]!.path = nested; }, source: /linked worktree/ },
    { name: "symlink lease path", change: (f) => { const alias = join(f.dir, "alias"); symlinkSync(f.worktree, alias, "dir"); f.rows[0]!.path = alias; }, source: /linked worktree/ },
    { name: "symlink dot-git", change: (f) => { const dotGit = join(f.worktree, ".git"); const pointer = readFileSync(dotGit); const alias = join(f.dir, "dot-git-target"); writeFileSync(alias, pointer); rmSync(dotGit); symlinkSync(alias, dotGit); }, source: /linked worktree/ },
    { name: "wrong common directory", change: (f) => { const other = join(f.dir, "other-repo"); initializeRepo(other); const otherTree = join(f.dir, "other-tree"); git(["worktree", "add", "--detach", otherTree, "HEAD"], other); f.rows[0]!.path = otherTree; }, source: /linked worktree/ },
    { name: "unregistered forged worktree", change: (f) => { const forged = join(f.dir, "forged"); mkdirSync(forged); writeFileSync(join(forged, "README.md"), "candidate\n"); const gitDir = git(["rev-parse", "--absolute-git-dir"], f.worktree); writeFileSync(join(forged, ".git"), `gitdir: ${gitDir}\n`); f.rows[0]!.path = forged; }, source: /linked worktree/ },
    { name: "detached candidate", change: (f) => { git(["checkout", "--detach", "HEAD"], f.worktree); }, source: /Git snapshot/ },
    { name: "wrong current branch", change: (f) => { git(["checkout", "-b", "feature/ALT-7-other"], f.worktree); }, source: /Git snapshot/ },
    { name: "drifted HEAD", change: (f) => { git(["commit", "--allow-empty", "-m", "drift"], f.worktree); }, source: /Git snapshot/ },
    { name: "staged record", change: (f) => { writeFileSync(join(f.worktree, "README.md"), "staged\n"); git(["add", "README.md"], f.worktree); }, source: /Git snapshot/ },
    { name: "unstaged record", change: (f) => { writeFileSync(join(f.worktree, "README.md"), "unstaged\n"); }, source: /Git snapshot/ },
    { name: "untracked NUL-safe record", change: (f) => { writeFileSync(join(f.worktree, "new\nname with spaces.txt"), "preserved\n"); }, source: /Git snapshot/ },
    { name: "non-ancestor immutable base", change: (f) => { git(["commit", "--allow-empty", "-m", "canonical later"], f.repo); const later = git(["rev-parse", "HEAD"], f.repo); f.binding = { ...f.binding, baseSha: later }; f.linked.baseSha = later; }, source: /base ancestry/ },
    { name: "base is a blob not a commit", change: (f) => { const blob = git(["rev-parse", "HEAD:README.md"], f.repo); f.binding = { ...f.binding, baseSha: blob }; f.linked.baseSha = blob; }, source: /base ancestry/ },
    { name: "missing base object", change: (f) => { f.binding = { ...f.binding, baseSha: "f".repeat(40) }; f.linked.baseSha = f.binding.baseSha; }, source: /base ancestry/ },
    { name: "authorized ticket mismatch", change: (f) => { f.binding = { ...f.binding, ticket: "ALT-77" }; }, source: /authorized feature binding/ },
    { name: "authorized canonical mismatch", change: (f) => { f.binding = { ...f.binding, repoRoot: f.worktree }; }, source: /canonical repository binding/ },
    { name: "authorized uppercase Feature SHA", change: (f) => { f.binding = { ...f.binding, featureSha: "A".repeat(40) }; }, source: /authorized feature binding/ },
    { name: "oversized stdout", change: (f) => { f.output = result(Buffer.alloc(MAX_TREEHOUSE_JSON_BYTES + 1, 0x20)); }, source: /Treehouse/ },
    { name: "malformed JSON", change: (f) => { f.output = result("["); }, source: /Treehouse/ },
    { name: "truncated UTF-8", change: (f) => { f.output = result(Buffer.from([0x5b, 0xc3, 0x28, 0x5d])); }, source: /Treehouse/ },
    { name: "subprocess timeout", change: (f) => { f.output = { ...result("", 1), error: new Error("spawn ETIMEDOUT PRIVATE-STDERR") }; }, source: /Treehouse/ },
    { name: "oversized/control diagnostic input", change: (f) => { f.linked.branch = "feature/ALT-7-" + "x".repeat(10_000) + "\ncontrol"; }, source: /linked branch|feature binding/ },
  ];
  try {
    assert.equal(TREEHOUSE_TIMEOUT_MS, 15_000);
    assert.equal(MAX_TREEHOUSE_JSON_BYTES, 1024 * 1024);
    for (const [index, scenario] of cases.entries()) await t.test(scenario.name, () => {
      const dir = join(root, String(index)); mkdirSync(dir);
      const repo = join(dir, "repo"); const worktree = join(dir, "candidate");
      const config = join(dir, "config"); const tickets = join(dir, "tickets"); mkdirSync(config); mkdirSync(tickets);
      initializeRepo(repo);
      const baseSha = git(["rev-parse", "HEAD"], repo);
      const branch = "feature/ALT-7-candidate";
      git(["worktree", "add", "-b", branch, worktree, baseSha], repo);
      writeFileSync(join(worktree, "README.md"), "candidate\n"); git(["add", "README.md"], worktree); git(["commit", "-m", "candidate"], worktree);
      const featureSha = git(["rev-parse", "HEAD"], worktree);
      writeFileSync(join(config, "config.yaml"), `config_dir: ${dir}\nrepos:\n  generic-repo:\n    path: ${repo}\n    prefix: ALT\n`);
      process.env["PA_PLATFORM_CONFIG"] = config; process.env["PA_AI_USAGE_HOME"] = dir; process.env["PA_REGISTRY_DB"] = join(dir, "registry.db");
      assert.equal(process.env["PA_DEPLOYMENT_DIR"], undefined);
      const linked = { repo: "generic-repo", branch, state: "materialized", baseSha, headSha: featureSha, sha: featureSha };
      const ticket = { id: "ALT-7", project: "generic-repo", linkedBranches: [linked] };
      const fixture: Fixture = { dir, repo, worktree, linked, ticket, ticketPath: join(tickets, "ALT-7.json"),
        request: { team: "requirements", mode: "review-auto", ticket: "ALT-7", repo: "generic-repo" },
        binding: { repoKey: "generic-repo", repoRoot: repo, ticket: "ALT-7", branch, baseSha, featureSha },
        rows: [{ name: "1", path: worktree, status: "leased", flavor: "git", lease_id: "lease-1", lease_holder: "pa:generic-repo:ALT-7", leased_at: "2026-10-02T00:00:00Z", processes: [] }],
      };
      scenario.change?.(fixture);
      writeFileSync(fixture.ticketPath, JSON.stringify(fixture.ticket));
      const before = snapshotFiles(dir);
      const counts = Object.fromEntries(operations.map((operation) => [operation, 0])) as Record<PiReviewCandidateOperation, number>;
      const calls: Array<{ args: readonly string[]; cwd: string }> = [];
      const treehouse = new TreehouseClient({ run: (args, cwd) => {
        calls.push({ args: [...args], cwd });
        if (args[0] !== "status") { counts.checkout += 1; throw new Error("selection attempted checkout lifecycle"); }
        return fixture.output ?? result(fixture.rows);
      } });
      const select = () => selectPiReviewCandidateBeforePlanning({ request: fixture.request, runtime: "pi", cwd: repo, authorizedBinding: fixture.binding }, { treehouse, observeOperation: (operation) => { counts[operation] += 1; } });
      if (scenario.source) {
        assert.throws(select, (error: unknown) => {
          assert.ok(error instanceof Error); assert.match(error.message, scenario.source!);
          assert.match(error.message, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
          assert.ok(error.message.length <= 2_000); assert.doesNotMatch(error.message, /PRIVATE-STDERR|[\u0000-\u001f\u007f-\u009f]/);
          return true;
        });
      } else {
        const selected = select(); assert.ok(selected);
        assert.equal(selected.planningCwd, worktree); assert.equal(selected.planningRequest.repo, undefined);
        assert.equal(selected.reviewCheckout.repoRoot, repo); assert.notEqual(selected.planningCwd, repo);
        assert.equal(selected.reviewCheckout.featureSha, featureSha); assert.equal(selected.reviewCheckout.headSha, featureSha);
        assert.equal(selected.reviewCheckout.baseSha, baseSha); assert.equal(selected.reviewCheckout.branch, branch);
        assert.equal(selected.reviewCheckout.leaseId, "lease-1"); assert.equal(selected.reviewCheckout.leaseHolder, "pa:generic-repo:ALT-7");
        assert.equal(selected.reviewCheckout.gitSnapshot.statusPorcelainV2Base64, "");
        assert.equal(selected.reviewCheckout.gitSnapshot.statusRecordCount, 0);
        assert.equal(selected.reviewCheckout.repositoryGitCommonDir, join(repo, ".git"));
        assert.notEqual(selected.reviewCheckout.repositoryGitDir, selected.reviewCheckout.repositoryGitCommonDir);
        assert.ok(Object.isFrozen(selected)); assert.ok(Object.isFrozen(selected.reviewCheckout)); assert.ok(Object.isFrozen(selected.reviewCheckout.gitSnapshot));
        assert.equal("ticketSlotId" in selected.reviewCheckout, false); assert.equal("repositoryPermit" in selected.reviewCheckout, false); assert.equal("authority" in selected.reviewCheckout, false);
        assert.equal(git(["branch", "--show-current"], repo), "develop"); assert.equal(git(["rev-parse", "HEAD"], repo), baseSha); assert.notEqual(baseSha, featureSha);
        assert.equal(counts["ticket-read"], 1); assert.equal(counts["treehouse-status"], 1); assert.equal(counts["physical-authentication"], 1); assert.equal(counts["git-read"], 5);
        process.env["GIT_DIR"] = join(repo, ".git");
        try { assert.throws(select, /Git invocation environment/); } finally { delete process.env["GIT_DIR"]; }
        const { repositoryGitDir: _gitDir, repositoryGitCommonDir: _common, gitSnapshot: _snapshot, ...correlation } = selected.reviewCheckout;
        assert.deepEqual(validateReviewCheckoutCorrelationEvidence(correlation), correlation);
        assert.throws(() => validateReviewCheckoutCorrelationEvidence({ ...correlation, repositoryPermit: 1 }), /cannot contain builder/);
        assert.throws(() => validateDeploymentCorrelationEvidence({ treehousePath: worktree, treehouseLeaseId: "lease-1", treehouseLeaseHolder: "pa:generic-repo:ALT-7", branchState: "materialized", branchHeadSha: featureSha }), /requires authority/);
        assert.deepEqual(validateDeploymentCorrelationEvidence({}), {}, "legacy builder correlation remains readable");
        for (const route of [
          { runtime: "opencode" }, { runtime: "unsupported-synthetic" as RuntimeName },
          { request: { ...fixture.request, dryRun: true } }, { request: { ...fixture.request, resume: "d-abcdef" } },
          { request: { ...fixture.request, team: "builder" } }, { request: { ...fixture.request, mode: "review" } },
        ] as Array<{ runtime?: RuntimeName; request?: DeployRequest }>) {
          const beforeCounts = { ...counts };
          assert.equal(selectPiReviewCandidateBeforePlanning({ request: route.request ?? fixture.request, runtime: route.runtime ?? "pi", cwd: repo, authorizedBinding: fixture.binding }, { treehouse, observeOperation: (operation) => { counts[operation] += 1; } }), undefined);
          assert.deepEqual(counts, beforeCounts, "other routes perform no selection");
        }
      }
      for (const operation of prohibited) assert.equal(counts[operation], 0, `${scenario.name}: zero ${operation}`);
      assert.ok(calls.every((call) => call.cwd === repo && call.args.join(" ") === "status --json"));
      assert.ok(calls.length <= 1, "one bounded status query at most, no retries");
      assert.deepEqual(snapshotFiles(dir), before, `${scenario.name}: ticket, project, Git index/refs, task and authority files remain byte-identical`);
    });
  } finally {
    for (const key of Object.keys(process.env).filter((key) => /^(PA_|PI_|GIT_)/.test(key))) delete process.env[key];
    for (const [key, value] of Object.entries(prior)) if (value !== undefined) process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Treehouse JSON boundary acquires from a free row, reuses one lease, and rejects malformed evidence", () => {
  const calls: string[][] = [];
  const free = { name: "1", path: "/tmp/treehouse/free", status: "free", flavor: "git", lease_id: "", lease_holder: "", leased_at: null, processes: [] };
  const lease = { path: "/tmp/treehouse/one", status: "leased", leased: true, lease_id: "lease-1", lease_holder: "pa:registered:PAP-1", leased_at: "2026-09-17T00:00:00Z" };
  const acquire = new TreehouseClient({ run: (args) => {
    calls.push([...args]);
    return args[0] === "status" ? result([free]) : result(lease);
  } });
  assert.equal(deriveTreehouseLeaseHolder("registered", "PAP-1"), "pa:registered:PAP-1");
  assert.deepEqual(acquire.acquireOrReuse("/repo", "registered", "PAP-1"), { path: lease.path, leaseId: "lease-1", leaseHolder: "pa:registered:PAP-1", leasedAt: "2026-09-17T00:00:00Z" });
  assert.deepEqual(calls, [["status", "--json"], ["get", "--lease", "--lease-holder", "pa:registered:PAP-1", "--json"]]);

  let getCalled = false;
  const reuse = new TreehouseClient({ run: (args) => {
    if (args[0] === "get") getCalled = true;
    return result([lease]);
  } });
  assert.equal(reuse.acquireOrReuse("/repo", "registered", "PAP-1").leaseId, "lease-1");
  assert.equal(getCalled, false);

  const absentFlagLeased = new TreehouseClient({ run: () => result([{ ...lease, leased: undefined }]) });
  assert.equal(absentFlagLeased.status("/repo")[0]?.leased, true, "status without the flag infers a lease only from complete metadata");
  const absentFlagFree = new TreehouseClient({ run: () => result([{ path: "/tmp/treehouse/free" }]) });
  assert.deepEqual(absentFlagFree.status("/repo"), [{ path: "/tmp/treehouse/free", leased: false }]);
  const exactFree = new TreehouseClient({ run: () => result([free]) });
  assert.deepEqual(exactFree.status("/repo"), [{ path: "/tmp/treehouse/free", leased: false }]);

  let invalidStatusCalls = 0;
  const invalidFree = new TreehouseClient({ run: () => {
    invalidStatusCalls += 1;
    return result([{ ...free, lease_id: "stale-lease" }]);
  } });
  assert.throws(() => invalidFree.acquireOrReuse("/repo", "registered", "PAP-1"), /non-leased state while retaining lease metadata/);
  assert.equal(invalidStatusCalls, 1, "contradictory status evidence rejects before get --lease");

  const rejected: Array<readonly [TreehouseClient, RegExp]> = [
    [new TreehouseClient({ run: () => result([lease, { ...lease, path: "/tmp/treehouse/two", lease_id: "lease-2" }]) }), /found 2 leases/],
    [new TreehouseClient({ run: () => result([lease, { ...lease }]) }), /repeats path/],
    [new TreehouseClient({ run: () => result([lease, { ...lease, path: "/tmp/treehouse/two", lease_holder: "pa:registered:PAP-2" }]) }), /repeats lease ID/],
    [new TreehouseClient({ run: () => result([{ ...lease, path: "relative" }]) }), /absolute normalized path/],
    [new TreehouseClient({ run: () => result([{ ...lease, leased: "yes" }]) }), /unexpected type/],
    [new TreehouseClient({ run: () => result([{ ...lease, unexpected: true }]) }), /unexpected field/],
    [new TreehouseClient({ run: () => result([{ ...lease, leased: false }]) }), /non-leased state while retaining lease metadata/],
    [new TreehouseClient({ run: () => result([{ ...lease, lease_holder: undefined }]) }), /leased entries require both lease_id and lease_holder/],
    [new TreehouseClient({ run: () => result([{ ...free, status: "leased" }]) }), /leased entries require both lease_id and lease_holder/],
    [new TreehouseClient({ run: () => result([{ ...free, leased: true }]) }), /contradicts status/],
    [new TreehouseClient({ run: () => result([{ ...lease, status: "free" }]) }), /non-leased state while retaining lease metadata/],
    [new TreehouseClient({ run: () => result({ worktrees: [lease] }) }), /one top-level array/],
    [new TreehouseClient({ run: () => result(null) }), /one top-level array/],
    [new TreehouseClient({ run: () => result([[lease]]) }), /status\[0\] is not an object/],
    [new TreehouseClient({ run: () => result("[") }), /not one valid UTF-8 JSON value/],
    [new TreehouseClient({ run: () => result(Buffer.from([0x5b, 0xc3, 0x28, 0x5d])) }), /not one valid UTF-8 JSON value/],
    [new TreehouseClient({ run: () => result(Buffer.concat([Buffer.from("[]"), Buffer.from([0])])) }), /contains NUL bytes/],
    [new TreehouseClient({ run: () => result(Buffer.alloc(MAX_TREEHOUSE_JSON_BYTES + 1, 0x20)) }), /exceeded 1048576 bytes/],
  ];
  for (const [client, pattern] of rejected) {
    assert.throws(() => client.acquireOrReuse("/repo", "registered", "PAP-1"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
      assert.match(error.message, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok(error.message.length <= 2_000);
      return true;
    });
  }
  assert.equal(calls.some((args) => ["return", "prune", "destroy", "force"].includes(args[0] ?? "")), false, "PA never invokes destructive Treehouse lifecycle commands");
});

function assertSelectionDiagnostic(value: string): void {
  assert.ok(value.length <= 2_000);
  assert.match(value, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
  assert.doesNotMatch(value, /[\u0000-\u001f\u007f-\u009f]/);
}

function selectionFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-selection-"));
  const repo = join(root, "repo");
  const worktree = join(root, "leased");
  const config = join(root, "config");
  const teams = join(root, "teams");
  const tickets = join(root, "tickets");
  for (const dir of [config, teams, tickets]) mkdirSync(dir);
  initializeRepo(repo);
  const head = git(["rev-parse", "HEAD"], repo);
  const branch = "feature/PAP-1-work";
  git(["worktree", "add", "-b", branch, worktree, head], repo);
  writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\nrepos:\n  registered:\n    path: ${repo}\n    prefix: PAP\n`);
  for (const team of ["requirements", "learner"]) {
    writeFileSync(join(teams, `${team}.yaml`), `name: ${team}\ndescription: Fixture\nobjective: Inspect\nagents: []\ndeploy_modes:\n  - id: inspect\n    label: Inspect\n    require_ticket: true\n`);
  }
  const link = { repo: "registered", branch, state: "materialized", baseSha: head, headSha: head, linkedAt: "2026-09-17T00:00:00Z", linkedBy: "fixture" };
  const ticketPath = join(tickets, "PAP-1.json");
  const writeTicket = (links: readonly unknown[] = [link], project = "registered") =>
    writeFileSync(ticketPath, JSON.stringify({ id: "PAP-1", project, title: "fixture", linkedBranches: links }));
  writeTicket();
  const lease = { path: worktree, status: "leased", lease_id: "lease-1", lease_holder: "pa:registered:PAP-1" };
  let rows: unknown = [lease];
  const calls: Array<{ args: readonly string[]; cwd: string }> = [];
  const treehouse = new TreehouseClient({ run: (args, cwd) => { calls.push({ args: [...args], cwd }); return result(rows); } });
  const keys = ["PA_PLATFORM_CONFIG", "PA_PLATFORM_TEAMS", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const previousCwd = process.cwd();
  Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_PLATFORM_TEAMS: teams, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") });
  process.chdir(repo);
  const operations: string[] = [];
  const originalUpdate = TicketStore.prototype.update;
  const originalComment = TicketStore.prototype.comment;
  const originalGet = TreehouseClient.prototype.getLease;
  TicketStore.prototype.update = function () { operations.push("ticket-write"); throw new Error("ticket writes forbidden during selection"); };
  TicketStore.prototype.comment = function () { operations.push("ticket-write"); throw new Error("ticket writes forbidden during selection"); };
  TreehouseClient.prototype.getLease = function () { operations.push("checkout"); throw new Error("allocation forbidden during selection"); };
  const dependencies: PiDeployDependencies = { treehouse, observeOperation: (operation) => operations.push(operation) };
  const request: DeployRequest = { team: "requirements", mode: "inspect", ticket: "PAP-1", ticketWorktree: true, repo: "registered", timeout: 60 };
  const authenticate = (override: Partial<DeployRequest> = {}, extra: PiDeployDependencies = {}) =>
    authenticateTicketWorktreeSelection({ ...request, ...override }, "inspect", repo, { ...dependencies, ...extra });
  const snapshot = () => ({
    canonical: captureRepositoryGitSnapshot(repo), selected: captureRepositoryGitSnapshot(worktree),
    ticket: readFileSync(ticketPath).toString("base64"), files: readdirSync(worktree).sort(),
    readme: readFileSync(join(worktree, "README.md"), "utf8"),
  });
  let preflights = 0;
  let spawns = 0;
  const adapter: RuntimeAdapter & { preflight(): void } = {
    name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt",
    preflight() { preflights += 1; }, installHooks() {}, describeTools: () => ({ runtime: "pi", markdown: "stub" }), extractActivity: () => [],
    spawn(opts) { spawns += 1; return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } }; },
    resume(opts) { spawns += 1; return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } }; },
  };
  const assertNeutral = () => {
    assert.deepEqual(operations.filter((value) => value !== "runtime-spawn"), []);
    assert.ok(calls.every((call) => call.cwd === repo && call.args.join(" ") === "status --json"));
    assert.equal(existsSync(repositoryTicketSlotPath(repo, "PAP-1")), false);
  };
  return { root, repo, worktree, head, branch, link, lease, ticketPath, calls, request, dependencies, adapter,
    writeTicket, setRows: (value: unknown) => { rows = value; }, authenticate, snapshot, assertNeutral,
    counts: () => ({ preflights, spawns }),
    dispose: () => {
      TicketStore.prototype.update = originalUpdate; TicketStore.prototype.comment = originalComment; TreehouseClient.prototype.getLease = originalGet;
      process.chdir(previousCwd); closeDb();
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("ticket selection authenticates only existing status and returns immutable selection-only evidence without writes", () => {
  const fixture = selectionFixture();
  const before = fixture.snapshot();
  const originalUpdate = TicketStore.prototype.update;
  const originalComment = TicketStore.prototype.comment;
  const originalGetLease = TreehouseClient.prototype.getLease;
  let writes = 0;
  let allocations = 0;
  TicketStore.prototype.update = function () { writes += 1; throw new Error("ticket update forbidden"); };
  TicketStore.prototype.comment = function () { writes += 1; throw new Error("ticket comment forbidden"); };
  TreehouseClient.prototype.getLease = function () { allocations += 1; throw new Error("allocation forbidden"); };
  try {
    for (const repo of [undefined, "registered", fixture.repo]) {
      const selection = fixture.authenticate({ repo });
      assert.equal(selection.evidence.worktreeRoot, fixture.worktree);
      assert.equal(selection.evidence.repoRoot, fixture.repo);
      assert.equal(selection.evidence.branch, fixture.branch);
      assert.equal(selection.evidence.headSha, fixture.head);
      assert.equal(Object.isFrozen(selection), true);
      assert.equal(Object.isFrozen(selection.evidence), true);
      for (const forbidden of ["authority", "ticketSlotId", "repositoryPermit", "lineage", "borrowerToken", "ownershipToken"]) {
        assert.equal(forbidden in selection.evidence, false);
      }
      selection.reread();
    }
    assert.equal(fixture.calls.length, 6);
    assert.equal(TREEHOUSE_TIMEOUT_MS, 15_000);
    assert.equal(MAX_TREEHOUSE_JSON_BYTES, 1_048_576);
    assert.equal(writes, 0);
    assert.equal(allocations, 0);
    assert.deepEqual(fixture.snapshot(), before);
    fixture.assertNeutral();
  } finally {
    TicketStore.prototype.update = originalUpdate; TicketStore.prototype.comment = originalComment;
    TreehouseClient.prototype.getLease = originalGetLease; fixture.dispose();
  }
});

test("PAP-364 PPA ticket-worktree launch reports one config diagnostic on stderr and never starts Pi", async () => {
  const fixture = selectionFixture();
  const saved = { PA_PLATFORM_HOME: process.env.PA_PLATFORM_HOME, PA_PLATFORM_SKILLS: process.env.PA_PLATFORM_SKILLS, NO_COLOR: process.env.NO_COLOR };
  try {
    Object.assign(process.env, { PA_PLATFORM_HOME: fixture.root, PA_PLATFORM_SKILLS: join(fixture.root, "skills/global"), NO_COLOR: "1" });
    mkdirSync(join(fixture.root, "docs"));
    writeFileSync(join(fixture.root, "docs/guide.md"), "[Required](child.md)");
    writeFileSync(join(fixture.root, "teams/rogue-one.yaml"), "name: rogue-one\nobjective: Fixture\nagents: []\nglobal_docs: [docs/guide.md]\ndefault_mode: direct\ndeploy_modes:\n  - id: direct\n    label: Direct\n    mode_type: interactive\n    provider: openai\n    model: openai/gpt-6.2-sol\n");
    const before = fixture.snapshot();
    const args = ["deploy", "rogue-one", "--repo", "registered", "--ticket", "PAP-1", "--ticket-worktree"];
    const hooks = createPiHooks(fixture.adapter, fixture.dependencies);
    const stdout: string[] = [], stderr: string[] = [];
    const io = { stdout: (text: string) => stdout.push(text), stderr: (text: string) => stderr.push(text) };
    assert.equal(await runCoreCommand(args, { binaryName: "ppa", hooks, io }), 1);
    assert.deepEqual(stdout, []);
    assert.equal(stderr.length, 1);
    const [diagnostic] = stderr;
    assert.match(diagnostic!, /^Deployment not started:/);
    assert.match(diagnostic!, /required configuration file is missing\. Configuration file: docs\/child\.md\./);
    assert.doesNotMatch(diagnostic!, /\x1b|argument parsing|selection admission stopped/);
    assert.ok(diagnostic!.length <= 2000 && !diagnostic!.includes(fixture.root));
    for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(diagnostic!.split(label).length - 1, 1);
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 });
    fixture.assertNeutral();
    assert.deepEqual(fixture.snapshot(), before);

    // The boundary may also receive an owning diagnostic via a thrown failure.
    stderr.length = 0;
    assert.equal(await runCoreCommand(args, { binaryName: "ppa", hooks: { ...hooks, deploy() { throw new Error(diagnostic); } }, io }), 1);
    assert.deepEqual(stderr, [diagnostic]);
    assert.deepEqual(stdout, []);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fixture.dispose();
  }
});

test("ticket selection rejects missing, duplicate, planned, legacy, malformed and wrong-repository links before preflight", async () => {
  const fixture = selectionFixture();
  try {
    const variants: Array<readonly [string, readonly unknown[], string?]> = [
      ["missing", []], ["duplicate", [fixture.link, fixture.link]],
      ["planned", [{ ...fixture.link, state: "planned", baseSha: undefined, headSha: undefined }]],
      ["legacy", [{ ...fixture.link, state: undefined, baseSha: undefined, headSha: undefined, sha: fixture.head }]],
      ["missing-state", [{ ...fixture.link, state: undefined }]],
      ["missing-head", [{ ...fixture.link, headSha: undefined, sha: fixture.head }]],
      ["uppercase-base", [{ ...fixture.link, baseSha: "A".repeat(40) }]],
      ["short-head", [{ ...fixture.link, headSha: "abc" }]],
      ["conflicting-sha", [{ ...fixture.link, sha: "0".repeat(40) }]],
      ["wrong-ticket-branch", [{ ...fixture.link, branch: "feature/PAP-2-work" }]],
      ["wrong-project", [fixture.link], "other"],
      ["wrong-link-repo", [{ ...fixture.link, repo: "other" }]],
      ["hostile-branch", [{ ...fixture.link, branch: "hostile\n".repeat(2_000) }]],
      ["head-drift", [{ ...fixture.link, headSha: "0".repeat(40) }]],
    ];
    for (const [name, links, project] of variants) {
      fixture.writeTicket(links, project);
      const before = fixture.snapshot();
      const deployment = await deployWithPi(fixture.request, fixture.adapter, undefined, fixture.dependencies);
      assert.equal(deployment.status, "failed", name);
      assertSelectionDiagnostic(deployment.reason ?? "");
      assert.deepEqual(fixture.snapshot(), before, name);
    }
    fixture.writeTicket();
    rmSync(fixture.ticketPath);
    assert.throws(() => fixture.authenticate(), (error: unknown) => { assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true; });
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 });
    fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

test("ticket selection rejects absent, duplicate, contradictory and bounded-invalid leases with status-only calls", async () => {
  const fixture = selectionFixture();
  try {
    const variants: unknown[] = [
      [], [{ ...fixture.lease, lease_holder: "pa:registered:PAP-2" }],
      [fixture.lease, { ...fixture.lease, path: join(fixture.root, "second"), lease_id: "lease-2" }],
      [fixture.lease, fixture.lease], [{ ...fixture.lease, lease_id: undefined }],
      [{ ...fixture.lease, leased: false }], [{ ...fixture.lease, path: "relative" }],
      [{ ...fixture.lease, path: `${fixture.worktree}/../leased` }],
      [{ ...fixture.lease, path: "/" + "x".repeat(4_095) }],
      "[", Buffer.from([0xc3, 0x28]), Buffer.from("[]\0"), Buffer.alloc(MAX_TREEHOUSE_JSON_BYTES + 1),
    ];
    for (const rows of variants) {
      fixture.setRows(rows);
      const before = fixture.snapshot();
      const deployment = await deployWithPi(fixture.request, fixture.adapter, undefined, fixture.dependencies);
      assert.equal(deployment.status, "failed");
      assertSelectionDiagnostic(deployment.reason ?? "");
      assert.deepEqual(fixture.snapshot(), before);
    }
    const failing = new TreehouseClient({ run: () => ({ ...result(""), status: null, error: new Error("timeout\n".repeat(2_000)) }) });
    assert.throws(() => fixture.authenticate({}, { treehouse: failing }), (error: unknown) => { assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true; });
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 });
    fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

test("ticket selection authenticates forward/reverse Git metadata, physical common dir and membership, never aliases or substitutes", async () => {
  const fixture = selectionFixture();
  const gitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], fixture.worktree);
  const reverse = join(gitDir, "gitdir");
  const common = join(gitDir, "commondir");
  const dotGit = join(fixture.worktree, ".git");
  try {
    const alias = join(fixture.root, "alias");
    symlinkSync(fixture.worktree, alias);
    const clone = join(fixture.root, "clone");
    git(["clone", "--local", fixture.repo, clone], fixture.root);
    const nested = join(fixture.worktree, "nested"); mkdirSync(nested);
    const paths = [alias, clone, fixture.repo, nested, join(fixture.root, "missing")];
    for (const path of paths) {
      fixture.setRows([{ ...fixture.lease, path }]);
      const deployment = await deployWithPi(fixture.request, fixture.adapter, undefined, fixture.dependencies);
      assert.equal(deployment.status, "failed", path); assertSelectionDiagnostic(deployment.reason ?? "");
    }
    fixture.setRows([fixture.lease]);
    for (const [path, value] of [[reverse, join(fixture.repo, ".git")], [common, join(clone, ".git")], [dotGit, `gitdir: ${join(clone, ".git")}`]] as const) {
      const original = readFileSync(path);
      writeFileSync(path, value + "\n");
      try { assert.throws(() => fixture.authenticate(), (error: unknown) => { assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true; }); }
      finally { writeFileSync(path, original); }
    }
    const savedDotGit = join(fixture.root, "saved-dot-git"); renameSync(dotGit, savedDotGit); symlinkSync(savedDotGit, dotGit);
    try { assert.throws(() => fixture.authenticate()); } finally { rmSync(dotGit); renameSync(savedDotGit, dotGit); }
    const originalDotGit = readFileSync(dotGit);
    const substituted = join(fixture.root, "substituted-admin"); cpSync(gitDir, substituted, { recursive: true });
    writeFileSync(join(substituted, "commondir"), `${join(fixture.repo, ".git")}\n`);
    writeFileSync(dotGit, `gitdir: ${substituted}\n`);
    try { assert.throws(() => fixture.authenticate(), /exact physical registered linked worktree/); } finally { writeFileSync(dotGit, originalDotGit); }
    const duplicateRegistration = join(gitDir, "..", "duplicate-registration"); cpSync(gitDir, duplicateRegistration, { recursive: true });
    try { assert.throws(() => fixture.authenticate(), /exactly one canonical Git worktree registration/); } finally { rmSync(duplicateRegistration, { recursive: true, force: true }); }
    const savedReverse = join(fixture.root, "saved-reverse"); renameSync(reverse, savedReverse); symlinkSync(savedReverse, reverse);
    try { assert.throws(() => fixture.authenticate(), /exact physical file/); } finally { rmSync(reverse); renameSync(savedReverse, reverse); }
    const hidden = join(fixture.root, "hidden-registration"); renameSync(gitDir, hidden);
    try { assert.throws(() => fixture.authenticate()); } finally { renameSync(hidden, gitDir); }
    git(["checkout", "--detach", fixture.head], fixture.worktree);
    try { assert.throws(() => fixture.authenticate(), /branch\/HEAD/); } finally { git(["checkout", fixture.branch], fixture.worktree); }
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 }); fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

function selectionOwner(fixture: ReturnType<typeof selectionFixture>, mode: "orchestrator" | "implement" = "orchestrator") {
  const deploymentId = mode === "orchestrator" ? "d-aabbcc" : "d-ddeeff";
  const deploymentDirectory = join(fixture.root, "deployments", deploymentId); mkdirSync(deploymentDirectory, { recursive: true });
  const acquired = acquireRepositoryMutationLease({ canonicalRepoKey: "registered", canonicalRepoRoot: fixture.repo, worktreeRoot: fixture.worktree,
    deploymentId, deploymentDirectory, runtime: "pi", team: "builder", mode, launchMode: "foreground", ticket: "PAP-1" });
  assert.equal(acquired.status, "acquired");
  if (acquired.status !== "acquired") throw new Error(acquired.diagnostic);
  appendRegistryEvent({ deployment_id: deploymentId, team: "builder", mode, runtime: "pi", event: "started", timestamp: new Date().toISOString(),
    ticket_id: "PAP-1", repo: fixture.worktree, repo_root: fixture.repo, worktree_root: fixture.worktree });
  return acquired;
}

test("process-verified live owners and direct borrowers permit read-only selection, block non-locking and never confer authority", async () => {
  const fixture = selectionFixture();
  try {
    const owner = selectionOwner(fixture);
    const ownerBytes = readFileSync(owner.leasePath);
    const borrowerPath = repositoryMutationBorrowerPath(fixture.worktree);
    fixture.authenticate().reread();
    const readOnly = await deployWithPi({ ...fixture.request, dryRun: true }, fixture.adapter, undefined, fixture.dependencies);
    assert.equal(readOnly.status, "pending", readOnly.reason);
    const deployment = await deployWithPi({ ...fixture.request, team: "learner", force: true }, fixture.adapter, undefined, fixture.dependencies);
    assert.equal(deployment.status, "failed"); assert.match(deployment.reason ?? "", /non-locking/); assertSelectionDiagnostic(deployment.reason ?? "");
    const fingerprint = readProcessFingerprint(process.pid)!;
    const borrower: RepositoryMutationBorrower = {
      schemaVersion: 1, borrowerToken: "private-child-token", canonicalRepoKey: "registered", canonicalRepoRoot: fixture.repo, worktreeRoot: fixture.worktree,
      parentDeploymentId: owner.lease.deploymentId, parentProcessFingerprint: owner.lease.processFingerprint,
      deploymentId: "d-112233", deploymentDirectory: join(fixture.root, "deployments", "d-112233"), runtime: "pi", team: "builder", mode: "implement", launchMode: "background",
      ticket: "PAP-1", branch: fixture.branch, processFingerprint: fingerprint, registeredAt: new Date().toISOString(), timeoutSeconds: 60,
      launchGitSnapshot: captureRepositoryGitSnapshot(fixture.worktree),
    };
    appendRegistryEvent({ deployment_id: borrower.deploymentId, team: "builder", mode: "implement", runtime: "pi", event: "started", timestamp: new Date().toISOString(),
      ticket_id: "PAP-1", repo: fixture.worktree, repo_root: fixture.repo, worktree_root: fixture.worktree });
    writeFileSync(borrowerPath, JSON.stringify(borrower));
    const borrowerBytes = readFileSync(borrowerPath);
    fixture.authenticate().reread();
    assert.throws(() => fixture.authenticate({ team: "learner", force: true }), /non-locking/);
    assert.deepEqual(readFileSync(owner.leasePath), ownerBytes); assert.deepEqual(readFileSync(borrowerPath), borrowerBytes);
    rmSync(owner.leasePath); // A live admitted child retains custody even after parent exit.
    fixture.authenticate().reread();
    assert.throws(() => fixture.authenticate({ team: "learner" }), /non-locking/);
    rmSync(borrowerPath);
    const standalone = selectionOwner(fixture, "implement");
    const standaloneBytes = readFileSync(standalone.leasePath);
    fixture.authenticate().reread();
    assert.throws(() => fixture.authenticate({ team: "learner" }), /non-locking/);
    assert.deepEqual(readFileSync(standalone.leasePath), standaloneBytes);
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 }); fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

test("selection fails closed on stale, malformed-live, oversized, registry-conflicting and ambiguous builder evidence without repair", () => {
  const fixture = selectionFixture();
  try {
    const owner = selectionOwner(fixture);
    const ownerBytes = readFileSync(owner.leasePath);
    const defects: unknown[] = [
      "{", { ...owner.lease, ownershipToken: undefined },
      { ...owner.lease, canonicalRepoRoot: join(fixture.root, "other") },
      { ...owner.lease, worktreeRoot: fixture.repo }, { ...owner.lease, canonicalRepoKey: "other" },
      { ...owner.lease, ticket: "PAP-2" }, { ...owner.lease, team: "learner" },
      { ...owner.lease, repositoryGitDir: join(fixture.repo, ".git"), repositoryGitCommonDir: join(fixture.repo, ".git") },
      Buffer.alloc(65_537, 0x20),
    ];
    for (const defect of defects) {
      writeFileSync(owner.leasePath, Buffer.isBuffer(defect) ? defect : typeof defect === "string" ? defect : JSON.stringify(defect));
      const before = readFileSync(owner.leasePath);
      for (const force of [false, true]) assert.throws(() => fixture.authenticate({ force }), (error: unknown) => {
        assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true;
      });
      assert.deepEqual(readFileSync(owner.leasePath), before);
    }
    writeFileSync(owner.leasePath, ownerBytes);
    for (const dependencies of [
      { getProcessFingerprint: () => undefined },
      { getProcessFingerprint: (pid: number) => { const value = readProcessFingerprint(pid); return value ? { ...value, startTimeTicks: "replacement" } : undefined; } },
      { queryParentDeploymentStatus: () => undefined },
      { queryParentDeploymentStatus: (id: string) => { const status = queryDeploymentStatus(id); return status ? { ...status, status: "failed" as const } : undefined; } },
    ]) assert.throws(() => fixture.authenticate({ force: true }, dependencies), (error: unknown) => { assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true; });
    const borrowerPath = repositoryMutationBorrowerPath(fixture.worktree);
    writeFileSync(borrowerPath, JSON.stringify({ processFingerprint: owner.lease.processFingerprint }));
    const malformedBorrowerBytes = readFileSync(borrowerPath);
    assert.throws(() => fixture.authenticate(), /borrower evidence/);
    assert.deepEqual(readFileSync(borrowerPath), malformedBorrowerBytes);
    const validBorrower: RepositoryMutationBorrower = {
      schemaVersion: 1, borrowerToken: "child-token", canonicalRepoKey: "registered", canonicalRepoRoot: fixture.repo, worktreeRoot: fixture.worktree,
      parentDeploymentId: owner.lease.deploymentId, parentProcessFingerprint: owner.lease.processFingerprint,
      deploymentId: "d-112233", deploymentDirectory: join(fixture.root, "deployments", "d-112233"), runtime: "pi", team: "builder", mode: "implement", launchMode: "background",
      ticket: "PAP-1", branch: fixture.branch, processFingerprint: owner.lease.processFingerprint,
      registeredAt: new Date().toISOString(), timeoutSeconds: 60, launchGitSnapshot: captureRepositoryGitSnapshot(fixture.worktree),
    };
    appendRegistryEvent({ deployment_id: validBorrower.deploymentId, team: "builder", mode: "implement", runtime: "pi", event: "started", timestamp: new Date().toISOString(),
      ticket_id: "PAP-1", repo: fixture.worktree, repo_root: fixture.repo, worktree_root: fixture.worktree });
    const borrowerDefects: unknown[] = [
      { ...validBorrower, parentDeploymentId: "d-999999" }, { ...validBorrower, ticket: "PAP-2" },
      { ...validBorrower, branch: "feature/PAP-2-work" }, { ...validBorrower, worktreeRoot: fixture.repo },
      { ...validBorrower, parentProcessFingerprint: { ...validBorrower.parentProcessFingerprint, startTimeTicks: "reused" } },
      { ...validBorrower, processFingerprint: { ...validBorrower.processFingerprint, startTimeTicks: "reused" } },
      { ...validBorrower, finalizationState: "finalizing", finalizationAttemptedAt: new Date().toISOString() },
      { ...validBorrower, mode: "worker" }, Buffer.alloc(65_537, 0x20),
    ];
    for (const defect of borrowerDefects) {
      writeFileSync(borrowerPath, Buffer.isBuffer(defect) ? defect : JSON.stringify(defect));
      const before = readFileSync(borrowerPath);
      assert.throws(() => fixture.authenticate({ force: true }), (error: unknown) => { assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true; });
      assert.deepEqual(readFileSync(borrowerPath), before);
    }
    rmSync(borrowerPath);
    // Competing owners are no longer admissible. Inject retained corrupt evidence
    // only in this disposable fixture to reach the read-only ambiguity guard.
    const competingPath = repositoryMutationLeasePath(fixture.worktree, "implement");
    const competingId = "d-ddeeff";
    appendRegistryEvent({ deployment_id: competingId, team: "builder", mode: "implement", runtime: "pi", event: "started", timestamp: new Date().toISOString(),
      ticket_id: "PAP-1", repo: fixture.worktree, repo_root: fixture.repo, worktree_root: fixture.worktree });
    writeFileSync(competingPath, JSON.stringify({ ...owner.lease, deploymentId: competingId, mode: "implement", slot: "implement" }));
    const competingBytes = readFileSync(competingPath);
    assert.throws(() => fixture.authenticate(), /ambiguous builder owners/);
    assert.deepEqual(readFileSync(competingPath), competingBytes);
    assert.deepEqual(readFileSync(owner.leasePath), ownerBytes);
    fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

test("selection rejects dangling/resolved symlinks, directories and unreadable owner/borrower entries without any operations", async () => {
  const fixture = selectionFixture();
  try {
    const before = fixture.snapshot();
    const target = join(fixture.root, "target"); writeFileSync(target, "{}", { mode: 0o600 });
    for (const path of [repositoryMutationLeasePath(fixture.worktree), repositoryMutationLeasePath(fixture.worktree, "implement"), repositoryMutationBorrowerPath(fixture.worktree)]) {
      for (const shape of ["dangling", "resolved", "directory", "unreadable"]) {
        if (shape === "directory") mkdirSync(path);
        else if (shape === "unreadable") { writeFileSync(path, "{}"); chmodSync(path, 0); }
        else symlinkSync(shape === "dangling" ? join(fixture.root, "absent") : target, path);
        const prior = lstatSync(path); const link = prior.isSymbolicLink() ? readlinkSync(path) : undefined;
        const result = await deployWithPi({ ...fixture.request, team: "learner", force: true }, fixture.adapter, undefined, fixture.dependencies);
        assert.equal(result.status, "failed"); assertSelectionDiagnostic(result.reason!);
        assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 });
        assert.equal(lstatSync(path).ino, prior.ino); if (link) assert.equal(readlinkSync(path), link);
        fixture.assertNeutral(); assert.deepEqual(fixture.snapshot(), before);
        rmSync(path, { recursive: true });
      }
    }
  } finally { fixture.dispose(); }
});

test("selection rejects a resolved builder filename alias before capacity, ticket writes or native preflight", async () => {
  const fixture = selectionFixture();
  try {
    const before = fixture.snapshot();
    writeFileSync(join(fixture.root, "teams", "requirements.yaml"), "name: builder\ndescription: Alias\nobjective: Inspect\nagents: []\ndeploy_modes:\n  - id: orchestrator\n    label: Orchestrator\n    require_ticket: true\n");
    const result = await deployWithPi({ ...fixture.request, mode: "orchestrator" }, fixture.adapter, undefined, fixture.dependencies);
    assert.equal(result.status, "failed"); assert.match(result.reason!, /resolved builder/); assertSelectionDiagnostic(result.reason!);
    assert.throws(() => fixture.authenticate(), /non-builder/);
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 }); assert.equal(fixture.calls.length, 0);
    fixture.assertNeutral(); assert.deepEqual(fixture.snapshot(), before);
  } finally { fixture.dispose(); }
});

test("selection reread rejects ticket, lease, physical and builder drift even when replacement evidence is individually valid", () => {
  const fixture = selectionFixture();
  try {
    const selected = fixture.authenticate();
    for (const override of [{ ticket: undefined }, { team: "builder" }, { repo: fixture.worktree }, { invocationChannel: "agent-api" as const }]) {
      assert.throws(() => fixture.authenticate(override), (error: unknown) => { assert.ok(error instanceof Error); assertSelectionDiagnostic(error.message); return true; });
    }
    fixture.setRows([{ ...fixture.lease, lease_id: "replacement" }]);
    assert.throws(selected.reread, /changed after selection/);
    fixture.setRows([{ ...fixture.lease, lease_holder: "pa:registered:PAP-2" }]);
    assert.throws(selected.reread);
    fixture.setRows([fixture.lease]);
    fixture.writeTicket([{ ...fixture.link, baseSha: "0".repeat(40) }]);
    assert.throws(selected.reread, /changed after selection/);
    fixture.writeTicket();
    const dotGit = join(fixture.worktree, ".git"); const bytes = readFileSync(dotGit);
    writeFileSync(dotGit, "gitdir: /missing\n");
    try { assert.throws(selected.reread); } finally { writeFileSync(dotGit, bytes); }
    const owner = selectionOwner(fixture);
    assert.throws(selected.reread, /changed after selection/);
    rmSync(owner.leasePath);
    const gitSelection = fixture.authenticate();
    git(["commit", "--allow-empty", "-m", "external advance"], fixture.worktree);
    assert.throws(gitSelection.reread, /branch\/HEAD/);
    fixture.writeTicket([{ ...fixture.link, headSha: git(["rev-parse", "HEAD"], fixture.worktree) }]);
    assert.throws(gitSelection.reread, /changed after selection/);
    fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

test("deploy selection rereads before native preflight and immediately before spawn; dry-run rereads without spawning", async () => {
  const fixture = selectionFixture();
  try {
    const before = fixture.snapshot();
    const hooksRace = { ...fixture.adapter, installHooks() { fixture.setRows([]); } };
    const beforePreflight = await deployWithPi(fixture.request, hooksRace, undefined, fixture.dependencies);
    assert.equal(beforePreflight.status, "failed"); assertSelectionDiagnostic(beforePreflight.reason ?? "");
    assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 });
    fixture.setRows([fixture.lease]);
    let preflights = 0;
    const preflightRace = { ...fixture.adapter, preflight() { preflights += 1; fixture.setRows([{ ...fixture.lease, lease_id: "replacement" }]); } };
    const beforeSpawn = await deployWithPi(fixture.request, preflightRace, undefined, fixture.dependencies);
    assert.equal(beforeSpawn.status, "failed"); assertSelectionDiagnostic(beforeSpawn.reason ?? "");
    assert.equal(preflights, 1); assert.equal(fixture.counts().spawns, 0);
    let reads = 0;
    const dryRunTreehouse = new TreehouseClient({ run: () => result(++reads === 1 ? [fixture.lease] : []) });
    const dryRun = await deployWithPi({ ...fixture.request, dryRun: true }, fixture.adapter, undefined, { ...fixture.dependencies, treehouse: dryRunTreehouse });
    assert.equal(dryRun.status, "failed"); assertSelectionDiagnostic(dryRun.reason ?? "");
    assert.equal(reads, 2); assert.deepEqual(fixture.counts(), { preflights: 0, spawns: 0 });
    fixture.setRows([fixture.lease]);
    const permitted = await deployWithPi({ ...fixture.request, team: "learner", dryRun: true }, fixture.adapter, undefined, fixture.dependencies);
    assert.equal(permitted.status, "pending", permitted.reason);
    assert.deepEqual(fixture.snapshot(), before); fixture.assertNeutral();
  } finally { fixture.dispose(); }
});

test("ordinary Implement preserves its role instructions, accepts a startup assignment, and hands back the original Git candidate", async () => {
  const root = mkdtempSync(join(tmpdir(), "pap376-ordinary-implement-"));
  const env = process.env, cwd = process.cwd();
  const repo = join(root, "repo"), worktree = join(root, "leased"), config = join(root, "config"), teams = join(root, "teams"), tickets = join(root, "tickets");
  const ticket = "PAP-1", branch = "feature/PAP-1-work";
  const calls: string[] = [];
  try {
    process.env = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:PA_|PI_|GIT_)/.test(key) || key === "PA_SQLITE_NATIVE_BINDING"));
    for (const directory of [config, teams, tickets]) mkdirSync(directory);
    initializeRepo(repo);
    const base = git(["rev-parse", "HEAD"], repo), index = readFileSync(join(repo, ".git", "index"));
    git(["worktree", "add", "-b", branch, worktree, base], repo);
    writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\nrepos:\n  registered:\n    path: ${repo}\n    prefix: PAP\n    develop_branch: develop\n    feature_branch_pattern: feature/<ticket>-<topic>\n`);
    writeFileSync(join(teams, "builder.yaml"), "name: builder\ndescription: Fixture\nobjective: Build\nagents: []\ndeploy_modes:\n  - id: implement\n    label: Implement\n    require_ticket: true\n    objective: Follow the approved Builder instructions.\n");
    const ticketPath = join(tickets, `${ticket}.json`);
    writeFileSync(ticketPath, JSON.stringify({ id: ticket, project: "registered", title: "Disposable qualification", linkedBranches: [
      { repo: "registered", branch, state: "materialized", baseSha: base, headSha: base, sha: base, linkedAt: "2026-12-03T00:00:00Z", linkedBy: "fixture" },
    ] }));
    seedOrdinaryTaskBaseline({ ai: root, repo, repoKey: "registered", ticket, branch, base });
    Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_PLATFORM_TEAMS: teams, PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") });
    process.chdir(worktree);
    // Use the ordinary launch and native capacity owners; substitute only the
    // Treehouse transport and the agent executing an otherwise ordinary task.
    const treehouse = new TreehouseClient({ run: (args, canonical) => {
      assert.equal(canonical, repo); calls.push(args.join(" "));
      assert.deepEqual(args, ["status", "--json"]);
      return result([{ path: worktree, status: "leased", lease_id: "lease-1", lease_holder: `pa:registered:${ticket}` }]);
    } });
    const assignment = "Assignment: update README.md, check the exact commit, hand back its SHA, then stop.";
    const request: DeployRequest = { team: "builder", mode: "implement", ticket, objective: assignment, timeout: 60 };
    let spawns = 0, candidate: string | undefined, firstDeployment: string | undefined;
    const adapter: RuntimeAdapter = {
      name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt", installHooks() {},
      describeTools: () => ({ runtime: "pi", markdown: "Fixture agent tools" }), extractActivity: () => [],
      async spawn(opts) {
        assert.equal(++spawns, 1); firstDeployment = opts.deployId;
        assert.equal(opts.mode, "foreground");
        assert.equal(opts.executionPlan?.userObjectiveOverride, assignment);
        assert.equal(opts.executionPlan?.repositoryCwd, worktree);
        assert.equal(opts.executionPlan?.repoRoot, repo);
        assert.equal(opts.executionPlan?.treehouse?.authority, "standalone-implement");
        assert.equal(opts.executionPlan?.treehouse?.headSha, base);
        const primer = readFileSync(opts.primerPath, "utf8");
        assert.ok(primer.includes("Follow the approved Builder instructions."));
        assert.ok(primer.includes(assignment));
        assert.match(primer, /Immutable Treehouse Ticket Checkout Evidence/);
        const second = await deployWithPi({ ...request, objective: "A different startup assignment" }, adapter, undefined, { treehouse });
        assert.equal(second.status, "failed"); assert.match(second.reason ?? "", /already has.*builder slot/i);
        assert.equal(spawns, 1);
        writeFileSync(join(worktree, "README.md"), "disposable checked result\n");
        git(["add", "--", "README.md"], worktree);
        git(["commit", "-m", "Complete disposable Builder assignment"], worktree);
        candidate = git(["rev-parse", "HEAD"], worktree);
        git(["diff", "--check", base, candidate!], worktree);
        assert.equal(git(["show", `${candidate}:README.md`], worktree), "disposable checked result");
        return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } };
      },
      resume() { throw Error("unexpected resume"); },
    };
    assert.equal(queryDeploymentStatus("d-no-launch"), null);
    const deployment = await deployWithPi(request, adapter, undefined, { treehouse });
    assert.equal(deployment.status, "success", deployment.reason);
    assert.equal(deployment.deploymentId, firstDeployment);
    assert.notEqual(candidate, base);
    assert.equal(queryDeploymentStatus(firstDeployment!)?.branch_head_sha, candidate);
    assert.equal(new TicketStore().get(ticket)?.linkedBranches[0]?.headSha, candidate);
    assert.equal(git(["rev-parse", "HEAD^"], worktree), base);
    assert.equal(git(["diff", "--name-only", base, candidate!], worktree), "README.md");
    assert.equal(git(["status", "--porcelain"], worktree), "");
    assert.equal(git(["rev-parse", "HEAD"], repo), base);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), index);
    assert.equal(git(["status", "--porcelain"], repo), "");
    assert.equal(existsSync(repositoryTicketSlotPath(repo, ticket)), false);
    assert.equal(existsSync(repositoryMutationLeasePath(worktree, "implement")), false);
    assert.ok(calls.length > 0 && calls.every(call => call === "status --json"));
  } finally { process.chdir(cwd); closeDb(); process.env = env; rmSync(root, { recursive: true, force: true }); }
});

test("ticketed orchestrator acquires an exact free row and materializes the planned branch before spawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-treehouse-planned-"));
  const config = join(root, "config");
  const teams = join(root, "teams");
  const tickets = join(root, "tickets");
  const repo = join(root, "repo");
  const worktree = join(root, "leased");
  mkdirSync(config); mkdirSync(teams); mkdirSync(tickets);
  initializeRepo(repo);
  git(["worktree", "add", "--detach", worktree, "develop"], repo);
  const approvedBase = git(["rev-parse", "develop"], repo);
  writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\nrepos:\n  registered:\n    path: ${repo}\n    prefix: PAP\n    develop_branch: develop\n    feature_branch_pattern: feature/<ticket>-<topic>\n`);
  writeFileSync(join(teams, "builder.yaml"), [
    "name: builder", "description: Builder", "objective: Build", "agents: []", "deploy_modes:",
    "  - id: orchestrator", "    label: Orchestrator", "    require_ticket: true",
  ].join("\n") + "\n");
  writeFileSync(join(tickets, "PAP-1.json"), JSON.stringify({ id: "PAP-1", project: "registered", title: "fixture", linkedBranches: [{ repo: "registered", branch: "feature/PAP-1-work", state: "planned", linkedAt: "2026-09-17T00:00:00Z", linkedBy: "requirements" }] }));
  seedOrdinaryTaskBaseline({ ai: root, repo, repoKey: "registered", ticket: "PAP-1", branch: "feature/PAP-1-work", base: approvedBase });
  const prior = Object.fromEntries(["PA_PLATFORM_CONFIG", "PA_PLATFORM_TEAMS", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB"].map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  const priorCwd = process.cwd();
  process.env["PA_PLATFORM_CONFIG"] = config;
  process.env["PA_PLATFORM_TEAMS"] = teams;
  process.env["PA_AI_USAGE_HOME"] = root;
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.chdir(repo);
  let spawned: SpawnOpts | undefined;
  let spawnCount = 0;
  const adapter: RuntimeAdapter & { preflight(): Promise<void>; allocateSessionId(): string } = {
    name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt", allocateSessionId: () => "session", preflight: async () => {},
    installHooks() {}, describeTools: () => ({ runtime: "pi", markdown: "stub" }), extractActivity: () => [],
    spawn(opts) { spawned = opts; spawnCount += 1; return { sessionId: opts.sessionId ?? "session", exitCode: 0, metadata: { sessionId: opts.sessionId ?? "session" } }; },
    resume(opts) { return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } }; },
  };
  const free = { name: "1", path: worktree, status: "free", flavor: "git", lease_id: "", lease_holder: "", leased_at: null, processes: [] };
  const allocation = { name: "1", path: worktree, status: "leased", flavor: "git", lease_id: "lease-1", lease_holder: "pa:registered:PAP-1", leased_at: "2026-09-17T00:00:00Z" };
  const calls: Array<{ args: readonly string[]; cwd: string }> = [];
  const treehouse = new TreehouseClient({ run: (args, cwd) => {
    calls.push({ args: [...args], cwd });
    return args[0] === "status" ? result([free]) : result(allocation);
  } });
  const canonicalBefore = Buffer.concat([Buffer.from(git(["branch", "--show-current"], repo)), Buffer.from(git(["rev-parse", "HEAD"], repo)), execFileSync("git", ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd: repo })]);
  try {
    const deployment = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-1", repo: "registered", timeout: 60 }, adapter, undefined, { treehouse });
    assert.equal(deployment.status, "success", deployment.reason);
    assert.equal(spawnCount, 1);
    assert.deepEqual(calls, [
      { args: ["status", "--json"], cwd: repo },
      { args: ["get", "--lease", "--lease-holder", "pa:registered:PAP-1", "--json"], cwd: repo },
    ]);
    assert.equal(spawned?.executionPlan?.repoRoot, repo);
    assert.equal(spawned?.executionPlan?.worktreeRoot, worktree);
    assert.equal(spawned?.executionPlan?.repositoryCwd, worktree);
    assert.equal(spawned?.executionPlan?.environment.PA_REPO, worktree);
    assert.equal(spawned?.executionPlan?.environment.PA_WORKTREE_ROOT, worktree);
    assert.equal(spawned?.executionPlan?.treehouse?.branch, "feature/PAP-1-work");
    assert.equal(spawned?.executionPlan?.treehouse?.baseSha, approvedBase);
    assert.equal(spawned?.executionPlan?.treehouse?.headSha, approvedBase);
    assert.equal(git(["branch", "--show-current"], worktree), "feature/PAP-1-work");
    const persisted = JSON.parse(readFileSync(join(tickets, "PAP-1.json"), "utf8")) as { linkedBranches: Array<{ state: string; baseSha?: string; headSha?: string }> };
    assert.equal(persisted.linkedBranches[0]?.state, "materialized");
    assert.equal(persisted.linkedBranches[0]?.baseSha, approvedBase);
    assert.equal(persisted.linkedBranches[0]?.headSha, approvedBase);
    assert.equal(existsSync(repositoryTicketSlotPath(repo, "PAP-1")), false);
    const canonicalAfter = Buffer.concat([Buffer.from(git(["branch", "--show-current"], repo)), Buffer.from(git(["rev-parse", "HEAD"], repo)), execFileSync("git", ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd: repo })]);
    assert.deepEqual(canonicalAfter, canonicalBefore);
  } finally {
    process.chdir(priorCwd);
    closeDb();
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});

for (const scenario of ["continuations", "legacy", "failed-dirty", "partial-commit", "missing-exit-proof", "spawn-throws"] as const) test(`ticketed orchestrator terminal integration: ${scenario}`, async () => {
  const legacy = scenario === "legacy";
  const root = mkdtempSync(join(tmpdir(), "pi-treehouse-deploy-"));
  const config = join(root, "config");
  const teams = join(root, "teams");
  const tickets = join(root, "tickets");
  const repo = join(root, "repo");
  const otherRepo = join(root, "other-repo");
  const worktree = join(root, "leased");
  mkdirSync(config); mkdirSync(teams); mkdirSync(tickets);
  initializeRepo(repo);
  initializeRepo(otherRepo);
  git(["worktree", "add", "--detach", worktree, "develop"], repo);
  const legacyHead = git(["rev-parse", "develop"], repo);
  git(["branch", "feature/PAP-1-work", legacyHead], repo);
  git(["checkout", "--no-guess", "feature/PAP-1-work"], worktree);
  writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\nrepos:\n  registered:\n    path: ${repo}\n    prefix: PAP\n    develop_branch: develop\n    feature_branch_pattern: feature/<ticket>-<topic>\n  other:\n    path: ${otherRepo}\n    prefix: ALT\n`);
  writeFileSync(join(teams, "builder.yaml"), [
    "name: builder", "description: Builder", "objective: Build", "agents: []", "deploy_modes:",
    "  - id: orchestrator", "    label: Orchestrator", "    require_ticket: true",
    "  - id: implement", "    label: Implement", "    require_ticket: true",
  ].join("\n") + "\n");
  writeFileSync(join(tickets, "PAP-1.json"), JSON.stringify({ id: "PAP-1", project: "registered", title: "fixture", linkedBranches: [{ repo: "registered", branch: "feature/PAP-1-work", sha: legacyHead, ...(legacy ? {} : { state: "materialized", baseSha: legacyHead, headSha: legacyHead }), linkedAt: "2026-09-17T00:00:00Z", linkedBy: "fixture" }] }));
  const prior = Object.fromEntries(["PA_PLATFORM_CONFIG", "PA_PLATFORM_TEAMS", "PA_AI_USAGE_HOME", "PA_REGISTRY_DB", "PA_DEPLOYMENT_ID", "PA_DEPLOYMENT_DIR", "PA_TEAM", "PA_MODE", "PA_TICKET_ID", "PA_REPO", "PA_WORKTREE_ROOT", "PA_TREEHOUSE_LEASE_ID", "PA_TREEHOUSE_LEASE_HOLDER", "PA_TICKET_SLOT", "PA_REPOSITORY_PERMIT"].map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  const priorCwd = process.cwd();
  process.env["PA_PLATFORM_CONFIG"] = config;
  process.env["PA_PLATFORM_TEAMS"] = teams;
  process.env["PA_AI_USAGE_HOME"] = root;
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.chdir(repo);
  let spawned: SpawnOpts | undefined;
  let spawnCount = 0;
  let fixtureExecutionError = "";
  const adapter: RuntimeAdapter & { preflight(): Promise<void>; allocateSessionId(): string } = {
    name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt", allocateSessionId: () => "session", preflight: async () => {},
    installHooks() {}, describeTools: () => ({ runtime: "pi", markdown: "stub" }), extractActivity: () => [],
    async spawn(opts) {
      spawned = opts; spawnCount += 1;
      const id = opts.sessionId ?? "session";
      // Exercise the production normal-exit collector and an actual disposable
      // execution process; no synthetic PID/birth or success proof is supplied.
      const parented = opts.executionPlan!.treehouse?.authority === "parented-implement";
      if (parented && scenario === "spawn-throws") throw new Error("original ambiguous spawn failure");
      const script = parented && scenario === "failed-dirty"
        ? "require('node:fs').writeFileSync('README.md','failed authored work\\n');require('node:fs').writeFileSync('new file.txt','preserved\\n');process.exitCode=1;"
        : parented && scenario === "partial-commit"
          ? "require('node:fs').writeFileSync('README.md','partial authored work\\n');const cp=require('node:child_process');cp.execFileSync('git',['add','README.md']);cp.execFileSync('git',['commit','-m','partial fixture']);"
          : "setTimeout(() => {}, 10)";
      const terminal = await runPiManagedProcess([], opts.executionPlan!.worktreeRoot, { ...process.env, ...opts.env }, opts, id, [], {
        spawnProcess: ((_file, _args, options) => spawn(process.execPath, ["-e", script], options)) as never,
        onSpawn: opts.onPid,
      });
      if (parented && scenario === "partial-commit" && terminal.status !== 0) fixtureExecutionError = terminal.stderr;
      if (parented && scenario === "partial-commit") appendRegistryEvent({ deployment_id: opts.deployId, team: "builder", event: "completed", status: "partial",
        timestamp: new Date().toISOString(), summary: "original partial result", exit_code: 0 });
      return { sessionId: id, exitCode: terminal.status ?? 1,
        metadata: parented && scenario === "missing-exit-proof" ? { sessionId: id } : terminal.metadata };
    },
    resume(opts) { return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } }; },
  };
  const leaseJson = { path: worktree, leased: true, lease_id: "lease-1", lease_holder: "pa:registered:PAP-1", leased_at: "2026-09-17T00:00:00Z" };
  const treehouseCalls: string[][] = [];
  const treehouse = new TreehouseClient({ run: (args) => { treehouseCalls.push([...args]); return result([leaseJson]); } });
  const malformedTreehouse = new TreehouseClient({ run: () => result([{ ...leaseJson, path: "relative" }]) });
  const canonicalBefore = Buffer.concat([Buffer.from(git(["branch", "--show-current"], repo)), Buffer.from(git(["rev-parse", "HEAD"], repo)), execFileSync("git", ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd: repo })]);
  try {
    // Existing-only custody readers deliberately refuse to create a missing
    // registry. Initialize this disposable administrative registry first, as on
    // an installed host; do not fabricate launch/terminal events for rollback.
    assert.equal(queryDeploymentStatus("d-no-launch"), null);
    const rejected = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-1", repo: "registered", timeout: 60 }, adapter, undefined, { treehouse: malformedTreehouse });
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /absolute normalized path/);
    assert.equal(spawned, undefined);
    assert.equal(existsSync(repositoryTicketSlotPath(repo, "PAP-1")), false);

    const deployment = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-1", repo: "registered", timeout: 60 }, adapter, undefined, { treehouse });
    assert.equal(deployment.status, "success");
    assert.ok(spawned?.executionPlan);
    const plan = spawned!.executionPlan!;
    assert.equal(plan.repoRoot, repo);
    assert.equal(plan.worktreeRoot, worktree);
    assert.equal(plan.repositoryCwd, worktree);
    assert.equal(plan.memoryDocumentRoot, worktree);
    assert.equal(plan.environment.PA_REPO, worktree);
    assert.equal(plan.environment.PA_WORKTREE_ROOT, worktree);
    assert.equal(plan.environment.PA_TREEHOUSE_LEASE_ID, "lease-1");
    assert.equal(plan.treehouse?.leaseHolder, "pa:registered:PAP-1");
    assert.equal(plan.treehouse?.branch, "feature/PAP-1-work");
    assert.equal(plan.treehouse?.baseSha, legacy ? undefined : legacyHead, "immutable planning never invents a legacy base");
    assert.equal(plan.treehouse?.headSha, legacyHead);
    assert.equal(Object.isFrozen(plan.treehouse), true);
    const primer = readFileSync(spawned!.primerPath, "utf8");
    assert.match(primer, /Immutable Treehouse Ticket Checkout Evidence/);
    assert.match(primer, new RegExp(`^repo_root: ${escapeRegExp(repo)}$`, "m"));
    assert.match(primer, new RegExp(`^cwd: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, new RegExp(`^repo: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, new RegExp(`^  PA_REPO: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, new RegExp(`state=materialized, base=${legacy ? "unknown" : legacyHead}, head=${legacyHead}`));
    assert.equal(git(["branch", "--show-current"], worktree), "feature/PAP-1-work");
    const persistedAfterLaunch = JSON.parse(readFileSync(join(tickets, "PAP-1.json"), "utf8")) as { linkedBranches: Array<{ baseSha?: string; headSha: string }> };
    assert.equal(persistedAfterLaunch.linkedBranches[0]?.baseSha, legacy ? undefined : legacyHead);
    assert.equal(persistedAfterLaunch.linkedBranches[0]?.headSha, legacyHead);
    const terminalStatus = queryDeploymentStatus(deployment.deploymentId!);
    assert.equal(terminalStatus?.branch_base_sha, legacy ? undefined : legacyHead, "registry terminal projection preserves the original base");
    assert.equal(terminalStatus?.branch_head_sha, legacyHead);
    assert.equal(existsSync(repositoryTicketSlotPath(repo, "PAP-1")), false);
    const canonicalAfter = Buffer.concat([Buffer.from(git(["branch", "--show-current"], repo)), Buffer.from(git(["rev-parse", "HEAD"], repo)), execFileSync("git", ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd: repo })]);
    assert.deepEqual(canonicalAfter, canonicalBefore);
    assert.equal(leaseJson.lease_id, "lease-1");

    process.chdir(repo);
    spawned = undefined;
    const canonicalStandalone = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-1", timeout: 60 }, adapter, undefined, { treehouse });
    assert.equal(canonicalStandalone.status, "failed");
    assert.match(canonicalStandalone.reason ?? "", /standalone implement.*canonical root/is);
    assert.equal(spawned, undefined);
    assert.ok((canonicalStandalone.reason ?? "").length <= 2_000);

    process.chdir(worktree);
    const standalone = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-1", timeout: 60 }, adapter, undefined, { treehouse });
    assert.equal(standalone.status, "success");
    assert.equal(spawned?.executionPlan?.treehouse?.authority, "standalone-implement");
    assert.equal(spawned?.executionPlan?.repositoryAdmission.slot, "implement");
    assert.equal(existsSync(repositoryTicketSlotPath(repo, "PAP-1")), false);
    assert.equal(existsSync(repositoryMutationLeasePath(worktree, "implement")), false);

    const parentDeploymentId = "d-acde12";
    const parentDir = join(root, "deployments", parentDeploymentId);
    mkdirSync(parentDir, { recursive: true });
    const parentSlotResult = acquireRepositoryTicketSlot({ canonicalRepoKey: "registered", canonicalRepoRoot: repo, ticket: "PAP-1", deploymentId: parentDeploymentId, deploymentDirectory: parentDir });
    assert.equal(parentSlotResult.status, "acquired");
    if (parentSlotResult.status !== "acquired") return;
    const parentLease = acquireRepositoryMutationLease({ canonicalRepoKey: "registered", canonicalRepoRoot: repo, worktreeRoot: worktree, deploymentId: parentDeploymentId, deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-1", gitSnapshot: captureRepositoryGitSnapshot(worktree),
      expectedGitDir: git(["rev-parse", "--absolute-git-dir"], worktree), expectedGitCommonDir: git(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree) });
    assert.equal(parentLease.status, "acquired");
    if (parentLease.status !== "acquired") return;
    const linked = JSON.parse(readFileSync(join(tickets, "PAP-1.json"), "utf8")) as { linkedBranches: Array<{ branch: string; baseSha?: string; headSha: string }> };
    const branch = linked.linkedBranches[0]!;
    appendRegistryEvent({
      deployment_id: parentDeploymentId, team: "builder", event: "started", timestamp: "2026-09-17T01:00:00Z", status: undefined,
      ticket_id: "PAP-1", mode: "orchestrator", runtime: "pi", binary: "ppa", repo: worktree, repo_root: repo, worktree_root: worktree,
      repository_slot: "orchestrator", builder_authority: "orchestrator", treehouse_path: worktree, treehouse_lease_id: "lease-1",
      treehouse_lease_holder: "pa:registered:PAP-1", branch_state: "materialized", branch_base_sha: branch.baseSha,
      branch_head_sha: branch.headSha, ticket_slot_id: parentSlotResult.slot.slotId, repository_permit: parentSlotResult.slot.repositoryPermit,
    });
    Object.assign(process.env, {
      PA_DEPLOYMENT_ID: parentDeploymentId, PA_DEPLOYMENT_DIR: parentDir, PA_TEAM: "builder", PA_MODE: "orchestrator",
      PA_TICKET_ID: "PAP-1", PA_REPO: repo, PA_WORKTREE_ROOT: worktree, PA_TREEHOUSE_LEASE_ID: "wrong-lease",
      PA_TREEHOUSE_LEASE_HOLDER: "pa:registered:PAP-1", PA_TICKET_SLOT: parentSlotResult.slot.slotId,
      PA_REPOSITORY_PERMIT: String(parentSlotResult.slot.repositoryPermit),
    });
    const parentLeasePath = repositoryMutationLeasePath(worktree, "orchestrator");
    const parentSlotPath = repositoryTicketSlotPath(repo, "PAP-1");
    const parentLeaseBytes = readFileSync(parentLeasePath);
    const parentSlotBytes = readFileSync(parentSlotPath);
    spawned = undefined;
    const beforeMismatchSpawns = spawnCount;
    const protectedMismatchStdout: string[] = [];
    const protectedMismatchStderr: string[] = [];
    const protectedMismatchCode = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--background", "--ticket", "PAP-1", "--timeout", "60", "--repo", "registered"], {
      binaryName: "ppa",
      io: { stdout: (line) => protectedMismatchStdout.push(line), stderr: (line) => protectedMismatchStderr.push(line) },
      hooks: createPiHooks(adapter, { treehouse }),
    });
    const protectedDiagnostic = protectedMismatchStderr.join("\n");
    assert.equal(protectedMismatchCode, 1);
    assert.equal(protectedMismatchStdout.length, 0, "protected mismatch returns no child deployment ID");
    assert.equal(spawnCount, beforeMismatchSpawns);
    assert.match(protectedDiagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
    assert.match(protectedDiagnostic, /inherited parent repository environment|protected Treehouse lease evidence/);
    assert.ok(protectedDiagnostic.length <= 2_000);
    assert.doesNotMatch(protectedDiagnostic, /wrong-lease|lease-1/);
    assert.deepEqual(readFileSync(parentLeasePath), parentLeaseBytes);
    assert.deepEqual(readFileSync(parentSlotPath), parentSlotBytes);
    assert.equal(existsSync(repositoryMutationLeasePath(worktree, "implement")), false);

    process.env["PA_TREEHOUSE_LEASE_ID"] = "lease-1";
    process.env["PA_REPO"] = worktree;
    let expectedParentLeaseBytes = parentLeaseBytes;
    const childTreehouseOffset = treehouseCalls.length;
    for (const selector of ["registered", repo]) {
      spawned = undefined;
      const beforeSpawns = spawnCount;
      const operations = { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 };
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--background", "--ticket", "PAP-1", "--timeout", "60", "--repo", selector], {
        binaryName: "ppa",
        io: { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
        hooks: createPiHooks(adapter, { treehouse, observeOperation: (operation) => { operations[operation] += 1; } }),
      });
      if (legacy) {
        assert.equal(code, 1, "unknown historical base cannot be invented for settlement");
        assert.equal(spawnCount, beforeSpawns + 1);
        assert.equal(queryDeploymentStatus(spawned!.deployId)?.status, "success", "software result is not relabelled");
        assert.match(stderr.join("\n"), /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.equal(existsSync(repositoryMutationBorrowerPath(worktree)), true, "sole proof is retained");
        assert.deepEqual(readFileSync(parentLeasePath), parentLeaseBytes);
        assert.deepEqual(readFileSync(parentSlotPath), parentSlotBytes);
        assert.equal(queryDeploymentStatus(parentDeploymentId)?.branch_base_sha, undefined);
        assert.equal((JSON.parse(readFileSync(join(tickets, "PAP-1.json"), "utf8")) as { linkedBranches: Array<{ baseSha?: string }> }).linkedBranches[0]?.baseSha, undefined);
        return; // No second child, dirty approval or private historical repair.
      }
      if (scenario !== "continuations") {
        const blocked = scenario === "missing-exit-proof" || scenario === "spawn-throws";
        assert.equal(code, blocked || scenario === "failed-dirty" ? 1 : 0, `${stderr.join("\n")} ${fixtureExecutionError}`);
        assert.equal(spawnCount, beforeSpawns + 1);
        assert.equal(queryDeploymentStatus(spawned!.deployId)?.status,
          scenario === "failed-dirty" ? "failed" : scenario === "partial-commit" ? "partial" : scenario === "spawn-throws" ? "crashed" : "success");
        const final = captureRepositoryGitSnapshot(worktree);
        const owner = inspectRepositoryMutationLease(repo, { worktreeRoot: worktree, getProcessFingerprint: readProcessFingerprint }).lease!;
        assert.equal(existsSync(repositoryMutationBorrowerPath(worktree)), blocked);
        assert.deepEqual(readFileSync(parentSlotPath), parentSlotBytes);
        if (blocked) {
          assert.deepEqual(readFileSync(parentLeasePath), parentLeaseBytes);
          assert.match(stderr.join("\n"), /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        } else {
          assert.deepEqual(owner.authorityGitSnapshot, final);
          assert.equal(owner.authorityChildDeploymentId, spawned!.deployId);
          assert.equal(queryDeploymentStatus(parentDeploymentId)?.branch_head_sha, final.head);
          assert.equal((JSON.parse(readFileSync(join(tickets, "PAP-1.json"), "utf8")) as { linkedBranches: Array<{ headSha: string }> }).linkedBranches[0]?.headSha, final.head);
          assert.equal(final.dirty, scenario === "failed-dirty");
          if (scenario === "partial-commit") assert.notEqual(final.head, legacyHead);
        }
        return;
      }
      assert.equal(code, 0, stderr.join("\n"));
      assert.equal(spawnCount, beforeSpawns + 1, `${selector}: exactly one child spawn`);
      const plan = spawned?.executionPlan;
      assert.equal(plan?.repoKey, "registered");
      assert.equal(plan?.repoRoot, repo);
      assert.equal(plan?.worktreeRoot, worktree);
      assert.equal(plan?.repositoryCwd, worktree);
      assert.equal(plan?.memoryDocumentRoot, worktree);
      assert.equal(plan?.environment.PA_REPO, worktree);
      assert.equal(plan?.environment.PA_WORKTREE_ROOT, worktree);
      assert.equal(plan?.treehouse?.authority, "parented-implement");
      assert.equal(plan?.treehouse?.parentDeploymentId, parentDeploymentId);
      const childStatus = queryDeploymentStatus(spawned!.deployId);
      assert.equal(childStatus?.repo, worktree);
      assert.equal(childStatus?.repo_root, repo);
      assert.equal(childStatus?.worktree_root, worktree);
      assert.equal(childStatus?.status, "success");
      const advancedParentLeaseBytes = readFileSync(parentLeasePath);
      assert.notDeepEqual(advancedParentLeaseBytes, expectedParentLeaseBytes, `${selector}: successful child advances parent authority evidence`);
      expectedParentLeaseBytes = advancedParentLeaseBytes;
      assert.deepEqual(readFileSync(parentSlotPath), parentSlotBytes, `${selector}: parent capacity evidence remains byte-identical`);
      assert.equal(existsSync(repositoryMutationLeasePath(worktree, "implement")), false);
      assert.deepEqual(operations, { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 1 });
      assert.match(stdout.join("\n"), /Deployment completed/);
    }
    assert.equal(treehouseCalls.slice(childTreehouseOffset).every((args) => args.join(" ") === "status --json"), true, "parented children only re-read Treehouse status and never acquire or return");

    spawned = undefined;
    const beforeSelectorMismatchSpawns = spawnCount;
    const mismatchStdout: string[] = [];
    const mismatchStderr: string[] = [];
    const mismatchOperations = { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 };
    const mismatchCode = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--background", "--ticket", "PAP-1", "--timeout", "60", "--repo", "other"], {
      binaryName: "ppa",
      io: { stdout: (line) => mismatchStdout.push(line), stderr: (line) => mismatchStderr.push(line) },
      hooks: createPiHooks(adapter, { treehouse, observeOperation: (operation) => { mismatchOperations[operation] += 1; } }),
    });
    const selectorDiagnostic = mismatchStderr.join("\n");
    assert.equal(mismatchCode, 1);
    assert.equal(mismatchStdout.length, 0, "rejection returns no child deployment ID");
    assert.equal(spawnCount, beforeSelectorMismatchSpawns);
    assert.deepEqual(mismatchOperations, { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 });
    assert.match(selectorDiagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
    assert.match(selectorDiagnostic, /expected canonical_root=.*parent_worktree=/s);
    assert.match(selectorDiagnostic, /observed selector_root=.*invocation_cwd=.*git_top_level=/s);
    assert.ok(selectorDiagnostic.length <= 2_000);
    assert.doesNotMatch(selectorDiagnostic, /lease-1/);
    assert.deepEqual(readFileSync(parentLeasePath), expectedParentLeaseBytes);
    assert.deepEqual(readFileSync(parentSlotPath), parentSlotBytes);
    assert.equal(existsSync(repositoryMutationLeasePath(worktree, "implement")), false);

    const initialTreehouseSecret = "DISTINCTIVE-INITIAL-TREEHOUSE-SECRET";
    const initialTreehouseFailure = new TreehouseClient({ run: () => ({ status: 1, stdout: Buffer.from(initialTreehouseSecret), stderr: Buffer.from(initialTreehouseSecret) }) });
    const initialFailureOperations = { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 };
    const initialFailureStderr: string[] = [];
    const beforeInitialFailureSpawns = spawnCount;
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "implement", "--background", "--ticket", "PAP-1", "--timeout", "60", "--repo", "registered"], {
      binaryName: "ppa",
      io: { stdout: () => {}, stderr: (line) => initialFailureStderr.push(line) },
      hooks: createPiHooks(adapter, { treehouse: initialTreehouseFailure, observeOperation: (operation) => { initialFailureOperations[operation] += 1; } }),
    }), 1);
    const initialFailureDiagnostic = initialFailureStderr.join("\n");
    assert.equal(spawnCount, beforeInitialFailureSpawns);
    assert.deepEqual(initialFailureOperations, { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 });
    assert.match(initialFailureDiagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
    assert.match(initialFailureDiagnostic, /initial Treehouse checkout authentication/);
    assert.doesNotMatch(initialFailureDiagnostic, new RegExp(initialTreehouseSecret));
    assert.doesNotMatch(initialFailureDiagnostic, /lease-1|pa:registered:PAP-1/);
    assert.equal(initialFailureDiagnostic.length <= 2_000, true);

    type RaceSetup = {
      preflight: () => void;
      restore: () => void;
      dependencies?: Pick<PiDeployDependencies, "getProcessFingerprint" | "queryParentDeploymentStatus">;
      treehouse?: TreehouseClient;
      protectedValue?: string;
    };
    const parentFingerprint = parentLease.lease.processFingerprint;
    const raceCases: Array<{ name: string; setup: () => RaceSetup }> = [
      {
        name: "parent-termination",
        setup: () => {
          let drifted = false;
          return {
            preflight: () => { drifted = true; }, restore: () => {},
            dependencies: { getProcessFingerprint: (pid) => drifted && pid === parentFingerprint.pid ? undefined : readProcessFingerprint(pid) },
          };
        },
      },
      {
        name: "parent-process-replacement",
        setup: () => {
          let drifted = false;
          return {
            preflight: () => { drifted = true; }, restore: () => {},
            dependencies: { getProcessFingerprint: (pid) => {
              const observed = readProcessFingerprint(pid);
              return drifted && observed && pid === parentFingerprint.pid ? { ...observed, startTimeTicks: `${observed.startTimeTicks}-replacement` } : observed;
            } },
          };
        },
      },
      {
        name: "durable-slot-removal",
        setup: () => ({
          preflight: () => { rmSync(parentSlotPath); },
          restore: () => { writeFileSync(parentSlotPath, parentSlotBytes, { mode: 0o600 }); },
        }),
      },
      {
        name: "durable-slot-replacement",
        setup: () => {
          const slot = JSON.parse(parentSlotBytes.toString("utf8")) as Record<string, unknown>;
          return {
            preflight: () => { writeFileSync(parentSlotPath, `${JSON.stringify({ ...slot, slotToken: "DISTINCTIVE-REPLACEMENT-SLOT-TOKEN" })}\n`, { mode: 0o600 }); },
            restore: () => { writeFileSync(parentSlotPath, parentSlotBytes, { mode: 0o600 }); },
            protectedValue: "DISTINCTIVE-REPLACEMENT-SLOT-TOKEN",
          };
        },
      },
      {
        name: "durable-permit-drift",
        setup: () => {
          const slot = JSON.parse(parentSlotBytes.toString("utf8")) as Record<string, unknown>;
          const changedPermit = parentSlotResult.slot.repositoryPermit === 1 ? 2 : 1;
          return {
            preflight: () => { writeFileSync(parentSlotPath, `${JSON.stringify({ ...slot, repositoryPermit: changedPermit })}\n`, { mode: 0o600 }); },
            restore: () => { writeFileSync(parentSlotPath, parentSlotBytes, { mode: 0o600 }); },
          };
        },
      },
      {
        name: "registry-drift",
        setup: () => {
          let drifted = false;
          return {
            preflight: () => { drifted = true; }, restore: () => {},
            dependencies: { queryParentDeploymentStatus: (id) => {
              const status = queryDeploymentStatus(id);
              return drifted && status ? { ...status, status: "failed" } : status;
            } },
          };
        },
      },
      {
        name: "environment-drift",
        setup: () => {
          const previous = process.env["PA_REPO"];
          return {
            preflight: () => { process.env["PA_REPO"] = `${"/long-parent-path".repeat(300)}\ncontrol`; },
            restore: () => { if (previous === undefined) delete process.env["PA_REPO"]; else process.env["PA_REPO"] = previous; },
          };
        },
      },
      {
        name: "treehouse-drift",
        setup: () => {
          let drifted = false;
          const protectedValue = "DISTINCTIVE-TREEHOUSE-STDERR-SECRET";
          const driftingTreehouse = new TreehouseClient({ run: () => drifted
            ? { status: 1, stdout: Buffer.from(`{\"lease_id\":\"${protectedValue}\"}`), stderr: Buffer.from(protectedValue) }
            : result([leaseJson]) });
          return { preflight: () => { drifted = true; }, restore: () => {}, treehouse: driftingTreehouse, protectedValue };
        },
      },
    ];
    for (const race of raceCases) {
      writeFileSync(parentLeasePath, parentLeaseBytes, { mode: 0o600 });
      writeFileSync(parentSlotPath, parentSlotBytes, { mode: 0o600 });
      const setup = race.setup();
      const operations = { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 };
      const beforeRaceSpawns = spawnCount;
      const raceStdout: string[] = [];
      const raceStderr: string[] = [];
      try {
        const raceAdapter = { ...adapter, preflight: async () => { setup.preflight(); } };
        const code = await runCoreCommand(["deploy", "builder", "--mode", "implement", "--background", "--ticket", "PAP-1", "--timeout", "60", "--repo", "registered"], {
          binaryName: "ppa",
          io: { stdout: (line) => raceStdout.push(line), stderr: (line) => raceStderr.push(line) },
          hooks: createPiHooks(raceAdapter, {
            treehouse: setup.treehouse ?? treehouse,
            ...setup.dependencies,
            observeOperation: (operation) => { operations[operation] += 1; },
          }),
        });
        const diagnostic = raceStderr.join("\n");
        assert.equal(code, 1, race.name);
        assert.equal(raceStdout.length, 0, `${race.name}: no child deployment output`);
        assert.equal(spawnCount, beforeRaceSpawns, `${race.name}: zero runtime spawn`);
        assert.deepEqual(operations, { checkout: 0, branch: 0, slot: 0, permit: 0, lineage: 0, "runtime-spawn": 0 }, race.name);
        assert.match(diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s, race.name);
        assert.equal(diagnostic.length <= 2_000, true, race.name);
        assert.doesNotMatch(diagnostic, /[\u0000-\u001f\u007f-\u009f]/, race.name);
        assert.doesNotMatch(diagnostic, /lease-1|pa:registered:PAP-1/, race.name);
        if (setup.protectedValue) assert.doesNotMatch(diagnostic, new RegExp(escapeRegExp(setup.protectedValue)), race.name);
        assert.equal(existsSync(repositoryMutationBorrowerPath(worktree)), false, `${race.name}: borrower finalized`);
      } finally {
        setup.restore();
      }
    }
    writeFileSync(parentLeasePath, parentLeaseBytes, { mode: 0o600 });
    writeFileSync(parentSlotPath, parentSlotBytes, { mode: 0o600 });

    const approvedDirtyPath = join(worktree, "approved-dirty-continuation.txt");
    writeFileSync(approvedDirtyPath, "approved continuation\n");
    const dirtySnapshot = captureRepositoryGitSnapshot(worktree);
    const dirtyInspection = inspectRepositoryMutationLease(repo, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree, slot: "orchestrator" });
    assert.equal(dirtyInspection.state, "live");
    assert.ok(dirtyInspection.lease && dirtyInspection.evidenceIdentity);
    const dirtyApproval: RepositoryDirtyBorrowApproval = {
      schemaVersion: 1,
      receiptId: "pap-222-approved-dirty-receipt",
      approvalReference: "pap-222-approved-dirty-continuation",
      approvedAt: "2026-09-23T06:00:00.000Z",
      action: "preserve-and-continue",
      parentDeploymentId,
      parentDeploymentDirectory: parentDir,
      parentProcessFingerprint: dirtyInspection.lease!.processFingerprint,
      parentLeaseEvidenceIdentity: dirtyInspection.evidenceIdentity!,
      canonicalRepoKey: "registered",
      canonicalRepoRoot: repo,
      worktreeRoot: worktree,
      ticket: "PAP-1",
      branch: branch.branch,
      snapshot: dirtySnapshot,
      classifications: [{ path: "approved-dirty-continuation.txt", classification: "active-ticket-produced" }],
      plannedNewPaths: [],
    };
    const dirtyApprovalPath = publishRepositoryDirtyBorrowApproval(dirtyApproval);
    spawned = undefined;
    const beforeDirtyContinuationSpawns = spawnCount;
    const dirtyContinuationStderr: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "builder", "--mode", "implement", "--background", "--ticket", "PAP-1", "--timeout", "60", "--repo", "registered"], {
      binaryName: "ppa",
      io: { stdout: () => {}, stderr: (line) => dirtyContinuationStderr.push(line) },
      hooks: createPiHooks(adapter, { treehouse }),
    }), 0, dirtyContinuationStderr.join("\n"));
    assert.equal(spawnCount, beforeDirtyContinuationSpawns + 1);
    assert.equal(spawned?.executionPlan?.repoRoot, repo);
    assert.equal(spawned?.executionPlan?.worktreeRoot, worktree);
    assert.equal(spawned?.executionPlan?.environment.PA_REPO, worktree);
    assert.deepEqual(spawned?.executionPlan?.repositoryAdmission.approvedMutationPaths, ["approved-dirty-continuation.txt"]);
    assert.equal(existsSync(dirtyApprovalPath), false, "approved dirty continuation consumes its exact one-use receipt");
    assert.equal(existsSync(repositoryMutationBorrowerPath(worktree)), false, "approved dirty continuation finalizes matching borrower evidence");

    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, worktreeRoot: worktree, ownershipToken: parentLease.lease.ownershipToken }).status, "released");
    assert.equal(releaseRepositoryTicketSlot({ canonicalRepoKey: "registered", canonicalRepoRoot: repo, ticket: "PAP-1", slotToken: parentSlotResult.slot.slotToken, slotId: parentSlotResult.slot.slotId, repositoryPermit: parentSlotResult.slot.repositoryPermit }).status, "released");
    for (const key of ["PA_DEPLOYMENT_ID", "PA_DEPLOYMENT_DIR", "PA_TEAM", "PA_MODE", "PA_TICKET_ID", "PA_REPO", "PA_WORKTREE_ROOT", "PA_TREEHOUSE_LEASE_ID", "PA_TREEHOUSE_LEASE_HOLDER", "PA_TICKET_SLOT", "PA_REPOSITORY_PERMIT"]) {
      const value = prior[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }

    process.chdir(repo);
    spawned = undefined;
    const beforeDriftSpawns = spawnCount;
    const driftAdapter = { ...adapter, preflight: async () => { git(["commit", "--allow-empty", "-m", "fixture pre-spawn drift"], worktree); } };
    const drifted = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-1", repo: "registered", timeout: 60 }, driftAdapter, undefined, { treehouse });
    assert.equal(drifted.status, "failed");
    assert.match(drifted.reason ?? "", /Treehouse launch evidence drifted|checkout branch, HEAD, or porcelain-v2 bytes changed/);
    assert.equal(spawnCount, beforeDriftSpawns);
    assert.equal(existsSync(repositoryTicketSlotPath(repo, "PAP-1")), false, "crash finalization releases only PA ticket evidence");
    assert.equal(existsSync(repositoryMutationLeasePath(worktree, "orchestrator")), false, "crash finalization releases matching PA ownership");
    assert.equal(leaseJson.lease_id, "lease-1", "Treehouse lease remains operator-owned after failure");
  } finally {
    process.chdir(priorCwd);
    closeDb();
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});
